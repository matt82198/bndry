#!/usr/bin/env node
// Zero-dependency Node launcher for @bndry.dev/secret-scanner.
// Entry points:
//   bndry-secret-scanner scan [scanner args...]
//   bndry-secret-scanner pre-commit [--repo <dir>] [--config <file>]
//   bndry-secret-scanner pre-push [--repo <dir>] [--config <file>] [<remote> <url>]
//   bndry-secret-scanner pretooluse
//   bndry-secret-scanner install-hooks [--repo <dir>] [--force]

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectGitCommand } from "../hooks/register.js";

const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const RUNNER_PY = join(BIN_DIR, "scan-runner.py");
const LAUNCHER_JS = fileURLToPath(import.meta.url);
const ZERO_SHA = "0000000000000000000000000000000000000000";
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const HOOK_MARKER = "# managed-by: @bndry.dev/secret-scanner";

function scrubbedGitEnv() {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[key];
  }
  return env;
}

export function resolvePython() {
  if (Object.prototype.hasOwnProperty.call(process.env, "BNDRY_SECRET_SCANNER_PYTHON")) {
    const forced = String(process.env.BNDRY_SECRET_SCANNER_PYTHON || "").trim();
    if (!forced) return null;
    const probe = spawnSync(
      forced,
      ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"],
      { encoding: "utf8", shell: false, timeout: 10000, windowsHide: true },
    );
    return !probe.error && probe.status === 0 ? forced : null;
  }
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)"],
      { encoding: "utf8", shell: false, timeout: 10000, windowsHide: true },
    );
    if (!probe.error && probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

function runPythonScanner(pyBin, args, { cwd, stdinText } = {}) {
  return spawnSync(pyBin, ["-B", RUNNER_PY, ...args], {
    cwd: cwd || process.cwd(),
    input: stdinText,
    env: { ...process.env, PYTHONIOENCODING: "utf-8:backslashreplace" },
    encoding: "utf8",
    shell: false,
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
}

function runGit(repoDir, args) {
  return spawnSync("git", args, {
    cwd: repoDir,
    env: scrubbedGitEnv(),
    encoding: "utf8",
    shell: false,
    timeout: 30000,
    windowsHide: true,
  });
}

function resolveDefaultBaseSha(repoDir, localSha, remote) {
  if (remote && remote !== "origin") return EMPTY_TREE_SHA;
  const headSym = runGit(repoDir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const candidates = [];
  if (!headSym.error && headSym.status === 0 && headSym.stdout.trim()) {
    candidates.push(headSym.stdout.trim());
  }
  // Only remote-tracking bases are valid. A local main/master is the branch being
  // pushed on an initial push; using it yields an empty <sha>..<sha> range (0 commits).
  candidates.push("origin/main", "origin/master");
  for (const ref of candidates) {
    const rev = runGit(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (rev.error || rev.status !== 0) continue;
    const mb = runGit(repoDir, ["merge-base", localSha, ref]);
    if (!mb.error && mb.status === 0 && mb.stdout.trim()) {
      return mb.stdout.trim();
    }
  }
  return EMPTY_TREE_SHA;
}

export function parsePrePushTuples(stdinText, repoDir, remote) {
  const lines = String(stdinText ?? "").replace(/\r\n/g, "\n").split("\n");
  const ranges = [];
  let sawAnyTuple = false;
  let sawDelete = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length !== 4) {
      return {
        status: "malformed",
        error: `Malformed pre-push stdin tuple (expected 4 fields, got ${parts.length}): ${trimmed}`,
        ranges: [],
      };
    }
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    if (!localRef || !remoteRef || !HEX_SHA_RE.test(localSha) || !HEX_SHA_RE.test(remoteSha)) {
      return {
        status: "malformed",
        error: `Malformed pre-push stdin tuple (invalid ref or sha): ${trimmed}`,
        ranges: [],
      };
    }
    sawAnyTuple = true;
    if (localSha === ZERO_SHA) {
      sawDelete = true;
      continue;
    }
    if (remoteSha === ZERO_SHA) {
      const baseSha = resolveDefaultBaseSha(repoDir, localSha, remote);
      ranges.push(`${baseSha}..${localSha}`);
    } else {
      ranges.push(`${remoteSha}..${localSha}`);
    }
  }

  if (ranges.length > 0) return { status: "ok", ranges };
  if (sawDelete) return { status: "delete_only", ranges: [] };
  if (!sawAnyTuple) return { status: "empty", ranges: [] };
  return { status: "malformed", error: "Pre-push stdin had no valid ranges.", ranges: [] };
}

function readAllStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseRepoAndConfigFlags(argv) {
  let repo = process.cwd();
  let config = null;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo" && i + 1 < argv.length) {
      repo = argv[++i];
    } else if (argv[i] === "--config" && i + 1 < argv.length) {
      config = argv[++i];
    } else {
      rest.push(argv[i]);
    }
  }
  return { repo: resolve(repo), config, rest };
}

function commitTargets(args) {
  const paths = [];
  let all = false;
  let allowEmpty = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--dry-run" || arg === "--help") return null;
    if (/^--(message|file|author|date|reuse-message|reedit-message|fixup|squash|cleanup|trailer|template)$/.test(arg)) {
      i++;
    } else if (arg === "--amend" || arg === "--allow-empty") {
      allowEmpty = true;
    } else if (arg === "--all" || /^--pathspec-from-file(=|$)/.test(arg)) {
      all = true;
    } else if (/^-[^-]/.test(arg)) {
      // -am consumes the next word, while -amMessage carries its own value.
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j];
        if (flag === "a") all = true;
        if ("mFCct".includes(flag)) {
          if (j === arg.length - 1) i++;
          break;
        }
      }
    } else if (!arg.startsWith("-")) {
      paths.push(arg);
    }
  }
  // A path supplied by shell expansion cannot be matched literally before execution.
  if (paths.some((path) => /[$\x60{}]/.test(path))) all = true;
  return { all, allowEmpty, paths: all ? [] : paths };
}

function pushTargets(args) {
  const refs = [];
  const prefixes = [];
  let remote;
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === "--") {
      options = false;
    } else if (options && arg.startsWith("-")) {
      if (["--dry-run", "-n", "--delete", "-d", "--help"].includes(arg)) return null;
      if (arg === "--all" || arg === "--branches") prefixes.push("refs/heads/");
      if (arg === "--mirror") prefixes.push("refs/");
      if (arg === "--tags") prefixes.push("refs/tags/");
      if (arg === "--repo") remote = args[++i];
      if (arg.startsWith("--repo=")) remote = arg.slice(7);
      if (["-o", "--push-option", "--receive-pack", "--exec"].includes(arg)) i++;
    } else if (remote === undefined) {
      remote = arg;
    } else {
      refs.push(arg.replace(/^\+/, ""));
    }
  }
  return { remote, refs, prefixes };
}

function resolveCommit(repoDir, ref) {
  const rev = runGit(repoDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"]);
  return rev.status === 0 && HEX_SHA_RE.test(rev.stdout.trim()) ? rev.stdout.trim() : null;
}

function pushRanges(repoDir, { remote, refs, prefixes }) {
  const implicit = !refs.length && !prefixes.length;
  const specs = implicit ? ["HEAD"] : [...refs];
  if (prefixes.length) {
    const listing = runGit(repoDir, ["for-each-ref", "--format=%(refname)", ...prefixes]);
    if (listing.status !== 0) return null;
    specs.push(...listing.stdout.split(/\r?\n/).filter(Boolean));
  }
  const ranges = new Set();
  for (const spec of specs) {
    const [source, destination = source] = spec.split(":");
    if (!source && destination) continue; // deletion
    if (!source || source.includes("*")) return null;
    const tip = resolveCommit(repoDir, source);
    if (!tip) return null;
    // An explicit remote need not be the checked-out branch's upstream.
    let branch = destination.replace(/^refs\/heads\//, "");
    if (implicit && remote) {
      const head = runGit(repoDir, ["symbolic-ref", "--quiet", "HEAD"]);
      if (head.status !== 0) return null;
      branch = head.stdout.trim().replace(/^refs\/heads\//, "");
    }
    const tracking = implicit && !remote ? "@{u}" : "refs/remotes/" + remote + "/" + branch;
    const base = resolveCommit(repoDir, tracking) || resolveDefaultBaseSha(repoDir, tip, remote);
    if (base !== tip) ranges.add(base + ".." + tip);
  }
  return ranges;
}

function emitPreToolUse(decision, reason) {
  const out = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
    },
  };
  if (reason) out.hookSpecificOutput.permissionDecisionReason = reason;
  process.stdout.write(JSON.stringify(out) + "\n");
  return 0;
}

function handlePreToolUse() {
  const raw = readAllStdin();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return emitPreToolUse(
      "deny",
      "Blocked by @bndry.dev/secret-scanner: malformed PreToolUse JSON payload (fail-closed).",
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return emitPreToolUse(
      "deny",
      "Blocked by @bndry.dev/secret-scanner: invalid PreToolUse payload object (fail-closed).",
    );
  }
  const toolName = String(payload.tool_name || "");
  if (toolName !== "Bash" && toolName !== "PowerShell") {
    return 0;
  }
  const command = typeof payload.tool_input?.command === "string" ? payload.tool_input.command : "";
  if (!command.trim()) return 0;

  const { reason, invocations } = inspectGitCommand(command, toolName === "PowerShell");
  if (reason) return emitPreToolUse("deny", reason);

  const actions = [];
  for (const { verb, args, dirs } of invocations) {
    const targets = verb === "commit" ? commitTargets(args) : pushTargets(args);
    if (targets) actions.push({ kind: verb, dirs, ...targets });
  }
  if (!actions.length) return 0;

  const baseCwd = typeof payload.cwd === "string" && payload.cwd.trim() ? resolve(payload.cwd) : "";
  if (!baseCwd || !existsSync(baseCwd)) {
    return emitPreToolUse(
      "deny",
      "Blocked by @bndry.dev/secret-scanner: missing or invalid working directory for git scan (fail-closed).",
    );
  }

  const pyBin = resolvePython();
  if (!pyBin) {
    return emitPreToolUse(
      "deny",
      "Blocked by @bndry.dev/secret-scanner: Python 3 not found on PATH (tried python3, python); refusing to allow git commit/push without a scan.",
    );
  }

  for (const action of actions) {
    const repoDir = resolve(baseCwd, ...action.dirs);
    if (!existsSync(repoDir)) {
      return emitPreToolUse(
        "deny",
        `Blocked by @bndry.dev/secret-scanner: repository path not found: ${repoDir}`,
      );
    }

    if (action.kind === "commit") {
      if (action.all || action.paths.length) {
        const root = runGit(repoDir, ["rev-parse", "--show-toplevel"]);
        const diff = ["diff", "--name-only", "-z", "--diff-filter=d", "--no-relative"];
        const stagedFiles = runGit(repoDir, [...diff, "--cached"]);
        const modFiles = runGit(repoDir, [...diff, "--", ...action.paths]);
        if (root.status !== 0 || stagedFiles.status !== 0 || modFiles.status !== 0) {
          return emitPreToolUse(
            "deny",
            "Blocked by @bndry.dev/secret-scanner: failed to enumerate staged/modified files for git commit (fail-closed).",
          );
        }
        const stagedList = stagedFiles.stdout.split("\0").filter(Boolean);
        const modList = modFiles.stdout.split("\0").filter(Boolean);
        if (!action.allowEmpty && stagedList.length === 0 && modList.length === 0) {
          return emitPreToolUse(
            "deny",
            "Blocked by @bndry.dev/secret-scanner: 0 staged or modified files to scan (fail-closed).",
          );
        }
        if (stagedList.length > 0) {
          const res = runPythonScanner(pyBin, ["--staged", "--repo", repoDir], { cwd: repoDir });
          if (res.error || res.status !== 0) {
            const detail = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(0, 800);
            return emitPreToolUse("deny", `Blocked by @bndry.dev/secret-scanner (staged scan):\n${detail}`);
          }
        }
        if (modList.length > 0) {
          const absPaths = modList.map((rel) => join(root.stdout.trimEnd(), rel));
          const res = runPythonScanner(pyBin, ["--repo", repoDir, ...absPaths], { cwd: repoDir });
          if (res.error || res.status !== 0) {
            const detail = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(0, 800);
            return emitPreToolUse("deny", `Blocked by @bndry.dev/secret-scanner (modified tracked files):\n${detail}`);
          }
        }
      } else {
        const res = runPythonScanner(pyBin, ["--staged", "--repo", repoDir], { cwd: repoDir });
        if (res.error || res.status !== 0) {
          const detail = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(0, 800);
          return emitPreToolUse("deny", `Blocked by @bndry.dev/secret-scanner (pre-commit staged scan):\n${detail}`);
        }
      }
    } else if (action.kind === "push") {
      if (action.prefixes.length && !action.remote) {
        return emitPreToolUse("deny", "Specify a remote for git push --all, --branches, --tags or --mirror (fail-closed).");
      }
      const ranges = pushRanges(repoDir, action);
      if (!ranges) return emitPreToolUse("deny", "Cannot resolve git push sources (fail-closed).");
      for (const range of ranges) {
        const res = runPythonScanner(
          pyBin,
          ["--range", range, "--require-files-when-commits", "--repo", repoDir],
          { cwd: repoDir },
        );
        if (res.error || res.status !== 0) {
          const detail = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(0, 800);
          return emitPreToolUse("deny", `Blocked by @bndry.dev/secret-scanner (pre-push range ${range}):\n${detail}`);
        }
      }
    }
  }

  return 0;
}

function handleInstallHooks(argv) {
  let repo = process.cwd();
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo" && i + 1 < argv.length) repo = argv[++i];
    else if (argv[i] === "--force") force = true;
  }
  const repoDir = resolve(repo);
  const hooksRes = runGit(repoDir, ["rev-parse", "--git-path", "hooks"]);
  if (hooksRes.error || hooksRes.status !== 0 || !hooksRes.stdout.trim()) {
    process.stderr.write(`FATAL: could not resolve git hooks directory for ${repoDir}\n`);
    return 2;
  }
  const hooksDir = resolve(repoDir, hooksRes.stdout.trim());
  mkdirSync(hooksDir, { recursive: true });
  const launcherPosix = LAUNCHER_JS.replace(/\\/g, "/");

  const hookNames = ["pre-commit", "pre-push"];
  for (const hookName of hookNames) {
    const dest = join(hooksDir, hookName);
    if (existsSync(dest) && !force) {
      const existing = readFileSync(dest, "utf8");
      if (!existing.includes(HOOK_MARKER)) {
        process.stderr.write(
          `REFUSED: existing non-bndry hook at ${dest} (pass --force to overwrite).\n`,
        );
        return 1;
      }
    }
  }
  for (const hookName of hookNames) {
    const dest = join(hooksDir, hookName);
    const script = [
      "#!/usr/bin/env sh",
      HOOK_MARKER,
      `exec node "${launcherPosix}" ${hookName} "$@"`,
      "",
    ].join("\n");
    writeFileSync(dest, script, "utf8");
    try {
      chmodSync(dest, 0o755);
    } catch {
      // Windows does not require POSIX exec bits.
    }
  }
  process.stdout.write(`Installed pre-commit and pre-push hooks in ${hooksDir}\n`);
  return 0;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(
      "Usage: bndry-secret-scanner <scan|pre-commit|pre-push|pretooluse|install-hooks> [options]\n",
    );
    return cmd ? 0 : 2;
  }

  if (cmd === "install-hooks") {
    return handleInstallHooks(rest);
  }
  if (cmd === "pretooluse") {
    return handlePreToolUse();
  }

  const pyBin = resolvePython();
  if (!pyBin) {
    process.stderr.write(
      "FATAL: Python 3 is required to run @bndry.dev/secret-scanner (tried python3, python). Refusing to pass without a scan.\n",
    );
    return 2;
  }

  if (cmd === "scan") {
    const res = runPythonScanner(pyBin, rest, {
      stdinText: rest.includes("--from-stdin") ? readAllStdin() : undefined,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    return res.error ? 2 : (res.status ?? 2);
  }

  if (cmd === "pre-commit") {
    const { repo, config } = parseRepoAndConfigFlags(rest);
    const args = ["--staged", "--repo", repo];
    if (config) args.push("--config", config);
    const res = runPythonScanner(pyBin, args, { cwd: repo });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    return res.error ? 2 : (res.status ?? 2);
  }

  if (cmd === "pre-push") {
    const { repo, config, rest: [remote] } = parseRepoAndConfigFlags(rest);
    if (process.stdin.isTTY) {
      process.stderr.write(
        "FATAL: pre-push hook requires git ref tuples on stdin (interactive TTY invocation blocked fail-closed).\n",
      );
      return 1;
    }
    const stdinText = readAllStdin();
    const parsed = parsePrePushTuples(stdinText, repo, remote);
    if (parsed.status === "delete_only") {
      process.stdout.write("SKIP: delete-only push (no commits to scan).\n");
      return 0;
    }
    if (parsed.status === "empty") {
      process.stdout.write("SKIP: up-to-date push (no refs to scan).\n");
      return 0;
    }
    if (parsed.status !== "ok") {
      process.stderr.write(`FATAL: ${parsed.error}\n`);
      return 1;
    }

    let overall = 0;
    for (const range of parsed.ranges) {
      const args = ["--range", range, "--require-files-when-commits", "--repo", repo];
      if (config) args.push("--config", config);
      const res = runPythonScanner(pyBin, args, { cwd: repo });
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      const code = res.error ? 2 : (res.status ?? 2);
      if (code !== 0) overall = code;
    }
    return overall;
  }

  process.stderr.write(`ERROR: unknown subcommand ${JSON.stringify(cmd)}\n`);
  return 2;
}

const isEntry =
  process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(LAUNCHER_JS);
if (isEntry) {
  process.exit(main(process.argv.slice(2)));
}
