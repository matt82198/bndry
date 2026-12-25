import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const plugin = 'plugins/secret-scanner';
const verifier = 'scripts/pack-verify.mjs';
const passing = "import test from 'node:test'; test('control', () => {});\n";

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bndry-discovery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  for (const path of ['package.json', verifier, '.claude-plugin', plugin]) {
    cpSync(join(root, path), join(cwd, path), {
      recursive: true, filter: file => !/\.test\.(ts|mjs)$/.test(file),
    });
  }
  const market = join(cwd, '.claude-plugin/marketplace.json');
  const data = JSON.parse(readFileSync(market, 'utf8'));
  data.plugins = data.plugins.filter(entry => entry.name === 'secret-scanner');
  writeFileSync(market, JSON.stringify(data));
  function plant(path, source) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  }
  // Keep the old explicit list runnable so a missing fixture cannot cause a false positive.
  for (const name of ['marketplace-packs', 'publish-workflow', 'secret-scanner']) {
    plant('tests/' + name + '.test.mjs', passing);
  }
  plant(plugin + '/direct.test.mjs', passing);
  plant(plugin + '/lib/tests/deep.test.mjs', passing);
  function run(npm = false) {
    const env = { ...process.env, npm_config_offline: 'true' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(npm ? 'npm' : process.execPath, npm ? ['test'] : [verifier, '--tests-only'], {
      cwd, env, encoding: 'utf8', shell: npm && process.platform === 'win32', timeout: 60000,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  }
  return { plant, run };
}

for (const command of ['pack-verify --tests-only', 'npm test']) {
  test(command + ' runs both planted failures and counts each file once', t => {
    const { plant, run } = workspace(t);
    plant('tests/planted-root.test.mjs', "throw Error('root sentinel');\n");
    plant(plugin + '/tests/planted.test.mjs', "throw Error('nested sentinel');\n");
    const { status, output } = run(command === 'npm test');
    assert.equal(status, 1, output);
    assert.match(output, /root sentinel/);
    assert.match(output, /nested sentinel/);
    assert.match(output, /discovered=7 executed=7 dormant=0\b/);
  });
}

test('a skipped-only suite cannot satisfy the executed file count', t => {
  const { plant, run } = workspace(t);
  plant(plugin + '/tests/skipped.test.mjs', "import test from 'node:test'; test.skip('dormant', () => {});\n");
  const { status, output } = run();
  assert.equal(status, 1, output);
  assert.match(output, /discovered=6 executed=5 dormant=1\b/);
});
