# hook-guidance 0.7.0

This Claude Code plugin adds guidance to built-in tool descriptions, selected tool results and the prompt context. It leaves enforcement to your permission settings and validators.

## Dispatch and review

Agent, Task, Bash and PowerShell remind Claude to check the team roster if present before dispatching simple, well-scoped work to available headless workers. If the project uses a ledger, record decisions, failures and handbacks there.

If no verifier is designated, Claude checks the evidence. Report any unavailable independent review as a gap.

For every PR, get an in-context review and a separate blind review of the same commit. Rank the findings. The verifier checks the evidence against the current PR head and decides readiness. Repeat the reviews when the head changes. These hints do not start workers, update a ledger or run a review.

## When hints appear

- **Agent, Task and SendMessage** stay deferred until discovery. Agent and Task include dispatch instructions. SendMessage reminds Claude to wait for a worker with a pending message.
- **Edit and Write** remind Claude to Read the exact file before editing or overwriting it. A new file can be written directly.
- **Bash and PowerShell** include dispatch and review guidance and remind Claude to confirm sensitive actions with the user.
- **Bash, PowerShell and Grep results** can flag up to three existing unread files per call. Read history and prior cues are tracked separately for each agent and reset on session start.
- **Prompt context** includes one reminder to check fresh evidence before reporting a state.

## Adaptive learning

The plugin extracts short rules from recurring policy denials, preferring explicit `HINT:` lines. It sanitizes common path and secret patterns, limits rules to 160 characters and stores up to 64 entries in `$.store`, tracking up to eight sessions per entry. Keep sensitive data out of denial messages.

- `auto` records denials and promotes qualifying rules into tool descriptions. The snapshot stays fixed for the session, so new observations affect later sessions.
- `observe` records denials without adding learned rules.
- `off` disables learning and learned hints while preserving stored rules and static guidance.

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

## Command failure guidance & intake

Structured entries in shipped defaults and `.claude/failure-guidance.json` append `Known command shapes:` hints to `Bash`/`PowerShell` descriptions and `Failure guidance [<id>]:` remediation blocks when a matching command exits nonzero. Unmatched nonzero command exits record sanitized candidates in `$.store` (`failure-guidance-candidates`, up to 32 entries) without auto-promoting.

Promote or manage entries with the deterministic intake command from your project directory:

```bash
npm --prefix ./node_modules/@matt82198/hook-guidance run intake -- add \
  --id acr-codex-review-model-id --tool Bash,PowerShell \
  --command-include aesop-code-review --command-include pr-check \
  --flag-value --review-model=codex,codex:gpt-6.3-astra --exit-code 2 \
  --substring "Codex rejected model gpt-6.3-astra for this ChatGPT account" \
  --passing-shape "Pass an explicit account-supported model ID: aesop-code-review pr-check ... --review-model codex:gpt-6.2-astra"
npm --prefix ./node_modules/@matt82198/hook-guidance run intake -- list
```

## Quick Install

```bash
claude plugin marketplace add matt82198/hook-guidance
claude plugin install hook-guidance@hook-guidance --scope user
```

To update an existing installation, run `claude plugin update hook-guidance@hook-guidance --scope user`. Restart Claude Code and check `claude plugin list` for the enabled version. The optional maps companion is available separately from the marketplace.

For a single session using the npm distribution, run these commands from your project after the package is published.

~~~sh
npm install --save-dev @matt82198/hook-guidance
claude --plugin-dir ./node_modules/@matt82198/hook-guidance
~~~

## Validate & Test Locally

From the repository root, run both commands.

```bash
claude plugin validate plugins/hook-guidance
claude plugin test plugins/hook-guidance
```

## Customization

Edit the top-level constants in [`hooks/register.js`](https://github.com/matt82198/hook-guidance/blob/main/plugins/hook-guidance/hooks/register.js) (`CAPABILITIES`, `DEFAULT_LEARNING_CONFIG`, `DISPATCH_HINT`, `HARD_STOPS_HINT`, `DEFERRED_HINTS`, `EAGER_HINTS`, `EVIDENCE_INVARIANT`) and update [`guidance.test.ts`](https://github.com/matt82198/hook-guidance/blob/main/plugins/hook-guidance/guidance.test.ts).
