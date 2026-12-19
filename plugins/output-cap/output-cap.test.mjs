import assert from 'node:assert/strict';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITIES,
  OUTPUT_CAP_HINT,
  READ_CAP_HINT,
  assignArm,
  evaluateReadDecision,
  parseOutputCapConfig,
  parseReadCapConfig,
  register,
  sessionDirectory,
  sha256Hex,
  sliceOutput,
  wrapLongLines,
} from './hooks/register.js';
import {
  processPostToolUse,
  processPreToolUseRead,
  saveArchive,
} from './lib/archive.mjs';
import { handleReadHookResult } from './hooks/pre-tool-use-read.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POST_HOOK = path.join(HERE, 'hooks', 'post-tool-use.mjs');
const READ_HOOK = path.join(HERE, 'hooks', 'pre-tool-use-read.mjs');

const nodeSha256 = (input) => createHash('sha256').update(input).digest('hex');
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry-output-cap-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function runSubprocess(scriptPath, payload, { env = {}, raw, preload } = {}) {
  const childEnv = { ...process.env };
  delete childEnv.BNDRY_OUTPUT_CAP_CONFIG;
  delete childEnv.BNDRY_READ_CAP_CONFIG;
  delete childEnv.BNDRY_OUTPUT_CAP_ARCHIVE_DIR;
  Object.assign(childEnv, env);
  const args = preload
    ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, scriptPath]
    : [scriptPath];
  const input = raw !== undefined ? raw : JSON.stringify(payload);
  return spawnSync(process.execPath, args, {
    input,
    encoding: 'utf8',
    timeout: 20000,
    env: childEnv,
  });
}

function extractArchivePath(replacedStdout) {
  const m = /FULL OUTPUT: ([^|\r\n]+?) \| (\d+) B \| (\d+) lines \| sha256 ([a-f0-9]{64})/.exec(replacedStdout);
  return m
    ? { file: m[1].trim(), bytes: Number(m[2]), lines: Number(m[3]), hash: m[4] }
    : null;
}

/**
 * Reusable contract test suite for any output-cap implementation.
 * A naive capper that drops the tail without archiving MUST fail this suite.
 */
function assertOutputCapContract(capRunner, workDir) {
  const maxChars = 200;

  // 1. Under cap: byte-identical passthrough, no archive created.
  const under = 'line-under\n'.repeat(10);
  assert.ok(under.length < maxChars);
  const rUnder = capRunner({ stdout: under, maxChars, workDir, sessionId: 'contract-under' });
  assert.equal(rUnder.replaced, false, 'under-cap output must pass through unchanged');
  assert.equal(rUnder.stdout, under, 'under-cap output must be byte-identical');

  // 2. Over cap: archives whole output with matching SHA-256 and keeps BOTH head and tail.
  const lines = Array.from({ length: 40 }, (_, i) => `row-${String(i).padStart(2, '0')}: payload-data\n`);
  const over = lines.join('');
  assert.ok(over.length > maxChars);
  const rOver = capRunner({ stdout: over, maxChars, workDir, sessionId: 'contract-over' });
  assert.equal(rOver.replaced, true, 'over-cap output must be capped');
  assert.ok(rOver.stdout.includes('row-00:'), 'capped output must include head');
  assert.ok(rOver.stdout.includes('row-39:'), 'capped output must preserve tail (dropping tail fails contract)');
  const ptr = extractArchivePath(rOver.stdout);
  assert.ok(ptr, 'capped output must include a verified archive pointer with SHA-256');
  assert.ok(fs.existsSync(ptr.file), 'archive file must exist on disk');
  const archivedBytes = fs.readFileSync(ptr.file);
  assert.equal(archivedBytes.length, Buffer.byteLength(over, 'utf8'), 'archive byte count must match');
  assert.equal(nodeSha256(archivedBytes), nodeSha256(over), 'archive SHA-256 must match original');
  assert.equal(ptr.hash, nodeSha256(over), 'pointer SHA-256 must match original');
  assert.match(rOver.stdout, /read hint:.*offset.*limit/i, 'pointer must include a bounded read hint');
}

test('pure-JS sha256Hex matches node:crypto across empty, ASCII, multibyte UTF-8, and 64KB binary', () => {
  const samples = [
    '',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'hello 😀 雪 é \r\n\0',
    Buffer.alloc(65536, 0xab),
  ];
  for (const s of samples) {
    assert.equal(sha256Hex(s), nodeSha256(s));
  }
});

test('contract suite passes on real PostToolUse hook and FAILS on a tail-dropping non-archiving capper', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    const archiveDir = path.join(dir, 'archives');
    fs.mkdirSync(cwd, { recursive: true });

    const realRunner = ({ stdout, maxChars, sessionId }) => {
      const cfgPath = path.join(dir, `cfg-${sessionId}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'on', max_chars: maxChars, archive_dir: archiveDir }));
      const r = runSubprocess(POST_HOOK, {
        session_id: sessionId,
        cwd,
        tool_name: 'Bash',
        tool_response: { stdout, stderr: '', interrupted: false },
      }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgPath } });
      assert.equal(r.status, 0, `stderr=${r.stderr}`);
      if (!r.stdout.trim()) return { replaced: false, stdout };
      const parsed = JSON.parse(r.stdout);
      return { replaced: true, stdout: parsed.hookSpecificOutput.updatedToolOutput.stdout };
    };

    assertOutputCapContract(realRunner, dir);

    // Anti-vacuity: a capper that drops the tail without archiving MUST fail the suite.
    const buggyTailDropper = ({ stdout, maxChars }) => {
      if (stdout.length <= maxChars) return { replaced: false, stdout };
      return { replaced: true, stdout: stdout.slice(0, maxChars) };
    };
    assert.throws(
      () => assertOutputCapContract(buggyTailDropper, dir),
      assert.AssertionError,
      'tail-dropping non-archiving capper must fail contract suite',
    );
  });
});

test('under-cap and exact-cap outputs pass through byte-identical with zero archives created', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    const archiveDir = path.join(dir, 'archives');
    fs.mkdirSync(cwd, { recursive: true });
    const cfgPath = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'on', max_chars: 100, archive_dir: archiveDir }));

    for (const sample of ['x'.repeat(99), 'y'.repeat(100)]) {
      const r = runSubprocess(POST_HOOK, {
        session_id: 'sess-under',
        cwd,
        tool_name: 'Bash',
        tool_response: { stdout: sample, stderr: '' },
      }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgPath } });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, '');
    }
    assert.equal(fs.existsSync(archiveDir), false, 'no archive directory should be created on passthrough');
  });
});

test('over-cap output archives exact bytes (including BOM, NUL, CRLF, multibyte) and slices on whole lines', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    const archiveDir = path.join(dir, 'archives');
    fs.mkdirSync(cwd, { recursive: true });
    const lines = Array.from({ length: 12 }, (_, i) => `${i === 0 ? '\uFEFF' : '\0'}line-${String(i).padStart(2, '0')}:é😀\r\n`);
    const body = lines.join('');
    const maxChars = 5 * lines[0].length;
    const cfgPath = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'on', max_chars: maxChars, archive_dir: archiveDir }));

    const r = runSubprocess(POST_HOOK, {
      session_id: 'sess-multiline',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: body, stderr: 'ok', exitCode: 0 },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgPath } });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout).hookSpecificOutput.updatedToolOutput;
    assert.equal(out.stderr, 'ok');
    assert.equal(out.exitCode, 0);
    assert.ok(out.stdout.startsWith(lines.slice(0, 3).join('')), 'head keeps whole lines');
    assert.ok(out.stdout.includes(lines.slice(-2).join('')), 'tail keeps whole lines');
    assert.ok(!out.stdout.includes('line-05:'), 'middle lines omitted');
    const ptr = extractArchivePath(out.stdout);
    assert.ok(ptr);
    assert.ok(fs.readFileSync(ptr.file).equals(Buffer.from(body, 'utf8')));
    assert.equal(ptr.hash, nodeSha256(body));
  });
});

test('single line longer than max_chars is sliced safely and gets a verified wrapped reading view', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    const archiveDir = path.join(dir, 'archives');
    fs.mkdirSync(cwd, { recursive: true });
    const singleLine = `HEAD-${'a'.repeat(2500)}-TAIL`;
    const cfgPath = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'on', max_chars: 120, archive_dir: archiveDir }));

    const r = runSubprocess(POST_HOOK, {
      session_id: 'sess-singleline',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: singleLine },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgPath } });
    assert.equal(r.status, 0, r.stderr);
    const replaced = JSON.parse(r.stdout).hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(replaced.startsWith('HEAD-'), 'keeps head of single long line');
    assert.ok(replaced.includes('-TAIL'), 'keeps tail of single long line');
    assert.match(replaced, /\[output-cap: \d+ of 2510 characters omitted from the middle/);
    assert.match(replaced, /reading view: [^\r\n]+\.wrapped\.txt \| 2 lines/);
    const ptr = extractArchivePath(replaced);
    assert.ok(ptr);
    assert.equal(fs.readFileSync(ptr.file, 'utf8'), singleLine);
    const wrappedPath = `${ptr.file}.wrapped.txt`;
    assert.ok(fs.existsSync(wrappedPath));
    assert.equal(fs.readFileSync(wrappedPath, 'utf8').replace(/\n/g, ''), singleLine);
  });
});

test('multi-byte characters directly on head, tail, and 2000-byte wrap cut points are never split', () => {
  // 1. 4-byte UTF-8 / UTF-16 surrogate pair 😀 right at head cut (index 59..60 when headLen=60)
  //    and right at tail cut (index len-41..len-40 when tailLen=40).
  const maxChars = 100; // headLen=60, tailLen=40
  const prefix = 'a'.repeat(59) + '😀'; // indices 59 (high), 60 (low)
  const middle = 'm'.repeat(300);
  const suffix = '😀' + 'z'.repeat(39); // tailLen=40 slices starting at low surrogate of 😀!
  const text = prefix + middle + suffix;

  const sliced = sliceOutput(text, maxChars);
  assert.equal(sliced.capped, true);
  assert.equal(LONE_SURROGATE_RE.test(sliced.head), false, 'head must not contain lone surrogate');
  assert.equal(LONE_SURROGATE_RE.test(sliced.tail), false, 'tail must not contain lone surrogate');
  assert.equal(sliced.head.length + sliced.tail.length + sliced.omitted, text.length);

  // 2. 4-byte emoji 😀 and 3-byte CJK 雪 straddling the 2000-byte wrap boundary.
  const longEmoji = Buffer.from('a'.repeat(1999) + '😀' + 'b'.repeat(20));
  const wrappedEmoji = wrapLongLines(longEmoji, 2000);
  assert.ok(wrappedEmoji !== null);
  assert.equal(isUtf8(wrappedEmoji), true, 'wrapped 4-byte UTF-8 output must remain valid UTF-8');
  assert.equal(Buffer.from(wrappedEmoji).toString('utf8').replace(/\n/g, ''), longEmoji.toString('utf8'));

  const longCjk = Buffer.from('a'.repeat(1999) + '雪' + 'c'.repeat(20));
  const wrappedCjk = wrapLongLines(longCjk, 2000);
  assert.ok(wrappedCjk !== null);
  assert.equal(isUtf8(wrappedCjk), true, 'wrapped 3-byte UTF-8 output must remain valid UTF-8');
  assert.equal(Buffer.from(wrappedCjk).toString('utf8').replace(/\n/g, ''), longCjk.toString('utf8'));

  // 3. Extreme small wrap limit (2 bytes) on 4-byte emoji must terminate cleanly without splitting.
  const tinyWrap = wrapLongLines(Buffer.from('😀😀'), 2);
  assert.ok(tinyWrap !== null);
  assert.equal(isUtf8(tinyWrap), true);
  assert.equal(Buffer.from(tinyWrap).toString('utf8'), '😀\n😀');
});

test('lossless inline fallback on all 3 archive failures: unwritable dir, short write, hash mismatch', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    const big = Array.from({ length: 30 }, (_, i) => `line-${i}: keep-every-byte\n`).join('');
    const expectedHash = nodeSha256(big);

    // 1. Unwritable archive dir (a regular file occupies the archive directory path).
    const fileAsDir = path.join(dir, 'occupied-file');
    fs.writeFileSync(fileAsDir, 'not a directory');
    const cfg1 = path.join(dir, 'cfg1.json');
    fs.writeFileSync(cfg1, JSON.stringify({ mode: 'on', max_chars: 80, archive_dir: fileAsDir }));
    const r1 = runSubprocess(POST_HOOK, {
      session_id: 'sess-unwritable',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfg1 } });
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout).hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(out1.startsWith(big), 'unwritable dir must return FULL output inline');
    assert.match(out1, /FULL OUTPUT: archive write failed \(archive-write-/);
    assert.ok(out1.includes(expectedHash), 'inline diagnostic includes expected SHA-256');

    // 2. Short write (writeSync writes fewer bytes than requested / returns 0 -> detected & rolled back).
    const archiveDir2 = path.join(dir, 'archives-short');
    const cfg2 = path.join(dir, 'cfg2.json');
    fs.writeFileSync(cfg2, JSON.stringify({ mode: 'on', max_chars: 80, archive_dir: archiveDir2 }));
    let calls = 0;
    const resShort = processPostToolUse({
      session_id: 'sess-short',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, {
      configPath: cfg2,
      fsOps: {
        writeSync(fd, buf, offset, len) {
          calls += 1;
          if (calls === 1) return fs.writeSync(fd, buf, offset, Math.min(10, len));
          return 0; // simulate short write stall
        },
      },
    });
    assert.equal(resShort.action, 'replace');
    assert.equal(resShort.inlineFallback, true);
    assert.equal(resShort.errorCode, 'archive-short-write');
    assert.ok(resShort.updatedToolOutput.stdout.startsWith(big), 'short write must return FULL output inline');
    assert.match(resShort.updatedToolOutput.stdout, /archive-short-write/);

    // 2b. Short write detected on post-rename readback in real subprocess.
    const shortPreload = `
      import fs from 'node:fs';
      const origRename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        origRename(src, dest);
        const b = fs.readFileSync(dest);
        fs.writeFileSync(dest, b.subarray(0, Math.max(1, b.length - 5)));
      };
    `;
    const rShortSub = runSubprocess(POST_HOOK, {
      session_id: 'sess-short-sub',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfg2 }, preload: shortPreload });
    assert.equal(rShortSub.status, 0, rShortSub.stderr);
    const outShortSub = JSON.parse(rShortSub.stdout).hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(outShortSub.startsWith(big), 'subprocess short-write readback returns FULL output inline');
    assert.match(outShortSub, /archive-verify-size/);
    const leftShort = fs.readdirSync(path.join(archiveDir2, 'sess-short-sub'));
    assert.deepEqual(leftShort, [], 'short/corrupt archive file must be unlinked');

    // 3. Hash mismatch (same byte length, 1-bit flip after rename) in real subprocess.
    const archiveDir3 = path.join(dir, 'archives-hash');
    const cfg3 = path.join(dir, 'cfg3.json');
    fs.writeFileSync(cfg3, JSON.stringify({ mode: 'on', max_chars: 80, archive_dir: archiveDir3 }));
    const hashPreload = `
      import fs from 'node:fs';
      const origRename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        origRename(src, dest);
        const b = fs.readFileSync(dest);
        b[0] ^= 0xff;
        fs.writeFileSync(dest, b);
      };
    `;
    const rHash = runSubprocess(POST_HOOK, {
      session_id: 'sess-hash',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfg3 }, preload: hashPreload });
    assert.equal(rHash.status, 0, rHash.stderr);
    const outHash = JSON.parse(rHash.stdout).hookSpecificOutput.updatedToolOutput.stdout;
    assert.ok(outHash.startsWith(big), 'hash mismatch must return FULL output inline');
    assert.match(outHash, /archive-verify-hash/);
    assert.match(outHash, /sha256 mismatch/);
    const leftHash = fs.readdirSync(path.join(archiveDir3, 'sess-hash'));
    assert.deepEqual(leftHash, [], 'hash-mismatched archive file must be unlinked');
  });
});

test('unreadable or malformed config is reported in one clear line and never silently defaults to off', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    const big = 'z'.repeat(500);
    const bigFile = path.join(cwd, 'big.txt');
    fs.writeFileSync(bigFile, 'x'.repeat(2000));

    // Absent default config IS off (silent passthrough).
    const rAbsent = runSubprocess(POST_HOOK, {
      session_id: 'sess-absent',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    });
    assert.equal(rAbsent.status, 0);
    assert.equal(rAbsent.stdout, '');
    assert.equal(rAbsent.stderr, '');

    const badCases = [
      ['explicit-missing', path.join(dir, 'does-not-exist.json'), null],
      ['directory-as-config', cwd, null],
      ['invalid-json', path.join(dir, 'bad1.json'), '{not-json'],
      ['array-root', path.join(dir, 'bad2.json'), '[]'],
      ['unknown-mode', path.join(dir, 'bad3.json'), JSON.stringify({ mode: 'bogus', max_chars: 100 })],
      ['bad-max-chars', path.join(dir, 'bad4.json'), JSON.stringify({ mode: 'on', max_chars: -5 })],
      ['missing-max-chars', path.join(dir, 'bad5.json'), JSON.stringify({ mode: 'on' })],
      ['bad-ratio-b', path.join(dir, 'bad6.json'), JSON.stringify({ mode: 'ab', max_chars: 100, ratio_b: 1.5 })],
      ['bad-archive-dir', path.join(dir, 'bad7.json'), JSON.stringify({ mode: 'on', max_chars: 100, archive_dir: 'a\nb' })],
    ];

    for (const [label, cfgPath, content] of badCases) {
      if (content !== null) fs.writeFileSync(cfgPath, content);
      const rPost = runSubprocess(POST_HOOK, {
        session_id: 'sess-cfg',
        cwd,
        tool_name: 'Bash',
        tool_response: { stdout: big },
      }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgPath } });
      assert.equal(rPost.status, 2, `${label} PostToolUse must exit 2, got ${rPost.status}`);
      assert.equal(rPost.stdout, '', `${label} PostToolUse must not emit stdout replacement`);
      const errLines = rPost.stderr.trimEnd().split('\n');
      assert.equal(errLines.length, 1, `${label} PostToolUse must report in one clear line: ${JSON.stringify(rPost.stderr)}`);
      assert.match(errLines[0], /^output-cap ERROR:/);

      const rRead = runSubprocess(READ_HOOK, {
        session_id: 'sess-cfg',
        cwd,
        tool_name: 'Read',
        tool_input: { file_path: bigFile },
      }, { env: { BNDRY_READ_CAP_CONFIG: cfgPath } });
      assert.equal(rRead.status, 2, `${label} Read hook must exit 2 (never silent off)`);
      const rErrLines = rRead.stderr.trimEnd().split('\n');
      assert.equal(rErrLines.length, 1, `${label} Read hook must report in one clear line`);
      const out = JSON.parse(rRead.stdout);
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    }
  });
});

test('ab mode buckets deterministically by session_id', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    const archiveDir = path.join(dir, 'archives');
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    fs.mkdirSync(cwd, { recursive: true });
    const big = 'line\n'.repeat(100);

    // Determinism across 100 session ids at ratio_b = 0.5.
    let countA = 0;
    let countB = 0;
    for (let i = 0; i < 100; i += 1) {
      const sid = `session-${i}`;
      const arm1 = assignArm(sid, 0.5);
      const arm2 = assignArm(sid, 0.5);
      assert.equal(arm1, arm2, 'same session_id must always get the same arm');
      if (arm1 === 'A') countA += 1;
      else countB += 1;
    }
    assert.ok(countA > 20 && countB > 20, `expected balanced split, got A=${countA} B=${countB}`);

    // ratio_b = 0 => arm A (control, passthrough + ledger row).
    const cfgA = path.join(dir, 'cfgA.json');
    fs.writeFileSync(cfgA, JSON.stringify({ mode: 'ab', max_chars: 100, ratio_b: 0, archive_dir: archiveDir, ledger_path: ledgerPath }));
    const rA = runSubprocess(POST_HOOK, {
      session_id: 'sess-ab-control',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgA } });
    assert.equal(rA.status, 0);
    assert.equal(rA.stdout, '');

    // ratio_b = 1 => arm B (capped + ledger row).
    const cfgB = path.join(dir, 'cfgB.json');
    fs.writeFileSync(cfgB, JSON.stringify({ mode: 'ab', max_chars: 100, ratio_b: 1, archive_dir: archiveDir, ledger_path: ledgerPath }));
    const rB = runSubprocess(POST_HOOK, {
      session_id: 'sess-ab-capped',
      cwd,
      tool_name: 'Bash',
      tool_response: { stdout: big },
    }, { env: { BNDRY_OUTPUT_CAP_CONFIG: cfgB } });
    assert.equal(rB.status, 0);
    assert.ok(rB.stdout.includes('FULL OUTPUT:'));

    const rows = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].arm, 'A');
    assert.equal(rows[0].capped, false);
    assert.equal(rows[1].arm, 'B');
    assert.equal(rows[1].capped, true);
    assert.ok(rows[1].omitted > 0);
  });
});

test('PreToolUse Read cap enforces byte ceilings, bounded limits, extensions, and symlink targets', () => {
  withTempDir((dir) => {
    const cwd = path.join(dir, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    const smallFile = path.join(cwd, 'small.txt');
    const bigFile = path.join(cwd, 'big.log');
    const bigJson = path.join(cwd, 'data.json');
    const exemptFile = path.join(cwd, 'README.md');
    fs.writeFileSync(smallFile, 'hello\n');
    fs.writeFileSync(bigFile, 'x'.repeat(2000) + '\n');
    fs.writeFileSync(bigJson, JSON.stringify({ data: 'x'.repeat(2000) }));
    fs.writeFileSync(exemptFile, 'y'.repeat(2000) + '\n');

    const cfgPath = path.join(dir, 'read-cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      mode: 'on',
      max_chars: 200,
      read_cap: {
        mode: 'on',
        max_bytes: 500,
        read_line_cap: 400,
        exempt_basenames: ['README.md'],
        max_bytes_by_ext: { '.json': 5000 },
      },
    }));

    const askRead = (filePath, extra = {}) => runSubprocess(READ_HOOK, {
      session_id: 'sess-read',
      cwd,
      tool_name: 'Read',
      tool_input: { file_path: filePath, ...extra },
    }, { env: { BNDRY_READ_CAP_CONFIG: cfgPath } });

    assert.equal(askRead(smallFile).status, 0, 'under-cap file allowed');
    assert.equal(askRead(exemptFile).status, 0, 'exempt basename allowed');
    assert.equal(askRead(bigJson).status, 0, '.json under extension ceiling allowed');
    assert.equal(askRead(bigFile, { offset: 1, limit: 100 }).status, 0, 'bounded read <= 400 allowed');

    // Unbounded big file denied: stdout carries deny JSON and stderr carries full guidance.
    const rBig = askRead(bigFile);
    assert.equal(rBig.status, 2);
    assert.equal(JSON.parse(rBig.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(rBig.stdout, /offset and limit/i);
    assert.match(rBig.stderr, /offset and limit/i);
    assert.match(rBig.stderr, /Grep/i);

    // Abusive limit values denied.
    assert.equal(askRead(bigFile, { limit: 0 }).status, 2, 'limit=0 must be denied');
    assert.equal(askRead(bigFile, { limit: 99999 }).status, 2, 'limit > read_line_cap must be denied');
    assert.equal(askRead(bigFile, { offset: 0, limit: 10 }).status, 2, 'offset < 1 must be denied');

    // Directory junction / symlink pointing to large .log file cannot bypass cap.
    const realSub = path.join(cwd, 'real-sub');
    const linkSub = path.join(cwd, 'link-sub');
    fs.mkdirSync(realSub, { recursive: true });
    const realLog = path.join(realSub, 'huge.log');
    fs.writeFileSync(realLog, 'z'.repeat(2000) + '\n');
    fs.symlinkSync(realSub, linkSub, 'junction');
    assert.equal(askRead(path.join(linkSub, 'huge.log')).status, 2, 'junction alias to large file must be denied');

    // File symlink with exempt extension (.png -> huge.log) must also be denied, while
    // a symlink with non-exempt extension (.log -> image.png) must be allowed when OS permits file symlinks.
    const realPngFile = path.join(realSub, 'diagram.png');
    fs.writeFileSync(realPngFile, 'p'.repeat(2000));
    const pngAlias = path.join(cwd, 'alias.png');
    const logToPngAlias = path.join(cwd, 'diagram-alias.log');
    let createdFileSymlink = false;
    try {
      fs.symlinkSync(realLog, pngAlias, 'file');
      fs.symlinkSync(realPngFile, logToPngAlias, 'file');
      createdFileSymlink = true;
    } catch {
      // Unprivileged Windows environments may reject file symlinks with EPERM; covered deterministically below.
    }
    if (createdFileSymlink) {
      assert.equal(askRead(pngAlias).status, 2, 'file symlink alias.png -> huge.log must be denied');
      assert.equal(askRead(logToPngAlias).status, 0, 'file symlink diagram-alias.log -> diagram.png must be allowed');
    }

    // Malformed array stdin fails closed on both stdout JSON and stderr.
    const rArr = runSubprocess(READ_HOOK, null, { raw: '[]', env: { BNDRY_READ_CAP_CONFIG: cfgPath } });
    assert.equal(rArr.status, 2);
    assert.equal(JSON.parse(rArr.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(rArr.stderr, /FAIL-CLOSED/i);
  });
});

test('PreToolUse hook handleReadHookResult fails closed on non-allow actions and writes guidance to stderr', () => {
  const makeIo = () => {
    let out = '';
    let err = '';
    return {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      exitCode: undefined,
      get out() { return out; },
      get err() { return err; },
    };
  };

  const ioAllow = makeIo();
  handleReadHookResult({ action: 'allow' }, ioAllow);
  assert.equal(ioAllow.exitCode, 0);
  assert.equal(ioAllow.out, '');
  assert.equal(ioAllow.err, '');

  for (const bad of [{ action: 'error' }, { action: 'ask' }, { action: 'unknown' }, null, undefined, {}]) {
    const io = makeIo();
    handleReadHookResult(bad, io);
    assert.equal(io.exitCode, 2, `must fail closed for ${JSON.stringify(bad)}`);
    assert.equal(JSON.parse(io.out).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(io.err, /FAIL-CLOSED/i);
  }
});

test('parseReadCapConfig validates fallback root.scope when read_cap is nested', () => {
  const badStr = parseReadCapConfig(JSON.stringify({
    mode: 'on',
    max_chars: 100,
    scope: 'All',
    read_cap: { mode: 'on', max_bytes: 500 },
  }));
  assert.equal(badStr.ok, false);
  assert.equal(badStr.code, 'config-malformed');

  const badNum = parseReadCapConfig(JSON.stringify({
    mode: 'on',
    max_chars: 100,
    scope: 5,
    read_cap: { mode: 'off' },
  }));
  assert.equal(badNum.ok, false);
  assert.equal(badNum.code, 'config-malformed');

  const okNested = parseReadCapConfig(JSON.stringify({
    mode: 'on',
    max_chars: 100,
    scope: 'subagents',
    read_cap: { mode: 'on', max_bytes: 500 },
  }));
  assert.equal(okNested.ok, true);
  assert.equal(okNested.config.scope, 'subagents');
});

test('processPreToolUseRead defers line-counting until over_cap denial and enforces realpath on spelled-vs-real mismatches', () => {
  withTempDir((tmp) => {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const cfgPath = path.join(tmp, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      read_cap: {
        mode: 'on',
        max_bytes: 500,
        read_line_cap: 400,
        exempt_basenames: ['README.md'],
        ledger_path: null,
      },
    }));

    const hugeLog = path.join(cwd, 'huge.log');
    fs.writeFileSync(hugeLog, `${'a'.repeat(100)}\n`.repeat(20));
    const smallTxt = path.join(cwd, 'small.txt');
    fs.writeFileSync(smallTxt, 'hello\n');
    const realPng = path.join(cwd, 'image.png');
    fs.writeFileSync(realPng, 'p'.repeat(2000));
    const realReadme = path.join(cwd, 'README.md');
    fs.writeFileSync(realReadme, 'r'.repeat(2000));

    let readCount = 0;
    const countingFsOps = {
      readFileSync(p, ...rest) {
        if (path.resolve(String(p)) !== path.resolve(cfgPath)) readCount += 1;
        return fs.readFileSync(p, ...rest);
      },
    };
    const ask = (filePath, extra = {}, fsOps = countingFsOps) => processPreToolUseRead({
      session_id: 's-lazy',
      cwd,
      tool_name: 'Read',
      tool_input: { file_path: filePath, ...extra },
    }, { configPath: cfgPath, fsOps });

    assert.equal(ask(smallTxt).action, 'allow');
    assert.equal(ask(hugeLog, { offset: 1, limit: 50 }).action, 'allow');
    assert.equal(ask(realPng).action, 'allow');
    assert.equal(ask(realReadme).action, 'allow');
    const abCfgPath = path.join(tmp, 'cfg-ab.json');
    fs.writeFileSync(abCfgPath, JSON.stringify({
      read_cap: { mode: 'ab', ratio_b: 0, max_bytes: 500, read_line_cap: 400, ledger_path: null },
    }));
    const abRes = processPreToolUseRead({
      session_id: 's-lazy-arm-a',
      cwd,
      tool_name: 'Read',
      tool_input: { file_path: hugeLog },
    }, {
      configPath: abCfgPath,
      fsOps: {
        readFileSync(p, ...rest) {
          if (path.resolve(String(p)) !== path.resolve(abCfgPath)) readCount += 1;
          return fs.readFileSync(p, ...rest);
        },
      },
    });
    assert.equal(abRes.action, 'allow');
    assert.equal(readCount, 0, 'allowed reads (under_cap, bounded, exempt_ext, exempt_basename, ab control arm A) must not read file contents');

    const denied = ask(hugeLog);
    assert.equal(denied.action, 'deny');
    assert.equal(readCount, 1, 'over_cap denial counts lines once');
    assert.match(denied.reason, /20 lines/);

    // Deterministic realpath mismatch:
    // - spelled .png / exempt README.md resolving to huge.log must be denied.
    // - spelled missing/non-exempt extension resolving to real image.png must be allowed without reading file bytes.
    const aliasPng = path.join(cwd, 'disguised.png');
    const aliasReadme = path.join(cwd, 'sub', 'README.md');
    const aliasNoExt = path.join(cwd, 'diagram-alias');
    const aliasLogToPng = path.join(cwd, 'diagram-alias.log');
    const realpathOps = {
      realpathSync(p) {
        const norm = path.resolve(String(p));
        if (norm === path.resolve(aliasPng) || norm === path.resolve(aliasReadme)) return hugeLog;
        if (norm === path.resolve(aliasNoExt) || norm === path.resolve(aliasLogToPng)) return realPng;
        return fs.realpathSync(p);
      },
      readFileSync: countingFsOps.readFileSync,
    };
    const rPngAlias = ask(aliasPng, {}, realpathOps);
    assert.equal(rPngAlias.action, 'deny', 'spelled .png resolving to huge.log must be denied');
    assert.equal(rPngAlias.code, 'over_cap');

    const rReadmeAlias = ask(aliasReadme, {}, realpathOps);
    assert.equal(rReadmeAlias.action, 'deny', 'spelled exempt README.md resolving to huge.log must be denied');
    assert.equal(rReadmeAlias.code, 'over_cap');

    const readsBeforeExemptAlias = readCount;
    const rNoExtToPng = ask(aliasNoExt, {}, realpathOps);
    assert.equal(rNoExtToPng.action, 'allow', 'spelled missing-extension alias resolving to image.png must be allowed');
    const rLogToPng = ask(aliasLogToPng, {}, realpathOps);
    assert.equal(rLogToPng.action, 'allow', 'spelled .log alias resolving to image.png must be allowed');
    assert.equal(readCount, readsBeforeExemptAlias, 'exempt-extension alias reads must not read file contents');
  });
});

test('evaluateReadDecision and tool.check gate exempt read extensions on resolved path regardless of lexical spelling', async () => {
  const parsed = parseReadCapConfig(JSON.stringify({ mode: 'on', max_bytes: 500, read_line_cap: 400 }));
  assert.equal(parsed.ok, true);
  const config = parsed.config;

  const direct = evaluateReadDecision({
    filePath: '/repo/diagram.png',
    realFilePath: '/repo/diagram.png',
    sizeBytes: 5000,
    lineCountVal: 0,
    limit: undefined,
    offset: undefined,
    config,
    sessionId: 's-rpaths',
  });
  assert.equal(direct.decision, 'allow');
  assert.equal(direct.reason, 'exempt_ext');

  for (const [label, filePath, realFilePath] of [
    ['missing-extension symlink', '/repo/diagram-link', '/repo/diagram.png'],
    ['non-exempt-extension symlink', '/repo/diagram-link.log', '/repo/diagram.png'],
    ['trailing dot segment with realFilePath', '/repo/diagram.png/.', '/repo/diagram.png'],
    ['trailing dot segment without realFilePath', '/repo/diagram.png/.', undefined],
  ]) {
    const res = evaluateReadDecision({
      filePath,
      realFilePath,
      sizeBytes: 5000,
      lineCountVal: 0,
      limit: undefined,
      offset: undefined,
      config,
      sessionId: 's-rpaths',
    });
    assert.equal(res.decision, 'allow', `${label} must allow exempt real extension`);
    assert.equal(res.reason, 'exempt_ext', `${label} must report exempt_ext`);
  }

  for (const [label, filePath, realFilePath] of [
    ['exempt-spelled symlink to log', '/repo/fake.png', '/repo/huge.log'],
    ['Windows NTFS alternate data stream with .png suffix', 'C:\\repo\\huge.log:fake.png', 'C:\\repo\\huge.log:fake.png'],
  ]) {
    const res = evaluateReadDecision({
      filePath,
      realFilePath,
      sizeBytes: 5000,
      lineCountVal: 0,
      limit: undefined,
      offset: undefined,
      config,
      sessionId: 's-rpaths',
    });
    assert.equal(res.decision, 'deny', `${label} must be denied`);
    assert.equal(res.reason, 'over_cap', `${label} must report over_cap`);
  }

  const events = [];
  register((ev, ...rest) => events.push({ ev, match: rest.length > 1 ? rest[0] : null, fn: rest.at(-1) }));
  const checkHandler = events.find((e) => e.ev === 'tool.check').fn;
  const readCfg = JSON.stringify({ read_cap: { mode: 'on', max_bytes: 500, read_line_cap: 400 } });

  for (const aliasPath of ['alias-no-ext', 'alias.log']) {
    const apiToPng = {
      session: { cwd: async () => '/repo' },
      fs: {
        read: async () => ({ value: readCfg }),
        stat: async () => ({ size: 5000, kind: 'file', realPath: '/repo/diagram.png' }),
      },
    };
    const res = await checkHandler(apiToPng, { tool: 'Read', cwd: '/repo', args: { file_path: aliasPath } }, async () => ({ decision: 'allow' }));
    assert.equal(res.decision, 'allow', `tool.check must allow ${aliasPath} resolving to /repo/diagram.png`);
  }

  const apiFakePng = {
    session: { cwd: async () => '/repo' },
    fs: {
      read: async () => ({ value: readCfg }),
      stat: async () => ({ size: 5000, kind: 'file', realPath: '/repo/big.log' }),
    },
  };
  const deniedFake = await checkHandler(apiFakePng, { tool: 'Read', cwd: '/repo', args: { file_path: 'fake.png' } }, async () => ({ decision: 'allow' }));
  assert.equal(deniedFake.decision, 'deny', 'tool.check must deny fake.png resolving to /repo/big.log');
});

test('plugin register.js fails closed on tool.call config/runtime errors and supports unwrapped stat objects in tool.check', async () => {
  const events = [];
  register((ev, ...rest) => events.push({ ev, match: rest.length > 1 ? rest[0] : null, fn: rest.at(-1) }));
  const callHandler = events.find((e) => e.ev === 'tool.call').fn;
  const checkHandler = events.find((e) => e.ev === 'tool.check').fn;

  const sampleOut = 'payload-line-1\npayload-line-2\n';

  // Absent default config remains silent passthrough.
  const apiAbsentDefault = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: { read: async () => ({ value: undefined }) },
  };
  const rAbsent = await callHandler(apiAbsentDefault, { tool: 'Bash', session_id: 's1', cwd: '/repo' }, async () => ({ result: sampleOut }));
  assert.equal(rAbsent.result, sampleOut);

  // Malformed config returns lossless inline fallback with config-malformed diagnostic.
  const apiMalformed = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: { read: async () => ({ value: '{not-valid-json' }) },
  };
  const rMalformed = await callHandler(apiMalformed, { tool: 'Bash', session_id: 's2', cwd: '/repo' }, async () => ({ result: sampleOut }));
  assert.ok(rMalformed.result.startsWith(sampleOut));
  assert.match(rMalformed.result, /config-malformed/);

  // Unreadable config (fs.read error) returns lossless inline fallback.
  const apiUnreadable = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: { read: async () => ({ error: 'EACCES' }) },
  };
  const rUnreadable = await callHandler(apiUnreadable, { tool: 'Bash', session_id: 's3', cwd: '/repo' }, async () => ({ result: sampleOut }));
  assert.ok(rUnreadable.result.startsWith(sampleOut));
  assert.match(rUnreadable.result, /config-unreadable/);

  // Explicit options.configPath missing returns lossless inline fallback.
  const explicitEvents = [];
  register((ev, ...rest) => explicitEvents.push({ ev, match: rest.length > 1 ? rest[0] : null, fn: rest.at(-1) }), { configPath: '/explicit/missing.json' });
  const explicitCall = explicitEvents.find((e) => e.ev === 'tool.call').fn;
  const rExplicitMissing = await explicitCall(apiAbsentDefault, { tool: 'Bash', session_id: 's4', cwd: '/repo' }, async () => ({ result: sampleOut }));
  assert.ok(rExplicitMissing.result.startsWith(sampleOut));
  assert.match(rExplicitMissing.result, /config-unreadable/);

  // Unexpected thrown error returns lossless inline fallback.
  const apiThrow = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: {
      read: async () => ({ value: JSON.stringify({ mode: 'on', max_chars: 5 }) }),
      write: async () => { throw new Error('disk exploded'); },
    },
  };
  const rThrow = await callHandler(apiThrow, { tool: 'Bash', session_id: 's5', cwd: '/repo' }, async () => ({ result: sampleOut }));
  assert.ok(rThrow.result.startsWith(sampleOut));
  assert.match(rThrow.result, /internal-error/);

  // tool.check Read supports unwrapped raw stat objects ({ kind: 'file' } and { isFile: () => true }).
  const readCfg = JSON.stringify({ read_cap: { mode: 'on', max_bytes: 500, read_line_cap: 400 } });
  const apiRawKind = {
    session: { cwd: async () => '/repo' },
    fs: {
      read: async () => ({ value: readCfg }),
      stat: async () => ({ size: 5000, kind: 'file', realPath: '/repo/big.log' }),
    },
  };
  const vKind = await checkHandler(apiRawKind, { tool: 'Read', cwd: '/repo', args: { file_path: '/repo/big.log' } }, async () => ({ decision: 'allow' }));
  assert.equal(vKind.decision, 'deny');

  const apiRawIsFile = {
    session: { cwd: async () => '/repo' },
    fs: {
      read: async () => ({ value: readCfg }),
      stat: async () => ({ size: 5000, isFile: () => true, realPath: '/repo/big.log' }),
    },
  };
  const vIsFile = await checkHandler(apiRawIsFile, { tool: 'Read', cwd: '/repo', args: { file_path: '/repo/big.log' } }, async () => ({ decision: 'allow' }));
  assert.equal(vIsFile.decision, 'deny');
});

test('plugin register.js exposes frozen CAPABILITIES and wires tool.describe, tool.check, and lossless tool.call', async () => {
  assert.equal(Object.isFrozen(CAPABILITIES), true);
  assert.ok(CAPABILITIES.length > 0);
  const events = [];
  register((ev, ...rest) => events.push({ ev, match: rest.length > 1 ? rest[0] : null, fn: rest.at(-1) }));
  assert.ok(events.some((e) => e.ev === 'tool.describe'));
  assert.ok(events.some((e) => e.ev === 'tool.check'));
  assert.ok(events.some((e) => e.ev === 'tool.call'));

  const descBash = events.find((e) => e.ev === 'tool.describe' && e.match?.tool === 'Bash').fn;
  const d1 = await descBash({}, { tool: 'Bash', provider: { plugin: 'engine', tier: 'core' } }, async () => ({ description: 'Core' }));
  assert.ok(d1.description.includes(OUTPUT_CAP_HINT));

  const descRead = events.find((e) => e.ev === 'tool.describe' && e.match?.tool === 'Read').fn;
  const d2 = await descRead({}, { tool: 'Read', provider: { plugin: 'engine', tier: 'core' } }, async () => ({ description: 'Core' }));
  assert.ok(d2.description.includes(READ_CAP_HINT));

  // tool.call archives via $ API and falls back inline on hash mismatch.
  const files = new Map([
    ['/repo/.bndry/output-cap.json', JSON.stringify({ mode: 'on', max_chars: 50, archive_dir: '/repo/archives' })],
  ]);
  const apiOk = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: {
      read: async (p) => (files.has(p) ? { value: files.get(p) } : { value: undefined }),
      write: async (p, content) => { files.set(p, content); return { ok: true }; },
    },
  };
  const callHandler = events.find((e) => e.ev === 'tool.call').fn;
  const bigOut = Array.from({ length: 10 }, (_, i) => `item-${i}-data\n`).join('');
  const resOk = await callHandler(apiOk, { tool: 'Bash', session_id: 'plug-s1', cwd: '/repo' }, async () => ({ result: bigOut }));
  assert.match(resOk.result, /FULL OUTPUT: \/repo\/archives\/plug-s1\//);

  // Simulated hash corruption on readback triggers lossless inline fallback.
  const apiCorrupt = {
    session: { cwd: async () => ({ value: '/repo' }) },
    fs: {
      read: async (p) => {
        if (p === '/repo/.bndry/output-cap.json') return { value: files.get(p) };
        return { value: 'X' + bigOut.slice(1) };
      },
      write: async () => ({ ok: true }),
    },
  };
  const resCorrupt = await callHandler(apiCorrupt, { tool: 'Bash', session_id: 'plug-s2', cwd: '/repo' }, async () => ({ result: bigOut }));
  assert.ok(resCorrupt.result.startsWith(bigOut), 'plugin tool.call must return full output inline on hash mismatch');
  assert.match(resCorrupt.result, /archive-verify-hash/);
});

test('sessionDirectory sanitizes traversal and Windows reserved names', () => {
  assert.equal(sessionDirectory('normal_id-1'), 'normal_id-1');
  for (const unsafe of ['CON', 'nul', 'COM1', 'LPT9', '../escape', 'a/b', 'x'.repeat(80)]) {
    const out = sessionDirectory(unsafe);
    assert.match(out, /^session-[a-f0-9]{24}$/);
  }
});

test('package files contain zero forbidden internal references, lane wording, guardrail IDs, or personal paths', () => {
  const forbidden = [
    /\baesop\b/i,
    /\blane\b/i,
    /claude-config/i,
    /claude-scripts/i,
    /conductor3/i,
    /ui-inbox/i,
    /matt-inputs/i,
    /EDIT_GUARD_LIVE_ROOT/,
    /AESOP_HOOK_STDIN_TIMEOUT_MS/,
    /resistance-ledger/i,
    /no-scrollback-as-record/i,
    /no-grep-on-main-thread/i,
    /no-credential-hunting/i,
    /no-monitor-in-lanes/i,
    /\bR12\b/,
    /[A-Za-z]:\\Users\\/i,
    /\/Users\/[A-Za-z0-9_-]+/,
    /\/home\/[A-Za-z0-9_-]+/,
  ];

  const shippedFiles = [
    '.claude-plugin/plugin.json',
    'LICENSE',
    'README.md',
    'package.json',
    'hooks/hooks.json',
    'hooks/register.js',
    'hooks/post-tool-use.mjs',
    'hooks/pre-tool-use-read.mjs',
    'lib/archive.mjs',
  ];

  for (const rel of shippedFiles) {
    const text = fs.readFileSync(path.join(HERE, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(text), false, `${rel} matched forbidden pattern ${pattern}`);
    }
  }
});
