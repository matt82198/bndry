#!/usr/bin/env node
// @bndry.dev/test-isolation v0.1.0
// Zero-dependency fail-closed test runner wrapper:
//   1. Throwaway HOME, USERPROFILE, XDG_CONFIG_HOME, APPDATA, LOCALAPPDATA, GIT_CONFIG_GLOBAL
//   2. Home tripwire: SHA-256 hashes configurable real-home paths before/after
//   3. Remote tripwire: `git ls-remote --refs -- <remote>` before/after (SKIPPED when no remote configured)
//   4. Fail closed: any unreadable baseline or post-run snapshot fails the run

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
export const DEFAULT_WATCH_PATHS = Object.freeze([
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/CLAUDE.md",
  ".gitconfig",
  ".config/git",
]);
const REMOTE_PROBE_TIMEOUT_MS = 20_000;
const GIT_REF_LINE_RE = /^[0-9a-f]{40,64}\trefs\/.+$/;
const SCRUBBED_GIT_REPO_ENV_SET = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
  "GIT_SUPER_PREFIX",
]);

function scrubGitRepoEnv(env) {
  const copy = { ...env };
  for (const key of Object.keys(copy)) {
    if (SCRUBBED_GIT_REPO_ENV_SET.has(key.toUpperCase())) {
      delete copy[key];
    }
  }
  return copy;
}

const USAGE = `Usage: bndry-test-isolation [options] -- <command> [args...]

Options:
  --profile-dir <dir>   Real-home directory watched by the home tripwire (default: os.homedir())
  --watch <path>      Path relative to --profile-dir (or absolute) to hash before/after.
                      Repeatable or comma-separated. Defaults: .claude/settings.json,
                      .claude/settings.local.json, .claude/CLAUDE.md, .gitconfig, .config/git
  --repo <dir>        Git repository directory for the remote tripwire (default: cwd)
  --remote <name>     Git remote name to check via ls-remote --refs (default: origin)
  --version           Print version and exit
  -h, --help          Show this help and exit
`;

function compareCodepoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseCliArgs(argv, env = process.env) {
  const sep = argv.indexOf("--");
  const optionTokens = sep === -1 ? argv : argv.slice(0, sep);
  const commandTokens = sep === -1 ? [] : argv.slice(sep + 1);

  let homeRoot = env.BNDRY_TEST_ISOLATION_PROFILE_DIR || os.homedir();
  let repoDir = process.cwd();
  let remoteName = "origin";
  const watchList = [];

  for (let i = 0; i < optionTokens.length; i += 1) {
    const tok = optionTokens[i];
    if (tok === "-h" || tok === "--help") {
      return { ok: true, help: true };
    }
    if (tok === "--version") {
      return { ok: true, version: true };
    }
    if (tok === "--profile-dir" || tok === "--repo" || tok === "--remote" || tok === "--watch") {
      const val = optionTokens[i + 1];
      if (val === undefined || val === "") {
        return { ok: false, exitCode: 2, error: `Missing value for ${tok}` };
      }
      i += 1;
      if (tok === "--profile-dir") homeRoot = val;
      else if (tok === "--repo") repoDir = val;
      else if (tok === "--remote") remoteName = val;
      else if (tok === "--watch") {
        for (const part of val.split(",")) {
          const trimmed = part.trim();
          if (trimmed) watchList.push(trimmed);
        }
      }
      continue;
    }
    return { ok: false, exitCode: 2, error: `Unknown option: ${tok}` };
  }

  if (sep === -1 || commandTokens.length === 0) {
    return { ok: false, exitCode: 2, error: "Expected `-- <command> [args...]`" };
  }

  let finalWatch = watchList;
  if (finalWatch.length === 0 && env.BNDRY_TEST_ISOLATION_WATCH_PATHS) {
    finalWatch = env.BNDRY_TEST_ISOLATION_WATCH_PATHS
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (finalWatch.length === 0) {
    finalWatch = [...DEFAULT_WATCH_PATHS];
  }

  return {
    ok: true,
    homeRoot: path.resolve(homeRoot),
    repoDir: path.resolve(repoDir),
    remoteName,
    watchPaths: finalWatch,
    command: commandTokens[0],
    commandArgs: commandTokens.slice(1),
  };
}

export function buildIsolatedEnv(baseEnv, isolatedHome) {
  const resolvedHome = path.resolve(isolatedHome);
  const xdgConfigHome = path.join(resolvedHome, ".config");
  const xdgDataHome = path.join(resolvedHome, ".local", "share");
  const xdgStateHome = path.join(resolvedHome, ".local", "state");
  const xdgCacheHome = path.join(resolvedHome, ".cache");
  const appData = path.join(resolvedHome, "AppData", "Roaming");
  const localAppData = path.join(resolvedHome, "AppData", "Local");
  const claudeConfigDir = path.join(resolvedHome, ".claude");
  const gitConfigGlobal = path.join(resolvedHome, ".gitconfig");

  fs.mkdirSync(xdgConfigHome, { recursive: true });
  fs.mkdirSync(xdgDataHome, { recursive: true });
  fs.mkdirSync(xdgStateHome, { recursive: true });
  fs.mkdirSync(xdgCacheHome, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.writeFileSync(gitConfigGlobal, "", "utf8");

  const nextEnv = {
    ...scrubGitRepoEnv(baseEnv),
    HOME: resolvedHome,
    USERPROFILE: resolvedHome,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_DATA_HOME: xdgDataHome,
    XDG_STATE_HOME: xdgStateHome,
    XDG_CACHE_HOME: xdgCacheHome,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };

  const driveMatch = /^([A-Za-z]:)(\\.*)?$/.exec(resolvedHome);
  if (driveMatch) {
    nextEnv.HOMEDRIVE = driveMatch[1];
    nextEnv.HOMEPATH = driveMatch[2] || "\\";
  } else {
    delete nextEnv.HOMEDRIVE;
    delete nextEnv.HOMEPATH;
  }

  return nextEnv;
}

function hashFileSync(filePath, fsOps) {
  const hash = createHash("sha256");
  const fd = fsOps.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = fsOps.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fsOps.closeSync(fd);
  }
  return hash.digest("hex");
}

function pathHelperFor(fsOps) {
  const sep = (fsOps && fsOps.sep) || path.sep;
  return { sep, pathMod: sep === "\\" ? path.win32 : path.posix };
}

function resolveExistingStep(targetPath, fsOps, pathMod) {
  if (typeof fsOps.realpathSync !== "function") return pathMod.resolve(targetPath);
  try {
    return fsOps.realpathSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return pathMod.resolve(targetPath);
    throw err;
  }
}

export function resolveWatchTarget(homeRoot, rawWatch, fsOps = fs) {
  const { sep, pathMod } = pathHelperFor(fsOps);
  const resolvedHome = resolveExistingStep(homeRoot, fsOps, pathMod);
  if (rawWatch === "~") return resolvedHome;

  let cur;
  let rest;
  if (rawWatch.startsWith("~/") || rawWatch.startsWith("~\\")) {
    cur = resolvedHome;
    rest = rawWatch.slice(2);
  } else if (pathMod.isAbsolute(rawWatch)) {
    const parsed = pathMod.parse(rawWatch);
    cur = resolveExistingStep(parsed.root || sep, fsOps, pathMod);
    rest = rawWatch.slice(parsed.root.length);
  } else {
    cur = resolvedHome;
    rest = rawWatch;
  }

  const sepRe = sep === "\\" ? /[\\/]+/ : /\/+/;
  const segs = rest.split(sepRe).filter((s) => s.length > 0 && s !== ".");
  if (segs.length === 0) return cur;

  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    if (seg === "..") {
      cur = resolveExistingStep(pathMod.dirname(cur), fsOps, pathMod);
    } else {
      cur = resolveExistingStep(pathMod.join(cur, seg), fsOps, pathMod);
    }
  }

  const last = segs[segs.length - 1];
  if (last === "..") {
    return resolveExistingStep(pathMod.dirname(cur), fsOps, pathMod);
  }
  return pathMod.join(cur, last);
}

function safeRealpath(targetPath, fsOps) {
  const { pathMod } = pathHelperFor(fsOps);
  return typeof fsOps.realpathSync === "function" ? fsOps.realpathSync(targetPath) : pathMod.resolve(targetPath);
}

function walkTreeEntries(rootDir, curDir, entries, fsOps, visitedRealDirs) {
  const { sep, pathMod } = pathHelperFor(fsOps);
  const names = fsOps.readdirSync(curDir).sort(compareCodepoints);
  for (const name of names) {
    const full = pathMod.join(curDir, name);
    const rawRel = pathMod.relative(rootDir, full);
    const rel = sep === "\\" ? rawRel.replace(/\\/g, "/") : rawRel;
    const st = fsOps.lstatSync(full);
    if (st.isSymbolicLink()) {
      const linkTarget = fsOps.readlinkSync(full);
      let targetSt;
      try {
        targetSt = fsOps.statSync(full);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          entries[rel] = `symlink:${JSON.stringify(linkTarget)}->dangling`;
          continue;
        }
        throw err;
      }
      if (targetSt.isDirectory()) {
        const realDir = safeRealpath(full, fsOps);
        if (visitedRealDirs.has(realDir)) {
          entries[rel] = `symlink:${JSON.stringify(linkTarget)}->cycle:${realDir}`;
        } else {
          entries[rel] = `symlink:${JSON.stringify(linkTarget)}->dir`;
          const nextVisited = new Set(visitedRealDirs);
          nextVisited.add(realDir);
          walkTreeEntries(rootDir, full, entries, fsOps, nextVisited);
        }
      } else if (targetSt.isFile()) {
        entries[rel] = `symlink:${JSON.stringify(linkTarget)}->file:${hashFileSync(full, fsOps)}`;
      } else {
        entries[rel] = `symlink:${JSON.stringify(linkTarget)}->other:${targetSt.mode}`;
      }
    } else if (st.isDirectory()) {
      entries[rel] = "dir";
      const realDir = safeRealpath(full, fsOps);
      if (!visitedRealDirs.has(realDir)) {
        const nextVisited = new Set(visitedRealDirs);
        nextVisited.add(realDir);
        walkTreeEntries(rootDir, full, entries, fsOps, nextVisited);
      }
    } else if (st.isFile()) {
      entries[rel] = `file:${hashFileSync(full, fsOps)}`;
    } else {
      entries[rel] = `other:${st.mode}`;
    }
  }
}

function snapshotResolvedTarget(absPath, fsOps) {
  let targetSt;
  try {
    targetSt = fsOps.statSync(absPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { kind: "dangling" };
    throw err;
  }
  if (targetSt.isFile()) {
    return { kind: "file", sha256: hashFileSync(absPath, fsOps) };
  }
  if (targetSt.isDirectory()) {
    const entries = Object.create(null);
    const visited = new Set([safeRealpath(absPath, fsOps)]);
    walkTreeEntries(absPath, absPath, entries, fsOps, visited);
    return { kind: "dir", entries };
  }
  return { kind: "other", mode: targetSt.mode };
}

export function snapshotHomePaths(homeRoot, watchPaths, fsOps = fs) {
  let rootSt;
  try {
    const statFn = fsOps.statSync || fsOps.lstatSync;
    rootSt = statFn.call(fsOps, homeRoot);
  } catch (err) {
    return {
      ok: false,
      error: `home-tripwire baseline error: --profile-dir is not accessible (${homeRoot}): ${err?.code || err?.message || String(err)}`,
    };
  }
  if (!rootSt || !rootSt.isDirectory()) {
    return {
      ok: false,
      error: `home-tripwire baseline error: --profile-dir is not a directory (${homeRoot})`,
    };
  }

  const targets = Object.create(null);
  for (const rawWatch of watchPaths) {
    let absPath;
    try {
      absPath = resolveWatchTarget(homeRoot, rawWatch, fsOps);
    } catch (err) {
      return {
        ok: false,
        error: `home-tripwire baseline error for ${rawWatch}: ${err?.code || err?.message || String(err)}`,
      };
    }
    let st;
    try {
      st = fsOps.lstatSync(absPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        targets[absPath] = { kind: "absent" };
        continue;
      }
      return {
        ok: false,
        error: `home-tripwire baseline error for ${absPath}: ${err?.code || err?.message || String(err)}`,
      };
    }

    try {
      if (st.isSymbolicLink()) {
        targets[absPath] = {
          kind: "symlink",
          target: fsOps.readlinkSync(absPath),
          resolved: snapshotResolvedTarget(absPath, fsOps),
        };
      } else if (st.isFile()) {
        targets[absPath] = { kind: "file", sha256: hashFileSync(absPath, fsOps) };
      } else if (st.isDirectory()) {
        const entries = Object.create(null);
        const visited = new Set([safeRealpath(absPath, fsOps)]);
        walkTreeEntries(absPath, absPath, entries, fsOps, visited);
        targets[absPath] = { kind: "dir", entries };
      } else {
        targets[absPath] = { kind: "other", mode: st.mode };
      }
    } catch (err) {
      return {
        ok: false,
        error: `home-tripwire read error for ${absPath}: ${err?.code || err?.message || String(err)}`,
      };
    }
  }
  return { ok: true, targets };
}

function diffSingleNode(absPath, b, a, findings) {
  if (b.kind === "absent" && a.kind === "absent") return;
  if (b.kind === "absent" && a.kind !== "absent") {
    findings.push(`home-tripwire: created ${absPath}`);
    if (a.kind === "dir") {
      for (const rel of Object.keys(a.entries).sort(compareCodepoints)) {
        findings.push(`home-tripwire: created ${path.join(absPath, rel)}`);
      }
    }
    return;
  }
  if (b.kind !== "absent" && a.kind === "absent") {
    findings.push(`home-tripwire: deleted ${absPath}`);
    return;
  }
  if (b.kind !== a.kind) {
    findings.push(`home-tripwire: type changed ${absPath} (${b.kind} -> ${a.kind})`);
    return;
  }
  if (b.kind === "dangling") return;
  if (b.kind === "file" && b.sha256 !== a.sha256) {
    findings.push(`home-tripwire: modified ${absPath}`);
    return;
  }
  if (b.kind === "symlink") {
    if (b.target !== a.target) {
      findings.push(`home-tripwire: symlink target changed ${absPath}`);
    }
    if (b.resolved || a.resolved) {
      diffSingleNode(
        absPath,
        b.resolved ?? { kind: "dangling" },
        a.resolved ?? { kind: "dangling" },
        findings,
      );
    }
    return;
  }
  if (b.kind === "other" && b.mode !== a.mode) {
    findings.push(`home-tripwire: mode changed ${absPath}`);
    return;
  }
  if (b.kind === "dir") {
    const rels = Array.from(new Set([...Object.keys(b.entries), ...Object.keys(a.entries)])).sort(compareCodepoints);
    for (const rel of rels) {
      const bv = b.entries[rel];
      const av = a.entries[rel];
      if (bv === av) continue;
      const full = path.join(absPath, rel);
      if (bv === undefined) findings.push(`home-tripwire: created ${full}`);
      else if (av === undefined) findings.push(`home-tripwire: deleted ${full}`);
      else findings.push(`home-tripwire: modified ${full}`);
    }
  }
}

export function diffHomeSnapshots(beforeTargets, afterTargets) {
  const findings = [];
  const keys = Array.from(new Set([...Object.keys(beforeTargets), ...Object.keys(afterTargets)])).sort(compareCodepoints);
  for (const absPath of keys) {
    const b = beforeTargets[absPath] ?? { kind: "absent" };
    const a = afterTargets[absPath] ?? { kind: "absent" };
    diffSingleNode(absPath, b, a, findings);
  }
  return findings;
}

function runGit(repoDir, args, baseEnv) {
  return spawnSync("git", ["-C", repoDir, ...args], {
    env: { ...scrubGitRepoEnv(baseEnv), GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    timeout: REMOTE_PROBE_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function normalizeRemoteDestination(repoDir, rawUrl) {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawUrl)) return rawUrl;
  if (/^[^/\\:]+@[^/\\:]+:.+/.test(rawUrl)) return rawUrl;
  if (!/^[A-Za-z]:[\\/]/.test(rawUrl) && /^[^/\\:]+\.[^/\\:]+:.+/.test(rawUrl)) return rawUrl;
  const candidate = path.isAbsolute(rawUrl) ? path.resolve(rawUrl) : path.resolve(repoDir, rawUrl);
  if (
    path.isAbsolute(rawUrl) ||
    rawUrl.startsWith("./") ||
    rawUrl.startsWith("../") ||
    rawUrl.startsWith(".\\") ||
    rawUrl.startsWith("..\\") ||
    fs.existsSync(candidate)
  ) {
    return candidate;
  }
  return rawUrl;
}

function resolveRemoteDestinations(repoDir, remoteName, baseEnv) {
  const fetchRes = runGit(repoDir, ["remote", "get-url", "--all", "--", remoteName], baseEnv);
  if (fetchRes.error || fetchRes.status !== 0) {
    const detail = fetchRes.error ? fetchRes.error.message : (fetchRes.stderr || "").trim();
    return {
      ok: false,
      error: `remote-tripwire: git remote get-url failed for '${remoteName}': ${detail || `exit ${fetchRes.status}`}`,
    };
  }
  const pushRes = runGit(repoDir, ["remote", "get-url", "--push", "--all", "--", remoteName], baseEnv);
  if (pushRes.error || pushRes.status !== 0) {
    const detail = pushRes.error ? pushRes.error.message : (pushRes.stderr || "").trim();
    return {
      ok: false,
      error: `remote-tripwire: git remote get-url --push failed for '${remoteName}': ${detail || `exit ${pushRes.status}`}`,
    };
  }

  const seen = new Set();
  const urls = [];
  for (const out of [fetchRes.stdout || "", pushRes.stdout || ""]) {
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const dest = normalizeRemoteDestination(repoDir, line);
      if (!seen.has(dest)) {
        seen.add(dest);
        urls.push(dest);
      }
    }
  }
  if (urls.length === 0) {
    return { ok: false, error: `remote-tripwire: remote '${remoteName}' has no configured URLs` };
  }
  return { ok: true, urls };
}

function queryRemoteUrlRefs(gitCwd, targetUrl, remoteName, baseEnv) {
  const lsRes = runGit(gitCwd, ["ls-remote", "--refs", "--", targetUrl], baseEnv);
  if (lsRes.error || lsRes.status !== 0) {
    const detail = lsRes.error ? lsRes.error.message : (lsRes.stderr || "").trim();
    return {
      ok: false,
      error: `remote-tripwire: cannot read refs from '${remoteName}' (${targetUrl}): ${detail || `exit ${lsRes.status}`}`,
    };
  }

  const refs = Object.create(null);
  for (const rawLine of (lsRes.stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!GIT_REF_LINE_RE.test(line)) {
      return {
        ok: false,
        error: `remote-tripwire: unparseable ls-remote output line: ${line.slice(0, 120)}`,
      };
    }
    const [sha, ref] = line.split("\t");
    refs[ref] = sha;
  }
  return { ok: true, refs };
}

function inspectRepoRemoteConfig(repoDir, remoteName, baseEnv) {
  let repoStat;
  try {
    repoStat = fs.statSync(repoDir);
  } catch (err) {
    return {
      status: "error",
      error: `remote-tripwire: --repo path is not accessible (${repoDir}): ${err?.code || err?.message || String(err)}`,
    };
  }
  if (!repoStat.isDirectory()) {
    return {
      status: "error",
      error: `remote-tripwire: --repo path is not a directory (${repoDir})`,
    };
  }

  const inRepo = runGit(repoDir, ["rev-parse", "--git-dir"], baseEnv);
  if (inRepo.error) {
    return { status: "error", error: `remote-tripwire: git probe failed: ${inRepo.error.message}` };
  }
  if (inRepo.status !== 0) {
    const stderrText = (inRepo.stderr || "").trim();
    if (/not a git repository/i.test(stderrText)) {
      return { status: "skipped", reason: `not a git repository (${repoDir})` };
    }
    return {
      status: "error",
      error: `remote-tripwire: git rev-parse failed (exit ${inRepo.status}): ${stderrText || "unknown error"}`,
    };
  }

  const remotesRes = runGit(repoDir, ["remote"], baseEnv);
  if (remotesRes.error || remotesRes.status !== 0) {
    const detail = remotesRes.error ? remotesRes.error.message : (remotesRes.stderr || "").trim();
    return { status: "error", error: `remote-tripwire: git remote failed: ${detail}` };
  }
  const remotes = (remotesRes.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!remotes.includes(remoteName)) {
    return { status: "skipped", reason: `no remote '${remoteName}' configured` };
  }

  const dests = resolveRemoteDestinations(repoDir, remoteName, baseEnv);
  if (!dests.ok) return { status: "error", error: dests.error };
  return { status: "ok", urls: dests.urls };
}

export function snapshotRemoteHeads(repoDir, remoteName = "origin", baseEnv = process.env) {
  const cfg = inspectRepoRemoteConfig(repoDir, remoteName, baseEnv);
  if (cfg.status !== "ok") return cfg;

  const byUrl = Object.create(null);
  for (const url of cfg.urls) {
    const queried = queryRemoteUrlRefs(repoDir, url, remoteName, baseEnv);
    if (!queried.ok) return { status: "error", error: queried.error };
    byUrl[url] = queried.refs;
  }
  return { status: "ok", refs: byUrl[cfg.urls[0]], urls: cfg.urls, byUrl };
}

export function diffRemoteHeads(beforeRefs, afterRefs, remoteName = "origin") {
  const findings = [];
  const allRefs = Array.from(new Set([...Object.keys(beforeRefs), ...Object.keys(afterRefs)])).sort(compareCodepoints);
  for (const ref of allRefs) {
    const beforeSha = beforeRefs[ref];
    const afterSha = afterRefs[ref];
    if (beforeSha === afterSha) continue;
    if (beforeSha === undefined) {
      findings.push(`remote-tripwire (${remoteName}): new ref ${ref} (${afterSha})`);
    } else if (afterSha === undefined) {
      findings.push(`remote-tripwire (${remoteName}): deleted ref ${ref} (${beforeSha})`);
    } else {
      findings.push(`remote-tripwire (${remoteName}): moved ref ${ref} (${beforeSha} -> ${afterSha})`);
    }
  }
  return findings;
}

export function resolveWindowsShim(cmd, env = process.env, cwd = process.cwd()) {
  if (process.platform !== "win32") return null;
  const lower = cmd.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return cmd;
  if (path.isAbsolute(cmd) || cmd.includes("\\") || cmd.includes("/")) {
    if (path.extname(cmd) !== "") return null;
    const base = path.isAbsolute(cmd) ? cmd : path.resolve(cwd, cmd);
    if (fs.existsSync(`${base}.exe`)) return null;
    if (fs.existsSync(`${base}.cmd`)) return `${base}.cmd`;
    if (fs.existsSync(`${base}.bat`)) return `${base}.bat`;
    return null;
  }
  const pathEnv = env.PATH || env.Path || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (fs.existsSync(path.join(dir, `${cmd}.exe`))) return null;
    const cmdPath = path.join(dir, `${cmd}.cmd`);
    if (fs.existsSync(cmdPath)) return cmdPath;
    const batPath = path.join(dir, `${cmd}.bat`);
    if (fs.existsSync(batPath)) return batPath;
  }
  return null;
}

export function quoteWindowsCmdArg(arg) {
  const s = String(arg);
  if (/[\0\r\n"]/.test(s)) {
    throw new Error("Invalid double-quote, control, or newline character in Windows .cmd/.bat argument");
  }
  // Reject embedded double-quotes and control/newline characters (fail closed), neutralize %/!,
  // double backslashes immediately preceding an injected or closing quote, and wrap in "..." so
  // cmd.exe /d /s /c preserves spaces and never executes &, |, <, >, ^, (, ).
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === "%" || ch === "!") {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes * 2);
        backslashes = 0;
      }
      out += `"^${ch}"`;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += "\\".repeat(backslashes * 2);
  }
  out += '"';
  return out;
}

export function buildWindowsCmdLine(cmdPath, commandArgs) {
  if (/[\0\r\n"]/.test(cmdPath)) {
    throw new Error("Invalid character in Windows .cmd/.bat executable path");
  }
  const quotedParts = [`"${cmdPath}"`, ...commandArgs.map(quoteWindowsCmdArg)];
  // Outer quotes for `cmd.exe /d /s /c "..."` which strips the first and last quote.
  return `"${quotedParts.join(" ")}"`;
}

function spawnWrappedCommand(command, commandArgs, env, cwd) {
  const shimPath = resolveWindowsShim(command, env, cwd);
  let res;
  if (shimPath) {
    let cmdLine;
    try {
      cmdLine = buildWindowsCmdLine(shimPath, commandArgs);
    } catch (err) {
      process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${err.message}\n`);
      return 1;
    }
    const comSpec = env.ComSpec || process.env.ComSpec || "cmd.exe";
    res = spawnSync(comSpec, ["/d", "/s", "/c", cmdLine], {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
      windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(command, commandArgs, {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
    });
  }
  if (res.error) {
    process.stderr.write(`[bndry-test-isolation] failed to spawn '${command}': ${res.error.message}\n`);
    return res.error.code === "ENOENT" ? 127 : 1;
  }
  if (res.status === null) {
    process.stderr.write(`[bndry-test-isolation] command terminated by signal ${res.signal || "unknown"}\n`);
    return 1;
  }
  return res.status;
}

export function runIsolated(options, baseEnv = process.env, cwd = process.cwd()) {
  const homeBefore = snapshotHomePaths(options.homeRoot, options.watchPaths);
  if (!homeBefore.ok) {
    process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${homeBefore.error}\n`);
    return 1;
  }

  const remoteBefore = snapshotRemoteHeads(options.repoDir, options.remoteName, baseEnv);
  if (remoteBefore.status === "error") {
    process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${remoteBefore.error}\n`);
    return 1;
  }
  if (remoteBefore.status === "skipped") {
    process.stderr.write(`[bndry-test-isolation] remote-tripwire: SKIPPED (${remoteBefore.reason})\n`);
  }

  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "bndry-test-home-"));
  let commandExit = 1;
  try {
    const isolatedEnv = buildIsolatedEnv(baseEnv, isolatedHome);
    commandExit = spawnWrappedCommand(options.command, options.commandArgs, isolatedEnv, cwd);
  } finally {
    try {
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (err) {
      process.stderr.write(`[bndry-test-isolation] warning: could not remove temp home ${isolatedHome}: ${err.message}\n`);
    }
  }

  let tripwireFailed = false;

  const homeAfter = snapshotHomePaths(options.homeRoot, options.watchPaths);
  if (!homeAfter.ok) {
    tripwireFailed = true;
    process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${homeAfter.error}\n`);
  } else {
    const homeFindings = diffHomeSnapshots(homeBefore.targets, homeAfter.targets);
    if (homeFindings.length > 0) {
      tripwireFailed = true;
      for (const f of homeFindings) {
        process.stderr.write(`[bndry-test-isolation] ${f}\n`);
      }
    }
  }

  if (remoteBefore.status === "ok") {
    const probeCwd =
      fs.existsSync(options.repoDir) && fs.statSync(options.repoDir).isDirectory()
        ? options.repoDir
        : os.tmpdir();
    for (const url of remoteBefore.urls) {
      const afterTarget = queryRemoteUrlRefs(probeCwd, url, options.remoteName, baseEnv);
      if (!afterTarget.ok) {
        tripwireFailed = true;
        process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${afterTarget.error}\n`);
        continue;
      }
      const label = remoteBefore.urls.length > 1 ? `${options.remoteName} [${url}]` : options.remoteName;
      const remoteFindings = diffRemoteHeads(remoteBefore.byUrl[url], afterTarget.refs, label);
      if (remoteFindings.length > 0) {
        tripwireFailed = true;
        for (const f of remoteFindings) {
          process.stderr.write(`[bndry-test-isolation] ${f}\n`);
        }
      }
    }

    const afterCfg = inspectRepoRemoteConfig(options.repoDir, options.remoteName, baseEnv);
    if (afterCfg.status !== "ok") {
      tripwireFailed = true;
      const reason = afterCfg.error || afterCfg.reason || "remote disappeared during test run";
      process.stderr.write(`[bndry-test-isolation] FAIL-CLOSED: ${reason}\n`);
    } else if (
      afterCfg.urls.length !== remoteBefore.urls.length ||
      afterCfg.urls.some((u, idx) => u !== remoteBefore.urls[idx])
    ) {
      tripwireFailed = true;
      process.stderr.write(
        `[bndry-test-isolation] remote-tripwire (${options.remoteName}): configured remote URLs changed during test run (${remoteBefore.urls.join(", ")} -> ${afterCfg.urls.join(", ")})\n`,
      );
    }
  }

  return tripwireFailed ? Math.max(commandExit || 0, 1) : commandExit;
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv, process.env);
  if (!parsed.ok) {
    process.stderr.write(`[bndry-test-isolation] ${parsed.error}\n${USAGE}`);
    return parsed.exitCode;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  return runIsolated(parsed, process.env, process.cwd());
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  process.exitCode = main();
}
