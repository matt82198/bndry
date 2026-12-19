import { expect, test } from "claude-code/testing";
import * as secretScanner from "./hooks/register.js";

const { CAPABILITIES, SECRET_SCANNER_HINT, detectGitHookBypass, register } = secretScanner as any;
const core = { plugin: "engine", tier: "core" } as const;

test("CAPABILITIES and SECRET_SCANNER_HINT expose frozen contract and idempotent tool.describe", async ($, on) => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual([
    "secret-scanner",
    "pretooluse-git-scan",
    "pre-commit-staged-scan",
    "pre-push-range-scan",
    "fail-closed-boundaries",
  ]);

  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(first.description).toContain(SECRET_SCANNER_HINT);
    expect(second.description.indexOf(SECRET_SCANNER_HINT)).toBe(
      second.description.lastIndexOf(SECRET_SCANNER_HINT),
    );
  }
  expect(
    await $.tool.describe({ tool: "Bash", description: "Custom", provider: { plugin: "mcp", tier: "user" } as any }),
  ).toEqual({ description: "Custom", isDeferred: false });
  expect(await $.tool.describe({ tool: "Read", description: "Original", provider: core })).toEqual({
    description: "Original",
    isDeferred: false,
  });
});

test("detectGitHookBypass catches bypass flags and ignores quoted commit messages or benign commands", () => {
  for (const cmd of [
    "git commit --no-verify -m x",
    "git push --no-verify origin feat",
    "git commit -n -m x",
    "git -c core.hooksPath=/dev/null commit -m x",
    "git config core.hooksPath /dev/null",
    "GIT_CONFIG_KEY_0=core.hooksPath git push origin feat",
    "HUSKY=0 git commit -m x",
    "HUSKY_SKIP_HOOKS=1 git push origin feat",
    "SKIP_SIMPLE_GIT_HOOKS=1 git commit -m x",
  ]) {
    expect(detectGitHookBypass(cmd), cmd).not.toBeNull();
  }
  for (const ok of [
    "git status",
    "git push -n origin feat",
    'git commit -m "mentions --no-verify and core.hooksPath in quotes"',
    "git config --get core.hooksPath",
  ]) {
    expect(detectGitHookBypass(ok), ok).toBeNull();
  }
});

test("tool.check fails closed on bypass commands, invalid ceiling, or downstream errors", async ($, on) => {
  let downstream: any = { decision: "allow" };
  let shouldThrow = false;
  on("tool.check", () => {
    if (shouldThrow) throw new Error("downstream boom");
    return downstream;
  });

  expect((await $.tool.check({ tool: "Bash", input: { command: "git status" } })).decision).toBe("allow");
  expect((await $.tool.check({ tool: "PowerShell", input: { command: "git commit --no-verify -m x" } })).decision).toBe(
    "deny",
  );
  expect((await $.tool.check({ tool: "Bash", input: { command: "git commit -n -m x" } })).decision).toBe("deny");
  expect((await $.tool.check({ tool: "Bash", input: { command: "git -c core.hooksPath=/dev/null push" } })).decision).toBe(
    "deny",
  );
  expect((await $.tool.check({ tool: "Bash", input: { command: "git status" }, ceiling: "ask" })).decision).toBe("ask");
  expect((await $.tool.check({ tool: "Bash", input: { command: "git status" }, ceiling: "deny" })).decision).toBe("deny");
  expect((await $.tool.check({ tool: "Bash", input: { command: "git status" }, ceiling: "bogus" as any })).decision).toBe(
    "deny",
  );

  shouldThrow = true;
  expect((await $.tool.check({ tool: "Bash", input: { command: "git status" } })).decision).toBe("deny");

  const handlers: any[] = [];
  register((name: string, a: any, b?: any) => handlers.push({ name, fn: typeof a === "function" ? a : b }));
  const tc = handlers.find((h) => h.name === "tool.check").fn;
  expect((await tc({}, { tool: "Bash", input: { command: "git status" } }, async () => ({ decision: "allow", isError: true }))).decision).toBe("deny");
  expect((await tc({}, { tool: "Bash", input: { command: "git status" } }, async () => ({ decision: "allow", deny: "bad" }))).decision).toBe("deny");
  expect(handlers.some((h) => h.name === "tool.check")).toBe(true);
  expect(handlers.some((h) => h.name === "tool.describe")).toBe(true);
});
