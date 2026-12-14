# permissions

Portable stateful permission control-plane plugin for Claude Code (zero deps, air-gapped, repo-generic).

- **Guard (`tool.check`)**: returns only `ask` or `deny` (never `allow`); final decision is `max(ceiling, downstream, local)`. Any resolution failure, missing live cwd, protected/credential target, never-auto-allow action, unclassified input, or search overlapping a denied root escalates to `ask`; hook errors or invalid policy shapes fail closed to `deny` and record the denial.
- **Denial Coach & Memory (`tool.call`)**: records per-scope denied targets/roots (bounded at 32 with fail-closed overflow; reset on `session.start` / `agent.spawn`) and appends narrow-rule or explicit one-time confirmation guidance without suggesting persistent allow rules for `never-auto-allow` actions, interpreters, or test runners with arguments.
- **Prompt Guidance (`tool.describe`)**: injects fail-closed (`onFailure: "block"`, `allowManagedHooksOnly`) guidance on shell/file/delegation tools and keeps `Agent`/`Task` deferred.

Install: `/plugin install permissions --marketplace matt82198/hook-guidance` | Validate & test: `claude plugin validate plugins/permissions && claude plugin test plugins/permissions`
