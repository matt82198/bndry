import { expect, test } from "claude-code/testing";
import * as trustBoundary from "./hooks/register.js";

const { CAPABILITIES, TRUST_BOUNDARY_HINT, register } = trustBoundary as typeof import("./hooks/register.js") & {
  CAPABILITIES?: readonly string[];
  TRUST_BOUNDARY_HINT?: string;
};

const core = { plugin: "engine", tier: "core" } as const;
const homePathPattern = /(?:[A-Za-z]:[\\/]|(?:^|[\s`"'(])~[\\/]|\/(?:Users|home)\/)/i;

test("exports frozen CAPABILITIES and portable TRUST_BOUNDARY_HINT", () => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES!.length).toBeGreaterThan(0);

  expect(typeof TRUST_BOUNDARY_HINT).toBe("string");
  expect(TRUST_BOUNDARY_HINT).toContain("--no-verify");
  expect(TRUST_BOUNDARY_HINT).not.toMatch(homePathPattern);
});

test("attaches TRUST_BOUNDARY_HINT to core guarded tools idempotently and ignores non-core/unrelated tools", async ($, on) => {
  let upstreamDeferred: boolean | undefined = false;
  on("tool.describe", (_, event) =>
    upstreamDeferred === undefined
      ? { description: event.description }
      : { description: event.description, isDeferred: upstreamDeferred },
  );

  for (const tool of ["Edit", "Write", "NotebookEdit", "Bash", "PowerShell"]) {
    for (const flag of [false, true, undefined]) {
      upstreamDeferred = flag;
      const first = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
      expect(first.isDeferred).toBe(flag);
      expect(first.description).toBe(`Core ${tool}\n\n${TRUST_BOUNDARY_HINT}`);

      const second = await $.tool.describe({ tool, description: first.description, provider: core });
      expect(second.description).toBe(first.description);
      expect(second.isDeferred).toBe(flag);
    }
  }

  upstreamDeferred = false;
  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Agent", provider: core },
    { tool: "Bash", provider: { plugin: "mcp", tier: "core" } as const },
    { tool: "Edit", provider: { plugin: "engine", tier: "plugin" } as const },
  ]) {
    const schema = await $.tool.describe({ ...input, description: "Original" });
    expect(schema).toEqual({ description: "Original", isDeferred: false });
  }
});

test("tool.check denies bypass flags and conflicting payloads, and allows clean commands", async () => {
  const handlers: { name: string; match?: { tool: readonly string[] }; fn: (...args: any[]) => Promise<any> }[] = [];
  register((name: string, matchOrFn: any, maybeFn?: any) => {
    if (typeof matchOrFn === "function") handlers.push({ name, fn: matchOrFn });
    else handlers.push({ name, match: matchOrFn, fn: maybeFn });
  });

  const checkFn = handlers.find((h) => h.name === "tool.check")?.fn;
  expect(typeof checkFn).toBe("function");

  const allowNext = async () => ({ decision: "allow" });

  for (const cmd of [
    "git push --force origin feat/work",
    "git push --forc\\e origin feat/work",
    "env git push --force origin feat/work",
    "bash -c 'git commit --no-verify -m x'",
    "awk 'BEGIN{system(\"git push --force origin feat/work\")}'",
    "git -c alias.p='push --force' p",
    "HP=/dev/null git --config-env core.hooksPath=HP commit -m x",
    "git commit --no-veri -m x",
    "git push --force-with-l origin feat/work",
    "git config -f .git/config core.hooksPath /dev/null",
    "git commit --no-verify -m x",
    "gh pr merge 42 --admin=true",
    "true & git push --force origin feat/work",
    "echo $(git commit --no-verify -m x)",
    "HUSKY=0; export HUSKY; git commit -m x",
    "$env:HUSKY = '0'; git commit -m x",
    "git config set core.hooksPath /dev/null",
    "git push origin -- +feat/x",
    "cat <(git commit --no-verify)",
    "(git commit --no-verify) >/dev/null",
    "g\\\nit commit --no-\\\nverify",
    "$'git' commit $'--no-verify'",
    "bash -ce \"git commit --no-verify\"",
    "gh api -X DELETE repos/owner/repo/issues/../rulesets",
    "curl -X DELETE --url=https://api.github.com/repos/owner/repo/rulesets",
    "curl -X POST https://api.github.com/graphql -d @payload.json",
    "HUSKY=0 bash -c \"git commit -m msg\"",
    "GIT_CONFIG_KEY_0=remote.origin.push git push",
    "git push --force-w=main",
    "git -c include.path=/tmp/evil.cfg commit -m x",
    "git config include.path ../evil.cfg",
    "git config remote.origin.push HEAD:refs/heads/main",
    "claude plugin disable trust-boundary@bndry",
    "rm -rf .claude/hooks",
  ]) {
    const res = await checkFn!({}, { tool: "Bash", input: { command: cmd } }, allowNext);
    expect(res.decision).toBe("deny");
  }

  const writeGuardrail = await checkFn!(
    {},
    { tool: "Write", input: { file_path: ".claude/settings.json" } },
    allowNext,
  );
  expect(writeGuardrail.decision).toBe("deny");

  const writeNormal = await checkFn!(
    {},
    { tool: "Write", input: { file_path: "src/app.js" } },
    allowNext,
  );
  expect(writeNormal.decision).toBe("allow");

  const conflicting = await checkFn!(
    {},
    { tool: "Bash", args: { command: "git status" }, input: { command: "git push --force" } },
    allowNext,
  );
  expect(conflicting.decision).toBe("deny");

  for (const cmd of ["git status", "git push -u origin feat/work", "gh pr merge 42 --admin=false"]) {
    const res = await checkFn!({}, { tool: "Bash", input: { command: cmd } }, allowNext);
    expect(res.decision).toBe("allow");
  }
});
