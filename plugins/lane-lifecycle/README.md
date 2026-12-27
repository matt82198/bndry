# `@bndry.dev/lane-lifecycle` (`v0.1.0`)

Subagent context/turn-rate watchdog, subagent `Monitor` guard, and `SendMessage` pile-on guard for Claude Code. Zero runtime dependencies, zero imports in `hooks/register.js`, no network.

## What it does (`hooks/register.js`)

- **Subagent usage watchdog (`tool.check` across tools):** Inspects `transcript_path` / `transcriptPath` when supplied on `tool.check` (an empty, whitespace, or non-string `transcript_path` fails closed; hosts that omit `transcript_path` allow ordinary tool calls while `Monitor` and `SendMessage` guards still enforce). Deduplicates streamed `message.id` / `requestId` chunks and salvages truncated JSONL via `UsageSalvageScanner`. Denies subagents past `haikuMaxContextTokens` (`100,000` for Haiku or unlabeled subagents; `defaultMaxContextTokens` `400,000` for other models), `maxTurns` (`25` per `windowSeconds` `60`), `maxUncachedTokens` (`120,000`/min), `maxRepeats` (`5`), or `maxBurstTokens` (`150,000`), and fails closed on corrupt subagent JSONL. Main-thread transcripts are alert-only (`onMainAlert`) on threshold breach or partial/corrupt trailing writes and never lock the main session.
- **Subagent `Monitor` guard (`tool.check` on `Monitor`):** Denies `Monitor` calls from subagents while allowing main-thread `Monitor` calls.
- **`SendMessage` pile-on guard (`tool.check` on `SendMessage`):** Denies a second message to an in-flight subagent (`agentId`) while a prior send recorded in `.bndry/state/pileon/decisions.jsonl` is undrained (no newer transcript write, `SubagentHandback`, or terminal turn), and denies unresolvable display-name targets fail-closed (`to: "main"` is allowed). Main-thread `[[ALLOW-PILE-ON]]` overrides are audited to `.bndry/state/pileon/overrides.jsonl` (failing closed on real write errors) and ignored from subagents. In a fresh repository with no `.bndry/state/` directory, decision and override rows buffer via `$.store` (plus per-registration memory) and flush once `.bndry/state/pileon/` exists.
- **Default-on `tool.describe` hint (`SendMessage`):** Appends one static, deferred (`isDeferred: true`) load-time hint to core `SendMessage` (zero I/O, never changes mid-session). Marketplace `hooks/hooks.json` loads with this hint enabled; programmatic callers can pass `register(on, { describeTools: false })` to disable it.

## Configuration

Optional `<cwd>/.bndry/lane-lifecycle.json` (or `BNDRY_LANE_LIFECYCLE_CONFIG`, optional `"schemaVersion": 1`). Absent default file uses built-in defaults; malformed/unreadable config, unsupported `schemaVersion`, or missing explicit `BNDRY_LANE_LIFECYCLE_CONFIG` denies fail-closed. `handbackEvidenceMode` (`"shadow" | "enforce" | "off"`) is validated for `docs/STATE-SCHEMA.md` v1 forward compatibility and consumed by the `SubagentHandback` CLI hook slice. Thresholds below are configured ceilings; no token/cost reduction percentage is claimed here outside `docs/BENCHMARKS.md`.
```json
{"schemaVersion":1,"haikuMaxContextTokens":100000,"defaultMaxContextTokens":400000,"windowSeconds":60,"maxTurns":25,"maxUncachedTokens":120000,"maxRepeats":5,"maxBurstTokens":150000,"handbackEvidenceMode":"shadow"}
```

## Install & validate

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install lane-lifecycle@bndry --scope user
```
Restart Claude Code after installing. Marketplace install requires this PR to merge to `main` first; before merge (or before the first npm release), load a local checkout directly with `claude --plugin-dir ./plugins/lane-lifecycle`.
```bash
claude plugin validate plugins/lane-lifecycle
npm --prefix plugins/lane-lifecycle test
```
