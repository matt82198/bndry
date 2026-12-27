# `@bndry.dev/doctor`

Read-only setup and health diagnostics for `bndry` Claude Code plugin installs. Zero runtime dependencies, no network access, Linux/macOS/Windows.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install doctor@bndry --scope user
```

Restart Claude Code after installing; plugin modules load once at process start. `@bndry.dev/doctor` is pack-verified by CI and not published on npm yet. Run the CLI from a repository checkout or your installed marketplace plugin directory (`PLUGIN_DIR`):

```bash
node ./plugins/doctor/cli/bndry-doctor.mjs --repo .
node "$PLUGIN_DIR/cli/bndry-doctor.mjs" --repo . --json
```

### What the plugin adds to Claude Code

When enabled, `hooks/register.js` appends one fixed load-time reminder to core `Bash` and `PowerShell` descriptions pointing to the doctor CLI. It performs zero I/O and never changes descriptions mid-session; enabling or disabling the plugin changes those tool descriptions across sessions, which can invalidate prompt caches. Pass `{ describeTools: false }` to `register(on, options)` to opt out programmatically. Running the standalone CLI changes no tool descriptions.

## Checks & Exit Codes (Slice 1a: Read-Only)

- **Plugin `cache/` directories:** verifies every entry in `installed_plugins.json` resolves to an existing, non-empty directory.
- **`@bndry.dev/secret-scanner` git hooks:** when `secret-scanner` is installed (or `.bndry-secret-scanner.json` exists), verifies active `pre-commit` and `pre-push` hooks invoking `bndry-secret-scanner` (supports `core.hooksPath` and linked worktrees).
- **Runtime prerequisites:** verifies Node.js `>= 20`, detects Windows Store `python3` App Execution Alias stubs (`exit 9009`), and verifies Python `>= 3.8` on `PATH`.
- **Stale `@bndry.dev/hook-guidance` writer claims:** scans `plugins/store/hook-guidance*.json` for abandoned `-writer-` claims (`0`, dead PID, or expired lease) while keeping live-PID claims active.

Flags: `--repo <dir>` (default `.`), `--claude-config-dir <dir>` (default `CLAUDE_CONFIG_DIR` or `~/.claude`), `--json`, `--help`.
Exit codes: `0` all checks pass; `1` one or more diagnostic issues found; `2` fail-closed CLI usage error, missing `--repo` directory, or unreadable/malformed JSON config or store.

## Validate and test

```bash
claude plugin validate plugins/doctor
node --test plugins/doctor/doctor.test.mjs
```
