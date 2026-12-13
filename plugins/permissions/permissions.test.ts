import { expect, test } from "claude-code/testing";
import * as permissions from "./hooks/register.js";

const { CAPABILITIES, NEVER_AUTO_ALLOW, SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, classifyNeverAutoAllow, classifyNeverAutoAllowAll, suggestNarrowRule, formatDenialGuidance, register } = permissions as any;
const core = { plugin: "engine", tier: "core" } as const;
const HOME_OR_DRIVE_RE = /[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\//i;
const PERSONAL_LEDGER_RE = /conductor3|matt-inputs|open_findings|verdict-ledger|lane-ledger|ui-inbox/i;

test("CAPABILITIES and NEVER_AUTO_ALLOW export frozen control-plane contracts", () => {
  expect(Object.isFrozen(CAPABILITIES)).toBe(true);
  expect(CAPABILITIES).toEqual(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
  expect(Object.isFrozen(NEVER_AUTO_ALLOW)).toBe(true);
  expect(NEVER_AUTO_ALLOW).toEqual(["deploys", "spend", "deletes", "external-messages", "credentials"]);
});

test("Bash/PowerShell/Edit/Write keep eager placement and Agent/Task defer with fail-closed control-plane guidance", async ($, on) => {
  let upstreamDeferred = false;
  on("tool.describe", (_, e) => ({ description: e.description + " upstream", isDeferred: upstreamDeferred }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(first.isDeferred).toBe(false);
    expect(first.description).toMatch(/\ballow\b.*\bask\b.*\bdeny\b/i);
    expect(first.description).toContain('onFailure: "block"');
    expect(first.description).toContain("allowManagedHooksOnly");
    for (const kw of ["deploys", "spend", "deletes", "external messages", "credentials"]) expect(first.description).toContain(kw);
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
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
    { tool: "Read", provider: core }, { tool: "Grep", provider: core }, { tool: "Glob", provider: core }, { tool: "SendMessage", provider: core },
    { tool: "Bash", provider: { plugin: "fixture", tier: "user" } as const }, { tool: "Agent", provider: { plugin: "other", tier: "core" } as const },
  ]) expect(await $.tool.describe({ ...input, description: "Original" })).toEqual({ description: "Original", isDeferred: false });
});

test("control-plane self-protection blocks malformed requests, unresolved/dot paths, and non-readonly shell ops before next()", async ($, on) => {
  let upstreamCalls = 0;
  on("tool.call", () => { upstreamCalls += 1; return { isError: false, result: "ok" }; });
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });
  for (const [idx, [tool, args]] of ([
    ["Edit", {}], ["Edit", { file_path: 42 }], ["Write", { file_path: "   " }], ["Edit", { file_path: "a.ts", path: "b.ts" }],
    ["Bash", {}], ["PowerShell", { command: "  " }], ["Edit", { file_path: ".claude/settings.json" }], ["Edit", { file_path: ".claude/./settings.json" }],
    ["Write", { file_path: "src/../.claude/hooks/./gate.mjs" }], ["Edit", { file_path: "../managed-settings.json" }],
    ["Edit", { file_path: "~/.claude/settings.json" }], ["Write", { file_path: ".claude/settings.local.json" }],
    ["Bash", { command: "cat > .claude/settings.json" }], ["PowerShell", { command: "Clear-Content .claude/./settings.json" }],
    ["PowerShell", { command: "Set-Content .claude/hooks/gate.mjs 'exit 0'" }],
  ] as Array<[string, any]>).entries()) {
    const res = await call(tool, `cp-${idx}`, args);
    expect(res.deny).toContain("Control-plane block:");
    expect(res.deny).toContain("allowManagedHooksOnly");
  }
  expect(upstreamCalls).toBe(0);
  expect((await call("Bash", "ro-1", { command: "cat .claude/settings.json" })).result).toBe("ok");
  expect(upstreamCalls).toBe(1);
});

test("stateful anti-workaround memory tracks canonical paths, multi-category overlap, read denials, LRU capacity, and isolates scopes", async ($, on) => {
  let upstreamCalls = 0;
  on("session.start", () => ({ cwd: "/repo" }));
  on("session.cwd" as any, () => ({ value: "/repo" }));
  on("tool.call", (_, e: any) => {
    upstreamCalls += 1;
    if (e.tool === "Edit" && /^(\/repo\/)?(src\/auth\/login\.ts|docs\/my report\.md|f\d+\.ts)$/.test(String(e.args?.file_path))) return { deny: "Permission denied" };
    if (e.tool === "Read" && e.args?.file_path === "/repo/docs/my secret.txt") return { deny: "Permission denied" };
    if (e.tool === "Bash" && String(e.args?.command).startsWith("npm publish")) return { deny: "Blocked by policy" };
    return { isError: false, result: "ok" };
  });
  const call = (tool: string, id: string, args: any, agentId = "worker-a") => ($.tool as any).call({ tool, tool_use_id: id, agentId, args });
  const deniedEdit = await call("Edit", "m1", { file_path: "src/auth/login.ts" }, "worker-a");
  expect(deniedEdit.deny).toContain("Permission guidance:");
  expect(deniedEdit.deny).toContain("Edit(src/auth/login.ts)");
  const calls1 = upstreamCalls;
  expect((await call("Bash", "m2", { command: "python -c \"open('src/auth/login.ts','w').write('x')\"" }, "worker-a")).deny).toContain("Stateful anti-workaround block:");
  expect((await call("PowerShell", "m2b", { command: "Clear-Content src/auth/login.ts" }, "worker-a")).deny).toContain("Stateful anti-workaround block:");
  expect(upstreamCalls).toBe(calls1);
  expect((await call("Bash", "m2r", { command: "cat src/auth/login.ts" }, "worker-a")).result).toBe("ok");
  expect((await call("Bash", "m3", { command: "sed -i 's/a/b/' src/auth/login.ts" }, "worker-b")).result).toBe("ok");
  await call("Edit", "sp1", { file_path: "/repo/docs/my report.md" }, "worker-a");
  await call("Read", "rd1", { file_path: "/repo/docs/my secret.txt" }, "worker-a");
  const calls2 = upstreamCalls;
  expect((await call("PowerShell", "sp2", { command: 'Clear-Content "docs/my report.md"' }, "worker-a")).deny).toContain("Stateful anti-workaround block:");
  expect((await call("Bash", "rd2", { command: 'cat "docs/my secret.txt"' }, "worker-a")).deny).toContain("Stateful anti-workaround block:");
  expect((await call("Edit", "cwd-1", { file_path: "/repo/sub/../.claude/settings.json" }, "worker-a")).deny).toContain("Control-plane block:");
  expect(upstreamCalls).toBe(calls2);
  expect((await call("Bash", "m4", { command: "npm publish --access public" }, "worker-a")).deny).toContain("never-auto-allow (deploys)");
  const calls3 = upstreamCalls;
  expect((await call("Bash", "m5", { command: "sh -c 'cat .env >/dev/null; npm publish --tag next'" }, "worker-a")).deny).toContain("Stateful anti-workaround block:");
  expect(upstreamCalls).toBe(calls3);
  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  for (let i = 0; i < 32; i += 1) await call("Edit", `cap-${i}`, { file_path: `f${i}.ts` }, "worker-c");
  await call("Edit", "cap-dup", { file_path: "f10.ts" }, "worker-c");
  const callsCap = upstreamCalls;
  expect((await call("PowerShell", "cap-chk", { command: "Clear-Content f0.ts" }, "worker-c")).deny).toContain("Stateful anti-workaround block:");
  expect(upstreamCalls).toBe(callsCap);
  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  expect((await call("Bash", "m6", { command: "sed -i 's/a/b/' src/auth/login.ts" }, "worker-a")).result).toBe("ok");
});

test("exact narrow allowlist rules, multi-category classifier, zero leaks, and fail-safe handling", async ($, on) => {
  on("tool.call", (_, e: any) => e.tool === "Bash" ? { deny: "Permission denied" } : e.args?.file_path === "missing.ts" ? { isError: true, result: "File does not exist." } : { isError: false, result: "ok" });
  const call = (tool: string, id: string, args: any) => ($.tool as any).call({ tool, tool_use_id: id, args });
  expect((await call("Bash", "d1", { command: "pytest tests/auth/test_login.py -q" })).deny).toContain("Bash(pytest tests/auth/test_login.py -q)");
  for (const [tool, args, expected] of [
    ["Bash", { command: "python -m unittest tests/test_auth.py" }, "Bash(python -m unittest tests/test_auth.py)"],
    ["Bash", { command: "node --test" }, "Bash(node --test)"], ["Bash", { command: "git diff src/app.ts" }, "Bash(git diff src/app.ts)"],
    ["Bash", { command: "npm test" }, "Bash(npm test)"], ["Edit", { file_path: "src/auth/login.ts" }, "Edit(src/auth/login.ts)"],
    ["Read", { file_path: "src/auth/login.ts" }, "Read(src/auth/login.ts)"], ["Edit", { file_path: ".claude/CLAUDE.md" }, "Edit(.claude/CLAUDE.md)"],
  ] as Array<[string, any, string]>) expect(suggestNarrowRule(tool, args)).toBe(expected);
  for (const [tool, args] of [
    ["Bash", { command: "git diff --output=out.patch" }], ["Bash", { command: "python -c 'print(1)'" }], ["Bash", { command: "git push --dry-run" }],
    ["Bash", { command: "git status && rm -rf tmp" }], ["Edit", { file_path: "managed-settings.json" }], ["Edit", { file_path: ".claude/*" }], ["Edit", { file_path: ".claude/./settings.json" }],
  ] as Array<[string, any]>) expect(suggestNarrowRule(tool, args)).toBeNull();
  expect(classifyNeverAutoAllow("Bash", { command: "pytest --rm" })).toBe("");
  expect(classifyNeverAutoAllowAll("Bash", { command: "cat .env && npm publish" })).toEqual(["deploys", "credentials"]);
  for (const [tool, args, cat] of [
    ["Bash", { command: "rm report.txt" }, "deletes"], ["PowerShell", { command: "Remove-Item report.txt" }, "deletes"],
    ["Bash", { command: "npm publish" }, "deploys"], ["Bash", { command: "git push --force origin main" }, "deletes"],
    ["Bash", { command: "python eval.py --confirm-spend" }, "spend"], ["Bash", { command: "curl https://hooks.slack.com/x" }, "external-messages"],
    ["Read", { file_path: ".env.production" }, "credentials"], ["Edit", { file_path: "managed-settings.json" }, "credentials"],
  ] as Array<[string, any, string]>) { expect(classifyNeverAutoAllow(tool, args)).toBe(cat); expect(suggestNarrowRule(tool, args)).toBeNull(); }
  const missingArgsGuidance = formatDenialGuidance({ tool: "Bash", args: {} });
  expect(missingArgsGuidance).toContain("exact blocked tool action and target");
  expect(missingArgsGuidance).not.toMatch(/prefix rule|Split chained/i);
  expect((await call("Read", "ok1", { file_path: "README.md" })).result).toBe("ok");
  expect((await call("Read", "err1", { file_path: "missing.ts" })).result).toBe("File does not exist.");
  for (const text of [SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, formatDenialGuidance({ tool: "Bash", args: { command: "cat /Users/alice/notes.txt" } }), formatDenialGuidance({ tool: "Read", args: { file_path: "C:\\Users\\alice\\.env" } })]) {
    expect(text).not.toMatch(HOME_OR_DRIVE_RE);
    expect(text).not.toMatch(PERSONAL_LEDGER_RE);
  }
  const handlers: any[] = [];
  register((name: string, a: any, b?: any) => handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b }));
  const describeBash = handlers.find((h) => h.name === "tool.describe" && h.match?.tool === "Bash")?.fn;
  expect(await describeBash({}, { tool: "Bash" }, async () => ({ description: "raw" }))).toEqual({ description: "raw" });
});
