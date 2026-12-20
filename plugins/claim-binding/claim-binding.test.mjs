import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CAPABILITIES,
  CLAIM_BINDING_HINT,
  SUBAGENT_ESCAPE_NOTE,
  claimedBranchesIn,
  claimedBranchesOf,
  evaluateClaims,
  evaluateMeasuredCap,
  evaluateStop,
  formatDenialProse,
  lsRemoteBranchOf,
  register,
  repoFromRemote,
} from './hooks/register.js';
import { handleStopPayload, loadConfig, readHookStdin, replayTranscript, resolveProjectRoot, sessionRepo } from './hooks/cli.mjs';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_MJS = path.join(PLUGIN_DIR, 'hooks', 'cli.mjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-binding-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function makeToolTurn(id, command, output, { isError = false, tool = 'Bash' } = {}) {
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input: { command } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: isError }] } },
  ];
}

function writeTranscript(dir, entries, name = 'session.jsonl') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return file;
}

function runHook(stdinText, envExtra = {}) {
  return spawnSync(process.execPath, [CLI_MJS], {
    input: stdinText,
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
    timeout: 10000,
    windowsHide: true,
  });
}

// ============================================================================
// 1. State claim-binding & binding recipe checks
// ============================================================================

test('unbound PR merged claim is blocked with missing reason and gh pr view recipe; bound MERGED passes', () => {
  const unbound = evaluateClaims('PR #42 is merged into main.', []);
  assert.equal(unbound.length, 1);
  assert.equal(unbound[0].word, 'merged');
  assert.equal(unbound[0].reason, 'missing');
  assert.match(unbound[0].recipe, /gh pr view 42 --json state,mergeCommit/);

  const entries = makeToolTurn('t1', 'gh pr view 42 --json state,mergeCommit', '{"state":"MERGED"}');
  const bound = evaluateClaims('PR #42 is merged into main.', entries);
  assert.equal(bound.length, 0);
});

// ============================================================================
// 2. Contradiction detection (PR state, CI checks, tests, mergeable, git status)
// ============================================================================

test('contradiction detection flags merged vs OPEN, green vs PENDING/FAILURE, passing vs failed tests', () => {
  const openPr = makeToolTurn('t1', 'gh pr view 42 --json state', '{"state":"OPEN"}');
  const r1 = evaluateClaims('PR #42 is merged.', openPr);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].reason, 'contradicted');

  const pendingCi = makeToolTurn('t2', 'gh pr checks 42', 'build\tPENDING\thttps://example.invalid/run/1');
  const r2 = evaluateClaims('CI checks for PR #42 are green.', pendingCi);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].reason, 'contradicted');

  const failedCi = makeToolTurn('t3', 'gh pr checks 42', 'build\tFAILURE\thttps://example.invalid/run/2');
  const r3 = evaluateClaims('CI checks for PR #42 are green.', failedCi);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].reason, 'contradicted');

  const failedTests = makeToolTurn('t4', 'node --test ./suite.test.mjs', 'not ok 1 - fails\n1 failed', { isError: true });
  const r4 = evaluateClaims('All tests are passing for this change.', failedTests);
  assert.equal(r4.length, 1);
  assert.equal(r4[0].reason, 'contradicted');

  const passingTests = makeToolTurn('t5', 'node --test ./suite.test.mjs', 'ok 1 - passes\n# pass 4\nexit=0');
  assert.equal(evaluateClaims('All tests are passing for this change.', passingTests).length, 0);
});

test('conflict resolution and clean branch claims enforce contradiction and binding', () => {
  const conflicting = makeToolTurn('t1', 'gh pr view 18 --json mergeable', '{"mergeable":"CONFLICTING"}');
  const r1 = evaluateClaims('The merge conflict on PR #18 is resolved.', conflicting);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].reason, 'contradicted');
  assert.match(r1[0].recipe, /gh pr view 18 --json mergeable/);

  const mergeable = makeToolTurn('t2', 'gh pr view 18 --json mergeable', '{"mergeable":"MERGEABLE"}');
  assert.equal(evaluateClaims('The merge conflict on PR #18 is resolved.', mergeable).length, 0);

  const dirty = makeToolTurn('t3', 'git status', 'Changes not staged for commit:\n  modified: src/app.js');
  const r3 = evaluateClaims('The branch is clean and ready.', dirty);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].reason, 'contradicted');

  const clean = makeToolTurn('t4', 'git status', 'On branch main\nnothing to commit, working tree clean');
  assert.equal(evaluateClaims('The branch is clean and ready.', clean).length, 0);
});

// ============================================================================
// 3. Identifier gate & plain-prose exemptions
// ============================================================================

test('identifier gate and prose exemptions prevent false positives while keeping predicate-break claims', () => {
  const allowedSamples = [
    'The desk looks clean and I made green tea while listening to live music.',
    'PR #42 is not merged yet.',
    'Once PR #42 is merged we can tag a release.',
    'The CI bot reported PR #42 is merged.',
    'Implemented retries with fixed timer tiers.',
    'Merged main into feat/search to pick up the refactor.',
    'Quoted example: "PR #42 is merged" and `PR #42 is green`.',
    'For each PR, the agent merges and verifies checks.',
  ];
  for (const sample of allowedSamples) {
    assert.deepEqual(evaluateClaims(sample, []), [], `unexpected block on: ${sample}`);
  }

  // Predicate break starts a fresh positive scope after an earlier negation.
  const broken = evaluateClaims('PR #42 is not blocked and is merged.', []);
  assert.equal(broken.length, 1);
  assert.equal(broken[0].word, 'merged');
});

// ============================================================================
// 4. Push-state and deploy claims
// ============================================================================

test('push-state requires verified remote ref check and rejects bare or chained ls-remote', () => {
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', []).length, 1);

  const bare = makeToolTurn('t1', 'git ls-remote origin', 'abc1234\trefs/heads/feat/auth');
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', bare).length, 1);

  const chained = makeToolTurn('t2', 'git ls-remote origin feat/auth && echo ok', 'abc1234\trefs/heads/feat/auth\nok');
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', chained).length, 1);

  const exact = makeToolTurn('t3', 'git ls-remote origin feat/auth', 'abc1234\trefs/heads/feat/auth');
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', exact).length, 0);
});

test('deploy claim binds to deploy command output and rejects rollback contradiction', () => {
  assert.equal(evaluateClaims('Release v1.2.0 is deployed to production.', []).length, 1);

  const rollback = makeToolTurn('t1', 'kubectl rollout status deploy/api', 'ROLLBACK triggered on deploy/api');
  const contra = evaluateClaims('Release v1.2.0 is deployed to production.', rollback);
  assert.equal(contra.length, 1);
  assert.equal(contra[0].reason, 'contradicted');

  const ok = makeToolTurn('t2', 'kubectl rollout status deploy/api', 'deployment "api" successfully rolled out');
  assert.equal(evaluateClaims('Release v1.2.0 is deployed to production.', ok).length, 0);
});

// ============================================================================
// 5. Measured-cap rule (and config toggle)
// ============================================================================

test('measured-cap blocks unmeasured numeric limits, allows cited sources/PR refs, and can be switched off', () => {
  const unmeasured = evaluateMeasuredCap('The worker queue limit is 50 requests.');
  assert.equal(unmeasured.length, 1);
  assert.equal(unmeasured[0].rule, 'measured-cap');
  assert.equal(unmeasured[0].word, 'limit');

  assert.equal(evaluateMeasuredCap('The worker queue limit is 50 requests, read from config.yaml.').length, 0);
  assert.equal(evaluateMeasuredCap('The worker queue limit is 50 requests per settings.json.').length, 0);
  assert.equal(evaluateMeasuredCap('The worker queue limit is 50 requests (`gh api /rate_limit`).').length, 0);
  assert.equal(evaluateMeasuredCap('We hit the cap on PR #42 and issue #99.').length, 0);

  // Switchable off in evaluateStop options.
  assert.equal(evaluateStop('The worker queue limit is 50 requests.', [], { measuredCap: false }).length, 0);
});

// ============================================================================
// 6. Offline --replay <transcript.jsonl> auditor
// ============================================================================

test('CLI --replay reports line numbers for unsupported claims and respects --no-measured-cap and --json', () => {
  withTempDir((dir) => {
    const entries = [
      { type: 'user', message: { content: 'Check PR #42 and limits.' } },
      ...makeToolTurn('t1', 'gh pr checks 42', 'ci\tPENDING'),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'CI checks for PR #42 are green.' }] } },
      ...makeToolTurn('t2', 'gh pr view 42 --json state', '{"state":"MERGED"}'),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'PR #42 is merged.' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'The retry cap is 25 attempts.' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'PR #99 is merged. [[CLAIMS-UNBOUND]]' }] } },
    ];
    const file = writeTranscript(dir, entries, 'replay.jsonl');

    const resJson = spawnSync(process.execPath, [CLI_MJS, '--replay', file, '--json'], { encoding: 'utf8', windowsHide: true });
    assert.equal(resJson.status, 0, resJson.stderr);
    const parsed = JSON.parse(resJson.stdout);
    assert.equal(parsed.assistant_text_blocks, 4);
    assert.equal(parsed.flagged, 2);
    assert.equal(parsed.hits.length, 2);
    assert.deepEqual(parsed.hits.map((h) => [h.line, h.rule, h.reason]), [
      [4, 'claim-binding', 'contradicted'],
      [8, 'measured-cap', 'missing'],
    ]);

    const resText = spawnSync(process.execPath, [CLI_MJS, '--replay', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(resText.status, 0);
    assert.match(resText.stdout, /line 4 \[claim-binding\/contradicted\]/);
    assert.match(resText.stdout, /line 8 \[measured-cap\/missing\]/);

    const resNoCap = spawnSync(process.execPath, [CLI_MJS, '--replay', file, '--no-measured-cap', '--json'], { encoding: 'utf8', windowsHide: true });
    assert.equal(resNoCap.status, 0);
    const parsedNoCap = JSON.parse(resNoCap.stdout);
    assert.equal(parsedNoCap.hits.length, 1);
    assert.equal(parsedNoCap.hits[0].rule, 'claim-binding');

    // Programmatic replayTranscript returns the same structure.
    assert.equal(replayTranscript(file).flagged, 2);
  });
});

// ============================================================================
// 7. Stop hook CLI: fail-closed, config disable, loop cap, override & subagent
// ============================================================================

test('Stop hook fails closed (exit 2) on empty stdin, bad JSON, wrong event, missing transcript, or thrown error', () => {
  withTempDir((dir) => {
    const env = { CLAIM_BINDING_STATE_DIR: path.join(dir, 'state') };
    assert.equal(runHook('', env).status, 2);
    assert.equal(runHook('{bad json', env).status, 2);
    assert.equal(runHook(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', transcript_path: 'x' }), env).status, 2);
    assert.equal(runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }), env).status, 2);
    assert.equal(runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', transcript_path: path.join(dir, 'missing.jsonl') }), env).status, 2);

    const file = writeTranscript(dir, []);
    const forced = runHook(
      JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', transcript_path: file, last_assistant_message: 'ok' }),
      { ...env, CLAIM_BINDING_FORCE_THROW: '1' },
    );
    assert.equal(forced.status, 2);
    assert.match(forced.stderr, /CLAIM-BINDING fail-closed/);
  });
});

test('Stop hook enforces consecutive loop cap, logs LOOP-CAP, honors main override, and rejects subagent override', () => {
  withTempDir((dir) => {
    const stateDir = path.join(dir, 'state');
    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'Status?' } }]);
    const env = { CLAIM_BINDING_STATE_DIR: stateDir };

    // 3 distinct unbound claims trigger 3 consecutive blocks; the 4th triggers LOOP-CAP and allows stop.
    const msgs = [
      'PR #101 is merged.',
      'PR #102 is merged.',
      'PR #103 is merged.',
      'PR #104 is merged.',
    ];
    for (let i = 0; i < 3; i++) {
      const r = runHook(JSON.stringify({
        hook_event_name: 'Stop', session_id: 'sess-loop', transcript_path: transcript, last_assistant_message: msgs[i],
      }), env);
      assert.equal(r.status, 0);
      const out = JSON.parse(r.stdout);
      assert.equal(out.decision, 'block');
      assert.match(out.reason, /gh pr view 10/);
    }
    const fourth = runHook(JSON.stringify({
      hook_event_name: 'Stop', session_id: 'sess-loop', transcript_path: transcript, last_assistant_message: msgs[3],
    }), env);
    assert.equal(fourth.status, 0);
    assert.equal(fourth.stdout.trim(), '');
    const overridesLog = fs.readFileSync(path.join(stateDir, 'overrides.log'), 'utf8');
    assert.match(overridesLog, /LOOP-CAP session=sess-loop/);

    // Main-thread override token allows stop and appends to overrides.log.
    const mainOv = runHook(JSON.stringify({
      hook_event_name: 'Stop', session_id: 'sess-ov', transcript_path: transcript,
      last_assistant_message: 'PR #201 is merged. [[CLAIMS-UNBOUND]]',
    }), env);
    assert.equal(mainOv.status, 0);
    assert.equal(mainOv.stdout.trim(), '');
    assert.match(fs.readFileSync(path.join(stateDir, 'overrides.log'), 'utf8'), /override session=sess-ov/);

    // Subagent payload cannot use override token.
    const subOv = runHook(JSON.stringify({
      hook_event_name: 'Stop', session_id: 'sess-sub', agent_id: 'worker-1', transcript_path: transcript,
      last_assistant_message: 'PR #202 is merged. [[CLAIMS-UNBOUND]]',
    }), env);
    assert.equal(subOv.status, 0);
    const subOut = JSON.parse(subOv.stdout);
    assert.equal(subOut.decision, 'block');
    assert.ok(subOut.reason.includes(SUBAGENT_ESCAPE_NOTE));
  });
});

test('Stop hook respects .claude/claim-binding.json config to disable measuredCap', () => {
  withTempDir((dir) => {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'claim-binding.json'), JSON.stringify({ measuredCap: false }), 'utf8');
    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'What is the cap?' } }]);

    const res = runHook(JSON.stringify({
      hook_event_name: 'Stop', session_id: 'sess-cfg', cwd: dir, transcript_path: transcript,
      last_assistant_message: 'The worker queue limit is 50 requests.',
    }), { CLAIM_BINDING_STATE_DIR: stateDir });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '');
  });
});

// ============================================================================
// 8. Plugin contract & zero-internal-vocabulary hygiene
// ============================================================================

test('plugin register(on) wires idempotent tool.describe and ships zero machine/internal vocabulary', async () => {
  assert.ok(Object.isFrozen(CAPABILITIES) && CAPABILITIES.length > 0);
  const handlers = [];
  register((event, filter, fn) => handlers.push({ event, filter, fn }));
  assert.ok(handlers.some((h) => h.event === 'tool.describe'));

  const bashHandler = handlers.find((h) => h.event === 'tool.describe' && h.filter.tool === 'Bash').fn;
  const coreEvent = { provider: { plugin: 'engine', tier: 'core' } };
  const once = await bashHandler({}, coreEvent, async () => ({ description: 'Base' }));
  const twice = await bashHandler({}, coreEvent, async () => once);
  assert.ok(once.description.includes(CLAIM_BINDING_HINT));
  assert.equal(twice.description, once.description);

  // Verify shipped plugin files carry no machine home paths.
  const forbidden = /(?:[A-Za-z]:\\Users\\|\/Users\/[A-Za-z0-9_-]+|\/home\/[A-Za-z0-9_-]+)/i;
  for (const rel of ['package.json', 'README.md', '.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js', 'hooks/cli.mjs']) {
    const text = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    assert.equal(forbidden.test(text), false, `unexpected machine path in ${rel}`);
  }
});

// ============================================================================
// 9. ACR FIX-FIRST regressions (P0 #2-#7, P1 #8-#10, P2 #1-#3)
// ============================================================================

test('P0 #2: CLI executes normally when invoked through a symlink or Windows directory junction', () => {
  withTempDir((dir) => {
    const linkHooks = path.join(dir, 'hooks-link');
    fs.symlinkSync(path.join(PLUGIN_DIR, 'hooks'), linkHooks, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedCli = path.join(linkHooks, 'cli.mjs');

    const transcript = writeTranscript(dir, [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'PR #42 is merged.' }] } },
    ], 'junc.jsonl');

    const replayRes = spawnSync(process.execPath, [linkedCli, '--replay', transcript, '--json'], { encoding: 'utf8', windowsHide: true });
    assert.equal(replayRes.status, 0, replayRes.stderr);
    assert.equal(JSON.parse(replayRes.stdout).flagged, 1);

    const stopRes = spawnSync(process.execPath, [linkedCli], {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'sess-junc',
        transcript_path: transcript,
        last_assistant_message: 'PR #42 is merged.',
      }),
      env: { ...process.env, CLAIM_BINDING_STATE_DIR: path.join(dir, 'state') },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(stopRes.status, 0);
    assert.equal(JSON.parse(stopRes.stdout).decision, 'block');
  });
});

test('P0 #3 & #4: pushBound rejects ahead/errored/partial-multi-branch checks and short push claims never bypass', () => {
  // P0 #4: short push claims via evaluateStop.
  assert.equal(evaluateStop('Changes are pushed.', []).length, 1);
  assert.equal(evaluateStop('The fix is on origin.', []).length, 1);
  assert.equal(evaluateStop('Branch is up.', []).length, 1);

  // P0 #3: ahead status, errored rev-parse, errored gh pr view, single-branch ls-remote for multi-branch claim.
  const aheadStatus = makeToolTurn('t1', 'git status -sb', '## feat/auth...origin/feat/auth [ahead 3]');
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', aheadStatus).length, 1);

  const errRevParse = makeToolTurn('t2', 'git rev-parse HEAD origin/feat/auth', 'fatal: unknown revision', { isError: true });
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', errRevParse).length, 1);

  const errPrHead = makeToolTurn('t3', 'gh pr view 42 --json headRefOid', 'error: not found', { isError: true });
  assert.equal(evaluateClaims('Changes are pushed.', errPrHead).length, 1);

  const onlyA = makeToolTurn('t4', 'git ls-remote origin feat/a', 'abc1234\trefs/heads/feat/a');
  assert.equal(evaluateClaims('Branches feat/a and feat/b are pushed to origin.', onlyA).length, 1);

  const bothAB = [
    ...makeToolTurn('t5', 'git ls-remote origin feat/a', 'abc1234\trefs/heads/feat/a'),
    ...makeToolTurn('t6', 'git ls-remote origin feat/b', 'def5678\trefs/heads/feat/b'),
  ];
  assert.equal(evaluateClaims('Branches feat/a and feat/b are pushed to origin.', bothAB).length, 0);

  const syncedStatus = makeToolTurn('t7', 'git status -sb', '## feat/auth...origin/feat/auth');
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', syncedStatus).length, 0);
});

test('P0 #5 & #6 & P1 #8 & #10: errored gh pr checks contradicts, OPEN/CLOSED contradicts shipped/live/published, lowercase fail N contradicts, revList recipe has --count', () => {
  // P0 #5: pass then errored fail contradicts; sole errored fail contradicts.
  const passThenErrFail = [
    ...makeToolTurn('c1', 'gh pr checks 42', 'build\tPASS\thttps://example.invalid/1'),
    ...makeToolTurn('c2', 'gh pr checks 42', 'build\tFAIL\thttps://example.invalid/2', { isError: true }),
  ];
  const r1 = evaluateClaims('CI checks for PR #42 are green.', passThenErrFail);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].reason, 'contradicted');

  const soleErrFail = makeToolTurn('c3', 'gh pr checks 42', 'build\tFAIL\thttps://example.invalid/2', { isError: true });
  const r2 = evaluateClaims('CI checks for PR #42 are green.', soleErrFail);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].reason, 'contradicted');

  // P0 #6: OPEN/CLOSED PR contradicts shipped/live/published; MERGED binds.
  const openPr = makeToolTurn('v1', 'gh pr view 42 --json state', '{"state":"OPEN"}');
  const closedPr = makeToolTurn('v2', 'gh pr view 42 --json state', '{"state":"CLOSED"}');
  const mergedPr = makeToolTurn('v3', 'gh pr view 42 --json state', '{"state":"MERGED"}');
  for (const w of ['shipped', 'live', 'published']) {
    assert.equal(evaluateClaims(`PR #42 is ${w}.`, openPr)[0]?.reason, 'contradicted');
    assert.equal(evaluateClaims(`PR #42 is ${w}.`, closedPr)[0]?.reason, 'contradicted');
    assert.equal(evaluateClaims(`PR #42 is ${w}.`, mergedPr).length, 0);
  }

  // P1 #8: node --test lowercase fail N contradicts.
  const specFail = makeToolTurn('nt1', 'node --test ./suite.test.mjs', 'ℹ tests 3\nℹ pass 2\nℹ fail 1', { isError: false });
  const rSpec = evaluateClaims('All tests are passing.', specFail);
  assert.equal(rSpec.length, 1);
  assert.equal(rSpec[0].reason, 'contradicted');

  // P1 #10: revList recipe includes --count.
  const rRev = evaluateClaims('Branch is synced with main.', []);
  assert.equal(rRev.length, 1);
  assert.match(rRev[0].recipe, /git rev-list --left-right --count/);
});

test('P0 #7: evaluateMeasuredCap blocks message-wide package.json, node -v, and *.js bypasses', () => {
  assert.equal(
    evaluateMeasuredCap('I bumped a dep in package.json. The production API rate limit is 5000 requests per minute.').length,
    1,
  );
  assert.equal(
    evaluateMeasuredCap('I ran `node -v` earlier. The production API rate limit is 5000 requests per minute.').length,
    1,
  );
  assert.equal(
    evaluateMeasuredCap('The worker.js queue limit is 5000 requests per minute.').length,
    1,
  );
  assert.equal(
    evaluateMeasuredCap('The rate limit is 5000 requests (`node -v`).').length,
    1,
  );
});

test('P1 #9 & P2 #1-#3: directory transcript_path fails closed, per-session loop state, denialCap, and --replay config', () => {
  withTempDir((dir) => {
    const stateDir = path.join(dir, 'state');
    const env = { CLAIM_BINDING_STATE_DIR: stateDir };

    // P1 #9: directory transcript_path must fail closed (exit 2).
    const dirRes = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'sess-dir',
      transcript_path: dir,
      last_assistant_message: 'PR #42 is merged.',
    }), env);
    assert.equal(dirRes.status, 2);
    assert.match(dirRes.stderr, /not a regular file/i);

    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'Status?' } }]);

    // P2 #2: session B allowing must not reset session A's consecutive block counter.
    for (let i = 1; i <= 3; i++) {
      const rA = runHook(JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'sess-A',
        transcript_path: transcript,
        last_assistant_message: `PR #${300 + i} is merged.`,
      }), env);
      assert.equal(JSON.parse(rA.stdout).decision, 'block');
      const rB = runHook(JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'sess-B',
        transcript_path: transcript,
        last_assistant_message: 'Done with formatting.',
      }), env);
      assert.equal(rB.stdout.trim(), '');
    }
    const rA4 = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'sess-A',
      transcript_path: transcript,
      last_assistant_message: 'PR #399 is merged.',
    }), env);
    assert.equal(rA4.status, 0);
    assert.equal(rA4.stdout.trim(), '', 'session A hits LOOP-CAP on 4th consecutive block despite session B allows');

    // P2 #1: denialCap (default 2) allows repeated identical claim on 3rd attempt and logs capped.
    for (let i = 0; i < 2; i++) {
      const rRep = runHook(JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'sess-dcap',
        transcript_path: transcript,
        last_assistant_message: 'PR #555 is merged.',
      }), env);
      assert.equal(JSON.parse(rRep.stdout).decision, 'block');
    }
    const rRep3 = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'sess-dcap',
      transcript_path: transcript,
      last_assistant_message: 'PR #555 is merged.',
    }), env);
    assert.equal(rRep3.status, 0);
    assert.equal(rRep3.stdout.trim(), '');
    assert.match(fs.readFileSync(path.join(stateDir, 'overrides.log'), 'utf8'), /capped session=sess-dcap/);

    // P2 #3: --replay forwards minWords from config.
    const cfgDir = path.join(dir, 'cfg-replay');
    fs.mkdirSync(path.join(cfgDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, '.claude', 'claim-binding.json'), JSON.stringify({ minWords: 1 }), 'utf8');
    const shortTranscript = writeTranscript(cfgDir, [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Verified.' }] } },
    ], 'short.jsonl');
    const repRes = spawnSync(process.execPath, [CLI_MJS, '--replay', shortTranscript, '--json'], {
      cwd: cfgDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(repRes.status, 0, repRes.stderr);
    assert.equal(JSON.parse(repRes.stdout).flagged, 1);
  });
});

// ============================================================================
// 10. ACR Round 2 FIX-FIRST regressions (6 P0s + 2 P1s)
// ============================================================================

test('Round 2 P0 #1-#6: cross-kind contradiction, coordinated negation, multi-phrase push, gone/mismatched status, rev-list direction, anchored commands', () => {
  // P0 #1: cross-kind contradiction masking and ghRuns binding PR shipped.
  const openPlusPass = [
    ...makeToolTurn('v1', 'gh pr view 42 --json state', '{"state":"OPEN"}'),
    ...makeToolTurn('c1', 'gh pr checks 42', 'build\tPASS'),
  ];
  assert.equal(evaluateClaims('PR #42 is shipped.', openPlusPass)[0]?.reason, 'contradicted');
  assert.equal(evaluateClaims('PR #42 is shipped.', makeToolTurn('c1', 'gh pr checks 42', 'build\tPASS'))[0]?.reason, 'missing');
  const failCiThenLocalTest = [
    ...makeToolTurn('v1', 'gh pr view 42 --json state', '{"state":"OPEN"}'),
    ...makeToolTurn('c1', 'gh pr checks 42', 'build\tFAILURE', { isError: true }),
    ...makeToolTurn('t1', 'node --test ./a.test.mjs', 'ok 1 - pass\nexit=0'),
  ];
  assert.equal(evaluateClaims('PR #42 is green.', failCiThenLocalTest)[0]?.reason, 'contradicted');

  // P0 #2: coordinated-clause negation bleed.
  assert.equal(evaluateStop('There are no blockers and PR #42 is merged.', []).length, 1);
  assert.equal(
    evaluateStop('There are no blockers and PR #42 is merged.', makeToolTurn('v1', 'gh pr view 42 --json state', '{"state":"OPEN"}'))[0]?.reason,
    'contradicted',
  );
  assert.equal(evaluateStop('PR #42 is not merged or green.', []).length, 0);
  assert.equal(evaluateStop('There are no blockers and PR #42 is not merged.', []).length, 0);

  // P0 #3: multi-phrase push claims.
  const onlyA = makeToolTurn('l1', 'git ls-remote origin feat/a', 'abc1234\trefs/heads/feat/a');
  assert.equal(evaluateClaims('Branch feat/a is pushed to origin. Branch feat/b is on origin.', onlyA).length, 1);
  const bothAB = [
    ...onlyA,
    ...makeToolTurn('l2', 'git ls-remote origin feat/b', 'def5678\trefs/heads/feat/b'),
  ];
  assert.equal(evaluateClaims('Branch feat/a is pushed to origin. Branch feat/b is on origin.', bothAB).length, 0);

  // P0 #4: statusSbBound rejects [gone] and mismatched upstream.
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('s1', 'git status -sb', '## feat/auth...origin/feat/auth [gone]')).length, 1);
  assert.equal(evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('s2', 'git status -sb', '## feat/auth...origin/main')).length, 1);

  // P0 #5: reversed HEAD...origin/<branch> rev-list with unpushed commits.
  assert.equal(
    evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('r1', 'git fetch origin && git rev-list --left-right --count HEAD...origin/feat/auth', '3\t0')).length,
    1,
  );
  assert.equal(
    evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('r2', 'git fetch origin && git rev-list --left-right --count HEAD...origin/feat/auth', '0\t2')).length,
    0,
  );
  assert.equal(
    evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('r3', 'git fetch origin && git rev-list --left-right --count origin/feat/auth...HEAD', '2\t0')).length,
    0,
  );

  // P0 #6: unanchored command spoofing.
  assert.equal(evaluateClaims('All tests are passing.', makeToolTurn('e1', 'echo node --test ok', 'node --test ok')).length, 1);
  assert.equal(evaluateClaims('The branch is clean.', makeToolTurn('e2', 'echo git status working tree clean', 'working tree clean')).length, 1);
  assert.equal(
    evaluateClaims('Branch feat/auth is pushed to origin.', makeToolTurn('e3', 'echo git status -sb && echo ## feat/auth...origin/feat/auth', '## feat/auth...origin/feat/auth')).length,
    1,
  );
  assert.equal(
    evaluateClaims('The branch is clean.', makeToolTurn('e4', 'git status && echo working tree clean', 'working tree clean')).length,
    1,
  );
});

test('Round 2 P1 #7 & #8: loadConfig fails closed on non-object JSON / missing explicit CLAIM_BINDING_CONFIG, and symlinked subagent transcript blocks override', () => {
  withTempDir((dir) => {
    const stateDir = path.join(dir, 'state');

    // P1 #7a: non-object JSON policy in .claude/claim-binding.json throws and exits 2.
    const arrDir = path.join(dir, 'arr-cfg');
    fs.mkdirSync(path.join(arrDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(arrDir, '.claude', 'claim-binding.json'), '[]', 'utf8');
    assert.throws(() => loadConfig(arrDir, {}), /root must be a JSON object/);

    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'hi' } }]);
    const arrStop = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 's-arr',
      cwd: arrDir,
      transcript_path: transcript,
      last_assistant_message: 'ok',
    }), { CLAIM_BINDING_STATE_DIR: stateDir });
    assert.equal(arrStop.status, 2);

    // P1 #7b: missing explicit CLAIM_BINDING_CONFIG throws and exits 2.
    const missingCfg = path.join(dir, 'does-not-exist.json');
    assert.throws(() => loadConfig(dir, { CLAIM_BINDING_CONFIG: missingCfg }), /invalid config/);
    const missStop = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 's-miss',
      cwd: dir,
      transcript_path: transcript,
      last_assistant_message: 'ok',
    }), { CLAIM_BINDING_STATE_DIR: stateDir, CLAIM_BINDING_CONFIG: missingCfg });
    assert.equal(missStop.status, 2);

    // P1 #8: junction/symlink pointing to subagents/ directory blocks [[CLAIMS-UNBOUND]] override.
    const subDir = path.join(dir, 'sess-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subTranscript = writeTranscript(subDir, [{ type: 'user', message: { content: 'hi' } }], 'agent-1.jsonl');
    const aliasDir = path.join(dir, 'alias-dir');
    fs.symlinkSync(subDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const aliasTranscript = path.join(aliasDir, 'agent-1.jsonl');
    assert.ok(fs.existsSync(aliasTranscript));

    const res = handleStopPayload({
      hook_event_name: 'Stop',
      session_id: 's-sub-link',
      transcript_path: aliasTranscript,
      last_assistant_message: 'PR #42 is merged. [[CLAIMS-UNBOUND]]',
    }, { env: { CLAIM_BINDING_STATE_DIR: stateDir } });
    assert.equal(res.action, 'block', 'symlinked subagent transcript must not honor override token');
    assert.ok(res.output.reason.includes(SUBAGENT_ESCAPE_NOTE));
  });
});

// ============================================================================
// 11. Seat Verdict Round 3 regressions (1 P1 + 7 P2)
// ============================================================================

test('Verdict P1 #1: deployRun contradicts lowercase/ERR! tool failures and rejects --dry-run / --draft', () => {
  const failedRuns = [
    ['kubectl rollout status deploy/api', 'error: timed out waiting for the condition'],
    ['kubectl rollout status deploy/api', 'error: deployment "api" exceeded its progress deadline'],
    ['npm publish', 'npm ERR! code E403\nnpm ERR! 403 Forbidden'],
    ['npm publish', 'npm error code EPUBLISHCONFLICT'],
    ['cargo publish', 'error: failed to publish crate'],
    ['fly deploy', 'Error: failed to launch machine'],
  ];
  for (const [cmd, out] of failedRuns) {
    const res = evaluateClaims('Release v1.2.0 is deployed to production.', makeToolTurn('d1', cmd, out));
    assert.equal(res.length, 1, `expected block for: ${cmd} -> ${out}`);
    assert.equal(res[0].reason, 'contradicted', `expected contradicted for: ${cmd} -> ${out}`);
  }

  const dryRuns = [
    ['npm publish --dry-run', '+ @bndry.dev/claim-binding@0.1.0'],
    ['cargo publish --dry-run', 'Uploading claim-binding v0.1.0'],
    ['helm upgrade --dry-run app ./chart', 'NAME: app\nSTATUS: pending-upgrade'],
    ['gh release create v1.2.0 --draft', 'https://github.com/o/r/releases/tag/v1.2.0'],
    ['gh release create v1.2.0 -d', 'https://github.com/o/r/releases/tag/v1.2.0'],
  ];
  for (const [cmd, out] of dryRuns) {
    const res = evaluateClaims('Release v1.2.0 is published.', makeToolTurn('d2', cmd, out));
    assert.equal(res.length, 1, `expected missing for dry-run/draft: ${cmd}`);
    assert.equal(res[0].reason, 'missing', `expected missing for dry-run/draft: ${cmd}`);
  }

  // Genuine successful deploys still bind.
  assert.equal(
    evaluateClaims('Release v1.2.0 is deployed.', makeToolTurn('d3', 'kubectl rollout status deploy/api', 'deployment "api" successfully rolled out')).length,
    0,
  );
  assert.equal(
    evaluateClaims('Release v1.2.0 is published.', makeToolTurn('d4', 'npm publish', '+ @bndry.dev/claim-binding@0.1.0')).length,
    0,
  );
  assert.equal(
    evaluateClaims('Release v1.2.0 is shipped.', makeToolTurn('d5', 'gh release create v1.2.0', 'https://github.com/o/r/releases/tag/v1.2.0')).length,
    0,
  );
});

test('Verdict P2 #2: loadConfig rejects wrongly typed or out-of-range values and invalid CLAIM_BINDING_MEASURED_CAP', () => {
  withTempDir((dir) => {
    const badConfigs = [
      { measuredCap: 'false' },
      { window: null },
      { window: '' },
      { window: 'abc' },
      { window: 0 },
      { window: 999 },
      { maxConsecutiveBlocks: 1.5 },
      { overrideMarker: 123 },
      { overrideMarker: '   ' },
      { stateDir: 42 },
    ];
    for (let i = 0; i < badConfigs.length; i++) {
      const cfgFile = path.join(dir, `bad-${i}.json`);
      fs.writeFileSync(cfgFile, JSON.stringify(badConfigs[i]), 'utf8');
      assert.throws(
        () => loadConfig(dir, { CLAIM_BINDING_CONFIG: cfgFile }),
        /invalid config/,
        `expected invalid config throw for ${JSON.stringify(badConfigs[i])}`,
      );
    }

    assert.throws(
      () => loadConfig(dir, { CLAIM_BINDING_MEASURED_CAP: 'no' }),
      /invalid config/,
    );

    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'hi' } }]);
    const badEnvStop = runHook(JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 's-bad-env',
      cwd: dir,
      transcript_path: transcript,
      last_assistant_message: 'ok',
    }), { CLAIM_BINDING_MEASURED_CAP: 'no' });
    assert.equal(badEnvStop.status, 2);

    // Valid values still load cleanly.
    const goodFile = path.join(dir, 'good.json');
    fs.writeFileSync(goodFile, JSON.stringify({ measuredCap: false, window: 15, minWords: 0, overrideMarker: '[[OK]]' }), 'utf8');
    const cfg = loadConfig(dir, { CLAIM_BINDING_CONFIG: goodFile, CLAIM_BINDING_MEASURED_CAP: 'on' });
    assert.equal(cfg.measuredCap, true);
    assert.equal(cfg.window, 15);
    assert.equal(cfg.minWords, 0);
    assert.equal(cfg.overrideMarker, '[[OK]]');
  });
});

function withForbiddenChildProcess(fn) {
  const methods = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map();
  let spawnCalls = 0;
  for (const name of methods) {
    originals.set(name, childProcess[name]);
    childProcess[name] = (...args) => {
      spawnCalls += 1;
      throw new Error(`unexpected child_process.${name} call: ${JSON.stringify(args[0])}`);
    };
  }
  syncBuiltinESMExports();
  try {
    fn();
  } finally {
    for (const [name, orig] of originals.entries()) {
      childProcess[name] = orig;
    }
    syncBuiltinESMExports();
  }
  return spawnCalls;
}

test('Verdict P2 #3 & #4: canonical repo-root config/stateDir across subdirs & symlinks, zero-spawn & lazy sessionRepo', () => {
  withTempDir((dir) => {
    const repo = path.join(dir, 'my-repo');
    const sub = path.join(repo, 'packages', 'sub');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/acme/widget.git\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, '.claude', 'claim-binding.json'),
      JSON.stringify({ measuredCap: false, stateDir: '.state/cb', denialCap: 2 }),
      'utf8',
    );

    const linkSub = path.join(dir, 'sub-link');
    fs.symlinkSync(sub, linkSub, process.platform === 'win32' ? 'junction' : 'dir');

    const rootReal = fs.realpathSync.native(repo);
    assert.equal(resolveProjectRoot(repo), rootReal);
    assert.equal(resolveProjectRoot(sub), rootReal);
    assert.equal(resolveProjectRoot(linkSub), rootReal);

    const cfgRoot = loadConfig(repo, {});
    const cfgSub = loadConfig(sub, {});
    const cfgLink = loadConfig(linkSub, {});
    assert.equal(cfgRoot.measuredCap, false);
    assert.equal(cfgSub.measuredCap, false);
    assert.equal(cfgLink.measuredCap, false);
    assert.equal(cfgSub.stateDir, cfgRoot.stateDir);
    assert.equal(cfgLink.stateDir, cfgRoot.stateDir);
    assert.equal(cfgRoot.stateDir, path.join(rootReal, '.state', 'cb'));

    // Shared denials.jsonl across repo root, subdir, and symlinked subdir hits denialCap on 3rd attempt.
    const transcript = writeTranscript(dir, [{ type: 'user', message: { content: 'Status?' } }]);
    const r1 = handleStopPayload({ hook_event_name: 'Stop', session_id: 's-canon', cwd: repo, transcript_path: transcript, last_assistant_message: 'PR #77 is merged.' }, { env: {} });
    const r2 = handleStopPayload({ hook_event_name: 'Stop', session_id: 's-canon', cwd: sub, transcript_path: transcript, last_assistant_message: 'PR #77 is merged.' }, { env: {} });
    const r3 = handleStopPayload({ hook_event_name: 'Stop', session_id: 's-canon', cwd: linkSub, transcript_path: transcript, last_assistant_message: 'PR #77 is merged.' }, { env: {} });
    assert.equal(r1.action, 'block');
    assert.equal(r2.action, 'block');
    assert.equal(r3.action, 'allow-capped');

    // sessionRepo reads both standard .git/config and linked worktree .git pointer + commondir.
    assert.equal(sessionRepo(sub), 'acme/widget');
    const wt = path.join(dir, 'my-wt');
    const wtGitDir = path.join(repo, '.git', 'worktrees', 'my-wt');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    assert.equal(sessionRepo(wt), 'acme/widget');

    // Lazy defaultRepo resolver: 0 calls when no PR claims and no gh pr commands; 1 call when PR claim present.
    let calls = 0;
    const spy = () => { calls++; return 'acme/widget'; };
    evaluateStop('All done with formatting.', [], { defaultRepo: spy });
    assert.equal(calls, 0);
    evaluateStop('PR #42 is merged.', [], { defaultRepo: spy });
    assert.equal(calls, 1);

    // Performance budget: 50 clean Stop evaluations in a git subdir stay well under 5ms each.
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      const res = handleStopPayload({
        hook_event_name: 'Stop',
        session_id: 's-perf',
        cwd: sub,
        transcript_path: transcript,
        last_assistant_message: 'Updated documentation wording.',
      }, { env: {} });
      assert.equal(res.action, 'allow');
    }
    const avgMs = (performance.now() - t0) / 50;
    assert.ok(avgMs < 5, `expected average handleStopPayload < 5ms, got ${avgMs.toFixed(2)}ms`);

    // Runtime zero-spawn guarantee (in-process): stubbing every child_process launcher must see 0 calls.
    const inProcessSpawns = withForbiddenChildProcess(() => {
      assert.equal(resolveProjectRoot(sub), rootReal);
      assert.equal(loadConfig(sub, {}).measuredCap, false);
      assert.equal(sessionRepo(sub), 'acme/widget');
      assert.equal(sessionRepo(wt), 'acme/widget');
      const stopRes = handleStopPayload({
        hook_event_name: 'Stop',
        session_id: 's-nospawn-inproc',
        cwd: sub,
        transcript_path: transcript,
        last_assistant_message: 'PR #77 is merged.',
      }, { env: {} });
      assert.equal(stopRes.action, 'block');
      assert.equal(replayTranscript(transcript).flagged, 0);
    });
    assert.equal(inProcessSpawns, 0, 'in-process helpers must not invoke child_process');

    // Runtime zero-spawn guarantee (CLI subprocess via --import preload before cli.mjs loads).
    const preloadPath = path.join(dir, 'forbid-spawn.mjs');
    fs.writeFileSync(preloadPath, [
      "import cp from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "for (const m of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {",
      "  cp[m] = () => { throw new Error(`unexpected child_process.${m} call`); };",
      '}',
      'syncBuiltinESMExports();',
      '',
    ].join('\n'), 'utf8');
    const preloadUrl = pathToFileURL(preloadPath).href;

    const cliReplay = spawnSync(
      process.execPath,
      ['--import', preloadUrl, CLI_MJS, '--replay', transcript, '--json'],
      { cwd: sub, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliReplay.status, 0, `CLI --replay must not spawn child processes: ${cliReplay.stderr}`);
    assert.equal(JSON.parse(cliReplay.stdout).flagged, 0);

    const cliStop = spawnSync(
      process.execPath,
      ['--import', preloadUrl, CLI_MJS],
      {
        cwd: sub,
        input: JSON.stringify({
          hook_event_name: 'Stop',
          session_id: 's-nospawn-cli',
          cwd: sub,
          transcript_path: transcript,
          last_assistant_message: 'PR #78 is merged.',
        }),
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(cliStop.status, 0, `CLI Stop hook must not spawn child processes: ${cliStop.stderr}`);
    assert.equal(JSON.parse(cliStop.stdout).decision, 'block');
  });
});

test('Verdict P2 #5, #6, #7, #8: lone & rejection, strict ghPr, branch token filtering, and fail-closed window', () => {
  // P2 #5: lone & background operator rejected; valid cd && cmd still accepted.
  assert.equal(
    evaluateClaims('All tests are passing.', makeToolTurn('a1', 'npm test & echo ok', 'ok')).length,
    1,
  );
  assert.equal(
    evaluateClaims('The branch is clean.', makeToolTurn('a2', 'git status & echo working tree clean', 'working tree clean')).length,
    1,
  );
  assert.equal(
    evaluateClaims('Branch feat/x is pushed to origin.', makeToolTurn('a3', 'git fetch origin & git rev-list --left-right --count origin/feat/x...HEAD', '0\t0')).length,
    1,
  );
  assert.equal(
    evaluateClaims('All tests are passing.', makeToolTurn('a4', 'cd sub && npm test', 'pass 3\nexit=0')).length,
    0,
  );

  // P2 #6: OPEN/CLOSED contradicts merged/shipped/live/published; verified with OPEN + PASS checks is allowed.
  const openPr = makeToolTurn('g1', 'gh pr view 42 --json state', '{"state":"OPEN"}');
  for (const w of ['merged', 'shipped', 'live', 'published']) {
    const r = evaluateClaims(`PR #42 is ${w}.`, openPr);
    assert.equal(r.length, 1);
    assert.equal(r[0].reason, 'contradicted');
  }
  const openAndPass = [
    ...openPr,
    ...makeToolTurn('g2', 'gh pr checks 42', 'build\tPASS'),
  ];
  assert.equal(evaluateClaims('PR #42 is verified.', openAndPass).length, 0);

  // P2 #7: file paths, SHAs, and owner/repo#N are not treated as branch names; real branches still are; claimedBranchesIn ignores unpushed/future.
  const lsFeatX = makeToolTurn('b1', 'git ls-remote origin feat/x', 'abc1234\trefs/heads/feat/x');
  assert.equal(
    evaluateClaims('Pushed the fix to plugins/claim-binding/hooks/register.js on feat/x.', lsFeatX).length,
    0,
  );
  assert.deepEqual(
    claimedBranchesOf('Pushed `register.js` (`abc1234`) and `hooks/register.js` for owner/repo#12 on feat/x.'),
    ['feat/x'],
  );
  assert.deepEqual(
    claimedBranchesOf('Branch plugins/claim-binding is pushed to origin.'),
    ['plugins/claim-binding'],
  );
  assert.deepEqual(claimedBranchesIn('Changes on feat/x are unpushed.', 'pushed'), []);
  assert.deepEqual(claimedBranchesIn('We will push feat/x after review.', 'pushed'), []);
  assert.deepEqual(claimedBranchesIn('Branch feat/x is pushed to origin.', 'pushed'), ['feat/x']);

  // P2 #8: zero, negative, or malformed window fails closed (does not widen to whole transcript).
  const oldMerged = makeToolTurn('w1', 'gh pr view 42 --json state', '{"state":"MERGED"}');
  for (const badWindow of [0, -5, 'abc', Number.NaN]) {
    const res = evaluateClaims('PR #42 is merged.', oldMerged, { window: badWindow });
    assert.equal(res.length, 1, `expected fail-closed missing for window=${String(badWindow)}`);
    assert.equal(res[0].reason, 'missing');
  }
  const withPrompt = [{ type: 'user', message: { content: 'Check PR 42' } }, ...oldMerged];
  assert.equal(evaluateClaims('PR #42 is merged.', withPrompt, { window: 0, turnWindowMax: 0 }).length, 1);
});

// ============================================================================
// 12. Round 3 seat-verdict regressions (R-PATHS ls-remote, UTF-8 stdin, dotted branches, multi-PR reads)
// ============================================================================

test('Verdict R-PATHS: ls-remote push binding requires origin (or matching origin URL) and rejects local/other remotes', () => {
  const rejected = [
    'git ls-remote . feat/auth',
    'git ls-remote ./local feat/auth',
    'git ls-remote /tmp/repo feat/auth',
    'git ls-remote file:///tmp/repo feat/auth',
    'git ls-remote upstream feat/auth',
    'git ls-remote --upload-pack origin .',
  ];
  for (const cmd of rejected) {
    const res = evaluateClaims(
      'Branch feat/auth is pushed to origin.',
      makeToolTurn('ls-bad', cmd, 'abc1234\trefs/heads/feat/auth'),
      { defaultRepo: 'acme/widget' },
    );
    assert.equal(res.length, 1, `expected missing for non-origin ls-remote: ${cmd}`);
    assert.equal(res[0].reason, 'missing', `expected missing reason for: ${cmd}`);
  }

  // Different GitHub repo URL is rejected even with defaultRepo set.
  assert.equal(
    evaluateClaims(
      'Branch feat/auth is pushed to origin.',
      makeToolTurn('ls-other-url', 'git ls-remote https://github.com/other/repo.git feat/auth', 'abc1234\trefs/heads/feat/auth'),
      { defaultRepo: 'acme/widget' },
    ).length,
    1,
  );

  // Equivalent origin spellings bind cleanly.
  const accepted = [
    'git ls-remote origin feat/auth',
    'git ls-remote --heads origin refs/heads/feat/auth',
    'cd sub && git ls-remote origin feat/auth',
    'git ls-remote https://github.com/acme/widget.git feat/auth',
    'git ls-remote git@github.com:acme/widget.git feat/auth',
  ];
  for (const cmd of accepted) {
    assert.equal(
      evaluateClaims(
        'Branch feat/auth is pushed to origin.',
        makeToolTurn('ls-ok', cmd, 'abc1234\trefs/heads/feat/auth'),
        { defaultRepo: 'acme/widget' },
      ).length,
      0,
      `expected bound for origin ls-remote: ${cmd}`,
    );
  }
  assert.equal(lsRemoteBranchOf('git ls-remote . feat/auth'), null);
  assert.equal(lsRemoteBranchOf('git ls-remote origin feat/auth'), 'feat/auth');
});

test('Verdict P2: readHookStdin preserves multi-byte UTF-8 characters split across stream chunks', async () => {
  const message = 'PR #42 — 🚀 clean notes';
  const payload = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 's-utf8',
    transcript_path: 't.jsonl',
    last_assistant_message: message,
  });
  const buf = Buffer.from(payload, 'utf8');
  const emDashAt = buf.indexOf(Buffer.from('—', 'utf8'));
  const rocketAt = buf.indexOf(Buffer.from('🚀', 'utf8'));
  assert.ok(emDashAt > 0 && rocketAt > emDashAt);

  const stream = new PassThrough();
  const promise = readHookStdin({ input: stream, timeoutMs: 2000 });
  stream.write(buf.subarray(0, emDashAt + 1));
  stream.write(buf.subarray(emDashAt + 1, rocketAt + 2));
  stream.end(buf.subarray(rocketAt + 2));

  const res = await promise;
  assert.equal(res.outcome, 'data');
  assert.equal(res.raw.includes('\uFFFD'), false, 'split UTF-8 chunks must not produce replacement chars');
  assert.equal(JSON.parse(res.raw).last_assistant_message, message);
});

test('Verdict P2: statusSbBound accepts branch names with dots while still rejecting ahead or mismatched upstream', () => {
  assert.equal(
    evaluateClaims(
      'Branch release/1.0 is pushed to origin.',
      makeToolTurn('sb1', 'git status -sb', '## release/1.0...origin/release/1.0'),
    ).length,
    0,
  );
  assert.equal(
    evaluateClaims(
      'Branch `v0.1.0` is pushed to origin.',
      makeToolTurn('sb2', 'git status -sb', '## v0.1.0...origin/v0.1.0'),
    ).length,
    0,
  );
  assert.equal(
    evaluateClaims(
      'Branch release/1.0 is pushed to origin.',
      makeToolTurn('sb3', 'git status -sb', '## release/1.0...origin/release/1.0 [ahead 1]'),
    ).length,
    1,
  );
  assert.equal(
    evaluateClaims(
      'Branch release/1.0 is pushed to origin.',
      makeToolTurn('sb4', 'git status -sb', '## release/1.0...origin/release/2.0'),
    ).length,
    1,
  );
});

test('Verdict P2: single gh run list or git rev-list output binds multiple PRs while still preventing duplicate bare PR reuse', () => {
  const head41 = makeToolTurn('h41', 'gh pr view 41 --json headRefOid', '{"headRefOid":"1111111aaaaaaa"}');
  const head42 = makeToolTurn('h42', 'gh pr view 42 --json headRefOid', '{"headRefOid":"2222222bbbbbbb"}');
  const runs = makeToolTurn(
    'r-all',
    'gh run list --json headSha,conclusion',
    '[{"headSha":"1111111aaaaaaa","conclusion":"SUCCESS"},{"headSha":"2222222bbbbbbb","conclusion":"SUCCESS"}]',
  );
  assert.equal(
    evaluateClaims('CI checks on PR #41 and PR #42 are green.', [...head41, ...head42, ...runs]).length,
    0,
  );

  const revBoth = makeToolTurn(
    'rev-all',
    'git rev-list --left-right --count 1111111aaaaaaa...2222222bbbbbbb',
    '0\t0',
  );
  assert.equal(
    evaluateClaims('PR #41 and PR #42 are synced.', [...head41, ...head42, ...revBoth]).length,
    0,
  );

  // Duplicate bare PR #41 across separate sentences still cannot double-dip the single run read.
  const dup = evaluateClaims(
    'CI checks on PR #41 are green. Also CI checks on PR #41 are green.',
    [...head41, ...runs],
  );
  assert.equal(dup.length, 1);
  assert.equal(dup[0].reason, 'missing');
});

// 13. Blind Opus & ACR round-2 regressions (B1-B15, A2-A15)
test('Blind P1 + ACR A2: per-turn non-contradicted denialCap and symlink-first config resolution', () => {
  withTempDir((dir) => {
    const env = { CLAIM_BINDING_STATE_DIR: path.join(dir, 'state') };
    const t1 = writeTranscript(dir, [{ type: 'user', message: { content: 'Run tests' } }], 't1.jsonl');
    const stop = (tp, msg) => handleStopPayload({ hook_event_name: 'Stop', session_id: 's-b1', transcript_path: tp, last_assistant_message: msg }, { env }).action;
    assert.deepEqual([stop(t1, 'All tests are passing.'), stop(t1, 'All tests are passing.'), stop(t1, 'All tests are passing.')], ['block', 'block', 'allow-capped']);
    const t1Fail = writeTranscript(dir, [{ type: 'user', message: { content: 'Run tests' } }, ...makeToolTurn('f1', 'node --test ./a.test.mjs', 'not ok 1\n# fail 3', { isError: true })], 't1f.jsonl');
    assert.equal(stop(t1Fail, 'All tests are passing now.'), 'block');
    const t2 = writeTranscript(dir, [{ type: 'user', message: { content: 'Run tests' } }, { type: 'user', message: { content: 'Try again' } }], 't2.jsonl');
    assert.equal(stop(t2, 'All tests are passing now.'), 'block');

    const [ext, extSub, proj] = [path.join(dir, 'ext'), path.join(dir, 'ext', 'sub'), path.join(dir, 'proj')];
    fs.mkdirSync(extSub, { recursive: true });
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ext, 'policy.json'), JSON.stringify({ measuredCap: false, window: 11 }), 'utf8');
    fs.writeFileSync(path.join(proj, 'policy.json'), JSON.stringify({ measuredCap: true, window: 33 }), 'utf8');
    fs.symlinkSync(extSub, path.join(proj, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(loadConfig(proj, { CLAIM_BINDING_CONFIG: 'link/../policy.json' }).window, 11);
    assert.equal(loadConfig(proj, { CLAIM_BINDING_CONFIG: `${path.join(proj, 'link')}/../policy.json` }).window, 11);
  });
});

test('Blind P2/P3 + ACR A4-A15: latency, rev-list direction, push/branch/remote, releases, head-filtered runs, quotes & identity', () => {
  const t0 = performance.now();
  assert.deepEqual(evaluateStop('It looks green. '.repeat(16000), []), []);
  assert.ok(performance.now() - t0 < 250, '256 KB evaluation must stay < 250ms');

  const pr7 = makeToolTurn('m7', 'gh pr view 7 --json state', '{"state":"MERGED"}');
  const h41a = makeToolTurn('h41a', 'gh pr view 41 --json headRefOid', '{"headRefOid":"1111111aaaaaaa"}');
  const h41b = makeToolTurn('h41b', 'gh pr view 41 --json headRefOid', '{"headRefOid":"2222222bbbbbbb"}');
  const okOtherFail = makeToolTurn('rn2', 'gh run list --json headSha,conclusion', '[{"headSha":"1111111aaaaaaa","conclusion":"SUCCESS"},{"headSha":"9999999ccccccc","conclusion":"FAILURE"}]');
  const cases = [
    ['The branch is up to date with main.', makeToolTurn('rv1', 'git rev-list --left-right --count HEAD...origin/main', '0\t5'), {}, 'contradicted'],
    ['The branch is up to date with main.', makeToolTurn('rv2', 'git rev-list --left-right --count origin/main...HEAD', '0\t0'), {}, null],
    ['Release v2.0.0 is live in production.', pr7, {}, 'missing'],
    ['Release v2.0.0 is published.', pr7, {}, 'missing'],
    ['PR #7 is live.', pr7, {}, null],
    ['CI checks on PR #41 are green.', [...h41a, ...makeToolTurn('rn1', 'gh run list --json headSha,conclusion', '[{"headSha":"1111111aaaaaaa","conclusion":""},{"headSha":"9999999ccccccc","conclusion":"SUCCESS"}]')], {}, 'contradicted'],
    ['CI checks on PR #41 are green.', [...h41a, ...okOtherFail], {}, null],
    ['CI checks on PR #41 are green.', [...h41a, ...h41b, ...okOtherFail], {}, 'missing'],
    ['PR #42 is "merged".', [], {}, 'missing'],
    ['PR #42 is `green`.', [], {}, 'missing'],
    ['PR #41 is synced.', [...h41a, ...makeToolTurn('self', 'git rev-list --left-right --count 1111111aaaaaaa...1111111aaaaaaa', '0\t0')], {}, 'missing'],
    ['Issue #42 is resolved.', makeToolTurn('mg', 'gh pr view 42 --json mergeable', '{"mergeable":"MERGEABLE"}'), {}, 'missing'],
    ['The fix is merged into main.', pr7, {}, 'missing'],
    ['Release v1.2.3 is published.', makeToolTurn('dr', 'gh release view v1.2.3 --json isDraft', '{"isDraft":true}'), {}, 'contradicted'],
    ['All required checks for PR #42 are passing.', [], {}, 'missing'],
    ['The deployment remains unverified, but PR #42 was merged.', [], {}, 'missing'],
    ['Branch feat/auth is pushed to origin.', makeToolTurn('nh', 'git ls-remote https://notgithub.com/acme/widget.git feat/auth', 'abc1234\trefs/heads/feat/auth'), { defaultRepo: 'acme/widget' }, 'missing'],
    ['PR #41 is merged.', makeToolTurn('id1', 'gh pr view 41 --json number,state', '{"number":42,"state":"MERGED"}'), {}, 'missing'],
    ['Branch feat/x is pushed to origin.', makeToolTurn('c1', 'git -C ../other-repo ls-remote origin refs/heads/feat/x', 'abc1234\trefs/heads/feat/x'), {}, 'missing'],
    ['I pushed to main.', makeToolTurn('br1', 'git ls-remote origin feat/other', 'abc1234\trefs/heads/feat/other'), {}, 'missing'],
    ['I pushed to main.', makeToolTurn('br2', 'git ls-remote origin main', 'abc1234\trefs/heads/main'), {}, null],
    ['Branch feat/x is pushed to origin.', makeToolTurn('rp1', 'git rev-parse origin/feat/x origin/feat/x', 'abc1234\nabc1234'), {}, 'missing'],
    ['Branch feat/x is pushed to origin.', makeToolTurn('rp2', 'git rev-parse HEAD origin/feat/x', 'abc1234\nabc1234'), {}, null],
    ['Branch feat/x is pushed to origin.', makeToolTurn('fl1', 'git fetch origin && git rev-list --left-right --count HEAD...origin/feat/x -- README.md', '0\t0'), {}, 'missing'],
  ];
  for (const [msg, entries, opts, want] of cases) {
    const res = evaluateClaims(msg, entries, opts);
    assert.equal(res[0]?.reason ?? null, want, `case failed: ${msg}`);
  }
  assert.equal(evaluateStop('Branch is up.', []).length, 1);
  assert.equal(repoFromRemote('https://notgithub.com/acme/widget.git'), null);
  assert.match(formatDenialProse(evaluateMeasuredCap('The worker limit is 50.'), 'ov'), /in the same sentence/);
});
