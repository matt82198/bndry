// @bndry.dev/output-cap (v0.1.0) — Pure output-cap & read-cap core + Claude Code plugin module.
// Zero runtime dependencies, zero node:* imports, no network.

export const CAPABILITIES = Object.freeze([
  'post-tool-output-cap',
  'lossless-disk-archive',
  'pre-tool-read-cap',
  'deterministic-ab-bucketing',
  'fail-closed-config',
]);

export const DEFAULT_MAX_CHARS = 20000;
export const DEFAULT_MAX_BYTES = 30000;
export const DEFAULT_READ_LINE_CAP = 400;
export const DEFAULT_VIEW_LINE_BYTES = 2000;
export const HEAD_FRACTION = 0.6;
export const MAX_EXEMPT_BASENAMES = 32;
export const MAX_EXT_CEILING = 1048576;
export const MODES = Object.freeze(['off', 'on', 'ab']);
export const SCOPES = Object.freeze(['all', 'subagents']);
export const EXEMPT_READ_EXTS = Object.freeze([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ipynb',
]);
export const EXT_CEILING_KEYS = Object.freeze(['.json']);

export const OUTPUT_CAP_HINT =
  'Output capping: when enabled (.bndry/output-cap.json), oversized shell output is archived whole to disk with SHA-256 verification and replaced by a head/tail slice plus an archive pointer; inspect archives with bounded Grep (-n) and Read (offset + limit).';
export const READ_CAP_HINT =
  'Read cap: when enabled (.bndry/output-cap.json), whole-file Read above max_bytes is refused; use Grep (-n) to locate lines and Read with offset and limit (<= 400 lines per call).';

const MODE_SET = new Set(MODES);
const SCOPE_SET = new Set(SCOPES);
const EXEMPT_EXT_SET = new Set(EXEMPT_READ_EXTS);
const EXT_CEILING_SET = new Set(EXT_CEILING_KEYS);
const EXEMPT_BAD_CHARS = /[\\/*?[\]{}]/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

// ============================================================================
// Pure JS FIPS 180-4 SHA-256 (zero node:* imports)
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure JS SHA-256 returning 64-char lowercase hex.
 * @param {Uint8Array | string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  const data = typeof input === 'string'
    ? UTF8_ENCODER.encode(input)
    : (input instanceof Uint8Array ? input : new Uint8Array(input));
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

// ============================================================================
// Inlined Helper #1: Subagent detection, deterministic session A/B bucketing,
// safe session directory, and complete JSON object predicate
// ============================================================================

function hasSubagentMarkerField(val) {
  if (val === undefined || val === null) return false;
  if (typeof val !== 'string') return true;
  return val.trim().length > 0;
}

/**
 * True when the payload indicates a subagent context or is malformed/ambiguous.
 * Accepts both snake_case (CLI hook stdin) and camelCase (plugin host event) fields.
 * @param {unknown} payload
 * @returns {boolean}
 */
export function isSubagentPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return true;
  if (
    hasSubagentMarkerField(payload.agent_id)
    || hasSubagentMarkerField(payload.agentId)
    || hasSubagentMarkerField(payload.agent_type)
    || hasSubagentMarkerField(payload.agentType)
    || payload.is_subagent === true
    || payload.isSubagent === true
  ) {
    return true;
  }
  const tp = payload.transcript_path !== undefined ? payload.transcript_path : payload.transcriptPath;
  if (tp !== undefined && tp !== null) {
    if (typeof tp !== 'string' || tp.trim() === '') return true;
    if (/(?:^|[\\/])subagents(?:[\\/]|$)/i.test(tp)) return true;
  }
  return false;
}

/**
 * Deterministic A/B arm assignment keyed by session_id.
 * Arm B when SHA-256(sessionId) first 32 bits / 2^32 < ratioB; else arm A.
 * @param {string} sessionId
 * @param {number} ratioB
 * @returns {'A' | 'B'}
 */
export function assignArm(sessionId, ratioB) {
  const hex = sha256Hex(String(sessionId));
  const bucket = parseInt(hex.slice(0, 8), 16) / 2 ** 32;
  return bucket < ratioB ? 'B' : 'A';
}

/**
 * Safe single-component directory name for a session id (portable across POSIX and Windows).
 * @param {string} id
 * @returns {string}
 */
export function sessionDirectory(id) {
  const s = String(id ?? '');
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(s) && !WIN_RESERVED_RE.test(s)) return s;
  return 'session-' + sha256Hex(s).slice(0, 24);
}

/**
 * True only when text parses as a single non-null, non-array JSON object.
 * @param {string} text
 * @returns {boolean}
 */
export function isCompleteJsonObject(text) {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

// ============================================================================
// Strict config validation (never silent default to off)
// ============================================================================

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isSafePathString(v) {
  return typeof v === 'string' && v.trim().length > 0 && !/[\0\r\n]/.test(v);
}

function validateOptionalRootFields(obj) {
  if (obj.archive_dir !== undefined && !isSafePathString(obj.archive_dir)) {
    return { ok: false, code: 'config-malformed', message: 'archive_dir must be a non-empty single-line path string' };
  }
  if (obj.ledger_path !== undefined && obj.ledger_path !== null && !isSafePathString(obj.ledger_path)) {
    return { ok: false, code: 'config-malformed', message: 'ledger_path must be a non-empty single-line path string or null' };
  }
  if (obj.scope !== undefined && (typeof obj.scope !== 'string' || !SCOPE_SET.has(obj.scope))) {
    return { ok: false, code: 'config-malformed', message: `invalid scope ${JSON.stringify(obj.scope)} (expected all or subagents)` };
  }
  if (obj.read_line_cap !== undefined && (!Number.isSafeInteger(obj.read_line_cap) || obj.read_line_cap <= 0)) {
    return { ok: false, code: 'config-malformed', message: 'read_line_cap must be a positive integer' };
  }
  if (obj.max_chars !== undefined && (!Number.isSafeInteger(obj.max_chars) || obj.max_chars <= 0)) {
    return { ok: false, code: 'config-malformed', message: 'max_chars must be a positive integer' };
  }
  if (obj.ratio_b !== undefined && (typeof obj.ratio_b !== 'number' || !Number.isFinite(obj.ratio_b) || obj.ratio_b < 0 || obj.ratio_b > 1)) {
    return { ok: false, code: 'config-malformed', message: 'ratio_b must be a finite number between 0 and 1' };
  }
  return null;
}

function validateOutputCapObject(obj) {
  if (typeof obj.mode !== 'string' || !MODE_SET.has(obj.mode)) {
    return { ok: false, code: 'config-malformed', message: `invalid mode ${JSON.stringify(obj.mode)} (expected off, on, or ab)` };
  }
  const optErr = validateOptionalRootFields(obj);
  if (optErr) return optErr;

  if (obj.mode === 'off') {
    return {
      ok: true,
      config: {
        mode: 'off',
        maxChars: obj.max_chars ?? DEFAULT_MAX_CHARS,
        ratioB: obj.ratio_b ?? 0.5,
        archiveDir: obj.archive_dir ?? null,
        ledgerPath: obj.ledger_path === undefined ? undefined : obj.ledger_path,
        scope: obj.scope ?? 'all',
        readLineCap: obj.read_line_cap ?? DEFAULT_READ_LINE_CAP,
      },
    };
  }

  if (!Number.isSafeInteger(obj.max_chars) || obj.max_chars <= 0) {
    return { ok: false, code: 'config-malformed', message: 'max_chars is required and must be a positive integer when mode is on or ab' };
  }

  return {
    ok: true,
    config: {
      mode: obj.mode,
      maxChars: obj.max_chars,
      ratioB: obj.ratio_b ?? 0.5,
      archiveDir: obj.archive_dir ?? null,
      ledgerPath: obj.ledger_path === undefined ? undefined : obj.ledger_path,
      scope: obj.scope ?? 'all',
      readLineCap: obj.read_line_cap ?? DEFAULT_READ_LINE_CAP,
    },
  };
}

function validateReadCapObject(obj, root) {
  if (!isPlainObject(obj)) {
    return { ok: false, code: 'config-malformed', message: 'read_cap section must be a JSON object' };
  }
  if (typeof obj.mode !== 'string' || !MODE_SET.has(obj.mode)) {
    return { ok: false, code: 'config-malformed', message: `invalid read-cap mode ${JSON.stringify(obj.mode)} (expected off, on, or ab)` };
  }
  if (obj.max_bytes !== undefined && (!Number.isSafeInteger(obj.max_bytes) || obj.max_bytes <= 0)) {
    return { ok: false, code: 'config-malformed', message: 'max_bytes must be a positive integer' };
  }
  const inherit = Boolean(root && root !== obj);
  const rawRatioB = obj.ratio_b !== undefined ? obj.ratio_b : (inherit ? root.ratio_b : undefined);
  if (rawRatioB !== undefined && (typeof rawRatioB !== 'number' || !Number.isFinite(rawRatioB) || rawRatioB < 0 || rawRatioB > 1)) {
    return { ok: false, code: 'config-malformed', message: 'ratio_b must be a finite number between 0 and 1' };
  }
  const rawReadLineCap = obj.read_line_cap !== undefined ? obj.read_line_cap : (inherit ? root.read_line_cap : undefined);
  if (rawReadLineCap !== undefined && (!Number.isSafeInteger(rawReadLineCap) || rawReadLineCap <= 0)) {
    return { ok: false, code: 'config-malformed', message: 'read_line_cap must be a positive integer' };
  }
  const rawScope = obj.scope !== undefined ? obj.scope : (inherit ? root.scope : undefined);
  if (rawScope !== undefined && (typeof rawScope !== 'string' || !SCOPE_SET.has(rawScope))) {
    return { ok: false, code: 'config-malformed', message: `invalid scope ${JSON.stringify(rawScope)} (expected all or subagents)` };
  }
  const rawLedgerPath = obj.ledger_path !== undefined ? obj.ledger_path : (inherit ? root.ledger_path : undefined);
  if (rawLedgerPath !== undefined && rawLedgerPath !== null && !isSafePathString(rawLedgerPath)) {
    return { ok: false, code: 'config-malformed', message: 'ledger_path must be a non-empty single-line path string or null' };
  }

  const exempt = new Set();
  if (obj.exempt_basenames !== undefined) {
    if (!Array.isArray(obj.exempt_basenames) || obj.exempt_basenames.length > MAX_EXEMPT_BASENAMES) {
      return { ok: false, code: 'config-malformed', message: `exempt_basenames must be an array of at most ${MAX_EXEMPT_BASENAMES} bare file names` };
    }
    for (const entry of obj.exempt_basenames) {
      if (typeof entry !== 'string' || entry === '' || EXEMPT_BAD_CHARS.test(entry)) {
        return { ok: false, code: 'config-malformed', message: `invalid exempt_basenames entry ${JSON.stringify(entry)}` };
      }
      exempt.add(entry.toLowerCase());
    }
  }

  const extCeilings = new Map();
  const extRejected = [];
  if (obj.max_bytes_by_ext !== undefined) {
    if (!isPlainObject(obj.max_bytes_by_ext)) {
      return { ok: false, code: 'config-malformed', message: 'max_bytes_by_ext must be a JSON object' };
    }
    const keys = Object.keys(obj.max_bytes_by_ext);
    const counts = new Map();
    for (const k of keys) {
      const low = k.toLowerCase();
      counts.set(low, (counts.get(low) || 0) + 1);
    }
    for (const k of keys) {
      const low = k.toLowerCase();
      const val = obj.max_bytes_by_ext[k];
      const valid = counts.get(low) === 1 && EXT_CEILING_SET.has(low)
        && Number.isSafeInteger(val) && val > 0 && val <= MAX_EXT_CEILING;
      if (valid) extCeilings.set(low, val);
      else extRejected.push(k);
    }
  }

  if (obj.mode === 'off') {
    return {
      ok: true,
      config: {
        mode: 'off',
        maxBytes: obj.max_bytes ?? DEFAULT_MAX_BYTES,
        ratioB: rawRatioB ?? 0.5,
        readLineCap: rawReadLineCap ?? DEFAULT_READ_LINE_CAP,
        scope: rawScope ?? 'all',
        ledgerPath: rawLedgerPath === undefined ? undefined : rawLedgerPath,
        exempt,
        extCeilings,
        extRejected,
      },
    };
  }

  if (!Number.isSafeInteger(obj.max_bytes) || obj.max_bytes <= 0) {
    return { ok: false, code: 'config-malformed', message: 'max_bytes is required and must be a positive integer when read-cap mode is on or ab' };
  }

  return {
    ok: true,
    config: {
      mode: obj.mode,
      maxBytes: obj.max_bytes,
      ratioB: rawRatioB ?? 0.5,
      readLineCap: rawReadLineCap ?? DEFAULT_READ_LINE_CAP,
      scope: rawScope ?? 'all',
      ledgerPath: rawLedgerPath === undefined ? undefined : rawLedgerPath,
      exempt,
      extCeilings,
      extRejected,
    },
  };
}

function parseConfigJson(rawText) {
  // Windows editors can write a UTF-8 BOM. Only consume it at the start.
  return JSON.parse(rawText.replace(/^\uFEFF/, ''));
}

/**
 * Parse and validate output-cap config JSON text.
 * Supports read_cap-only shared configs (returning output-cap mode 'off' when valid).
 * Never defaults a malformed config to off; returns { ok: false, code, message }.
 * @param {string} rawText
 */
export function parseOutputCapConfig(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, code: 'config-malformed', message: 'config file is empty' };
  }
  let obj;
  try {
    obj = parseConfigJson(rawText);
  } catch (err) {
    return { ok: false, code: 'config-malformed', message: `invalid JSON (${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')})` };
  }
  if (!isPlainObject(obj)) {
    return { ok: false, code: 'config-malformed', message: 'config root must be a JSON object' };
  }

  if (obj.mode === undefined && obj.max_chars === undefined && obj.read_cap !== undefined) {
    const optErr = validateOptionalRootFields(obj);
    if (optErr) return optErr;
    const readCheck = validateReadCapObject(obj.read_cap, obj);
    if (!readCheck.ok) return readCheck;
    return {
      ok: true,
      config: {
        mode: 'off',
        maxChars: DEFAULT_MAX_CHARS,
        ratioB: obj.ratio_b ?? 0.5,
        archiveDir: obj.archive_dir ?? null,
        ledgerPath: obj.ledger_path === undefined ? undefined : obj.ledger_path,
        scope: obj.scope ?? 'all',
        readLineCap: obj.read_line_cap ?? readCheck.config.readLineCap ?? DEFAULT_READ_LINE_CAP,
      },
    };
  }

  const outRes = validateOutputCapObject(obj);
  if (!outRes.ok) return outRes;
  if (obj.read_cap !== undefined) {
    const readCheck = validateReadCapObject(obj.read_cap, obj);
    if (!readCheck.ok) return readCheck;
  }
  return outRes;
}

/**
 * Parse and validate read-cap config JSON text (standalone, nested `read_cap`, or output-cap-only shared config).
 * Never defaults a malformed config to off.
 * @param {string} rawText
 */
export function parseReadCapConfig(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, code: 'config-malformed', message: 'read-cap config file is empty' };
  }
  let root;
  try {
    root = parseConfigJson(rawText);
  } catch (err) {
    return { ok: false, code: 'config-malformed', message: `invalid JSON (${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')})` };
  }
  if (!isPlainObject(root)) {
    return { ok: false, code: 'config-malformed', message: 'read-cap config root must be a JSON object' };
  }

  if (root.read_cap !== undefined) {
    if (root.mode !== undefined) {
      const outCheck = validateOutputCapObject(root);
      if (!outCheck.ok) return outCheck;
    } else {
      const optErr = validateOptionalRootFields(root);
      if (optErr) return optErr;
    }
    return validateReadCapObject(root.read_cap, root);
  }

  const hasReadKeys = root.max_bytes !== undefined
    || root.exempt_basenames !== undefined
    || root.max_bytes_by_ext !== undefined;
  if (!hasReadKeys && root.max_chars !== undefined) {
    const outRes = validateOutputCapObject(root);
    if (!outRes.ok) return outRes;
    return {
      ok: true,
      config: {
        mode: 'off',
        maxBytes: DEFAULT_MAX_BYTES,
        ratioB: outRes.config.ratioB,
        readLineCap: outRes.config.readLineCap,
        scope: outRes.config.scope,
        ledgerPath: outRes.config.ledgerPath,
        exempt: new Set(),
        extCeilings: new Map(),
        extRejected: [],
      },
    };
  }

  return validateReadCapObject(root, null);
}

// ============================================================================
// Pure slicing, line counting, and multi-byte safe reading-view wrapping
// ============================================================================

/**
 * LF-delimited line count. Empty string has 0 lines.
 * @param {string} s
 * @returns {number}
 */
export function lineCount(s) {
  let count = 0;
  let start = 0;
  while (start < s.length) {
    count += 1;
    const lf = s.indexOf('\n', start);
    if (lf < 0) break;
    start = lf + 1;
  }
  return count;
}

/**
 * Count LF-delimited lines in a byte buffer.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function byteLineCount(bytes) {
  let count = 0;
  let start = 0;
  while (start < bytes.length) {
    count += 1;
    const lf = bytes.indexOf(10, start);
    if (lf < 0) break;
    start = lf + 1;
  }
  return count;
}

/**
 * Slice text into a 60% head and 40% tail within maxChars, preferring whole lines
 * and never splitting a UTF-16 surrogate pair or a CRLF pair.
 * Handles single lines longer than maxChars cleanly.
 * @param {string} s
 * @param {number} maxChars
 * @returns {{ capped: boolean, head: string, tail: string, omitted: number }}
 */
export function sliceOutput(s, maxChars) {
  if (s.length <= maxChars) {
    return { capped: false, head: s, tail: '', omitted: 0 };
  }
  const headLen = Math.floor(maxChars * HEAD_FRACTION);
  const tailLen = maxChars - headLen;
  let head = headLen > 0 ? s.slice(0, headLen) : '';
  let tail = tailLen > 0 ? s.slice(s.length - tailLen) : '';

  // Never split a UTF-16 surrogate pair at the head or tail cut points.
  if (head.length > 0) {
    const lastHead = head.charCodeAt(head.length - 1);
    const nextAfterHead = s.charCodeAt(head.length);
    if (lastHead >= 0xd800 && lastHead <= 0xdbff && nextAfterHead >= 0xdc00 && nextAfterHead <= 0xdfff) {
      head = head.slice(0, -1);
    }
  }
  if (tail.length > 0) {
    const firstTail = tail.charCodeAt(0);
    const prevBeforeTail = s.charCodeAt(s.length - tail.length - 1);
    if (firstTail >= 0xdc00 && firstTail <= 0xdfff && prevBeforeTail >= 0xd800 && prevBeforeTail <= 0xdbff) {
      tail = tail.slice(1);
    }
  }

  // Never split CRLF at the cut points.
  if (head.endsWith('\r') && s[head.length] === '\n') {
    head = head.slice(0, -1);
  }
  const headBreak = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('\r'));
  if (headBreak >= 0) {
    head = head.slice(0, headBreak + 1);
  }

  if (tail.length > 0) {
    const beforeTail = s[s.length - tail.length - 1];
    if (beforeTail === '\r' && tail.startsWith('\n')) {
      tail = tail.slice(1);
    } else if (beforeTail !== '\n' && beforeTail !== '\r') {
      const afterBreak = /\r\n|[\r\n]/.exec(tail);
      if (afterBreak && afterBreak.index + afterBreak[0].length < tail.length) {
        tail = tail.slice(afterBreak.index + afterBreak[0].length);
      }
    }
  }

  const omitted = s.length - head.length - tail.length;
  return { capped: true, head, tail, omitted };
}

/**
 * Wrap any physical LF line exceeding maxLineBytes UTF-8 bytes by inserting LF bytes
 * without splitting multi-byte UTF-8 sequences and preserving every original byte (including CRLF).
 * Returns null when no line exceeds maxLineBytes.
 * @param {Uint8Array} bytes
 * @param {number} [maxLineBytes]
 * @returns {Uint8Array | null}
 */
export function wrapLongLines(bytes, maxLineBytes = DEFAULT_VIEW_LINE_BYTES) {
  const limit = Math.max(1, Math.floor(maxLineBytes));
  const pieces = [];
  const newline = new Uint8Array([10]);
  let keptFrom = 0;
  let totalLen = 0;

  for (let start = 0; start < bytes.length;) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf - (lf > 0 && bytes[lf - 1] === 13 ? 1 : 0);
    while (end - start > limit) {
      const boundary = start + limit;
      let cut = boundary;
      // Back up past UTF-8 continuation bytes (10xxxxxx) so multi-byte characters are never split.
      while (cut > start && cut > boundary - 3 && (bytes[cut] & 0xc0) === 0x80) {
        cut -= 1;
      }
      // Guarantee strict forward progress even if limit < 4 and a 4-byte char starts at `start`.
      if (cut <= start) {
        cut = start + 1;
        while (cut < end && (bytes[cut] & 0xc0) === 0x80) {
          cut += 1;
        }
        if (cut >= end) break;
      }
      const chunk = bytes.subarray(keptFrom, cut);
      pieces.push(chunk, newline);
      totalLen += chunk.length + 1;
      keptFrom = cut;
      start = cut;
    }
    start = lf < 0 ? bytes.length : lf + 1;
  }

  if (pieces.length === 0) return null;
  const rest = bytes.subarray(keptFrom);
  pieces.push(rest);
  totalLen += rest.length;

  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of pieces) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/**
 * Format the capped output preview with head, omission marker, tail, and archive pointer + bounded read hint.
 */
export function formatCappedOutput(text, maxChars, archive, opts = {}) {
  const {
    status = 'FULL',
    note = '',
    partial = '',
    additional = '',
    readLineCap = DEFAULT_READ_LINE_CAP,
  } = opts;
  const sliced = sliceOutput(text, maxChars);
  const marker = `[output-cap: ${sliced.omitted} of ${text.length} characters omitted from the middle; edge lines may be partial]`;
  const hint = `read hint: Grep with -n, then Read with offset and limit (<= ${readLineCap} lines per call)`;
  const pointer =
    `${status} OUTPUT: ${archive.file} | ${archive.bytes} B | ${lineCount(text)} lines | sha256 ${archive.hash}`
    + ` | shown: first ${lineCount(sliced.head)} and last ${lineCount(sliced.tail)} lines`
    + (partial ? ` | ${partial}` : note)
    + ` | ${hint}`
    + (archive.viewLines ? ` | reading view: ${archive.view} | ${archive.viewLines} lines` : '');
  const terminated = (part) => {
    const quoted = part.replaceAll('FULL OUTPUT', '[quoted full output]');
    return !quoted || quoted.endsWith('\n') ? quoted : `${quoted}\n`;
  };
  const body = terminated(sliced.head) + (sliced.omitted > 0 ? `${marker}\n` : '') + terminated(sliced.tail) + additional + pointer;
  return { text: body, omitted: sliced.omitted, head: sliced.head, tail: sliced.tail };
}

/**
 * Format lossless inline fallback when archiving or post-write verification fails.
 */
export function formatInlineFallback(body, opts) {
  const {
    bytesLength,
    hash,
    isBase64 = false,
    errorCode = 'archive-write-failed',
    errorDetail = '',
    status = 'FULL',
    note = '',
    counts = '',
    additional = '',
  } = opts;
  const reason = errorDetail ? `${errorCode}: ${errorDetail}` : errorCode;
  const enc = isBase64 ? ' (base64)' : '';
  const diagnostic = status === 'FULL'
    ? `FULL OUTPUT: archive write failed (${reason}). Full output returned inline${enc}: ${bytesLength} B, sha256 ${hash}${note}`
    : `${status} OUTPUT: archive write failed (${reason}). ${counts}${enc}`;
  return body + (body && !body.endsWith('\n') ? '\n' : '') + additional + `[${diagnostic}]`;
}

// ============================================================================
// Pure Read-cap policy evaluation
// ============================================================================

function normalizePath(filePath) {
  let raw = String(filePath ?? '').replace(/\\/g, '/')
    .replace(/^\/\/[?.]\/UNC\//i, '//')
    .replace(/^\/\/[?.]\/(?=[A-Za-z]:\/)/i, '');
  let prefix = '';
  const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(raw);
  if (unc) {
    prefix = `//${unc[1]}/${unc[2]}/`;
    raw = raw.slice(unc[0].length);
  } else if (/^[A-Za-z]:\//.test(raw)) {
    prefix = raw.slice(0, 3);
    raw = raw.slice(3);
  } else if (raw.startsWith('/')) {
    prefix = '/';
    raw = raw.slice(1);
  }
  const stack = [];
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
      else if (!prefix) stack.push('..');
    } else {
      stack.push(part);
    }
  }
  return prefix + stack.join('/');
}

function baseOf(filePath) {
  const norm = normalizePath(filePath);
  return norm.slice(norm.lastIndexOf('/') + 1);
}

function extOf(filePath) {
  const base = baseOf(filePath);
  if (base.includes(':')) return '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

export function formatReadDenial(target, bytes, lines, readLineCap = DEFAULT_READ_LINE_CAP) {
  const sizeDesc = lines === null ? `${bytes} bytes` : `${bytes} bytes, ${lines} lines`;
  return (
    `BLOCKED (output-cap read-cap): ${target} is ${sizeDesc}. `
    + 'A whole-file Read of a file this size fills context in one call, so this call is refused. Do this instead: '
    + '1. Grep the file for the pattern you need with -n to get line numbers. '
    + `2. Read only that region with offset and limit (at most ${readLineCap} lines per call).`
  );
}

/**
 * Evaluate a Read tool request against a validated Read-cap config.
 */
export function evaluateReadDecision({
  filePath,
  realFilePath,
  sizeBytes,
  lineCountVal,
  limit,
  offset,
  config,
  sessionId,
}) {
  if (config.mode === 'off') return { decision: 'allow', arm: null, reason: 'mode_off', appliedCeiling: config.maxBytes };

  const resolvedPath = realFilePath || filePath;
  const realExt = extOf(resolvedPath);
  if (EXEMPT_EXT_SET.has(realExt)) {
    return { decision: 'allow', arm: null, reason: 'exempt_ext', appliedCeiling: config.maxBytes };
  }

  const realBase = baseOf(resolvedPath);
  const appliedCeiling = config.extCeilings.get(realExt) ?? config.maxBytes;

  if (sizeBytes <= Math.min(config.maxBytes, appliedCeiling)) {
    return { decision: 'allow', arm: null, reason: 'under_cap', appliedCeiling };
  }

  const isExemptBase = config.exempt.has(realBase.toLowerCase());
  const extAllowed = !isExemptBase && sizeBytes <= appliedCeiling;
  const arm = config.mode === 'ab' ? assignArm(sessionId, config.ratioB) : null;

  if (isExemptBase) {
    return { decision: 'allow', arm, reason: 'exempt_basename', appliedCeiling };
  }
  if (extAllowed) {
    return { decision: 'allow', arm, reason: 'ext_ceiling', appliedCeiling };
  }

  const enforced = config.mode === 'on' || arm === 'B';

  // Validate bounded read parameters strictly for over-cap files.
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 1)) {
    if (!enforced) return { decision: 'allow', arm, reason: 'ab_control', appliedCeiling };
    return {
      decision: 'deny',
      arm,
      reason: 'invalid_offset',
      appliedCeiling,
      message: `BLOCKED (output-cap read-cap): invalid Read offset ${JSON.stringify(offset)} (must be a positive integer >= 1).`,
    };
  }
  if (limit !== undefined) {
    if (Number.isSafeInteger(limit) && limit > 0 && limit <= config.readLineCap) {
      return { decision: 'allow', arm: null, reason: 'bounded_read', appliedCeiling };
    }
    if (!enforced) return { decision: 'allow', arm, reason: 'ab_control', appliedCeiling };
    return {
      decision: 'deny',
      arm,
      reason: 'invalid_limit',
      appliedCeiling,
      message: `BLOCKED (output-cap read-cap): Read limit ${JSON.stringify(limit)} must be a positive integer <= ${config.readLineCap}.`,
    };
  }

  if (enforced) {
    return {
      decision: 'deny',
      arm,
      reason: 'over_cap',
      appliedCeiling,
      message: formatReadDenial(filePath, sizeBytes, lineCountVal, config.readLineCap),
    };
  }
  return { decision: 'allow', arm, reason: 'ab_control', appliedCeiling };
}

// ============================================================================
// Claude Code plugin module registration (uses $ API only, zero node:* imports)
// ============================================================================

function joinPosix(base, ...parts) {
  const normBase = String(base ?? '').replace(/\\/g, '/');
  let out;
  if (normBase === '/' || normBase === '//') {
    out = normBase;
  } else if (/^[A-Za-z]:\/+$/.test(normBase)) {
    out = `${normBase.slice(0, 2)}/`;
  } else {
    out = normBase.replace(/\/+$/, '');
  }
  for (const part of parts) {
    const clean = String(part ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean) continue;
    if (!out) out = clean;
    else if (out.endsWith('/')) out = `${out}${clean}`;
    else out = `${out}/${clean}`;
  }
  return out;
}

function isAbsPath(p) {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(String(p ?? ''));
}

function isDriveRelativePath(p) {
  return /^[A-Za-z]:(?![\\/])/.test(String(p ?? ''));
}

function stripWinDevicePrefix(p) {
  const s = String(p ?? '');
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(s)) {
    return s.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '//').replace(/\\/g, '/');
  }
  if (/^[\\/]{2}[?.][\\/](?=[A-Za-z]:[\\/])/i.test(s)) {
    return s.replace(/^[\\/]{2}[?.][\\/]/i, '').replace(/\\/g, '/');
  }
  return s;
}

function parentPosixDir(p) {
  const norm = normalizePath(p);
  if (!norm || norm === '/' || /^[A-Za-z]:\/$/.test(norm)) return norm || '/';
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(norm)) return norm.endsWith('/') ? norm : `${norm}/`;
  const trimmed = norm.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return '.';
  if (idx === 0) return '/';
  if (/^[A-Za-z]:$/.test(trimmed.slice(0, idx))) return `${trimmed.slice(0, idx)}/`;
  return trimmed.slice(0, idx);
}

async function safeCwd($, event) {
  if (typeof event?.cwd === 'string' && event.cwd.trim()) return event.cwd;
  try {
    const r = await $.session.cwd();
    if (typeof r === 'string' && r.trim()) return r;
    if (r && typeof r === 'object' && typeof r.value === 'string' && r.value.trim()) return r.value;
  } catch {
    // fail closed in caller
  }
  return '';
}

async function safeEnvGet($, options, name) {
  if (options?.env && typeof options.env === 'object') {
    const v = options.env[name];
    return typeof v === 'string' && v.trim() ? v.trim() : '';
  }
  let raw;
  try {
    if (name === 'BNDRY_OUTPUT_CAP_CONFIG') raw = await $.env.get('BNDRY_OUTPUT_CAP_CONFIG');
    else if (name === 'BNDRY_READ_CAP_CONFIG') raw = await $.env.get('BNDRY_READ_CAP_CONFIG');
    else if (name === 'BNDRY_OUTPUT_CAP_ARCHIVE_DIR') raw = await $.env.get('BNDRY_OUTPUT_CAP_ARCHIVE_DIR');
    else return '';
  } catch (err) {
    if (err instanceof TypeError) return '';
    throw err;
  }
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    if (raw.deny !== undefined || raw.error !== undefined || raw.isError === true) {
      throw new Error(String(raw.deny ?? raw.error ?? 'env.get failed'));
    }
    if (typeof raw.value === 'string') return raw.value.trim();
  }
  return '';
}

async function readTextViaApi($, filePath) {
  try {
    const r = await $.fs.read(filePath);
    if (r === undefined || r === null) return { status: 'absent' };
    if (typeof r === 'string') return { status: 'ok', text: r };
    if (typeof r === 'object') {
      if (r.deny !== undefined || r.error !== undefined || r.isError === true) {
        return { status: 'error', message: String(r.deny ?? r.error ?? 'read failed') };
      }
      if (r.value === undefined) return { status: 'absent' };
      if (typeof r.value === 'string') return { status: 'ok', text: r.value };
      if (r.value instanceof Uint8Array) return { status: 'ok', text: UTF8_DECODER.decode(r.value) };
    }
    return { status: 'error', message: 'unexpected fs.read response' };
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return { status: 'absent' };
    return { status: 'error', message: String(err?.message ?? err) };
  }
}

async function statViaApi($, filePath) {
  try {
    const r = await $.fs.stat(filePath, { resolve: true });
    if (r === undefined || r === null) return { status: 'absent' };
    if (typeof r === 'object') {
      if (r.deny !== undefined || r.error !== undefined || r.isError === true) {
        return { status: 'error', message: String(r.deny ?? r.error ?? 'stat failed') };
      }
      if ('value' in r) {
        if (r.value === undefined || r.value === null) return { status: 'absent' };
        if (typeof r.value !== 'object') return { status: 'error', message: 'invalid stat object' };
        return { status: 'ok', stat: r.value };
      }
      return { status: 'ok', stat: r };
    }
    return { status: 'error', message: 'unexpected fs.stat response' };
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return { status: 'absent' };
    return { status: 'error', message: String(err?.message ?? err) };
  }
}

async function removeViaApi($, filePath) {
  if (!filePath) return;
  try {
    await $.fs.remove(filePath);
  } catch {
    // Best-effort cleanup of corrupt/partial archive files.
  }
}

let ledgerChain = Promise.resolve();

function appendLedgerViaApi($, ledgerPath, row) {
  if (!ledgerPath) return Promise.resolve();
  const task = ledgerChain.then(async () => {
    let existing = '';
    const rd = await readTextViaApi($, ledgerPath);
    if (rd.status === 'ok') existing = rd.text;
    else if (rd.status !== 'absent') return;
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    await $.fs.write(ledgerPath, `${existing}${sep}${JSON.stringify(row)}\n`);
  }).catch(() => {
    // Ledger failure is tolerated by design and never alters hook output or decision.
  });
  ledgerChain = task;
  return task;
}

async function resolveAndStatReadTarget($, cwd, rawPath) {
  let effective = String(rawPath);
  if (isDriveRelativePath(effective)) {
    const normCwd = String(cwd ?? '').replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(normCwd) && normCwd[0].toLowerCase() === effective[0].toLowerCase()) {
      effective = effective.slice(2);
    } else {
      return { target: effective, stRes: { status: 'error', message: `drive-relative path ${effective} does not match cwd drive` } };
    }
  }

  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(effective)) {
    const target = isAbsPath(effective) ? effective : joinPosix(cwd, effective);
    let stRes = await statViaApi($, target);
    if (stRes.status === 'absent') {
      const stripped = stripWinDevicePrefix(target);
      if (stripped !== target) {
        const retry = await statViaApi($, stripped);
        if (retry.status !== 'absent') return { target: stripped, stRes: retry };
      }
    }
    return { target, stRes };
  }

  let cur;
  let rest;
  if (isAbsPath(effective)) {
    const clean = stripWinDevicePrefix(effective).replace(/\\/g, '/');
    const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(clean);
    if (unc) {
      cur = `//${unc[1]}/${unc[2]}/`;
      rest = clean.slice(unc[0].length);
    } else if (/^[A-Za-z]:\//.test(clean)) {
      cur = clean.slice(0, 3);
      rest = clean.slice(3);
    } else {
      cur = '/';
      rest = clean.replace(/^\/+/, '');
    }
  } else {
    cur = String(cwd).replace(/\\/g, '/');
    rest = effective.replace(/\\/g, '/');
  }

  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      const mid = await statViaApi($, cur);
      if (mid.status !== 'ok') return { target: cur, stRes: mid };
      if (typeof mid.stat.realPath === 'string' && mid.stat.realPath) {
        cur = mid.stat.realPath;
      }
      cur = parentPosixDir(cur);
    } else {
      cur = joinPosix(cur, seg);
    }
  }
  const stRes = await statViaApi($, cur);
  return { target: cur, stRes };
}

const DESCRIBE_HINTS = {
  Bash: OUTPUT_CAP_HINT,
  PowerShell: OUTPUT_CAP_HINT,
  Read: READ_CAP_HINT,
};

/**
 * Register @bndry.dev/output-cap plugin handlers on a Claude Code plugin host.
 * @param {Function} on
 * @param {{ configPath?: string, clock?: () => number, describeTools?: boolean, env?: Record<string, string | undefined> }} [options]
 */
export function register(on, options = {}) {
  const getClock = typeof options.clock === 'function' ? options.clock : () => Date.now();

  if (options.describeTools !== false) {
    for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) {
      on('tool.describe', { tool }, async ($, event, next) => {
        const base = await next(event);
        if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') {
          return base;
        }
        if (base.description.includes(hint)) return base;
        return { ...base, description: `${base.description}\n\n${hint}` };
      });
    }
  }

  on('tool.check', { tool: 'Read' }, async ($, event, next) => {
    const base = await next(event);
    if (base && (base.decision === 'deny' || base.decision === 'ask')) return base;
    try {
      const cwd = await safeCwd($, event);
      if (!cwd) {
        return { decision: 'deny', reason: 'output-cap read-cap ERROR: missing cwd (fail-closed).' };
      }
      const envReadCfg = await safeEnvGet($, options, 'BNDRY_READ_CAP_CONFIG');
      const envOutCfg = envReadCfg ? '' : await safeEnvGet($, options, 'BNDRY_OUTPUT_CAP_CONFIG');
      const explicitRaw = options.configPath || envReadCfg || envOutCfg;
      const cfgPath = explicitRaw
        ? (isAbsPath(explicitRaw) ? explicitRaw : joinPosix(cwd, explicitRaw))
        : joinPosix(cwd, '.bndry', 'output-cap.json');
      const cfgRead = await readTextViaApi($, cfgPath);
      if (cfgRead.status === 'absent') {
        if (explicitRaw) {
          return { decision: 'deny', reason: `output-cap read-cap ERROR: config unreadable at ${cfgPath} (ENOENT).` };
        }
        return base;
      }
      if (cfgRead.status === 'error') {
        return { decision: 'deny', reason: `output-cap read-cap ERROR: config unreadable (${cfgRead.message}).` };
      }
      const parsed = parseReadCapConfig(cfgRead.text);
      if (!parsed.ok) {
        return { decision: 'deny', reason: `output-cap read-cap ERROR: ${parsed.message}.` };
      }
      const config = parsed.config;
      if (config.mode === 'off') return base;
      if (config.scope === 'subagents' && !isSubagentPayload(event)) return base;

      const args = event?.args ?? event?.input;
      if (!isPlainObject(args) || typeof args.file_path !== 'string' || !args.file_path.trim()) {
        return { decision: 'deny', reason: 'output-cap read-cap ERROR: missing file_path (fail-closed).' };
      }
      const { target, stRes } = await resolveAndStatReadTarget($, cwd, args.file_path);
      if (stRes.status === 'absent') return base;
      if (stRes.status === 'error') {
        return { decision: 'deny', reason: `output-cap read-cap ERROR: stat failed (${stRes.message}).` };
      }
      const isRegularFile = typeof stRes.stat.isFile === 'function'
        ? stRes.stat.isFile()
        : stRes.stat.kind === 'file';
      if (!isRegularFile) return base;

      const sizeBytes = Number(stRes.stat.size ?? 0);
      const sessionId = String(event?.session_id ?? event?.sessionId ?? event?.agent_id ?? event?.agentId ?? 'default-session');
      const realTarget = stRes.stat.realPath || target;
      const verdict = evaluateReadDecision({
        filePath: target,
        realFilePath: realTarget,
        sizeBytes,
        lineCountVal: null,
        limit: args.limit,
        offset: args.offset,
        config,
        sessionId,
      });

      const ledgerPath = config.ledgerPath === null
        ? null
        : (config.ledgerPath
          ? (isAbsPath(config.ledgerPath) ? config.ledgerPath : joinPosix(cwd, config.ledgerPath))
          : joinPosix(cwd, '.bndry', 'read-cap.jsonl'));
      if (verdict.reason !== 'under_cap' && verdict.reason !== 'exempt_ext' && verdict.reason !== 'bounded_read') {
        await appendLedgerViaApi($, ledgerPath, {
          ts: new Date(Number(getClock())).toISOString(),
          session_id: sessionId,
          mode: config.mode,
          arm: verdict.arm,
          bytes: sizeBytes,
          max_bytes: config.maxBytes,
          applied_ceiling: verdict.appliedCeiling,
          decision: verdict.decision,
          file: baseOf(realTarget),
          reason: verdict.reason,
          ...(config.extRejected.length ? { rejected_config_entries: config.extRejected } : {}),
        });
      }

      if (verdict.decision === 'deny') {
        return { decision: 'deny', reason: verdict.message };
      }
      return base;
    } catch (err) {
      return { decision: 'deny', reason: `output-cap read-cap ERROR: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}.` };
    }
  });

  on('tool.call', { tool: ['Bash', 'PowerShell'] }, async ($, event, next) => {
    const answered = await next(event);
    const inlineFailClosed = (errorCode, errorDetail) => {
      const text = answered.result;
      const bytes = UTF8_ENCODER.encode(text);
      return {
        ...answered,
        result: formatInlineFallback(text, {
          bytesLength: bytes.length,
          hash: sha256Hex(bytes),
          errorCode,
          errorDetail,
        }),
      };
    };
    let activeArchiveFile = '';
    let activeViewFile = '';
    try {
      if (!isPlainObject(answered) || typeof answered.result !== 'string') return answered;
      const cwd = await safeCwd($, event);
      if (!cwd) return inlineFailClosed('missing-cwd', 'missing cwd (fail-closed)');
      const envOutCfg = await safeEnvGet($, options, 'BNDRY_OUTPUT_CAP_CONFIG');
      const explicitRaw = options.configPath || envOutCfg;
      const cfgPath = explicitRaw
        ? (isAbsPath(explicitRaw) ? explicitRaw : joinPosix(cwd, explicitRaw))
        : joinPosix(cwd, '.bndry', 'output-cap.json');
      const cfgRead = await readTextViaApi($, cfgPath);
      if (cfgRead.status === 'absent' && !explicitRaw) return answered;
      if (cfgRead.status === 'absent') {
        return inlineFailClosed('config-unreadable', `config unreadable at ${cfgPath} (ENOENT)`);
      }
      if (cfgRead.status !== 'ok') {
        return inlineFailClosed('config-unreadable', cfgRead.message || 'config unreadable');
      }
      const parsed = parseOutputCapConfig(cfgRead.text);
      if (!parsed.ok) {
        return inlineFailClosed(parsed.code || 'config-malformed', parsed.message || 'malformed config');
      }
      const config = parsed.config;
      if (config.mode === 'off') return answered;
      if (config.scope === 'subagents' && !isSubagentPayload(event)) return answered;

      const text = answered.result;
      const sessionId = String(event?.session_id ?? event?.sessionId ?? event?.agent_id ?? event?.agentId ?? 'default-session');
      const arm = config.mode === 'ab' ? assignArm(sessionId, config.ratioB) : null;
      const ledgerPath = config.ledgerPath === null
        ? null
        : (config.ledgerPath
          ? (isAbsPath(config.ledgerPath) ? config.ledgerPath : joinPosix(cwd, config.ledgerPath))
          : joinPosix(cwd, '.bndry', 'output-cap.jsonl'));

      const shouldCap = text.length > config.maxChars && (config.mode === 'on' || arm === 'B');
      if (!shouldCap) {
        await appendLedgerViaApi($, ledgerPath, {
          ts: new Date(Number(getClock())).toISOString(),
          session_id: sessionId,
          mode: config.mode,
          arm,
          chars: text.length,
          capped: false,
          omitted: 0,
          max_chars: config.maxChars,
        });
        return answered;
      }

      const bytes = UTF8_ENCODER.encode(text);
      const expectedHash = sha256Hex(bytes);
      const envArchiveDir = await safeEnvGet($, options, 'BNDRY_OUTPUT_CAP_ARCHIVE_DIR');
      const archiveDirRaw = envArchiveDir || config.archiveDir || '';
      const archiveRoot = archiveDirRaw
        ? (isAbsPath(archiveDirRaw) ? archiveDirRaw : joinPosix(cwd, archiveDirRaw))
        : joinPosix(cwd, '.bndry', 'output-cap-archives');
      const stamp = new Date(Number(getClock())).toISOString().replace(/:/g, '-');
      const sessionDir = joinPosix(archiveRoot, sessionDirectory(sessionId));

      let archiveFile = joinPosix(sessionDir, `${stamp}-${expectedHash.slice(0, 8)}.txt`);
      for (let slot = 0; slot < 16; slot += 1) {
        const suffix = slot ? `.${slot}` : '';
        const candidate = joinPosix(sessionDir, `${stamp}${suffix}-${expectedHash.slice(0, 8)}.txt`);
        const exists = await statViaApi($, candidate);
        if (exists.status === 'absent') {
          archiveFile = candidate;
          break;
        }
        if (exists.status !== 'ok') break;
      }
      activeArchiveFile = archiveFile;

      const failArchive = async (errorCode, errorDetail) => {
        if (activeViewFile) await removeViaApi($, activeViewFile);
        await removeViaApi($, archiveFile);
        await appendLedgerViaApi($, ledgerPath, {
          ts: new Date(Number(getClock())).toISOString(),
          session_id: sessionId,
          mode: config.mode,
          arm,
          chars: text.length,
          capped: false,
          omitted: 0,
          max_chars: config.maxChars,
          error: errorCode,
        });
        return {
          ...answered,
          result: formatInlineFallback(text, {
            bytesLength: bytes.length,
            hash: expectedHash,
            errorCode,
            errorDetail,
          }),
        };
      };

      const writeRes = await $.fs.write(archiveFile, text);
      if (writeRes && typeof writeRes === 'object' && (writeRes.deny !== undefined || writeRes.error !== undefined || writeRes.isError === true)) {
        return await failArchive('archive-write-failed', String(writeRes.deny ?? writeRes.error ?? 'write failed'));
      }

      const verifyRead = await readTextViaApi($, archiveFile);
      if (verifyRead.status !== 'ok') {
        return await failArchive('archive-verify-read', verifyRead.message || 'readback failed');
      }
      const verifyBytes = UTF8_ENCODER.encode(verifyRead.text);
      if (verifyBytes.length !== bytes.length) {
        return await failArchive('archive-verify-size', `expected ${bytes.length} B, got ${verifyBytes.length} B`);
      }
      const verifyHash = sha256Hex(verifyBytes);
      if (verifyHash !== expectedHash) {
        return await failArchive('archive-verify-hash', `expected ${expectedHash}, got ${verifyHash}`);
      }

      let viewFile = null;
      let viewLines = 0;
      const wrapped = wrapLongLines(bytes);
      if (wrapped) {
        viewFile = `${archiveFile}.wrapped.txt`;
        activeViewFile = viewFile;
        const wrappedText = UTF8_DECODER.decode(wrapped);
        const expectedViewHash = sha256Hex(wrapped);
        const viewWrite = await $.fs.write(viewFile, wrappedText);
        if (viewWrite && typeof viewWrite === 'object' && (viewWrite.deny !== undefined || viewWrite.error !== undefined || viewWrite.isError === true)) {
          return await failArchive('archive-write-failed', String(viewWrite.deny ?? viewWrite.error ?? 'wrapped view write failed'));
        }
        const viewRead = await readTextViaApi($, viewFile);
        if (viewRead.status !== 'ok') {
          return await failArchive('archive-verify-read', viewRead.message || 'wrapped view readback failed');
        }
        const viewReadBytes = UTF8_ENCODER.encode(viewRead.text);
        if (viewReadBytes.length !== wrapped.length) {
          return await failArchive('archive-verify-size', `wrapped view expected ${wrapped.length} B, got ${viewReadBytes.length} B`);
        }
        const actualViewHash = sha256Hex(viewReadBytes);
        if (actualViewHash !== expectedViewHash) {
          return await failArchive('archive-verify-hash', `wrapped view expected ${expectedViewHash}, got ${actualViewHash}`);
        }
        viewLines = byteLineCount(wrapped);
      }

      const formatted = formatCappedOutput(
        text,
        config.maxChars,
        { file: archiveFile, bytes: bytes.length, hash: expectedHash, view: viewFile, viewLines },
        { readLineCap: config.readLineCap },
      );
      await appendLedgerViaApi($, ledgerPath, {
        ts: new Date(Number(getClock())).toISOString(),
        session_id: sessionId,
        mode: config.mode,
        arm,
        chars: text.length,
        capped: true,
        omitted: formatted.omitted,
        max_chars: config.maxChars,
      });
      return { ...answered, result: formatted.text };
    } catch (err) {
      if (activeViewFile) await removeViaApi($, activeViewFile);
      if (activeArchiveFile) await removeViaApi($, activeArchiveFile);
      if (!isPlainObject(answered) || typeof answered.result !== 'string') return answered;
      const detail = String(err?.message ?? err).replace(/[\r\n]+/g, ' ').trim();
      return inlineFailClosed('internal-error', detail || 'unexpected error');
    }
  });
}
