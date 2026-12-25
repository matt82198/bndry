# model-ladder (`v0.1.0`)

Explicit subagent model enforcement for Claude Code (`haiku` default) with a TTL-bounded cost lever, failure-earned `haiku -> sonnet -> opus` task escalation, and opt-in headless CLI worker routing. Zero runtime dependencies, no network; tested via Node's built-in test runner (`ubuntu-latest` in CI; supports POSIX and Windows paths).

## What it does
- **Refusal-first `tool.check` (`Agent`, `Task`)**: Refuses omitted, empty, non-string, or unknown `model` values (`haiku`, `sonnet`, `opus`, or matching `claude-*` ids only). Never rewrites tool inputs; prompt escape tokens (`[[ALLOW-NON-HAIKU]]`) are ignored.
- **TTL-bounded lever (`.bndry/model-lever.json`)**: Defaults to `defaultModel: "haiku"`, `maxModel: "haiku"`, `factoryHaikuOnly: false`, `requireHeadlessForBuild: false`. Raising `defaultModel` or `maxModel` requires `reason` plus either `setAt` + positive integer `ttlSeconds` or ISO `expiresAt`; expired TTLs revert to `"haiku"`. `factoryHaikuOnly: true` pins all dispatches to `"haiku"`. Malformed config or unknown `schemaVersion` (`!== 1`) fails closed (`deny`).
- **Failure-earned task ladder**: Models above `maxModel` require `TASK: <id>` and prior failures in `.bndry/state/task-ladder.jsonl` matched 1:1 to earlier dispatches in `.bndry/state/dispatch-ledger.jsonl` (`1` matched `haiku` failure -> `sonnet`; `3` matched `sonnet` failures -> `opus` on main thread only). Subagents never unlock `opus` or `subagent_type: "fork"`. `tool.call` appends allowed dispatches to `.bndry/state/dispatch-ledger.jsonl`.
- **Opt-in headless routing (`requireHeadlessForBuild: true`)**: Blocks build/fix prompts (worktree, branch, PR, commit) unless `HEADLESS_PROC_FILE` lists a command matching `headlessCommands` (default `["codex exec", "agy -p", "agy --print"]`) or a main-thread prompt carries own-line `WORKER-KIND: <tier> because <reason>`, logged fail-closed to `.bndry/state/headless-allowances.jsonl`.
- **Default-on `tool.describe`**: Appends static load-time `MODEL_LADDER_HINT` to core `Agent` and `Task` descriptions (`isDeferred: true`) with zero I/O and no mid-session mutation (prompt-cache safe). Pass `{ describeTools: false }` to `register(on, options)` to disable programmatically.

## Configuration
Optional `<cwd>/.bndry/model-lever.json` (env overrides: `BNDRY_MODEL_LEVER`, `BNDRY_TASK_LADDER_LEDGER`, `BNDRY_DISPATCH_LEDGER`, `BNDRY_HEADLESS_LOG`, `HEADLESS_PROC_FILE`). Protect `.bndry/model-lever.json` and `.bndry/state/*.jsonl` with `@bndry.dev/permissions` or your write-guard's protected paths so subagents cannot self-escalate.
```json
{"schemaVersion":1,"defaultModel":"haiku","maxModel":"sonnet","setAt":"2026-12-24T20:00:00Z","ttlSeconds":7200,"reason":"migration","factoryHaikuOnly":false,"requireHeadlessForBuild":false,"headlessCommands":["codex exec","agy -p","agy --print"]}
```

## Install, validate, and test
`@bndry.dev/model-ladder` is not published on npm yet. Load from a local checkout today (`claude --plugin-dir ./plugins/model-ladder`), or install via the `bndry` marketplace once merged to `main` (restart Claude Code afterwards):
```bash
claude plugin marketplace add matt82198/bndry
claude plugin install model-ladder@bndry --scope user
claude plugin validate plugins/model-ladder
npm --prefix plugins/model-ladder test
```
