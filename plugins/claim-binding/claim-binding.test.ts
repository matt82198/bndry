import { expect, test } from "claude-code/testing";
import * as claimBinding from "./hooks/register.js";

const {
  CAPABILITIES,
  CLAIM_BINDING_HINT,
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
