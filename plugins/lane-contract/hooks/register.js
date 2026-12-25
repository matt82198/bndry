// @bndry.dev/lane-contract (v0.1.0) — Refusal-first Agent/Task dispatch guard. Zero deps, zero imports, no network.
export const CAPABILITIES = Object.freeze(['pointer-brief-cap', 'contract-citation-gate', 'purpose-pin-gate', 'readonly-write-guard', 'fail-closed-config']);
export const DEFAULT_CONFIG = Object.freeze({ enabled: true, maxInlineBytes: 1200, fastTierPattern: 'haiku', briefDir: '.bndry/briefs', progressDir: '.bndry/progress', contractPath: '.bndry/LANE-CONTRACT-MIN.md', requirePurposeOnBuild: true, agentsDir: '.claude/agents' });
export const PURPOSE_SHAPE = 'PURPOSE: this artifact exists to <one-line purpose>; status: real|throwaway|oracle';
export const LANE_CONTRACT_HINT = 'Lane contract: cite .bndry/LANE-CONTRACT-MIN.md on write-capable dispatches; keep fast-tier (haiku) inline prompts <= 1200 UTF-8 bytes or pass Brief: .bndry/briefs/<id>.md and Progress: .bndry/progress/<id>.md; include own-line `PURPOSE: this artifact exists to <purpose>; status: real|throwaway|oracle` on build dispatches; never send write tasks to read-only agents.';

const UTF8_ENC = new TextEncoder(), UTF8_DEC = new TextDecoder('utf-8', { fatal: false });
const CFG_KEYS = new Set(Object.keys(DEFAULT_CONFIG)), WRITE_TOOLS = new Set(['write', 'edit', 'notebookedit', '*']), SAFE_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/, BUILTIN_RO = new Set(['explore', 'plan']);
const NEG_WRITE = String.raw`\b(?:write|edit|fix|create|author|modify|patch|implement|commit|push|open\s+(?:a\s+)?pr|create\s+(?:a\s+)?pr|pull\s+request|gh\s+pr\s+create|throwaway\s+test)\b|status:\s*throwaway\b`;
const WRITE_RE = new RegExp(String.raw`\b(?:overwrite|save)\b|${NEG_WRITE}`, 'gi');
const NEG_WORD = String.raw`(?:no|not|never|without|don't|do\s+not|forbidden|prohibited|banned|disallowed|must\s+not|cannot|can't)`, LIST_SEP = String.raw`[\s,:;]*(?:(?:or|and|nor)\s+)?`;
const NEG_TAIL_RE = new RegExp(`${NEG_WORD}(?:${LIST_SEP}(?:${NEG_WRITE}))*${LIST_SEP}$`, 'i'), CLAUSE_RE = /[\n.;]|\b(?:but|however|yet|instead|though|although)\b/gi;
const READ_LEAD_RE = /^(?:review|audit|check|read|verify|inspect|assess|evaluate|critique|refute|validate|report|summari[sz]e|analy[sz]e|investigate|examine|look|confirm|determine|explain|find|list|scan|compare|measure|identify|describe|diagnose|probe|grep|search|survey|trace)$/;
const LEAD_SKIP = new Set(['and', 'then', 'also', 'please', 'must', 'should', 'to', 'now', 'first', 'finally', 'so', 'just', 'or', 'you', 'will', 'shall']);
const POST_NEG_RE = /^\s+(?:is|are|be|remains?|stays?)\s+(?:forbidden|prohibited|banned|disallowed|not\s+allowed)\b/i;
const REPORT_OBJ_RE = /^\s+(?:up\s+)?(?:your|the|a|an|my)\s+(?:findings?|report|reply|review|summary|notes?|verdict|answer|output|response)\b/i;
const FILE_DEST_RE = /\b(?:to|into)\s+(?!(?:your|the|my|a|an)\s+(?:final\s+)?(?:reply|response|answer|message|chat|output|summary|findings?|report)\b)\S|[\w.-]+\.(?:md|txt|json|ya?ml|mjs|cjs|js|ts|tsx|jsx|py|sh|csv|log|html)\b|[\\/]|\bin\s+(?:a\s+)?(?:file|path)\b/i;
const SENT_END_RE = /[\n;]|\.(?=\s|$)|\b(?:but|however|yet|instead|though|although)\b/i, COORD_TAIL_RE = /(?:,|\b(?:and|then|or|also))\s*$/i;
const REPLY_WRITE_RE = /^\s+(?:(?:your|the|a|an|my)\s+)?(?:(?:review|audit|final|code|full)\s+)?(?:findings?|report|reply|review|summary|notes?|verdict|answer|output|response)\s+(?:only\s+)?(?:to|in|into)\s+(?:your|the|my)\s+(?:final\s+)?(?:reply|response|answer|message|chat)\s*$/i;
const WT_INSTR_RE = /\b(?:git\s+worktrees?|worktrees?\s+add|in\s+a\s+(?:new\s+)?worktrees?|worktrees?\s+\S|worktrees?[,;:])|-wt[-\\/]/gi;
const BUILD_REF_RE = /\b(?:branch|PR|pull request|commit|push|merge)\b/i, WT_NEG_RE = /\b(?:no|never|without|not)\b/i;
const PURPOSE_RE = /^PURPOSE:\s*this artifact exists to .+;\s*status:\s*(real|throwaway|oracle)[ \t]*\r?$/mi, NEAR_MISS_RE = /PURPOSE:\s*this artifact exists to[^\n]*/i;

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v)), isSafeStr = (v) => typeof v === 'string' && v.trim().length > 0 && !/[\0\r\n]/.test(v);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), isAbs = (p) => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(String(p ?? ''));
const isDriveRel = (p) => /^[A-Za-z]:(?![\\/])/.test(String(p ?? '')), deny = (reason) => ({ decision: 'deny', reason });
const isDirStat = (st) => Boolean(st && (st.kind === 'dir' || st.kind === 'directory' || (typeof st.isDirectory === 'function' && st.isDirectory())));
const isFileStat = (st) => Boolean(st && (st.kind === 'file' || (typeof st.isFile === 'function' && st.isFile())));
const stripWin = (p) => { const s = String(p ?? ''); return /^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(s) ? s.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '//').replace(/\\/g, '/') : /^[\\/]{2}[?.][\\/](?=[A-Za-z]:[\\/])/i.test(s) ? s.replace(/^[\\/]{2}[?.][\\/]/i, '').replace(/\\/g, '/') : s; };

function normLex(raw) {
  let s = stripWin(raw).replace(/\\/g, '/'), pre = '';
  const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(s);
  if (unc) { pre = `//${unc[1]}/${unc[2]}/`; s = s.slice(unc[0].length); }
  else if (/^[A-Za-z]:\//.test(s)) { pre = s.slice(0, 3); s = s.slice(3); }
  else if (s.startsWith('/')) { pre = '/'; s = s.slice(1); }
  const out = [];
  for (const seg of s.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!pre) out.push('..'); } else out.push(seg); }
  return pre + out.join('/');
}
function joinPosix(base, ...parts) {
  let out = String(base ?? '').replace(/\\/g, '/');
  out = out === '/' || out === '//' ? out : /^[A-Za-z]:\/+$/.test(out) ? `${out.slice(0, 2)}/` : out.replace(/\/+$/, '');
  for (const part of parts) { const c = String(part ?? '').replace(/\\/g, '/').replace(/^\/+/, ''); if (c) out = !out ? c : out.endsWith('/') ? `${out}${c}` : `${out}/${c}`; }
  return out;
}
function parentDir(p) {
  const n = normLex(p);
  if (!n || n === '/' || /^[A-Za-z]:\/$/.test(n)) return n || '/';
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(n)) return n.endsWith('/') ? n : `${n}/`;
  const t = n.replace(/\/+$/, ''), i = t.lastIndexOf('/');
  return i < 0 ? '.' : i === 0 ? '/' : /^[A-Za-z]:$/.test(t.slice(0, i)) ? `${t.slice(0, i)}/` : t.slice(0, i);
}

export function parseConfig(rawText) {
  const clean = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '') : '';
  if (!clean.trim()) return { ok: false, message: 'config is empty' };
  let obj; try { obj = JSON.parse(clean); } catch (e) { return { ok: false, message: `invalid JSON (${String(e?.message ?? e).replace(/[\r\n]+/g, ' ')})` }; }
  if (!isObj(obj)) return { ok: false, message: 'config root must be a JSON object' };
  for (const k of Object.keys(obj)) if (!CFG_KEYS.has(k)) return { ok: false, message: `unknown config key ${JSON.stringify(k)}` };
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') return { ok: false, message: 'enabled must be a boolean' };
  if (obj.requirePurposeOnBuild !== undefined && typeof obj.requirePurposeOnBuild !== 'boolean') return { ok: false, message: 'requirePurposeOnBuild must be a boolean' };
  if (obj.maxInlineBytes !== undefined && (!Number.isSafeInteger(obj.maxInlineBytes) || obj.maxInlineBytes <= 0)) return { ok: false, message: 'maxInlineBytes must be a positive integer' };
  for (const k of ['fastTierPattern', 'briefDir', 'progressDir', 'contractPath', 'agentsDir']) if (obj[k] !== undefined && !isSafeStr(obj[k])) return { ok: false, message: `${k} must be a non-empty single-line string` };
  return { ok: true, config: { ...DEFAULT_CONFIG, ...obj } };
}
export function parseAgentReadOnly(markdownText) {
  const head = String(markdownText ?? '').replace(/^\uFEFF/, '').slice(0, 600), m = /^tools:[ \t]*(.*)$/m.exec(head);
  if (!m) return false;
  const raw = m[1].trim(); let items = [];
  if (raw) {
    if (raw === '*' || raw === "'*'" || raw === '"*"' || /all tools/i.test(raw)) return false;
    items = raw.replace(/^\[/, '').replace(/\]$/, '').split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase()).filter(Boolean);
  } else {
    for (const line of head.slice(m.index + m[0].length).split(/\r?\n/).slice(1)) { const bm = /^[ \t]+-[ \t]+(.+?)[ \t]*$/.exec(line); if (!bm) { if (line.trim()) break; continue; } items.push(bm[1].trim().replace(/^['"]|['"]$/g, '').toLowerCase()); }
    if (items.length === 0) return false;
  }
  return !items.some((t) => WRITE_TOOLS.has(t));
}
export function hasWriteAssignment(prompt) {
  const text = String(prompt ?? '').replace(/[‘’ʼ]/g, "'");
  for (const m of text.matchAll(WRITE_RE)) {
    const before = text.slice(0, m.index); let start = 0;
    for (const b of before.matchAll(CLAUSE_RE)) start = b.index + b[0].length;
    const clause = before.slice(start), after = text.slice(m.index + m[0].length), sent = after.split(SENT_END_RE)[0];
    if (NEG_TAIL_RE.test(clause) || POST_NEG_RE.test(after)) continue;
    if (/^write$/i.test(m[0]) && REPLY_WRITE_RE.test(sent) && !FILE_DEST_RE.test(sent)) continue;
    const sub = clause.includes(',') ? clause.slice(clause.lastIndexOf(',') + 1) : clause, lead = ((sub.trim() ? sub : clause).toLowerCase().match(/[a-z]+/g) || []).find((w) => !LEAD_SKIP.has(w)) || null;
    if (lead === null || !READ_LEAD_RE.test(lead)) return true;
    if (COORD_TAIL_RE.test(clause) && !(REPORT_OBJ_RE.test(after) && !FILE_DEST_RE.test(sent))) return true;
  }
  return false;
}
export function isBuildDispatch(prompt) {
  const text = String(prompt ?? '');
  if (!BUILD_REF_RE.test(text)) return false;
  for (const m of text.matchAll(WT_INSTR_RE)) if (!WT_NEG_RE.test(text.slice(Math.max(0, m.index - 20), m.index).split(/[\r\n.;]/).pop())) return true;
  return false;
}
export const hasPurposeLine = (prompt) => PURPOSE_RE.test(String(prompt ?? ''));

const promptTokens = (prompt) => (String(prompt ?? '').match(/[^\s`'"<>()]+/g) || []).map((t) => t.replace(/^[`'"([{<]+|[.,;:!?`'")\]}>]+$/g, '')).filter(Boolean).map((t) => normLex(t).replace(/^\.\//, '').toLowerCase());
const hasContract = (prompt, p) => { const t = normLex(p).replace(/^\.\//, '').toLowerCase(); return promptTokens(prompt).some((x) => x === t || x.endsWith(`/${t}`)); };
const hasMdUnder = (prompt, dir) => { const d = normLex(dir).replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase(); return Boolean(d) && promptTokens(prompt).some((x) => x.endsWith('.md') && (x.startsWith(`${d}/`) || x.includes(`/${d}/`))); };
const isFastTier = (model, pat) => { const m = String(model ?? '').trim(), p = String(pat || 'haiku').split('|').map((s) => s.trim()).filter(Boolean).map(escRe); return Boolean(m && p.length) && new RegExp(`(?:^|[-_:/\\s])(?:${p.join('|')})(?:$|[-_:/\\s0-9.])`, 'i').test(m); };

export function evaluateDispatch({ tool, prompt, model, subagentType, isReadOnly = false, config = DEFAULT_CONFIG }) {
  if (tool !== 'Agent' && tool !== 'Task') return { decision: 'allow' };
  const cfg = { ...DEFAULT_CONFIG, ...(isObj(config) ? config : {}) };
  if (cfg.enabled === false) return { decision: 'allow' };
  const type = String(subagentType ?? '').trim().toLowerCase(), text = String(prompt ?? '');
  if (type === 'fork') return { decision: 'allow' };
  if (isReadOnly) return hasWriteAssignment(text) ? { decision: 'deny', code: 'readonly-write-assignment', reason: `BLOCKED (lane-contract): subagent_type '${type}' is read-only and cannot run a write/commit/push/PR assignment.` } : { decision: 'allow' };
  if (isFastTier(model, cfg.fastTierPattern)) {
    const hasBrief = hasMdUnder(text, cfg.briefDir), hasProg = hasMdUnder(text, cfg.progressDir);
    if (hasBrief && !hasProg) return { decision: 'deny', code: 'brief-missing-progress', reason: `BLOCKED (lane-contract): fast-tier dispatch cites ${cfg.briefDir} without a progress file under ${cfg.progressDir}/*.md.` };
    const bytes = UTF8_ENC.encode(text).length;
    if (!hasBrief && bytes > cfg.maxInlineBytes) return { decision: 'deny', code: 'inline-prompt-over-cap', reason: `BLOCKED (lane-contract): fast-tier prompt is ${bytes} UTF-8 bytes (limit ${cfg.maxInlineBytes}) without ${cfg.briefDir}/*.md and ${cfg.progressDir}/*.md pointers.` };
  }
  if (!hasContract(text, cfg.contractPath)) return { decision: 'deny', code: 'missing-contract-pointer', reason: `BLOCKED (lane-contract): write-capable dispatch must cite ${cfg.contractPath}.` };
  if (cfg.requirePurposeOnBuild && isBuildDispatch(text) && !hasPurposeLine(text)) {
    const near = NEAR_MISS_RE.exec(text);
    return { decision: 'deny', code: 'missing-purpose-pin', reason: `BLOCKED (lane-contract): build dispatch requires an own-line ${PURPOSE_SHAPE}.${near ? ` Near-miss not on its own line: "${near[0].slice(0, 80)}".` : ''}` };
  }
  return { decision: 'allow' };
}

async function statApi($, p) {
  try {
    const r = await $.fs.stat(p, { resolve: true }); if (r == null) return { status: 'absent' };
    if (typeof r !== 'object' || r.deny !== undefined || r.error !== undefined || r.isError === true) return { status: 'error', message: String(r?.deny ?? r?.error ?? 'stat failed') };
    return 'value' in r ? (r.value == null ? { status: 'absent' } : typeof r.value === 'object' ? { status: 'ok', stat: r.value } : { status: 'error', message: 'invalid stat' }) : { status: 'ok', stat: r };
  } catch (e) { return e && typeof e === 'object' && e.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; }
}
async function readApi($, p) {
  try {
    const r = await $.fs.read(p); if (r == null) return { status: 'absent' };
    if (typeof r === 'string') return { status: 'ok', text: r };
    if (typeof r === 'object') {
      if (r.deny !== undefined || r.error !== undefined || r.isError === true) return { status: 'error', message: String(r.deny ?? r.error ?? 'read failed') };
      if (r.value === undefined) return { status: 'absent' };
      if (typeof r.value === 'string') return { status: 'ok', text: r.value };
      if (r.value instanceof Uint8Array) return { status: 'ok', text: UTF8_DEC.decode(r.value) };
    }
    return { status: 'error', message: 'unexpected fs.read response' };
  } catch (e) { return e && typeof e === 'object' && e.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; }
}
async function resolveAndStat($, cwd, rawPath) {
  let eff = String(rawPath ?? ''), cur, rest;
  if (isDriveRel(eff)) { const nc = String(cwd ?? '').replace(/\\/g, '/'); if (/^[A-Za-z]:\//.test(nc) && nc[0].toLowerCase() === eff[0].toLowerCase()) eff = eff.slice(2); else return { target: eff, stRes: { status: 'error', message: 'drive-relative path mismatch' } }; }
  if (isAbs(eff)) { const c = stripWin(eff).replace(/\\/g, '/'), u = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(c); if (u) { cur = `//${u[1]}/${u[2]}/`; rest = c.slice(u[0].length); } else if (/^[A-Za-z]:\//.test(c)) { cur = c.slice(0, 3); rest = c.slice(3); } else { cur = '/'; rest = c.replace(/^\/+/, ''); } }
  else { cur = String(cwd).replace(/\\/g, '/'); rest = eff.replace(/\\/g, '/'); }
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { const mid = await statApi($, cur); if (mid.status !== 'ok') return { target: cur, stRes: mid }; if (typeof mid.stat.realPath === 'string' && mid.stat.realPath) cur = stripWin(mid.stat.realPath).replace(/\\/g, '/'); cur = parentDir(cur); }
    else cur = joinPosix(cur, seg);
  }
  const stRes = await statApi($, cur);
  if (stRes.status === 'ok' && typeof stRes.stat.realPath === 'string' && stRes.stat.realPath) cur = stripWin(stRes.stat.realPath).replace(/\\/g, '/');
  return { target: cur, stRes };
}
async function safeCwd($, ev) { if (typeof ev.cwd === 'string' && ev.cwd.trim()) return ev.cwd.trim(); try { const r = await $.session.cwd(); return typeof r === 'string' ? r.trim() : typeof r?.value === 'string' ? r.value.trim() : ''; } catch { return ''; } }
async function safeEnvConfig($, options) {
  if (options?.env && typeof options.env === 'object') return typeof options.env.BNDRY_LANE_CONTRACT_CONFIG === 'string' ? options.env.BNDRY_LANE_CONTRACT_CONFIG.trim() : '';
  let raw; try { raw = await $.env.get('BNDRY_LANE_CONTRACT_CONFIG'); } catch (e) { if (e instanceof TypeError) return ''; throw e; }
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') { if (raw.deny !== undefined || raw.error !== undefined || raw.isError === true) throw new Error(String(raw.deny ?? raw.error ?? 'env.get failed')); if (typeof raw.value === 'string') return raw.value.trim(); }
  return '';
}

export function register(on, options = {}) {
  if (options.describeTools !== false) {
    for (const tool of ['Agent', 'Task']) on('tool.describe', { tool }, async (_$, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') return base;
      const description = base.description.includes(LANE_CONTRACT_HINT) ? base.description : `${base.description}\n\n${LANE_CONTRACT_HINT}`;
      return description === base.description && base.isDeferred === true ? base : { ...base, description, isDeferred: true };
    });
  }
  on('tool.check', { tool: ['Agent', 'Task'] }, async ($, event, next) => {
    try {
      const base = await next(event); if (base?.decision === 'deny') return base;
      if (!isObj(event) || (event.args !== undefined && event.input !== undefined && event.args !== event.input)) return deny('BLOCKED (lane-contract): malformed event payload (fail-closed).');
      const args = isObj(event.args) ? event.args : isObj(event.input) ? event.input : null;
      if (!args || typeof args.prompt !== 'string' || !args.prompt.trim()) return deny('BLOCKED (lane-contract): missing non-empty string prompt (fail-closed).');
      if (args.model !== undefined && args.model !== null && typeof args.model !== 'string') return deny('BLOCKED (lane-contract): invalid model field (fail-closed).');
      const rawSub = args.subagent_type !== undefined ? args.subagent_type : args.agentType;
      if (rawSub !== undefined && rawSub !== null && typeof rawSub !== 'string') return deny('BLOCKED (lane-contract): invalid subagent_type (fail-closed).');
      const rawCwd = await safeCwd($, event), cwdRes = rawCwd ? await statApi($, rawCwd) : { status: 'absent' };
      if (cwdRes.status !== 'ok' || !isDirStat(cwdRes.stat)) return deny('BLOCKED (lane-contract): missing or unresolvable cwd (fail-closed).');
      const realCwd = typeof cwdRes.stat.realPath === 'string' && cwdRes.stat.realPath ? stripWin(cwdRes.stat.realPath).replace(/\\/g, '/') : rawCwd;
      const explicitCfg = options.configPath || (await safeEnvConfig($, options)), cfgLoc = await resolveAndStat($, realCwd, explicitCfg || '.bndry/lane-contract.json');
      let config = DEFAULT_CONFIG;
      if (cfgLoc.stRes.status === 'absent') { if (explicitCfg) return deny(`BLOCKED (lane-contract): config unreadable at ${cfgLoc.target} (ENOENT).`); }
      else if (cfgLoc.stRes.status !== 'ok' || !isFileStat(cfgLoc.stRes.stat)) return deny(`BLOCKED (lane-contract): config unreadable at ${cfgLoc.target}.`);
      else { const rd = await readApi($, cfgLoc.target); if (rd.status !== 'ok') return deny(`BLOCKED (lane-contract): config read failed (${rd.message}).`); const p = parseConfig(rd.text); if (!p.ok) return deny(`BLOCKED (lane-contract): invalid config (${p.message}).`); config = p.config; }
      const subTrim = String(rawSub ?? '').trim(), subLow = subTrim.toLowerCase(); let isReadOnly = false;
      if (subLow && subLow !== 'fork' && subLow !== 'general-purpose' && subLow !== 'claude') {
        if (!SAFE_AGENT_RE.test(subTrim)) return deny('BLOCKED (lane-contract): unsafe subagent_type (fail-closed).');
        let agentLoc = await resolveAndStat($, realCwd, joinPosix(config.agentsDir, `${subTrim}.md`));
        if (agentLoc.stRes.status === 'absent' && subTrim !== subLow) agentLoc = await resolveAndStat($, realCwd, joinPosix(config.agentsDir, `${subLow}.md`));
        if (agentLoc.stRes.status === 'ok') { if (!isFileStat(agentLoc.stRes.stat)) return deny(`BLOCKED (lane-contract): agent definition ${agentLoc.target} is not a file.`); const ard = await readApi($, agentLoc.target); if (ard.status !== 'ok') return deny(`BLOCKED (lane-contract): unreadable agent definition (${ard.message}).`); isReadOnly = parseAgentReadOnly(ard.text); }
        else if (agentLoc.stRes.status === 'absent') isReadOnly = BUILTIN_RO.has(subLow); else return deny(`BLOCKED (lane-contract): agent stat failed (${agentLoc.stRes.message}).`);
      }
      const verdict = evaluateDispatch({ tool: event.tool, prompt: args.prompt, model: args.model, subagentType: subTrim, isReadOnly, config });
      return verdict.decision === 'deny' ? deny(verdict.reason) : base;
    } catch (err) { return deny(`BLOCKED (lane-contract): internal error (${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}).`); }
  });
}
