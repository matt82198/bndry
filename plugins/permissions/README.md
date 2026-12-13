# permissions (`v0.1.0`)

Standalone, repo-generic Claude Code **stateful permission control-plane** plugin (zero dependencies, air-gapped, zero personal paths or ledgers):
- **JIT policy (`tool.describe`):** Injects fail-closed `allow` / `ask` / `deny` tiers, exact validated allowlists, `onFailure: "block"`, and `allowManagedHooksOnly` guidance only on relevant tools.
- **Fail-closed self-protection (`tool.call`):** Rejects malformed mutation targets, resolves paths canonically against `cwd`, and blocks non-read-only operations on `.claude/settings*.json`, `managed-settings.json`, or `.claude/hooks/**` before execution.
- **Stateful anti-workaround memory:** Tracks denied canonical paths (including absolute paths and spaces) and all matching `never-auto-allow` categories per agent/session, blocking shell bypasses and wrapped retries while resetting on `session.start` / `agent.spawn`.
- **Denial coach:** Suggests the exact validated rule candidate (never widening args or recursive globs) or an explicit one-time confirmation prompt.

## Install & Validate
```bash
claude plugin marketplace add matt82198/hook-guidance
claude plugin install permissions@hook-guidance --scope user
claude plugin validate plugins/permissions && claude plugin test plugins/permissions
```
Composes alongside `hook-guidance` and `maps`. Pair with `"onFailure": "block"` and `"allowManagedHooksOnly": true` in managed settings, then restart Claude Code.
