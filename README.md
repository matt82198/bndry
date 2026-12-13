# Hook guidance — Behavioral & Governance Control-Plane Marketplace for Claude Code

Zero-bloat policy distribution on tool discovery (`tool.describe`) paired with deterministic, stateful hook enforcement (`tool.call`) and fail-closed managed boundaries (`onFailure: "block"`, `allowManagedHooksOnly`). Three independent, zero-dependency plugins — install any combination.

<picture>
  <source media="(max-width: 600px)" srcset="assets/read-example-small.svg">
  <img src="assets/read-example.svg" width="100%" alt="After cat config.toml returns port = 3000, hook-guidance reminds Claude to call Read on /app/config.toml before drafting Edit or Write.">
</picture>

| Plugin | Version | Control-Plane Role |
|---|---:|---|
| [hook-guidance](./plugins/hook-guidance/README.md) | `0.6.1` | JIT dispatch/review instructions, shell hard-stop reminders, unread Read cues, and bounded adaptive learning from repeated denials. |
| [permissions](./plugins/permissions/README.md) | `0.1.0` | Stateful permission control plane: fail-closed `allow`/`ask`/`deny` guidance, pre-execution settings/hook tamper blocks, per-agent/session anti-workaround memory, and narrow allow-rule coaching. |
| [maps](./plugins/maps/README.md) | `0.1.0` | Dynamic workspace map paths and `##` section headings injected only when Claude discovers `Agent` or `Task`. |

## Two-Plane Control Architecture

1. **JIT Policy Plane (`tool.describe`):** Injects behavioral and permission rules only on the exact tools that need them (keeping `Agent`/`Task` deferred and leaving unrelated tools untouched) — zero system-prompt bloat.
2. **Stateful Enforcement Plane (`tool.call`):** Enforces deterministic pre-execution blocks (e.g., denying edits or shell writes to `.claude/settings*.json`, `managed-settings.json`, and `.claude/hooks/**`) and tracks per-agent/session denial memory to block shell-write workarounds and wrapped retries (`sh -c`, `eval`, `$()`).
3. **Fail-Closed Managed Boundaries:** Pair marketplace plugins with managed Claude Code settings so hook failures block rather than fail open and user/project settings cannot override managed policy hooks:

```json
{
  "allowManagedHooksOnly": true,
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|PowerShell|Edit|Write", "hooks": [{ "type": "command", "command": "your-policy-gate", "onFailure": "block" }] }
    ]
  }
}
```

## What's new in 0.6.1

Agent, Task, Bash and PowerShell share a reminder to check the team roster if present, route simple, well-scoped work to available headless workers and record decisions, failures and handbacks if the project uses a ledger.

If no verifier is designated, Claude checks the evidence. Report any unavailable independent review as a gap.

For every PR, get an in-context review and a separate blind review of the same commit. Rank the findings and have the verifier check the evidence before deciding readiness. Repeat when the head changes.

These are instructions for Claude. The plugin does not launch workers, write project ledgers or approve merges. Keep your permission checks and enforcing hooks in place.

---

## Install or update

Install directly from this repository using Claude Code's built-in plugin marketplace CLI.

```bash
# 1. Add the marketplace from GitHub
claude plugin marketplace add matt82198/hook-guidance

# 2. Install only the plugins you want
claude plugin install hook-guidance@hook-guidance --scope user
claude plugin install permissions@hook-guidance --scope user
claude plugin install maps@hook-guidance --scope user

# 3. Verify installed plugins
claude plugin list
```

For existing installations, update each plugin independently with `claude plugin update <plugin>@hook-guidance --scope user`.

> [!IMPORTANT]
> **Restart your running `claude` process after installing or updating.**
> Clearing the conversation alone does not reload plugin modules. Check the version and enabled status with `claude plugin list`.

### Alternative npm distribution

The npm distribution contains only the hook-guidance plugin. To load a published version for a single session, run these commands in your project.

```bash
npm install --save-dev @matt82198/hook-guidance
claude --plugin-dir ./node_modules/@matt82198/hook-guidance
```

Use the marketplace for maps. The npm package does not register a marketplace or install a CLI.

---

## Customize & Validate

All three plugins require zero build steps and no external runtime dependencies.

- Configure [adaptive learning](./plugins/hook-guidance/README.md) in `.claude/hook-guidance.json` or set `HOOK_GUIDANCE_LEARN` to `auto`, `observe` or `off`.
- Pair [`permissions`](./plugins/permissions/README.md) with `"allowManagedHooksOnly": true` and `"onFailure": "block"` for fail-closed governance.
- Edit [`plugins/maps/hooks/register.js`](./plugins/maps/hooks/register.js) (or drop a `.claude/maps.json` `{ "maps": ["docs/API-MAP.md"] }` file into any repo) to customize discovered map files.

Run these checks from the repository root.

```bash
claude plugin validate plugins/hook-guidance && claude plugin test plugins/hook-guidance
claude plugin validate plugins/permissions   && claude plugin test plugins/permissions
claude plugin validate plugins/maps          && claude plugin test plugins/maps
```

---

## Releases

The first npm version goes through npm staging and maintainer approval. For later releases, configure `publish.yml` as a trusted publisher on npm and set the repository variable `NPM_TRUSTED_PUBLISHING` to `true`. Publishing a stable GitHub release with a matching version tag runs the checks and publishes the verified tarball. See the [changelog](./CHANGELOG.md).

## Historical benchmarks

[Benchmark results and methodology](./docs/BENCHMARKS.md) cover earlier releases and workspace changes on Claude Code 2.1.337. The reported 54% reduction measured the combined startup brief after several changes, including map pointers and project scoping. It does not measure 0.6.1 in isolation.

---

## Repository Layout

```text
.
├── .claude-plugin/
│   └── marketplace.json                   # Marketplace catalog (hook-guidance + permissions + maps)
├── assets/
│   └── read-example*.svg                  # Bash result and Read reminder
├── docs/
│   └── BENCHMARKS.md                      # Full A/B methodology & Slice 1–6 telemetry
├── plugins/
│   ├── hook-guidance/                     # v0.6.1 — JIT hints, hard stops, Read cues, adaptive learning
│   ├── permissions/                       # v0.1.0 — Stateful permission control plane & anti-workaround gate
│   └── maps/                              # v0.1.0 — Dynamic cwd map & heading discovery
├── LICENSE                                # MIT License
└── README.md                              # You are here
```

---

## License

[MIT License](./LICENSE)
