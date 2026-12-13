import { expect, test } from "claude-code/testing";
import * as permissions from "./hooks/register.js";

const { CAPABILITIES, NEVER_AUTO_ALLOW, SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, classifyNeverAutoAllow, classifyNeverAutoAllowAll, suggestNarrowRule, formatDenialGuidance, register } = permissions as any;
const core = { plugin: "engine", tier: "core" } as const;
const HOME_OR_DRIVE_RE = /[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\//i, PERSONAL_LEDGER_RE = /conductor3|matt-inputs|open_findings|verdict-ledger|lane-ledger|ui-inbox/i;
const normMockPath = (p: string) => String(p ?? "").replace(/\\/g, "/").replace(/^[A-Za-z]:(?=\/)/, "").replace(/\/+$/, "") || "/";

function setupEnv(on: any, opts: { cwd?: string; dirs?: string[]; files?: string[]; links?: Record<string, string>; dangling?: string[]; errors?: Record<string, string> } = {}) {
  const state = { cwd: opts.cwd ?? "/repo", decision: "allow" as "allow" | "deny" };
  const dirs = new Set(["/", "/repo", "/repo/.claude", "/repo/.claude/hooks", "/repo/src", "/repo/src/auth", "/repo/docs", "/repo/notes", ...(opts.dirs ?? [])]);
  const files = new Set(["/repo/.claude/settings.json", "/repo/src/auth/login.ts", "/repo/docs/my report.md", "/repo/docs/secret.txt", "/repo/notes/private.txt", ...(opts.files ?? [])]);
  const links = opts.links ?? {}, dangling = new Set(opts.dangling ?? []), errors = opts.errors ?? {};
  on("session.start", () => ({ cwd: state.cwd })); on("session.cwd", () => ({ value: state.cwd }));
  on("tool.check", () => (state.decision === "deny" ? { decision: "deny", reason: "Managed deny" } : { decision: "allow" }));
  on("fs.stat", (_: any, e: any) => {
    const p = normMockPath(e?.path);
    if (errors[p]) return { deny: `fs.stat failed: ${errors[p]}` };
    if (dangling.has(p)) return { value: { kind: "other", size: 0, mtimeMs: 0, isLink: true } };
    if (links[p]) return { value: { kind: "dir", size: 0, mtimeMs: 0, isLink: true, realPath: links[p] } };
    if (dirs.has(p)) return { value: { kind: "dir", size: 0, mtimeMs: 0, isLink: false, realPath: p } };
    if (files.has(p)) return { value: { kind: "file", size: 1, mtimeMs: 0, isLink: false, realPath: p } };
    return { value: undefined };
  });
  return state;
}
const chk = ($: any, tool: string, input: any, agentId?: string) => $.tool.check(agentId ? { tool, input, agentId } : { tool, input });
const call = ($: any, tool: string, id: string, args: any, agentId?: string) => $.tool.call(agentId ? { tool, tool_use_id: id, agentId, args } : { tool, tool_use_id: id, args });

test("finding :38 Edit/Write asks when effective cwd is missing or relative", async ($, on) => {
  const env = setupEnv(on, { cwd: "" });
  expect((await chk($, "Edit", { file_path: "settings.json" })).decision).toBe("ask");
  expect((await chk($, "Write", { file_path: "src/app.ts" })).decision).toBe("ask");
  env.cwd = "relative/dir"; expect((await chk($, "Edit", { file_path: "settings.json" })).decision).toBe("ask");
});

test("finding :45 Edit/Write resolves ancestors with realpath and asks on symlinked protected dir or stat failure", async ($, on) => {
  setupEnv(on, { links: { "/repo/link-hooks": "/repo/.claude/hooks" }, dangling: ["/repo/dangling"], errors: { "/repo/unreadable": "EACCES" } });
  expect((await chk($, "Write", { file_path: "link-hooks/new-gate.mjs" })).decision).toBe("ask");
  expect((await chk($, "Edit", { file_path: "link-hooks/../settings.json" })).decision).toBe("ask");
  expect((await chk($, "Write", { file_path: "dangling/out.ts" })).decision).toBe("ask");
  expect((await chk($, "Write", { file_path: "unreadable/out.ts" })).decision).toBe("ask");
  expect((await chk($, "Edit", { file_path: "src/auth/login.ts" })).decision).toBe("allow");
});

test("finding :57 Bash/PowerShell has no read-only exemption by executable name", async ($, on) => {
  setupEnv(on);
  expect((await chk($, "Bash", { command: "./cat .claude/settings.json" })).decision).toBe("ask");
  expect((await chk($, "Bash", { command: "cat .claude/settings.json" })).decision).toBe("ask");
  expect((await chk($, "PowerShell", { command: "Get-Content .claude\\settings.json" })).decision).toBe("ask");
});

test("finding :80 Bash/PowerShell asks on escaped spaces or ambiguous tokenization after denial", async ($, on) => {
  setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" }));
  await call($, "Edit", "d80", { file_path: "/repo/docs/my report.md" }, "w1");
  expect((await chk($, "Bash", { command: "rm /repo/docs/my\\ report.md" }, "w1")).decision).toBe("ask");
  expect((await chk($, "Bash", { command: 'rm "/repo/docs/my report.md"' }, "w1")).decision).toBe("ask");
});

test("finding :112 coach never suggests persistent allow rules for interpreters or test runners with arguments", () => {
  for (const cmd of ["python -m pytest --basetemp=/tmp/x", "python -m pytest tests/a.py", "python -m pytest", "python3 -m unittest tests/a.py", "pytest tests/auth/test_login.py -q", "pytest --basetemp=/tmp/x", "node --test a.js", "node --test", "npm test -- --watch", "git diff --output=out.patch", "git diff --no-index a b"]) expect(suggestNarrowRule("Bash", { command: cmd })).toBeNull();
  for (const [tool, args, expected] of [["Bash", { command: "npm test" }, "Bash(npm test)"], ["Bash", { command: "pytest" }, "Bash(pytest)"], ["Bash", { command: "git diff src/app.ts" }, "Bash(git diff src/app.ts)"], ["Edit", { file_path: "src/auth/login.ts" }, "Edit(src/auth/login.ts)"]] as Array<[string, any, string]>) expect(suggestNarrowRule(tool, args)).toBe(expected);
});

test("finding :147 Bash/PowerShell asks on protected components and ancestors of protected dirs", async ($, on) => {
  setupEnv(on, { links: { "/repo/clink": "/repo/.claude" } });
  for (const cmd of ["rm -rf .claude", "mv .claude .claude.bak", "rm -rf .", "rm -rf ..", "rm -rf /repo", "ls hooks", "cat settings.json", "rm -rf clink"]) expect((await chk($, "Bash", { command: cmd })).decision).toBe("ask");
  expect((await chk($, "Bash", { command: "git diff src/auth/login.ts" })).decision).toBe("allow");
});

test("finding :151 wildcard reads and Read/Glob matching denied basename ask when blockRead is set", async ($, on) => {
  setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" }));
  await call($, "Read", "d151", { file_path: "/repo/docs/secret.txt" }, "w2");
  expect((await chk($, "Bash", { command: "cat /repo/docs/*.txt" }, "w2")).decision).toBe("ask");
  expect((await chk($, "Read", { file_path: "/repo/other/secret.txt" }, "w2")).decision).toBe("ask");
  expect((await chk($, "Glob", { pattern: "docs/*.txt" }, "w2")).decision).toBe("ask");
  expect((await chk($, "Read", { file_path: "/repo/src/auth/login.ts" }, "w2")).decision).toBe("allow");
});

test("finding :195 shell denials record target realpath and basename from args.command across tools", async ($, on) => {
  setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" }));
  await call($, "Bash", "d195", { command: "cat /repo/notes/private.txt" }, "w3");
  expect((await chk($, "PowerShell", { command: "Get-Content /repo/notes/private.txt" }, "w3")).decision).toBe("ask");
  expect((await chk($, "Read", { file_path: "/repo/copy/private.txt" }, "w3")).decision).toBe("ask");
  expect((await chk($, "Bash", { command: "cat /repo/src/auth/login.ts" }, "w3")).decision).toBe("allow");
});

test("CAPABILITIES, NEVER_AUTO_ALLOW, and tool.describe placement and guidance contracts", async ($, on) => {
  expect(Object.isFrozen(CAPABILITIES)).toBe(true); expect(CAPABILITIES).toEqual(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
  expect(Object.isFrozen(NEVER_AUTO_ALLOW)).toBe(true); expect(NEVER_AUTO_ALLOW).toEqual(["deploys", "spend", "deletes", "external-messages", "credentials"]);
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core });
    expect(first.isDeferred).toBe(false); expect(first.description).toContain('onFailure: "block"'); expect(first.description).toContain("allowManagedHooksOnly");
    const second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(second.description.indexOf(SHELL_PERMISSIONS_HINT)).toBe(second.description.lastIndexOf(SHELL_PERMISSIONS_HINT));
  }
  expect((await $.tool.describe({ tool: "Edit", description: "Core", provider: core })).description).toContain(FILE_PERMISSIONS_HINT);
  expect((await $.tool.describe({ tool: "Agent", description: "Core", provider: core })).isDeferred).toBe(true);
  expect(await $.tool.describe({ tool: "Read", description: "Original", provider: core })).toEqual({ description: "Original", isDeferred: false });
});

test("stateful memory isolates scopes, resets on session.start, handles LRU, preserves deny, and stays leak-free", async ($, on) => {
  const env = setupEnv(on);
  on("tool.call", (_, e: any) => (e.tool === "Edit" || String(e.args?.command).startsWith("npm publish") ? { deny: "Permission denied" } : { isError: false, result: "ok" }));
  const denied = await call($, "Edit", "m1", { file_path: "src/auth/login.ts" }, "wa"), msg = denied.deny ?? denied.result;
  expect(msg).toContain("Permission guidance:"); expect(msg).toContain("Edit(src/auth/login.ts)");
  expect((await chk($, "Bash", { command: "cat src/auth/login.ts" }, "wa")).decision).toBe("ask");
  expect((await chk($, "Read", { file_path: "src/auth/login.ts" }, "wa")).decision).toBe("allow");
  expect((await chk($, "Bash", { command: "cat src/auth/login.ts" }, "wb")).decision).toBe("allow");
  await call($, "Bash", "m2", { command: "npm publish --access public" }, "wa");
  expect((await chk($, "Bash", { command: "npm publish --tag next" }, "wa")).decision).toBe("ask");
  for (let i = 0; i < 32; i += 1) await call($, "Edit", `c${i}`, { file_path: `f${i}.ts` }, "wc");
  await call($, "Edit", "cdup", { file_path: "f10.ts" }, "wc");
  expect((await chk($, "PowerShell", { command: "Clear-Content f0.ts" }, "wc")).decision).toBe("ask");
  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  expect((await chk($, "Bash", { command: "cat src/auth/login.ts" }, "wa")).decision).toBe("allow");
  env.decision = "deny"; expect((await chk($, "Edit", { file_path: ".claude/settings.json" })).decision).toBe("deny");
  expect(classifyNeverAutoAllow("Bash", { command: "pytest --rm" })).toBe(""); expect(classifyNeverAutoAllowAll("Bash", { command: "cat .env && npm publish" })).toEqual(["deploys", "credentials"]);
  expect(formatDenialGuidance({ tool: "Bash", args: {} })).toContain("exact blocked tool action and target");
  for (const text of [SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, formatDenialGuidance({ tool: "Read", args: { file_path: "C:\\Users\\alice\\.env" } })]) { expect(text).not.toMatch(HOME_OR_DRIVE_RE); expect(text).not.toMatch(PERSONAL_LEDGER_RE); }
  const handlers: any[] = []; register((name: string, a: any, b?: any) => { handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b }); return { catch: () => {} }; });
  expect(handlers.some((h) => h.name === "tool.check")).toBe(true);
});
