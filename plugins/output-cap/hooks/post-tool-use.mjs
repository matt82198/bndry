#!/usr/bin/env node
// Claude Code PostToolUse hook entrypoint for @bndry.dev/output-cap.

import { processPostToolUse, readHookStdin } from '../lib/archive.mjs';

function failOneLine(msg) {
  const clean = String(msg).replace(/[\r\n]+/g, ' ').trim();
  process.stderr.write(`${clean}\n`);
  process.exit(2);
}

async function main() {
  let raw;
  try {
    raw = (await readHookStdin()).raw;
  } catch {
    failOneLine('output-cap ERROR: stdin unreadable; original output passed through unchanged');
  }
  if (!raw || !raw.trim()) {
    failOneLine('output-cap ERROR: empty stdin; original output passed through unchanged');
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    failOneLine('output-cap ERROR: malformed JSON on stdin; original output passed through unchanged');
  }

  let result;
  try {
    result = processPostToolUse(payload, { env: process.env });
  } catch (err) {
    failOneLine(`output-cap ERROR: internal error (${err?.message ?? err}); original output passed through unchanged`);
  }

  if (result.action === 'error') {
    failOneLine(result.stderrLine);
  }
  if (result.action === 'passthrough') {
    process.exit(0);
  }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: result.updatedToolOutput,
    },
  }));
}

main();
