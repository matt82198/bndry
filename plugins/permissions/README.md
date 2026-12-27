# permissions (`v0.1.0`)

An ask-by-default permission guard for Claude Code. No dependencies, no network.

- **Guard (`tool.check`).** Can tighten a decision to `ask` or `deny` and can pass through an existing allow. The final decision is `max(ceiling, downstream, local)`, so it can tighten a decision and never loosen one. A resolution failure, a missing working directory, a protected or credential target, a never-auto-allow action, unclassifiable input, or a search that overlaps a denied root all become `ask`. An error caught inside the running guard or an invalid policy shape becomes `deny` and is recorded.
- **Denial memory and coach (`tool.call`).** Records denied targets and roots per scope (32 entries, overflow fails closed, reset on `session.start` and `agent.spawn`). After a denial it appends a narrow-rule suggestion or a request for one-time confirmation. It never suggests a persistent allow rule for a never-auto-allow action, an interpreter, or a test runner with arguments.
- **Prompt guidance (`tool.describe`).** Adds short permission guidance to the shell, file and delegation tools, and keeps `Agent` and `Task` deferred.

The guard judges what a path resolves to, not how it is spelled, and it remembers a refusal across tools: a denied `Edit` of an env file can prompt again before `Clear-Content` on the same file from the shell.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install permissions@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/permissions` is also published on npm (`npm install --save-dev @bndry.dev/permissions && claude --plugin-dir ./node_modules/@bndry.dev/permissions`).

## Pair it with managed settings

For a managed rollout, merge the following example into the administrator policy. Keep your existing restrictions. The marketplace source identifies the repository, and managed `enabledPlugins` force-enables this plugin. A separate host rule denies direct edits to `.env` and `.env.*`, including example files. Review that scope before deployment.

```json
{
  "enabledPlugins": {
    "permissions@bndry": true
  },
  "permissions": {
    "deny": [
      "Edit(**/.env)",
      "Edit(**/.env.*)"
    ]
  },
  "extraKnownMarketplaces": {
    "bndry": {
      "source": {
        "source": "github",
        "repo": "matt82198/bndry"
      }
    }
  }
}
```

**Check the module, not just the list.** In Claude Code 2.1.346 a user-installed marketplace copy can show as enabled while `allowManagedHooksOnly` skips its cached module. Do not turn off an existing managed-only policy. Review startup diagnostics with your administrator and test in a disposable workspace. The separate Edit rules remain useful without the module. They do not block arbitrary shell writes.

The [hook reference](https://code.claude.com/docs/en/hooks) describes `onFailure` for command, HTTP and MCP tool hooks. Do not infer coverage for `Stop` or the plugin's `tool.check` module. A thrown module error was skipped in our [isolated CLI probe](../../docs/BENCHMARKS.md#managed-edit-probe). Timeout behavior is unverified.

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/permissions
claude plugin test plugins/permissions
```
