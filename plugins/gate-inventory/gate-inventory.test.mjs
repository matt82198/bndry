import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkGateInventory } from "./cli/gate-inventory.mjs";
import { CAPABILITIES, GATE_INVENTORY_HINT, register } from "./hooks/register.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, "cli", "gate-inventory.mjs");

function makeTempRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bndry-gate-inv-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    const normRel = rel.replace(/\\/g, "/");
    if (/(?:^|\/)(?:\.git\/hooks|\.githooks|\.myhooks)\/[^/]+$/.test(normRel) && !/\.(?:sample|bak)$/.test(normRel)) {
      fs.chmodSync(abs, 0o755);
    }
  }
  return dir;
}

function runCliProc(args, cwd) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function cleanGitEnv(emptyGitConfigPath) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  delete env.GIT_INDEX_FILE;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGitConfigPath;
  return env;
}

describe("@bndry.dev/gate-inventory", () => {
  it("passes when gates are wired via GitHub Actions workflow (single-line and multiline run:)", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/**/*.mjs"] }),
      "gates/lint-gate.mjs": "console.log('ok');\n",
      "gates/sec-gate.mjs": "console.log('ok');\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: node gates/lint-gate.mjs",
        "      - name: Security",
        "        run: |",
        "          node gates/sec-gate.mjs",
      ].join("\n"),
    });
    try {
      const res = runCliProc(["--root", dir], dir);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /LIVE\s+gates\/lint-gate\.mjs/);
      assert.match(res.stdout, /LIVE\s+gates\/sec-gate\.mjs/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails on an orphan gate and names the dead file", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.py"] }),
      "gates/wired.py": "print('wired')\n",
      "gates/orphan.py": "print('orphan')\n",
      "package.json": JSON.stringify({ name: "demo", scripts: { test: "python gates/wired.py" } }),
    });
    try {
      const res = runCliProc(["--root", dir], dir);
      assert.equal(res.status, 1, res.stderr + res.stdout);
      assert.match(res.stdout, /DEAD\s+gates\/orphan\.py/);
      assert.match(res.stdout, /LIVE\s+gates\/wired\.py/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when a gate is mentioned only in a commented-out workflow line or doc", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs"] }),
      "gates/commented-single.mjs": "console.log('dead');\n",
      "gates/commented-block.mjs": "console.log('dead');\n",
      "gates/doc-only.mjs": "console.log('dead');\n",
      "gates/real.mjs": "console.log('live');\n",
      "README.md": "We enforce `gates/doc-only.mjs` on every PR.\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  check:",
        "    steps:",
        "      # - run: node gates/commented-single.mjs",
        "      - run: |",
        "          # node gates/commented-block.mjs",
        "          echo done # gates/commented-block.mjs",
        "          node gates/real.mjs",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.equal(report.exitCode, 1);
      assert.deepEqual(report.liveGates, ["gates/real.mjs"]);
      assert.deepEqual(
        report.deadGates.sort(),
        ["gates/commented-block.mjs", "gates/commented-single.mjs", "gates/doc-only.mjs"]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles transitive wiring: live -> gateA -> gateB passes, deadA -> deadB and cycles fail", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs"] }),
      "gates/live-a.mjs": "import './live-b.mjs';\n",
      "gates/live-b.mjs": "export const ok = true;\n",
      "gates/dead-a.mjs": "import './dead-b.mjs';\n",
      "gates/dead-b.mjs": "export const dead = true;\n",
      "gates/cyc-a.mjs": "import './cyc-b.mjs';\n",
      "gates/cyc-b.mjs": "import './cyc-a.mjs';\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live-a.mjs" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.equal(report.exitCode, 1);
      assert.deepEqual(report.liveGates.sort(), ["gates/live-a.mjs", "gates/live-b.mjs"]);
      assert.deepEqual(report.deadGates.sort(), ["gates/cyc-a.mjs", "gates/cyc-b.mjs", "gates/dead-a.mjs", "gates/dead-b.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires gates via .git/hooks (ignoring .sample) and core.hooksPath", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "gates/pre-push-check.sh": "#!/bin/sh\nexit 0\n",
      "gates/sample-only.sh": "#!/bin/sh\nexit 0\n",
      ".git/hooks/pre-push": "#!/bin/sh\nsh gates/pre-push-check.sh\n",
      ".git/hooks/pre-commit.sample": "#!/bin/sh\nsh gates/sample-only.sh\n",
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/pre-push-check.sh"]);
      assert.deepEqual(report.deadGates, ["gates/sample-only.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Now test core.hooksPath override in a real temp git repo.
    const gitDir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "gates/custom-hook-gate.sh": "#!/bin/sh\nexit 0\n",
      ".githooks/pre-commit": "#!/bin/sh\nsh gates/custom-hook-gate.sh\n",
      "empty.gitconfig": "",
    });
    try {
      const env = cleanGitEnv(path.join(gitDir, "empty.gitconfig"));
      execFileSync("git", ["init"], { cwd: gitDir, env, stdio: "ignore" });
      execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: gitDir, env, stdio: "ignore" });
      const report = checkGateInventory({ root: gitDir });
      assert.equal(report.ok, true);
      assert.deepEqual(report.liveGates, ["gates/custom-hook-gate.sh"]);
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it("wires gates via Claude Code settings.json commands and hooks/hooks.json modules", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["hooks/*.js", "gates/*.py"] }),
      "hooks/guard.js": "export function register() {}\n",
      "hooks/hooks.json": JSON.stringify({ modules: ["./guard.js"] }),
      "gates/claude-gate.py": "print('ok')\n",
      ".claude/settings.json": JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "python gates/claude-gate.py" }] }],
        },
      }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, true);
      assert.deepEqual(report.liveGates.sort(), ["gates/claude-gate.py", "hooks/guard.js"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces word-boundary matching so substrings do not falsely wire a gate", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.js"] }),
      "gates/check.js": "console.log('orphan');\n",
      "gates/my-check.js": "console.log('live');\n",
      "package.json": JSON.stringify({ scripts: { lint: "node gates/my-check.js" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/my-check.js"]);
      assert.deepEqual(report.deadGates, ["gates/check.js"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allowlist: passes with reason, fails without reason, fails on stale entry, fails closed on malformed JSON", () => {
    const dirValid = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        allowlist: ".bndry-gate-allowlist.json",
      }),
      "gates/manual.mjs": "console.log('manual');\n",
      ".bndry-gate-allowlist.json": JSON.stringify({
        entries: { "gates/manual.mjs": { reason: "Invoked manually during release prep." } },
      }),
    });
    try {
      const res = runCliProc(["--root", dirValid], dirValid);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /ALLOWLISTED\s+gates\/manual\.mjs/);
    } finally {
      fs.rmSync(dirValid, { recursive: true, force: true });
    }

    const dirNoReason = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        allowlist: { entries: { "gates/manual.mjs": { reason: "   " } } },
      }),
      "gates/manual.mjs": "console.log('manual');\n",
    });
    try {
      const res = runCliProc(["--root", dirNoReason], dirNoReason);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /missing a non-empty reason/i);
    } finally {
      fs.rmSync(dirNoReason, { recursive: true, force: true });
    }

    const dirStale = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        allowlist: { entries: { "gates/deleted.mjs": { reason: "Old gate." } } },
      }),
      "gates/live.mjs": "console.log('live');\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      const res = runCliProc(["--root", dirStale], dirStale);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /does not exist.*gates\/deleted\.mjs/i);
    } finally {
      fs.rmSync(dirStale, { recursive: true, force: true });
    }

    const dirBadJson = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        allowlist: "bad-allowlist.json",
      }),
      "gates/live.mjs": "console.log('live');\n",
      "bad-allowlist.json": "{ not valid json",
    });
    try {
      const res = runCliProc(["--root", dirBadJson], dirBadJson);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /FATAL:.*Invalid JSON/i);
    } finally {
      fs.rmSync(dirBadJson, { recursive: true, force: true });
    }
  });

  it("enforces documentedGates and tells a missing documented gate apart from an unwired one", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        documentedGates: ["gates/live.mjs", "gates/dead.mjs", "gates/ghost.mjs"],
      }),
      "gates/live.mjs": "console.log('live');\n",
      "gates/dead.mjs": "console.log('dead');\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      const res = runCliProc(["--root", dir], dir);
      assert.equal(res.status, 1);
      assert.deepEqual(res.stderr.trim().split(/\r?\n/), [
        "ERROR: documented gate is not wired: gates/dead.mjs",
        "ERROR: documented gate does not exist: gates/ghost.mjs",
      ]);
      const json = runCliProc(["--root", dir, "--json"], dir);
      assert.equal(json.status, 1);
      const report = JSON.parse(json.stdout);
      assert.deepEqual(report.deadDocumentedGates, ["gates/dead.mjs", "gates/ghost.mjs"]);
      assert.deepEqual(report.missingDocumentedGates, ["gates/ghost.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // A missing documented gate must fail on its own, with every other gate LIVE.
    const dirOnlyMissing = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        documentedGates: ["gates/ghost.mjs"],
      }),
      "gates/live.mjs": "console.log('live');\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      assert.equal(runCliProc(["--root", dirOnlyMissing], dirOnlyMissing).status, 1);
    } finally {
      fs.rmSync(dirOnlyMissing, { recursive: true, force: true });
    }
  });

  it("runs the README configuration example as written, and refuses an allowlist path that does not exist", () => {
    const readme = fs.readFileSync(path.join(__dirname, "README.md"), "utf8");
    const example = readme.match(/## Configuration[\s\S]*?```json\r?\n([\s\S]*?)```/)?.[1];
    assert.ok(example, "README Configuration section has a json example");
    const files = {
      "scripts/gates/lint.mjs": "console.log('ok');\n",
      "scripts/gates/secret-check.py": "print('ok')\n",
      "hooks/guard.js": "export function register() {}\n",
      "package.json": JSON.stringify({
        scripts: { check: "node scripts/gates/lint.mjs && python scripts/gates/secret-check.py && node hooks/guard.js" },
      }),
    };
    const dir = makeTempRepo({ ...files, ".bndry-gate-inventory.json": example });
    try {
      const res = runCliProc(["--root", dir], dir);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /Summary: 3 live, 0 allowlisted, 0 dead/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const dirNoAllowlist = makeTempRepo({
      ...files,
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["hooks/*.js"], allowlist: "absent.json" }),
    });
    try {
      const res = runCliProc(["--root", dirNoAllowlist], dirNoAllowlist);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /FATAL: Allowlist file not found: absent\.json/);
    } finally {
      fs.rmSync(dirNoAllowlist, { recursive: true, force: true });
    }
  });

  it("accepts a UTF-8 BOM in JSON inputs and still fails closed on malformed JSON after a BOM", () => {
    const bom = "\uFEFF";
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": bom + JSON.stringify({ gateGlobs: ["gates/*.mjs"], allowlist: "allow.json" }),
      "allow.json": bom + JSON.stringify({ entries: { "gates/manual.mjs": { reason: "Run manually." } } }),
      "gates/live.mjs": "console.log('live');\n",
      "gates/manual.mjs": "console.log('manual');\n",
      "package.json": bom + JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      const res = runCliProc(["--root", dir], dir);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /Summary: 1 live, 1 allowlisted, 0 dead/);

      fs.writeFileSync(path.join(dir, ".bndry-gate-inventory.json"), `${bom}{ not valid json`, "utf8");
      const bad = runCliProc(["--root", dir], dir);
      assert.equal(bad.status, 2);
      assert.match(bad.stderr, /FATAL: Invalid JSON/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed (exit 2) on missing config, malformed config, empty gateGlobs, 0 matched gates, or unknown CLI flag", () => {
    const dirMissing = makeTempRepo({});
    try {
      assert.equal(runCliProc(["--root", dirMissing], dirMissing).status, 2);
    } finally {
      fs.rmSync(dirMissing, { recursive: true, force: true });
    }

    const dirMalformed = makeTempRepo({
      ".bndry-gate-inventory.json": "{ not valid json",
    });
    try {
      const res = runCliProc(["--root", dirMalformed], dirMalformed);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /FATAL:.*Invalid JSON/i);
    } finally {
      fs.rmSync(dirMalformed, { recursive: true, force: true });
    }

    const dirEmptyGlobs = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: [] }),
    });
    try {
      assert.equal(runCliProc(["--root", dirEmptyGlobs], dirEmptyGlobs).status, 2);
    } finally {
      fs.rmSync(dirEmptyGlobs, { recursive: true, force: true });
    }

    const dirZeroMatches = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["nonexistent/*.mjs"] }),
    });
    try {
      assert.equal(runCliProc(["--root", dirZeroMatches], dirZeroMatches).status, 2);
    } finally {
      fs.rmSync(dirZeroMatches, { recursive: true, force: true });
    }

    const dirBadFlag = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs"] }),
      "gates/live.mjs": "console.log('live');\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      assert.equal(runCliProc(["--root", dirBadFlag, "--unknown-flag"], dirBadFlag).status, 2);
    } finally {
      fs.rmSync(dirBadFlag, { recursive: true, force: true });
    }
  });

  it("exports frozen CAPABILITIES and registers an idempotent tool.describe hook", async () => {
    assert.ok(Array.isArray(CAPABILITIES) && CAPABILITIES.length > 0);
    assert.ok(Object.isFrozen(CAPABILITIES));
    const handlers = [];
    register((eventName, filter, handler) => handlers.push({ eventName, filter, handler }));
    assert.ok(handlers.some((h) => h.eventName === "tool.describe" && h.filter?.tool === "Bash"));

    const bashHandler = handlers.find((h) => h.eventName === "tool.describe" && h.filter?.tool === "Bash").handler;
    const base = { description: "Run shell commands." };
    const first = await bashHandler({}, { provider: { plugin: "engine", tier: "core" } }, async () => base);
    assert.ok(first.description.includes(GATE_INVENTORY_HINT));
    assert.equal(base.description, "Run shell commands.");
    const firstSnapshot = first.description;
    const second = await bashHandler({}, { provider: { plugin: "engine", tier: "core" } }, async () => first);
    assert.equal(second.description, firstSnapshot);

    const nonCore = await bashHandler({}, { provider: { plugin: "third-party", tier: "ext" } }, async () => base);
    assert.equal(nonCore, base);
  });

  it("resolves linked worktree hooks via <gitdir>/commondir", () => {
    const base = makeTempRepo({
      "main-repo/.git/hooks/pre-commit": "#!/bin/sh\nsh gates/wt-gate.sh\n",
      "main-repo/.git/worktrees/wt1/commondir": "../..\n",
      "wt1/.bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "wt1/gates/wt-gate.sh": "#!/bin/sh\nexit 0\n",
    });
    try {
      const wtGitDir = path.join(base, "main-repo", ".git", "worktrees", "wt1");
      fs.writeFileSync(path.join(base, "wt1", ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
      const report = checkGateInventory({ root: path.join(base, "wt1") });
      assert.equal(report.ok, true);
      assert.deepEqual(report.liveGates, ["gates/wt-gate.sh"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not falsely mark a gate LIVE when a different file shares the same basename or path tail", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs", "scripts/*.sh"] }),
      "gates/check.mjs": "console.log('orphan');\n",
      "tools/check.mjs": "console.log('other tool');\n",
      "scripts/gate.sh": "#!/bin/sh\nexit 0\n",
      "other/scripts/gate.sh": "#!/bin/sh\nexit 0\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  check:",
        "    steps:",
        "      - run: node tools/check.mjs",
        "      - run: sh other/scripts/gate.sh",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, []);
      assert.deepEqual(report.deadGates.sort(), ["gates/check.mjs", "scripts/gate.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips PowerShell <# ... #> block comments and handles backslash-ending double-quoted strings", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.ps1"] }),
      "gates/live.ps1": [
        "<#",
        "  ./dead-block.ps1",
        "#>",
        '$toolsDir = "C:\\tools\\"',
        "# ./dead-after-bs.ps1",
        "Write-Output 'ok'",
      ].join("\n"),
      "gates/dead-block.ps1": "Write-Output 'dead'\n",
      "gates/dead-after-bs.ps1": "Write-Output 'dead'\n",
      "package.json": JSON.stringify({ scripts: { check: "pwsh gates/live.ps1" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/live.ps1"]);
      assert.deepEqual(report.deadGates.sort(), ["gates/dead-after-bs.ps1", "gates/dead-block.ps1"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("expands leading '~/' in git core.hooksPath via git config --path", () => {
    const base = makeTempRepo({
      "fakehome/.myhooks/pre-commit": "#!/bin/sh\nsh gates/tilde-gate.sh\n",
      "repo/.bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "repo/gates/tilde-gate.sh": "#!/bin/sh\nexit 0\n",
      "empty.gitconfig": "",
    });
    try {
      const fakeHome = path.join(base, "fakehome");
      const repoDir = path.join(base, "repo");
      const env = { ...cleanGitEnv(path.join(base, "empty.gitconfig")), HOME: fakeHome, USERPROFILE: fakeHome };
      execFileSync("git", ["init"], { cwd: repoDir, env, stdio: "ignore" });
      execFileSync("git", ["config", "core.hooksPath", "~/.myhooks"], { cwd: repoDir, env, stdio: "ignore" });
      const res = spawnSync(process.execPath, [CLI_PATH, "--root", repoDir], { cwd: repoDir, env, encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /LIVE\s+gates\/tilde-gate\.sh/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("resolves ${CLAUDE_PLUGIN_ROOT} against the plugin directory, not repository root", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["hooks/*.js", "plugins/*/hooks/*.js"] }),
      "hooks/gate.js": "export const rootOrphan = true;\n",
      "plugins/foo/.claude-plugin/plugin.json": JSON.stringify({ name: "foo", version: "0.1.0" }),
      "plugins/foo/hooks/gate.js": "export const pluginWired = true;\n",
      "plugins/foo/hooks/hooks.json": JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/gate.js"' }] }],
        },
      }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["plugins/foo/hooks/gate.js"]);
      assert.deepEqual(report.deadGates, ["hooks/gate.js"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let apostrophes in YAML or shell heredocs unmask subsequent # comments", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "gates/live.sh": [
        "#!/bin/sh",
        "cat <<EOF",
        "Don't skip lint checks",
        "sh gates/dead-heredoc.sh",
        "EOF",
        "# sh gates/dead-after-heredoc.sh",
        "exit 0",
      ].join("\n"),
      "gates/dead-heredoc.sh": "#!/bin/sh\nexit 0\n",
      "gates/dead-after-heredoc.sh": "#!/bin/sh\nexit 0\n",
      "gates/dead-after-yaml-apos.sh": "#!/bin/sh\nexit 0\n",
      ".github/workflows/ci.yml": [
        "name: Don't skip lint",
        "jobs:",
        "  check:",
        "    steps:",
        "      - name: Don't ignore gates",
        "        run: |",
        "          echo Don't worry",
        "          # sh gates/dead-after-yaml-apos.sh",
        "          sh gates/live.sh",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/live.sh"]);
      assert.deepEqual(
        report.deadGates.sort(),
        ["gates/dead-after-heredoc.sh", "gates/dead-after-yaml-apos.sh", "gates/dead-heredoc.sh"]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles JS regex literals containing quotes and preserves URLs in extensionless hooks", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs", "gates/*.sh"] }),
      "gates/live.mjs": [
        "const cleaned = 'abc'.replace(/'/g, '');",
        "// import './dead-after-regex.mjs';",
        "/* import './dead-block.mjs'; */",
        "export { cleaned };",
      ].join("\n"),
      "gates/dead-after-regex.mjs": "export const dead = 1;\n",
      "gates/dead-block.mjs": "export const dead = 2;\n",
      "gates/url-hook-gate.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
      ".git/hooks/pre-push": [
        "#!/bin/sh",
        "echo https://example.com/docs && sh gates/url-hook-gate.sh",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates.sort(), ["gates/live.mjs", "gates/url-hook-gate.sh"]);
      assert.deepEqual(report.deadGates.sort(), ["gates/dead-after-regex.mjs", "gates/dead-block.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches absolute repo paths including Windows drive letters and flushes complete --json CLI output", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs"] }),
      "gates/abs-gate.mjs": "console.log('ok');\n",
    });
    try {
      const realDir = fs.realpathSync(dir);
      const absGate = path.join(realDir, "gates", "abs-gate.mjs");
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ scripts: { check: `node "${absGate}"` } }),
        "utf8"
      );
      const res = runCliProc(["--root", dir, "--json"], dir);
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.liveGates, ["gates/abs-gate.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves root-anchored paths with ./ or ../ segments from repo or plugin root during transitive scanning", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["sub/*.sh", "gates/*.mjs", "hooks/*.js"],
      }),
      ".claude-plugin/plugin.json": JSON.stringify({ name: "root-plugin", version: "0.1.0" }),
      "hooks/hooks.json": JSON.stringify({ modules: ["./root-parent.js"] }),
      "hooks/root-parent.js": 'import { execFileSync } from "node:child_process";\nexecFileSync("node", ["${CLAUDE_PLUGIN_ROOT}/./hooks/root-child.js"]);\n',
      "hooks/root-child.js": "export const ok = true;\n",
      "gates/via-dot.mjs": "console.log('via-dot');\n",
      "gates/via-dotdot.mjs": "console.log('via-dotdot');\n",
      "gates/via-abs-dot.mjs": "console.log('via-abs-dot');\n",
      "gates/escaped.mjs": "console.log('escaped-orphan');\n",
      "package.json": JSON.stringify({ scripts: { check: "sh sub/caller.sh" } }),
    });
    try {
      const realDir = fs.realpathSync(dir);
      const absDotGate = `${realDir.replace(/\\/g, "/")}/./gates/via-abs-dot.mjs`;
      fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "sub", "caller.sh"),
        [
          "#!/bin/sh",
          'node "$REPO_ROOT/./gates/via-dot.mjs"',
          'node "${GITHUB_WORKSPACE}/other/../gates/via-dotdot.mjs"',
          `node "${absDotGate}"`,
          'node "$REPO_ROOT/../gates/escaped.mjs"',
        ].join("\n"),
        "utf8"
      );

      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(
        report.liveGates.sort(),
        [
          "gates/via-abs-dot.mjs",
          "gates/via-dot.mjs",
          "gates/via-dotdot.mjs",
          "hooks/root-child.js",
          "hooks/root-parent.js",
          "sub/caller.sh",
        ]
      );
      assert.deepEqual(report.deadGates, ["gates/escaped.mjs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores quoted <<WORD literals when detecting shell heredocs while still honoring real quoted-delimiter heredocs", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "gates/scanner.sh": [
        "#!/bin/sh",
        "grep '<<EOF' README.md",
        "sh gates/after-single-quote.sh",
        'echo "<<END"',
        "sh gates/after-double-quote.sh",
        "cat <<'REAL_EOF'",
        "sh gates/inside-real-heredoc.sh",
        "REAL_EOF",
        "sh gates/after-real-heredoc.sh",
      ].join("\n"),
      "gates/after-single-quote.sh": "#!/bin/sh\nexit 0\n",
      "gates/after-double-quote.sh": "#!/bin/sh\nexit 0\n",
      "gates/inside-real-heredoc.sh": "#!/bin/sh\nexit 0\n",
      "gates/after-real-heredoc.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({ scripts: { check: "sh gates/scanner.sh" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(
        report.liveGates.sort(),
        [
          "gates/after-double-quote.sh",
          "gates/after-real-heredoc.sh",
          "gates/after-single-quote.sh",
          "gates/scanner.sh",
        ]
      );
      assert.deepEqual(report.deadGates, ["gates/inside-real-heredoc.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not silently skip dead gates under build/ or dist/ directories", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["**/*.sh"] }),
      "scripts/live.sh": "#!/bin/sh\nexit 0\n",
      "build/dead.sh": "#!/bin/sh\nexit 0\n",
      "dist/dead.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({ name: "demo", scripts: { check: "sh scripts/live.sh" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.equal(report.totalGates, 3);
      assert.deepEqual(report.liveGates, ["scripts/live.sh"]);
      assert.deepEqual(report.deadGates.sort(), ["build/dead.sh", "dist/dead.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("translates wildcards inside brace alternatives and fails closed (exit 2) on unbalanced braces", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["scripts/{a*.sh,b.sh}"] }),
      "scripts/abc.sh": "#!/bin/sh\nexit 0\n",
      "scripts/b.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({ name: "demo", scripts: { check: "sh scripts/b.sh" } }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.equal(report.totalGates, 2);
      assert.deepEqual(report.liveGates, ["scripts/b.sh"]);
      assert.deepEqual(report.deadGates, ["scripts/abc.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const dirBad = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["scripts/{unclosed*.sh"] }),
      "scripts/a.sh": "#!/bin/sh\nexit 0\n",
    });
    try {
      const res = runCliProc(["--root", dirBad], dirBad);
      assert.equal(res.status, 2, res.stderr + res.stdout);
      assert.match(res.stderr, /FATAL:.*unbalanced braces/i);
    } finally {
      fs.rmSync(dirBad, { recursive: true, force: true });
    }
  });

  it("wires gates inside interpreter heredocs while keeping non-executing data heredocs and indented << delimiters inert", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["scripts/*.py"] }),
      "scripts/py-heredoc.py": "print('live')\n",
      "scripts/py-commented.py": "print('dead')\n",
      "scripts/in-data-payload.py": "print('dead')\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  check:",
        "    steps:",
        "      - run: |",
        "          python3 - <<'PY'",
        "          import subprocess",
        "          # subprocess.run(['python3', 'scripts/py-commented.py'])",
        "          subprocess.run(['python3', 'scripts/py-heredoc.py'])",
        "          PY",
        "          cat <<EOF",
        "            EOF",
        "          python3 scripts/in-data-payload.py",
        "          EOF",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["scripts/py-heredoc.py"]);
      assert.deepEqual(report.deadGates.sort(), ["scripts/in-data-payload.py", "scripts/py-commented.py"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates ..gates/ allowlists, blocks symlink-ancestor escapes, rejects falsy JSON allowlists, and flags non-gate or already-LIVE allowlist entries as stale", () => {
    const dirDotDotName = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["..gates/*.sh"],
        allowlist: { entries: { "..gates/manual.sh": { reason: "Run manually." } } },
      }),
      "..gates/manual.sh": "#!/bin/sh\nexit 0\n",
    });
    try {
      const report = checkGateInventory({ root: dirDotDotName });
      assert.equal(report.ok, true);
      assert.deepEqual(report.allowlistedGates, ["..gates/manual.sh"]);
    } finally {
      fs.rmSync(dirDotDotName, { recursive: true, force: true });
    }

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "bndry-gate-inv-outside-"));
    const dirEscape = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.sh"],
        allowlist: { entries: { "out-link/missing.sh": { reason: "Escape attempt." } } },
      }),
      "gates/live.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({ scripts: { check: "sh gates/live.sh" } }),
    });
    try {
      fs.symlinkSync(outsideDir, path.join(dirEscape, "out-link"), process.platform === "win32" ? "junction" : "dir");
      const res = runCliProc(["--root", dirEscape], dirEscape);
      assert.equal(res.status, 2, res.stderr + res.stdout);
      assert.match(res.stderr, /escapes repository root/i);
    } finally {
      fs.rmSync(dirEscape, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    for (const badJson of ["null", "false", "0", '""']) {
      const dirFalsy = makeTempRepo({
        ".bndry-gate-inventory.json": JSON.stringify({
          gateGlobs: ["gates/*.mjs"],
          allowlist: "allow.json",
        }),
        "gates/live.mjs": "console.log('ok');\n",
        "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
        "allow.json": badJson,
      });
      try {
        const res = runCliProc(["--root", dirFalsy], dirFalsy);
        assert.equal(res.status, 2, `falsy allowlist ${badJson}: ${res.stderr}${res.stdout}`);
        assert.match(res.stderr, /FATAL:.*entries/i);
      } finally {
        fs.rmSync(dirFalsy, { recursive: true, force: true });
      }
    }

    const dirStaleKinds = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/*.mjs"],
        allowlist: {
          entries: {
            "gates/live.mjs": { reason: "Used to be dead." },
            "notes.json": { reason: "Not a gate." },
          },
        },
      }),
      "gates/live.mjs": "console.log('ok');\n",
      "notes.json": "{}\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      const report = checkGateInventory({ root: dirStaleKinds });
      assert.equal(report.ok, false);
      assert.equal(report.exitCode, 1);
      assert.equal(report.allowlistErrors.length, 2);
      assert.ok(report.allowlistErrors.some((e) => e.path === "gates/live.mjs" && e.kind === "stale-entry"));
      assert.ok(report.allowlistErrors.some((e) => e.path === "notes.json" && e.kind === "stale-entry"));
    } finally {
      fs.rmSync(dirStaleKinds, { recursive: true, force: true });
    }
  });

  it("fails closed on unreadable directories during walk and unreadable live gates during BFS", (t) => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/**/*.mjs"] }),
      "gates/live.mjs": "console.log('ok');\n",
      "gates/sub/hidden.mjs": "console.log('hidden');\n",
      "package.json": JSON.stringify({ scripts: { check: "node gates/live.mjs" } }),
    });
    try {
      const subAbs = path.join(dir, "gates", "sub");
      const origReaddir = fs.readdirSync;
      t.mock.method(fs, "readdirSync", (p, opts) => {
        if (path.resolve(String(p)) === path.resolve(subAbs)) {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        return origReaddir.call(fs, p, opts);
      });
      assert.throws(() => checkGateInventory({ root: dir }), /Failed to read directory/i);
      t.mock.restoreAll();

      const liveAbs = path.join(dir, "gates", "live.mjs");
      const origReadFile = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (p, opts) => {
        if (path.resolve(String(p)) === path.resolve(liveAbs)) {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        return origReadFile.call(fs, p, opts);
      });
      assert.throws(() => checkGateInventory({ root: dir }), /Failed to read/i);
    } finally {
      t.mock.restoreAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores non-step workflow run: metadata and non-executing shell commands like echo, cat, rm, chmod, and redirections", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs"] }),
      "gates/env-meta.mjs": "console.log('dead');\n",
      "gates/step-env-meta.mjs": "console.log('dead');\n",
      "gates/echoed.mjs": "console.log('dead');\n",
      "gates/catted.mjs": "console.log('dead');\n",
      "gates/removed.mjs": "console.log('dead');\n",
      "gates/chmodded.mjs": "console.log('dead');\n",
      "gates/redirected.mjs": "console.log('dead');\n",
      "gates/real.mjs": "console.log('live');\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "env:",
        "  run: node gates/env-meta.mjs",
        "jobs:",
        "  check:",
        "    steps:",
        "      - name: Check gates",
        "        env:",
        "          run: node gates/step-env-meta.mjs",
        "        run: |",
        "          echo gates/echoed.mjs",
        "          cat gates/catted.mjs",
        "          rm -f gates/removed.mjs",
        "          chmod +x gates/chmodded.mjs",
        "          node gates/real.mjs > gates/redirected.mjs",
      ].join("\n"),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/real.mjs"]);
      assert.deepEqual(
        report.deadGates.sort(),
        [
          "gates/catted.mjs",
          "gates/chmodded.mjs",
          "gates/echoed.mjs",
          "gates/env-meta.mjs",
          "gates/redirected.mjs",
          "gates/removed.mjs",
          "gates/step-env-meta.mjs",
        ]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restricts git hook invokers to recognized Git hook names (and executable files on POSIX)", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.sh"] }),
      "gates/active.sh": "#!/bin/sh\nexit 0\n",
      "gates/bak.sh": "#!/bin/sh\nexit 0\n",
      "gates/readme-hook.sh": "#!/bin/sh\nexit 0\n",
      ".git/hooks/pre-commit": "#!/bin/sh\nsh gates/active.sh\n",
      ".git/hooks/pre-commit.bak": "#!/bin/sh\nsh gates/bak.sh\n",
      ".git/hooks/README": "sh gates/readme-hook.sh\n",
    });
    try {
      if (process.platform !== "win32") {
        fs.writeFileSync(path.join(dir, "gates", "nonexec.sh"), "#!/bin/sh\nexit 0\n", "utf8");
        const nonExecHook = path.join(dir, ".git", "hooks", "pre-push");
        fs.writeFileSync(nonExecHook, "#!/bin/sh\nsh gates/nonexec.sh\n", "utf8");
        fs.chmodSync(nonExecHook, 0o644);
      }
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates, ["gates/active.sh"]);
      const expectedDead = process.platform !== "win32"
        ? ["gates/bak.sh", "gates/nonexec.sh", "gates/readme-hook.sh"]
        : ["gates/bak.sh", "gates/readme-hook.sh"];
      assert.deepEqual(report.deadGates.sort(), expectedDead);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles quoted paths with spaces, transitive shell ./ paths without cd, symlink aliases, and hook wrapper modules outside gateGlobs", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({
        gateGlobs: ["gates/**/*.mjs", "gates/**/*.sh", "scripts/*.sh"],
      }),
      "gates/pre commit.mjs": "console.log('space');\n",
      "scripts/parent.sh": "#!/bin/sh\nsh ./scripts/child.sh\n",
      "scripts/child.sh": "#!/bin/sh\nexit 0\n",
      "gates/sub/aliased.sh": "#!/bin/sh\nexit 0\n",
      "gates/via-wrapper.mjs": "export const wired = true;\n",
      "hooks/hooks.json": JSON.stringify({ modules: ["./wrapper.js"] }),
      "hooks/wrapper.js": 'import "../gates/via-wrapper.mjs";\nexport function register() {}\n',
      "package.json": JSON.stringify({
        scripts: {
          a: 'node "gates/pre commit.mjs"',
          b: "sh scripts/parent.sh",
          c: "sh aliases/gates-link/aliased.sh",
        },
      }),
    });
    try {
      fs.mkdirSync(path.join(dir, "aliases"), { recursive: true });
      fs.symlinkSync(
        path.join(dir, "gates", "sub"),
        path.join(dir, "aliases", "gates-link"),
        process.platform === "win32" ? "junction" : "dir"
      );
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.deepEqual(
        report.liveGates.sort(),
        [
          "gates/pre commit.mjs",
          "gates/sub/aliased.sh",
          "gates/via-wrapper.mjs",
          "scripts/child.sh",
          "scripts/parent.sh",
        ]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips comments inside JS template interpolations and preserves multiline Python call triple-quoted arguments", () => {
    const dir = makeTempRepo({
      ".bndry-gate-inventory.json": JSON.stringify({ gateGlobs: ["gates/*.mjs", "gates/*.py", "gates/*.sh"] }),
      "gates/tpl-live.mjs": 'const msg = `status: ${/* ./dead-in-tpl-comment.mjs */ "ok"}`;\nconsole.log(msg);\n',
      "gates/dead-in-tpl-comment.mjs": "export const dead = true;\n",
      "gates/py-runner.py": [
        '"""sh gates/from-py-docstring.sh"""',
        "import subprocess",
        "subprocess.run(",
        '    """sh gates/from-py-multiline.sh""",',
        "    shell=True,",
        ")",
      ].join("\n"),
      "gates/from-py-multiline.sh": "#!/bin/sh\nexit 0\n",
      "gates/from-py-docstring.sh": "#!/bin/sh\nexit 0\n",
      "package.json": JSON.stringify({
        scripts: {
          a: "node gates/tpl-live.mjs",
          b: "python gates/py-runner.py",
        },
      }),
    });
    try {
      const report = checkGateInventory({ root: dir });
      assert.equal(report.ok, false);
      assert.deepEqual(report.liveGates.sort(), ["gates/from-py-multiline.sh", "gates/py-runner.py", "gates/tpl-live.mjs"]);
      assert.deepEqual(report.deadGates.sort(), ["gates/dead-in-tpl-comment.mjs", "gates/from-py-docstring.sh"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
