import { expect, test } from "claude-code/testing";
import * as outputCap from "./hooks/register.js";

const {
  CAPABILITIES,
  OUTPUT_CAP_HINT,
  READ_CAP_HINT,
  assignArm,
  evaluateReadDecision,
  isSubagentPayload,
  parseOutputCapConfig,
  parseReadCapConfig,
  register,
  sessionDirectory,
  sha256Hex,
  sliceOutput,
  wrapLongLines,
} = outputCap as any;

const core = { plugin: "engine", tier: "core" } as const;

test("exports frozen CAPABILITIES and wires idempotent tool.describe on Bash, PowerShell, and Read", async ($, on) => {
  expect(Array.isArray(CAPABILITIES)).toBe(true);
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES.length).toBeGreaterThan(0);

  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
    expect(first.description).toContain(OUTPUT_CAP_HINT);
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description);
  }
  const readDesc = await $.tool.describe({ tool: "Read", description: "Core Read", provider: core });
  expect(readDesc.description).toContain(READ_CAP_HINT);
});

test("pure core: sha256Hex, deterministic session ab bucketing, safe slicing, wrapLongLines, and strict config validation", () => {
  expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

  expect(assignArm("sess-1", 0.5)).toBe(assignArm("sess-1", 0.5));
  expect(assignArm("sess-1", 0)).toBe("A");
  expect(assignArm("sess-1", 1)).toBe("B");

  expect(sessionDirectory("CON")).toMatch(/^session-[a-f0-9]{24}$/);
  expect(sessionDirectory("../escape")).toMatch(/^session-[a-f0-9]{24}$/);

  const under = sliceOutput("hello", 10);
  expect(under.capped).toBe(false);
  expect(under.head).toBe("hello");

  const surrogateText = "a".repeat(59) + "😀" + "m".repeat(200) + "😀" + "z".repeat(39);
  const sliced = sliceOutput(surrogateText, 100);
  expect(sliced.capped).toBe(true);
  expect(sliced.head.length + sliced.tail.length + sliced.omitted).toBe(surrogateText.length);
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  expect(loneSurrogate.test(sliced.head)).toBe(false);
  expect(loneSurrogate.test(sliced.tail)).toBe(false);

  const enc = new TextEncoder();
  const wrapped = wrapLongLines(enc.encode("a".repeat(1999) + "😀" + "b".repeat(10)), 2000);
  expect(wrapped).not.toBeNull();
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(wrapped!);
  expect(decoded.replace(/\n/g, "")).toBe("a".repeat(1999) + "😀" + "b".repeat(10));

  expect(parseOutputCapConfig("{bad").ok).toBe(false);
  expect(parseOutputCapConfig(JSON.stringify({ mode: "bogus", max_chars: 100 })).ok).toBe(false);
  expect(parseOutputCapConfig(JSON.stringify({ mode: "on" })).ok).toBe(false);
  expect(parseOutputCapConfig(JSON.stringify({ mode: "ab", max_chars: 100 })).ok).toBe(true);
  expect(parseOutputCapConfig(JSON.stringify({ read_cap: { mode: "on", max_bytes: 500 } })).ok).toBe(true);
  expect(parseReadCapConfig(JSON.stringify({ mode: "on", max_chars: 20000 })).ok).toBe(true);
  expect(isSubagentPayload({ sessionId: "s1", agentId: "sub-1" })).toBe(true);
  expect(isSubagentPayload({ sessionId: "s1" })).toBe(false);

  const readCfg = parseReadCapConfig(JSON.stringify({ mode: "on", max_bytes: 500, read_line_cap: 400 }));
  expect(readCfg.ok).toBe(true);
  expect(evaluateReadDecision({
    filePath: "/repo/tiny.txt",
    realFilePath: "/repo/tiny.txt",
    sizeBytes: 6,
    lineCountVal: 1,
    limit: 1000,
    offset: 0,
    config: readCfg.config,
    sessionId: "s1",
  }).decision).toBe("allow");
  expect(evaluateReadDecision({
    filePath: "/repo/big.log",
    realFilePath: "/repo/big.log",
    sizeBytes: 2000,
    lineCountVal: 50,
    limit: undefined,
    offset: undefined,
    config: readCfg.config,
    sessionId: "s1",
  }).decision).toBe("deny");
  expect(evaluateReadDecision({
    filePath: "/repo/big.log",
    realFilePath: "/repo/big.log",
    sizeBytes: 2000,
    lineCountVal: 50,
    limit: 100,
    offset: 1,
    config: readCfg.config,
    sessionId: "s1",
  }).decision).toBe("allow");
  expect(evaluateReadDecision({
    filePath: "/repo/alias-no-ext",
    realFilePath: "/repo/diagram.png",
    sizeBytes: 2000,
    lineCountVal: 0,
    limit: undefined,
    offset: undefined,
    config: readCfg.config,
    sessionId: "s1",
  }).decision).toBe("allow");
  expect(evaluateReadDecision({
    filePath: "/repo/fake.png",
    realFilePath: "/repo/big.log",
    sizeBytes: 2000,
    lineCountVal: 0,
    limit: undefined,
    offset: undefined,
    config: readCfg.config,
    sessionId: "s1",
  }).decision).toBe("deny");
});

test("plugin tool.call archives via $ API and falls back inline on hash mismatch", async () => {
  const handlers: any[] = [];
  register((ev: string, ...rest: any[]) => handlers.push({ ev, fn: rest.at(-1) }));
  const callHandler = handlers.find((h) => h.ev === "tool.call").fn;

  const cfgText = JSON.stringify({ mode: "on", max_chars: 50, archive_dir: "/repo/archives" });
  const bigOut = Array.from({ length: 10 }, (_, i) => `item-${i}-data\n`).join("");
  const files = new Map<string, string>([["/repo/.bndry/output-cap.json", cfgText]]);

  const apiOk = {
    session: { cwd: async () => ({ value: "/repo" }) },
    fs: {
      read: async (p: string) => (files.has(p) ? { value: files.get(p) } : { value: undefined }),
      write: async (p: string, content: string) => { files.set(p, content); return { ok: true }; },
    },
  };
  const okRes = await callHandler(apiOk, { tool: "Bash", session_id: "s1", cwd: "/repo" }, async () => ({ result: bigOut }));
  expect(okRes.result).toContain("FULL OUTPUT: /repo/archives/s1/");

  const apiCorrupt = {
    session: { cwd: async () => ({ value: "/repo" }) },
    fs: {
      read: async (p: string) => (p === "/repo/.bndry/output-cap.json" ? { value: cfgText } : { value: "X" + bigOut.slice(1) }),
      write: async () => ({ ok: true }),
    },
  };
  const errRes = await callHandler(apiCorrupt, { tool: "Bash", session_id: "s2", cwd: "/repo" }, async () => ({ result: bigOut }));
  expect(errRes.result.startsWith(bigOut)).toBe(true);
  expect(errRes.result).toContain("archive-verify-hash");
});
