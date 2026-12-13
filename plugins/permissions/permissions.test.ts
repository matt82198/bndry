import { expect, test } from "claude-code/testing";
import * as permissions from "./hooks/register.js";

const {
  CAPABILITIES,
  NEVER_AUTO_ALLOW,
  SHELL_PERMISSIONS_HINT,
  FILE_PERMISSIONS_HINT,
  DELEGATION_PERMISSIONS_HINT,
  classifyNeverAutoAllow,
  suggestNarrowRule,
  formatDenialGuidance,
  register,
} = permissions as any;

const core = { plugin: "engine", tier: "core" } as const;
const HOME_OR_DRIVE_RE = /[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\//i;
const PERSONAL_LEDGER_RE = /conductor3|matt-inputs|open_findings|verdict-ledger|lane-ledger|ui-inbox/i;

test("CAPABILITIES and NEVER_AUTO_ALLOW export frozen portable contracts", () => {
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual([
    "permission-tiers",
    "narrow-allowlists",
    "never-auto-allow",
    "denial-request-coach",
  ]);
  expect(Object.isFrozen(NEVER_AUTO_ALLOW)).toBe(true);
  expect(NEVER_AUTO_ALLOW).toEqual([
    "deploys",
    "spend",
    "deletes",
    "external-messages",
    "credentials",
  ]);
});

test("Bash and PowerShell teach allow/ask/deny, narrow allowlists, hard boundaries, and denial requests eagerly", async ($, on) => {
  let upstreamDeferred = false;
  on("tool.describe", (_, e) => ({ description: e.description + " upstream", isDeferred: upstreamDeferred }));

  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(first.isDeferred).toBe(false);
    expect(first.description).toContain("Core upstream");
    expect(first.description).toMatch(/\ballow\b.*\bask\b.*\bdeny\b/i);
    expect(first.description).toMatch(/narrow/i);
    expect(first.description).toContain("deploys");
    expect(first.description).toContain("spend");
    expect(first.description).toContain("deletes");
    expect(first.description).toContain("external messages");
    expect(first.description).toContain("credentials");
    expect(first.description).toMatch(/never work around|do not work around/i);

    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description + " upstream");
    expect(second.description.indexOf(SHELL_PERMISSIONS_HINT)).toBe(second.description.lastIndexOf(SHELL_PERMISSIONS_HINT));
  }

  upstreamDeferred = true;
  expect((await $.tool.describe({ tool: "Bash", description: "Core", provider: core })).isDeferred).toBe(true);
});

test("Edit/Write keep eager placement and Agent/Task defer with least-privilege delegation guidance", async ($, on) => {
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));

  for (const tool of ["Edit", "Write"]) {
    const schema = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(schema.isDeferred).toBe(false);
    expect(schema.description).toContain(FILE_PERMISSIONS_HINT);
    expect(schema.description).toMatch(/credentials|\.claude\/settings/i);
  }
  for (const tool of ["Agent", "Task"]) {
    const schema = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(schema.isDeferred).toBe(true);
    expect(schema.description).toContain(DELEGATION_PERMISSIONS_HINT);
    expect(schema.description).toContain("credentials");
  }
});

test("unrelated tools and non-core providers remain untouched on tool.describe", async ($, on) => {
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  for (const input of [
    { tool: "Read", provider: core },
    { tool: "Grep", provider: core },
    { tool: "Glob", provider: core },
    { tool: "SendMessage", provider: core },
    { tool: "Bash", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "Agent", provider: { plugin: "other", tier: "core" } as const },
  ]) {
    expect(await $.tool.describe({ ...input, description: "Original" })).toEqual({
      description: "Original",
      isDeferred: false,
    });
  }
});

test("tool.call denial coach suggests narrow rules for safe commands and blocks workarounds", async ($, on) => {
  on("tool.call", (_, e: any) =>
    e.tool === "Bash"
      ? { deny: "Permission denied by policy" }
      : { isError: true, result: "Permission denied by PreToolUse hook" },
  );
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });

  const deniedBash = await call("Bash", "d1", { command: "pytest tests/auth/test_login.py -q" });
  expect(deniedBash.deny).toContain("Permission guidance:");
  expect(deniedBash.deny).toContain("Bash(pytest tests/auth/test_login.py *)");
  expect(deniedBash.deny).toMatch(/do NOT work around/i);

  const deniedEdit = await call("Edit", "d2", { file_path: "src/auth/login.ts" });
  expect(deniedEdit.result).toContain("Permission guidance:");
  expect(deniedEdit.result).toContain("Edit(src/**)");
});

test("never-auto-allow categories and broad/chained commands never receive broad allow suggestions", async ($, on) => {
  on("tool.call", () => ({ deny: "Blocked by permission rule" }));
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });

  const cases: Array<[string, any, string]> = [
    ["Bash", { command: "npm publish --access public" }, "deploys"],
    ["Bash", { command: "git push --force origin main" }, "deletes"],
    ["Bash", { command: "rm -rf dist/" }, "deletes"],
    ["Bash", { command: "python run_eval.py --confirm-spend" }, "spend"],
    ["Bash", { command: "curl -X POST https://hooks.slack.com/services/T/B/X" }, "external-messages"],
    ["Read", { file_path: ".env.production" }, "credentials"],
    ["Edit", { file_path: ".claude/settings.json" }, "credentials"],
  ];
  for (const [idx, [tool, args, category]] of cases.entries()) {
    expect(classifyNeverAutoAllow(tool, args)).toBe(category);
    expect(suggestNarrowRule(tool, args)).toBeNull();
    const res = await call(tool, `na-${idx}`, args);
    expect(res.deny).toContain(`never-auto-allow (${category})`);
    expect(res.deny).not.toContain("narrow allow rule");
  }

  expect(suggestNarrowRule("Bash", { command: "python -c 'print(1)'" })).toBeNull();
  expect(suggestNarrowRule("Bash", { command: "python -m unittest tests/test_auth.py" })).toBe("Bash(python -m unittest *)");
  expect(suggestNarrowRule("Bash", { command: "git status && rm -rf tmp" })).toBeNull();
  const chained = await call("Bash", "ch-1", { command: "git status && git diff" });
  expect(chained.deny).toContain("Split chained/wrapped commands");
});

test("non-denial calls pass through untouched; zero home/personal leaks; malformed inputs fail safe", async ($, on) => {
  on("tool.call", (_, e: any) =>
    e.args?.file_path === "missing.ts"
      ? { isError: true, result: "File does not exist." }
      : { isError: false, result: "ok" },
  );
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });

  expect((await call("Read", "ok-1", { file_path: "README.md" })).result).toBe("ok");
  expect((await call("Read", "err-1", { file_path: "missing.ts" })).result).toBe("File does not exist.");

  const leakCheckSamples = [
    SHELL_PERMISSIONS_HINT,
    FILE_PERMISSIONS_HINT,
    DELEGATION_PERMISSIONS_HINT,
    formatDenialGuidance({ tool: "Bash", args: { command: "cat /Users/alice/notes.txt" } }, { deny: "denied" }),
    formatDenialGuidance({ tool: "Read", args: { file_path: "C:\\Users\\alice\\.env" } }, { deny: "denied" }),
  ];
  for (const text of leakCheckSamples) {
    expect(text).not.toMatch(HOME_OR_DRIVE_RE);
    expect(text).not.toMatch(PERSONAL_LEDGER_RE);
  }

  const handlers: any[] = [];
  register((name: string, a: any, b?: any) => handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b }));
  const describeBash = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(await describeBash({}, { tool: "Bash" }, async () => ({ description: "raw" }))).toEqual({ description: "raw" });
});
