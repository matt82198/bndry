// Portable Claude Code plugin module for @bndry.dev/file-leases.
// 100% pure JS (zero node:* imports) to satisfy Claude Code's sandboxed hooks
// module loader while enforcing fail-closed Edit/Write lease checks via $.fs.

// Host-independent path canonicalization and SHA-256 key derivation.
// 100% pure JS (zero node:* imports) so both Node CLI/hooks and Claude Code's
// sandboxed plugin module runtime share the exact same canonicalization & keys.

export const VALID_CASE_POLICIES = Object.freeze(['insensitive', 'sensitive', 'platform']);
export const DEFAULT_CASE_POLICY = 'insensitive';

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

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function encodeUtf8(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str);
  }
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i += 1;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure-JS FIPS 180-4 SHA-256 returning lowercase 64-char hex.
 *
 * @param {string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  const msg = encodeUtf8(String(input));
  const bitLenHi = Math.floor((msg.length * 8) / 0x100000000);
  const bitLenLo = (msg.length * 8) >>> 0;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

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
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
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
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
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
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

function validateCasePolicy(casePolicy) {
  if (!VALID_CASE_POLICIES.includes(casePolicy)) {
    throw new RangeError(
      `Invalid casePolicy ${JSON.stringify(casePolicy)}. Expected one of: ${VALID_CASE_POLICIES.join(', ')}.`,
    );
  }
}

function applyCasePolicy(value, casePolicy, repoRoot) {
  if (casePolicy === 'insensitive') return value.toLowerCase();
  if (casePolicy === 'platform') {
    const basis = repoRoot && !isAbsoluteAnyPlatform(value) ? normalizePosixSlashes(repoRoot) : value;
    const isWin = /^[A-Za-z]:\//.test(basis) || basis.startsWith('//');
    return isWin ? value.toLowerCase() : value;
  }
  return value;
}

function normalizeWindowsPrefix(raw) {
  return String(raw).replace(/\\/g, '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
}

function normalizePosixSlashes(raw) {
  let prefix = '';
  let rest = normalizeWindowsPrefix(raw);

  const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(rest);
  if (unc) {
    prefix = `//${unc[1]}/${unc[2]}/`;
    rest = rest.slice(unc[0].length);
  } else if (/^[A-Za-z]:\//.test(rest)) {
    prefix = rest.slice(0, 3);
    rest = rest.slice(3);
  } else if (rest.startsWith('/')) {
    prefix = '/';
    rest = rest.slice(1);
  }

  const stack = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!prefix) {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }

  let norm = prefix + stack.join('/');
  if (!norm) norm = '.';
  while (norm.length > 1 && norm.endsWith('/') && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.slice(0, -1);
  }
  return norm.normalize('NFC');
}

function isAbsoluteAnyPlatform(p) {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p);
}

function joinWithBase(base, rel) {
  const b = String(base).replace(/\\/g, '/').replace(/\/+$/, '');
  const r = String(rel).replace(/\\/g, '/');
  return base ? `${b}/${r}` : r;
}

// Both the sync CLI and async sandbox select the first existing Git marker.
// A custom store without an explicit root retains absolute path keys.
export function* leaseLocations(cwd, storeDir, repoRoot) {
  const resolve = (p) => p && !isAbsoluteAnyPlatform(p) ? joinWithBase(cwd, p) : p;
  if (repoRoot || storeDir) {
    const root = resolve(repoRoot);
    yield { repoRoot: root, storeDir: resolve(storeDir) || joinWithBase(root, '.bndry/leases') };
    return;
  }
  if (cwd && isAbsoluteAnyPlatform(cwd)) {
    let dir = normalizePosixSlashes(cwd);
    while (true) {
      yield { marker: joinWithBase(dir, '.git'), repoRoot: dir, storeDir: joinWithBase(dir, '.bndry/leases') };
      const parent = normalizePosixSlashes(joinWithBase(dir, '..'));
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error('No Git root found. Set BNDRY_LEASE_DIR or BNDRY_REPO_ROOT to a shared location.');
}

/**
 * Canonicalize a file path so Windows and POSIX spellings (e.g. `C:\Repo\A.ts`
 * and `c:/repo/a.ts`) map to a single host-independent lease key.
 *
 * @param {string} inputPath
 * @param {{ repoRoot?: string | null, cwd?: string | null, casePolicy?: 'insensitive' | 'sensitive' | 'platform' }} [options]
 * @returns {string}
 */
export function canonicalClaimPath(inputPath, options = {}) {
  const { repoRoot = null, cwd = null, casePolicy = DEFAULT_CASE_POLICY } = options;
  validateCasePolicy(casePolicy);

  if (inputPath === null || inputPath === undefined || String(inputPath).length === 0) {
    return '.';
  }

  const rawInput = String(inputPath);
  const resolvedInput = cwd && !isAbsoluteAnyPlatform(rawInput) ? joinWithBase(cwd, rawInput) : rawInput;
  let candidate = applyCasePolicy(normalizePosixSlashes(resolvedInput), casePolicy, repoRoot);

  if (repoRoot) {
    const rawRoot = String(repoRoot);
    const resolvedRoot = cwd && !isAbsoluteAnyPlatform(rawRoot) ? joinWithBase(cwd, rawRoot) : rawRoot;
    const normRoot = applyCasePolicy(normalizePosixSlashes(resolvedRoot), casePolicy);
    if (normRoot && normRoot !== '.') {
      const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
      if (candidate === normRoot) {
        return '.';
      }
      if (candidate.startsWith(prefix) && !(prefix === '/' && candidate.startsWith('//'))) {
        candidate = candidate.slice(prefix.length);
      }
    }
  }

  return normalizePosixSlashes(candidate);
}

/**
 * Deterministic SHA-256 hex filename key for a canonical lease path.
 *
 * @param {string} canonicalPath
 * @returns {string}
 */
export function leaseKeyForPath(canonicalPath) {
  return sha256Hex(canonicalPath);
}

export const CAPABILITIES = Object.freeze([
  'file-leases',
  'atomic-fs-claim-log',
  'path-canonicalization',
  'pre-tool-use-guard',
  'fail-closed-boundaries',
]);

export const GUARDED_TOOLS = Object.freeze(['Edit', 'Write']);
export const DEFAULT_TTL_SECONDS = 300;

export const FILE_LEASES_HINT =
  'File leases: before editing shared files in parallel sessions, claim them with `bndry-lease claim <path> --owner <session-id> --ttl 300`, extend with `bndry-lease renew`, and free them with `bndry-lease release`. Edits or writes to paths leased by another session are blocked fail-closed.';

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function unwrapEnvelope(raw) {
  if (raw === undefined) return { ok: true, missing: true, value: undefined };
  if (isPlainObj(raw) && raw.deny !== undefined) return { ok: false, missing: false, error: String(raw.deny) };
  if (isPlainObj(raw) && (raw.error !== undefined || raw.isError === true)) {
    return { ok: false, missing: false, error: String(raw.error ?? 'capability error') };
  }
  if (isPlainObj(raw) && 'value' in raw) {
    if (raw.value === undefined) return { ok: true, missing: true, value: undefined };
    return { ok: true, missing: false, value: raw.value };
  }
  return { ok: true, missing: false, value: raw };
}

async function safeStat($, p, options) {
  try {
    const raw = await $.fs.stat(p, options);
    return unwrapEnvelope(raw);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return { ok: true, missing: true, value: undefined };
    }
    return { ok: false, missing: false, error: err?.message ?? String(err) };
  }
}

// A file kind alone cannot identify a symlink's target.
async function pluginRealPath($, input) {
  if (!input) return input;
  if (!isAbsoluteAnyPlatform(input)) throw new Error('Cannot determine realPath without an absolute path');
  // Preserve ".." until the host has resolved any symlinks before it.
  let current = normalizeWindowsPrefix(input);
  const tail = [];
  while (current) {
    const stat = await safeStat($, current, { resolve: true });
    if (!stat.ok) throw new Error(stat.error);
    if (!stat.missing) {
      const real = stat.value?.realPath;
      if (typeof real !== 'string' || !isAbsoluteAnyPlatform(real)) {
        throw new Error('Host did not supply an absolute realPath');
      }
      const up = tail.lastIndexOf('..');
      if (up >= 0) {
        const prefix = normalizePosixSlashes(joinWithBase(real, tail.splice(up).reverse().join('/')));
        current = tail.length ? joinWithBase(prefix, tail.reverse().join('/')) : prefix;
        tail.length = 0;
        continue;
      }
      return tail.length ? joinWithBase(real, tail.reverse().join('/')) : real;
    }
    const split = current.lastIndexOf('/');
    if (split < 0 || current === '/' || /^[A-Za-z]:\/$/.test(current) || /^\/\/[^/]+\/[^/]+$/.test(current)) break;
    tail.push(current.slice(split + 1));
    const atRoot = split === 0 || /^[A-Za-z]:\/[^/]*$/.test(current);
    current = current.slice(0, atRoot ? split + 1 : split);
  }
  throw new Error('Cannot determine realPath for lease check');
}

async function pluginLocation($, options, cwd) {
  async function env(name) {
    if (options.env) return options.env[name];
    let raw;
    try {
      raw = name === 'BNDRY_LEASE_DIR'
        ? $.env.get('BNDRY_LEASE_DIR')
        : $.env.get('BNDRY_REPO_ROOT');
    } catch (err) {
      // Only fall back for a missing capability. A failing getter must deny the write.
      if (!(err instanceof TypeError) || ![
        "Cannot read properties of undefined (reading 'get')",
        "Cannot read properties of null (reading 'get')",
        '$.env.get is not a function',
      ].includes(err.message)) throw err;
      return typeof process !== 'undefined' ? process.env?.[name] : undefined;
    }
    const result = unwrapEnvelope(await raw);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  const storeDir = options.storeDir ?? await env('BNDRY_LEASE_DIR');
  const repoRoot = options.repoRoot ?? await env('BNDRY_REPO_ROOT');
  for (const location of leaseLocations(cwd, storeDir, repoRoot)) {
    if (!location.marker) return location;
    const marker = await safeStat($, location.marker);
    if (!marker.ok) throw new Error(marker.error);
    if (!marker.missing) return location;
  }
}

async function safeRead($, p) {
  try {
    const raw = await $.fs.read(p);
    return unwrapEnvelope(raw);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return { ok: true, missing: true, value: undefined };
    }
    return { ok: false, missing: false, error: err?.message ?? String(err) };
  }
}

function isDirStat(val) {
  if (!isPlainObj(val)) return false;
  if (val.kind === 'dir' || val.kind === 'directory') return true;
  if (typeof val.isDirectory === 'function') return Boolean(val.isDirectory());
  return false;
}

function parseLeaseJson(text, filePath) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error(`Corrupt (empty) lease record at ${filePath}`);
  }
  const obj = JSON.parse(text);
  if (
    !isPlainObj(obj) ||
    typeof obj.leaseId !== 'string' ||
    !obj.leaseId ||
    typeof obj.owner !== 'string' ||
    !obj.owner ||
    typeof obj.expiresAtMs !== 'number' ||
    !Number.isFinite(obj.expiresAtMs)
  ) {
    throw new Error(`Corrupt lease record at ${filePath}`);
  }
  return {
    leaseId: obj.leaseId,
    owner: obj.owner,
    expiresAtMs: obj.expiresAtMs,
    expiresAt: new Date(obj.expiresAtMs).toISOString(),
  };
}

export function register(on, options = {}) {
  const state = { cwd: '', sessionId: '' };
  const getClock = typeof options.clock === 'function' ? options.clock : () => Date.now();

  on('session.start', async (_$, event, next) => {
    const res = typeof next === 'function' ? await next(event) : event;
    if (res && typeof res.cwd === 'string' && res.cwd.length > 0) state.cwd = res.cwd;
    if (event && typeof event.cwd === 'string' && event.cwd.length > 0) state.cwd = event.cwd;
    const sid = event?.session_id ?? event?.sessionId ?? res?.session_id ?? res?.sessionId;
    if (typeof sid === 'string' && sid.length > 0) state.sessionId = sid;
    return res;
  });

  on('tool.describe', { tool: GUARDED_TOOLS }, async (_$, event, next) => {
    const res = typeof next === 'function' ? await next(event) : event;
    if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core') return res;
    if (!isPlainObj(res) || typeof res.description !== 'string') return res;
    const desc = res.description;
    if (desc.includes('File leases:')) return res;
    return { ...res, description: desc ? `${desc}\n\n${FILE_LEASES_HINT}` : FILE_LEASES_HINT };
  });

  on('tool.check', { tool: GUARDED_TOOLS }, async ($, event, next) => {
    try {
      const toolName = event?.tool ?? event?.tool_name ?? '';
      if (!GUARDED_TOOLS.includes(toolName)) {
        return typeof next === 'function' ? await next(event) : undefined;
      }

      const args = event?.args ?? event?.tool_input ?? {};
      const rawPath = args?.file_path ?? args?.path;
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        return { decision: 'deny', reason: `${toolName} blocked: missing target file_path (fail-closed).` };
      }

      let cwd = typeof event?.cwd === 'string' && event.cwd.length > 0 ? event.cwd : state.cwd;
      if (!cwd) {
        try {
          const cwdEnv = unwrapEnvelope(await $.session.cwd());
          if (cwdEnv.ok && typeof cwdEnv.value === 'string') cwd = cwdEnv.value;
        } catch {}
      }
      const sessionId = String(event?.session_id ?? event?.sessionId ?? event?.agentId ?? state.sessionId ?? '').trim();
      const { storeDir, repoRoot } = await pluginLocation($, options, cwd);

      const rootStat = await safeStat($, storeDir);
      if (!rootStat.ok) {
        return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${rootStat.error}` };
      }
      if (!rootStat.missing) {
        if (!isDirStat(rootStat.value)) {
          return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${storeDir} is not a directory` };
        }
        const leasesDir = joinWithBase(storeDir, 'leases');
        const leasesStat = await safeStat($, leasesDir);
        if (!leasesStat.ok) {
          return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${leasesStat.error}` };
        }
        if (!leasesStat.missing) {
          if (!isDirStat(leasesStat.value)) {
            return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${leasesDir} is not a directory` };
          }
          const target = cwd && !isAbsoluteAnyPlatform(rawPath) ? joinWithBase(cwd, rawPath) : rawPath;
          const realPath = await pluginRealPath($, target);
          const realRoot = await pluginRealPath($, repoRoot);
          const candidates = new Set([canonicalClaimPath(realPath, { repoRoot: realRoot })]);
          if (cwd && !repoRoot) {
            const rel = canonicalClaimPath(realPath, { repoRoot: await pluginRealPath($, cwd) });
            if (rel && rel !== '.') candidates.add(rel);
          }

          const nowMs = Number(getClock());
          if (!Number.isFinite(nowMs)) {
            return {
              decision: 'deny',
              reason: `File lease guard clock returned non-finite value (fail-closed): ${nowMs}`,
            };
          }
          for (const canon of candidates) {
            const leaseFile = joinWithBase(leasesDir, `${leaseKeyForPath(canon)}.lease.json`);
            const st = await safeStat($, leaseFile);
            if (!st.ok) {
              return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${st.error}` };
            }
            if (st.missing) continue;
            const rd = await safeRead($, leaseFile);
            if (!rd.ok || rd.missing) {
              return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${rd.error ?? 'missing lease content'}` };
            }
            const text = typeof rd.value === 'string' ? rd.value : rd.value?.text ?? rd.value?.content;
            const lease = parseLeaseJson(text, leaseFile);
            if (lease.expiresAtMs > nowMs && lease.owner !== sessionId) {
              const ownerArg = sessionId || '<session-id>';
              const claimCmd = `bndry-lease claim "${rawPath}" --owner "${ownerArg}" --ttl ${DEFAULT_TTL_SECONDS}`;
              return {
                decision: 'deny',
                reason: `${toolName} blocked: ${rawPath} is leased by ${lease.owner} until ${lease.expiresAt}. Claim after release or expiry: ${claimCmd}`,
              };
            }
          }
        }
      }

      return typeof next === 'function' ? await next(event) : undefined;
    } catch (err) {
      return {
        decision: 'deny',
        reason: `File lease guard failed (fail-closed): ${err?.message ?? String(err)}`,
      };
    }
  });
}
