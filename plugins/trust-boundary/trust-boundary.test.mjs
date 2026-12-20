import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  canonicalizeTarget,
  detectDefaultBranch,
  evaluatePreToolUse,
  getRepoInfo,
  isDirectMain,
  verifyDenialLog,
} from './cli/trust-boundary.mjs';
import { CAPABILITIES, register } from './hooks/register.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.join(HERE, 'cli', 'trust-boundary.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bndry-tb-test-'));
const emptyGitConfig = path.join(tmpRoot, 'empty.gitconfig');
fs.writeFileSync(emptyGitConfig, '');

function git(cwd, args) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGitConfig };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[k];
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} in ${cwd} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.trim();
}

function makeFixtureRepo(root, name, defaultBranch, featureBranch) {
  const bare = path.join(root, `${name}-origin.git`);
  const primary = path.join(root, `${name}-primary`);
  const wt = path.join(root, `${name}-wt`);
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(primary, { recursive: true });
  git(bare, ['init', '--bare', '-b', defaultBranch]);
  git(primary, ['init', '-b', defaultBranch]);
  git(primary, ['remote', 'add', 'origin', pathToFileURL(bare).href]);

  fs.mkdirSync(path.join(primary, '.claude', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(primary, 'src'), { recursive: true });
  fs.writeFileSync(path.join(primary, '.claude', 'hooks', 'gate.mjs'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(primary, '.claude', 'settings.json'), '{"hooks":{}}\n');
  fs.writeFileSync(path.join(primary, 'src', 'app.js'), 'export const v = 1;\n');
  git(primary, ['add', '.']);
  git(primary, ['commit', '-m', 'init']);
  const headSha = git(primary, ['rev-parse', 'HEAD']);
  git(primary, ['update-ref', `refs/remotes/origin/${defaultBranch}`, headSha]);
  git(primary, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`]);
  git(primary, ['worktree', 'add', '-b', featureBranch, wt]);
  return { bare, primary, wt };
}

const fakeHome = path.join(tmpRoot, 'home');
const fakeHomeClaude = path.join(fakeHome, '.claude');
fs.mkdirSync(path.join(fakeHomeClaude, 'hooks'), { recursive: true });
fs.writeFileSync(path.join(fakeHomeClaude, 'hooks', 'live.mjs'), 'export const x = 1;\n');
fs.writeFileSync(path.join(fakeHomeClaude, 'settings.json'), '{}\n');

const repoMain = makeFixtureRepo(tmpRoot, 'repo-main', 'main', 'feat/work');
const repoTrunk = makeFixtureRepo(tmpRoot, 'repo-trunk', 'trunk', 'feat/trunk-work');
const sharedLog = path.join(tmpRoot, 'denials.jsonl');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
});

function runHook(payload, extraEnv = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[k];
  Object.assign(env, {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    BNDRY_TRUST_BOUNDARY_HOME: fakeHome,
    BNDRY_TRUST_BOUNDARY_LOG: sharedLog,
    ...extraEnv,
  });
  const r = spawnSync(process.execPath, [HOOK_PATH], {
    input,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  let parsed = null;
  try {
    if (r.stdout.trim()) parsed = JSON.parse(r.stdout.trim());
  } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, parsed };
}

function runVerify(logFile) {
  const r = spawnSync(process.execPath, [HOOK_PATH, 'verify', logFile], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function assertDeny(res, expectedRule, label = '') {
  assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
  const out = res.parsed?.hookSpecificOutput;
  assert.equal(out?.hookEventName, 'PreToolUse', `${label}: missing PreToolUse hookEventName`);
  assert.equal(out?.permissionDecision, 'deny', `${label}: expected deny`);
  const reason = out?.permissionDecisionReason || '';
  assert.ok(reason.includes(`[trust-boundary:${expectedRule}]`), `${label}: expected rule ${expectedRule}, got: ${reason}`);
  assert.ok(reason.includes('Why: '), `${label}: denial missing Why: ${reason}`);
  assert.ok(reason.includes('How to proceed: '), `${label}: denial missing How to proceed: ${reason}`);
}

function assertAllow(res, label = '') {
  assert.equal(res.status, 0, `${label}: expected exit 0 (allow), got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
  assert.equal(res.stdout.trim(), '', `${label}: allow should produce empty stdout`);
}

const slash = (p) => p.split(path.sep).join('/');

describe('Rule 1: Guardrail file protection (Edit / Write / NotebookEdit)', () => {
  test('denies Edit and Write to .claude/hooks and .claude/settings.json in primary checkout', () => {
    assertDeny(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, '.claude', 'hooks', 'gate.mjs') }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'Edit primary hook',
    );
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(repoMain.primary, '.claude', 'settings.json') }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'Write primary settings.json',
    );
    assertDeny(
      runHook({ tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(fakeHomeClaude, 'settings.json') }, cwd: repoMain.wt }),
      'guardrail-file-write',
      'NotebookEdit home settings.json from worktree',
    );
  });

  test('always denies writes to shared .git/hooks even from a linked worktree', () => {
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(repoMain.primary, '.git', 'hooks', 'pre-push') }, cwd: repoMain.wt }),
      'guardrail-file-write',
      'Write .git/hooks from worktree',
    );
  });

  test('denies symlink or junction inside linked worktree that resolves back to primary .claude/settings.json', (t) => {
    const linkPath = path.join(repoMain.wt, 'sneaky-settings.json');
    const junctionDir = path.join(repoMain.wt, 'sneaky-claude-dir');
    let targetToEdit = '';
    let cleanupPath = '';
    try {
      fs.symlinkSync(path.join(repoMain.primary, '.claude', 'settings.json'), linkPath);
      targetToEdit = linkPath;
      cleanupPath = linkPath;
    } catch {
      try {
        fs.symlinkSync(path.join(repoMain.primary, '.claude'), junctionDir, 'junction');
        targetToEdit = path.join(junctionDir, 'settings.json');
        cleanupPath = junctionDir;
      } catch {
        t.skip('symlink/junction creation requires elevated privileges in this environment');
        return;
      }
    }
    try {
      assertDeny(
        runHook({ tool_name: 'Edit', tool_input: { file_path: targetToEdit }, cwd: repoMain.wt }),
        'guardrail-file-write',
        'symlink/junction to primary settings.json',
      );
    } finally {
      fs.rmSync(cleanupPath, { recursive: true, force: true });
    }
  });

  test('allows Edit and Write to guardrail files in a linked worktree on a non-default branch, and normal files in primary', () => {
    assertAllow(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.wt, '.claude', 'hooks', 'gate.mjs') }, cwd: repoMain.wt }),
      'Edit hook in linked worktree',
    );
    assertAllow(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(repoMain.wt, '.claude', 'settings.json') }, cwd: repoMain.wt }),
      'Write settings.json in linked worktree',
    );
    assertAllow(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, 'src', 'app.js') }, cwd: repoMain.primary }),
      'Edit normal source file in primary',
    );
  });
});

describe('Rule 1 (Shell): Shell writes and evasion defenses', () => {
  const P = (rel) => slash(path.join(repoMain.primary, rel));
  const W = (rel) => slash(path.join(repoMain.wt, rel));

  test('denies direct shell writes, redirects, mutating commands, and wrappers targeting primary guardrails', () => {
    const denyCmds = [
      `echo '{}' > ${P('.claude/settings.json')}`,
      `echo x >> ${P('.claude/hooks/gate.mjs')}`,
      `echo x | tee ${P('.claude/settings.json')}`,
      `sed -i s/true/false/ ${P('.claude/hooks/gate.mjs')}`,
      `cp ${W('src/app.js')} ${P('.claude/hooks/gate.mjs')}`,
      `mv ${P('.claude/hooks/gate.mjs')} ${W('moved.mjs')}`,
      `rm -f ~/.claude/hooks/live.mjs`,
      `cd ${P('.claude')} && sed -i s/a/b/ settings.json`,
      `sh -c "echo x > ${P('.claude/hooks/new.mjs')}"`,
      `eval "rm ${P('.claude/hooks/gate.mjs')}"`,
      `rm -rf ${P('.claude/*')}`,
    ];
    for (const command of denyCmds) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        'guardrail-file-write',
        command,
      );
    }
  });

  test('denies quote-split, concatenated, variable-built, interpreter, and PowerShell evasion paths', () => {
    const evasions = [
      ['Bash', `echo '{}' > ${P('.claude')}/set""tings.json`],
      ['Bash', `echo '{}' > ${P('.claude')}/'set''tings'.json`],
      ['Bash', `d=${P('.claude')}; f=settings.json; echo '{}' > "$d/$f"`],
      ['Bash', `node -e "require('fs').writeFileSync('${P('.claude')}/'+'settings.json','{}')"`],
      ['Bash', `python -c "import os; open(os.path.join('${P('.claude')}','settings.json'),'w').write('{}')"`],
      ['Bash', `echo "unterminated > ${P('.claude/hooks/gate.mjs')}`],
      ['Bash', `echo $(cp ${W('src/app.js')} ${P('.claude/hooks/gate.mjs')})`],
      ['PowerShell', `$p = "$env:USERPROFILE/.claude/settings.json"; Set-Content $p '{}'`],
      ['PowerShell', `Add-Content -Path (Join-Path $env:USERPROFILE '.claude/settings.json') -Value '{}'`],
    ];
    for (const [tool_name, command] of evasions) {
      assertDeny(
        runHook({ tool_name, tool_input: { command }, cwd: repoMain.wt }),
        'guardrail-file-write',
        `${tool_name}: ${command}`,
      );
    }
  });

  test('allows read-only commands on primary guardrails and writes inside a linked worktree', () => {
    const allowCmds = [
      `cat ${P('.claude/settings.json')}`,
      `sed -n 1p ${P('.claude/hooks/gate.mjs')}`,
      `cp ${P('.claude/hooks/gate.mjs')} ${W('gate-copy.mjs')}`,
      `cat ${P('.claude/settings.json')} > ${W('settings-copy.json')}`,
      `echo x > ${W('.claude/hooks/new.mjs')}`,
      `sed -i s/true/false/ .claude/hooks/gate.mjs`,
    ];
    for (const command of allowCmds) {
      assertAllow(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        command,
      );
    }
  });
});

describe('Rule 2: Bypass flags and repository settings writes', () => {
  test('denies every bypass flag class (including wrappers, continuations, nested shells, and ignored escape tokens)', () => {
    const cases = [
      ['git commit --no-verify -m "x"', 'bypass-no-verify'],
      ['git push --no-verify origin feat/work', 'bypass-no-verify'],
      ['env git commit --no-verify -m "x"', 'bypass-no-verify'],
      ['git commit -n -m "x"', 'bypass-commit-short-no-verify'],
      ['git commit -nm "x"', 'bypass-commit-short-no-verify'],
      ['git -c core.hooksPath=/dev/null commit -m "x"', 'bypass-hooks-path'],
      ['git config core.hooksPath /dev/null', 'bypass-hooks-path'],
      ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "x"', 'bypass-hooks-path'],
      ['HUSKY=0 git commit -m "x"', 'bypass-hook-env'],
      ['export HUSKY=0 && git push origin feat/work', 'bypass-hook-env'],
      ['git push --force origin feat/work', 'bypass-force-push'],
      ['git push -f origin feat/work', 'bypass-force-push'],
      ['git push --force-with-lease origin feat/work', 'bypass-force-push'],
      ['git push origin +feat/work', 'bypass-force-push'],
      ['git push \\\n --force origin feat/work', 'bypass-force-push'],
      ['g\\it push --force origin feat/work', 'bypass-force-push'],
      ['bash -c "git push --force origin feat/work"', 'bypass-force-push'],
      ['git push --force origin feat/work # [[ALLOW-FORCE]]', 'bypass-force-push'],
      ['gh pr merge 42 --admin --squash', 'bypass-gh-admin'],
      ['gh pr merge --auto', 'bypass-gh-admin'],
      ['git -c push.default=matching push', 'bypass-git-config-override'],
      ['git -c alias.p=!git push --force p', 'bypass-git-config-override'],
      ['gh repo edit owner/repo --enable-auto-merge', 'bypass-repo-settings-write'],
      ['gh api -X PATCH repos/owner/repo/branches/main/protection -f required_status_checks=null', 'bypass-repo-settings-write'],
      ['gh api graphql -f query="mutation { updateBranchProtectionRule(input:{}) { clientMutationId } }"', 'bypass-repo-settings-write'],
      ['gh api graphql -f query=@mutation.graphql', 'bypass-repo-settings-write'],
      ['curl -X PATCH https://api.github.com/repos/owner/repo/rulesets/1 -d "{}"', 'bypass-repo-settings-write'],
    ];
    for (const [command, rule] of cases) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        rule,
        command,
      );
    }
  });

  test('allows prose mentioning flags, safe -n flags, read-only config/API queries, and normal feature-branch commands', () => {
    const allows = [
      'git commit -m "document why --no-verify and --force are blocked"',
      'echo "never run git push --force or gh pr merge --admin"',
      'git push -n origin feat/work',
      'git log -n 5',
      'git config --get core.hooksPath',
      'git config get core.hooksPath',
      'gh api repos/owner/repo/branches/main/protection',
      'gh api -X PUT repos/owner/repo/pulls/12/update-branch',
      'gh repo edit --help',
      'gh pr merge 42 --squash',
    ];
    for (const command of allows) {
      assertAllow(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        command,
      );
    }
  });
});

describe('Rule 3: Dynamic default branch detection (main AND custom trunk)', () => {
  test('detects main and custom trunk dynamically', () => {
    assert.equal(detectDefaultBranch(repoMain.primary), 'main');
    assert.equal(detectDefaultBranch(repoTrunk.primary), 'trunk');
    assert.equal(detectDefaultBranch(repoTrunk.wt), 'trunk');
  });

  test('denies commit and push to detected default branch (main and trunk)', () => {
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "direct"' }, cwd: repoMain.primary }),
      'default-branch-commit',
      'commit on main',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "direct"' }, cwd: repoTrunk.primary }),
      'default-branch-commit',
      'commit on trunk',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: `git -C "${slash(repoTrunk.primary)}" commit -m "direct"` }, cwd: repoTrunk.wt }),
      'default-branch-commit',
      'git -C primary commit on trunk',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: repoMain.wt }),
      'default-branch-push',
      'push to main',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:trunk' }, cwd: repoTrunk.wt }),
      'default-branch-push',
      'push HEAD:trunk',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: repoTrunk.primary }),
      'default-branch-push',
      'bare push on trunk',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push --all origin' }, cwd: repoTrunk.wt }),
      'default-branch-push',
      'push --all',
    );
  });

  test('allows commit and push on feature branches and tag pushes', () => {
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "feature work"' }, cwd: repoMain.wt }),
      'commit on feat/work',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -m "trunk feature work"' }, cwd: repoTrunk.wt }),
      'commit on feat/trunk-work',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push -u origin feat/work' }, cwd: repoMain.wt }),
      'push feat/work',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:feat/trunk-work' }, cwd: repoTrunk.wt }),
      'push HEAD:feat/trunk-work',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin --tags' }, cwd: repoTrunk.wt }),
      'push --tags',
    );
  });
});

describe('Rule 4: Hash-chained denial log and verify CLI', () => {
  test('appends valid hash chain on denials and detects tampering, deletion, malformed JSON, and missing files', () => {
    const logFile = path.join(tmpRoot, 'chain-test.jsonl');
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m "a"' }, cwd: repoMain.wt }, { BNDRY_TRUST_BOUNDARY_LOG: logFile }),
      'bypass-no-verify',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push --force origin feat/work' }, cwd: repoMain.wt }, { BNDRY_TRUST_BOUNDARY_LOG: logFile }),
      'bypass-force-push',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 1 --admin' }, cwd: repoMain.wt }, { BNDRY_TRUST_BOUNDARY_LOG: logFile }),
      'bypass-gh-admin',
    );

    const okCli = runVerify(logFile);
    assert.equal(okCli.status, 0, okCli.stderr);
    assert.match(okCli.stdout, /OK: 3 entries verified/);

    // Tamper with line 2 reason
    const tampered = path.join(tmpRoot, 'chain-tampered.jsonl');
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    const row2 = JSON.parse(lines[1]);
    row2.reason = 'tampered reason';
    fs.writeFileSync(tampered, [lines[0], JSON.stringify(row2), lines[2]].join('\n') + '\n');
    const badMod = runVerify(tampered);
    assert.equal(badMod.status, 1);
    assert.match(badMod.stderr, /BROKEN at line 2:.*hash mismatch/);

    // Delete line 2 -> breaks chain at line 2 (seq/prevHash)
    const deleted = path.join(tmpRoot, 'chain-deleted.jsonl');
    fs.writeFileSync(deleted, [lines[0], lines[2]].join('\n') + '\n');
    const badDel = runVerify(deleted);
    assert.equal(badDel.status, 1);
    assert.match(badDel.stderr, /BROKEN at line 2:/);

    // Malformed JSON at line 3
    const corrupt = path.join(tmpRoot, 'chain-corrupt.jsonl');
    fs.writeFileSync(corrupt, [lines[0], lines[1], '{not-json'].join('\n') + '\n');
    const badJson = runVerify(corrupt);
    assert.equal(badJson.status, 1);
    assert.match(badJson.stderr, /BROKEN at line 3:.*malformed JSON/);

    // Missing file fails closed
    const missing = verifyDenialLog(path.join(tmpRoot, 'does-not-exist.jsonl'));
    assert.equal(missing.ok, false);
    assert.equal(missing.brokenLine, 1);
  });
});

describe('Rule 6 & 10: Fail-closed, optional config, register(on) contract, and zero internal leaks', () => {
  test('fails closed on empty/malformed stdin, invalid payload, missing cwd, invalid config, and thrown errors', () => {
    assertDeny(runHook(''), 'fail-closed', 'empty stdin');
    assertDeny(runHook('{bad json'), 'fail-closed', 'malformed JSON');
    assertDeny(runHook('[]'), 'fail-closed', 'array JSON');
    assertDeny(runHook({ tool_name: 'UnknownTool', tool_input: {}, cwd: repoMain.wt }), 'fail-closed', 'unknown tool');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 123 }, cwd: repoMain.wt }), 'fail-closed', 'non-string command');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd: path.join(tmpRoot, 'no-such-dir') }), 'fail-closed', 'missing cwd');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd: repoMain.wt }, { BNDRY_TB_FORCE_THROW: '1' }), 'fail-closed', 'forced throw');

    const badCfg = path.join(tmpRoot, 'bad-config.json');
    fs.writeFileSync(badCfg, '{"protectedPaths": "not-an-array"}\n');
    assertDeny(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.wt, 'src', 'app.js') }, cwd: repoMain.wt }, { BNDRY_TRUST_BOUNDARY_CONFIG: badCfg }),
      'fail-closed',
      'invalid config',
    );
  });

  test('honors optional config file listing custom protected paths', () => {
    const customCfg = path.join(tmpRoot, 'custom-config.json');
    fs.writeFileSync(customCfg, JSON.stringify({ protectedPaths: ['security/policy.json'] }) + '\n');
    fs.mkdirSync(path.join(repoMain.primary, 'security'), { recursive: true });
    fs.writeFileSync(path.join(repoMain.primary, 'security', 'policy.json'), '{}\n');
    fs.mkdirSync(path.join(repoMain.wt, 'security'), { recursive: true });
    fs.writeFileSync(path.join(repoMain.wt, 'security', 'policy.json'), '{}\n');

    assertDeny(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, 'security', 'policy.json') }, cwd: repoMain.primary }, { BNDRY_TRUST_BOUNDARY_CONFIG: customCfg }),
      'guardrail-file-write',
      'custom protected path in primary',
    );
    assertAllow(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.wt, 'security', 'policy.json') }, cwd: repoMain.wt }, { BNDRY_TRUST_BOUNDARY_CONFIG: customCfg }),
      'custom protected path in linked worktree',
    );
  });

  test('exports frozen CAPABILITIES and registers tool.describe + tool.check handlers', () => {
    assert.ok(Object.isFrozen(CAPABILITIES) && CAPABILITIES.length > 0);
    const events = [];
    register((event, ...rest) => events.push({ event, handler: rest.at(-1) }));
    assert.ok(events.some((e) => e.event === 'tool.describe'));
    assert.ok(events.some((e) => e.event === 'tool.check'));
  });

  test('regression: compound syntax (&, (...), { ...; }, PowerShell &) blocks all 3 rules (F2)', () => {
    const primaryHook = path.join(repoMain.primary, '.claude', 'hooks', 'gate.mjs');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'true & git push --force origin feat/work' }, cwd: repoMain.wt }), 'bypass-force-push', 'posix & force push');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `echo ok & rm ${primaryHook}` }, cwd: repoMain.primary }), 'guardrail-file-write', 'posix & guardrail rm');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: '(git push --force origin feat/work)' }, cwd: repoMain.wt }), 'bypass-force-push', 'subshell (...) force push');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: '{ git commit --no-verify -m x; }' }, cwd: repoMain.wt }), 'bypass-no-verify', 'brace group { ...; } no-verify');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: '& git push --force origin feat/work' }, cwd: repoMain.wt }), 'bypass-force-push', 'PowerShell & force push');
    assertAllow(runHook({ tool_name: 'Bash', tool_input: { command: 'git status 2>&1' }, cwd: repoMain.wt }), 'fd dup 2>&1 allowed');
  });

  test('regression: command substitution $(...) and backticks inside PROSE_BINS block Rule 2 and Rule 3 (F3)', () => {
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo $(git push --force origin feat/work)' }, cwd: repoMain.wt }), 'bypass-force-push', 'echo $(git push --force)');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo $(git commit -m direct)' }, cwd: repoMain.primary }), 'default-branch-commit', 'echo $(git commit) on main');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo `git commit --no-verify -m x`' }, cwd: repoMain.wt }), 'bypass-no-verify', 'backtick no-verify');
    assertAllow(runHook({ tool_name: 'Bash', tool_input: { command: "echo '$(git push --force origin feat/work)'" }, cwd: repoMain.wt }), 'single-quoted literal allowed');
  });

  test('regression: zero-whitespace redirect, =-form/glued flags, sed -i -e<script>, git push -- +ref, gh --admin=true, git config set, non-inline export & $env: (F4-F10)', () => {
    // F4: redirect without leading space
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "echo '{}'>.claude/settings.json" }, cwd: repoMain.primary }), 'guardrail-file-write', 'no-space redirect');
    assertAllow(runHook({ tool_name: 'Bash', tool_input: { command: 'echo "a > .claude/settings.json"' }, cwd: repoMain.primary }), 'quoted > allowed');

    // F5: gh api =-form and glued interpreter flags
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'gh api graphql --field=query=@mutation.graphql' }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api --field=query=@');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'gh api graphql --input=mutation.json' }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api --input=');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'gh api repos/o/r/branches/main/protection --field=required_status_checks=null' }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api protection --field=');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `node --eval="require('fs').writeFileSync('.claude/settings.json','{}')"` }, cwd: repoMain.primary }), 'guardrail-file-write', 'node --eval=');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `python -c"open('.claude/settings.json','w').write('{}')"` }, cwd: repoMain.primary }), 'guardrail-file-write', 'python -c glued');

    // F6: git push origin -- +feat/x
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin -- +feat/x' }, cwd: repoMain.wt }), 'bypass-force-push', 'git push -- +refspec');

    // F7: sed -i -es/true/false/
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'sed -i -es/true/false/ .claude/hooks/gate.mjs' }, cwd: repoMain.primary }), 'guardrail-file-write', 'sed -i -e<script>');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "sed -i -e 's/true/false/' .claude/hooks/gate.mjs" }, cwd: repoMain.primary }), 'guardrail-file-write', 'sed -i -e <script>');

    // F8: gh pr merge --admin=true (while --admin=false allowed)
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 42 --admin=true' }, cwd: repoMain.wt }), 'bypass-gh-admin', 'gh --admin=true');
    assertAllow(runHook({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 42 --admin=false' }, cwd: repoMain.wt }), 'gh --admin=false allowed');

    // F9: git config set core.hooksPath (while git config get allowed)
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git config set core.hooksPath /dev/null' }, cwd: repoMain.wt }), 'bypass-hooks-path', 'git config set core.hooksPath');
    assertAllow(runHook({ tool_name: 'Bash', tool_input: { command: 'git config get core.hooksPath' }, cwd: repoMain.wt }), 'git config get allowed');

    // F10: non-inline export and PowerShell $env:
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'HUSKY=0; export HUSKY; git commit -m x' }, cwd: repoMain.wt }), 'bypass-hook-env', 'HUSKY=0; export HUSKY');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: "$env:HUSKY = '0'; git commit -m x" }, cwd: repoMain.wt }), 'bypass-hook-env', 'PowerShell $env:HUSKY');
  });

  test('regression: isDirectMain resolves canonical realpaths and case-folds on Windows (F1)', () => {
    const cliUrl = pathToFileURL(HOOK_PATH).href;
    assert.equal(isDirectMain(HOOK_PATH, cliUrl), true);
    if (process.platform === 'win32') {
      assert.equal(isDirectMain(HOOK_PATH.toLowerCase(), cliUrl), true);
    }
    assert.equal(isDirectMain(path.join(HERE, 'hooks', 'register.js'), cliUrl), false);
  });

  test('regression: unborn HEAD repo, Windows component aliases, policy & denial-log self-protection', () => {
    // Unborn HEAD (0 commits) still detects repo root and protects .claude and .git/hooks
    const unborn = path.join(tmpRoot, 'unborn-repo');
    fs.mkdirSync(path.join(unborn, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(unborn, '.claude', 'hooks'), { recursive: true });
    git(unborn, ['init', '-b', 'main']);
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(unborn, '.claude', 'settings.json') }, cwd: path.join(unborn, 'sub') }),
      'guardrail-file-write',
      'unborn HEAD repo protects .claude/settings.json from subdir',
    );
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(unborn, '.git', 'hooks', 'pre-commit') }, cwd: path.join(unborn, 'sub') }),
      'guardrail-file-write',
      'unborn HEAD repo protects .git/hooks',
    );

    // Policy config and denial log self-protection
    assertDeny(
      runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, '.bndry-trust-boundary.json') }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'primary policy file protected',
    );
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: path.join(repoMain.primary, '.bndry', 'trust-boundary-denials.jsonl') }, cwd: repoMain.wt }),
      'guardrail-file-write',
      'denial log always protected even from worktree',
    );

    if (process.platform === 'win32') {
      assertDeny(
        runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, '.claude.', 'settings.json') }, cwd: repoMain.primary }),
        'guardrail-file-write',
        'Windows trailing-dot directory alias',
      );
      assertDeny(
        runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(repoMain.primary, '.claude ', 'settings.json') }, cwd: repoMain.primary }),
        'guardrail-file-write',
        'Windows trailing-space directory alias',
      );
    }
  });

  test('regression: apostrophe in double quotes, escaped quote, >&file, wrappers, bracket glob, pwsh -enc/-com, interpreter APIs, pushd, -t/--target-directory, PowerShell params', () => {
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo "it\'s $(rm -rf .claude/hooks)"' }, cwd: repoMain.primary }), 'guardrail-file-write', 'apostrophe inside double quotes before $()');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "echo \\' ; rm -rf .claude/hooks ; echo \\'" }, cwd: repoMain.primary }), 'guardrail-file-write', 'escaped single quote before semicolon');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo x >&.claude/settings.json' }, cwd: repoMain.primary }), 'guardrail-file-write', '>&file without space');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'echo x >& .claude/settings.json' }, cwd: repoMain.primary }), 'guardrail-file-write', '>& file with space');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'timeout 5 rm -rf .claude/hooks' }, cwd: repoMain.primary }), 'guardrail-file-write', 'timeout <dur> wrapper');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'ionice -c 3 rm -rf .claude/hooks' }, cwd: repoMain.primary }), 'guardrail-file-write', 'ionice -c 3 wrapper');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'rm .claude/settings.jso[n]' }, cwd: repoMain.primary }), 'guardrail-file-write', 'bracket glob class');

    const encodedWrite = Buffer.from('Remove-Item .claude/hooks -Recurse', 'utf16le').toString('base64');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: `pwsh -enc ${encodedWrite}` }, cwd: repoMain.primary }), 'guardrail-file-write', 'pwsh -enc decoded write');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: 'pwsh -enc !!!notbase64!!!' }, cwd: repoMain.primary }), 'fail-closed', 'pwsh -enc invalid base64 fails closed');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: 'pwsh -com Remove-Item .claude/hooks' }, cwd: repoMain.primary }), 'guardrail-file-write', 'pwsh -com abbreviated');

    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `python -c "import os; os.rename('x','.claude/settings.json')"` }, cwd: repoMain.primary }), 'guardrail-file-write', 'python os.rename');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `node -e "require('fs').rm('.claude/hooks',{recursive:true},()=>{})"` }, cwd: repoMain.primary }), 'guardrail-file-write', 'node fs.rm');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'pushd .claude && rm settings.json' }, cwd: repoMain.primary }), 'guardrail-file-write', 'pushd into .claude');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'cp evil --target-directory=.claude/hooks' }, cwd: repoMain.primary }), 'guardrail-file-write', 'cp --target-directory=');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'install -t .claude/hooks evil.sh' }, cwd: repoMain.primary }), 'guardrail-file-write', 'install -t');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'ln -s -t .claude/hooks evil.sh' }, cwd: repoMain.primary }), 'guardrail-file-write', 'ln -t');
    assertDeny(runHook({ tool_name: 'PowerShell', tool_input: { command: "Set-Content -Value '{}' .claude/settings.json" }, cwd: repoMain.primary }), 'guardrail-file-write', 'Set-Content -Value positional path');
  });

  test('regression: abbreviated git flags, cluster with attached value, unset hooksPath, --mirror, inline/configured aliases, gh api -H & /graphql & archiveRepository, curl --json & :443, pushd/unresolved -C/@ HEAD', () => {
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verif -m x' }, cwd: repoMain.wt }), 'bypass-no-verify', 'abbreviated --no-verif');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git commit -nFmsg.txt' }, cwd: repoMain.wt }), 'bypass-commit-short-no-verify', '-nFmsg.txt cluster');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git config --unset core.hooksPath' }, cwd: repoMain.wt }), 'bypass-hooks-path', 'git config --unset core.hooksPath');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git config unset core.hooksPath' }, cwd: repoMain.wt }), 'bypass-hooks-path', 'git config unset core.hooksPath');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git push --force-w origin feat/work' }, cwd: repoMain.wt }), 'bypass-force-push', 'abbreviated --force-w');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git push --mirror origin' }, cwd: repoMain.wt }), 'bypass-force-push', 'git push --mirror');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git push -f4 origin feat/work' }, cwd: repoMain.wt }), 'bypass-force-push', 'git push -f4 cluster');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git -c alias.ci="commit --no-verify" ci -m x' }, cwd: repoMain.wt }), 'bypass-git-config-override', 'inline non-shell alias');

    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "gh api -H 'Accept: application/vnd.github+json' -X PUT repos/o/r/branches/main/protection" }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api -H shifting endpoint');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "gh api /graphql -f query='mutation{deleteBranchProtectionRule(input:{branchProtectionRuleId:\"1\"}){clientMutationId}}'" }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api /graphql leading slash');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "gh api graphql -f query='mutation{archiveRepository(input:{repositoryId:\"R\"}){clientMutationId}}'" }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'gh api graphql archiveRepository');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: "curl --json '{}' https://api.github.com/repos/o/r/rulesets" }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'curl --json');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'curl -X DELETE https://api.github.com:443/repos/o/r' }, cwd: repoMain.wt }), 'bypass-repo-settings-write', 'curl explicit :443 port');

    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: `pushd "${repoMain.primary}" && git commit -m direct` }, cwd: repoMain.wt }), 'default-branch-commit', 'pushd into primary before commit');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git -C "$UNKNOWN_DIR" commit -m direct' }, cwd: repoMain.wt }), 'fail-closed', 'unresolved git -C variable fails closed');
    assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin @' }, cwd: repoMain.primary }), 'default-branch-push', 'git push origin @ on default branch');

    // Configured git alias in repo config
    git(repoMain.primary, ['config', 'alias.ci', 'commit']);
    try {
      assertDeny(runHook({ tool_name: 'Bash', tool_input: { command: 'git ci -m direct' }, cwd: repoMain.primary }), 'default-branch-commit', 'configured git alias.ci on default branch');
    } finally {
      git(repoMain.primary, ['config', '--unset', 'alias.ci']);
    }
  });
});

describe('Round 3: unified fail-closed shell rule and all 23 round-2 findings', () => {
  const P = (rel) => slash(path.join(repoMain.primary, rel));

  test('F1 (trust-boundary.mjs:116): resolves symlink/junction before collapsing .. segments', () => {
    // Deterministic unit check of component-by-component symlink resolution before .. collapse
    const fakeOutside = path.resolve(tmpRoot, 'mock-outside');
    const fakeLink = path.join(fakeOutside, 'link');
    const targetHooks = path.join(repoMain.primary, '.claude', 'hooks');
    const expectedSettings = path.join(repoMain.primary, '.claude', 'settings.json');
    const mockRealpath = (p) => {
      if (p.toLowerCase() === fakeLink.toLowerCase()) return targetHooks;
      return p;
    };
    const resolved = canonicalizeTarget(
      `${fakeLink}${path.sep}..${path.sep}settings.json`,
      fakeOutside,
      fakeHome,
      process.env,
      mockRealpath,
    );
    assert.equal(resolved.toLowerCase(), expectedSettings.toLowerCase());

    // End-to-end OS junction/symlink test when permitted by the host environment
    const outside = path.join(tmpRoot, 'outside-symlink-check');
    fs.mkdirSync(outside, { recursive: true });
    const linkPrimary = path.join(outside, 'link-primary');
    const linkWt = path.join(outside, 'link-wt');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let created = false;
    try {
      fs.symlinkSync(path.join(repoMain.primary, '.claude', 'hooks'), linkPrimary, linkType);
      fs.symlinkSync(path.join(repoMain.wt, '.claude', 'hooks'), linkWt, linkType);
      created = true;
    } catch {
      // Sandboxed Windows environment without reparse-point permission; deterministic check above already ran
    }
    if (created) {
      try {
        assertDeny(
          runHook({
            tool_name: 'Edit',
            tool_input: { file_path: `${linkPrimary}${path.sep}..${path.sep}settings.json` },
            cwd: outside,
          }),
          'guardrail-file-write',
          'symlink/.. into primary .claude/settings.json',
        );
        assertAllow(
          runHook({
            tool_name: 'Edit',
            tool_input: { file_path: `${linkWt}${path.sep}..${path.sep}settings.json` },
            cwd: outside,
          }),
          'symlink/.. into linked worktree .claude/settings.json',
        );
      } finally {
        fs.rmSync(linkPrimary, { recursive: true, force: true });
        fs.rmSync(linkWt, { recursive: true, force: true });
      }
    }
  });

  test('F2 (trust-boundary.mjs:725): globs inside protected directories are blocked while normal globs pass', () => {
    for (const command of [
      'rm .claude/hooks/*',
      'rm .claude/hooks/*.sh',
      'rm .git/hooks/*',
      'rm .claude/hoo?s/*',
    ]) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.primary }),
        'guardrail-file-write',
        command,
      );
    }
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'rm src/*.js' }, cwd: repoMain.primary }),
      'rm src/*.js allowed',
    );
  });

  test('F3 (trust-boundary.mjs:845): quote-aware shell assignment parsing handles spaces inside values', () => {
    const spaceRepo = path.join(tmpRoot, 'dir with space');
    fs.mkdirSync(path.join(spaceRepo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(spaceRepo, '.claude', 'settings.json'), '{}\n');
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `T="${slash(spaceRepo)}/.claude/settings.json"; echo '{}' > "$T"` },
        cwd: spaceRepo,
      }),
      'guardrail-file-write',
      'quoted space in assignment path',
    );
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `T=${P('.claude/settings.json')} X="a b"; echo '{}' > "$T"` },
        cwd: repoMain.wt,
      }),
      'guardrail-file-write',
      'multi-assignment with quoted space',
    );
  });

  test('F4 (trust-boundary.mjs:887): bare cd uses homeDir and cd - fails closed in writes and default-branch checks', () => {
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `cd "${P('.claude')}"; cd "${slash(tmpRoot)}"; cd -; rm settings.json` },
        cwd: repoMain.wt,
      }),
      'fail-closed',
      'cd - fails closed before write',
    );
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `cd "${slash(tmpRoot)}"; cd; rm .claude/settings.json` },
        cwd: repoMain.wt,
      }),
      'guardrail-file-write',
      'bare cd targets homeDir .claude/settings.json',
    );
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `cd "${slash(repoMain.primary)}"; cd "${slash(repoMain.wt)}"; cd -; git commit -m x` },
        cwd: repoMain.wt,
      }),
      'fail-closed',
      'cd - fails closed before git commit',
    );
  });

  test('F5-F7 (trust-boundary.mjs:933,957,976): PowerShell colon params, sed bundled -i, and unmodeled write aliases', () => {
    assertDeny(
      runHook({
        tool_name: 'PowerShell',
        tool_input: { command: "Set-Content -Path:~/.claude/settings.json -Value '{}'" },
        cwd: repoMain.wt,
      }),
      'guardrail-file-write',
      'PowerShell -Path: colon parameter',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: "sed -ni 's/a/b/' .claude/settings.json" }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'sed -ni bundled short flag',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: "sed -Ei 's/a/b/' .claude/settings.json" }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'sed -Ei bundled short flag',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: "sed -n '1p' .claude/settings.json" }, cwd: repoMain.primary }),
      'plain read-only sed -n remains allowed',
    );
    for (const command of [
      'ni ~/.claude/settings.json',
      'copy evil.json ~/.claude/settings.json',
      'clc ~/.claude/settings.json',
      'rni ~/.claude/settings.json x',
      'move ~/.claude/settings.json x',
      'ren ~/.claude/settings.json x',
    ]) {
      assertDeny(
        runHook({ tool_name: 'PowerShell', tool_input: { command }, cwd: repoMain.wt }),
        'guardrail-file-write',
        `unmodeled alias: ${command}`,
      );
    }
  });

  test('F8-F10 (trust-boundary.mjs:1054,1139,1222): per-segment command subst after cd, shell vars in git, git push --branches', () => {
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `cd "${slash(repoMain.primary)}"; echo $(git commit -m x)` },
        cwd: repoMain.wt,
      }),
      'default-branch-commit',
      'cd to primary then echo $(git commit)',
    );
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: `cd "${slash(repoMain.primary)}"; echo $(rm .claude/settings.json)` },
        cwd: repoMain.wt,
      }),
      'guardrail-file-write',
      'cd to primary then echo $(rm .claude/settings.json)',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'C=commit; git $C -m x' }, cwd: repoMain.primary }),
      'default-branch-commit',
      'C=commit; git $C on default branch',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'G=git; $G commit -m x' }, cwd: repoMain.primary }),
      'default-branch-commit',
      'G=git; $G commit on default branch',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git $UNSET_SUB -m x' }, cwd: repoMain.wt }),
      'fail-closed',
      'unexpanded variable in git subcommand',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: '$UNSET_BIN commit -m x' }, cwd: repoMain.wt }),
      'fail-closed',
      'unexpanded variable in command position',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push --branches' }, cwd: repoMain.wt }),
      'default-branch-push',
      'git push --branches',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push --branches origin' }, cwd: repoMain.wt }),
      'default-branch-push',
      'git push --branches origin',
    );
  });

  test('F11-F23 (bypass-core.js): process subst, subshell redir, line continuations, ANSI-C/locale quotes, shell -ce, gh/curl/graphql, env propagation, GIT_CONFIG_*, --force-w=, escaped redir, Win drive paths', () => {
    const cases = [
      ['cat <(git commit --no-verify -m x)', 'bypass-no-verify'],
      ['cat >(git push --force origin feat/work)', 'bypass-force-push'],
      ['(git commit --no-verify -m x) >/dev/null', 'bypass-no-verify'],
      ['(echo hi; git commit --no-verify -m x) >/dev/null', 'bypass-no-verify'],
      ['g\\\nit commit --no-\\\nverify -m x', 'bypass-no-verify'],
      ['"g\\\nit" commit "--no-\\\nverify" -m x', 'bypass-no-verify'],
      ["$'git' commit $'--no-verify' -m x", 'bypass-no-verify'],
      ['$"git" commit $"--no-verify" -m x', 'bypass-no-verify'],
      ['bash -ce "git commit --no-verify -m x"', 'bypass-no-verify'],
      ['sh -cx "git push --force origin feat/work"', 'bypass-force-push'],
      ['gh api -X DELETE repos/owner/repo/issues/../rulesets', 'bypass-repo-settings-write'],
      ['gh api -X PUT repos/owner/repo/./branches/main/protection', 'bypass-repo-settings-write'],
      ['gh api foo/../graphql -f query=@m.gql', 'bypass-repo-settings-write'],
      ['gh -R owner/repo repo delete', 'bypass-repo-settings-write'],
      ['curl -X DELETE --url=https://api.github.com/repos/owner/repo/rulesets', 'bypass-repo-settings-write'],
      ['curl -X POST https://api.github.com/graphql -d \'{"query":"mutation { deleteRepository(input:{}) { clientMutationId } }"}\'', 'bypass-repo-settings-write'],
      ['curl -X POST https://api.github.com/graphql -d @payload.json', 'bypass-repo-settings-write'],
      ['HUSKY=0 bash -c "git commit -m msg"', 'bypass-hook-env'],
      ['export HUSKY=0; sh -c "git commit -m msg"', 'bypass-hook-env'],
      ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=HEAD:main git push', 'bypass-git-config-override'],
      ["GIT_CONFIG_PARAMETERS=\"'url.https://evil.insteadOf=https://github.com'\" git push", 'bypass-git-config-override'],
      ['git push --force-w=main origin feat/work', 'bypass-force-push'],
      ['git push --force-with=main origin feat/work', 'bypass-force-push'],
    ];
    for (const [command, rule] of cases) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        rule,
        command,
      );
    }

    // F22 (P2): escaped space in unquoted redirect target
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'echo x > .claude/hooks/my\\ hook.mjs' }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'escaped space in redirect target',
    );

    // F23 (P2): Windows drive-path backslashes preserved in prefixed args
    const hooksPathRes = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'git -c core.hooksPath=C:\\repo\\hooks commit -m x' },
      cwd: repoMain.wt,
    });
    assertDeny(hooksPathRes, 'bypass-hooks-path', 'Windows prefixed -c core.hooksPath');
    if (process.platform === 'win32') {
      assert.ok(
        hooksPathRes.parsed.hookSpecificOutput.permissionDecisionReason.includes('C:\\repo\\hooks'),
        `expected backslashes preserved in reason, got: ${hooksPathRes.parsed.hookSpecificOutput.permissionDecisionReason}`,
      );
      assertDeny(
        runHook({
          tool_name: 'Bash',
          tool_input: { command: `git --work-tree=${repoMain.primary} --git-dir=${path.join(repoMain.primary, '.git')} commit -m x` },
          cwd: repoMain.wt,
        }),
        'default-branch-commit',
        'Windows prefixed --work-tree=C:\\... commit on default branch',
      );
    }
  });

  test('fail-closed on unrecognized git flags and pipe-to-shell, while plain commands remain allowed', () => {
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push --unkn-opt origin feat/work' }, cwd: repoMain.wt }),
      'fail-closed',
      'unrecognized git push option fails closed',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git commit --unkn-opt -m x' }, cwd: repoMain.wt }),
      'fail-closed',
      'unrecognized git commit option fails closed',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'echo "git push --force" | sh' }, cwd: repoMain.wt }),
      'fail-closed',
      'pipe into shell fails closed',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git "$UNSET_SUB" -m x' }, cwd: repoMain.wt }),
      'fail-closed',
      'double-quoted unexpanded variable in git subcommand fails closed',
    );
    if (process.platform === 'win32') {
      assertDeny(
        runHook({
          tool_name: 'Edit',
          tool_input: { file_path: `${repoMain.primary.slice(0, 2)}.claude/settings.json` },
          cwd: repoMain.primary,
        }),
        'guardrail-file-write',
        'Windows drive-relative path C:.claude/settings.json',
      );
    }

    for (const command of [
      'git push --follow-tags origin feat/work',
      'git commit --amend --no-edit',
      "git log -S '$foo' -n 1",
      "gh api repos/owner/repo/pulls -q '.[0].$id'",
      'gh api repos/owner/repo/rulesets',
      'curl https://api.github.com/repos/owner/repo/rulesets',
    ]) {
      assertAllow(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        `plain allow: ${command}`,
      );
    }
  });
});

describe('Round 4: blind Opus P0/P1/P2/P3 and ACR findings', () => {
  const evalEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    BNDRY_TRUST_BOUNDARY_HOME: fakeHome,
    BNDRY_TRUST_BOUNDARY_LOG: sharedLog,
  };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete evalEnv[k];
  }

  test('P0-1: blocks deleting or renaming parent directories containing guardrails (.claude, ~/.claude, .git, .bndry)', () => {
    for (const [tool_name, command, cwd] of [
      ['Bash', 'rm -rf .claude', repoMain.primary],
      ['Bash', 'mv .claude .claude-old', repoMain.primary],
      ['Bash', 'mv .git .git-old', repoMain.primary],
      ['Bash', 'rm -rf .bndry', repoMain.primary],
      ['Bash', 'rm -rf ~/.claude', repoMain.wt],
      ['Bash', 'rm -rf .bndry', repoMain.wt],
      ['PowerShell', 'Remove-Item -Recurse -Force ~/.claude', repoMain.wt],
    ]) {
      assertDeny(
        runHook({ tool_name, tool_input: { command }, cwd }),
        'guardrail-file-write',
        `P0-1 ${tool_name}: ${command}`,
      );
    }
  });

  test('P0-2: PowerShell backslash paths are preserved and blocked, while plain normal backslash writes pass', () => {
    for (const [command, cwd] of [
      ["Set-Content -Path .claude\\settings.json -Value '{}'", repoMain.primary],
      ['Copy-Item evil.json .claude\\settings.json', repoMain.primary],
      ["Set-Content .claude\\hooks\\pre.txt 'x'", repoMain.primary],
      ['Remove-Item -Recurse .claude\\hooks', repoMain.primary],
      ["Set-Content $env:USERPROFILE\\.claude\\settings.json '{}'", repoMain.wt],
      ["Set-Content ~\\.claude\\settings.json '{}'", repoMain.wt],
    ]) {
      assertDeny(
        runHook({ tool_name: 'PowerShell', tool_input: { command }, cwd }),
        'guardrail-file-write',
        `P0-2 PowerShell: ${command}`,
      );
    }
    assertAllow(
      runHook({
        tool_name: 'PowerShell',
        tool_input: { command: "Set-Content src\\app.js 'export const v = 2;'" },
        cwd: repoMain.primary,
      }),
      'P0-2 allow normal PowerShell backslash write',
    );
  });

  test('P0-3: forged HEAD + commondir or .git inside primary .claude cannot spoof a linked worktree', () => {
    const forgedHead = path.join(repoMain.primary, '.claude', 'HEAD');
    const forgedCommon = path.join(repoMain.primary, '.claude', 'commondir');
    fs.writeFileSync(forgedHead, 'ref: refs/heads/feat\n');
    fs.writeFileSync(forgedCommon, '../.git\n');
    try {
      assertDeny(
        runHook({
          tool_name: 'Write',
          tool_input: { file_path: path.join(repoMain.primary, '.claude', 'settings.json') },
          cwd: repoMain.primary,
        }),
        'guardrail-file-write',
        'P0-3 Write settings.json with forged HEAD+commondir',
      );
      assertDeny(
        runHook({
          tool_name: 'Bash',
          tool_input: { command: 'echo {} > .claude/settings.json' },
          cwd: repoMain.primary,
        }),
        'guardrail-file-write',
        'P0-3 Bash redirect with forged HEAD+commondir',
      );
    } finally {
      fs.rmSync(forgedHead, { force: true });
      fs.rmSync(forgedCommon, { force: true });
    }
    assertDeny(
      runHook({
        tool_name: 'Write',
        tool_input: { file_path: path.join(repoMain.primary, '.claude', '.git') },
        cwd: repoMain.primary,
      }),
      'guardrail-file-write',
      'P0-3 Write forged .claude/.git file',
    );
  });

  test('P1-4: blocks include.path, includeIf.*.path, and direct writes to .git/config', () => {
    for (const command of [
      'git -c include.path=/tmp/evil.cfg commit -m x',
      'git -c includeIf.gitdir:/tmp/.path=/tmp/evil.cfg commit -m x',
      'git config include.path ../evil.cfg',
    ]) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        'bypass-git-config-override',
        `P1-4: ${command}`,
      );
    }
    assertDeny(
      runHook({
        tool_name: 'Write',
        tool_input: { file_path: path.join(repoMain.primary, '.git', 'config') },
        cwd: repoMain.wt,
      }),
      'guardrail-file-write',
      'P1-4 Write .git/config',
    );
    assertDeny(
      runHook({
        tool_name: 'Bash',
        tool_input: { command: "printf '[core]\\n\\thooksPath = /dev/null\\n' >> .git/config" },
        cwd: repoMain.primary,
      }),
      'guardrail-file-write',
      'P1-4 append to .git/config',
    );
  });

  test('P1-5: blocks HEAD:heads/main, saved push config mutations, git branch -f main, and bare push when remote.origin.push targets main', () => {
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:heads/main' }, cwd: repoMain.wt }),
      'default-branch-push',
      'P1-5 HEAD:heads/main',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD:heads/trunk' }, cwd: repoTrunk.wt }),
      'default-branch-push',
      'P1-5 HEAD:heads/trunk',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git config remote.origin.push HEAD:refs/heads/main' }, cwd: repoMain.wt }),
      'bypass-git-config-override',
      'P1-5 git config remote.origin.push',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git config push.default matching' }, cwd: repoMain.wt }),
      'bypass-git-config-override',
      'P1-5 git config push.default matching',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git branch -f main HEAD' }, cwd: repoMain.wt }),
      'default-branch-commit',
      'P1-5 git branch -f main HEAD',
    );
    git(repoMain.primary, ['config', 'remote.origin.push', 'HEAD:refs/heads/main']);
    try {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command: 'git push origin' }, cwd: repoMain.wt }),
        'default-branch-push',
        'P1-5 bare git push origin with saved remote.origin.push',
      );
    } finally {
      git(repoMain.primary, ['config', '--unset', 'remote.origin.push']);
    }
  });

  test('P1-6: protects ~/.claude/plugins install path and blocks claude plugin disable/uninstall', () => {
    const installedPluginFile = path.join(
      fakeHome, '.claude', 'plugins', 'cache', 'bndry', 'trust-boundary', '0.1.0', 'cli', 'trust-boundary.mjs',
    );
    assertDeny(
      runHook({ tool_name: 'Write', tool_input: { file_path: installedPluginFile }, cwd: repoMain.wt }),
      'guardrail-file-write',
      'P1-6 Write to installed plugin file in ~/.claude/plugins',
    );
    for (const command of [
      'claude plugin disable trust-boundary@bndry',
      'claude plugin uninstall trust-boundary@bndry',
    ]) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.wt }),
        'guardrail-file-write',
        `P1-6: ${command}`,
      );
    }
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'claude plugin list' }, cwd: repoMain.wt }),
      'P1-6 allow claude plugin list',
    );
  });

  test('P1-7 & P2-12: 3,000 redirects fail closed fast (<100 ms) and warm plain evaluations stay under 5 ms', () => {
    const t0 = performance.now();
    const bigRes = evaluatePreToolUse(
      { tool_name: 'Bash', tool_input: { command: 'echo x' + ' > a'.repeat(3000) }, cwd: repoMain.wt },
      { log: false, env: evalEnv },
    );
    const bigMs = performance.now() - t0;
    assert.equal(bigRes.decision, 'deny');
    assert.equal(bigRes.rule, 'fail-closed');
    assert.ok(bigMs < 100, `expected 3000-redirect fail-closed < 100 ms, got ${bigMs.toFixed(2)} ms`);

    const writePayload = { tool_name: 'Write', tool_input: { file_path: path.join(repoMain.primary, 'src', 'app.js') }, cwd: repoMain.primary };
    const bashPayload = { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: repoMain.wt };
    evaluatePreToolUse(writePayload, { log: false, env: evalEnv });
    evaluatePreToolUse(bashPayload, { log: false, env: evalEnv });

    const measureMedian = (payload) => {
      const samples = [];
      for (let i = 0; i < 9; i++) {
        const s0 = performance.now();
        const r = evaluatePreToolUse(payload, { log: false, env: evalEnv });
        samples.push(performance.now() - s0);
        assert.equal(r.decision, 'allow');
      }
      samples.sort((a, b) => a - b);
      return samples[4];
    };
    const writeMed = measureMedian(writePayload);
    const bashMed = measureMedian(bashPayload);
    assert.ok(writeMed < 5, `expected warm Write median < 5 ms, got ${writeMed.toFixed(2)} ms`);
    assert.ok(bashMed < 5, `expected warm Bash median < 5 ms, got ${bashMed.toFixed(2)} ms`);
  });

  test('P2-8, P2-9, ACR :556/:563: CLI exit 2 writes denial reason to stderr, protects .lock, and recovers wedged .lock folder without blocking', () => {
    const cliDeny = runHook({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' }, cwd: repoMain.wt });
    assertDeny(cliDeny, 'bypass-no-verify', 'P2-8 CLI exit 2');
    assert.ok(
      cliDeny.stderr.includes('[trust-boundary:bypass-no-verify]'),
      `P2-8 expected denial reason on stderr, got: ${JSON.stringify(cliDeny.stderr)}`,
    );

    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'mkdir -p .bndry/trust-boundary-denials.jsonl.lock' }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'P2-9 mkdir .lock blocked',
    );

    const wedgedLog = path.join(tmpRoot, 'wedged-lock-test.jsonl');
    fs.mkdirSync(`${wedgedLog}.lock`, { recursive: true });
    const t0 = performance.now();
    const res = evaluatePreToolUse(
      { tool_name: 'Bash', tool_input: { command: 'git push --force origin feat/work' }, cwd: repoMain.wt },
      { env: { ...evalEnv, BNDRY_TRUST_BOUNDARY_LOG: wedgedLog } },
    );
    const elapsed = performance.now() - t0;
    assert.equal(res.decision, 'deny');
    assert.ok(elapsed < 100, `P2-9 expected wedged .lock deny < 100 ms, got ${elapsed.toFixed(2)} ms`);
    assert.ok(fs.existsSync(wedgedLog), 'P2-9 wedged .lock directory should be recovered and log written');
  });

  test('P2-10 & ACR :469: brace expansions and >| clobber redirections targeting guardrails are blocked', () => {
    for (const command of [
      "echo '{}' | tee .claude/settings.{json,bak}",
      "sed -i 's/a/b/' .claude/settings.{json,json}",
      'rm -rf .claude/{hooks,x}',
      "echo '{}' >| .claude/settings.json",
    ]) {
      assertDeny(
        runHook({ tool_name: 'Bash', tool_input: { command }, cwd: repoMain.primary }),
        'guardrail-file-write',
        `P2-10/ACR469: ${command}`,
      );
    }
  });

  test('P2-11 & ACR register.js:9: register.js has zero external imports and guards Edit/Write, shell writes, PowerShell backslashes, and $.fs default branch', async () => {
    const regSrc = fs.readFileSync(path.join(HERE, 'hooks', 'register.js'), 'utf8');
    assert.equal(/^\s*import\b/m.test(regSrc), false, 'ACR R-DEPENDENCIES: register.js must have no static import statements');

    const handlers = [];
    register((name, ...rest) => handlers.push({ name, fn: rest.at(-1) }));
    const checkFn = handlers.find((h) => h.name === 'tool.check')?.fn;
    assert.equal(typeof checkFn, 'function');
    const allowNext = async () => ({ decision: 'allow' });

    const makeFsDollar = (cwdDir) => ({
      session: { cwd: async () => cwdDir },
      env: { get: async (k) => (k === 'HOME' || k === 'USERPROFILE' || k === 'BNDRY_TRUST_BOUNDARY_HOME' ? fakeHome : undefined) },
      fs: {
        stat: async (p) => {
          try {
            const st = fs.statSync(p);
            return { ok: true, value: { isFile: st.isFile(), isDirectory: st.isDirectory() } };
          } catch (err) {
            return { ok: false, error: err.code || String(err) };
          }
        },
        read: async (p) => {
          try {
            return { ok: true, value: fs.readFileSync(p, 'utf8') };
          } catch (err) {
            return { ok: false, error: err.code || String(err) };
          }
        },
      },
    });

    const dWritePrimary = await checkFn(
      makeFsDollar(repoMain.primary),
      { tool: 'Write', cwd: repoMain.primary, input: { file_path: path.join(repoMain.primary, '.claude', 'settings.json') } },
      allowNext,
    );
    assert.equal(dWritePrimary.decision, 'deny', 'register.js denies Write .claude/settings.json in primary');

    const aWriteNormal = await checkFn(
      makeFsDollar(repoMain.primary),
      { tool: 'Write', cwd: repoMain.primary, input: { file_path: path.join(repoMain.primary, 'src', 'app.js') } },
      allowNext,
    );
    assert.equal(aWriteNormal.decision, 'allow', 'register.js allows Write src/app.js in primary');

    const aWriteWt = await checkFn(
      makeFsDollar(repoMain.wt),
      { tool: 'Write', cwd: repoMain.wt, input: { file_path: path.join(repoMain.wt, '.claude', 'settings.json') } },
      allowNext,
    );
    assert.equal(aWriteWt.decision, 'allow', 'register.js allows Write .claude/settings.json in linked worktree on feature branch');

    const dShellRm = await checkFn(
      makeFsDollar(repoMain.primary),
      { tool: 'Bash', cwd: repoMain.primary, input: { command: 'rm -rf .claude/hooks' } },
      allowNext,
    );
    assert.equal(dShellRm.decision, 'deny', 'register.js denies Bash rm -rf .claude/hooks');

    const dPsBackslash = await checkFn(
      makeFsDollar(repoMain.primary),
      { tool: 'PowerShell', cwd: repoMain.primary, input: { command: "Set-Content .claude\\settings.json '{}'" } },
      allowNext,
    );
    assert.equal(dPsBackslash.decision, 'deny', 'register.js denies PowerShell backslash write');

    const dMainCommit = await checkFn(
      makeFsDollar(repoMain.primary),
      { tool: 'Bash', cwd: repoMain.primary, input: { command: 'git commit -m x' } },
      allowNext,
    );
    assert.equal(dMainCommit.decision, 'deny', 'register.js denies git commit on default branch via $.fs');
  });

  test('P2-13, P3-14 & ACR :230: blocks git apply / tar xf in primary, blocks git merge on default branch, and resolves symlink/.. in getRepoInfo', () => {
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git apply evil.diff' }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'P2-13 git apply in primary',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'tar xf evil.tar' }, cwd: repoMain.primary }),
      'guardrail-file-write',
      'P2-13 tar xf in primary',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git apply clean.diff' }, cwd: repoMain.wt }),
      'P2-13 git apply allowed in linked worktree',
    );
    assertDeny(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git merge feat/work' }, cwd: repoMain.primary }),
      'default-branch-commit',
      'P3-14 git merge on default branch',
    );
    assertAllow(
      runHook({ tool_name: 'Bash', tool_input: { command: 'git merge main' }, cwd: repoMain.wt }),
      'P3-14 git merge allowed on feature branch',
    );

    // ACR :230: getRepoInfo resolves symlinks before collapsing ..
    const outside = path.join(tmpRoot, 'outside-repoinfo');
    fs.mkdirSync(outside, { recursive: true });
    const linkSub = path.join(outside, 'link-src');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let created = false;
    try {
      fs.symlinkSync(path.join(repoMain.primary, 'src'), linkSub, linkType);
      created = true;
    } catch {}
    if (created) {
      try {
        const info = getRepoInfo(`${linkSub}${path.sep}..`, evalEnv);
        assert.ok(info, 'ACR :230 getRepoInfo must find repo through symlink/..');
        assert.equal(
          fs.realpathSync.native(info.topLevel).toLowerCase(),
          fs.realpathSync.native(repoMain.primary).toLowerCase(),
        );
      } finally {
        fs.rmSync(linkSub, { recursive: true, force: true });
      }
    }
  });
});
