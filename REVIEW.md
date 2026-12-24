# REVIEW.md

Run commands from the repository root. The examples use `output-cap`. Substitute the plugin under review and replace `BIN` with its documented executable.

## [R-FINDINGS] Merge bar
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Block only a reproducible defect in supported use. Cite the file and line, command or input, expected result and actual result.
- **Risk:** Speculative blockers delay fixes for users.
- **Safe Path:** Replay the reported command at the PR head with the same input. Expect the same failure or mark it unverified. Keep style, dependency suggestions and attacks requiring local admin or a hostile filesystem as follow-ups. A false README claim that breaks a documented workflow counts as a defect.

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

## [R-PUBLICATION] Users can run the advertised commands.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Each plugin directory appears in the `bndry` marketplace. Install commands name listed plugins. Each README example works after the stated install steps. Clearly label routes that require a future merge or release.
- **Risk:** A marketplace install does not put an npm binary on PATH.
- **Safe Path:** For an npm route, run `npm view @bndry.dev/output-cap version bin --registry=https://registry.npmjs.org`. Expect the advertised release and executable if claimed. A 404 rules out that route today.
  In a clean environment, follow only the documented setup, then run the first example verbatim.
  For a bare command, `command -v BIN` or `Get-Command BIN` must resolve the installed tool. For an unpublished CLI, verify a working checkout example instead.

## [R-MANIFESTS] Manifests resolve to the same plugin.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** The marketplace entry and plugin use the directory name. The npm package adds the `@bndry.dev` scope. Package and plugin versions agree, as does any explicit marketplace version. Keep the MIT license and a plugin-local `LICENSE`.
- **Risk:** A wrong source or version can install a different plugin.
- **Safe Path:** Run `node -p "require('./.claude-plugin/marketplace.json').plugins.filter(p=>p.name==='output-cap')"`. Expect exactly one entry pointing to `./plugins/output-cap`.
  Compare `node -p "require('./plugins/output-cap/.claude-plugin/plugin.json')"` with `npm --prefix plugins/output-cap pkg get name version license`.
  When the entry omits version, record it as absent and verify the two local versions. Never claim a three-way match.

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

## [R-PROMPT-CACHE] Disclose tool description changes.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Document default-on `tool.describe` hints, affected tools and any opt-out. Changes during a session must be documented and opt-in or off by default.
- **Risk:** Changing descriptions mid-session can invalidate cached prompts.
- **Safe Path:** Run `git grep -n -E 'tool\.describe|describeTools' -- plugins/output-cap` and `claude plugin test plugins/output-cap`.
  With defaults, `node --test --test-name-pattern="wires tool.describe" plugins/output-cap/output-cap.test.mjs` must report 1 pass and 0 failures for hints on core Bash and Read.
  With the opt-out, `node --test --test-name-pattern="tool.describe hints disclose" plugins/output-cap/output-cap.test.mjs` must report 1 pass and 0 failures for no description handler with `describeTools: false`.
  For other plugins, select the corresponding tests by name. Zero matches do not verify a setting.
  A static load-time hint alone does not show a mid-session change. If tests omit a case, verify it directly or mark it unverified.

## [R-TESTS] Tests run and prove behavior.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Each suite runs through a documented test command. A behavior test exercises the code and fails without the fix. Source text matches cannot prove behavior.
- **Risk:** A passing package script can omit an entire suite.
- **Safe Path:** Compare `git ls-files 'plugins/output-cap/*.test.*' 'tests/output-cap.test.*'` with the executed suites in root `npm test` and, if defined, `npm --prefix plugins/output-cap test`.
  For `.test.ts`, check the root runner and run `claude plugin test plugins/output-cap`. Require actual case counts and passing results.
  If `git grep -n claude-code/testing -- plugins/output-cap/output-cap.test.ts` shows the import and the Claude run passes that file, the import resolves there. Run the regression case with and without the fix.

## [R-SECRETS] No personal paths, no secrets.
- **Scope:** `**/*`
- **Severity:** P1
- **Invariant:** Scan staged files with a secret scanner before every push.
- **Risk:** A push can expose personal paths or secrets.
- **Safe Path:** Remove personal paths and secrets before publishing.
