# hook-guidance 0.7.1

This Claude Code plugin adds mechanical guidance to built-in tool descriptions, selected tool results and the prompt context. It leaves enforcement to your permission settings and validators, and leaves subjective PR review, worker routing, and grant policies to dedicated workflow plugins.

## When hints appear

- **Agent, Task and SendMessage** stay deferred until discovery. SendMessage reminds Claude to wait for a worker with a pending message; Agent and Task carry only learned hook rules or structured failure guidance when present.
- **Edit and Write** remind Claude to Read the exact file before editing or overwriting it. A new file can be written directly.
- **Bash and PowerShell** preserve eager placement and carry structured known command shapes and learned hook rules.
- **Bash, PowerShell and Grep results** can flag up to three existing unread files per call. Read history and prior cues are tracked separately for each agent and reset on session start.
- **Prompt context** includes one reminder to check fresh evidence before reporting a state.

## Adaptive learning

The plugin extracts short rules from recurring policy denials, preferring explicit `HINT:` lines. It sanitizes common path and secret patterns and limits rules to 160 characters. The plugin records observations in a write-ahead log at `.claude/hook-guidance-wal.jsonl` and mirrors the log in `$.store`. If it cannot create the file, it can use `$.store` alone. Keep sensitive data out of denial messages.

- `auto` records denials and promotes qualifying rules immediately. The next `tool.describe` call for that tool can include the new rule in the same session. Changing a tool description can invalidate the prompt cache.
- `observe` records denials without adding learned rules.
- `off` disables learning and learned hints while preserving stored rules and static guidance.

### If learning stops after a crash

A writer keeps its claim while updating both the log and its mirror. An active claim has value `0` and never expires. If the writer dies mid-write, new observations can be skipped. Before removing a stale claim, stop all plugin sessions for that workspace and back up the log and mirror. Confirm the owner has exited and identify the exact workspace key before clearing only its abandoned `-writer-` entry in the plugin store. Keep both history copies intact. A completed writer whose claim could not be removed becomes eligible for automatic cleanup after 60 seconds if the retirement timestamp was saved.

### Optional `.claude/hook-guidance.json`

The following JSON shows the defaults. Customize any field in `.claude/hook-guidance.json` in the working directory.

```json
{
  "learning": {
    "mode": "auto",
    "minCount": 3,
    "minSessions": 2,
    "maxRulesPerTool": 3,
    "maxBytesPerTool": 350,
    "ttlDays": 14
  }
}
```

A valid `HOOK_GUIDANCE_LEARN` value overrides the configured mode. For example, in Bash you can choose either of these modes for one session.

```bash
HOOK_GUIDANCE_LEARN=observe claude
HOOK_GUIDANCE_LEARN=off claude
```

### Learning history and recovery

Once a write succeeds, the log keeps the newest observations that fit within 128 entries and 56 KiB including JSON escaping. These are plugin limits. The store may enforce a smaller limit. A batch that cannot fit on its own is skipped in full.

After the first trim, the first retained row records the preceding hash. Sequence numbers stay absolute. Verification covers the retained rows and checks the shared head against the mirror when available. This cannot authenticate discarded history or detect replacement of both copies by someone who can rewrite them.

Promotions use only the retained observations. Compaction disables fallback to the legacy store so an old rule cannot reappear after its invalidation record expires. If another writer advances beyond your session’s retained history, learning pauses and the next prompt displays a warning. Start a fresh session to reload the log. Skipped observations are not replayed. Older versions of the plugin cannot read a compacted log.

## Command failure guidance & intake

Structured entries in shipped defaults and `.claude/failure-guidance.json` append `Known command shapes:` hints to `Bash`/`PowerShell` descriptions and `Failure guidance [<id>]:` remediation blocks when a matching command exits nonzero. Unmatched nonzero command exits record sanitized candidates in `$.store` (`failure-guidance-candidates`, up to 32 entries) without auto-promoting.

Promote or manage entries with the deterministic intake command from your project directory:

```bash
npm --prefix ./node_modules/@matt82198/bndry-hook-guidance run intake -- add --id acr-codex-review-model-id --tool Bash,PowerShell \
  --command-include aesop-code-review --command-include pr-check --flag-value --review-model=codex,codex:gpt-6.2-astra --exit-code 2 \
  --substring "Codex rejected model" --passing-shape "Pass an explicit supported model ID: aesop-code-review pr-check ... --review-model codex:gpt-6.3-astra"
npm --prefix ./node_modules/@matt82198/bndry-hook-guidance run intake -- list
```

From a clone of the repository, use `npm --prefix plugins/hook-guidance run intake -- list` instead of the `node_modules` path.

## Quick Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install hook-guidance@bndry --scope user
```

To update an existing installation, run `claude plugin update hook-guidance@bndry --scope user`. Restart Claude Code and check `claude plugin list` for the enabled version. The optional maps companion is available separately from the marketplace.

`@matt82198/bndry-hook-guidance` is built by CI but not published yet, and the older `@matt82198/hook-guidance@0.6.1` on npm predates the intake command. Once the new package is published, one session can load it from your project:

~~~sh
npm install --save-dev @matt82198/bndry-hook-guidance
claude --plugin-dir ./node_modules/@matt82198/bndry-hook-guidance
~~~

## Validate & Test Locally

From the repository root, run both commands.

```bash
claude plugin validate plugins/hook-guidance
claude plugin test plugins/hook-guidance
```

## Customization

Edit the top-level constants in [`hooks/register.js`](https://github.com/matt82198/bndry/blob/main/plugins/hook-guidance/hooks/register.js) (`CAPABILITIES`, `DEFAULT_LEARNING_CONFIG`, `DEFERRED_HINTS`, `EAGER_HINTS`, `EVIDENCE_INVARIANT`) and update [`guidance.test.ts`](https://github.com/matt82198/bndry/blob/main/plugins/hook-guidance/guidance.test.ts).
