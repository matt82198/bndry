# secret-scanner (`v0.1.0`)

Fail-closed secret and credential scanner for Claude Code and git hooks. Zero runtime dependencies, no network access.

## Upstream provenance

`vendor/secret_scan.py` is vendored byte-for-byte from `matt82198/aesop`:

- **Commit SHA:** `ab5526afb23f94c89d92d0ef740eb76d75c68954` (`origin/main`)
- **Source path:** `tools/secret_scan.py`
- **File SHA-256:** `541f65bf4162a5b3f7774ae39e8978ebe6afe51eb540504ebafce88c483589ea`

No JavaScript port is shipped in `v0.1.0`. A thin Python runner (`bin/scan-runner.py`) imports `vendor/secret_scan.py` untouched, clears its upstream repo-specific redaction exemption at runtime, applies optional consumer repo config, and enforces pre-push zero-file fail-closed checks.

## Prerequisites

- **Node.js 20+** (for the launcher CLI and Claude Code hook integration)
- **Python 3.8+** (`python3` or `python` on `PATH`) — if Python 3 is missing, the launcher exits non-zero with one clear error line and never reports a clean pass.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install secret-scanner@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/secret-scanner` is built by CI and not published to npm yet. Use the marketplace or run the local launcher directly until it is.

## Three entry points

1. **Claude Code `PreToolUse` hook (`hooks/hooks.json` + `hooks/register.js`)**
   - Intercepts `Bash` and `PowerShell` calls invoking `git commit` or `git push`.
   - Blocks hook-bypass flags (`--no-verify`, `git commit -n`, `core.hooksPath`, `HUSKY=0`).
   - Runs `--staged` before `git commit` (and also scans modified tracked files for `git commit -a`/`-am`, or requires splitting `git add ... && git commit` into separate commands) and `--range` before `git push`.
2. **Git `pre-commit` hook**
   ```bash
   bndry-secret-scanner pre-commit
   ```
   Scans staged git index blobs (`git show :<path>`), catching edit-after-stage bypasses. Fails closed on `0` staged files (`EMPTY-INDEX`), unreadable blobs, over-cap blobs, or findings.
3. **Git `pre-push` hook**
   ```bash
   bndry-secret-scanner pre-push
   ```
   Reads git pre-push ref tuples from stdin, computes `<remote-sha>..<local-sha>` (or merge-base against the remote default branch `origin/HEAD`, `origin/main`, `origin/master` for new branches), and scans every blob introduced by every commit in range (`git cat-file blob`), catching edit-after-commit and add-then-remove bypasses. Fails closed when a range has commits but `0` files scanned, on TTY/malformed stdin, or on any scan error.

To install both git hooks into the current repository (worktree-aware, refuses to overwrite non-bndry hooks without `--force`):

```bash
bndry-secret-scanner install-hooks
```

## Optional consumer config

Place an optional `.bndry-secret-scanner.json` at your repository root:

```json
{
  "maxScanBytes": 16777216,
  "redactionSourceFiles": [],
  "ignorePaths": []
}
```

- `maxScanBytes`: positive integer byte cap per file/blob (default 16 MiB). Files over the cap fail closed.
- `redactionSourceFiles`: repo-relative paths allowed to downgrade `connection_string` regex definitions to `ALLOWED-REDACTION-SOURCE` (default `[]`).
- `ignorePaths`: repo-relative paths skipped during scanning (cannot include `..`, absolute paths, or `.env*` files).

Malformed JSON, unknown keys, or invalid field types fail closed (exit 2).

## Fail-closed guarantees

- Findings print masked values only (first 4 characters + `***`).
- `--staged` fails closed on `0` staged files and always prints the scanned-file count on clean runs.
- `pre-push` fails closed when commits exist in range and `0` files were scanned.
- Missing Python 3, unreadable blobs/files, bad git refs, and over-cap blobs always exit non-zero.

## Intentionally excluded from v0.1.0

- JavaScript port of `secret_scan.py`
- Branch-protection policy, audit ledger, and non-scanner pre-push gates
- Upstream repository allowlists or hardcoded paths

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/secret-scanner
claude plugin test plugins/secret-scanner
```
