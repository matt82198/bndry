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
      expectedStatus: 2,
    });
  }

  for (const c of cases) {
    const res = runVerify(c.args, c.env);
    if (typeof c.expectedStatus === "number") {
      assert.equal(
        res.status,
        c.expectedStatus,
        `${c.label}: verifier MUST fail with status=${c.expectedStatus}, got status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`,
      );
    } else {
      assert.notEqual(res.status, 0, `${c.label}: verifier MUST fail non-zero, got status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
    }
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
      {
        RECEIPT_GATE_HMAC_SECRET: secret,
        RECEIPT_GATE_KEY: join(dir, "unused-private.pem"),
        GIT_DIR: join(dir, "bogus-git-dir"),
      },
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

      // Corrupt/unreadable keyring on base branch (even alongside matching trusted.pub) must exit 2.
      corruptKeyringRepo = makeTempRepo(dir, "corrupt-kr-repo");
      const badKrDir = join(corruptKeyringRepo, ".bndry", "receipt-gate", "keyring");
      mkdirSync(badKrDir, { recursive: true });
      writeFileSync(join(badKrDir, "trusted.pub"), readFileSync(trustedPub));
      writeFileSync(join(badKrDir, "broken.pub"), "not-a-valid-pem-key\n", "utf8");
      runGit(corruptKeyringRepo, ["add", ".bndry/receipt-gate/keyring/trusted.pub", ".bndry/receipt-gate/keyring/broken.pub"]);
      runGit(corruptKeyringRepo, ["commit", "-m", "corrupt keyring alongside valid key on base"]);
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
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({
          name: "shim-fixture",
          version: "0.0.0",
          private: true,
          scripts: { test: "node -e \"console.log('Ran 1 test')\"" },
        }) + "\n",
        "utf8",
      );
      runGit(repo, ["add", "package.json"]);
      runGit(repo, ["commit", "-m", "add npm test script fixture"]);

      const npmReceiptPath = join(dir, "npm-receipt.json");
      const npmRes = runCli(
        ["emit", "--repo", repo, "--out", npmReceiptPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", "npm", "test"],
        { RECEIPT_GATE_HMAC_SECRET: secret, NPM_CONFIG_CACHE: join(dir, "npm-cache") },
      );
      assert.equal(npmRes.status, 0, `emit with npm test failed:\n${npmRes.stdout}\n${npmRes.stderr}`);
      assert.equal(existsSync(npmReceiptPath), true, "emit must write a receipt for npm test");

      const verNpm = runCli(
        ["verify", "--receipt", npmReceiptPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(verNpm.status, 0, `verify of npm receipt failed:\n${verNpm.stdout}\n${verNpm.stderr}`);

      // An uncounted command like npm --version emits test_count=null and is rejected by default verify.
      const uncountedPath = join(dir, "npm-version-receipt.json");
      const verEmit = runCli(
        ["emit", "--repo", repo, "--out", uncountedPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", "npm", "--version"],
        { RECEIPT_GATE_HMAC_SECRET: secret, NPM_CONFIG_CACHE: join(dir, "npm-cache") },
      );
      assert.equal(verEmit.status, 0, `emit with npm --version failed:\n${verEmit.stdout}\n${verEmit.stderr}`);
      const verUncounted = runCli(
        ["verify", "--receipt", uncountedPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(
        verUncounted.status,
        1,
        `verify MUST reject uncounted npm --version receipt by default, got ${verUncounted.status}:\n${verUncounted.stdout}\n${verUncounted.stderr}`,
      );
      const verUncountedAllowed = runCli(
        ["verify", "--receipt", uncountedPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test", "--allow-uncounted"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(
        verUncountedAllowed.status,
        0,
        `verify --allow-uncounted must accept uncounted receipt:\n${verUncountedAllowed.stdout}\n${verUncountedAllowed.stderr}`,
      );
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
  // The stub uses /usr/bin/env bash. Keep its interpreter in Git for
  // Windows even when System32's WSL launcher precedes Git on PATH.
  if (process.platform === "win32") existingPath = resolve(bashBin, "..") + delimiter + existingPath;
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

function parseConcurrencyGroup(ymlText) {
  const lines = ymlText.split(/\r?\n/);
  let inConcurrency = false;
  let concurrencyIndent = -1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (!inConcurrency) {
      if (/^concurrency:\s*$/.test(trimmed)) {
        inConcurrency = true;
        concurrencyIndent = indent;
      }
      continue;
    }
    if (indent <= concurrencyIndent) break;
    const m = line.match(/^\s*group:\s*(.+?)\s*$/);
    if (m) return m[1].replace(/\s+#.*$/, "").trim();
  }
  return null;
}

function evalWorkflowExpr(template, ctx) {
  const lookup = (path) => {
    const segs = path.trim().split(".");
    let cur = ctx;
    for (const seg of segs) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[seg];
    }
    return cur;
  };
  const evalAtom = (expr) => {
    const trimmed = expr.trim();
    const quoted = trimmed.match(/^'([^']*)'$/);
    if (quoted) return quoted[1];
    const fmt = trimmed.match(/^format\(\s*'([^']*)'\s*,\s*([^)]+)\)$/);
    if (fmt) {
      const val = evalAtom(fmt[2]);
      return fmt[1].replace("{0}", val == null ? "" : String(val));
    }
    return lookup(trimmed);
  };
  const evalInner = (inner) => {
    const orParts = inner.split("||").map((s) => s.trim());
    for (const part of orParts) {
      if (part.includes("&&")) {
        const andParts = part.split("&&").map((s) => s.trim());
        let val = true;
        for (const ap of andParts) {
          const eqMatch = ap.match(/^(.+?)\s*==\s*(.+)$/);
          if (eqMatch) {
            val = evalAtom(eqMatch[1]) === evalAtom(eqMatch[2]);
          } else {
            val = evalAtom(ap);
          }
          if (!val) break;
        }
        if (val) return val;
      } else {
        const val = evalAtom(part);
        if (val) return val;
      }
    }
    return "";
  };
  return String(template).replace(/\$\{\{\s*([\s\S]+?)\s*\}\}/g, (_m, inner) => {
    const v = evalInner(inner);
    return v == null ? "" : String(v);
  });
}

test("emit subprocess timeout kills grandchild holding stdout/stderr and exits 2 with ReceiptError (no traceback)", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir, "timeout-repo");
    const secret = randomBytes(24).toString("hex");
    const outPath = join(dir, "timeout-receipt.json");
    const grandchildPidFile = join(dir, "grandchild.pid");

    const spawnerScript = [
      "import subprocess, sys, time",
      `gc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(6)"])`,
      `open(${JSON.stringify(grandchildPidFile)}, "w", encoding="utf-8").write(str(gc.pid))`,
      "time.sleep(6)",
    ].join("; ");

    const t0 = Date.now();
    const res = runCli(
      [
        "emit",
        "--repo",
        repo,
        "--out",
        outPath,
        "--scheme",
        "hmac-sha256",
        "--base-ref",
        "main",
        "--timeout",
        "0.5",
        "--",
        PY,
        "-B",
        "-c",
        spawnerScript,
      ],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    const elapsedMs = Date.now() - t0;

    try {
      assert.equal(
        res.status,
        2,
        `timed-out emit must exit 2 (ReceiptError), got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`,
      );
      assert.equal(existsSync(outPath), false, "timed-out emit must NOT write a receipt");
      assert.match(
        res.stderr || "",
        /ERROR:.*timed out/i,
        `timed-out emit stderr must report ReceiptError timeout, got:\n${res.stderr}`,
      );
      assert.doesNotMatch(
        res.stderr || "",
        /Traceback|TimeoutExpired|unrecognized arguments/i,
        `timed-out emit stderr must not leak Python traceback or argparse error:\n${res.stderr}`,
      );
      assert.ok(
        elapsedMs < 4000,
        `timed-out emit must terminate grandchild tree without hanging for 6s pipe EOF (took ${elapsedMs}ms)`,
      );
      assert.equal(existsSync(grandchildPidFile), true, "test spawner must have recorded grandchild PID");
      const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      assert.ok(Number.isInteger(gcPid) && gcPid > 0, `expected numeric grandchild PID, got ${gcPid}`);
      let stillAlive = true;
      try {
        process.kill(gcPid, 0);
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, `grandchild PID ${gcPid} must be terminated on timeout`);
    } finally {
      if (existsSync(grandchildPidFile)) {
        const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
        if (Number.isInteger(gcPid) && gcPid > 0) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // already dead
          }
        }
      }
    }
  });
});

test("emit pins run_parts to originally resolved HEAD and rejects mid-run HEAD movement", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir, "head-race-repo");
    const secret = randomBytes(24).toString("hex");
    const outPath = join(dir, "head-race-receipt.json");
    const pyDir = join(PLUGIN_DIR, "python");

    // Commit C1 (broken) on main; commit C2 (fixed) on branch 'ahead'; worktree starts at C1.
    writeFileSync(join(repo, "app.txt"), "broken\n", "utf8");
    runGit(repo, ["add", "app.txt"]);
    runGit(repo, ["commit", "-m", "commit C1 broken"]);
    const c1 = runGit(repo, ["rev-parse", "HEAD"]);

    runGit(repo, ["checkout", "-b", "ahead"]);
    writeFileSync(join(repo, "app.txt"), "fixed\n", "utf8");
    runGit(repo, ["add", "app.txt"]);
    runGit(repo, ["commit", "-m", "commit C2 fixed"]);
    const c2 = runGit(repo, ["rev-parse", "HEAD"]);

    runGit(repo, ["checkout", "-B", "work", c1]);

    // Advance caller HEAD from C1 to C2 right after merge-base runs (between main() resolving HEAD and run_parts()).
    const raceDriver = [
      "import os, subprocess, sys",
      `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
      "import emit_receipt as er",
      "real_run = subprocess.run",
      "moved = {'done': False}",
      "def wrapped_run(cmd, *args, **kwargs):",
      "    res = real_run(cmd, *args, **kwargs)",
      "    if not moved['done'] and isinstance(cmd, list) and cmd and cmd[0] == 'git' and 'merge-base' in cmd:",
      "        moved['done'] = True",
      `        real_run(['git', '-C', ${JSON.stringify(repo)}, 'reset', '--hard', ${JSON.stringify(c2)}], check=True, capture_output=True, encoding='utf-8', errors='replace')`,
      "    return res",
      "er.subprocess.run = wrapped_run",
      `rc_code = er.main(['--repo', ${JSON.stringify(repo)}, '--out', ${JSON.stringify(outPath)}, '--scheme', 'hmac-sha256', '--base-ref', 'main', '--', sys.executable, '-B', '-c', "from pathlib import Path; import sys; ok = Path('app.txt').read_text(encoding='utf-8').strip() == 'fixed'; print('Ran 1 test'); sys.exit(0 if ok else 1)"], environ={**os.environ, 'RECEIPT_GATE_HMAC_SECRET': ${JSON.stringify(secret)}})`,
      "sys.exit(rc_code)",
    ].join("\n");

    const res = spawnSync(PY, ["-B", "-c", raceDriver], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.notEqual(
      res.status,
      0,
      `emit MUST fail when HEAD moves between resolution and run_parts, got status=${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`,
    );
    assert.equal(existsSync(outPath), false, "emit MUST NOT sign a receipt for C1 after HEAD moved to C2");
  });
});

test("emit caller-state check fails closed on git status errors and detects mutations to already-dirty or untracked files", () => {
  withTempDir((dir) => {
    const pyDir = join(PLUGIN_DIR, "python");
    const secret = randomBytes(24).toString("hex");

    // 1. Non-zero git status exit code with empty stdout must fail closed (exit 2).
    const statusFailRepo = makeTempRepo(dir, "status-fail-repo");
    const statusFailOut = join(dir, "status-fail-receipt.json");
    const statusFailDriver = [
      "import os, subprocess, sys",
      `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
      "import emit_receipt as er",
      "real_run = subprocess.run",
      "def wrapped_run(cmd, *args, **kwargs):",
      "    if isinstance(cmd, list) and cmd and cmd[0] == 'git' and 'status' in cmd:",
      "        return subprocess.CompletedProcess(cmd, 128, stdout='', stderr='fatal: status failed')",
      "    return real_run(cmd, *args, **kwargs)",
      "er.subprocess.run = wrapped_run",
      `sys.exit(er.main(['--repo', ${JSON.stringify(statusFailRepo)}, '--out', ${JSON.stringify(statusFailOut)}, '--scheme', 'hmac-sha256', '--base-ref', 'main', '--', sys.executable, '-B', '-c', "print('Ran 1 test')"], environ={**os.environ, 'RECEIPT_GATE_HMAC_SECRET': ${JSON.stringify(secret)}}))`,
    ].join("\n");
    const statusFailRes = spawnSync(PY, ["-B", "-c", statusFailDriver], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(
      statusFailRes.status,
      2,
      `failed git status must exit 2, got ${statusFailRes.status}\nstdout=${statusFailRes.stdout}\nstderr=${statusFailRes.stderr}`,
    );
    assert.equal(existsSync(statusFailOut), false, "emit must NOT write receipt when git status fails");

    // 2. Mutating an already-dirty tracked file in the caller repo must be detected (exit 2).
    const dirtyRepo = makeTempRepo(dir, "dirty-mutate-repo");
    const dirtyFile = join(dirtyRepo, "app.txt");
    writeFileSync(dirtyFile, "dirty-before\n", "utf8");
    const dirtyOut = join(dir, "dirty-mutate-receipt.json");
    const dirtyRes = runCli(
      [
        "emit",
        "--repo",
        dirtyRepo,
        "--out",
        dirtyOut,
        "--scheme",
        "hmac-sha256",
        "--base-ref",
        "main",
        "--",
        PY,
        "-B",
        "-c",
        "import os; from pathlib import Path; Path(os.environ['CALLER_TARGET']).write_text('dirty-after\\n', encoding='utf-8'); print('Ran 1 test')",
      ],
      { RECEIPT_GATE_HMAC_SECRET: secret, CALLER_TARGET: dirtyFile },
    );
    assert.equal(
      dirtyRes.status,
      2,
      `mutating an already-dirty caller file must exit 2, got ${dirtyRes.status}\nstdout=${dirtyRes.stdout}\nstderr=${dirtyRes.stderr}`,
    );
    assert.equal(existsSync(dirtyOut), false, "emit must NOT write receipt after already-dirty caller file mutation");

    // 3. Mutating an untracked file inside an existing untracked directory must be detected (exit 2).
    const untrackedRepo = makeTempRepo(dir, "untracked-mutate-repo");
    const untrackedDir = join(untrackedRepo, "scratch");
    mkdirSync(untrackedDir, { recursive: true });
    const untrackedFile = join(untrackedDir, "note.txt");
    writeFileSync(untrackedFile, "u1\n", "utf8");
    const untrackedOut = join(dir, "untracked-mutate-receipt.json");
    const untrackedRes = runCli(
      [
        "emit",
        "--repo",
        untrackedRepo,
        "--out",
        untrackedOut,
        "--scheme",
        "hmac-sha256",
        "--base-ref",
        "main",
        "--",
        PY,
        "-B",
        "-c",
        "import os; from pathlib import Path; Path(os.environ['CALLER_TARGET']).write_text('u2\\n', encoding='utf-8'); print('Ran 1 test')",
      ],
      { RECEIPT_GATE_HMAC_SECRET: secret, CALLER_TARGET: untrackedFile },
    );
    assert.equal(
      untrackedRes.status,
      2,
      `mutating an untracked caller file must exit 2, got ${untrackedRes.status}\nstdout=${untrackedRes.stdout}\nstderr=${untrackedRes.stderr}`,
    );
    assert.equal(existsSync(untrackedOut), false, "emit must NOT write receipt after untracked caller file mutation");
  });
});

test("verify-receipt workflow exposes no HMAC secret to pull_request jobs, enforces --require-config on base, and isolates concurrency by PR number", () => {
  const bashBin = findBash();
  const workflowPath = join(PLUGIN_DIR, "templates", "verify-receipt.yml");
  const ymlText = readFileSync(workflowPath, "utf8");
  const steps = parseWorkflowSteps(ymlText);
  const installStep = steps.find(
    (s) => s.name === "Install @bndry.dev/receipt-gate outside pull request checkout",
  );
  const verifyStep = steps.find(
    (s) => s.name === "Verify signed receipt offline against base-branch keyring",
  );
  assert.ok(installStep?.run, "verify-receipt.yml must define install step");
  assert.ok(verifyStep?.run, "verify-receipt.yml must define verify step");

  // 1. Concurrency group must distinguish two fork PRs that share the same head_ref.
  const groupExpr = parseConcurrencyGroup(ymlText);
  assert.ok(groupExpr, "verify-receipt.yml must declare concurrency.group");
  const groupPr101 = evalWorkflowExpr(groupExpr, {
    github: {
      workflow: "verify-receipt",
      event_name: "pull_request",
      head_ref: "main",
      ref: "refs/pull/101/merge",
      event: { pull_request: { number: 101 } },
    },
  });
  const groupPr102 = evalWorkflowExpr(groupExpr, {
    github: {
      workflow: "verify-receipt",
      event_name: "pull_request",
      head_ref: "main",
      ref: "refs/pull/102/merge",
      event: { pull_request: { number: 102 } },
    },
  });
  assert.notEqual(
    groupPr101,
    groupPr102,
    `two PRs sharing head_ref='main' must not share a concurrency group (both evaluated to ${JSON.stringify(groupPr101)})`,
  );

  withTempDir((dir) => {
    const repoSecret = randomBytes(24).toString("hex");
    const runnerTemp = join(dir, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });
    const runnerTempPosix = runnerTemp.replaceAll("\\", "/");
    const stubBin = join(dir, "stub-bin");
    mkdirSync(stubBin, { recursive: true });

    writeFileSync(
      join(stubBin, "npm"),
      [
        "#!/bin/sh",
        "set -eu",
        'prefix=""',
        "while [ $# -gt 0 ]; do",
        '  case "$1" in',
        "    --prefix) shift; prefix=\"${1:-}\" ;;",
        "    --prefix=*) prefix=\"${1#--prefix=}\" ;;",
        "  esac",
        "  shift || true",
        "done",
        'mkdir -p "$prefix/node_modules/.bin"',
        'cat > "$prefix/node_modules/.bin/receipt-gate" <<\'EOF\'',
        "#!/bin/sh",
        'exec "$NODE_BIN" "$LAUNCHER_PATH" "$@"',
        "EOF",
        'chmod 755 "$prefix/node_modules/.bin/receipt-gate"',
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const repo = makeTempRepo(dir, "wf-trust-repo");
    const installRes = runBashStep(bashBin, installStep.run, {
      cwd: repo,
      env: {
        RUNNER_TEMP: runnerTempPosix,
        NODE_BIN: process.execPath.replaceAll("\\", "/"),
        LAUNCHER_PATH: LAUNCHER.replaceAll("\\", "/"),
      },
      prependPath: stubBin,
    });
    assert.equal(installRes.status, 0, `install step failed:\n${installRes.stdout}\n${installRes.stderr}`);

    // Create origin/main ref pointing at base commit.
    const buildStepEnv = (headSha, receiptRel) => {
      const ctx = {
        github: {
          sha: headSha,
          base_ref: "main",
          event: { pull_request: { head: { sha: headSha }, number: 31 } },
        },
        secrets: { RECEIPT_GATE_HMAC_SECRET: repoSecret },
      };
      const out = {
        RUNNER_TEMP: runnerTempPosix,
        NODE_BIN: process.execPath.replaceAll("\\", "/"),
        LAUNCHER_PATH: LAUNCHER.replaceAll("\\", "/"),
      };
      for (const [k, rawVal] of Object.entries(verifyStep.env || {})) {
        out[k] = k === "RECEIPT_FILE" ? receiptRel : evalWorkflowExpr(rawVal, ctx);
      }
      return out;
    };

    runGit(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const hmacReceipt = join(repo, "forged-hmac.json");
    const emitHmac = runCli(
      ["emit", "--repo", repo, "--out", hmacReceipt, "--scheme", "hmac-sha256", "--base-ref", "origin/main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
      { RECEIPT_GATE_HMAC_SECRET: repoSecret },
    );
    assert.equal(emitHmac.status, 0, emitHmac.stderr);

    // 2. Forged HMAC receipt must NOT verify under the PR workflow even when repoSecret exists in CI secrets store.
    const headSha0 = runGit(repo, ["rev-parse", "HEAD"]);
    const hmacWfRes = runBashStep(bashBin, verifyStep.run, {
      cwd: repo,
      env: buildStepEnv(headSha0, "forged-hmac.json"),
      prependPath: stubBin,
    });
    assert.equal(
      hmacWfRes.status,
      2,
      `workflow verify step MUST NOT wire secrets.RECEIPT_GATE_HMAC_SECRET (forged HMAC must fail with exit 2), got ${hmacWfRes.status}\nstdout=${hmacWfRes.stdout}\nstderr=${hmacWfRes.stderr}`,
    );

    if (hasCryptography()) {
      // 3. Base branch has Ed25519 keyring but NO .receipt-gate.json; PR adds .receipt-gate.json on HEAD.
      const privKey = join(dir, "ci-trusted.pem");
      const pubKey = join(dir, "ci-trusted.pub");
      assert.equal(runCli(["keygen", "--private", privKey, "--public", pubKey]).status, 0);

      const krDir = join(repo, ".bndry", "receipt-gate", "keyring");
      mkdirSync(krDir, { recursive: true });
      writeFileSync(join(krDir, "trusted.pub"), readFileSync(pubKey));
      runGit(repo, ["add", ".bndry/receipt-gate/keyring/trusted.pub"]);
      runGit(repo, ["commit", "-m", "commit base keyring without config"]);
      runGit(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

      runGit(repo, ["checkout", "-b", "pr-head-only-cfg"]);
      writeFileSync(
        join(repo, ".receipt-gate.json"),
        JSON.stringify({ testCommand: [PY, "-B", "-c", "print('Ran 1 test')"] }),
        "utf8",
      );
      runGit(repo, ["add", ".receipt-gate.json"]);
      runGit(repo, ["commit", "-m", "PR introduces own .receipt-gate.json"]);
      const prHeadOnlyCfg = runGit(repo, ["rev-parse", "HEAD"]);
      const edReceiptHeadOnly = join(repo, "ed-head-only.json");
      assert.equal(
        runCli(["emit", "--repo", repo, "--out", edReceiptHeadOnly, "--scheme", "ed25519", "--key", privKey, "--base-ref", "origin/main"]).status,
        0,
      );

      const headOnlyRes = runBashStep(bashBin, verifyStep.run, {
        cwd: repo,
        env: buildStepEnv(prHeadOnlyCfg, "ed-head-only.json"),
        prependPath: stubBin,
      });
      assert.equal(
        headOnlyRes.status,
        2,
        `workflow verify step (--require-config) MUST fail closed (exit 2) when origin/main lacks .receipt-gate.json, got ${headOnlyRes.status}\nstdout=${headOnlyRes.stdout}\nstderr=${headOnlyRes.stderr}`,
      );

      // 4. Once origin/main commits .receipt-gate.json, a matching Ed25519 PR receipt passes with exit 0.
      runGit(repo, ["checkout", "main"]);
      writeFileSync(
        join(repo, ".receipt-gate.json"),
        JSON.stringify({ testCommand: [PY, "-B", "-c", "print('Ran 2 tests')"] }),
        "utf8",
      );
      runGit(repo, ["add", ".receipt-gate.json"]);
      runGit(repo, ["commit", "-m", "commit base .receipt-gate.json"]);
      runGit(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

      runGit(repo, ["checkout", "-b", "pr-valid-ed"]);
      writeFileSync(join(repo, "feature.txt"), "ok\n", "utf8");
      runGit(repo, ["add", "feature.txt"]);
      runGit(repo, ["commit", "-m", "feature commit"]);
      const prValidHead = runGit(repo, ["rev-parse", "HEAD"]);
      const edValidReceipt = join(repo, "ed-valid.json");
      assert.equal(
        runCli(["emit", "--repo", repo, "--out", edValidReceipt, "--scheme", "ed25519", "--key", privKey, "--base-ref", "origin/main"]).status,
        0,
      );

      const validWfRes = runBashStep(bashBin, verifyStep.run, {
        cwd: repo,
        env: buildStepEnv(prValidHead, "ed-valid.json"),
        prependPath: stubBin,
      });
      assert.equal(
        validWfRes.status,
        0,
        `workflow verify step must accept valid Ed25519 receipt against base keyring + base config:\nstdout=${validWfRes.stdout}\nstderr=${validWfRes.stderr}`,
      );
    }
  });
});

test("verify enforces test_count >= 1 (rejecting zero-test and uncounted runs) and emit parses Node spec and plugin counts", () => {
  withTempDir((dir) => {
    const repo = makeTempRepo(dir, "test-count-repo");
    const secret = randomBytes(24).toString("hex");

    // 1. Command reporting 0 tests (Ran 0 tests) must fail verify even with --allow-uncounted.
    const zeroReceipt = join(dir, "zero-tests.json");
    const emitZero = runCli(
      ["emit", "--repo", repo, "--out", zeroReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 0 tests')"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitZero.status, 0, emitZero.stderr);
    assert.equal(JSON.parse(readFileSync(zeroReceipt, "utf8")).receipt.parts[0].test_count, 0);

    const verZero = runCli(
      ["verify", "--receipt", zeroReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verZero.status,
      1,
      `verify MUST reject 0-test receipt with exit 1, got ${verZero.status}\nstdout=${verZero.stdout}\nstderr=${verZero.stderr}`,
    );
    assert.match(verZero.stdout || "", /test_count=0/);

    const verZeroAllowUncounted = runCli(
      ["verify", "--receipt", zeroReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test", "--allow-uncounted"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verZeroAllowUncounted.status,
      1,
      `verify --allow-uncounted MUST STILL reject explicit test_count=0, got ${verZeroAllowUncounted.status}\nstdout=${verZeroAllowUncounted.stdout}`,
    );

    // 2. Silent command (test_count=null) must fail default verify and pass only with --allow-uncounted.
    const silentReceipt = join(dir, "silent-tests.json");
    const emitSilent = runCli(
      ["emit", "--repo", repo, "--out", silentReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "pass"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitSilent.status, 0, emitSilent.stderr);
    assert.equal(JSON.parse(readFileSync(silentReceipt, "utf8")).receipt.parts[0].test_count, null);

    const verSilent = runCli(
      ["verify", "--receipt", silentReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verSilent.status,
      1,
      `default verify MUST reject uncounted/no-op receipt with exit 1, got ${verSilent.status}\nstdout=${verSilent.stdout}`,
    );

    const verSilentAllowed = runCli(
      ["verify", "--receipt", silentReceipt, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test", "--allow-uncounted"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verSilentAllowed.status,
      0,
      `verify --allow-uncounted must accept test_count=null:\n${verSilentAllowed.stdout}\n${verSilentAllowed.stderr}`,
    );

    // 3. Node --test spec reporter ('\u2139 pass N') and plugin runner ('N pass, 0 fail') parse as positive counts.
    for (const [label, snippet, expected] of [
      ["node-spec", "import sys; sys.stdout.buffer.write('\\u2139 pass 5\\n'.encode('utf-8'))", 5],
      ["plugin-runner", "print('4 pass, 0 fail')", 4],
    ]) {
      const rPath = join(dir, `${label}.json`);
      const em = runCli(
        ["emit", "--repo", repo, "--out", rPath, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", snippet],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(em.status, 0, `${label} emit failed:\n${em.stdout}\n${em.stderr}`);
      assert.equal(
        JSON.parse(readFileSync(rPath, "utf8")).receipt.parts[0].test_count,
        expected,
        `${label} must parse test_count=${expected}`,
      );
      const vr = runCli(
        ["verify", "--receipt", rPath, "--repo", repo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      );
      assert.equal(vr.status, 0, `${label} verify failed:\n${vr.stdout}\n${vr.stderr}`);
    }
  });
});

test("subdirectory --repo, JSON null policy, custom --part with testCommand, non-ASCII keyring names, and 0600-before-write keygen", () => {
  withTempDir((dir) => {
    const secret = randomBytes(24).toString("hex");
    const pyDir = join(PLUGIN_DIR, "python");

    // 1. Subdirectory --repo must enforce committed root .receipt-gate.json and accept genuine emit/verify.
    const subRepo = makeTempRepo(dir, "subdir-repo");
    const nestedDir = join(subRepo, "packages", "nested");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "marker.txt"), "nested\n", "utf8");
    writeFileSync(
      join(subRepo, ".receipt-gate.json"),
      JSON.stringify({ testCommand: [PY, "-B", "-c", "print('Ran 2 tests')"] }),
      "utf8",
    );
    runGit(subRepo, ["add", "packages/nested/marker.txt", ".receipt-gate.json"]);
    runGit(subRepo, ["commit", "-m", "add root config and nested subdir"]);

    const spoofedSubReceipt = join(dir, "spoofed-sub.json");
    assert.equal(
      runCli(
        ["emit", "--repo", subRepo, "--out", spoofedSubReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      ).status,
      0,
    );
    const verSpoofedFromSub = runCli(
      ["verify", "--receipt", spoofedSubReceipt, "--repo", nestedDir, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verSpoofedFromSub.status,
      1,
      `verify --repo <subdir> MUST enforce root .receipt-gate.json and reject spoofed command, got ${verSpoofedFromSub.status}\nstdout=${verSpoofedFromSub.stdout}\nstderr=${verSpoofedFromSub.stderr}`,
    );
    assert.match(verSpoofedFromSub.stdout || "", /command_sha256 mismatch/);

    const genuineSubReceipt = join(dir, "genuine-sub.json");
    const emitFromSub = runCli(
      ["emit", "--repo", nestedDir, "--out", genuineSubReceipt, "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitFromSub.status, 0, `emit --repo <subdir> failed:\n${emitFromSub.stdout}\n${emitFromSub.stderr}`);
    const verGenuineFromSub = runCli(
      ["verify", "--receipt", genuineSubReceipt, "--repo", nestedDir, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(verGenuineFromSub.status, 0, `verify --repo <subdir> failed:\n${verGenuineFromSub.stdout}\n${verGenuineFromSub.stderr}`);

    // 2. Custom --part unit with committed testCommand config must verify under --required unit.
    const unitReceipt = join(dir, "custom-part-unit.json");
    const emitUnit = runCli(
      ["emit", "--repo", subRepo, "--out", unitReceipt, "--part", "unit", "--scheme", "hmac-sha256", "--base-ref", "main"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(emitUnit.status, 0, `emit --part unit failed:\n${emitUnit.stdout}\n${emitUnit.stderr}`);
    const verUnit = runCli(
      ["verify", "--receipt", unitReceipt, "--repo", subRepo, "--head", "HEAD", "--base-ref", "main", "--required", "unit"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verUnit.status,
      0,
      `verify --required unit with testCommand config must pass, got ${verUnit.status}\nstdout=${verUnit.stdout}\nstderr=${verUnit.stderr}`,
    );

    // 3. Committed JSON null policy must fail closed (exit 2), never fall back to missing/head.
    const nullRepo = makeTempRepo(dir, "null-cfg-repo");
    writeFileSync(join(nullRepo, ".receipt-gate.json"), "null\n", "utf8");
    runGit(nullRepo, ["add", ".receipt-gate.json"]);
    runGit(nullRepo, ["commit", "-m", "commit JSON null .receipt-gate.json"]);
    const nullReceipt = join(dir, "null-cfg-receipt.json");
    assert.equal(
      runCli(
        ["emit", "--repo", nullRepo, "--out", nullReceipt, "--scheme", "hmac-sha256", "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"],
        { RECEIPT_GATE_HMAC_SECRET: secret },
      ).status,
      0,
    );
    const verNull = runCli(
      ["verify", "--receipt", nullReceipt, "--repo", nullRepo, "--head", "HEAD", "--base-ref", "main", "--required", "test"],
      { RECEIPT_GATE_HMAC_SECRET: secret },
    );
    assert.equal(
      verNull.status,
      2,
      `committed JSON null policy MUST exit 2 (CANNOT EVALUATE), got ${verNull.status}\nstdout=${verNull.stdout}\nstderr=${verNull.stderr}`,
    );
    assert.match(verNull.stdout || "", /CANNOT EVALUATE/);

    if (hasCryptography()) {
      // 4. Non-ASCII filename in base keyring (quoted by git ls-tree without -z) must NOT be silently skipped.
      const nonAsciiRepo = makeTempRepo(dir, "non-ascii-kr-repo");
      const privKey = join(dir, "na-trusted.pem");
      const pubKey = join(dir, "na-trusted.pub");
      assert.equal(runCli(["keygen", "--private", privKey, "--public", pubKey]).status, 0);

      const krDir = join(nonAsciiRepo, ".bndry", "receipt-gate", "keyring");
      mkdirSync(krDir, { recursive: true });
      writeFileSync(join(krDir, "trusted.pub"), readFileSync(pubKey));
      writeFileSync(join(krDir, "corrupt-\u00e9.pub"), "not-a-valid-pem\n", "utf8");
      runGit(nonAsciiRepo, ["add", ".bndry/receipt-gate/keyring"]);
      runGit(nonAsciiRepo, ["commit", "-m", "commit trusted + non-ASCII corrupt key"]);

      const naReceipt = join(dir, "na-receipt.json");
      assert.equal(
        runCli(["emit", "--repo", nonAsciiRepo, "--out", naReceipt, "--scheme", "ed25519", "--key", privKey, "--base-ref", "main", "--", PY, "-B", "-c", "print('Ran 1 test')"]).status,
        0,
      );
      const verNa = runCli([
        "verify",
        "--receipt",
        naReceipt,
        "--repo",
        nonAsciiRepo,
        "--head",
        "HEAD",
        "--base-ref",
        "main",
        "--required",
        "test",
        "--keyring-path",
        ".bndry/receipt-gate/keyring",
      ]);
      assert.equal(
        verNa.status,
        2,
        `non-ASCII corrupt .pub key must NOT be skipped by git quoting (expected exit 2), got ${verNa.status}\nstdout=${verNa.stdout}\nstderr=${verNa.stderr}`,
      );

      // 5. generate_ed25519_keypair must apply 0600 permissions BEFORE writing private key bytes.
      const keyPriv = join(dir, "perm-check.pem");
      const keyPub = join(dir, "perm-check.pub");
      const keygenProbe = [
        "import json, os, sys",
        "from pathlib import Path",
        `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
        "import receipt_common as rc",
        "real_chmod = os.chmod",
        "chmod_sizes = []",
        "def tracked_chmod(path, mode, *a, **kw):",
        "    chmod_sizes.append({'size_at_chmod': Path(path).stat().st_size, 'mode': mode})",
        "    return real_chmod(path, mode, *a, **kw)",
        "rc.os.chmod = tracked_chmod",
        `rc.generate_ed25519_keypair(${JSON.stringify(keyPriv)}, ${JSON.stringify(keyPub)})`,
        "print(json.dumps({'chmod_sizes': chmod_sizes, 'final_size': Path(" + JSON.stringify(keyPriv) + ").stat().st_size}))",
      ].join("\n");
      const kgProbeRes = spawnSync(PY, ["-B", "-c", keygenProbe], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
      assert.equal(kgProbeRes.status, 0, `keygen perm probe failed:\n${kgProbeRes.stdout}\n${kgProbeRes.stderr}`);
      const kgOut = JSON.parse((kgProbeRes.stdout || "").trim());
      assert.ok(kgOut.chmod_sizes.length >= 1, "generate_ed25519_keypair must call os.chmod(0o600)");
      assert.equal(
        kgOut.chmod_sizes[0].size_at_chmod,
        0,
        `private key file must have 0 bytes when os.chmod(0o600) is applied, got ${kgOut.chmod_sizes[0].size_at_chmod} bytes`,
      );
      assert.equal(kgOut.chmod_sizes[0].mode, 0o600);
      assert.ok(kgOut.final_size > 0, "private key file must be non-empty after keygen");
    }
  });
});
