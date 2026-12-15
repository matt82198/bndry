# permissions (`v0.1.0`)

An ask-by-default permission guard for Claude Code. No dependencies, no network.

- **Guard (`tool.check`).** Returns only `ask` or `deny`, never `allow`. The final decision is `max(ceiling, downstream, local)`, so it can tighten a decision and never loosen one. A resolution failure, a missing working directory, a protected or credential target, a never-auto-allow action, unclassifiable input, or a search that overlaps a denied root all become `ask`. A hook error or an invalid policy shape becomes `deny` and is recorded.
- **Denial memory and coach (`tool.call`).** Records denied targets and roots per scope (32 entries, overflow fails closed, reset on `session.start` and `agent.spawn`). After a denial it appends a narrow-rule suggestion or a request for one-time confirmation. It never suggests a persistent allow rule for a never-auto-allow action, an interpreter, or a test runner with arguments.
- **Prompt guidance (`tool.describe`).** Adds short fail-closed guidance to the shell, file and delegation tools, and keeps `Agent` and `Task` deferred.

The guard judges what a path resolves to, not how it is spelled, and it remembers a refusal across tools: a denied `Edit` of an env file also stops `Clear-Content` on the same file from the shell.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install permissions@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/permissions` is also published on npm (`npm install --save-dev @bndry.dev/permissions && claude --plugin-dir ./node_modules/@bndry.dev/permissions`).

## Pair it with managed settings

The guard is only as strong as the way it fails. Set `allowManagedHooksOnly` and `onFailure: "block"` so a crashed or removed hook blocks instead of passing. The [registry](https://bndry.dev/registry) includes a fail-closed settings JSON you can review.

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/permissions
claude plugin test plugins/permissions
```
