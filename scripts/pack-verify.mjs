// Validate, test, pack and isolation-install every bndry plugin.
//
//   node scripts/pack-verify.mjs                  full run: validate, test, pack, install the tarball, test it
//   node scripts/pack-verify.mjs --validate-only  claude plugin validate on the marketplace and each plugin
//   node scripts/pack-verify.mjs --tests-only     run workspace and plugin tests
//   node scripts/pack-verify.mjs --out-dir <dir>  where tarballs, SHA256SUMS.txt and manifest.json go (default dist/packs)
//
// Nothing here publishes. Publishing happens only in .github/workflows/publish.yml.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const marketplace = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
const PLUGINS = Array.isArray(marketplace.plugins) ? marketplace.plugins.map(p => p.name) : [];
const onDisk = readdirSync(join(ROOT, 'plugins'), { withFileTypes: true })
  .filter(e => e.isDirectory())
  .map(e => e.name)
  .sort();
if (PLUGINS.length === 0 || JSON.stringify([...PLUGINS].sort()) !== JSON.stringify(onDisk)) {
  console.error(`FAIL marketplace plugins ${JSON.stringify([...PLUGINS].sort())} do not match plugins/ ${JSON.stringify(onDisk)}`);
  process.exit(1);
}
const REQUIRED_FILES = [
  '.claude-plugin/plugin.json',
  'hooks/hooks.json',
  'hooks/register.js',
];
const ALWAYS_PACKED = ['LICENSE', 'README.md', 'package.json'];
const TEST_FILE_RE = /\.test\.[cm]?[jt]s$/;

const args = process.argv.slice(2);
const validateOnly = args.includes('--validate-only');
const testsOnly = args.includes('--tests-only');
const outFlag = args.indexOf('--out-dir');
const outDir = resolve(outFlag >= 0 ? args[outFlag + 1] : join(ROOT, 'dist', 'packs'));

function run(command, argv, cwd = ROOT, env = process.env) {
  const result = spawnSync(command, argv, {
    cwd, env,
    encoding: 'utf8',
    shell: process.platform === 'win32' && !/[\\/]/.test(command),
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' };
}

function must(label, command, argv, cwd) {
  const result = run(command, argv, cwd);
  if (result.status !== 0) {
    console.error(`FAIL ${label}\n${result.stdout}${result.stderr}`);
    process.exit(1);
  }
  console.log(`ok   ${label}`);
  return result;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

must('claude plugin validate . (marketplace)', 'claude', ['plugin', 'validate', '.']);
for (const name of PLUGINS) {
  must(`claude plugin validate plugins/${name}`, 'claude', ['plugin', 'validate', `plugins/${name}`]);
}
if (validateOnly) process.exit(0);

// Keep plugin-relative names so installed suites resolve the same imports.
function nodeTests(dir, recurse = false, prefix = '') {
  const files = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (recurse && entry.isDirectory() && !['node_modules', '.git'].includes(entry.name)) {
      files.push(...nodeTests(dir, true, path));
    } else if ((!prefix || basename(prefix) === 'tests') && entry.isFile() && entry.name.endsWith('.test.mjs')) {
      files.push(path);
    }
  }
  return files.sort();
}

function runNodeTests(files, cwd, label) {
  // A root suite invokes full verification. Only its own workspace is already running.
  const env = { ...process.env, BNDRY_TEST_ROOT: ROOT };
  delete env.NODE_TEST_CONTEXT; // Node otherwise suppresses nested test runners.
  let executed = 0;
  let failed = false;
  for (const file of files) {
    const result = run(process.execPath, ['--test', '--test-reporter=tap', join(cwd, file)], cwd, env);
    const ran = /^# (?:pass|fail) [1-9]/m.test(result.stdout);
    if (ran) executed++;
    if (!ran || result.status !== 0) {
      failed = true;
      console.error('FAIL node --test ' + file + '\n' + result.stdout + result.stderr);
    } else {
      console.log('ok   node --test ' + file);
    }
  }
  console.log(`${label} .test.mjs discovered=${files.length} executed=${executed} dormant=${files.length - executed}`);
  return !failed && executed === files.length;
}

const rootTests = join(ROOT, 'tests');
const workspaceTests = existsSync(rootTests) ? nodeTests(rootTests).map(f => join('tests', f)) : [];
const pluginTests = new Map();
let failed = false;
for (const name of PLUGINS) {
  const dir = join(ROOT, 'plugins', name);
  const ts = readdirSync(dir).filter(f => f.endsWith('.test.ts'));
  const mjs = nodeTests(dir, true);
  pluginTests.set(name, { ts, mjs });
  if (!ts.length && !mjs.length && !workspaceTests.includes(join('tests', name + '.test.mjs'))) {
    console.error('FAIL plugins/' + name + ': no .test.ts or .test.mjs test files found');
    failed = true;
  }
  workspaceTests.push(...mjs.map(file => join('plugins', name, file)));
}
const verifyingFromSuite = process.env.NODE_TEST_CONTEXT && process.env.BNDRY_TEST_ROOT === ROOT;
if (!verifyingFromSuite || testsOnly) {
  for (const [name, { ts }] of pluginTests) {
    if (!ts.length) continue;
    const result = run('claude', ['plugin', 'test', 'plugins/' + name]);
    if (result.status !== 0) {
      failed = true;
      console.error('FAIL claude plugin test plugins/' + name + '\n' + result.stdout + result.stderr);
    } else {
      console.log('ok   claude plugin test plugins/' + name);
    }
  }
  if (!runNodeTests(workspaceTests, ROOT, 'workspace')) failed = true;
}
if (failed) process.exit(1);
if (testsOnly) process.exit(0);

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'bndry-pack-'));
const manifest = [];

try {
  for (const name of PLUGINS) {
    const dir = join(ROOT, 'plugins', name);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

    if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
      console.error(`FAIL ${pkg.name}: package.json must declare a non-empty files array`);
      process.exit(1);
    }
    const declared = pkg.files.map(f => String(f).replace(/^\.\//, ''));
    const missingRequired = REQUIRED_FILES.filter(f => !declared.includes(f));
    if (missingRequired.length > 0) {
      console.error(`FAIL ${pkg.name}: package.json files missing required entries ${JSON.stringify(missingRequired)}`);
      process.exit(1);
    }
    if (declared.some(f => TEST_FILE_RE.test(f))) {
      console.error(`FAIL ${pkg.name}: package.json files must not include test files`);
      process.exit(1);
    }
    const expectedFiles = [...new Set([...ALWAYS_PACKED, ...declared])].sort();

    const pack = must(`npm pack ${pkg.name}@${pkg.version}`, 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], dir);
    const [info] = JSON.parse(pack.stdout);
    const listed = info.files.map(f => f.path).sort();
    if (JSON.stringify(listed) !== JSON.stringify(expectedFiles)) {
      console.error(`FAIL ${pkg.name}: tarball holds ${JSON.stringify(listed)}, expected ${JSON.stringify(expectedFiles)}`);
      process.exit(1);
    }
    if (listed.some(f => TEST_FILE_RE.test(f))) {
      console.error(`FAIL ${pkg.name}: tarball must not include test files`);
      process.exit(1);
    }
    const depField = [
      'dependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundledDependencies',
      'bundleDependencies',
    ].find(field => {
      const value = pkg[field];
      return Boolean(value) && (typeof value !== 'object' || Object.keys(value).length > 0);
    });
    if (depField) {
      console.error(`FAIL ${pkg.name}: ${depField} are not allowed`);
      process.exit(1);
    }

    const tarball = join(outDir, info.filename);
    if (existsSync(tarball)) rmSync(tarball);
    renameSync(join(work, info.filename), tarball);

    // Install the tarball alone into an empty prefix, then validate and test the installed copy.
    const prefix = join(work, `install-${name}`);
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, 'package.json'), '{"private":true}\n');
    must(`install ${info.filename} in isolation`, 'npm', ['install', '--prefix', prefix, '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', tarball]);
    const installed = join(prefix, 'node_modules', ...pkg.name.split('/'));
    must(`claude plugin validate (installed ${pkg.name})`, 'claude', ['plugin', 'validate', installed]);
    for (const [label, map] of [['exports', pkg.exports], ['bin', pkg.bin]]) {
      if (map && typeof map === 'object') {
        for (const [key, target] of Object.entries(map)) {
          if (typeof target === 'string' && !existsSync(join(installed, target))) {
            console.error(`FAIL ${pkg.name}: installed ${label}[${key}] target missing: ${target}`);
            process.exit(1);
          }
        }
      }
    }
    must(
      `import installed register.js (${pkg.name})`,
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const m = await import(process.argv[1]); if (typeof m.register !== "function" || !Object.isFrozen(m.CAPABILITIES) || m.CAPABILITIES.length === 0) process.exit(1);',
        pathToFileURL(join(installed, 'hooks', 'register.js')).href,
      ],
      prefix,
    );
    const { ts: tsTests, mjs: localMjs } = pluginTests.get(name);
    for (const testFile of tsTests) {
      copyFileSync(join(dir, testFile), join(installed, testFile));
    }
    if (tsTests.length > 0) {
      must(`claude plugin test (installed ${pkg.name})`, 'claude', ['plugin', 'test', installed]);
    }
    for (const testFile of localMjs) {
      const dest = join(installed, testFile);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(dir, testFile), dest);
    }
    if (localMjs.length && !runNodeTests(localMjs, installed, pkg.name)) process.exit(1);

    manifest.push({ name: pkg.name, version: pkg.version, file: info.filename, sha256: sha256(tarball), size: info.size, files: listed });
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}

writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(outDir, 'SHA256SUMS.txt'), manifest.map(m => `${m.sha256}  ${m.file}`).join('\n') + '\n');
console.log('\n' + manifest.map(m => `${m.sha256}  ${m.name}@${m.version}`).join('\n'));
