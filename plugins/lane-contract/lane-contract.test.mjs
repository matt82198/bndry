import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { CAPABILITIES, LANE_CONTRACT_HINT, evaluateDispatch, hasWriteAssignment, isBuildDispatch, parseAgentReadOnly, parseConfig, register } from './hooks/register.js';

const CORE = { plugin: 'engine', tier: 'core' }, MIN = '.bndry/LANE-CONTRACT-MIN.md', okNext = async () => ({ decision: 'allow', via: 'downstream' });
function wirePlugin(options = {}) {
  const handlers = [];
  register((ev, a, b) => handlers.push({ ev, match: typeof a === 'function' ? {} : a, fn: typeof a === 'function' ? a : b }), options);
  return { describe: (t) => handlers.find((h) => h.ev === 'tool.describe' && h.match.tool === t)?.fn, check: () => handlers.find((h) => h.ev === 'tool.check')?.fn };
}
function makeHost({ cwd = '/repo', files = {}, dirs = ['/repo'], symlinks = {}, env = {}, readErrs = {} } = {}) {
  const dirSet = new Set(dirs), norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return {
    session: { cwd: async () => ({ value: cwd }) }, env: { get: async (k) => ({ value: env[k] }) },
    fs: {
      stat: async (p) => { const k = norm(p); return Object.hasOwn(symlinks, k) ? { value: { kind: symlinks[k].kind || 'dir', realPath: symlinks[k].realPath } } : Object.hasOwn(files, k) ? { value: { kind: 'file', realPath: k } } : dirSet.has(k) ? { value: { kind: 'dir', realPath: k } } : { value: undefined }; },
      read: async (p) => { const k = norm(p); return Object.hasOwn(readErrs, k) ? { error: readErrs[k] } : Object.hasOwn(files, k) ? { value: files[k] } : { value: undefined }; },
    },
  };
}

test('exports frozen CAPABILITIES and idempotent deferred tool.describe with opt-out', async () => {
  assert.ok(Object.isFrozen(CAPABILITIES) && CAPABILITIES.length > 0);
  const { describe } = wirePlugin();
  for (const tool of ['Agent', 'Task']) {
    const fn = describe(tool), first = await fn({}, { tool, provider: CORE }, async () => ({ description: 'Base', isDeferred: false }));
    assert.equal(first.isDeferred, true);
    assert.ok(first.description.includes(LANE_CONTRACT_HINT) && LANE_CONTRACT_HINT.length > 20);
    assert.equal((await fn({}, { tool, provider: CORE }, async () => first)).description, first.description);
    assert.deepEqual(await fn({}, { tool, provider: { plugin: 'other', tier: 'user' } }, async () => ({ description: 'User', isDeferred: false })), { description: 'User', isDeferred: false });
  }
  assert.equal(wirePlugin({ describeTools: false }).describe('Agent'), undefined);
});
test('T1: fast-tier pointer-brief byte cap (>1200 UTF-8 B) and progress path gate', async () => {
  const check = wirePlugin().check(), host = makeHost(), head = `Read ${MIN}.\n`;
  const at1200 = head + 'a'.repeat(1200 - Buffer.byteLength(head)), over1201 = head + 'a'.repeat(1201 - Buffer.byteLength(head)), utf8Over = head + 'é'.repeat(600);
  assert.ok(utf8Over.length <= 1200 && Buffer.byteLength(utf8Over, 'utf8') > 1200);
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'haiku', prompt: at1200 } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'haiku', prompt: over1201 } }, okNext)).decision, 'deny');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'claude-haiku-4-5', prompt: utf8Over } }, okNext)).decision, 'deny');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'haiku', prompt: `${head}Brief: .bndry/briefs/t1.md\n` } }, okNext)).decision, 'deny');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'haiku', prompt: `${over1201}\nBrief: .bndry/briefs/t1.md\nProgress: .bndry/progress/t1.md` } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { model: 'sonnet', prompt: over1201 } }, okNext)).decision, 'allow');
});
test('T2 & T3: contract citation, missing tools: write-capable, fork/read-only exemptions, and read-only write guard', async () => {
  const host = makeHost({ dirs: ['/repo', '/repo/.claude', '/repo/.claude/agents'], files: { '/repo/.claude/agents/ro.md': '---\ntools: [Read, Grep]\n---', '/repo/.claude/agents/writer.md': '---\ntools: [Read, Edit]\n---', '/repo/.claude/agents/notools.md': '---\nname: notools\n---' } });
  const check = wirePlugin().check();
  assert.equal(parseAgentReadOnly('---\ntools: [Read, Grep]\n---'), true);
  assert.equal(parseAgentReadOnly('---\nname: no-tools\n---'), false);
  for (const sub of [undefined, 'general-purpose', 'writer', 'notools', 'unknown-agent']) assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: sub, prompt: 'Inspect files' } }, okNext)).decision, 'deny', `deny: ${sub}`);
  assert.equal((await check(host, { tool: 'Task', cwd: '/repo', args: { subagent_type: 'notools', prompt: 'Read ./.bndry\\LANE-CONTRACT-MIN.md first.' } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: 'fork', model: 'haiku', prompt: 'x'.repeat(1500) } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: 'ro', prompt: 'review commit abc and do not commit' } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: 'ro', prompt: 'Read diff and write your findings in your final reply' } }, okNext)).decision, 'allow');
  for (const bad of ['fix and commit', 'Review and commit the fix', 'Read diff and write your findings to REVIEW.md']) { assert.equal(hasWriteAssignment(bad), true); assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: 'ro', prompt: bad } }, okNext)).decision, 'deny', `ro deny: ${bad}`); }
});
test('T4: build PURPOSE pin required on own line and skipped on negated worktree prompts', async () => {
  const check = wirePlugin().check(), host = makeHost(), buildBase = `Read ${MIN}.\nRun git worktree add ../wt -b feat/x and push branch.`;
  assert.equal(isBuildDispatch(buildBase), true);
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: buildBase } }, okNext)).decision, 'deny');
  const near = await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: `${buildBase}\nNote: PURPOSE: this artifact exists to test; status: real` } }, okNext);
  assert.equal(near.decision, 'deny'); assert.match(near.reason, /own line/i);
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: `${buildBase}\nPURPOSE: this artifact exists to enforce lane contracts; status: real` } }, okNext)).decision, 'allow');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: `Read ${MIN}.\nRecon only: no worktree, no branch.` } }, okNext)).decision, 'allow');
});
test('T5: symlink link/../policy.json resolution before .., fail-closed errors, and <5ms warm latency', async () => {
  const host = makeHost({ dirs: ['/repo', '/repo/real-sub', '/repo/real-sub/dir', '/repo/.claude', '/repo/.claude/agents'], symlinks: { '/repo/link': { kind: 'dir', realPath: '/repo/real-sub/dir' } }, files: { '/repo/policy.json': JSON.stringify({ contractPath: MIN }), '/repo/real-sub/policy.json': JSON.stringify({ contractPath: '.bndry/CUSTOM.md', maxInlineBytes: 50 }), '/repo/.claude/agents/bad.md': '---\ntools: [Read]\n---' }, readErrs: { '/repo/.claude/agents/bad.md': 'EACCES' } });
  const check = wirePlugin({ configPath: 'link/../policy.json' }).check(), defCheck = wirePlugin().check();
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: `Read ${MIN}` } }, okNext)).decision, 'deny');
  assert.equal((await check(host, { tool: 'Agent', cwd: '/repo', args: { prompt: 'Read .bndry/CUSTOM.md' } }, okNext)).decision, 'allow');
  assert.equal(parseConfig('{bad').ok, false); assert.equal(parseConfig('\uFEFF{"maxInlineBytes":900}').ok, true);
  for (const [h, ev, nx] of [[host, null, okNext], [host, { tool: 'Agent', cwd: '/repo', args: { prompt: '   ' } }, okNext], [makeHost({ cwd: '' }), { tool: 'Agent', args: { prompt: `Read ${MIN}` } }, okNext], [makeHost({ files: { '/repo/.bndry/lane-contract.json': '{bad' } }), { tool: 'Agent', cwd: '/repo', args: { prompt: `Read ${MIN}` } }, okNext], [makeHost({ env: { BNDRY_LANE_CONTRACT_CONFIG: 'missing.json' } }), { tool: 'Agent', cwd: '/repo', args: { prompt: `Read ${MIN}` } }, okNext], [host, { tool: 'Agent', cwd: '/repo', args: { subagent_type: 'bad', prompt: 'Review' } }, okNext], [host, { tool: 'Agent', cwd: '/repo', args: { prompt: `Read ${MIN}` } }, async () => { throw new Error('boom'); }]]) assert.equal((await defCheck(h, ev, nx)).decision, 'deny');
  const cleanHost = makeHost(), warmEv = { tool: 'Agent', cwd: '/repo', args: { model: 'haiku', prompt: `Read ${MIN}\nBrief: .bndry/briefs/w.md\nProgress: .bndry/progress/w.md` } };
  for (let i = 0; i < 20; i += 1) await defCheck(cleanHost, warmEv, okNext);
  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) assert.equal((await defCheck(cleanHost, warmEv, okNext)).decision, 'allow');
  assert.ok((performance.now() - t0) / 200 < 5, 'expected warm latency < 5 ms');
  assert.equal(evaluateDispatch({ tool: 'Read', prompt: 'x', config: {} }).decision, 'allow');
});
test('T6: real-fs spaced path, built-in Explore/Plan, enabled flag, and <5ms real-fs latency', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry lc ')), check = wirePlugin().check();
  const realHost = { session: { cwd: async () => ({ value: dir }) }, env: { get: async () => ({ value: undefined }) }, fs: {
    stat: async (p) => { try { const s = fs.statSync(p); return { value: { kind: s.isDirectory() ? 'dir' : 'file', realPath: fs.realpathSync(p) } }; } catch (e) { return e.code === 'ENOENT' ? { value: undefined } : { error: e.message }; } },
    read: async (p) => { try { return { value: fs.readFileSync(p, 'utf8') }; } catch (e) { return e.code === 'ENOENT' ? { value: undefined } : { error: e.message }; } },
  } };
  try {
    const okEv = { tool: 'Agent', cwd: dir, args: { model: 'haiku', prompt: `Read ${MIN}. Summarize changes.` } }, cfg = path.join(dir, '.bndry', 'lane-contract.json');
    assert.equal((await check(realHost, okEv, okNext)).decision, 'allow');
    assert.equal((await check(realHost, { tool: 'Agent', cwd: dir, args: { model: 'haiku', prompt: `Read ${MIN}. ${'a'.repeat(1205)}` } }, okNext)).decision, 'deny');
    assert.equal((await check(realHost, { tool: 'Agent', cwd: dir, args: { subagent_type: 'Explore', prompt: 'In repo-wt-1, review commit abc and do not commit' } }, okNext)).decision, 'allow');
    assert.equal((await check(realHost, { tool: 'Agent', cwd: dir, args: { subagent_type: 'Explore', prompt: 'fix and commit' } }, okNext)).decision, 'deny');
    fs.mkdirSync(path.dirname(cfg), { recursive: true }); fs.writeFileSync(cfg, '{"enabled":"no"}');
    assert.equal((await check(realHost, okEv, okNext)).decision, 'deny');
    fs.writeFileSync(cfg, '{"enabled":false}');
    assert.equal((await check(realHost, { tool: 'Agent', cwd: dir, args: { prompt: 'Uncontracted when disabled' } }, okNext)).decision, 'allow');
    fs.rmSync(cfg); const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) assert.equal((await check(realHost, okEv, okNext)).decision, 'allow');
    assert.ok((performance.now() - t0) / 100 < 5, 'expected real-fs warm latency < 5 ms');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
});
