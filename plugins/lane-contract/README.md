# `@bndry.dev/lane-contract` (`v0.1.0`)

Refusal-first `Agent` and `Task` dispatch guard for Claude Code. Zero runtime dependencies, zero imports in `hooks/register.js`, no network access.

## What it does (`tool.check` and `tool.describe` on `Agent` / `Task`)

- **Pointer-brief byte cap (fast-tier):** Refuses write-capable non-fork dispatches matching `fastTierPattern` (default `"haiku"`) when the inline prompt exceeds `maxInlineBytes` (`1200` UTF-8 bytes) without a `.md` brief pointer under `briefDir`, or cites a brief without a `.md` progress pointer under `progressDir`.
- **Minimal contract pointer:** Refuses write-capable non-fork dispatches lacking `contractPath` (default `.bndry/LANE-CONTRACT-MIN.md`). `subagent_type: "fork"`, built-in read-only `Explore`/`Plan`, and read-only definitions under `agentsDir` (`tools:` without `Write`, `Edit`, `NotebookEdit`, or `*`) are exempt; definitions without a `tools:` line are treated as write-capable.
- **Read-only write guard:** Refuses write, edit, fix, commit, push, or PR assignments sent to a read-only `subagent_type`, while allowing review/audit prompts and chat-only reply summaries.
- **Build `PURPOSE:` pin:** When `requirePurposeOnBuild` is `true`, refuses build dispatches (non-negated worktree instruction plus branch/PR/commit/push/merge) lacking an own-line `PURPOSE: this artifact exists to <purpose>; status: real|throwaway|oracle`.
- **Fail-closed & path safety:** Malformed/unreadable config, missing explicit `BNDRY_LANE_CONTRACT_CONFIG`, unreadable agent definitions, malformed payloads, unresolvable `cwd`, or hook errors return `deny`. Config and agent paths resolve symlinks before `..` segments.
- **Tool descriptions (`tool.describe`, on by default):** Appends a static load-time `LANE_CONTRACT_HINT` template to core `Agent` and `Task` descriptions with `isDeferred: true` (zero I/O, never changes mid-session, preserving prompt caches). Pass `{ describeTools: false }` to `register(on, options)` to opt out programmatically.

## Configuration

Optional `<cwd>/.bndry/lane-contract.json` (override via `BNDRY_LANE_CONTRACT_CONFIG`). Active with defaults when the default file is absent; set `"enabled": false` to disable checks; malformed files fail closed.
```json
{ "enabled": true, "maxInlineBytes": 1200, "fastTierPattern": "haiku", "briefDir": ".bndry/briefs", "progressDir": ".bndry/progress", "contractPath": ".bndry/LANE-CONTRACT-MIN.md", "requirePurposeOnBuild": true, "agentsDir": ".claude/agents" }
```

## Install & validate

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install lane-contract@bndry --scope user
```
Restart Claude Code after installing. Load a local checkout today (`claude --plugin-dir ./plugins/lane-contract`); the `lane-contract@bndry` marketplace install route above is available once this PR merges to `main` (`@bndry.dev/lane-contract` is packaged for npm and not published on npm yet).

From the repository root (Node 20+):
```bash
npm --prefix plugins/lane-contract test
claude plugin validate plugins/lane-contract
```
