#!/usr/bin/env node
// CLI for @bndry.dev/file-leases: bndry-lease claim | renew | release | list
// Zero runtime dependencies. Exit codes: 0 ok, 1 conflict, 2 usage/ownership/not-found/expired, 3 store error.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ClaimConflict,
  DEFAULT_TTL_SECONDS,
  FsClaimStore,
  LeaseExpiredError,
  LeaseNotFoundError,
  LeaseOwnershipError,
  LeaseStoreError,
} from '../lib/lease-store.mjs';

const USAGE = `Usage:
  bndry-lease claim <path...> --owner <id> [--ttl <seconds>] [--store <dir>] [--repo-root <dir>] [--json]
  bndry-lease renew <path-or-lease-id> --owner <id> [--ttl <seconds>] [--store <dir>] [--repo-root <dir>] [--json]
  bndry-lease release <path-or-lease-id> --owner <id> [--store <dir>] [--repo-root <dir>] [--json]
  bndry-lease list [--store <dir>] [--repo-root <dir>] [--all] [--json]
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {
    owner: null,
    ttl: null,
    store: null,
    repoRoot: null,
    json: false,
    all: false,
    help: false,
  };

  const readFlagValue = (flagName, arg, index) => {
    if (arg.includes('=')) {
      const val = arg.slice(flagName.length + 1);
      if (val.length === 0) {
        throw new RangeError(`${flagName} requires a value`);
      }
      return { value: val, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.length === 0 || (next.startsWith('-') && next !== '-')) {
      throw new RangeError(`${flagName} requires a value`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--all') {
      flags.all = true;
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--owner' || arg.startsWith('--owner=')) {
      const res = readFlagValue('--owner', arg, i);
      flags.owner = res.value;
      i = res.nextIndex;
    } else if (arg === '--ttl' || arg.startsWith('--ttl=')) {
      const res = readFlagValue('--ttl', arg, i);
      flags.ttl = res.value;
      i = res.nextIndex;
    } else if (arg === '--store' || arg.startsWith('--store=')) {
      const res = readFlagValue('--store', arg, i);
      flags.store = res.value;
      i = res.nextIndex;
    } else if (arg === '--repo-root' || arg.startsWith('--repo-root=')) {
      const res = readFlagValue('--repo-root', arg, i);
      flags.repoRoot = res.value;
      i = res.nextIndex;
    } else if (arg.startsWith('-')) {
      throw new RangeError(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0] ?? null, targets: positionals.slice(1), flags };
}

/**
 * Execute the bndry-lease CLI programmatically or from argv.
 *
 * @param {string[]} argv
 * @param {{ clock?: () => number, env?: Record<string, string | undefined>, cwd?: string, stdout?: { write: (s: string) => void }, stderr?: { write: (s: string) => void } }} [io]
 * @returns {number} exit code
 */
export function runCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`${err.message}\n${USAGE}`);
    return 2;
  }

  const { command, targets, flags } = parsed;
  if (flags.help || !command) {
    stdout.write(USAGE);
    return flags.help ? 0 : 2;
  }

  const emitOk = (payload, textLine) => {
    if (flags.json) {
      stdout.write(`${JSON.stringify({ ok: true, ...payload })}\n`);
    } else {
      stdout.write(`${textLine}\n`);
    }
  };

  const emitErr = (code, payload, textLine) => {
    if (flags.json) {
      stdout.write(`${JSON.stringify({ ok: false, ...payload })}\n`);
    } else {
      stderr.write(`${textLine}\n`);
    }
    return code;
  };

  const storeDir = flags.store ?? env.BNDRY_LEASE_DIR ?? path.join(cwd, '.bndry', 'leases');
  const repoRoot = flags.repoRoot ?? env.BNDRY_REPO_ROOT ?? null;
  const owner = flags.owner ?? env.BNDRY_LEASE_OWNER ?? null;
  const ttlSeconds = flags.ttl !== null && flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_TTL_SECONDS;

  try {
    const store = new FsClaimStore(storeDir, {
      clock: io.clock,
      repoRoot,
      cwd,
    });

    if (command === 'claim') {
      if (targets.length === 0) {
        return emitErr(2, { error: 'usage', message: 'claim requires at least one path' }, 'Error: claim requires at least one path');
      }
      if (!owner) {
        return emitErr(2, { error: 'usage', message: '--owner is required' }, 'Error: --owner is required');
      }
      const lease = store.claim(targets, owner, ttlSeconds);
      emitOk(
        { command: 'claim', lease },
        `LEASED ${lease.paths.join(', ')} owner=${lease.owner} leaseId=${lease.leaseId} expires=${lease.expiresAt}`,
      );
      return 0;
    }

    if (command === 'renew') {
      if (targets.length !== 1) {
        return emitErr(2, { error: 'usage', message: 'renew requires exactly one path or leaseId' }, 'Error: renew requires exactly one path or leaseId');
      }
      if (!owner) {
        return emitErr(2, { error: 'usage', message: '--owner is required' }, 'Error: --owner is required');
      }
      const lease = store.renew(targets[0], owner, ttlSeconds);
      emitOk(
        { command: 'renew', lease },
        `RENEWED ${lease.paths.join(', ')} owner=${lease.owner} leaseId=${lease.leaseId} expires=${lease.expiresAt}`,
      );
      return 0;
    }

    if (command === 'release') {
      if (targets.length !== 1) {
        return emitErr(2, { error: 'usage', message: 'release requires exactly one path or leaseId' }, 'Error: release requires exactly one path or leaseId');
      }
      if (!owner) {
        return emitErr(2, { error: 'usage', message: '--owner is required' }, 'Error: --owner is required');
      }
      const released = store.release(targets[0], owner);
      emitOk(
        { command: 'release', released },
        `RELEASED ${released.paths.join(', ')} owner=${released.owner} leaseId=${released.leaseId}`,
      );
      return 0;
    }

    if (command === 'list') {
      const leases = store.list({ includeExpired: flags.all });
      if (flags.json) {
        stdout.write(`${JSON.stringify({ ok: true, command: 'list', leases })}\n`);
      } else if (leases.length === 0) {
        stdout.write('No active leases.\n');
      } else {
        for (const l of leases) {
          const state = l.expired ? 'EXPIRED' : 'LIVE';
          stdout.write(`${state} ${l.path} owner=${l.owner} leaseId=${l.leaseId} expires=${l.expiresAt}\n`);
        }
      }
      return 0;
    }

    return emitErr(2, { error: 'usage', message: `Unknown command: ${command}` }, `Error: unknown command "${command}"\n${USAGE}`);
  } catch (err) {
    if (err instanceof ClaimConflict) {
      return emitErr(
        1,
        {
          error: 'conflict',
          holder: err.holder,
          expiresAt: err.expiresAt,
          expiresAtMs: err.expiresAtMs,
          leaseId: err.leaseId,
          paths: err.conflictingPaths,
          message: err.message,
        },
        `CONFLICT: ${err.message}`,
      );
    }
    if (
      err instanceof LeaseOwnershipError ||
      err instanceof LeaseNotFoundError ||
      err instanceof LeaseExpiredError ||
      err instanceof RangeError
    ) {
      return emitErr(
        2,
        { error: err.code ?? 'invalid_argument', message: err.message },
        `ERROR: ${err.message}`,
      );
    }
    if (err instanceof LeaseStoreError) {
      return emitErr(
        3,
        { error: err.code, message: err.message },
        `STORE_ERROR: ${err.message}`,
      );
    }
    return emitErr(3, { error: 'internal', message: err?.message ?? String(err) }, `ERROR: ${err?.message ?? err}`);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  const code = runCli(process.argv.slice(2));
  process.exit(code);
}
