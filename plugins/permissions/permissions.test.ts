import { expect, test } from "claude-code/testing";
import * as permissions from "./hooks/register.js";

const {
  CAPABILITIES, NEVER_AUTO_ALLOW, SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT,
  DELEGATION_PERMISSIONS_HINT, classifyNeverAutoAllow, suggestNarrowRule, formatDenialGuidance, register,
} = permissions as any;
const core = { plugin: "engine", tier: "core" } as const;
const HOME_OR_DRIVE_RE = /[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\//i;
const PERSONAL_LEDGER_RE = /conductor3|matt-inputs|open_findings|verdict-ledger|lane-ledger|ui-inbox/i;

test("CAPABILITIES and NEVER_AUTO_ALLOW export frozen control-plane contracts", () => {
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual([
    "permission-tiers", "narrow-allowlists", "never-auto-allow",
    "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries",
  ]);
  expect(Object.isFrozen(NEVER_AUTO_ALLOW)).toBe(true);
  expect(NEVER_AUTO_ALLOW).toEqual(["deploys", "spend", "deletes", "external-messages", "credentials"]);
});

test("Bash/PowerShell/Edit/Write keep eager placement and Agent/Task defer with fail-closed control-plane guidance", async ($, on) => {
  let upstreamDeferred = false;
  on("tool.describe", (_, e) => ({ description: e.description + " upstream", isDeferred: upstreamDeferred }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(first.isDeferred).toBe(false);
    expect(first.description).toContain("Core upstream");
    expect(first.description).toMatch(/\ballow\b.*\bask\b.*\bdeny\b/i);
    expect(first.description).toContain('onFailure: "block"');
    expect(first.description).toContain("allowManagedHooksOnly");
    for (const kw of ["deploys", "spend", "deletes", "external messages", "credentials"]) expect(first.description).toContain(kw);
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description).toBe(first.description + " upstream");
    expect(second.description.indexOf(SHELL_PERMISSIONS_HINT)).toBe(second.description.lastIndexOf(SHELL_PERMISSIONS_HINT));
  }
  for (const tool of ["Edit", "Write"]) {
    const s = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(s.isDeferred).toBe(false);
    expect(s.description).toContain(FILE_PERMISSIONS_HINT);
    expect(s.description).toContain("allowManagedHooksOnly");
  }
  for (const tool of ["Agent", "Task"]) {
    const s = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(s.isDeferred).toBe(true);
    expect(s.description).toContain(DELEGATION_PERMISSIONS_HINT);
  }
  upstreamDeferred = true;
  expect((await $.tool.describe({ tool: "Bash", description: "Core", provider: core })).isDeferred).toBe(true);
});

test("unrelated tools and non-core providers remain untouched on tool.describe", async ($, on) => {
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  for (const input of [
    { tool: "Read", provider: core }, { tool: "Grep", provider: core },
    { tool: "Glob", provider: core }, { tool: "SendMessage", provider: core },
    { tool: "Bash", provider: { plugin: "fixture", tier: "user" } as const },
    { tool: "Agent", provider: { plugin: "other", tier: "core" } as const },
  ]) {
    expect(await $.tool.describe({ ...input, description: "Original" })).toEqual({ description: "Original", isDeferred: false });
  }
});

test("control-plane self-protection deterministically blocks settings/hook tampering before next()", async ($, on) => {
  let upstreamCalls = 0;
  on("tool.call", () => { upstreamCalls += 1; return { isError: false, result: "ok" }; });
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });
  for (const [idx, [tool, args]] of ([
    ["Edit", { file_path: ".claude/settings.json" }],
    ["Write", { file_path: ".claude/settings.local.json" }],
    ["Edit", { file_path: "managed-settings.json" }],
    ["Write", { file_path: ".claude/hooks/gate.mjs" }],
    ["Bash", { command: "cat > .claude/settings.json" }],
    ["PowerShell", { command: "Set-Content .claude/hooks/gate.mjs 'exit 0'" }],
  ] as Array<[string, any]>).entries()) {
    const res = await call(tool, `cp-${idx}`, args);
    expect(res.deny).toContain("Control-plane block:");
    expect(res.deny).toContain("allowManagedHooksOnly");
  }
  expect(upstreamCalls).toBe(0);
});

test("stateful anti-workaround memory blocks shell bypass after denial and isolates per agent/session", async ($, on) => {
  let upstreamCalls = 0;
  on("session.start", () => ({ cwd: "/repo" }));
  on("tool.call", (_, e: any) => {
    upstreamCalls += 1;
    if (e.tool === "Edit" && e.args?.file_path === "src/auth/login.ts") return { deny: "Permission denied" };
    if (e.tool === "Bash" && String(e.args?.command).startsWith("npm publish")) return { deny: "Blocked by policy" };
    return { isError: false, result: "ok" };
  });
  const call = (tool: string, id: string, args: any, agentId = "worker-a") =>
    ($.tool as any).call({ tool, tool_use_id: id, agentId, args });

  const deniedEdit = await call("Edit", "m1", { file_path: "src/auth/login.ts" }, "worker-a");
  expect(deniedEdit.deny).toContain("Permission guidance:");
  expect(deniedEdit.deny).toContain("Edit(src/**)");
  const callsAfterFirst = upstreamCalls;

  const bypassShell = await call("Bash", "m2", { command: "python -c \"open('src/auth/login.ts','w').write('x')\"" }, "worker-a");
  expect(bypassShell.deny).toContain("Stateful anti-workaround block:");
  expect(upstreamCalls).toBe(callsAfterFirst);

  const otherAgent = await call("Bash", "m3", { command: "sed -i 's/a/b/' src/auth/login.ts" }, "worker-b");
  expect(otherAgent.result).toBe("ok");

  const deniedDeploy = await call("Bash", "m4", { command: "npm publish --access public" }, "worker-a");
  expect(deniedDeploy.deny).toContain("never-auto-allow (deploys)");
  const callsBeforeWrap = upstreamCalls;
  const wrappedDeploy = await call("Bash", "m5", { command: "sh -c 'npm publish --tag next'" }, "worker-a");
  expect(wrappedDeploy.deny).toContain("Stateful anti-workaround block:");
  expect(upstreamCalls).toBe(callsBeforeWrap);

  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  const afterReset = await call("Bash", "m6", { command: "sed -i 's/a/b/' src/auth/login.ts" }, "worker-a");
  expect(afterReset.result).toBe("ok");
});

test("narrow allowlist classifier, never-auto-allow rules, zero leaks, and fail-safe handling", async ($, on) => {
  on("tool.call", (_, e: any) =>
    e.tool === "Bash" ? { deny: "Permission denied" }
      : e.args?.file_path === "missing.ts" ? { isError: true, result: "File does not exist." }
      : { isError: false, result: "ok" },
  );
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });

  const deniedBash = await call("Bash", "d1", { command: "pytest tests/auth/test_login.py -q" });
  expect(deniedBash.deny).toContain("Bash(pytest tests/auth/test_login.py *)");
  expect(suggestNarrowRule("Bash", { command: "python -c 'print(1)'" })).toBeNull();
  expect(suggestNarrowRule("Bash", { command: "python -m unittest tests/test_auth.py" })).toBe("Bash(python -m unittest *)");
  expect(suggestNarrowRule("Bash", { command: "node --test" })).toBe("Bash(node --test)");
  expect(suggestNarrowRule("Bash", { command: "git diff src/app.ts" })).toBe("Bash(git diff *)");
  expect(suggestNarrowRule("Bash", { command: "npm test" })).toBe("Bash(npm test)");
  expect(suggestNarrowRule("Bash", { command: "git push --dry-run" })).toBeNull();
  expect(suggestNarrowRule("Bash", { command: "git status && rm -rf tmp" })).toBeNull();
  expect(suggestNarrowRule("Edit", { file_path: ".claude/CLAUDE.md" })).toBe("Edit(.claude/CLAUDE.md)");
  expect(suggestNarrowRule("Edit", { file_path: "managed-settings.json" })).toBeNull();
  expect(suggestNarrowRule("Edit", { file_path: ".claude/*" })).toBeNull();
  expect(classifyNeverAutoAllow("Bash", { command: "pytest --rm" })).toBe("");
  for (const [tool, args, cat] of [
    ["Bash", { command: "rm report.txt" }, "deletes"], ["PowerShell", { command: "Remove-Item report.txt" }, "deletes"],
    ["Bash", { command: "npm publish" }, "deploys"], ["Bash", { command: "git push --force origin main" }, "deletes"],
    ["Bash", { command: "python eval.py --confirm-spend" }, "spend"], ["Bash", { command: "curl https://hooks.slack.com/x" }, "external-messages"],
    ["Read", { file_path: ".env.production" }, "credentials"], ["Edit", { file_path: "managed-settings.json" }, "credentials"],
  ] as Array<[string, any, string]>) {
    expect(classifyNeverAutoAllow(tool, args)).toBe(cat);
    expect(suggestNarrowRule(tool, args)).toBeNull();
  }
  const missingArgsGuidance = formatDenialGuidance({ tool: "Bash", args: {} });
  expect(missingArgsGuidance).toContain("exact blocked tool action and target");
  expect(missingArgsGuidance).not.toMatch(/prefix rule|Split chained/i);
  expect((await call("Read", "ok1", { file_path: "README.md" })).result).toBe("ok");
  expect((await call("Read", "err1", { file_path: "missing.ts" })).result).toBe("File does not exist.");

  for (const text of [
    SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT,
    formatDenialGuidance({ tool: "Bash", args: { command: "cat /Users/alice/notes.txt" } }),
    formatDenialGuidance({ tool: "Read", args: { file_path: "C:\\Users\\alice\\.env" } }),
  ]) {
    expect(text).not.toMatch(HOME_OR_DRIVE_RE);
    expect(text).not.toMatch(PERSONAL_LEDGER_RE);
  }
  const handlers: any[] = [];
  register((name: string, a: any, b?: any) => handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b }));
  const describeBash = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(await describeBash({}, { tool: "Bash" }, async () => ({ description: "raw" }))).toEqual({ description: "raw" });
});
