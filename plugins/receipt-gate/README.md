# receipt-gate (`v0.1.0`)

Offline signed test receipts bound to `git rev-parse HEAD^{tree}` and verified against the base branch's keyring. Zero npm runtime dependencies, stdlib-only for HMAC-SHA256, optional Ed25519 via Python's `cryptography`, no network calls.

- **`emit`** — Runs your configured test command(s) inside a detached throwaway worktree pinned to the single resolved `HEAD` commit (scrubbing git repo-override variables `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_PREFIX`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, and `GIT_SUPER_PREFIX`, plus signing secrets `RECEIPT_GATE_KEY` and `RECEIPT_GATE_HMAC_SECRET`; other `GIT_*` variables remain inherited), enforces a per-part `--timeout` (default `600`s, killing the entire test process tree and exiting `2` on timeout), verifies the caller repo (HEAD, index, status, and dirty/untracked file contents) is untouched, and **only on exit 0** writes a signed receipt bound to `git rev-parse HEAD^{tree}`. Binding to the git tree is the point: squash merges rewrite commit SHAs and break commit ancestry, while the tree hash survives.
- **`verify`** — 100% offline. Recomputes `git rev-parse <head>^{tree}` from the checkout, checks freshness against `--base-ref`, requires every `--required` part to have `exit_code == 0` and integer `test_count >= 1` (rejecting zero-test and uncounted no-op runs with exit `1`; `--allow-uncounted` opts in for non-standard runners that omit counts while still rejecting `test_count == 0`), checks `command_sha256` against committed `.receipt-gate.json` (`--base-ref` first, falling back to `--head` only when `--require-config` is not set; `--require-config` enforces `--base-ref` strictly and disables `--head` fallback), and loads Ed25519 public keys **strictly from git objects on the base branch tree** (`<base-ref>:<keyring-path>`), never from the pull request head or working tree. A missing receipt, tampered receipt, wrong tree, unknown signer, head-supplied keyring, or unreadable keyring all exit non-zero.
- **Node launcher (`bin/receipt-gate.mjs`)** — Cross-platform (Ubuntu and Windows) CLI that locates `python3` or `python` on `PATH` and exits non-zero with one clear line if Python 3 is absent.
- **Claude Code hook (`tool.describe`)** — Adds concise fail-closed receipt-gate guidance to core `Bash` and `PowerShell` tools.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install receipt-gate@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/receipt-gate` is built and pack-verified by CI and not published to npm yet. Use the marketplace or run the local checkout directly until a GitHub Release publishes it through `.github/workflows/publish.yml`.

Once published to npm, install it directly:

```bash
npm install --save-dev @bndry.dev/receipt-gate
```

## CLI usage

### 1. Emit a signed receipt (HMAC-SHA256, stdlib only)

```bash
export RECEIPT_GATE_HMAC_SECRET="<shared-secret>"
npx receipt-gate emit --repo . --out receipt.json --base-ref origin/main -- python3 -m unittest
```

Or configure `.receipt-gate.json` in your repository root (`{"testCommand": ["npm", "test"]}` or `{"parts": {"test": ["npm", "test"]}}`). If any test command exits non-zero, no receipt file is written and `emit` exits `1`.

### 2. Emit and verify with Ed25519 (optional `cryptography`)

```bash
# Generate a throwaway keypair (keep the private key outside the repo; never commit it)
npx receipt-gate keygen --private /tmp/signer.pem --public .bndry/receipt-gate/keyring/signer.pub
# Commit .bndry/receipt-gate/keyring/signer.pub to your BASE branch (e.g. main)

# Emit a receipt on a feature branch
npx receipt-gate emit --repo . --out receipt.json --scheme ed25519 --key /tmp/signer.pem --base-ref origin/main -- npm test

# Verify offline (reads keyring strictly from origin/main, never from HEAD)
npx receipt-gate verify --receipt receipt.json --repo . --head HEAD --base-ref origin/main --required test --keyring-path .bndry/receipt-gate/keyring
```

## GitHub Actions workflow template

Copy `templates/verify-receipt.yml` to `.github/workflows/verify-receipt.yml`, commit your trusted `.bndry/receipt-gate/keyring/*.pub` key(s) and `.receipt-gate.json` on your base branch (`main`), and wire your receipt artifact into `RECEIPT_FILE`.

**Use Ed25519 only for `pull_request` workflows (never HMAC-SHA256).** A `pull_request` workflow runs the merged workflow YAML from the PR branch, so exposing a symmetric `RECEIPT_GATE_HMAC_SECRET` via repository Actions secrets allows any same-repo PR author to edit the workflow, read the secret, and forge valid `hmac-sha256` receipts. `templates/verify-receipt.yml` wires zero Actions secrets, verifies asymmetric Ed25519 signatures strictly against `origin/<base>:.bndry/receipt-gate/keyring`, and passes `--require-config` so `.receipt-gate.json` must come from `origin/<base>` rather than the PR head. Reserve `hmac-sha256` for trusted local or non-PR-editable environments only.

### Three GitHub Actions traps to know before enabling branch protection

1. **Workflow-level skips block merges; job-level `if:` skips silently satisfy required checks.** When workflow-level filters (`paths`, `branches`, or `[skip ci]`) prevent a workflow from running at all, no check is reported and the required status check stays **Pending**, blocking merges. Conversely, when a workflow runs but a required job is skipped by a job-level `if:` condition (or because an upstream `needs:` job was skipped), GitHub treats the skipped job as **Success** for branch protection—allowing a pull request to merge without running `verify`. Run the `verify-receipt` job unconditionally on every `pull_request` event.
2. **A `workflow_dispatch` run does not satisfy branch protection.** Manually dispatching a workflow does not attach its status check to a pull request's required check suite; only the matching `pull_request` event satisfies PR branch protection.
3. **Pull requests opened with the Actions `GITHUB_TOKEN` trigger no checks.** GitHub suppresses recursive workflow runs for PRs created by the default `GITHUB_TOKEN`; PRs must be opened by a user, PAT, or GitHub App token for required checks to run.

## Out of scope for v0.1.0

v0.1.0 is strictly offline `emit` and `verify`. The following components are intentionally excluded from v0.1.0:

- `receipt_flush.py`, `receipt_autoflush.py`, and `receipt_agreement.py`
- Any transport that writes receipts to GitHub (check-runs, commit comments, or spool flushing)

## Upstream provenance

Vendored and adapted from `matt82198/aesop` at `origin/main` commit `ab5526afb23f94c89d92d0ef740eb76d75c68954` (stripped of repo-specific paths, signer names, matrix definitions, and GitHub transports):

| Source path (`matt82198/aesop` `origin/main`) | SHA-256 |
| --- | --- |
| `tools/receipt_common.py` | `d789826c36785061bf0d6fa57b33c424c60537b8186c1989b303c203cf490907` |
| `tools/emit_receipt.py` | `e4f96c866b7b99537331f5d05dc234044556d41ac5192257d18967bcc95cf55a` |
| `tools/verify_receipt.py` | `e2bf857a75f4ce7b38b89ca9bbc8ff199baadcbffa69218737f4a9f7d207543c` |
| `.github/workflows/verify-receipt.yml` | `47368d9938a577504e96c5a5eef24038a019d3ae737114ba255b5f2b0c2dd70f` |

(`docs/RECEIPT-GATE.md` was absent at `ab5526afb23f94c89d92d0ef740eb76d75c68954` and is not cited.)

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/receipt-gate
claude plugin test plugins/receipt-gate
node --test tests/receipt-gate.test.mjs
```
