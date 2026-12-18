// Portable test-runner isolation guidance plugin for Claude Code (zero deps, air-gapped).

export const CAPABILITIES = Object.freeze([
  "home-isolation",
  "home-tripwire",
  "remote-ref-tripwire",
  "fail-closed-wrapper",
]);

export const SHELL_ISOLATION_HINT =
  "Test isolation: wrap test suites with `bndry-test-isolation -- <test command>` so tests run with a throwaway HOME, XDG_CONFIG_HOME, APPDATA, LOCALAPPDATA, and GIT_CONFIG_GLOBAL, and fail closed if any test mutates watched real-home paths (~/.claude/settings.json, ~/.claude/settings.local.json, ~/.claude/CLAUDE.md, ~/.gitconfig, ~/.config/git) or pushes/moves a git remote ref.";

export const DELEGATION_ISOLATION_HINT =
  "Delegation test isolation: instruct subagents running test suites to wrap them with `bndry-test-isolation -- <test command>` and never point tests at the real home directory or live git remotes.";

const TOOL_HINTS = [
  { tool: "Bash", hint: SHELL_ISOLATION_HINT, defer: false },
  { tool: "PowerShell", hint: SHELL_ISOLATION_HINT, defer: false },
  { tool: "Agent", hint: DELEGATION_ISOLATION_HINT, defer: true },
  { tool: "Task", hint: DELEGATION_ISOLATION_HINT, defer: true },
];

/** Register `tool.describe` hooks steering test commands through `bndry-test-isolation`. */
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
