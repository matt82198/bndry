// Opt-in PR review and worker-routing workflow hints for Claude Code.
// Decouples subjective team-roster and PR-review discipline from mechanical hook-guidance.

export const CAPABILITIES = Object.freeze([
  "pr-review-guidance",
  "worker-routing",
  "dispatch-hints",
]);

export const REVIEW_HINT = [
  "Before dispatch, check your team roster if present and route simple, well-scoped tasks to available headless workers.",
  "If you use a project ledger, record decisions, failures and handbacks there.",
  "For every PR, get an in-context review and a separate blind review of the same commit. Rank the findings. The verifier (you if none is designated) checks the evidence against the current head and decides readiness. Repeat if the head changes. If independent review is unavailable, report the gap.",
].join("\n");

export const DISPATCH_HINT = [
  REVIEW_HINT,
  "State the subagent model explicitly on every dispatch (default fast tier: model: haiku; pick sonnet or opus only when justified).",
  "Pin clear structured headers in the prompt: TASK: <id>; PURPOSE: <one-line deliverable & real|throwaway|oracle>; target files/branch; explicit verification command.",
  "Worker routing: assign evals/ABs, scoped implementation (with dedicated tests), interactive review, and fallback tiers using your team's worker roster if present (e.g. docs/worker-roster.md); isolate parallel work in separate worktrees/lanes.",
  "Prefer read-only recon first unless edits are explicitly scoped, and return concise file paths + test exit results.",
].join("\n");

const TOOL_HINTS = [
  { tool: "Agent", hint: DISPATCH_HINT, defer: true },
  { tool: "Task", hint: DISPATCH_HINT, defer: true },
  { tool: "Bash", hint: REVIEW_HINT, defer: false },
  { tool: "PowerShell", hint: REVIEW_HINT, defer: false },
];

/** Register opt-in `tool.describe` hooks for PR-review and worker-routing hints. */
export function register(on) {
  for (const { tool, hint, defer } of TOOL_HINTS) {
    on("tool.describe", { tool }, async (_$, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core") return base;
      if (typeof base?.description !== "string") return base;

      const description = base.description.includes(hint)
        ? base.description
        : base.description
          ? `${base.description}\n\n${hint}`
          : hint;

      if (defer) {
        if (description === base.description && base.isDeferred === true) return base;
        return { ...base, description, isDeferred: true };
      }
      return description === base.description ? base : { ...base, description };
    });
  }
}
