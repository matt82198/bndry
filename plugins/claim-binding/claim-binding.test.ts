import { expect, test } from "claude-code/testing";
import * as claimBinding from "./hooks/register.js";

const {
  CAPABILITIES,
  CLAIM_BINDING_HINT,
  claimedBranchesIn,
  claimedBranchesOf,
  evaluateClaims,
  evaluateMeasuredCap,
  evaluateStop,
  replayTranscriptText,
  register,
} = claimBinding as any;

const core = { plugin: "engine", tier: "core" } as const;

function makeToolTurn(id: string, command: string, output: string, isError = false) {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: isError }] } },
  ];
}

test("exports frozen CAPABILITIES and attaches idempotent CLAIM_BINDING_HINT on Bash and PowerShell", async ($, on) => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES.length).toBeGreaterThan(0);

  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
    expect(first.description).toContain(CLAIM_BINDING_HINT);
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description);
  }
  const untouched = await $.tool.describe({ tool: "Read", description: "Original", provider: core });
  expect(untouched.description).toBe("Original");

  const handlers: any[] = [];
  register((event: string, filter: any, fn: any) => handlers.push({ event, filter, fn }));
  expect(handlers.some((h) => h.event === "tool.describe")).toBe(true);
});

test("push claims, short push claims, errored gh pr checks, OPEN/CLOSED shipped, and node --test fail N fail closed", () => {
  // Short push claims must not be bypassed by stateful /g regex.
  expect(evaluateStop("Changes are pushed.", []).length).toBe(1);
  expect(evaluateStop("The fix is on origin.", []).length).toBe(1);

  // Errored / ahead / multi-branch push checks must not fail open.
  const aheadStatus = makeToolTurn("p1", "git status -sb", "## feat/auth...origin/feat/auth [ahead 3]");
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", aheadStatus).length).toBe(1);
  const errRevParse = makeToolTurn("p2", "git rev-parse origin/feat/auth", "fatal: unknown revision", true);
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", errRevParse).length).toBe(1);
  const oneBranchOnly = makeToolTurn("p3", "git ls-remote origin feat/a", "abc1234\trefs/heads/feat/a");
  expect(evaluateClaims("Branches feat/a and feat/b are pushed to origin.", oneBranchOnly).length).toBe(1);

  // Newer errored gh pr checks contradicts earlier pass.
  const passThenFail = [
    ...makeToolTurn("c1", "gh pr checks 42", "build\tPASS\thttps://example.invalid/1", false),
    ...makeToolTurn("c2", "gh pr checks 42", "build\tFAIL\thttps://example.invalid/2", true),
  ];
  const ciRes = evaluateClaims("CI checks for PR #42 are green.", passThenFail);
  expect(ciRes.length).toBe(1);
  expect(ciRes[0].reason).toBe("contradicted");

  // OPEN/CLOSED PR states must contradict shipped/live/published.
  const openPr = makeToolTurn("v1", "gh pr view 42 --json state", '{"state":"OPEN"}');
  for (const w of ["shipped", "live", "published"]) {
    const r = evaluateClaims(`PR #42 is ${w}.`, openPr);
    expect(r.length).toBe(1);
    expect(r[0].reason).toBe("contradicted");
  }

  // Lowercase node --test spec reporter `fail 1` contradicts passing claim.
  const specFail = makeToolTurn("t1", "node --test ./a.test.mjs", "ℹ tests 2\nℹ pass 1\nℹ fail 1", false);
  const testRes = evaluateClaims("All tests are passing.", specFail);
  expect(testRes.length).toBe(1);
  expect(testRes[0].reason).toBe("contradicted");

  // revList recipe includes --count.
  const revUnbound = evaluateClaims("Branch is synced with main.", []);
  expect(revUnbound.length).toBe(1);
  expect(revUnbound[0].recipe).toContain("--count");
});

test("measured-cap enforces per-sentence binding and blocks unrelated package.json, node -v, and *.js bypasses", () => {
  expect(evaluateMeasuredCap("I bumped a dep in package.json. The production API rate limit is 5000 requests per minute.").length).toBe(1);
  expect(evaluateMeasuredCap("I ran `node -v` earlier. The production API rate limit is 5000 requests per minute.").length).toBe(1);
  expect(evaluateMeasuredCap("The worker.js queue limit is 5000 requests per minute.").length).toBe(1);
  expect(evaluateMeasuredCap("The worker queue limit is 50 requests, read from config.yaml.").length).toBe(0);

  const report = replayTranscriptText(
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "The worker.js queue limit is 5000 requests per minute." }] } }),
  );
  expect(report.flagged).toBe(1);
});

test("round 2 regressions: cross-kind contradiction, coordinated negation, multi-phrase push, gone/mismatched status, rev-list direction, anchored commands", () => {
  // P0 #1: cross-kind contradiction masking and ghRuns binding PR shipped.
  const openPlusPass = [
    ...makeToolTurn("v1", "gh pr view 42 --json state", '{"state":"OPEN"}', false),
    ...makeToolTurn("c1", "gh pr checks 42", "build\tPASS", false),
  ];
  expect(evaluateClaims("PR #42 is shipped.", openPlusPass)[0]?.reason).toBe("contradicted");
  expect(evaluateClaims("PR #42 is shipped.", makeToolTurn("c1", "gh pr checks 42", "build\tPASS", false))[0]?.reason).toBe("missing");
  const failCiThenLocalTest = [
    ...makeToolTurn("v1", "gh pr view 42 --json state", '{"state":"OPEN"}', false),
    ...makeToolTurn("c1", "gh pr checks 42", "build\tFAILURE", true),
    ...makeToolTurn("t1", "node --test ./a.test.mjs", "ok 1 - pass\nexit=0", false),
  ];
  expect(evaluateClaims("PR #42 is green.", failCiThenLocalTest)[0]?.reason).toBe("contradicted");

  // P0 #2: coordinated-clause negation bleed.
  expect(evaluateStop("There are no blockers and PR #42 is merged.", []).length).toBe(1);
  expect(evaluateStop("There are no blockers and PR #42 is merged.", makeToolTurn("v1", "gh pr view 42 --json state", '{"state":"OPEN"}'))[0]?.reason).toBe("contradicted");
  expect(evaluateStop("PR #42 is not merged or green.", []).length).toBe(0);

  // P0 #3: multi-phrase push claims.
  expect(evaluateClaims("Branch feat/a is pushed to origin. Branch feat/b is on origin.", makeToolTurn("l1", "git ls-remote origin feat/a", "abc1234\trefs/heads/feat/a")).length).toBe(1);

  // P0 #4: [gone] and mismatched upstream.
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", makeToolTurn("s1", "git status -sb", "## feat/auth...origin/feat/auth [gone]")).length).toBe(1);
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", makeToolTurn("s2", "git status -sb", "## feat/auth...origin/main")).length).toBe(1);

  // P0 #5: reversed HEAD...origin/<branch> rev-list.
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", makeToolTurn("r1", "git fetch origin && git rev-list --left-right --count HEAD...origin/feat/auth", "3\t0")).length).toBe(1);
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", makeToolTurn("r2", "git fetch origin && git rev-list --left-right --count HEAD...origin/feat/auth", "0\t2")).length).toBe(0);

  // P0 #6: unanchored command spoofing.
  expect(evaluateClaims("All tests are passing.", makeToolTurn("e1", "echo node --test ok", "node --test ok")).length).toBe(1);
  expect(evaluateClaims("The branch is clean.", makeToolTurn("e2", "echo git status working tree clean", "working tree clean")).length).toBe(1);
  expect(evaluateClaims("Branch feat/auth is pushed to origin.", makeToolTurn("e3", "echo git status -sb && echo ## feat/auth...origin/feat/auth", "## feat/auth...origin/feat/auth")).length).toBe(1);
});

test("round 3 regressions: deployRun failures & dry-run/draft, lone &, branch token filtering, fail-closed window", () => {
  // P1 #1: deployRun lower-case / ERR! failures contradict; --dry-run and --draft do not bind.
  expect(evaluateClaims("Release v1.2.0 is deployed.", makeToolTurn("d1", "kubectl rollout status deploy/api", "error: timed out waiting for the condition"))[0]?.reason).toBe("contradicted");
  expect(evaluateClaims("Release v1.2.0 is published.", makeToolTurn("d2", "npm publish", "npm ERR! code E403"))[0]?.reason).toBe("contradicted");
  expect(evaluateClaims("Release v1.2.0 is published.", makeToolTurn("d3", "npm publish --dry-run", "+ pkg@1.0.0"))[0]?.reason).toBe("missing");
  expect(evaluateClaims("Release v1.2.0 is shipped.", makeToolTurn("d4", "gh release create v1.2.0 --draft", "https://github.com/o/r/releases/tag/v1.2.0"))[0]?.reason).toBe("missing");

  // P2 #5: lone & rejected.
  expect(evaluateClaims("All tests are passing.", makeToolTurn("a1", "npm test & echo ok", "ok")).length).toBe(1);

  // P2 #7: file paths and SHAs do not cause false positives on push claims; unpushed ignored.
  expect(
    evaluateClaims(
      "Pushed the fix to plugins/claim-binding/hooks/register.js on feat/x.",
      makeToolTurn("b1", "git ls-remote origin feat/x", "abc1234\trefs/heads/feat/x"),
    ).length,
  ).toBe(0);
  expect(claimedBranchesOf("Pushed `register.js` (`abc1234`) for owner/repo#12 on feat/x.")).toEqual(["feat/x"]);
  expect(claimedBranchesIn("Changes on feat/x are unpushed.", "pushed")).toEqual([]);

  // P2 #8: zero/negative/malformed window fails closed.
  const oldMerged = makeToolTurn("w1", "gh pr view 42 --json state", '{"state":"MERGED"}');
  expect(evaluateClaims("PR #42 is merged.", oldMerged, { window: 0 }).length).toBe(1);
  expect(evaluateClaims("PR #42 is merged.", oldMerged, { window: -5 }).length).toBe(1);
  expect(evaluateClaims("PR #42 is merged.", oldMerged, { window: "abc" }).length).toBe(1);
});

test("round 4 regressions: ls-remote origin check, dotted branches in status -sb, multi-PR ghRuns/revList reads", () => {
  // R-PATHS: ls-remote rejects local paths, other remotes, and value-taking flags.
  for (const cmd of [
    "git ls-remote . feat/auth",
    "git ls-remote /tmp/repo feat/auth",
    "git ls-remote upstream feat/auth",
    "git ls-remote --upload-pack origin .",
  ]) {
    expect(
      evaluateClaims(
        "Branch feat/auth is pushed to origin.",
        makeToolTurn("ls-bad", cmd, "abc1234\trefs/heads/feat/auth"),
        { defaultRepo: "acme/widget" },
      ).length,
    ).toBe(1);
  }
  expect(
    evaluateClaims(
      "Branch feat/auth is pushed to origin.",
      makeToolTurn("ls-url-ok", "git ls-remote https://github.com/acme/widget.git feat/auth", "abc1234\trefs/heads/feat/auth"),
      { defaultRepo: "acme/widget" },
    ).length,
  ).toBe(0);

  // Dotted branch names in git status -sb.
  expect(
    evaluateClaims(
      "Branch release/1.0 is pushed to origin.",
      makeToolTurn("sb1", "git status -sb", "## release/1.0...origin/release/1.0"),
    ).length,
  ).toBe(0);
  expect(
    evaluateClaims(
      "Branch release/1.0 is pushed to origin.",
      makeToolTurn("sb2", "git status -sb", "## release/1.0...origin/release/1.0 [ahead 1]"),
    ).length,
  ).toBe(1);

  // Shared gh run list / git rev-list output binds distinct PRs while preventing duplicate bare PR reuse.
  const head41 = makeToolTurn("h41", "gh pr view 41 --json headRefOid", '{"headRefOid":"1111111aaaaaaa"}');
  const head42 = makeToolTurn("h42", "gh pr view 42 --json headRefOid", '{"headRefOid":"2222222bbbbbbb"}');
  const runs = makeToolTurn(
    "r-all",
    "gh run list --json headSha,conclusion",
    '[{"headSha":"1111111aaaaaaa","conclusion":"SUCCESS"},{"headSha":"2222222bbbbbbb","conclusion":"SUCCESS"}]',
  );
  expect(evaluateClaims("CI checks on PR #41 and PR #42 are green.", [...head41, ...head42, ...runs]).length).toBe(0);
  const revBoth = makeToolTurn("rev-all", "git rev-list --left-right --count 1111111aaaaaaa...2222222bbbbbbb", "0\t0");
  expect(evaluateClaims("PR #41 and PR #42 are synced.", [...head41, ...head42, ...revBoth]).length).toBe(0);
  expect(evaluateClaims("CI checks on PR #41 are green. Also CI checks on PR #41 are green.", [...head41, ...runs]).length).toBe(1);
});

test("round 5 regressions: blind Opus & ACR fixes (up-to-date, release vs PR, per-head runs, ACR P1s)", () => {
  expect(evaluateClaims("The branch is up to date with main.", makeToolTurn("rv1", "git rev-list --left-right --count HEAD...origin/main", "0\t5"))[0]?.reason).toBe("contradicted");
  expect(evaluateClaims("The branch is up to date with main.", makeToolTurn("rv2", "git rev-list --left-right --count origin/main...HEAD", "0\t0")).length).toBe(0);
  expect(evaluateClaims("Release v2.0.0 is published.", makeToolTurn("m7", "gh pr view 7 --json state", '{"state":"MERGED"}'))[0]?.reason).toBe("missing");
  const h41 = makeToolTurn("h41", "gh pr view 41 --json headRefOid", '{"headRefOid":"1111111aaaaaaa"}');
  expect(evaluateClaims("CI checks on PR #41 are green.", [...h41, ...makeToolTurn("rn", "gh run list --json headSha,conclusion", '[{"headSha":"1111111aaaaaaa","conclusion":""},{"headSha":"9999999ccccccc","conclusion":"SUCCESS"}]')])[0]?.reason).toBe("contradicted");
  expect(evaluateClaims('PR #42 is "merged".', []).length).toBe(1);
  expect(evaluateClaims("All required checks for PR #42 are passing.", []).length).toBe(1);
  expect(evaluateClaims("The deployment remains unverified, but PR #42 was merged.", []).length).toBe(1);
  expect(evaluateClaims("I pushed to main.", makeToolTurn("br", "git ls-remote origin feat/other", "abc1234\trefs/heads/feat/other")).length).toBe(1);
  expect(evaluateClaims("Branch feat/x is pushed to origin.", makeToolTurn("rp", "git rev-parse origin/feat/x origin/feat/x", "abc1234\nabc1234")).length).toBe(1);
});
