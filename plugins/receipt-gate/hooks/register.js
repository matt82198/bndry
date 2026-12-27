// Offline tree-bound receipt-gate plugin for Claude Code (zero deps, air-gapped, repo-generic).
export const CAPABILITIES = Object.freeze([
  "tree-bound-receipts",
  "base-tree-keyring",
  "offline-verification",
  "fail-closed-boundaries",
]);

export const RECEIPT_GATE_HINT =
  "Receipt gate (fail-closed offline attestation): emit signed test receipts only after the configured test command exits 0, bound to git rev-parse HEAD^{tree} (tree hashes survive squash merges). Never commit private signing keys, always verify offline against the base-branch keyring (never the pull request head), and never bypass verification with --no-verify or unverified overrides.";

const GUIDED_TOOLS = ["Bash", "PowerShell"];

export function register(on) {
  for (const tool of GUIDED_TOOLS) {
    on("tool.describe", { tool }, async (_$, event, next) => {
      const base = await next(event);
      if (
        event?.provider?.plugin !== "engine" ||
        event?.provider?.tier !== "core" ||
        !base ||
        typeof base.description !== "string"
      ) {
        return base;
      }
      if (base.description.includes(RECEIPT_GATE_HINT)) {
        return base;
      }
      return {
        ...base,
        description: `${base.description}\n\n${RECEIPT_GATE_HINT}`,
      };
    });
  }
}
