#!/usr/bin/env node
// Standalone Claude Code PreToolUse hook for @bndry.dev/file-leases.
// Reads PreToolUse JSON on stdin, checks Edit/Write against the filesystem
// lease store using session_id as owner, and fails closed on unreadable state.

import fs from 'node:fs';
import { evaluatePreToolUse, NO_DECISION } from '../lib/hook.mjs';

function writeDeny(reason) {
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main() {
  let raw;
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch (err) {
    writeDeny(`File lease hook failed reading stdin (fail-closed): ${err?.message ?? err}`);
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    writeDeny(`File lease hook received malformed JSON payload (fail-closed): ${err?.message ?? err}`);
    return;
  }

  try {
    const result = evaluatePreToolUse(input, { env: process.env });
    if (result !== NO_DECISION) {
      writeDeny(result?.reason ?? 'Blocked by file lease guard (fail-closed).');
    }
  } catch {
    writeDeny('File lease evaluation failed (fail-closed).');
  }
}

main();
