# bndry

**Prompts suggest. Boundaries hold.**

Runtime boundaries for Claude Code, written as small plugins with no dependencies and no network access. They put rules in front of the model at the moment it picks a tool, and put a guard in front of the tool before it runs. [bndry.dev](https://bndry.dev) is the community site and registry for the same work.

<picture>
  <img src="assets/bndry-architecture.svg" width="100%" alt="A tool call passes tool.describe steering, a tool.check permission guard, execution, and tool.call denial memory. Plugins attach at those points.">
</picture>

## The plugins

| Plugin | Version | Plane | What it does |
|---|---:|---|---|
| [`hook-guidance`](./plugins/hook-guidance/README.md) | `0.7.1` | steer | Read-before-edit and unread-file cues, claim-binding, structured command failure guidance, and bounded learning from repeated denials. |
| [`maps`](./plugins/maps/README.md) | `0.1.0` | steer | Workspace map paths and top headings, shown only when `Agent` or `Task` is discovered. Idle sessions pay nothing. |
| [`permissions`](./plugins/permissions/README.md) | `0.1.0` | guard | Fail-closed `tool.check` that returns only `ask` or `deny`, resolves real paths before judging them, and remembers denials so a refused edit can't be retried through the shell. |
| [`review-workflow`](./plugins/review-workflow/README.md) | `0.1.0` | steer, opt-in | Hints for independent in-context and blind PR review and for subagent dispatch. Off unless you install it. |
| [`file-leases`](./plugins/file-leases/README.md) | `0.1.0` | guard | Atomic filesystem file-path leases for parallel coding agents, with host-independent path canonicalization, CLI (`bndry-lease`), and fail-closed `Edit`/`Write` guard. |
| [`secret-scanner`](./plugins/secret-scanner/README.md) | `0.1.0` | guard | Fail-closed secret and credential scanner for Claude Code and git hooks (`bndry-secret-scanner`), scanning staged and committed git objects with masked-only output. |

Install one, or all listed plugins, from this repository's marketplace:

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install permissions@bndry --scope user
claude plugin install hook-guidance@bndry --scope user
claude plugin install maps@bndry --scope user
claude plugin install review-workflow@bndry --scope user
claude plugin install file-leases@bndry --scope user
claude plugin install secret-scanner@bndry --scope user
```

> [!IMPORTANT]
> Restart your running `claude` process after installing or updating. Clearing the conversation does not reload plugin modules. `claude plugin list` shows the enabled versions.

This repository used to be `matt82198/hook-guidance`. GitHub redirects the old address, so existing clones and `marketplace add matt82198/hook-guidance` keep working. The marketplace is now named `bndry`, so installed plugins appear as `<plugin>@bndry`. If you installed from the old name, run `claude plugin marketplace add matt82198/bndry` and reinstall.

## How the boundary works

1. **Steer at the point of use.** Rules ride on the tool description the model reads when it discovers a tool, not in a resident system prompt. Tools nobody discovers cost nothing.
2. **Guard before execution.** `permissions` runs on `tool.check` and decides with `max(ceiling, downstream, local)`. It can only escalate: protected paths, credentials, denied-root overlaps, unresolved paths and never-auto-allow actions become `ask`; hook errors and invalid policy become `deny`.
3. **Remember after a denial.** `tool.call` records what was refused, keyed by real path and basename, so the same target can't be reached by switching from `Edit` to `Bash`.

Pair the guard with managed settings so a failing hook blocks instead of failing open:

```json
{
  "allowManagedHooksOnly": true,
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|PowerShell|Edit|Write", "hooks": [{ "type": "command", "command": "your-policy-gate", "onFailure": "block" }] }
    ]
  }
}
```

`hook-guidance` adds guidance only. Keep your permission settings and enforcing hooks in place. The [registry](https://bndry.dev/registry) includes a fail-closed managed-settings example you can review before using.

Details, including the composition order and the failure modes: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Measured, with limits

Numbers come from [docs/BENCHMARKS.md](./docs/BENCHMARKS.md) and are single-machine runs on Claude Code 2.1.337:

- `tool.describe` latency was 1.4 to 3.6 ms across the arms. `prompt.context` was slower, up to 39.3 ms in one arm, and 25.7 ms combined when deferred `Agent` discovery chained through `maps`.
- The 54% boot-brief reduction (20,916 B to about 9,544 B) measured several changes together, including map pointers and project scoping. It does not measure 0.7.x on its own.
- The compliance trials used N=5 on one model. Treat them as a direction, not a rate.

## npm packages

Each plugin builds into its own package under `@bndry.dev`: `@bndry.dev/hook-guidance`, `@bndry.dev/permissions`, `@bndry.dev/maps`, `@bndry.dev/review-workflow`, `@bndry.dev/file-leases`, and `@bndry.dev/secret-scanner`.

`@bndry.dev/hook-guidance`, `@bndry.dev/permissions`, `@bndry.dev/maps`, and `@bndry.dev/review-workflow` are published under the `bndry.dev` organization on npm (replacing the older `@matt82198/hook-guidance@0.6.1`, which predates the intake command and the permissions plugin). `@bndry.dev/file-leases` and `@bndry.dev/secret-scanner` are merged on `main` and pack-verified in CI, and are not published on npm yet. Every pull request validates, packs, and isolation-tests each tarball, and releases publish exclusively through [`publish.yml`](./.github/workflows/publish.yml) on GitHub Release, never from a laptop.

Load any published package directly in one session:

```bash
npm install --save-dev @bndry.dev/permissions
claude --plugin-dir ./node_modules/@bndry.dev/permissions
```

To build and check the tarballs yourself:

```bash
npm run pack:all     # validate, test, pack, install each tarball alone, test the installed copy
```

That writes the tarballs, `SHA256SUMS.txt` and `manifest.json` to `dist/packs/`.

## Develop

```bash
npm test             # marketplace and manifest checks, then plugin tests on all listed plugins
npm run validate     # claude plugin validate on the marketplace and each plugin
```

Every plugin has to keep four promises, enforced by `tests/marketplace-packs.test.mjs` and by [REVIEW.md](./REVIEW.md): it is listed in the marketplace, its manifests agree, it has no runtime dependencies, and `network.hosts` stays empty.

## More

- [Changelog](./CHANGELOG.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [Benchmarks and method](./docs/BENCHMARKS.md)
- [bndry.dev](https://bndry.dev): channels, boundary threads, and the package registry

## License

[MIT](./LICENSE)
