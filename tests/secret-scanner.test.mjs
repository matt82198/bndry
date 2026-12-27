import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectGitHookBypass, register } from "../plugins/secret-scanner/hooks/register.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = join(ROOT, "plugins", "secret-scanner");
const LAUNCHER = join(PLUGIN_DIR, "bin", "bndry-secret-scanner.mjs");
const VENDOR_PY = join(PLUGIN_DIR, "vendor", "secret_scan.py");
const README_MD = join(PLUGIN_DIR, "README.md");
const EXPECTED_VENDOR_SHA256 = "408ee521dc1083ab9d949898ae09caafb98585f3c2a5992bfd9c4ec68d94c4de";
const EXPECTED_AESOP_COMMIT = "ab5526afb23f94c89d92d0ef740eb76d75c68954";
const ZERO_SHA = "0000000000000000000000000000000000000000";

function preflight(command, tool_name = "Bash", cwd = PLUGIN_DIR) {
  const result = runLauncher(["pretooluse"], {
    cwd, input: JSON.stringify({ tool_name, tool_input: { command }, cwd }),
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const longFlags = [
  'git commit -m "fix; done" --no-verify',
  "git commit --no-veri", "git push --no-verif", 'git push "--no-verify"',
];
const shortFlags = ['git commit -m "a|b" -n', "git commit -asvn", "git commit -avnm msg", "git commit -nmfix"];
const configForms = [
  "git --config-env=core.hooksPath=EMPTY commit -m x",
  "git --config-env core.hooksPath=EMPTY push",
  `GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git commit`,
  "git -ccore.hooksPath=/dev/null commit",
  "GIT_CONFIG_KEY_0=core.hooksPath git push origin feat",
];

test("review 2 and 18: registered guard runs in-process without a timed command scan", async () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, "hooks/hooks.json"), "utf8"));
  assert.deepEqual(manifest.modules, ["./register.js"]);
  const handlers = {};
  register((name, filter, fn) => { handlers[name] = fn; });
  const check = handlers["tool.check"];
  const next = async () => ({ decision: "ask" });
  const event = { tool: "Bash", input: { command: "git commit -m x" } };
  const start = performance.now();
  for (let i = 0; i < 100; i++) assert.equal((await check({}, event, next)).decision, "ask");
  const mean = (performance.now() - start) / 100;
  console.log(`tool.check mean ${mean.toFixed(3)} ms`);
  assert.ok(mean < 5);
  assert.deepEqual(manifest.hooks?.PreToolUse ?? [], []);
});

for (const [item, cases, pattern] of [
  [3, longFlags, /--no-verify/],
  [4, shortFlags, /commit -n/],
  [5, configForms, /core\.hooksPath/],
  [7, ["stage .env", "apply --cached x", "update-index --add a", "checkout HEAD -- a"]
    .map(cmd => `git ${cmd}; git commit -m x`), /separate commands/],
  [8, ["git ci -m x", "git p", "git -c alias.x=commit x"], /alias/i],
]) {
  test(`review ${item}: CLI denies for the policy reason before scanning`, () => {
    for (const command of cases) {
      const out = JSON.parse(preflight(command)).hookSpecificOutput;
      assert.equal(out.permissionDecision, "deny", command);
      assert.match(out.permissionDecisionReason, pattern, command);
    }
  });
}

test("review 6: unrelated tools and empty shell inputs leave permissions alone", () => {
  assert.equal(preflight("x", "Write"), "");
  assert.equal(preflight("", "PowerShell"), "");
});

test("review 10: module rejects alternate flags and unknown git aliases", () => {
  for (const cmd of [...longFlags, ...shortFlags, "git ci -n", "git p", "git -c alias.x=commit x"]) {
    assert.ok(detectGitHookBypass(cmd), cmd);
  }
});

test("review 11: module rejects hook path overrides", () => {
  for (const cmd of configForms) assert.match(detectGitHookBypass(cmd) ?? "", /core\.hooksPath/, cmd);
});

test("review 12: a message, option value or path is not a bypass flag", () => {
  for (const cmd of [
    'git commit -m "mentions --no-verify and core.hooksPath in quotes"',
    'git commit -m "HUSKY=0 and GIT_CONFIG_KEY_0=core.hooksPath"',
    "git commit -m --no-verify", "git commit -mnormal", "git commit -- -n",
    "git config --get core.hooksPath", "git push -n origin feat",
  ]) assert.equal(detectGitHookBypass(cmd), null, cmd);
});

test("review 15: git status emits no permission decision", () => {
  assert.equal(preflight("git status"), "");
});

test("review 16: documented Node launcher works from a consumer repository", () => {
  const examples = readFileSync(README_MD, "utf8").matchAll(
    /^\s*node "\$PLUGIN_DIR\/bin\/bndry-secret-scanner\.mjs" (install-hooks|pre-commit|pre-push)\b/gm,
  );
  const commands = Array.from(examples, match => match[1]);
  assert.deepEqual(commands.sort(), ["install-hooks", "pre-commit", "pre-push"]);
  withTempDir(repo => {
    initTempRepo(repo);
    writeFileSync(join(repo, "app.txt"), "safe\n");
    git(repo, ["add", "app.txt"]);
    for (const command of commands) {
      const result = runLauncher([command], { cwd: repo, input: "" });
      assert.equal(result.status, 0, result.stderr);
    }
    // Repeat the documented index check with a finding.
    writeFileSync(join(repo, "app.txt"), historyDummy);
    git(repo, ["add", "app.txt"]);
    const blocked = runLauncher(["pre-commit"], { cwd: repo });
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stdout, /github_token/);
  });
});

test("review 17: ordinary git arguments do not change the verb", () => {
  for (const cmd of ["git checkout feature/push-fix", "git log --grep=commit", "git show HEAD:docs/push.md"]) {
    assert.equal(preflight(cmd), "");
    assert.equal(detectGitHookBypass(cmd), null);
  }
});

function cleanGitEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("GIT_") || k === "BNDRY_SECRET_SCANNER_PYTHON") continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runLauncher(args, opts = {}) {
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    cwd: opts.cwd ?? PLUGIN_DIR,
    input: opts.input,
    env: cleanGitEnv(opts.env),
    encoding: "utf8",
    shell: false,
    timeout: 30000,
    windowsHide: true,
  });
}

function git(cwd, args) {
  const res = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    env: cleanGitEnv(),
    encoding: "utf8",
    shell: false,
    timeout: 30000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (rc=${res.status}): ${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "bndry-secscan-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function initTempRepo(dir, content = "# temp repo\n") {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), content, "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial commit"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", head]);
  git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
}

const historyDummy = ["gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4"].join("");

test("round 2 item 2: a linked launcher still scans", () => {
  withTempDir(dir => {
    const link = join(dir, "scanner");
    let entry = [link];
    if (process.platform === "win32") {
      // Reproduce distinct argv and module paths without Windows symlink privileges.
      entry = ["-e", `import(${JSON.stringify(pathToFileURL(LAUNCHER).href)})`, LAUNCHER.replace("scanner.mjs", "SCANNER.mjs")];
    } else {
      symlinkSync(LAUNCHER, link);
    }
    writeFileSync(join(dir, "sample.txt"), historyDummy);
    const result = spawnSync(process.execPath, [...entry, "scan", "sample.txt"], {
      cwd: dir, encoding: "utf8", env: cleanGitEnv(), windowsHide: true, timeout: 30000,
    });
    assert.equal(result.status, 1, `linked scan exit ${result.status}: ${result.stderr}`);
    assert.match(result.stdout, /github_token/);
  });
});

for (const [item, tool, commands] of [
  [4, "Bash", ["f=--no-verify; git commit $f -m x", "git commit $'--no-verify' -m x",
    "git commit $(echo --no-verify) -m x", "git push `echo --no-verify`", 'git push "$flag"']],
  [4, "PowerShell", ["$a='--no-verify'; git commit $a", "git push @flags"]],
  [5, "Bash", ["(git commit --no-verify -m x)", "$(git commit -n -m x)", "{ git push origin main; }",
    "git status $(git commit -n -m x)"]],
  [6, "Bash", ["eval 'git commit --no-verify -m x'", 'cmd /c "git commit --no-verify"', "wrapper git push"]],
  [6, "PowerShell", ['Invoke-Expression "git commit -n -m x"', 'iex "git push --no-verify"',
    "pwsh -EncodedCommand " + Buffer.from("git push --no-verify", "utf16le").toString("base64")]],
  ["39.2", "Bash", ["g=git; $g commit -m x", "$(which git) commit -m x", 'LANG=C "$g" push origin main']],
  ["39.2", "PowerShell", ["& (Get-Command git) commit -m x", "& $g push origin main"]],
  ["39.3", "Bash", ["k=core.hooksPath; git config $k /dev/null", "wrapper git config user.name Test",
    "$g config core.hooksPath /dev/null"]],
  ["39.3", "PowerShell", ["git config $key value"]],
]) {
  test(`round 2 item ${item}: ${tool} requires a plain invocation`, async () => {
    const handlers = {};
    register((name, filter, fn) => { handlers[name] = fn; });
    for (const command of commands) {
      const out = await handlers["tool.check"]({}, { tool, input: { command } }, async () => ({ decision: "allow" }));
      assert.equal(out.decision, "deny", command);
      assert.match(out.reason, /run the plain/i, command);
      assert.equal(JSON.parse(preflight(command, tool)).hookSpecificOutput.permissionDecisionReason, out.reason);
    }
  });
}

test("round 2 item 4: preserve literal message text and unrelated shell commands", () => {
  for (const cmd of ["git commit -m 'fix (a) $f and `x`'", 'git commit -m "document git push (origin)"',
    "git commit -m \\$f", "echo $(date)", "echo $g commit", "git status", "ls .git"]) {
    assert.equal(detectGitHookBypass(cmd), null, cmd);
  }
});

test("round 2 item 7: pre-push scans new branches against the target remote", () => {
  withTempDir(repo => {
    initTempRepo(repo, historyDummy);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    const input = `refs/heads/main ${tip} refs/heads/main ${ZERO_SHA}\n`;
    const result = runLauncher(["pre-push", "--repo", repo, "public", "local-mirror"], { cwd: repo, input });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /github_token/);
  });
});

test("round 2 item 8: an implicit refspec must respect the selected remote", () => {
  withTempDir(repo => {
    initTempRepo(repo, historyDummy);
    git(repo, ["remote", "add", "origin", "local-origin"]);
    git(repo, ["branch", "--set-upstream-to=origin/main"]);
    assert.equal(preflight("git push origin", "Bash", repo), "");
    assert.match(preflight("git push public", "Bash", repo), /github_token/);
    git(repo, ["update-ref", "refs/remotes/public/main", "HEAD"]);
    assert.equal(preflight("git push public", "Bash", repo), "");
  });
});

test("round 2 item 9: empty amends and intentional empty commits still scan changes", () => {
  withTempDir(repo => {
    initTempRepo(repo);
    const check = command => preflight(command, "Bash", repo);
    for (const cmd of ['git commit --amend -a -m "new message"', "git commit -a --allow-empty"]) {
      assert.equal(check(cmd), "", cmd);
    }
    assert.match(check("git commit -am --amend"), /0 staged or modified/);
    writeFileSync(join(repo, "README.md"), historyDummy);
    assert.match(check("git commit -a --amend"), /github_token/);
  });
});

test("round 3 item 1: redirections keep bypass flags in the same command", () => {
  for (const command of [
    "git commit 2>&1 --no-verify", "git commit >&2 -n", "git push &>file --no-verify",
    "git push 2>&1 --no-verify", "git commit 2>&1 -n", 'git commit &>> "two words" -n',
    "git commit --no-verify>/dev/null", "git push --no-verify>>log", "git commit --no-verify<input",
  ]) {
    assert.match(detectGitHookBypass(command) ?? "", /--no-verify/, command);
    assert.match(JSON.parse(preflight(command)).hookSpecificOutput.permissionDecisionReason, /--no-verify/);
  }
  assert.equal(detectGitHookBypass("git commit -m ok & echo --no-verify"), null);
  assert.equal(detectGitHookBypass("git push 2>&1 && echo --no-verify"), null);
  assert.equal(detectGitHookBypass('git commit -m "safe>text" >--no-verify'), null);
  assert.equal(detectGitHookBypass("git push --no-verify\\>log"), null);
});

test("round 3 item 2: PowerShell encoded command prefixes require a plain invocation", () => {
  for (const command of [
    "powershell -en QQ==", "pwsh -enc:QQ==", "PowerShell.exe -EncodedCommand:QQ==",
    "pwsh -NoProfile -EnCoDeDc QQ==", "pwsh /enc QQ==", "pwsh -e QQ==", "pwsh -ec QQ==",
  ]) {
    assert.match(detectGitHookBypass(command) ?? "", /run the plain/i, command);
    assert.match(JSON.parse(preflight(command, "PowerShell")).hookSpecificOutput.permissionDecisionReason, /run the plain/i);
  }
  for (const command of ["echo -e hello", "git commit -m '-enc:QQ=='", "pwsh -ExecutionPolicy RemoteSigned"]) {
    assert.equal(detectGitHookBypass(command), null, command);
  }
});

test("round 3 item 3: prefix pushes without a remote fail closed", () => {
  withTempDir(repo => {
    initTempRepo(repo);
    for (const flag of ["--all", "--branches", "--tags", "--mirror"]) {
      const result = preflight("git push " + flag, "Bash", repo);
      assert.match(result, /"permissionDecision":"deny"/, "missing remote for " + flag);
      assert.match(result, /remote/i);
    }
    assert.equal(preflight("git push --all origin", "Bash", repo), "");
    assert.equal(preflight("git push --all 2>&1 origin", "Bash", repo), "");
    assert.match(preflight("git push --all &>log", "Bash", repo), /Specify a remote/);
  });
});

test("round 3 item 4: a foreign pre-push leaves pre-commit untouched", () => {
  withTempDir(repo => {
    git(repo, ["init", "-b", "main"]);
    const hooks = join(repo, ".git", "hooks");
    const commit = join(hooks, "pre-commit");
    const push = join(hooks, "pre-push");
    const custom = "#!/bin/sh\necho custom\n";
    writeFileSync(push, custom);
    for (const existing of [null, "# managed-by: @bndry.dev/secret-scanner\necho old\n"]) {
      if (existing) writeFileSync(commit, existing);
      const result = runLauncher(["install-hooks", "--repo", repo]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /REFUSED.*pre-push/);
      assert.equal(readFileSync(push, "utf8"), custom);
      assert.equal(existsSync(commit) ? readFileSync(commit, "utf8") : null, existing, "pre-commit changed on refusal");
    }
  });
});

test("round 3 item 5: tool.check denies missing and non-string commands", async () => {
  const handlers = {};
  register((name, filter, fn) => { handlers[name] = fn; });
  for (const tool of ["Bash", "PowerShell"]) {
    for (const args of [{}, { command: null }, { command: 1 }, { command: ["git"] }]) {
      const out = await handlers["tool.check"]({}, { tool, args }, async () => ({ decision: "allow" }));
      assert.equal(out.decision, "deny", tool + " " + JSON.stringify(args));
      assert.match(out.reason, /fail-closed/);
    }
  }
});

function checkHistory(repo, filename) {
  const result = runLauncher(["scan", "--history", "--repo", repo], { cwd: repo });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(filename + ":1 github_token"), result.stdout);
  assert.ok(!result.stdout.includes(historyDummy));
}

test("review 13: history catches content added only by a merge", () => {
  withTempDir(repo => {
    initTempRepo(repo);
    git(repo, ["switch", "-c", "side"]);
    git(repo, ["commit", "--allow-empty", "-m", "side"]);
    git(repo, ["switch", "main"]);
    git(repo, ["merge", "--no-ff", "--no-commit", "side"]);
    writeFileSync(join(repo, "merge.txt"), historyDummy);
    git(repo, ["add", "merge.txt"]);
    git(repo, ["commit", "-m", "merge"]);
    checkHistory(repo, "merge.txt");
  });
});

for (const [item, filename, content] of [
  [13, "data.bin", "\0" + historyDummy],
  [14, "café.txt", historyDummy],
  [14, "plain.txt", historyDummy],
]) {
  test(`review ${item}: history scans raw blobs for ${filename}`, () => {
    withTempDir(repo => {
      initTempRepo(repo);
      if (filename === "plain.txt") git(repo, ["config", "diff.noprefix", "true"]);
      git(repo, ["config", "core.quotePath", "true"]);
      writeFileSync(join(repo, filename), content);
      git(repo, ["add", filename]);
      git(repo, ["commit", "-m", "add fixture"]);
      checkHistory(repo, filename);
    });
  });
}

for (const doc of [false, true]) {
  test(`review 22: standalone history counts allowed ${doc ? "documentation" : "redaction"} findings`, () => {
    withTempDir(repo => {
      initTempRepo(repo);
      mkdirSync(join(repo, "bench"));
      writeFileSync(join(repo, "doc.js"), doc ? frag("// secretscan: allow-pattern-docs\n", "process.env['MY_API_", "TOKEN']\n") : "");
      writeFileSync(join(repo, "bench/sample_transcripts_judgment.py"),
        frag("postgres", "://user:", "Mixed", "9821P4ss", "@db.prod/app\n"));
      git(repo, ["add", "doc.js", "bench"]);
      git(repo, ["commit", "-m", "allowed"]);
      const result = spawnSync(findPythonForTest(), ["-B", VENDOR_PY, "--history"], {
        cwd: repo, env: cleanGitEnv(), encoding: "utf8", windowsHide: true,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      if (doc) {
        assert.match(result.stdout, /ALLOWED-DOC/);
        assert.match(result.stdout, /CLEAN: .*1 allowed-doc findings in 1 pragma files/);
      }
      assert.match(result.stdout, /ALLOWED-REDACTION-SOURCE/);
      assert.match(result.stdout, /CLEAN: .*1 allowed-redaction-source findings/);
    });
  });
}

function findPythonForTest() {
  for (const cand of ["python3", "python"]) {
    const p = spawnSync(cand, ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (!p.error && p.status === 0) return cand;
  }
  throw new Error("Python 3 is required to run secret-scanner tests");
}

// Runtime-assembled dummy secrets: never written whole in any committed file.
const frag = (...parts) => parts.join("");

test("vendored secret_scan.py matches recorded SHA-256 and commit SHA in README", () => {
  const actualSha = createHash("sha256").update(readFileSync(VENDOR_PY)).digest("hex");
  assert.equal(actualSha, EXPECTED_VENDOR_SHA256);
  const readme = readFileSync(README_MD, "utf8");
  assert.ok(readme.includes(EXPECTED_AESOP_COMMIT));
  assert.ok(readme.includes(EXPECTED_VENDOR_SHA256));
  assert.ok(readme.includes("claude plugin install secret-scanner@bndry"));
});

test("every rule class detects runtime-assembled secrets (masked only) and fails if that rule is removed", () => {
  const pyBin = findPythonForTest();

  const ruleCases = [
    {
      rule: "pem_private_key",
      filename: "cert.txt",
      rawSecret: frag("-----BEGIN ", "RSA ", "PRIVATE", " KEY-----"),
      content: frag("-----BEGIN ", "RSA ", "PRIVATE", " KEY-----\nMIIEowIBAAKCAQEA\n"),
    },
    {
      rule: "aws_access_key",
      filename: "cloud.txt",
      rawSecret: frag("AK", "IA", "IOSFODNN7", "REALKEY1"),
      content: frag("id ", "AK", "IA", "IOSFODNN7", "REALKEY1", "\n"),
    },
    {
      rule: "aws_secret_pattern",
      filename: "cloud2.txt",
      rawSecret: frag("ab12", "cd3"),
      content: frag("aws_", "secret_", "access_", "key = ", "ab12", "cd3", "\n"),
    },
    {
      rule: "github_token",
      filename: "gh.txt",
      rawSecret: frag("gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4"),
      content: frag("hdr ", "gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4", "\n"),
    },
    {
      rule: "slack_token",
      filename: "sl.txt",
      rawSecret: frag("xo", "xb-", "1234567890", "-abcdef123456"),
      content: frag("bot ", "xo", "xb-", "1234567890", "-abcdef123456", "\n"),
    },
    {
      rule: "openai_anthropic_key",
      filename: "ai.txt",
      rawSecret: frag("s", "k-", "projAbCdEfGhIjKl", "MnOpQrStUvWxYz012345"),
      content: frag("hdr ", "s", "k-", "projAbCdEfGhIjKl", "MnOpQrStUvWxYz012345", "\n"),
    },
    {
      rule: "generic_secret_assignment",
      filename: "auth.py",
      rawSecret: frag("q9Z8y7X6", "w5V4u3T2s1"),
      content: frag('authorization = "', "q9Z8y7X6", "w5V4u3T2s1", '"\n'),
    },
    {
      rule: "generic_credential_assignment",
      filename: "svc.py",
      rawSecret: frag("m4N5b6V7", "c8X9z0Q1w2"),
      content: frag('MY_SERVICE_BEARER = "', "m4N5b6V7", "c8X9z0Q1w2", '"\n'),
    },
    {
      rule: "connection_string",
      filename: "db.txt",
      rawSecret: frag("pgSecr3t", "P4ssW0rd99"),
      content: frag("postgres://dbuser:", "pgSecr3t", "P4ssW0rd99", "@db.prod.internal:5432/app\n"),
    },
    {
      rule: "dsn_query_password",
      filename: "dsn.txt",
      rawSecret: frag("qStrP4ss", "W0rd8877"),
      content: frag('"postgres://db.prod.internal/app?user=app&', "password=", "qStrP4ss", "W0rd8877", '"\n'),
    },
    {
      rule: "env_access",
      filename: "cfg.js",
      rawSecret: frag("MY_API_", "TOKEN"),
      content: frag("const v = process.env['", "MY_API_", "TOKEN", "'];\n"),
    },
    {
      rule: "env_assignment",
      filename: ".env",
      rawSecret: frag("envAuthVal", "9876543210"),
      content: frag("APP_AUTH=", "envAuthVal", "9876543210", "\n"),
    },
    {
      rule: "credential_filename",
      filename: frag("deploy", ".pem"),
      rawSecret: "",
      content: "empty placeholder\n",
    },
  ];

  withTempDir((dir) => {
    for (const tc of ruleCases) {
      const target = join(dir, tc.filename);
      writeFileSync(target, tc.content, "utf8");

      const res = runLauncher(["scan", "--repo", dir, target], { cwd: dir });
      const combined = `${res.stdout}\n${res.stderr}`;
      assert.equal(res.status, 1, `${tc.rule} must block; got rc=${res.status}: ${combined}`);
      assert.ok(combined.includes(tc.rule), `${tc.rule} must report rule name: ${combined}`);
      if (tc.rawSecret) {
        assert.ok(!combined.includes(tc.rawSecret), `${tc.rule} must never leak raw secret: ${combined}`);
        assert.ok(combined.includes("***"), `${tc.rule} must print masked output: ${combined}`);
      }

      // Rule-removal mutation proof: removing ONLY this single rule drops findings to 0.
      const pyCheck = [
        "import importlib.util, pathlib, sys",
        "spec = importlib.util.spec_from_file_location('ss', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "rule = sys.argv[2]",
        "if rule == 'credential_filename':",
        "    mod.CREDENTIAL_FILENAMES.clear()",
        "else:",
        "    mod.PATTERNS.pop(rule, None)",
        "    mod._COMPILED_PATTERNS.pop(rule, None)",
        "findings = mod.scan_file(pathlib.Path(sys.argv[3]))",
        "print(len(findings))",
      ].join("\n");
      const mut = spawnSync(pyBin, ["-c", pyCheck, VENDOR_PY, tc.rule, target], {
        encoding: "utf8",
        shell: false,
        windowsHide: true,
      });
      assert.equal(mut.status, 0, `${tc.rule} mutation probe rc: ${mut.stderr}`);
      assert.equal(mut.stdout.trim(), "0", `removing ${tc.rule} must drop findings to 0`);
    }
  });
});

test("edit-after-stage (pre-commit) and edit-after-commit + add-then-remove (pre-push) cannot bypass object scan", () => {
  const secret = frag("gh", "p_", "Z9y8X7w6V5u4", "T3s2R1q0P9o8N7m6");

  withTempDir((root) => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    initTempRepo(repo);

    // 1. Edit-after-stage: stage secret, overwrite worktree clean without re-staging.
    const stagedFile = join(repo, "app.txt");
    writeFileSync(stagedFile, `value ${secret}\n`, "utf8");
    git(repo, ["add", "app.txt"]);
    writeFileSync(stagedFile, "clean working tree text\n", "utf8");

    const preCommit = runLauncher(["pre-commit", "--repo", repo], { cwd: repo });
    assert.equal(preCommit.status, 1);
    assert.ok(`${preCommit.stdout}\n${preCommit.stderr}`.includes("github_token"));
    assert.ok(!`${preCommit.stdout}\n${preCommit.stderr}`.includes(secret));

    // 2. Edit-after-commit: commit the staged secret, keep worktree clean, test pre-push.
    git(repo, ["checkout", "-b", "feat/secret"]);
    const baseSha = git(repo, ["rev-parse", "origin/main"]);
    git(repo, ["commit", "-m", "commit dirty blob"]);
    const dirtySha = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(stagedFile, "clean again\n", "utf8");

    const pushTuple = `refs/heads/feat/secret ${dirtySha} refs/heads/feat/secret ${ZERO_SHA}\n`;
    const prePush1 = runLauncher(["pre-push", "--repo", repo], { cwd: repo, input: pushTuple });
    assert.equal(prePush1.status, 1);
    assert.ok(`${prePush1.stdout}\n${prePush1.stderr}`.includes("github_token"));
    assert.ok(!`${prePush1.stdout}\n${prePush1.stderr}`.includes(secret));

    // 3. Multi-commit add-then-remove inside one push: commit 2 removes secret, pre-push still catches commit 1.
    git(repo, ["add", "app.txt"]);
    git(repo, ["commit", "-m", "remove secret in follow-up commit"]);
    const tipSha = git(repo, ["rev-parse", "HEAD"]);
    const pushTuple2 = `refs/heads/feat/secret ${tipSha} refs/heads/feat/secret ${baseSha}\n`;
    const prePush2 = runLauncher(["pre-push", "--repo", repo], { cwd: repo, input: pushTuple2 });
    assert.equal(prePush2.status, 1);
    assert.ok(`${prePush2.stdout}\n${prePush2.stderr}`.includes("github_token"));
  });
});

test("known defects not inherited: 0-file staged, 0-file pre-push with commits, missing Python, over-cap, stale local main", () => {
  // Missing Python must exit non-zero with one clear line, never 0.
  const noPy = runLauncher(["scan", "--repo", PLUGIN_DIR, README_MD], {
    env: { BNDRY_SECRET_SCANNER_PYTHON: "nonexistent-bndry-python-binary-xyz" },
  });
  assert.notEqual(noPy.status, 0);
  assert.ok(noPy.stderr.includes("Python 3 is required"));
  assert.equal(noPy.stderr.trim().split(/\r?\n/).length, 1);

  withTempDir((root) => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    initTempRepo(repo);

    // 0 staged files -> pre-commit must fail closed (EMPTY-INDEX, never CLEAN).
    const emptyStaged = runLauncher(["pre-commit", "--repo", repo], { cwd: repo });
    assert.equal(emptyStaged.status, 1);
    assert.ok(`${emptyStaged.stdout}\n${emptyStaged.stderr}`.includes("EMPTY-INDEX"));
    assert.ok(!emptyStaged.stdout.includes("CLEAN"));

    // Clean staged file -> prints scanned-file count.
    writeFileSync(join(repo, "clean.txt"), "hello world\n", "utf8");
    git(repo, ["add", "clean.txt"]);
    const cleanStaged = runLauncher(["pre-commit", "--repo", repo], { cwd: repo });
    assert.equal(cleanStaged.status, 0);
    assert.ok(cleanStaged.stdout.includes("CLEAN: 1 files scanned"));
    git(repo, ["commit", "-m", "clean file"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", git(repo, ["rev-parse", "HEAD"])]);

    // Clean pragma file (ALLOWED-DOC) -> still prints scanned-file count!
    writeFileSync(
      join(repo, "doc-example.js"),
      frag("// secretscan: allow-pattern-docs\nconst k = process.env['", "MY_API_", "TOKEN", "'];\n"),
      "utf8",
    );
    git(repo, ["add", "doc-example.js"]);
    const docStaged = runLauncher(["pre-commit", "--repo", repo], { cwd: repo });
    assert.equal(docStaged.status, 0);
    assert.ok(docStaged.stdout.includes("CLEAN: 1 files scanned"));
    git(repo, ["commit", "-m", "doc example"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", git(repo, ["rev-parse", "HEAD"])]);

    // Pre-push with commits in range but 0 files scanned (empty commit) -> fail closed!
    const mainSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-b", "feat/empty-commit"]);
    git(repo, ["commit", "--allow-empty", "-m", "empty commit"]);
    const emptyCommitSha = git(repo, ["rev-parse", "HEAD"]);
    const emptyRangePush = runLauncher(["pre-push", "--repo", repo], {
      cwd: repo,
      input: `refs/heads/feat/empty-commit ${emptyCommitSha} refs/heads/feat/empty-commit ${mainSha}\n`,
    });
    assert.equal(emptyRangePush.status, 1);
    assert.ok(`${emptyRangePush.stdout}\n${emptyRangePush.stderr}`.includes("FAIL-CLOSED"));

    // New branch with stale local main: uses origin/main merge-base, scanning only the new branch commit.
    git(repo, ["checkout", "-b", "feat/new-branch", "origin/main"]);
    git(repo, ["branch", "-f", "main", "HEAD~2"]);
    writeFileSync(join(repo, "feature.txt"), "feature ok\n", "utf8");
    git(repo, ["add", "feature.txt"]);
    git(repo, ["commit", "-m", "feature file"]);
    const featSha = git(repo, ["rev-parse", "HEAD"]);
    const newBranchPush = runLauncher(["pre-push", "--repo", repo], {
      cwd: repo,
      input: `refs/heads/feat/new-branch ${featSha} refs/heads/feat/new-branch ${ZERO_SHA}\n`,
    });
    assert.equal(newBranchPush.status, 0);
    assert.ok(newBranchPush.stdout.includes("CLEAN: 1 files scanned"));

    // Delete-only refspec and empty stdin -> exit 0; malformed tuple -> exit 1.
    const delPush = runLauncher(["pre-push", "--repo", repo], {
      cwd: repo,
      input: `(delete) ${ZERO_SHA} refs/heads/old ${mainSha}\n`,
    });
    assert.equal(delPush.status, 0);
    const upToDatePush = runLauncher(["pre-push", "--repo", repo], { cwd: repo, input: "" });
    assert.equal(upToDatePush.status, 0);
    const malformedPush = runLauncher(["pre-push", "--repo", repo], { cwd: repo, input: "bad tuple\n" });
    assert.equal(malformedPush.status, 1);

    // Unresolvable git range -> fail closed.
    const badRange = runLauncher(["scan", "--range", "nonexistent-ref..HEAD", "--repo", repo], { cwd: repo });
    assert.equal(badRange.status, 1);

    // Over-cap file via consumer config maxScanBytes -> fail closed.
    writeFileSync(join(repo, ".bndry-secret-scanner.json"), JSON.stringify({ maxScanBytes: 16 }), "utf8");
    const bigFile = join(repo, "overcap.txt");
    writeFileSync(bigFile, "0123456789abcdef0123456789abcdef\n", "utf8");
    const overCap = runLauncher(["scan", "--repo", repo, bigFile], { cwd: repo });
    assert.equal(overCap.status, 2);
    assert.ok(overCap.stderr.includes("scan cap"));
  });
});

test("Claude Code PreToolUse entry point gates git commit and git push fail-closed", () => {
  const secret = frag("xo", "xb-", "9988776655", "-zxywvutsrq");

  withTempDir((root) => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    initTempRepo(repo);

    const callHook = (payload) => {
      const res = runLauncher(["pretooluse"], {
        cwd: repo,
        input: typeof payload === "string" ? payload : JSON.stringify(payload),
      });
      assert.equal(res.status, 0);
      return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput : {};
    };

    assert.equal(callHook("{not-json").permissionDecision, "deny");
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: repo }).permissionDecision,
      undefined,
    );
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: "git commit --no-verify -m x" }, cwd: repo }).permissionDecision,
      "deny",
    );
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: "git add a.txt && git commit -m x" }, cwd: repo })
        .permissionDecision,
      "deny",
    );

    // Dirty staged commit -> deny (masked only).
    writeFileSync(join(repo, "leak.txt"), `bot ${secret}\n`, "utf8");
    git(repo, ["add", "leak.txt"]);
    const dirtyCommit = callHook({ tool_name: "Bash", tool_input: { command: 'git commit -m "add"' }, cwd: repo });
    assert.equal(dirtyCommit.permissionDecision, "deny");
    assert.ok(dirtyCommit.permissionDecisionReason.includes("slack_token"));
    assert.ok(!dirtyCommit.permissionDecisionReason.includes(secret));

    // Clean staged commit -> no decision.
    writeFileSync(join(repo, "leak.txt"), "safe content\n", "utf8");
    git(repo, ["add", "leak.txt"]);
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: 'git commit -m "clean"' }, cwd: repo }).permissionDecision,
      undefined,
    );
    git(repo, ["commit", "-m", "clean"]);

    // git commit -am with dirty modified tracked file -> deny.
    writeFileSync(join(repo, "leak.txt"), `bot ${secret}\n`, "utf8");
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: 'git commit -am "dirty"' }, cwd: repo }).permissionDecision,
      "deny",
    );

    // Clean git push -> no decision; dirty unpushed commit -> deny.
    writeFileSync(join(repo, "leak.txt"), "safe content\n", "utf8");
    git(repo, ["checkout", "-b", "feat/hook-push"]);
    writeFileSync(join(repo, "ok.txt"), "all good\n", "utf8");
    git(repo, ["add", "ok.txt"]);
    git(repo, ["commit", "-m", "clean push commit"]);
    assert.equal(
      callHook({ tool_name: "Bash", tool_input: { command: "git push -u origin feat/hook-push" }, cwd: repo })
        .permissionDecision,
      undefined,
    );

    writeFileSync(join(repo, "ok.txt"), `bot ${secret}\n`, "utf8");
    git(repo, ["add", "ok.txt"]);
    git(repo, ["commit", "-m", "dirty push commit"]);
    const dirtyPush = callHook({
      tool_name: "Bash",
      tool_input: { command: "git push -u origin feat/hook-push" },
      cwd: repo,
    });
    assert.equal(dirtyPush.permissionDecision, "deny");
    assert.ok(dirtyPush.permissionDecisionReason.includes("slack_token"));
    assert.ok(!dirtyPush.permissionDecisionReason.includes(secret));
  });
});

test("install-hooks installs pre-commit and pre-push safely and refuses foreign hook overwrite without --force", () => {
  withTempDir((repo) => {
    initTempRepo(repo);
    const res1 = runLauncher(["install-hooks", "--repo", repo], { cwd: repo });
    assert.equal(res1.status, 0);
    const hooksDir = join(repo, ".git", "hooks");
    assert.ok(existsSync(join(hooksDir, "pre-commit")));
    assert.ok(existsSync(join(hooksDir, "pre-push")));
    assert.ok(readFileSync(join(hooksDir, "pre-commit"), "utf8").includes("pre-commit"));
    assert.ok(readFileSync(join(hooksDir, "pre-push"), "utf8").includes("pre-push"));

    // Foreign hook must not be overwritten without --force.
    writeFileSync(join(hooksDir, "pre-commit"), "#!/usr/bin/env sh\necho custom\n", "utf8");
    const refused = runLauncher(["install-hooks", "--repo", repo], { cwd: repo });
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes("REFUSED"));

    const forced = runLauncher(["install-hooks", "--repo", repo, "--force"], { cwd: repo });
    assert.equal(forced.status, 0);
  });
});

test("upstream allowlist is stripped, optional consumer config works and fails closed, and package self-scans CLEAN", () => {
  const dsnPw = frag("R3alConn", "P4ss9988");

  withTempDir((dir) => {
    const benchDir = join(dir, "bench");
    mkdirSync(benchDir, { recursive: true });
    const formerExempt = join(benchDir, "sample_transcripts_judgment.py");
    const connUrl = frag("postgres", "://", "admin:", dsnPw, "@db.prod.example.org/app");
    writeFileSync(formerExempt, `url = "${connUrl}"\n`, "utf8");

    const blocked = runLauncher(["scan", "--repo", dir, formerExempt], { cwd: dir });
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stdout.includes("connection_string"));

    writeFileSync(
      join(dir, ".bndry-secret-scanner.json"),
      JSON.stringify({ redactionSourceFiles: ["bench/sample_transcripts_judgment.py"] }),
      "utf8",
    );
    const allowed = runLauncher(["scan", "--repo", dir, formerExempt], { cwd: dir });
    assert.equal(allowed.status, 0);
    assert.ok(allowed.stdout.includes("ALLOWED-REDACTION-SOURCE"));
    assert.ok(allowed.stdout.includes("CLEAN: 1 files scanned"));

    writeFileSync(join(dir, ".bndry-secret-scanner.json"), JSON.stringify({ unknownKey: true }), "utf8");
    const badCfg = runLauncher(["scan", "--repo", dir, formerExempt], { cwd: dir });
    assert.equal(badCfg.status, 2);
    assert.ok(badCfg.stderr.includes("Unknown config key"));
  });

  const selfScan = runLauncher(["scan", "--repo", PLUGIN_DIR, PLUGIN_DIR], { cwd: PLUGIN_DIR });
  assert.equal(selfScan.status, 0, `self-scan failed:\n${selfScan.stdout}\n${selfScan.stderr}`);
  assert.ok(selfScan.stdout.includes("CLEAN:"));
});

test("item 4 regression: ignorePaths ['env'] cannot bypass scanning staged .env files", () => {
  const secret = frag("gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4");
  withTempDir((dir) => {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(dir, ".bndry-secret-scanner.json"), JSON.stringify({ ignorePaths: ["env"] }), "utf8");
    writeFileSync(join(dir, "clean.txt"), "ok\n", "utf8");
    writeFileSync(join(dir, ".env"), `API_TOKEN=${secret}\n`, "utf8");
    git(dir, ["add", "clean.txt", ".env"]);

    const res = runLauncher(["pre-commit", "--repo", dir], { cwd: dir });
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.equal(res.status, 1, `staged .env must be scanned and blocked; got rc=${res.status}: ${combined}`);
    assert.ok(combined.includes("github_token") || combined.includes("env_assignment"), combined);
    assert.ok(!combined.includes(secret), "must not leak raw secret");
  });
});

test("item 1 regression: initial push with no remote base scans the full history, not 0 commits", () => {
  const secret = frag("gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4");
  const zero = "0000000000000000000000000000000000000000";
  withTempDir((dir) => {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(dir, "leak.txt"), `${secret}\n`, "utf8");
    git(dir, ["add", "leak.txt"]);
    git(dir, ["commit", "-m", "leak"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);

    const res = runLauncher(["pre-push", "--repo", dir], {
      cwd: dir,
      input: `refs/heads/main ${sha} refs/heads/main ${zero}\n`,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.equal(res.status, 1, `initial push with a leaked secret must be blocked; got rc=${res.status}: ${combined}`);
    assert.ok(!combined.includes("CLEAN:"), combined);
    assert.ok(!combined.includes(secret), "must not leak raw secret");
  });
});

test("item 6 regression: hook-bypass detector sees quoted and combined -n/--no-verify forms", async () => {
  const reg = await import(new URL("../plugins/secret-scanner/hooks/register.js", import.meta.url).href);
  assert.ok(reg.detectGitHookBypass('git commit "--no-verify" -m x'), "quoted --no-verify must be detected");
  assert.ok(reg.detectGitHookBypass("git commit -nm x"), "combined -nm must be detected");
  assert.ok(reg.detectGitHookBypass("git commit -am x -n"), "trailing -n must be detected");
});

test("item 6 regression: tool.check denies fail-closed when args and input conflict", async () => {
  const reg = await import(new URL("../plugins/secret-scanner/hooks/register.js", import.meta.url).href);
  const handlers = [];
  reg.register((name, _filter, fn) => handlers.push({ name, fn }));
  const check = handlers.find((h) => h.name === "tool.check").fn;
  const out = await check(
    {},
    { tool: "Bash", args: { command: "git status" }, input: { command: "git commit --no-verify -m x" } },
    async () => ({ decision: "allow" }),
  );
  assert.equal(out.decision, "deny", `conflicting args/input must fail closed; got ${JSON.stringify(out)}`);
});

test("item 2 regression: PreToolUse denies quoted, attached and combined git bypass forms", () => {
  const cases = [
    'bash -c "git commit --no-verify -m x"',
    "git -ccore.hooksPath=/dev/null commit -m --dry-run",
    "git commit -nm x",
    'git "commit" --no-verify -m x',
  ];
  for (const command of cases) {
    const res = runLauncher(["pretooluse"], {
      cwd: PLUGIN_DIR,
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: PLUGIN_DIR }),
    });
    const out = JSON.parse(res.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny", `must deny: ${command}; got ${res.stdout}`);
  }
});

test("item 5 regression: a scan that inspects 0 files fails closed instead of CLEAN", () => {
  withTempDir((dir) => {
    const stdinRes = runLauncher(["scan", "--from-stdin"], { cwd: dir, input: "" });
    assert.notEqual(stdinRes.status, 0, `empty --from-stdin must not exit 0; out=${stdinRes.stdout}`);
    assert.ok(!stdinRes.stdout.includes("CLEAN:"), stdinRes.stdout);

    const pathRes = runLauncher(["scan", dir], { cwd: dir });
    assert.notEqual(pathRes.status, 0, `empty directory path scan must not exit 0; out=${pathRes.stdout}`);
    assert.ok(!pathRes.stdout.includes("CLEAN:"), pathRes.stdout);
  });
});
