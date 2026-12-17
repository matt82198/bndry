// Atomic filesystem claim log backend for @bndry.dev/file-leases (v0.1.0).
// Zero runtime dependencies, injectable clock, fail-closed on unreadable/corrupt state.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalClaimPath, DEFAULT_CASE_POLICY, leaseKeyForPath, leaseLocations } from './paths.mjs';

export const RECORD_VERSION = 1;
export const DEFAULT_TTL_SECONDS = 300;
export const KIND_CLAIM_REQUESTED = 'claim_requested';
export const KIND_CLAIM_RELEASED = 'claim_released';
export const KIND_HEARTBEAT = 'heartbeat';

const RETRY_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const STALE_LOCK_MS = 30_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function sleepMsSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(RETRY_WAIT_BUF, 0, 0, ms);
}

function sanitizeForFilename(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9]/g, '_') || 'anon';
}

function formatIso(epochMs) {
  return new Date(epochMs).toISOString();
}

function isAbsoluteAnyPlatform(p) {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p);
}

function isNativeAbsolutePath(p) {
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('//');
  }
  return p.startsWith('/') && !p.startsWith('//');
}

function joinWithBase(base, rel) {
  const b = String(base).replace(/\\/g, '/').replace(/\/+$/, '');
  const r = String(rel).replace(/\\/g, '/');
  return base ? `${b}/${r}` : r;
}

export function resolveLeaseLocation(cwd, options, env) {
  const storeDir = options.storeDir ?? env.BNDRY_LEASE_DIR;
  const repoRoot = options.repoRoot ?? env.BNDRY_REPO_ROOT;
  for (const location of leaseLocations(cwd, storeDir, repoRoot)) {
    if (!location.marker) return location;
    try {
      if (fs.statSync(location.marker, { throwIfNoEntry: false })) return location;
    } catch (err) {
      throw new LeaseStoreError(`Cannot inspect ${location.marker}: ${err.message}`, err);
    }
  }
}

function resolveRealPathBestEffort(inputPath) {
  if (typeof inputPath !== 'string' || inputPath.length === 0 || !isNativeAbsolutePath(inputPath)) {
    return inputPath;
  }
  const tail = [];
  let cur = inputPath;
  for (let i = 0; i < 128; i += 1) {
    try {
      // The JS realpath implementation folds ".." before following symlinks.
      // Let the OS resolve the existing prefix in filesystem traversal order.
      const real = fs.realpathSync.native(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) {
        return inputPath;
      }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return inputPath;
}

export class ClaimConflict extends Error {
  constructor({ holder, expiresAtMs, leaseId, conflictingPaths }) {
    const expiresAt = formatIso(expiresAtMs);
    const pathList = conflictingPaths.join(', ');
    super(`Lease conflict on ${pathList}: held by ${holder} until ${expiresAt}`);
    this.name = 'ClaimConflict';
    this.code = 'CLAIM_CONFLICT';
    this.holder = holder;
    this.expiresAtMs = expiresAtMs;
    this.expiresAt = expiresAt;
    this.leaseId = leaseId;
    this.conflictingPaths = conflictingPaths;
  }
}

export class LeaseOwnershipError extends Error {
  constructor({ holder, owner, leaseId, action }) {
    super(`Cannot ${action} lease ${leaseId}: held by ${holder}, requested by ${owner}`);
    this.name = 'LeaseOwnershipError';
    this.code = 'LEASE_OWNERSHIP';
    this.holder = holder;
    this.owner = owner;
    this.leaseId = leaseId;
  }
}

export class LeaseNotFoundError extends Error {
  constructor(target) {
    super(`Lease not found: ${target}`);
    this.name = 'LeaseNotFoundError';
    this.code = 'LEASE_NOT_FOUND';
    this.target = target;
  }
}

export class LeaseExpiredError extends Error {
  constructor({ leaseId, expiresAtMs }) {
    const expiresAt = formatIso(expiresAtMs);
    super(`Lease ${leaseId} expired at ${expiresAt}`);
    this.name = 'LeaseExpiredError';
    this.code = 'LEASE_EXPIRED';
    this.leaseId = leaseId;
    this.expiresAtMs = expiresAtMs;
    this.expiresAt = expiresAt;
  }
}

export class LeaseStoreError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'LeaseStoreError';
    this.code = 'LEASE_STORE_UNREADABLE';
    if (cause !== undefined) this.cause = cause;
  }
}

function validateTtl(ttlSeconds) {
  const n = Number(ttlSeconds);
  if (!Number.isFinite(n) || n <= 0 || Math.round(n * 1000) < 1) {
    throw new RangeError(`ttlSeconds must be a positive finite number (>= 0.001s), got ${JSON.stringify(ttlSeconds)}`);
  }
  return n;
}

function computeExpiresAtMs(nowMs, validTtl) {
  const deltaMs = Math.round(validTtl * 1000);
  const expiresAtMs = nowMs + deltaMs;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs || Math.abs(expiresAtMs) > MAX_DATE_MS) {
    throw new RangeError(
      `ttlSeconds ${validTtl} produces invalid or out-of-range expiry timestamp (${expiresAtMs})`,
    );
  }
  formatIso(expiresAtMs);
  return expiresAtMs;
}

function finalizeAcquired(leaseFile, payload, expiresAtMs) {
  try {
    return { ...payload, expiresAt: formatIso(expiresAtMs) };
  } catch (err) {
    try { fs.unlinkSync(leaseFile); } catch {}
    throw err;
  }
}

function validateOwner(owner) {
  if (typeof owner !== 'string' || owner.trim().length === 0) {
    throw new RangeError('owner must be a non-empty string');
  }
  return owner;
}

function validateLeaseRecord(obj, filePath) {
  if (
    !obj ||
    typeof obj !== 'object' ||
    typeof obj.leaseId !== 'string' ||
    obj.leaseId.length === 0 ||
    typeof obj.path !== 'string' ||
    obj.path.length === 0 ||
    typeof obj.owner !== 'string' ||
    obj.owner.length === 0 ||
    typeof obj.expiresAtMs !== 'number' ||
    !Number.isFinite(obj.expiresAtMs) ||
    typeof obj.createdAtMs !== 'number' ||
    !Number.isFinite(obj.createdAtMs)
  ) {
    throw new LeaseStoreError(`Corrupt lease record at ${filePath}`);
  }
  return {
    v: obj.v ?? RECORD_VERSION,
    leaseId: obj.leaseId,
    path: obj.path,
    owner: obj.owner,
    createdAtMs: obj.createdAtMs,
    updatedAtMs: typeof obj.updatedAtMs === 'number' ? obj.updatedAtMs : obj.createdAtMs,
    ttlSeconds: typeof obj.ttlSeconds === 'number' ? obj.ttlSeconds : (obj.expiresAtMs - obj.createdAtMs) / 1000,
    expiresAtMs: obj.expiresAtMs,
    expiresAt: formatIso(obj.expiresAtMs),
  };
}

function writeExclusiveJson(filePath, payload) {
  const data = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
  let fd;
  try {
    fd = fs.openSync(filePath, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw new LeaseStoreError(`Failed exclusive create for ${filePath}: ${err?.message ?? err}`, err);
  }
  try {
    fs.writeSync(fd, data, 0, data.length, 0);
    fs.fsyncSync(fd);
    return true;
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    fd = undefined;
    try { fs.unlinkSync(filePath); } catch {}
    throw new LeaseStoreError(`Failed writing lease file ${filePath}: ${err?.message ?? err}`, err);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function writeAtomicReplaceJson(filePath, payload) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  const data = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeSync(fd, data, 0, data.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw new LeaseStoreError(`Failed atomic update for ${filePath}: ${err?.message ?? err}`, err);
  }
}

function readLeaseFileSync(filePath, { retryTransient = true } = {}) {
  const maxAttempts = retryTransient ? 40 : 1;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      if (retryTransient && err && (err.code === 'EBUSY' || err.code === 'EPERM') && attempt + 1 < maxAttempts) {
        lastErr = err;
        sleepMsSync(3);
        continue;
      }
      throw new LeaseStoreError(`Unreadable lease file ${filePath}: ${err?.message ?? err}`, err);
    }

    if (raw.length === 0) {
      if (retryTransient && attempt + 1 < maxAttempts) {
        lastErr = new Error('empty lease file');
        sleepMsSync(3);
        continue;
      }
      throw new LeaseStoreError(`Corrupt (empty) lease file ${filePath}`);
    }

    try {
      const parsed = JSON.parse(raw);
      return validateLeaseRecord(parsed, filePath);
    } catch (err) {
      if (err instanceof LeaseStoreError) throw err;
      if (retryTransient && attempt + 1 < maxAttempts) {
        lastErr = err;
        sleepMsSync(3);
        continue;
      }
      throw new LeaseStoreError(`Corrupt lease JSON at ${filePath}: ${err?.message ?? err}`, err);
    }
  }
  throw new LeaseStoreError(`Unreadable lease file ${filePath}: ${lastErr?.message ?? 'timeout'}`, lastErr);
}

// Publish a nonempty directory atomically. Removing a specific owner's
// marker cannot remove a successor's marker, and rmdir cannot remove a
// nonempty successor even if a waiter pauses between these two calls.
function removeLock(lockPath, marker) {
  if (marker) {
    try { fs.rmdirSync(path.join(lockPath, marker)); } catch (err) {
      if (err.code !== 'ENOENT') return;
    }
  }
  try { fs.rmdirSync(lockPath); } catch {}
}

function reapAbandonedLock(lockPath) {
  try {
    const markers = fs.readdirSync(lockPath);
    if (!markers.length) return removeLock(lockPath);
    if (markers.length !== 1 || Date.now() - fs.statSync(lockPath).mtimeMs <= STALE_LOCK_MS) return;
    const [marker] = markers;
    const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(marker);
    if (!match) return;
    try {
      process.kill(Number(match[1]), 0); // Existence probe only.
    } catch (err) {
      if (err.code === 'ESRCH') removeLock(lockPath, marker);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw new LeaseStoreError(`Cannot inspect reclaim lock ${lockPath}: ${err.message}`, err);
  }
}

export class FsClaimStore {
  /**
   * @param {string} storeDir
   * @param {{ clock?: () => number, repoRoot?: string | null, casePolicy?: 'insensitive' | 'sensitive' | 'platform', defaultTtlSeconds?: number }} [options]
   */
  constructor(storeDir, options = {}) {
    if (typeof storeDir !== 'string' || storeDir.trim().length === 0) {
      throw new LeaseStoreError('storeDir must be a non-empty directory path');
    }
    this.storeDir = path.resolve(storeDir);
    this.leasesDir = path.join(this.storeDir, 'leases');
    this.locksDir = path.join(this.storeDir, 'locks');
    this.logDir = path.join(this.storeDir, 'log');
    this._clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    this.repoRoot = options.repoRoot ?? null;
    this.cwd = options.cwd ?? null;
    this.casePolicy = options.casePolicy ?? DEFAULT_CASE_POLICY;
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TTL_SECONDS;
  }

  nowMs() {
    const val = Number(this._clock());
    if (!Number.isFinite(val)) {
      throw new LeaseStoreError(`Injected clock returned non-finite value: ${val}`);
    }
    return val;
  }

  canon(filePath) {
    if (filePath === null || filePath === undefined || String(filePath).length === 0) {
      return canonicalClaimPath(filePath, {
        repoRoot: this.repoRoot,
        cwd: this.cwd,
        casePolicy: this.casePolicy,
      });
    }
    const rawInput = String(filePath);
    const resolvedInput = this.cwd && !isAbsoluteAnyPlatform(rawInput) ? joinWithBase(this.cwd, rawInput) : rawInput;
    const realInput = resolveRealPathBestEffort(resolvedInput);

    let realRepoRoot = this.repoRoot;
    if (realRepoRoot) {
      const rawRoot = String(realRepoRoot);
      const resolvedRoot = this.cwd && !isAbsoluteAnyPlatform(rawRoot) ? joinWithBase(this.cwd, rawRoot) : rawRoot;
      realRepoRoot = resolveRealPathBestEffort(resolvedRoot);
    }

    return canonicalClaimPath(realInput, {
      repoRoot: realRepoRoot,
      casePolicy: this.casePolicy,
    });
  }

  canonAll(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    const seen = new Set();
    const out = [];
    for (const p of list) {
      if (typeof p !== 'string' || p.trim().length === 0) continue;
      const c = this.canon(p);
      if (!seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    return out;
  }

  _leasePath(canonicalPath) {
    return path.join(this.leasesDir, `${leaseKeyForPath(canonicalPath)}.lease.json`);
  }

  _reclaimLockPath(canonicalPath) {
    return path.join(this.locksDir, `${leaseKeyForPath(canonicalPath)}.reclaim`);
  }

  /**
   * Verify store readability. Missing root directory (`ENOENT`) is allowed on
   * read paths (fresh store with zero leases); any non-directory or permission
   * error fails closed by throwing LeaseStoreError.
   */
  assertReadable() {
    let st;
    try {
      st = fs.statSync(this.storeDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw new LeaseStoreError(`Lease store unreadable at ${this.storeDir}: ${err?.message ?? err}`, err);
    }
    if (!st.isDirectory()) {
      throw new LeaseStoreError(`Lease store path is not a directory: ${this.storeDir}`);
    }
    try {
      fs.accessSync(this.storeDir, fs.constants.R_OK);
    } catch (err) {
      throw new LeaseStoreError(`Lease store not readable at ${this.storeDir}: ${err?.message ?? err}`, err);
    }

    let leasesStat;
    try {
      leasesStat = fs.statSync(this.leasesDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      throw new LeaseStoreError(`Leases directory unreadable at ${this.leasesDir}: ${err?.message ?? err}`, err);
    }
    if (!leasesStat.isDirectory()) {
      throw new LeaseStoreError(`Leases path is not a directory: ${this.leasesDir}`);
    }
    try {
      fs.readdirSync(this.leasesDir);
    } catch (err) {
      throw new LeaseStoreError(`Cannot list leases directory ${this.leasesDir}: ${err?.message ?? err}`, err);
    }
    return true;
  }

  _ensureDirs() {
    try {
      fs.mkdirSync(this.leasesDir, { recursive: true });
      fs.mkdirSync(this.locksDir, { recursive: true });
      fs.mkdirSync(this.logDir, { recursive: true });
    } catch (err) {
      throw new LeaseStoreError(`Cannot initialize lease store at ${this.storeDir}: ${err?.message ?? err}`, err);
    }
  }

  _appendLog(kind, { paths, owner, leaseId, ttlSeconds, nowMs, expiresAtMs }) {
    const recordUuid = randomUUID();
    const record = {
      v: RECORD_VERSION,
      kind,
      paths,
      owner,
      leaseId,
      epochMs: nowMs,
      ttlSeconds,
      expiresAtMs,
      uuid: recordUuid,
    };
    const finalName = `${String(nowMs).padStart(15, '0')}-${sanitizeForFilename(owner)}-${recordUuid}.json`;
    const finalPath = path.join(this.logDir, finalName);
    writeAtomicReplaceJson(finalPath, record);
    return record;
  }

  _withReclaimLock(canonicalPath, fn) {
    const lockPath = this._reclaimLockPath(canonicalPath);
    const marker = `${process.pid}-${randomUUID()}`;
    const pending = path.join(this.locksDir, marker);
    let acquired = false;
    try {
      fs.mkdirSync(pending);
      fs.mkdirSync(path.join(pending, marker));
      for (let attempt = 0; attempt < 80; attempt += 1) {
        try {
          fs.renameSync(pending, lockPath);
          acquired = true;
          break;
        } catch (err) {
          // Windows reports EPERM when the destination directory exists.
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
          reapAbandonedLock(lockPath);
          sleepMsSync(3);
        }
      }
    } catch (err) {
      throw new LeaseStoreError(`Failed acquiring reclaim lock ${lockPath}: ${err.message}`, err);
    } finally {
      if (!acquired) removeLock(pending, marker);
    }
    if (!acquired) return { contended: true };

    try {
      return fn();
    } finally {
      removeLock(lockPath, marker);
    }
  }

  _acquireSinglePath(canonicalPath, { owner, leaseId, ttlSeconds, nowMs, expiresAtMs }) {
    const leaseFile = this._leasePath(canonicalPath);
    const payload = {
      v: RECORD_VERSION,
      leaseId,
      path: canonicalPath,
      owner,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      ttlSeconds,
      expiresAtMs,
    };

    const maxRounds = 25;
    for (let round = 0; round < maxRounds; round += 1) {
      // Fast path: one atomic exclusive create (O_CREAT | O_EXCL).
      if (writeExclusiveJson(leaseFile, payload)) {
        return finalizeAcquired(leaseFile, payload, expiresAtMs);
      }

      // EEXIST: inspect existing lease record.
      const existing = readLeaseFileSync(leaseFile, { retryTransient: true });
      if (!existing) {
        // Released concurrently between EEXIST and read; retry exclusive create.
        continue;
      }

      if (existing.expiresAtMs > nowMs) {
        throw new ClaimConflict({
          holder: existing.owner,
          expiresAtMs: existing.expiresAtMs,
          leaseId: existing.leaseId,
          conflictingPaths: [canonicalPath],
        });
      }

      // Existing lease is expired: serialize steal under per-path reclaim lock.
      const result = this._withReclaimLock(canonicalPath, () => {
        const recheck = readLeaseFileSync(leaseFile, { retryTransient: true });
        if (!recheck) {
          if (writeExclusiveJson(leaseFile, payload)) {
            return { acquired: finalizeAcquired(leaseFile, payload, expiresAtMs) };
          }
          return { retry: true };
        }
        if (recheck.expiresAtMs > nowMs) {
          throw new ClaimConflict({
            holder: recheck.owner,
            expiresAtMs: recheck.expiresAtMs,
            leaseId: recheck.leaseId,
            conflictingPaths: [canonicalPath],
          });
        }
        try {
          fs.unlinkSync(leaseFile);
        } catch (err) {
          if (!err || err.code !== 'ENOENT') {
            throw new LeaseStoreError(`Failed removing expired lease ${leaseFile}: ${err?.message ?? err}`, err);
          }
        }
        if (writeExclusiveJson(leaseFile, payload)) {
          return { acquired: finalizeAcquired(leaseFile, payload, expiresAtMs) };
        }
        return { retry: true };
      });

      if (result && result.acquired) {
        return result.acquired;
      }
      // Another racer won the reclaim lock or slot; loop to observe new live holder or retry.
    }

    // Final check after contention rounds: surface live holder or fail closed.
    const finalExisting = readLeaseFileSync(leaseFile, { retryTransient: true });
    if (finalExisting && finalExisting.expiresAtMs > nowMs) {
      throw new ClaimConflict({
        holder: finalExisting.owner,
        expiresAtMs: finalExisting.expiresAtMs,
        leaseId: finalExisting.leaseId,
        conflictingPaths: [canonicalPath],
      });
    }
    throw new LeaseStoreError(`Could not acquire lease on ${canonicalPath} due to contention`);
  }

  /**
   * Atomically claim one or more paths. On any conflict, rolls back paths
   * acquired earlier in the same call before throwing ClaimConflict.
   */
  claim(paths, owner, ttlSeconds = this.defaultTtlSeconds) {
    const validOwner = validateOwner(owner);
    const validTtl = validateTtl(ttlSeconds);
    const canonical = this.canonAll(paths);
    if (canonical.length === 0) {
      throw new RangeError('claim() requires at least one non-empty path');
    }

    const nowMs = this.nowMs();
    const expiresAtMs = computeExpiresAtMs(nowMs, validTtl);

    this.assertReadable();
    this._ensureDirs();
    const leaseId = randomUUID();
    const sortedPaths = [...canonical].sort();
    const acquired = [];

    try {
      for (const p of sortedPaths) {
        const rec = this._acquireSinglePath(p, {
          owner: validOwner,
          leaseId,
          ttlSeconds: validTtl,
          nowMs,
          expiresAtMs,
        });
        acquired.push(rec);
      }
      this._appendLog(KIND_CLAIM_REQUESTED, {
        paths: canonical,
        owner: validOwner,
        leaseId,
        ttlSeconds: validTtl,
        nowMs,
        expiresAtMs,
      });
    } catch (err) {
      for (const rec of acquired) {
        try {
          const lp = this._leasePath(rec.path);
          const cur = readLeaseFileSync(lp, { retryTransient: false });
          if (cur && cur.leaseId === leaseId) {
            fs.unlinkSync(lp);
          }
        } catch {}
      }
      throw err;
    }

    return {
      leaseId,
      owner: validOwner,
      paths: canonical,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      ttlSeconds: validTtl,
      expiresAtMs,
      expiresAt: formatIso(expiresAtMs),
    };
  }

  _findLeasesForTarget(target) {
    if (typeof target !== 'string' || target.trim().length === 0) {
      throw new LeaseNotFoundError(String(target));
    }
    const exists = this.assertReadable();
    if (!exists || !fs.existsSync(this.leasesDir)) {
      throw new LeaseNotFoundError(target);
    }

    // 1. Check direct canonical path match first.
    const canonical = this.canon(target);
    const directFile = this._leasePath(canonical);
    const direct = readLeaseFileSync(directFile, { retryTransient: true });
    if (direct) return [direct];

    // 2. Otherwise search by leaseId across lease files.
    const matches = [];
    let names;
    try {
      names = fs.readdirSync(this.leasesDir);
    } catch (err) {
      throw new LeaseStoreError(`Cannot list leases directory ${this.leasesDir}: ${err?.message ?? err}`, err);
    }
    for (const name of names) {
      if (!name.endsWith('.lease.json')) continue;
      const rec = readLeaseFileSync(path.join(this.leasesDir, name), { retryTransient: true });
      if (rec && rec.leaseId === target) {
        matches.push(rec);
      }
    }
    if (matches.length === 0) {
      throw new LeaseNotFoundError(target);
    }
    return matches.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Extend a live lease owned by `owner`. Target may be a leaseId or a path.
   */
  renew(target, owner, ttlSeconds = this.defaultTtlSeconds) {
    const validOwner = validateOwner(owner);
    const validTtl = validateTtl(ttlSeconds);
    const nowMs = this.nowMs();
    const expiresAtMs = computeExpiresAtMs(nowMs, validTtl);
    const matches = this._findLeasesForTarget(target);

    for (const rec of matches) {
      if (rec.owner !== validOwner) {
        throw new LeaseOwnershipError({
          holder: rec.owner,
          owner: validOwner,
          leaseId: rec.leaseId,
          action: 'renew',
        });
      }
      if (rec.expiresAtMs <= nowMs) {
        throw new LeaseExpiredError({ leaseId: rec.leaseId, expiresAtMs: rec.expiresAtMs });
      }
    }

    const leaseId = matches[0].leaseId;
    const renewedPaths = [];

    for (const rec of matches) {
      const leaseFile = this._leasePath(rec.path);
      const lockRes = this._withReclaimLock(rec.path, () => {
        const cur = readLeaseFileSync(leaseFile, { retryTransient: true });
        if (!cur || cur.leaseId !== leaseId) {
          throw new LeaseNotFoundError(target);
        }
        if (cur.owner !== validOwner) {
          throw new LeaseOwnershipError({
            holder: cur.owner,
            owner: validOwner,
            leaseId: cur.leaseId,
            action: 'renew',
          });
        }
        if (cur.expiresAtMs <= nowMs) {
          throw new LeaseExpiredError({ leaseId: cur.leaseId, expiresAtMs: cur.expiresAtMs });
        }
        const updated = {
          v: RECORD_VERSION,
          leaseId: cur.leaseId,
          path: cur.path,
          owner: cur.owner,
          createdAtMs: cur.createdAtMs,
          updatedAtMs: nowMs,
          ttlSeconds: validTtl,
          expiresAtMs,
        };
        writeAtomicReplaceJson(leaseFile, updated);
        return updated;
      });
      if (lockRes && lockRes.contended) {
        throw new LeaseStoreError(`Could not acquire lock to renew ${rec.path}`);
      }
      renewedPaths.push(rec.path);
    }

    this._appendLog(KIND_HEARTBEAT, {
      paths: renewedPaths,
      owner: validOwner,
      leaseId,
      ttlSeconds: validTtl,
      nowMs,
      expiresAtMs,
    });

    return {
      leaseId,
      owner: validOwner,
      paths: renewedPaths,
      updatedAtMs: nowMs,
      ttlSeconds: validTtl,
      expiresAtMs,
      expiresAt: formatIso(expiresAtMs),
    };
  }

  /**
   * Release a lease owned by `owner`. Target may be a leaseId or a path.
   */
  release(target, owner) {
    const validOwner = validateOwner(owner);
    const nowMs = this.nowMs();
    const matches = this._findLeasesForTarget(target);

    for (const rec of matches) {
      if (rec.owner !== validOwner) {
        throw new LeaseOwnershipError({
          holder: rec.owner,
          owner: validOwner,
          leaseId: rec.leaseId,
          action: 'release',
        });
      }
    }

    const leaseId = matches[0].leaseId;
    const releasedPaths = [];
    for (const rec of matches) {
      const leaseFile = this._leasePath(rec.path);
      const lockRes = this._withReclaimLock(rec.path, () => {
        const cur = readLeaseFileSync(leaseFile, { retryTransient: true });
        if (!cur || cur.leaseId !== leaseId) {
          return false;
        }
        if (cur.owner !== validOwner) {
          throw new LeaseOwnershipError({
            holder: cur.owner,
            owner: validOwner,
            leaseId: cur.leaseId,
            action: 'release',
          });
        }
        try {
          fs.unlinkSync(leaseFile);
        } catch (err) {
          if (err?.code === 'ENOENT') return false;
          throw new LeaseStoreError(`Failed releasing lease ${leaseFile}: ${err?.message ?? err}`, err);
        }
        return true;
      });
      if (lockRes && lockRes.contended) {
        throw new LeaseStoreError(`Could not acquire lock to release ${rec.path}`);
      }
      if (lockRes === true) releasedPaths.push(rec.path);
    }

    if (releasedPaths.length) {
      this._appendLog(KIND_CLAIM_RELEASED, {
        paths: releasedPaths,
        owner: validOwner,
        leaseId,
        ttlSeconds: matches[0].ttlSeconds,
        nowMs,
        expiresAtMs: nowMs,
      });
    }

    return { leaseId, owner: validOwner, paths: releasedPaths, releasedAtMs: nowMs };
  }

  /**
   * Return the active lease record for a single path, or null if unleased/expired.
   * Throws LeaseStoreError if the store or lease file is unreadable/corrupt.
   */
  getLease(filePath) {
    const exists = this.assertReadable();
    if (!exists || !fs.existsSync(this.leasesDir)) return null;
    return this.getLeaseByCanonical(this.canon(filePath));
  }

  getLeaseByCanonical(canonicalPath) {
    const exists = this.assertReadable();
    if (!exists || !fs.existsSync(this.leasesDir)) return null;
    const rec = readLeaseFileSync(this._leasePath(canonicalPath), { retryTransient: true });
    if (!rec) return null;
    const nowMs = this.nowMs();
    if (rec.expiresAtMs <= nowMs) return null;
    return rec;
  }

  /**
   * ClaimBackend contract: return the owner holding ALL given paths live, else null.
   */
  holder(paths) {
    const canonical = this.canonAll(paths);
    if (canonical.length === 0) return null;
    const holders = new Set();
    for (const p of canonical) {
      const rec = this.getLeaseByCanonical(p);
      if (!rec) return null;
      holders.add(rec.owner);
    }
    return holders.size === 1 ? [...holders][0] : null;
  }

  /**
   * List leases in the store (live only by default). Fails closed on unreadable/corrupt store.
   */
  list({ includeExpired = false } = {}) {
    const exists = this.assertReadable();
    if (!exists || !fs.existsSync(this.leasesDir)) return [];
    let names;
    try {
      names = fs.readdirSync(this.leasesDir).sort();
    } catch (err) {
      throw new LeaseStoreError(`Cannot list leases directory ${this.leasesDir}: ${err?.message ?? err}`, err);
    }
    const nowMs = this.nowMs();
    const out = [];
    for (const name of names) {
      if (!name.endsWith('.lease.json')) continue;
      const rec = readLeaseFileSync(path.join(this.leasesDir, name), { retryTransient: true });
      if (!rec) continue;
      const expired = rec.expiresAtMs <= nowMs;
      if (!includeExpired && expired) continue;
      out.push({ ...rec, expired });
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }
}
