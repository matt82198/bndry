# permissions (`v0.1.0`)

Standalone, repo-generic Claude Code **stateful permission control-plane** plugin (zero dependencies, air-gapped, zero personal paths or ledgers):

- **JIT policy on tool discovery (`tool.describe`):** Injects fail-closed `allow` / `ask` / `deny` tiers, narrow allowlists, `onFailure: "block"`, and `allowManagedHooksOnly` guidance only on relevant tools — zero prompt bloat on unrelated tools.
- **Control-plane self-protection (`tool.call` pre-execution):** Deterministically blocks `Edit`/`Write` and shell mutations targeting `.claude/settings*.json`, `managed-settings.json`, or `.claude/hooks/**` before execution.
- **Stateful anti-workaround memory:** Tracks denied paths and `never-auto-allow` categories (`deploys`, `spend`, `deletes`, `external-messages`, `credentials`) per agent/session, blocking shell-write bypasses and wrapped retries (`sh -c`, `eval`, `$()`) before execution while resetting cleanly on `session.start` / `agent.spawn`.
- **Denial request coach:** Appends the narrowest safe allow-rule candidate or explicit one-time confirmation prompt on every denial.

## Quick Install

```bash
claude plugin marketplace add matt82198/hook-guidance
claude plugin install permissions@hook-guidance --scope user
```

Composes cleanly alongside `hook-guidance` and `maps` from the same marketplace. Pair with `"onFailure": "block"` and `"allowManagedHooksOnly": true` in managed settings for fail-closed enterprise enforcement. Restart Claude Code after installing.

## Validate & Test Locally

```bash
claude plugin validate plugins/permissions
claude plugin test plugins/permissions
```
