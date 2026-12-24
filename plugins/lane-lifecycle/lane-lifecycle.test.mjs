import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import * as mod from './hooks/register.js';

const core = { plugin: 'engine', tier: 'core' };
const row = (u, o = {}) => JSON.stringify({ type: 'assistant', timestamp: o.ts ?? '2026-12-24T21:00:00Z', ...(o.reqId ? { requestId: o.reqId } : {}), message: { ...(o.id ? { id: o.id } : {}), ...(o.model ? { model: o.model } : {}), ...(o.stop ? { stop_reason: o.stop } : {}), usage: u, ...(o.tools ? { content: o.tools.map((t) => ({ type: 'tool_use', name: t.name, input: t.input ?? {} })) } : {}) } });
function createHarness(opts = {}) {
  const files = new Map(Object.entries(opts.files ?? {})), links = new Map(Object.entries(opts.links ?? {})), mtimes = new Map(Object.entries(opts.mtimes ?? {})), envMap = new Map(Object.entries(opts.env ?? {}));
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[A-Za-z]:\/)/i, '').replace(/\/+$/, '') || '/';
  const keyOf = (p) => (/^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p), byKey = (m, p) => { const k = keyOf(norm(p)); for (const [mk, mv] of m) if (keyOf(norm(mk)) === k) return [mk, mv]; return null; };
  const $ = { session: { cwd: async () => ({ value: opts.cwd ?? '/repo' }) }, env: { get: async (k) => ({ value: envMap.get(k) }) }, fs: { stat: async (p) => { const lk = byKey(links, p); if (lk) return { value: { kind: 'dir', size: 0, mtimeMs: 0, realPath: lk[1] } }; const fk = byKey(files, p); return fk ? { value: { kind: 'file', size: Buffer.byteLength(fk[1], 'utf8'), mtimeMs: byKey(mtimes, p)?.[1] ?? 1000, realPath: fk[0] } } : { value: undefined }; }, read: async (p) => { const fk = byKey(files, p); return fk ? { value: fk[1] } : { value: undefined }; }, write: async (p, c) => { files.set(norm(p), String(c)); return { ok: true }; } } };
  const handlers = [], alerts = []; let nowMs = opts.nowMs ?? Date.parse('2026-12-24T21:00:30Z');
  mod.register((ev, a, b) => handlers.push(typeof a === 'function' ? { ev, match: null, fn: a } : { ev, match: a, fn: b }), { clock: () => nowMs, onMainAlert: (m) => alerts.push(m), ...(opts.regOpts ?? {}) });
  const run = (evName, event, terminal) => handlers.filter((h) => h.ev === evName && (!h.match?.tool || (Array.isArray(h.match.tool) ? h.match.tool.includes(event.tool) : h.match.tool === event.tool))).reduceRight((nxt, h) => (e) => h.fn($, e, nxt), terminal)(event);
  return { files, mtimes, alerts, runCheck: (e, n = async () => ({ decision: 'allow' })) => run('tool.check', e, n), runDescribe: (e, b = { description: 'Core desc', isDeferred: false }) => run('tool.describe', e, async () => b), setNow: (v) => { nowMs = v; } };
}
test('T1: watchdog denies subagent >100k Haiku, >400k non-Haiku, corrupt salvage, >25 turns, >5 repeats; main alerts only', async () => {
  const sc = new mod.UsageSalvageScanner();
  sc.feed('{"tool_input":{"input_tokens":999999},"message":{"us'); sc.feed('age":{"input_tokens":100001,"cache_read_input_tokens":0');
  assert.equal(sc.result().input_tokens, 100001);
  const subTp = '/repo/s1/subagents/agent-a0123456789abcdef.jsonl', mainTp = '/repo/s1.jsonl', call = (tp, agentId) => ({ tool: 'Read', ...(agentId ? { agentId } : {}), transcript_path: tp, input: { file_path: 'a.txt' } });
  const h = createHarness({ files: { [subTp]: row({ input_tokens: 40000, cache_creation_input_tokens: 10000, cache_read_input_tokens: 50000 }, { id: 'm1', model: 'claude-haiku-5-5' }) + '\n' } });
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'allow');
  h.files.set(subTp, row({ input_tokens: 40001, cache_creation_input_tokens: 10000, cache_read_input_tokens: 50000 }, { id: 'm2', model: 'claude-haiku-5-5' }) + '\n'); h.mtimes.set(subTp, 2000);
  const overHaiku = await h.runCheck(call(subTp, 'a0123456789abcdef')); assert.equal(overHaiku.decision, 'deny'); assert.match(overHaiku.reason, /ctx=100001>100000/);
  h.files.set(subTp, row({ input_tokens: 10000, cache_read_input_tokens: 140000 }, { id: 'm3', model: 'claude-sonnet-4-6' }) + '\n'); h.mtimes.set(subTp, 3000);
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'allow');
  h.files.set(subTp, row({ input_tokens: 10000, cache_read_input_tokens: 390001 }, { id: 'm4', model: 'claude-sonnet-4-6' }) + '\n'); h.mtimes.set(subTp, 3500);
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'deny');
  h.files.set(subTp, '{"message":{"usage":{"input_tokens":100001'); h.mtimes.set(subTp, 4000);
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'deny');
  h.files.set(subTp, Array.from({ length: 26 }, (_, i) => row({ input_tokens: 100 }, { id: `t${i}`, model: 'claude-haiku-5-5' })).join('\n') + '\n'); h.mtimes.set(subTp, 5000);
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'deny');
  h.files.set(subTp, Array.from({ length: 6 }, (_, i) => row({ input_tokens: 100 }, { id: `r${i}`, tools: [{ name: 'Bash', input: { command: 'ls' } }] })).join('\n') + '\n'); h.mtimes.set(subTp, 6000);
  assert.equal((await h.runCheck(call(subTp, 'a0123456789abcdef'))).decision, 'deny');
  h.files.set(mainTp, row({ input_tokens: 10000, cache_read_input_tokens: 390001 }, { id: 'main1', model: 'claude-opus-5-5' }) + '\n');
  assert.equal((await h.runCheck(call(mainTp))).decision, 'allow'); assert.equal(h.alerts.length, 1);
});
test('T2: streamed message.id and requestId chunks deduplicate without double-charging context', async () => {
  const tp = '/repo/s2/subagents/agent-a1111111111111111.jsonl', chunks = [1, 2, 3].map(() => row({ input_tokens: 10000, cache_read_input_tokens: 50000 }, { id: 'msg_stream', model: 'claude-haiku-5-5' })).join('\n') + '\n';
  const ev = mod.evaluateTranscriptUsage(chunks, mod.DEFAULT_CONFIG, { isSubagent: true, nowMs: Date.parse('2026-12-24T21:00:30Z') });
  assert.equal(ev.metrics.ctx, 60000); assert.equal(ev.metrics.turns, 1);
  assert.equal((await createHarness({ files: { [tp]: chunks } }).runCheck({ tool: 'Read', agentId: 'a1111111111111111', transcript_path: tp, input: { file_path: 'a.txt' } })).decision, 'allow');
});
test('T3: Monitor denied for subagents (camelCase, snake_case, transcript path) and allowed on main thread', async () => {
  const h = createHarness();
  for (const ev of [{ tool: 'Monitor', agentId: 'a0123456789abcdef', input: {} }, { tool: 'Monitor', agent_id: 'a0123456789abcdef', input: {} }, { tool: 'Monitor', agent_type: 'worker', input: {} }, { tool: 'Monitor', transcript_path: '/repo/s/subagents/agent-a0123456789abcdef.jsonl', input: {} }]) { const res = await h.runCheck(ev); assert.equal(res.decision, 'deny'); assert.equal(res.reason, mod.MONITOR_DENY_REASON); }
  assert.equal((await h.runCheck({ tool: 'Monitor', transcript_path: '/repo/s.jsonl', input: {} })).decision, 'allow');
});
test('T4: SendMessage tool.describe hint and undrained pile-on guard allow after SubagentHandback', async () => {
  const id = 'a0123456789abcdef', mainTp = '/repo/s4.jsonl', targetTp = `/repo/s4/subagents/agent-${id}.jsonl`, liveLine = row({ input_tokens: 500 }, { id: 'l1', stop: 'tool_use', ts: '2026-12-24T21:00:00Z' }) + '\n';
  const h = createHarness({ files: { [mainTp]: '', [targetTp]: liveLine }, mtimes: { [targetTp]: Date.parse('2026-12-24T21:00:00Z') }, nowMs: Date.parse('2026-12-24T21:00:10Z') });
  const d1 = await h.runDescribe({ tool: 'SendMessage', provider: core });
  assert.equal(d1.isDeferred, true); assert.ok(d1.description.includes(mod.SEND_MESSAGE_HINT));
  assert.equal((await h.runDescribe({ tool: 'SendMessage', provider: core }, d1)).description, d1.description);
  assert.equal((await createHarness({ regOpts: { describeTools: false } }).runDescribe({ tool: 'SendMessage', provider: core })).description, 'Core desc');
  assert.equal((await h.runCheck({ tool: 'SendMessage', transcript_path: mainTp, input: { to: 'researcher', message: 'hi' } })).decision, 'deny');
  assert.equal((await h.runCheck({ tool: 'SendMessage', agentId: id, transcript_path: targetTp, input: { to: 'main', message: 'done' } })).decision, 'allow');
  assert.equal((await h.runCheck({ tool: 'SendMessage', transcript_path: mainTp, input: { to: id, message: 'msg1' } })).decision, 'allow');
  h.setNow(Date.parse('2026-12-24T21:00:15Z'));
  assert.equal((await h.runCheck({ tool: 'SendMessage', transcript_path: mainTp, input: { to: id, message: 'msg2' } })).decision, 'deny');
  assert.equal((await h.runCheck({ tool: 'SendMessage', agentId: 'a9999999999999999', transcript_path: targetTp, input: { to: id, message: '[[ALLOW-PILE-ON]] hi' } })).decision, 'deny');
  assert.equal((await h.runCheck({ tool: 'SendMessage', transcript_path: mainTp, input: { to: id, message: '[[ALLOW-PILE-ON]] urgent' } })).decision, 'allow');
  assert.ok(h.files.has('/repo/.bndry/state/pileon/overrides.jsonl'));
  h.files.set(targetTp, liveLine + row({ input_tokens: 600 }, { id: 'l2', ts: '2026-12-24T21:00:20Z', tools: [{ name: 'SubagentHandback', input: { message: 'DONE\nok' } }] }) + '\n');
  h.mtimes.set(targetTp, Date.parse('2026-12-24T21:00:20Z')); h.setNow(Date.parse('2026-12-24T21:00:25Z'));
  assert.equal((await h.runCheck({ tool: 'SendMessage', transcript_path: mainTp, input: { to: id, message: 'next task' } })).decision, 'allow');
});
test('T5: symlink-before-.. config resolution, fail-closed errors, and <5ms warm latency', async () => {
  const tp = '/repo/s5/subagents/agent-a2222222222222222.jsonl', strictCfg = JSON.stringify({ haikuMaxContextTokens: 50000 });
  const h = createHarness({ env: { BNDRY_LANE_LIFECYCLE_CONFIG: '/repo/link/../lane-lifecycle.json' }, links: { '/repo/link': '/repo/real/sub' }, files: { '/repo/real/lane-lifecycle.json': strictCfg, [tp]: row({ input_tokens: 60000 }, { id: 's1' }) + '\n' } });
  assert.equal((await h.runCheck({ tool: 'Read', agentId: 'a2222222222222222', transcript_path: tp, input: { file_path: 'a.txt' } })).decision, 'deny');
  const hWin = createHarness({ cwd: 'C:\\repo', env: { BNDRY_LANE_LIFECYCLE_CONFIG: 'C:\\repo\\link\\..\\lane-lifecycle.json' }, links: { 'C:/repo/link': 'C:/repo/real/sub' }, files: { 'C:/repo/real/lane-lifecycle.json': strictCfg, 'C:/repo/s5/subagents/agent-a2222222222222222.jsonl': row({ input_tokens: 60000 }, { id: 's1' }) + '\n' } });
  assert.equal((await hWin.runCheck({ tool: 'Read', agentId: 'a2222222222222222', transcript_path: 'C:\\repo\\s5\\subagents\\agent-a2222222222222222.jsonl', input: { file_path: 'a.txt' } })).decision, 'deny');
  assert.equal(mod.parseLifecycleConfig('\uFEFF{"maxTurns":10}').ok, true); for (const bad of [createHarness({ files: { '/repo/.bndry/lane-lifecycle.json': '{bad' } }), createHarness({ env: { BNDRY_LANE_LIFECYCLE_CONFIG: '/repo/missing.json' } }), createHarness({ cwd: '' })]) assert.equal((await bad.runCheck({ tool: 'Read', input: { file_path: 'a.txt' } })).decision, 'deny');
  assert.equal((await h.runCheck({ tool: 'Read', args: { a: 1 }, input: { a: 2 } })).decision, 'deny');
  assert.equal((await h.runCheck({ tool: 'Read', input: { file_path: 'a.txt' } }, async () => { throw new Error('boom'); })).decision, 'deny');
  const hWarm = createHarness({ files: { [tp]: row({ input_tokens: 1000 }, { id: 'w1' }) + '\n' } });
  await hWarm.runCheck({ tool: 'Read', agentId: 'a2222222222222222', transcript_path: tp, input: { file_path: 'a.txt' } });
  const t0 = performance.now();
  for (let i = 0; i < 100; i += 1) assert.equal((await hWarm.runCheck({ tool: 'Read', agentId: 'a2222222222222222', transcript_path: tp, input: { file_path: 'a.txt' } })).decision, 'allow');
  assert.ok((performance.now() - t0) / 100 < 5, 'warm tool.check must stay under 5 ms');
});
