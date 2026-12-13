# permissions (`v0.1.0`)

Standalone, repo-generic Claude Code **stateful permission control-plane** plugin (zero dependencies, air-gapped, zero personal paths or ledgers):
- **JIT policy (`tool.describe`):** Injects fail-closed `allow` / `ask` / `deny` tiers, exact narrow allowlist guidance, `onFailure: "block"`, and `allowManagedHooksOnly` only on relevant tools.
- **Ask-by-default guard (`tool.check`):** Requires an absolute effective `cwd` and resolves existing ancestors via `$.fs.stat(..., { resolve: true })` (`realPath`), asking whenever resolution fails, `Edit`/`Write` targets a protected dir (`.claude`, `.git/hooks`, `managed-settings*`), or `Bash`/`PowerShell` has globs, ambiguous syntax, protected path components, or ancestors of protected dirs (no read-only executable exemption).
- **Stateful denial memory (`tool.call` + `tool.check`):** Records denied targets from `args.command`, `file_path`, and `path` keyed by `realPath` plus `basename` (and `never-auto-allow` categories) per scope; later calls mentioning a denied basename or matching glob ask (including reads when `blockRead` is set), resetting on `session.start` / `agent.spawn`.
- **Denial coach:** Never suggests persistent allow rules for interpreters or test runners with arguments (`python -m pytest` same as `pytest`); only suggests exact safe rules or one-time approval.

## Install & Validate
```bash
claude plugin marketplace add matt82198/hook-guidance
claude plugin install permissions@hook-guidance --scope user
claude plugin validate plugins/permissions && claude plugin test plugins/permissions
```
Composes alongside `hook-guidance` and `maps`. Pair with `"onFailure": "block"` and `"allowManagedHooksOnly": true` in managed settings, then restart Claude Code.
