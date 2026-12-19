import { expect, test } from "claude-code/testing";
import * as receiptGate from "./hooks/register.js";

const { CAPABILITIES, RECEIPT_GATE_HINT, register } = receiptGate as typeof import("./hooks/register.js") & {
  CAPABILITIES?: readonly string[];
  RECEIPT_GATE_HINT?: string;
};

const core = { plugin: "engine", tier: "core" } as const;
const homePathPattern = /(?:[A-Za-z]:[\\/]|(?:^|[\s`"'(])~[\\/]|\/(?:Users|home)\/)/i;
const leakPattern = /\baesop\b|conductor3|py-shard-|claudemd/i;

test("exports frozen CAPABILITIES and portable RECEIPT_GATE_HINT", () => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual([
    "tree-bound-receipts",
    "base-tree-keyring",
    "offline-verification",
    "fail-closed-boundaries",
  ]);

  expect(typeof RECEIPT_GATE_HINT).toBe("string");
  expect(RECEIPT_GATE_HINT).toContain("HEAD^{tree}");
  expect(RECEIPT_GATE_HINT).toContain("base-branch keyring");
  expect(RECEIPT_GATE_HINT).not.toMatch(homePathPattern);
  expect(RECEIPT_GATE_HINT).not.toMatch(leakPattern);
});

test("attaches RECEIPT_GATE_HINT to core Bash and PowerShell while preserving isDeferred", async ($, on) => {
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
      expect(schema.description).toBe(`Core ${tool}\n\n${RECEIPT_GATE_HINT}`);
      expect(schema.description).not.toMatch(homePathPattern);
      expect(schema.description).not.toMatch(leakPattern);
    }
  }
});

test("is idempotent on repeated tool.describe calls", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description);
    expect(second.description.indexOf(RECEIPT_GATE_HINT!)).toBe(second.description.lastIndexOf(RECEIPT_GATE_HINT!));
  }
});

test("ignores non-core providers, unrelated tools, and malformed descriptions", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Edit", provider: core },
    { tool: "Write", provider: core },
    { tool: "Agent", provider: core },
    { tool: "Bash", provider: { plugin: "mcp", tier: "core" } as const },
    { tool: "PowerShell", provider: { plugin: "engine", tier: "plugin" } as const },
  ]) {
    const schema = await $.tool.describe({ ...input, description: "Original" });
    expect(schema).toEqual({ description: "Original", isDeferred: false });
  }

  const handlers: { name: string; match?: { tool: string }; fn: (...args: any[]) => Promise<any> }[] = [];
  register((name: string, a: any, b?: any) => {
    handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b });
  });
  const bashFn = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(typeof bashFn).toBe("function");

  for (const malformed of [{ isDeferred: false }, { description: 42 }, { description: null }, null]) {
    expect(await bashFn!({}, { tool: "Bash", provider: core }, async () => malformed)).toBe(malformed);
  }
});
