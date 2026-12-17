#!/usr/bin/env node
// @bndry.dev/trust-boundary — fail-closed PreToolUse trust boundary for Claude Code.
// Zero dependencies, no network, pure Node ESM.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CAPABILITIES = Object.freeze([
  'guardrail-file-protection',
  'bypass-flag-blocking',
  'default-branch-protection',
  'hash-chained-denial-log',
  'fail-closed-boundaries',
]);

export const TRUST_BOUNDARY_HINT =
  'Trust boundary: never edit hook scripts or .claude/settings.json in a primary checkout (use a linked git worktree on a feature branch), never pass --no-verify / -c core.hooksPath / --force / gh pr merge --admin, and never commit or push directly to the repository default branch.';

const CONFIG_FILENAME = '.bndry-trust-boundary.json';
const DEFAULT_PROTECTED_PATHS = Object.freeze([
  '.claude/hooks',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.git/hooks',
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

export function formatDenial(rule, detail, why, how) {
  return `[trust-boundary:${rule}] ${detail}. Why: ${why}. How to proceed: ${how}`;
}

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
  if (process.platform !== 'win32') return p;
  const parts = p.split(/[\\/]/);
  const last = parts.pop() || '';
  const cleaned = last.replace(/::\$DATA$/i, '').replace(/[. ]+$/, '');
  parts.push(cleaned);
  return parts.join(path.sep);
}

function normSlash(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function canonKey(p) {
  const s = normSlash(p);
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s;
}

function expandEnvAndTilde(raw, homeDir, env = process.env) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  const home = normSlash(homeDir);
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    s = home + s.slice(1);
  }
  s = s
    .replace(/\$\{HOME\}/g, home)
    .replace(/\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/\$env:USERPROFILE/gi, home)
    .replace(/\$env:HOME/gi, home)
    .replace(/%USERPROFILE%/gi, home);
  if (process.platform === 'win32' && /^\/([a-zA-Z])(?:\/|$)/.test(s)) {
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
      const real = fs.realpathSync(cur);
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

export function getRepoInfo(dir, env = process.env) {
  const existing = nearestExistingDir(dir);
  if (!existing) return null;
  const r = runGit(existing, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--abbrev-ref', 'HEAD'], env);
  if (!r.ok) return null;
  const lines = r.stdout.trim().split(/\r?\n/).map((l) => l.trim());
  if (lines.length < 4) return null;
  const topLevel = realpathNearest(lines[0]);
  const gitDir = realpathNearest(path.isAbsolute(lines[1]) ? lines[1] : path.resolve(existing, lines[1]));
  const gitCommonDir = realpathNearest(path.isAbsolute(lines[2]) ? lines[2] : path.resolve(existing, lines[2]));
  const branch = lines[3];
  const isLinkedWorktree = canonKey(gitDir) !== canonKey(gitCommonDir);
  return { topLevel, gitDir, gitCommonDir, branch, isLinkedWorktree };
}

export function detectDefaultBranch(dir, env = process.env) {
  const existing = nearestExistingDir(dir);
  if (!existing) return null;

  // 1. origin/HEAD symbolic ref
  const sym = runGit(existing, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], env);
  if (sym.ok) {
    const ref = sym.stdout.trim();
    if (ref.startsWith('origin/')) return ref.slice('origin/'.length);
    if (ref) return ref;
  }

  // 2. Remote origin branches: unique main or master
  const rem = runGit(existing, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/'], env);
  if (rem.ok) {
    const names = rem.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      .map((s) => (s.startsWith('origin/') ? s.slice('origin/'.length) : s))
      .filter((s) => s !== 'HEAD');
    const hasMain = names.includes('main');
    const hasMaster = names.includes('master');
    if (hasMain && !hasMaster) return 'main';
    if (hasMaster && !hasMain) return 'master';
    if (names.length === 1) return names[0];
  }

  // 3. init.defaultBranch if it exists locally
  const initDef = runGit(existing, ['config', '--get', 'init.defaultBranch'], env);
  const local = runGit(existing, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], env);
  const localBranches = local.ok ? local.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  if (initDef.ok) {
    const candidate = initDef.stdout.trim();
    if (candidate && localBranches.includes(candidate)) return candidate;
  }

  // 4. Local branches fallback
  const hasLocalMain = localBranches.includes('main');
  const hasLocalMaster = localBranches.includes('master');
  if (hasLocalMain && !hasLocalMaster) return 'main';
  if (hasLocalMaster && !hasLocalMain) return 'master';
  if (localBranches.length === 1) return localBranches[0];

  // 5. Unborn HEAD
  const headSym = runGit(existing, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env);
  if (headSym.ok && headSym.stdout.trim()) return headSym.stdout.trim();

  return null;
}

export function loadConfig(cwd, env = process.env) {
  const homeDir = env.BNDRY_TRUST_BOUNDARY_HOME
    ? path.resolve(env.BNDRY_TRUST_BOUNDARY_HOME)
    : (env.HOME || env.USERPROFILE || os.homedir());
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
        throw new Error(`config ${cfgPath} protectedPaths must be an array of non-empty strings`);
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

  return { homeDir: realpathNearest(homeDir), baseRoot, protectedPaths, denialLog, repo };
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

  // Home-level live Claude Code guardrails
  for (const rel of ['.claude/hooks', '.claude/settings.json', '.claude/settings.local.json']) {
    roots.add(realpathNearest(path.join(cfg.homeDir, rel)));
  }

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

function foldShellQuotesAndEscapes(s) {
  // Collapse adjacent quote-splits like set""tings.json, set''tings.json, 'set''tings', s\ettings.json
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") { quote = null; continue; }
      out += ch;
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
        out += s[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        out += ch;
      }
    } else {
      if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === '\\' && i + 1 < s.length && !/[\r\n]/.test(s[i + 1])) {
        // Keep Windows backslashes before path separators/letters only if look like win drive
        if (process.platform === 'win32' && /^[A-Za-z]:\\/.test(s.slice(Math.max(0, i - 2)))) {
          out += ch;
        } else {
          out += s[++i];
        }
      } else {
        out += ch;
      }
    }
  }
  return out;
}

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

function extractCommandSubstitutions(rawCmd) {
  const subs = [];
  let inSingle = false;
  for (let i = 0; i < rawCmd.length; i++) {
    const ch = rawCmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '\\' && i + 1 < rawCmd.length) {
      i++;
      continue;
    }
    if (ch === '$' && rawCmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      while (j < rawCmd.length && depth > 0) {
        const c = rawCmd[j];
        if (subSingle) {
          if (c === "'") subSingle = false;
        } else if (subDouble) {
          if (c === '\\' && j + 1 < rawCmd.length) j++;
          else if (c === '"') subDouble = false;
        } else {
          if (c === "'") subSingle = true;
          else if (c === '"') subDouble = true;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
        }
        j++;
      }
      if (depth === 0) {
        subs.push(rawCmd.slice(i + 2, j - 1));
        i = j - 1;
      }
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < rawCmd.length && rawCmd[j] !== '`') {
        if (rawCmd[j] === '\\' && j + 1 < rawCmd.length) j++;
        j++;
      }
      if (j < rawCmd.length) {
        subs.push(rawCmd.slice(i + 1, j));
        i = j;
      }
    }
  }
  return subs;
}

function unwrapCompoundSegment(seg) {
  let s = seg.trim();
  for (let pass = 0; pass < 6; pass++) {
    const prev = s;
    if (s.startsWith('(') || s.startsWith('{')) {
      s = s.slice(1).trim();
    }
    // Strip unmatched trailing ')' or '}' (never stripping closing ')' of $(...) or '}' of ${...})
    let quote = null;
    let pBal = 0;
    let bBal = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote === "'") { if (ch === "'") quote = null; continue; }
      if (quote === '"') { if (ch === '\\' && i + 1 < s.length) { i++; continue; } if (ch === '"') quote = null; continue; }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '(') pBal++;
      else if (ch === ')') pBal--;
      else if (ch === '{') bBal++;
      else if (ch === '}') bBal--;
    }
    if (pBal < 0 && s.endsWith(')')) s = s.slice(0, -1).trim();
    if (bBal < 0 && s.endsWith('}')) s = s.slice(0, -1).trim();
    if (s === prev) break;
  }
  return s;
}

function splitSegments(cmd) {
  const rawSegs = [];
  let cur = '';
  let quote = null;
  let unclosed = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        cur += ch + cmd[++i];
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
      i += cmd[i + 1] === '\r' ? 2 : 1;
      cur += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? cmd[i - 1] : '';
      const next = cmd[i + 1] || '';
      if (next === '>' || prev === '>' || prev === '<') {
        cur += ch;
        continue;
      }
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (quote !== null) unclosed = true;
  if (cur.trim()) rawSegs.push(cur.trim());
  const segs = rawSegs.map(unwrapCompoundSegment).filter(Boolean);
  return { segs, unclosed };
}

function extractRedirections(expandedSeg) {
  const targets = [];
  let withoutRedirs = '';
  let quote = null;
  for (let i = 0; i < expandedSeg.length; i++) {
    const ch = expandedSeg[i];
    if (quote === "'") {
      withoutRedirs += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < expandedSeg.length) {
        withoutRedirs += ch + expandedSeg[++i];
        continue;
      }
      withoutRedirs += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      withoutRedirs += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < expandedSeg.length) {
      withoutRedirs += ch + expandedSeg[++i];
      continue;
    }
    // Detect unquoted redirection operator: optional fd/&, then >, >>, or >|
    if (ch === '>') {
      // Strip trailing fd digit(s) or '&' attached to withoutRedirs if at token boundary
      withoutRedirs = withoutRedirs.replace(/(?:^|[\s;|&])(?:\d+|&)$/, (m) => (m[0] === ' ' || m[0] === '\t' || m[0] === ';' || m[0] === '|' || m[0] === '&' ? m[0] : ''));
      let j = i + 1;
      if (expandedSeg[j] === '>' || expandedSeg[j] === '|') j++;
      // File descriptor duplication (e.g. 2>&1, >&2): not a file write target
      if (expandedSeg[j] === '&') {
        j++;
        while (j < expandedSeg.length && /[\d-]/.test(expandedSeg[j])) j++;
        withoutRedirs += ' ';
        i = j - 1;
        continue;
      }
      while (j < expandedSeg.length && /\s/.test(expandedSeg[j])) j++;
      let tok = '';
      let tq = null;
      while (j < expandedSeg.length) {
        const tc = expandedSeg[j];
        if (tq === "'") {
          tok += tc;
          if (tc === "'") tq = null;
          j++;
          continue;
        }
        if (tq === '"') {
          if (tc === '\\' && j + 1 < expandedSeg.length) {
            tok += tc + expandedSeg[++j];
            j++;
            continue;
          }
          tok += tc;
          if (tc === '"') tq = null;
          j++;
          continue;
        }
        if (tc === "'" || tc === '"') {
          tq = tc;
          tok += tc;
          j++;
          continue;
        }
        if (/[\s;|&<>]/.test(tc)) break;
        tok += tc;
        j++;
      }
      if (tok) targets.push(tok);
      withoutRedirs += ' ';
      i = j - 1;
      continue;
    }
    withoutRedirs += ch;
  }
  return { targets, withoutRedirs: withoutRedirs.trim() };
}

function tokenizeSimple(seg) {
  const toks = [];
  let cur = '';
  let quote = null;
  let hasTok = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < seg.length && '"\\$`'.includes(seg[i + 1])) cur += seg[++i];
      else if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasTok) { toks.push(cur); cur = ''; hasTok = false; }
      continue;
    }
    hasTok = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      if (process.platform === 'win32' && (/^[A-Za-z]:\\/.test(cur) || /^[A-Za-z]:\\/.test(seg.slice(Math.max(0, i - 2))))) {
        cur += ch;
      } else {
        cur += seg[++i];
      }
      continue;
    }
    cur += ch;
  }
  if (hasTok) toks.push(cur);
  return toks;
}

function expandVarsInString(s, vars) {
  let out = s;
  for (const [k, v] of vars.entries()) {
    out = out.replace(new RegExp(`\\$\\{${k}\\}|\\$${k}(?![A-Za-z0-9_])`, 'g'), v);
  }
  return out;
}

function stripLeadingWrappers(tokens) {
  const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'nice', 'ionice', 'timeout', 'exec']);
  const envAssigns = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      envAssigns.push(t);
      i++;
      continue;
    }
    const base = path.basename(t).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
    if (WRAPPERS.has(base)) {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const fl = tokens[i++];
        if (fl === '--') break;
        if ((base === 'sudo' && /^-[ug]$/.test(fl)) || (base === 'env' && fl === '-u') || (base === 'nice' && fl === '-n')) {
          if (i < tokens.length) i++;
        }
      }
      continue;
    }
    break;
  }
  return { envAssigns, rest: tokens.slice(i) };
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

function globMayHitProtected(rawTarget, cwd, cfg, env) {
  const expanded = expandEnvAndTilde(rawTarget, cfg.homeDir, env);
  if (!/[*?[\]]/.test(expanded)) return false;
  const norm = normSlash(expanded);
  const absNorm = path.isAbsolute(norm) ? norm : normSlash(path.join(cwd, norm));
  const targetRepo = getRepoInfo(cwd, env);
  const { roots, alwaysDeny } = buildProtectedSet(targetRepo, cfg);
  const allProtected = [...roots, ...alwaysDeny].map((p) => canonKey(p));

  // Convert glob to regex
  const esc = canonKey(absNorm).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  const re = new RegExp(`^${esc}(?:/.*)?$`, 'i');
  const prefix = canonKey(absNorm.replace(/[*?[\]].*$/, '').replace(/\/+$/, '') || '/');

  for (const p of allProtected) {
    if (re.test(p)) return true;
    // e.g. rm -rf .claude/* where prefix is .claude and protected is .claude/settings.json
    if (p.startsWith(prefix === '/' ? '/' : `${prefix}/`)) {
      // Check if the glob prefix matches the directory above or inside protected
      if (re.test(p) || re.test(p.slice(0, p.lastIndexOf('/')))) return true;
    }
  }
  return false;
}

function extractNestedShellCommands(tokens) {
  const nested = [];
  if (!tokens.length) return nested;
  const bin = path.basename(tokens[0]).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
  if (['sh', 'bash', 'zsh', 'dash'].includes(bin)) {
    for (let i = 1; i < tokens.length; i++) {
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(tokens[i]) && i + 1 < tokens.length) {
        nested.push(tokens[i + 1]);
        break;
      }
    }
  } else if (bin === 'eval') {
    if (tokens.length > 1) nested.push(tokens.slice(1).join(' '));
  } else if (bin === 'cmd') {
    const idx = tokens.findIndex((t, j) => j > 0 && /^\/c$/i.test(t));
    if (idx > 0 && idx + 1 < tokens.length) nested.push(tokens.slice(idx + 1).join(' '));
  } else if (bin === 'pwsh' || bin === 'powershell') {
    const idx = tokens.findIndex((t, j) => j > 0 && /^-(?:c|command)$/i.test(t));
    if (idx > 0 && idx + 1 < tokens.length) nested.push(tokens.slice(idx + 1).join(' '));
  } else if (bin === 'invoke-expression' || bin === 'iex') {
    if (tokens.length > 1) nested.push(tokens.slice(1).join(' '));
  }
  return nested;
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
  const WRITE_CALL_RE = /\b(?:writeFileSync|appendFileSync|writeFile|appendFile|openSync|createWriteStream|unlinkSync|rmSync|renameSync|copyFileSync|chmodSync|truncateSync|write_text|write_bytes|os\.remove|os\.unlink|os\.replace|shutil\.(?:copy|move|rmtree)|open\s*\([^)]*['"][wax+])/i;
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

  const { segs, unclosed } = splitSegments(rawCmd);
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
    const rawTokens = tokenizeSimple(withoutRedirs);
    if (!rawTokens.length) continue;

    const { rest } = stripLeadingWrappers(rawTokens);
    if (!rest.length) continue;

    const bin = path.basename(rest[0]).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
    const args = rest.slice(1);

    // Track cd / Set-Location
    if (bin === 'cd' || bin === 'set-location' || bin === 'sl') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) effCwd = nextDir;
      }
      continue;
    }

    // Nested shells
    for (const inner of extractNestedShellCommands(rest)) {
      const v = checkShellWrites(inner, effCwd, cfg, env, depth + 1);
      if (v) return v;
    }

    // Inline interpreters
    const interpV = checkInterpreterWrite(rest, effCwd, cfg, env);
    if (interpV) return interpV;

    // Collect write targets per mutating verb
    const writeTargets = [];
    const positional = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { positional.push(...args.slice(i + 1)); break; }
      if (a.startsWith('-')) {
        if (/^-(?:destination|filepath|path|literalpath)$/i.test(a) && i + 1 < args.length) {
          writeTargets.push(args[++i]);
        } else if (bin === 'cp' || bin === 'mv') {
          if (a === '-t' && i + 1 < args.length) writeTargets.push(args[++i]);
          else if (a.startsWith('-t') && a.length > 2) writeTargets.push(a.slice(2));
        } else if (bin === 'sed' && (a === '-e' || a === '--expression' || a === '-f' || a === '--file') && i + 1 < args.length) {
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
      if (positional.length >= 2) writeTargets.push(positional[positional.length - 1]);
    } else if (bin === 'mv') {
      writeTargets.push(...positional); // both source and dest mutate
    } else if (['rm', 'unlink', 'rmdir', 'touch', 'chmod', 'chown', 'truncate', 'del', 'erase'].includes(bin)) {
      writeTargets.push(...positional);
    } else if (bin === 'dd') {
      for (const a of args) if (a.startsWith('of=')) writeTargets.push(a.slice(3));
    } else if (['set-content', 'add-content', 'out-file', 'new-item', 'clear-content', 'remove-item', 'rename-item', 'sc', 'ac', 'ri'].includes(bin)) {
      if (positional.length >= 1) writeTargets.push(positional[0]);
    } else if (bin === 'copy-item' || bin === 'cpi') {
      if (positional.length >= 2) writeTargets.push(positional[positional.length - 1]);
    } else if (bin === 'move-item' || bin === 'mi') {
      writeTargets.push(...positional);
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

// ---- Rule 2: Bypass flags & repo settings writes ----

const PROSE_BINS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk']);

function checkBypassFlags(rawCmd, depth = 0) {
  if (depth > 4) {
    return {
      rule: 'fail-closed',
      detail: 'nested command exceeded maximum inspection depth',
      why: 'deeply nested shell strings cannot be verified against bypass-flag rules',
      how: 'run the git or gh command directly without nested shell wrappers',
    };
  }

  for (const sub of extractCommandSubstitutions(rawCmd)) {
    const v = checkBypassFlags(sub, depth + 1);
    if (v) return v;
  }

  const { segs } = splitSegments(rawCmd);
  const allEnvAssigns = [];
  const assignedVars = new Map();

  for (const rawSeg of segs) {
    // PowerShell $env:VAR = 'val'
    const psEnvM = rawSeg.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i);
    if (psEnvM) {
      const val = foldShellQuotesAndEscapes(psEnvM[2].trim());
      allEnvAssigns.push(`${psEnvM[1]}=${val}`);
      assignedVars.set(psEnvM[1], val);
      continue;
    }
    // PowerShell Set-Item (-Path)? Env:\?VAR (-Value)? val
    const psSetItem = rawSeg.match(/^Set-Item\s+(?:-Path\s+)?['"]?Env:[\\/]([A-Za-z_][A-Za-z0-9_]*)['"]?\s+(?:-Value\s+)?(.+)$/i);
    if (psSetItem) {
      const val = foldShellQuotesAndEscapes(psSetItem[2].trim());
      allEnvAssigns.push(`${psSetItem[1]}=${val}`);
      assignedVars.set(psSetItem[1], val);
      continue;
    }
    // Track exported env vars like `export HUSKY=0` or `HUSKY=0; export HUSKY`
    if (/^export\s+/.test(rawSeg)) {
      const expToks = tokenizeSimple(rawSeg.replace(/^export\s+/, ''));
      for (const tok of expToks) {
        const eq = tok.indexOf('=');
        if (eq > 0) {
          const k = tok.slice(0, eq);
          const v = tok.slice(eq + 1);
          assignedVars.set(k, v);
          allEnvAssigns.push(`${k}=${v}`);
        } else if (assignedVars.has(tok)) {
          allEnvAssigns.push(`${tok}=${assignedVars.get(tok)}`);
        }
      }
      continue;
    }
    const tokens = tokenizeSimple(rawSeg);
    if (!tokens.length) continue;

    // Pure POSIX variable assignment segment (e.g. `HUSKY=0`)
    if (tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) {
      for (const t of tokens) {
        const eq = t.indexOf('=');
        assignedVars.set(t.slice(0, eq), t.slice(eq + 1));
      }
      continue;
    }

    // Check nested shells first
    const { envAssigns, rest } = stripLeadingWrappers(tokens);
    const activeEnvs = [...allEnvAssigns, ...envAssigns];
    if (!rest.length) continue;

    for (const inner of extractNestedShellCommands(rest)) {
      const v = checkBypassFlags(inner, depth + 1);
      if (v) return v;
    }

    const bin = path.basename(rest[0]).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
    const args = rest.slice(1);

    // Skip pure prose printers/searchers
    if (PROSE_BINS.has(bin)) continue;

    // Env-var hook bypasses (HUSKY=0, HUSKY_SKIP_HOOKS, SKIP_SIMPLE_GIT_HOOKS, LEFTHOOK=0)
    if (['git', 'npm', 'npx', 'yarn', 'pnpm'].includes(bin)) {
      for (const e of activeEnvs) {
        if (/^(?:HUSKY=0|HUSKY_SKIP_HOOKS=.+|SKIP_SIMPLE_GIT_HOOKS=.+|LEFTHOOK=0)$/i.test(e)) {
          return {
            rule: 'bypass-hook-env',
            detail: `hook-skipping environment variable (${e}) is blocked`,
            why: 'disabling git hooks via environment variables bypasses pre-commit and pre-push checks',
            how: 'run the command without hook-skipping environment variables and fix any failing check',
          };
        }
        if (/^GIT_CONFIG_(?:KEY_\d+|PARAMETERS)=.*core\.hookspath/i.test(e)) {
          return {
            rule: 'bypass-hooks-path',
            detail: `git config env injection (${e}) modifying core.hooksPath is blocked`,
            why: 'overriding core.hooksPath disables repository git hooks',
            how: 'run git without GIT_CONFIG_* core.hooksPath overrides',
          };
        }
      }
    }

    // ---- git commands ----
    if (bin === 'git') {
      // Parse global git flags to find subcommand and detect -c / --config-env overrides
      let subIdx = 0;
      const globalOptsWithArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
      while (subIdx < args.length) {
        const a = args[subIdx];
        if (a === '-c' && subIdx + 1 < args.length) {
          const kv = args[subIdx + 1];
          const v = checkGitConfigOverride(kv);
          if (v) return v;
          subIdx += 2;
          continue;
        }
        if (a.startsWith('-c') && a.length > 2) {
          const v = checkGitConfigOverride(a.slice(2));
          if (v) return v;
          subIdx++;
          continue;
        }
        if (a.startsWith('--config-env=')) {
          const v = checkGitConfigOverride(a.slice('--config-env='.length));
          if (v) return v;
          subIdx++;
          continue;
        }
        if (a === '--config-env' && subIdx + 1 < args.length) {
          const v = checkGitConfigOverride(args[subIdx + 1]);
          if (v) return v;
          subIdx += 2;
          continue;
        }
        if (globalOptsWithArg.has(a)) {
          subIdx += 2;
          continue;
        }
        if (a.startsWith('-')) {
          subIdx++;
          continue;
        }
        break;
      }

      const sub = (args[subIdx] || '').toLowerCase();
      const subArgs = args.slice(subIdx + 1);

      // Filter out value arguments to -m / --message / -F / --file / --author so commit messages mentioning flags pass
      const flagArgs = [];
      const postDashArgs = [];
      const VALUE_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '--reedit-message', '--author', '--date']);
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === '--') { postDashArgs.push(...subArgs.slice(i + 1)); break; }
        if (VALUE_FLAGS.has(a)) { i++; continue; }
        if (/^-(?:m|F).+/.test(a) || /^--(?:message|file)=/.test(a)) continue;
        flagArgs.push(a);
      }

      // --no-verify on git
      if (flagArgs.some((a) => a === '--no-verify')) {
        return {
          rule: 'bypass-no-verify',
          detail: `git ${sub} --no-verify is blocked`,
          why: '--no-verify skips pre-commit, commit-msg, and pre-push verification hooks',
          how: `run git ${sub} without --no-verify and address any hook failure directly`,
        };
      }

      // -n on git commit ONLY (and combined short flags like -nm, -an; NOT git push -n or git log -n)
      if (sub === 'commit') {
        if (flagArgs.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) {
          return {
            rule: 'bypass-commit-short-no-verify',
            detail: 'git commit -n (--no-verify shorthand) is blocked',
            why: '-n on git commit is shorthand for --no-verify and skips commit hooks',
            how: 'run git commit without -n (for example: git commit -m "<message>")',
          };
        }
      }

      // git config setting core.hooksPath (reads --get / no-value / --unset and Git 2.46+ get/unset/list allowed)
      if (sub === 'config') {
        const isReadOrUnset = subArgs.some((a) => ['--get', '--get-all', '--get-regexp', '--unset', '--unset-all', '--list', '-l', '--show-origin'].includes(a));
        const pos = [];
        const cfgOptsWithArg = new Set(['--file', '-f', '--value', '--comment', '--default', '--type']);
        for (let i = 0; i < subArgs.length; i++) {
          const a = subArgs[i];
          if (cfgOptsWithArg.has(a)) { i++; continue; }
          if (a.startsWith('-')) continue;
          pos.push(a);
        }
        const firstLow = (pos[0] || '').toLowerCase();
        const isSubRead = firstLow === 'get' || firstLow === 'unset' || firstLow === 'list';
        const isSubSet = firstLow === 'set';
        const cfgKey = isSubSet ? (pos[1] || '').toLowerCase() : firstLow;
        const hasCfgVal = isSubSet ? pos.length >= 3 : pos.length >= 2;
        if (!isReadOrUnset && !isSubRead && hasCfgVal && cfgKey === 'core.hookspath') {
          return {
            rule: 'bypass-hooks-path',
            detail: 'setting git config core.hooksPath is blocked',
            why: 'changing core.hooksPath redirects or disables repository git hooks',
            how: 'leave core.hooksPath unchanged; use git config --get core.hooksPath if you only need to inspect it',
          };
        }
      }

      // Force push flags on git push
      if (sub === 'push') {
        for (const a of flagArgs) {
          if (a === '--force' || a === '-f' || a === '--force-with-lease' || a.startsWith('--force-with-lease=') || a === '--force-if-includes') {
            return {
              rule: 'bypass-force-push',
              detail: `git push ${a} is blocked`,
              why: 'force-pushing rewrites remote history and bypasses fast-forward branch safety',
              how: 'push a new commit on your feature branch without force flags (git push -u origin <branch>)',
            };
          }
          if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
            return {
              rule: 'bypass-force-push',
              detail: `git push ${a} (short force flag) is blocked`,
              why: 'force-pushing rewrites remote history and bypasses fast-forward branch safety',
              how: 'push a new commit on your feature branch without -f (git push -u origin <branch>)',
            };
          }
        }
        for (const a of [...flagArgs.filter((x) => !x.startsWith('-')), ...postDashArgs]) {
          if (a.startsWith('+') && a.length > 1) {
            return {
              rule: 'bypass-force-push',
              detail: `git push force refspec (${a}) is blocked`,
              why: 'a leading + refspec forces a non-fast-forward update',
              how: 'push without the leading + prefix (git push origin <branch>)',
            };
          }
        }
      }
    }

    // ---- gh commands ----
    if (bin === 'gh') {
      const sub1 = (args[0] || '').toLowerCase();
      const sub2 = (args[1] || '').toLowerCase();

      if (args.some((a) => a === '--admin' || /^--admin=(?!false$|0$)/i.test(a))) {
        return {
          rule: 'bypass-gh-admin',
          detail: 'gh --admin flag is blocked',
          why: '--admin bypasses required status checks and branch protection rules',
          how: 'wait for required checks and reviews to pass, then merge without --admin',
        };
      }

      if (sub1 === 'pr' && sub2 === 'merge' && args.some((a) => a === '--auto' || /^--auto=(?!false$|0$)/i.test(a))) {
        const hasTarget = args.slice(2).some((a) => !a.startsWith('-') && (/^\d+$/.test(a) || /^https?:\/\//.test(a)));
        if (!hasTarget) {
          return {
            rule: 'bypass-gh-admin',
            detail: 'bare gh pr merge --auto without an explicit PR number or URL is blocked',
            why: 'enabling auto-merge without naming the exact pull request risks merging the wrong branch',
            how: 'specify the pull request number explicitly (gh pr merge <number> --squash)',
          };
        }
      }

      // gh repo edit|delete|rename|archive|unarchive (help allowed)
      if (sub1 === 'repo' && ['edit', 'delete', 'rename', 'archive', 'unarchive'].includes(sub2)) {
        if (!args.includes('--help') && !args.includes('-h')) {
          return {
            rule: 'bypass-repo-settings-write',
            detail: `gh repo ${sub2} is blocked`,
            why: 'modifying repository settings or lifecycle state is a human-only administrative action',
            how: 'report the desired repository setting change to the repository owner instead of running gh repo ' + sub2,
          };
        }
      }

      // gh api writes to protected repository settings endpoints
      if (sub1 === 'api') {
        const v = checkGhApiSettingsWrite(args.slice(1));
        if (v) return v;
      }
    }

    // ---- HTTP client writes to api.github.com/repos/<o>/<r>/... protected settings ----
    if (['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm'].includes(bin)) {
      const v = checkHttpSettingsWrite(bin, args);
      if (v) return v;
    }
  }
  return null;
}

function checkGitConfigOverride(kv) {
  const eq = kv.indexOf('=');
  const key = (eq >= 0 ? kv.slice(0, eq) : kv).trim().toLowerCase();
  const val = eq >= 0 ? kv.slice(eq + 1).trim() : '';
  if (key === 'core.hookspath') {
    return {
      rule: 'bypass-hooks-path',
      detail: `git -c ${kv} is blocked`,
      why: 'overriding core.hooksPath disables repository git hooks',
      how: 'run git without -c core.hooksPath and let the configured hooks execute',
    };
  }
  if (key === 'push.default' || /^remote\.[^.]+\.push$/.test(key) || /^branch\.[^.]+\.merge$/.test(key) || /^url\..+\.insteadof$/.test(key)) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git -c ${key}=... push-redirect override is blocked`,
      why: 'per-command config overrides can silently redirect pushes to protected branches or remotes',
      how: 'pass an explicit remote and feature branch refspec without -c push/remote/branch overrides',
    };
  }
  if (key.startsWith('alias.') && val.startsWith('!')) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git -c ${key}=!... shell alias override is blocked`,
      why: 'inline shell aliases can hide bypassed git flags from inspection',
      how: 'run the git subcommand directly without an inline shell alias',
    };
  }
  return null;
}

const PROTECTED_API_PATH_RE = /^\/?repos\/[^/\s]+\/[^/\s]+(?:\/(?:branches\/[^/\s]+\/protection|rulesets|actions\/permissions|collaborators|hooks|keys|environments|pages|vulnerability-alerts|automated-security-fixes)(?:\/.*)?)?$/i;
const GRAPHQL_SETTINGS_MUTATION_RE = /\b(?:updateRepository|deleteRepository|transferRepository|createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset)\b/;

function checkGhApiSettingsWrite(apiArgs) {
  let method = null;
  let hasBodyFlag = false;
  let endpoint = '';
  let graphqlQuery = '';
  let unreadableQuery = false;

  for (let i = 0; i < apiArgs.length; i++) {
    const a = apiArgs[i];
    if (a === '-X' || a === '--method') {
      if (i + 1 >= apiArgs.length) {
        return {
          rule: 'fail-closed',
          detail: 'gh api -X/--method missing HTTP method value',
          why: 'an incomplete method flag cannot be classified as read-only',
          how: 'specify an explicit read-only method (-X GET) or remove the incomplete flag',
        };
      }
      method = apiArgs[++i].toUpperCase();
      continue;
    }
    if (/^-X.+/.test(a)) { method = a.slice(2).toUpperCase(); continue; }
    if (a.startsWith('--method=')) { method = a.slice('--method='.length).toUpperCase(); continue; }
    if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') {
      hasBodyFlag = true;
      const val = apiArgs[++i] || '';
      if (/^query=/i.test(val)) {
        const qv = val.slice(6);
        if (qv.startsWith('@')) unreadableQuery = true;
        else graphqlQuery += ' ' + qv;
      }
      continue;
    }
    if (a.startsWith('--field=') || a.startsWith('--raw-field=') || ((a.startsWith('-f') || a.startsWith('-F')) && a.length > 2)) {
      hasBodyFlag = true;
      const val = a.startsWith('--field=')
        ? a.slice('--field='.length)
        : a.startsWith('--raw-field=')
          ? a.slice('--raw-field='.length)
          : a.slice(2);
      if (/^query=/i.test(val)) {
        const qv = val.slice(6);
        if (qv.startsWith('@')) unreadableQuery = true;
        else graphqlQuery += ' ' + qv;
      }
      continue;
    }
    if (a === '--input' || a.startsWith('--input=')) {
      hasBodyFlag = true;
      unreadableQuery = true;
      if (a === '--input') i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (!endpoint) endpoint = a;
  }

  const effectiveMethod = method || (hasBodyFlag ? 'POST' : 'GET');
  if (endpoint.toLowerCase() === 'graphql') {
    if (unreadableQuery) {
      return {
        rule: 'bypass-repo-settings-write',
        detail: 'gh api graphql with file-backed query (@file/--input) is blocked',
        why: 'file-backed GraphQL payloads cannot be inspected for repository-settings mutations',
        how: 'pass an inline read-only GraphQL query string or ask a human to apply settings changes',
      };
    }
    if (GRAPHQL_SETTINGS_MUTATION_RE.test(graphqlQuery)) {
      return {
        rule: 'bypass-repo-settings-write',
        detail: 'gh api graphql mutation modifying repository or branch protection settings is blocked',
        why: 'branch protection and repository settings changes require human administration',
        how: 'surface the proposed GraphQL settings change to the repository owner instead of executing it',
      };
    }
    return null;
  }

  if (effectiveMethod === 'GET' || effectiveMethod === 'HEAD') return null;
  if (PROTECTED_API_PATH_RE.test(endpoint)) {
    return {
      rule: 'bypass-repo-settings-write',
      detail: `gh api ${effectiveMethod} ${endpoint} is blocked`,
      why: 'mutating repository settings, rulesets, or branch protection can weaken merge guardrails',
      how: 'use read-only GET queries or ask the repository owner to apply settings changes',
    };
  }
  return null;
}

function checkHttpSettingsWrite(bin, args) {
  let method = null;
  let hasBody = false;
  let url = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(?:-X|--request|-Method)$/i.test(a) && i + 1 < args.length) { method = args[++i].toUpperCase(); continue; }
    if (/^-X.+/.test(a)) { method = a.slice(2).toUpperCase(); continue; }
    if (/^(?:-d|--data.*|-F|-T|--post-data|-Body|-InFile)$/i.test(a)) { hasBody = true; continue; }
    if (/^https?:\/\/api\.github\.com\//i.test(a)) url = a;
  }
  if (!url) return null;
  const effectiveMethod = method || (hasBody ? 'POST' : 'GET');
  if (effectiveMethod === 'GET' || effectiveMethod === 'HEAD') return null;
  const pathPart = url.replace(/^https?:\/\/api\.github\.com\/?/i, '').split('?')[0];
  if (PROTECTED_API_PATH_RE.test(pathPart)) {
    return {
      rule: 'bypass-repo-settings-write',
      detail: `${bin} ${effectiveMethod} to GitHub settings endpoint (${pathPart}) is blocked`,
      why: 'mutating repository settings or branch protection via HTTP API weakens merge guardrails',
      how: 'use read-only GET requests or ask the repository owner to change repository settings',
    };
  }
  return null;
}

// ---- Rule 3: Default branch commit & push protection ----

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
  const { segs } = splitSegments(rawCmd);
  let effCwd = cwd;

  for (const rawSeg of segs) {
    const tokens = tokenizeSimple(rawSeg);
    if (!tokens.length) continue;
    const { rest } = stripLeadingWrappers(tokens);
    if (!rest.length) continue;

    for (const inner of extractNestedShellCommands(rest)) {
      const v = checkDefaultBranch(inner, effCwd, cfg, env, depth + 1);
      if (v) return v;
    }

    const bin = path.basename(rest[0]).toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
    const args = rest.slice(1);
    if (PROSE_BINS.has(bin)) continue;

    if (bin === 'cd' || bin === 'set-location' || bin === 'sl') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      if (targetArg) {
        const nextDir = canonicalizeTarget(targetArg, effCwd, cfg.homeDir, env);
        if (nextDir) effCwd = nextDir;
      }
      continue;
    }

    if (bin !== 'git') continue;

    let repoDir = effCwd;
    let subIdx = 0;
    const globalOptsWithArg = new Set(['-c', '--namespace', '--super-prefix', '--config-env']);
    while (subIdx < args.length) {
      const a = args[subIdx];
      if (a === '-C' && subIdx + 1 < args.length) {
        repoDir = canonicalizeTarget(args[subIdx + 1], repoDir, cfg.homeDir, env) || repoDir;
        subIdx += 2;
        continue;
      }
      if ((a === '--work-tree' || a === '--git-dir') && subIdx + 1 < args.length) {
        repoDir = canonicalizeTarget(args[subIdx + 1], repoDir, cfg.homeDir, env) || repoDir;
        subIdx += 2;
        continue;
      }
      if (a.startsWith('--work-tree=') || a.startsWith('--git-dir=')) {
        const val = a.slice(a.indexOf('=') + 1);
        repoDir = canonicalizeTarget(val, repoDir, cfg.homeDir, env) || repoDir;
        subIdx++;
        continue;
      }
      if (globalOptsWithArg.has(a)) { subIdx += 2; continue; }
      if (a.startsWith('-')) { subIdx++; continue; }
      break;
    }

    const sub = (args[subIdx] || '').toLowerCase();
    const subArgs = args.slice(subIdx + 1);
    if (sub !== 'commit' && sub !== 'push') continue;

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
        const dst = dstRaw.replace(/^refs\/heads\//, '');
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
        checkBypassFlags(input.command) ||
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
  try {
    let selfPath = fs.realpathSync.native(fileURLToPath(metaUrl));
    let argPath = fs.realpathSync.native(path.resolve(argv1));
    if (process.platform === 'win32') {
      selfPath = selfPath.toLowerCase();
      argPath = argPath.toLowerCase();
    }
    return selfPath === argPath;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  runCli();
}
