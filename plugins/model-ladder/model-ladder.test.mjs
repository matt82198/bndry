import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { performance } from 'node:perf_hooks'; import { test } from 'node:test'; import * as mod from './hooks/register.js';

const CORE = { plugin: 'engine', tier: 'core' }, T0 = Date.parse('2026-12-24T20:00:00Z');
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\/\/[?.]\/(?=[A-Za-z]:\/)/i, '').replace(/\/+$/, '') || '/';
function harness({ cwd = '/repo', files = {}, links = {}, env = {}, now = () => T0, writeErr = false, options = {} } = {}) {
  const store = new Map(Object.entries(files).map(([k, v]) => [norm(k), v])), linkMap = new Map(Object.entries(links).map(([k, v]) => [norm(k), norm(v)])), handlers = new Map();
  mod.register((ev, ...rest) => { const fn = rest.at(-1), meta = rest.length > 1 ? rest[0] : {}; (handlers.get(ev) ?? handlers.set(ev, []).get(ev)).push({ meta, fn }); }, { clock: now, env: { ...env }, ...options });
  const $ = { session: { cwd: async () => ({ value: cwd }) }, env: { get: async (k) => ({ value: env[k] }) }, fs: { stat: async (p) => { const k = norm(p); return linkMap.has(k) ? { value: { kind: 'dir', realPath: linkMap.get(k) } } : store.has(k) ? { value: { kind: 'file', realPath: k } } : { value: undefined }; }, read: async (p) => (store.has(norm(p)) ? { value: store.get(norm(p)) } : { value: undefined }), write: async (p, text) => (writeErr ? { deny: 'read-only fs' } : (store.set(norm(p), text), { ok: true })) } };
  return { store, handlers, check: (ev, next = async () => ({ decision: 'allow' })) => handlers.get('tool.check')[0].fn($, { tool: 'Agent', cwd, ...ev }, next), call: (ev, next = async () => ({ isError: false, result: 'ok' })) => handlers.get('tool.call')[0].fn($, { tool: 'Agent', cwd, ...ev }, next), describe: (tool, description = 'Core', provider = CORE) => handlers.get('tool.describe').find((x) => x.meta?.tool === tool).fn($, { tool, description, provider }, async (e) => ({ description: e.description, isDeferred: false })) };
}
test('T1: explicit model required; unknown/non-string denied; tool.describe deferred and idempotent', async () => {
  assert.ok(Object.isFrozen(mod.CAPABILITIES) && mod.CAPABILITIES.length > 0);
  const h = harness();
  for (const bad of [{}, { model: '' }, { model: 123 }, { model: ['haiku'] }, { model: 'xhaiku' }, { model: 'inherit' }, { model: 'fable' }]) assert.equal((await h.check({ input: { ...bad, prompt: 'read docs' } })).decision, 'deny', JSON.stringify(bad));
  for (const ok of ['haiku', 'claude-haiku-5-5']) assert.equal((await h.check({ input: { model: ok, prompt: 'read docs' } })).decision, 'allow', ok);
  const d1 = await h.describe('Agent', 'Base');
  assert.equal(d1.isDeferred, true); assert.ok(d1.description.includes(mod.MODEL_LADDER_HINT));
  assert.equal((await h.describe('Agent', d1.description)).description, d1.description);
  assert.equal((await h.describe('Task', 'Base', { plugin: 'mcp', tier: 'ext' })).description, 'Base');
  assert.equal(harness({ options: { describeTools: false } }).handlers.has('tool.describe'), false);
});
test('T2: sonnet needs 1 matched haiku failure; forged duplicate failure ignored', async () => {
  let clock = T0; const h = harness({ now: () => clock });
  assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'no task id' } })).decision, 'deny'); assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'TASK: fix-1\nwork' } })).decision, 'deny');
  await h.call({ input: { model: 'haiku', prompt: 'TASK: fix-1\nattempt 1' } }); clock += 1000;
  h.store.set('/repo/.bndry/state/task-ladder.jsonl', JSON.stringify(mod.buildFailureRecord({ task: 'fix-1', model: 'haiku', source: 'reviewer-reject', reason: 'missed', evidence: 'log.txt' }, new Date(clock)).row) + '\n');
  assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'TASK: fix-1\nretry' } })).decision, 'allow');
  await h.call({ input: { model: 'sonnet', prompt: 'TASK: fix-1\nsonnet 1' } }); clock += 1000;
  const sRow = JSON.stringify(mod.buildFailureRecord({ task: 'fix-1', model: 'sonnet', source: 'watchdog-stop', reason: 'cap', evidence: 's.txt' }, new Date(clock)).row) + '\n';
  h.store.set('/repo/.bndry/state/task-ladder.jsonl', h.store.get('/repo/.bndry/state/task-ladder.jsonl') + sRow.repeat(3));
  assert.equal((await h.check({ input: { model: 'opus', prompt: 'TASK: fix-1\nescalate' } })).decision, 'deny');
  const d1 = JSON.stringify({ schemaVersion: 1, ts: new Date(T0).toISOString(), task_id: 'schema-1', model: 'haiku', session_id: 's1' }) + '\n', f1 = JSON.stringify({ schemaVersion: 1, ts: new Date(T0 + 1000).toISOString(), task_id: 'schema-1', model: 'haiku', outcome: 'fail', source: 'gate', reason: 'unit test failed', evidence_path: '.bndry/progress/schema-1.md', session_id: 's1' }) + '\n';
  assert.equal((await harness({ now: () => T0 + 2000, files: { '/repo/.bndry/state/dispatch-ledger.jsonl': d1, '/repo/.bndry/state/task-ladder.jsonl': f1 } }).check({ input: { model: 'sonnet', prompt: 'TASK: schema-1\nretry' } })).decision, 'allow');
  assert.equal((await harness({ now: () => T0 + 2000, files: { '/repo/.bndry/state/dispatch-ledger.jsonl': d1, '/repo/.bndry/state/task-ladder.jsonl': f1.replace('"schemaVersion":1', '"schemaVersion":2') } }).check({ input: { model: 'sonnet', prompt: 'TASK: schema-1\nbad v' } })).decision, 'deny');
  assert.equal((await harness({ now: () => T0 + 2000, files: { '/repo/.bndry/state/dispatch-ledger.jsonl': d1.replace('"schemaVersion":1', '"schemaVersion":2'), '/repo/.bndry/state/task-ladder.jsonl': f1 } }).check({ input: { model: 'sonnet', prompt: 'TASK: schema-1\nbad dv' } })).decision, 'deny');
});
test('T3: opus requires 3 matched sonnet failures on main thread and is always denied in subagents', async () => {
  let clock = T0; const h = harness({ now: () => clock }), fails = [];
  for (let i = 0; i < 3; i += 1) { await h.call({ input: { model: 'sonnet', prompt: `TASK: hard-3\ntry ${i}` } }); clock += 1000; fails.push(JSON.stringify(mod.buildFailureRecord({ task: 'hard-3', model: 'sonnet', source: 'orchestrator-verdict', reason: `r${i}`, evidence: `e${i}.md` }, new Date(clock)).row)); }
  h.store.set('/repo/.bndry/state/task-ladder.jsonl', fails.join('\n') + '\n');
  assert.equal((await h.check({ input: { model: 'opus', prompt: 'TASK: hard-3\nmain' } })).decision, 'allow');
  for (const laneEv of [{ agentId: 'sub-1' }, { agent_id: 'sub-2' }, { transcript_path: '/tmp/s/subagents/agent-1.jsonl' }]) {
    assert.equal((await h.check({ ...laneEv, input: { model: 'opus', prompt: '[[ALLOW-NON-HAIKU]]\nTASK: hard-3\nlane' } })).decision, 'deny');
    assert.equal((await h.check({ ...laneEv, input: { model: 'haiku', subagent_type: 'fork', prompt: 'TASK: hard-3' } })).decision, 'deny');
  }
  assert.equal((await h.check({ input: { model: 'haiku', subagent_type: 'fork', prompt: 'main fork' } })).decision, 'deny');
});
test('T4: expired TTL and factoryHaikuOnly pin dispatches to haiku', async () => {
  let clock = T0 + 1000; const lever = { defaultModel: 'haiku', maxModel: 'sonnet', setAt: new Date(T0).toISOString(), ttlSeconds: 60, reason: 'window' };
  const h = harness({ now: () => clock, files: { '/repo/.bndry/model-lever.json': JSON.stringify(lever) } });
  assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'active ttl' } })).decision, 'allow');
  clock = T0 + 60000; assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'expired ttl' } })).decision, 'deny'); assert.equal((await h.check({ input: { model: 'haiku', prompt: 'expired ttl haiku' } })).decision, 'allow');
  clock = T0 + 1000; h.store.set('/repo/.bndry/model-lever.json', JSON.stringify({ ...lever, factoryHaikuOnly: true }));
  assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'factory mode' } })).decision, 'deny'); assert.equal((await h.check({ input: { model: 'haiku', prompt: 'factory mode' } })).decision, 'allow');
  h.store.set('/repo/.bndry/model-lever.json', '\uFEFF' + JSON.stringify(lever)); assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'bom lever' } })).decision, 'allow');
  h.store.set('/repo/.bndry/model-lever.json', JSON.stringify({ schemaVersion: 1, defaultModel: 'haiku', maxModel: 'sonnet', expiresAt: new Date(T0 + 30000).toISOString(), reason: 'schema-v1' }));
  clock = T0 + 1000; assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'exp active' } })).decision, 'allow');
  clock = T0 + 30000; assert.equal((await h.check({ input: { model: 'sonnet', prompt: 'exp past' } })).decision, 'deny'); assert.equal((await h.check({ input: { model: 'haiku', prompt: 'exp haiku' } })).decision, 'allow');
  h.store.set('/repo/.bndry/model-lever.json', JSON.stringify({ schemaVersion: 2, defaultModel: 'haiku', maxModel: 'haiku' })); assert.equal((await h.check({ input: { model: 'haiku', prompt: 'bad schemaVersion' } })).decision, 'deny');
  const readmeJson = /```json\r?\n([\s\S]*?)\r?\n```/.exec(fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8'))?.[1];
  assert.equal((await harness({ now: () => Date.now(), files: { '/repo/.bndry/model-lever.json': readmeJson } }).check({ input: { model: 'sonnet', prompt: 'readme lever' } })).decision, 'allow');
});
test('T5 + R-PATHS + R-FAIL-CLOSED + R-LATENCY: headless routing, symlinks, malformed policy, and <5ms', async () => {
  const cfg = JSON.stringify({ requireHeadlessForBuild: true }), activeSonnet = JSON.stringify({ defaultModel: 'haiku', maxModel: 'sonnet', setAt: new Date(T0).toISOString(), ttlSeconds: 60, reason: 'sym' });
  const h = harness({ files: { '/repo/.bndry/model-lever.json': cfg, '/tmp/procs.json': '[]' }, env: { HEADLESS_PROC_FILE: '/tmp/procs.json' } });
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'Create worktree and commit fix on branch feat/a' } })).decision, 'deny');
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'Cut a feature-branch and open a pull-request' } })).decision, 'deny');
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'Inspect primary-branch-guard.mjs; no feature-branch or pull-request' } })).decision, 'allow');
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'Inspect src; no worktree, no branch, no commit' } })).decision, 'allow');
  h.store.set('/tmp/procs.json', JSON.stringify([{ pid: 7, command: 'codex exec -s workspace-write -C /tmp/wt fix' }]));
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'Create worktree and commit fix on branch feat/a' } })).decision, 'allow');
  h.store.set('/tmp/procs.json', '[]');
  assert.equal((await h.check({ input: { model: 'haiku', prompt: 'WORKER-KIND: haiku because headless quota reached\nCreate worktree and commit' } })).decision, 'allow');
  assert.ok(h.store.get('/repo/.bndry/state/headless-allowances.jsonl').includes('headless quota reached'));
  assert.equal((await harness({ files: { '/repo/.bndry/model-lever.json': cfg, '/tmp/procs.json': '[]' }, env: { HEADLESS_PROC_FILE: '/tmp/procs.json' }, writeErr: true }).check({ input: { model: 'haiku', prompt: 'WORKER-KIND: haiku because quota\nCreate worktree' } })).decision, 'deny');
  assert.equal((await harness({ cwd: 'C:/repo', links: { 'C:/repo/link': 'C:/real/sub/dir' }, files: { 'C:/repo/.bndry/model-lever.json': JSON.stringify({ factoryHaikuOnly: true }), 'C:/real/sub/.bndry/model-lever.json': activeSonnet }, env: { BNDRY_MODEL_LEVER: 'link\\..\\.bndry\\model-lever.json' } }).check({ input: { model: 'sonnet', prompt: 'sym allow' } })).decision, 'allow');
  assert.equal((await harness({ cwd: 'C:/repo', links: { 'C:/repo/link': 'C:/real/sub/dir' }, files: { 'C:/repo/.bndry/model-lever.json': activeSonnet, 'C:/real/sub/.bndry/model-lever.json': JSON.stringify({ factoryHaikuOnly: true }) }, env: { BNDRY_MODEL_LEVER: 'link\\..\\.bndry\\model-lever.json' } }).check({ input: { model: 'sonnet', prompt: 'sym deny' } })).decision, 'deny');
  assert.equal((await harness({ files: { '/repo/.bndry/model-lever.json': '{bad' } }).check({ input: { model: 'haiku', prompt: 'x' } })).decision, 'deny');
  assert.equal((await harness({ env: { BNDRY_MODEL_LEVER: '/repo/missing.json' } }).check({ input: { model: 'haiku', prompt: 'x' } })).decision, 'deny');
  assert.equal((await harness().check({ input: { model: 'haiku', prompt: 'x' } }, async () => { throw new Error('boom'); })).decision, 'deny');
  const tStart = performance.now(); for (let i = 0; i < 100; i += 1) await h.check({ input: { model: 'haiku', prompt: 'read docs' } }); assert.ok((performance.now() - tStart) / 100 < 5, 'warm tool.check must stay under 5 ms');
});
test('T6: fresh repo with spaced path and no .bndry/state dir allows dispatches and flushes ledger once created', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry ml ')), kv = new Map(), hs = new Map(); let clock = T0, failWrite = false;
  mod.register((ev, ...r) => (hs.get(ev) ?? hs.set(ev, []).get(ev)).push(r.at(-1)), { clock: () => clock });
  const $ = { session: { cwd: async () => ({ value: tmp }) }, env: { get: async () => ({ value: undefined }) }, store: { get: async (k) => ({ value: kv.get(k) }), set: async (k, v) => (kv.set(k, v), true) }, fs: { stat: async (p) => { try { const s = fs.statSync(p); return { value: { kind: s.isDirectory() ? 'dir' : 'file', realPath: fs.realpathSync(p) } }; } catch (e) { return e.code === 'ENOENT' ? { value: undefined } : { error: e.message }; } }, read: async (p) => { try { return { value: fs.readFileSync(p, 'utf8') }; } catch (e) { return e.code === 'ENOENT' ? { value: undefined } : { error: e.message }; } }, write: async (p, text) => (failWrite ? { deny: 'EACCES' } : (fs.writeFileSync(p, text), { ok: true })) } };
  const check = (input) => hs.get('tool.check')[0]($, { tool: 'Agent', cwd: tmp, input }, async () => ({ decision: 'allow' })), call = (input) => hs.get('tool.call')[0]($, { tool: 'Agent', cwd: tmp, input }, async () => ({ isError: false, result: 'ok' }));
  try {
    assert.equal(fs.existsSync(path.join(tmp, '.bndry')), false); assert.equal((await check({ model: 'haiku', prompt: 'TASK: fresh-1\ntry 1' })).decision, 'allow'); assert.equal((await call({ model: 'haiku', prompt: 'TASK: fresh-1\ntry 1' })).result, 'ok');
    clock += 1000; fs.mkdirSync(path.join(tmp, '.bndry', 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.bndry', 'state', 'task-ladder.jsonl'), JSON.stringify(mod.buildFailureRecord({ task: 'fresh-1', model: 'haiku', source: 'gate', reason: 'fail', evidence: 'e.md' }, new Date(clock)).row) + '\n');
    assert.equal((await check({ model: 'sonnet', prompt: 'TASK: fresh-1\nretry' })).decision, 'allow'); assert.equal((await call({ model: 'sonnet', prompt: 'TASK: fresh-1\nretry' })).result, 'ok');
    assert.equal(fs.readFileSync(path.join(tmp, '.bndry', 'state', 'dispatch-ledger.jsonl'), 'utf8').trim().split(/\r?\n/).length, 2);
    failWrite = true; assert.ok(Boolean((await call({ model: 'haiku', prompt: 'blocked write' })).deny));
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
});
