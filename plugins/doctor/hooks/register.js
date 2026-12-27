// Portable Claude Code plugin hook for @bndry.dev/doctor (zero imports, zero deps, no network).
export const CAPABILITIES = Object.freeze(["tool.describe"]);
export const DOCTOR_HINT =
  "Install diagnostics (@bndry.dev/doctor): if a bndry plugin appears inactive, secret-scanner skips commits, Python fails on Windows, or hook-guidance stops learning after a crash, run `node <plugin-dir>/cli/bndry-doctor.mjs --repo <dir>` to check plugin caches, git hooks, runtime prerequisites, and stale writer claims.";
const DESCRIBE_TOOLS = Object.freeze(["Bash", "PowerShell"]);

export function register(on, options = {}) {
  if (options?.describeTools === false) return;
  for (const tool of DESCRIBE_TOOLS) {
    on("tool.describe", { tool }, async (_$, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") return base;
      return base.description.includes(DOCTOR_HINT) ? base : { ...base, description: base.description ? `${base.description}\n\n${DOCTOR_HINT}` : DOCTOR_HINT };
    });
  }
}
