#!/usr/bin/env node
// Claude Code PreToolUse Read-cap hook entrypoint for @bndry.dev/output-cap.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPreToolUseRead, readHookStdin } from '../lib/archive.mjs';

export function denyAndExit(stderrLine, reason, io = process) {
  const cleanReason = String(reason ?? '').replace(/[\r\n]+/g, ' ').trim();
  const cleanStderr = String(stderrLine ?? '').replace(/[\r\n]+/g, ' ').trim();
  const stderrText = cleanReason && !cleanStderr.includes(cleanReason)
    ? (cleanStderr ? `${cleanStderr} — ${cleanReason}` : cleanReason)
    : (cleanStderr || cleanReason || 'FAIL-CLOSED (output-cap read-cap): denied');
  io.stderr.write(`${stderrText}\n`);
  io.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: cleanReason || stderrText,
    },
  }));
  io.exitCode = 2;
}

export function handleReadHookResult(result, io = process) {
  if (result && result.action === 'allow') {
    io.exitCode = 0;
    return;
  }
  if (result && result.action === 'deny') {
    denyAndExit(result.stderrLine, result.reason, io);
    return;
  }
  const desc = `unexpected decision ${JSON.stringify(result?.action)}`;
  denyAndExit(`output-cap read-cap ERROR: ${desc}`, `FAIL-CLOSED (output-cap read-cap): ${desc}`, io);
}

async function main() {
  let raw;
  try {
    raw = (await readHookStdin()).raw;
  } catch (err) {
    const msg = `stdin unreadable: ${err?.message ?? err}`;
    denyAndExit(`output-cap read-cap ERROR: ${msg}`, `FAIL-CLOSED (output-cap read-cap): ${msg}`);
    return;
  }
  if (!raw || !raw.trim()) {
    denyAndExit('output-cap read-cap ERROR: empty stdin', 'FAIL-CLOSED (output-cap read-cap): empty stdin');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    denyAndExit('output-cap read-cap ERROR: malformed JSON on stdin', 'FAIL-CLOSED (output-cap read-cap): malformed JSON on stdin');
    return;
  }

  let result;
  try {
    result = processPreToolUseRead(payload, { env: process.env });
  } catch (err) {
    const msg = `internal error: ${err?.message ?? err}`;
    denyAndExit(`output-cap read-cap ERROR: ${msg}`, `FAIL-CLOSED (output-cap read-cap): ${msg}`);
    return;
  }

  handleReadHookResult(result);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  const argvPath = norm(process.argv[1]);
  const selfPath = norm(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? argvPath.toLowerCase() === selfPath.toLowerCase()
    : argvPath === selfPath;
})();

if (isDirectRun) {
  main();
}
