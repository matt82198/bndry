import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITIES,
  CLAIM_BINDING_HINT,
  SUBAGENT_ESCAPE_NOTE,
  evaluateClaims,
  evaluateMeasuredCap,
  evaluateStop,
  register,
} from './hooks/register.js';
import { replayTranscript } from './hooks/cli.mjs';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REGISTER_JS = path.join(PLUGIN_DIR, 'hooks', 'cli.mjs');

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
  return spawnSync(process.execPath, [REGISTER_JS], {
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

    const resJson = spawnSync(process.execPath, [REGISTER_JS, '--replay', file, '--json'], { encoding: 'utf8', windowsHide: true });
    assert.equal(resJson.status, 0, resJson.stderr);
    const parsed = JSON.parse(resJson.stdout);
    assert.equal(parsed.assistant_text_blocks, 4);
    assert.equal(parsed.flagged, 2);
    assert.equal(parsed.hits.length, 2);
    assert.deepEqual(parsed.hits.map((h) => [h.line, h.rule, h.reason]), [
      [4, 'claim-binding', 'contradicted'],
      [8, 'measured-cap', 'missing'],
    ]);

    const resText = spawnSync(process.execPath, [REGISTER_JS, '--replay', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(resText.status, 0);
    assert.match(resText.stdout, /line 4 \[claim-binding\/contradicted\]/);
    assert.match(resText.stdout, /line 8 \[measured-cap\/missing\]/);

    const resNoCap = spawnSync(process.execPath, [REGISTER_JS, '--replay', file, '--no-measured-cap', '--json'], { encoding: 'utf8', windowsHide: true });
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

  // Verify shipped plugin files carry no machine paths or internal fleet vocabulary.
  const forbidden = new RegExp(['power_sync', 'schtasks', 'NativeMessagingHosts', 'conductor3', 'ui-inbox', 'matt-inputs', 'aesop', 'C:\\\\Users\\\\', '/Users/'].join('|'), 'i');
  for (const rel of ['package.json', 'README.md', '.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js', 'hooks/cli.mjs']) {
    const text = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    assert.equal(forbidden.test(text), false, `unexpected internal token in ${rel}`);
  }
});
