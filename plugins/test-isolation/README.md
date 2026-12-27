# test-isolation (`v0.1.0`)

Fail-closed test-runner isolation for Claude Code and local/CI test suites. Node.js only, zero runtime dependencies. The Claude Code plugin module (`hooks/register.js`) makes no network calls (`network.hosts: []`); the standalone CLI's remote tripwire runs `git ls-remote --refs` against the repository's configured remote fetch and push URLs (contacting the network whenever a remote uses a network transport such as HTTPS, HTTP, SSH, or `git://`, and staying local for local filesystem remotes).

## What it does

- **Throwaway home environment.** Creates a fresh temporary directory per run, sets `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `APPDATA`, `LOCALAPPDATA`, `CLAUDE_CONFIG_DIR`, `GIT_CONFIG_GLOBAL` (pointing to an empty gitconfig inside it), `GIT_CONFIG_NOSYSTEM=1`, and Windows `HOMEDRIVE`/`HOMEPATH`, runs your test command, passes its exit code through, and removes the temporary directory on exit.
- **Home tripwire.** Hashes a configurable list of real-home paths before and after the run (defaults: `~/.claude/settings.json`, `~/.claude/settings.local.json`, `~/.claude/CLAUDE.md`, `~/.gitconfig`, `~/.config/git`). Volatile live-session state under `~/.claude` (such as `projects/` transcripts and `todos/`) is not watched by default so tests run cleanly inside an active Claude Code session. Any difference between the before and after snapshots (created, modified, deleted, or re-typed watched entries remaining after the command exits) fails the run and names the changed path; transient writes reverted before exit are not observable by before/after hashing.
- **Remote tripwire.** Resolves all configured fetch and push URLs (`git remote get-url --all` and `--push --all`) for `<remote>` (default: `origin`), scrubs inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` overrides, and runs `git ls-remote --refs` against those retained baseline destinations before and after the run. Any ref difference (`refs/heads/*`, `refs/tags/*`) between the two snapshots or any change to the remote's configured URLs fails the run; transient ref changes created and deleted before exit leave identical snapshots and are not detected. When no remote is configured, this check explicitly prints `SKIPPED` rather than silently passing.
- **Fail closed.** If a tripwire cannot read its own baseline (for example, an unreadable watched file or an unreachable configured remote), the wrapper fails the run before executing the test command.
- **Prompt guidance (`tool.describe`).** Steers shell and delegation tools to wrap test commands with this CLI (`node <path to the CLI> -- <command>`, or `bndry-test-isolation -- <command>` when it is on `PATH`).

## Usage

The npm package is not published yet, and the marketplace install does not put a `bndry-test-isolation` command on `PATH`, so run the CLI with `node`.

After the marketplace install, from your project directory (use `$CLAUDE_CONFIG_DIR` instead of `$HOME/.claude` if you set it):

```bash
node "$HOME/.claude/plugins/marketplaces/bndry/plugins/test-isolation/cli/bndry-test-isolation.mjs" -- npm test
node "$HOME/.claude/plugins/marketplaces/bndry/plugins/test-isolation/cli/bndry-test-isolation.mjs" --watch .npmrc,.gitconfig -- pytest
```

From the root of a checkout of this repository:

```bash
node plugins/test-isolation/cli/bndry-test-isolation.mjs -- node --test
```

Options before `--`:

- `--profile-dir <dir>` — Override the real-home directory watched by the home tripwire (default: `os.homedir()`).
- `--watch <path>` — Path relative to `--profile-dir` (or absolute) to hash before and after. Repeatable or comma-separated. Defaults: `.claude/settings.json`, `.claude/settings.local.json`, `.claude/CLAUDE.md`, `.gitconfig`, `.config/git`.
- `--repo <dir>` — Git repository directory for the remote tripwire (default: current working directory).
- `--remote <name>` — Git remote name checked by `git ls-remote --refs` (default: `origin`).

## Out of scope for v0.1

Outbound network isolation (blocking or rewriting remote URLs inside the wrapped test process) is out of scope for `v0.1.0`. The remote tripwire detects pushed or moved refs after the fact; pair with a container or CI network sandbox if tests must run completely offline.

## Install

```bash
claude plugin marketplace add matt82198/bndry
claude plugin install test-isolation@bndry --scope user
```

Restart Claude Code afterwards. Plugin modules load once at process start.

`@bndry.dev/test-isolation` is built by CI and not published to npm yet. Use the marketplace install above or run `node plugins/test-isolation/cli/bndry-test-isolation.mjs -- <command>` from a local checkout until the npm package is published.

## Validate and test

From the repository root:

```bash
claude plugin validate plugins/test-isolation
claude plugin test plugins/test-isolation
node --test plugins/test-isolation/test-isolation.test.mjs
```
