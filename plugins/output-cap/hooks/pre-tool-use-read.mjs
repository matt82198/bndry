#!/usr/bin/env node
// Claude Code PreToolUse Read-cap hook entrypoint for @bndry.dev/output-cap.

import { processPreToolUseRead, readHookStdin } from '../lib/archive.mjs';

function denyAndExit(stderrLine, reason) {
  const cleanStderr = String(stderrLine).replace(/[\r\n]+/g, ' ').trim();
  process.stderr.write(`${cleanStderr}\n`);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(2);
}

async function main() {
  let raw;
  try {
    raw = (await readHookStdin()).raw;
  } catch (err) {
    const msg = `stdin unreadable: ${err?.message ?? err}`;
    denyAndExit(`output-cap read-cap ERROR: ${msg}`, `FAIL-CLOSED (output-cap read-cap): ${msg}`);
  }
  if (!raw || !raw.trim()) {
    denyAndExit('output-cap read-cap ERROR: empty stdin', 'FAIL-CLOSED (output-cap read-cap): empty stdin');
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    denyAndExit('output-cap read-cap ERROR: malformed JSON on stdin', 'FAIL-CLOSED (output-cap read-cap): malformed JSON on stdin');
  }

  let result;
  try {
    result = processPreToolUseRead(payload, { env: process.env });
  } catch (err) {
    const msg = `internal error: ${err?.message ?? err}`;
    denyAndExit(`output-cap read-cap ERROR: ${msg}`, `FAIL-CLOSED (output-cap read-cap): ${msg}`);
  }

  if (result.action === 'deny') {
    denyAndExit(result.stderrLine, result.reason);
  }
  process.exit(0);
}

main();
