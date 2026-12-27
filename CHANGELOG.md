# Changelog

## [0.7.2] - Unreleased

- `hook-guidance` 0.7.2 keeps recording candidates when a stored timestamp is malformed.
- `maps` 0.1.1 and `hook-guidance` 0.7.2 read JSON configuration files saved with a leading UTF-8 byte order mark. Malformed JSON still fails validation.
- Seven plugins join the marketplace at 0.1.0. `file-leases` coordinates edits, `secret-scanner` checks staged and committed files, `output-cap` archives long shell output, and `gate-inventory` finds checks that never run.
- For subagents, `lane-contract` checks dispatch instructions, `lane-lifecycle` limits context and turns, and `model-ladder` controls model selection.
- `permissions` and `review-workflow` remain at 0.1.0.

## [0.7.1] - 2026-12-15

Packaging and naming. No behavior change in any `register.js`.

- The repository is now `matt82198/bndry` (formerly `matt82198/hook-guidance`). GitHub redirects the old address.
- The marketplace is named `bndry`. Plugins install as `<plugin>@bndry`.
- `review-workflow` is now listed in the marketplace. Its README already told people to install it, but the listing was missing, so the command failed.
- The `hook-guidance` listing no longer advertises worker routing and PR review, which moved out of that plugin in 0.7.0.
- Every plugin now builds an npm package: `@bndry.dev/hook-guidance`, `@bndry.dev/permissions`, `@bndry.dev/maps`, `@bndry.dev/review-workflow`. Each tarball holds six files and no dependencies, and CI installs each one alone and runs its tests.
- `permissions`, `maps` and `review-workflow` ship their own `LICENSE`.
- Added `tests/marketplace-packs.test.mjs`, `scripts/pack-verify.mjs`, `REVIEW.md` and `docs/ARCHITECTURE.md`.
- `publish.yml` checks and packs all four plugins and publishes only from a release. The first release can use a short-lived `NPM_BOOTSTRAP_TOKEN` secret to create the packages; after that, publishing is through npm trusted publishing.
- Replaces the older `@matt82198/hook-guidance@0.6.1` package on npm with the four `@bndry.dev/*` packages.

## [0.7.0] - 2026-12-14

Marketplace release. Not published to npm.

- `hook-guidance`: structured command failure guidance. Shipped defaults and `.claude/failure-guidance.json` append known command shapes to `Bash` and `PowerShell`, and remediation blocks to matching nonzero exits. Unmatched failures are kept as sanitized candidates, and `npm run intake` promotes them.
- `hook-guidance`: subjective PR review, worker routing and hard-stop prose removed. That guidance moved to the opt-in `review-workflow` plugin.
- `hook-guidance`: learning from repeated denials now writes a hash-chained write-ahead log, with verified storage, per-workspace isolation, bounded retention (128 entries, 56 KiB), writer fencing and crash recovery, and rejection of marker-only rules and damaged overlaps.
- `permissions` `0.1.0`: ask-by-default `tool.check` guard, denial memory and narrow-rule coaching.
- `review-workflow` `0.1.0`: opt-in review and dispatch hints.
- `maps` `0.1.0`: deferred map discovery on `Agent` and `Task`.

## [0.6.1] - 2026-12-12

- Agent, Task, Bash and PowerShell now share guidance on choosing headless workers and recording decisions, failures and handbacks when a project uses a ledger.
- Each PR gets a reminder to request independent in-context and blind reviews of the same commit, rank findings and verify the current head. The plugin provides instructions and takes no automatic review or merge actions.
- The standalone npm package includes only hook-guidance. The optional maps plugin remains available through the Claude Code marketplace.
