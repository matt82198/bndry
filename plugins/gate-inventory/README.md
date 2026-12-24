# `@bndry.dev/gate-inventory`

Fail-closed dead-gate detector and Claude Code plugin. Verifies that every guardrail script configured in your repository is actually wired to a live invoker — not orphaned, not commented out, and not invoked only by another dead gate.

Zero external dependencies. No network access. Works on Linux, macOS, and Windows.

## Install

As a Claude Code plugin:

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install gate-inventory@bndry
```

As a standalone CLI / npm package (pre-release — `@bndry.dev/gate-inventory` is not yet published on npm; install via the Claude Code marketplace above or a locally packed tarball until the first GitHub Release):

```bash
node ./plugins/gate-inventory/cli/gate-inventory.mjs
```

### What the plugin adds to Claude Code

The plugin appends one fixed reminder to the descriptions of the built-in `Bash`, `PowerShell`, `Edit` and `Write` tools: wire every gate to a live invoker, and run `bndry-gate-inventory` after adding, renaming or removing one. It is on whenever the plugin is enabled, and there is no separate setting; disable the plugin to remove it. The text never varies, but enabling or disabling the plugin changes those tool descriptions, which can invalidate the prompt cache. The plugin does not run the checker for you. The standalone CLI changes no tool descriptions.

## Configuration

Create `.bndry-gate-inventory.json` in your repository root (or pass `--config <path>`):

```json
{
  "gateGlobs": [
    "scripts/gates/**/*.mjs",
    "scripts/gates/**/*.py",
    "hooks/*.js"
  ],
  "documentedGates": [
    "scripts/gates/secret-check.py"
  ]
}
```

- `gateGlobs` (required, non-empty array of strings): repo-relative glob patterns selecting the gate scripts to verify. If no files match `gateGlobs`, the checker fails closed with exit code `2`.
- `documentedGates` (optional array of repo-relative paths): gates documented as active guardrails; each must resolve to a `LIVE` or validly `ALLOWLISTED` gate.
- `allowlist` (optional): either a path to a JSON allowlist file, such as `".bndry-gate-allowlist.json"`, or an inline object `{ "entries": { "<relPath>": { "reason": "<non-empty>" } } }`. If you give a path, create the file first: a missing file fails closed with exit code `2`.

### Allowlist Schema

```json
{
  "entries": {
    "scripts/gates/manual-audit.py": {
      "reason": "Run manually before quarterly releases."
    }
  }
}
```

Every allowlist entry must:
1. Reference an existing, unwired gate matching `gateGlobs` (or `documentedGates`) inside the repository root; deleted files, non-gate files, and already-`LIVE` gates fail as stale with exit code `1`.
2. Provide a non-empty `reason` string (missing or blank reasons fail with exit code `1`).

Unreadable or malformed config, allowlist, or directory/file reads fail closed with exit code `2`. Workspace traversal skips `.git`, `node_modules`, `.venv`, `venv`, and `__pycache__`.

## Invoker Surfaces Checked

A gate is `LIVE` only if it is reachable from at least one live root invoker:

1. **GitHub Actions workflows**: `run:` commands in `.github/workflows/*.yml` and `.github/workflows/*.yaml` (YAML comments and shell `#` comments are stripped).
2. **Git hooks**: non-`.sample` files in `git config --get core.hooksPath` (when configured) or `.git/hooks/` (comments stripped).
3. **`package.json` scripts**: command values under `scripts` (shell `#` comments stripped).
4. **Claude Code settings and hooks**: `hooks` `command` entries in `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks.json`, and `**/hooks/hooks.json`, plus `modules` entries in `hooks.json`.

Transitive wiring is computed via breadth-first reachability from live root invokers only:
- `live invoker -> gateA -> gateB` marks both `gateA` and `gateB` as `LIVE`.
- `deadA -> deadB` and disconnected cycles (`cycA <-> cycB`) remain `DEAD`.
- Mentions in comments, docstrings, or documentation files (`*.md`, `*.txt`, `*.rst`) do not wire a gate.

## CLI Usage & Exit Codes

```bash
bndry-gate-inventory [--root <dir>] [--config <path>] [--allowlist <path>] [--json]
```

| Exit code | Meaning |
| --- | --- |
| `0` | All configured gates and `documentedGates` are `LIVE` or validly `ALLOWLISTED`, with no allowlist errors. |
| `1` | One or more `DEAD` gates, unwired or missing `documentedGates`, or invalid/stale allowlist entries (offending paths are printed). |
| `2` | Fail-closed configuration, JSON parse, I/O, or CLI argument error (including empty `gateGlobs` or zero matched gate files). |

## What It Cannot See

Static reachability analysis has explicit blind spots:

- **Invokers assembled at run time**: dynamically constructed paths, environment-variable indirection, or reflection-based dispatch cannot be resolved statically.
- **Local composite actions, reusable workflows, and external task runners**: local composite actions (`uses: ./.github/actions/...` `action.yml`), reusable workflows invoked via `uses:`, `Makefile`s, or other non-scanned task runners are not scanned unless invoked from a scanned `run:` step.
- **Hooks installed outside the repository**: global git hooks (`~/.config/git/hooks`), user-level `~/.claude/settings.json`, or external CI pipelines outside `.github/workflows/` are outside the scanned repository root.
- **In-code string literals vs. execution sinks in general-purpose languages**: non-executing shell commands (`echo`, `cat`, `rm`, `chmod`, output redirections `>`, etc.) are filtered out, whereas during transitive scanning of already-`LIVE` JS/TS/Python/PowerShell gates, path literals in data tables (common in table-driven gate runners) are treated as references without interprocedural dataflow analysis.
- **Conditional or disabled triggers**: a workflow step gated behind `if: false` or an unscheduled manual trigger still appears in `.github/workflows/*.yml` and is treated as a root invoker.
- **Runtime success**: this tool verifies that a gate is wired into an invoker, not that the gate enforces its policy correctly when executed.

## Provenance

Extracted and generalized from upstream commit `ab5526afb23f94c89d92d0ef740eb76d75c68954` (`tools/gate_inventory.py`, `tools/verify_gates_wired.py`).

## License

MIT
