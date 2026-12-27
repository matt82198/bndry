import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Drives the shell of the publish workflow's two `run: |` steps under bash, with a stub `npm` first on
// PATH. Nothing here reaches a registry: every `npm` call lands in the stub, and `npm publish` only
// appends to a log file the tests then inspect.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fwd = p => p.replace(/\\/g, '/');
const readText = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const marketplace = JSON.parse(readText('.claude-plugin', 'marketplace.json'));
const LISTED = marketplace.plugins.map(entry => entry.name);
const versionOf = name => JSON.parse(readText('plugins', name, 'package.json')).version;
const releaseTag = 'v' + versionOf('hook-guidance');
const mapsTag = 'maps--v' + versionOf('maps');

function resolveBash() {
  const candidates = process.platform === 'win32'
    ? ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe']
    : ['/bin/bash', '/usr/bin/bash'];
  return candidates.find(existsSync) ?? 'bash';
}
const BASH = resolveBash();

// Take the shell of the first `run: |` block that follows the line matching `anchor`.
function extractRunBlock(yaml, anchor) {
  const lines = yaml.split('\n');
  const start = lines.findIndex(line => anchor.test(line));
  assert.ok(start >= 0, `workflow has no step matching ${anchor}`);
  const runAt = lines.findIndex((line, i) => i > start && /^\s*run: \|\s*$/.test(line));
  assert.ok(runAt >= 0, `no run block after ${anchor}`);
  const body = [];
  let indent = -1;
  for (let i = runAt + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') { body.push(''); continue; }
    const lead = line.length - line.trimStart().length;
    if (indent < 0) indent = lead;
    if (lead < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n') + '\n';
}

const workflow = readText('.github', 'workflows', 'publish.yml');
const PACK_STEP = extractRunBlock(workflow, /^\s*- id: pack\s*$/);
const PUBLISH_STEP = extractRunBlock(workflow, /^ {2}publish:\s*$/);

const STUB_NPM = [
  '#!/usr/bin/env bash',
  'printf \'%s\\n\' "$*" >> "$STUB_NPM_LOG"',
  'case "${1:-}" in',
  '  view)',
  '    case "${STUB_NPM_VIEW_MODE:-e404}" in',
  '      exists) echo "0.1.0"; exit 0 ;;',
  '      e500) echo "npm error code E500" >&2; echo "npm error 500 Internal Server Error - GET https://registry.npmjs.org/x" >&2; exit 1 ;;',
  '      empty_fail) exit 1 ;;',
  '      *) echo "npm error code E404" >&2; echo "npm error 404 Not Found - GET https://registry.npmjs.org/x - Not found" >&2; exit 1 ;;',
  '    esac ;;',
  '  pack)',
  '    dest=""; prev=""',
  '    for a in "$@"; do if [ "$prev" = "--pack-destination" ]; then dest="$a"; fi; prev="$a"; done',
  '    archive="pkg-${PWD##*/}.tgz"',
  '    cp "$STUB_TARBALL_SRC" "$dest/$archive"',
  '    echo "$archive"; exit 0 ;;',
  '  publish) printf \'%s\\n\' "$*" >> "$STUB_NPM_PUBLISH_LOG"; exit 0 ;;',
  '  config) exit 0 ;;',
  '  *) echo "stub npm: unexpected call: $*" >&2; exit 1 ;;',
  'esac',
  '',
].join('\n');

let counter = 0;
function makeFixture({ extraPlugins = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bndry-pub-test-'));
  const work = join(root, 'work');
  const runnerTemp = join(root, 'runner');
  const stubBin = join(root, 'bin');
  for (const dir of [work, runnerTemp, stubBin, join(runnerTemp, 'packs'), join(work, 'scripts'), join(work, '.claude-plugin')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(work, '.claude-plugin', 'marketplace.json'), readText('.claude-plugin', 'marketplace.json'));
  writeFileSync(join(work, 'scripts', 'pack-verify.mjs'), 'process.exit(0);\n');
  for (const name of LISTED) {
    mkdirSync(join(work, 'plugins', name), { recursive: true });
    writeFileSync(join(work, 'plugins', name, 'package.json'), readText('plugins', name, 'package.json'));
  }
  for (const name of extraPlugins) {
    mkdirSync(join(work, 'plugins', name), { recursive: true });
    writeFileSync(join(work, 'plugins', name, 'package.json'), JSON.stringify({ name: `@bndry.dev/${name}`, version: '0.1.0' }));
  }
  const tarball = join(root, 'stub.tgz');
  writeFileSync(tarball, 'bndry stub tarball bytes\n');
  writeFileSync(join(stubBin, 'npm'), STUB_NPM);
  chmodSync(join(stubBin, 'npm'), 0o755);
  const sha = createHash('sha256').update(readFileSync(tarball)).digest('hex');
  const fx = {
    root, work, runnerTemp, stubBin, tarball, sha,
    output: join(root, 'github-output.txt'),
    npmLog: join(root, 'npm-calls.log'),
    publishLog: join(root, 'npm-publish.log'),
    marker: join(root, 'node-injection-marker'),
  };
  for (const file of [fx.output, fx.npmLog, fx.publishLog]) writeFileSync(file, '');
  return fx;
}

const pluginsIn = fx => readdirSync(join(fx.work, 'plugins')).sort()
  .map(dir => JSON.parse(readFileSync(join(fx.work, 'plugins', dir, 'package.json'), 'utf8')));

const manifestFor = fx => pluginsIn(fx).map(pkg => ({
  name: pkg.name, version: pkg.version, file: `${pkg.name.split('/').pop()}.tgz`, sha256: fx.sha, size: 25, files: [],
}));

const sumsFor = fx => JSON.stringify(manifestFor(fx).map(m => ({ n: m.name, v: m.version, s: m.sha256 })));

function runShell(fx, script, extraEnv = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(npm_|NODE_AUTH_TOKEN|GITHUB_)/i.test(key)) continue;
    env[key] = value;
  }
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${fx.stubBin}${delimiter}${env[pathKey] ?? ''}`;
  Object.assign(env, {
    RUNNER_TEMP: fwd(fx.runnerTemp),
    GITHUB_OUTPUT: fwd(fx.output),
    STUB_NPM_LOG: fwd(fx.npmLog),
    STUB_NPM_PUBLISH_LOG: fwd(fx.publishLog),
    STUB_TARBALL_SRC: fwd(fx.tarball),
    MARKER_FILE: fwd(fx.marker),
  }, extraEnv);
  counter += 1;
  const file = join(fx.root, `step-${counter}.sh`);
  writeFileSync(file, script);
  const result = spawnSync(BASH, ['--noprofile', '--norc', '-eo', 'pipefail', fwd(file)], {
    cwd: fx.work, env, encoding: 'utf8', timeout: 90000,
  });
  assert.equal(result.error, undefined, `bash did not run: ${result.error}`);
  return result;
}

const writeManifest = (fx, text) => {
  writeFileSync(join(fx.runnerTemp, 'packs', 'manifest.json'), text);
  writeFileSync(join(fx.runnerTemp, 'packs', 'SHA256SUMS.txt'), `${fx.sha}  stub.tgz\n`);
  writeFileSync(fx.output, '');
};

const runPack = fx => runShell(fx, PACK_STEP);

const runPublish = (fx, tag, { view = 'e404' } = {}) => runShell(fx, PUBLISH_STEP, {
  TRUSTED: 'true',
  NPM_BOOTSTRAP: '',
  SUMS: sumsFor(fx),
  GITHUB_REF_NAME: tag,
  STUB_NPM_VIEW_MODE: view,
});

const publishCalls = fx => readFileSync(fx.publishLog, 'utf8').split('\n').filter(Boolean);
const detail = res => `rc=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`;

function withFixture(options, fn) {
  const fx = makeFixture(options);
  try {
    return fn(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('item 1: the pack step fails closed on a missing, malformed, empty or incomplete manifest.json', () => {
  withFixture({}, fx => {
    const good = manifestFor(fx);
    const cases = {
      'missing manifest.json': null,
      'empty file': '',
      'malformed json': '{not valid json',
      'empty array': '[]',
      'object instead of array': '{}',
      'entry without checksum': JSON.stringify([{ name: '@bndry.dev/maps', version: '0.1.0' }]),
      'entry without name': JSON.stringify([{ version: '0.1.0', sha256: fx.sha }]),
      'entry with empty checksum': JSON.stringify([{ ...good[0], sha256: '' }]),
    };
    for (const [label, text] of Object.entries(cases)) {
      writeManifest(fx, text ?? '');
      if (text === null) rmSync(join(fx.runnerTemp, 'packs', 'manifest.json'));
      const res = runPack(fx);
      assert.notEqual(res.status, 0, `${label}: step must fail, ${detail(res)}`);
      assert.ok(!/(^|\n)sums=/.test(readFileSync(fx.output, 'utf8')), `${label}: no sums output may be written`);
    }
  });
});

test('item 2: a crafted release tag is never evaluated as code by the publish step', () => {
  withFixture({}, fx => {
    const tag = "maps/package.json','utf8')).version + (require('fs').writeFileSync(process.env.MARKER_FILE,'1'),'') //--v0.1.0";
    const res = runPublish(fx, tag);
    assert.ok(!existsSync(fx.marker), `tag text ran as node code, ${detail(res)}`);
    assert.notEqual(res.status, 0, `crafted tag must fail the step, ${detail(res)}`);
    assert.deepEqual(publishCalls(fx), []);
  });
});

test('item 3: only <listed-plugin>--v<semver> matching that plugin version, or v<semver>, is accepted', () => {
  withFixture({}, fx => {
    const res = runPublish(fx, 'maps--v0.2.0--v0.1.0');
    assert.notEqual(res.status, 0, `doubled tag must fail, ${detail(res)}`);
    assert.deepEqual(publishCalls(fx), [], 'doubled tag must not reach npm publish');
  });
  withFixture({ extraPlugins: ['unlisted'] }, fx => {
    const res = runPublish(fx, 'unlisted--v0.1.0');
    assert.notEqual(res.status, 0, `a plugin directory that the marketplace does not list must fail, ${detail(res)}`);
    assert.deepEqual(publishCalls(fx), [], 'unlisted plugin must not reach npm publish');
  });
  for (const tag of ['maps--v0.2.0', 'v9.9.9', 'v0.7.1--v0.7.1', 'maps--v0.1', 'maps--v0.1.0-rc.1', 'Maps--v0.1.0', 'maps-v0.1.0', 'latest', '']) {
    withFixture({}, fx => {
      const res = runPublish(fx, tag);
      assert.notEqual(res.status, 0, `tag ${JSON.stringify(tag)} must fail, ${detail(res)}`);
      assert.deepEqual(publishCalls(fx), [], `tag ${JSON.stringify(tag)} must not reach npm publish`);
    });
  }
});

test('item 4: the publish step stops on any npm view failure that is not a confirmed not-found', () => {
  for (const view of ['e500', 'empty_fail']) {
    withFixture({}, fx => {
      const res = runPublish(fx, mapsTag, { view });
      assert.ok(readFileSync(fx.npmLog, 'utf8').includes('view @bndry.dev/maps@' + versionOf('maps') + ' version'),
        'the registry error must be reached with the current Maps version');
      assert.notEqual(res.status, 0, `npm view mode ${view} must fail the step, ${detail(res)}`);
      assert.deepEqual(publishCalls(fx), [], `npm view mode ${view} must not reach npm publish`);
    });
  }
});

test('a valid single-plugin tag still reaches the stubbed publish, and a valid v<semver> tag publishes each plugin not yet on npm', () => {
  withFixture({}, fx => {
    writeManifest(fx, JSON.stringify(manifestFor(fx), null, 2) + '\n');
    const packed = runPack(fx);
    assert.equal(packed.status, 0, `pack step on a valid manifest, ${detail(packed)}`);
    const sums = readFileSync(fx.output, 'utf8').split('\n').map(l => l.replace(/\r$/, '')).find(l => l.startsWith('sums='));
    assert.ok(sums, 'pack step writes sums=');
    const parsed = JSON.parse(sums.slice('sums='.length));
    assert.deepEqual(parsed.map(e => e.n), pluginsIn(fx).map(p => p.name));

    const res = runPublish(fx, mapsTag);
    assert.equal(res.status, 0, `valid tag, ${detail(res)}`);
    const calls = publishCalls(fx);
    assert.equal(calls.length, 1, `exactly one publish, got ${JSON.stringify(calls)}`);
    assert.match(calls[0], /^publish \S*pkg-maps\.tgz --provenance --access public --ignore-scripts --registry=https:\/\/registry\.npmjs\.org\/$/);
  });
  withFixture({}, fx => {
    const res = runPublish(fx, releaseTag);
    assert.equal(res.status, 0, `valid v tag, ${detail(res)}`);
    assert.equal(publishCalls(fx).length, LISTED.length, 'every plugin is published');
  });
  withFixture({}, fx => {
    const res = runPublish(fx, releaseTag, { view: 'exists' });
    assert.equal(res.status, 0, `valid v tag, all versions already on npm, ${detail(res)}`);
    assert.deepEqual(publishCalls(fx), [], 'versions already on npm are skipped');
  });
});
