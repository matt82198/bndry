// @bndry.dev/model-ladder (v0.1.0) — Explicit subagent model enforcement, TTL lever, failure-earned ladder, opt-in headless routing. Zero imports, no network.
export const CAPABILITIES = Object.freeze(['explicit-subagent-model', 'ttl-model-lever', 'failure-earned-ladder', 'lane-escalation-guard', 'headless-worker-routing', 'fail-closed-policy']);
export const LADDER = Object.freeze(['haiku', 'sonnet', 'opus']), DEFAULT_MODEL = 'haiku', CLOCK_SKEW_MS = 300000;
export const SOURCES = Object.freeze(['watchdog-stop', 'reviewer-reject', 'orchestrator-verdict', 'gate']);
export const EARN = Object.freeze({ sonnet: Object.freeze({ from: 'haiku', need: 1 }), opus: Object.freeze({ from: 'sonnet', need: 3 }) });
export const TASK_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/, DEFAULT_HEADLESS_COMMANDS = Object.freeze(['codex exec', 'agy -p', 'agy --print']);
export const MODEL_LADDER_HINT = 'Model ladder: state an explicit model on every Agent/Task dispatch (default: "haiku"). Higher tiers require an active TTL lever in .bndry/model-lever.json or earned task failures (TASK: <id>; 1 matched haiku failure -> sonnet, 3 matched sonnet failures -> opus on main thread; subagents never unlock opus or fork).';
const CFG_KEYS = new Set(['schemaVersion', 'defaultModel', 'maxModel', 'setAt', 'ttlSeconds', 'expiresAt', 'reason', 'factoryHaikuOnly', 'requireHeadlessForBuild', 'headlessCommands']);
const MODEL_FAM_RE = /^(?:claude[-_ ])?(haiku|sonnet|opus)(?:[-_ ]\d+(?:[-_.]\d+)*)?(?:\[1m\])?$/i;
const TASK_LINE_RE = /^TASK:[ \t]*([a-z0-9][a-z0-9._-]{2,63})[ \t]*\r?$/m, FLOAT_TTL_RE = /"ttlSeconds"\s*:\s*-?\d+(?:\.\d+|[eE][+-]?\d+)/;
const ESCAPE_HATCH = '[[ALLOW-NON-HAIKU]]', TIER_SET = new Set(['allow', 'ask', 'deny']), BUILD_NOUN = '(?:worktrees?|branch(?:es)?|prs?|pull[\\s-]+requests?|(?<!\\b(?:pre|post)-)commits?)';
const NEGATED_BUILD_RE = new RegExp(`\\b(?:no|never|without|zero|do\\s+not|don't)\\s+(?:create\\s+|open\\s+|make\\s+|use\\s+|touch\\s+|push\\s+|switch\\s+to\\s+)?(?:a\\s+|an\\s+|any\\s+|new\\s+)?(?:\\w+-)*${BUILD_NOUN}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b|\\band\\b)\\s*(?:no\\s+|a\\s+|an\\s+|any\\s+|new\\s+)?(?:\\w+-)*${BUILD_NOUN})*`, 'gi');
const BUILD_RE = new RegExp(`(?<!\\w)${BUILD_NOUN}(?![-\\w]|\\.[a-z0-9]{1,5}\\b)|-wt[-\\\\/]`, 'i');
const WORKER_KIND_RE = /^WORKER-KIND:[ \t]*(haiku|sonnet|opus)[ \t]+because[ \t]+(\S[^\r\n]*?)[ \t]*\r?$/m;
const WRAPPERS = new Set(['env', 'nohup', 'nice', 'time', 'command', 'exec', 'setsid', 'stdbuf', 'timeout']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh']), HELP_FLAGS = new Set(['-h', '--help', '-V', '--version']);
const VALUE_FLAGS = new Set(['-c', '--config', '-m', '--model', '-p', '--profile', '-s', '--sandbox', '-a', '--ask-for-approval', '-C', '--cd', '-i', '--image', '--enable', '--disable', '--add-dir', '--settings', '--output-format', '--workspace']);
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v)), isAbs = (p) => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(String(p ?? ''));
const stem = (w) => String(w || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js)$/i, '');
const cleanPrefix = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\/\/[?.]\/UNC\//i, '//').replace(/^\/\/[?.]\/(?=[A-Za-z]:\/)/i, '');
const joinPosix = (base, ...parts) => parts.reduce((acc, p) => { const s = cleanPrefix(p).replace(/^\/+/, ''); return !s ? acc : !acc ? s : acc.endsWith('/') ? acc + s : `${acc}/${s}`; }, /^([A-Za-z]:\/|\/\/|\/)$/.test(cleanPrefix(base)) ? cleanPrefix(base) : cleanPrefix(base).replace(/\/+$/, ''));
const parentDir = (p) => { const s = cleanPrefix(p).replace(/\/+$/, ''); if (!s || s === '/' || /^[A-Za-z]:$/.test(s)) return s === '/' ? '/' : s ? `${s}/` : '/'; const i = s.lastIndexOf('/'); return i <= 0 ? (i === 0 ? '/' : '.') : /^[A-Za-z]:$/.test(s.slice(0, i)) ? `${s.slice(0, i)}/` : s.slice(0, i); };
const denyErr = (r) => ({ decision: 'deny', reason: `model-ladder FAIL-CLOSED: ${r}` }), hasBadEnv = (r) => isObj(r) && (r.deny !== undefined || r.error !== undefined || r.isError === true);
const stripBom = (s) => (typeof s === 'string' && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s), parseIsoMs = (v) => { if (typeof v !== 'string' || !v.trim()) return NaN; const s = v.trim(); return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`); };
export const normalizeModelAlias = (raw) => { if (typeof raw !== 'string') return null; const m = MODEL_FAM_RE.exec(raw.trim().toLowerCase()); return m ? m[1].toLowerCase() : null; };
export const parseTaskId = (prompt) => (typeof prompt === 'string' ? (TASK_LINE_RE.exec(prompt)?.[1] ?? null) : null);
export const defaultLeverConfig = () => ({ defaultModel: DEFAULT_MODEL, maxModel: DEFAULT_MODEL, source: 'default', expired: false, factoryHaikuOnly: false, requireHeadlessForBuild: false, headlessCommands: [...DEFAULT_HEADLESS_COMMANDS] });
export const isBuildFixDispatch = (prompt) => BUILD_RE.test(String(prompt || '').replace(/^WORKER-KIND:[^\r\n]*$/gm, ' ').replace(NEGATED_BUILD_RE, ' '));
export const parseWorkerKindAllowance = (prompt) => { const m = WORKER_KIND_RE.exec(String(prompt || '')); if (!m) return null; const reason = m[2].trim(); return !reason || reason.toLowerCase() === '<reason>' ? null : { kind: m[1], reason }; };
export function isLanePayload(payload) {
  if (!isObj(payload) || payload.is_subagent === true || payload.isSubagent === true || ['agent_id', 'agentId', 'agent_type', 'agentType'].some((k) => payload[k] != null)) return true;
  const tp = payload.transcript_path !== undefined ? payload.transcript_path : payload.transcriptPath; return tp != null && (typeof tp !== 'string' || !tp.trim() || /(?:^|[\\/])subagents(?:[\\/]|$)/i.test(tp));
}
export function parseModelLeverConfig(rawText, nowMs = Date.now()) {
  const clean = stripBom(rawText); if (typeof clean !== 'string' || !clean.trim()) return { ok: false, message: 'model-lever config is empty' };
  let obj; try { obj = JSON.parse(clean); } catch (e) { return { ok: false, message: `invalid JSON: ${e?.message ?? e}` }; }
  if (!isObj(obj)) return { ok: false, message: 'model-lever config must be a JSON object' };
  for (const k of Object.keys(obj)) if (!CFG_KEYS.has(k)) return { ok: false, message: `unknown config key "${k}"` };
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) return { ok: false, message: 'unsupported schemaVersion' };
  const def = obj.defaultModel ?? DEFAULT_MODEL, max = obj.maxModel ?? DEFAULT_MODEL;
  if (!LADDER.includes(def) || !LADDER.includes(max) || LADDER.indexOf(def) > LADDER.indexOf(max)) return { ok: false, message: 'invalid defaultModel/maxModel' };
  if ((obj.factoryHaikuOnly !== undefined && typeof obj.factoryHaikuOnly !== 'boolean') || (obj.requireHeadlessForBuild !== undefined && typeof obj.requireHeadlessForBuild !== 'boolean')) return { ok: false, message: 'boolean flag expected' };
  let headlessCommands = [...DEFAULT_HEADLESS_COMMANDS];
  if (obj.headlessCommands !== undefined) { if (!Array.isArray(obj.headlessCommands) || !obj.headlessCommands.length || !obj.headlessCommands.every((s) => typeof s === 'string' && s.trim())) return { ok: false, message: 'headlessCommands must be a non-empty string array' }; headlessCommands = obj.headlessCommands.map((s) => s.trim()); }
  const raised = def !== DEFAULT_MODEL || max !== DEFAULT_MODEL, hasSet = obj.setAt !== undefined || obj.ttlSeconds !== undefined, hasExp = obj.expiresAt !== undefined; let expired = false;
  if ((obj.reason !== undefined && typeof obj.reason !== 'string') || (raised && (!obj.reason || !obj.reason.trim()))) return { ok: false, message: 'non-empty reason is required' };
  if (raised && !hasSet && !hasExp) return { ok: false, message: 'setAt+ttlSeconds or expiresAt required' };
  if (hasSet) { const ms = parseIsoMs(obj.setAt); if (Number.isNaN(ms) || FLOAT_TTL_RE.test(clean) || !Number.isSafeInteger(obj.ttlSeconds) || obj.ttlSeconds <= 0) return { ok: false, message: 'setAt and positive integer ttlSeconds required' }; expired = nowMs >= ms + obj.ttlSeconds * 1000; }
  if (hasExp) { const ms = parseIsoMs(obj.expiresAt); if (Number.isNaN(ms)) return { ok: false, message: 'invalid expiresAt timestamp' }; expired = expired || nowMs >= ms; }
  return { ok: true, config: { defaultModel: expired ? DEFAULT_MODEL : def, maxModel: expired ? DEFAULT_MODEL : max, source: expired ? 'expired' : 'file', expired, factoryHaikuOnly: obj.factoryHaikuOnly === true, requireHeadlessForBuild: obj.requireHeadlessForBuild === true, headlessCommands } };
}
export function rowViolation(row) {
  if (!isObj(row) || (row.schemaVersion !== undefined && row.schemaVersion !== 1) || typeof row.ts !== 'string' || Number.isNaN(Date.parse(row.ts))) return 'invalid row/schemaVersion/ts';
  if (typeof row.task_id !== 'string' || !TASK_ID_RE.test(row.task_id) || !LADDER.includes(row.model) || row.outcome !== 'fail' || !SOURCES.includes(row.source) || typeof row.reason !== 'string' || !row.reason.trim() || typeof row.evidence_path !== 'string' || !row.evidence_path.trim()) return 'invalid task-ladder fields';
  return row.session_id !== undefined && row.session_id !== null && typeof row.session_id !== 'string' ? 'invalid session_id' : null;
}
export const buildDispatchRow = (payload, now = new Date()) => { const inp = payload?.tool_input ?? payload?.input ?? payload?.args ?? {}, st = inp.subagent_type ?? inp.agentType, sid = payload?.session_id ?? payload?.sessionId, norm = normalizeModelAlias(inp.model); return { schemaVersion: 1, ts: now.toISOString(), session_id: typeof sid === 'string' ? sid : null, subagent_type: typeof st === 'string' && st ? st : null, model: norm, requested_model: norm ?? (typeof inp.model === 'string' && inp.model.trim() ? inp.model.trim() : 'unset'), task_id: parseTaskId(inp.prompt) }; };
export const buildFailureRecord = (opts, now = new Date()) => { const task = typeof opts?.task === 'string' ? opts.task : '', reason = typeof opts?.reason === 'string' ? opts.reason.trim() : '', evidence = typeof opts?.evidence === 'string' ? opts.evidence.trim() : ''; return !TASK_ID_RE.test(task) || !LADDER.includes(opts?.model) || !SOURCES.includes(opts?.source) || !reason || !evidence ? { ok: false, error: 'invalid failure record arguments' } : { ok: true, row: { schemaVersion: 1, ts: now.toISOString(), task_id: task, model: opts.model, outcome: 'fail', source: opts.source, reason, evidence_path: evidence, session_id: opts?.sessionId ?? null } }; };
export function countTaskFailures(ladderText, dispatchText, taskId, nowMs = Date.now()) {
  const counts = { haiku: 0, sonnet: 0, opus: 0 }, lText = stripBom(ladderText), dText = stripBom(dispatchText); if (!lText || !lText.trim()) return { ok: true, counts };
  const fails = [], lines = lText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let row; try { row = JSON.parse(lines[i]); } catch { return { ok: false, error: `malformed task-ladder row at line ${i + 1}` }; }
    const v = rowViolation(row); if (v) return { ok: false, error: `invalid task-ladder row at line ${i + 1}: ${v}` };
    if (row.task_id === taskId) fails.push({ ms: Date.parse(row.ts), model: row.model });
  }
  if (!fails.length || typeof dText !== 'string' || !dText.trim()) return { ok: true, counts };
  const startsByModel = { haiku: [], sonnet: [], opus: [] }, dLines = dText.split(/\r?\n/);
  for (let i = 0; i < dLines.length; i += 1) {
    if (!dLines[i].trim()) continue;
    let row; try { row = JSON.parse(dLines[i]); } catch { return { ok: false, error: `malformed dispatch-ledger row at line ${i + 1}` }; }
    const ms = isObj(row) && (row.schemaVersion === undefined || row.schemaVersion === 1) && typeof row.ts === 'string' ? Date.parse(row.ts) : NaN, m = normalizeModelAlias(row?.requested_model ?? row?.model);
    if (Number.isNaN(ms)) return { ok: false, error: `invalid dispatch-ledger row at line ${i + 1}` };
    if (row.task_id === taskId && m) startsByModel[m].push(ms);
  }
  for (const tier of LADDER) {
    const starts = startsByModel[tier].sort((a, b) => a - b), fTimes = fails.filter((f) => f.model === tier && f.ms <= nowMs + CLOCK_SKEW_MS).map((f) => f.ms).sort((a, b) => a - b);
    for (let next = 0, idx = 0; idx < fTimes.length; idx += 1) if (next < starts.length && starts[next] <= fTimes[idx]) { next += 1; counts[tier] += 1; }
  }
  return { ok: true, counts };
}
export function isHeadlessWorkerCommand(cmd, headlessCommands = DEFAULT_HEADLESS_COMMANDS, depth = 0) {
  if (depth > 4 || typeof cmd !== 'string' || !cmd.trim()) return false;
  const toks = [...cmd.matchAll(/'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s'"]+)/g)].map((m) => ({ quoted: m[1] !== undefined || m[2] !== undefined, text: m[1] ?? (m[2] !== undefined ? m[2].replace(/\\(["\\])/g, '$1') : m[3]) }));
  let i = 0;
  while (i < toks.length) {
    if (!toks[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i].text)) { i += 1; continue; }
    const s = stem(toks[i].text); if (!WRAPPERS.has(s)) break; i += 1;
    if (s === 'timeout' && i < toks.length && !toks[i].quoted && /^[\d.]+[smhd]?$/i.test(toks[i].text)) i += 1;
    while (i < toks.length && !toks[i].quoted && toks[i].text.startsWith('-')) i += 1;
  }
  if (i >= toks.length) return false;
  const head = stem(toks[i].text), rest = toks.slice(i + 1);
  if (SHELLS.has(head)) { const ci = rest.findIndex((t) => !t.quoted && /^-[A-Za-z]*c[A-Za-z]*$|^\/[ck]$|^-(?:c|command)$/i.test(t.text)); return ci >= 0 && Boolean(rest[ci + 1]) && isHeadlessWorkerCommand(rest.slice(ci + 1).map((t) => t.text).join(' '), headlessCommands, depth + 1); }
  if (rest.some((t) => !t.quoted && HELP_FLAGS.has(t.text))) return false;
  for (const spec of headlessCommands) {
    const [bin, want] = String(spec).trim().split(/\s+/); if (!want || head !== stem(bin)) continue;
    if (want.startsWith('-')) { if (rest.some((t) => !t.quoted && (t.text === want || t.text.startsWith(`${want}=`)))) return true; }
    else for (let k = 0; k < rest.length; k += 1) { if (!rest[k].quoted && rest[k].text.startsWith('-')) { if (VALUE_FLAGS.has(rest[k].text)) k += 1; continue; } if (!rest[k].quoted && rest[k].text === want) return true; break; }
  }
  return false;
}
export function parseProcessTableJson(rawText) {
  let arr; try { arr = JSON.parse(stripBom(rawText)); } catch (e) { return { ok: false, error: `invalid HEADLESS_PROC_FILE JSON: ${e?.message ?? e}` }; }
  if (!Array.isArray(arr)) return { ok: false, error: 'HEADLESS_PROC_FILE must be a JSON array' };
  const cmds = arr.map((r) => (typeof r === 'string' ? r : isObj(r) ? (r.command ?? r.commandLine ?? r.cmd) : null)); return cmds.every((c) => typeof c === 'string') ? { ok: true, cmds } : { ok: false, error: 'invalid HEADLESS_PROC_FILE entry' };
}
export function evaluateModelLadder({ toolName, input, lever, isLane, taskId, ladder, headless }) {
  if (toolName !== 'Agent' && toolName !== 'Task') return { decision: 'allow' };
  if (typeof isLane !== 'boolean' || !isObj(input)) return denyErr('undecidable dispatch payload.');
  const prompt = typeof input.prompt === 'string' ? input.prompt : '', esc = prompt.includes(ESCAPE_HATCH) ? ' Prompt escape tokens are never honored.' : '', type = String(input.subagent_type ?? input.agentType ?? '').trim().toLowerCase();
  if (isLane && type === 'fork') return { decision: 'deny', reason: `model-ladder: subagent_type "fork" is denied from subagents.${esc}` };
  if (type === 'fork' && (lever.factoryHaikuOnly || lever.maxModel !== 'opus')) return { decision: 'deny', reason: `model-ladder: subagent_type "fork" exceeds maxModel "${lever.maxModel}".${esc}` };
  if (input.model == null || (typeof input.model === 'string' && !input.model.trim())) return { decision: 'deny', reason: `model-ladder: explicit model is required (pass model: "${lever.defaultModel}").${esc}` };
  if (typeof input.model !== 'string') return { decision: 'deny', reason: `model-ladder: model must be a string ("haiku" | "sonnet" | "opus").${esc}` };
  const req = normalizeModelAlias(input.model);
  if (!req) return { decision: 'deny', reason: `model-ladder: unknown model "${input.model}"; accepted tiers are "haiku", "sonnet", or "opus".${esc}` };
  if (isLane && req === 'opus') return { decision: 'deny', reason: `model-ladder: model "opus" is main-thread only and denied from subagents.${esc}` };
  if (lever.factoryHaikuOnly && req !== 'haiku') return { decision: 'deny', reason: `model-ladder: factoryHaikuOnly pins all dispatches to "haiku".${esc}` };
  if (LADDER.indexOf(req) > LADDER.indexOf(lever.maxModel)) {
    if (!taskId) return { decision: 'deny', reason: `model-ladder: "${req}" exceeds maxModel "${lever.maxModel}"; add TASK: <id> or raise .bndry/model-lever.json.${esc}` };
    if (!ladder || !ladder.ok) return { decision: 'deny', reason: `model-ladder: task ledger unreadable (${ladder?.error ?? 'no read'}).${esc}` };
    const rule = EARN[req], have = rule ? ladder.counts[rule.from] : 0;
    if (!rule || have < rule.need) return { decision: 'deny', reason: `model-ladder: task ${taskId} has ${have}/${rule?.need ?? '?'} matched ${rule?.from ?? 'prior'} failure(s) for "${req}".${esc}` };
  }
  if (lever.requireHeadlessForBuild && isBuildFixDispatch(prompt)) {
    const allow = parseWorkerKindAllowance(prompt);
    if (allow && !isLane && allow.kind === req) return { decision: 'allow', logAllowance: allow };
    if (!headless || !headless.ok) return { decision: 'deny', reason: `model-ladder: requireHeadlessForBuild active; ${headless?.error ?? 'no active headless worker found'}.${esc}` };
    if (!headless.cmds.some((c) => isHeadlessWorkerCommand(c, lever.headlessCommands))) return { decision: 'deny', reason: `model-ladder: build/fix dispatch requires a live headless worker (${lever.headlessCommands.join(' | ')}) or main-thread WORKER-KIND: ${req} because <reason>.${esc}` };
  }
  return { decision: 'allow' };
}
async function getCwd($, ev) { if (typeof ev?.cwd === 'string' && ev.cwd.trim()) return ev.cwd.trim(); const r = await $.session.cwd(); return typeof r === 'string' ? r.trim() : isObj(r) && typeof r.value === 'string' ? r.value.trim() : ''; }
async function envGet($, options, name) {
  if (options?.env && Object.prototype.hasOwnProperty.call(options.env, name)) { const v = options.env[name]; return typeof v === 'string' && v.trim() ? v.trim() : ''; }
  let raw; try { raw = name === 'BNDRY_MODEL_LEVER' ? await $.env.get('BNDRY_MODEL_LEVER') : name === 'BNDRY_TASK_LADDER_LEDGER' ? await $.env.get('BNDRY_TASK_LADDER_LEDGER') : name === 'BNDRY_DISPATCH_LEDGER' ? await $.env.get('BNDRY_DISPATCH_LEDGER') : name === 'BNDRY_HEADLESS_LOG' ? await $.env.get('BNDRY_HEADLESS_LOG') : name === 'HEADLESS_PROC_FILE' ? await $.env.get('HEADLESS_PROC_FILE') : ''; } catch (e) { if (e instanceof TypeError) return ''; throw e; }
  if (hasBadEnv(raw)) throw new Error(String(raw.deny ?? raw.error ?? 'env.get denied'));
  return typeof raw === 'string' ? raw.trim() : isObj(raw) && typeof raw.value === 'string' ? raw.value.trim() : '';
}
async function statApi($, p) { try { const r = await $.fs.stat(p, { resolve: true }); if (r == null) return { status: 'absent' }; if (hasBadEnv(r)) return { status: 'error', message: String(r.deny ?? r.error ?? 'stat failed') }; return isObj(r) ? ('value' in r ? (r.value == null ? { status: 'absent' } : isObj(r.value) ? { status: 'ok', stat: r.value } : { status: 'error', message: 'invalid stat' }) : { status: 'ok', stat: r }) : { status: 'error', message: 'unexpected stat response' }; } catch (e) { return e?.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; } }
async function readApi($, p) { try { const r = await $.fs.read(p); if (r == null) return { status: 'absent' }; if (typeof r === 'string') return { status: 'ok', text: r }; if (hasBadEnv(r)) return { status: 'error', message: String(r.deny ?? r.error ?? 'read failed') }; return isObj(r) ? (r.value == null ? { status: 'absent' } : typeof r.value === 'string' ? { status: 'ok', text: r.value } : { status: 'error', message: 'unexpected read value' }) : { status: 'error', message: 'unexpected read response' }; } catch (e) { return e?.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; } }
async function storeGetApi($, k) { try { const r = await $.store.get(k); return typeof r === 'string' ? r : isObj(r) && typeof r.value === 'string' ? r.value : ''; } catch (e) { if (e instanceof TypeError) return ''; throw e; } }
async function storeSetApi($, k, v) { try { const r = await $.store.set(k, v); return !hasBadEnv(r) && r !== false && !(isObj(r) && r.value === false); } catch (e) { if (e instanceof TypeError) return true; return false; } }
async function resolvePathApi($, cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\0\r\n]/.test(rawPath)) return { ok: false, error: 'invalid path' };
  const eff = cleanPrefix(rawPath.trim()); if (/^[A-Za-z]:(?!\/)/.test(eff)) return { ok: false, error: 'drive-relative path unsupported' };
  const startAbs = isAbs(eff); let cur = startAbs ? (eff.startsWith('//') ? (/^\/\/[^/]+\/[^/]+/.exec(eff)?.[0] ?? '//') : (/^[A-Za-z]:\//.test(eff) ? eff.slice(0, 3) : '/')) : cleanPrefix(cwd);
  if (!startAbs) { const cs = await statApi($, cur); if (cs.status === 'error') return { ok: false, error: cs.message }; if (cs.status === 'ok' && typeof cs.stat.realPath === 'string' && cs.stat.realPath) cur = cleanPrefix(cs.stat.realPath); }
  for (const seg of (startAbs ? eff.slice(cur.length) : eff).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { const st = await statApi($, cur); if (st.status === 'error') return { ok: false, error: st.message }; if (st.status === 'ok' && typeof st.stat.realPath === 'string' && st.stat.realPath) cur = cleanPrefix(st.stat.realPath); cur = parentDir(cur); } else cur = joinPosix(cur, seg);
  }
  const fin = await statApi($, cur); if (fin.status === 'error') return { ok: false, error: fin.message };
  return { ok: true, path: fin.status === 'ok' && typeof fin.stat.realPath === 'string' && fin.stat.realPath ? cleanPrefix(fin.stat.realPath) : cur };
}
async function appendJsonlApi($, filePath, row, prefix = '') {
  const rd = await readApi($, filePath); if (rd.status === 'error') return { ok: false, error: rd.message };
  const prev = rd.status === 'ok' ? rd.text : prefix, body = `${prev}${prev && !prev.endsWith('\n') ? '\n' : ''}${JSON.stringify(row)}\n`;
  let wr; try { wr = await $.fs.write(filePath, body); } catch (e) { const msg = String(e?.message ?? e); return { ok: false, enoent: e?.code === 'ENOENT' || /ENOENT|no such file or directory/i.test(msg), error: msg }; }
  if (!hasBadEnv(wr)) return { ok: true }; const msg = String(wr.deny ?? wr.error ?? 'write denied'); return { ok: false, enoent: /ENOENT|no such file or directory/i.test(msg), error: msg };
}
export function register(on, options = {}) {
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now(), memDispatches = new Map();
  if (options.describeTools !== false) for (const tool of ['Agent', 'Task']) on('tool.describe', { tool }, async (_$, event, next) => {
    const base = await next(event); if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') return base;
    return { ...base, description: base.description.includes(MODEL_LADDER_HINT) ? base.description : (base.description ? `${base.description}\n\n${MODEL_LADDER_HINT}` : MODEL_LADDER_HINT), isDeferred: true };
  });
  on('tool.check', { tool: ['Agent', 'Task'] }, async ($, event, next) => {
    try {
      const base = await next(event);
      if (base !== undefined && (!isObj(base) || hasBadEnv(base) || (base.decision !== undefined && !TIER_SET.has(base.decision)))) return denyErr('invalid downstream tool.check response.');
      if (base?.decision === 'deny') return base;
      const cwd = await getCwd($, event), nowMs = Number(clock()); if (!cwd) return denyErr('missing cwd.');
      const envCfg = options.configPath || await envGet($, options, 'BNDRY_MODEL_LEVER'), cfgPath = await resolvePathApi($, cwd, envCfg || '.bndry/model-lever.json');
      if (!cfgPath.ok) return denyErr(`${cfgPath.error}.`);
      const cfgRd = await readApi($, cfgPath.path); let lever = defaultLeverConfig();
      if (cfgRd.status === 'absent') { if (envCfg) return denyErr(`config not found at ${cfgPath.path}.`); }
      else if (cfgRd.status === 'error') return denyErr(`config unreadable (${cfgRd.message}).`);
      else { const parsed = parseModelLeverConfig(cfgRd.text, nowMs); if (!parsed.ok) return denyErr(`${parsed.message}.`); lever = parsed.config; }
      const input = event?.args ?? event?.input ?? event?.tool_input, taskId = parseTaskId(input?.prompt), isLane = isLanePayload(event), reqAlias = normalizeModelAlias(input?.model);
      let ladder = null, headless = null;
      if (taskId && reqAlias && LADDER.indexOf(reqAlias) > LADDER.indexOf(lever.maxModel)) {
        const [lP, dP] = await Promise.all([resolvePathApi($, cwd, options.taskLadderPath || await envGet($, options, 'BNDRY_TASK_LADDER_LEDGER') || '.bndry/state/task-ladder.jsonl'), resolvePathApi($, cwd, options.dispatchLedgerPath || await envGet($, options, 'BNDRY_DISPATCH_LEDGER') || '.bndry/state/dispatch-ledger.jsonl')]);
        if (!lP.ok || !dP.ok) return denyErr('ledger path error.');
        const [lRd, dRd] = await Promise.all([readApi($, lP.path), readApi($, dP.path)]);
        if (lRd.status === 'error' || dRd.status === 'error') return denyErr('ledger unreadable.');
        const dText = dRd.status === 'ok' ? dRd.text : (memDispatches.get(dP.path) || await storeGetApi($, `dispatch:${dP.path}`));
        ladder = countTaskFailures(lRd.status === 'ok' ? lRd.text : '', dText, taskId, nowMs);
      }
      if (lever.requireHeadlessForBuild && isBuildFixDispatch(input?.prompt)) {
        const pRaw = options.headlessProcFile || await envGet($, options, 'HEADLESS_PROC_FILE');
        if (!pRaw) headless = { ok: false, error: 'HEADLESS_PROC_FILE is not configured' };
        else { const pP = await resolvePathApi($, cwd, pRaw), pRd = pP.ok ? await readApi($, pP.path) : { status: 'error', message: pP.error }; headless = pRd.status === 'ok' ? parseProcessTableJson(pRd.text) : { ok: false, error: pRd.message || 'HEADLESS_PROC_FILE unreadable' }; }
      }
      const verdict = evaluateModelLadder({ toolName: event?.tool ?? event?.tool_name, input, lever, isLane, taskId, ladder, headless });
      if (verdict.decision === 'deny') return verdict;
      if (verdict.logAllowance) {
        const logP = await resolvePathApi($, cwd, options.headlessLogPath || await envGet($, options, 'BNDRY_HEADLESS_LOG') || '.bndry/state/headless-allowances.jsonl');
        if (!logP.ok) return denyErr(`${logP.error}.`);
        const wr = await appendJsonlApi($, logP.path, { ts: new Date(nowMs).toISOString(), worker_kind: verdict.logAllowance.kind, reason: verdict.logAllowance.reason, task_id: taskId, session_id: event?.session_id ?? event?.sessionId ?? null });
        if (!wr.ok) return denyErr(`cannot log WORKER-KIND allowance (${wr.error}).`);
      }
      if (event?.ceiling === 'deny') return { decision: 'deny', reason: 'model-ladder: denied by policy ceiling.' };
      return event?.ceiling === 'ask' ? { ...(base ?? {}), decision: 'ask', reason: base?.reason || 'Approval required by policy ceiling.' } : base;
    } catch (err) { return denyErr(`${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}.`); }
  });
  on('tool.call', { tool: ['Agent', 'Task'] }, async ($, event, next) => {
    try {
      if (options.recordDispatches !== false) {
        const cwd = await getCwd($, event); if (!cwd) return { deny: 'model-ladder FAIL-CLOSED: missing cwd for dispatch ledger.' };
        const explicit = options.dispatchLedgerPath || await envGet($, options, 'BNDRY_DISPATCH_LEDGER'), dP = await resolvePathApi($, cwd, explicit || '.bndry/state/dispatch-ledger.jsonl');
        if (!dP.ok) return { deny: `model-ladder FAIL-CLOSED: ${dP.error}.` };
        const row = buildDispatchRow(event, new Date(Number(clock()))), pend = memDispatches.get(dP.path) || '', wr = await appendJsonlApi($, dP.path, row, pend);
        if (wr.ok) { if (pend) memDispatches.delete(dP.path); }
        else if (!explicit && wr.enoent && (await statApi($, parentDir(dP.path))).status === 'absent') {
          const buf = `${pend}${JSON.stringify(row)}\n`.split('\n').filter(Boolean).slice(-256).join('\n') + '\n';
          memDispatches.set(dP.path, buf); if (!(await storeSetApi($, `dispatch:${dP.path}`, buf))) return { deny: 'model-ladder FAIL-CLOSED: cannot persist dispatch fallback.' };
        } else return { deny: `model-ladder FAIL-CLOSED: cannot append dispatch ledger (${wr.error}).` };
      }
      return await next(event);
    } catch (err) { return { deny: `model-ladder FAIL-CLOSED: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}.` }; }
  });
}
