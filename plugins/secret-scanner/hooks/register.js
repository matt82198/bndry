// Zero-dependency Claude Code plugin module for @bndry.dev/secret-scanner.
// Steers shell tools at discovery time and fails closed on git hook-bypass attempts in tool.check.

export const CAPABILITIES = Object.freeze([
  "secret-scanner",
  "pretooluse-git-scan",
  "pre-commit-staged-scan",
  "pre-push-range-scan",
  "fail-closed-boundaries",
]);

export const SECRET_SCANNER_HINT =
  "Secret scanner active: git commit and git push are scanned fail-closed against staged and committed git objects (masked findings only). Never bypass hooks (--no-verify, git commit -n, core.hooksPath, HUSKY=0); stage files before committing and run git add and git commit as separate commands.";

const SHELL_TOOLS = ["Bash", "PowerShell"];
const RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });

const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isTier = (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(RANK, v);
const hasFailFlag = (r) =>
  !isPlainObj(r) ||
  (r.isError !== undefined && r.isError !== false) ||
  r.error !== undefined ||
  r.err !== undefined ||
  (r.ok !== undefined && r.ok !== true) ||
  (r.success !== undefined && r.success !== true) ||
  (r.status !== undefined && r.status !== "ok" && r.status !== "success");

// Unwrap shell quotes instead of blanking quoted text: a quoted flag such as
// "--no-verify" is still the flag git receives. Blanking hid it from the matchers.
function unquoteWords(cmd) {
  return String(cmd ?? "").replace(/["']/g, "");
}

export function detectGitHookBypass(command) {
  if (typeof command !== "string" || !command.trim()) return null;
  const unquoted = unquoteWords(command);
  if (/\bgit(?:\.exe)?\b[^\n;|&]*\b(?:commit|push)\b[^\n;|&]*--no-verify\b/i.test(unquoted)) {
    return "Blocked by @bndry.dev/secret-scanner: --no-verify bypasses secret scanning hooks.";
  }
  // Short-flag clusters of up to three letters (-n, -nm, -an, -anm) containing n.
  if (/\bgit(?:\.exe)?\b[^\n;|&]*\bcommit\b[^\n;|&]*(?:\s|^)-(?=[a-zA-Z]{1,3}(?:\s|$))[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/i.test(unquoted)) {
    return "Blocked by @bndry.dev/secret-scanner: git commit -n is shorthand for --no-verify and bypasses secret scanning.";
  }
  if (
    /\bgit(?:\.exe)?\b[^\n;|&]*(?:-c\s+core\.hooksPath\s*=|\bconfig\b[^\n;|&]*\bcore\.hooksPath\s+\S)/i.test(unquoted) ||
    /\bGIT_CONFIG_KEY_\d+\s*=\s*core\.hooksPath\b/i.test(unquoted)
  ) {
    return "Blocked by @bndry.dev/secret-scanner: overriding core.hooksPath disables git secret-scanning hooks.";
  }
  if (
    /\b(?:HUSKY\s*=\s*0|HUSKY_SKIP_HOOKS\s*=\s*\S+|SKIP_SIMPLE_GIT_HOOKS\s*=\s*\S+)/i.test(unquoted) &&
    /\bgit(?:\.exe)?\b/i.test(unquoted)
  ) {
    return "Blocked by @bndry.dev/secret-scanner: disabling git hook environment variables is not permitted.";
  }
  return null;
}

const getEventArgs = (e) => {
  if (!isPlainObj(e)) return null;
  const hasA = e.args !== undefined;
  const hasI = e.input !== undefined;
  if (hasA && hasI && e.args !== e.input) return null;
  const cand = hasA ? e.args : hasI ? e.input : null;
  return isPlainObj(cand) ? cand : null;
};

const FAIL_DENY = "Secret scanner policy check failed; denying fail-closed.";

export function register(on) {
  for (const tool of SHELL_TOOLS) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (
        event?.provider?.plugin !== "engine" ||
        event?.provider?.tier !== "core" ||
        typeof base?.description !== "string"
      ) {
        return base;
      }
      if (base.description.includes(SECRET_SCANNER_HINT)) return base;
      return { ...base, description: `${base.description}\n\n${SECRET_SCANNER_HINT}` };
    });
  }

  on("tool.check", { tool: SHELL_TOOLS }, async ($, event, next) => {
    try {
      const ceil = event?.ceiling;
      if (ceil !== undefined && !isTier(ceil)) {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const args = getEventArgs(event);
      // Conflicting or unreadable args/input: the command cannot be checked, so deny.
      if (args === null) {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const bypassReason = typeof args.command === "string" ? detectGitHookBypass(args.command) : null;
      const local = bypassReason ? { decision: "deny", reason: bypassReason } : null;
      const base = await next(event);
      const validBase =
        !hasFailFlag(base) &&
        isTier(base.decision) &&
        (base.reason === undefined || typeof base.reason === "string") &&
        (base.deny === undefined || (base.decision === "deny" && base.deny !== false)) &&
        (base.allow === undefined || (base.decision === "allow" && base.allow === true)) &&
        (base.ask === undefined || (base.decision === "ask" && base.ask !== false));
      if (!validBase) {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const rank = Math.max(ceil ? RANK[ceil] : 0, RANK[base.decision], local ? RANK[local.decision] : 0);
      if (rank === 2) {
        return local
          ? local
          : base.decision === "deny"
            ? base
            : { decision: "deny", reason: "Denied by policy ceiling." };
      }
      if (rank === 1) {
        const { allow: _a, ...rest } = base;
        return {
          ...rest,
          decision: "ask",
          reason: (base.decision === "ask" ? base.reason : "") || "Approval required by policy ceiling.",
        };
      }
      return base;
    } catch {
      return { decision: "deny", reason: FAIL_DENY };
    }
  });
}
