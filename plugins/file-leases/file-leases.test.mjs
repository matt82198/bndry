import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from './cli/bndry-lease.mjs';
import * as plugin from './hooks/register.js';
import { evaluatePreToolUse } from './lib/hook.mjs';
import {
  ClaimConflict,
  FsClaimStore,
  LeaseExpiredError,
  LeaseNotFoundError,
  LeaseOwnershipError,
  LeaseStoreError,
} from './lib/lease-store.mjs';
import { canonicalClaimPath, leaseKeyForPath } from './lib/paths.mjs';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(PLUGIN_DIR, 'cli', 'bndry-lease.mjs');
const HOOK_PATH = path.join(PLUGIN_DIR, 'hooks', 'pre-tool-use.mjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry-file-leases-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry-file-leases-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function spawnCliAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function captureCli(argv, opts = {}) {
  let stdout = '';
  let stderr = '';
  const code = runCli(argv, {
    ...opts,
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
  });
  return { code, stdout, stderr };
}

/**
 * Shared ClaimBackend contract assertions. Any broken store that grants every
 * claim MUST fail this suite.
 */
function assertLeaseStoreContract(createStore) {
  let now = 1_700_000_000_000;
  const store = createStore(() => now);

  const first = store.claim(['C:\\Repo\\A.ts'], 'owner-a', 60);
  assert.equal(first.owner, 'owner-a');
  assert.equal(store.holder(['c:/repo/a.ts']), 'owner-a');

  // Second claim on colliding spelling while live must conflict.
  let conflictErr = null;
  try {
    store.claim(['c:/repo/a.ts'], 'owner-b', 60);
  } catch (err) {
    conflictErr = err;
  }
  assert.ok(conflictErr instanceof ClaimConflict, 'live lease must reject second claimant with ClaimConflict');
  assert.equal(conflictErr.holder, 'owner-a');
  assert.equal(conflictErr.expiresAtMs, first.expiresAtMs);

  // Renew by non-owner must be refused.
  assert.throws(() => store.renew(first.leaseId, 'owner-b', 60), LeaseOwnershipError);

  // Advance clock past expiry -> steal succeeds.
  now += 60_000;
  const stolen = store.claim(['c:/repo/a.ts'], 'owner-b', 60);
  assert.equal(stolen.owner, 'owner-b');
  assert.notEqual(stolen.leaseId, first.leaseId);
  assert.equal(store.holder(['C:\\Repo\\A.ts']), 'owner-b');
}

test('path canonicalization collapses Windows and POSIX spellings to one key', () => {
  const win = canonicalClaimPath('C:\\Repo\\A.ts');
  const posix = canonicalClaimPath('c:/repo/a.ts');
  const dotdot = canonicalClaimPath('C:\\Repo\\sub\\..\\A.ts');
  const dupSlash = canonicalClaimPath('c:/repo//a.ts');

  assert.equal(win, 'c:/repo/a.ts');
  assert.equal(posix, 'c:/repo/a.ts');
  assert.equal(dotdot, 'c:/repo/a.ts');
  assert.equal(dupSlash, 'c:/repo/a.ts');
  assert.equal(leaseKeyForPath(win), leaseKeyForPath(posix));

  // Unicode NFC normalization.
  const nfd = canonicalClaimPath('src/cafe\u0301.ts');
  const nfc = canonicalClaimPath('src/caf\u00e9.ts');
  assert.equal(nfd, nfc);

  // repoRoot strips prefix identically regardless of separator or case.
  assert.equal(canonicalClaimPath('C:\\Repo\\A.ts', { repoRoot: 'c:/repo' }), 'a.ts');
  assert.equal(canonicalClaimPath('c:/repo/a.ts', { repoRoot: 'C:\\Repo' }), 'a.ts');

  // Unknown casePolicy fails closed.
  assert.throws(() => canonicalClaimPath('a.ts', { casePolicy: 'bogus' }), RangeError);

  // Pure-JS SHA-256 matches node:crypto bit-for-bit across ASCII, Windows, and Unicode inputs.
  for (const sample of ['', 'c:/repo/a.ts', 'src/caf\u00e9.ts', 'a'.repeat(128)]) {
    const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
    assert.equal(leaseKeyForPath(sample), expected, `sha256 mismatch for ${JSON.stringify(sample)}`);
  }
});

test('C:\\Repo\\A.ts and c:/repo/a.ts collide as one lease', () => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir, { clock: () => 1_700_000_000_000 });
    const lease = store.claim(['C:\\Repo\\A.ts'], 'sess-1', 120);
    assert.deepEqual(lease.paths, ['c:/repo/a.ts']);

    assert.throws(
      () => store.claim(['c:/repo/a.ts'], 'sess-2', 120),
      (err) => err instanceof ClaimConflict && err.holder === 'sess-1' && err.expiresAt === lease.expiresAt,
    );
  });
});

test('8 OS processes racing for one path produce exactly one winner', async () => {
  await withTempDirAsync(async (dir) => {
    const storeDir = path.join(dir, 'store');
    const racers = 8;
    const promises = Array.from({ length: racers }, (_, i) =>
      spawnCliAsync([
        'claim',
        i % 2 === 0 ? 'C:\\Repo\\Race.ts' : 'c:/repo/race.ts',
        '--owner',
        `worker-${i}`,
        '--ttl',
        '60',
        '--store',
        storeDir,
        '--json',
      ]),
    );

    const results = await Promise.all(promises);
    const winners = results.filter((r) => r.code === 0);
    const conflicts = results.filter((r) => r.code === 1);

    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}: ${JSON.stringify(results)}`);
    assert.equal(conflicts.length, racers - 1, `expected ${racers - 1} conflicts, got ${conflicts.length}`);

    const winnerPayload = JSON.parse(winners[0].stdout);
    assert.equal(winnerPayload.ok, true);
    const winnerOwner = winnerPayload.lease.owner;
    const winnerExpiry = winnerPayload.lease.expiresAt;

    for (const loser of conflicts) {
      const payload = JSON.parse(loser.stdout);
      assert.equal(payload.ok, false);
      assert.equal(payload.error, 'conflict');
      assert.equal(payload.holder, winnerOwner);
      assert.equal(payload.expiresAt, winnerExpiry);
    }

    const store = new FsClaimStore(storeDir);
    const active = store.list();
    assert.equal(active.length, 1);
    assert.equal(active[0].owner, winnerOwner);
  });
});

test('8 OS processes racing to steal an expired lease produce exactly one winner', async () => {
  await withTempDirAsync(async (dir) => {
    const storeDir = path.join(dir, 'store');
    // Seed an already-expired lease using an injected past clock.
    const pastClock = () => Date.now() - 120_000;
    const seeder = new FsClaimStore(storeDir, { clock: pastClock });
    seeder.claim(['c:/repo/stale.ts'], 'dead-worker', 10);

    const racers = 8;
    const results = await Promise.all(
      Array.from({ length: racers }, (_, i) =>
        spawnCliAsync([
          'claim',
          'C:\\Repo\\Stale.ts',
          '--owner',
          `stealer-${i}`,
          '--ttl',
          '60',
          '--store',
          storeDir,
          '--json',
        ]),
      ),
    );

    const winners = results.filter((r) => r.code === 0);
    const conflicts = results.filter((r) => r.code === 1);
    assert.equal(winners.length, 1, `expected 1 stealer winner, got ${winners.length}: ${JSON.stringify(results)}`);
    assert.equal(conflicts.length, racers - 1);

    const winnerOwner = JSON.parse(winners[0].stdout).lease.owner;
    assert.match(winnerOwner, /^stealer-\d+$/);
    for (const loser of conflicts) {
      const payload = JSON.parse(loser.stdout);
      assert.equal(payload.holder, winnerOwner);
      assert.ok(payload.expiresAt);
    }
  });
});

test('expiry, steal, renew, and release with injected clock (no sleeping)', () => {
  withTempDir((dir) => {
    let now = 1_700_000_000_000;
    const store = new FsClaimStore(dir, { clock: () => now });

    const lease = store.claim(['src/app.ts'], 'owner-a', 60);
    assert.equal(lease.expiresAtMs, now + 60_000);

    // 1ms before expiry: still live, steal refused.
    now += 59_999;
    assert.throws(() => store.claim(['src/app.ts'], 'owner-b', 60), ClaimConflict);

    // Non-owner renew refused (by leaseId and by path).
    assert.throws(() => store.renew(lease.leaseId, 'owner-b', 60), LeaseOwnershipError);
    assert.throws(() => store.renew('src/app.ts', 'owner-b', 60), LeaseOwnershipError);

    // Owner renew extends expiry by 60s from current injected clock.
    const renewed = store.renew(lease.leaseId, 'owner-a', 60);
    assert.equal(renewed.expiresAtMs, now + 60_000);

    // Past original expiry (+2s), lease is still live because of renew.
    now += 2_000;
    assert.throws(() => store.claim(['src/app.ts'], 'owner-b', 60), ClaimConflict);

    // Non-owner release refused.
    assert.throws(() => store.release(lease.leaseId, 'owner-b'), LeaseOwnershipError);

    // Advance past renewed expiry -> renew refused as expired, steal succeeds.
    now = renewed.expiresAtMs;
    assert.throws(() => store.renew(lease.leaseId, 'owner-a', 60), LeaseExpiredError);

    const stolen = store.claim(['src/app.ts'], 'owner-b', 30);
    assert.equal(stolen.owner, 'owner-b');
    assert.notEqual(stolen.leaseId, lease.leaseId);

    // Owner release frees path immediately.
    store.release(stolen.leaseId, 'owner-b');
    assert.equal(store.holder(['src/app.ts']), null);
    assert.throws(() => store.release(stolen.leaseId, 'owner-b'), LeaseNotFoundError);

    const reclaimed = store.claim(['src/app.ts'], 'owner-c', 30);
    assert.equal(reclaimed.owner, 'owner-c');
  });
});

test('multi-path claim rolls back partial acquisitions on conflict', () => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir, { clock: () => 1_700_000_000_000 });
    store.claim(['src/b.ts'], 'owner-a', 60);

    assert.throws(() => store.claim(['src/a.ts', 'src/b.ts'], 'owner-b', 60), ClaimConflict);
    // src/a.ts must not remain leaked to owner-b.
    assert.equal(store.holder(['src/a.ts']), null);
    assert.equal(store.holder(['src/b.ts']), 'owner-a');
  });
});

test('claim rollback cannot unlink a successor after reading an expired lease', (t) => {
  withTempDir((dir) => {
    let now = 0;
    const store = new FsClaimStore(dir, { clock: () => now });
    const other = new FsClaimStore(dir, { clock: () => now });
    store.claim(['b'], 'blocker');
    const read = fs.readFileSync;
    let contention;
    t.mock.method(Atomics, 'wait', () => 'timed-out');
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      const data = read(file, ...args);
      // Expire a after rollback reads it but before it can unlink it.
      if (file === store._leasePath('a') && now === 0) {
        now = 1000;
        try { other.claim(['a'], 'successor'); } catch (err) { contention = err; }
      }
      return data;
    });
    assert.throws(() => store.claim(['a', 'b'], 'original', 1), ClaimConflict);
    assert.equal(now, 1000);
    if (contention) {
      assert.match(contention.message, /contention/);
      other.claim(['a'], 'successor');
    }
    assert.equal(store.holder(['a']), 'successor');
  });
});

test('CLI claim, renew, release, list with --owner, --ttl, --json and conflict details', () => {
  withTempDir((dir) => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const storeDir = path.join(dir, 'store');

    const c1 = captureCli(['claim', 'C:\\Repo\\A.ts', '--owner', 'sess-1', '--ttl', '60', '--store', storeDir, '--json'], { clock });
    assert.equal(c1.code, 0);
    const p1 = JSON.parse(c1.stdout);
    assert.equal(p1.lease.owner, 'sess-1');

    // Text-mode conflict exits non-zero and names holder + expiry.
    const c2 = captureCli(['claim', 'c:/repo/a.ts', '--owner', 'sess-2', '--ttl', '60', '--store', storeDir], { clock });
    assert.equal(c2.code, 1);
    assert.match(c2.stderr, /sess-1/);
    assert.ok(c2.stderr.includes(p1.lease.expiresAt), `expected expiry ${p1.lease.expiresAt} in: ${c2.stderr}`);

    // Non-owner renew refused via CLI.
    const badRenew = captureCli(['renew', 'c:/repo/a.ts', '--owner', 'sess-2', '--ttl', '60', '--store', storeDir, '--json'], { clock });
    assert.equal(badRenew.code, 2);
    assert.equal(JSON.parse(badRenew.stdout).ok, false);

    // Owner renew succeeds via CLI.
    now += 30_000;
    const okRenew = captureCli(['renew', p1.lease.leaseId, '--owner', 'sess-1', '--ttl', '60', '--store', storeDir, '--json'], { clock });
    assert.equal(okRenew.code, 0);

    // List shows active lease.
    const listed = captureCli(['list', '--store', storeDir, '--json'], { clock });
    assert.equal(listed.code, 0);
    const listPayload = JSON.parse(listed.stdout);
    assert.equal(listPayload.leases.length, 1);
    assert.equal(listPayload.leases[0].owner, 'sess-1');

    // Release frees lease.
    const rel = captureCli(['release', 'c:/repo/a.ts', '--owner', 'sess-1', '--store', storeDir, '--json'], { clock });
    assert.equal(rel.code, 0);
    const listedAfter = captureCli(['list', '--store', storeDir, '--json'], { clock });
    assert.equal(JSON.parse(listedAfter.stdout).leases.length, 0);
  });
});

test('Claude Code PreToolUse hook denies cross-session Edit/Write, defers for owner/Read/expired, and fails closed on unreadable store', () => {
  withTempDir((dir) => {
    let now = 1_700_000_000_000;
    const storeDir = path.join(dir, 'store');
    const store = new FsClaimStore(storeDir, { clock: () => now });
    const lease = store.claim(['C:\\Repo\\A.ts'], 'sess-owner', 60);

    // Cross-session Edit denied with holder, expiry, and claim command.
    const editDenied = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Edit', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir, clock: () => now },
    );
    assert.equal(editDenied.decision, 'deny');
    assert.match(editDenied.reason, /sess-owner/);
    assert.ok(editDenied.reason.includes(lease.expiresAt));
    assert.match(editDenied.reason, /bndry-lease claim/);

    // Cross-session Write also denied.
    const writeDenied = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Write', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir, clock: () => now },
    );
    assert.equal(writeDenied.decision, 'deny');

    // Owner session Edit allowed.
    const ownerAllowed = evaluatePreToolUse(
      { session_id: 'sess-owner', tool_name: 'Edit', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir, clock: () => now },
    );
    assert.equal(ownerAllowed.decision, undefined);

    // Read by another session is allowed.
    const readAllowed = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Read', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir, clock: () => now },
    );
    assert.equal(readAllowed.decision, undefined);

    // Expired lease allows Edit by another session.
    now += 60_000;
    const expiredAllowed = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Edit', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir, clock: () => now },
    );
    assert.equal(expiredAllowed.decision, undefined);

    // Unreadable store (regular file instead of directory) denies fail-closed.
    const fileAsStore = path.join(dir, 'not-a-dir');
    fs.writeFileSync(fileAsStore, 'not a directory\n', 'utf8');
    const unreadable = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Edit', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir: fileAsStore, clock: () => now },
    );
    assert.equal(unreadable.decision, 'deny');
    assert.match(unreadable.reason, /unreadable|fail-closed/i);

    // Corrupt lease file denies fail-closed.
    const corruptStore = path.join(dir, 'corrupt-store');
    fs.mkdirSync(path.join(corruptStore, 'leases'), { recursive: true });
    fs.writeFileSync(
      path.join(corruptStore, 'leases', `${leaseKeyForPath('c:/repo/a.ts')}.lease.json`),
      '{truncated-json',
      'utf8',
    );
    const corruptVerdict = evaluatePreToolUse(
      { session_id: 'sess-other', tool_name: 'Edit', tool_input: { file_path: 'c:/repo/a.ts' }, cwd: 'C:\\Repo' },
      { storeDir: corruptStore, clock: () => now },
    );
    assert.equal(corruptVerdict.decision, 'deny');
    assert.match(corruptVerdict.reason, /unreadable|corrupt|fail-closed/i);

    // End-to-end subprocess check of hooks/pre-tool-use.mjs.
    const liveStore = path.join(dir, 'live-hook-store');
    new FsClaimStore(liveStore).claim(['C:\\Repo\\Live.ts'], 'sess-live', 300);
    const procDeny = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({
        session_id: 'sess-intruder',
        tool_name: 'Edit',
        tool_input: { file_path: 'c:/repo/live.ts' },
        cwd: 'C:\\Repo',
      }),
      env: { ...process.env, BNDRY_LEASE_DIR: liveStore },
      encoding: 'utf8',
    });
    assert.equal(procDeny.status, 0);
    const out = JSON.parse(procDeny.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /sess-live/);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /bndry-lease claim/);

    // Malformed stdin JSON to pre-tool-use.mjs fails closed.
    const procBadJson = spawnSync(process.execPath, [HOOK_PATH], {
      input: '{not-valid-json',
      env: { ...process.env, BNDRY_LEASE_DIR: liveStore },
      encoding: 'utf8',
    });
    assert.equal(procBadJson.status, 0);
    const badOut = JSON.parse(procBadJson.stdout);
    assert.equal(badOut.hookSpecificOutput.permissionDecision, 'deny');
  });
});

test('tool.describe adds one lease hint only to core engine string descriptions', async () => {
  let describe;
  plugin.register((event, ...rest) => {
    if (event === 'tool.describe') describe = rest.at(-1);
  });
  const core = { plugin: 'engine', tier: 'core' };
  for (const tool of ['Edit', 'Write']) {
    const event = { tool, provider: core };
    const base = { description: 'Base.' };
    const hinted = await describe({}, event, async () => base);
    assert.match(hinted.description, /^Base\.\n\nFile leases:/);
    assert.equal(await describe({}, event, async () => hinted), hinted);
    for (const [provider, description] of [
      [undefined, 'Base.'], [{ ...core, plugin: 'mcp' }, 'Base.'],
      [{ ...core, tier: 'user' }, 'Base.'], [core, null], [core, {}],
    ]) {
      const result = { description };
      const input = { tool, provider };
      let calls = 0;
      assert.equal(await describe({}, input, async (ev) => {
        assert.equal(ev, input);
        calls++;
        return result;
      }), result);
      assert.equal(calls, 1);
    }
  }
});

test('plugin register.js exposes frozen CAPABILITIES and wires tool.describe + fail-closed tool.check', async () => {
  await withTempDirAsync(async (dir) => {
    assert.ok(Object.isFrozen(plugin.CAPABILITIES) && plugin.CAPABILITIES.length > 0);
    const events = [];
    const storeDir = path.join(dir, 'store');
    const lease = new FsClaimStore(storeDir).claim(['c:/repo/locked.ts'], 'sess-1', 300);

    const mockApi = {
      session: { cwd: async () => ({ value: 'C:\\Repo' }) },
      fs: {
        stat: async (p, options) => {
          if (options?.resolve) return { value: { realPath: p } };
          try {
            const st = fs.statSync(p);
            return { value: { kind: st.isDirectory() ? 'dir' : 'file' } };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
        read: async (p) => {
          try {
            return { value: fs.readFileSync(p, 'utf8') };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
      },
    };

    plugin.register((event, ...rest) => events.push({ event, handler: rest.at(-1) }), { storeDir });
    assert.ok(events.some((e) => e.event === 'tool.describe'));
    assert.ok(events.some((e) => e.event === 'tool.check'));

    const checkHandler = events.find((e) => e.event === 'tool.check').handler;

    // Cross-session Edit denied with holder, expiry, and claim command.
    const denied = await checkHandler(
      mockApi,
      { tool: 'Edit', args: { file_path: 'C:\\Repo\\Locked.ts' }, session_id: 'sess-2', cwd: 'C:\\Repo' },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /sess-1/);
    assert.ok(denied.reason.includes(lease.expiresAt));
    assert.match(denied.reason, /bndry-lease claim/);

    // Owner session Edit allowed.
    const allowed = await checkHandler(
      mockApi,
      { tool: 'Edit', args: { file_path: 'C:\\Repo\\Locked.ts' }, session_id: 'sess-1', cwd: 'C:\\Repo' },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(allowed.decision, 'allow');

    // Unreadable store (fs.stat denies) fails closed.
    const unreadable = await checkHandler(
      { ...mockApi, fs: { ...mockApi.fs, stat: async () => ({ deny: 'EACCES' }) } },
      { tool: 'Edit', args: { file_path: 'C:\\Repo\\Locked.ts' }, session_id: 'sess-1', cwd: 'C:\\Repo' },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(unreadable.decision, 'deny');
    assert.match(unreadable.reason, /unreadable|fail-closed/i);
  });
});

test('contract suite passes on FsClaimStore and FAILS on a rubber-stamp store that grants every claim', () => {
  withTempDir((dir) => {
    // Real store passes.
    assertLeaseStoreContract((clock) => new FsClaimStore(path.join(dir, 'real'), { clock }));

    // Broken store that grants every claim MUST fail the contract suite.
    class AlwaysGrantStore {
      constructor(clock) {
        this._clock = clock;
        this._seq = 0;
        this._owners = new Map();
      }
      claim(paths, owner, ttl) {
        const now = this._clock();
        const leaseId = `fake-${++this._seq}`;
        for (const p of paths) this._owners.set(canonicalClaimPath(p), owner);
        return { leaseId, owner, paths, expiresAtMs: now + ttl * 1000, expiresAt: new Date(now + ttl * 1000).toISOString() };
      }
      renew() {}
      holder(paths) {
        return this._owners.get(canonicalClaimPath(paths[0])) ?? null;
      }
    }

    assert.throws(
      () => assertLeaseStoreContract((clock) => new AlwaysGrantStore(clock)),
      { name: 'AssertionError', message: 'live lease must reject second claimant with ClaimConflict' },
    );
  });
});

const forbidden = /\b(aesop|conductor3|ui-inbox|lane-holdings|OUTCOMES-LEDGER)\b|(?:[a-z]:[\\/]+Users[\\/]+|(?:^|[^\w/])\/(?:home|Users)\/)[^\\/\s]+/i;

test('package files contain zero aesop-specific or personal-path references', () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name !== 'file-leases.test.mjs') out.push(full);
    }
    return out;
  };
  for (const file of walk(PLUGIN_DIR)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, forbidden, `Forbidden reference found in ${file}`);
  }
});

function pluginCheck(options) {
  let check;
  plugin.register((event, ...args) => {
    if (event === 'tool.check') check = args.at(-1);
  }, options);
  return check;
}

const pluginFs = {
  stat: (p, options) => options?.resolve ? { realPath: fs.realpathSync.native(p) } : fs.statSync(p),
  read: (p) => fs.readFileSync(p, 'utf8'),
};

test('platform case policy recognizes Windows paths without process', async () => {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks/register.js'), 'utf8');
  const sandbox = await import('data:text/javascript;base64,' + Buffer.from('const process = undefined;\n' + source).toString('base64'));
  for (const repoRoot of ['C:/Repo', '//Server/Share']) {
    const options = { repoRoot, cwd: repoRoot, casePolicy: 'platform' };
    assert.equal(sandbox.canonicalClaimPath('A.ts', options), 'a.ts');
    assert.equal(canonicalClaimPath('A.ts', options), 'a.ts');
    assert.equal(sandbox.canonicalClaimPath('A.ts', { repoRoot, casePolicy: 'platform' }), 'a.ts');
  }
  assert.equal(sandbox.canonicalClaimPath('/repo/A.ts', { casePolicy: 'platform' }), '/repo/A.ts');
});

test('outside Git both guards require a shared lease location', async () => {
  await withTempDirAsync(async (dir) => {
    const cwd = path.join(dir, 'sub');
    fs.mkdirSync(cwd);
    const event = { tool: 'Edit', cwd, args: { path: 'a' }, session_id: 'b' };
    const claim = captureCli(['claim', 'sub/a', '--owner', 'a'], { cwd: dir, env: {} });
    const sandbox = await pluginCheck({ env: {} })({ fs: pluginFs }, event);
    assert.equal(sandbox?.decision, 'deny');
    assert.equal(evaluatePreToolUse(event, { env: {} }).decision, 'deny');
    assert.equal(claim.code, 3);
    assert.match(claim.stderr, /BNDRY_LEASE_DIR/);
  });
});

test('sandbox denies unresolved symlinks on kind-only hosts', async () => {
  await withTempDirAsync(async (storeDir) => {
    new FsClaimStore(storeDir).claim(['/repo/src/a'], 'a');
    const api = { fs: { ...pluginFs, stat: (p, opts) => opts?.resolve ? { kind: 'file' } : pluginFs.stat(p) } };
    const event = { tool: 'Write', args: { path: '/repo/link/a' }, session_id: 'b' };
    const verdict = await pluginCheck({ storeDir, env: {} })(api, event);
    assert.equal(verdict?.decision, 'deny');
    assert.match(verdict.reason, /realPath/);
  });
});

test('shared guard defers to normal permissions without approving', () => {
  withTempDir((storeDir) => {
    for (const tool of ['Read', 'Edit', 'Write']) {
      const event = { tool, args: { path: 'unclaimed' } };
      assert.equal(evaluatePreToolUse(event, { storeDir }).decision, undefined);
      const result = spawnSync(process.execPath, [HOOK_PATH], {
        input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, BNDRY_LEASE_DIR: storeDir },
      });
      assert.equal(result.status, 0);
      assert.equal(result.stdout, '');
    }
  });
});

test('UNC targets stay absolute in the standalone cwd fallback', (t) => {
  withTempDir((storeDir) => {
    // Keep UNC resolution local even on Windows.
    t.mock.method(fs.realpathSync, 'native', (p) => p);
    new FsClaimStore(storeDir).claim(['file.txt'], 'owner');
    const event = { tool: 'Edit', cwd: '\\\\server\\share', session_id: 'other' };
    for (const file_path of ['//server/share/file.txt', '\\\\server\\share\\file.txt']) {
      const result = evaluatePreToolUse({ ...event, args: { file_path } }, { storeDir, env: {} });
      assert.equal(result.holder, 'owner');
    }
  });
});

test('corrupt lease reads deny without retry sleeps', (t) => {
  withTempDir((storeDir) => {
    const store = new FsClaimStore(storeDir, { cwd: storeDir });
    const lease = store.claim(['a'], 'a');
    const file = store._leasePath(lease.paths[0]);
    const record = JSON.parse(fs.readFileSync(file));
    const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
    for (const raw of ['', '{', JSON.stringify({ ...record, expiresAtMs: 1e20 })]) {
      fs.writeFileSync(file, raw);
      const event = { tool: 'Edit', cwd: storeDir, args: { path: 'a' }, session_id: 'a' };
      assert.equal(evaluatePreToolUse(event, { storeDir }).decision, 'deny');
      assert.equal(wait.mock.callCount(), 0);
    }
  });
});

test('claim publishes only complete JSON', (t) => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir);
    const file = store._leasePath('a');
    const open = fs.openSync;
    let exposed = false;
    t.mock.method(fs, 'openSync', (p, ...args) => {
      const fd = open(p, ...args);
      if (p === file && fs.fstatSync(fd).size === 0) exposed = true;
      return fd;
    });
    store.claim(['a'], 'a');
    assert.equal(exposed, false);
    assert.equal(JSON.parse(fs.readFileSync(file)).owner, 'a');
  });
});

test('partial release logs deleted paths before reporting contention', () => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir);
    const lease = store.claim(['a', 'b'], 'owner');
    const lock = store._withReclaimLock.bind(store);
    store._withReclaimLock = (p, fn) => p === 'b' ? { contended: true } : lock(p, fn);
    assert.throws(() => store.release(lease.leaseId, 'owner'), /lock to release b/);
    assert.equal(store.holder(['a']), null);
    assert.equal(store.holder(['b']), 'owner');
    const logs = fs.readdirSync(store.logDir).map((name) => JSON.parse(fs.readFileSync(path.join(store.logDir, name))));
    assert.deepEqual(logs.find((r) => r.kind === 'claim_released')?.paths, ['a']);
  });
});

test('R1: default CLI and both guards share a Git worktree root across directories', async () => {
  await withTempDirAsync(async (repo) => {
    const src = path.join(repo, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: elsewhere\n');
    const first = captureCli(['claim', 'app.ts', '--owner', 'a', '--json'], { cwd: src, env: {} });
    assert.equal(first.code, 0);
    const second = captureCli(['claim', 'src/app.ts', '--owner', 'b'], { cwd: repo, env: {} });
    assert.equal(second.code, 1, 'second claim exit ' + second.code);
    assert.deepEqual(JSON.parse(first.stdout).lease.paths, ['src/app.ts']);
    for (const [cwd, file_path] of [[src, 'app.ts'], [repo, 'src/app.ts']]) {
      const event = { tool: 'Edit', args: { file_path }, cwd, session_id: 'b' };
      assert.equal(evaluatePreToolUse(event, { env: {} }).holder, 'a');
      const verdict = await pluginCheck({ env: {} })({ fs: pluginFs }, event);
      assert.match(verdict.reason, /leased by a /);
    }
  });
});

test('R2: sandbox loads register.js without a sibling module', async () => {
  const source = fs.readFileSync(path.join(PLUGIN_DIR, 'hooks/register.js'));
  const isolated = await import('data:text/javascript;base64,' + source.toString('base64'));
  assert.equal(typeof isolated.register, 'function');
  assert.equal(isolated.leaseKeyForPath('é'), createHash('sha256').update('é').digest('hex'));
});

test('R3: tool.check passes through without issuing allow', async () => {
  const check = pluginCheck({ storeDir: 'store', env: {} });
  const api = { fs: { stat: () => undefined } };
  for (const tool of ['Read', 'Edit', 'Write']) {
    const event = { tool, args: { file_path: 'a' } };
    assert.equal(await check(api, event), undefined);
    const downstream = { decision: 'ask' };
    assert.equal(await check(api, event, () => downstream), downstream);
  }
});

test('R4: POSIX resolves a symlink before .. for existing and new files', (t) => {
  withTempDir((dir) => {
    const target = path.join(dir, 'target');
    const child = path.join(target, 'child');
    fs.mkdirSync(child, { recursive: true });
    fs.writeFileSync(path.join(target, 'existing'), 'content');
    const link = path.join(dir, 'link');
    if (process.platform === 'win32') {
      // Model POSIX lookup order at the filesystem boundary on Windows.
      const native = fs.realpathSync.native;
      t.mock.method(fs.realpathSync, 'native', (p) => native(p.replace(link, child)));
    } else {
      fs.symlinkSync(child, link);
    }
    const store = new FsClaimStore(path.join(dir, 'store'));
    for (const name of ['existing', 'new']) {
      const alias = link + '/../' + name;
      store.claim([path.join(target, name)], 'a');
      assert.throws(() => store.claim([alias], 'b'), ClaimConflict);
      assert.equal(store.holder([path.join(dir, name)]), null);
    }
  });
});

test('standalone hook denies evaluator exceptions', () => {
  const input = { tool: 'Write', args: { path: 'a' }, session_id: { toString: null } };
  const result = spawnSync(process.execPath, [HOOK_PATH], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('standalone hook denies missing or malformed evaluator results', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'hooks'));
    fs.mkdirSync(path.join(dir, 'lib'));
    const hook = path.join(dir, 'hooks', 'pre-tool-use.mjs');
    fs.copyFileSync(HOOK_PATH, hook);
    fs.writeFileSync(path.join(dir, 'lib', 'hook.mjs'),
      'export const NO_DECISION = Object.freeze({}); export const evaluatePreToolUse = (input) => input.result;');
    for (const result of [undefined, null, false, {}, { decision: 'allow' }]) {
      const proc = spawnSync(process.execPath, [hook], { input: JSON.stringify({ result }), encoding: 'utf8' });
      assert.equal(proc.status, 0, proc.stderr);
      assert.equal(JSON.parse(proc.stdout).hookSpecificOutput.permissionDecision, 'deny');
    }
  });
});

test('missing segment before a symlink preserves the lease key', (t) => {
  withTempDir((dir) => {
    const target = path.join(dir, 'target', 'deep');
    fs.mkdirSync(target, { recursive: true });
    const link = path.join(dir, 'link');
    if (process.platform === 'win32') {
      // POSIX realpath stops at the missing component even when followed by "..".
      const native = fs.realpathSync.native;
      t.mock.method(fs.realpathSync, 'native', (p) => {
        if (p.includes('/missing/')) return native(path.join(dir, 'missing'));
        return native(path.normalize(p).replace(link, target));
      });
    } else {
      fs.symlinkSync(target, link);
    }
    const store = new FsClaimStore(path.join(dir, 'store'));
    store.claim([path.join(target, 'new')], 'a');
    assert.equal(store.holder([dir + '/missing/../link/new']), 'a');
  });
});

test('R5: an old but live reclaim lock excludes another waiter', () => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir);
    store._ensureDirs();
    store._withReclaimLock('a', () => {
      fs.utimesSync(store._reclaimLockPath('a'), 1, 1);
      const result = store._withReclaimLock('a', () => assert.fail('two simultaneous lock holders'));
      assert.deepEqual(result, { contended: true });
    });
  });
});

test('R5: a crashed holder can be reclaimed and delayed cleanup preserves its successor', () => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir);
    store._ensureDirs();
    const lock = store._reclaimLockPath('a');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { FsClaimStore } from './lib/lease-store.mjs';
      new FsClaimStore(process.argv[1])._withReclaimLock('a', () => process.exit(17));
    `, dir], { cwd: PLUGIN_DIR, encoding: 'utf8' });
    assert.equal(child.status, 17, child.stderr);
    fs.utimesSync(lock, 1, 1);
    const result = store._withReclaimLock('a', () => {
      // Swap in a fresh lock of the store's own format before finally runs.
      fs.renameSync(lock, lock + '.old');
      store._withReclaimLock('b', () => fs.renameSync(store._reclaimLockPath('b'), lock));
      assert.ok(fs.existsSync(lock));
      return 'reclaimed';
    });
    assert.equal(result, 'reclaimed');
    assert.ok(fs.existsSync(lock), 'delayed cleanup deleted the successor lock');
  });
});

test('R6: package reference detector rejects personal home paths', () => {
  for (const sample of ['C:\\Users\\example\\file', 'D:/Users/example', '/home/example', '/Users/example']) {
    assert.match(sample, forbidden);
  }
  assert.doesNotMatch('src/users/list.js', forbidden);
});

test('R7: plugin and standalone guards use the same environment overrides', async () => {
  await withTempDirAsync(async (repo) => {
    const cwd = path.join(repo, 'src');
    fs.mkdirSync(cwd);
    const env = { BNDRY_REPO_ROOT: repo, BNDRY_LEASE_DIR: path.join(repo, 'shared') };
    const event = { tool: 'Write', cwd, args: { file_path: 'app.ts' }, session_id: 'b' };
    assert.equal(captureCli(['claim', 'app.ts', '--owner', 'a'], { env, cwd }).code, 0);
    assert.equal(evaluatePreToolUse(event, { env }).holder, 'a');
    const api = { fs: pluginFs, env: { get: (name) => ({ value: env[name] }) } };
    for (const verdict of [await pluginCheck({ env })({ fs: pluginFs }, event), await pluginCheck()(api, event)]) {
      assert.equal(verdict?.decision, 'deny');
      assert.match(verdict.reason, /leased by a /);
    }
    const broken = { get() { throw new TypeError('environment failed'); } };
    const verdict = await pluginCheck()({ fs: pluginFs, env: broken }, event);
    assert.equal(verdict?.decision, 'deny');
    assert.match(verdict.reason, /environment failed/);
  });
});

test('R8: log write failure rolls back every acquired path', (t) => {
  withTempDir((dir) => {
    const store = new FsClaimStore(dir);
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.dirname(to) === store.logDir) throw new Error('log write failed');
      return rename(from, to);
    });
    assert.throws(() => store.claim(['a', 'b'], 'owner'), /log write failed/);
    assert.deepEqual(store.list().map((r) => r.path), []);
  });
});

test('R9: release returns and logs only paths it removed', () => {
  withTempDir((dir) => {
    let now = 1000;
    const store = new FsClaimStore(dir, { clock: () => now });
    const lease = store.claim(['a', 'b'], 'old', 1);
    const lock = store._withReclaimLock.bind(store);
    store._withReclaimLock = (p, fn) => {
      store._withReclaimLock = lock;
      now += 1000;
      store.claim(['a'], 'new');
      return lock(p, fn);
    };
    const result = store.release(lease.leaseId, 'old');
    assert.deepEqual(result.paths, ['b']);
    assert.equal(store.holder(['a']), 'new');
    const logs = fs.readdirSync(store.logDir).map((name) => JSON.parse(fs.readFileSync(path.join(store.logDir, name))));
    assert.deepEqual(logs.find((r) => r.kind === 'claim_released').paths, ['b']);
  });
});

test('R10: holder looks up repo-relative keys once from a subdirectory', () => {
  withTempDir((repoRoot) => {
    const cwd = path.join(repoRoot, 'src');
    fs.mkdirSync(cwd);
    const store = new FsClaimStore(path.join(repoRoot, 'store'), { repoRoot, cwd });
    store.claim(['a', 'b'], 'owner');
    assert.equal(store.holder(['a', 'b']), 'owner');
  });
});

test('R11: extended Windows paths share keys and UNC roots stay distinct', () => {
  assert.equal(canonicalClaimPath('\\\\?\\C:\\Repo\\A.ts', { repoRoot: 'c:/repo' }), 'a.ts');
  assert.equal(canonicalClaimPath('\\\\?\\UNC\\Server\\Share\\X'), '//server/share/x');
  assert.equal(canonicalClaimPath('\\\\server\\share\\..\\x'), '//server/share/x');
  assert.notEqual(canonicalClaimPath('\\\\server\\share\\x'), canonicalClaimPath('/server/share/x'));
});

test('R-PATHS: sandbox resolves new files at ordinary and extended Windows roots', async () => {
  const check = pluginCheck({ storeDir: '/store', env: {}, clock: () => 0 });
  for (const [root, ordinary, extended] of [
    ['C:/', 'C:\\new.txt', '\\\\?\\C:\\new.txt'],
    ['//server/share', '\\\\server\\share\\new.txt', '\\\\?\\UNC\\server\\share\\new.txt'],
  ]) {
    const leaseFile = '/store/leases/' + leaseKeyForPath(canonicalClaimPath(ordinary)) + '.lease.json';
    const api = { fs: {
      stat(p, options) {
        if (options?.resolve) return p === root ? { realPath: root } : undefined;
        if (p === '/store' || p === '/store/leases') return { kind: 'dir' };
        if (p === leaseFile) return { kind: 'file' };
      },
      read: () => JSON.stringify({ leaseId: 'id', owner: 'owner', expiresAtMs: 1000 }),
    } };
    for (const file_path of [ordinary, extended]) {
      const event = { tool: 'Write', args: { file_path }, session_id: 'other' };
      const result = await check(api, event);
      assert.equal(result?.decision, 'deny');
      assert.match(result.reason, /leased by owner/);
      assert.equal(await check(api, { ...event, session_id: 'owner' }), undefined);
    }
  }
});

test('cwd-relative sandbox leases resolve both file and cwd aliases', async () => {
  await withTempDirAsync(async (storeDir) => {
    new FsClaimStore(storeDir).claim(['target.txt'], 'owner');
    const api = { fs: { ...pluginFs, stat(p, options) {
      if (!options?.resolve) return pluginFs.stat(p);
      return { realPath: p.replace('/link', '/real').replace('/alias.txt', '/target.txt') };
    } } };
    const check = pluginCheck({ storeDir, env: {} });
    for (const [tool, file_path] of [['Edit', 'alias.txt'], ['Write', '/real/target.txt']]) {
      const event = { tool, cwd: '/link', args: { file_path }, session_id: 'other' };
      const result = await check(api, event);
      assert.equal(result?.decision, 'deny');
      assert.match(result.reason, /leased by owner/);
      assert.equal(await check(api, { ...event, session_id: 'owner' }), undefined);
    }
  });
});

test('R11: sandbox uses resolved paths for existing files and new files under aliases', async () => {
  await withTempDirAsync(async (storeDir) => {
    const store = new FsClaimStore(storeDir);
    store.claim(['c:/repo/real/a', 'c:/repo/real/new'], 'owner');
    const api = { fs: { ...pluginFs, stat(p, options) {
      if (!options?.resolve) return pluginFs.stat(p);
      if (p === 'c:/repo/link/new' || p.startsWith('c:/repo/missing')) return undefined;
      return { value: { realPath: p.replace('/link', '/real') } };
    } } };
    const check = pluginCheck({ storeDir, env: {} });
    for (const file_path of ['c:/repo/link/a', 'c:/repo/link/new', 'c:/repo/missing/../link/new']) {
      const result = await check(api, { tool: 'Write', args: { file_path }, session_id: 'other' });
      assert.equal(result?.decision, 'deny');
      assert.match(result.reason, /leased by owner/);
    }
  });
});

test('F1: relative vs absolute paths and subdirectory cwd collide and are guarded consistently', async () => {
  await withTempDirAsync(async (dir) => {
    const repo = path.join(dir, 'repo');
    const srcDir = path.join(repo, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const appFile = path.join(srcDir, 'app.ts');
    fs.writeFileSync(appFile, 'export const x = 1;\n', 'utf8');

    const storeDir = path.join(dir, 'store');
    const now = 1_700_000_000_000;
    const clock = () => now;

    // Case 1: claim relative 'src/app.ts' from repo root, then edit absolute path
    // or relative 'app.ts' from subdirectory cwd=<repo>/src.
    const c1 = captureCli(
      ['claim', 'src/app.ts', '--owner', 'sess-1', '--ttl', '60', '--store', storeDir, '--json'],
      { cwd: repo, clock },
    );
    assert.equal(c1.code, 0);

    // Case 3: same cwd=<repo>, second session claiming absolute <repo>/src/app.ts must conflict.
    const c2 = captureCli(
      ['claim', appFile, '--owner', 'sess-2', '--ttl', '60', '--store', storeDir, '--json'],
      { cwd: repo, clock },
    );
    assert.equal(c2.code, 1, `expected conflict for absolute alias, got code=${c2.code} stdout=${c2.stdout}`);

    // evaluatePreToolUse from subdirectory cwd=<repo>/src with absolute and relative paths.
    const denyAbs = evaluatePreToolUse(
      { session_id: 'sess-2', tool_name: 'Edit', tool_input: { file_path: appFile }, cwd: srcDir },
      { storeDir, clock },
    );
    assert.equal(denyAbs.decision, 'deny');

    const denySubRel = evaluatePreToolUse(
      { session_id: 'sess-2', tool_name: 'Edit', tool_input: { file_path: 'app.ts' }, cwd: srcDir },
      { storeDir, clock },
    );
    assert.equal(denySubRel.decision, 'deny');

    // hooks/register.js from subdirectory cwd=<repo>/src must also deny both.
    const events = [];
    plugin.register((event, ...rest) => events.push({ event, handler: rest.at(-1) }), { storeDir, clock });
    const checkHandler = events.find((e) => e.event === 'tool.check').handler;
    const mockApi = {
      session: { cwd: async () => ({ value: srcDir }) },
      fs: {
        stat: async (p, options) => {
          if (options?.resolve) return { value: { realPath: fs.realpathSync.native(p) } };
          try {
            const st = fs.statSync(p);
            return { value: { kind: st.isDirectory() ? 'dir' : 'file' } };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
        read: async (p) => {
          try {
            return { value: fs.readFileSync(p, 'utf8') };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
      },
    };
    const regDenyAbs = await checkHandler(
      mockApi,
      { tool: 'Edit', args: { file_path: appFile }, session_id: 'sess-2', cwd: srcDir },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(regDenyAbs.decision, 'deny');

    const regDenyRel = await checkHandler(
      mockApi,
      { tool: 'Edit', args: { file_path: 'app.ts' }, session_id: 'sess-2', cwd: srcDir },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(regDenyRel.decision, 'deny');

    // Case 2: explicit --repo-root <repo> from subdirectory cwd=<repo>/src must store key 'src/app.ts'.
    const repoStoreDir = path.join(dir, 'repo-store');
    const c3 = captureCli(
      ['claim', 'app.ts', '--owner', 'sess-1', '--ttl', '60', '--store', repoStoreDir, '--repo-root', repo, '--json'],
      { cwd: srcDir, clock },
    );
    assert.equal(c3.code, 0);
    assert.deepEqual(JSON.parse(c3.stdout).lease.paths, ['src/app.ts']);

    const denyFromRoot = evaluatePreToolUse(
      { session_id: 'sess-2', tool_name: 'Edit', tool_input: { file_path: appFile }, cwd: repo },
      { storeDir: repoStoreDir, repoRoot: repo, clock },
    );
    assert.equal(denyFromRoot.decision, 'deny');

    const regEvents2 = [];
    plugin.register((event, ...rest) => regEvents2.push({ event, handler: rest.at(-1) }), {
      storeDir: repoStoreDir,
      repoRoot: repo,
      clock,
    });
    const checkHandler2 = regEvents2.find((e) => e.event === 'tool.check').handler;
    const regDenyFromRoot = await checkHandler2(
      mockApi,
      { tool: 'Edit', args: { file_path: appFile }, session_id: 'sess-2', cwd: repo },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(regDenyFromRoot.decision, 'deny');
  });
});

test('F2: extreme TTL is rejected before writing and never poisons the lease store', () => {
  withTempDir((dir) => {
    const now = 1_700_000_000_000;
    const store = new FsClaimStore(dir, { clock: () => now });

    // Extreme TTL on claim must throw RangeError and leave store clean/readable.
    assert.throws(() => store.claim(['src/a.ts'], 'sess-1', 1e16), RangeError);
    assert.deepEqual(store.list({ includeExpired: true }), []);
    assert.equal(store.getLease('src/a.ts'), null);

    // Subsequent valid claim on the same path must succeed.
    const valid = store.claim(['src/a.ts'], 'sess-1', 60);
    assert.equal(valid.owner, 'sess-1');

    // Extreme TTL on renew must throw RangeError without overwriting or bricking the live lease.
    assert.throws(() => store.renew('src/a.ts', 'sess-1', 1e16), RangeError);
    const listed = store.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].leaseId, valid.leaseId);
    assert.equal(listed[0].expiresAtMs, valid.expiresAtMs);

    // PreToolUse guard for the owner must remain readable and allow.
    const ownerAllow = evaluatePreToolUse(
      { session_id: 'sess-1', tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' }, cwd: dir },
      { storeDir: dir, clock: () => now },
    );
    assert.equal(ownerAllow.decision, undefined);
  });
});

test('F3: symlink or Windows directory junction aliases collide in store and PreToolUse guard', () => {
  withTempDir((dir) => {
    const realDir = path.join(dir, 'real');
    let linkDir = path.join(dir, 'link');
    fs.mkdirSync(realDir, { recursive: true });
    const realFile = path.join(realDir, 'target.ts');
    fs.writeFileSync(realFile, 'export const v = 1;\n', 'utf8');
    try {
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
      // Restricted Windows hosts can still expose the temp tree through a profile junction.
      const junction = path.join(os.homedir(), 'Local Settings');
      const relative = path.relative(fs.realpathSync.native(junction), realDir);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw err;
      linkDir = path.join(junction, relative);
      assert.ok(fs.lstatSync(junction).isSymbolicLink());
      assert.equal(fs.realpathSync.native(linkDir), fs.realpathSync.native(realDir));
    }
    const linkFile = path.join(linkDir, 'target.ts');

    const storeDir = path.join(dir, 'store');
    const now = 1_700_000_000_000;
    const store = new FsClaimStore(storeDir, { clock: () => now });

    // Claiming realFile must block claiming linkFile by another session.
    store.claim([realFile], 'sess-1', 300);
    assert.throws(() => store.claim([linkFile], 'sess-2', 300), ClaimConflict);
    assert.equal(store.list().length, 1);

    // PreToolUse guard must deny sess-2 editing linkFile while sess-1 holds realFile.
    const denied = evaluatePreToolUse(
      { session_id: 'sess-2', tool_name: 'Edit', tool_input: { file_path: linkFile }, cwd: linkDir },
      { storeDir, clock: () => now },
    );
    assert.equal(denied.decision, 'deny');

    // Non-existent new file under linkDir must also collide with same path under realDir.
    const realNew = path.join(realDir, 'brand-new.ts');
    const linkNew = path.join(linkDir, 'brand-new.ts');
    store.claim([realNew], 'sess-1', 300);
    assert.throws(() => store.claim([linkNew], 'sess-2', 300), ClaimConflict);
  });
});

test('F4: register.js tool.check fails closed when injected clock returns NaN', async () => {
  await withTempDirAsync(async (dir) => {
    const storeDir = path.join(dir, 'store');
    new FsClaimStore(storeDir).claim(['c:/repo/locked.ts'], 'sess-1', 300);

    const events = [];
    plugin.register((event, ...rest) => events.push({ event, handler: rest.at(-1) }), {
      storeDir,
      clock: () => Number.NaN,
    });
    const checkHandler = events.find((e) => e.event === 'tool.check').handler;
    const mockApi = {
      session: { cwd: async () => ({ value: 'C:\\Repo' }) },
      fs: {
        stat: async (p, options) => {
          if (options?.resolve) return { value: { realPath: p } };
          try {
            const st = fs.statSync(p);
            return { value: { kind: st.isDirectory() ? 'dir' : 'file' } };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
        read: async (p) => {
          try {
            return { value: fs.readFileSync(p, 'utf8') };
          } catch (err) {
            if (err && err.code === 'ENOENT') return { value: undefined };
            return { deny: err.message };
          }
        },
      },
    };

    const verdict = await checkHandler(
      mockApi,
      { tool: 'Edit', args: { file_path: 'C:\\Repo\\Locked.ts' }, session_id: 'sess-2', cwd: 'C:\\Repo' },
      async () => ({ decision: 'allow' }),
    );
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /clock|non-finite|fail-closed/i);
  });
});

test('F5: evaluatePreToolUse and pre-tool-use.mjs deny JSON array payloads fail-closed', () => {
  const verdict = evaluatePreToolUse([]);
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /invalid|fail-closed/i);

  const proc = spawnSync(process.execPath, [HOOK_PATH], {
    input: '[]',
    encoding: 'utf8',
  });
  assert.equal(proc.status, 0);
  const out = JSON.parse(proc.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('F6: sub-millisecond positive TTLs that round to 0ms are rejected with RangeError', () => {
  withTempDir((dir) => {
    const now = 1_700_000_000_000;
    const store = new FsClaimStore(dir, { clock: () => now });
    assert.throws(() => store.claim(['src/a.ts'], 'sess-1', 0.0001), RangeError);
    assert.deepEqual(store.list({ includeExpired: true }), []);

    const cliRes = captureCli(
      ['claim', 'src/a.ts', '--owner', 'sess-1', '--ttl', '0.0001', '--store', dir, '--json'],
      { clock: () => now },
    );
    assert.equal(cliRes.code, 2);
  });
});

test('F7: CLI rejects dangling value flags and prevents --owner from swallowing --json', () => {
  withTempDir((dir) => {
    const storeDir = path.join(dir, 'store');
    const clock = () => 1_700_000_000_000;

    // Dangling --ttl
    const rTtl = captureCli(['claim', 'src/a.ts', '--owner', 'sess-1', '--store', storeDir, '--ttl'], { cwd: dir, clock });
    assert.equal(rTtl.code, 2);

    // Dangling --store
    const rStore = captureCli(['list', '--store'], { cwd: dir, clock });
    assert.equal(rStore.code, 2);

    // Dangling --repo-root
    const rRoot = captureCli(['list', '--store', storeDir, '--repo-root'], { cwd: dir, clock });
    assert.equal(rRoot.code, 2);

    // --owner followed immediately by --json must not treat '--json' as the owner string.
    const rOwnerFlag = captureCli(['claim', 'src/a.ts', '--store', storeDir, '--owner', '--json'], { cwd: dir, clock });
    assert.equal(rOwnerFlag.code, 2);

    // Verify no lease was created by any of the invalid invocations.
    const store = new FsClaimStore(storeDir, { clock });
    assert.deepEqual(store.list({ includeExpired: true }), []);
  });
});
