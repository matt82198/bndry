# maps (`v0.1.0`)

Standalone Claude Code Mods plugin for **Just-In-Time (JIT) codebase map discovery**:

- **Zero Req 1 boot cost:** Hooks `tool.describe` on `Agent` and `Task` with `isDeferred: true`, so idle conversations pay zero upfront tokens until Claude discovers subagent dispatch tools via `ToolSearch`.
- **Dynamic workspace discovery:** Probes `$.session.cwd()` with `$.fs.stat` for standard map files (`CLAUDE.md`, `AGENTS.md`, `docs/PROJECTS.md`, `docs/SYSTEM-MAP.md`, `docs/MACHINERY-MAP.md`, `docs/ARCHITECTURE.md`, `docs/MAP.md`, `MAP.md`) plus optional `.claude/maps.json`.
- **Read headings, never whole maps:** Reads top `## ` headings from discovered maps via `$.fs.read` (capped concisely per map) and degrades gracefully to `$.fs.stat`-verified paths when reads fail or are unavailable. When no map files exist in the current directory, emits a crisp fallback pointer to conventional map paths (`CLAUDE.md ## Domain map`, `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/SYSTEM-MAP.md`).
- **Composes cleanly:** Calls `await next(event)` first so it chains cleanly alongside `hook-guidance` without overwriting upstream dispatch hints.
- **`CAPABILITIES`:** Exports `Object.freeze(["maps", "map-pointers"])`.

## Quick Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install maps@bndry --scope user
```

To compose with `hook-guidance` (recommended):

```bash
claude plugin install hook-guidance@bndry --scope user
claude plugin install maps@bndry --scope user
```

Then **restart Claude Code** (plugin modules load once at process startup; `/clear` alone does not load newly installed mods).

`@bndry.dev/maps` is also published on npm (`npm install --save-dev @bndry.dev/maps && claude --plugin-dir ./node_modules/@bndry.dev/maps`).

## Optional `.claude/maps.json`

Add custom repo-relative map files under your workspace root:

```json
{
  "maps": [
    "docs/API-MAP.md",
    "services/README.md"
  ]
}
```

Invalid, escaping (`..`), or missing entries are ignored safely.

## Validate & Test Locally

```bash
claude plugin validate plugins/maps
claude plugin test plugins/maps
```
