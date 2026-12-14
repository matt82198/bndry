import { expect, test } from "claude-code/testing";
import * as reviewWorkflow from "./hooks/register.js";

const { CAPABILITIES, REVIEW_HINT, DISPATCH_HINT, register } = reviewWorkflow as typeof import("./hooks/register.js") & {
  CAPABILITIES?: readonly string[];
  REVIEW_HINT?: string;
  DISPATCH_HINT?: string;
};

const core = { plugin: "engine", tier: "core" } as const;
const homePathPattern = /(?:[A-Za-z]:[\\/]|(?:^|[\s`"'(])~[\\/]|\/(?:Users|home)\/)/i;

test("exports frozen CAPABILITIES and portable REVIEW_HINT / DISPATCH_HINT", () => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual(["pr-review-guidance", "worker-routing", "dispatch-hints"]);

  expect(typeof REVIEW_HINT).toBe("string");
  expect(typeof DISPATCH_HINT).toBe("string");
  expect(DISPATCH_HINT).toContain(REVIEW_HINT!);
  expect(REVIEW_HINT).toMatch(/roster if present.*headless worker/);
  expect(REVIEW_HINT).toContain("project ledger");
  expect(REVIEW_HINT).toMatch(/in-context review.*blind review.*same commit/);
  expect(REVIEW_HINT).toContain("If independent review is unavailable, report the gap.");
  expect(DISPATCH_HINT).toContain("model: haiku");
  expect(DISPATCH_HINT).toContain("TASK: <id>");
  expect(DISPATCH_HINT).toContain("PURPOSE:");
  expect(DISPATCH_HINT).toContain("docs/worker-roster.md");

  expect(REVIEW_HINT).not.toMatch(homePathPattern);
  expect(DISPATCH_HINT).not.toMatch(homePathPattern);
});

test("attaches deferred DISPATCH_HINT to core Agent and Task", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const tool of ["Agent", "Task"]) {
    const schema = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
    expect(schema.isDeferred).toBe(true);
    expect(schema.description).toBe(`Core ${tool}\n\n${DISPATCH_HINT}`);
    expect(schema.description).not.toMatch(homePathPattern);
  }
});

test("attaches eager REVIEW_HINT to core Bash and PowerShell while preserving isDeferred", async ($, on) => {
  let upstreamDeferred: boolean | undefined = false;
  on("tool.describe", (_, event) =>
    upstreamDeferred === undefined
      ? { description: event.description }
      : { description: event.description, isDeferred: upstreamDeferred },
  );

  for (const tool of ["Bash", "PowerShell"]) {
    for (const flag of [false, true, undefined]) {
      upstreamDeferred = flag;
      const schema = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
      expect(schema.isDeferred).toBe(flag);
      expect(schema.description).toBe(`Core ${tool}\n\n${REVIEW_HINT}`);
      expect(schema.description).not.toContain("model: haiku");
      expect(schema.description).not.toMatch(homePathPattern);
    }
  }
});

test("is idempotent on repeated tool.describe calls and downstream text", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const [tool, hint, expectDeferred] of [
    ["Agent", DISPATCH_HINT!, true],
    ["Task", DISPATCH_HINT!, true],
    ["Bash", REVIEW_HINT!, false],
    ["PowerShell", REVIEW_HINT!, false],
  ] as const) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(first.isDeferred).toBe(expectDeferred);

    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description);
    expect(second.isDeferred).toBe(expectDeferred);

    const wrapped = `${first.description}\n\nDownstream hook note`;
    const third = await $.tool.describe({ tool, description: wrapped, provider: core });
    expect(third.description).toBe(wrapped);
    expect(third.isDeferred).toBe(expectDeferred);
    expect(third.description.indexOf(hint)).toBe(third.description.lastIndexOf(hint));
  }
});

test("ignores non-core/MCP providers and unrelated tools", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Edit", provider: core },
    { tool: "Write", provider: core },
    { tool: "SendMessage", provider: core },
    { tool: "Agent", provider: { plugin: "mcp", tier: "core" } as const },
    { tool: "Task", provider: { plugin: "engine", tier: "plugin" } as const },
    { tool: "Bash", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "PowerShell", provider: { plugin: "other", tier: "core" } as const },
  ]) {
    const schema = await $.tool.describe({ ...input, description: "Original" });
    expect(schema).toEqual({ description: "Original", isDeferred: false });
  }
});

test("guards against missing provider and non-string descriptions", async () => {
  const handlers: { name: string; match?: { tool: string }; fn: (...args: any[]) => Promise<any> }[] = [];
  register((name: string, matchOrFn: any, maybeFn?: any) => {
    if (typeof matchOrFn === "function") handlers.push({ name, fn: matchOrFn });
    else handlers.push({ name, match: matchOrFn, fn: maybeFn });
  });

  const agentFn = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Agent")?.fn;
  const bashFn = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(typeof agentFn).toBe("function");
  expect(typeof bashFn).toBe("function");

  const missingProvider = { description: "Original", isDeferred: false };
  expect(await agentFn!({}, { tool: "Agent" }, async () => missingProvider)).toBe(missingProvider);
  expect(await bashFn!({}, { tool: "Bash" }, async () => missingProvider)).toBe(missingProvider);

  for (const malformed of [{ isDeferred: false }, { description: 42, isDeferred: false }, { description: null }, null]) {
    expect(await agentFn!({}, { tool: "Agent", provider: core }, async () => malformed)).toBe(malformed);
    expect(await bashFn!({}, { tool: "Bash", provider: core }, async () => malformed)).toBe(malformed);
  }
});
