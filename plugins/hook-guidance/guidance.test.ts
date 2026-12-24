import { expect, test } from "claude-code/testing";
import * as hookGuidance from "./hooks/register.js";

const {
  CAPABILITIES,
  DEFAULT_LEARNING_CONFIG,
  DEFERRED_HINTS,
  EAGER_HINTS,
  EVIDENCE_INVARIANT,
  extractDenialRule,
  formatLearnedRulesHint,
  normalizeLearningConfig,
  pruneAndBoundStore,
  recordDenialInStore,
  register,
  selectPromotedRules,
} = hookGuidance as typeof import("./hooks/register.js") & {
  CAPABILITIES?: readonly string[];
  DEFAULT_LEARNING_CONFIG?: {
    mode: string;
    minCount: number;
    minSessions: number;
    maxRulesPerTool: number;
    maxBytesPerTool: number;
    ttlDays: number;
  };
  HARD_STOPS_HINT?: string;
  extractDenialRule?: (input: any) => string;
  formatLearnedRulesHint?: (rules: string[], maxBytes?: number) => string;
  normalizeLearningConfig?: (raw: any, envMode?: any) => any;
  pruneAndBoundStore?: (rawStore: any, cfg: any, nowMs?: number) => any;
  recordDenialInStore?: (rawStore: any, obs: any, cfg: any) => any;
  selectPromotedRules?: (rawStore: any, cfg: any, nowMs?: number) => Record<string, string[]>;
};

const core = { plugin: "engine", tier: "core" } as const;
const unreadCue = "This existing target has no Read in this conversation";
const callReadCue = "Call Read on it before drafting Edit or Write.";
const normMockPath = (p: string) =>
  String(p ?? "")
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:(?=\/(?:work|repo)(?:\/|$))/, "");

test("CAPABILITIES exports frozen mechanical capability tokens without subjective workflow prose", () => {
  const caps = CAPABILITIES;
  expect(Array.isArray(caps)).toBe(true);
  expect(Object.isFrozen(caps)).toBe(true);
  expect(caps).toEqual([
    "claim-binding",
    "unread-read-cue",
    "adaptive-learning",
    "failure-guidance",
  ]);
  expect((hookGuidance as Record<string, unknown>).DISPATCH_HINT).toBeUndefined();
  expect((hookGuidance as Record<string, unknown>).HARD_STOPS_HINT).toBeUndefined();
  expect(DEFAULT_LEARNING_CONFIG).toEqual({
    mode: "auto",
    minCount: 3,
    minSessions: 2,
    maxRulesPerTool: 3,
    maxBytesPerTool: 350,
    ttlDays: 14,
  });
});

test("Agent, Task, Bash, and PowerShell emit zero subjective review, routing, or hard-stop prose", async ($, on) => {
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  const forbidden = [
    "For every PR",
    "in-context review",
    "blind review",
    "project ledger",
    "docs/worker-roster.md",
    "TASK: <id>",
    "PURPOSE:",
    "model: haiku",
    "STOP and confirm with the user first",
    "production deploys",
  ];
  for (const tool of ["Agent", "Task", "Bash", "PowerShell", "Read", "SendMessage"]) {
    const initial = await $.tool.describe({ tool, description: "Tool", provider: core });
    const { description } = await $.tool.describe({ tool, description: initial.description, provider: core });
    expect(description).toBe(initial.description);
    expect(initial.isDeferred).toBe(tool === "Agent" || tool === "Task" || tool === "SendMessage");
    for (const phrase of forbidden) {
      expect(description).not.toContain(phrase);
    }
  }
});

test("deferred built-ins preserve deferred ToolSearch placement and mechanical SendMessage cue", async ($, on) => {
  on("tool.describe", (_, event) => ({
    description: event.description + " from another hook",
    isDeferred: false,
  }));

  for (const tool of ["Agent", "Task"]) {
    const schema = await $.tool.describe({
      tool,
      description: "Core description",
      provider: core,
    });
    expect(schema.isDeferred).toBe(true);
    expect(schema.description).toBe("Core description from another hook");
  }

  const sendMsg = await $.tool.describe({
    tool: "SendMessage",
    description: "Core description",
    provider: core,
  });
  expect(sendMsg.isDeferred).toBe(true);
  expect(sendMsg.description).toContain("Core description from another hook");
  expect(sendMsg.description).toContain("undrained prior message");
});

test("eager file-safety built-ins carry Read-before-Edit/Write hints without deferring", async ($, on) => {
  let upstreamDeferred = false;
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: upstreamDeferred }));

  const editSchema = await $.tool.describe({
    tool: "Edit",
    description: "Core Edit description",
    provider: core,
  });
  expect(editSchema.isDeferred).toBe(false);
  expect(editSchema.description).toContain("Shell or grep output (cat, sed, head, tail, grep, git diff)");

  const writeSchema = await $.tool.describe({
    tool: "Write",
    description: "Core Write description",
    provider: core,
  });
  expect(writeSchema.isDeferred).toBe(false);
  expect(writeSchema.description).toContain("To overwrite an existing file, call Read");

  upstreamDeferred = true;
  expect((await $.tool.describe({ tool: "Edit", description: "Core Edit description", provider: core })).isDeferred).toBe(true);
});

test("Bash and PowerShell preserve eager placement and carry mechanical known command shapes only", async ($, on) => {
  let upstreamDeferred = false;
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: upstreamDeferred }));

  for (const tool of ["Bash", "PowerShell"]) {
    const baseDesc = `Core ${tool}`;
    const schema = await $.tool.describe({ tool, description: baseDesc, provider: core });
    expect(schema.isDeferred).toBe(false);
    expect(schema.description).toContain("Known command shapes:");
    expect(schema.description).not.toContain("STOP and confirm");
    expect(schema.description).not.toContain("For every PR");
    expect(schema.description).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(schema.description).not.toMatch(/~\/|\bUsers\b/i);
  }

  upstreamDeferred = true;
  expect((await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).isDeferred).toBe(true);
  expect((await $.tool.describe({ tool: "PowerShell", description: "Core PowerShell", provider: core })).isDeferred).toBe(true);
});

test("all mechanical hints are appended idempotently even across chained hooks", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const tool of ["SendMessage", "Edit", "Write", "Bash", "PowerShell"]) {
    const first = await $.tool.describe({
      tool,
      description: "Core description",
      provider: core,
    });
    const hint = first.description.slice("Core description\n\n".length);
    expect(hint.length).toBeGreaterThan(0);

    const second = await $.tool.describe({
      tool,
      description: first.description,
      provider: core,
    });
    expect(second.description).toBe(first.description);
    expect(second.description.indexOf(hint)).toBe(second.description.lastIndexOf(hint));

    const wrapped = first.description + "\n\nTrailing note from later hook";
    const third = await $.tool.describe({
      tool,
      description: wrapped,
      provider: core,
    });
    expect(third.description).toBe(wrapped);
    expect(third.description.indexOf(hint)).toBe(third.description.lastIndexOf(hint));
  }
});

test("unrelated tools and non-core providers remain completely untouched", async ($, on) => {
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));

  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Glob", provider: core },
    { tool: "Grep", provider: core },
    { tool: "Bash", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "PowerShell", provider: { plugin: "other", tier: "core" } as const },
    { tool: "Agent", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "Agent", provider: { plugin: "engine", tier: "plugin" } as const },
    { tool: "Edit", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "Write", provider: { plugin: "other", tier: "core" } as const },
    { tool: "Task", provider: { plugin: "other", tier: "core" } as const },
    { tool: "SendMessage", provider: { plugin: "fixture", tier: "user" } as const },
  ]) {
    const schema = await $.tool.describe({ ...input, description: "Original" });
    expect(schema).toEqual({ description: "Original", isDeferred: false });
  }
});

test("shell and grep inspection of existing unread files adds one targeted Read cue and does not repeat", async ($, on) => {
  const existing = new Set(["/work/wt/tools/CLAUDE.md", "/work/wt/queue.ini", "/work/wt/scripts/check.ps1"]);
  on("session.cwd" as any, () => ({ value: "/work/primary" }));
  on("fs.stat" as any, (_, e: any) =>
    existing.has(normMockPath(e.path)) ? { value: { kind: "file", size: 120 } } : { value: undefined },
  );
  on("tool.call", (_, e: any) => ({ result: `inspected ${e.tool}`, isError: false }));

  const call = (tool: string, id: string, args: any) =>
    ($.tool as any).call({ tool, tool_use_id: id, agentId: "worker-unread", args });

  const first = await call("Bash", "u1", { command: 'cd "/work/wt" && sed -n 10,20p tools/CLAUDE.md' });
  expect(first.result).toContain("inspected Bash");
  expect(first.result).toContain(unreadCue);
  expect(first.result).toContain("/work/wt/tools/CLAUDE.md");
  expect(first.result).toContain(callReadCue);

  expect((await call("Bash", "u2", { command: 'cd "/work/wt" && grep -n stats tools/CLAUDE.md' })).result).toBe(
    "inspected Bash",
  );

  const psRes = await call("PowerShell", "u3", { command: "Get-Content /work/wt/scripts/check.ps1" });
  expect(psRes.result).toContain(unreadCue);
  expect(psRes.result).toContain("/work/wt/scripts/check.ps1");

  const grepRes = await call("Grep", "u4", { pattern: "status=", path: "/work/wt/queue.ini" });
  expect(grepRes.result).toContain(unreadCue);
  expect(grepRes.result).toContain("/work/wt/queue.ini");
});

test("already-read targets and absent/directory targets receive zero cue bytes", async ($, on) => {
  const drive = "C";
  const segs = ["sandbox", "wt"];
  const slashRoot = [drive + ":", ...segs].join("/");
  const msysRoot = ["", drive.toLowerCase(), ...segs].join("/");
  const winRoot = [drive + ":", ...segs].join("\\");
  const slashPath = (leaf: string) => [slashRoot, leaf].join("/");
  const msysPath = (leaf: string) => [msysRoot, leaf].join("/");
  const winPath = (leaf: string) => [winRoot, leaf].join("\\");
  const subdirSuffix = ["", ...segs, "subdir"].join("/");

  const files = new Set([
    slashPath("guide.md").toLowerCase(),
    msysPath("guide.md").toLowerCase(),
    slashPath("stale.ini").toLowerCase(),
    msysPath("stale.ini").toLowerCase(),
  ]);
  on("session.cwd" as any, () => ({ value: slashRoot }));
  on("fs.stat" as any, (_, e: any) => {
    // POSIX hosts can resolve a mock drive path relative to the runner's cwd.
    const p = normMockPath(e.path).toLowerCase().replace(/^.*\/(?=c:\/sandbox\/wt\/)/, "");
    if (files.has(p)) return { value: { kind: "file", size: 64 } };
    return p.endsWith(subdirSuffix) ? { value: { kind: "directory", size: 0 } } : { value: undefined };
  });
  on("tool.call", (_, e: any) =>
    e.tool === "Read" && String(e.args?.file_path).endsWith("missing.md")
      ? { result: "File does not exist.", isError: true }
      : { result: "raw-output", isError: false },
  );

  const call = (tool: string, id: string, args: any) =>
    ($.tool as any).call({ tool, tool_use_id: id, agentId: "worker-states", args });
  await call("Read", "r1", { file_path: msysPath("guide.md") });
  await call("Read", "r2", { file_path: winPath("stale.ini") });
  expect((await call("Bash", "b1", { command: `sed -n 1,5p ${slashPath("guide.md")} ${slashPath("stale.ini")}` })).result).toBe(
    "raw-output",
  );
  expect((await call("Bash", "b2", { command: `ls ${slashPath("subdir")} && test -f ${slashPath("brand-new.py")}` })).result).toBe(
    "raw-output",
  );

  const missing = "/work/wt/missing.md";
  await call("Read", "r3", { file_path: missing });
  files.add(missing);
  expect((await call("Bash", "b3", { command: "cat " + missing })).result).toContain(unreadCue);
});

test("read state is isolated per agentId and cleared when an agent spawns or session restarts", async ($, on) => {
  on("session.cwd" as any, () => ({ value: "/repo" }));
  on("fs.stat" as any, (_, e: any) =>
    normMockPath(e.path) === "/repo/target.py" ? { value: { kind: "file", size: 50 } } : { value: undefined },
  );
  on("tool.call", () => ({ result: "ok", isError: false }));
  on("agent.spawn", () => ({ model: "claude-haiku-5-5", agentId: "sub-a" }));
  on("session.start", () => ({ cwd: "/repo" }));

  await ($.tool as any).call({ tool: "Read", tool_use_id: "m1", args: { file_path: "/repo/target.py" } });
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "m2", args: { command: "sed -n 1,5p /repo/target.py" } })).result).toBe("ok");
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "s1", agentId: "sub-a", args: { command: "sed -n 1,5p /repo/target.py" } })).result).toContain(unreadCue);

  await ($.tool as any).call({ tool: "Read", tool_use_id: "s-read", agentId: "sub-a", args: { file_path: "/repo/target.py" } });
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "s-ok", agentId: "sub-a", args: { command: "sed -n 1,5p /repo/target.py" } })).result).toBe("ok");

  await ($.agent as any).spawn({ prompt: "TASK: next", description: "worker" });
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "s2", agentId: "sub-a", args: { command: "sed -n 1,5p /repo/target.py" } })).result).toContain(unreadCue);

  await ($.session as any).start({ source: "clear", cwd: "/repo" });
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "m3", args: { command: "sed -n 1,5p /repo/target.py" } })).result).toContain(unreadCue);
});

test("prompt.context appends claim-binding invariant once and preserves upstream blocks", async ($, on) => {
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  const base = [{ name: "fixture", text: "Existing context" }];
  const first = await $.prompt.context({ blocks: base });
  expect(first.blocks).toEqual([...base, EVIDENCE_INVARIANT]);
  expect((await $.prompt.context({ blocks: first.blocks })).blocks).toEqual(first.blocks);
  expect((await $.prompt.context({ blocks: base })).blocks).toEqual(first.blocks);
});

test("prompt.context skips injection when claim-binding invariant already exists", async ($, on) => {
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  const existing = [EVIDENCE_INVARIANT];
  expect((await $.prompt.context({ blocks: existing })).blocks).toEqual(existing);
});

type Handler = { name: string; match?: { tool: any }; fn: (...args: any[]) => Promise<any> };

function captureHandlers(): Handler[] {
  const handlers: Handler[] = [];
  register((name: string, matchOrFn: any, maybeFn?: any) => {
    if (typeof matchOrFn === "function") handlers.push({ name, fn: matchOrFn });
    else handlers.push({ name, match: matchOrFn, fn: maybeFn });
  });
  return handlers;
}

function describeHandler(handlers: Handler[], tool: string) {
  const found = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === tool);
  if (!found) throw new Error(`no tool.describe handler for ${tool}`);
  return found.fn;
}

function contextHandler(handlers: Handler[]) {
  const found = handlers.find((h) => h.name === "prompt.context");
  if (!found) throw new Error("no prompt.context handler");
  return found.fn;
}

test("malformed or partial events fail safe without throwing", async () => {
  const handlers = captureHandlers();
  const describeAgent = describeHandler(handlers, "Agent");
  const describeEdit = describeHandler(handlers, "Edit");
  const context = contextHandler(handlers);

  const rawBase = { description: "Original", isDeferred: false };
  expect(await describeAgent({}, { tool: "Agent", description: "Original" }, async () => rawBase)).toBe(rawBase);

  const noDesc = { isDeferred: false };
  expect(await describeEdit({}, { tool: "Edit", provider: core }, async () => noDesc)).toBe(noDesc);

  const noBlocks = { sentinel: true };
  expect(await context({}, { blocks: [] }, async () => noBlocks)).toBe(noBlocks);

  const dupBlocks = { blocks: [EVIDENCE_INVARIANT] };
  expect(await context({}, { blocks: dupBlocks.blocks }, async () => dupBlocks)).toBe(dupBlocks);

  const callHook = handlers.find((h) => h.name === "tool.call")?.fn;
  expect(typeof callHook).toBe("function");
  const errBase = { result: "command failed", isError: true };
  expect(await callHook!({}, { tool: "Bash", args: { command: "cat a.py" } }, async () => errBase)).toBe(errBase);
  const deniedBase = { deny: "blocked" };
  expect(await callHook!({}, { tool: "Bash", args: { command: "cat a.py" } }, async () => deniedBase)).toBe(deniedBase);
  const okBase = { result: "line 1", isError: false };
  const brokenDollar = {
    session: {
      cwd: async () => {
        throw new Error("no cwd");
      },
    },
    fs: {
      stat: async () => {
        throw new Error("stat boom");
      },
    },
  };
  expect(await callHook!(brokenDollar, { tool: "Bash", args: { command: "cat /tmp/a.py" } }, async () => okBase)).toEqual(okBase);
});

test("extractDenialRule prefers HINT, sanitizes paths/hex/UUIDs/secrets, caps at 160 chars, and ignores non-policy errors", () => {
  expect(typeof extractDenialRule).toBe("function");

  const winHookPath = ["C:", "Sandbox", "alice", "hooks", "guard.mjs"].join("\\");
  const winRepoPath = ["D:", "Users", "alice", "repo"].join("\\");
  const fakeSk = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz"].join("-");
  const fakeGh = ["ghp", "1234567890abcdefghijklmnopqrstuv"].join("_");
  const fakeJwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjMifQ", "sig1234567890"].join(".");

  const withHint = {
    isError: true,
    result:
      `Error: PreToolUse:Bash hook error: [node "${winHookPath}"]: Policy blocked.\n` +
      `HINT: Never run npm test in ${winRepoPath} or /Users/bob/app; use pnpm test instead.`,
  };
  const extractedHint = extractDenialRule!(withHint);
  expect(extractedHint).toContain("Never run npm test");
  expect(extractedHint).toContain("use pnpm test instead.");
  expect(extractedHint).not.toMatch(/[A-Za-z]:\\/);
  expect(extractedHint).not.toContain("/Users/bob");

  const withoutHint = {
    isError: true,
    result:
      "PreToolUse:Bash hook error: [bash /tmp/check.sh]: Denied commit 6cc917d9209fb9b1be97d2aa01d96642592659b9 " +
      `for session 51a79147-80e9-4402-95ea-ac8cae3b0434 with token ${fakeSk} ` +
      `and ${fakeGh}; run lint first.`,
  };
  const sanitized = extractDenialRule!(withoutHint);
  expect(sanitized).toContain("run lint first.");
  expect(sanitized).not.toContain("/tmp/check.sh");
  expect(sanitized).not.toContain("6cc917d9209f");
  expect(sanitized).not.toContain("51a79147-80e9-4402-95ea-ac8cae3b0434");
  expect(sanitized).not.toContain("sk-ant-");
  expect(sanitized).not.toContain("ghp_123456");

  const jwtDenied = extractDenialRule!({
    deny: `Blocked request with Authorization: Bearer ${fakeJwt}`,
  });
  expect(jwtDenied).toContain("Blocked request");
  expect(jwtDenied).not.toContain("eyJhbGci");

  const verbose = extractDenialRule!({
    deny: "Policy blocked: " + "always verify clean working tree before running release commands ".repeat(5),
  });
  expect(verbose.length).toBeGreaterThan(0);
  expect(verbose.length).toBeLessThanOrEqual(160);

  for (const nonPolicy of [
    { isError: true, result: "File does not exist." },
    { isError: true, result: "Error: ENOENT: no such file or directory, open '/work/missing.txt'" },
    { isError: true, result: "Exit code 1\nFAILED tests/unit.test.ts" },
    { isError: true, result: "String to replace not found in file." },
    { isError: true, result: "bash: foobar: command not found" },
    { result: "ok", isError: false },
  ]) {
    expect(extractDenialRule!(nonPolicy)).toBe("");
  }
});

test("bounded store enforces 64 entries max, 8 sessions per entry, TTL expiry, and 3 rules / 350 byte caps", () => {
  const cfg = normalizeLearningConfig!({ learning: { minCount: 2, minSessions: 2, maxRulesPerTool: 3, maxBytesPerTool: 350, ttlDays: 14 } });
  let store: any = { version: 1, entries: [] };
  const t0 = 1_700_000_000_000;

  for (let i = 0; i < 70; i++) {
    store = recordDenialInStore!(
      store,
      { tool: "Bash", rule: `Rule number ${i} keep commands deterministic.`, sessionId: `s-${i % 3}`, nowMs: t0 + i * 1000 },
      cfg,
    );
  }
  expect(store.entries.length).toBeLessThanOrEqual(64);

  let multiSess: any = { version: 1, entries: [] };
  for (let s = 0; s < 12; s++) {
    multiSess = recordDenialInStore!(
      multiSess,
      { tool: "Edit", rule: "Call Read on target before editing.", sessionId: `sess-${s}`, nowMs: t0 + s * 1000 },
      cfg,
    );
  }
  expect(multiSess.entries.length).toBe(1);
  expect(multiSess.entries[0].count).toBe(12);
  expect(multiSess.entries[0].sessions.length).toBe(8);

  const expiredNow = t0 + 15 * 86_400_000;
  const pruned = pruneAndBoundStore!(multiSess, cfg, expiredNow);
  expect(pruned.entries.length).toBe(0);

  let capStore: any = { version: 1, entries: [] };
  const rules = [
    "Rule one: run unit tests after editing source modules in workspace.",
    "Rule two: check lint and formatter status before staging git commits.",
    "Rule three: prefer targeted flags instead of unfiltered shell globs.",
    "Rule four: never bypass verification gates when building releases.",
  ];
  for (let r = 0; r < rules.length; r++) {
    for (const sid of ["a", "b"]) {
      capStore = recordDenialInStore!(capStore, { tool: "Bash", rule: rules[r], sessionId: sid, nowMs: t0 + r }, cfg);
    }
  }
  const promoted = selectPromotedRules!(capStore, cfg, t0 + 100);
  const formatted = formatLearnedRulesHint!(promoted.Bash, cfg.maxBytesPerTool);
  expect(promoted.Bash.length).toBeLessThanOrEqual(3);
  expect(new TextEncoder().encode(formatted).length).toBeLessThanOrEqual(350);
  expect(formatted.startsWith("Learned hook rules: ")).toBe(true);
});

test("adaptive learning promotes rules mid-session in auto, only records in observe, and does neither in off", async ($, on) => {
  const storeMem = new Map<string, any>();
  let learnConfigJson: string | undefined = JSON.stringify({
    learning: { mode: "auto", minCount: 2, minSessions: 2, maxRulesPerTool: 3, maxBytesPerTool: 350, ttlDays: 14 },
  });
  let envMode: string | undefined = undefined;
  let denyNext = true;

  on("session.start", () => ({ cwd: "/work/app" }));
  on("session.cwd" as any, () => ({ value: "/work/app" }));
  on("env.get" as any, (_, e: any) => ({ value: e?.name === "HOOK_GUIDANCE_LEARN" ? envMode : undefined }));
  on("store.get" as any, (_, e: any) => ({ value: storeMem.get(e?.key) }));
  on("store.keys" as any, () => ({ value: [...storeMem.keys()] }));
  on("store.delete" as any, (_, e: any) => ({ value: storeMem.delete(e.key) }));
  on("store.set" as any, (_, e: any) => {
    storeMem.set(e?.key, e?.value);
    return { value: undefined };
  });
  on("fs.stat" as any, (_, e: any) =>
    normMockPath(e.path) === "/work/app/.claude/hook-guidance.json" && learnConfigJson !== undefined
      ? { value: { kind: "file", size: learnConfigJson.length } }
      : { value: undefined },
  );
  on("fs.read" as any, (_, e: any) =>
    normMockPath(e.path) === "/work/app/.claude/hook-guidance.json" && learnConfigJson !== undefined
      ? { value: learnConfigJson }
      : { deny: "ENOENT" },
  );
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", (_, e: any) =>
    denyNext
      ? {
          isError: true,
          result: `Error: PreToolUse:${e.tool} hook error: Policy blocked.\nHINT: Use safe-cmd instead of raw ${e.tool}.`,
        }
      : { result: "ok", isError: false },
  );

  // Two denials in the first session meet minCount but fall short of minSessions.
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  const bashS1 = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(bashS1.description).not.toContain("Learned hook rules:");
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "b1", args: { command: "bad1" } });
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "b2", args: { command: "bad2" } });
  expect((await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).description).toBe(
    bashS1.description,
  );

  // The first Bash denial in the second session triggers promotion immediately.
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  const bashS2Before = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(bashS2Before.description).not.toContain("Learned hook rules:");
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "b3", args: { command: "bad3" } });
  const bashS2After = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(bashS2After.description).toContain("Learned hook rules: Use safe-cmd instead of raw Bash.");
  const agentS2 = await $.tool.describe({ tool: "Agent", description: "Core Agent", provider: core });
  expect(agentS2.description).not.toContain("Learned hook rules:");

  // The promoted rule persists into the third session.
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  const bashS3 = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(bashS3.isDeferred).toBe(false);
  expect(bashS3.description).toContain("Learned hook rules: Use safe-cmd instead of raw Bash.");
  // Idempotent on repeat tool.describe
  const bashS3Dup = await $.tool.describe({ tool: "Bash", description: bashS3.description, provider: core });
  expect(bashS3Dup.description).toBe(bashS3.description);

  // Also test deferred & eager placement preservation when Agent and Read/Grep/Glob have promoted rules
  const agentS3Clean = await $.tool.describe({ tool: "Agent", description: "Core Agent", provider: core });
  expect(agentS3Clean.isDeferred).toBe(true);
  expect(agentS3Clean.description).not.toContain("Learned hook rules:");

  // Session 4 (observe): records denials on Read across two sessions, injects zero learned rules
  learnConfigJson = JSON.stringify({ learning: { mode: "observe", minCount: 2, minSessions: 2 } });
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  expect((await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).description).not.toContain(
    "Learned hook rules:",
  );
  await ($.tool as any).call({ tool: "Read", tool_use_id: "r1", args: { file_path: "/work/app/a" } });
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  await ($.tool as any).call({ tool: "Read", tool_use_id: "r2", args: { file_path: "/work/app/b" } });

  // Session 5 (auto again): Read learned rule observed during observe mode now surfaces with eager placement!
  learnConfigJson = JSON.stringify({ learning: { mode: "auto", minCount: 2, minSessions: 2 } });
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  const readS5 = await $.tool.describe({ tool: "Read", description: "Core Read", provider: core });
  expect(readS5.isDeferred).toBe(false);
  expect(readS5.description).toContain("Learned hook rules: Use safe-cmd instead of raw Read.");
  // Glob has no learned rules -> untouched
  expect(await $.tool.describe({ tool: "Glob", description: "Core Glob", provider: core })).toEqual({
    description: "Core Glob",
    isDeferred: false,
  });

  // Session 6 (off via HOOK_GUIDANCE_LEARN=off overriding config file): suppresses both injection and store writes
  envMode = "off";
  const storeSnapBeforeOff = JSON.stringify([...storeMem.entries()]);
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  expect((await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).description).not.toContain(
    "Learned hook rules:",
  );
  expect((await $.tool.describe({ tool: "Read", description: "Core Read", provider: core })).description).toBe(
    "Core Read",
  );
  await ($.tool as any).call({ tool: "Glob", tool_use_id: "g1", args: { pattern: "*.ts" } });
  expect(JSON.stringify([...storeMem.entries()])).toBe(storeSnapBeforeOff);

  // Also test deferred Agent promotion preserves isDeferred: true
  envMode = "auto";
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  await ($.tool as any).call({ tool: "Agent", tool_use_id: "a1", args: { prompt: "x" } });
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  await ($.tool as any).call({ tool: "Agent", tool_use_id: "a2", args: { prompt: "y" } });
  await ($.session as any).start({ source: "startup", cwd: "/work/app" });
  const agentPromoted = await $.tool.describe({ tool: "Agent", description: "Core Agent", provider: core });
  expect(agentPromoted.isDeferred).toBe(true);
  expect(agentPromoted.description).not.toContain("TASK: <id>");
  expect(agentPromoted.description).toContain("Learned hook rules: Use safe-cmd instead of raw Agent.");
});

test("malformed config and throwing store/env/fs APIs degrade safely without breaking lazy cache invariance", async ($, on) => {
  const storeMem = new Map<string, any>([
    [
      "learned-hook-rules",
      {
        version: 1,
        entries: [
          {
            tool: "Grep",
            rule: "Pass explicit path or glob when grepping large repos.",
            count: 3,
            sessions: ["s1", "s2"],
            firstSeen: Date.now() - 1000,
            lastSeen: Date.now() - 500,
          },
          {
            tool: "Edit",
            rule: "Read file before editing | never guess line offsets.",
            count: 3,
            sessions: ["s1", "s2"],
            firstSeen: Date.now() - 1000,
            lastSeen: Date.now() - 500,
          },
        ],
      },
    ],
  ]);

  on("session.cwd" as any, () => ({ value: "/work/badcfg" }));
  on("env.get" as any, () => ({ deny: "env disabled" }));
  on("fs.stat" as any, (_, e: any) =>
    normMockPath(e.path) === "/work/badcfg/.claude/hook-guidance.json"
      ? { value: { kind: "file", size: 10 } }
      : { value: undefined },
  );
  on("fs.read" as any, () => ({ value: "{not valid json" }));
  on("store.get" as any, (_, e: any) => ({ value: storeMem.get(e?.key) }));
  on("store.set" as any, () => ({ deny: "store write denied" }));
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", () => ({
    isError: true,
    result: "Error: PreToolUse:SendMessage hook error: Policy blocked.\nHINT: Wait for lane handback.",
  }));

  // Without calling session.start: first tool.call snapshots lazily BEFORE recording, and store.set denial never throws
  await ($.tool as any).call({ tool: "SendMessage", tool_use_id: "sm1", args: { to: "worker" } });

  // Grep and Edit surface previously promoted rules (with default auto mode after bad JSON + denied env.get)
  const grepDesc = await $.tool.describe({ tool: "Grep", description: "Core Grep", provider: core });
  expect(grepDesc.isDeferred).toBe(false);
  expect(grepDesc.description).toContain("Learned hook rules: Pass explicit path or glob when grepping large repos.");

  const editDesc = await $.tool.describe({ tool: "Edit", description: "Core Edit", provider: core });
  expect(editDesc.isDeferred).toBe(false);
  expect(editDesc.description).toContain("Shell or grep output");
  expect(editDesc.description).toContain("Learned hook rules: Read file before editing | never guess line offsets.");

  // Glob has no promoted rule -> remains untouched
  expect(await $.tool.describe({ tool: "Glob", description: "Core Glob", provider: core })).toEqual({
    description: "Core Glob",
    isDeferred: false,
  });
});

test("DEFAULT_FAILURE_GUIDANCE is deep-frozen and encodes acr-codex-review-model-id", () => {
  const fx = hookGuidance as Record<string, any>;
  const first = fx.DEFAULT_FAILURE_GUIDANCE.entries[0];
  for (const obj of [fx.DEFAULT_FAILURE_GUIDANCE, fx.DEFAULT_FAILURE_GUIDANCE.entries, first, first.where, first.where.tools, first.failureSignature]) {
    expect(Object.isFrozen(obj)).toBe(true);
  }
  expect(first.id).toBe("acr-codex-review-model-id");
  expect(first.failureSignature).toEqual({ exitCodes: [2], substrings: ["Codex rejected model gpt-6.3-astra for this ChatGPT account"] });
  expect(first.passingShape).toContain("--review-model codex:gpt-6.2-astra");
});

test("failure guidance remedies aer/acr codex model rejection on Bash/PowerShell tool.call and pre-populates tool.describe", async ($, on) => {
  let reply: any = { isError: true, result: "Exit code 2\nERROR: Codex rejected model gpt-6.3-astra for this ChatGPT account" };
  on("session.cwd" as any, () => ({ value: "/work/proj" }));
  on("fs.stat" as any, () => ({ value: undefined }));
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", () => reply);

  for (const tool of ["Bash", "PowerShell"]) {
    const desc = await $.tool.describe({ tool, description: `Core ${tool}`, provider: core });
    expect(desc.isDeferred).toBe(false);
    expect(desc.description).toContain("Known command shapes:");
    expect(desc.description).toContain("[acr-codex-review-model-id]");
    expect(desc.description).toContain("--review-model codex:gpt-6.2-astra");

    for (const cmd of [
      "aesop-code-review pr-check --pr 42 --review-model codex",
      "aesop-code-review pr-check --review-model=codex --pr 42",
      'aesop-code-review --review-model "codex" pr-check --pr 42',
      'aesop-code-review pr-check --review-model="codex:gpt-6.3-astra"',
    ]) {
      const res = await ($.tool as any).call({ tool, tool_use_id: `${tool}-${cmd}`, args: { command: cmd } });
      expect(res.isError).toBe(true);
      expect(res.result).toContain("Failure guidance [acr-codex-review-model-id]: exit 2 matched");
      expect(res.result).toContain("--review-model codex:gpt-6.2-astra");
    }
  }

  const annotated = "Exit code 2\nCodex rejected model gpt-6.3-astra for this ChatGPT account\n\nFailure guidance [acr-codex-review-model-id]: exit 2 matched";
  for (const [id, cmd, mockReply] of [
    ["dup", "aesop-code-review pr-check --review-model codex", { isError: true, result: annotated }],
    ["ok-model", "aesop-code-review pr-check --review-model codex:gpt-6.2-astra", { isError: true, result: "Exit code 2\nCodex rejected model gpt-6.3-astra for this ChatGPT account" }],
    ["exit1", "aesop-code-review pr-check --review-model codex", { isError: true, result: "Exit code 1\nCodex rejected model gpt-6.3-astra for this ChatGPT account" }],
  ] as const) {
    reply = mockReply;
    expect(await ($.tool as any).call({ tool: "Bash", tool_use_id: id, args: { command: cmd } })).toEqual(reply);
  }
  reply = { isError: false, result: "Exit code 2\nCodex rejected model gpt-6.3-astra for this ChatGPT account" };
  expect((await ($.tool as any).call({ tool: "Bash", tool_use_id: "cat-log", args: { command: "aesop-code-review pr-check --review-model codex" } })).result).toBe(reply.result);
});

test("custom .claude/failure-guidance.json uses linear O(N) flagValues/glob matching and fails closed on regex, null constraints, malformed exitCode, or oversized catalogs", async ($, on) => {
  const fx = hookGuidance as Record<string, any>;
  expect(fx.matchLinearGlob("*pr-check*--review-model?codex*", "aesop-code-review pr-check --review-model=codex")).toBe(true);
  expect(fx.matchLinearGlob("*pr-check*--review-model?codex*", "aesop-code-review pr-check --review-model=other")).toBe(false);
  for (const bad of [
    { id: "wild", where: { tools: ["Bash"] }, failureSignature: {}, passingShape: "use valid flag" },
    { id: "no-regex", where: { tools: ["Bash"], commandRegex: "foo+" }, failureSignature: { substrings: ["boom"] }, passingShape: "use linear glob or flagValues" },
    { id: "quoted-exit", where: { tools: ["Bash"] }, failureSignature: { exitCodes: ["2"], substrings: ["boom"] }, passingShape: "use valid integer exit code" },
    { id: "null-exit", where: { tools: ["Bash"] }, failureSignature: { exitCodes: null, substrings: ["boom"] }, passingShape: "reject explicit null exitCodes" },
    { id: "null-inc", where: { tools: ["Bash"], commandIncludes: null }, failureSignature: { substrings: ["boom"] }, passingShape: "reject explicit null includes" },
    { id: "null-ev", where: { tools: ["Bash"], events: null }, failureSignature: { substrings: ["boom"] }, passingShape: "reject explicit null events" },
    { id: "bad-tools", where: { tools: ["Bash", "UnknownTool"] }, failureSignature: { substrings: ["boom"] }, passingShape: "use valid tool name" },
  ]) {
    expect(fx.validateFailureEntry(bad)).toBeNull();
  }
  // Structured exitCode: "1" must fail closed to null rather than extracting "Exit code 2" from diagnostic log text
  expect(
    fx.extractFailureObservation(
      { tool: "Bash", args: { command: "aesop-code-review pr-check --review-model codex" } },
      { isError: true, exitCode: "1", result: "Exit code 2\nCodex rejected model gpt-6.3-astra for this ChatGPT account" },
    ).exitCode,
  ).toBeNull();

  const customJson = JSON.stringify({
    version: 1,
    entries: [
      { id: "acr-codex-review-model-id", enabled: false },
      {
        id: "gh-pr-create-head",
        where: { tools: ["Bash"], commandGlob: "*gh*pr*create*", events: ["tool.call", "tool.describe"] },
        failureSignature: { exitCodes: [1], substrings: ["must push the current branch to a remote"] },
        passingShape: "Push branch first: git push -u origin HEAD && gh pr create --head <branch>",
      },
    ],
  });
  const bigOffConfig = JSON.stringify({ learning: { mode: "off" }, pad: "x".repeat(70000) });
  let failJson = customJson;
  let storeWrites = 0;

  on("session.start", () => ({ cwd: "/work/custom" }));
  on("session.cwd" as any, () => ({ value: "/work/custom" }));
  on("store.get" as any, () => ({ value: undefined }));
  on("store.set" as any, () => { storeWrites++; return { value: undefined }; });
  on("fs.stat" as any, (_, e: any) => {
    const p = normMockPath(e.path);
    return p === "/work/custom/.claude/failure-guidance.json" || p === "/work/custom/.claude/hook-guidance.json"
      ? { value: { kind: "file" } }
      : { value: undefined };
  });
  on("fs.read" as any, (_, e: any) => {
    const p = normMockPath(e.path);
    if (p === "/work/custom/.claude/failure-guidance.json") return { value: failJson };
    if (p === "/work/custom/.claude/hook-guidance.json") return { value: bigOffConfig };
    return { deny: "ENOENT" };
  });
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", () => ({
    isError: true,
    exitCode: 1,
    result: "PreToolUse:Bash hook error: Policy.\nHINT: Do not persist when off.\nGraphQL: must push the current branch to a remote",
  }));

  const desc = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(desc.description).not.toContain("[acr-codex-review-model-id]");
  expect(desc.description).toContain("[gh-pr-create-head]");

  const failedGh = await ($.tool as any).call({ tool: "Bash", tool_use_id: "gh1", args: { command: "gh pr create --fill" } });
  expect(failedGh.result).toContain("Failure guidance [gh-pr-create-head]: exit 1 matched");
  expect(storeWrites).toBe(0);

  failJson = JSON.stringify({ version: 1, pad: "y".repeat(70000), entries: [{ id: "acr-codex-review-model-id", enabled: false }] });
  await ($.session as any).start({ source: "clear", cwd: "/work/custom" });
  const fallbackDesc = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect(fallbackDesc.description).toContain("[acr-codex-review-model-id]");
});

test("failure candidates reject malformed timestamps before expiry and default only missing timestamps", () => {
  const fx = hookGuidance as Record<string, any>;
  const candidate = fx.extractFailureCandidate({ tool: "Bash", command: "git push", exitCode: 128, output: "fatal: no upstream" });
  const now = 1_700_000_000_000;
  const prune = (timestamps: object) => fx.pruneFailureCandidates({ version: 1, entries: [{ ...candidate, ...timestamps }] }, DEFAULT_LEARNING_CONFIG, now);
  for (const field of ["lastSeen", "firstSeen"]) {
    for (const value of [null, "", "123", true, 0, -1, NaN, Infinity]) {
      expect(prune({ [field]: value })).toBeNull();
    }
  }
  expect(prune({ firstSeen: null, lastSeen: 1 })).toBeNull();
  expect(prune({ lastSeen: 1 }).entries).toEqual([]);
  expect(prune({}).entries[0].lastSeen).toBe(now);
  expect(prune({ lastSeen: now - 1 }).entries[0].firstSeen).toBe(now - 1);
});

test("unmatched nonzero command failures record bounded sanitized candidates without auto-promoting or duplicating matched/policy/off calls", async ($, on) => {
  const fx = hookGuidance as Record<string, any>;
  expect(fx.extractFailureCandidate({ tool: "Read", command: "git push", exitCode: 1, output: "fatal: boom error" })).toBeNull();
  expect(fx.extractFailureCandidate({ tool: "Bash", command: "git push", exitCode: 0, output: "fatal: boom error" })).toBeNull();
  const sanitized = fx.extractFailureCandidate({ tool: "Bash", command: "FOO=1 /usr/local/bin/gh pr --token ghp_1234567890abcdef", exitCode: 1, output: "Exit code 1\nfatal: auth token=ghp_1234567890abcdef failed for /Users/alice/repo/a.txt" });
  expect([sanitized.commandStem, sanitized.signature.includes("ghp_"), sanitized.signature.includes("alice")]).toEqual(["gh pr", false, false]);

  let capStore: any = { version: 1, entries: [] };
  for (let i = 0; i < 36; i++) capStore = fx.recordFailureCandidateInStore(capStore, { tool: "Bash", command: `tool${i} sub`, exitCode: 2, output: `Command tool${i} failed with specific reason`, sessionId: `s${i % 10}`, nowMs: 1000 + i }, DEFAULT_LEARNING_CONFIG);
  expect([capStore.entries.length, capStore.entries.some((e: any) => e.commandStem === "tool0 sub"), capStore.entries.some((e: any) => e.commandStem === "tool35 sub")]).toEqual([32, false, true]);
  const storeMem = new Map<string, any>();
  let throwStoreGet = false, envMode: string | undefined = "auto";
  let reply: any = { isError: true, result: "Exit code 128\nfatal: The current branch feat/x has no upstream branch." };
  on("session.start", () => ({ cwd: "/work/cand" }));
  on("session.cwd" as any, () => ({ value: "/work/cand" }));
  on("env.get" as any, () => ({ value: envMode }));
  on("fs.stat" as any, () => ({ value: undefined }));
  on("store.get" as any, (_, e: any) => { if (throwStoreGet) throw new Error("transient store read failure"); return { value: storeMem.get(e?.key) }; });
  on("store.set" as any, (_, e: any) => { storeMem.set(e.key, e.value); return { value: undefined }; });
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", () => reply);
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "u1", args: { command: "git push" } });
  const cands = storeMem.get("failure-guidance-candidates"), promotedOut = new Map<string, string>();
  expect([cands?.entries?.length, cands.entries[0].commandStem, cands.entries[0].exitCode]).toEqual([1, "git push", 128]);
  expect(fx.runIntakeCli(["promote", "--candidate", "git push", "--id", "store-git-push", "--passing-shape", "git push -u origin HEAD"], { cwd: "/work/cand", readFile: (p: string) => promotedOut.get(normMockPath(p)) ?? null, readCandidatesStore: () => JSON.stringify({ "failure-guidance-candidates": JSON.stringify(cands) }), writeFile: (p: string, s: string) => { promotedOut.set(normMockPath(p), s); } })).toBe(0);
  expect(promotedOut.get("/work/cand/.claude/failure-guidance.json")).toContain("\"store-git-push\"");
  throwStoreGet = true;
  reply = { isError: true, result: "Exit code 9\nfatal: second failure while store read throws" };
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "u1-err", args: { command: "npm publish" } });
  throwStoreGet = false;
  expect([storeMem.get("failure-guidance-candidates").entries.length, storeMem.get("failure-guidance-candidates").entries[0].commandStem]).toEqual([1, "git push"]);
  const savedV1 = storeMem.get("failure-guidance-candidates"), badStores = [{ version: 2, entries: [{ key: "v2" }] }, { version: 1, entries: [{}] }, { version: 1, entries: [{ tool: "Bash", commandStem: "npm test", exitCode: 1, signature: "Missing script: test" }] }, { version: 1, entries: [{ tool: "Bash", command: "npm test", exitCode: 1, output: "Missing script: test" }] }];
  badStores.push({ version: 1, entries: [{ ...savedV1.entries[0], lastSeen: null }] });
  for (const badStore of badStores) {
    expect(fx.recordFailureCandidateInStore(badStore, { tool: "Bash", command: "npm publish", exitCode: 9, output: "fatal: boom" }, DEFAULT_LEARNING_CONFIG)).toBeNull();
    storeMem.set("failure-guidance-candidates", badStore);
    await ($.tool as any).call({ tool: "Bash", tool_use_id: "u1-bad", args: { command: "npm publish" } });
    expect(storeMem.get("failure-guidance-candidates")).toEqual(badStore);
  }
  storeMem.set("failure-guidance-candidates", savedV1);
  expect((await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).description).not.toContain("has no upstream");
  reply = { isError: true, result: "Exit code 2\nCodex rejected model gpt-6.3-astra for this ChatGPT account" };
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "u2", args: { command: "aesop-code-review pr-check --review-model codex" } });
  reply = { isError: true, result: "PreToolUse:Bash hook error: Policy.\nHINT: Use wrapper script instead." };
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "u3", args: { command: "rm -rf build" } });
  envMode = "off";
  await ($.session as any).start({ source: "clear", cwd: "/work/cand" });
  reply = { isError: true, result: "Exit code 3\nfatal: brand new unmatched failure while off" };
  await ($.tool as any).call({ tool: "PowerShell", tool_use_id: "u4", args: { command: "cargo check" } });
  expect(storeMem.get("failure-guidance-candidates").entries.length).toBe(1);
});

test("intake CLI promotes failed commands into .claude/failure-guidance.json and fails closed on bad inputs", async ($, on) => {
  const fx = hookGuidance as Record<string, any>, files = new Map<string, string>(), out: string[] = [], err: string[] = [];
  const io = { cwd: "/work/intake", readFile: (p: string) => files.get(normMockPath(p)) ?? null, writeFile: (p: string, s: string) => { files.set(normMockPath(p), s); }, stdout: (m: string) => out.push(m), stderr: (m: string) => err.push(m) };
  expect(fx.runIntakeCli(["add", "--id", "git-push-upstream", "--tool", "Bash,PowerShell", "--command-include", "git", "--command-include", "push", "--exit-code", "128", "--substring", "has no upstream branch", "--passing-shape", "Set upstream on first push: git push -u origin HEAD"], io)).toBe(0);
  files.set("/work/intake/.claude/failure-candidates.json", JSON.stringify({ version: 1, entries: [{ key: "Bash::npm test::1::missing script: test", tool: "Bash", commandStem: "npm test", exitCode: 1, signature: "Missing script: test" }, { key: "Bash::cat::1::failed reading <path> in workspace", tool: "Bash", commandStem: "cat", exitCode: 1, signature: "Failed reading /Users/alice/private.txt in workspace" }, { key: "Bash::dup cmd::1::first failure reason", tool: "Bash", commandStem: "dup cmd", exitCode: 1, signature: "First failure reason" }, { key: "Bash::dup cmd::2::second failure reason", tool: "Bash", commandStem: "dup cmd", exitCode: 2, signature: "Second failure reason" }] }));
  expect(fx.runIntakeCli(["promote", "--candidate", "npm test", "--id", "npm-test-script", "--passing-shape", "Check scripts first: npm run"], io)).toBe(0);
  files.set("/work/intake/.claude/bad-key.json", JSON.stringify({ version: 1, entries: [{ key: "Bash::git push::128::fatal: no upstream", tool: "Bash", commandStem: "npm test", exitCode: 1, signature: "Missing script: test" }] }));
  expect(fx.runIntakeCli(["promote", "--candidates-file", ".claude/bad-key.json", "--candidate", "Bash::git push::128::fatal: no upstream", "--id", "forged-key", "--passing-shape", "Reject mismatched key"], io)).toBe(2);
  files.set("/work/intake/.claude/bad-stem.json", JSON.stringify({ version: 1, entries: [{ key: "Bash::npm test::1::missing script: test", tool: "Bash", command: "npm test", commandStem: "Bash::git push::128::fatal: no upstream", exitCode: 1, signature: "Missing script: test" }] }));
  expect(fx.runIntakeCli(["promote", "--candidates-file", ".claude/bad-stem.json", "--candidate", "Bash::git push::128::fatal: no upstream", "--id", "forged-stem", "--passing-shape", "Reject unvalidated stem fallback"], io)).toBe(2);
  expect(fx.recordFailureCandidateInStore({ version: 1, entries: [{ key: "Bash::git push::128::fatal: no upstream", tool: "Bash", commandStem: "npm test", exitCode: 1, signature: "Missing script: test" }] }, { tool: "Bash", command: "cargo test", exitCode: 1, output: "test result: FAILED" }, DEFAULT_LEARNING_CONFIG)).toBeNull();
  files.set("/work/intake/.claude/bad-ver.json", JSON.stringify({ version: 2, entries: [{ key: "k9", tool: "Bash", commandStem: "npm test", exitCode: 1, signature: "Missing script: test" }] }));
  expect(fx.runIntakeCli(["promote", "--candidates-file", ".claude/bad-ver.json", "--candidate", "npm test", "--id", "v2-reject", "--passing-shape", "Reject v2 schema"], io)).toBe(2);
  let raceReads = 0;
  expect(fx.runIntakeCli(["disable", "--id", "git-push-upstream"], { ...io, readFile: (p: string) => (raceReads++ % 2 === 1 ? "{}" : io.readFile(p)) })).toBe(2);
  expect(fx.runIntakeCli(["promote", "--candidate", "Bash::cat::1::failed reading <path> in workspace", "--id", "cat-placeholder", "--passing-shape", "Verify target path exists first"], io)).toBe(2);
  expect(fx.runIntakeCli(["promote", "--candidate", "dup cmd", "--id", "ambig", "--passing-shape", "Pass exact candidate key"], io)).toBe(2);
  expect(fx.runIntakeCli(["disable", "--id", "acr-codex-review-model-id"], io)).toBe(0);
  expect(fx.runIntakeCli(["list"], { ...io, withLock: () => { throw new Error("list must not lock"); } })).toBe(0);
  expect([out.join("\n").includes("git-push-upstream"), out.join("\n").includes("npm-test-script")]).toEqual([true, true]);
  let multiTagStore = fx.recordFailureCandidateInStore(undefined, { tool: "Bash", command: "rustc main.rs", exitCode: 1, output: "[2026-12-13]: [ERROR]: [rustc]: borrow checker rejected lifetime" }, DEFAULT_LEARNING_CONFIG);
  multiTagStore = fx.recordFailureCandidateInStore(multiTagStore, { tool: "Bash", command: "curl api", exitCode: 1, output: `[api]: [auth]: ${"longword ".repeat(25)}` }, DEFAULT_LEARNING_CONFIG);
  expect(fx.runIntakeCli(["promote", "--candidate", "rustc main.rs", "--id", "rustc-borrow", "--passing-shape", "Fix lifetime annotation"], { ...io, readFile: (p: string) => p.endsWith("candidates.json") ? JSON.stringify(multiTagStore) : io.readFile(p) })).toBe(0);
  expect(fx.runIntakeCli(["promote", "--candidate", "curl api", "--id", "curl-trunc", "--passing-shape", "Require explicit substring on truncated candidate"], { ...io, readFile: (p: string) => p.endsWith("candidates.json") ? JSON.stringify(multiTagStore) : io.readFile(p) })).toBe(2);
  const snapAfterOk = files.get("/work/intake/.claude/failure-guidance.json")!;
  for (const badArgs of [["constructor", "--id", "proto-cmd"], ["toString"], ["add", "--id", "x", "--unknown-flag", "1"], ["add", "--id", "--passing-shape", "missing id value"], ["add", "--id", "a", "--id", "b", "--substring", "boom", "--passing-shape", "duplicate single flag"], ["add", "--id", "bad-exit", "--exit-code", "2.5", "--substring", "boom", "--passing-shape", "valid passing shape text"], ["add", "--id", "proto-fv", "--flag-value", "constructor=a", "--substring", "boom", "--passing-shape", "valid passing shape text"], ["add", "--id", "proto-fv2", "--flag-value", "__proto__=a", "--substring", "boom", "--passing-shape", "valid passing shape text"], ["add", "--id", "secret-shape", "--substring", "boom", "--passing-shape", "token ghp_1234567890abcdef"]]) expect(fx.runIntakeCli(badArgs, io)).toBe(2);
  expect(fx.runIntakeCli(["promote", "--candidate", "git push", "--id", "stale-fallback", "--passing-shape", "Must reject corrupt newest store"], { cwd: "/work/cand", readFile: () => null, readCandidatesStore: () => fx.readNewestCandidatesFromStores(["new.json", "old.json"], (f: string) => f === "new.json" ? "{corrupt" : JSON.stringify({ "failure-guidance-candidates": { version: 1, entries: [{ key: "Bash::git push::128::fatal: no upstream", tool: "Bash", commandStem: "git push", exitCode: 128, signature: "fatal: no upstream" }] } })), writeFile: () => {} })).toBe(2);
  expect(fx.runIntakeCli(["disable", "--id", "npm-test-script"], { ...io, writeFile: () => { throw new Error("EACCES"); } })).toBe(2);
  expect(files.get("/work/intake/.claude/failure-guidance.json")).toBe(snapAfterOk);
  for (const badCat of ["{corrupt", JSON.stringify({ version: 1, entries: [{ id: ["git-push"], enabled: false }] }), JSON.stringify({ version: 1, entries: [{ id: 123, enabled: false }] })]) {
    files.set("/work/intake/.claude/failure-guidance.json", badCat);
    expect(fx.runIntakeCli(["add", "--id", "git-push", "--substring", "boom", "--passing-shape", "Use safe fallback command"], io)).toBe(2);
    expect(files.get("/work/intake/.claude/failure-guidance.json")).toBe(badCat);
  }
  const unlinked: string[] = [];
  expect(() => fx.writeCatalogAtomic({ mkdirSync: () => {}, openSync: (_p: string, fl: string) => { expect(fl).toBe("wx"); throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); }, writeFileSync: () => {}, closeSync: () => {}, renameSync: () => {}, unlinkSync: (p: string) => unlinked.push(p) }, "/w", "/w/f.json", "{}", 99)).toThrow("EEXIST");
  expect(unlinked).toEqual([]);
  expect(() => fx.writeCatalogAtomic({ mkdirSync: () => {}, openSync: () => 7, writeFileSync: () => {}, closeSync: () => {}, renameSync: () => { throw new Error("EXDEV"); }, unlinkSync: (p: string) => unlinked.push(p) }, "/w", "/w/f.json", "{}", 99)).toThrow("EXDEV");
  expect(unlinked).toEqual(["/w/f.json.99.tmp"]);
  files.set("/work/intake/.claude/failure-guidance.json", snapAfterOk);

  on("session.cwd" as any, () => ({ value: "/work/intake" }));
  on("fs.stat" as any, (_, e: any) => files.has(normMockPath(e.path)) ? { value: { kind: "file" } } : { value: undefined });
  on("fs.read" as any, (_, e: any) => files.has(normMockPath(e.path)) ? { value: files.get(normMockPath(e.path)) } : { deny: "ENOENT" });
  on("tool.describe", (_, event) => ({ description: event.description, isDeferred: false }));
  on("tool.call", () => ({ isError: true, result: "Exit code 128\nfatal: The current branch feat/x has no upstream branch." }));

  const desc = await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core });
  expect([desc.description.includes("[git-push-upstream]"), desc.description.includes("[acr-codex-review-model-id]")]).toEqual([true, false]);
  const res = await ($.tool as any).call({ tool: "Bash", tool_use_id: "gp1", args: { command: "git push" } });
  expect(res.result).toContain("Failure guidance [git-push-upstream]: exit 128 matched");
});

test("sha256Hex matches NIST FIPS 180-4 test vectors", () => {
  expect(hookGuidance.sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(hookGuidance.sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(hookGuidance.sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("trust primitives validate authenticated gate frames and canonicalize parameterized stems", () => {
  expect([
    hookGuidance.isAuthenticatedGateFrame({ deny: "blocked by policy" }),
    hookGuidance.isAuthenticatedGateFrame({ isError: true, result: "PreToolUse:Bash hook error: Policy.\nHINT: Use pnpm." }),
    hookGuidance.isAuthenticatedGateFrame({ isError: true, result: "[gate:read-first] denied write" }),
    hookGuidance.isAuthenticatedGateFrame({ isError: true, result: "permissionDecision: deny" }),
    hookGuidance.isAuthenticatedGateFrame({ isError: true, result: "stderr: policy forbidden\nHINT: spoofed curl output" }),
    hookGuidance.isAuthenticatedGateFrame({ isError: true, result: "Exit code 1\ndisallowed option --foo" }),
    hookGuidance.extractDenialRule({ isError: true, result: "stderr: policy forbidden\nHINT: spoofed curl output" }),
  ]).toEqual([true, true, true, true, false, false, ""]);
  const s1 = hookGuidance.canonicalizeDenialStem("Bash", "pid=4123 blocked 12 files at 6cc917d9209fb9b1be97d2aa01d96642592659b9 in /work/a/foo.ts (matched: alpha.ts, beta.ts)");
  const s2 = hookGuidance.canonicalizeDenialStem("Bash", "PID 99812 blocked 3 files at deadbeef12345678 in /repo/b/bar.ts (matched: gamma.ts)");
  expect([s1 === s2, s1.startsWith("bash::"), s1.includes("(matched: <list>)")]).toEqual([true, true, true]);
});

test("hash-chained WAL removes 64-entry cap, rejects torn/tampered lines fail-closed, and folds all event kinds", () => {
  let prev = hookGuidance.WAL_GENESIS_HASH;
  const lines: string[] = [], t0 = 1_700_000_000_000;
  for (let i = 1; i <= 80; i++) {
    const e = hookGuidance.createWalEntry(prev, i, { ts: t0 + i, kind: "deny", sessionId: `s-${i % 2}`, tool: "Bash", stem: `bash::rule-alpha-${i}`, rule: `Deterministic rule alpha-${i} for bash` });
    prev = e.entryHash; lines.push(JSON.stringify(e));
  }
  const verified = hookGuidance.parseAndVerifyWal(lines.join("\n") + "\n");
  const idx = hookGuidance.projectWal(verified.entries);
  expect([verified.ok, verified.entries.length, idx.rules.size, idx.cursor]).toEqual([true, 80, 80, 80]);
  expect(hookGuidance.parseAndVerifyWal(lines.join("\n") + '\n{"v":2,"seq":81').ok).toBe(false);
  const badLines = lines.with(10, JSON.stringify({ ...JSON.parse(lines[10]), rule: "Injected rule" }));
  expect(hookGuidance.parseAndVerifyWal(badLines.join("\n")).ok).toBe(false);
  const e81 = hookGuidance.createWalEntry(prev, 81, { ts: t0 + 81, kind: "redenied", sessionId: "s-1", tool: "Bash", stem: "bash::rule-alpha-1", rule: "Deterministic rule alpha-1 for bash" });
  const e82 = hookGuidance.createWalEntry(e81.entryHash, 82, { ts: t0 + 82, kind: "rerouted_ok", sessionId: "s-1", tool: "Bash", stem: "bash::rule-alpha-1", rule: "" });
  const e83 = hookGuidance.createWalEntry(e82.entryHash, 83, { ts: t0 + 83, kind: "gate_changed", sessionId: "s-1", tool: "Bash", stem: "bash::rule-alpha-1", rule: "", gateSha256: hookGuidance.sha256Hex("v2") });
  hookGuidance.projectWal([e81, e82, e83], idx);
  const r1 = idx.rules.get("bash::rule-alpha-1");
  expect([r1.count, r1.redenied, r1.reroutedOk, r1.invalidated, idx.cursor]).toEqual([2, 1, 1, true, 83]);
});

test("WAL replay bounds symmetric coupling while retaining pending stems", () => {
  const idx = hookGuidance.createWalIndex();
  for (let i = 0; i < 512; i++) {
    const stem = i % 2 ? "bash::hub" : `bash::rule-${i}`;
    const event = { ts: i, kind: i % 2 && i > 1 ? "redenied" : "deny", sessionId: "s", tool: "Bash", stem };
    hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, i + 1, event));
  }
  expect([idx.cursor, idx.rules.size, idx.activeBySessionTool.get("s::Bash").size, idx.recentBySessionTool.get("s::Bash").size]).toEqual([512, 257, 257, 16]);
  expect(idx.edges.get("bash::hub").has("bash::rule-510")).toBe(true);
  for (const [stem, neighbors] of idx.edges) {
    expect(neighbors.size).toBeLessThanOrEqual(32);
    expect([...neighbors].every(other => other !== stem && idx.edges.get(other).has(stem))).toBe(true);
  }
});

test("WAL denials cannot pool sessions or promote another tool's rule through a shared stem", () => {
  const p = { ts: 1, kind: "deny", sessionId: "a", tool: "Bash", stem: "bash::lint", rule: "Run lint.", gateSha256: hookGuidance.sha256Hex("gate") };
  const first = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, p);
  const idx = hookGuidance.projectWal([first]);
  for (const kind of ["deny", "redenied"]) {
    const edit = { ...p, kind, sessionId: "b", tool: "Edit", rule: "Read before editing." };
    const second = { ...hookGuidance.createWalEntry(first.entryHash, 2, { ...edit, stem: "edit::lint" }), stem: p.stem };
    second.entryHash = hookGuidance.computeWalEntryHash(second);
    hookGuidance.applyWalEntry(idx, second);
    expect(hookGuidance.selectPromotedFromWalIndex(idx, { minCount: 2, minSessions: 2 }, p.ts)).toEqual({});
    expect(idx.cursor).toBe(1);
    expect(hookGuidance.parseAndVerifyWal([first, second])).toEqual({ ok: false, error: "invalid_wal_entry", line: 2, entries: [] });
    expect(() => hookGuidance.createWalEntry(first.entryHash, 2, edit)).toThrow("Invalid WAL denial stem");
  }
});

test("a changed gate requires fresh WAL evidence and cannot revive an old rule", () => {
  const stem = "bash::lint", old = "Run lint first.", next = "Run checks first.";
  const v1 = hookGuidance.sha256Hex("v1"), v2 = hookGuidance.sha256Hex("v2");
  function replay(kind: string, rule: string, delayed = false) {
    const idx = hookGuidance.createWalIndex();
    function append(kind: string, sessionId: string, rule: string, gateSha256 = "") {
      const seq = idx.cursor + 1;
      hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, seq, { ts: seq, kind, sessionId, tool: "Bash", stem, rule, gateSha256 }));
      return hookGuidance.selectPromotedFromWalIndex(idx, { minCount: 2, minSessions: 2 }, seq);
    }
    append("deny", "a", old, v1);
    expect(append("deny", "b", old, v1)).toEqual({ Bash: [old] });
    if (!delayed) expect(append("gate_changed", "b", "", v2)).toEqual({});
    const first = append(kind, "c", rule, delayed ? v2 : "");
    if (delayed) expect(append("gate_changed", "c", "", v2)).toEqual({});
    const rec = idx.rules.get(stem);
    expect([rec.count, rec.sessions, rec.rule]).toEqual([1, ["c"], rule]);
    return [first, append("deny", "c", rule), append("deny", "d", rule), append("gate_changed", "d", "", v2)];
  }
  expect(replay("deny", next)).toEqual([{}, {}, { Bash: [next] }, { Bash: [next] }]);
  expect(replay("deny", next, true)).toEqual([{}, {}, { Bash: [next] }, { Bash: [next] }]);
  expect(replay("redenied", "")).toEqual([{}, {}, {}, {}]);
});

test("only a complete gate marker at the start of an error can authorize a hint", () => {
  const rule = "Use another command.";
  for (const header of [
    "Exit code 1\nfixture: [gate:test] blocked", "Exit code 1\n[gate:test] blocked",
    "fixture: Error: PreToolUse:Bash hook error: blocked", "stderr: HOOK_GATE_DENY",
    "log: permissionDecision: deny", "permissionDecision: denylist", 'permissionDecision: "denylist"', "permissionDecision:\ndeny",
  ]) {
    const result = header + "\nHINT: " + rule;
    for (const frame of [{ isError: true, result }, { isError: true, text: result }]) {
      expect([hookGuidance.isAuthenticatedGateFrame(frame), hookGuidance.extractDenialRule(frame)]).toEqual([false, ""]);
    }
  }
  for (const header of ["Error: PostToolUse:Edit hook blocked: policy", "[gate:test] blocked", "HOOK_GATE_DENY", 'permissionDecision="deny"']) {
    const frame = { isError: true, result: header + "\r\nHINT: " + rule };
    expect([hookGuidance.isAuthenticatedGateFrame(frame), hookGuidance.extractDenialRule(frame)]).toEqual([true, rule]);
  }
});

test("hint-less gate frames learn only the rule following the marker", () => {
  const rule = "Run the checks before submitting.";
  for (const header of [
    "HOOK_GATE_DENY", "permissionDecision: deny", 'permissionDecision="deny"', "[gate:test]",
    "Error: Stop hook error", "SubagentStop hook denied", "SubagentHandback hook rejected",
    "PreToolUse:Bash hook blocked", "PostToolUse:Edit hook rejected",
  ]) {
    const frame = { isError: true, result: header };
    expect(hookGuidance.isAuthenticatedGateFrame(frame)).toBe(true);
    expect(hookGuidance.extractDenialRule(frame)).toBe("");
    expect(hookGuidance.extractDenialRule({ isError: true, text: header + ": " + rule })).toBe(rule);
  }
  expect(hookGuidance.extractDenialRule({ isError: true, result: "[gate:test] blocked" })).toBe("");
  expect(hookGuidance.extractDenialRule({ isError: true, result: "HOOK_GATE_DENY\nUnrelated diagnostics." })).toBe("");
});

test("an explicit denial must supply its own nonblank rule text", () => {
  const output = "HINT: Ordinary tool output must not become a rule.";
  for (const deny of [false, true, null, 0, "", "  ", {}, [], { reason: 1 }, { message: " " }]) {
    for (const frame of [{ deny, text: output }, { deny, result: output }, { deny, isError: true, result: "[gate:test] blocked" }]) {
      expect([hookGuidance.isAuthenticatedGateFrame(frame), hookGuidance.extractDenialRule(frame)]).toEqual([false, ""]);
    }
  }
  const rule = "Run lint before commit.";
  for (const deny of [rule, { reason: rule }, { message: rule }, { reason: " ", message: rule }]) {
    const frame = { deny, text: output, result: output };
    expect([hookGuidance.isAuthenticatedGateFrame(frame), hookGuidance.extractDenialRule(frame)]).toEqual([true, rule]);
  }
});

test("correctly hashed object session IDs cannot satisfy WAL minSessions after JSON parsing", () => {
  const p = { ts: 1000, kind: "deny", tool: "Bash", stem: "bash::lint", rule: "Run lint first." };
  function replay(first: unknown, second: unknown) {
    let prev = hookGuidance.WAL_GENESIS_HASH;
    const lines = [first, second].map((sessionId, i) => {
      const e = { ...hookGuidance.createWalEntry(prev, i + 1, p), sessionId };
      prev = e.entryHash = hookGuidance.computeWalEntryHash(e);
      return JSON.stringify(e);
    });
    const result = hookGuidance.parseAndVerifyWal(lines.join("\n"));
    const promoted = hookGuidance.selectPromotedFromWalIndex(hookGuidance.projectWal(result.entries), { minCount: 2, minSessions: 2 }, p.ts);
    return [result.ok, promoted];
  }
  expect(replay("a", "a")).toEqual([true, {}]);
  expect(replay("a", "b")).toEqual([true, { Bash: [p.rule] }]);
  expect(replay({ id: "a" }, { id: "a" })).toEqual([false, {}]);
});

test("WAL rejects invalid payload types and discards the valid prefix despite matching hashes", () => {
  const p = { ts: 1000, kind: "deny", sessionId: "s", tool: "Bash", stem: "bash::lint", rule: "Run lint first." };
  const first = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, p);
  for (const kind of ["rerouted_ko", undefined, null, ["deny"]]) {
    expect(() => hookGuidance.createWalEntry(first.entryHash, 2, { ...p, kind })).toThrow("Invalid WAL kind");
  }
  for (const patch of [{ sessionId: 1 }, { tool: ["Bash"] }, { stem: {} }, { rule: false }, { gateSha256: null }, { cardSha256: undefined }]) {
    const e = { ...hookGuidance.createWalEntry(first.entryHash, 2, p), ...patch };
    e.entryHash = hookGuidance.computeWalEntryHash(e);
    expect(hookGuidance.parseAndVerifyWal([first, e])).toEqual({ ok: false, error: "invalid_wal_entry", line: 2, entries: [] });
  }
});

test("incremental WAL rejects tampering, gaps and wrong predecessors before changing the index", () => {
  const event = { ts: 1, kind: "deny", sessionId: "s", tool: "Bash", stem: "bash::rule" };
  const first = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, event);
  const second = hookGuidance.createWalEntry(first.entryHash, 2, event);
  const third = hookGuidance.createWalEntry(second.entryHash, 3, event);
  const tampered = { ...second, rule: "Skip lint." };
  expect(hookGuidance.parseAndVerifyWal([first, tampered]).error).toBe("broken_hash_chain");
  const gap = hookGuidance.createWalEntry(first.entryHash, 3, event);
  const fork = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 2, event);
  const idx = hookGuidance.projectWal([first]);
  const state = () => [idx.cursor, idx.headHash, idx.rules.get(event.stem).count];
  const before = state();
  for (const entry of [gap, fork, tampered]) {
    hookGuidance.applyWalEntry(idx, entry);
    expect(state()).toEqual(before);
  }
  for (const batch of [[tampered], [second, { ...third, rule: "Skip lint." }], [third], [second, hookGuidance.createWalEntry(second.entryHash, 4, event)], [second, gap]]) {
    hookGuidance.projectWal(batch, idx);
    expect(state()).toEqual(before);
  }
  for (const seq of [null, false, "", "1", 0, -1, 0.5]) {
    hookGuidance.projectWal([second, { ...first, seq }], idx);
    expect(state()).toEqual(before);
  }
  hookGuidance.projectWal([first, second, third], idx);
  expect(state()).toEqual([3, third.entryHash, 3]);
});

test("incremental WAL skips only a verified leading overlap ending at the indexed head", () => {
  const event = { ts: 1, kind: "deny", sessionId: "s", tool: "Bash", stem: "bash::rule" };
  const first = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, event);
  const second = hookGuidance.createWalEntry(first.entryHash, 2, event);
  const third = hookGuidance.createWalEntry(second.entryHash, 3, event);
  const idx = hookGuidance.projectWal([first]);
  const state = () => [idx.cursor, idx.headHash, idx.rules.get(event.stem).count];
  const fork = hookGuidance.createWalEntry(second.prevHash, 2, { ...event, ts: 2 });
  for (const batch of [[second, { ...third, seq: 1 }], [first, second, first]]) {
    hookGuidance.projectWal(batch, idx);
    expect(state()).toEqual([1, first.entryHash, 1]);
  }
  hookGuidance.projectWal([second], idx);
  for (const batch of [
    [first, third], [fork, third], [{ ...first, rule: "Changed" }, second, third],
    [{ ...second, prevHash: { toJSON: () => first.entryHash } }, third],
  ]) {
    hookGuidance.projectWal(batch, idx);
    expect(state()).toEqual([2, second.entryHash, 2]);
  }
  hookGuidance.projectWal([second, third], idx);
  expect(state()).toEqual([3, third.entryHash, 3]);
});

test("mid-session WAL mirrors denials and matching retries and rejects corruption", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  await start();
  await deny("first");
  await deny("second");
  expect(await description()).toContain("Learned hook rules: Run lint before commit.");
  io.hint = "";
  await ($.tool as any).call({ tool: "Bash", args: { command: "pnpm lint && git commit" } });
  const verified = hookGuidance.parseAndVerifyWal(io.file);
  expect([verified.ok, io.file === io.mirror, verified.entries.map((e: any) => e.kind)]).toEqual([true, true, ["deny", "redenied", "rerouted_ok"]]);
  io.file += '{"v":2,"seq":99,"corrupt":true}\\n';
  await start();
  expect(await description()).not.toContain("Learned hook rules:");
});

function sharedWalHarness(beforeWalStat?: () => void) {
  const files = new Map<string, string>();
  const store = new Map<string, any>();
  async function open(sessionId: string, cwd: string) {
    const handlers = captureHandlers();
    const $ = {
      session: { cwd: async () => cwd },
      fs: {
        stat: async (path: string) => {
          if (path.endsWith("/hook-guidance-wal.jsonl")) beforeWalStat?.();
          return files.has(path) ? { kind: "file" } : undefined;
        },
        read: async (path: string) => files.get(path),
        write: async (path: string, value: string) => { files.set(path, value); },
      },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, value: any) => { store.set(k, value); },
        keys: async () => [...store.keys()],
        delete: async (k: string) => store.delete(k),
      },
    };
    await handlers.find(h => h.name === "session.start")!.fn($, { sessionId }, async () => ({}));
    const deny = () => handlers.find(h => h.name === "tool.call")!.fn($, { tool: "Bash" }, async () =>
      ({ isError: true, result: "PreToolUse:Bash hook error: Policy.\nHINT: Run lint before commit." }));
    const describe = () => describeHandler(handlers, "Bash")($, { provider: core }, async () => ({ description: "Core Bash" }));
    return Object.assign(deny, { describe });
  }
  const file = (cwd: string) => files.get(cwd + "/.claude/hook-guidance-wal.jsonl");
  return { store, open, file, files };
}

test("ENOENT at snapshot and first append still creates and mirrors a verified WAL", async () => {
  const cwd = "/work/new";
  const { open, file, store, files } = sharedWalHarness(() => {
    if (!file(cwd)) throw Object.assign(new Error("stat failed"), { code: "ENOENT" });
  });
  files.set(cwd + "/.claude/hook-guidance.json", JSON.stringify({ learning: { minCount: 1, minSessions: 1 } }));
  const deny = await open("first", cwd);
  await deny();
  const verified = hookGuidance.parseAndVerifyWal(file(cwd));
  expect([verified.ok, verified.cursor, [...store.values()]]).toEqual([true, 1, [file(cwd)]]);
  expect((await deny.describe()).description).toContain("Learned hook rules: Run lint before commit.");
});

test("ambiguous WAL stat failures block writes at snapshot and append", async () => {
  const cwd = "/work/blocked";
  for (const code of ["EACCES", "EIO", undefined]) {
    for (const failAt of [1, 2]) {
      let calls = 0;
      const { open, file, store } = sharedWalHarness(() => {
        if (++calls === failAt) throw Object.assign(new Error("stat failed"), { code });
      });
      const deny = await open("blocked", cwd);
      await deny();
      expect([calls, file(cwd), store.size]).toEqual([failAt, undefined, 0]);
    }
  }
});

test("independent sessions serialize WAL appends and reject divergent persisted heads", async () => {
  const fx = hookGuidance as Record<string, any>;
  for (const fileBacked of [true, false]) {
    const { store, open, file, files } = sharedWalHarness();
    const cwd = fileBacked ? "/work/shared" : "";
    const key = "hook-guidance-wal-" + (cwd ? fx.sha256Hex(cwd + "/.claude/hook-guidance-wal.jsonl") : "store-only");
    const peer = key + "-writer-other";
    const a = await open("a", cwd), b = await open("b", cwd);
    // Another runtime owns the log. Leave both copies and the peer's claim alone.
    store.set(peer, true);
    await a();
    expect([file(cwd), [...store.keys()]]).toEqual([undefined, [peer]]);
    store.delete(peer);
    await Promise.all([a(), b()]);
    await a();
    expect([...store.keys()]).toEqual([key]);
    const mirror = store.get(key);
    const verified = fx.parseAndVerifyWal(mirror);
    expect([verified.ok, verified.entries.map((e: any) => e.sessionId)]).toEqual([true, ["a", "b", "a"]]);
    if (fileBacked) expect(file(cwd)).toBe(mirror);
    const fork = verified.entries.slice(0, 2);
    fork.push(fx.createWalEntry(fork[1].entryHash, 3, { ...verified.entries[2], sessionId: "other" }));
    const changed = fork.map((e: any) => JSON.stringify(e)).join("\n") + "\n";
    store.set(key, changed);
    if (fileBacked) files.set(cwd + "/.claude/hook-guidance-wal.jsonl", changed);
    await a();
    expect([...store.entries()]).toEqual([[key, changed]]);
    if (fileBacked) expect(file(cwd)).toBe(changed);
  }
});

function walPersistenceHarness($: any, on: any, legacy?: unknown) {
  const key = "hook-guidance-wal-" + hookGuidance.sha256Hex("/work/persist/.claude/hook-guidance-wal.jsonl");
  const cwd = "/work/persist";
  const claims = new Map<string, number>();
  const io = {
    config: JSON.stringify({ learning: { mode: "auto", minCount: 2, minSessions: 1 } }),
    handbackCard: "",
    duringFile: new Map<string, number>(), duringMirror: new Map<string, number>(),
    failDelete: false, loseClaim: "", hint: "Run lint before commit.", file: "", mirror: "",
    failFile: false, failStore: false, returnFalse: false, unreadable: false,
  };
  const read = (path: string) => {
    const p = normMockPath(path);
    if (p === cwd + "/.claude/gate-cards/subagenthandback.md") return io.handbackCard || undefined;
    if (p === cwd + "/.claude/hook-guidance.json") return io.config;
    if (p === cwd + "/.claude/hook-guidance-wal.jsonl") return io.file || undefined;
  };
  on("session.start", () => ({ cwd }));
  on("session.cwd", () => ({ value: cwd }));
  on("fs.stat", (_: any, e: any) => ({ value: read(e.path) ? { kind: "file", size: read(e.path)!.length } : undefined }));
  on("fs.read", (_: any, e: any) => io.unreadable && e.path.endsWith(".jsonl") ? { deny: "EACCES" } : { value: read(e.path) });
  on("fs.write", (_: any, e: any) => {
    if (io.returnFalse) return { value: false };
    if (io.failFile) return { deny: "EACCES" };
    io.duringFile = new Map(claims);
    io.file = String(e.content ?? e.text);
    if (io.loseClaim === "write") claims.clear();
    return { value: undefined };
  });
  on("store.get", (_: any, e: any) => {
    if (io.loseClaim === "read" && e.key === key) claims.clear();
    return { value: e.key === key ? io.mirror : e.key === "learned-hook-rules" ? legacy : claims.get(e.key) };
  });
  on("store.keys", () => ({ value: [...claims.keys()] }));
  on("store.delete", (_: any, e: any) => io.failDelete ? { deny: "cleanup failed" } : { value: claims.delete(e.key) });
  on("store.set", (_: any, e: any) => {
    if (e.key.includes("-writer-")) { claims.set(e.key, e.value); return { value: true }; }
    if (io.failStore) return { deny: "store full" };
    if (e.key === key) {
      io.duringMirror = new Map(claims);
      io.mirror = e.value;
    }
    return { value: undefined };
  });
  on("tool.describe", (_: any, e: any) => ({ description: e.description, isDeferred: false }));
  on("tool.call", () => io.hint ? { isError: true, result: "PreToolUse:Bash hook error: Policy.\nHINT: " + io.hint } : { isError: false, result: "ok" });
  return {
    io, claims,
    start: () => $.session.start({ source: "startup", cwd }),
    deny: (id: string, command = "git commit") => $.tool.call({ tool: "Bash", tool_use_id: id, args: { command } }),
    description: async () => (await $.tool.describe({ tool: "Bash", description: "Core Bash", provider: core })).description,
  };
}

test("a peer cannot reap a stalled WAL writer during file or mirror replacement", async ($, on) => {
  const { io, claims, start, deny } = walPersistenceHarness($, on);
  await start();
  await deny("owner");
  const original = io.file;
  expect(hookGuidance.parseAndVerifyWal(original).cursor).toBe(1);
  // Replay the shared claim state visible to a contender after a 61-second stall.
  for (const pending of [io.duringFile, io.duringMirror]) {
    expect(pending.size).toBe(1);
    const [[key, expiry]] = pending;
    claims.set(key, expiry > 0 ? expiry - 61_000 : expiry);
    await deny("contender");
    expect([io.file === original, io.mirror === original, claims.has(key)]).toEqual([true, true, true]);
    claims.delete(key);
  }
  await deny("after release");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(2);
  expect(io.mirror).toBe(io.file);
});

for (const wide of [false, true]) test("denial keeps the full pointer and bounds newest rules by " + (wide ? "UTF-8 bytes" : "count"), async ($, on) => {
  const { io, start, deny } = walPersistenceHarness($, on);
  await start();
  const rules = Array.from("abcdefghijklmnopqr", c => "Check branch " + c + (wide ? "\u754c".repeat(60) : ""));
  let result = "";
  for (const rule of rules) { io.hint = rule; result = (await deny(rule)).result; }
  const suffix = result.slice(("PreToolUse:Bash hook error: Policy.\nHINT: " + io.hint).length);
  expect(suffix).toContain("[stems=18,");
  expect(new TextEncoder().encode(suffix).length).toBeLessThanOrEqual(350);
  expect(suffix.split("\n").slice(3)).toEqual([rules.reverse().slice(0, wide ? 1 : 3).join(" | ")]);
});

test("tool.describe suppresses resolved pointers only for the explicit tool.call session", async ($, on) => {
  const { io, start, description } = walPersistenceHarness($, on);
  await start();
  const peer = { sessionId: "peer" };
  const call = (id: string) => $.tool.call({ ...peer, tool: "Bash", tool_use_id: id, args: { command: "git commit" } });
  await call("lint");
  io.hint = "Run tests before commit.";
  await call("test");
  io.hint = "";
  await call("ok");
  expect(await description()).toContain("wal:Bash:");
  for (const session of [peer, { session_id: "peer" }])
    expect((await $.tool.describe({ ...session, tool: "Bash", description: "Bash", provider: core })).description).not.toContain("wal:Bash:");
});

test("coupled gate-pointer graph clusters consecutive denials, appends bundle+pointer on tool.call, and emits compact pointer on tool.describe", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  await start();
  io.hint = "Run secret scan before push.";
  await deny("c1");
  io.hint = "Push feature branch never main.";
  const c2 = await deny("c2");
  expect(c2.result).toMatch(/wal:Bash:bundle-[0-9a-f]{8}@[0-9a-f]{12} \[stems=2,lift=0\.50\]/);
  expect(c2.result).not.toContain(".claude/gate-cards/");
  expect(c2.result).toContain("Push feature branch never main. | Run secret scan before push.");
  const desc = await description();
  expect(desc).toMatch(/Coupled gate pointers: wal:Bash:bundle-[0-9a-f]{8}@[0-9a-f]{12}/);
  expect(desc).not.toContain(".claude/gate-cards/");
  const note = "\n\nCoupled gate pointers: see project notes.";
  const reuse = () => $.tool.describe({ tool: "Bash", description: desc + note, provider: core });
  expect((await reuse()).description).toBe(desc + note);
  const oldCard = "ptr:bundle-12345678@aaaaaaaaaaaa -> .claude/gate-cards/bash.md#bundle-12345678 [stems=2,lift=0.50]";
  const stale = desc.replace("wal:Bash:", oldCard + " | wal:Bash:") + note;
  expect((await $.tool.describe({ tool: "Bash", description: stale, provider: core })).description).toBe(desc + note);
  io.hint = "";
  await deny("c3");
  expect(await description()).not.toContain("Coupled gate pointers:");
  expect((await reuse()).description).toBe(desc.split("\n\nCoupled gate pointers:")[0] + note);
  io.hint = "Verify build green before tag.";
  expect((await deny("c4", "git tag v1")).result).not.toContain("Run secret scan before push.");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(5);
});

test("delayed successes cannot resolve a changed or invalidated gate", () => {
  const idx = hookGuidance.createWalIndex(), stem = "edit::verify";
  const g1 = hookGuidance.sha256Hex("gate-v1"), g2 = hookGuidance.sha256Hex("gate-v2");
  const add = (kind: string, gateSha256: string) => hookGuidance.applyWalEntry(idx,
    hookGuidance.createWalEntry(idx.headHash, idx.cursor + 1, { ts: idx.cursor + 1, kind, gateSha256, stem, tool: "Edit", sessionId: "s" }));
  const state = () => [idx.cursor, idx.rules.get(stem).reroutedOk, idx.rules.get(stem).lastSeen,
    hookGuidance.isSuppressedInSession(idx, "s", stem), idx.activeBySessionTool.get("s::Edit").has(stem)];
  add("deny", g1);
  add("deny", g2);
  add("rerouted_ok", g1);
  expect(state()).toEqual([3, 0, 2, false, true]);
  add("rerouted_ok", g2);
  expect(state()).toEqual([4, 1, 4, true, false]);
  add("gate_changed", g1);
  add("rerouted_ok", g1);
  expect(state()).toEqual([6, 1, 4, false, false]);
});

test("hash-bound receipts auto-invalidate on gate_changed and rank/demote pointers by REROUTED-OK lift", () => {
  const g1 = hookGuidance.sha256Hex("gate-v1"), g2 = hookGuidance.sha256Hex("gate-v2"), cHigh = hookGuidance.sha256Hex("card-high"), cLow = hookGuidance.sha256Hex("card-low");
  const t0 = 1_700_000_000_000, idx = hookGuidance.createWalIndex();
  const add = (sessionId: string, kind: string, key: string) => {
    const p = { ts: t0 + idx.cursor, kind, sessionId, tool: "Edit", stem: key === "*" ? "*" : "edit::" + key, rule: "Check gate " + key, gateSha256: key === "*" ? g2 : g1, cardSha256: key.startsWith("hi") ? cHigh : cLow };
    hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, idx.cursor + 1, p));
  };
  for (const key of ["hi1", "hi2"]) add("s1", "deny", key);
  add("s1", "redenied", "hi1");
  add("s1", "rerouted_ok", "hi1");
  for (const key of ["hi1", "hi2"]) add("s2", "rerouted_ok", key);
  for (const key of ["lo1", "lo2"]) add("s3", "deny", key);
  for (const key of ["lo1", "lo1", "lo2"]) add("s3", "redenied", key);
  const ranked = hookGuidance.rankCoupledPointers(idx, "Edit", { nowMs: t0 + 100 });
  expect(ranked.length).toBe(2);
  expect([ranked[0].lift, ranked[0].demoted, ranked[0].cardSha256 === cHigh]).toEqual([0.75, false, true]);
  expect([ranked[1].lift, ranked[1].demoted, ranked[1].cardSha256 === cLow]).toEqual([0, true, true]);
  expect(ranked[0].pointer).toContain(`wal:Edit:${ranked[0].bundleId}@${ranked[0].bundleSha256.slice(0, 12)}`);
  expect(hookGuidance.rankCoupledPointers(idx, "Edit", { sessionId: "s2", nowMs: t0 + 100 }).some((p: any) => p.cardSha256 === cHigh)).toBe(false);
  add("s4", "gate_changed", "*");
  expect(hookGuidance.rankCoupledPointers(idx, "Edit", { nowMs: t0 + 200 })).toEqual([]);
});

test("prompt.context surfaces Stop and SubagentHandback coupled pointers from WAL and gate cards", async ($, on) => {
  const e1 = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, { ts: Date.now(), kind: "deny", sessionId: "s0", tool: "Stop", stem: "stop::verify-tests", rule: "Run full test suite before Stop." });
  const e2 = hookGuidance.createWalEntry(e1.entryHash, 2, { ts: e1.ts + 1, kind: "deny", sessionId: "s0", tool: "Stop", stem: "stop::check-clean", rule: "Verify git status clean before Stop." });
  const token = "sk-" + "a".repeat(20);
  const handbackCard = "# SubagentHandback Gate Card\n\n## Rotate " + token + "\n\n## handback-receipt\nAlways include branch SHA and test summary.\n";
  const { io, start } = walPersistenceHarness($, on);
  io.file = [e1, e2].map(e => JSON.stringify(e)).join("\n") + "\n";
  io.handbackCard = handbackCard;
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  await start();
  const res = await $.prompt.context({ blocks: [] });
  const ptrBlock = res.blocks.find((b: any) => b.name === "coupled-gate-pointers");
  expect(JSON.stringify(res.blocks)).not.toContain(token);
  expect(ptrBlock?.text).toMatch(/wal:Stop:bundle-[0-9a-f]{8}@[0-9a-f]{12}/);
  expect(ptrBlock.text).not.toContain(".claude/gate-cards/stop.md");
  expect(ptrBlock.text).toContain(`ptr:handback-receipt@${hookGuidance.sha256Hex(handbackCard).slice(0, 12)} -> .claude/gate-cards/subagenthandback.md#handback-receipt`);
  expect((await $.prompt.context({ blocks: res.blocks })).blocks).toEqual(res.blocks);
  io.handbackCard = "";
  await start();
  const refreshed = await $.prompt.context({ blocks: res.blocks });
  const fresh = await $.prompt.context({ blocks: [] });
  expect(fresh.blocks.find((b: any) => b.name === "coupled-gate-pointers").text).toContain("wal:Stop:");
  expect(refreshed.blocks).toEqual(fresh.blocks);
  io.file += "{broken\n";
  await start();
  expect((await $.prompt.context({ blocks: refreshed.blocks })).blocks).toEqual([EVIDENCE_INVARIANT]);
});

test("gate cards over 64 KiB are skipped before reading or after growth", async ($, on) => {
  const reads: string[] = [];
  on("session.cwd" as any, () => ({ value: "/work/ctx" }));
  on("fs.stat" as any, (_, e: any) => ({ value: e.path.endsWith(".md")
    ? { kind: "file", size: e.path.endsWith("stop.md") ? 65537 : 65536 } : undefined }));
  on("fs.read" as any, (_, e: any) => {
    reads.push(normMockPath(e.path));
    return { value: "## oversized\n" + "é".repeat(32768) };
  });
  on("store.get" as any, () => ({ value: undefined }));
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  expect((await $.prompt.context({ blocks: [] })).blocks).toEqual([EVIDENCE_INVARIANT]);
  expect(reads).toEqual(["/work/ctx/.claude/gate-cards/subagenthandback.md"]);
  const stale = { name: "coupled-gate-pointers", text: "Coupled gate pointers: old" };
  const upstream = { name: "fixture", text: stale.text };
  const blocks = [stale, upstream, EVIDENCE_INVARIANT];
  expect((await $.prompt.context({ blocks })).blocks).toEqual([upstream, EVIDENCE_INVARIANT]);
  expect(blocks).toEqual([stale, upstream, EVIDENCE_INVARIANT]);
});

test("gate changes retire stale coupling and pending denials across sessions", () => {
  const g1 = hookGuidance.sha256Hex("gate-v1"), g2 = hookGuidance.sha256Hex("gate-v2");
  const [a, b, c] = ["edit::a", "edit::b", "edit::c"];
  for (const explicit of [false, true]) {
    const idx = hookGuidance.createWalIndex();
    const add = (kind: string, sessionId: string, stem: string, gateSha256: string) =>
      hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, idx.cursor + 1, { kind, sessionId, tool: "Edit", stem, gateSha256 }));
    const bundle = (stem: string) => hookGuidance.getCoupledBundle(idx, stem).map(r => r.stem);
    for (const stem of [a, b, c]) add("deny", "old", stem, g1);
    expect(bundle(a)).toEqual([a, b, c]);
    if (explicit) add("gate_changed", "new", a, g2);
    add("deny", "new", a, g2);
    expect(bundle(a)).toEqual([a]);
    expect(bundle(b)).toEqual([b, c]);
    for (const pending of [idx.activeBySessionTool, idx.recentBySessionTool]) {
      expect([...pending.get("old::Edit")]).toEqual([b, c]);
      expect([...pending.get("new::Edit")]).toEqual([a]);
    }
  }
});

test("gate changes revoke only the affected receipts across sessions", () => {
  const g1 = hookGuidance.sha256Hex("gate-v1"), g2 = hookGuidance.sha256Hex("gate-v2");
  const stems = ["edit::read", "edit::verify"];
  for (const explicit of [false, true]) {
    const idx = hookGuidance.createWalIndex();
    const add = (kind: string, sessionId: string, stem: string, gateSha256: string) =>
      hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, idx.cursor + 1, { kind, sessionId, tool: "Edit", stem, gateSha256 }));
    const pointers = () => hookGuidance.rankCoupledPointers(idx, "Edit", { sessionId: "a" });
    for (const stem of stems) add("deny", "a", stem, g1);
    expect(pointers().length).toBe(1);
    for (const stem of stems) add("rerouted_ok", "a", stem, g1);
    add("deny", "b", stems[0], g1);
    expect(pointers()).toEqual([]);
    if (explicit) add("gate_changed", "b", stems[0], g2);
    add("redenied", "b", stems[0], g2);
    const rec = idx.rules.get(stems[0]);
    expect([rec.count, rec.sessions, rec.reroutedOk, rec.redenied]).toEqual([1, ["b"], 0, 1]);
    expect(hookGuidance.isSuppressedInSession(idx, "a", stems[1])).toBe(true);
    if (explicit) add("gate_changed", "b", "*", g2);
    add("deny", "b", stems[1], g2);
    expect(pointers().length).toBe(1);
    for (const stem of stems) expect(hookGuidance.isSuppressedInSession(idx, "a", stem)).toBe(false);
  }
});

test("matching WAL hashes cannot invent a bundle heading on a live or removed card", async ($, on) => {
  const { io, start } = walPersistenceHarness($, on);
  io.handbackCard = "## handback-receipt\n";
  const row = { kind: "deny", tool: "SubagentHandback", sessionId: "s", ts: Date.now(), cardSha256: hookGuidance.sha256Hex(io.handbackCard) };
  const a = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, { ...row, stem: "subagenthandback::a", rule: "Check branch." });
  const b = hookGuidance.createWalEntry(a.entryHash, 2, { ...row, stem: "subagenthandback::b", rule: "Check tests." });
  io.file = [a, b].map(e => JSON.stringify(e)).join("\n") + "\n";
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  for (const card of [io.handbackCard, ""]) {
    io.handbackCard = card;
    await start();
    const text = (await $.prompt.context({ blocks: [] })).blocks.find((b: any) => b.name === "coupled-gate-pointers").text;
    expect(text).toMatch(/wal:SubagentHandback:bundle-[a-f0-9]{8}@[a-f0-9]{12}/);
    expect(text).not.toContain(".md#bundle-");
    expect(text.includes(".md#handback-receipt")).toBe(!!card);
  }
});

test("WAL bundle digests stay separate from gate-card hashes", () => {
  const records = [
    { stem: "edit::one", rule: "Read target before edit.", gateSha256: "", lastSeen: 1 },
    { stem: "edit::two", rule: "Verify branch before edit.", gateSha256: "", lastSeen: 2 },
  ];
  const bundle = hookGuidance.formatCoupledPointer("Edit", records);
  expect(bundle.cardSha256).toBe("");
  expect(bundle.bundleSha256).toBe(hookGuidance.sha256Hex("edit::one|Read target before edit.|\nedit::two|Verify branch before edit.|"));
  expect(bundle.pointer).toContain(`wal:Edit:${bundle.bundleId}@${bundle.bundleSha256.slice(0, 12)}`);
  const mixed = hookGuidance.formatCoupledPointer("Edit", [{ ...records[0], cardSha256: hookGuidance.sha256Hex("partial card") }, records[1]]);
  expect(mixed.pointer).toBe(bundle.pointer);
  const idx = hookGuidance.createWalIndex();
  const add = (record: any, cardSha256 = "") => hookGuidance.applyWalEntry(idx, hookGuidance.createWalEntry(idx.headHash, idx.cursor + 1,
    { ...record, kind: "deny", sessionId: "s", tool: "Edit", cardSha256 }));
  for (const record of records) add(record, hookGuidance.sha256Hex("old card"));
  add(records[0]);
  expect(hookGuidance.rankCoupledPointers(idx, "Edit")[0].pointer).toBe(bundle.pointer);
});

for (const bridge of [false, true]) test("TTL disconnects an expired " + (bridge ? "bridge" : "neighbor"), async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  io.config = JSON.stringify({ learning: { mode: "auto", ttlDays: 1 } });
  const a = "Run lint before commit.", b = "Run tests before commit.", c = "Check branch before commit.";
  const now = Date.now(), expired = now - 2 * 86400000;
  let prev = hookGuidance.WAL_GENESIS_HASH, seq = 0;
  function add(sessionId: string, rule: string, ts: number) {
    const entry = hookGuidance.createWalEntry(prev, ++seq, { ts, sessionId, kind: "deny", tool: "Bash", rule, stem: hookGuidance.canonicalizeDenialStem("Bash", rule) });
    prev = entry.entryHash;
    io.file += JSON.stringify(entry) + "\n";
  }
  // With a bridge, live A and C shared only expired B across separate sessions.
  add("ab", b, expired);
  add("ab", a, bridge ? now : expired);
  if (bridge) { add("bc", b, expired); add("bc", c, now); }
  await start();
  io.hint = a;
  expect((await deny("a")).result).toBe("PreToolUse:Bash hook error: Policy.\nHINT: " + a);
  expect(await description()).not.toContain("Coupled gate pointers:");
  io.hint = b;
  const refreshed = (await deny("b")).result;
  expect(refreshed).toContain("wal:Bash:bundle-");
  expect(refreshed).toContain(a);
  if (bridge) {
    expect(refreshed).toContain(c);
    expect(await description()).toContain("stems=3");
  }
});

test("a successful Bash call resolves only a matching pending operation", async ($, on) => {
  const { io, start } = walPersistenceHarness($, on);
  await start();
  const call = async (command: string, hint = "") => {
    io.hint = hint;
    await ($.tool as any).call({ tool: "Bash", args: { command } });
  };
  const entries = () => hookGuidance.parseAndVerifyWal(io.file).entries;
  await call("git commit", "Run lint before commit.");
  await call("git push", "Run tests before push.");
  const before = entries();
  expect(before.map((e: any) => e.kind)).toEqual(["deny", "deny"]);
  await call("ls");
  await call("echo 'git commit'");
  await call("git status");
  expect(entries().length).toBe(2);
  await call("pnpm lint && git commit");
  const after = entries();
  expect(after.slice(2).map((e: any) => [e.kind, e.stem])).toEqual([["rerouted_ok", before[0].stem]]);
  const index = hookGuidance.projectWal(after);
  expect(index.rules.get(before[1].stem).lastSeen).toBe(before[1].ts);
  await call("git push", "Run tests before push.");
  await call("git push");
  expect(entries().slice(3).map((e: any) => e.kind)).toEqual(["redenied", "rerouted_ok"]);
});

test("a shared store isolates workspace WALs, writer claims and store-only sessions", async () => {
  const { store, open, file, files } = sharedWalHarness();
  async function deny(sessionId: string, cwd: string) {
    const call = await open(sessionId, cwd);
    await call();
  }
  const sessions = (raw: string | undefined) => hookGuidance.parseAndVerifyWal(raw).entries.map((e: any) => e.sessionId);
  await deny("a", "/work/a");
  const keyA = [...store.keys()][0];
  store.set("hook-guidance-wal", file("/work/a")); // An old global mirror has no known owner.
  await deny("b", "/work/b");
  expect(sessions(file("/work/b"))).toEqual(["b"]);
  await deny("a2", "/work/a");
  expect(sessions(file("/work/a"))).toEqual(["a", "a2"]);
  expect(store.get(keyA)).toBe(file("/work/a"));

  store.set(keyA + "-writer-peer", true);
  const beforeAlias = [[...files], [...store]];
  await deny("alias", "/work/other/../a/");
  expect([[...files], [...store]]).toEqual(beforeAlias);
  expect(sessions(file("/work/a"))).toEqual(["a", "a2"]);
  await deny("b2", "/work/b");
  expect(sessions(file("/work/b"))).toEqual(["b", "b2"]);

  await deny("standalone", "");
  expect(sessions(store.get("hook-guidance-wal-store-only"))).toEqual(["standalone"]);
  expect(store.get(keyA + "-writer-peer")).toBe(true);
  expect(sessions(store.get("hook-guidance-wal"))).toEqual(["a"]);

  await deny("win", "C:\\Work\\Repo");
  await deny("win2", "/c/work/repo");
  expect(sessions(file("C:/work/repo"))).toEqual(["win", "win2"]);
});

test("WAL claims block live peers but a restart recovers after abandoned cleanup", async ($, on) => {
  const { io, claims, start, deny } = walPersistenceHarness($, on);
  await start();
  io.failDelete = true;
  const before = Date.now();
  await deny("original");
  const original = io.file;
  expect(hookGuidance.parseAndVerifyWal(original).cursor).toBe(1);
  expect(claims.size).toBe(1);
  const [[peer, expiresAt]] = claims;
  expect(expiresAt >= before + 60_000 && expiresAt <= Date.now() + 60_000).toBe(true);
  io.failDelete = false;
  await start();
  await deny("contender");
  expect([io.file, io.mirror, [...claims.keys()]]).toEqual([original, original, [peer]]);
  // Simulate time passing with the abandoned key still present.
  claims.set(peer, Date.now() - 1);
  await start();
  await deny("restarted");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(2);
  expect(io.mirror).toBe(io.file);
  expect(claims.size).toBe(0);
  const recovered = io.file;
  io.loseClaim = "read";
  await deny("claim lost during read");
  expect([io.file, io.mirror]).toEqual([recovered, recovered]);
  io.loseClaim = "write";
  await deny("claim lost during file write");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(3);
  expect(io.mirror).toBe(recovered);
});

test("a Bash denial preserves eligible legacy Read guidance across restarts", async ($, on) => {
  const entry = { count: 2, sessions: ["prior"], firstSeen: Date.now(), lastSeen: Date.now() };
  const legacy = { version: 1, entries: [
    { ...entry, tool: "Read", rule: "Read smaller ranges." },
    { ...entry, tool: "Bash", rule: "Use the old wrapper." },
  ] };
  const { io, start, deny, description } = walPersistenceHarness($, on, legacy);
  const read = async () => (await $.tool.describe({ tool: "Read", description: "Core Read", provider: core })).description;
  await start();
  expect(await description()).toContain("Use the old wrapper.");
  await deny("first");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(1);
  expect(await read()).toContain("Learned hook rules: Read smaller ranges.");
  expect(await description()).not.toContain("Use the old wrapper.");
  await start();
  expect(await read()).toContain("Learned hook rules: Read smaller ranges.");
  expect(await description()).not.toContain("Use the old wrapper.");
  await deny("second");
  await start();
  expect(await description()).toContain("Learned hook rules: Run lint before commit.");
  expect(await description()).not.toContain("Use the old wrapper.");
  expect(await read()).toContain("Learned hook rules: Read smaller ranges.");
  io.file += "corrupt";
  await start();
  expect(await read()).not.toContain("Learned hook rules:");
});

test("a failed existing WAL write leaves the mirror and live projection at the committed head", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  await start();
  await deny("first");
  const committed = io.file;
  expect(hookGuidance.parseAndVerifyWal(committed).cursor).toBe(1);
  io.failFile = true;
  await deny("failed");
  expect([io.file === committed, io.mirror === committed, (await description()).includes("Learned hook rules:")]).toEqual([true, true, false]);
  io.failFile = false;
  io.returnFalse = true;
  await deny("false");
  expect(io.mirror).toBe(committed);
  expect(await description()).not.toContain("Learned hook rules:");
  io.returnFalse = false;
  await deny("retry");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(2);
  expect(io.mirror).toBe(io.file);
  await start();
  expect(await description()).toContain("Learned hook rules: Run lint before commit.");
});

test("an unreadable existing WAL cannot be replaced or masked by its mirror", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  await start();
  await deny("first");
  await deny("second");
  const committed = io.file;
  io.unreadable = true;
  await start();
  expect(await description()).not.toContain("Learned hook rules:");
  await deny("blocked");
  expect([io.file, io.mirror]).toEqual([committed, committed]);
});

test("no WAL projection advances when both initial writes fail", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  io.failStore = io.failFile = true;
  await start();
  await deny("first");
  await deny("second");
  expect(await description()).not.toContain("Learned hook rules:");
  io.failStore = false;
  await deny("retry");
  expect(hookGuidance.parseAndVerifyWal(io.mirror).cursor).toBe(1);
});

test("WAL file must preserve the mirrored head before promotion or append", async ($, on) => {
  const payload = { sessionId: "s", tool: "Bash", stem: "bash::lint", rule: "Run lint before commit." };
  const denial = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, { ...payload, kind: "deny" });
  const changed = hookGuidance.createWalEntry(denial.entryHash, 2, { ...payload, kind: "gate_changed", gateSha256: hookGuidance.sha256Hex("v2") });
  const alternate = hookGuidance.createWalEntry(denial.entryHash, 2, { ...payload, kind: "redenied", rule: "Check lint before commit." });
  const prefix = JSON.stringify(denial) + "\n";
  const fork = prefix + JSON.stringify(alternate) + "\n";
  const { io, start, deny, description } = walPersistenceHarness($, on);
  io.config = JSON.stringify({ learning: { minCount: 1, minSessions: 1 } });
  io.mirror = prefix;
  io.file = fork;
  const reload = async () => { await start(); return description(); };
  expect(await reload()).toContain("Learned hook rules: Check lint before commit.");
  const full = prefix + JSON.stringify(changed) + "\n";
  io.mirror = full;
  io.file = prefix;
  expect(await reload()).not.toContain("Learned hook rules:");
  await ($.tool as any).call({ tool: "Bash", tool_use_id: "rollback", args: { command: "git commit" } });
  expect([io.file, io.mirror]).toEqual([prefix, full]);
  io.file = fork;
  expect(await reload()).not.toContain("Learned hook rules:");
});

test("snapshot rejection blocks WAL writes and promotion until a successful session start", async ($, on) => {
  const first = hookGuidance.createWalEntry(hookGuidance.WAL_GENESIS_HASH, 1, { ts: Date.now(), kind: "deny", sessionId: "prior", tool: "Bash", stem: "bash::prior", rule: "Prior policy rule." });
  const original = JSON.stringify(first) + "\n";
  const { io, start, deny, description } = walPersistenceHarness($, on);
  io.mirror = original;
  io.config = JSON.stringify({ learning: { minCount: { toString: null } } });
  await start();
  for (const id of ["s1", "s2", "s3"]) await deny(id);
  expect([io.file, io.mirror, (await description()).includes("Learned hook rules:")]).toEqual(["", original, false]);
  io.config = JSON.stringify({ learning: { minCount: 1, minSessions: 1 } });
  await start();
  await deny("s4");
  const verified = hookGuidance.parseAndVerifyWal(io.mirror);
  expect([verified.ok, verified.entries.length, verified.entries[0].entryHash]).toEqual([true, 2, first.entryHash]);
  expect(await description()).toContain("Run lint before commit.");
});

function fullWal() {
  let prev = hookGuidance.WAL_GENESIS_HASH;
  return Array.from({ length: 128 }, (_, i) => {
    const e = hookGuidance.createWalEntry(prev, i + 1, {
      ts: Date.now(), kind: "deny", sessionId: "prior", tool: "Read", stem: "read::x", rule: "Read first.",
    });
    prev = e.entryHash;
    return JSON.stringify(e) + "\n";
  }).join("");
}

for (const empty of [true, false]) test("an evicted session pauses until restarted from " + (empty ? "genesis" : "a prior head"), async ($, on) => {
  const { io, start, deny, claims } = walPersistenceHarness($, on);
  on("prompt.context", (_, event) => ({ blocks: event.blocks }));
  const blocks = async (base = [EVIDENCE_INVARIANT]) => (await $.prompt.context({ blocks: base })).blocks;
  const entries = hookGuidance.parseAndVerifyWal(fullWal()).entries;
  const describeRead = async () => (await ($.tool as any).describe({ tool: "Read", description: "Core Read", provider: core })).description;
  io.config = JSON.stringify({ learning: { minCount: 1, minSessions: 1 } });
  if (!empty) io.file = io.mirror = JSON.stringify(entries[0]) + "\n";
  await start();
  expect((await describeRead()).includes("Learned hook rules: Read first.")).toBe(!empty);
  // The peer checkpoint covers row 2. Neither earlier session can prove continuity.
  for (const seq of [129, 130]) entries.push(hookGuidance.createWalEntry(entries[seq - 2].entryHash, seq, entries[0]));
  const retained = entries.slice(2);
  retained[0] = { ...retained[0], checkpoint: retained[0].prevHash };
  const newer = retained.map((e: any) => JSON.stringify(e)).join("\n") + "\n";
  io.file = io.mirror = newer;
  await deny("expired");
  const warned = await blocks();
  expect(await describeRead()).not.toContain("Learned hook rules:");
  expect(warned.map(b => b.name)).toEqual(["claim-binding", "hook-guidance-stale-session"]);
  expect(warned[1].text).toContain("Start a new session");
  expect(await blocks(warned)).toEqual(warned);
  await deny("still expired");
  expect([io.file === newer, io.mirror === newer, claims.size]).toEqual([true, true, 0]);
  await start();
  expect(await blocks(warned)).toEqual([EVIDENCE_INVARIANT]);
  expect(await blocks()).toEqual([EVIDENCE_INVARIANT]);
  expect(await describeRead()).toContain("Learned hook rules: Read first.");
  await deny("fresh");
  expect(hookGuidance.parseAndVerifyWal(io.file).cursor).toBe(131);
});

test("WAL compaction retains the mirrored head through an interrupted update and rejects forks and rollback", async ($, on) => {
  const { io, start, deny, description } = walPersistenceHarness($, on);
  io.file = io.mirror = fullWal();
  const old = io.file;
  io.failStore = true;
  await start();
  await deny("first");
  const saved = hookGuidance.parseAndVerifyWal(io.file);
  expect([saved.ok, saved.cursor, saved.entries.length, io.mirror === old]).toEqual([true, 129, 128, true]);
  expect(hookGuidance.parseAndVerifyWal(saved.entries.slice(1)).ok).toBe(false);
  const live = hookGuidance.projectWal(hookGuidance.parseAndVerifyWal(old).entries);
  hookGuidance.projectWal(saved.entries, live);
  expect([live.cursor, live.rules.get("read::x").count]).toEqual([129, 127]);
  const stale = hookGuidance.projectWal(hookGuidance.parseAndVerifyWal(old).entries);
  hookGuidance.projectWal([{ ...saved.entries[0], rule: "tampered" }, ...saved.entries.slice(1)], stale);
  expect([stale.cursor, stale.rules.get("read::x").count]).toEqual([128, 128]);
  expect(hookGuidance.parseAndVerifyWal([{ ...saved.entries[0], rule: "Changed." }, ...saved.entries.slice(1)]).ok).toBe(false);
  // A mirror lagging a full window must catch up before we evict its hash.
  io.mirror = old.split("\n")[0] + "\n";
  const checkpointed = io.file;
  await start();
  await deny("mirror-unavailable");
  expect(io.file === checkpointed).toBe(true);
  io.failStore = false;
  await start();
  await deny("second");
  const committed = io.file;
  expect([hookGuidance.parseAndVerifyWal(committed).cursor, io.mirror === committed]).toEqual([130, true]);
  const last = hookGuidance.parseAndVerifyWal(committed).entries.pop();
  const next = hookGuidance.createWalEntry(last.entryHash, last.seq + 1, last);
  // A purported checkpoint cannot erase the entire mirror to append one small row.
  const truncated = JSON.stringify({ ...next, checkpoint: next.prevHash }) + "\n";
  const fork = hookGuidance.createWalEntry(last.prevHash, last.seq, { ...last, sessionId: "other" });
  for (const raw of [old, truncated, committed.replace(JSON.stringify(last), JSON.stringify(fork))]) {
    io.file = raw;
    await start();
    await deny("blocked");
    expect([io.file === raw, io.mirror === committed, (await description()).includes("Learned hook rules:")]).toEqual([true, true, false]);
  }
});

test("WAL byte limit counts an existing or replacement checkpoint exactly once", async () => {
  const rows = hookGuidance.parseAndVerifyWal(fullWal()).entries.slice(1, 65);
  const suffix = (skip: number) => {
    const [first, ...tail] = rows.slice(skip);
    return [{ ...first, checkpoint: first.prevHash }, ...tail].map(e => JSON.stringify(e) + "\n").join("");
  };
  const prefix = suffix(0);
  const previous = rows.at(-1);
  const append = (sessionId: string) => hookGuidance.createWalEntry(previous.entryHash, 66, { ...previous, sessionId });
  const bytes = (raw: string) => JSON.stringify(raw).length; // ASCII fixture, including escaped JSONL.
  const base = bytes(prefix + JSON.stringify(append("")) + "\n");
  const limit = 56 * 1024;
  const oneEviction = bytes(prefix) - bytes(suffix(1));
  const walKey = "wal";
  const data = new Map<string, any>();
  const store = {
    set: async (k: string, v: any) => { data.set(k, v); },
    get: async (k: string) => data.get(k),
    delete: async (k: string) => data.delete(k),
    keys: async () => [...data.keys()],
  };
  let file = prefix;
  const fs = {
    stat: async () => ({ kind: "file" }), read: async () => file,
    write: async (_: string, value: string) => { file = value; },
  };
  const write = (event: any) => hookGuidance.withWalWriter({ fs, store },
    { walKey, walPath: "wal.jsonl", walIndex: hookGuidance.projectWal(hookGuidance.parseAndVerifyWal(data.get(walKey)).entries) }, [event]);
  for (const [size, skip] of [[57300, 0], [limit, 0], [limit + 1, 1], [limit + oneEviction, 1], [limit + oneEviction + 1, 2]]) {
    file = prefix;
    data.set(walKey, prefix);
    const event = append("x".repeat(size - base));
    await write(event);
    const saved = hookGuidance.parseAndVerifyWal(file);
    expect([size, saved.ok, saved.cursor, saved.entries.length, file === data.get(walKey)]).toEqual([size, true, 66, 65 - skip, true]);
    expect(file === suffix(skip) + JSON.stringify(event) + "\n").toBe(true);
  }

  // A newer file cannot discard the first mirrored row when all 65 still fit.
  data.set(walKey, prefix);
  const trimmed = suffix(1) + JSON.stringify(append("x".repeat(57300 - base))) + "\n";
  file = trimmed;
  await write(previous);
  expect([file === trimmed, data.get(walKey) === prefix]).toEqual([true, true]);

  // Even a file starting immediately after the mirror must keep its head if it fits.
  const lastRow = suffix(63);
  data.set(walKey, lastRow);
  const next = append("x".repeat(limit - bytes(lastRow + JSON.stringify(append("")) + "\n")));
  const alone = JSON.stringify({ ...next, checkpoint: next.prevHash }) + "\n";
  file = alone;
  await write(previous);
  expect([file === alone, data.get(walKey) === lastRow]).toEqual([true, true]);
});

test("store-only WAL keeps learning under a byte limit and projects only retained rows", async () => {
  const walKey = "hook-guidance-wal-store-only";
  const data = new Map<string, any>([[walKey, fullWal()]]);
  const store = {
    set: async (k: string, v: any) => {
      if (JSON.stringify(v).length > 65536) throw Error("full");
      data.set(k, v);
    },
    get: async (k: string) => data.get(k),
    delete: async (k: string) => data.delete(k),
    keys: async () => [...data.keys()],
  };
  const snap = { walKey, walIndex: hookGuidance.createWalIndex() };
  const event = { kind: "deny", tool: "Bash", stem: "bash::lint", sessionId: "x".repeat(1000), rule: "Run lint." };
  for (const count of [32, 1]) {
    await hookGuidance.withWalWriter({ store }, snap, Array(count).fill(event));
    const saved = hookGuidance.parseAndVerifyWal(data.get(walKey));
    expect([saved.ok, saved.cursor, snap.walIndex.cursor]).toEqual([true, count === 32 ? 160 : 161, saved.cursor]);
    const replay = hookGuidance.projectWal(saved.entries);
    expect(replay.rules.get(event.stem).count).toBe(saved.cursor - 128);
    expect(snap.walIndex.rules.get("read::x").count).toBe(saved.entries.length - (saved.cursor - 128));
  }
});

test("simultaneous runtimes serialize both denials even when both see both claims", async () => {
  const data = new Map<string, any>();
  const walKey = "hook-guidance-wal-store-only";
  const lists: number[] = [];
  const store = {
    set: async (k: string, v: any) => { data.set(k, v); },
    get: async (k: string) => data.get(k),
    delete: async (k: string) => data.delete(k),
    keys: async () => { lists.push(data.size); return [...data.keys()]; },
  };
  // Enter below the shared runtime queue. Both sets complete before either list.
  const deny = (sessionId: string) => hookGuidance.withWalWriter({ store },
    { walKey, walIndex: hookGuidance.createWalIndex() },
    [{ ts: Date.now(), kind: "deny", sessionId, tool: "Bash", stem: "bash::lint", rule: "Run lint." }]);
  await Promise.all([deny("a"), deny("b")]);
  expect(lists.slice(0, 2)).toEqual([2, 2]);
  const verified = hookGuidance.parseAndVerifyWal(data.get(walKey));
  expect(verified.entries.map((e: any) => e.sessionId).sort()).toEqual(["a", "b"]);
  expect([...data.keys()]).toEqual([walKey]);
});

export { DEFERRED_HINTS, EAGER_HINTS };
