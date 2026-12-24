#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
const PY_PROBE = "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')";
class DoctorFatalError extends Error {}
const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const defaultIsPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };

function readJsonStrict(filePath, label) {
  let raw;
  try { raw = readFileSync(filePath, "utf8"); } catch (e) { if (e?.code === "ENOENT") return undefined; throw new DoctorFatalError(`unreadable ${label} (${filePath}): ${e?.code || e?.message}`); }
  try { return JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { throw new DoctorFatalError(`invalid JSON in ${label} (${filePath}): ${e?.message}`); }
}

function resolveHooksDir(realRepoDir, env) {
  const realTmp = realpathSync.native(tmpdir());
  let cur = realRepoDir, gitRoot = null;
  while (cur !== realTmp) {
    if (existsSync(join(cur, ".git"))) { gitRoot = cur; break; }
    const parent = dirname(cur);
    if (parent === cur || parent === realTmp) break;
    cur = parent;
  }
  if (!gitRoot) return null;
  const gitEnv = { ...env, GIT_CEILING_DIRECTORIES: dirname(gitRoot) };
  for (const k of GIT_ENV_KEYS) delete gitEnv[k];
  const rev = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: gitRoot, env: gitEnv, encoding: "utf8", shell: false, windowsHide: true, timeout: 10000 });
  if (!rev.error && rev.status === 0 && rev.stdout.trim()) return resolve(gitRoot, rev.stdout.trim());
  const dotGit = join(gitRoot, ".git");
  if (statSync(dotGit).isDirectory()) return join(dotGit, "hooks");
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
  if (!m) return null;
  const gitDir = resolve(gitRoot, m[1].trim()), commonFile = join(gitDir, "commondir");
  return join(existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir, "hooks");
}
function findOnPath(binName, env) {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of dirs) for (const ext of exts) { const p = join(dir, binName + ext); try { if (statSync(p).isFile()) { if (process.platform !== "win32") accessSync(p, constants.X_OK); return p; } } catch {} }
  return null;
}
function probePython(binPath, env) {
  const opts = { env, encoding: "utf8", windowsHide: true, timeout: 10000 };
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath)) {
    return spawnSync(env.ComSpec || process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${binPath}" -c "${PY_PROBE}""`], { ...opts, windowsVerbatimArguments: true });
  }
  return spawnSync(binPath, ["-c", PY_PROBE], { ...opts, shell: false });
}

function checkPrereqs(env, nodeVersion, findings) {
  const major = Number(String(nodeVersion).replace(/^v/, "").split(".")[0]);
  if (!Number.isInteger(major) || major < 20) findings.push({ code: "node-version", message: `Node.js >= 20 is required (found ${nodeVersion}).` });
  let validPy = false, sawStub = false;
  for (const bin of ["python3", "python"]) {
    if (validPy && bin === "python") break;
    const found = findOnPath(bin, env);
    if (!found) continue;
    const res = probePython(found, env), out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    if (res.status === 9009 || (res.status !== 0 && (/WindowsApps[\\/]/i.test(found) || /Microsoft Store|App execution aliases/i.test(out)))) {
      sawStub = true;
      findings.push({ code: "python3-store-stub", path: found, message: `${bin} resolves to a Windows Store stub (exit ${res.status ?? "error"}): ${found}` });
      continue;
    }
    const vm = /^\s*(\d+)\.(\d+)/.exec(res.stdout ?? "");
    if (!res.error && res.status === 0 && vm && (Number(vm[1]) > 3 || (Number(vm[1]) === 3 && Number(vm[2]) >= 8))) validPy = true;
  }
  if (!validPy && !sawStub) findings.push({ code: "python-missing", message: "Python 3.8+ not found on PATH (checked python3, python)." });
}

function checkPluginsAndHooks(realRepoDir, configDir, env, findings) {
  for (const rel of [".claude/settings.json", ".claude/settings.local.json", ".bndry-secret-scanner.json"]) {
    const cfg = readJsonStrict(join(realRepoDir, rel), rel);
    if (cfg !== undefined && !isPlainObj(cfg)) throw new DoctorFatalError(`${rel} must contain a JSON object`);
  }
  const installed = readJsonStrict(join(configDir, "plugins", "installed_plugins.json"), "installed_plugins.json");
  let secretScanner = existsSync(join(realRepoDir, ".bndry-secret-scanner.json"));
  if (installed !== undefined) {
    if (!isPlainObj(installed) || (installed.plugins !== undefined && !isPlainObj(installed.plugins))) throw new DoctorFatalError("installed_plugins.json must be an object with a plugins map");
    for (const [plugin, raw] of Object.entries(installed.plugins ?? {})) {
      const entries = Array.isArray(raw) ? raw : isPlainObj(raw) ? [raw] : null;
      if (!entries) throw new DoctorFatalError(`installed_plugins.json entry for ${plugin} is invalid`);
      for (const rec of entries) {
        if (!isPlainObj(rec) || typeof rec.installPath !== "string" || !rec.installPath.trim()) throw new DoctorFatalError(`installed_plugins.json entry for ${plugin} is missing installPath`);
        let ok = false;
        try { const real = realpathSync.native(rec.installPath); ok = statSync(real).isDirectory() && readdirSync(real).length > 0; } catch {}
        if (!ok) findings.push({ code: "missing-plugin-cache", plugin, path: rec.installPath, message: `Plugin ${plugin} cache directory is missing or empty: ${rec.installPath}` });
      }
      if (plugin === "secret-scanner" || plugin.startsWith("secret-scanner@")) secretScanner = true;
    }
  }
  if (!secretScanner) return;
  const hooksDir = resolveHooksDir(realRepoDir, env);
  const missingHooks = ["pre-commit", "pre-push"].filter((name) => {
    if (!hooksDir) return true;
    try {
      const realHook = realpathSync.native(join(hooksDir, name));
      return !statSync(realHook).isFile() || !readFileSync(realHook, "utf8").split(/\r?\n/).some((l) => !l.trimStart().startsWith("#") && l.includes("bndry-secret-scanner"));
    } catch { return true; }
  });
  if (missingHooks.length) findings.push({ code: "missing-secret-scanner-hooks", missingHooks, message: `secret-scanner is installed without active git hook(s): ${missingHooks.join(", ")}. Run bndry-secret-scanner.mjs install-hooks.` });
}

function checkClaims(configDir, nowMs, isPidAliveFn, findings) {
  const storeDir = join(configDir, "plugins", "store");
  if (!existsSync(storeDir)) return;
  if (!statSync(storeDir).isDirectory()) throw new DoctorFatalError(`plugin store path is not a directory: ${storeDir}`);
  for (const file of readdirSync(storeDir).filter((n) => /^hook-guidance(?:\.json|[_.-].*\.json)$/.test(n)).sort()) {
    const doc = readJsonStrict(join(storeDir, file), `plugin store ${file}`);
    if (!isPlainObj(doc)) throw new DoctorFatalError(`plugin store ${file} must contain a JSON object`);
    for (const [key, val] of Object.entries(doc)) {
      const m = /^hook-guidance-wal-[A-Za-z0-9_-]+-writer-(.+)$/.exec(key);
      if (!m) continue;
      const keyPid = !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(m[1]) ? /^(?:pid[-_](\d+)(?:$|[-_])|(\d+))$/.exec(m[1]) : null;
      const rawPid = isPlainObj(val) && Number.isSafeInteger(val.pid) && val.pid > 0 ? val.pid : Number(keyPid?.[1] ?? keyPid?.[2] ?? 0);
      const pid = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : null;
      if (pid !== null && isPidAliveFn(pid)) continue;
      if (pid !== null || val === 0 || val === true || isPlainObj(val) || (typeof val === "number" && val > 0 && val <= nowMs)) {
        findings.push({ code: "stale-writer-claim", storeFile: file, key, pid, message: `Stale hook-guidance writer claim ${key} in ${file}${pid ? ` (dead pid ${pid})` : ""}.` });
      }
    }
  }
}

export function runDoctor(options = {}) {
  const env = options.env ?? process.env, repoRaw = resolve(options.repoDir ?? process.cwd()), findings = [];
  const configDir = resolve(options.claudeConfigDir ?? (env.CLAUDE_CONFIG_DIR || join(env.HOME && !env.USERPROFILE ? env.HOME : homedir(), ".claude")));
  try {
    let realRepoDir;
    try { realRepoDir = realpathSync.native(repoRaw); if (!statSync(realRepoDir).isDirectory()) throw new Error("not dir"); } catch { throw new DoctorFatalError(`repository directory not found: ${repoRaw}`); }
    if (existsSync(configDir) && !statSync(configDir).isDirectory()) throw new DoctorFatalError(`claude config path is not a directory: ${configDir}`);
    checkPrereqs(env, options.nodeVersion ?? process.versions.node, findings);
    checkPluginsAndHooks(realRepoDir, configDir, env, findings);
    checkClaims(configDir, options.nowMs ?? Date.now(), options.isPidAlive ?? defaultIsPidAlive, findings);
    return { ok: findings.length === 0, exitCode: findings.length === 0 ? 0 : 1, findings };
  } catch (err) {
    return { ok: false, exitCode: 2, findings, error: err instanceof DoctorFatalError ? err.message : String(err?.message || err) };
  }
}

function main(argv) {
  let repoDir, claudeConfigDir, json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { process.stdout.write("Usage: node <plugin-dir>/cli/bndry-doctor.mjs [--repo <dir>] [--claude-config-dir <dir>] [--json]\n"); return 0; }
    if (a === "--json") json = true;
    else if (a === "--repo" && i + 1 < argv.length) repoDir = argv[++i];
    else if (a === "--claude-config-dir" && i + 1 < argv.length) claudeConfigDir = argv[++i];
    else { process.stderr.write(`FATAL: unknown or incomplete argument: ${a}\n`); return 2; }
  }
  const report = runDoctor({ repoDir, claudeConfigDir });
  if (report.exitCode === 2) process.stderr.write(`FATAL: ${report.error}\n`);
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else if (report.exitCode === 0) process.stdout.write("OK: all @bndry.dev/doctor checks passed.\n");
  else if (report.exitCode === 1) for (const f of report.findings) process.stdout.write(`FAIL [${f.code}] ${f.message}\n`);
  return report.exitCode;
}
const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(SELF); } catch { return resolve(process.argv[1] || "") === resolve(SELF); } })();
if (isMain) process.exitCode = main(process.argv.slice(2));
