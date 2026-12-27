# secret-scanner (`v0.1.0`)

Fail-closed secret and credential scanner for Claude Code and git hooks. Zero runtime dependencies, no network access.

## Upstream provenance

`vendor/secret_scan.py` is based on `matt82198/aesop`:

- **Commit SHA:** `ab5526afb23f94c89d92d0ef740eb76d75c68954` (`origin/main`)
- **Source path:** `tools/secret_scan.py`
- **Upstream SHA-256:** `541f65bf4162a5b3f7774ae39e8978ebe6afe51eb540504ebafce88c483589ea`
- **Patched SHA-256:** `408ee521dc1083ab9d949898ae09caafb98585f3c2a5992bfd9c4ec68d94c4de`

The local patches read history by blob ID, count allowed findings, preserve filesystem names, limit placeholder checks to credential values and raise `ScanError` when the binary check cannot read a file. The Python runner (`bin/scan-runner.py`) clears the upstream redaction exemption, applies consumer configuration and enforces file counts.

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

### Enable content scanning in each repository

The marketplace install enables the command guard. **Install both Git hooks in each repository to scan content.** Set `PLUGIN_DIR` to the absolute path of the installed plugin or a local copy of `plugins/secret-scanner`. Keep that directory available after installation.

```bash
node "$PLUGIN_DIR/bin/bndry-secret-scanner.mjs" install-hooks
```

The installer supports worktrees and refuses to overwrite other hooks without `--force`. Run it again if you move the plugin.

## What runs and when

- **Claude Code** loads `hooks/register.js` in process. The Bash and PowerShell guard checks Git arguments, blocks hook overrides and unknown aliases, and requires separate staging and commit commands. It runs no subprocesses. In a Windows Node 24 test, 100 calls to `tool.check` averaged under 0.1 ms per call with a stub downstream decision.
- **Git pre-commit** scans the staged index blobs. An empty index, unreadable or oversized objects, and findings block the commit. To check the current index manually, run
  ```bash
  node "$PLUGIN_DIR/bin/bndry-secret-scanner.mjs" pre-commit
  ```
- **Git pre-push** supplies ref tuples on stdin. The hook checks each introduced blob across all commits in each range, including content removed by a later commit. New branches use a remote merge base when available. Malformed tuples, scan errors, and nonempty ranges with zero files scanned block the push. To replay saved tuples, run
  ```bash
  node "$PLUGIN_DIR/bin/bndry-secret-scanner.mjs" pre-push < ref-tuples.txt
  ```

The optional `pretooluse` CLI accepts a JSON event on stdin for a full preflight scan. It emits a denial on failure and no decision on success or unrelated calls. It can take longer than a command hook timeout, so the plugin leaves automatic content scanning to Git, which waits for the hooks to finish.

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
