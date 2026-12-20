#!/usr/bin/env node
// @bndry.dev/claim-binding CLI & Stop-hook runner (pure Node ESM, zero deps).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  STDIN_TIMEOUT_DEFAULT_MS,
  STDIN_TIMEOUT_FLOOR_MS,
  TAIL_BYTES,
  escapeHonoured,
  evaluateStop,
  finalTextFromEntries,
  formatDenialProse,
  formatReplayReport,
  isSubagentPayload,
  laneEscapeSuffix,
  parseEntries,
  replayTranscriptText,
  repoFromRemote,
} from './register.js';

function hasCompleteJsonObject(buf) {
  const trimmed = buf.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export function readHookStdin({ timeoutMs, input = process.stdin, env = process.env } = {}) {
  const envMs = Number(env.CLAIM_BINDING_STDIN_TIMEOUT_MS);
  const bound = Number.isFinite(timeoutMs)
    ? Math.max(STDIN_TIMEOUT_FLOOR_MS, Math.floor(timeoutMs))
    : Number.isFinite(envMs) && env.CLAIM_BINDING_STDIN_TIMEOUT_MS?.trim()
      ? Math.max(STDIN_TIMEOUT_FLOOR_MS, Math.floor(envMs))
      : STDIN_TIMEOUT_DEFAULT_MS;

  return new Promise((resolve) => {
    const decoder = new StringDecoder('utf8');
    let raw = '';
    let settled = false;
    let timer = null;

    const finish = (outcome, payload = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      if (typeof input.pause === 'function') input.pause();
      resolve({ outcome, raw: payload, timeoutMs: bound });
    };

    const onData = (chunk) => {
      raw += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (hasCompleteJsonObject(raw)) {
        raw += decoder.end();
        finish('data', raw);
      }
    };
    const onEnd = () => {
      raw += decoder.end();
      if (raw.trim().length > 0) finish('data', raw);
      else finish('eof-empty', '');
    };
    const onError = () => finish('error', '');

    timer = setTimeout(() => finish('timeout', ''), bound);
    if (typeof timer.unref === 'function') timer.unref();

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    if (typeof input.resume === 'function') input.resume();
  });
}

export function describeStdinOutcome(res) {
  if (!res) return 'unknown stdin state';
  if (res.outcome === 'eof-empty') return 'empty stdin (EOF with no payload)';
  if (res.outcome === 'timeout') return `stdin read timed out after ${res.timeoutMs}ms`;
  if (res.outcome === 'error') return 'stdin read error';
  return res.outcome;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function resolveProjectRoot(cwd = '') {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const realCwd = safeRealpath(cwd.trim());
  const home = safeRealpath(os.homedir());

  const findAncestor = (predicate) => {
    let cur = realCwd;
    for (;;) {
      if ((!samePath(cur, home) || samePath(realCwd, home)) && predicate(cur)) {
        return safeRealpath(cur);
      }
      const parent = path.dirname(cur);
      if (parent === cur) return '';
      cur = parent;
    }
  };

  const gitRoot = findAncestor((dir) => fs.existsSync(path.join(dir, '.git')));
  if (gitRoot) return gitRoot;
  const cfgRoot = findAncestor((dir) => fs.existsSync(path.join(dir, '.claude', 'claim-binding.json')));
  if (cfgRoot) return cfgRoot;
  return realCwd;
}

function parseStrictBoundInt(fileCfg, key, fallback, min, max, cfgPath) {
  if (!Object.prototype.hasOwnProperty.call(fileCfg, key) || fileCfg[key] === undefined) {
    return fallback;
  }
  const v = fileCfg[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`invalid config at ${cfgPath}: ${key} must be an integer between ${min} and ${max}`);
  }
  return v;
}

export function loadConfig(cwd = '', env = process.env) {
  const projectRoot = resolveProjectRoot(cwd);
  let fileCfg = {};
  const rawExplicitCfg = typeof env.CLAIM_BINDING_CONFIG === 'string' && env.CLAIM_BINDING_CONFIG.trim() !== ''
    ? env.CLAIM_BINDING_CONFIG.trim()
    : '';
  const baseDir = projectRoot || process.cwd();
  const explicitCfg = rawExplicitCfg ? resolveRealPath(rawExplicitCfg, baseDir) : '';
  const cfgPath = explicitCfg || (projectRoot ? path.join(projectRoot, '.claude', 'claim-binding.json') : '');
  if (cfgPath) {
    let raw = null;
    try {
      raw = fs.readFileSync(cfgPath, 'utf8');
    } catch (err) {
      if (!explicitCfg && err && err.code === 'ENOENT') {
        raw = null;
      } else {
        throw new Error(`invalid config at ${cfgPath}: ${err && err.message ? err.message : String(err)}`);
      }
    }
    if (raw !== null) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`invalid config at ${cfgPath}: ${err && err.message ? err.message : String(err)}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`invalid config at ${cfgPath}: root must be a JSON object`);
      }
      fileCfg = parsed;
    }
  }

  let measuredCap = DEFAULT_CONFIG.measuredCap;
  if (Object.prototype.hasOwnProperty.call(fileCfg, 'measuredCap') && fileCfg.measuredCap !== undefined) {
    if (typeof fileCfg.measuredCap !== 'boolean') {
      throw new Error(`invalid config at ${cfgPath}: measuredCap must be a boolean`);
    }
    measuredCap = fileCfg.measuredCap;
  }

  const envCap = env.CLAIM_BINDING_MEASURED_CAP;
  if (envCap !== undefined) {
    if (typeof envCap !== 'string') {
      throw new Error('invalid config: CLAIM_BINDING_MEASURED_CAP must be a string');
    }
    const trimmed = envCap.trim();
    if (trimmed !== '') {
      const low = trimmed.toLowerCase();
      if (low === '0' || low === 'false' || low === 'off') measuredCap = false;
      else if (low === '1' || low === 'true' || low === 'on') measuredCap = true;
      else throw new Error(`invalid config: CLAIM_BINDING_MEASURED_CAP has unsupported value ${JSON.stringify(trimmed)}`);
    }
  }

  let overrideMarker = DEFAULT_CONFIG.overrideMarker;
  if (Object.prototype.hasOwnProperty.call(fileCfg, 'overrideMarker') && fileCfg.overrideMarker !== undefined) {
    if (typeof fileCfg.overrideMarker !== 'string' || fileCfg.overrideMarker.trim() === '') {
      throw new Error(`invalid config at ${cfgPath}: overrideMarker must be a non-empty string`);
    }
    overrideMarker = fileCfg.overrideMarker.trim();
  }

  let fileStateDir = '';
  if (Object.prototype.hasOwnProperty.call(fileCfg, 'stateDir') && fileCfg.stateDir !== undefined) {
    if (typeof fileCfg.stateDir !== 'string' || fileCfg.stateDir.trim() === '' || /[\0\r\n]/.test(fileCfg.stateDir)) {
      throw new Error(`invalid config at ${cfgPath}: stateDir must be a non-empty path string`);
    }
    fileStateDir = fileCfg.stateDir.trim();
  }

  let envStateDir = '';
  if (typeof env.CLAIM_BINDING_STATE_DIR === 'string' && env.CLAIM_BINDING_STATE_DIR.trim() !== '') {
    if (/[\0\r\n]/.test(env.CLAIM_BINDING_STATE_DIR)) {
      throw new Error('invalid config: CLAIM_BINDING_STATE_DIR contains invalid characters');
    }
    envStateDir = env.CLAIM_BINDING_STATE_DIR.trim();
  }

  const resolveRel = (p) => resolveRealPath(p, baseDir);
  const stateDir = envStateDir
    ? resolveRel(envStateDir)
    : fileStateDir
      ? resolveRel(fileStateDir)
      : path.join(projectRoot || safeRealpath(os.homedir()), '.claude', 'state', 'claim-binding');

  return {
    measuredCap,
    maxConsecutiveBlocks: parseStrictBoundInt(fileCfg, 'maxConsecutiveBlocks', DEFAULT_CONFIG.maxConsecutiveBlocks, 1, 20, cfgPath),
    denialCap: parseStrictBoundInt(fileCfg, 'denialCap', DEFAULT_CONFIG.denialCap, 1, 10, cfgPath),
    window: parseStrictBoundInt(fileCfg, 'window', DEFAULT_CONFIG.window, 1, 200, cfgPath),
    turnWindowMax: parseStrictBoundInt(fileCfg, 'turnWindowMax', DEFAULT_CONFIG.turnWindowMax, 10, 500, cfgPath),
    minWords: parseStrictBoundInt(fileCfg, 'minWords', DEFAULT_CONFIG.minWords, 0, 200, cfgPath),
    overrideMarker,
    stateDir,
    projectRoot,
  };
}

const REPO_CACHE = new Map();

function parseOriginUrlFromGitConfig(text) {
  let inOriginRemote = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const sec = /^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/.exec(line);
    if (sec) {
      const hdr = sec[1].trim().replace(/^([A-Za-z]+)/, (s) => s.toLowerCase());
      inOriginRemote = /^remote\s+"origin"$/.test(hdr);
      continue;
    }
    if (!inOriginRemote) continue;
    const kv = /^\s*url\s*=\s*(.+?)\s*$/i.exec(line);
    if (kv) {
      const rawUrl = kv[1].replace(/^"(.*)"$/, '$1').trim();
      const repo = repoFromRemote(rawUrl);
      if (repo) return repo;
    }
  }
  return null;
}

function resolveGitConfigPaths(projectRoot) {
  if (!projectRoot) return [];
  const dotGit = path.join(projectRoot, '.git');
  let st;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return [];
  }
  if (st.isDirectory()) return [path.join(dotGit, 'config')];
  if (!st.isFile()) return [];
  let pointer;
  try {
    pointer = fs.readFileSync(dotGit, 'utf8');
  } catch {
    return [];
  }
  const m = /^gitdir:\s*(.+)$/m.exec(pointer);
  if (!m) return [];
  const gitDir = path.resolve(projectRoot, m[1].trim());
  const paths = [path.join(gitDir, 'config')];
  try {
    const commonRaw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (commonRaw) {
      const commonDir = path.resolve(gitDir, commonRaw);
      const commonCfg = path.join(commonDir, 'config');
      if (!samePath(commonCfg, paths[0])) paths.push(commonCfg);
    }
  } catch { /* no commondir */ }
  return paths;
}

export function sessionRepo(cwd) {
  const projectRoot = resolveProjectRoot(cwd);
  if (!projectRoot) return null;
  for (const cfgPath of resolveGitConfigPaths(projectRoot)) {
    let st;
    try {
      st = fs.statSync(cfgPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const cached = REPO_CACHE.get(cfgPath);
    let repo;
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      repo = cached.repo;
    } else {
      try {
        repo = parseOriginUrlFromGitConfig(fs.readFileSync(cfgPath, 'utf8'));
      } catch {
        repo = null;
      }
      REPO_CACHE.set(cfgPath, { mtimeMs: st.mtimeMs, size: st.size, repo });
    }
    if (repo) return repo;
  }
  return null;
}

function readTail(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`transcript_path is not a regular file: ${file}`);
  const n = Math.min(st.size, TAIL_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, st.size - n);
    let text = buf.toString('utf8');
    if (n < st.size) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function appendLog(stateDir, filename, line) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, filename), `${line}\n`, 'utf8');
}
function loopFilePath(stateDir, sessionId) {
  const hash = crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16);
  return path.join(stateDir, `loop-${hash}.json`);
}
function readLoop(stateDir, sessionId) {
  try { const d = JSON.parse(fs.readFileSync(loopFilePath(stateDir, sessionId), 'utf8')); if (d && typeof d === 'object') return d; } catch { /* fresh */ }
  return { session: sessionId, count: 0, turn: '', keys: {} };
}
function writeLoop(stateDir, sessionId, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(loopFilePath(stateDir, sessionId), JSON.stringify(state), 'utf8');
}
function currentTurnKey(entries) {
  let prompts = 0;
  let lastText = '';
  for (const e of entries) {
    const c = e?.type === 'user' ? e.message?.content : null;
    if (!c) continue;
    const isPrompt = typeof c === 'string' ? c.trim().length > 0 : Array.isArray(c) && c.some((b) => b?.type === 'text') && !c.some((b) => b?.type === 'tool_result');
    if (isPrompt) {
      prompts += 1;
      lastText = typeof c === 'string' ? c : c.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
    }
  }
  return `${prompts}:${crypto.createHash('sha256').update(lastText).digest('hex').slice(0, 12)}`;
}

export function handleStopPayload(payload, { env = process.env } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('payload is not a JSON object');
  }
  if (payload.hook_event_name !== 'Stop') {
    throw new Error(`hook_event_name is ${JSON.stringify(payload.hook_event_name)}, expected "Stop"`);
  }
  if (typeof payload.session_id !== 'string' || !payload.session_id) {
    throw new Error('missing session_id');
  }
  if (typeof payload.transcript_path !== 'string' || !payload.transcript_path) {
    throw new Error('missing transcript_path');
  }

  const sessionId = payload.session_id;
  const cfg = loadConfig(typeof payload.cwd === 'string' ? payload.cwd : '', env);
  const realTranscriptPath = safeRealpath(payload.transcript_path);
  const resolvedPayload = { ...payload, transcript_path: realTranscriptPath };
  const entries = parseEntries(readTail(realTranscriptPath));
  const finalText = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()
    ? payload.last_assistant_message
    : finalTextFromEntries(entries);
  const defaultRepo = () => sessionRepo(cfg.projectRoot);

  const unbound = evaluateStop(finalText, entries, {
    defaultRepo,
    measuredCap: cfg.measuredCap,
    window: cfg.window,
    turnWindowMax: cfg.turnWindowMax,
    minWords: cfg.minWords,
  });

  const turnKey = currentTurnKey(entries);
  if (unbound.length === 0) {
    if (fs.existsSync(loopFilePath(cfg.stateDir, sessionId))) {
      const prev = readLoop(cfg.stateDir, sessionId);
      const keys = prev.session === sessionId && prev.turn === turnKey && prev.keys ? prev.keys : {};
      writeLoop(cfg.stateDir, sessionId, { session: sessionId, count: 0, turn: turnKey, keys });
    }
    return { action: 'allow', exitCode: 0 };
  }

  const carriesToken = finalText.includes(cfg.overrideMarker);
  const subagentDetected = isSubagentPayload(payload) || isSubagentPayload(resolvedPayload);
  if (!subagentDetected && escapeHonoured(resolvedPayload, carriesToken)) {
    appendLog(
      cfg.stateDir,
      'overrides.log',
      `${new Date().toISOString()} override session=${sessionId} keys=${unbound.map((u) => u.key).join(',')}`,
    );
    writeLoop(cfg.stateDir, sessionId, { session: sessionId, count: 0, turn: turnKey, keys: {} });
    return { action: 'allow-override', exitCode: 0 };
  }

  const loop = readLoop(cfg.stateDir, sessionId);
  const sameSession = loop.session === sessionId;
  const turnKeys = sameSession && loop.turn === turnKey && loop.keys && typeof loop.keys === 'object' ? { ...loop.keys } : {};
  const isCapped = (u) => u.reason !== 'contradicted' && (turnKeys[u.key] || 0) >= cfg.denialCap;
  const capped = unbound.filter(isCapped);
  const live = unbound.filter((u) => !isCapped(u));

  if (capped.length) {
    const stamp = new Date().toISOString();
    for (const u of capped) {
      const rec = { ts: stamp, kind: 'capped', session: sessionId, turn: turnKey, key: u.key, word: u.word };
      appendLog(cfg.stateDir, 'denials.jsonl', JSON.stringify(rec));
      appendLog(cfg.stateDir, 'overrides.log', `${stamp} capped session=${sessionId} key=${u.key}`);
    }
  }
  if (live.length === 0) {
    writeLoop(cfg.stateDir, sessionId, { session: sessionId, count: 0, turn: turnKey, keys: turnKeys });
    return { action: 'allow-capped', exitCode: 0 };
  }

  if (sameSession && loop.count >= cfg.maxConsecutiveBlocks) {
    appendLog(
      cfg.stateDir,
      'overrides.log',
      `${new Date().toISOString()} LOOP-CAP session=${sessionId} keys=${live.map((u) => u.key).join(',')}`,
    );
    writeLoop(cfg.stateDir, sessionId, { session: sessionId, count: 0, turn: turnKey, keys: turnKeys });
    return { action: 'allow-loop-cap', exitCode: 0 };
  }

  const stamp = new Date().toISOString();
  for (const u of live) {
    if (u.reason !== 'contradicted') turnKeys[u.key] = (turnKeys[u.key] || 0) + 1;
    appendLog(
      cfg.stateDir,
      'denials.jsonl',
      JSON.stringify({ ts: stamp, kind: 'denial', session: sessionId, turn: turnKey, rule: u.rule, key: u.key, word: u.word, reason: u.reason }),
    );
  }
  writeLoop(cfg.stateDir, sessionId, { session: sessionId, count: sameSession ? loop.count + 1 : 1, turn: turnKey, keys: turnKeys });

  const escapeSuffix = laneEscapeSuffix(subagentDetected ? resolvedPayload : payload, carriesToken);
  const escapeLine = `Override token: ${cfg.overrideMarker} (appended to overrides.log).${escapeSuffix}`;
  const reason = formatDenialProse(live, escapeLine);
  return { action: 'block', exitCode: 0, output: { decision: 'block', reason } };
}

export function replayTranscript(filePath, opts = {}) {
  return replayTranscriptText(fs.readFileSync(filePath, 'utf8'), opts);
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const replayIdx = argv.indexOf('--replay');
  if (replayIdx !== -1) {
    const file = argv[replayIdx + 1];
    if (!file || file.startsWith('-')) {
      process.stderr.write('Usage: bndry-claim-binding --replay <transcript.jsonl> [--no-measured-cap] [--json]\n');
      return 1;
    }
    try {
      const cfg = loadConfig(process.cwd(), env);
      const measuredCap = argv.includes('--no-measured-cap') ? false : cfg.measuredCap;
      const report = replayTranscript(file, {
        measuredCap,
        overrideMarker: cfg.overrideMarker,
        window: cfg.window,
        turnWindowMax: cfg.turnWindowMax,
        minWords: cfg.minWords,
      });
      if (argv.includes('--json')) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatReplayReport(report));
      }
      return 0;
    } catch (err) {
      process.stderr.write(`claim-binding replay error: ${err && err.message ? err.message : String(err)}\n`);
      return 1;
    }
  }

  try {
    if (env.CLAIM_BINDING_FORCE_THROW === '1') throw new Error('forced throw (test seam)');
    const read = await readHookStdin({ env });
    if (read.outcome !== 'data') throw new Error(`stdin undecided: ${describeStdinOutcome(read)}`);
    const payload = JSON.parse(read.raw);
    const res = handleStopPayload(payload, { env });
    if (res.output) process.stdout.write(`${JSON.stringify(res.output)}\n`);
    return res.exitCode;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    process.stderr.write(`CLAIM-BINDING fail-closed: ${message}\n`);
    return 2;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveRealPath(rawPath, baseDir) {
  const abs = path.isAbsolute(rawPath);
  const root = abs ? path.parse(rawPath).root : '';
  let cur = safeRealpath(abs ? root : baseDir);
  for (const seg of (abs ? rawPath.slice(root.length) : rawPath).split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { cur = safeRealpath(path.dirname(cur)); continue; }
    const next = path.join(cur, seg);
    try { cur = fs.realpathSync.native(next); } catch { cur = next; }
  }
  return cur;
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  const self = safeRealpath(fileURLToPath(import.meta.url));
  const entry = safeRealpath(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isDirectMain()) {
  runCli().then((code) => { process.exitCode = code; });
}
