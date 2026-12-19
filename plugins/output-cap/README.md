# output-cap (`v0.1.0`)

Lossless `PostToolUse` shell output capping with SHA-256 verified disk archives, a `PreToolUse` `Read` size guard, and deterministic session `ab` bucketing. Zero runtime dependencies, no network, Ubuntu and Windows.

Source commit: `e37e912121cde7f597482edb01eef49851c8a357`.

## What it does

- **PostToolUse output cap (`hooks/post-tool-use.mjs`, `tool.call`).** Output at or below `max_chars` passes through byte-identical with no archive created. Output over `max_chars` is archived whole to disk (atomic temp write, rename, and post-write byte-size + SHA-256 read-back verification) and replaced with a 60% head / 40% tail slice on whole lines plus an archive pointer carrying the path, byte count, line count, SHA-256, and a bounded read hint. Lines exceeding 2000 UTF-8 bytes also get a `.wrapped.txt` reading view without splitting multi-byte UTF-8 characters.
- **No byte is ever lost.** Any archive failure—unwritable archive directory, short write, or post-write SHA-256/size mismatch—deletes any partial file and returns the full original output inline with a single diagnostic footer explaining why archiving failed.
- **PreToolUse Read size guard (`hooks/pre-tool-use-read.mjs`, `tool.check`).** Refuses unbounded whole-file `Read` calls above `max_bytes` and points the caller to a bounded `Grep` + `Read` (`offset` and `limit <= 400`) recipe. Resolves symlinks so symlink aliases cannot bypass size or extension rules.
- **Fail-closed config reporting.** An absent default config file is `off`. An unreadable or malformed config file (or a missing explicitly configured path) is reported in one clear line on stderr—never silently defaulted to `off`.

## Configuration

Default config path: `<cwd>/.bndry/output-cap.json` (override with `BNDRY_OUTPUT_CAP_CONFIG` for output-cap, or `BNDRY_READ_CAP_CONFIG` for read-cap).

```json
{
  "mode": "on",
  "max_chars": 20000,
  "ratio_b": 0.5,
  "archive_dir": ".bndry/output-cap-archives",
  "scope": "all",
  "ledger_path": ".bndry/output-cap.jsonl",
  "read_cap": {
    "mode": "on",
    "max_bytes": 30000,
    "ratio_b": 0.5,
    "read_line_cap": 400,
    "exempt_basenames": [],
    "max_bytes_by_ext": {
      ".json": 131072
    }
  }
}
```

- `mode`: `"off"`, `"on"`, or `"ab"`.
- `max_chars`: positive integer character budget for the head/tail preview (required when `mode` is `"on"` or `"ab"`).
- `archive_dir`: directory for verified archives (relative paths resolve from `cwd`; defaults to `.bndry/output-cap-archives`, overridable via `BNDRY_OUTPUT_CAP_ARCHIVE_DIR`).
- `ratio_b`: optional number in `[0, 1]` for `"ab"` mode (defaults to `0.5`).
- `scope`: `"all"` (default) or `"subagents"`.

## A/B mode and measurement

In `mode: "ab"`, each `session_id` is bucketed deterministically by hashing `session_id` with SHA-256 and comparing the first 32 bits divided by `2^32` against `ratio_b`. Sessions below `ratio_b` land in arm `B` (capped); the rest land in arm `A` (control, passed through unchanged). A session keeps the same arm across calls.

What is measured: when `ledger_path` is configured (or defaulted under `<cwd>/.bndry/`), each active call appends one JSONL row recording `ts`, `session_id`, `mode`, `arm`, `chars` (or `bytes` for Read), `capped` (or `decision`), `omitted`, `max_chars` (or `max_bytes`), and `error` if any. No command text, file contents, or secrets are written to the ledger.

**No token or cost saving figure is claimed without a measurement.** Run your own workload in `ab` mode and compare arm `A` against arm `B` from the recorded ledger before claiming any reduction.

## Register as Claude Code command hooks

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node ./node_modules/@bndry.dev/output-cap/hooks/post-tool-use.mjs",
            "timeout": 15
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Read",
        "hooks": [
          {
            "type": "command",
            "command": "node ./node_modules/@bndry.dev/output-cap/hooks/pre-tool-use-read.mjs",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install output-cap@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/output-cap` is packaged for npm and not published to npm yet. Install from the `bndry` marketplace above or load a local checkout (`claude --plugin-dir ./plugins/output-cap`) until the first npm release is published.

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/output-cap
node --test plugins/output-cap/output-cap.test.mjs
```
