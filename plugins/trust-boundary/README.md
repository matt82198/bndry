# trust-boundary (`v0.1.0`)

A fail-closed `PreToolUse` trust boundary for Claude Code that protects your guardrails from being edited in place, bypassed, or pushed around. Pure Node ESM, zero dependencies, no network.

## What it enforces

1. **Guardrail files (`guardrail-file-write`).** Denies `Edit`, `Write`, `NotebookEdit`, and shell writes (`Bash` / `PowerShell`) to protected guardrail paths (`.claude/hooks`, `.claude/settings.json`, `.claude/settings.local.json`, `.git/hooks`, plus any paths listed in `.bndry-trust-boundary.json`) in a primary checkout or on the default branch. Allows edits to tracked guardrail files in a linked git worktree checked out on a non-default feature branch. Shared `.git/hooks` writes are always denied.
2. **Bypass flags & settings writes (`bypass-*`).** Denies `git --no-verify`, `git commit -n` (and combined short flags such as `-nm`, while keeping `git push -n` and `git log -n` allowed), `core.hooksPath` overrides (`git -c`, `git config`, `GIT_CONFIG_*`), hook-skipping environment variables (`HUSKY=0`, `HUSKY_SKIP_HOOKS`, `SKIP_SIMPLE_GIT_HOOKS`, `LEFTHOOK=0`), force pushes (`--force`, `-f`, `--force-with-lease`, `+refspec`), `gh pr merge --admin`, bare `gh pr merge --auto`, `git -c` push/alias redirect overrides, and GitHub repository/branch-protection write calls (`gh repo edit|delete|rename|archive|unarchive`, `gh api` / `curl` / `wget` / `Invoke-RestMethod` write methods to settings endpoints, and GraphQL settings mutations).
3. **Default branch protection (`default-branch-commit`, `default-branch-push`).** Detects the repository default branch dynamically (`origin/HEAD`, unique `origin/main|master`, `init.defaultBranch`, or local branch inspection — never hardcoded to `main`) and denies `git commit` and `git push` targeting it. Feature-branch commits and pushes pass.
4. **Hash-chained denial log & verifier.** Appends every denial to a SHA-256 hash-chained JSONL log (`.bndry/trust-boundary-denials.jsonl` by default, lock-serialized) and ships a `verify` CLI command that reports the first broken link.
5. **Actionable, fail-closed denials with no escape token.** Every denial states the rule name, why it exists, and the safe command shape that passes. Unparseable stdin, missing/non-existent `cwd`, invalid config, unresolvable git state, or internal errors all fail closed with exit code `2`. No escape token is honored in `v0.1.0`.

## How it complements `@bndry.dev/permissions`

`@bndry.dev/permissions` (`v0.1.0`) is an ask-by-default permission guard (`tool.check` returns `ask`, never hard-denying unless a policy ceiling or error occurs) with no git worktree awareness, no dynamic default-branch protection, no `--no-verify` / `core.hooksPath` / `gh --admin` bypass-flag rules, and no persistent hash-chained audit log. `@bndry.dev/trust-boundary` adds hard `PreToolUse` `deny` rules specifically to protect the guardrails themselves and enforce worktree-and-PR discipline, so the two packages complement each other without duplicating rules.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install trust-boundary@bndry --scope user
```

Restart Claude Code afterwards.

`@bndry.dev/trust-boundary` is also packaged for npm via [`publish.yml`](../../.github/workflows/publish.yml) on GitHub Release (not yet published to the npm registry; once published: `npm install --save-dev @bndry.dev/trust-boundary && claude --plugin-dir ./node_modules/@bndry.dev/trust-boundary`).

## Optional configuration

Add `.bndry-trust-boundary.json` at your repository root (or set `BNDRY_TRUST_BOUNDARY_CONFIG`) to protect additional paths or customize the denial log path:

```json
{
  "protectedPaths": [".claude/hooks", ".claude/settings.json", "security/policy.json"],
  "denialLog": ".bndry/trust-boundary-denials.jsonl"
}
```

Invalid or unreadable config files fail closed.

## Verify the denial log

```bash
node plugins/trust-boundary/cli/trust-boundary.mjs verify .bndry/trust-boundary-denials.jsonl
# or via bin:
npx bndry-trust-boundary verify .bndry/trust-boundary-denials.jsonl
```

Exits `0` when the SHA-256 hash chain is intact, or exits `1` and reports the 1-based line number of the first broken link.

## Known shell-write detection limits

Shell-write detection handles redirections, mutating commands (`sed -i`, `tee`, `cp`, `mv`, `rm`, `ln`, `dd`, PowerShell `Set-Content`/`Add-Content`/`Out-File`/`Copy-Item`/`Remove-Item`), `cd`/`Set-Location` tracking, nested `sh -c`/`bash -c`/`pwsh -Command`/`eval`, inline `node -e`/`python -c` writes, quote-split filenames (`set""tings.json`), string concatenation (`'a'+'b'`, `os.path.join`, `Join-Path`), shell variables (`$d/$f`), globs, and worktree-to-primary symlinks.

It does **not** catch:
- Base64, hex, or character-code obfuscated payloads (for example `chr(46)` or `Buffer.from(..., 'base64')`) that never name a protected path in plain or concatenated text.
- Pre-existing external scripts or compiled binaries whose bodies are not inspected.
- Indirect writes performed by a separate local daemon, background service, or network endpoint.

Pair this hook with OS-level permissions and GitHub branch protection for server-side enforcement.

## Out of scope in `v0.1.0`

- Git `pre-push` base-trunk gate execution (`check_branch_policy`, `check_gate_tamper`)
- Static gate-inventory and wiring audits
- Arm-guard / staged-read enforcement hooks
- Override or escape tokens

## Test

```bash
node --test plugins/trust-boundary/trust-boundary.test.mjs
```
