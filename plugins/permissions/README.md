# permissions (`v0.1.0`)

Standalone, repo-generic Claude Code plugin for **proper permission governance** (zero dependencies, air-gapped, zero personal paths or ledgers):

- **`allow` / `ask` / `deny` tiers:** Teaches fail-closed rule precedence (`deny` overrides `ask` and `allow`) across shell, file-edit, and subagent dispatch tools.
- **Narrow allowlists over broad ones:** Encourages prefix-matchable rules (`Bash(npm test)`, `Bash(git diff *)`, `Edit(src/**)`) over broad wildcards (`Bash(*)`, `Bash(python *)`) or `eval`/`sh -c`/`$()` wrappers.
- **Never-auto-allow boundaries:** Flags `deploys`, `spend`, `deletes`, `external-messages`, and `credentials` (including `.claude/settings*.json` and hook self-edits) as explicit `ask`/`deny` boundaries that must never be auto-allowed.
- **Anti-workaround denial coach:** Hooks `tool.call` on denials to stop bypass attempts and coach Claude to ask the user with the blocked action, reason, and either one-time confirmation (for never-auto-allow) or the narrowest rule candidate.

## Quick Install

```bash
claude plugin marketplace add matt82198/hook-guidance
claude plugin install permissions@hook-guidance --scope user
```

Composes cleanly alongside `hook-guidance` and `maps` from the same marketplace. Restart Claude Code after installing.

## Validate & Test Locally

```bash
claude plugin validate plugins/permissions
claude plugin test plugins/permissions
```
