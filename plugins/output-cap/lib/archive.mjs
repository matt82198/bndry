// @bndry.dev/output-cap — Node.js archive, verification, config loader, and bounded stdin reader.
// Zero runtime dependencies, no network.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import {
  assignArm,
  byteLineCount,
  evaluateReadDecision,
  formatCappedOutput,
  formatInlineFallback,
  formatReadDenial,
  isCompleteJsonObject,
  isSubagentPayload,
  parseOutputCapConfig,
  parseReadCapConfig,
  sessionDirectory,
  wrapLongLines,
} from '../hooks/register.js';

export const STDIN_TIMEOUT_DEFAULT_MS = 7000;
export const STDIN_TIMEOUT_FLOOR_MS = 2000;
export const STDIN_TIMEOUT_MAX_MS = 597000;
export const STDIN_TIMEOUT_ENV = 'BNDRY_OUTPUT_CAP_STDIN_TIMEOUT_MS';

export class ArchiveError extends Error {
  /**
   * @param {string} code
   * @param {string} [detail]
   */
  constructor(code, detail = '') {
    const cleanDetail = String(detail ?? '').replace(/[\r\n]+/g, ' ').trim();
    super(cleanDetail ? `${code}: ${cleanDetail}` : code);
    this.name = 'ArchiveError';
    this.code = code;
    this.detail = cleanDetail;
  }
}

function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function defaultFsOps() {
  return {
    statSync: fs.statSync.bind(fs),
    lstatSync: fs.lstatSync.bind(fs),
    realpathSync: fs.realpathSync.bind(fs),
    mkdirSync: fs.mkdirSync.bind(fs),
    openSync: fs.openSync.bind(fs),
    writeSync: fs.writeSync.bind(fs),
    closeSync: fs.closeSync.bind(fs),
    renameSync: fs.renameSync.bind(fs),
    readFileSync: fs.readFileSync.bind(fs),
    unlinkSync: fs.unlinkSync.bind(fs),
    rmSync: fs.rmSync.bind(fs),
    existsSync: fs.existsSync.bind(fs),
    appendFileSync: fs.appendFileSync.bind(fs),
  };
}

// ============================================================================
// Inlined Helper #2: Bounded hook stdin reader
// ============================================================================

/**
 * Resolve bounded stdin timeout from environment (clamped to [2000ms, 597000ms]).
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function stdinTimeoutMs(env = process.env) {
  const raw = env?.[STDIN_TIMEOUT_ENV];
  if (raw === undefined || String(raw).trim() === '') return STDIN_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return STDIN_TIMEOUT_DEFAULT_MS;
  return Math.min(STDIN_TIMEOUT_MAX_MS, Math.max(STDIN_TIMEOUT_FLOOR_MS, Math.floor(n)));
}

/**
 * Read hook stdin until EOF, complete top-level JSON object, or timeout.
 * Never leaves an open stdin stream keeping the process alive.
 */
export function readHookStdin({
  timeoutMs = stdinTimeoutMs(),
  stream = process.stdin,
  now = Date.now,
} = {}) {
  return new Promise((resolve) => {
    const started = now();
    let data = '';
    let bytes = 0;
    let settled = false;
    let streamEnded = false;
    let timer = null;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = outcome === 'timeout' || outcome === 'error' ? '' : data;
      if (!streamEnded) {
        try { if (typeof stream.pause === 'function') stream.pause(); } catch { /* best effort */ }
        try { if (typeof stream.unref === 'function') stream.unref(); } catch { /* best effort */ }
      }
      resolve({ raw, outcome, bytes, elapsedMs: now() - started, timeoutMs });
    };

    timer = setTimeout(() => finish('timeout'), timeoutMs);
    if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      if (settled) return;
      data += chunk;
      bytes += Buffer.byteLength(chunk, 'utf8');
      const trimmed = data.trim();
      if (trimmed.endsWith('}') && isCompleteJsonObject(trimmed)) finish('data');
    });
    stream.on('end', () => {
      streamEnded = true;
      finish(data.trim() ? 'data' : 'eof-empty');
    });
    stream.on('error', () => finish('error'));
  });
}

// ============================================================================
// Config loading from disk (never silently defaults unreadable/malformed to off)
// ============================================================================

/**
 * Load and validate config JSON from disk.
 * - Absent default path (ENOENT when no explicit override was set) => mode 'off'.
 * - Explicit path missing, or any unreadable/malformed config => { ok: false, code, message }.
 */
export function loadConfigFromDisk({
  explicitPath = '',
  defaultPath = '',
  parser,
  fsOps = defaultFsOps(),
}) {
  const isExplicit = typeof explicitPath === 'string' && explicitPath.trim().length > 0;
  const target = isExplicit ? explicitPath.trim() : defaultPath;
  if (!target) {
    return { ok: true, absent: true, config: { mode: 'off' } };
  }
  let raw;
  try {
    raw = fsOps.readFileSync(target, 'utf8');
  } catch (err) {
    if (!isExplicit && err && err.code === 'ENOENT') {
      return { ok: true, absent: true, config: { mode: 'off' } };
    }
    const code = err?.code || 'ERR';
    const msg = String(err?.message ?? err).replace(/[\r\n]+/g, ' ');
    return {
      ok: false,
      code: 'config-unreadable',
      message: `cannot read config at ${target} (${code}: ${msg})`,
    };
  }
  return parser(raw);
}

// ============================================================================
// Atomic lossless archive publication & post-write byte-size + SHA-256 verify
// ============================================================================

function writeAllSync(fd, bytes, fsOps) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsOps.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw new ArchiveError(
        'archive-short-write',
        `short write: wrote ${offset} of ${bytes.length} B`,
      );
    }
    offset += written;
  }
  if (offset !== bytes.length) {
    throw new ArchiveError(
      'archive-short-write',
      `short write: wrote ${offset} of ${bytes.length} B`,
    );
  }
}

function publishReserved(fd, tmp, file, bytes, expectedHash, fsOps) {
  let renamed = false;
  try {
    try {
      writeAllSync(fd, bytes, fsOps);
    } finally {
      try { fsOps.closeSync(fd); } catch { /* best effort */ }
    }
    fsOps.renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fsOps.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    }
  }

  let published;
  try {
    published = fsOps.readFileSync(file);
  } catch (err) {
    try { fsOps.unlinkSync(file); } catch { /* best effort */ }
    throw new ArchiveError(
      err?.code ? `archive-verify-${err.code}` : 'archive-verify-read',
      String(err?.message ?? err),
    );
  }

  if (published.length !== bytes.length) {
    try { fsOps.unlinkSync(file); } catch { /* best effort */ }
    throw new ArchiveError(
      'archive-verify-size',
      `short write detected on readback: expected ${bytes.length} B, got ${published.length} B`,
    );
  }

  const actualHash = sha256Bytes(published);
  if (actualHash !== expectedHash) {
    try { fsOps.unlinkSync(file); } catch { /* best effort */ }
    throw new ArchiveError(
      'archive-verify-hash',
      `sha256 mismatch: expected ${expectedHash}, got ${actualHash}`,
    );
  }
}

/**
 * Archive exact bytes to disk under <archiveDir>/<safeSessionDir>/ with atomic
 * temp-file reservation, rename, and post-write byte-size + SHA-256 verification.
 * Also writes a verified `.wrapped.txt` reading view if any line exceeds 2000 UTF-8 bytes.
 */
export function saveArchive(bytes, {
  archiveDir,
  sessionId,
  fsOps = defaultFsOps(),
  now = () => Date.now(),
}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const expectedHash = sha256Bytes(buf);
  const sha8 = expectedHash.slice(0, 8);

  if (typeof archiveDir !== 'string' || !archiveDir.trim() || /[\0\r\n]/.test(archiveDir)) {
    throw new ArchiveError('archive-write-unsafe-path', 'invalid archive directory path');
  }

  try {
    const resolvedRoot = path.resolve(archiveDir);
    fsOps.mkdirSync(resolvedRoot, { recursive: true });
    const realRoot = fsOps.realpathSync(resolvedRoot);
    const sessionDir = path.join(realRoot, sessionDirectory(sessionId));
    fsOps.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const st = fsOps.lstatSync(sessionDir);
    if (!st.isDirectory() || /[\r\n]/.test(sessionDir)) {
      throw new ArchiveError('archive-write-unsafe-path', 'session archive target is not a safe directory');
    }

    const stamp = new Date(Number(now())).toISOString().replace(/:/g, '-');
    for (let slot = 0; ; slot += 1) {
      const suffix = slot ? `.${slot}` : '';
      const file = path.join(sessionDir, `${stamp}${suffix}-${sha8}.txt`);
      const tmp = `${file}.tmp`;
      let fd;
      try {
        fd = fsOps.openSync(tmp, 'wx', 0o600);
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
      const view = `${file}.wrapped.txt`;
      if (fsOps.existsSync(file) || fsOps.existsSync(view)) {
        try { fsOps.closeSync(fd); } catch { /* best effort */ }
        try { fsOps.unlinkSync(tmp); } catch { /* best effort */ }
        continue;
      }

      publishReserved(fd, tmp, file, buf, expectedHash, fsOps);

      const wrapped = wrapLongLines(buf);
      let viewLines = 0;
      if (wrapped) {
        const wrappedBuf = Buffer.from(wrapped.buffer, wrapped.byteOffset, wrapped.byteLength);
        const viewTmp = `${view}.tmp`;
        try {
          const viewFd = fsOps.openSync(viewTmp, 'wx', 0o600);
          publishReserved(viewFd, viewTmp, view, wrappedBuf, sha256Bytes(wrappedBuf), fsOps);
          viewLines = byteLineCount(wrappedBuf);
        } catch (viewErr) {
          try { fsOps.unlinkSync(file); } catch { /* best effort */ }
          throw viewErr;
        }
      }

      return {
        file,
        bytes: buf.length,
        hash: expectedHash,
        view: wrapped ? view : null,
        viewLines,
      };
    }
  } catch (err) {
    if (err instanceof ArchiveError) throw err;
    throw new ArchiveError(
      err?.code ? `archive-write-${err.code}` : 'archive-write-failed',
      String(err?.message ?? err),
    );
  }
}

function appendLedgerSafe(ledgerPath, row, fsOps) {
  if (!ledgerPath) return;
  try {
    fsOps.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fsOps.appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`);
  } catch {
    // Ledger failure is tolerated by design and never alters hook output or decision.
  }
}

function isExistingDir(p, fsOps) {
  try {
    return typeof p === 'string' && p.trim().length > 0 && fsOps.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function countFileLines(filePath, fsOps) {
  const buf = fsOps.readFileSync(filePath);
  return byteLineCount(buf);
}

// ============================================================================
// Native persistence witness resolution (for truncated host previews)
// ============================================================================

function resolveOutputSource(tr, reported, fsOps) {
  const preview = Buffer.from(tr.stdout, 'utf8');
  let nativeBuf;
  let sourceSize;
  let reason;

  if (tr.persistedOutputPath != null) {
    try {
      const st = fsOps.statSync(tr.persistedOutputPath);
      if (st.isFile()) {
        nativeBuf = fsOps.readFileSync(tr.persistedOutputPath);
        sourceSize = nativeBuf.length;
        const after = fsOps.statSync(tr.persistedOutputPath);
        if (nativeBuf.length !== st.size || nativeBuf.length !== after.size
          || st.dev !== after.dev || st.ino !== after.ino
          || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) {
          reason = 'source changed during read';
        } else if (reported === null) {
          reason = 'reported size unknown';
        } else if (nativeBuf.length !== reported) {
          reason = 'source size differs from report';
        }
      } else {
        reason = 'unreadable';
      }
    } catch (err) {
      reason = err?.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
  }

  const verifiedNative = nativeBuf !== undefined && !reason && nativeBuf.length === reported;
  const useNative = verifiedNative || (nativeBuf !== undefined && nativeBuf.length >= preview.length);
  const bytes = useNative ? nativeBuf : preview;
  const text = bytes.toString('utf8');

  if (tr.persistedOutputPath == null && reported === null) {
    return { bytes, text, status: 'FULL', note: '', partial: '', counts: '' };
  }

  const previewMatches = !useNative && preview.length === reported;
  const noNative = !nativeBuf && (tr.persistedOutputPath == null || reason === 'missing');
  if (verifiedNative || (noNative && previewMatches && !text.includes('\ufffd'))) {
    return { bytes, text, status: 'FULL', note: '', partial: '', counts: '' };
  }

  if (reported === null) reason ??= 'reported size unknown';
  const diff = reported === null ? null : bytes.length - reported;
  const delta = diff === null ? 'unknown' : `${diff > 0 ? '+' : ''}${diff} B`;
  const counts = `reported ${reported === null ? 'unknown' : `${reported} B`}, held ${bytes.length} B, difference ${delta}`;
  const srcText = sourceSize === undefined ? 'source size unknown' : `source ${sourceSize} B`;
  const partial = `${reason ?? 'preview size differs from report'}, ${srcText}, preview ${preview.length} B, ${counts}`;
  return { bytes, text, status: 'PARTIAL', note: '', partial, counts };
}

// ============================================================================
// PostToolUse processor (shell output capping + verified lossless archive)
// ============================================================================

/**
 * Process one PostToolUse payload.
 * Returns one of:
 *   - { action: 'passthrough' }
 *   - { action: 'replace', updatedToolOutput, archive?, inlineFallback?, errorCode?, omitted? }
 *   - { action: 'error', code, stderrLine }
 */
export function processPostToolUse(payload, options = {}) {
  const fsOps = { ...defaultFsOps(), ...(options.fsOps || {}) };
  const env = options.env ?? process.env;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  if (!isPlainObject(payload)) {
    return { action: 'error', code: 'not-object', stderrLine: 'output-cap ERROR: hook payload must be a JSON object; original output passed through unchanged' };
  }
  if (typeof payload.session_id !== 'string' || !payload.session_id.trim()) {
    return { action: 'error', code: 'missing-session', stderrLine: 'output-cap ERROR: missing session_id; original output passed through unchanged' };
  }
  if (payload.cwd !== undefined && !isExistingDir(payload.cwd, fsOps)) {
    return { action: 'error', code: 'bad-cwd', stderrLine: 'output-cap ERROR: cwd is not an existing directory; original output passed through unchanged' };
  }

  const explicitConfigPath = options.configPath || env.BNDRY_OUTPUT_CAP_CONFIG || '';
  const defaultConfigPath = payload.cwd ? path.join(payload.cwd, '.bndry', 'output-cap.json') : '';
  if (!explicitConfigPath && !defaultConfigPath) {
    return { action: 'error', code: 'missing-cwd', stderrLine: 'output-cap ERROR: missing cwd and BNDRY_OUTPUT_CAP_CONFIG; original output passed through unchanged' };
  }

  const cfgRes = loadConfigFromDisk({
    explicitPath: explicitConfigPath,
    defaultPath: defaultConfigPath,
    parser: parseOutputCapConfig,
    fsOps,
  });
  if (!cfgRes.ok) {
    return {
      action: 'error',
      code: cfgRes.code,
      stderrLine: `output-cap ERROR: ${cfgRes.message}; original output passed through unchanged`,
    };
  }
  const config = cfgRes.config;
  if (config.mode === 'off') return { action: 'passthrough' };
  if (config.scope === 'subagents' && !isSubagentPayload(payload)) return { action: 'passthrough' };

  const tr = payload.tool_response;
  if (!isPlainObject(tr) || typeof tr.stdout !== 'string' || (tr.stderr !== undefined && typeof tr.stderr !== 'string')) {
    return { action: 'error', code: 'tool-response-shape', stderrLine: 'output-cap ERROR: missing tool_response.stdout/stderr string; original output passed through unchanged' };
  }

  const baseDir = payload.cwd || (explicitConfigPath ? path.dirname(path.resolve(explicitConfigPath)) : process.cwd());
  const archiveDirRaw = options.archiveDir || env.BNDRY_OUTPUT_CAP_ARCHIVE_DIR || config.archiveDir || path.join(baseDir, '.bndry', 'output-cap-archives');
  const archiveDir = path.isAbsolute(archiveDirRaw) ? archiveDirRaw : path.resolve(baseDir, archiveDirRaw);
  const ledgerPath = config.ledgerPath === null
    ? null
    : (config.ledgerPath
      ? (path.isAbsolute(config.ledgerPath) ? config.ledgerPath : path.resolve(baseDir, config.ledgerPath))
      : path.join(baseDir, '.bndry', 'output-cap.jsonl'));

  const stdout = tr.stdout;
  const stderr = typeof tr.stderr === 'string' ? tr.stderr : '';
  const reported = Number.isSafeInteger(tr.persistedOutputSize) && tr.persistedOutputSize >= 0
    ? tr.persistedOutputSize
    : null;
  const arm = config.mode === 'ab' ? assignArm(payload.session_id, config.ratioB) : null;
  const stdoutOver = stdout.length > config.maxChars
    || tr.persistedOutputPath != null
    || (reported !== null && reported !== Buffer.byteLength(stdout, 'utf8'));
  const stderrOver = stderr.length > config.maxChars;
  const over = stdoutOver || stderrOver;
  const shouldCap = over && (config.mode === 'on' || arm === 'B');

  if (!shouldCap) {
    appendLedgerSafe(ledgerPath, {
      ts: new Date(Number(now())).toISOString(),
      session_id: payload.session_id,
      mode: config.mode,
      arm,
      chars: stdout.length + stderr.length,
      capped: false,
      omitted: 0,
      max_chars: config.maxChars,
    }, fsOps);
    return { action: 'passthrough' };
  }

  const capStream = (source) => {
    try {
      const archive = saveArchive(source.bytes, {
        archiveDir,
        sessionId: payload.session_id,
        fsOps,
        now,
      });
      const formatted = formatCappedOutput(source.text, config.maxChars, archive, {
        status: source.status,
        note: source.note,
        partial: source.partial,
        readLineCap: config.readLineCap,
      });
      return {
        text: formatted.text,
        archive,
        inlineFallback: false,
        omitted: formatted.omitted,
        sourceChars: source.text.length,
      };
    } catch (err) {
      const code = err instanceof ArchiveError ? err.code : 'archive-write-failed';
      const detail = err instanceof ArchiveError ? err.detail : String(err?.message ?? err);
      const validUtf8 = isUtf8(source.bytes);
      const body = validUtf8 ? source.text : source.bytes.toString('base64');
      const inlineText = formatInlineFallback(body, {
        bytesLength: source.bytes.length,
        hash: sha256Bytes(source.bytes),
        isBase64: !validUtf8,
        errorCode: code,
        errorDetail: detail,
        status: source.status,
        note: source.note,
        counts: source.counts,
      });
      return {
        text: inlineText,
        archive: undefined,
        inlineFallback: true,
        errorCode: code,
        errorDetail: detail,
        omitted: 0,
        sourceChars: source.text.length,
      };
    }
  };

  const stdoutRes = stdoutOver ? capStream(resolveOutputSource(tr, reported, fsOps)) : null;
  const stderrRes = stderrOver
    ? capStream({
      bytes: Buffer.from(stderr, 'utf8'),
      text: stderr,
      status: 'FULL',
      note: '',
      partial: '',
      counts: '',
    })
    : null;

  const updatedToolOutput = { ...tr };
  if (stdoutRes) {
    updatedToolOutput.stdout = stdoutRes.text;
    delete updatedToolOutput.persistedOutputPath;
    delete updatedToolOutput.persistedOutputSize;
  }
  if (stderrRes) {
    updatedToolOutput.stderr = stderrRes.text;
  }

  const totalChars = (stdoutRes ? stdoutRes.sourceChars : stdout.length) + (stderrRes ? stderrRes.sourceChars : stderr.length);
  const totalOmitted = (stdoutRes?.omitted ?? 0) + (stderrRes?.omitted ?? 0);
  const anyFallback = Boolean(stdoutRes?.inlineFallback || stderrRes?.inlineFallback);
  const anyCapped = Boolean((stdoutRes && !stdoutRes.inlineFallback) || (stderrRes && !stderrRes.inlineFallback));
  const firstErrorCode = stdoutRes?.errorCode ?? stderrRes?.errorCode;
  const firstErrorDetail = stdoutRes?.errorDetail ?? stderrRes?.errorDetail;

  appendLedgerSafe(ledgerPath, {
    ts: new Date(Number(now())).toISOString(),
    session_id: payload.session_id,
    mode: config.mode,
    arm,
    chars: totalChars,
    capped: anyCapped,
    omitted: totalOmitted,
    max_chars: config.maxChars,
    ...(firstErrorCode ? { error: firstErrorCode } : {}),
  }, fsOps);

  return {
    action: 'replace',
    updatedToolOutput,
    ...(stdoutRes?.archive || stderrRes?.archive ? { archive: stdoutRes?.archive ?? stderrRes?.archive } : {}),
    ...(stderrRes?.archive ? { stderrArchive: stderrRes.archive } : {}),
    inlineFallback: anyFallback,
    ...(firstErrorCode ? { errorCode: firstErrorCode, errorDetail: firstErrorDetail } : {}),
    omitted: totalOmitted,
  };
}

function resolveReadTargetSync(cwd, fp, fsOps) {
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(fp)) {
    const target = path.isAbsolute(fp) ? fp : path.join(cwd, fp);
    const realTarget = fsOps.realpathSync(target);
    const st = fsOps.statSync(realTarget);
    return { target, realTarget, st };
  }

  let cur;
  let rest;
  if (path.isAbsolute(fp)) {
    const parsed = path.parse(fp);
    cur = parsed.root;
    rest = fp.slice(parsed.root.length);
  } else {
    cur = fsOps.realpathSync(cwd);
    rest = fp;
  }

  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(fsOps.realpathSync(cur));
    } else {
      cur = path.join(cur, seg);
    }
  }
  const realTarget = fsOps.realpathSync(cur);
  const st = fsOps.statSync(realTarget);
  return { target: realTarget, realTarget, st };
}

// ============================================================================
// PreToolUse Read-cap processor (fail-closed)
// ============================================================================

/**
 * Process one PreToolUse Read payload.
 * Returns { action: 'allow' } or { action: 'deny', code, reason, stderrLine }.
 */
export function processPreToolUseRead(payload, options = {}) {
  const fsOps = { ...defaultFsOps(), ...(options.fsOps || {}) };
  const env = options.env ?? process.env;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  const failClosed = (code, detail) => {
    const clean = String(detail).replace(/[\r\n]+/g, ' ').trim();
    return {
      action: 'deny',
      code,
      stderrLine: `output-cap read-cap ERROR: ${clean}`,
      reason: `FAIL-CLOSED (output-cap read-cap): ${clean}`,
    };
  };

  if (!isPlainObject(payload)) return failClosed('not-object', 'stdin is not a JSON object');
  if (payload.tool_name !== 'Read') return failClosed('bad-tool', `unexpected tool_name ${JSON.stringify(payload.tool_name)}`);
  if (!isPlainObject(payload.tool_input)) return failClosed('missing-input', 'missing tool_input object');
  if (typeof payload.session_id !== 'string' || !payload.session_id.trim()) return failClosed('missing-session', 'missing session_id');
  if (typeof payload.cwd !== 'string' || !payload.cwd.trim()) return failClosed('missing-cwd', 'missing cwd');
  if (!path.isAbsolute(payload.cwd)) return failClosed('relative-cwd', `cwd is not absolute: ${payload.cwd}`);
  if (!isExistingDir(payload.cwd, fsOps)) return failClosed('bad-cwd', `cwd does not exist: ${payload.cwd}`);

  const fp = payload.tool_input.file_path;
  if (typeof fp !== 'string' || !fp.trim()) return failClosed('missing-path', 'missing target file_path for Read');

  const explicitConfigPath = options.configPath || env.BNDRY_READ_CAP_CONFIG || env.BNDRY_OUTPUT_CAP_CONFIG || '';
  const defaultConfigPath = path.join(payload.cwd, '.bndry', 'output-cap.json');
  const cfgRes = loadConfigFromDisk({
    explicitPath: explicitConfigPath,
    defaultPath: defaultConfigPath,
    parser: parseReadCapConfig,
    fsOps,
  });
  if (!cfgRes.ok) {
    return failClosed(cfgRes.code, cfgRes.message);
  }
  const config = cfgRes.config;
  if (config.mode === 'off') return { action: 'allow' };
  if (config.scope === 'subagents' && !isSubagentPayload(payload)) return { action: 'allow' };

  let target = fp;
  let realTarget = fp;
  let st;
  try {
    ({ target, realTarget, st } = resolveReadTargetSync(payload.cwd, fp, fsOps));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { action: 'allow' };
    return failClosed('stat-failed', `cannot stat target ${target}: ${err?.code || err?.message}`);
  }
  if (!st.isFile()) return { action: 'allow' };

  const verdict = evaluateReadDecision({
    filePath: target,
    realFilePath: realTarget,
    sizeBytes: st.size,
    lineCountVal: 0,
    limit: payload.tool_input.limit,
    offset: payload.tool_input.offset,
    config,
    sessionId: payload.session_id,
  });

  if (verdict.decision === 'deny' && verdict.reason === 'over_cap') {
    let lines = 0;
    try {
      lines = countFileLines(realTarget, fsOps);
    } catch (err) {
      return failClosed('read-failed', `cannot read target ${target}: ${err?.code || err?.message}`);
    }
    verdict.message = formatReadDenial(target, st.size, lines, config.readLineCap);
  }

  const ledgerPath = config.ledgerPath === null
    ? null
    : (config.ledgerPath
      ? (path.isAbsolute(config.ledgerPath) ? config.ledgerPath : path.resolve(payload.cwd, config.ledgerPath))
      : path.join(payload.cwd, '.bndry', 'read-cap.jsonl'));

  if (verdict.reason !== 'under_cap' && verdict.reason !== 'exempt_ext' && verdict.reason !== 'bounded_read') {
    appendLedgerSafe(ledgerPath, {
      ts: new Date(Number(now())).toISOString(),
      session_id: payload.session_id,
      mode: config.mode,
      arm: verdict.arm,
      bytes: st.size,
      max_bytes: config.maxBytes,
      applied_ceiling: verdict.appliedCeiling,
      decision: verdict.decision,
      file: path.basename(realTarget),
      reason: verdict.reason,
      ...(config.extRejected.length ? { rejected_config_entries: config.extRejected } : {}),
    }, fsOps);
  }

  if (verdict.decision === 'deny') {
    return {
      action: 'deny',
      code: verdict.reason,
      stderrLine: `output-cap read-cap: ${verdict.message}`,
      reason: verdict.message,
    };
  }
  return { action: 'allow' };
}
