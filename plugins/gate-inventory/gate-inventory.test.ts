import { expect, test } from "claude-code/testing";
import * as gateInventory from "./hooks/register.js";

const { CAPABILITIES, GATE_INVENTORY_HINT, register } = gateInventory as typeof import("./hooks/register.js") & {
  CAPABILITIES?: readonly string[];
  GATE_INVENTORY_HINT?: string;
};

const core = { plugin: "engine", tier: "core" } as const;
const homePathPattern = /(?:[A-Za-z]:[\\/]|(?:^|[\s`"'(])~[\\/]|\/(?:Users|home)\/)/i;

test("exports frozen CAPABILITIES and portable GATE_INVENTORY_HINT", () => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual(["tool.describe"]);

  expect(typeof GATE_INVENTORY_HINT).toBe("string");
  expect(GATE_INVENTORY_HINT).toContain("bndry-gate-inventory");
  expect(GATE_INVENTORY_HINT).not.toMatch(homePathPattern);
});

test("attaches GATE_INVENTORY_HINT to core Bash, PowerShell, Edit, and Write idempotently", async ($, on) => {
  let upstreamDeferred: boolean | undefined = false;
  on("tool.describe", (_, event) =>
    upstreamDeferred === undefined
      ? { description: event.description }
      : { description: event.description, isDeferred: upstreamDeferred },
  );

  for (const tool of ["Bash", "PowerShell", "Edit", "Write"]) {
    for (const flag of [false, true, undefined]) {
      upstreamDeferred = flag;
      const first = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
      expect(first.isDeferred).toBe(flag);
      expect(first.description).toBe(`Core ${tool}\n\n${GATE_INVENTORY_HINT}`);
      expect(first.description).not.toMatch(homePathPattern);

      const second = await $.tool.describe({ tool, description: first.description, provider: core });
      expect(second.description).toBe(first.description);
      expect(second.isDeferred).toBe(flag);
    }
  }
});

test("ignores non-core/MCP providers, unrelated tools, and invalid descriptions", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Agent", provider: core },
    { tool: "SendMessage", provider: core },
    { tool: "Bash", provider: { plugin: "mcp", tier: "core" } as const },
    { tool: "Edit", provider: { plugin: "engine", tier: "plugin" } as const },
    { tool: "Write", provider: { plugin: "other", tier: "user" } as const },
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
  const nonStringDesc = { description: null, isDeferred: false };
  expect(await bashFn!({}, { tool: "Bash", provider: core }, async () => nonStringDesc)).toBe(nonStringDesc);
});
