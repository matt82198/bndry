# REVIEW.md

Rules for reviewing changes to bndry. Report a finding only when you can name the file and line and show how it breaks.

## Hard rules

1. **Fail closed.** A hook that errors, times out or receives a malformed policy must produce `deny` or `ask`, never silence. `tool.check` may return only `ask` or `deny`.
2. **No network, no dependencies.** `network.hosts` is `[]` in every `plugin.json`. No `dependencies` in any `package.json`. `register.js` imports nothing from outside itself.
3. **Judge what a path resolves to.** Never decide from how a path or command is spelled. Symlinks, `..` and `.` segments, aliases and wrappers must not change the outcome.
4. **A plugin that is documented must be published.** Every directory under `plugins/` is in `.claude-plugin/marketplace.json`, and every install command in a README names a listed plugin under the `bndry` marketplace.
5. **Manifests agree.** `plugin.json`, `package.json` and the marketplace entry match on name and version, and the license is MIT with a `LICENSE` file inside the plugin directory.
6. **Claims need a source.** Any number in a README or on bndry.dev comes from `docs/BENCHMARKS.md` or a test in this repository, with its sample size and limits beside it. Say what was not measured.
7. **Latency.** A contributed hook must stay under 5 ms. Do not add I/O to `tool.describe` without a measurement.
8. **Prompt cache.** A change that alters a tool description mid-session must say so and be opt-in or off by default.
9. **Tests prove behavior.** A test drives the code and checks the result. It must fail when the fix is removed. Do not assert that source text contains a string.
10. **No personal paths, no secrets.** Scan staged files with a secret scanner before every push.

## Not findings

- Style, naming and formatting that tests and the validator accept.
- Wording preferences in docs, unless a claim is false.
- Suggestions to add a dependency.
