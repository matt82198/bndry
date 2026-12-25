// @bndry.dev/lane-lifecycle (v0.1.0) — Zero-dependency Claude Code plugin module.
export const CAPABILITIES = Object.freeze(['subagent-usage-watchdog', 'subagent-monitor-guard', 'sendmessage-pileon-guard', 'fail-closed-boundaries']);
export const DEFAULT_CONFIG = Object.freeze({ haikuMaxContextTokens: 100000, defaultMaxContextTokens: 400000, windowSeconds: 60, maxTurns: 25, maxUncachedTokens: 120000, maxRepeats: 5, maxBurstTokens: 150000, handbackEvidenceMode: 'shadow' });
export const SEND_MESSAGE_HINT = 'Lane lifecycle: address in-flight subagents by their bare agentId (for example a + 16 hex chars) rather than display names, and wait for SubagentHandback or a completed turn before sending a follow-up message.';
export const MONITOR_DENY_REASON = 'BLOCKED (lane-lifecycle): Monitor is main-thread only. A subagent that arms a Monitor ends its turn and stalls; run a bounded foreground check, then return your status and let the parent session re-dispatch.';
const EVIDENCE_MODES = new Set(['shadow', 'enforce', 'off']), RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });
const SALVAGE_FIELDS = new Set(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']), TERMINAL_STOPS = new Set(['end_turn', 'stop_sequence', 'max_tokens']);
const AGENT_ID_RE = /^a(?:[0-9a-f]{16,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{6,})$/i, HANDBACK_RE = /(?:^|__)SubagentHandback$/, OVERRIDE_MARKER = '[[ALLOW-PILE-ON]]';
const UTF8_ENC = new TextEncoder(), UTF8_DEC = new TextDecoder('utf-8', { fatal: false });
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v)), isTier = (v) => typeof v === 'string' && Object.prototype.hasOwnProperty.call(RANK, v);
const hasMarker = (v) => v !== undefined && v !== null && (typeof v !== 'string' || v.trim().length > 0);
const isBadEnv = (r) => isObj(r) && (r.deny !== undefined || r.error !== undefined || r.isError === true);
const tsToMs = (ts) => { if (typeof ts === 'number') return Number.isFinite(ts) && ts > 0 ? (ts < 1e11 ? ts * 1000 : ts) : null; if (typeof ts !== 'string' || !ts.trim()) return null; if (/^\s*-?\d+(?:\.\d+)?\s*$/.test(ts)) { const n = Number(ts); return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : null; } const d = Date.parse(ts); return Number.isFinite(d) ? d : null; };
const canonJson = (v) => (v == null ? 'null' : typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonJson).join(',')}]` : `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`);
export function isSubagentPayload(p) {
  if (!isObj(p) || hasMarker(p.agent_id) || hasMarker(p.agentId) || hasMarker(p.agent_type) || hasMarker(p.agentType) || p.is_subagent === true || p.isSubagent === true) return true;
  const tp = p.transcript_path !== undefined ? p.transcript_path : p.transcriptPath;
  return tp != null && (typeof tp !== 'string' || !tp.trim() || /(?:^|[\\/])(?:subagents[\\/])?agent-[^\\/]+\.jsonl$/i.test(tp));
}
export function parseLifecycleConfig(rawText) {
  const clean = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '') : ''; if (!clean.trim()) return { ok: false, message: 'config is empty' };
  let parsed; try { parsed = JSON.parse(clean); } catch (e) { return { ok: false, message: `invalid JSON (${String(e?.message ?? e).replace(/[\r\n]+/g, ' ')})` }; }
  if (!isObj(parsed)) return { ok: false, message: 'config root must be a JSON object' };
  const out = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'schemaVersion') { if (v !== 1) return { ok: false, message: `unsupported schemaVersion ${JSON.stringify(v)}` }; continue; }
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, k)) return { ok: false, message: `unknown config key ${k}` };
    if (k === 'handbackEvidenceMode') { if (typeof v !== 'string' || !EVIDENCE_MODES.has(v)) return { ok: false, message: `invalid handbackEvidenceMode ${JSON.stringify(v)}` }; out[k] = v; }
    else if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return { ok: false, message: `${k} must be a positive finite number` }; else out[k] = Math.trunc(v);
  }
  return { ok: true, config: out };
}
export class UsageSalvageScanner {
  constructor() { this.stack = []; this.extra = 0; this.expectKey = false; this.valKey = null; this.lastKey = null; this.inStr = false; this.esc = false; this.isKey = false; this.str = ''; this.num = ''; this.tsMs = null; this.best = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }; }
  feed(text) {
    for (let i = 0; i < text.length; i += 1) {
      const c = text[i];
      if (this.inStr) {
        if (this.esc) { this.esc = false; if ((this.isKey || this.isRootTs()) && this.str.length <= 64) this.str += c; continue; }
        if (c === '\\') { this.esc = true; continue; }
        if (c === '"') { this.inStr = false; if (this.isKey) this.lastKey = this.str.length <= 64 ? this.str : null; else if (this.isRootTs()) { this.tsMs = this.str.length <= 64 ? tsToMs(this.str) : null; this.valKey = null; } this.isKey = false; continue; }
        if ((this.isKey || this.isRootTs()) && this.str.length <= 64) this.str += c; continue;
      }
      if (c === '"') { this.flush(); this.inStr = true; this.isKey = this.extra === 0 && this.stack.length > 0 && this.stack[this.stack.length - 1].obj && this.expectKey; this.str = ''; continue; }
      if ((c >= '0' && c <= '9') || '+-eE.'.includes(c)) { if (this.num.length < 1024) this.num += c; continue; }
      this.flush();
      if (c === '{' || c === '[') { if (this.stack.length < 64) { this.stack.push({ key: this.valKey, obj: c === '{' }); this.expectKey = c === '{'; } else { this.extra += 1; this.expectKey = false; } this.valKey = null; }
      else if (c === '}' || c === ']') { if (this.extra > 0) this.extra -= 1; else if (this.stack.length) this.stack.pop(); this.valKey = null; this.expectKey = false; }
      else if (c === ':') { this.valKey = this.extra === 0 ? this.lastKey : null; this.lastKey = null; this.expectKey = false; }
      else if (c === ',') { this.valKey = null; this.expectKey = this.extra === 0 && this.stack.length > 0 && this.stack[this.stack.length - 1].obj; }
    }
  }
  isRootTs() { return this.extra === 0 && this.stack.length === 1 && this.stack[0].obj && this.valKey === 'timestamp'; }
  isUsage() { return this.extra === 0 && this.stack.length === 3 && this.stack[0].obj && this.stack[0].key === null && this.stack[1].obj && this.stack[1].key === 'message' && this.stack[2].obj && this.stack[2].key === 'usage'; }
  flush() { const t = this.num; this.num = ''; if (!t) return; if (this.isRootTs()) this.tsMs = tsToMs(Number(t)); if (this.valKey && SALVAGE_FIELDS.has(this.valKey) && this.isUsage()) { const n = Number(t); if (!Number.isNaN(n)) { const v = Number.isFinite(n) ? Math.trunc(n) : Number.MAX_SAFE_INTEGER; if (v > this.best[this.valKey]) this.best[this.valKey] = v; } } }
  result() { this.flush(); return { ...this.best, timestampMs: this.tsMs }; }
}
function parseTranscriptEntries(rawText) {
  const hist = [], seen = new Map(), readTok = (u, k) => (u[k] == null ? 0 : (typeof u[k] === 'number' && Number.isFinite(u[k]) && u[k] >= 0 ? Math.trunc(u[k]) : null));
  let firstSeen = false, corruptReason = null, lastModel = '', latestCtx = 0;
  for (const rawLine of String(rawText ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim(); if (!line) continue;
    let obj = null, bad = null; try { obj = JSON.parse(line); } catch (e) { bad = `corrupt JSONL: ${e?.message ?? e}`; }
    if (!bad && !isObj(obj)) bad = 'corrupt JSONL: entry is not a JSON object';
    const msg = !bad && isObj(obj.message) ? obj.message : null, u = msg && msg.usage != null ? msg.usage : null;
    if (msg && typeof msg.model === 'string' && msg.model.trim()) lastModel = msg.model.trim();
    if (!bad && u !== null && !isObj(u)) bad = 'corrupt usage block in transcript';
    let inT = 0, ccT = 0, crT = 0, tsMs = isObj(obj) ? tsToMs(obj.timestamp) : null;
    if (!bad && u) { inT = readTok(u, 'input_tokens'); ccT = readTok(u, 'cache_creation_input_tokens'); crT = readTok(u, 'cache_read_input_tokens'); if (inT === null || ccT === null || crT === null) bad = 'corrupt token count in transcript'; }
    if (bad) { corruptReason = corruptReason || bad; const sc = new UsageSalvageScanner(); sc.feed(line); const sv = sc.result(); inT = Math.max(inT || 0, sv.input_tokens); ccT = Math.max(ccT || 0, sv.cache_creation_input_tokens); crT = Math.max(crT || 0, sv.cache_read_input_tokens); if (tsMs === null) tsMs = sv.timestampMs; if (!inT && !ccT && !crT) continue; } else if (!u) continue;
    const sigs = Array.isArray(msg?.content) ? msg.content.filter((b) => isObj(b) && b.type === 'tool_use').map((b) => canonJson({ n: b.name ?? null, i: b.input ?? null })) : [];
    const mid = typeof msg?.id === 'string' && msg.id.trim() ? `msg:${msg.id.trim()}` : '', rid = typeof obj?.requestId === 'string' && obj.requestId.trim() ? `req:${obj.requestId.trim()}` : (typeof obj?.request_id === 'string' && obj.request_id.trim() ? `req:${obj.request_id.trim()}` : '');
    const id = mid || rid || null, ctx = inT + ccT + crT; if (ctx > latestCtx) latestCtx = ctx;
    if (id && seen.has(id)) { const h = seen.get(id); h.unc = Math.max(h.unc, inT + (h.first ? 0 : ccT)); h.ctx = Math.max(h.ctx, ctx); h.cc = Math.max(h.cc, ccT); if (tsMs !== null) h.tsMs = tsMs; for (const s of sigs) h.sigs.push(s); }
    else { const first = !firstSeen; if (ctx > 0) firstSeen = true; const entry = { tsMs, unc: first ? inT : inT + ccT, ctx, cc: ccT, sigs, id, first }; hist.push(entry); if (id) seen.set(id, entry); }
  }
  return { hist, corruptReason, lastModel, latestCtx };
}
function evaluateParsedUsage(parsed, config, { isSubagent = true, model = '', nowMs = Date.now() } = {}) {
  const active = parsed.hist.filter((h) => h.tsMs === null || nowMs - h.tsMs <= config.windowSeconds * 1000);
  let uncSum = 0, burst = 0, repeats = 0; const counts = new Map();
  for (const h of active) { uncSum += h.unc; if (h.cc > burst) burst = h.cc; for (const s of h.sigs) { const n = (counts.get(s) || 0) + 1; counts.set(s, n); if (n > repeats) repeats = n; } }
  const ctx = Math.max(parsed.latestCtx, active.length ? active[active.length - 1].ctx : 0), effModel = String(model || parsed.lastModel || '').trim();
  const maxCtx = isSubagent && (!effModel || /haiku/i.test(effModel)) ? config.haikuMaxContextTokens : config.defaultMaxContextTokens;
  const metrics = { ctx, turns: active.length, uncached_per_min: Math.floor(uncSum * (60 / config.windowSeconds)), repeats, burst, maxCtx }, breaches = [];
  if (metrics.uncached_per_min > config.maxUncachedTokens) breaches.push(`uncached=${metrics.uncached_per_min}/min>${config.maxUncachedTokens}`);
  if (metrics.turns > config.maxTurns) breaches.push(`turns=${metrics.turns}>${config.maxTurns}/${config.windowSeconds}s`);
  if (metrics.repeats > config.maxRepeats) breaches.push(`repeats=${metrics.repeats}>${config.maxRepeats}`);
  if (metrics.burst > config.maxBurstTokens) breaches.push(`burst=${metrics.burst}>${config.maxBurstTokens}`);
  if (metrics.ctx > maxCtx) breaches.push(`ctx=${metrics.ctx}>${maxCtx}`);
  return { metrics, breaches, corruptReason: parsed.corruptReason };
}
export const evaluateTranscriptUsage = (rawText, config = DEFAULT_CONFIG, opts = {}) => evaluateParsedUsage(parseTranscriptEntries(rawText), config, opts);
const stripWinDev = (p) => String(p ?? '').replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '//').replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:[\\/])/i, '').replace(/\\/g, '/');
const isAbs = (p) => /^(?:[A-Za-z]:\/|\/)/.test(stripWinDev(p)), joinP = (a, b) => (!b ? a : a.endsWith('/') ? `${a}${b}` : `${a}/${b}`), canonKey = (p) => { const s = stripWinDev(p); return /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s; };
const parentP = (p) => { const s = stripWinDev(p).replace(/\/+$/, ''); if (!s || s === '/' || /^[A-Za-z]:$/.test(s)) return s ? `${s}/` : '/'; const i = s.lastIndexOf('/'); return i <= 0 ? '/' : /^[A-Za-z]:$/.test(s.slice(0, i)) ? `${s.slice(0, i)}/` : s.slice(0, i); };
const statVia = async ($, p) => { try { const r = await $.fs.stat(p, { resolve: true }); if (r == null) return { status: 'absent' }; if (isBadEnv(r)) return { status: 'error', message: String(r.deny ?? r.error ?? 'stat failed') }; const v = isObj(r) && 'value' in r ? r.value : r; return v == null ? { status: 'absent' } : isObj(v) ? { status: 'ok', stat: v } : { status: 'error', message: 'invalid stat' }; } catch (e) { return e?.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; } };
const readVia = async ($, p) => { try { const r = await $.fs.read(p); if (r == null) return { status: 'absent' }; if (typeof r === 'string') return { status: 'ok', text: r }; if (isBadEnv(r)) return { status: 'error', message: String(r.deny ?? r.error ?? 'read failed') }; const v = isObj(r) ? r.value : undefined; return v === undefined ? { status: 'absent' } : typeof v === 'string' ? { status: 'ok', text: v } : v instanceof Uint8Array ? { status: 'ok', text: UTF8_DEC.decode(v) } : { status: 'error', message: 'unexpected fs.read' }; } catch (e) { return e?.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: String(e?.message ?? e) }; } };
const collapseDots = (p) => (p.startsWith('//') ? '//' + p.slice(2).replace(/\/+/g, '/') : p.replace(/\/+/g, '/')).replace(/\/\.(?=\/|$)/g, '').replace(/^\.\/+/, '');
async function resolvePath($, cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\0\r\n]/.test(rawPath)) return { ok: false, message: 'invalid path' };
  const s = stripWinDev(rawPath.trim()), base = stripWinDev(cwd).replace(/\/+$/, '') || '/'; if (/^[A-Za-z]:(?!\/)/.test(s)) return { ok: false, message: 'drive-relative path unsupported' };
  if (!/(?:^|\/)\.\.(?:\/|$)/.test(s)) { const clean = collapseDots(s) || '/', full = isAbs(s) ? clean : joinP(base, clean.replace(/^\/+/, '')), st = await statVia($, full); return st.status === 'error' ? { ok: false, message: st.message } : { ok: true, path: st.status === 'ok' && typeof st.stat.realPath === 'string' && st.stat.realPath ? stripWinDev(st.stat.realPath) : full }; }
  let cur = base, rest = s;
  if (isAbs(s) && canonKey(s).startsWith(`${canonKey(base)}/`)) rest = s.slice(base.length + 1);
  else if (isAbs(s)) { const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(s); cur = unc ? `//${unc[1]}/${unc[2]}/` : /^[A-Za-z]:\//.test(s) ? s.slice(0, 3) : '/'; rest = unc ? s.slice(unc[0].length) : /^[A-Za-z]:\//.test(s) ? s.slice(3) : s.replace(/^\/+/, ''); }
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg !== '..') cur = joinP(cur, seg);
    const st = await statVia($, cur); if (st.status === 'error') return { ok: false, message: st.message };
    if (st.status === 'ok' && typeof st.stat.realPath === 'string' && st.stat.realPath) cur = stripWinDev(st.stat.realPath);
    if (seg === '..') cur = parentP(cur);
  }
  return { ok: true, path: cur };
}
function classifyTail(rawText) {
  const records = []; let lastOk = true;
  for (const l of String(rawText ?? '').split(/\r?\n/)) { const t = l.trim(); if (!t) continue; try { records.push(JSON.parse(t)); lastOk = true; } catch { lastOk = false; } }
  if (!records.length || !lastOk) return { state: 'malformed', lastMs: 0 };
  const lastMs = tsToMs(records[records.length - 1]?.timestamp) ?? 0;
  for (let i = records.length - 1; i >= 0; i -= 1) { const r = records[i]; if (r?.type === 'assistant' && isObj(r.message)) { if (Array.isArray(r.message.content) && r.message.content.some((b) => b?.type === 'tool_use' && typeof b.name === 'string' && HANDBACK_RE.test(b.name))) return { state: 'finished', lastMs }; break; } }
  const last = records[records.length - 1];
  return last?.type === 'assistant' && isObj(last.message) && TERMINAL_STOPS.has(last.message.stop_reason) ? { state: 'finished', lastMs } : { state: 'live', lastMs };
}
const subagentsDirFor = (tp) => { const s = stripWinDev(tp), m = /^(.*)\/([^/]+)\/subagents\/agent-[^/]+\.jsonl$/i.exec(s) || /^(.*)\/([^/]+)\.jsonl$/i.exec(s); return m ? `${m[1]}/${m[2]}/subagents` : ''; };
const storeGet = async ($, k, mem) => { let v = mem.get(k) ?? ''; try { const r = await $.store.get(k); if (isBadEnv(r)) return { ok: false, text: '' }; const s = typeof r === 'string' ? r : (isObj(r) && typeof r.value === 'string' ? r.value : ''); if (s.length > v.length) v = s; } catch (e) { if (!(e instanceof TypeError)) return { ok: false, text: '' }; } return { ok: true, text: v }; };
async function appendPileonLog($, filePath, prevRd, rec, storeKey, mem) {
  const b = await storeGet($, storeKey, mem); if (!b.ok) return false;
  const diskBase = prevRd.status === 'ok' && prevRd.text ? (prevRd.text.endsWith('\n') ? prevRd.text : `${prevRd.text}\n`) : '', nextLine = `${JSON.stringify(rec)}\n`;
  let errMsg = '';
  try { const wr = await $.fs.write(filePath, `${diskBase}${b.text}${nextLine}`); if (!isBadEnv(wr)) { mem.delete(storeKey); try { await $.store.set(storeKey, ''); } catch {} return true; } errMsg = String(wr.deny ?? wr.error ?? 'write failed'); }
  catch (e) { errMsg = `${String(e?.code ?? '')} ${String(e?.message ?? e)}`; }
  if (!/ENOENT|no such file/i.test(errMsg) || (await statVia($, parentP(filePath))).status !== 'absent') return false;
  const nextBuf = `${b.text}${nextLine}`;
  try { const sr = await $.store.set(storeKey, nextBuf); if (isBadEnv(sr)) return false; } catch (e) { if (!(e instanceof TypeError)) return false; }
  mem.set(storeKey, nextBuf); return true;
}
async function checkSendMessage($, cwd, event, args, subagent, nowMs, sendCache, memStore) {
  const to = typeof args.to === 'string' ? args.to.trim() : '', msgText = typeof args.message === 'string' ? args.message : '';
  if (!to) return 'BLOCKED (lane-lifecycle): SendMessage missing target (fail-closed).';
  if (to.toLowerCase() === 'main') return '';
  const hasEsc = msgText.includes(OVERRIDE_MARKER);
  if (hasEsc && !subagent) { const ov = joinP(cwd, '.bndry/state/pileon/overrides.jsonl'), ovRd = await readVia($, ov); return (ovRd.status === 'error' || !(await appendPileonLog($, ov, ovRd, { ts: new Date(nowMs).toISOString(), target: to, excerpt: msgText.slice(0, 120) }, `pileon:ov:${canonKey(cwd)}`, memStore))) ? 'BLOCKED (lane-lifecycle): failed to audit pile-on override (fail-closed).' : ''; }
  const laneNote = hasEsc && subagent ? ' Escape tokens are not honoured from a subagent.' : '', id = to.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  const subDir = subagentsDirFor(typeof (event.transcript_path ?? event.transcriptPath) === 'string' ? (event.transcript_path ?? event.transcriptPath) : '');
  if (!AGENT_ID_RE.test(id)) return `BLOCKED (lane-lifecycle): target "${to}" is not a bare agentId; address the lane by agentId.${laneNote}`;
  if (!subDir) return `BLOCKED (lane-lifecycle): missing transcript_path to inspect target ${id}.${laneNote}`;
  const tRes = await resolvePath($, cwd, joinP(subDir, `agent-${id}.jsonl`)), tSt = tRes.ok ? await statVia($, tRes.path) : { status: 'error' }, tRd = tSt.status === 'ok' ? await readVia($, tRes.path) : { status: 'absent' };
  const cls = tSt.status === 'ok' && tRd.status === 'ok' ? classifyTail(tRd.text) : null;
  if (!cls || cls.state === 'malformed') return `BLOCKED (lane-lifecycle): target ${id} transcript missing, unreadable, or malformed.${laneNote}`;
  const decPath = joinP(cwd, '.bndry/state/pileon/decisions.jsonl'), decKey = `pileon:dec:${canonKey(cwd)}`, decRd = await readVia($, decPath), decBuf = await storeGet($, decKey, memStore);
  if (decRd.status === 'error' || !decBuf.ok) return `BLOCKED (lane-lifecycle): pile-on decision log unreadable.${laneNote}`;
  let prior = sendCache.get(id) ?? null;
  for (const l of `${decRd.status === 'ok' ? decRd.text : ''}\n${decBuf.text}`.replace(/^\uFEFF/, '').split(/\r?\n/)) { if (!l.trim()) continue; try { const r = JSON.parse(l); if (r?.target === id && Number.isFinite(r.sendMs)) prior = r; } catch { return `BLOCKED (lane-lifecycle): pile-on decision log corrupt.${laneNote}`; } }
  const bytes = Number(tSt.stat.size ?? UTF8_ENC.encode(tRd.text).length), drainedMs = Math.max(cls.lastMs, Number(tSt.stat.mtimeMs ?? 0));
  if (prior && bytes <= prior.bytes && prior.sendMs >= drainedMs) return `BLOCKED (lane-lifecycle): target ${id} has an undrained prior SendMessage; wait for SubagentHandback or a transcript write.${laneNote}`;
  if (cls.state !== 'finished') { const rec = { ts: new Date(nowMs).toISOString(), target: id, sendMs: nowMs, bytes }; if (!(await appendPileonLog($, decPath, decRd, rec, decKey, memStore))) return `BLOCKED (lane-lifecycle): failed to record SendMessage state.${laneNote}`; sendCache.set(id, rec); }
  return '';
}
async function checkWatchdog($, cwd, event, config, subagent, nowMs, txCache, options) {
  const hasTp = 'transcript_path' in event || 'transcriptPath' in event, tp = event.transcript_path !== undefined ? event.transcript_path : event.transcriptPath;
  if (!hasTp || tp === undefined) return '';
  if (typeof tp !== 'string' || !tp.trim()) return 'lane-lifecycle ERROR: transcript_path must be a non-empty string.';
  const tpRes = await resolvePath($, cwd, tp); if (!tpRes.ok) return `lane-lifecycle ERROR: invalid transcript_path (${tpRes.message}).`;
  const st = await statVia($, tpRes.path); if (st.status === 'error') return `lane-lifecycle ERROR: transcript stat failed (${st.message}).`;
  if (st.status !== 'ok') return '';
  const key = canonKey(tpRes.path), size = Number(st.stat.size ?? 0), mtime = Number(st.stat.mtimeMs ?? 0); let cached = txCache.get(key);
  if (!cached || cached.size !== size || cached.mtime !== mtime) { const rd = await readVia($, tpRes.path); if (rd.status !== 'ok') return `lane-lifecycle ERROR: transcript unreadable (${rd.message ?? 'missing'}).`; cached = { size, mtime, parsed: parseTranscriptEntries(rd.text) }; txCache.set(key, cached); }
  const ev = evaluateParsedUsage(cached.parsed, config, { isSubagent: subagent, model: String(event.model ?? event.agent_model ?? event.agentModel ?? ''), nowMs });
  if (subagent) return ev.corruptReason ? `BLOCKED (lane-lifecycle watchdog): ${ev.corruptReason}.` : (ev.breaches.length ? `BLOCKED (lane-lifecycle watchdog): subagent exceeded usage boundary (${ev.breaches.join(', ')}). Stop calling tools and return BLOCKED.` : '');
  const alert = [ev.corruptReason, ...ev.breaches].filter(Boolean).join(', ');
  if (alert && typeof options.onMainAlert === 'function') options.onMainAlert(`RUNAWAY-MAIN(alert-only) ${alert}`);
  return '';
}
export function register(on, options = {}) {
  const getClock = typeof options.clock === 'function' ? options.clock : () => Date.now(), txCache = new Map(), sendCache = new Map(), memStore = new Map();
  if (options.describeTools !== false) {
    on('tool.describe', { tool: 'SendMessage' }, async (_$, event, next) => {
      const base = await next(event); if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') return base;
      const description = base.description.includes(SEND_MESSAGE_HINT) ? base.description : `${base.description}\n\n${SEND_MESSAGE_HINT}`;
      return description === base.description && base.isDeferred === true ? base : { ...base, description, isDeferred: true };
    });
  }
  on('tool.check', async ($, event, next) => {
    try {
      const tool = isObj(event) ? String(event.tool ?? event.tool_name ?? '').trim() : '', ceil = event?.ceiling;
      if (!tool || (ceil !== undefined && !isTier(ceil)) || (event.args !== undefined && event.input !== undefined && event.args !== event.input)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: malformed event or ceiling (fail-closed).' };
      const args = event.args !== undefined ? event.args : event.input !== undefined ? event.input : event.tool_input !== undefined ? event.tool_input : {}; if (!isObj(args)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: invalid tool args.' };
      const rawCwd = typeof event.cwd === 'string' && event.cwd.trim() ? event.cwd.trim() : await (async () => { try { const r = await $.session.cwd(); return typeof r === 'string' ? r.trim() : (isObj(r) && typeof r.value === 'string' ? r.value.trim() : ''); } catch { return ''; } })();
      if (!rawCwd || !isAbs(rawCwd)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: missing absolute cwd (fail-closed).' };
      const cwd = stripWinDev(rawCwd).replace(/\/+$/, '') || '/';
      let explicitCfg = typeof options.configPath === 'string' ? options.configPath.trim() : '';
      if (!explicitCfg) { try { const ev = await $.env.get('BNDRY_LANE_LIFECYCLE_CONFIG'); if (isBadEnv(ev)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: env.get failed.' }; explicitCfg = (typeof ev === 'string' ? ev : (isObj(ev) && typeof ev.value === 'string' ? ev.value : '')).trim(); } catch (e) { if (!(e instanceof TypeError)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: env.get threw.' }; } }
      const cfgTarget = await resolvePath($, cwd, explicitCfg || '.bndry/lane-lifecycle.json');
      if (!cfgTarget.ok) return { decision: 'deny', reason: `lane-lifecycle ERROR: config path invalid (${cfgTarget.message}).` };
      const cfgRead = await readVia($, cfgTarget.path); let config = DEFAULT_CONFIG;
      if (cfgRead.status === 'error') return { decision: 'deny', reason: `lane-lifecycle ERROR: config unreadable (${cfgRead.message}).` };
      if (cfgRead.status === 'absent') { if (explicitCfg) return { decision: 'deny', reason: `lane-lifecycle ERROR: explicit config missing at ${cfgTarget.path}.` }; }
      else { const parsed = parseLifecycleConfig(cfgRead.text); if (!parsed.ok) return { decision: 'deny', reason: `lane-lifecycle ERROR: ${parsed.message}.` }; config = parsed.config; }
      const base = typeof next === 'function' ? await Promise.resolve(next(event)).catch((e) => ({ __err: String(e?.message ?? e) })) : undefined;
      if (base !== undefined && (!isObj(base) || base.__err || base.error !== undefined || base.isError === true || !isTier(base.decision))) return { decision: 'deny', reason: `lane-lifecycle ERROR: downstream check failed (${base?.__err ?? 'invalid decision'}).` };
      const subagent = isSubagentPayload(event), nowMs = Number(getClock()); if (!Number.isFinite(nowMs)) return { decision: 'deny', reason: 'lane-lifecycle ERROR: non-finite clock.' };
      let denyReason = tool.toLowerCase() === 'monitor' && subagent ? MONITOR_DENY_REASON : '';
      if (!denyReason && tool.toLowerCase() === 'sendmessage') denyReason = await checkSendMessage($, cwd, event, args, subagent, nowMs, sendCache, memStore);
      if (!denyReason) denyReason = await checkWatchdog($, cwd, event, config, subagent, nowMs, txCache, options);
      const rank = Math.max(ceil ? RANK[ceil] : 0, base ? RANK[base.decision] : 0, denyReason ? 2 : 0);
      if (rank === 2) return denyReason ? { decision: 'deny', reason: denyReason } : (base?.decision === 'deny' ? base : { decision: 'deny', reason: 'Denied by policy ceiling.' });
      return rank === 1 ? (base?.decision === 'ask' ? base : { decision: 'ask', reason: 'Approval required by policy ceiling.' }) : base;
    } catch (e) { return { decision: 'deny', reason: `lane-lifecycle ERROR: ${String(e?.message ?? e).replace(/[\r\n]+/g, ' ')}` }; }
  });
}
