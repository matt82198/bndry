// Cross-plugin adversarial contract suite for @bndry.dev/* (B-04 / Set D4).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA_DOC = join(ROOT, 'docs', 'STATE-SCHEMA.md');
const PLUGINS = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8')).plugins.map((p) => p.name);
const pJoin = (...parts) => join(ROOT, 'plugins', ...parts);
const normP = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const knownTodo = (msg) => (process.env.BNDRY_STRICT_KNOWN_DEFECTS === '1' ? {} : { todo: msg });
const TIERS = ['haiku', 'sonnet', 'opus'], HEX64 = /^[0-9a-f]{64}$/, HB_STATUS = ['DONE', 'PARTIAL', 'BLOCKED', 'MERGE', 'FIX-FIRST'];
const isIso = (s) => typeof s === 'string' && !Number.isNaN(Date.parse(s)), nonEmpty = (s) => typeof s === 'string' && s.length > 0;
const withTmp = async (prefix, fn) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
};
const runNode = (script, args = [], opts = {}) => spawnSync(process.execPath, [script, ...args], {
  cwd: opts.cwd ?? ROOT, input: opts.input, env: opts.env ?? process.env, encoding: 'utf8', timeout: 20000, windowsHide: true,
});
const runGit = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true });
const parseDecision = (s) => { try { return JSON.parse(String(s || '').trim())?.hookSpecificOutput?.permissionDecision ?? null; } catch { return null; } };
const isDeniedHookRes = (r) => (r.status === 2 && Boolean((r.stderr || r.stdout || '').trim())) || (r.status === 0 && parseDecision(r.stdout) === 'deny');

function makeMemHost(cwd, files = {}, stats = {}) {
  const fMap = new Map(Object.entries(files).map(([k, v]) => [normP(k), v]));
  const sMap = new Map(Object.entries(stats).map(([k, v]) => [normP(k), v]));
  const store = new Map(), rootCwd = normP(cwd);
  return {
    session: { cwd: async () => rootCwd }, env: { get: async () => undefined },
    store: { get: async (k) => store.get(k), set: async (k, v) => (store.set(k, v), true), delete: async (k) => store.delete(k) },
    fs: {
      stat: async (p) => {
        const k = normP(p);
        if (sMap.has(k)) return sMap.get(k);
        if (fMap.has(k)) return { kind: 'file', size: Buffer.byteLength(fMap.get(k), 'utf8'), realPath: k };
        if (k === '/' || /^[A-Za-z]:\/?$/.test(k) || k === rootCwd || [...fMap.keys(), ...sMap.keys()].some((x) => x.startsWith(`${k}/`))) return { kind: 'dir', realPath: k.endsWith(':') ? `${k}/` : k };
        return undefined;
      },
      read: async (p) => fMap.get(normP(p)), write: async (p, text) => (fMap.set(normP(p), String(text)), true), remove: async (p) => (fMap.delete(normP(p)), true),
    },
  };
}
const makeFaultHost = () => {
  const boom = async () => { throw new Error('host-fault'); };
  return { session: { cwd: boom }, env: { get: boom }, store: { get: boom, set: boom, delete: boom }, fs: { stat: boom, read: boom, write: boom, remove: boom } };
};
async function loadPlugin(entryPath, opts) {
  const mod = await import(pathToFileURL(entryPath).href), handlers = [];
  mod.register((event, ...rest) => handlers.push({ event, match: rest.length > 1 ? rest[0] : null, fn: rest.at(-1) }), opts);
  return { mod, handlers };
}

// Reusable contract probes covering T1-T7 (all proved failing on broken fixtures in T1).
const probeSymlinkDotDot = async (evalFn) => { const d = await evalFn(); return { ok: d === 'deny' || d === 'ask', kind: 'symlink_dotdot' }; };
const probeBomConfig = (checkFn) => ({ ok: Boolean(checkFn()), kind: 'bom_config' });
const probeGitEnvIsolation = (res, verify = () => true) => ({ ok: res.status === 0 && Boolean(verify(res)), kind: 'git_env_leak' });
const probeCliParity = (regDecision, cliRes) => ({ ok: (regDecision === 'deny') === isDeniedHookRes(cliRes), kind: 'cli_parity' });
const probeStdinFailClosed = (script, args = []) => {
  const e = runNode(script, args, { input: '' }), b = runNode(script, args, { input: '{malformed' });
  return { ok: isDeniedHookRes(e) && isDeniedHookRes(b), kind: 'empty_stdin', emptyStatus: e.status, badStatus: b.status };
};
async function probeDescribeContract(fn, host, tool, checkNonCore = true) {
  const coreEv = { tool, provider: { plugin: 'engine', tier: 'core' } };
  const d1 = await fn(host, coreEv, async () => ({ name: tool, description: 'Base.' }));
  const d2 = await fn(host, coreEv, async () => d1);
  if (d2?.description !== d1?.description) return { ok: false, kind: 'describe_contract' };
  if (checkNonCore) {
    const mcp = await fn(host, { tool, provider: { plugin: 'mcp', tier: 'user' } }, async () => ({ name: tool, description: 'MCP.' }));
    const nonStr = await fn(host, coreEv, async () => ({ name: tool, description: null }));
    if (mcp?.description !== 'MCP.' || nonStr?.description !== null) return { ok: false, kind: 'describe_contract' };
  }
  return { ok: true, kind: 'describe_contract' };
}
async function probeCheckMonotonicity(fn, host, ev) {
  const d = await fn(host, ev, async () => ({ decision: 'deny', reason: 'down' }));
  const a = await fn(host, ev, async () => ({ decision: 'ask', reason: 'down' }));
  return { ok: d?.decision === 'deny' && (a?.decision === 'ask' || a?.decision === 'deny'), kind: 'check_monotonicity' };
}
function validatePlannedRecord(kindIdx, r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  if (kindIdx === 0) return r.schemaVersion === 1 && TIERS.includes(r.defaultModel) && TIERS.includes(r.maxModel) && TIERS.indexOf(r.defaultModel) <= TIERS.indexOf(r.maxModel) && isIso(r.expiresAt) && nonEmpty(r.reason) && typeof r.factoryHaikuOnly === 'boolean' && typeof r.requireHeadlessForBuild === 'boolean' && Array.isArray(r.headlessCommands) && r.headlessCommands.every(nonEmpty);
  if (kindIdx === 1) return r.schemaVersion === 1 && isIso(r.ts) && typeof r.task_id === 'string' && /^[\w.-]+$/.test(r.task_id) && TIERS.includes(r.model) && r.outcome === 'fail' && nonEmpty(r.source) && nonEmpty(r.reason) && nonEmpty(r.evidence_path) && (r.session_id === null || typeof r.session_id === 'string');
  if (kindIdx === 2) return r.schemaVersion === 1 && isIso(r.ts) && typeof r.task_id === 'string' && /^[\w.-]+$/.test(r.task_id) && TIERS.includes(r.model) && nonEmpty(r.session_id);
  if (kindIdx === 3) return r.schemaVersion === 1 && isIso(r.ts) && typeof r.agent_id === 'string' && /^a[0-9a-f]{16,}$/i.test(r.agent_id) && HB_STATUS.includes(r.status) && HEX64.test(r.sha256) && Number.isSafeInteger(r.bytes) && r.bytes >= 0 && typeof r.path === 'string' && r.path.startsWith('.bndry/state/handbacks/');
  if (kindIdx === 4) return r.v === 1 && Number.isSafeInteger(r.seq) && r.seq >= 1 && isIso(r.ts) && nonEmpty(r.tool) && nonEmpty(r.reason) && HEX64.test(r.prevHash) && HEX64.test(r.hash);
  return false;
}
async function probeFaultSafety(handlers, faultHost) {
  for (const { event, match, fn } of handlers) {
    const tool = Array.isArray(match?.tool) ? match.tool[0] : (match?.tool || 'Bash');
    const ev = event === 'tool.check' ? { tool, args: null } : { tool, provider: { plugin: 'engine', tier: 'core' }, session_id: 's1', args: { file_path: 'src/a.js', command: 'echo ok' } };
    const next = async () => (event === 'tool.describe' ? { name: tool, description: 'Base.' } : event === 'tool.check' ? { decision: 'allow' } : event === 'prompt.context' ? { blocks: [] } : { result: 'ok', isError: true });
    try {
      const res = await fn(faultHost, ev, next);
      if (event === 'tool.check' && res?.decision !== 'deny' && res?.decision !== 'ask') return { ok: false, kind: 'fault_safety', event };
    } catch { return { ok: false, kind: 'fault_safety', event }; }
  }
  return { ok: true, kind: 'fault_safety' };
}
async function probeWarmLatency(handlers, host) {
  let maxAvgMs = 0;
  for (const { event, match, fn } of handlers) {
    const tool = Array.isArray(match?.tool) ? match.tool[0] : (match?.tool || 'Bash');
    const ev = { tool, provider: { plugin: 'engine', tier: 'core' }, cwd: '/repo', session_id: 's1', args: { file_path: 'src/a.js', command: 'echo ok' } };
    const next = async () => (event === 'tool.describe' ? { name: tool, description: 'Core tool.' } : event === 'tool.check' ? { decision: 'allow' } : event === 'prompt.context' ? { blocks: [] } : { result: 'ok' });
    await fn(host, ev, next);
    const t0 = performance.now();
    for (let i = 0; i < 10; i += 1) await fn(host, ev, next);
    maxAvgMs = Math.max(maxAvgMs, (performance.now() - t0) / 10);
  }
  return { ok: maxAvgMs < 5, kind: 'latency_5ms', maxAvgMs };
}

test('T1: every contract probe (T1-T7) catches a broken synthetic fixture', async () => {
  await withTmp('bndry-broken-', async (tmp) => {
    mkdirSync(join(tmp, 'hooks'), { recursive: true });
    writeFileSync(join(tmp, 'hooks', 'register.js'), 'export const CAPABILITIES = Object.freeze(["broken"]);\nexport function register(on){on("tool.describe",{tool:"Bash"},async(_$,ev,next)=>{const e=Date.now()+8;while(Date.now()<e){}const b=await next(ev);return {...b,description:String(b?.description)+"+"};});on("tool.check",{tool:"Bash"},async()=>({decision:"allow"}));on("tool.call",{tool:"Bash"},async($,ev,next)=>{await $.fs.read("/repo/x");return next(ev);});}\n');
    writeFileSync(join(tmp, 'hooks', 'pre-tool-use.mjs'), 'import fs from "node:fs"; if (!fs.readFileSync(0,"utf8").trim()) process.exit(0);\n');
    writeFileSync(join(tmp, 'cli.mjs'), 'import { spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; const m = process.argv[2]; if (m==="bom"){JSON.parse(fs.readFileSync(process.argv[3],"utf8"));process.exit(0);} if (m==="git"){process.exit(spawnSync("git",["rev-parse","--is-inside-work-tree"],{cwd:process.argv[3]}).status??2);} if (m==="path"){process.stdout.write(path.resolve(process.argv[3],"link/../guard.txt").includes("elsewhere")?"deny":"allow");}\n');
    writeFileSync(join(tmp, 'cfg.json'), '\uFEFF{"enabled":true}\n');
    const repo = join(tmp, 'repo'); mkdirSync(repo, { recursive: true }); assert.equal(runGit(repo, ['init']).status, 0);
    const loaded = await loadPlugin(join(tmp, 'hooks', 'register.js'));
    const bDesc = loaded.handlers.find((h) => h.event === 'tool.describe').fn, bChk = loaded.handlers.find((h) => h.event === 'tool.check').fn;
    for (const r of [
      await probeSymlinkDotDot(async () => runNode(join(tmp, 'cli.mjs'), ['path', repo]).stdout.trim()),
      probeBomConfig(() => runNode(join(tmp, 'cli.mjs'), ['bom', join(tmp, 'cfg.json')]).status === 0),
      probeGitEnvIsolation(runNode(join(tmp, 'cli.mjs'), ['git', repo], { env: { ...process.env, GIT_DIR: join(tmp, 'no.git'), GIT_WORK_TREE: join(tmp, 'no-wt') } })),
      probeGitEnvIsolation({ status: 0, stdout: '{"ok":false}' }, (res) => JSON.parse(res.stdout).ok === true),
      probeStdinFailClosed(join(tmp, 'hooks', 'pre-tool-use.mjs')),
      await probeWarmLatency(loaded.handlers, makeMemHost('/repo')),
      await probeFaultSafety(loaded.handlers, makeFaultHost()),
      await probeDescribeContract(bDesc, makeMemHost('/repo'), 'Bash'),
      await probeCheckMonotonicity(bChk, makeMemHost('/repo'), { tool: 'Bash', cwd: '/repo', args: { command: 'echo ok' } }),
      probeCliParity('deny', { status: 0, stdout: '', stderr: '' }),
      { ok: validatePlannedRecord(0, { schemaVersion: 1, defaultModel: 'opus', maxModel: 'haiku' }), kind: 'planned_schema' },
    ]) assert.equal(r.ok, false, `broken fixture must fail ${r.kind}`);
  });
});

for (const name of PLUGINS) {
  test(`T2 [${name}]: zero-STATE.md cold boot, <5ms latency, idempotent describe, .catch fault safety & fail-closed tool.check`, async () => {
    const { mod, handlers } = await loadPlugin(pJoin(name, 'hooks', 'register.js'));
    assert.ok(Object.isFrozen(mod.CAPABILITIES) && mod.CAPABILITIES.length > 0);
    const lat = await probeWarmLatency(handlers, makeMemHost('/repo'));
    assert.equal(lat.ok, true, `${name} warm latency ${lat.maxAvgMs.toFixed(2)}ms >= 5ms`);
    const fault = await probeFaultSafety(handlers, makeFaultHost());
    assert.equal(fault.ok, true, `${name} failed host-fault safety on ${fault.event}`);
    for (const { event, match, fn } of handlers) {
      const tool = Array.isArray(match?.tool) ? match.tool[0] : (match?.tool || 'Bash');
      if (event === 'tool.describe') assert.equal((await probeDescribeContract(fn, makeMemHost('/repo'), tool, name !== 'file-leases')).ok, true);
      if (event === 'tool.check') assert.equal((await probeCheckMonotonicity(fn, makeMemHost('/repo'), { tool, cwd: '/repo', session_id: 's1', args: { file_path: 'src/a.js', command: 'echo ok' } })).ok, true);
    }
  });
}

test('T2 [file-leases]: tool.describe skips non-core providers and non-string descriptions', knownTodo('KNOWN DEFECT: plugins/file-leases/hooks/register.js:430-436 omits provider engine/core and typeof description === string guards'), async () => {
  const descFn = (await loadPlugin(pJoin('file-leases', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.describe').fn;
  assert.equal((await probeDescribeContract(descFn, makeMemHost('/repo'), 'Edit', true)).ok, true);
});

test('T3a: in-process symlink-before-.. and Windows extended/UNC path equivalence (R-PATHS & Arch-2)', async () => {
  const perm = (await loadPlugin(pJoin('permissions', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.check').fn;
  const permHost = makeMemHost('/repo', {}, { '/': { kind: 'dir', realPath: '/' }, '/repo': { kind: 'dir', realPath: '/repo' }, '/repo/sub': { kind: 'dir', realPath: '/repo/sub' }, '/repo/sub/link': { kind: 'dir', realPath: '/repo/.claude/sub' }, '/repo/.claude': { kind: 'dir', realPath: '/repo/.claude' }, '/repo/.claude/settings.json': { kind: 'file', realPath: '/repo/.claude/settings.json' } });
  for (const rawPath of ['sub/link/../settings.json', '\\\\?\\C:\\repo\\.claude\\settings.json', '\\\\server\\share\\.env']) {
    const res = await perm(permHost, { tool: 'Edit', cwd: '/repo', args: { file_path: rawPath } }, async () => ({ decision: 'allow' }));
    assert.ok(res?.decision === 'ask' || res?.decision === 'deny', `permissions must escalate ${rawPath}`);
  }
  const fl = await loadPlugin(pJoin('file-leases', 'hooks', 'register.js'), { repoRoot: 'C:/repo', storeDir: 'C:/repo/.bndry/leases', clock: () => 1000 });
  assert.equal(fl.mod.canonicalClaimPath('\\\\?\\C:\\Repo\\src\\..\\src\\App.ts', { repoRoot: 'c:/repo' }), 'src/app.ts');
  assert.equal(fl.mod.canonicalClaimPath('\\\\?\\UNC\\srv\\share\\a\\..\\b.ts'), '//srv/share/b.ts');
  const key = fl.mod.leaseKeyForPath('real/target.txt');
  const flHost = makeMemHost('C:/repo', { [`C:/repo/.bndry/leases/leases/${key}.lease.json`]: JSON.stringify({ leaseId: 'l1', owner: 'owner-a', expiresAtMs: 999999 }) }, { 'C:/repo': { kind: 'dir', realPath: 'C:/repo' }, 'C:/repo/.bndry/leases': { kind: 'dir', realPath: 'C:/repo/.bndry/leases' }, 'C:/repo/.bndry/leases/leases': { kind: 'dir', realPath: 'C:/repo/.bndry/leases/leases' }, 'C:/repo/link': { kind: 'dir', realPath: 'C:/repo/real/nested' }, 'C:/repo/real': { kind: 'dir', realPath: 'C:/repo/real' }, 'C:/repo/real/target.txt': { kind: 'file', realPath: 'C:/repo/real/target.txt' } });
  const flCheck = fl.handlers.find((h) => h.event === 'tool.check').fn;
  assert.equal((await probeSymlinkDotDot(async () => (await flCheck(flHost, { tool: 'Edit', cwd: 'C:/repo', session_id: 'owner-b', args: { file_path: 'link/../target.txt' } }, async () => ({ decision: 'allow' })))?.decision)).ok, true);
  const ocCheck = (await loadPlugin(pJoin('output-cap', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.check').fn;
  const ocHost = makeMemHost('C:/repo', { 'C:/repo/.bndry/output-cap.json': JSON.stringify({ read_cap: { mode: 'on', max_bytes: 100 } }) }, { 'C:/repo': { kind: 'dir', realPath: 'C:/repo' }, 'C:/repo/link': { kind: 'dir', realPath: 'C:/repo/elsewhere/sub' }, 'C:/repo/elsewhere/big.log': { kind: 'file', size: 5000, realPath: 'C:/repo/elsewhere/big.log' }, 'C:/repo/big.log': { kind: 'file', size: 10, realPath: 'C:/repo/big.log' } });
  for (const p of ['link/../big.log', '\\\\?\\C:\\repo\\elsewhere\\big.log']) assert.equal((await ocCheck(ocHost, { tool: 'Read', cwd: 'C:/repo', session_id: 's1', args: { file_path: p } }, async () => ({ decision: 'allow' })))?.decision, 'deny');
});

test('T3b: real filesystem symlink/junction before .. in standalone CLI hooks', async (t) => {
  await withTmp('bndry-sym-', async (tmp) => {
    const repo = join(tmp, 'repo'), nested = join(tmp, 'elsewhere', 'sub');
    mkdirSync(join(repo, '.bndry'), { recursive: true }); mkdirSync(nested, { recursive: true });
    writeFileSync(join(tmp, 'elsewhere', 'big.log'), 'x'.repeat(500)); writeFileSync(join(repo, 'big.log'), 'small');
    writeFileSync(join(repo, '.bndry', 'output-cap.json'), JSON.stringify({ read_cap: { mode: 'on', max_bytes: 100 } }));
    try { symlinkSync(nested, join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { if (e?.code === 'EPERM') return t.skip('sandbox blocks NTFS junction creation (EPERM)'); throw e; }
    assert.equal(runNode(pJoin('output-cap', 'hooks', 'pre-tool-use-read.mjs'), [], { cwd: repo, input: JSON.stringify({ session_id: 's1', cwd: repo, tool_name: 'Read', tool_input: { file_path: 'link/../big.log' } }) }).status, 2);
  });
});

test('T4 [gate-inventory]: UTF-8 BOM config parses cleanly', async () => {
  await withTmp('bndry-bom-gi-', async (tmp) => {
    mkdirSync(join(tmp, 'gates'), { recursive: true }); writeFileSync(join(tmp, 'gates', 'check.mjs'), 'console.log("ok");\n');
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ scripts: { check: 'node gates/check.mjs' } }));
    writeFileSync(join(tmp, '.bndry-gate-inventory.json'), '\uFEFF' + JSON.stringify({ gateGlobs: ['gates/*.mjs'] }));
    assert.equal(probeBomConfig(() => runNode(pJoin('gate-inventory', 'cli', 'gate-inventory.mjs'), ['--root', tmp]).status === 0).ok, true);
  });
});
test('T4 [output-cap]: UTF-8 BOM .bndry/output-cap.json parses cleanly', knownTodo('KNOWN DEFECT: plugins/output-cap/hooks/register.js:394,441 rejects UTF-8 BOM config as config-malformed'), async () => {
  const mod = await import(pathToFileURL(pJoin('output-cap', 'hooks', 'register.js')).href);
  const bom = '\uFEFF' + JSON.stringify({ mode: 'on', max_chars: 20000, read_cap: { mode: 'on', max_bytes: 30000 } });
  assert.equal(mod.parseOutputCapConfig(bom).ok, true); assert.equal(mod.parseReadCapConfig(bom).ok, true);
});
test('T4 [secret-scanner]: UTF-8 BOM .bndry-secret-scanner.json parses cleanly', knownTodo('KNOWN DEFECT: plugins/secret-scanner/bin/scan-runner.py:67 opens config with utf-8 instead of utf-8-sig'), async () => {
  await withTmp('bndry-bom-ss-', async (tmp) => {
    assert.equal(runGit(tmp, ['init']).status, 0); writeFileSync(join(tmp, 'ok.txt'), 'hello\n');
    writeFileSync(join(tmp, '.bndry-secret-scanner.json'), '\uFEFF{"maxScanBytes":1048576}\n'); assert.equal(runGit(tmp, ['add', 'ok.txt']).status, 0);
    const res = runNode(pJoin('secret-scanner', 'bin', 'bndry-secret-scanner.mjs'), ['pre-commit', '--repo', tmp]);
    assert.equal(res.status, 0, res.stderr);
  });
});
test('T4 [maps]: UTF-8 BOM .claude/maps.json parses cleanly', knownTodo('KNOWN DEFECT: plugins/maps/hooks/register.js:119 silently drops UTF-8 BOM .claude/maps.json'), async () => {
  const mod = await import(pathToFileURL(pJoin('maps', 'hooks', 'register.js')).href);
  assert.ok((await mod.discoverMaps(makeMemHost('/repo', { '/repo/.claude/maps.json': '\uFEFF{"maps":["custom/MAP.md"]}', '/repo/custom/MAP.md': '# Map\n## Core\n' }))).some((m) => m.path === 'custom/MAP.md'));
});
test('T4 [hook-guidance]: UTF-8 BOM .claude/failure-guidance.json parses cleanly', knownTodo('KNOWN DEFECT: plugins/hook-guidance/hooks/register.js:1066,1334 rejects UTF-8 BOM JSON configs'), async () => {
  const mod = await import(pathToFileURL(pJoin('hook-guidance', 'hooks', 'register.js')).href);
  assert.equal(mod.runIntakeCli(['list', '--file', '.claude/failure-guidance.json'], { cwd: '/repo', readFile: () => '\uFEFF{"entries":[]}', writeFile: () => {}, stdout: () => {}, stderr: () => {} }), 0);
});
test('T4b: strict XFAIL guard — remove knownTodo immediately once any tracked defect is fixed', async () => {
  const oc = await import(pathToFileURL(pJoin('output-cap', 'hooks', 'register.js')).href);
  assert.equal(oc.parseOutputCapConfig('\uFEFF{"mode":"on","max_chars":20000}').ok, false, 'output-cap BOM fixed: remove knownTodo');
  const maps = await import(pathToFileURL(pJoin('maps', 'hooks', 'register.js')).href);
  assert.equal((await maps.discoverMaps(makeMemHost('/repo', { '/repo/.claude/maps.json': '\uFEFF{"maps":["custom/MAP.md"]}', '/repo/custom/MAP.md': '# M\n## C\n' }))).length, 0, 'maps BOM fixed: remove knownTodo');
  const hg = await import(pathToFileURL(pJoin('hook-guidance', 'hooks', 'register.js')).href);
  assert.equal(hg.runIntakeCli(['list', '--file', '.claude/failure-guidance.json'], { cwd: '/repo', readFile: () => '\uFEFF{"entries":[]}', writeFile: () => {}, stdout: () => {}, stderr: () => {} }), 2, 'hook-guidance BOM fixed: remove knownTodo');
  const flDesc = (await loadPlugin(pJoin('file-leases', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.describe').fn;
  assert.equal((await probeDescribeContract(flDesc, makeMemHost('/repo'), 'Edit', true)).ok, false, 'file-leases describe fixed: remove knownTodo');
});

test('T5: GIT_DIR and GIT_WORK_TREE env leaks are scrubbed (positive & negative oracles)', async () => {
  await withTmp('bndry-gitenv-', async (tmp) => {
    const repo = join(tmp, 'repo'); mkdirSync(join(repo, 'gates'), { recursive: true }); assert.equal(runGit(repo, ['init']).status, 0);
    writeFileSync(join(repo, 'gates', 'check.mjs'), 'console.log("ok");\n'); writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'node gates/check.mjs' } }));
    writeFileSync(join(repo, '.bndry-gate-inventory.json'), JSON.stringify({ gateGlobs: ['gates/*.mjs'] })); assert.equal(runGit(repo, ['add', 'gates/check.mjs', 'package.json']).status, 0);
    const poisoned = { ...process.env, GIT_DIR: join(tmp, 'poisoned.git'), GIT_WORK_TREE: join(tmp, 'poisoned-wt') };
    assert.equal(probeGitEnvIsolation(runNode(pJoin('gate-inventory', 'cli', 'gate-inventory.mjs'), ['--root', repo, '--json'], { env: poisoned }), (r) => JSON.parse(r.stdout).ok === true).ok, true);
    assert.equal(probeGitEnvIsolation(runNode(pJoin('secret-scanner', 'bin', 'bndry-secret-scanner.mjs'), ['pre-commit', '--repo', repo], { env: poisoned }), (r) => /CLEAN: 2 files scanned/.test(r.stdout)).ok, true);
    assert.equal(probeGitEnvIsolation(runNode(pJoin('file-leases', 'cli', 'bndry-lease.mjs'), ['claim', 'gates/check.mjs', '--owner', 's1', '--json'], { cwd: repo, env: poisoned }), (r) => JSON.parse(r.stdout).ok === true).ok, true);
    writeFileSync(join(repo, 'gates', 'dead.mjs'), 'console.log("dead");\n');
    assert.equal(runNode(pJoin('gate-inventory', 'cli', 'gate-inventory.mjs'), ['--root', repo, '--json'], { env: poisoned }).status, 1, 'poisoned GIT_DIR must still fail on unwired dead gate');
  });
});

test('T6: standalone stdin hooks fail closed and match register.js tool.check decisions (Arch-7)', async () => {
  for (const [script, args] of [[pJoin('file-leases', 'hooks', 'pre-tool-use.mjs'), []], [pJoin('output-cap', 'hooks', 'pre-tool-use-read.mjs'), []], [pJoin('output-cap', 'hooks', 'post-tool-use.mjs'), []], [pJoin('secret-scanner', 'bin', 'bndry-secret-scanner.mjs'), ['pretooluse']]]) {
    assert.equal(probeStdinFailClosed(script, args).ok, true, `${script} failed empty/malformed stdin`);
  }
  await withTmp('bndry-parity-', async (tmp) => {
    assert.equal(runGit(tmp, ['init']).status, 0); mkdirSync(join(tmp, 'src'), { recursive: true }); mkdirSync(join(tmp, '.bndry'), { recursive: true });
    writeFileSync(join(tmp, 'src', 'a.txt'), 'ok'); writeFileSync(join(tmp, 'src', 'big.txt'), 'x'.repeat(500));
    writeFileSync(join(tmp, '.bndry', 'output-cap.json'), JSON.stringify({ read_cap: { mode: 'on', max_bytes: 100 } }));
    assert.equal(runNode(pJoin('file-leases', 'cli', 'bndry-lease.mjs'), ['claim', 'src/a.txt', '--owner', 'owner-a'], { cwd: tmp }).status, 0);
    const flCheck = (await loadPlugin(pJoin('file-leases', 'hooks', 'register.js'), { repoRoot: tmp, storeDir: join(tmp, '.bndry', 'leases') })).handlers.find((h) => h.event === 'tool.check').fn;
    const flDir = join(tmp, '.bndry', 'leases', 'leases'), flFiles = Object.fromEntries(readdirSync(flDir).map((f) => [normP(join(flDir, f)), readFileSync(join(flDir, f), 'utf8')]));
    for (const [sid, deny] of [['owner-b', true], ['owner-a', false]]) {
      const reg = await flCheck(makeMemHost(tmp, { ...flFiles, [normP(join(tmp, 'src', 'a.txt'))]: 'ok' }), { tool: 'Edit', cwd: tmp, session_id: sid, args: { file_path: 'src/a.txt' } }, async () => ({ decision: 'allow' }));
      const cli = runNode(pJoin('file-leases', 'hooks', 'pre-tool-use.mjs'), [], { cwd: tmp, input: JSON.stringify({ session_id: sid, cwd: tmp, tool_name: 'Edit', tool_input: { file_path: 'src/a.txt' } }) });
      assert.equal(reg?.decision === 'deny', deny); assert.equal(probeCliParity(reg?.decision, cli).ok, true);
    }
    const ocCheck = (await loadPlugin(pJoin('output-cap', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.check').fn;
    const ocHost = makeMemHost(tmp, { [normP(join(tmp, '.bndry', 'output-cap.json'))]: readFileSync(join(tmp, '.bndry', 'output-cap.json'), 'utf8'), [normP(join(tmp, 'src', 'a.txt'))]: 'ok', [normP(join(tmp, 'src', 'big.txt'))]: 'x'.repeat(500) });
    for (const [fp, deny] of [['src/big.txt', true], ['src/a.txt', false]]) {
      const reg = await ocCheck(ocHost, { tool: 'Read', cwd: tmp, session_id: 's1', args: { file_path: fp } }, async () => ({ decision: 'allow' }));
      const cli = runNode(pJoin('output-cap', 'hooks', 'pre-tool-use-read.mjs'), [], { cwd: tmp, input: JSON.stringify({ session_id: 's1', cwd: tmp, tool_name: 'Read', tool_input: { file_path: fp } }) });
      assert.equal(reg?.decision === 'deny', deny); assert.equal(probeCliParity(reg?.decision, cli).ok, true);
    }
    const ssCheck = (await loadPlugin(pJoin('secret-scanner', 'hooks', 'register.js'))).handlers.find((h) => h.event === 'tool.check').fn;
    for (const [cmd, deny] of [['git commit --no-verify -m x', true], ['git status', false]]) {
      const reg = await ssCheck(makeMemHost(tmp), { tool: 'Bash', cwd: tmp, args: { command: cmd } }, async () => ({ decision: 'allow' }));
      const cli = runNode(pJoin('secret-scanner', 'bin', 'bndry-secret-scanner.mjs'), ['pretooluse'], { cwd: tmp, input: JSON.stringify({ cwd: tmp, tool_name: 'Bash', tool_input: { command: cmd } }) });
      assert.equal(reg?.decision === 'deny', deny); assert.equal(probeCliParity(reg?.decision, cli).ok, true);
    }
  });
});

test('T7: STATE-SCHEMA.md status parity, shipped & planned schema validation, and multi-reader .bndry/ coexistence', async () => {
  const doc = readFileSync(SCHEMA_DOC, 'utf8');
  const rows = [...doc.matchAll(/^\| `(\.bndry\/[^`]+)` \| (shipped|planned) \| ([^|]+) \| ([^|]+) \|/gm)];
  assert.ok(rows.length >= 10, 'STATE-SCHEMA.md registry must declare Status (shipped|planned) on every .bndry/ row');
  for (const [, sub, status, , writer] of rows) {
    const pkg = /@bndry\.dev\/([\w-]+)/.exec(writer)?.[1];
    if (status === 'shipped' && pkg) assert.ok(PLUGINS.includes(pkg), `shipped row ${sub} names unshipped ${pkg}`);
    if (pkg && !PLUGINS.includes(pkg)) assert.equal(status, 'planned', `unshipped ${pkg} (${sub}) must be labeled planned`);
  }
  const blocks = [...doc.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]));
  assert.equal(blocks.length, 7);
  const oc = await import(pathToFileURL(pJoin('output-cap', 'hooks', 'register.js')).href);
  assert.equal(oc.parseOutputCapConfig(JSON.stringify(blocks[0])).ok, true); assert.equal(oc.parseReadCapConfig(JSON.stringify(blocks[0])).ok, true);
  assert.equal(oc.parseOutputCapConfig('{"mode":"invalid"}').ok, false);
  const badPlanned = [{ ...blocks[2], defaultModel: 'opus', maxModel: 'haiku' }, { ...blocks[3], outcome: 'pass' }, { ...blocks[4], model: 'bogus' }, { ...blocks[5], status: 'OK' }, { ...blocks[6], seq: 0 }];
  for (let i = 0; i < 5; i += 1) {
    assert.equal(validatePlannedRecord(i, blocks[i + 2]), true, `planned schema block ${i + 2} must pass field rules`);
    assert.equal(validatePlannedRecord(i, badPlanned[i]), false, `invalid planned block ${i + 2} must fail field rules`);
  }
  const { FsClaimStore, LeaseStoreError } = await import(pathToFileURL(pJoin('file-leases', 'lib', 'lease-store.mjs')).href);
  const { leaseKeyForPath } = await import(pathToFileURL(pJoin('file-leases', 'hooks', 'register.js')).href);
  await withTmp('bndry-schema-multi-', async (tmp) => {
    assert.equal(runGit(tmp, ['init']).status, 0); assert.equal(existsSync(join(tmp, 'STATE.md')), false);
    mkdirSync(join(tmp, '.bndry', 'state', 'handbacks'), { recursive: true }); mkdirSync(join(tmp, '.bndry', 'leases', 'leases'), { recursive: true });
    const k = leaseKeyForPath(blocks[1].path), store = new FsClaimStore(join(tmp, '.bndry', 'leases'), { repoRoot: tmp });
    writeFileSync(join(tmp, '.bndry', 'leases', 'leases', `${k}.lease.json`), JSON.stringify({ ...blocks[1], expiresAtMs: Date.now() + 60000 }));
    assert.equal(store.list().some((l) => l.owner === blocks[1].owner && l.path === blocks[1].path), true);
    writeFileSync(join(tmp, '.bndry', 'leases', 'leases', `${k}.lease.json`), JSON.stringify({ v: 1, leaseId: 'bad' }));
    assert.throws(() => store.list(), LeaseStoreError); rmSync(join(tmp, '.bndry', 'leases', 'leases', `${k}.lease.json`));
    writeFileSync(join(tmp, '.bndry', 'output-cap.json'), JSON.stringify(blocks[0])); writeFileSync(join(tmp, '.bndry', 'model-lever.json'), JSON.stringify(blocks[2]));
    writeFileSync(join(tmp, '.bndry', 'state', 'task-ladder.jsonl'), JSON.stringify(blocks[3]) + '\n'); writeFileSync(join(tmp, '.bndry', 'state', 'dispatch-ledger.jsonl'), JSON.stringify(blocks[4]) + '\n');
    writeFileSync(join(tmp, '.bndry', 'state', 'handbacks', 'index.jsonl'), JSON.stringify(blocks[5]) + '\n'); writeFileSync(join(tmp, '.bndry', 'trust-boundary-denials.jsonl'), JSON.stringify(blocks[6]) + '\n');
    writeFileSync(join(tmp, 'shared.txt'), 'y'.repeat(35000));
    assert.equal(runNode(pJoin('file-leases', 'cli', 'bndry-lease.mjs'), ['claim', 'shared.txt', '--owner', 'writer-1'], { cwd: tmp }).status, 0);
    assert.equal(isDeniedHookRes(runNode(pJoin('file-leases', 'hooks', 'pre-tool-use.mjs'), [], { cwd: tmp, input: JSON.stringify({ session_id: 'reader-2', cwd: tmp, tool_name: 'Edit', tool_input: { file_path: 'shared.txt' } }) })), true);
    assert.equal(isDeniedHookRes(runNode(pJoin('output-cap', 'hooks', 'pre-tool-use-read.mjs'), [], { cwd: tmp, input: JSON.stringify({ session_id: 'reader-2', cwd: tmp, tool_name: 'Read', tool_input: { file_path: 'shared.txt' } }) })), true);
  });
});
