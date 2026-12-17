# claim-binding (`v0.1.0`)

Stop-time claim-binding enforcement, configurable measured-cap checks, and an offline `--replay` transcript auditor for Claude Code. Pure Node ESM, zero dependencies, no network.

## 1. Start with Offline Replay (`--replay`)

Before turning on Stop-time blocking, run `--replay` against existing Claude Code session transcripts (`.jsonl`) to see where agents reported completion without supporting tool output:

```bash
node ./plugins/claim-binding/hooks/cli.mjs --replay ./path/to/transcript.jsonl
```

Or via the package binary after install:

```bash
npx @bndry.dev/claim-binding --replay ./path/to/transcript.jsonl
```

Each unsupported claim is printed with its 1-based transcript line number, rule (`claim-binding` or `measured-cap`), verdict (`missing`, `contradicted`, or `ambiguous`), and the command shape that would have supplied the evidence:

```text
Replay audit: 4 assistant text blocks, 2 flagged
  line 4 [claim-binding/contradicted] "green": "CI checks for PR #42 are green."
    -> Recipe: run `gh pr checks 42`, or reword only this sentence.
  line 7 [measured-cap/missing] "limit": "The worker queue limit is 50 jobs."
    -> Bind it in the same message with a config path, a measurement command in code, or "measured from <path>".
```

Optional flags:

- `--json` — emit machine-readable JSON (`{ assistant_text_blocks, flagged, hits }`)
- `--no-measured-cap` — audit state claims only and skip the numeric measured-cap rule

## 2. Enable Stop-Time Enforcement

Register `hooks/cli.mjs` as a Claude Code `Stop` command hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node ./node_modules/@bndry.dev/claim-binding/hooks/cli.mjs",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

### Optional `.claude/claim-binding.json`

All settings have safe defaults. To turn off the measured-cap rule or tune loop bounds, add `.claude/claim-binding.json` in your repository root:

```json
{
  "measuredCap": true,
  "maxConsecutiveBlocks": 3,
  "denialCap": 2,
  "window": 25
}
```

You can also disable the measured-cap rule per session with `CLAIM_BINDING_MEASURED_CAP=0`.

## 3. Rules & Guardrails

- **State claim-binding (`Stop`):** A state word about a named subject—a pull request (`merged`, `resolved`), CI run (`green`, `passing`), test suite (`passing`, `fixed`), branch (`clean`, `synced`, `up to date`, `pushed`), or release/deploy (`deployed`, `published`, `shipped`, `live`)—passes only when a tool result in the same turn (or last `window` tool calls) supports it.
- **Identifier gate & prose safety:** Ambiguous words require a named identifier (PR `#N`, `owner/repo#N`, semver `v1.2.3`, commit SHA, run ID, or dev subject noun) so ordinary prose, negations, hedges, attributions, and code quotes do not false-positive.
- **Contradiction detection:** Claiming `merged` when `gh pr view` returned `OPEN`, `green` when `gh pr checks` returned `PENDING` or `FAILURE`, `passing` when tests reported `failed`/`not ok`, `resolved` when `mergeable` is `CONFLICTING`, or `clean` when `git status` shows modified files is explicitly blocked as `contradicted`.
- **Measured-cap rule (configurable):** A prose sentence stating a numeric limit (`cap`, `ceiling`, `limit`, `quota`, `max`, `threshold`, `budget`) must cite a config file, a measurement command in code, or `"measured from <path>"` in the same message. Digits inside PR or issue references (`PR #42`, `issue #12`) are ignored.
- **Fail closed with a bound:** Malformed stdin, missing payload fields, unreadable transcripts, or unexpected hook errors exit `2` (block). Consecutive blocks are capped at `maxConsecutiveBlocks` (and per-claim repeats at `denialCap`) so a session cannot loop forever; every cap release is logged to `overrides.log`.
- **Auditable override token:** Including `[[CLAIMS-UNBOUND]]` in a main-thread final message allows the stop and appends a timestamped entry to `overrides.log`. Subagent/lane payloads cannot use the override token.

## 4. Install & Test

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install claim-binding@bndry --scope user
```

Run the test suite locally (pure Node, zero network, Ubuntu and Windows):

```bash
node --test plugins/claim-binding/claim-binding.test.mjs
```
