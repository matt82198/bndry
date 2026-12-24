# ![bndry](./assets/bndry-hero.svg)

**Claude Code plugins for safer edits, smaller tool results, and parallel work.**

Remind Claude to read a file before editing it, require approval for sensitive paths, or reserve a file for one agent at a time. Each plugin works independently.

[Quick start](#quick-start) · [Plugin catalog](#plugin-catalog) · [Architecture](./docs/ARCHITECTURE.md) · [Changelog](./CHANGELOG.md) · [bndry.dev](https://bndry.dev/)

## Quick start

With Claude Code installed, run these commands in your terminal to enable [hook-guidance](./plugins/hook-guidance/README.md) across your projects. It adds reminders and leaves permission decisions to your existing settings and hooks.

```sh
claude plugin marketplace add matt82198/bndry
claude plugin install hook-guidance@bndry --scope user
claude plugin list
```

Look for **hook-guidance@bndry** marked **enabled**. Restart Claude Code after installing or updating a plugin. Clearing the conversation alone won’t reload it.

### What Claude sees

Suppose Claude runs `cat config.toml` in Bash before using `Read` on that file. The command succeeds, and the plugin appends a reminder to the result Claude receives.

<picture>
  <source media="(max-width: 600px)" srcset="./assets/read-example-small.svg">
  <img src="./assets/read-example.svg" alt="Bash returns port = 3000. Hook-guidance reminds Claude to call Read on /app/config.toml before drafting an Edit or Write.">
</picture>

Each agent sees the reminder at most once per file per session. If it already used `Read`, the plugin skips the reminder.

## Plugin catalog

Add the marketplace once. To install another plugin, replace `hook-guidance` in the install command with its name below. Keep the `@bndry` suffix.

| Plugin | What it does |
| --- | --- |
| [hook-guidance](./plugins/hook-guidance/README.md)<br>0.7.2 | Reminds Claude to read before editing and suggests fixes for known command failures. |
| [permissions](./plugins/permissions/README.md)<br>0.1.0 | Asks for approval on sensitive paths and remembers denied targets across tools. |
| [file-leases](./plugins/file-leases/README.md)<br>0.1.0 | Blocks `Edit` and `Write` when another session holds a lease on the file. |
| [secret-scanner](./plugins/secret-scanner/README.md)<br>0.1.0 | Guards Git commands. Install its Git hooks in each repository to scan staged and committed content for secrets. |
| [output-cap](./plugins/output-cap/README.md)<br>0.1.0 | Shows the start and end of long shell results and saves the full output to disk. Capping is off until configured. |
| [maps](./plugins/maps/README.md)<br>0.1.0 | Shows workspace map paths and headings when Claude discovers `Agent` or `Task`. |
| [review-workflow](./plugins/review-workflow/README.md)<br>0.1.0 | Adds prompts for independent pull request reviews and for assigning work to subagents. |

The [marketplace](./.claude-plugin/marketplace.json) lists the plugins above. Versions come from each plugin’s manifest in this checkout. Every plugin declares an empty network host list and has no runtime npm dependencies. The secret scanner also requires Python 3.

**Upgrading from `matt82198/hook-guidance`?** Add the new marketplace with the quick start commands and reinstall your plugins using the `@bndry` suffix.

### Guidance and enforcement

Tool descriptions can include hints as soon as a plugin loads. By default, [hook-guidance](./plugins/hook-guidance/README.md#adaptive-learning) can also learn from repeated denials and update hints mid-session, which can invalidate the prompt cache.

For enforcement, keep your existing permission rules and hooks. The [permissions guard](./plugins/permissions/README.md#pair-it-with-managed-settings) can ask for confirmation or deny a call. It never grants access. If you deny an edit to an environment file, the guard can recognize the same target in a later shell command.

## Development

Run these checks from the repository root with Node.js, npm, Git, Python 3, and Claude Code on your path. The [workflow tests](./tests/publish-workflow.test.mjs) also use Bash, `jq`, and `sha256sum`. See the [build workflow](./.github/workflows/publish.yml) for the versions of Node.js and Claude Code used in CI.

```sh
npm run validate
npm test
npm run pack:all
```

The pack step tests each package in isolation and writes tarballs, checksums, and a manifest to `dist/packs/`.

[Review rules](./REVIEW.md) · [Benchmarks and limitations](./docs/BENCHMARKS.md) · [MIT license](./LICENSE)
