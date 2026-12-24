# `@bndry.dev/lane-lifecycle` (`v0.1.0`)

Subagent context/turn-rate watchdog, subagent `Monitor` guard, and `SendMessage` pile-on guard for Claude Code. Zero runtime dependencies, no network.

## What it does (`hooks/register.js`)

- **Subagent usage watchdog (`tool.check` across tools):** Reads subagent JSONL transcripts (`transcript_path` / `transcriptPath`) with streamed `message.id` / `requestId` deduplication and structure-aware salvage (`UsageSalvageScanner`) on truncated or corrupt JSONL. Denies subagent calls past `haikuMaxContextTokens` (`100,000` for Haiku or unlabeled subagents; `defaultMaxContextTokens` `400,000` for other subagent models), `maxTurns` (`25` per `windowSeconds` `60`), `maxUncachedTokens` (`120,000`/min), `maxRepeats` (`5` identical calls), or `maxBurstTokens` (`150,000` cache-creation tokens), and fails closed on corrupt JSONL. Main-thread transcripts are alert-only on threshold breach and never lock the main session.
- **Subagent `Monitor` guard (`tool.check` on `Monitor`):** Denies `Monitor` calls from subagents while allowing main-thread `Monitor` calls.
- **`SendMessage` pile-on guard (`tool.check` on `SendMessage`):** Denies sending a second message to an in-flight subagent (`agentId`) while a prior send under `.bndry/state/pileon/decisions.jsonl` is undrained (no newer transcript write or `SubagentHandback` / terminal turn), and denies unresolvable display-name targets fail-closed (`to: "main"` is allowed). Main-thread `[[ALLOW-PILE-ON]]` overrides are audited to `.bndry/state/pileon/overrides.jsonl` and ignored from subagents.
- **Default-on `tool.describe` hint (`SendMessage`):** Appends one static, deferred (`isDeferred: true`) load-time hint to core `SendMessage` advising bare `agentId` addressing and waiting for `SubagentHandback` or turn completion before follow-up sends. Performs zero I/O and never changes mid-session; pass `{ describeTools: false }` to `register(on, options)` to disable it programmatically.

## Configuration

Optional `<cwd>/.bndry/lane-lifecycle.json` (or `BNDRY_LANE_LIFECYCLE_CONFIG`). Absent default file uses built-in defaults; an unreadable or malformed config, or missing explicit `BNDRY_LANE_LIFECYCLE_CONFIG`, denies fail-closed. Thresholds below are configured ceilings; no token/cost reduction percentage is claimed here outside `docs/BENCHMARKS.md`.

```json
{"haikuMaxContextTokens":100000,"defaultMaxContextTokens":400000,"windowSeconds":60,"maxTurns":25,"maxUncachedTokens":120000,"maxRepeats":5,"maxBurstTokens":150000,"handbackEvidenceMode":"shadow"}
```

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install lane-lifecycle@bndry --scope user
```

Restart Claude Code after installing. Marketplace install above requires this PR to merge to `main` first; before merge (or before the first npm release of `@bndry.dev/lane-lifecycle`), load a local checkout directly with `claude --plugin-dir ./plugins/lane-lifecycle`.

## Validate and test

```bash
claude plugin validate plugins/lane-lifecycle
npm --prefix plugins/lane-lifecycle test
node --test plugins/lane-lifecycle/lane-lifecycle.test.mjs
```
