#!/usr/bin/env node
// Claude Code PostToolUse hook entrypoint for @bndry.dev/output-cap.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processPostToolUse, readHookStdin } from '../lib/archive.mjs';

export function failOneLine(msg, io = process) {
  const clean = String(msg).replace(/[\r\n]+/g, ' ').trim();
  io.stderr.write(`${clean}\n`);
  if (io === process) {
    process.exit(2);
  }
  io.exitCode = 2;
}

export function handlePostHookResult(result, io = process) {
  if (!result || result.action === 'error') {
    failOneLine(result?.stderrLine ?? 'output-cap ERROR: internal error; original output passed through unchanged', io);
    return;
  }
  if (result.action === 'passthrough') {
    if (io === process) {
      process.exit(0);
    }
    io.exitCode = 0;
    return;
  }
  if (result.action === 'replace') {
    io.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: result.updatedToolOutput,
      },
    }));
    io.exitCode = 0;
    return;
  }
  failOneLine(`output-cap ERROR: unexpected decision ${JSON.stringify(result.action)}; original output passed through unchanged`, io);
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

  handlePostHookResult(result);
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
