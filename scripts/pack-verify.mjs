// Validate, test, pack and isolation-install every bndry plugin.
//
//   node scripts/pack-verify.mjs                  full run: validate, test, pack, install the tarball, test it
//   node scripts/pack-verify.mjs --validate-only  claude plugin validate on the marketplace and each plugin
//   node scripts/pack-verify.mjs --tests-only     claude plugin test on each plugin in the repo
//   node scripts/pack-verify.mjs --out-dir <dir>  where tarballs, SHA256SUMS.txt and manifest.json go (default dist/packs)
//
// Nothing here publishes. Publishing happens only in .github/workflows/publish.yml.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PLUGINS = ['hook-guidance', 'permissions', 'maps', 'review-workflow', 'secret-scanner'];
const BASE_EXPECTED_FILES = [
  '.claude-plugin/plugin.json',
  'LICENSE',
  'README.md',
  'hooks/hooks.json',
  'hooks/register.js',
  'package.json',
];
const EXPECTED_FILES_BY_PLUGIN = {
  'secret-scanner': [
    ...BASE_EXPECTED_FILES,
    'bin/bndry-secret-scanner.mjs',
    'bin/scan-runner.py',
    'vendor/secret_scan.py',
  ].sort(),
};

const args = process.argv.slice(2);
const validateOnly = args.includes('--validate-only');
const testsOnly = args.includes('--tests-only');
const outFlag = args.indexOf('--out-dir');
const outDir = resolve(outFlag >= 0 ? args[outFlag + 1] : join(ROOT, 'dist', 'packs'));

function run(command, argv, cwd = ROOT) {
  const result = spawnSync(command, argv, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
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

for (const name of PLUGINS) {
  must(`claude plugin test plugins/${name}`, 'claude', ['plugin', 'test', `plugins/${name}`]);
}
if (testsOnly) process.exit(0);

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'bndry-pack-'));
const manifest = [];

try {
  for (const name of PLUGINS) {
    const dir = join(ROOT, 'plugins', name);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

    const pack = must(`npm pack ${pkg.name}@${pkg.version}`, 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], dir);
    const [info] = JSON.parse(pack.stdout);
    const listed = info.files.map(f => f.path).sort();
    const expectedFiles = EXPECTED_FILES_BY_PLUGIN[name] ?? BASE_EXPECTED_FILES;
    if (JSON.stringify(listed) !== JSON.stringify(expectedFiles)) {
      console.error(`FAIL ${pkg.name}: tarball holds ${JSON.stringify(listed)}, expected ${JSON.stringify(expectedFiles)}`);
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
    const testFile = readdirSync(dir).find(f => f.endsWith('.test.ts'));
    copyFileSync(join(dir, testFile), join(installed, testFile));
    must(`claude plugin test (installed ${pkg.name})`, 'claude', ['plugin', 'test', installed]);

    manifest.push({ name: pkg.name, version: pkg.version, file: info.filename, sha256: sha256(tarball), size: info.size, files: listed });
  }
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}

writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(outDir, 'SHA256SUMS.txt'), manifest.map(m => `${m.sha256}  ${m.file}`).join('\n') + '\n');
console.log('\n' + manifest.map(m => `${m.sha256}  ${m.name}@${m.version}`).join('\n'));
