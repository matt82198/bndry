import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

function runCli(args, extraEnv = {}) {
  const env = { ...process.env };
  // Never inherit any real machine receipt keys into tests.
  for (const k of Object.keys(env)) {
    if (/^(RECEIPT_GATE_|AESOP_RECEIPT_|GIT_)/i.test(k)) delete env[k];
  }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    encoding: "utf8",
    env,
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
