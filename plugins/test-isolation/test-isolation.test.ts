import { expect, test } from "claude-code/testing";
import * as testIsolation from "./hooks/register.js";

const { CAPABILITIES, SHELL_ISOLATION_HINT, DELEGATION_ISOLATION_HINT, register } =
  testIsolation as typeof import("./hooks/register.js") & {
    CAPABILITIES?: readonly string[];
    SHELL_ISOLATION_HINT?: string;
    DELEGATION_ISOLATION_HINT?: string;
  };

const core = { plugin: "engine", tier: "core" } as const;
const leakPattern = new RegExp(
  "(?:[A-Za-z]:[\\\\/]|\\/(?:Us" + "ers|home)\\/|conduc" + "tor3|ui-in" + "box|ae" + "sop)",
  "i",
);

test("exports frozen CAPABILITIES and portable isolation hints", () => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual([
    "home-isolation",
    "home-tripwire",
    "remote-ref-tripwire",
    "fail-closed-wrapper",
  ]);
  expect(typeof SHELL_ISOLATION_HINT).toBe("string");
  expect(typeof DELEGATION_ISOLATION_HINT).toBe("string");
  expect(SHELL_ISOLATION_HINT).toContain("bndry-test-isolation");
  expect(DELEGATION_ISOLATION_HINT).toContain("bndry-test-isolation");
  expect(SHELL_ISOLATION_HINT).not.toMatch(leakPattern);
  expect(DELEGATION_ISOLATION_HINT).not.toMatch(leakPattern);
});

test("attaches eager SHELL_ISOLATION_HINT to core Bash and PowerShell preserving isDeferred", async ($, on) => {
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
      expect(schema.description).toBe(`Core ${tool}\n\n${SHELL_ISOLATION_HINT}`);
    }
  }
});

test("attaches deferred DELEGATION_ISOLATION_HINT to core Agent and Task", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const tool of ["Agent", "Task"]) {
    const schema = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
    expect(schema.isDeferred).toBe(true);
    expect(schema.description).toBe(`Core ${tool}\n\n${DELEGATION_ISOLATION_HINT}`);
  }
});

test("is idempotent on repeated tool.describe calls", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const [tool, hint, expectDeferred] of [
    ["Bash", SHELL_ISOLATION_HINT!, false],
    ["PowerShell", SHELL_ISOLATION_HINT!, false],
    ["Agent", DELEGATION_ISOLATION_HINT!, true],
    ["Task", DELEGATION_ISOLATION_HINT!, true],
  ] as const) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description);
    expect(second.isDeferred).toBe(expectDeferred);
    expect(second.description.indexOf(hint)).toBe(second.description.lastIndexOf(hint));
  }
});

test("ignores unrelated tools, non-core providers, and malformed inputs", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Edit", provider: core },
    { tool: "Write", provider: core },
    { tool: "Bash", provider: { plugin: "mcp", tier: "core" } as const },
    { tool: "Agent", provider: { plugin: "engine", tier: "plugin" } as const },
  ]) {
    const schema = await $.tool.describe({ ...input, description: "Original" });
    expect(schema).toEqual({ description: "Original", isDeferred: false });
  }

  const handlers: { name: string; match?: { tool: string }; fn: (...args: any[]) => Promise<any> }[] = [];
  register((name: string, matchOrFn: any, maybeFn?: any) => {
    if (typeof matchOrFn === "function") handlers.push({ name, fn: matchOrFn });
    else handlers.push({ name, match: matchOrFn, fn: maybeFn });
  });
  const bashFn = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(typeof bashFn).toBe("function");

  const missingProvider = { description: "Original", isDeferred: false };
  expect(await bashFn!({}, { tool: "Bash" }, async () => missingProvider)).toBe(missingProvider);
  for (const malformed of [null, { description: 42 }, { isDeferred: false }]) {
    expect(await bashFn!({}, { tool: "Bash", provider: core }, async () => malformed)).toBe(malformed);
  }
});
