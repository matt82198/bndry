# `.bndry/` State and Configuration Schema (v1)

Single-writer contract for workspace configuration and runtime state stored under `.bndry/` and `.bndry/state/` across `@bndry.dev/*` plugins. Rows below distinguish **shipped** packages on `main` today from **planned** Wave-1 packages that this contract gates.

## 1. Core Invariants

- **Zero-`STATE.md` cold boot:** Every shipped and planned plugin operates on a fresh checkout with no `STATE.md`, no `MEMORY.md`, and no `.bndry/` directory. Missing default configs select safe defaults.
- **Schema versioning (shipped vs planned):** On `main` today, shipped `.bndry/output-cap.json` is key-validated without a `schemaVersion` field, and shipped `.bndry/leases/leases/*.lease.json` writes `"v": 1` (defaulting omitted `v` to `1`). Planned `.bndry/` and `.bndry/state/` schemas below require `"schemaVersion": 1` (or `"v": 1`), and new Wave-1 readers (`B-20`) must fail closed (`deny` or exit `2`) on unknown versions while treating omitted `schemaVersion` in hand-authored config as `1`.
- **Fail closed on corruption or explicit overrides:** Unreadable files, malformed JSON/JSONL, or a missing explicitly configured `BNDRY_*` override path return `deny` (hooks) or exit `2` (CLIs), never silent fallback to `off` or `allow`.
- **Single-writer subpaths:** Every subpath below has at most one writer package. Other packages may read or protect it (for example, protecting `.bndry/model-lever.json` and `.bndry/state/task-ladder.jsonl` via `@bndry.dev/trust-boundary` `protectedPaths`), never mutate it.
- **Atomicity and locking:** JSON snapshots replace atomically via exclusive temp file (`openSync(tmp, "wx")`, `fsyncSync`, `renameSync`). JSONL ledgers append complete `\n`-terminated objects under PID-checked `wx` lockfiles; never use experimental `node:sqlite` sidecars.
- **UTF-8, BOM, and path normalization:** All files are UTF-8. Target contract requires user-authored JSON config parsers to strip a leading UTF-8 BOM (`U+FEFF`) before `JSON.parse`: on `main` today, `@bndry.dev/gate-inventory` enforces BOM stripping (`cli/gate-inventory.mjs:984`), while four earlier shipped plugins (`output-cap`, `secret-scanner`, `maps`, `hook-guidance`) predate this rule and are tracked as known failures (`todo`) in `tests/cross-plugin-contracts.test.mjs`. Stored repo paths use forward-slash NFC repo-relative form resolved after symlinks (`realpath` before `..`).
- **Host settings boundary:** `.bndry/` owns bndry workspace config and state only. Host `.claude/settings*.json` keys (including host-managed keys such as `allowManagedHooksOnly` or `onFailure`) belong to the host and are never written into `.bndry/` or assumed present without verification.

## 2. Single-Writer Subpath Registry

| Subpath | Status | Env Override | Single Writer | Readers | Absent Default |
|---|---|---|---|---|---|
| `.bndry/output-cap.json` | shipped | `BNDRY_OUTPUT_CAP_CONFIG`, `BNDRY_READ_CAP_CONFIG` | Operator (`@bndry.dev/output-cap`) | `@bndry.dev/output-cap` | `mode: "off"` |
| `.bndry/output-cap-archives/<session>/`, `.bndry/{output-cap,read-cap}.jsonl` | shipped | `BNDRY_OUTPUT_CAP_ARCHIVE_DIR` | `@bndry.dev/output-cap` | `@bndry.dev/output-cap` | Created on active cap |
| `.bndry/leases/{leases/<sha256>.lease.json,locks/,log/}` | shipped | `BNDRY_LEASE_DIR`, `BNDRY_REPO_ROOT` | `@bndry.dev/file-leases` | `@bndry.dev/file-leases`, `@bndry.dev/doctor` (planned) | No active leases |
| `.bndry/LANE-CONTRACT-MIN.md` | planned | — | `@bndry.dev/lane-contract` (`init` / operator) | `@bndry.dev/lane-contract` | Opt-in contract pointer |
| `.bndry/lane-contract.json` | planned | `BNDRY_LANE_CONTRACT_CONFIG` | Operator (`@bndry.dev/lane-contract`) | `@bndry.dev/lane-contract` | Built-in `1200 B` fast-tier defaults |
| `.bndry/briefs/<id>.md`, `.bndry/progress/<id>.md` | planned | — | Operator / owning lane (`@bndry.dev/lane-contract`) | `@bndry.dev/lane-contract` | Created per dispatch |
| `.bndry/model-lever.json` | planned | `BNDRY_MODEL_LEVER` | `@bndry.dev/model-ladder` CLI | `@bndry.dev/model-ladder` | `defaultModel: "haiku"`, `maxModel: "haiku"` |
| `.bndry/state/task-ladder.jsonl` | planned | `BNDRY_TASK_LADDER_LEDGER` | `@bndry.dev/model-ladder` CLI | `@bndry.dev/model-ladder` | Empty (0 prior failures) |
| `.bndry/state/dispatch-ledger.jsonl` | planned | `BNDRY_DISPATCH_LEDGER` | `@bndry.dev/model-ladder` | `@bndry.dev/model-ladder` | Empty (0 prior dispatches) |
| `.bndry/state/headless-allowances.jsonl` | planned | `BNDRY_HEADLESS_LOG` | `@bndry.dev/model-ladder` | `@bndry.dev/model-ladder` | Empty |
| `.bndry/lane-lifecycle.json` | planned | `BNDRY_LANE_LIFECYCLE_CONFIG` | Operator (`@bndry.dev/lane-lifecycle`) | `@bndry.dev/lane-lifecycle` | `haikuMaxContextTokens: 100000`, `handbackEvidenceMode: "shadow"` |
| `.bndry/state/usage-cursors/<id>.json` | planned | — | `@bndry.dev/lane-lifecycle` | `@bndry.dev/lane-lifecycle` | Offset `0` |
| `.bndry/state/pileon/{decisions,overrides}.jsonl` | planned | — | `@bndry.dev/lane-lifecycle` | `@bndry.dev/lane-lifecycle` | Empty |
| `.bndry/state/handbacks/{index.jsonl,<agent>-<sha12>.md}` | planned | — | `@bndry.dev/lane-lifecycle` | `@bndry.dev/lane-lifecycle` | Empty |
| `.bndry/trust-boundary-denials.jsonl` | planned | — | `@bndry.dev/trust-boundary` | `@bndry.dev/trust-boundary` (`verify`) | Empty hash chain |

Shipped root repo configs remain at repository root: `.bndry-gate-inventory.json` / `.bndry-gate-allowlist.json` (`@bndry.dev/gate-inventory`) and `.bndry-secret-scanner.json` (`@bndry.dev/secret-scanner`). Shipped Claude Code workspace files remain under `.claude/`: `.claude/hook-guidance.json`, `.claude/failure-guidance.json`, `.claude/hook-guidance-wal.jsonl` (`@bndry.dev/hook-guidance`), and `.claude/maps.json` (`@bndry.dev/maps`).

## 3. Canonical Record Shapes (`shipped` validated against code; `planned` v1 contract)

### `.bndry/output-cap.json` (`shipped`)
```json
{"mode":"on","max_chars":20000,"ratio_b":0.5,"archive_dir":".bndry/output-cap-archives","scope":"all","ledger_path":".bndry/output-cap.jsonl","read_cap":{"mode":"on","max_bytes":30000,"read_line_cap":400,"exempt_basenames":[],"max_bytes_by_ext":{".json":131072}}}
```

### `.bndry/leases/leases/<sha256>.lease.json` (`shipped`)
```json
{"v":1,"leaseId":"00000000-0000-4000-8000-000000000001","path":"src/app.js","owner":"session-a","createdAtMs":1766534400000,"updatedAtMs":1766534400000,"ttlSeconds":300,"expiresAtMs":1766534700000}
```

### `.bndry/model-lever.json` (`planned`)
```json
{"schemaVersion":1,"defaultModel":"haiku","maxModel":"haiku","expiresAt":"2026-12-25T00:00:00.000Z","reason":"default fast tier","factoryHaikuOnly":false,"requireHeadlessForBuild":false,"headlessCommands":["codex exec"]}
```

### `.bndry/state/task-ladder.jsonl` (`planned`, one object per line)
```json
{"schemaVersion":1,"ts":"2026-12-24T00:00:00.000Z","task_id":"task-1","model":"haiku","outcome":"fail","source":"gate","reason":"unit test failed","evidence_path":".bndry/progress/task-1.md","session_id":"session-a"}
```

### `.bndry/state/dispatch-ledger.jsonl` (`planned`, one object per line)
```json
{"schemaVersion":1,"ts":"2026-12-24T00:00:00.000Z","task_id":"task-1","model":"haiku","session_id":"session-a"}
```

### `.bndry/state/handbacks/index.jsonl` (`planned`, one object per line)
```json
{"schemaVersion":1,"ts":"2026-12-24T00:00:00.000Z","agent_id":"a0123456789abcdef","status":"DONE","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","bytes":0,"path":".bndry/state/handbacks/a0123456789abcdef-e3b0c44298fc.md"}
```

### `.bndry/trust-boundary-denials.jsonl` (`planned`, one object per line)
```json
{"v":1,"seq":1,"ts":"2026-12-24T00:00:00.000Z","tool":"Edit","reason":"protected path","prevHash":"0000000000000000000000000000000000000000000000000000000000000000","hash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
```
