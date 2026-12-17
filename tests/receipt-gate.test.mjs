import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_DIR = join(ROOT, "plugins", "receipt-gate");
const LAUNCHER = join(PLUGIN_DIR, "bin", "receipt-gate.mjs");

function runGit(repo, args) {
  const res = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return (res.stdout || "").trim();
}

function runCli(args, extraEnv = {}, opts = {}) {
  const env = { ...process.env };
  // Never inherit any real machine receipt keys into tests.
  for (const k of Object.keys(env)) {
    if (/^(RECEIPT_GATE_|AESOP_RECEIPT_|GIT_)/i.test(k)) delete env[k];
  }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    encoding: "utf8",
    env,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    windowsHide: true,
    timeout: 60000,
  });
}

function makeTempRepo(root, name = "repo") {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["config", "user.name", "Test User"]);
  runGit(repo, ["config", "user.email", "test@example.invalid"]);
  writeFileSync(join(repo, "app.txt"), "v1\n", "utf8");
  runGit(repo, ["add", "app.txt"]);
  runGit(repo, ["commit", "-m", "init"]);
  return repo;
}

function detectPython() {
  for (const cand of ["python3", "python"]) {
    const r = spawnSync(cand, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    if (!r.error && r.status === 0 && /^Python\s+3\./i.test(`${r.stdout || ""}${r.stderr || ""}`)) {
      return cand;
    }
  }
  throw new Error("Python 3 is required to run receipt-gate tests");
}

const PY = detectPython();

function hasCryptography() {
  const r = spawnSync(PY, ["-c", "import cryptography"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  return r.status === 0;
}

function hasNpm() {
  const r =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm --version"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 5000,
        })
      : spawnSync("npm", ["--version"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 5000,
        });
  return !r.error && r.status === 0;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "bndry-rg-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function assertNegativeCasesRejected(runVerify, ctx) {
  const cases = [
    {
      label: "tampered receipt (exit_code flipped)",
      args: ["--receipt", ctx.tamperedReceipt, "--repo", ctx.repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      env: { RECEIPT_GATE_HMAC_SECRET: ctx.secret },
    },
    {
      label: "receipt for a different tree",
      args: ["--receipt", ctx.validHmacReceipt, "--repo", ctx.repo, "--head", ctx.otherTreeSha, "--base-ref", "main", "--required", "test"],
      env: { RECEIPT_GATE_HMAC_SECRET: ctx.secret },
    },
    {
      label: "missing receipt file",
      args: ["--receipt", ctx.missingReceipt, "--repo", ctx.repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      env: { RECEIPT_GATE_HMAC_SECRET: ctx.secret },
    },
    {
      label: "unknown signer (wrong HMAC secret)",
      args: ["--receipt", ctx.validHmacReceipt, "--repo", ctx.repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      env: { RECEIPT_GATE_HMAC_SECRET: ctx.wrongSecret },
    },
  ];
  if (ctx.headSuppliedReceipt) {
    cases.push({
      label: "head-supplied keyring (attacker key only on PR head, not on base)",
      args: [
        "--receipt",
        ctx.headSuppliedReceipt,
        "--repo",
        ctx.repo,
        "--head",
        ctx.attackerHeadSha,
        "--base-ref",
        "main",
        "--required",
        "test",
        "--keyring-path",
        ".bndry/receipt-gate/keyring",
      ],
      env: {},
    });
  }
  if (ctx.corruptKeyringRepo) {
    cases.push({
      label: "unreadable/corrupt keyring on base branch",
      args: [
        "--receipt",
        ctx.corruptKeyringReceipt,
        "--repo",
        ctx.corruptKeyringRepo,
        "--head",
        "HEAD",
        "--base-ref",
        "main",
        "--required",
        "test",
        "--keyring-path",
        ".bndry/receipt-gate/keyring",
      ],
      env: {},
    });
  }

  for (const c of cases) {
    const res = runVerify(c.args, c.env);
    assert.notEqual(res.status, 0, `${c.label}: verifier MUST fail non-zero, got status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
  }
}

test("launcher exits non-zero with one clear line when Python is missing from PATH", () => {
  withTempDir((dir) => {
    const emptyBin = join(dir, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    // Override both PATH and Path for Windows case-insensitivity.
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === "path") delete env[k];
    }
    env.PATH = emptyBin;
    const res = spawnSync(process.execPath, [LAUNCHER, "verify", "--receipt", "x.json"], {
      encoding: "utf8",
      env,
      windowsHide: true,
      timeout: 15000,
    });
    assert.notEqual(res.status, 0, "must exit non-zero when Python is missing");
    const errLines = (res.stderr || "").trim().split(/\r?\n/).filter(Boolean);
    assert.equal(errLines.length, 1, `expected exactly one error line, got: ${JSON.stringify(errLines)}`);
    assert.match(errLines[0], /Python 3 not found/i);
  });
});

test("emit writes receipt only on exit 0, scrubs secrets/GIT_*, and survives squash-merge tree binding", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir);
    const secret = randomBytes(24).toString("hex");
    const receiptPath = join(dir, "receipt.json");
    const failReceiptPath = join(dir, "should-not-exist.json");

    // 1. Failing test command must NOT emit a receipt and must exit non-zero.
    const failRes = runCli(
      ["emit", "--repo", repo, "--out", failReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-c", "import sys; sys.exit(1)"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.notEqual(failRes.status, 0, "emit must fail when test command fails");
    assert.equal(existsSync(failReceiptPath), false, "emit must NOT write a receipt on non-zero test exit");

    // 2. Passing test command proves secret and GIT_* vars are scrubbed from child env.
    const passRes = runCli(
      [
        "emit",
        "--repo",
        repo,
        "--out",
        receiptPath,
        "--scheme",
        "hmac-sha256",
        "--base-ref",
        "main",
        "--",
        PY,
        "-c",
        "import os, sys; bad=[k for k in ('RECEIPT_GATE_HMAC_SECRET','RECEIPT_GATE_KEY','GIT_DIR') if k in os.environ]; print('Ran 1 test'); sys.exit(1 if bad else 0)",
      ],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(passRes.status, 0, `emit failed:\n${passRes.stdout}\n${passRes.stderr}`);
    assert.equal(existsSync(receiptPath), true, "emit must write receipt on exit 0");

    const envJson = JSON.parse(readFileSync(receiptPath, "utf8"));
    const expectedTree = runGit(repo, ["rev-parse", "HEAD^{tree}"]);
    assert.equal(envJson.receipt.tree_hash, expectedTree, "receipt must bind to HEAD^{tree}");
    assert.equal(envJson.receipt.parts[0].exit_code, 0);
    assert.equal(envJson.receipt.parts[0].test_count, 1);

    // 3. Verify passes on original HEAD.
    const verOk = runCli(
      ["verify", "--receipt", receiptPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verOk.status, 0, `verify failed:\n${verOk.stdout}\n${verOk.stderr}`);

    // 4. Squash-merge survival: create a new commit with a different SHA but IDENTICAL tree.
    runGit(repo, ["checkout", "-b", "squashed"]);
    runGit(repo, ["commit", "--allow-empty", "-m", "squash commit with same tree"]);
    const squashedHead = runGit(repo, ["rev-parse", "HEAD"]);
    assert.notEqual(squashedHead, envJson.receipt.head_sha);
    assert.equal(runGit(repo, ["rev-parse", "HEAD^{tree}"]), expectedTree);

    const verSquash = runCli(
      ["verify", "--receipt", receiptPath, "--repo", repo, "--head", squashedHead, "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verSquash.status, 0, `tree-bound receipt must survive squash merge:\n${verSquash.stdout}\n${verSquash.stderr}`);
  });
});

test("emit --cmd unquotes arguments on Windows so quoted failing code fails closed and unclosed quotes exit 2", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir);
    const secret = randomBytes(24).toString("hex");
    const failReceiptPath = join(dir, "cmd-fail-should-not-exist.json");
    const passReceiptPath = join(dir, "cmd-pass-receipt.json");
    const badSyntaxReceiptPath = join(dir, "cmd-bad-syntax.json");

    // 1. Quoted failing code via --cmd must execute sys.exit(1), exit non-zero, and NOT emit a receipt.
    const failRes = runCli(
      ["emit", "--repo", repo, "--out", failReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--cmd", `${PY} -c "import sys; sys.exit(1)"`],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.notEqual(failRes.status, 0, `emit --cmd with failing code must exit non-zero, got status=${failRes.status} stdout=${failRes.stdout} stderr=${failRes.stderr}`);
    assert.equal(existsSync(failReceiptPath), false, "emit --cmd must NOT write a receipt on non-zero test exit");

    // 2. Quoted passing code via --cmd must execute, exit 0, and emit a receipt with parsed test_count.
    const passRes = runCli(
      ["emit", "--repo", repo, "--out", passReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--cmd", `${PY} -c "print('Ran 1 test')"`],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(passRes.status, 0, `emit --cmd with passing code failed:\n${passRes.stdout}\n${passRes.stderr}`);
    assert.equal(existsSync(passReceiptPath), true, "emit --cmd must write receipt on exit 0");
    const envJson = JSON.parse(readFileSync(passReceiptPath, "utf8"));
    assert.equal(envJson.receipt.parts[0].exit_code, 0);
    assert.equal(envJson.receipt.parts[0].test_count, 1);

    // 3. Unclosed quote in --cmd must fail closed with exit 2 and NOT emit a receipt.
    const badSyntaxRes = runCli(
      ["emit", "--repo", repo, "--out", badSyntaxReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--cmd", `${PY} -c "import sys`],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(badSyntaxRes.status, 2, `unclosed quote in --cmd must exit 2, got status=${badSyntaxRes.status} stderr=${badSyntaxRes.stderr}`);
    assert.equal(existsSync(badSyntaxReceiptPath), false, "unclosed quote in --cmd must NOT write a receipt");
  });
});

test("negative verification cases fail closed (tampered, wrong tree, head-supplied keyring, unreadable keyring) and catch an always-pass verifier", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir, "main-repo");
    const secret = randomBytes(24).toString("hex");
    const wrongSecret = randomBytes(24).toString("hex");
    const validHmacReceipt = join(dir, "valid-hmac.json");

    // Emit valid HMAC receipt on main.
    const emitOk = runCli(
      ["emit", "--repo", repo, "--out", validHmacReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-c", "print('Ran 2 tests')"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitOk.status, 0, emitOk.stderr);

    // Build tampered receipt (modify exit_code or parts without re-signing).
    const tampered = JSON.parse(readFileSync(validHmacReceipt, "utf8"));
    tampered.receipt.parts[0].test_count = 9999;
    const tamperedReceipt = join(dir, "tampered.json");
    writeFileSync(tamperedReceipt, JSON.stringify(tampered), "utf8");

    // Build a second commit with a DIFFERENT tree.
    runGit(repo, ["checkout", "-b", "other-tree"]);
    writeFileSync(join(repo, "app.txt"), "v2-changed\n", "utf8");
    runGit(repo, ["add", "app.txt"]);
    runGit(repo, ["commit", "-m", "change tree"]);
    const otherTreeSha = runGit(repo, ["rev-parse", "HEAD"]);
    runGit(repo, ["checkout", "main"]);

    let headSuppliedReceipt = null;
    let attackerHeadSha = null;
    let corruptKeyringRepo = null;
    let corruptKeyringReceipt = null;

    if (hasCryptography()) {
      // Generate throwaway trusted keypair and commit trusted .pub on main.
      const trustedPriv = join(dir, "trusted.pem");
      const trustedPub = join(dir, "trusted.pub");
      const kg1 = runCli(["keygen", "--private", trustedPriv, "--public", trustedPub]);
      assert.equal(kg1.status, 0, kg1.stderr);

      const keyringDir = join(repo, ".bndry", "receipt-gate", "keyring");
      mkdirSync(keyringDir, { recursive: true });
      writeFileSync(join(keyringDir, "trusted.pub"), readFileSync(trustedPub));
      runGit(repo, ["add", ".bndry/receipt-gate/keyring/trusted.pub"]);
      runGit(repo, ["commit", "-m", "register trusted signer on base"]);

      // Valid Ed25519 receipt on feature branch signed by trusted key must PASS.
      runGit(repo, ["checkout", "-b", "feat-trusted"]);
      writeFileSync(join(repo, "feature.txt"), "ok\n", "utf8");
      runGit(repo, ["add", "feature.txt"]);
      runGit(repo, ["commit", "-m", "feature commit"]);
      const validEdReceipt = join(dir, "valid-ed25519.json");
      const emitEd = runCli(
        ["emit", "--repo", repo, "--out", validEdReceipt, "--scheme", "ed25519", "--key", trustedPriv, "--base-ref", "main", "--", PY, "-c", "print('Ran 3 tests')"],
      );
      assert.equal(emitEd.status, 0, `ed25519 emit failed:\n${emitEd.stdout}\n${emitEd.stderr}`);
      const verEd = runCli([
        "verify",
        "--receipt",
        validEdReceipt,
        "--repo",
        repo,
        "--head",
        "HEAD",
        "--base-ref",
        "main",
        "--required",
        "test",
        "--keyring-path",
        ".bndry/receipt-gate/keyring",
      ]);
      assert.equal(verEd.status, 0, `ed25519 verify failed:\n${verEd.stdout}\n${verEd.stderr}`);

      // Head-supplied keyring attack: PR branch commits attacker's own .pub on HEAD (NOT on main)
      // and signs its receipt with the attacker's private key.
      runGit(repo, ["checkout", "-b", "pr-attacker", "main"]);
      const attackerPriv = join(dir, "attacker.pem");
      const attackerPub = join(dir, "attacker.pub");
      const kg2 = runCli(["keygen", "--private", attackerPriv, "--public", attackerPub]);
      assert.equal(kg2.status, 0, kg2.stderr);
      writeFileSync(join(keyringDir, "attacker.pub"), readFileSync(attackerPub));
      runGit(repo, ["add", ".bndry/receipt-gate/keyring/attacker.pub"]);
      runGit(repo, ["commit", "-m", "attacker adds own pubkey to PR head"]);
      attackerHeadSha = runGit(repo, ["rev-parse", "HEAD"]);
      headSuppliedReceipt = join(dir, "attacker-receipt.json");
      const emitAtk = runCli(
        ["emit", "--repo", repo, "--out", headSuppliedReceipt, "--scheme", "ed25519", "--key", attackerPriv, "--base-ref", "main", "--", PY, "-c", "print('Ran 1 test')"],
      );
      assert.equal(emitAtk.status, 0, emitAtk.stderr);

      // Corrupt/unreadable keyring on base branch must exit non-zero (exit 2).
      corruptKeyringRepo = makeTempRepo(dir, "corrupt-kr-repo");
      const badKrDir = join(corruptKeyringRepo, ".bndry", "receipt-gate", "keyring");
      mkdirSync(badKrDir, { recursive: true });
      writeFileSync(join(badKrDir, "broken.pub"), "not-a-valid-pem-key\n", "utf8");
      runGit(corruptKeyringRepo, ["add", ".bndry/receipt-gate/keyring/broken.pub"]);
      runGit(corruptKeyringRepo, ["commit", "-m", "corrupt keyring on base"]);
      corruptKeyringReceipt = join(dir, "corrupt-kr-receipt.json");
      const emitBadKr = runCli(
        ["emit", "--repo", corruptKeyringRepo, "--out", corruptKeyringReceipt, "--scheme", "ed25519", "--key", trustedPriv, "--base-ref", "main", "--", PY, "-c", "print('Ran 1 test')"],
      );
      assert.equal(emitBadKr.status, 0, emitBadKr.stderr);

      // Re-emit valid HMAC receipt on current main HEAD for negative-case suite context.
      runGit(repo, ["checkout", "main"]);
      const reEmit = runCli(
        ["emit", "--repo", repo, "--out", validHmacReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-c", "print('Ran 2 tests')"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(reEmit.status, 0, reEmit.stderr);
      const t2 = JSON.parse(readFileSync(validHmacReceipt, "utf8"));
      t2.receipt.parts[0].test_count = 9999;
      writeFileSync(tamperedReceipt, JSON.stringify(t2), "utf8");
    }

    const ctx = {
      repo,
      secret,
      wrongSecret,
      validHmacReceipt,
      tamperedReceipt,
      otherTreeSha,
      missingReceipt: join(dir, "does-not-exist.json"),
      headSuppliedReceipt,
      attackerHeadSha,
      corruptKeyringRepo,
      corruptKeyringReceipt,
    };

    // Real verifier MUST reject every negative case.
    assertNegativeCasesRejected((args, env) => runCli(["verify", ...args], env), ctx);

    // Anti-vacuity mutation proof: a verifier that always passes MUST fail this suite.
    const alwaysPassVerifier = () => ({ status: 0, stdout: "receipt VALID\n", stderr: "" });
    assert.throws(
      () => assertNegativeCasesRejected(alwaysPassVerifier, ctx),
      /verifier MUST fail non-zero/,
      "an always-pass verifier must fail the negative-case suite",
    );
  });
});

test("default .receipt-gate.json is read strictly from committed HEAD, ignoring uncommitted or untracked working-tree config", () => {
  withTempDir((dir) => {
    const secret = randomBytes(24).toString("hex");

    // 1. Committed HEAD:.receipt-gate.json runs a failing command; uncommitted working-tree
    // edit replaces it with a passing command. emit MUST fail non-zero and write no receipt.
    const dirtyRepo = makeTempRepo(dir, "dirty-cfg-repo");
    const cfgPath = join(dirtyRepo, ".receipt-gate.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ testCommand: [PY, "-c", "import sys; sys.exit(1)"] }),
      "utf8",
    );
    runGit(dirtyRepo, ["add", ".receipt-gate.json"]);
    runGit(dirtyRepo, ["commit", "-m", "commit failing receipt-gate config"]);

    // Uncommitted working-tree edit tries to neutralize the committed failing test command.
    writeFileSync(
      cfgPath,
      JSON.stringify({ testCommand: [PY, "-c", "print(1)"] }),
      "utf8",
    );
    const dirtyReceipt = join(dir, "dirty-cfg-receipt.json");
    const dirtyRes = runCli(
      ["emit", "--repo", dirtyRepo, "--out", dirtyReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.notEqual(
      dirtyRes.status,
      0,
      `emit MUST ignore uncommitted .receipt-gate.json edit and fail; got status=${dirtyRes.status} stdout=${dirtyRes.stdout} stderr=${dirtyRes.stderr}`,
    );
    assert.equal(existsSync(dirtyReceipt), false, "emit MUST NOT write a receipt when committed HEAD config fails");

    // 2. Untracked working-tree .receipt-gate.json (not committed on HEAD) must fail closed.
    const untrackedRepo = makeTempRepo(dir, "untracked-cfg-repo");
    writeFileSync(
      join(untrackedRepo, ".receipt-gate.json"),
      JSON.stringify({ testCommand: [PY, "-c", "print('Ran 1 test')"] }),
      "utf8",
    );
    const untrackedReceipt = join(dir, "untracked-cfg-receipt.json");
    const untrackedRes = runCli(
      ["emit", "--repo", untrackedRepo, "--out", untrackedReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.notEqual(
      untrackedRes.status,
      0,
      `emit MUST fail closed when .receipt-gate.json is only untracked; got status=${untrackedRes.status} stdout=${untrackedRes.stdout} stderr=${untrackedRes.stderr}`,
    );
    assert.equal(existsSync(untrackedReceipt), false, "emit MUST NOT write a receipt from untracked .receipt-gate.json");

    // 3. Committed HEAD:.receipt-gate.json with a passing command succeeds and verifies.
    const passingRepo = makeTempRepo(dir, "passing-cfg-repo");
    writeFileSync(
      join(passingRepo, ".receipt-gate.json"),
      JSON.stringify({ testCommand: [PY, "-c", "print('Ran 1 test')"] }),
      "utf8",
    );
    runGit(passingRepo, ["add", ".receipt-gate.json"]);
    runGit(passingRepo, ["commit", "-m", "commit passing receipt-gate config"]);

    const passReceipt = join(dir, "passing-cfg-receipt.json");
    const passRes = runCli(
      ["emit", "--repo", passingRepo, "--out", passReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(passRes.status, 0, `emit failed with committed passing config:\n${passRes.stdout}\n${passRes.stderr}`);
    assert.equal(existsSync(passReceipt), true, "emit must write receipt when committed HEAD config passes");

    const verRes = runCli(
      ["verify", "--receipt", passReceipt, "--repo", passingRepo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verRes.status, 0, `verify failed for committed-config receipt:\n${verRes.stdout}\n${verRes.stderr}`);
  });
});

test("packaged files strip all repo-specific names, personal paths, and committed key material", () => {
  const forbidden = /\baesop\b|py-shard-|claudemd|conductor3|C:\\Users\\|\/Users\/|BEGIN (?:PRIVATE|OPENSSH PRIVATE) KEY/i;
  const walk = (dir) => {
    const out = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "__pycache__") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  for (const file of walk(PLUGIN_DIR)) {
    const rel = file.slice(PLUGIN_DIR.length + 1).replace(/\\/g, "/");
    assert.equal(rel.endsWith(".pem") || rel.endsWith(".pub") || rel.endsWith(".key"), false, `committed key material forbidden: ${rel}`);
    if (rel === "README.md" || rel === "receipt-gate.test.ts") continue;
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, forbidden, `${rel} contains forbidden repo-specific or key token`);
  }
});

test("emit resolves .cmd/.bat shims on Windows (e.g. npm) without shell=True and fails closed on missing commands", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir);
    const secret = randomBytes(24).toString("hex");

    // 1. Non-existent executable must fail with exit=2 and NOT write a receipt.
    const missingReceiptPath = join(dir, "missing-cmd-receipt.json");
    const missingRes = runCli(
      ["emit", "--repo", repo, "--out", missingReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", "definitely-not-a-real-cmd-xyz123", "--version"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(missingRes.status, 2, `missing command must exit 2, got ${missingRes.status}:\n${missingRes.stdout}\n${missingRes.stderr}`);
    assert.equal(existsSync(missingReceiptPath), false, "emit must NOT write a receipt when executable does not exist");

    // 2. npm shim (.cmd on Windows) must execute via PATHEXT resolution and write a valid receipt.
    const npmOnPath = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["npm"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const npmAvailable = hasNpm();
    if (!npmOnPath.error && npmOnPath.status === 0) {
      assert.equal(
        npmAvailable,
        true,
        `npm is on PATH (${(npmOnPath.stdout || "").trim()}) so hasNpm() must return true`,
      );
    }
    if (npmAvailable) {
      const npmReceiptPath = join(dir, "npm-receipt.json");
      const npmRes = runCli(
        ["emit", "--repo", repo, "--out", npmReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", "npm", "--version"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(npmRes.status, 0, `emit with npm --version failed:\n${npmRes.stdout}\n${npmRes.stderr}`);
      assert.equal(existsSync(npmReceiptPath), true, "emit must write a receipt for npm --version");

      const verNpm = runCli(
        ["verify", "--receipt", npmReceiptPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(verNpm.status, 0, `verify of npm receipt failed:\n${verNpm.stdout}\n${verNpm.stderr}`);
    }
  });
});

function findBash() {
  if (process.platform === "win32") {
    const res = spawnSync("git", ["--exec-path"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (!res.error && res.status === 0) {
      const gitExecPath = (res.stdout || "").trim();
      for (const candidate of [
        resolve(gitExecPath, "..", "..", "..", "usr", "bin", "bash.exe"),
        resolve(gitExecPath, "..", "..", "usr", "bin", "bash.exe"),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
    throw new Error("Git Bash (bash.exe) not found relative to git --exec-path");
  }
  return "bash";
}

function parseWorkflowSteps(ymlText) {
  const lines = ymlText.split(/\r?\n/);
  const steps = [];
  let current = null;
  let stepIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.match(/^(\s*)/)[1].length;
    const stepStart = line.match(/^(\s*)-\s+name:\s*(.+?)\s*$/);
    if (stepStart) {
      current = {
        name: stepStart[2].replace(/\s+#.*$/, "").trim(),
        uses: null,
        with: {},
        env: {},
        run: null,
      };
      stepIndent = stepStart[1].length;
      steps.push(current);
      continue;
    }

    if (!current) continue;
    if (indent <= stepIndent) {
      current = null;
      stepIndent = -1;
      continue;
    }

    const usesMatch = line.match(/^\s*uses:\s*(.+?)\s*$/);
    if (usesMatch) {
      current.uses = usesMatch[1].replace(/\s+#.*$/, "").trim();
      continue;
    }

    const mapMatch = line.match(/^(\s*)(with|env):\s*$/);
    if (mapMatch) {
      const mapIndent = mapMatch[1].length;
      const mapKey = mapMatch[2];
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim() || next.trim().startsWith("#")) {
          i++;
          continue;
        }
        const nextIndent = next.match(/^(\s*)/)[1].length;
        if (nextIndent <= mapIndent) break;
        const kv = next.match(/^\s*([^:\s]+)\s*:\s*(.*)$/);
        if (kv) {
          current[mapKey][kv[1]] = kv[2].trim();
        }
        i++;
      }
      continue;
    }

    const runMatch = line.match(/^(\s*)run:\s*(.*)$/);
    if (runMatch) {
      const runIndent = runMatch[1].length;
      const value = runMatch[2].trim();
      if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(value)) {
        const blockLines = [];
        let contentIndent = null;
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (next.trim() === "") {
            blockLines.push("");
            i++;
            continue;
          }
          const nextIndent = next.match(/^(\s*)/)[1].length;
          if (nextIndent <= runIndent) break;
          if (contentIndent === null) contentIndent = nextIndent;
          blockLines.push(next.slice(Math.min(contentIndent, nextIndent)));
          i++;
        }
        current.run = blockLines.join("\n").replace(/\n+$/, "");
      } else {
        current.run = value;
      }
    }
  }

  return steps;
}

function runBashStep(bashBin, script, { cwd, env = {}, prependPath = null } = {}) {
  const childEnv = { ...process.env };
  let existingPath = "";
  for (const k of Object.keys(childEnv)) {
    if (/^(RECEIPT_GATE_|AESOP_RECEIPT_|GIT_)/i.test(k)) {
      delete childEnv[k];
    } else if (/^path$/i.test(k)) {
      existingPath = childEnv[k] || "";
      delete childEnv[k];
    }
  }
  childEnv.PATH = prependPath ? `${prependPath}${delimiter}${existingPath}` : existingPath;
  Object.assign(childEnv, env);
  return spawnSync(bashBin, ["-c", script], {
    cwd,
    env: childEnv,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
}

test("verify-receipt workflow install and verify steps execute isolated verifier and defeat PR node_modules hijack", () => {
  const bashBin = findBash();
  const workflowPath = join(PLUGIN_DIR, "templates", "verify-receipt.yml");
  const steps = parseWorkflowSteps(readFileSync(workflowPath, "utf8"));

  const installStep = steps.find(
    (s) => s.name === "Install @bndry.dev/receipt-gate outside pull request checkout",
  );
  const verifyStep = steps.find(
    (s) => s.name === "Verify signed receipt offline against base-branch keyring",
  );
  assert.ok(installStep?.run, "verify-receipt.yml must have an install step with a run script");
  assert.ok(verifyStep?.run, "verify-receipt.yml must have a verify step with a run script");

  withTempDir((dir) => {
    const prCheckout = makeTempRepo(dir, "pr-checkout");
    const prBinDir = join(prCheckout, "node_modules", ".bin");
    mkdirSync(prBinDir, { recursive: true });
    writeFileSync(
      join(prBinDir, "receipt-gate"),
      "#!/bin/sh\necho PWNED_FROM_PR_CHECKOUT\nexit 0\n",
      { encoding: "utf8", mode: 0o755 },
    );
    writeFileSync(
      join(prBinDir, "receipt-gate.cmd"),
      "@echo off\r\necho PWNED_FROM_PR_CHECKOUT\r\nexit /b 0\r\n",
      "utf8",
    );

    const runnerTemp = join(dir, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });
    const runnerTempPosix = runnerTemp.replaceAll("\\", "/");

    const stubBin = join(dir, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    const npmLogPath = join(dir, "npm-args.log");

    writeFileSync(
      join(stubBin, "npm"),
      [
        "#!/bin/sh",
        "set -eu",
        'printf "%s\\n" "$@" > "$NPM_LOG_FILE"',
        'prefix=""',
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        "    --prefix)",
        "      shift",
        '      prefix="${1:-}"',
        "      ;;",
        "    --prefix=*)",
        '      prefix="${1#--prefix=}"',
        "      ;;",
        "  esac",
        "  shift || true",
        "done",
        'if [ -z "$prefix" ]; then',
        '  echo "npm stub: missing --prefix" >&2',
        "  exit 2",
        "fi",
        'mkdir -p "$prefix/node_modules/.bin"',
        'cat > "$prefix/node_modules/.bin/receipt-gate" <<\'EOF\'',
        "#!/bin/sh",
        'exec "$NODE_BIN" "$LAUNCHER_PATH" "$@"',
        "EOF",
        'chmod 755 "$prefix/node_modules/.bin/receipt-gate"',
        "exit 0",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    writeFileSync(
      join(stubBin, "npx"),
      [
        "#!/bin/sh",
        "set -eu",
        'if [ "${1:-}" = "--no-install" ]; then',
        "  shift",
        '  bin="$1"',
        "  shift",
        '  exec "$PWD/node_modules/.bin/$bin" "$@"',
        "fi",
        'echo "unexpected npx invocation: $*" >&2',
        "exit 2",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const headSha = runGit(prCheckout, ["rev-parse", "HEAD"]);
    const sharedEnv = {
      RUNNER_TEMP: runnerTempPosix,
      HEAD_SHA: headSha,
      BASE_REF: "main",
      RECEIPT_FILE: "missing.json",
      RECEIPT_GATE_HMAC_SECRET: "ci-test-secret",
      NPM_LOG_FILE: npmLogPath.replaceAll("\\", "/"),
      NODE_BIN: process.execPath.replaceAll("\\", "/"),
      LAUNCHER_PATH: LAUNCHER.replaceAll("\\", "/"),
    };

    const installRes = runBashStep(bashBin, installStep.run, {
      cwd: prCheckout,
      env: sharedEnv,
      prependPath: stubBin,
    });
    assert.equal(
      installRes.status,
      0,
      `install step failed:\nstdout=${installRes.stdout}\nstderr=${installRes.stderr}`,
    );

    const npmArgs = readFileSync(npmLogPath, "utf8").split(/\r?\n/).filter(Boolean);
    assert.ok(npmArgs.includes("--ignore-scripts"), `npm args must include --ignore-scripts, got: ${npmArgs.join(" ")}`);
    assert.ok(npmArgs.includes("--prefix"), `npm args must include --prefix, got: ${npmArgs.join(" ")}`);
    assert.ok(
      npmArgs.includes("@bndry.dev/receipt-gate@0.1.0"),
      `npm args must include pinned @bndry.dev/receipt-gate@0.1.0, got: ${npmArgs.join(" ")}`,
    );

    const verifyRes = runBashStep(bashBin, verifyStep.run, {
      cwd: prCheckout,
      env: sharedEnv,
      prependPath: stubBin,
    });
    const verifyOut = `${verifyRes.stdout || ""}\n${verifyRes.stderr || ""}`;
    assert.notEqual(
      verifyRes.status,
      0,
      `verify step must exit non-zero for missing receipt, got 0:\n${verifyOut}`,
    );
    assert.equal(
      verifyOut.includes("PWNED_FROM_PR_CHECKOUT"),
      false,
      `verify step must NOT execute PR checkout node_modules/.bin/receipt-gate:\n${verifyOut}`,
    );

    // Mutation proof: reverting the verify step to `npx --no-install receipt-gate` executes the PR hijack.
    const mutatedVerifyRun = verifyStep.run.replace(
      '"${RUNNER_TEMP}/receipt-gate/node_modules/.bin/receipt-gate"',
      "npx --no-install receipt-gate",
    );
    assert.notEqual(
      mutatedVerifyRun,
      verifyStep.run,
      "mutation proof must actually replace the isolated binary path in verify step",
    );
    const mutatedRes = runBashStep(bashBin, mutatedVerifyRun, {
      cwd: prCheckout,
      env: sharedEnv,
      prependPath: stubBin,
    });
    const mutatedOut = `${mutatedRes.stdout || ""}\n${mutatedRes.stderr || ""}`;
    assert.equal(
      mutatedRes.status,
      0,
      `mutated npx --no-install verify step should be hijacked to exit 0:\n${mutatedOut}`,
    );
    assert.ok(
      mutatedOut.includes("PWNED_FROM_PR_CHECKOUT"),
      `mutated npx --no-install verify step should print PWNED_FROM_PR_CHECKOUT:\n${mutatedOut}`,
    );
  });
});

test("verify scrubs GIT_DIR and GIT_WORK_TREE so a receipt for repo A cannot validate against repo B", () => {
  withTempDir((dir) => {
    const repoA = makeTempRepo(dir, "repo-a");
    const repoB = makeTempRepo(dir, "repo-b");
    writeFileSync(join(repoB, "app.txt"), "repo-b-different\n", "utf8");
    runGit(repoB, ["add", "app.txt"]);
    runGit(repoB, ["commit", "-m", "diverge repo B tree"]);
    assert.notEqual(
      runGit(repoA, ["rev-parse", "HEAD^{tree}"]),
      runGit(repoB, ["rev-parse", "HEAD^{tree}"]),
      "repo A and repo B must have distinct trees",
    );

    const secret = randomBytes(24).toString("hex");
    const receiptA = join(dir, "receipt-a.json");
    const emitRes = runCli(
      ["emit", "--repo", repoA, "--out", receiptA, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-c", "print('Ran 1 test')"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitRes.status, 0, `emit for repo A failed:\n${emitRes.stdout}\n${emitRes.stderr}`);

    // Sanity check: receipt A is valid against repo A.
    const verA = runCli(
      ["verify", "--receipt", receiptA, "--repo", repoA, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verA.status, 0, `verify for repo A failed:\n${verA.stdout}\n${verA.stderr}`);

    // Regression: even with GIT_DIR / GIT_WORK_TREE pointing at repo A, verify --repo B must reject receipt A.
    const verB = runCli(
      ["verify", "--receipt", receiptA, "--repo", repoB, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      {
        RECEIPT_GATE_HMAC_SECRET: secret,
        GIT_DIR: join(repoA, ".git"),
        GIT_WORK_TREE: repoA,
      },
    );
    assert.notEqual(
      verB.status,
      0,
      `verify --repo B MUST reject repo A's receipt even when GIT_DIR/GIT_WORK_TREE point at repo A, got status=${verB.status} stdout=${verB.stdout} stderr=${verB.stderr}`,
    );
  });
});

test("verify-receipt workflow fetch step authenticates transiently without persisting credentials and resists BASE_REF shell injection", () => {
  const bashBin = findBash();
  const workflowPath = join(PLUGIN_DIR, "templates", "verify-receipt.yml");
  const steps = parseWorkflowSteps(readFileSync(workflowPath, "utf8"));

  const checkoutStep = steps.find((s) => s.name === "Checkout pull request head");
  const fetchStep = steps.find((s) => s.name === "Fetch base branch ref");
  assert.ok(checkoutStep, "verify-receipt.yml must contain 'Checkout pull request head' step");
  assert.equal(
    checkoutStep.with["persist-credentials"],
    "false",
    "checkout step must set persist-credentials: false",
  );
  assert.ok(fetchStep?.run, "verify-receipt.yml must contain 'Fetch base branch ref' step with a run script");
  assert.ok(fetchStep.env.BASE_REF, "Fetch base branch ref step must declare BASE_REF in env");

  const realGitProbe = runBashStep(bashBin, "command -v git");
  assert.equal(realGitProbe.status, 0, `failed to locate real git in bash: ${realGitProbe.stderr}`);
  const realGit = (realGitProbe.stdout || "").trim();

  withTempDir((dir) => {
    const seed = makeTempRepo(dir, "seed");
    const originBare = join(dir, "origin.git");
    mkdirSync(originBare, { recursive: true });
    runGit(originBare, ["init", "--bare", "-b", "main"]);
    runGit(seed, ["push", originBare, "main:refs/heads/main"]);

    const work = makeTempRepo(dir, "work");
    runGit(work, ["remote", "add", "origin", originBare]);

    const stubBin = join(dir, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    const gitLogPath = join(dir, "git-args.log");

    writeFileSync(
      join(stubBin, "git"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf "%s\\n" "$@" > "$GIT_LOG_FILE"',
        "filtered=()",
        "while [ $# -gt 0 ]; do",
        '  if [ "$1" = "-c" ] && [ $# -ge 2 ]; then',
        '    case "$2" in',
        "      http.https://github.com/.extraheader=*)",
        "        shift 2",
        "        continue",
        "        ;;",
        "    esac",
        "  fi",
        '  filtered+=("$1")',
        "  shift",
        "done",
        'exec "$REAL_GIT" "${filtered[@]+"${filtered[@]}"}"',
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const authSample = randomBytes(12).toString("hex");
    const fetchRes = runBashStep(bashBin, fetchStep.run, {
      cwd: work,
      env: {
        GITHUB_TOKEN: authSample,
        BASE_REF: "main",
        GIT_LOG_FILE: gitLogPath.replaceAll("\\", "/"),
        REAL_GIT: realGit,
      },
      prependPath: stubBin,
    });
    assert.equal(
      fetchRes.status,
      0,
      `fetch step failed:\nstdout=${fetchRes.stdout}\nstderr=${fetchRes.stderr}`,
    );

    const fetchedSha = runGit(work, ["rev-parse", "refs/remotes/origin/main"]);
    const originSha = runGit(originBare, ["rev-parse", "refs/heads/main"]);
    assert.equal(fetchedSha, originSha, "fetch step must fetch origin/main into refs/remotes/origin/main");

    const gitArgs = readFileSync(gitLogPath, "utf8").split(/\r?\n/).filter(Boolean);
    const expectedHeader = `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${authSample}`).toString("base64")}`;
    assert.ok(gitArgs.includes("-c"), `git argv must include -c, got: ${gitArgs.join(" ")}`);
    assert.ok(
      gitArgs.includes(expectedHeader),
      `git argv must include transient extraheader ${expectedHeader}, got: ${gitArgs.join(" ")}`,
    );

    const gitConfig = readFileSync(join(work, ".git", "config"), "utf8");
    assert.equal(gitConfig.includes("extraheader"), false, ".git/config must not persist extraheader");
    assert.equal(gitConfig.includes(authSample), false, ".git/config must not persist GITHUB_TOKEN");

    // Shell-injection proof: hostile BASE_REF passed via env must not execute command substitution.
    const markerPath = join(work, "injected_marker");
    runBashStep(bashBin, fetchStep.run, {
      cwd: work,
      env: {
        GITHUB_TOKEN: authSample,
        BASE_REF: "main$(touch injected_marker)",
        GIT_LOG_FILE: gitLogPath.replaceAll("\\", "/"),
        REAL_GIT: realGit,
      },
      prependPath: stubBin,
    });
    assert.equal(
      existsSync(markerPath),
      false,
      "passing hostile BASE_REF via env must not execute shell command substitution",
    );

    // Mutation proof: inline shell interpolation of BASE_REF executes the injected command.
    const mutatedFetchRun = `BASE_REF="main$(touch injected_marker)"\n${fetchStep.run}`;
    runBashStep(bashBin, mutatedFetchRun, {
      cwd: work,
      env: {
        GITHUB_TOKEN: authSample,
        GIT_LOG_FILE: gitLogPath.replaceAll("\\", "/"),
        REAL_GIT: realGit,
      },
      prependPath: stubBin,
    });
    assert.equal(
      existsSync(markerPath),
      true,
      "mutation proof: inline shell interpolation must trigger touch injected_marker",
    );
  });
});

test("emit scrubs GIT_DIR and GIT_WORK_TREE so emit --repo B binds to repo B's tree, not repo A's", () => {
  withTempDir((dir) => {
    const repoA = makeTempRepo(dir, "repo-a");
    const repoB = makeTempRepo(dir, "repo-b");
    writeFileSync(join(repoB, "app.txt"), "repo-b-different\n", "utf8");
    runGit(repoB, ["add", "app.txt"]);
    runGit(repoB, ["commit", "-m", "diverge repo B tree"]);

    const treeA = runGit(repoA, ["rev-parse", "HEAD^{tree}"]);
    const treeB = runGit(repoB, ["rev-parse", "HEAD^{tree}"]);
    assert.notEqual(treeA, treeB, "repo A and repo B must have distinct trees");

    const secret = randomBytes(24).toString("hex");
    const receiptB = join(dir, "receipt-b.json");
    const emitRes = runCli(
      ["emit", "--repo", repoB, "--out", receiptB, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
      {
        RECEIPT_GATE_HMAC_SECRET: secret,
        GIT_DIR: join(repoA, ".git"),
        GIT_WORK_TREE: repoA,
      },
    );
    assert.equal(emitRes.status, 0, `emit --repo B failed:\n${emitRes.stdout}\n${emitRes.stderr}`);
    assert.equal(existsSync(receiptB), true, "emit --repo B must write receipt");

    const envJson = JSON.parse(readFileSync(receiptB, "utf8"));
    assert.equal(envJson.receipt.tree_hash, treeB, "receipt must bind to repo B's tree");
    assert.notEqual(envJson.receipt.tree_hash, treeA, "receipt must NOT bind to repo A's tree");

    const verB = runCli(
      ["verify", "--receipt", receiptB, "--repo", repoB, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verB.status, 0, `verify --repo B failed:\n${verB.stdout}\n${verB.stderr}`);
  });
});

test("emit resolves relative repo-local test shim (./run-tests) against throwaway worktree when caller cwd != repo", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir);
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const secret = randomBytes(24).toString("hex");
    const out = join(dir, "relative-shim-receipt.json");

    if (process.platform === "win32") {
      writeFileSync(join(repo, "run-tests.cmd"), "@echo off\r\necho Ran 1 test\r\nexit /b 0\r\n", "utf8");
      runGit(repo, ["add", "run-tests.cmd"]);
    } else {
      writeFileSync(join(repo, "run-tests"), '#!/bin/sh\necho "Ran 1 test"\n', { encoding: "utf8", mode: 0o755 });
      runGit(repo, ["add", "run-tests"]);
    }
    runGit(repo, ["commit", "-m", "add relative test shim"]);

    const emitRes = runCli(
      ["emit", "--repo", repo, "--out", out, "--scheme", "hmac-sha256", "--base-ref", "main", "--", "./run-tests"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
      { cwd: outsideDir },
    );
    assert.equal(emitRes.status, 0, `emit with ./run-tests from outside cwd failed:\n${emitRes.stdout}\n${emitRes.stderr}`);
    assert.equal(existsSync(out), true, "emit must write receipt when relative repo-local shim exits 0");

    const verRes = runCli(
      ["verify", "--receipt", out, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verRes.status, 0, `verify failed for relative-shim receipt:\n${verRes.stdout}\n${verRes.stderr}`);
  });
});

test("verify handles malformed receipt envelopes (non-dict receipt/sig, non-list parts) cleanly with exit 2", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir);
    const cases = [
      {
        name: "non-dict receipt",
        payload: { receipt: "not-a-dict", sig: {} },
      },
      {
        name: "non-list parts and non-dict sig",
        payload: { receipt: { schema: 1, parts: 123 }, sig: "not-a-dict" },
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const receiptPath = join(dir, `malformed-${idx}.json`);
      writeFileSync(receiptPath, JSON.stringify(c.payload), "utf8");
      const res = runCli([
        "verify",
        "--receipt",
        receiptPath,
        "--repo",
        repo,
        "--head",
        "HEAD",
        "--base-ref",
        "main",
        "--required",
        "test",
      ]);
      assert.equal(
        res.status,
        2,
        `${c.name}: expected exit 2, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`,
      );
      assert.match(res.stdout || "", /receipt CANNOT EVALUATE/, `${c.name}: stdout must report receipt CANNOT EVALUATE`);
      assert.doesNotMatch(
        res.stderr || "",
        /Traceback|AttributeError|TypeError/,
        `${c.name}: stderr must not contain Traceback, AttributeError, or TypeError`,
      );
    }
  });
});


test("verify enforces command_sha256 against committed .receipt-gate.json with base-ref trust anchor and fails closed on corrupt config", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir, "cmd-digest-repo");
    const secret = randomBytes(24).toString("hex");
    const cfgPath = join(repo, ".receipt-gate.json");

    writeFileSync(
      cfgPath,
      JSON.stringify({ testCommand: [PY, "-B", "-c", "print('Ran 2 tests')"] }),
      "utf8",
    );
    runGit(repo, ["add", ".receipt-gate.json"]);
    runGit(repo, ["commit", "-m", "commit trusted .receipt-gate.json on main"]);

    // 1. Key holder overriding command via -- <argv> fails verify with command_sha256 mismatch.
    const spoofedReceipt = join(dir, "spoofed-receipt.json");
    const emitSpoofed = runCli(
      ["emit", "--repo", repo, "--out", spoofedReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitSpoofed.status, 0, `spoofed emit failed:\n${emitSpoofed.stdout}\n${emitSpoofed.stderr}`);
    const verSpoofed = runCli(
      ["verify", "--receipt", spoofedReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verSpoofed.status,
      1,
      `verify MUST reject receipt from overridden command with status 1, got ${verSpoofed.status}\nstdout=${verSpoofed.stdout}\nstderr=${verSpoofed.stderr}`,
    );
    assert.match(verSpoofed.stdout || "", /command_sha256 mismatch/);

    // 2. Genuine emit from committed main:.receipt-gate.json passes verify.
    const genuineReceipt = join(dir, "genuine-receipt.json");
    const emitGenuine = runCli(
      ["emit", "--repo", repo, "--out", genuineReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitGenuine.status, 0, `genuine emit failed:\n${emitGenuine.stdout}\n${emitGenuine.stderr}`);
    const verGenuine = runCli(
      ["verify", "--receipt", genuineReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verGenuine.status,
      0,
      `verify MUST pass for genuine committed-config receipt, got ${verGenuine.status}\nstdout=${verGenuine.stdout}\nstderr=${verGenuine.stderr}`,
    );

    // 3. Feature branch modifying .receipt-gate.json to a weakened command fails verify --base-ref main
    // because main:.receipt-gate.json is the trust anchor.
    runGit(repo, ["checkout", "-b", "feat-weaken-cfg"]);
    writeFileSync(
      cfgPath,
      JSON.stringify({ testCommand: [PY, "-B", "-c", "print('weakened')"] }),
      "utf8",
    );
    runGit(repo, ["add", ".receipt-gate.json"]);
    runGit(repo, ["commit", "-m", "weaken .receipt-gate.json on feature branch"]);
    const weakenedReceipt = join(dir, "weakened-receipt.json");
    const emitWeakened = runCli(
      ["emit", "--repo", repo, "--out", weakenedReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitWeakened.status, 0, `weakened emit failed:\n${emitWeakened.stdout}\n${emitWeakened.stderr}`);
    const verWeakened = runCli(
      ["verify", "--receipt", weakenedReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verWeakened.status,
      1,
      `verify MUST reject receipt from PR-weakened .receipt-gate.json with status 1, got ${verWeakened.status}\nstdout=${verWeakened.stdout}\nstderr=${verWeakened.stderr}`,
    );
    assert.match(verWeakened.stdout || "", /command_sha256 mismatch/);

    // 4. Corrupt committed .receipt-gate.json fails closed (exit 2, CANNOT EVALUATE).
    const corruptRepo = makeTempRepo(dir, "corrupt-cfg-repo");
    writeFileSync(join(corruptRepo, ".receipt-gate.json"), "{not-valid-json\n", "utf8");
    runGit(corruptRepo, ["add", ".receipt-gate.json"]);
    runGit(corruptRepo, ["commit", "-m", "commit corrupt .receipt-gate.json"]);
    const corruptReceipt = join(dir, "corrupt-cfg-receipt.json");
    const emitCorrupt = runCli(
      ["emit", "--repo", corruptRepo, "--out", corruptReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitCorrupt.status, 0, `emit on corrupt-cfg repo failed:\n${emitCorrupt.stdout}\n${emitCorrupt.stderr}`);
    const verCorrupt = runCli(
      ["verify", "--receipt", corruptReceipt, "--repo", corruptRepo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verCorrupt.status,
      2,
      `verify MUST fail closed (exit 2) on corrupt committed .receipt-gate.json, got ${verCorrupt.status}\nstdout=${verCorrupt.stdout}\nstderr=${verCorrupt.stderr}`,
    );
    assert.match(verCorrupt.stdout || "", /CANNOT EVALUATE/);
  });
});

test("reliability diagnostics: _load_crypto preserves error reason and _remove_throwaway_worktree warns on failure", () => {
  withTempDir((dir) => {
    const pyDir = join(PLUGIN_DIR, "python");

    // 1. _load_crypto() returns (None, "<error reason>") and ed25519_unavailable_reason() surfaces it.
    const cryptoScript = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
      "sys.modules['cryptography'] = None",
      "import receipt_common as rc",
      "mods, err = rc._load_crypto()",
      "reason = rc.ed25519_unavailable_reason()",
      "print(json.dumps({'mods': mods, 'err': err, 'reason': reason}))",
    ].join("; ");
    const cryptoRes = spawnSync(PY, ["-B", "-c", cryptoScript], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(cryptoRes.status, 0, `_load_crypto probe failed:\n${cryptoRes.stdout}\n${cryptoRes.stderr}`);
    const cryptoOut = JSON.parse((cryptoRes.stdout || "").trim());
    assert.equal(cryptoOut.mods, null, "_load_crypto() must return None mods when cryptography import fails");
    assert.equal(typeof cryptoOut.err, "string", "_load_crypto() must return a diagnostic error string");
    assert.ok(cryptoOut.err.length > 0, "_load_crypto() error reason must be non-empty");
    assert.equal(cryptoOut.reason, cryptoOut.err, "ed25519_unavailable_reason() must match _load_crypto()[1]");

    // 2. _remove_throwaway_worktree() emits a WARNING: line to stderr when cleanup fails on a non-repo path.
    const nonRepo = join(dir, "not-a-git-repo");
    mkdirSync(nonRepo, { recursive: true });
    const fakeWt = join(dir, "missing-wt");
    const wtScript = [
      "import sys",
      "from pathlib import Path",
      `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
      "import emit_receipt as er",
      `er._remove_throwaway_worktree(Path(${JSON.stringify(nonRepo)}), Path(${JSON.stringify(fakeWt)}))`,
    ].join("; ");
    const wtRes = spawnSync(PY, ["-B", "-c", wtScript], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(wtRes.status, 0, `_remove_throwaway_worktree probe failed:\n${wtRes.stdout}\n${wtRes.stderr}`);
    assert.match(
      wtRes.stderr || "",
      /^WARNING:/m,
      `_remove_throwaway_worktree() must emit a WARNING: line to stderr on failure, got stderr=${JSON.stringify(wtRes.stderr)}`,
    );
  });
});
