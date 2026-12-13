# Hook guidance for Claude Code

Give Claude the relevant instructions as it discovers and uses tools. The marketplace offers two independent plugins. Install either or both.

<picture>
  <source media="(max-width: 600px)" srcset="assets/read-example-small.svg">
  <img src="assets/read-example.svg" width="100%" alt="After cat config.toml returns port = 3000, hook-guidance reminds Claude to call Read on /app/config.toml before drafting Edit or Write.">
</picture>

| Plugin | Version | What it adds |
|---|---:|---|
| [hook-guidance](./plugins/hook-guidance/README.md) | `0.6.1` | Dispatch and review instructions, shell confirmation reminders, Read cues and optional learning from repeated policy denials. |
| [maps](./plugins/maps/README.md) | `0.1.0` | Workspace map paths and section headings when Claude discovers Agent or Task. |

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
claude plugin install maps@hook-guidance --scope user

# 3. Verify installed plugins
claude plugin list
```

For an existing installation, run `claude plugin update hook-guidance@hook-guidance --scope user`. Update the optional companion separately with `claude plugin update maps@hook-guidance --scope user`.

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

Both plugins require zero build steps and no external runtime dependencies.

- Configure [adaptive learning](./plugins/hook-guidance/README.md) in `.claude/hook-guidance.json` or set `HOOK_GUIDANCE_LEARN` to `auto`, `observe` or `off`.
- Edit [`plugins/maps/hooks/register.js`](./plugins/maps/hooks/register.js) (or drop a `.claude/maps.json` `{ "maps": ["docs/API-MAP.md"] }` file into any repo) to customize discovered map files.

Run these checks from the repository root.

```bash
claude plugin validate plugins/hook-guidance
claude plugin test plugins/hook-guidance

claude plugin validate plugins/maps
claude plugin test plugins/maps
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
│   └── marketplace.json                   # Marketplace catalog (hook-guidance + maps)
├── assets/
│   └── read-example*.svg                  # Bash result and Read reminder
├── docs/
│   └── BENCHMARKS.md                      # Full A/B methodology & Slice 1–6 telemetry
├── plugins/
│   ├── hook-guidance/
│   │   ├── .claude-plugin/plugin.json     # Plugin manifest (v0.6.1, MIT)
│   │   ├── hooks/hooks.json               # Native Mods module registration
│   │   ├── hooks/register.js              # JIT hints, hard stops, unread cues, adaptive learning
│   │   ├── guidance.test.ts               # Automated claude-code/testing suite
│   │   └── README.md                      # Plugin reference
│   └── maps/
│       ├── .claude-plugin/plugin.json     # Plugin manifest (v0.1.0, MIT)
│       ├── hooks/hooks.json               # Native Mods module registration
│       ├── hooks/register.js              # Dynamic cwd map & heading discovery
│       ├── maps.test.ts                   # Automated claude-code/testing suite
│       └── README.md                      # Plugin reference
├── LICENSE                                # MIT License
└── README.md                              # You are here
```

---

## License

[MIT License](./LICENSE)
