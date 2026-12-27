# claim-binding (`v0.1.0`)

Stop-time claim-binding enforcement, configurable measured-cap checks, and an offline `--replay` transcript auditor for Claude Code. Pure Node ESM, zero dependencies, no network.

## 1. Start with Offline Replay (`--replay`)

Before turning on Stop-time blocking, run `--replay` against existing Claude Code session transcripts (`.jsonl`) to see where agents reported completion without supporting tool output:

```bash
node ./plugins/claim-binding/hooks/cli.mjs --replay ./path/to/transcript.jsonl
```

Or via the package binary once `@bndry.dev/claim-binding` is published to npm (currently packaged in this repo; not published to npm yet):

```bash
npx @bndry.dev/claim-binding --replay ./path/to/transcript.jsonl
```

Each unsupported claim is printed with its 1-based transcript line number, rule (`claim-binding` or `measured-cap`), verdict (`missing`, `contradicted`, or `ambiguous`), and the command shape that would have supplied the evidence:

```text
Replay audit: 4 assistant text blocks, 2 flagged
  line 4 [claim-binding/contradicted] "green": "CI checks for PR #42 are green."
    -> Recipe: run `gh pr checks 42`, or reword only this sentence.
  line 7 [measured-cap/missing] "limit": "The worker queue limit is 50 jobs."
    -> Recipe: cite the config file (settings.json, *.yaml, *.toml), quote a measurement command (`gh api`, `npm view`, `cat <path>`, `jq`), or write "measured from <path>" in the same sentence.
```

Optional flags:

- `--json` — emit machine-readable JSON (`{ assistant_text_blocks, flagged, hits }`)
- `--no-measured-cap` — audit state claims only and skip the numeric measured-cap rule

## 2. Enable Stop-Time Enforcement

Installing the Claude Code plugin (`claude plugin install claim-binding@bndry`) registers `hooks/register.js` (`tool.describe` steering hint only); it does not wire the `Stop` command hook automatically. To enforce claims at `Stop` time, make `hooks/cli.mjs` available in the project (today by installing a tarball packed from this repo or pointing at your local checkout; once published on npm, via `npm install --save-dev @bndry.dev/claim-binding`) and register it in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/node_modules/@bndry.dev/claim-binding/hooks/cli.mjs\"",
            "timeout": 10,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

> **Missing module fails open unless `onFailure: "block"` is set:** If `cli.mjs` is missing at that path (for example `npm install` was skipped or a relative `./node_modules/...` path runs from a subdirectory), `node` exits `1` (`MODULE_NOT_FOUND`), which Claude Code treats as a non-blocking hook error. Use `$CLAUDE_PROJECT_DIR` (or an absolute path) and `"onFailure": "block"` in managed settings so missing hook binaries fail closed.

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
- **Measured-cap rule (configurable):** A prose sentence stating a numeric limit (`cap`, `ceiling`, `limit`, `quota`, `max`, `threshold`, `budget`) must cite a config file, a measurement command in code, or `"measured from <path>"` in the same sentence. Digits inside PR or issue references (`PR #42`, `issue #12`) are ignored.
- **Fail-closed hook errors (unbounded):** Malformed stdin, invalid `.claude/claim-binding.json` or `CLAIM_BINDING_*` values, missing payload fields, unreadable transcripts, or unexpected hook errors always exit `2` (block) on every Stop until fixed — they are never released by loop caps or override tokens.
- **Bounded claim denials:** When config and transcript load cleanly, consecutive unsupported-claim blocks are capped at `maxConsecutiveBlocks`, and same-turn `missing`/`ambiguous` repeats for a claim key are capped at `denialCap` (reset on every new user turn, and never applied to `contradicted` tool output); every cap release is logged to `overrides.log`.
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
