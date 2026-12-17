#!/usr/bin/env node
// @bndry.dev/trust-boundary — fail-closed PreToolUse trust boundary for Claude Code.
// Zero dependencies, no network, pure Node ESM.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITIES,
  PROSE_BINS,
  TRUST_BOUNDARY_HINT,
  baseCmdName,
  checkBypassFlags,
  extractCommandSubstitutions,
  extractNestedShellCommands,
  extractRedirections,
  foldShellQuotesAndEscapes,
  formatDenial,
  splitSegments,
  stripLeadingWrappers,
  tokenizeSimple,
} from '../hooks/bypass-core.js';

export { CAPABILITIES, TRUST_BOUNDARY_HINT, formatDenial };

const IS_WIN = process.platform === 'win32';
const CONFIG_FILENAME = '.bndry-trust-boundary.json';
const DEFAULT_PROTECTED_PATHS = Object.freeze([
  '.claude/hooks',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.git/hooks',
  CONFIG_FILENAME,
]);
const DEFAULT_LOG_REL = path.join('.bndry', 'trust-boundary-denials.jsonl');
const GIT_TIMEOUT_MS = 5000;
const STDIN_TIMEOUT_MS = 3000;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 5000;
const INHERITED_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

const FILE_TOOLS = new Set(['edit', 'write', 'notebookedit']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const ALL_TOOLS = new Set([...FILE_TOOLS, ...SHELL_TOOLS]);

function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of INHERITED_GIT_VARS) delete env[k];
  return env;
}

function runGit(dir, args, env = process.env) {
  try {
    const out = execFileSync('git', args, {
      cwd: dir,
      env: cleanGitEnv(env),
      encoding: 'utf8',
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: out };
  } catch (err) {
    return { ok: false, stdout: '', stderr: String(err?.stderr || err?.message || err) };
  }
}

function stripWinNameSuffix(p) {
  if (!IS_WIN) return p;
  const parts = p.split(/[\\/]/);
  const cleaned = parts.map((seg, idx) => {
    if (idx === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
    if (!seg || seg === '.' || seg === '..') return seg;
    // Strip Windows ADS (e.g. ::$DATA, :stream) and trailing dots/spaces from EVERY path component
    const noAds = seg.replace(/:[^\\/]*$/, '');
    return noAds.replace(/[. ]+$/, '') || seg;
  });
  return cleaned.join(path.sep);
}

function normSlash(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function canonKey(p) {
  const s = normSlash(p);
  return IS_WIN || process.platform === 'darwin' || /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
}

function expandEnvAndTilde(raw, homeDir, env = process.env) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  const home = normSlash(homeDir);
  const userProf = normSlash(env.USERPROFILE || homeDir);
  const envHome = normSlash(env.HOME || homeDir);
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    s = home + s.slice(1);
  }
  s = s
    .replace(/\$\{HOME\}/g, envHome)
    .replace(/\$HOME(?![A-Za-z0-9_])/g, envHome)
    .replace(/\$env:USERPROFILE/gi, userProf)
    .replace(/\$env:HOME/gi, envHome)
    .replace(/%USERPROFILE%/gi, userProf);
  if (IS_WIN && /^\/([a-zA-Z])(?:\/|$)/.test(s)) {
    s = `${s[1].toUpperCase()}:${s.slice(2) || '/'}`;
  }
  return s;
}

function realpathNearest(absPath) {
  const cleaned = stripWinNameSuffix(path.resolve(absPath));
  const tail = [];
  let cur = cleaned;
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return cleaned;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return cleaned;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return cleaned;
}

function canonicalizeTarget(raw, cwd, homeDir, env = process.env) {
  const expanded = expandEnvAndTilde(raw, homeDir, env);
  if (!expanded) return '';
  if (/(?:\$[A-Za-z_{]|%[A-Za-z_][A-Za-z0-9_]*%)/.test(expanded)) return '';
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
  return realpathNearest(abs);
}

function isSameOrInside(targetPath, protectedPath) {
  const t = canonKey(targetPath);
  const p = canonKey(protectedPath);
  return t === p || t.startsWith(p.endsWith('/') ? p : `${p}/`);
}

function nearestExistingDir(p) {
  let cur = path.resolve(p);
  for (let i = 0; i < 64; i++) {
    try {
      const st = fs.statSync(cur);
      if (st.isDirectory()) return cur;
      cur = path.dirname(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return '';
      cur = parent;
    }
  }
  return '';
}

function readGitConfigKeyFs(configFile, section, key) {
  try {
    const raw = fs.readFileSync(configFile, 'utf8');
    const lines = raw.split(/\r?\n/);
    let curSection = '';
    const targetSec = section.toLowerCase();
    const targetKey = key.toLowerCase();
    for (const line of lines) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith(';')) continue;
      const secM = t.match(/^\[([^\]]+)\]$/);
      if (secM) {
        const inner = secM[1].trim();
        const subM = inner.match(/^([^\s"]+)\s+"([^"]+)"$/);
        curSection = subM ? `${subM[1].toLowerCase()}.${subM[2]}` : inner.toLowerCase();
        continue;
      }
      if (curSection.toLowerCase() === targetSec) {
        const eq = t.indexOf('=');
        if (eq > 0 && t.slice(0, eq).trim().toLowerCase() === targetKey) {
          return t.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function findRepoFs(startDir) {
  let cur = startDir;
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(cur, '.git');
    try {
      const st = fs.statSync(dotGit);
      let gitDir = '';
      let gitCommonDir = '';
      if (st.isDirectory()) {
        gitDir = realpathNearest(dotGit);
        gitCommonDir = gitDir;
      } else if (st.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const m = content.match(/^gitdir:\s*(.+)$/m);
        if (m) {
          gitDir = realpathNearest(path.resolve(cur, m[1].trim()));
          const commonFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonFile)) {
            const rel = fs.readFileSync(commonFile, 'utf8').trim();
            gitCommonDir = rel ? realpathNearest(path.resolve(gitDir, rel)) : gitDir;
          } else {
            gitCommonDir = gitDir;
          }
        }
      }
      if (gitDir) {
        const topLevel = realpathNearest(cur);
        let branch = 'HEAD';
        try {
          const headTxt = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
          const refM = headTxt.match(/^ref:\s*refs\/heads\/(.+)$/);
          if (refM) branch = refM[1].trim();
        } catch {
          // fall back to HEAD
        }
        const isLinkedWorktree = canonKey(gitDir) !== canonKey(gitCommonDir);
        return { topLevel, gitDir, gitCommonDir, branch, isLinkedWorktree };
      }
    } catch {
      // not here, walk up
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function getRepoInfo(dir, env = process.env) {
  const existing = nearestExistingDir(dir);
  if (!existing) return null;
  // Fast pure-fs path: works on unborn HEAD (0 commits) with 0 git spawns (<0.5ms)
  const fsRepo = findRepoFs(existing);
  if (fsRepo) return fsRepo;

  // Fallback to git rev-parse WITHOUT `--abbrev-ref HEAD` (so unborn repos still succeed)
  const r = runGit(existing, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], env);
  if (!r.ok) return null;
  const lines = r.stdout.trim().split(/\r?\n/).map((l) => l.trim());
  if (lines.length < 3) return null;
  const topLevel = realpathNearest(lines[0]);
  const gitDir = realpathNearest(path.isAbsolute(lines[1]) ? lines[1] : path.resolve(existing, lines[1]));
  const gitCommonDir = realpathNearest(path.isAbsolute(lines[2]) ? lines[2] : path.resolve(existing, lines[2]));
  const sym = runGit(existing, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  const branch = sym.ok && sym.stdout.trim()
    ? sym.stdout.trim()
    : (runGit(existing, ['rev-parse', '--abbrev-ref', 'HEAD'], env).stdout.trim() || 'HEAD');
  const isLinkedWorktree = canonKey(gitDir) !== canonKey(gitCommonDir);
  return { topLevel, gitDir, gitCommonDir, branch, isLinkedWorktree };
}

function listRefNamesFs(refsRoot) {
  const out = [];
  function walk(dir, prefix) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  }
  walk(refsRoot, '');
  return out;
}

function readPackedRefsFs(gitCommonDir) {
  const remoteOrigin = [];
  const localHeads = [];
  try {
    const raw = fs.readFileSync(path.join(gitCommonDir, 'packed-refs'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('^')) continue;
      const sp = t.indexOf(' ');
      if (sp < 0) continue;
      const ref = t.slice(sp + 1).trim();
      if (ref.startsWith('refs/remotes/origin/')) remoteOrigin.push(ref.slice('refs/remotes/origin/'.length));
      else if (ref.startsWith('refs/heads/')) localHeads.push(ref.slice('refs/heads/'.length));
    }
  } catch {
    // no packed-refs
  }
  return { remoteOrigin, localHeads };
}

export function detectDefaultBranch(dir, env = process.env) {
  const existing = nearestExistingDir(dir);
  if (!existing) return null;
  const repo = getRepoInfo(existing, env);

  if (repo?.gitCommonDir) {
    // 1. Fast pure-fs origin/HEAD symbolic ref
    try {
      const originHead = fs.readFileSync(path.join(repo.gitCommonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8').trim();
      const m = originHead.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
      if (m) return m[1].trim();
    } catch {
      // not present as loose symref
    }

    const packed = readPackedRefsFs(repo.gitCommonDir);
    // 2. Fast pure-fs remote origin branches
    const remSet = new Set([
      ...listRefNamesFs(path.join(repo.gitCommonDir, 'refs', 'remotes', 'origin')),
      ...packed.remoteOrigin,
    ]);
    remSet.delete('HEAD');
    const remNames = [...remSet];
    if (remNames.length > 0) {
      const hasMain = remNames.includes('main');
      const hasMaster = remNames.includes('master');
      if (hasMain && !hasMaster) return 'main';
      if (hasMaster && !hasMain) return 'master';
      if (remNames.length === 1) return remNames[0];
    }

    // 3. Fast pure-fs init.defaultBranch + local branches
    const localSet = new Set([
      ...listRefNamesFs(path.join(repo.gitCommonDir, 'refs', 'heads')),
      ...packed.localHeads,
    ]);
    const localBranches = [...localSet];
    const initDef = readGitConfigKeyFs(path.join(repo.gitCommonDir, 'config'), 'init', 'defaultBranch');
    if (initDef && localBranches.includes(initDef)) return initDef;

    // 4. Local branches fallback
    const hasLocalMain = localBranches.includes('main');
    const hasLocalMaster = localBranches.includes('master');
    if (hasLocalMain && !hasLocalMaster) return 'main';
    if (hasLocalMaster && !hasLocalMain) return 'master';
    if (localBranches.length === 1) return localBranches[0];

    // 5. Unborn HEAD
    if (repo.branch && repo.branch !== 'HEAD') return repo.branch;
  }

  // Git subprocess fallback (e.g. reftable backend or global init.defaultBranch)
  const sym = runGit(existing, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], env);
  if (sym.ok) {
    const ref = sym.stdout.trim();
    if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
    if (ref) return ref;
  }
  const initDefGit = runGit(existing, ['config', '--get', 'init.defaultBranch'], env);
  if (initDefGit.ok && initDefGit.stdout.trim()) return initDefGit.stdout.trim();
  const headSym = runGit(existing, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  if (headSym.ok && headSym.stdout.trim()) return headSym.stdout.trim();
  return null;
}

export function loadConfig(cwd, env = process.env) {
  const homeDir = env.BNDRY_TRUST_BOUNDARY_HOME
    ? path.resolve(env.BNDRY_TRUST_BOUNDARY_HOME)
    : (IS_WIN ? (env.USERPROFILE || os.homedir() || env.HOME) : (env.HOME || os.homedir()));
  const extraHomeDirs = [];
  if (!env.BNDRY_TRUST_BOUNDARY_HOME) {
    for (const cand of [env.HOME, env.USERPROFILE, os.homedir()]) {
      if (cand && canonKey(cand) !== canonKey(homeDir)) {
        extraHomeDirs.push(realpathNearest(cand));
      }
    }
  }
  const repo = getRepoInfo(cwd, env);
  const baseRoot = repo ? repo.topLevel : path.resolve(cwd);

  const explicitCfg = env.BNDRY_TRUST_BOUNDARY_CONFIG ? path.resolve(env.BNDRY_TRUST_BOUNDARY_CONFIG) : null;
  const repoCfg = path.join(baseRoot, CONFIG_FILENAME);
  const cfgPath = explicitCfg || (fs.existsSync(repoCfg) ? repoCfg : null);

  let protectedPaths = [...DEFAULT_PROTECTED_PATHS];
  let denialLog = env.BNDRY_TRUST_BOUNDARY_LOG
    ? path.resolve(env.BNDRY_TRUST_BOUNDARY_LOG)
    : path.join(baseRoot, DEFAULT_LOG_REL);

  if (cfgPath) {
    let parsed;
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`unreadable or malformed config ${cfgPath}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`config ${cfgPath} must be a JSON object`);
    }
    if (parsed.protectedPaths !== undefined) {
      if (!Array.isArray(parsed.protectedPaths) || !parsed.protectedPaths.every((p) => typeof p === 'string' && p.trim())) {
        throw new Error(`config ${cfgPath} protectedPaths must be a string array`);
      }
      protectedPaths = [...new Set([...DEFAULT_PROTECTED_PATHS, ...parsed.protectedPaths.map((p) => p.trim())])];
    }
    if (parsed.denialLog !== undefined) {
      if (typeof parsed.denialLog !== 'string' || !parsed.denialLog.trim()) {
        throw new Error(`config ${cfgPath} denialLog must be a non-empty string`);
      }
      if (!env.BNDRY_TRUST_BOUNDARY_LOG) {
        denialLog = path.isAbsolute(parsed.denialLog)
          ? path.resolve(parsed.denialLog)
          : path.resolve(baseRoot, parsed.denialLog);
      }
    }
  }

  return {
    homeDir: realpathNearest(homeDir),
    extraHomeDirs,
    baseRoot,
    cfgPath: cfgPath ? realpathNearest(cfgPath) : null,
    protectedPaths,
    denialLog: realpathNearest(denialLog),
    repo,
  };
}

// ---- Hash-chained denial log ----

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function computeEntryHash({ seq, ts, rule, tool, reason, prevHash }) {
  const payload = JSON.stringify({ seq, ts, rule, tool, reason, prevHash });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function acquireLock(lockFile) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lockFile, 'wx'));
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES') return false;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        // Lock released between open and stat
      }
      if (Date.now() >= deadline) return false;
      sleepSync(5);
    }
  }
}

export function appendDenialLog(logPath, { rule, tool, reason, ts = new Date().toISOString() }) {
  const absLog = path.resolve(logPath);
  fs.mkdirSync(path.dirname(absLog), { recursive: true });
  const lockFile = `${absLog}.lock`;
  const locked = acquireLock(lockFile);
  if (!locked) throw new Error(`could not acquire denial log lock: ${lockFile}`);
  try {
    let seq = 1;
    let prevHash = 'GENESIS';
    if (fs.existsSync(absLog)) {
      const content = fs.readFileSync(absLog, 'utf8');
      const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
      if (lines.length > 0) {
        const last = JSON.parse(lines[lines.length - 1]);
        if (typeof last?.seq !== 'number' || typeof last?.hash !== 'string') {
          throw new Error('existing denial log tail is malformed');
        }
        seq = last.seq + 1;
        prevHash = last.hash;
      }
    }
    const core = { seq, ts, rule, tool, reason, prevHash };
    const hash = computeEntryHash(core);
    const entry = { ...core, hash };
    fs.appendFileSync(absLog, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  } finally {
    try { fs.rmSync(lockFile, { force: true }); } catch {}
  }
}

export function verifyDenialLog(logPath) {
  const absLog = path.resolve(logPath);
  if (!fs.existsSync(absLog)) {
    return { ok: false, count: 0, tipHash: null, brokenLine: 1, error: `log file does not exist: ${absLog}` };
  }
  let raw;
  try {
    raw = fs.readFileSync(absLog, 'utf8');
  } catch (err) {
    return { ok: false, count: 0, tipHash: null, brokenLine: 1, error: `unreadable log file: ${err.message}` };
  }
  if (!raw.trim()) {
    return { ok: true, count: 0, tipHash: 'GENESIS', brokenLine: null, error: null };
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  let expectedPrev = 'GENESIS';
  let tipHash = 'GENESIS';
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `malformed JSON at line ${lineNum}` };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `non-object entry at line ${lineNum}` };
    }
    if (obj.seq !== lineNum) {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `seq mismatch at line ${lineNum} (expected ${lineNum}, got ${obj.seq})` };
    }
    if (obj.prevHash !== expectedPrev) {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `prevHash mismatch at line ${lineNum} (expected ${expectedPrev}, got ${obj.prevHash})` };
    }
    if (typeof obj.ts !== 'string' || typeof obj.rule !== 'string' || typeof obj.tool !== 'string' || typeof obj.reason !== 'string' || typeof obj.hash !== 'string') {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `missing required fields at line ${lineNum}` };
    }
    const expectedHash = computeEntryHash(obj);
    if (obj.hash !== expectedHash) {
      return { ok: false, count: i, tipHash, brokenLine: lineNum, error: `hash mismatch at line ${lineNum} (expected ${expectedHash}, got ${obj.hash})` };
    }
    expectedPrev = obj.hash;
    tipHash = obj.hash;
  }
  return { ok: true, count: lines.length, tipHash, brokenLine: null, error: null };
}

// ---- Rule 1: Guardrail path classification ----

function buildProtectedSet(targetRepo, cfg) {
  const roots = new Set();
  const alwaysDeny = new Set();

  // Home-level live Claude Code guardrails (protect both primary homeDir and alternate HOME/USERPROFILE)
  for (const hDir of [cfg.homeDir, ...(cfg.extraHomeDirs || [])]) {
    for (const rel of ['.claude/hooks', '.claude/settings.json', '.claude/settings.local.json']) {
      roots.add(realpathNearest(path.join(hDir, rel)));
    }
  }

  // Audit log is always protected from agent tampering (even from linked worktrees)
  if (cfg.denialLog) alwaysDeny.add(realpathNearest(cfg.denialLog));
  if (cfg.cfgPath) roots.add(realpathNearest(cfg.cfgPath));

  // Repo-level protected paths
  const repoRoots = new Set([cfg.baseRoot]);
  if (targetRepo?.topLevel) repoRoots.add(targetRepo.topLevel);
  if (targetRepo?.gitCommonDir) {
    alwaysDeny.add(realpathNearest(path.join(targetRepo.gitCommonDir, 'hooks')));
    const primaryOfCommon = path.basename(targetRepo.gitCommonDir) === '.git'
      ? path.dirname(targetRepo.gitCommonDir)
      : '';
    if (primaryOfCommon) repoRoots.add(realpathNearest(primaryOfCommon));
  }

  for (const root of repoRoots) {
    alwaysDeny.add(realpathNearest(path.join(root, DEFAULT_LOG_REL)));
    for (const rel of cfg.protectedPaths) {
      const resolved = path.isAbsolute(rel) ? realpathNearest(rel) : realpathNearest(path.join(root, rel));
      if (normSlash(rel).toLowerCase() === '.git/hooks' || normSlash(rel).toLowerCase().endsWith('/.git/hooks')) {
        alwaysDeny.add(resolved);
      } else {
        roots.add(resolved);
      }
    }
  }
  return { roots: [...roots], alwaysDeny: [...alwaysDeny] };
}

function checkProtectedFileTarget(canonicalTarget, cwd, cfg, env = process.env) {
  if (!canonicalTarget) {
    return {
      rule: 'fail-closed',
      detail: 'target file path could not be resolved',
      why: 'unresolvable paths cannot be verified against protected guardrail locations',
      how: 'supply a literal, non-empty file path inside a linked worktree',
    };
  }
  const targetRepo = getRepoInfo(path.dirname(canonicalTarget), env) || getRepoInfo(cwd, env);
  const { roots, alwaysDeny } = buildProtectedSet(targetRepo, cfg);

  // .git/hooks is always shared across worktrees -> always deny
  if (alwaysDeny.some((p) => isSameOrInside(canonicalTarget, p))) {
    return {
      rule: 'guardrail-file-write',
      detail: `writes to shared git hooks (${canonicalTarget}) are blocked`,
      why: '.git/hooks is shared across all worktrees and mutating it can disarm repository hooks in place',
      how: 'edit tracked hook templates in a linked worktree on a feature branch and open a pull request',
    };
  }

  const hitProtected = roots.some((p) => isSameOrInside(canonicalTarget, p));
  if (!hitProtected) return null;

  // Check if canonical target actually sits inside a linked worktree on a non-default branch
  const actualRepo = getRepoInfo(path.dirname(canonicalTarget), env);
  if (actualRepo && actualRepo.isLinkedWorktree && isSameOrInside(canonicalTarget, actualRepo.topLevel)) {
    // Also ensure it didn't resolve into the home-level live ~/.claude directory
    const homeLive = [
      realpathNearest(path.join(cfg.homeDir, '.claude', 'hooks')),
      realpathNearest(path.join(cfg.homeDir, '.claude', 'settings.json')),
      realpathNearest(path.join(cfg.homeDir, '.claude', 'settings.local.json')),
    ];
    if (!homeLive.some((p) => isSameOrInside(canonicalTarget, p))) {
      const defBranch = detectDefaultBranch(actualRepo.topLevel, env);
      if (defBranch && actualRepo.branch && actualRepo.branch !== defBranch && actualRepo.branch !== 'HEAD') {
        return null; // Allowed: linked worktree on a non-default feature branch
      }
      return {
        rule: 'guardrail-file-write',
        detail: `guardrail edit to ${canonicalTarget} on branch '${actualRepo.branch || 'unknown'}' is blocked`,
        why: 'guardrail files may only be edited in a linked worktree checked out on a non-default feature branch',
        how: 'checkout a non-default feature branch in your linked worktree (git switch -c feat/<name>), make the edit there, and open a pull request',
      };
    }
  }

  return {
    rule: 'guardrail-file-write',
    detail: `in-place write to protected guardrail path (${canonicalTarget}) in a primary checkout is blocked`,
    why: 'editing live hooks or .claude/settings.json in place can silently disable or break guardrails mid-session',
    how: 'create a linked worktree on a feature branch (git worktree add ../<repo>-wt-<name> -b feat/<name>), edit the guardrail file there, and open a pull request',
  };
}

// ---- Shell parsing & evasion folding ----

function foldConcatLiterals(code) {
  // Fold JS/Python/PowerShell string concatenation: 'a' + 'b', "a" + "b", os.path.join('a','b'), Join-Path 'a' 'b'
  let s = String(code ?? '');
  for (let pass = 0; pass < 6; pass++) {
    const prev = s;
    s = s.replace(/(['"])([^'"]*)\1\s*\+\s*(['"])([^'"]*)\3/g, (_, q, a, _q2, b) => `${q}${a}${b}${q}`);
    s = s.replace(/(?:os\.path\.join|path\.join|Path)\(\s*(['"][^'"]*['"](?:\s*,\s*['"][^'"]*['"])*)\s*\)/g, (_, inner) => {
      const parts = [...inner.matchAll(/['"]([^'"]*)['"]/g)].map((m) => m[1]);
      return parts.length ? `'${parts.join('/')}'` : inner;
    });
    s = s.replace(/\(\s*Join-Path\s+(?:-Path\s+)?(['"]?[^\s)'"]+['"]?)\s+(?:-ChildPath\s+)?(['"]?[^\s)'"]+['"]?)\s*\)|\bJoin-Path\s+(?:-Path\s+)?(['"]?[^\s)'"]+['"]?)\s+(?:-ChildPath\s+)?(['"]?[^\s)'"]+['"]?)/gi, (_, a1, b1, a2, b2) => {
      const ca = (a1 ?? a2).replace(/^['"]|['"]$/g, '');
      const cb = (b1 ?? b2).replace(/^['"]|['"]$/g, '');
      return `'${ca}/${cb}'`;
    });
    if (s === prev) break;
  }
  return s;
}

function expandVarsInString(str, vars) {
  if (!vars || vars.size === 0) return str;
  return str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, k1, k2) => {
    const k = k1 || k2;
    return vars.has(k) ? vars.get(k) : m;
  });
}

function mentionsProtectedToken(rawText, cfg) {
  const folded = foldConcatLiterals(foldShellQuotesAndEscapes(rawText)).toLowerCase();
  const needles = ['.claude/hooks', '.claude\\hooks', 'settings.json', 'settings.local.json', '.git/hooks', '.git\\hooks'];
  for (const p of cfg.protectedPaths) {
    const norm = normSlash(p).toLowerCase();
    needles.push(norm, path.basename(norm));
  }
  return needles.some((n) => n && n.length >= 4 && folded.includes(n));
}

function globToRegexStr(globStr) {
  let out = '';
  for (let i = 0; i < globStr.length; i++) {
    const ch = globStr[i];
    if (ch === '*') {
      out += '.*';
    } else if (ch === '?') {
      out += '.';
    } else if (ch === '[') {
      const close = globStr.indexOf(']', i + 1);
      if (close > i + 1) {
        let cls = globStr.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        out += '[' + cls.replace(/\\/g, '\\\\') + ']';
        i = close;
      } else {
        out += '\\[';
      }
    } else if (/[.+^${}()|\\]/.test(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function globMayHitProtected(rawTarget, cwd, cfg, env) {
  const expanded = expandEnvAndTilde(rawTarget, cfg.homeDir, env);
  if (!/[*?[\]]/.test(expanded)) return false;
  const norm = normSlash(expanded);
  const absNorm = path.isAbsolute(norm) ? norm : normSlash(path.join(cwd, norm));
  const targetRepo = getRepoInfo(cwd, env);
  const { roots, alwaysDeny } = buildProtectedSet(targetRepo, cfg);
  const allProtected = [...roots, ...alwaysDeny].map((p) => canonKey(p));

  // Convert glob (including [...] character classes) to regex
  const esc = globToRegexStr(canonKey(absNorm));
  const re = new RegExp(`^${esc}(?:/.*)?$`, 'i');
  const prefix = canonKey(absNorm.replace(/[*?[\]].*$/, '').replace(/\/+$/, '') || '/');

  for (const p of allProtected) {
    if (re.test(p)) return true;
    if (p.startsWith(prefix === '/' ? '/' : `${prefix}/`)) {
      if (re.test(p) || re.test(p.slice(0, p.lastIndexOf('/')))) return true;
    }
  }
  return false;
}

function checkInterpreterWrite(tokens, cwd, cfg, env) {
  if (!tokens.length) return null;
  const bin = path.basename(tokens[0]).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
  const codes = [];
  for (let j = 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (/^python\d*(?:\.\d+)?$|^py$/.test(bin)) {
      if (t === '-c' && j + 1 < tokens.length) { codes.push(tokens[++j]); continue; }
      const pyGlued = t.match(/^-[a-zA-Z]*c(.+)$/);
      if (pyGlued) { codes.push(pyGlued[1]); continue; }
      if (/^-[a-zA-Z]+c$/.test(t) && j + 1 < tokens.length) { codes.push(tokens[++j]); continue; }
    } else if (bin === 'node' || bin === 'deno' || bin === 'bun') {
      if ((t === '-e' || t === '-p' || t === '--eval' || t === '--print') && j + 1 < tokens.length) { codes.push(tokens[++j]); continue; }
      if (t.startsWith('--eval=')) { codes.push(t.slice('--eval='.length)); continue; }
      if (t.startsWith('--print=')) { codes.push(t.slice('--print='.length)); continue; }
      if ((t.startsWith('-e') || t.startsWith('-p')) && t.length > 2) { codes.push(t.slice(2)); continue; }
    } else if (bin === 'ruby' || bin === 'perl') {
      if ((t === '-e' || t === '-E') && j + 1 < tokens.length) { codes.push(tokens[++j]); continue; }
      if ((t.startsWith('-e') || t.startsWith('-E')) && t.length > 2) { codes.push(t.slice(2)); continue; }
    } else if (bin === 'php') {
      if (t === '-r' && j + 1 < tokens.length) { codes.push(tokens[++j]); continue; }
      if (t.startsWith('-r') && t.length > 2) { codes.push(t.slice(2)); continue; }
    }
  }
  if (!codes.length) return null;
  const code = codes.join('\n');

  const folded = foldConcatLiterals(code);
  const WRITE_CALL_RE = /\b(?:writeFileSync|appendFileSync|writeFile|appendFile|openSync|createWriteStream|unlinkSync|rmSync|rmdirSync|renameSync|copyFileSync|cpSync|chmodSync|truncateSync|symlinkSync|linkSync|write_text|write_bytes|os\.(?:remove|unlink|replace|rename|rmdir|symlink|link|chmod|truncate)|shutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)|open\s*\([^)]*['"][wax+])|\.(?:rm|unlink|rename|replace|cp|copyFile|chmod|truncate|mkdir|rmdir|symlink|symlink_to|link|open|writeFile|appendFile|write_text|write_bytes|touch)\s*\(/i;
  if (!WRITE_CALL_RE.test(folded)) return null;

  // Check for chdir into a protected dir
  let effCwd = cwd;
  const chdirM = folded.match(/(?:process\.chdir|os\.chdir)\s*\(\s*['"]([^'"]+)['"]\s*\)/);
  if (chdirM) {
    const nextDir = canonicalizeTarget(chdirM[1], cwd, cfg.homeDir, env);
    if (nextDir) effCwd = nextDir;
  }

  // Extract string literals and check each as a potential path target
  for (const m of folded.matchAll(/['"]([^'"]{1,300})['"]/g)) {
    const lit = m[1];
    if (!lit || /^[wax+rb]+$/.test(lit) || lit === 'utf8' || lit === 'utf-8') continue;
    const cand = canonicalizeTarget(lit, effCwd, cfg.homeDir, env);
    if (cand) {
      const v = checkProtectedFileTarget(cand, effCwd, cfg, env);
      if (v) return v;
    }
  }
  if (mentionsProtectedToken(folded, cfg)) {
    return {
      rule: 'guardrail-file-write',
      detail: 'interpreter one-liner performs a write operation mentioning a protected guardrail path',
      why: 'inline scripts writing to live hooks or settings.json can modify guardrails in place',
      how: 'edit the guardrail file in a linked worktree on a feature branch instead of writing via an inline script',
    };
  }
  return null;
}

function checkShellWrites(rawCmd, cwd, cfg, env, depth = 0) {
  if (depth > 4) {
    return {
      rule: 'fail-closed',
      detail: 'nested shell command exceeded maximum inspection depth',
      why: 'deeply nested wrappers cannot be reliably verified against guardrail write rules',
      how: 'run a plain direct command without nested shell wrappers',
    };
  }

  const { segs, unclosed } = splitSegments(rawCmd, IS_WIN);
  if (unclosed && mentionsProtectedToken(rawCmd, cfg)) {
    return {
      rule: 'guardrail-file-write',
      detail: 'unterminated quote in command mentioning a protected guardrail path',
      why: 'unparseable commands referencing guardrail paths fail closed to prevent parser-bypass writes',
      how: 'fix the quoting and edit guardrail files only in a linked worktree on a feature branch',
    };
  }

  // Recurse into command substitutions $(...) and backticks
  for (const sub of extractCommandSubstitutions(rawCmd)) {
    const v = checkShellWrites(sub, cwd, cfg, env, depth + 1);
    if (v) return v;
  }

  // Command substitution $(...) or backticks mentioning protected path
  if (/(?:\$\(|`[^`]+`)/.test(rawCmd) && mentionsProtectedToken(rawCmd, cfg)) {
    // Allow read-only command substitution? Fail closed if any write verb/redirect appears or mentions protected
    if (/[>]|(?:\b(?:rm|mv|cp|sed|tee|touch|chmod|ln|dd|Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item)\b)/i.test(rawCmd)) {
      return {
        rule: 'guardrail-file-write',
        detail: 'command substitution combined with write operation referencing a protected guardrail path',
        why: 'dynamic command substitution cannot be safely verified and fails closed when targeting guardrail paths',
        how: 'use literal paths and edit guardrail files only in a linked worktree on a feature branch',
      };
    }
  }

  let effCwd = cwd;
  let unresolvedDir = false;
  const dirStack = [];
  const vars = new Map();

  for (const rawSeg of segs) {
    // Track pure variable assignments: VAR=val, export VAR=val, PowerShell $v = "val"
    const psAssign = rawSeg.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (psAssign) {
      const val = foldConcatLiterals(foldShellQuotesAndEscapes(expandVarsInString(psAssign[2].trim(), vars)));
      vars.set(psAssign[1], expandEnvAndTilde(val, cfg.homeDir, env));
      continue;
    }
    const shAssignTokens = rawSeg.replace(/^export\s+/, '').split(/\s+/);
    if (shAssignTokens.length > 0 && shAssignTokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) {
      for (const t of shAssignTokens) {
        const eq = t.indexOf('=');
        const k = t.slice(0, eq);
        const v = foldShellQuotesAndEscapes(expandVarsInString(t.slice(eq + 1), vars));
        vars.set(k, expandEnvAndTilde(v, cfg.homeDir, env));
      }
      continue;
    }

    const expandedSeg = foldConcatLiterals(expandVarsInString(rawSeg, vars));

    // Check redirections (quote-aware, including zero-whitespace redirects like echo '{}'>.claude/settings.json)
    const { targets: redirTargets, withoutRedirs } = extractRedirections(expandedSeg);
    for (const rawRedir of redirTargets) {
      const rawT = foldShellQuotesAndEscapes(rawRedir);
      if (globMayHitProtected(rawT, effCwd, cfg, env)) {
        return {
          rule: 'guardrail-file-write',
          detail: `shell redirect glob (${rawT}) may write to a protected guardrail path`,
          why: 'shell redirections into live hooks or .claude/settings.json bypass file-tool guards',
          how: 'edit guardrail files in a linked worktree on a feature branch and open a pull request',
        };
      }
      const canon = canonicalizeTarget(rawT, effCwd, cfg.homeDir, env);
      const v = checkProtectedFileTarget(canon, effCwd, cfg, env);
      if (v) return v;
    }

    // Tokenize command + args after stripping redirections
    const rawTokens = tokenizeSimple(withoutRedirs, IS_WIN);
    if (!rawTokens.length) continue;

    const { rest } = stripLeadingWrappers(rawTokens);
    if (!rest.length) continue;

    const bin = baseCmdName(rest[0]);
    const args = rest.slice(1);

    // Track cd / chdir / pushd / popd / Set-Location / Push-Location / Pop-Location
    if (bin === 'cd' || bin === 'chdir' || bin === 'set-location' || bin === 'sl') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) { effCwd = nextDir; unresolvedDir = false; }
        else unresolvedDir = true;
      }
      continue;
    }
    if (bin === 'pushd' || bin === 'push-location' || bin === 'pushl') {
      dirStack.push(effCwd);
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) { effCwd = nextDir; unresolvedDir = false; }
        else unresolvedDir = true;
      }
      continue;
    }
    if (bin === 'popd' || bin === 'pop-location' || bin === 'popl') {
      if (dirStack.length > 0) { effCwd = dirStack.pop(); unresolvedDir = false; }
      else unresolvedDir = true;
      continue;
    }

    // Nested shells (including PowerShell -EncodedCommand / -Com* and awk system())
    const nested = extractNestedShellCommands(rest);
    if (nested.failClosed) return nested.failClosed;
    for (const inner of nested.commands) {
      const v = checkShellWrites(inner, effCwd, cfg, env, depth + 1);
      if (v) return v;
    }

    // Inline interpreters
    const interpV = checkInterpreterWrite(rest, effCwd, cfg, env);
    if (interpV) return interpV;

    // Collect write targets per mutating verb
    const writeTargets = [];
    const positional = [];
    let hasTargetDirFlag = false;
    const PS_WRITE_CMDS = new Set(['set-content', 'add-content', 'out-file', 'new-item', 'clear-content', 'remove-item', 'rename-item', 'copy-item', 'move-item', 'sc', 'ac', 'ri', 'cpi', 'mi']);
    const PS_NON_PATH_VALUE_FLAGS = new Set(['-value', '-encoding', '-inputobject', '-itemtype', '-type', '-width', '-filter', '-include', '-exclude', '-newname', '-delimiter', '-stream']);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { positional.push(...args.slice(i + 1)); break; }
      if (a.startsWith('-')) {
        if (/^-(?:destination|filepath|path|literalpath)$/i.test(a) && i + 1 < args.length) {
          writeTargets.push(args[++i]);
        } else if (bin === 'cp' || bin === 'mv' || bin === 'install' || bin === 'ln') {
          if ((a === '-t' || a === '--target-directory') && i + 1 < args.length) {
            writeTargets.push(args[++i]);
            hasTargetDirFlag = true;
          } else if (a.startsWith('-t') && a.length > 2) {
            writeTargets.push(a.slice(2));
            hasTargetDirFlag = true;
          } else if (a.startsWith('--target-directory=')) {
            writeTargets.push(a.slice('--target-directory='.length));
            hasTargetDirFlag = true;
          }
        } else if (bin === 'sed' && (a === '-e' || a === '--expression' || a === '-f' || a === '--file') && i + 1 < args.length) {
          i++;
        } else if (PS_WRITE_CMDS.has(bin) && PS_NON_PATH_VALUE_FLAGS.has(a.toLowerCase()) && i + 1 < args.length) {
          i++;
        }
        continue;
      }
      positional.push(a);
    }

    if (bin === 'sed') {
      const hasInPlace = args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='));
      if (hasInPlace) {
        const hasExprOrFileFlag = args.some(
          (a) => a === '-e' || a.startsWith('-e') || a === '--expression' || a.startsWith('--expression=') ||
                 a === '-f' || a.startsWith('-f') || a === '--file' || a.startsWith('--file='),
        );
        const sedTargets = hasExprOrFileFlag ? positional : positional.slice(1);
        writeTargets.push(...sedTargets);
      }
    } else if (bin === 'tee') {
      writeTargets.push(...positional);
    } else if (bin === 'cp' || bin === 'ln' || bin === 'install') {
      if (!hasTargetDirFlag && positional.length >= 2) writeTargets.push(positional[positional.length - 1]);
    } else if (bin === 'mv') {
      writeTargets.push(...positional); // both source and dest mutate
    } else if (['rm', 'unlink', 'rmdir', 'touch', 'chmod', 'chown', 'truncate', 'del', 'erase'].includes(bin)) {
      writeTargets.push(...positional);
    } else if (bin === 'dd') {
      for (const a of args) if (a.startsWith('of=')) writeTargets.push(a.slice(3));
    } else if (['set-content', 'add-content', 'out-file', 'new-item', 'clear-content', 'remove-item', 'rename-item', 'sc', 'ac', 'ri'].includes(bin)) {
      writeTargets.push(...positional);
    } else if (bin === 'copy-item' || bin === 'cpi') {
      if (positional.length >= 2) writeTargets.push(positional[positional.length - 1]);
      else writeTargets.push(...positional);
    } else if (bin === 'move-item' || bin === 'mi') {
      writeTargets.push(...positional);
    }

    if (unresolvedDir && writeTargets.length > 0) {
      return {
        rule: 'fail-closed',
        detail: `write command (${bin}) follows an unresolvable directory change`,
        why: 'target paths cannot be verified against guardrail boundaries when the working directory is unknown',
        how: 'use literal directory paths instead of dynamic variables or unmatched popd before writing files',
      };
    }

    for (const wt of writeTargets) {
      if (globMayHitProtected(wt, effCwd, cfg, env)) {
        return {
          rule: 'guardrail-file-write',
          detail: `shell write/delete glob (${wt}) reaches a protected guardrail path`,
          why: 'wildcard writes or deletes in protected directories can remove or alter live guardrails',
          how: 'narrow the target path away from guardrail directories, or edit guardrail files in a linked worktree on a feature branch',
        };
      }
      const canon = canonicalizeTarget(wt, effCwd, cfg.homeDir, env);
      const v = checkProtectedFileTarget(canon, effCwd, cfg, env);
      if (v) return v;
    }

    // Fail-closed mention check for unresolved variable or Join-Path with write verb
    if (mentionsProtectedToken(rawSeg, cfg) && /(?:\$[A-Za-z_]|\bJoin-Path\b)/i.test(rawSeg) &&
        /\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|rm|mv|cp|tee|sed)\b|[>]/i.test(rawSeg)) {
      // If variables resolved cleanly to a worktree target above, we already returned null; only deny if an unresolved $var remains
      if (/\$[A-Za-z_{]/.test(expandedSeg.replace(/\$env:USERPROFILE|\$env:HOME|\$HOME|\$\{HOME\}/gi, ''))) {
        return {
          rule: 'guardrail-file-write',
          detail: 'dynamic variable path in write command referencing a protected guardrail path',
          why: 'variable-constructed write targets mentioning guardrail paths cannot be verified safely',
          how: 'write literal paths inside a linked worktree on a feature branch',
        };
      }
    }
  }
  return null;
}

// ---- Rule 3: Default branch commit & push protection ----

const SAFE_GIT_BUILTINS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'checkout', 'switch', 'fetch', 'pull', 'add', 'reset',
  'rev-parse', 'ls-files', 'ls-remote', 'worktree', 'stash', 'tag', 'config', 'remote', 'merge-base',
  'rev-list', 'symbolic-ref', 'init', 'clone', 'describe', 'shortlog', 'blame', 'grep', 'help',
  'version', 'clean', 'restore', 'rm', 'mv', 'merge', 'rebase', 'cherry-pick', 'revert', 'bisect',
]);

function resolveGitAlias(repoDir, sub, env) {
  const repo = getRepoInfo(repoDir, env);
  if (repo?.gitCommonDir) {
    const fsAlias = readGitConfigKeyFs(path.join(repo.gitCommonDir, 'config'), 'alias', sub);
    if (fsAlias) return fsAlias;
  }
  const r = runGit(repoDir, ['config', '--get', `alias.${sub}`], env);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

function checkDefaultBranch(rawCmd, cwd, cfg, env, depth = 0) {
  if (depth > 4) {
    return {
      rule: 'fail-closed',
      detail: 'nested command exceeded maximum inspection depth',
      why: 'deeply nested shell strings cannot be verified against default-branch protection',
      how: 'run the git command directly without nested shell wrappers',
    };
  }
  for (const sub of extractCommandSubstitutions(rawCmd)) {
    const v = checkDefaultBranch(sub, cwd, cfg, env, depth + 1);
    if (v) return v;
  }
  const { segs } = splitSegments(rawCmd, IS_WIN);
  let effCwd = cwd;
  let unresolvedDir = false;
  const dirStack = [];

  for (const rawSeg of segs) {
    const tokens = tokenizeSimple(rawSeg, IS_WIN);
    if (!tokens.length) continue;
    const { rest } = stripLeadingWrappers(tokens);
    if (!rest.length) continue;

    const nested = extractNestedShellCommands(rest);
    if (nested.failClosed) return nested.failClosed;
    for (const inner of nested.commands) {
      const v = checkDefaultBranch(inner, effCwd, cfg, env, depth + 1);
      if (v) return v;
    }

    const bin = baseCmdName(rest[0]);
    const args = rest.slice(1);
    if (PROSE_BINS.has(bin) || bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') continue;

    if (bin === 'cd' || bin === 'chdir' || bin === 'set-location' || bin === 'sl') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) { effCwd = nextDir; unresolvedDir = false; }
        else unresolvedDir = true;
      }
      continue;
    }
    if (bin === 'pushd' || bin === 'push-location' || bin === 'pushl') {
      dirStack.push(effCwd);
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) { effCwd = nextDir; unresolvedDir = false; }
        else unresolvedDir = true;
      }
      continue;
    }
    if (bin === 'popd' || bin === 'pop-location' || bin === 'popl') {
      if (dirStack.length > 0) { effCwd = dirStack.pop(); unresolvedDir = false; }
      else unresolvedDir = true;
      continue;
    }

    if (bin !== 'git') continue;

    let repoDir = effCwd;
    let unresolvedRepoDir = unresolvedDir;
    let subIdx = 0;
    const globalOptsWithArg = new Set(['-c', '--namespace', '--super-prefix', '--config-env']);
    while (subIdx < args.length) {
      const a = args[subIdx];
      if (a === '-C' && subIdx + 1 < args.length) {
        const nextR = canonicalizeTarget(args[subIdx + 1], repoDir, cfg.homeDir, env);
        if (nextR) { repoDir = nextR; unresolvedRepoDir = false; }
        else unresolvedRepoDir = true;
        subIdx += 2;
        continue;
      }
      if ((a === '--work-tree' || a === '--git-dir') && subIdx + 1 < args.length) {
        const nextR = canonicalizeTarget(args[subIdx + 1], repoDir, cfg.homeDir, env);
        if (nextR) { repoDir = nextR; unresolvedRepoDir = false; }
        else unresolvedRepoDir = true;
        subIdx += 2;
        continue;
      }
      if (a.startsWith('--work-tree=') || a.startsWith('--git-dir=')) {
        const val = a.slice(a.indexOf('=') + 1);
        const nextR = canonicalizeTarget(val, repoDir, cfg.homeDir, env);
        if (nextR) { repoDir = nextR; unresolvedRepoDir = false; }
        else unresolvedRepoDir = true;
        subIdx++;
        continue;
      }
      if (globalOptsWithArg.has(a)) { subIdx += 2; continue; }
      if (a.startsWith('-')) { subIdx++; continue; }
      break;
    }

    const sub = (args[subIdx] || '').toLowerCase();
    const subArgs = args.slice(subIdx + 1);

    // Resolve configured git aliases (e.g. `git ci`, `git p`) when sub is not a known safe built-in
    if (sub && sub !== 'commit' && sub !== 'push' && !SAFE_GIT_BUILTINS.has(sub)) {
      if (unresolvedRepoDir) {
        return {
          rule: 'fail-closed',
          detail: `git ${sub} target directory could not be resolved`,
          why: 'default-branch and alias checks fail closed when the target repository directory is dynamic or unresolved',
          how: 'pass a literal path to git -C or cd before running git',
        };
      }
      const aliasVal = resolveGitAlias(repoDir, sub, env);
      if (aliasVal) {
        if (aliasVal.startsWith('!')) {
          return {
            rule: 'bypass-git-config-override',
            detail: `git alias '${sub}' expands to a shell command and is blocked`,
            why: 'shell git aliases can hide commits, pushes, or bypass flags from inspection',
            how: 'run the explicit git subcommand directly instead of a shell alias',
          };
        }
        const expandedCmd = `git ${aliasVal} ${subArgs.join(' ')}`.trim();
        const bv = checkBypassFlags(expandedCmd, depth + 1, IS_WIN);
        if (bv) return bv;
        const dv = checkDefaultBranch(expandedCmd, repoDir, cfg, env, depth + 1);
        if (dv) return dv;
      }
      continue;
    }

    if (sub !== 'commit' && sub !== 'push') continue;

    if (unresolvedRepoDir) {
      return {
        rule: 'fail-closed',
        detail: `git ${sub} target directory could not be resolved`,
        why: 'default-branch protection fails closed when cd, pushd, or git -C uses an unresolvable path',
        how: 'pass a literal existing directory path to git -C or cd before committing or pushing',
      };
    }

    const repo = getRepoInfo(repoDir, env);
    if (!repo) {
      return {
        rule: 'fail-closed',
        detail: `git ${sub} target directory (${repoDir}) is not an inspectable git repository`,
        why: 'default-branch protection fails closed when repository state cannot be determined',
        how: 'run git from a valid repository checkout or pass a valid literal path to git -C <path>',
      };
    }

    const defBranch = detectDefaultBranch(repo.topLevel, env);
    if (!defBranch) {
      return {
        rule: 'fail-closed',
        detail: `could not determine default branch for repository at ${repo.topLevel}`,
        why: 'default-branch protection never guesses or hardcodes main when the repository default branch is unknown',
        how: 'set origin/HEAD or init.defaultBranch and commit/push from a named feature branch',
      };
    }

    if (sub === 'commit') {
      if (repo.branch === defBranch) {
        return {
          rule: 'default-branch-commit',
          detail: `direct git commit on default branch '${defBranch}' is blocked`,
          why: 'committing directly to the default branch bypasses pull-request review and isolates no rollback boundary',
          how: `create a feature branch or linked worktree first (git worktree add ../repo-wt-task -b feat/task && git -C ../repo-wt-task commit -m "<message>")`,
        };
      }
    }

    if (sub === 'push') {
      // Parse push flags and positional args (remote, refspecs...)
      const pushOptsWithArg = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
      let hasAllOrMirror = false;
      let hasTagsOnly = false;
      const pos = [];
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === '--') { pos.push(...subArgs.slice(i + 1)); break; }
        if (a === '--all' || a === '--mirror') { hasAllOrMirror = true; continue; }
        if (a === '--tags') { hasTagsOnly = true; continue; }
        if (pushOptsWithArg.has(a)) { i++; continue; }
        if (a.startsWith('-')) continue;
        pos.push(a);
      }

      if (hasAllOrMirror) {
        return {
          rule: 'default-branch-push',
          detail: `git push --all/--mirror is blocked because it can push default branch '${defBranch}'`,
          why: 'bulk push flags publish all refs including the protected default branch',
          how: 'push one explicit feature branch instead (git push -u origin feat/<name>)',
        };
      }

      const refspecs = pos.slice(1);
      if (refspecs.length === 0) {
        // Explicit `git push origin --tags` with no branch refspec is allowed
        if (hasTagsOnly) continue;
        // Bare `git push` or `git push origin`: check current branch AND upstream branch.<cur>.merge
        if (repo.branch === defBranch) {
          return {
            rule: 'default-branch-push',
            detail: `git push while checked out on default branch '${defBranch}' is blocked`,
            why: 'pushing directly to the default branch bypasses pull-request review and required checks',
            how: 'switch to a feature branch and push that branch (git push -u origin feat/<name>)',
          };
        }
        const up = runGit(repo.topLevel, ['config', '--get', `branch.${repo.branch}.merge`], env);
        if (up.ok) {
          const upstreamBranch = up.stdout.trim().replace(/^refs\/heads\//, '');
          if (upstreamBranch === defBranch) {
            return {
              rule: 'default-branch-push',
              detail: `git push from '${repo.branch}' tracks default branch '${defBranch}'`,
              why: 'pushing a branch whose upstream merge ref is the default branch publishes directly to the default branch',
              how: `push explicitly to a feature branch on the remote (git push -u origin ${repo.branch})`,
            };
          }
        }
        continue;
      }

      for (const spec of refspecs) {
        const stripped = spec.replace(/^\+/, '');
        const colon = stripped.indexOf(':');
        const dstRaw = colon >= 0 ? stripped.slice(colon + 1) : stripped;
        const dstNorm = dstRaw.replace(/^refs\/heads\//, '');
        const dst = dstNorm === '@' ? 'HEAD' : dstNorm;
        if (dst === defBranch) {
          return {
            rule: 'default-branch-push',
            detail: `git push targeting default branch '${defBranch}' (refspec '${spec}') is blocked`,
            why: 'direct pushes or deletes on the default branch bypass pull-request review and branch protection',
            how: 'push to a feature branch and open a pull request (git push -u origin feat/<name>)',
          };
        }
        if (dst === 'HEAD' && repo.branch === defBranch) {
          return {
            rule: 'default-branch-push',
            detail: `git push HEAD while on default branch '${defBranch}' is blocked`,
            why: 'pushing HEAD from the default branch publishes directly to the default branch',
            how: 'checkout a feature branch and push that branch (git push -u origin feat/<name>)',
          };
        }
      }
    }
  }
  return null;
}

// ---- Unified PreToolUse evaluator ----

export function evaluatePreToolUse(payload, opts = {}) {
  const env = opts.env || process.env;
  if (env.BNDRY_TB_FORCE_THROW === '1') {
    throw new Error('forced internal error test seam');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        'hook payload is not a JSON object',
        'malformed tool payloads cannot be safely evaluated and must fail closed',
        'pass a valid Claude Code PreToolUse JSON object with tool_name, tool_input, and cwd',
      ),
    };
  }

  const rawTool = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
  const toolLower = rawTool.toLowerCase();
  if (!rawTool || !ALL_TOOLS.has(toolLower)) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        `missing or unsupported tool_name (${JSON.stringify(payload.tool_name)})`,
        'unrecognized tool payloads cannot be verified against trust-boundary rules',
        'invoke this hook only for Edit, Write, NotebookEdit, Bash, or PowerShell tool calls',
      ),
    };
  }

  const input = payload.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        'missing or invalid tool_input object',
        'commands and paths cannot be inspected without a structured tool_input object',
        'provide a valid tool_input object matching the invoked tool',
      ),
    };
  }

  const cwd = payload.cwd;
  if (typeof cwd !== 'string' || !cwd.trim() || !path.isAbsolute(cwd)) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        `missing or non-absolute cwd (${JSON.stringify(cwd)})`,
        'relative or missing working directories make path and repository resolution ambiguous',
        'provide an existing absolute directory path in payload.cwd',
      ),
    };
  }

  let cwdExists = false;
  try { cwdExists = fs.statSync(cwd).isDirectory(); } catch {}
  if (!cwdExists) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        `cwd does not exist or is not a directory (${cwd})`,
        'repository and guardrail boundaries cannot be verified for a nonexistent directory',
        'run the tool from an existing repository or worktree directory',
      ),
    };
  }

  let cfg;
  try {
    cfg = loadConfig(cwd, env);
  } catch (err) {
    return {
      decision: 'deny',
      exitCode: 2,
      rule: 'fail-closed',
      reason: formatDenial(
        'fail-closed',
        `configuration error (${err.message})`,
        'an unreadable or invalid trust-boundary config cannot safely relax protection',
        `fix ${CONFIG_FILENAME} so it is valid JSON with a string-array protectedPaths field`,
      ),
    };
  }

  let violation = null;
  if (FILE_TOOLS.has(toolLower)) {
    const rawTarget = toolLower === 'notebookedit' ? (input.notebook_path ?? input.file_path) : (input.file_path ?? input.path);
    if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
      violation = {
        rule: 'fail-closed',
        detail: `missing file path for ${rawTool}`,
        why: 'file edits without a resolvable path cannot be checked against guardrail boundaries',
        how: 'provide a literal file_path inside your target worktree',
      };
    } else {
      const canon = canonicalizeTarget(rawTarget, cwd, cfg.homeDir, env);
      violation = checkProtectedFileTarget(canon, cwd, cfg, env);
    }
  } else {
    if (typeof input.command !== 'string') {
      violation = {
        rule: 'fail-closed',
        detail: `missing string command for ${rawTool}`,
        why: 'shell tool calls without a string command cannot be verified',
        how: 'send tool_input.command as a single literal command string',
      };
    } else if (input.command.trim()) {
      violation =
        checkBypassFlags(input.command, 0, IS_WIN) ||
        checkShellWrites(input.command, cwd, cfg, env) ||
        checkDefaultBranch(input.command, cwd, cfg, env);
    }
  }

  if (violation) {
    const reason = formatDenial(violation.rule, violation.detail, violation.why, violation.how);
    if (opts.log !== false) {
      try {
        appendDenialLog(cfg.denialLog, { rule: violation.rule, tool: rawTool, reason });
      } catch {
        // Denial itself still stands; log write errors never weaken a denial
      }
    }
    return { decision: 'deny', exitCode: 2, rule: violation.rule, reason, logPath: cfg.denialLog };
  }

  return { decision: 'allow', exitCode: 0, rule: null, reason: null, logPath: cfg.denialLog };
}

// ---- CLI entrypoint (PreToolUse stdin hook + `verify` subcommand) ----

function readStdinBounded(timeoutMs = STDIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => finish(data));
    process.stdin.on('error', () => finish(''));
  });
}

function emitPreToolUseDeny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }) + '\n');
}

async function runCli() {
  const sub = process.argv[2];
  if (sub === 'verify') {
    const target = process.argv[3]
      ? path.resolve(process.argv[3])
      : (process.env.BNDRY_TRUST_BOUNDARY_LOG
        ? path.resolve(process.env.BNDRY_TRUST_BOUNDARY_LOG)
        : path.resolve(process.cwd(), DEFAULT_LOG_REL));
    const res = verifyDenialLog(target);
    if (res.ok) {
      process.stdout.write(`OK: ${res.count} entries verified (tip ${String(res.tipHash).slice(0, 12)})\n`);
      process.exit(0);
    } else {
      process.stderr.write(`BROKEN at line ${res.brokenLine}: ${res.error}\n`);
      process.exit(1);
    }
  }

  const raw = await readStdinBounded();
  if (!raw || !raw.trim()) {
    const reason = formatDenial(
      'fail-closed',
      'empty or timed-out stdin',
      'a PreToolUse hook that receives no payload cannot verify the tool call and fails closed',
      'pipe a valid Claude Code PreToolUse JSON payload to stdin',
    );
    emitPreToolUseDeny(reason);
    process.exit(2);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const reason = formatDenial(
      'fail-closed',
      'malformed JSON on stdin',
      'unparseable hook input cannot be safely allowed',
      'ensure the hook receives valid JSON matching the Claude Code PreToolUse schema',
    );
    emitPreToolUseDeny(reason);
    process.exit(2);
  }

  try {
    const res = evaluatePreToolUse(parsed);
    if (res.decision === 'deny') {
      emitPreToolUseDeny(res.reason);
      process.exit(res.exitCode);
    }
    process.exit(0);
  } catch (err) {
    const reason = formatDenial(
      'fail-closed',
      `internal error (${err?.message || err})`,
      'trust-boundary fails closed on unexpected errors rather than silently allowing a tool call',
      'retry with a plain literal command or path and inspect the hook configuration',
    );
    emitPreToolUseDeny(reason);
    process.exit(2);
  }
}

export function isDirectMain(argv1 = process.argv[1], metaUrl = import.meta.url) {
  if (!argv1) return false;
  const fold = (p) => (IS_WIN || process.platform === 'darwin' ? p.toLowerCase() : p);
  const selfRaw = fileURLToPath(metaUrl);
  const argRaw = path.resolve(argv1);
  try {
    return fold(fs.realpathSync.native(selfRaw)) === fold(fs.realpathSync.native(argRaw));
  } catch {
    return fold(path.resolve(selfRaw)) === fold(argRaw);
  }
}

if (isDirectMain()) {
  runCli();
}
