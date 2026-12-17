# REVIEW.md

Rules for reviewing changes to bndry.

## [R-FINDINGS] Reporting findings
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Report a finding only when you can name the file and line and show how it breaks.
- **Risk:** Unsupported findings distract from defects.
- **Safe Path:** Exclude the following from findings.
  - Style, naming and formatting that tests and the validator accept.
  - Wording preferences in docs, unless a claim is false.
  - Suggestions to add a dependency.

## [R-FAIL-CLOSED] Fail closed.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** A hook that errors, times out or receives a malformed policy must produce `deny` or `ask`, never silence. `tool.check` may return only `ask` or `deny`.
- **Risk:** A silent failure can let an unchecked action proceed.
- **Safe Path:** Check the hook's response on each failure path.

## [R-DEPENDENCIES] No network, no dependencies.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** `network.hosts` is `[]` in every `plugin.json`. No `dependencies` in any `package.json`. `register.js` imports nothing from outside itself.
- **Risk:** A plugin can rely on unavailable hosts or packages.
- **Safe Path:** Keep the hook self-contained and network access disabled.

## [R-PATHS] Judge what a path resolves to.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Never decide from how a path or command is spelled. Symlinks, `..` and `.` segments, aliases and wrappers must not change the outcome.
- **Risk:** Equivalent spellings can produce conflicting decisions.
- **Safe Path:** Compare decisions for equivalent paths and commands.

## [R-PUBLICATION] A plugin that is documented must be published.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Every directory under `plugins/` is in `.claude-plugin/marketplace.json`, and every install command in a README names a listed plugin under the `bndry` marketplace.
- **Risk:** Users can follow an install command for an unlisted plugin.
- **Safe Path:** Check plugin directories and README commands against the marketplace.

## [R-MANIFESTS] Manifests agree.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** `plugin.json`, `package.json` and the marketplace entry match on name and version, and the license is MIT with a `LICENSE` file inside the plugin directory.
- **Risk:** Users can receive a different version or license than advertised.
- **Safe Path:** Compare all three entries and check the plugin's license file.

## [R-CLAIMS] Claims need a source.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Any number in a README or on bndry.dev comes from `docs/BENCHMARKS.md` or a test in this repository, with its sample size and limits beside it. Say what was not measured.
- **Risk:** Readers can mistake a limited measurement for a general result.
- **Safe Path:** Trace each number to its source and check the stated limits.

## [R-LATENCY] Latency.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** A contributed hook must stay under 5 ms. Do not add I/O to `tool.describe` without a measurement.
- **Risk:** Hook work can delay tool calls.
- **Safe Path:** Check hook timings and measurements for added I/O.

## [R-PROMPT-CACHE] Prompt cache.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** A change that alters a tool description mid-session must say so and be opt-in or off by default.
- **Risk:** Changing a description can invalidate cached prompts.
- **Safe Path:** Check the documented behavior and the default setting.

## [R-TESTS] Tests prove behavior.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** A test drives the code and checks the result. It must fail when the fix is removed. Do not assert that source text contains a string.
- **Risk:** A test can pass while the bug remains.
- **Safe Path:** Run the test with and without the fix.

## [R-SECRETS] No personal paths, no secrets.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Scan staged files with a secret scanner before every push.
- **Risk:** A push can expose personal paths or secrets.
- **Safe Path:** Remove personal paths and secrets before publishing.
