// Shared Claude Code PreToolUse / tool.check guard for @bndry.dev/file-leases.
// Denies Edit and Write on paths leased by another session, and fails closed
// whenever the lease store is unreadable or corrupt.

import path from 'node:path';
import { FsClaimStore, DEFAULT_TTL_SECONDS } from './lease-store.mjs';
import { canonicalClaimPath } from './paths.mjs';

export const GUARDED_TOOLS = Object.freeze(['Edit', 'Write']);

function isAbsoluteAnyPlatform(p) {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

function joinWithCwd(cwd, rawPath) {
  if (!cwd || isAbsoluteAnyPlatform(rawPath)) return rawPath;
  const normCwd = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  const normRel = String(rawPath).replace(/\\/g, '/');
  return `${normCwd}/${normRel}`;
}

function resolveStoreDir(options, cwd, env) {
  if (options.storeDir) return options.storeDir;
  if (env && env.BNDRY_LEASE_DIR) return env.BNDRY_LEASE_DIR;
  return path.join(cwd || process.cwd(), '.bndry', 'leases');
}

function formatClaimCommand(rawPath, sessionId) {
  const ownerArg = sessionId || '<session-id>';
  return `bndry-lease claim "${rawPath}" --owner "${ownerArg}" --ttl ${DEFAULT_TTL_SECONDS}`;
}

/**
 * Evaluate a Claude Code PreToolUse / tool.check payload against the lease store.
 *
 * @param {object} input
 * @param {{ storeDir?: string, repoRoot?: string | null, clock?: () => number, env?: Record<string, string | undefined> }} [options]
 * @returns {{ decision: 'allow' | 'deny', reason?: string, holder?: string, expiresAt?: string, leaseId?: string, claimCommand?: string }}
 */
export function evaluatePreToolUse(input, options = {}) {
  const env = options.env ?? process.env;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      decision: 'deny',
      reason: 'File lease guard received invalid hook payload (fail-closed).',
    };
  }

  const toolName = input.tool_name ?? input.tool ?? '';
  if (!GUARDED_TOOLS.includes(toolName)) {
    return { decision: 'allow' };
  }

  const toolInput = input.tool_input ?? input.args ?? {};
  const rawPath = toolInput?.file_path ?? toolInput?.path;
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return {
      decision: 'deny',
      reason: `${toolName} blocked: missing target file_path (fail-closed).`,
    };
  }

  const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  const sessionId = String(
    input.session_id ?? input.sessionId ?? input.agentId ?? env?.CLAUDE_SESSION_ID ?? env?.BNDRY_LEASE_OWNER ?? '',
  ).trim();

  const storeDir = resolveStoreDir(options, cwd, env);
  const repoRoot = options.repoRoot ?? env?.BNDRY_REPO_ROOT ?? null;

  try {
    const store = new FsClaimStore(storeDir, {
      clock: options.clock,
      repoRoot,
      cwd,
    });

    // Fail closed immediately if storeDir exists and is unreadable or not a directory.
    store.assertReadable();

    // Check canonical key (resolved against cwd & repoRoot), plus cwd-relative fallback
    // when repoRoot is unset (for leases created without cwd).
    const candidates = new Set([store.canon(rawPath)]);
    if (cwd && !repoRoot) {
      const joined = joinWithCwd(cwd, rawPath);
      const rel = canonicalClaimPath(joined, { repoRoot: cwd });
      if (rel && rel !== '.') candidates.add(rel);
    }

    for (const candidate of candidates) {
      const lease = store.getLeaseByCanonical(candidate);
      if (lease && lease.owner !== sessionId) {
        const claimCommand = formatClaimCommand(rawPath, sessionId);
        const reason =
          `${toolName} blocked: ${rawPath} is leased by ${lease.owner} until ${lease.expiresAt}. ` +
          `Claim after release or expiry: ${claimCommand}`;
        return {
          decision: 'deny',
          reason,
          holder: lease.owner,
          expiresAt: lease.expiresAt,
          leaseId: lease.leaseId,
          claimCommand,
        };
      }
    }

    return { decision: 'allow' };
  } catch (err) {
    return {
      decision: 'deny',
      reason: `File lease store unreadable (fail-closed): ${err?.message ?? String(err)}`,
    };
  }
}
