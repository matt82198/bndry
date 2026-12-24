import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(PKG_DIR, "cli", "bndry-test-isolation.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const SUITE_FAKE_PARENT_HOME = makeTempDir("bndry-iso-suite-parent-");
process.on("exit", () => {
  try {
    rmDir(SUITE_FAKE_PARENT_HOME);
  } catch {}
});

const SCRUBBED_GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
  "GIT_SUPER_PREFIX",
]);

function cleanTestEnv(extraEnv = {}, { preserveGitVars = false } = {}) {
  const next = { ...process.env };
  if (!preserveGitVars) {
    for (const k of Object.keys(next)) {
      if (SCRUBBED_GIT_ENV_KEYS.has(k.toUpperCase())) delete next[k];
    }
  }
  const safeHome = SUITE_FAKE_PARENT_HOME;
  Object.assign(next, {
    HOME: safeHome,
    USERPROFILE: safeHome,
    XDG_CONFIG_HOME: path.join(safeHome, ".config"),
    XDG_DATA_HOME: path.join(safeHome, ".local", "share"),
    XDG_STATE_HOME: path.join(safeHome, ".local", "state"),
    XDG_CACHE_HOME: path.join(safeHome, ".cache"),
    APPDATA: path.join(safeHome, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(safeHome, "AppData", "Local"),
    CLAUDE_CONFIG_DIR: path.join(safeHome, ".claude"),
    GIT_CONFIG_GLOBAL: path.join(safeHome, ".gitconfig"),
  });
  for (const [k, v] of Object.entries(extraEnv)) {
    if (!preserveGitVars && SCRUBBED_GIT_ENV_KEYS.has(k.toUpperCase())) continue;
    next[k] = v;
  }
  return next;
}

function isInsideDir(childPath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertFailedClosedExit(res, label) {
  assert.equal(res.error, undefined, `${label}: spawn must complete without error (${res.error?.message})`);
  assert.equal(res.signal, null, `${label}: process must not be killed by signal (${res.signal})`);
  assert.equal(typeof res.status, "number", `${label}: exit status must be numeric`);
  assert.notEqual(res.status, 0, `${label}: must exit non-zero`);
  assert.match(res.stderr, /FAIL-CLOSED/, `${label}: stderr must report FAIL-CLOSED`);
}

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: opts.cwd ?? PKG_DIR,
    env: opts.rawEnv ?? cleanTestEnv(opts.env ?? {}),
    encoding: "utf8",
    timeout: 30_000,
  });
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanTestEnv({ GIT_TERMINAL_PROMPT: "0", ...extraEnv }),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function setupBareAndClone(baseDir) {
  const bareDir = path.join(baseDir, "origin.git");
  const workDir = path.join(baseDir, "work");
  const emptyGitCfg = path.join(baseDir, "empty-gitconfig");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(emptyGitCfg, "", "utf8");
  const gitEnv = { GIT_CONFIG_GLOBAL: emptyGitCfg };
  git(bareDir, ["init", "--bare"], gitEnv);
  git(workDir, ["init", "-b", "main"], gitEnv);
  git(workDir, ["remote", "add", "origin", bareDir], gitEnv);
  fs.writeFileSync(path.join(workDir, "README.txt"), "hello\n", "utf8");
  git(workDir, ["add", "README.txt"], gitEnv);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], gitEnv);
  git(workDir, ["push", "-u", "origin", "main"], gitEnv);
  return { bareDir, workDir };
}

test("T1: isolates HOME/USERPROFILE/XDG_CONFIG_HOME/APPDATA/LOCALAPPDATA/GIT_CONFIG_GLOBAL, passes exit code, cleans up", () => {
  const tmp = makeTempDir("bndry-iso-t1-");
  const parentHome = path.join(tmp, "parent-home");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const reportFile = path.join(tmp, "child-env.json");
  fs.mkdirSync(parentHome, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    const childScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const report = ${JSON.stringify(reportFile)};`,
      `const parentHome = ${JSON.stringify(parentHome)};`,
      "const realHome = fs.realpathSync(process.env.HOME);",
      "const inside = (p) => { const r = path.relative(realHome, fs.realpathSync(p)); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };",
      "if (path.resolve(process.env.HOME) !== path.resolve(parentHome)) {",
      "  fs.writeFileSync(path.join(process.env.HOME, 'ephemeral.txt'), 'temp');",
      "}",
      "fs.writeFileSync(report, JSON.stringify({",
      "  HOME: process.env.HOME,",
      "  USERPROFILE: process.env.USERPROFILE,",
      "  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,",
      "  APPDATA: process.env.APPDATA,",
      "  LOCALAPPDATA: process.env.LOCALAPPDATA,",
      "  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,",
      "  xdgInside: inside(process.env.XDG_CONFIG_HOME),",
      "  appDataInside: inside(process.env.APPDATA),",
      "  localAppDataInside: inside(process.env.LOCALAPPDATA),",
      "  gitConfigInside: inside(process.env.GIT_CONFIG_GLOBAL),",
      "  gitConfigExists: fs.existsSync(process.env.GIT_CONFIG_GLOBAL),",
      "  gitConfigContent: fs.readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8'),",
      "}));",
    ].join(" ");

    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", childScript,
    ], { env: { HOME: parentHome, USERPROFILE: parentHome } });
    assert.equal(res.status, 0, `expected exit 0, stderr:\n${res.stderr}`);

    const seen = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    assert.ok(seen.HOME && seen.HOME !== parentHome && seen.HOME !== fakeHome && seen.HOME !== os.homedir(), "HOME must be a throwaway dir");
    assert.equal(fs.existsSync(path.join(parentHome, "ephemeral.txt")), false, "parent HOME must never be written");
    assert.equal(seen.USERPROFILE, seen.HOME);
    assert.equal(seen.xdgInside, true, "XDG_CONFIG_HOME must resolve inside throwaway home");
    assert.equal(seen.appDataInside, true, "APPDATA must resolve inside throwaway home");
    assert.equal(seen.localAppDataInside, true, "LOCALAPPDATA must resolve inside throwaway home");
    assert.equal(seen.gitConfigInside, true, "GIT_CONFIG_GLOBAL must resolve inside throwaway home");
    assert.equal(isInsideDir(seen.XDG_CONFIG_HOME, seen.HOME), true);
    assert.equal(isInsideDir(seen.APPDATA, seen.HOME), true);
    assert.equal(isInsideDir(seen.LOCALAPPDATA, seen.HOME), true);
    assert.equal(isInsideDir(seen.GIT_CONFIG_GLOBAL, seen.HOME), true);
    assert.equal(seen.gitConfigExists, true);
    assert.equal(seen.gitConfigContent, "");
    assert.equal(fs.existsSync(seen.HOME), false, "throwaway home must be removed after exit");

    const nonZero = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", "process.exit(42);",
    ]);
    assert.equal(nonZero.status, 42, "wrapper must pass through child exit code 42");
  } finally {
    rmDir(tmp);
  }
});

test("T2: home tripwire fails closed and names changed path when child mutates real-home stand-in", () => {
  const tmp = makeTempDir("bndry-iso-t2-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".config", "git"), { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".claude", "settings.json"), '{"ok":true}\n', "utf8");
  fs.writeFileSync(path.join(fakeHome, ".gitconfig"), "[user]\n\tname = Original\n", "utf8");
  fs.writeFileSync(path.join(fakeHome, ".config", "git", "ignore"), "*.log\n", "utf8");

  try {
    // 2a: clean run writing only inside isolated HOME passes
    const clean = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", "require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'ok.txt'), 'ok');",
    ]);
    assert.equal(clean.status, 0, `clean run should exit 0, stderr:\n${clean.stderr}`);

    // 2b: child creates a watched config file inside real-home stand-in ~/.claude and exits 0 -> wrapper MUST fail non-zero
    const leakedPath = path.join(fakeHome, ".claude", "CLAUDE.md");
    const leakCreate = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(leakedPath)}, 'oops'); process.exit(0);`,
    ]);
    assert.notEqual(leakCreate.status, 0, "wrapper MUST exit non-zero on ~/.claude/CLAUDE.md leak");
    assert.match(leakCreate.stderr, /CLAUDE\.md/, "stderr must name the leaked path");

    // 2c: child modifies ~/.gitconfig and exits 0 -> wrapper MUST fail non-zero
    const gitconfigPath = path.join(fakeHome, ".gitconfig");
    const leakMod = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(gitconfigPath)}, '# mutated\\n');`,
    ]);
    assert.notEqual(leakMod.status, 0, "wrapper MUST exit non-zero on ~/.gitconfig modification");
    assert.match(leakMod.stderr, /\.gitconfig/, "stderr must name .gitconfig");

    // 2d: child deletes ~/.config/git/ignore and exits 0 -> wrapper MUST fail non-zero
    const ignorePath = path.join(fakeHome, ".config", "git", "ignore");
    const leakDel = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').unlinkSync(${JSON.stringify(ignorePath)});`,
    ]);
    assert.notEqual(leakDel.status, 0, "wrapper MUST exit non-zero on ~/.config/git/ignore deletion");
    assert.match(leakDel.stderr, /ignore/, "stderr must name deleted file");

    // 2e: configurable --watch path detects creation of previously absent file
    const customFile = path.join(fakeHome, ".custom-watched");
    const leakCustom = runCli([
      "--profile-dir", fakeHome,
      "--watch", ".custom-watched",
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(customFile)}, 'created');`,
    ]);
    assert.notEqual(leakCustom.status, 0, "wrapper MUST exit non-zero on watched path creation");
    assert.match(leakCustom.stderr, /\.custom-watched/, "stderr must name custom watched path");
  } finally {
    rmDir(tmp);
  }
});

test("T3: remote tripwire fails closed and names new or moved refs on a local bare remote", () => {
  const tmp = makeTempDir("bndry-iso-t3-");
  const fakeHome = path.join(tmp, "real-home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const { workDir } = setupBareAndClone(tmp);

  try {
    // 3a: clean run leaves remote untouched -> exit 0
    const clean = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", "process.exit(0);",
    ], { cwd: workDir });
    assert.equal(clean.status, 0, `clean remote run should exit 0, stderr:\n${clean.stderr}`);

    // 3b: child pushes a new branch to local bare remote and exits 0 -> wrapper MUST fail non-zero
    const pushNew = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      "git", "push", "origin", "HEAD:refs/heads/leaked-test-branch",
    ], { cwd: workDir });
    assert.notEqual(pushNew.status, 0, "wrapper MUST exit non-zero when child pushes a new remote branch");
    assert.match(pushNew.stderr, /refs\/heads\/leaked-test-branch/, "stderr must name the new remote ref");

    // 3c: child moves an existing remote branch (main) and exits 0 -> wrapper MUST fail non-zero
    const moveScript = [
      "const { execFileSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      "fs.appendFileSync('README.txt', 'more\\n');",
      "execFileSync('git', ['add', 'README.txt'], { stdio: 'inherit' });",
      "execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'move'], { stdio: 'inherit' });",
      "execFileSync('git', ['push', 'origin', 'main'], { stdio: 'inherit' });",
    ].join(" ");
    const pushMove = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", moveScript,
    ], { cwd: workDir });
    assert.notEqual(pushMove.status, 0, "wrapper MUST exit non-zero when child moves an existing remote ref");
    assert.match(pushMove.stderr, /refs\/heads\/main/, "stderr must name the moved remote ref");
  } finally {
    rmDir(tmp);
  }
});

test("T4: no remote configured reports SKIPPED explicitly, never a silent pass", () => {
  const tmp = makeTempDir("bndry-iso-t4-");
  const fakeHome = path.join(tmp, "real-home");
  const repoNoRemote = path.join(tmp, "repo-no-remote");
  const nonGitDir = path.join(tmp, "non-git");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(repoNoRemote, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  git(repoNoRemote, ["init", "-b", "main"]);

  try {
    const resRepo = runCli([
      "--profile-dir", fakeHome,
      "--repo", repoNoRemote,
      "--",
      process.execPath, "-e", "process.exit(0);",
    ]);
    assert.equal(resRepo.status, 0, `no-remote repo should exit 0, stderr:\n${resRepo.stderr}`);
    assert.match(resRepo.stdout + resRepo.stderr, /SKIPPED/, "must explicitly report SKIPPED when no remote is configured");

    const resNonGit = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", "process.exit(0);",
    ]);
    assert.equal(resNonGit.status, 0);
    assert.match(resNonGit.stdout + resNonGit.stderr, /SKIPPED/, "must explicitly report SKIPPED outside a git repo");
  } finally {
    rmDir(tmp);
  }
});

test("T5: fails closed when a tripwire cannot read its own baseline or CLI args are invalid", async () => {
  const { snapshotHomePaths } = await import("./cli/bndry-test-isolation.mjs");
  const tmp = makeTempDir("bndry-iso-t5-");
  const fakeHome = path.join(tmp, "real-home");
  const brokenRepo = path.join(tmp, "broken-remote-repo");
  const marker = path.join(tmp, "child-ran.marker");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(brokenRepo, { recursive: true });
  git(brokenRepo, ["init", "-b", "main"]);
  git(brokenRepo, ["remote", "add", "origin", path.join(tmp, "nonexistent-origin.git")]);

  try {
    // 5a: configured remote is unreadable -> MUST fail closed without running child
    const brokenRemote = runCli([
      "--profile-dir", fakeHome,
      "--repo", brokenRepo,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assertFailedClosedExit(brokenRemote, "unreadable remote baseline");
    assert.doesNotMatch(brokenRemote.stdout + brokenRemote.stderr, /SKIPPED/, "broken configured remote must NOT report SKIPPED");
    assert.equal(fs.existsSync(marker), false, "child must not run when baseline fails closed");

    // 5b: deterministic unit check for unreadable home baseline (works even under root on Linux CI)
    const badSnap = snapshotHomePaths(fakeHome, [".gitconfig"], {
      statSync(p) {
        if (path.resolve(p) === path.resolve(fakeHome)) return { isDirectory: () => true };
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      },
      lstatSync() {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      },
    });
    assert.equal(badSnap.ok, false);
    assert.match(badSnap.error, /\.gitconfig/);

    // 5c: live OS-level unreadable home file check (Windows ACL / non-root POSIX chmod)
    const canDenyRead = process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() !== 0);
    if (canDenyRead) {
      const secretCfg = path.join(fakeHome, ".gitconfig");
      fs.writeFileSync(secretCfg, "[user]\n\tname = Locked\n", "utf8");
      const user = process.env.USERNAME || "";
      try {
        if (process.platform === "win32") {
          execFileSync("icacls", [secretCfg, "/deny", `${user}:(R,RD)`], { stdio: "pipe" });
        } else {
          fs.chmodSync(secretCfg, 0o000);
        }
        const unreadableHome = runCli([
          "--profile-dir", fakeHome,
          "--repo", tmp,
          "--",
          process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
        ]);
        assert.notEqual(unreadableHome.status, 0, "unreadable home baseline MUST fail closed");
        assert.match(unreadableHome.stderr, /\.gitconfig/, "stderr must name unreadable baseline path");
        assert.equal(fs.existsSync(marker), false, "child must not run when home baseline is unreadable");
      } finally {
        if (process.platform === "win32") {
          try { execFileSync("icacls", [secretCfg, "/remove:d", user], { stdio: "pipe" }); } catch {}
        } else {
          try { fs.chmodSync(secretCfg, 0o600); } catch {}
        }
      }
    }

    // 5d: missing -- separator fails with exit code 2
    const badUsage = runCli(["echo", "hi"]);
    assert.equal(badUsage.status, 2);
  } finally {
    rmDir(tmp);
  }
});

test("T6: hooks/register.js plugin contract holds and package has zero internal/project leaks", async () => {
  const mod = await import("./hooks/register.js");
  assert.equal(typeof mod.register, "function");
  assert.ok(Object.isFrozen(mod.CAPABILITIES) && mod.CAPABILITIES.length > 0);

  const handlers = [];
  mod.register((event, matchOrFn, maybeFn) => {
    if (typeof matchOrFn === "function") handlers.push({ event, fn: matchOrFn });
    else handlers.push({ event, match: matchOrFn, fn: maybeFn });
  });
  assert.ok(handlers.some((h) => h.event === "tool.describe" && h.match?.tool === "Bash"));
  assert.ok(handlers.some((h) => h.event === "tool.describe" && h.match?.tool === "PowerShell"));
  assert.ok(handlers.some((h) => h.event === "tool.describe" && h.match?.tool === "Agent"));
  assert.ok(handlers.some((h) => h.event === "tool.describe" && h.match?.tool === "Task"));

  const core = { plugin: "engine", tier: "core" };
  const bashFn = handlers.find((h) => h.event === "tool.describe" && h.match?.tool === "Bash").fn;
  const agentFn = handlers.find((h) => h.event === "tool.describe" && h.match?.tool === "Agent").fn;

  const first = await bashFn({}, { tool: "Bash", provider: core }, async () => ({ description: "Core", isDeferred: false }));
  const firstDesc = first.description;
  assert.match(firstDesc, /bndry-test-isolation/);
  assert.equal(first.isDeferred, false);
  const second = await bashFn({}, { tool: "Bash", provider: core }, async () => ({ ...first }));
  assert.equal(second.description, firstDesc, "tool.describe must be idempotent");
  assert.equal(second.description, `Core\n\n${mod.SHELL_ISOLATION_HINT}`);

  const agentRes = await agentFn({}, { tool: "Agent", provider: core }, async () => ({ description: "Core Agent", isDeferred: false }));
  assert.equal(agentRes.isDeferred, true, "Agent must stay deferred");

  const nonCore = { description: "Keep", isDeferred: false };
  assert.equal(await bashFn({}, { tool: "Bash", provider: { plugin: "mcp", tier: "core" } }, async () => nonCore), nonCore);
  assert.equal(await bashFn({}, { tool: "Bash" }, async () => nonCore), nonCore);
  assert.equal(await bashFn({}, { tool: "Bash", provider: core }, async () => null), null);

  // Verify zero stray internal/project references across all files in plugins/test-isolation/
  const forbidden = [
    "ae" + "sop",
    "conduc" + "tor3",
    "ui-in" + "box",
    "C:\\" + "Users",
    "/Us" + "ers/",
    "-home" + "-root",
  ];
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  for (const file of walk(PKG_DIR)) {
    const text = fs.readFileSync(file, "utf8").toLowerCase();
    for (const needle of forbidden) {
      assert.equal(text.includes(needle.toLowerCase()), false, `${path.relative(PKG_DIR, file)} must not contain ${needle}`);
    }
  }
});

test("T7: Windows .cmd/.bat shim execution preserves spaced args, blocks cmd.exe injection, uses env.PATH, no DEP0190", async () => {
  const mod = await import("./cli/bndry-test-isolation.mjs");
  assert.equal(typeof mod.quoteWindowsCmdArg, "function");
  assert.equal(typeof mod.buildWindowsCmdLine, "function");
  assert.equal(typeof mod.resolveWindowsShim, "function");

  assert.throws(() => mod.quoteWindowsCmdArg("bad\narg"), /control|newline|invalid/i);
  assert.throws(() => mod.quoteWindowsCmdArg("bad\rarg"), /control|newline|invalid/i);
  assert.throws(() => mod.quoteWindowsCmdArg("bad\0arg"), /control|newline|invalid/i);
  assert.throws(() => mod.quoteWindowsCmdArg('a"&echo pwn&"'), /double-quote|control|invalid/i);

  const quotedMeta = mod.quoteWindowsCmdArg("foo & echo INJECTED_PWN");
  assert.ok(quotedMeta.startsWith('"') && quotedMeta.endsWith('"'));

  const tmp = makeTempDir("bndry-iso-t7-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const binDir = path.join(tmp, "custom-bin");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  try {
    const shimPath = path.join(binDir, "echo-args.cmd");
    fs.writeFileSync(
      shimPath,
      `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
      "utf8",
    );

    const customEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` };
    if (process.platform === "win32") {
      assert.equal(
        path.resolve(mod.resolveWindowsShim("echo-args", customEnv)),
        path.resolve(shimPath),
        "must resolve .cmd shim via passed env.PATH",
      );

      const res = runCli([
        "--profile-dir", fakeHome,
        "--repo", nonGitDir,
        "--",
        "echo-args",
        "hello world",
        "foo & echo INJECTED_PWN",
      ], { env: customEnv });
      assert.equal(res.status, 0, `expected exit 0, stderr:\n${res.stderr}`);
      assert.doesNotMatch(res.stderr, /DEP0190/, "must not emit Node DEP0190 warning");
      assert.doesNotMatch(res.stdout, /^INJECTED_PWN$/m, "cmd.exe metacharacters must not execute");
      const received = JSON.parse(res.stdout.trim());
      assert.deepEqual(received, ["hello world", "foo & echo INJECTED_PWN"]);

      const resQuote = runCli([
        "--profile-dir", fakeHome,
        "--repo", nonGitDir,
        "--",
        "echo-args",
        'a"&echo INJECTED_QUOTE_PWN&"',
      ], { env: customEnv });
      assert.notEqual(resQuote.status, 0, "embedded double quote in .cmd arg MUST fail closed");
      assert.doesNotMatch(resQuote.stdout, /INJECTED_QUOTE_PWN/, "embedded double quote must not execute cmd.exe payload");
      assert.match(resQuote.stderr, /FAIL-CLOSED/, "stderr must report FAIL-CLOSED on embedded double quote");
    }
  } finally {
    rmDir(tmp);
  }
});

test("T8: fails closed when --repo does not exist or is not a directory (never SKIPPED)", () => {
  const tmp = makeTempDir("bndry-iso-t8-");
  const fakeHome = path.join(tmp, "real-home");
  const missingRepo = path.join(tmp, "definitely-does-not-exist");
  const fileNotDir = path.join(tmp, "plain-file.txt");
  const marker = path.join(tmp, "child-ran.marker");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(fileNotDir, "hi", "utf8");

  try {
    const resMissing = runCli([
      "--profile-dir", fakeHome,
      "--repo", missingRepo,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assertFailedClosedExit(resMissing, "nonexistent --repo");
    assert.doesNotMatch(resMissing.stdout + resMissing.stderr, /SKIPPED/, "nonexistent --repo must NOT report SKIPPED");
    assert.equal(fs.existsSync(marker), false, "child must not run when --repo is missing");

    const resFile = runCli([
      "--profile-dir", fakeHome,
      "--repo", fileNotDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assertFailedClosedExit(resFile, "file --repo");
    assert.equal(fs.existsSync(marker), false, "child must not run when --repo is a file");
  } finally {
    rmDir(tmp);
  }
});

test("T9: fails closed when --profile-dir does not exist or is not a directory", () => {
  const tmp = makeTempDir("bndry-iso-t9-");
  const missingHome = path.join(tmp, "does-not-exist-home");
  const fileHome = path.join(tmp, "home-file.txt");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const marker = path.join(tmp, "child-ran.marker");
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.writeFileSync(fileHome, "not-a-dir", "utf8");

  try {
    const resMissing = runCli([
      "--profile-dir", missingHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assertFailedClosedExit(resMissing, "nonexistent --profile-dir");
    assert.match(resMissing.stderr, /--profile-dir/, "stderr must name --profile-dir");
    assert.equal(fs.existsSync(marker), false, "child must not run when --profile-dir is missing");

    const resFile = runCli([
      "--profile-dir", fileHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assertFailedClosedExit(resFile, "file --profile-dir");
    assert.equal(fs.existsSync(marker), false, "child must not run when --profile-dir is a file");
  } finally {
    rmDir(tmp);
  }
});

test("T10: isolates CLAUDE_CONFIG_DIR, XDG_DATA/STATE/CACHE_HOME, HOMEDRIVE/HOMEPATH, and sets GIT_CONFIG_NOSYSTEM=1", () => {
  const tmp = makeTempDir("bndry-iso-t10-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const reportFile = path.join(tmp, "env-report.json");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    const parentEnv = {
      ...process.env,
      CLAUDE_CONFIG_DIR: path.join(fakeHome, ".claude"),
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
      XDG_STATE_HOME: path.join(fakeHome, ".local", "state"),
      XDG_CACHE_HOME: path.join(fakeHome, ".cache"),
      HOMEDRIVE: "Z:",
      HOMEPATH: "\\leaked-parent-home",
    };
    const script = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({`,
      "  HOME: process.env.HOME,",
      "  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,",
      "  XDG_DATA_HOME: process.env.XDG_DATA_HOME,",
      "  XDG_STATE_HOME: process.env.XDG_STATE_HOME,",
      "  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,",
      "  HOMEDRIVE: process.env.HOMEDRIVE,",
      "  HOMEPATH: process.env.HOMEPATH,",
      "  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,",
      "}));",
    ].join(" ");
    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", script,
    ], { env: parentEnv });
    assert.equal(res.status, 0, `expected exit 0, stderr:\n${res.stderr}`);
    const seen = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    assert.equal(seen.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(seen.CLAUDE_CONFIG_DIR, path.join(seen.HOME, ".claude"));
    assert.equal(seen.XDG_DATA_HOME, path.join(seen.HOME, ".local", "share"));
    assert.equal(seen.XDG_STATE_HOME, path.join(seen.HOME, ".local", "state"));
    assert.equal(seen.XDG_CACHE_HOME, path.join(seen.HOME, ".cache"));
    assert.notEqual(seen.HOMEDRIVE, "Z:");
    assert.notEqual(seen.HOMEPATH, "\\leaked-parent-home");
    if (process.platform === "win32") {
      assert.equal(`${seen.HOMEDRIVE}${seen.HOMEPATH}`, seen.HOME);
    }
  } finally {
    rmDir(tmp);
  }
});

test("T11: remote tripwire passes -- before remoteName and detects leaked refs/tags/*", async () => {
  const { snapshotRemoteHeads } = await import("./cli/bndry-test-isolation.mjs");
  const tmp = makeTempDir("bndry-iso-t11-");
  const fakeHome = path.join(tmp, "real-home");
  const pushOkMarker = path.join(tmp, "tag-push-ok.marker");
  fs.mkdirSync(fakeHome, { recursive: true });
  const { bareDir, workDir } = setupBareAndClone(tmp);

  try {
    // 11a: unconfigured dash-prefixed remote is SKIPPED, AND configured dash-prefixed remote resolves refs cleanly via --
    const dashRes = snapshotRemoteHeads(workDir, "--help", cleanTestEnv());
    assert.equal(dashRes.status, "skipped");
    git(workDir, ["config", "remote.-dash-origin.url", bareDir]);
    const configuredDash = snapshotRemoteHeads(workDir, "-dash-origin", cleanTestEnv());
    assert.equal(configuredDash.status, "ok", `configured dash-prefixed remote must succeed: ${configuredDash.error}`);
    assert.match(configuredDash.refs["refs/heads/main"], /^[0-9a-f]{40,64}$/);

    // 11b: pushing a tag to the local bare remote fails closed and names refs/tags/leaked-tag
    const tagPushScript = [
      "const { execFileSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      "execFileSync('git', ['tag', 'leaked-tag'], { stdio: 'inherit' });",
      "execFileSync('git', ['push', 'origin', 'refs/tags/leaked-tag'], { stdio: 'inherit' });",
      `fs.writeFileSync(${JSON.stringify(pushOkMarker)}, 'pushed');`,
    ].join(" ");
    const tagRes = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", tagPushScript,
    ], { cwd: workDir });
    assert.equal(fs.existsSync(pushOkMarker), true, "child tag push must have succeeded");
    const bareTagSha = git(bareDir, ["rev-parse", "--verify", "refs/tags/leaked-tag"]).trim();
    assert.match(bareTagSha, /^[0-9a-f]{40,64}$/, "tag must actually exist in bare remote");
    assert.notEqual(tagRes.status, 0, "pushing a tag to remote MUST fail closed");
    assert.match(
      tagRes.stderr,
      /\[bndry-test-isolation\] remote-tripwire \(origin\): new ref refs\/tags\/leaked-tag/,
      "stderr must emit tripwire diagnostic naming leaked tag ref",
    );
  } finally {
    rmDir(tmp);
  }
});

test("T12: home tripwire catches writes through symlinked/junction watch targets and nested symlinks with cycle guard", () => {
  const tmp = makeTempDir("bndry-iso-t12-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const dotfilesClaude = path.join(tmp, "dotfiles-claude");
  const nestedTarget = path.join(tmp, "nested-target");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(dotfilesClaude, { recursive: true });
  fs.mkdirSync(nestedTarget, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".config", "git"), { recursive: true });
  fs.writeFileSync(path.join(dotfilesClaude, "settings.json"), '{"ok":true}\n', "utf8");
  fs.writeFileSync(path.join(nestedTarget, "rules.txt"), "v1\n", "utf8");

  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(dotfilesClaude, path.join(fakeHome, ".claude"), linkType);
  fs.symlinkSync(nestedTarget, path.join(fakeHome, ".config", "git", "linked"), linkType);
  // Create a cycle back to dotfilesClaude inside dotfilesClaude
  fs.symlinkSync(dotfilesClaude, path.join(dotfilesClaude, "self-loop"), linkType);

  try {
    // Clean run succeeds even with symlinked watch target + nested symlink + cycle
    const clean = runCli([
      "--profile-dir", fakeHome,
      "--watch", ".claude,.config/git",
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", "process.exit(0);",
    ]);
    assert.equal(clean.status, 0, `clean symlink run should exit 0, stderr:\n${clean.stderr}`);

    // Write through top-level symlinked ~/.claude -> MUST fail closed
    const topLeak = path.join(fakeHome, ".claude", "leaked-via-link.txt");
    const resTop = runCli([
      "--profile-dir", fakeHome,
      "--watch", ".claude,.config/git",
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(topLeak)}, 'pwn');`,
    ]);
    assert.notEqual(resTop.status, 0, "write through symlinked ~/.claude MUST fail closed");
    assert.match(resTop.stderr, /leaked-via-link\.txt/, "stderr must name leaked file");

    // Modify file inside nested symlinked dir -> MUST fail closed
    const nestedFile = path.join(nestedTarget, "rules.txt");
    const resNested = runCli([
      "--profile-dir", fakeHome,
      "--watch", ".claude,.config/git",
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(nestedFile)}, 'v2\\n');`,
    ]);
    assert.notEqual(resNested.status, 0, "write through nested symlink MUST fail closed");
    assert.match(resNested.stderr, /rules\.txt/, "stderr must name modified nested file");

    // Default watch paths also catch writes to ~/.claude/settings.json through symlinked ~/.claude
    const linkedSettings = path.join(fakeHome, ".claude", "settings.json");
    const resDefaultLink = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(linkedSettings)}, '// mutated\\n');`,
    ]);
    assert.notEqual(resDefaultLink.status, 0, "default watch MUST catch settings.json mutation through symlinked ~/.claude");
    assert.match(resDefaultLink.stderr, /settings\.json/, "stderr must name settings.json");
  } finally {
    rmDir(tmp);
  }
});

test("T13: default watch list ignores live-session writes under ~/.claude while catching durable config clobbers", () => {
  const tmp = makeTempDir("bndry-iso-t13-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  fs.mkdirSync(path.join(fakeHome, ".claude", "projects", "proj-1"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".claude", "todos"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".claude", "shell-snapshots"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".config", "git"), { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const settingsPath = path.join(fakeHome, ".claude", "settings.json");
  const settingsLocalPath = path.join(fakeHome, ".claude", "settings.local.json");
  const claudeMdPath = path.join(fakeHome, ".claude", "CLAUDE.md");
  const transcriptPath = path.join(fakeHome, ".claude", "projects", "proj-1", "transcript.jsonl");
  const todoPath = path.join(fakeHome, ".claude", "todos", "session-1.json");
  const snapNewPath = path.join(fakeHome, ".claude", "shell-snapshots", "snap-2.sh");
  const historyPath = path.join(fakeHome, ".claude", "history.jsonl");

  fs.writeFileSync(settingsPath, '{"ok":true}\n', "utf8");
  fs.writeFileSync(claudeMdPath, "# rules\n", "utf8");
  fs.writeFileSync(transcriptPath, '{"turn":1}\n', "utf8");
  fs.writeFileSync(todoPath, '[{"id":1}]\n', "utf8");
  fs.writeFileSync(path.join(fakeHome, ".claude", "shell-snapshots", "snap-1.sh"), "# snap 1\n", "utf8");
  fs.writeFileSync(path.join(fakeHome, ".gitconfig"), "[user]\n\tname = Original\n", "utf8");
  fs.writeFileSync(path.join(fakeHome, ".config", "git", "ignore"), "*.log\n", "utf8");

  try {
    // 13a: concurrent live-session writes under ~/.claude do NOT trip the default home tripwire
    const liveSessionScript = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(transcriptPath)}, '{"turn":2}\\n');`,
      `fs.writeFileSync(${JSON.stringify(todoPath)}, '[{"id":1,"done":true}]\\n');`,
      `fs.writeFileSync(${JSON.stringify(snapNewPath)}, '# snap 2\\n');`,
      `fs.appendFileSync(${JSON.stringify(historyPath)}, '{"cmd":"test"}\\n');`,
    ].join(" ");
    const liveRes = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", liveSessionScript,
    ]);
    assert.equal(liveRes.status, 0, `live-session writes under ~/.claude must not trip default watch, stderr:\n${liveRes.stderr}`);

    // 13b: clobbering ~/.claude/settings.json MUST still fail closed
    const modSettings = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(settingsPath)}, '// clobbered\\n');`,
    ]);
    assert.notEqual(modSettings.status, 0, "modifying ~/.claude/settings.json MUST fail closed");
    assert.match(modSettings.stderr, /settings\.json/, "stderr must name settings.json");

    // 13c: creating ~/.claude/settings.local.json MUST fail closed
    const createLocal = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(settingsLocalPath)}, '{"local":true}\\n');`,
    ]);
    assert.notEqual(createLocal.status, 0, "creating ~/.claude/settings.local.json MUST fail closed");
    assert.match(createLocal.stderr, /settings\.local\.json/, "stderr must name settings.local.json");

    // 13d: modifying ~/.claude/CLAUDE.md MUST fail closed
    const modClaudeMd = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(claudeMdPath)}, 'leaked\\n');`,
    ]);
    assert.notEqual(modClaudeMd.status, 0, "modifying ~/.claude/CLAUDE.md MUST fail closed");
    assert.match(modClaudeMd.stderr, /CLAUDE\.md/, "stderr must name CLAUDE.md");
  } finally {
    rmDir(tmp);
  }
});

test("T14: Windows .cmd/.bat quoting doubles backslashes before injected quotes when escaping % or !", async () => {
  const { quoteWindowsCmdArg } = await import("./cli/bndry-test-isolation.mjs");

  assert.equal(quoteWindowsCmdArg("C:\\a\\%b"), '"C:\\a\\\\"^%"b"');
  assert.equal(quoteWindowsCmdArg("C:\\a\\\\%b"), '"C:\\a\\\\\\\\"^%"b"');
  assert.equal(quoteWindowsCmdArg("C:\\a\\!b"), '"C:\\a\\\\"^!"b"');

  if (process.platform === "win32") {
    const tmp = makeTempDir("bndry-iso-t14-");
    const fakeHome = path.join(tmp, "real-home");
    const nonGitDir = path.join(tmp, "not-a-repo");
    const binDir = path.join(tmp, "custom-bin");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    try {
      const shimPath = path.join(binDir, "echo-args.cmd");
      fs.writeFileSync(
        shimPath,
        `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
        "utf8",
      );
      const customEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` };
      const trickyArgs = [
        "C:\\a\\%b",
        "C:\\a\\\\%b",
        "\\% x",
        "C:\\a\\%PATH%\\b",
        "C:\\a\\!b",
        "\\! x",
      ];
      const res = runCli([
        "--profile-dir", fakeHome,
        "--repo", nonGitDir,
        "--",
        "echo-args",
        ...trickyArgs,
      ], { env: customEnv });
      assert.equal(res.status, 0, `expected exit 0, stderr:\n${res.stderr}`);
      const received = JSON.parse(res.stdout.trim());
      assert.deepEqual(received, trickyArgs);
    } finally {
      rmDir(tmp);
    }
  }
});

test("T15: scrubs inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/GIT_COMMON_DIR/GIT_PREFIX from probes and child", () => {
  const tmp = makeTempDir("bndry-iso-t15-");
  const fakeHome = path.join(tmp, "real-home");
  const outerRepo = path.join(tmp, "outer-no-remote");
  const reportFile = path.join(tmp, "hook-env-report.json");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(outerRepo, { recursive: true });
  git(outerRepo, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(outerRepo, "outer.txt"), "outer\n", "utf8");
  git(outerRepo, ["add", "outer.txt"]);
  git(outerRepo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "outer"]);

  const { workDir } = setupBareAndClone(tmp);

  try {
    const hookEnv = cleanTestEnv({
      GIT_DIR: path.join(outerRepo, ".git"),
      GIT_WORK_TREE: outerRepo,
      GIT_INDEX_FILE: path.join(outerRepo, ".git", "index"),
      GIT_COMMON_DIR: path.join(outerRepo, ".git"),
      GIT_PREFIX: "nested/",
    }, { preserveGitVars: true });

    const childScript = [
      "const fs = require('node:fs');",
      "const { execFileSync } = require('node:child_process');",
      `fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({`,
      "  GIT_DIR: process.env.GIT_DIR ?? null,",
      "  GIT_WORK_TREE: process.env.GIT_WORK_TREE ?? null,",
      "  GIT_INDEX_FILE: process.env.GIT_INDEX_FILE ?? null,",
      "  GIT_COMMON_DIR: process.env.GIT_COMMON_DIR ?? null,",
      "  GIT_PREFIX: process.env.GIT_PREFIX ?? null,",
      "}));",
      "execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/leaked-under-hook'], { stdio: 'inherit' });",
    ].join(" ");

    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", childScript,
    ], { cwd: workDir, rawEnv: hookEnv });

    const seen = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    assert.deepEqual(seen, {
      GIT_DIR: null,
      GIT_WORK_TREE: null,
      GIT_INDEX_FILE: null,
      GIT_COMMON_DIR: null,
      GIT_PREFIX: null,
    }, "wrapper must scrub inherited git hook repository variables from child");
    assert.doesNotMatch(res.stderr, /SKIPPED/, "remote probe must inspect --repo, not outer GIT_DIR");
    assert.notEqual(res.status, 0, "push under outer GIT_DIR hook env MUST still trip remote-tripwire");
    assert.match(res.stderr, /remote-tripwire \(origin\): new ref refs\/heads\/leaked-under-hook/);
  } finally {
    rmDir(tmp);
  }
});

test("T16: CLI help documents ls-remote --refs and register.js hints name executable CLI path", async () => {
  const helpRes = runCli(["--help"]);
  assert.equal(helpRes.status, 0, `expected --help exit 0, stderr:\n${helpRes.stderr}`);
  assert.match(helpRes.stdout, /ls-remote --refs/, "--help must document ls-remote --refs");
  assert.doesNotMatch(helpRes.stdout, /ls-remote --heads/, "--help must not inaccurately say ls-remote --heads");

  const mod = await import("./hooks/register.js");
  assert.match(mod.SHELL_ISOLATION_HINT, /cli\/bndry-test-isolation\.mjs/, "SHELL_ISOLATION_HINT must name executable CLI script path");
  assert.match(mod.DELEGATION_ISOLATION_HINT, /cli\/bndry-test-isolation\.mjs/, "DELEGATION_ISOLATION_HINT must name executable CLI script path");
});

test("T17: watch paths resolve parent symlinks before .., avoid POSIX key/symlink collisions, and detect __proto__ files", async () => {
  const { snapshotHomePaths, diffHomeSnapshots } = await import("./cli/bndry-test-isolation.mjs");
  const tmp = makeTempDir("bndry-iso-t17-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const outside = path.join(tmp, "outside");
  const outsideSub = path.join(outside, "subdir");
  fs.mkdirSync(path.join(fakeHome, ".config", "git"), { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(outsideSub, { recursive: true });
  const targetCfg = path.join(outside, "real.cfg");
  fs.writeFileSync(targetCfg, "v1\n", "utf8");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outsideSub, path.join(fakeHome, "link"), linkType);

  try {
    // 17a: link/../real.cfg resolves link through filesystem -> outside/real.cfg
    const parentSymRes = runCli([
      "--profile-dir", fakeHome,
      "--watch", "link/../real.cfg",
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(targetCfg)}, 'v2\\n');`,
    ]);
    assert.notEqual(parentSymRes.status, 0, "modifying target resolved via symlink/../ MUST fail closed");
    assert.match(parentSymRes.stderr, /real\.cfg/, "stderr must name modified target");

    // 17b: POSIX literal backslash filename `a\\b` and nested `a/b` stay distinct in directory snapshots
    const makePosixMockFs = (nestedBytes) => {
      const files = new Map([
        ["/h/d/a\\b", Buffer.from("backslash-file")],
        ["/h/d/a/b", Buffer.from(nestedBytes)],
      ]);
      const dirs = new Map([
        ["/h", ["d"]],
        ["/h/d", ["a", "a\\b"]],
        ["/h/d/a", ["b"]],
      ]);
      let nextFd = 1;
      const openFds = new Map();
      const mkStat = (isDir, isFile) => ({
        isDirectory: () => isDir,
        isFile: () => isFile,
        isSymbolicLink: () => false,
        mode: 0o100644,
      });
      return {
        sep: "/",
        statSync(p) {
          if (dirs.has(p)) return mkStat(true, false);
          if (files.has(p)) return mkStat(false, true);
          const e = new Error("ENOENT"); e.code = "ENOENT"; throw e;
        },
        lstatSync(p) { return this.statSync(p); },
        realpathSync(p) { return p; },
        readdirSync(p) { return [...(dirs.get(p) || [])]; },
        openSync(p) { const fd = nextFd++; openFds.set(fd, { buf: files.get(p), pos: 0 }); return fd; },
        readSync(fd, target, offset, len) {
          const st = openFds.get(fd);
          const rem = st.buf.length - st.pos;
          if (rem <= 0) return 0;
          const n = Math.min(len, rem);
          st.buf.copy(target, offset, st.pos, st.pos + n);
          st.pos += n;
          return n;
        },
        closeSync(fd) { openFds.delete(fd); },
      };
    };
    const bPosix = snapshotHomePaths("/h", ["d"], makePosixMockFs("v1"));
    const aPosix = snapshotHomePaths("/h", ["d"], makePosixMockFs("v2"));
    assert.equal(bPosix.ok, true);
    assert.equal(aPosix.ok, true);
    const posixDiff = diffHomeSnapshots(bPosix.targets, aPosix.targets);
    assert.ok(posixDiff.length > 0, "modifying nested a/b alongside a\\b must be detected");

    // 17c: symlink `config` and sibling file `config->` do not collide in directory snapshots
    const makeSymlinkCollisionFs = (linkedContent) => {
      const files = new Map([
        ["/h/d/config", Buffer.from(linkedContent)],
        ["/h/d/config->", Buffer.from("ordinary-file")],
      ]);
      let nextFd = 1;
      const openFds = new Map();
      return {
        sep: "/",
        statSync(p) {
          if (p === "/h" || p === "/h/d") return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
          if (files.has(p)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
          const e = new Error("ENOENT"); e.code = "ENOENT"; throw e;
        },
        lstatSync(p) {
          if (p === "/h/d/config") return { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true };
          return this.statSync(p);
        },
        readlinkSync(p) { if (p === "/h/d/config") return "/elsewhere/real.conf"; throw new Error("not link"); },
        realpathSync(p) { return p; },
        readdirSync(p) { return p === "/h/d" ? ["config", "config->"] : ["d"]; },
        openSync(p) { const fd = nextFd++; openFds.set(fd, { buf: files.get(p), pos: 0 }); return fd; },
        readSync(fd, target, offset, len) {
          const st = openFds.get(fd);
          const rem = st.buf.length - st.pos;
          if (rem <= 0) return 0;
          const n = Math.min(len, rem);
          st.buf.copy(target, offset, st.pos, st.pos + n);
          st.pos += n;
          return n;
        },
        closeSync(fd) { openFds.delete(fd); },
      };
    };
    const bSym = snapshotHomePaths("/h", ["d"], makeSymlinkCollisionFs("before"));
    const aSym = snapshotHomePaths("/h", ["d"], makeSymlinkCollisionFs("after"));
    assert.equal(bSym.ok, true);
    assert.equal(aSym.ok, true);
    const symDiff = diffHomeSnapshots(bSym.targets, aSym.targets);
    assert.ok(symDiff.some((f) => /config/.test(f)), "symlink `config` target change must not be masked by sibling `config->`");

    // 17d: file literally named `__proto__` inside watched directory is detected on create and modify
    const protoPath = path.join(fakeHome, ".config", "git", "__proto__");
    const protoCreate = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(protoPath)}, 'v1');`,
    ]);
    assert.notEqual(protoCreate.status, 0, "creating __proto__ in watched dir MUST fail closed");
    assert.match(protoCreate.stderr, /__proto__/, "stderr must name __proto__");

    const protoMod = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(protoPath)}, 'v2');`,
    ]);
    assert.notEqual(protoMod.status, 0, "modifying __proto__ in watched dir MUST fail closed");
    assert.match(protoMod.stderr, /__proto__/, "stderr must name __proto__");
  } finally {
    rmDir(tmp);
  }
});

test("T18: remote tripwire monitors separate pushurl and detects pushes even if origin is retargeted to a decoy", () => {
  const tmp = makeTempDir("bndry-iso-t18-");
  const fakeHome = path.join(tmp, "real-home");
  const pushBareDir = path.join(tmp, "push-target.git");
  const decoyBareDir = path.join(tmp, "decoy.git");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(pushBareDir, { recursive: true });
  fs.mkdirSync(decoyBareDir, { recursive: true });

  const { bareDir, workDir } = setupBareAndClone(tmp);
  git(pushBareDir, ["init", "--bare"]);
  git(decoyBareDir, ["init", "--bare"]);
  git(workDir, ["push", pushBareDir, "main"]);
  git(workDir, ["push", decoyBareDir, "main"]);

  try {
    // 18a: separate pushurl catches push even though fetch url (bareDir) is untouched
    git(workDir, ["remote", "set-url", "--push", "origin", pushBareDir]);
    const pushUrlRes = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      "git", "push", "origin", "HEAD:refs/heads/leaked-via-pushurl",
    ], { cwd: workDir });
    assert.notEqual(pushUrlRes.status, 0, "push to separate pushurl MUST fail closed");
    assert.match(pushUrlRes.stderr, /refs\/heads\/leaked-via-pushurl/, "stderr must name leaked ref on pushurl");

    // Reset origin to bareDir only for 18b
    git(workDir, ["remote", "set-url", "--push", "origin", bareDir]);

    // 18b: push moves main on bareDir, then child retargets origin to decoyBareDir (which has original refs)
    const retargetScript = [
      "const { execFileSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      "fs.appendFileSync('README.txt', 'retargeted\\n');",
      "execFileSync('git', ['add', 'README.txt'], { stdio: 'inherit' });",
      "execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'retarget'], { stdio: 'inherit' });",
      "execFileSync('git', ['push', 'origin', 'main'], { stdio: 'inherit' });",
      `execFileSync('git', ['remote', 'set-url', 'origin', ${JSON.stringify(decoyBareDir)}], { stdio: 'inherit' });`,
    ].join(" ");
    const retargetRes = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", retargetScript,
    ], { cwd: workDir });
    assert.notEqual(retargetRes.status, 0, "push followed by remote set-url to decoy MUST fail closed");
    assert.match(retargetRes.stderr, /refs\/heads\/main/, "stderr must detect moved ref on retained baseline remote");
  } finally {
    rmDir(tmp);
  }
});

test("T19: Windows shim lookup resolves extensionless path-qualified commands like .\\node_modules\\.bin\\tool", async () => {
  const { resolveWindowsShim } = await import("./cli/bndry-test-isolation.mjs");
  if (process.platform !== "win32") return;

  const tmp = makeTempDir("bndry-iso-t19-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const localBin = path.join(tmp, "node_modules", ".bin");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(localBin, { recursive: true });

  try {
    const posixStub = path.join(localBin, "echo-args");
    const cmdShim = path.join(localBin, "echo-args.cmd");
    fs.writeFileSync(posixStub, "#!/bin/sh\nexit 1\n", "utf8");
    fs.writeFileSync(
      cmdShim,
      `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
      "utf8",
    );

    const relCmd = ".\\node_modules\\.bin\\echo-args";
    assert.equal(
      path.resolve(resolveWindowsShim(relCmd, process.env, tmp) || ""),
      path.resolve(cmdShim),
      "resolveWindowsShim must find adjacent .cmd for extensionless path-qualified command",
    );

    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      relCmd,
      "spaced arg",
    ], { cwd: tmp });
    assert.equal(res.status, 0, `expected exit 0 for path-qualified shim, stderr:\n${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout.trim()), ["spaced arg"]);
  } finally {
    rmDir(tmp);
  }
});

test("T20: every README Usage command launches the CLI without a bin on PATH (checkout and marketplace layouts)", () => {
  const readme = fs.readFileSync(path.join(PKG_DIR, "README.md"), "utf8");
  const usage = /^## Usage\r?\n([\s\S]*?)^## /m.exec(readme)?.[1] ?? "";
  const commands = [...usage.matchAll(/^```bash\r?\n([\s\S]*?)^```/gm)]
    .flatMap((block) => block[1].split(/\r?\n/))
    .filter((line) => line.trim() !== "");
  assert.ok(commands.length > 0, "Usage must document at least one command");

  const tmp = makeTempDir("bndry-iso-t20-");
  const fakeHome = path.join(tmp, "home");
  const checkout = path.join(tmp, "checkout");
  const nonGitDir = path.join(tmp, "not-a-repo");
  for (const root of [checkout, path.join(fakeHome, ".claude", "plugins", "marketplaces", "bndry")]) {
    fs.cpSync(path.join(PKG_DIR, "cli"), path.join(root, "plugins", "test-isolation", "cli"), { recursive: true });
  }
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    for (const line of commands) {
      const [program, ...tokens] = (line.match(/"[^"]*"|\S+/g) ?? []).map((t) =>
        t.replace(/^"|"$/g, "").replace("$HOME", fakeHome),
      );
      const sep = tokens.indexOf("--");
      assert.notEqual(sep, -1, `documented command needs "--": ${line}`);
      const probe = [
        ...tokens.slice(0, sep),
        "--profile-dir", fakeHome,
        "--repo", nonGitDir,
        "--",
        process.execPath, "-e", "process.exit(7)",
      ];
      const env = cleanTestEnv();
      const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      // Drop any directory that already holds the bin (a global or linked install); keep git reachable.
      env[pathKey] = (env[pathKey] ?? "")
        .split(path.delimiter)
        .filter((dir) => !["", ".cmd"].some((ext) => fs.existsSync(path.join(dir, `bndry-test-isolation${ext}`))))
        .join(path.delimiter);
      const res = spawnSync(program === "node" ? process.execPath : program, probe, {
        cwd: checkout,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(res.status, 7, `documented command must run: ${line}\n${res.error?.message ?? res.stderr}`);
    }
  } finally {
    rmDir(tmp);
  }
});

test("T21: fails closed when the home tripwire cannot re-read its snapshot after the run", () => {
  const tmp = makeTempDir("bndry-iso-t21-");
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').rmSync(${JSON.stringify(fakeHome)}, { recursive: true })`,
    ]);
    assertFailedClosedExit(res, "post-run home snapshot");
    assert.match(res.stderr, /FAIL-CLOSED: home-tripwire baseline error: --profile-dir is not accessible/);
  } finally {
    rmDir(tmp);
  }
});

test("T22: fails closed when the remote tripwire cannot re-read refs after the run", () => {
  const tmp = makeTempDir("bndry-iso-t22-");
  const fakeHome = path.join(tmp, "real-home");
  fs.mkdirSync(fakeHome, { recursive: true });

  try {
    const { bareDir, workDir } = setupBareAndClone(tmp);
    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e",
      `require('node:fs').renameSync(${JSON.stringify(bareDir)}, ${JSON.stringify(`${bareDir}.gone`)})`,
    ]);
    assert.equal(fs.existsSync(`${bareDir}.gone`), true, "child must have moved the remote away");
    assertFailedClosedExit(res, "post-run remote probe");
    assert.match(res.stderr, /FAIL-CLOSED: remote-tripwire: cannot read refs from 'origin'/);
  } finally {
    rmDir(tmp);
  }
});
