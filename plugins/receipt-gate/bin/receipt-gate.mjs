#!/usr/bin/env node
// Cross-platform launcher for @bndry.dev/receipt-gate (Ubuntu + Windows, zero deps).
// Finds python3 or python on PATH; exits non-zero with one clear line if absent.

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PY_DIR = resolve(HERE, "..", "python");

const SCRIPTS = Object.freeze({
  emit: resolve(PY_DIR, "emit_receipt.py"),
  verify: resolve(PY_DIR, "verify_receipt.py"),
  keygen: resolve(PY_DIR, "receipt_common.py"),
});

function findPython() {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const out = `${probe.stdout || ""}${probe.stderr || ""}`.trim();
    if (!probe.error && probe.status === 0 && /^Python\s+3\./i.test(out)) {
      return candidate;
    }
  }
  return null;
}

const args = process.argv.slice(2);
const sub = args[0];

if (!sub || sub === "-h" || sub === "--help") {
  const out = sub ? process.stdout : process.stderr;
  out.write("Usage: receipt-gate <emit|verify|keygen> [options]\n");
  process.exit(sub ? 0 : 2);
}

if (!Object.prototype.hasOwnProperty.call(SCRIPTS, sub)) {
  process.stderr.write(`receipt-gate: unknown subcommand ${JSON.stringify(sub)} (expected emit, verify, or keygen)\n`);
  process.exit(2);
}

const python = findPython();
if (!python) {
  process.stderr.write(
    "receipt-gate: Python 3 not found on PATH (tried python3, python); install Python 3.10+ to emit or verify receipts.\n",
  );
  process.exit(127);
}

const scriptArgs = sub === "keygen" ? ["-B", SCRIPTS[sub], "keygen", ...args.slice(1)] : ["-B", SCRIPTS[sub], ...args.slice(1)];
const result = spawnSync(python, scriptArgs, {
  stdio: "inherit",
  windowsHide: true,
});

if (result.error) {
  process.stderr.write(`receipt-gate: failed to launch ${python}: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(typeof result.status === "number" ? result.status : 1);
