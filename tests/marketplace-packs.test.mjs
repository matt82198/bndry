import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const readJson = (...parts) => JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'));
const readText = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

const marketplace = readJson('.claude-plugin', 'marketplace.json');
const onDisk = readdirSync(join(ROOT, 'plugins'), { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .sort();
const listed = marketplace.plugins.map(entry => entry.name).sort();

test('every plugin directory is published in the marketplace, and nothing else is', () => {
  assert.deepEqual(listed, onDisk);
});

test('marketplace entries resolve to plugin directories whose manifests agree', () => {
  assert.equal(marketplace.name, 'bndry');
  for (const entry of marketplace.plugins) {
    assert.equal(entry.source, `./plugins/${entry.name}`);
    const dir = join('plugins', entry.name);
    assert.ok(existsSync(join(ROOT, dir, 'hooks', 'register.js')), `${entry.name}: register.js`);
    assert.ok(existsSync(join(ROOT, dir, 'LICENSE')), `${entry.name}: LICENSE ships with the plugin`);

    const manifest = readJson(dir, '.claude-plugin', 'plugin.json');
    const pack = readJson(dir, 'package.json');
    assert.equal(manifest.name, entry.name);
    assert.equal(pack.name, `@bndry.dev/${entry.name}`);
    assert.equal(pack.version, manifest.version, `${entry.name}: package.json and plugin.json versions`);
    assert.equal(manifest.license, 'MIT');
    assert.equal(pack.license, 'MIT');
    assert.deepEqual(manifest.network, { hosts: [] }, `${entry.name}: network.hosts must stay empty`);
    assert.ok(!pack.dependencies || Object.keys(pack.dependencies).length === 0, `${entry.name}: zero runtime dependencies`);
    assert.ok(entry.description.length > 40, `${entry.name}: marketplace description`);
    assert.equal(readText(dir, 'LICENSE'), readText('LICENSE'), `${entry.name}: LICENSE matches the root license`);
    assert.equal(pack.publishConfig.access, 'public');
    assert.equal(pack.repository.directory, `plugins/${entry.name}`);
  }
});

test('the hook-guidance listing no longer advertises routing or review behavior it dropped', () => {
  const entry = marketplace.plugins.find(p => p.name === 'hook-guidance');
  assert.doesNotMatch(entry.description, /worker routing|pull request review|PR review/i);
  const review = marketplace.plugins.find(p => p.name === 'review-workflow');
  assert.match(review.description, /review/i);
});

test('every install command in the docs names a plugin that the marketplace publishes', () => {
  const docs = ['README.md', ...onDisk.map(name => join('plugins', name, 'README.md'))];
  const pattern = /claude plugin (?:install|update) ([\w-]+)@([\w-]+)/g;
  let seen = 0;
  for (const doc of docs) {
    for (const [, plugin, market] of readText(doc).matchAll(pattern)) {
      seen += 1;
      assert.equal(market, marketplace.name, `${doc}: ${plugin}@${market}`);
      assert.ok(listed.includes(plugin), `${doc}: ${plugin} is not in marketplace.json`);
    }
  }
  assert.ok(seen >= onDisk.length, 'each plugin documents its install command');
});

test('every npm package named in the docs is a package this repo builds, all under @bndry.dev', () => {
  const built = new Set(onDisk.map(name => readJson('plugins', name, 'package.json').name));
  assert.ok([...built].every(name => name.startsWith('@bndry.dev/')), 'every package is published under the @bndry.dev scope');
  const docs = ['README.md', 'CHANGELOG.md', 'docs/ARCHITECTURE.md', 'REVIEW.md', ...onDisk.map(name => join('plugins', name, 'README.md'))];
  for (const doc of docs) {
    const text = readText(doc);
    assert.ok(!text.includes('@matt82198/bndry-') && !text.includes('@bndry/'), `${doc} still uses an old package scope`);
    for (const [name] of text.matchAll(/@bndry\.dev\/[\w-]+/g)) {
      assert.ok(built.has(name), `${doc} names ${name}, which no plugin builds`);
    }
  }
});

for (const name of onDisk) {
  test(`${name}: register.js loads without dependencies and wires real hooks`, async () => {
    const mod = await import(pathToFileURL(join(ROOT, 'plugins', name, 'hooks', 'register.js')).href);
    assert.equal(typeof mod.register, 'function');
    assert.ok(Object.isFrozen(mod.CAPABILITIES) && mod.CAPABILITIES.length > 0, 'frozen, non-empty CAPABILITIES');

    const events = [];
    mod.register((event, ...rest) => events.push({ event, handler: rest.at(-1) }));
    assert.ok(events.length > 0, 'register() installs at least one handler');
    assert.ok(events.every(({ event, handler }) => typeof event === 'string' && typeof handler === 'function'));
    assert.ok(events.some(({ event }) => event === 'tool.describe'), 'every plugin steers through tool.describe');
    if (name === 'permissions') {
      assert.ok(events.some(({ event }) => event === 'tool.check'), 'permissions guards through tool.check');
      assert.ok(events.some(({ event }) => event === 'tool.call'), 'permissions remembers denials through tool.call');
    }
  });
}

test('pack-verify rejects optionalDependencies, peerDependencies, and bundledDependencies', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'bndry-verify-deps-'));
  try {
    cpSync(join(ROOT, '.claude-plugin'), join(tempRoot, '.claude-plugin'), { recursive: true });
    cpSync(join(ROOT, 'plugins'), join(tempRoot, 'plugins'), { recursive: true });
    mkdirSync(join(tempRoot, 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'scripts', 'pack-verify.mjs'), join(tempRoot, 'scripts', 'pack-verify.mjs'));
    cpSync(join(ROOT, 'LICENSE'), join(tempRoot, 'LICENSE'));

    const fakeDep = join(tempRoot, 'fake-dep');
    mkdirSync(fakeDep, { recursive: true });
    writeFileSync(join(fakeDep, 'package.json'), '{"name":"fake-dep","version":"1.0.0"}\n');
    const fakeDepSpec = `file:${fakeDep.replace(/\\/g, '/')}`;

    const pkgPath = join(tempRoot, 'plugins', 'hook-guidance', 'package.json');
    const basePkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

    const cases = [
      ['optionalDependencies', { 'fake-dep': fakeDepSpec }],
      ['peerDependencies', { 'fake-dep': '1.0.0' }],
      ['bundledDependencies', ['fake-dep']],
      ['bundleDependencies', ['fake-dep']],
    ];

    for (const [field, value] of cases) {
      writeFileSync(pkgPath, JSON.stringify({ ...basePkg, [field]: value }, null, 2) + '\n');
      const outDir = join(tempRoot, `out-${field}`);
      const res = spawnSync(process.execPath, [join(tempRoot, 'scripts', 'pack-verify.mjs'), '--out-dir', outDir], {
        cwd: tempRoot,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `expected pack-verify to reject ${field}, stdout:\n${res.stdout}`);
      assert.ok(
        res.stderr.includes(`FAIL ${basePkg.name}: ${field} are not allowed`),
        `expected stderr to reject ${field}, got:\n${res.stderr}`,
      );
      assert.equal(existsSync(join(outDir, 'manifest.json')), false, `${field}: manifest.json must not be written`);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('pack-verify packs and verifies every marketplace plugin including multi-file and .test.mjs packages', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'bndry-verify-all-'));
  try {
    const res = spawnSync(process.execPath, [join(ROOT, 'scripts', 'pack-verify.mjs'), '--out-dir', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `pack-verify must pass for all listed plugins:\n${res.stdout}\n${res.stderr}`);
    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
    const expectedNames = listed.map(name => readJson('plugins', name, 'package.json').name).sort();
    assert.deepEqual(manifest.map(entry => entry.name).sort(), expectedNames);
    const sumsText = readFileSync(join(outDir, 'SHA256SUMS.txt'), 'utf8');
    for (const entry of manifest) {
      const dirName = entry.name.split('/').pop();
      const pkg = readJson('plugins', dirName, 'package.json');
      const expectedFiles = [...new Set(['LICENSE', 'README.md', 'package.json', ...pkg.files])].sort();
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.ok(sumsText.includes(`${entry.sha256}  ${entry.file}`), `SHA256SUMS.txt missing ${entry.file}`);
      assert.deepEqual(entry.files, expectedFiles, `${entry.name} packed files must match package.json files`);
      assert.ok(!entry.files.some(f => /\.test\.[cm]?[jt]s$/.test(f)), `${entry.name} must not pack test files`);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('pack-verify fails closed when a plugin omits required files or packs a test file', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'bndry-verify-files-'));
  try {
    cpSync(join(ROOT, '.claude-plugin'), join(tempRoot, '.claude-plugin'), { recursive: true });
    cpSync(join(ROOT, 'plugins'), join(tempRoot, 'plugins'), { recursive: true });
    mkdirSync(join(tempRoot, 'scripts'), { recursive: true });
    cpSync(join(ROOT, 'scripts', 'pack-verify.mjs'), join(tempRoot, 'scripts', 'pack-verify.mjs'));
    cpSync(join(ROOT, 'LICENSE'), join(tempRoot, 'LICENSE'));

    const pkgPath = join(tempRoot, 'plugins', 'hook-guidance', 'package.json');
    const basePkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const badCases = [
      ['missing-required', basePkg.files.filter(f => f !== 'hooks/register.js'), 'missing required entries'],
      ['packed-test', [...basePkg.files, 'guidance.test.ts'], 'must not include test files'],
    ];
    for (const [label, files, expectedErr] of badCases) {
      writeFileSync(pkgPath, JSON.stringify({ ...basePkg, files }, null, 2) + '\n');
      const outDir = join(tempRoot, `out-${label}`);
      const res = spawnSync(process.execPath, [join(tempRoot, 'scripts', 'pack-verify.mjs'), '--out-dir', outDir], {
        cwd: tempRoot,
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `${label}: pack-verify must fail closed`);
      assert.ok(res.stderr.includes(expectedErr), `${label}: expected stderr to include ${expectedErr}, got:\n${res.stderr}`);
      assert.equal(existsSync(join(outDir, 'manifest.json')), false, `${label}: manifest.json must not be written`);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
