# Architecture

bndry is four independent Claude Code plugins that attach to three module events: `tool.describe`, `tool.check` and `tool.call`. Each plugin is a single `hooks/register.js` with no imports from outside itself.

```text
ToolSearch finds a tool
  -> tool.describe   hook-guidance, maps, review-workflow append their hint to the description
model drafts a call
  -> tool.check      permissions decides: ask, deny, or no opinion
tool runs (if not denied)
  -> tool.call       permissions records refusals; hook-guidance records denials and failures
```

## Composition

Every `tool.describe` handler calls `await next(event)` first and edits the description that comes back. That keeps the plugins independent: install any subset, in any order.

- A handler acts only when `event.provider` is the core engine (`plugin: "engine"`, `tier: "core"`). MCP and user tools are left alone.
- A handler skips descriptions that are not strings.
- A handler is idempotent. If its hint is already in the description, it returns the description unchanged, so a repeated describe call never grows the text.
- `maps`, `review-workflow` and the dispatch hints keep `Agent` and `Task` deferred (`isDeferred: true`), so an idle session carries none of that text until the model searches for the tool. `Bash` and `PowerShell` keep whatever placement upstream chose.

## The guard

`permissions` answers on `tool.check`. It can return only `ask` or `deny`, never `allow`, and the final decision is `max(ceiling, downstream, local)`: a downstream hook or your own settings can be stricter, never looser.

It escalates to `ask` when any of these hold:

- the target is protected or credential-shaped (`.claude/settings*.json`, `managed-settings.json`, `.claude/hooks/**`, env files);
- the call overlaps a denied root, path, basename or glob;
- a path cannot be resolved, there is no live working directory, or the input cannot be classified;
- the action is on the never-auto-allow list (deploys, spend, deletes, external messages, credentials).

It returns `deny` when the hook itself errors or receives an invalid policy shape. The failure direction is closed.

Paths are judged by what they resolve to. The guard needs an absolute working directory, walks each ancestor left to right through `$.fs.stat(..., { resolve: true })`, and asks if resolution fails or lands in a protected place. Spelling tricks (`src/../.claude/./settings.json`) and symlinked parents therefore compare equal to the real target. There are no read-only exemptions by executable name, because a write-verb denylist always misses an alias.

## Denial memory

After a refusal, `tool.call` records the denied target per scope, keyed by real path and basename, and reads `args.command`, `file_path`, `path` and globs. A refused `Edit` of `secrets/prod.env` therefore also matches a later `Clear-Content prod.env` in the shell. The memory holds 32 entries per scope, overflows closed, and resets on `session.start` and `agent.spawn`.

The coach that appends guidance after a denial suggests a narrow rule when it can (`Bash(git diff src/app.ts)`) and refuses to suggest a persistent allow rule for interpreters, test runners with arguments, or anything on the never-auto-allow list.

## Learning, and the prompt cache

`hook-guidance` learns short rules from recurring policy denials. Observations go to a write-ahead log at `.claude/hook-guidance-wal.jsonl`, mirrored in the plugin store. Each row carries the hash of the one before it.

- Modes are `auto`, `observe` and `off`, set in `.claude/hook-guidance.json` or `HOOK_GUIDANCE_LEARN`.
- Promotion is bounded: a minimum count and number of sessions, at most three rules and 350 bytes per tool, and a 14-day lifetime by default.
- In `auto`, a promoted rule can appear in the next `tool.describe` for that tool in the same session. Changing a tool description can invalidate the prompt cache, so `observe` is the mode to use when cache stability matters more than learning speed.
- The log keeps the newest 128 entries within 56 KiB. After the first trim, the first retained row records the preceding hash, so verification covers what is kept. It cannot authenticate discarded history, and it cannot detect someone who rewrites both copies.
- If another writer moves past your session's retained history, learning pauses and the next prompt says so. Start a fresh session to reload.

## Boundary guarantees

| Guarantee | Where it is checked |
|---|---|
| Every plugin in `plugins/` is listed in the marketplace | `tests/marketplace-packs.test.mjs` |
| `plugin.json`, `package.json` and the marketplace agree on name and version | same |
| `network.hosts` is `[]` in every manifest | same |
| No runtime dependencies; the tarball holds exactly six files | same, and `scripts/pack-verify.mjs` |
| The packed tarball installs alone and passes its own plugin tests | `scripts/pack-verify.mjs` |
| Each plugin's behavior | `claude plugin test` on `guidance.test.ts`, `permissions.test.ts`, `maps.test.ts`, `review-workflow.test.ts` |

A hook budget of 5 ms applies to contributions. Measured latencies, including the slower `prompt.context` path, are in [BENCHMARKS.md](./BENCHMARKS.md).
