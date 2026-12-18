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

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: opts.cwd ?? PKG_DIR,
    env: opts.env ?? process.env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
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
  const fakeHome = path.join(tmp, "real-home");
  const nonGitDir = path.join(tmp, "not-a-repo");
  const reportFile = path.join(tmp, "child-env.json");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  try {
    const childScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const report = ${JSON.stringify(reportFile)};`,
      "fs.writeFileSync(path.join(process.env.HOME, 'ephemeral.txt'), 'temp');",
      "fs.writeFileSync(report, JSON.stringify({",
      "  HOME: process.env.HOME,",
      "  USERPROFILE: process.env.USERPROFILE,",
      "  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,",
      "  APPDATA: process.env.APPDATA,",
      "  LOCALAPPDATA: process.env.LOCALAPPDATA,",
      "  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,",
      "  gitConfigExists: fs.existsSync(process.env.GIT_CONFIG_GLOBAL),",
      "  gitConfigContent: fs.readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8'),",
      "}));",
    ].join(" ");

    const res = runCli([
      "--profile-dir", fakeHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", childScript,
    ]);
    assert.equal(res.status, 0, `expected exit 0, stderr:\n${res.stderr}`);

    const seen = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    assert.ok(seen.HOME && seen.HOME !== fakeHome && seen.HOME !== os.homedir(), "HOME must be a throwaway dir");
    assert.equal(seen.USERPROFILE, seen.HOME);
    assert.ok(seen.XDG_CONFIG_HOME.startsWith(seen.HOME), "XDG_CONFIG_HOME inside throwaway home");
    assert.ok(seen.APPDATA.startsWith(seen.HOME), "APPDATA inside throwaway home");
    assert.ok(seen.LOCALAPPDATA.startsWith(seen.HOME), "LOCALAPPDATA inside throwaway home");
    assert.ok(seen.GIT_CONFIG_GLOBAL.startsWith(seen.HOME), "GIT_CONFIG_GLOBAL inside throwaway home");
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
    assert.notEqual(brokenRemote.status, 0, "unreadable remote baseline MUST exit non-zero");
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
  assert.match(first.description, /bndry-test-isolation/);
  assert.equal(first.isDeferred, false);
  const second = await bashFn({}, { tool: "Bash", provider: core }, async () => first);
  assert.equal(second.description, first.description, "tool.describe must be idempotent");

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
    assert.notEqual(resMissing.status, 0, "nonexistent --repo MUST fail closed");
    assert.doesNotMatch(resMissing.stdout + resMissing.stderr, /SKIPPED/, "nonexistent --repo must NOT report SKIPPED");
    assert.equal(fs.existsSync(marker), false, "child must not run when --repo is missing");

    const resFile = runCli([
      "--profile-dir", fakeHome,
      "--repo", fileNotDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assert.notEqual(resFile.status, 0, "file --repo MUST fail closed");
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
    assert.notEqual(resMissing.status, 0, "nonexistent --profile-dir MUST fail closed");
    assert.match(resMissing.stderr, /--profile-dir/, "stderr must name --profile-dir");
    assert.equal(fs.existsSync(marker), false, "child must not run when --profile-dir is missing");

    const resFile = runCli([
      "--profile-dir", fileHome,
      "--repo", nonGitDir,
      "--",
      process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    ]);
    assert.notEqual(resFile.status, 0, "file --profile-dir MUST fail closed");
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
  fs.mkdirSync(fakeHome, { recursive: true });
  const { workDir } = setupBareAndClone(tmp);

  try {
    // 11a: unconfigured dash-prefixed remote name is safely SKIPPED (never parsed as git flag)
    const dashRes = snapshotRemoteHeads(workDir, "--help");
    assert.equal(dashRes.status, "skipped");

    // 11b: pushing a tag to the local bare remote fails closed and names refs/tags/leaked-tag
    const tagPushScript = [
      "const { execFileSync } = require('node:child_process');",
      "execFileSync('git', ['tag', 'leaked-tag'], { stdio: 'inherit' });",
      "execFileSync('git', ['push', 'origin', 'refs/tags/leaked-tag'], { stdio: 'inherit' });",
    ].join(" ");
    const tagRes = runCli([
      "--profile-dir", fakeHome,
      "--repo", workDir,
      "--",
      process.execPath, "-e", tagPushScript,
    ], { cwd: workDir });
    assert.notEqual(tagRes.status, 0, "pushing a tag to remote MUST fail closed");
    assert.match(tagRes.stderr, /refs\/tags\/leaked-tag/, "stderr must name the leaked tag ref");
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
