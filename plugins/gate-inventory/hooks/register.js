// Portable Claude Code plugin hook for @bndry.dev/gate-inventory (zero imports, zero deps, no network).
export const CAPABILITIES = Object.freeze(["tool.describe"]);
export const GATE_INVENTORY_HINT =
  "Gate inventory: every configured guardrail script must be wired to a live invoker (.github/workflows/*.yml, git hooks / core.hooksPath, package.json scripts, or Claude Code settings/hooks). Run `bndry-gate-inventory` after adding, renaming, or removing a gate; a mention in comments or docs or an invocation only from another dead gate does not wire a gate.";

const DESCRIBE_TOOLS = Object.freeze(["Bash", "PowerShell", "Edit", "Write"]);

export function register(on) {
  for (const tool of DESCRIBE_TOOLS) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") {
        return base;
      }
      const description = base.description.includes(GATE_INVENTORY_HINT)
        ? base.description
        : `${base.description}\n\n${GATE_INVENTORY_HINT}`;
      return description === base.description ? base : { ...base, description };
    });
  }
}
