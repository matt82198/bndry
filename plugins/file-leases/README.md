# `@bndry.dev/file-leases`

Atomic filesystem file-path leases for parallel coding agents. Zero runtime dependencies, Node-only, no network.

Claims use a per-path lock and publish complete lease records by atomic rename, so at most one concurrent claimant can win. Path identities are canonicalized to a single host-independent form (forward slashes, NFC Unicode, case-folded by default), so `C:\Repo\A.ts` and `c:/repo/a.ts` map to the same lease on Windows and Linux.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install file-leases@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/file-leases` is built and pack-verified by CI and not published to npm yet. Use the marketplace or run the local checkout directly until a GitHub Release publishes it through `.github/workflows/publish.yml`.

Once published to npm, load it directly in one session:

```bash
npm install --save-dev @bndry.dev/file-leases
claude --plugin-dir ./node_modules/@bndry.dev/file-leases
```

## CLI (`bndry-lease`)

```bash
# Claim one or more paths (default TTL: 300s)
bndry-lease claim src/app.ts --owner session-1 --ttl 300 --json

# Extend a live lease you own (by path or leaseId)
bndry-lease renew src/app.ts --owner session-1 --ttl 300 --json

# Release a lease you own (by path or leaseId)
bndry-lease release src/app.ts --owner session-1 --json

# List live leases (pass --all to include expired)
bndry-lease list --json
```

Environment variables:

- `BNDRY_LEASE_DIR` selects a custom lease store. Without an explicit root, a custom store uses absolute keys.
- `BNDRY_REPO_ROOT` sets the root for repo-relative keys and the default `.bndry/leases` directory. With neither setting, the CLI and guards search upward for the nearest `.git` file or directory. Outside Git, set either variable to the same absolute path in each session. Without a shared location the CLI reports an error and the guards deny writes.
- `BNDRY_LEASE_OWNER`: default `--owner` value if omitted on the command line.

Exit codes:

- `0`: success
- `1`: lease conflict (prints the current holder and ISO expiry timestamp)
- `2`: usage, ownership mismatch, unknown lease, or expired lease on `renew`
- `3`: fail-closed store error (unreadable directory or corrupt lease record)

## Claude Code `PreToolUse` Hook

`@bndry.dev/file-leases` ships both a Claude Code plugin module (`hooks/register.js`) and a standalone `PreToolUse` command hook (`hooks/pre-tool-use.mjs`).

To wire the standalone `PreToolUse` hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "node ./node_modules/@bndry.dev/file-leases/hooks/pre-tool-use.mjs"
          }
        ]
      }
    ]
  }
}
```

Behavior:

- `Edit` and `Write` on a path leased by another session are denied with the holder, the ISO expiry timestamp, and the `bndry-lease claim` command.
- The caller's owner ID is taken from Claude Code's `session_id`.
- Edits by the lease owner and writes to unleased or expired paths defer to normal permissions.
- When checking leases, the sandbox needs `stat` to return `realPath` for the target or its nearest existing ancestor. If it cannot resolve the path, the guard denies the write.
- An unreadable or corrupt lease store denies (fail closed).

## Out of scope in v0.1

- **SQLite backend**: intentionally omitted from v0.1. Copying a live SQLite database file without its WAL sidecar previously caused data loss; a SQLite backend belongs in a later version with dedicated WAL-safety tests.
- **Multi-box coordination, failover, and MCP server**: omitted from v0.1 to keep the initial package small, zero-dependency, and focused on the atomic filesystem claim log.

## Validate and test

```bash
node --test plugins/file-leases/file-leases.test.mjs
claude plugin validate plugins/file-leases
```
