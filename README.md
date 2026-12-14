# Hook guidance — Behavioral & Governance Control-Plane Marketplace for Claude Code

Zero-bloat policy distribution on tool discovery (`tool.describe`) paired with pre-execution stateful permission guards (`tool.check`), post-execution denial memory & coaching (`tool.call`), and fail-closed managed boundaries (`onFailure: "block"`, `allowManagedHooksOnly`). Three independent, zero-dependency marketplace plugins — install any combination.

<picture>
  <source media="(max-width: 600px)" srcset="assets/read-example-small.svg">
  <img src="assets/read-example.svg" width="100%" alt="After cat config.toml returns port = 3000, hook-guidance reminds Claude to call Read on /app/config.toml before drafting Edit or Write.">
</picture>

| Plugin | Version | Control-Plane Role |
|---|---:|---|
| [hook-guidance](./plugins/hook-guidance/README.md) | `0.7.0` | Mechanical tool-safety guidance (`claim-binding`, `unread-read-cue`, `adaptive-learning`, `failure-guidance`): read-before-edit & unread Read cues, structured command failure guidance, and bounded adaptive learning from repeated denials. |
| [permissions](./plugins/permissions/README.md) | `0.1.0` | Stateful permission control plane: `tool.describe` fail-closed guidance, pre-execution `tool.check` guard (`ask` escalation on protected/credential targets, denied-root overlaps, resolution failures, and never-auto-allow actions; fail-closed `deny` on hook errors or invalid policy shapes; `max(ceiling, downstream, local)`), and post-execution `tool.call` denial memory & narrow-rule / one-time confirmation coaching. |
| [maps](./plugins/maps/README.md) | `0.1.0` | Dynamic workspace map paths and `##` section headings injected only when Claude discovers `Agent` or `Task`. |

## Two-Plane Control Architecture

1. **JIT Policy Plane (`tool.describe`):** Injects behavioral and permission rules only on the exact tools that need them (keeping `Agent`/`Task` deferred and leaving unrelated tools untouched) — zero system-prompt bloat.
2. **Stateful Guard & Denial Coaching Plane (`tool.check` + `tool.call`):** Pre-execution gating runs in `tool.check`, returning only `ask` or `deny` (never `allow`) with final decision `max(ceiling, downstream, local)` — escalating protected/credential targets (such as `.claude/settings*.json`, `managed-settings.json`, and `.claude/hooks/**`), denied-root overlaps, resolution failures, unclassified input, and never-auto-allow actions to `ask`, and failing closed to `deny` on hook errors or invalid policy shapes. Post-execution `tool.call` records per-scope denial memory (bounded at 32 entries with fail-closed overflow) and appends narrow-rule or explicit one-time confirmation coaching.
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

## What's new in 0.7.0

`hook-guidance` `0.7.0` focuses strictly on mechanical tool-safety guidance (`CAPABILITIES`: `claim-binding`, `unread-read-cue`, `adaptive-learning`, `failure-guidance`):

- **Read-before-edit & unread Read cues:** `Edit` and `Write` remind Claude to call `Read` on the exact `file_path` before editing or overwriting existing files, and `Bash`, `PowerShell`, and `Grep` results flag up to three existing unread files per call.
- **Structured command failure guidance & intake:** Shipped defaults and `.claude/failure-guidance.json` append `Known command shapes:` hints to `Bash`/`PowerShell` descriptions and `Failure guidance [<id>]:` remediation blocks on matching nonzero exits, while recording unmatched nonzero exits as sanitized candidates in `$.store`.
- **WAL-backed bounded adaptive learning:** Recurring authenticated policy denials are recorded in `.claude/hook-guidance-wal.jsonl` (mirrored in `$.store`) and promoted under bounded per-tool limits.
- **Decoupled workflow hints:** Subjective PR review, worker-routing, and team-roster hints were removed from `hook-guidance` and moved to the optional opt-in [`review-workflow`](./plugins/review-workflow/README.md) plugin (`v0.1.0`).

`hook-guidance` adds guidance only; keep your permission settings, enforcing hooks, and validators in place.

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

Use the marketplace for permissions and maps. The npm package does not register a marketplace or install a CLI.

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

[Benchmark results and methodology](./docs/BENCHMARKS.md) cover earlier releases and workspace changes on Claude Code 2.1.337. The reported 54% reduction measured the combined startup brief after several changes, including map pointers and project scoping. It does not measure 0.7.0 in isolation.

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
│   ├── hook-guidance/                     # v0.7.0 — Mechanical read-before-edit cues, claim-binding, failure guidance, WAL adaptive learning
│   ├── permissions/                       # v0.1.0 — Stateful permission control plane (tool.describe, tool.check guard, tool.call denial memory/coaching)
│   ├── maps/                              # v0.1.0 — Dynamic cwd map & heading discovery
│   └── review-workflow/                   # v0.1.0 — Optional opt-in PR review & worker-routing hints (not in marketplace.json catalog)
├── LICENSE                                # MIT License
└── README.md                              # You are here
```

---

## License

[MIT License](./LICENSE)
