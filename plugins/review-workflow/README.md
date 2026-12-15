# review-workflow (`v0.1.0`)

Opt-in Claude Code Mods plugin for **PR review and worker-routing workflow hints**, decoupled from the mechanical tool-safety rules in `hook-guidance`:

- **Clear separation of concerns:** Keeps subjective team-roster routing, project ledger discipline, and dual (in-context + blind) PR review workflow opt-in rather than bundled into mechanical `hook-guidance` rules.
- **Deferred dispatch guidance (`Agent`, `Task`):** Attaches `DISPATCH_HINT` with `isDeferred: true`, so idle sessions pay zero boot tokens until subagent dispatch tools are discovered via `ToolSearch`.
- **Eager shell review guidance (`Bash`, `PowerShell`):** Attaches `REVIEW_HINT` without altering each tool's existing `isDeferred` placement.
- **Safe composition:** Calls `await next(event)` first, guards strictly on `event.provider.plugin === "engine"` and `event.provider.tier === "core"`, skips non-string descriptions, and appends idempotently alongside `hook-guidance` and `maps`.
- **`CAPABILITIES`:** Exports `Object.freeze(["pr-review-guidance", "worker-routing", "dispatch-hints"])`.

## Quick Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install review-workflow@bndry --scope user
```

Then **restart Claude Code** (plugin modules load once at process startup).

`@bndry.dev/review-workflow` is also published on npm (`npm install --save-dev @bndry.dev/review-workflow && claude --plugin-dir ./node_modules/@bndry.dev/review-workflow`).

## Validate & Test Locally

```bash
claude plugin validate plugins/review-workflow
claude plugin test plugins/review-workflow
```
