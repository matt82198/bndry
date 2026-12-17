// Portable Claude Code plugin module for @bndry.dev/file-leases.
// 100% pure JS (zero node:* imports) to satisfy Claude Code's sandboxed hooks
// module loader while enforcing fail-closed Edit/Write lease checks via $.fs.

import { canonicalClaimPath, DEFAULT_CASE_POLICY, leaseKeyForPath, VALID_CASE_POLICIES } from '../lib/paths.mjs';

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

export { canonicalClaimPath, DEFAULT_CASE_POLICY, leaseKeyForPath, VALID_CASE_POLICIES };

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isAbsoluteAnyPlatform(p) {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

function joinPosix(base, rel) {
  const b = String(base).replace(/\\/g, '/').replace(/\/+$/, '');
  const r = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  return b ? `${b}/${r}` : r;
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

async function safeStat($, p) {
  try {
    const raw = await $.fs.stat(p);
    return unwrapEnvelope(raw);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return { ok: true, missing: true, value: undefined };
    }
    return { ok: false, missing: false, error: err?.message ?? String(err) };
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
    if (!isPlainObj(res)) return res;
    const desc = typeof res.description === 'string' ? res.description : '';
    if (desc.includes('File leases:')) return res;
    return { ...res, description: desc ? `${desc}\n\n${FILE_LEASES_HINT}` : FILE_LEASES_HINT };
  });

  on('tool.check', { tool: GUARDED_TOOLS }, async ($, event, next) => {
    try {
      const toolName = event?.tool ?? event?.tool_name ?? '';
      if (!GUARDED_TOOLS.includes(toolName)) {
        return typeof next === 'function' ? await next(event) : { decision: 'allow' };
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
      const storeDir = options.storeDir ?? (cwd ? joinPosix(cwd, '.bndry/leases') : '.bndry/leases');

      const rootStat = await safeStat($, storeDir);
      if (!rootStat.ok) {
        return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${rootStat.error}` };
      }
      if (!rootStat.missing) {
        if (!isDirStat(rootStat.value)) {
          return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${storeDir} is not a directory` };
        }
        const leasesDir = joinPosix(storeDir, 'leases');
        const leasesStat = await safeStat($, leasesDir);
        if (!leasesStat.ok) {
          return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${leasesStat.error}` };
        }
        if (!leasesStat.missing) {
          if (!isDirStat(leasesStat.value)) {
            return { decision: 'deny', reason: `File lease store unreadable (fail-closed): ${leasesDir} is not a directory` };
          }
          const repoRoot = options.repoRoot ?? null;
          const candidates = new Set([
            canonicalClaimPath(rawPath, { cwd: cwd || null, repoRoot }),
          ]);
          if (cwd && !repoRoot) {
            const rel = canonicalClaimPath(rawPath, { cwd, repoRoot: cwd });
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
            const leaseFile = joinPosix(leasesDir, `${leaseKeyForPath(canon)}.lease.json`);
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

      return typeof next === 'function' ? await next(event) : { decision: 'allow' };
    } catch (err) {
      return {
        decision: 'deny',
        reason: `File lease guard failed (fail-closed): ${err?.message ?? String(err)}`,
      };
    }
  });
}
