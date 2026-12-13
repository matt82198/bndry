import { expect, test } from "claude-code/testing";
import * as permissions from "./hooks/register.js";

const { CAPABILITIES, NEVER_AUTO_ALLOW, SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, classifyNeverAutoAllow, classifyNeverAutoAllowAll, suggestNarrowRule, formatDenialGuidance, evaluateAskGuard, register } = permissions as any;
const core = { plugin: "engine", tier: "core" } as const;
const HOME_OR_DRIVE_RE = /[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\//i, PERSONAL_LEDGER_RE = /conductor3|matt-inputs|open_findings|verdict-ledger|lane-ledger|ui-inbox/i;
const normMockPath = (p: string) => String(p ?? "").replace(/\\/g, "/").replace(/^[A-Za-z]:(?=\/)/, "").replace(/\/+$/, "") || "/";

function setupEnv(on: any, opts: { cwd?: string; dirs?: string[]; files?: string[]; links?: Record<string, string>; fileLinks?: Record<string, string>; rawStats?: Record<string, any>; bareNullStats?: string[]; dangling?: string[]; errors?: Record<string, string>; throwCheck?: boolean; failCwd?: boolean } = {}) {
  const state = { cwd: opts.cwd ?? "/repo", decision: "allow" as "allow" | "ask" | "deny", throwCheck: Boolean(opts.throwCheck), failCwd: Boolean(opts.failCwd) };
  const dirs = new Set(["/", "/bin", "/repo", "/repo/.claude", "/repo/.claude/hooks", "/repo/.git", "/repo/.git/hooks", "/repo/src", "/repo/src/auth", "/repo/docs", "/repo/notes", ...(opts.dirs ?? [])]);
  const files = new Set(["/bin/rm", "/repo/.claude/settings.json", "/repo/.env", "/repo/src/auth/login.ts", "/repo/docs/my report.md", "/repo/docs/secret.txt", "/repo/notes/private.txt", ...(opts.files ?? [])]);
  const links = opts.links ?? {}, fileLinks = opts.fileLinks ?? {}, rawStats = opts.rawStats ?? {}, bareNull = new Set(opts.bareNullStats ?? []), dangling = new Set(opts.dangling ?? []), errors = opts.errors ?? {};
  on("session.start", () => ({ cwd: state.cwd }));
  on("session.cwd", () => { if (state.failCwd) throw new Error("cwd unavailable"); return { value: state.cwd }; });
  on("tool.check", () => { if (state.throwCheck) throw new Error("downstream policy failure"); return state.decision === "deny" ? { decision: "deny", reason: "Managed deny" } : { decision: state.decision }; });
  on("fs.stat", (_: any, e: any) => {
    const p = normMockPath(e?.path);
    if (bareNull.has(p)) return null;
    if (errors[p]) return { deny: `fs.stat failed: ${errors[p]}` };
    if (p in rawStats) return { value: rawStats[p] };
    if (dangling.has(p)) return { value: { kind: "other", size: 0, mtimeMs: 0, isLink: true } };
    if (links[p]) return { value: { kind: "dir", size: 0, mtimeMs: 0, isLink: true, realPath: links[p] } };
    if (fileLinks[p]) return { value: { kind: "file", size: 1, mtimeMs: 0, isLink: true, realPath: fileLinks[p] } };
    if (dirs.has(p)) return { value: { kind: "dir", size: 0, mtimeMs: 0, isLink: false, realPath: p } };
    if (files.has(p)) return { value: { kind: "file", size: 1, mtimeMs: 0, isLink: false, realPath: p } };
    return { value: undefined };
  });
  return state;
}
const chk = ($: any, tool: string, input: any, agentId?: string, ceiling?: string) => $.tool.check({ tool, input, ...(agentId ? { agentId } : {}), ...(ceiling !== undefined ? { ceiling } : {}) });
const call = ($: any, tool: string, id: string, args: any, agentId?: string) => $.tool.call(agentId ? { tool, tool_use_id: id, agentId, args } : { tool, tool_use_id: id, args });

test("finding :38 Edit/Write asks when effective cwd is missing or relative", async ($, on) => { const env = setupEnv(on, { cwd: "" }); expect((await chk($, "Edit", { file_path: "settings.json" })).decision).toBe("ask"); expect((await chk($, "Write", { file_path: "src/app.ts" })).decision).toBe("ask"); env.cwd = "relative/dir"; expect((await chk($, "Edit", { file_path: "settings.json" })).decision).toBe("ask"); });
test("finding :45 Edit/Write resolves ancestors with realpath and asks on symlinked protected dir or stat failure", async ($, on) => { setupEnv(on, { links: { "/repo/link-hooks": "/repo/.claude/hooks" }, dangling: ["/repo/dangling"], errors: { "/repo/unreadable": "EACCES" } }); for (const [t, p, exp] of [["Write", "link-hooks/new-gate.mjs", "ask"], ["Edit", "link-hooks/../settings.json", "ask"], ["Write", "dangling/out.ts", "ask"], ["Write", "unreadable/out.ts", "ask"], ["Edit", "src/auth/login.ts", "allow"]] as Array<[string, string, string]>) expect((await chk($, t, { file_path: p })).decision).toBe(exp); });
test("finding :57 Bash/PowerShell has no read-only exemption by executable name", async ($, on) => { setupEnv(on); for (const [t, c] of [["Bash", "./cat .claude/settings.json"], ["Bash", "cat .claude/settings.json"], ["PowerShell", "Get-Content .claude\\settings.json"]]) expect((await chk($, t, { command: c })).decision).toBe("ask"); });
test("finding :80 Bash/PowerShell asks on escaped spaces or ambiguous tokenization after denial", async ($, on) => { setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" })); expect((await chk($, "Bash", { command: 'cat "/repo/docs/my report.md"' }, "w1")).decision).toBe("allow"); await call($, "Edit", "d80", { file_path: "/repo/docs/my report.md" }, "w1"); expect((await chk($, "Bash", { command: "cat /repo/docs/my\\ report.md" }, "w1")).decision).toBe("ask"); expect((await chk($, "Bash", { command: 'cat "/repo/docs/my report.md"' }, "w1")).decision).toBe("ask"); });
test("finding :112 coach never suggests persistent allow rules for interpreters or test runners with arguments", () => { for (const cmd of ["python -m pytest --basetemp=/tmp/x", "python -m pytest tests/a.py", "python -m pytest", "python3 -m unittest tests/a.py", "pytest tests/auth/test_login.py -q", "pytest --basetemp=/tmp/x", "node --test a.js", "node --test", "npm test -- --watch", "git diff --output=out.patch", "git diff --no-index a b"]) expect(suggestNarrowRule("Bash", { command: cmd })).toBeNull(); for (const [tool, args, expected] of [["Bash", { command: "npm test" }, "Bash(npm test)"], ["Bash", { command: "pytest" }, "Bash(pytest)"], ["Bash", { command: "git diff src/app.ts" }, "Bash(git diff src/app.ts)"], ["Edit", { file_path: "src/auth/login.ts" }, "Edit(src/auth/login.ts)"]] as Array<[string, any, string]>) expect(suggestNarrowRule(tool, args)).toBe(expected); });
test("finding :147 Bash/PowerShell asks on protected components and ancestors of protected dirs", async ($, on) => { setupEnv(on, { links: { "/repo/clink": "/repo/.claude" } }); for (const cmd of ["rm -rf .claude", "mv .claude .claude.bak", "rm -rf .", "rm -rf ..", "rm -rf /repo", "ls hooks", "cat settings.json", "rm -rf clink"]) expect((await chk($, "Bash", { command: cmd })).decision).toBe("ask"); expect((await chk($, "Bash", { command: "git diff src/auth/login.ts" })).decision).toBe("allow"); });
test("finding :151 wildcard reads and Read/Glob matching denied basename ask when blockRead is set", async ($, on) => { setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" })); await call($, "Read", "d151", { file_path: "/repo/docs/secret.txt" }, "w2"); for (const [t, inp, exp] of [["Bash", { command: "cat /repo/docs/*.txt" }, "ask"], ["Read", { file_path: "/repo/other/secret.txt" }, "ask"], ["Glob", { pattern: "docs/*.txt" }, "ask"], ["Read", { file_path: "/repo/src/auth/login.ts" }, "allow"]] as Array<[string, any, string]>) expect((await chk($, t, inp, "w2")).decision).toBe(exp); });
test("finding :195 shell denials record target realpath and basename from args.command across tools", async ($, on) => { setupEnv(on); on("tool.call", () => ({ deny: "Permission denied" })); await call($, "Bash", "d195", { command: "cat /repo/notes/private.txt" }, "w3"); for (const [t, inp, exp] of [["PowerShell", { command: "Get-Content /repo/notes/private.txt" }, "ask"], ["Read", { file_path: "/repo/copy/private.txt" }, "ask"], ["Bash", { command: "cat /repo/src/auth/login.ts" }, "allow"]] as Array<[string, any, string]>) expect((await chk($, t, inp, "w3")).decision).toBe(exp); });

test("CAPABILITIES, NEVER_AUTO_ALLOW, and tool.describe placement and guidance contracts", async ($, on) => {
  expect(Object.isFrozen(CAPABILITIES)).toBe(true); expect(CAPABILITIES).toEqual(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
  expect(Object.isFrozen(NEVER_AUTO_ALLOW)).toBe(true); expect(NEVER_AUTO_ALLOW).toEqual(["deploys", "spend", "deletes", "external-messages", "credentials"]);
  on("tool.describe", (_, e) => ({ description: e.description, isDeferred: false }));
  for (const tool of ["Bash", "PowerShell"]) {
    const first = await $.tool.describe({ tool, description: "Core", provider: core }), second = await $.tool.describe({ tool, description: first.description, provider: core });
    expect(first.isDeferred).toBe(false); expect(first.description).toContain('onFailure: "block"'); expect(first.description).toContain("allowManagedHooksOnly");
    expect(second.description.indexOf(SHELL_PERMISSIONS_HINT)).toBe(second.description.lastIndexOf(SHELL_PERMISSIONS_HINT));
  }
  expect((await $.tool.describe({ tool: "Edit", description: "Core", provider: core })).description).toContain(FILE_PERMISSIONS_HINT);
  expect((await $.tool.describe({ tool: "Agent", description: "Core", provider: core })).isDeferred).toBe(true);
  expect(await $.tool.describe({ tool: "Read", description: "Original", provider: core })).toEqual({ description: "Original", isDeferred: false });
});

test("stateful memory isolates scopes, resets on session.start, handles cap, preserves deny, and stays leak-free", async ($, on) => {
  const env = setupEnv(on, { files: Array.from({ length: 32 }, (_, i) => `/repo/f${i}.ts`) });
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
  expect((await chk($, "Edit", { file_path: "f0.ts" }, "wc")).decision).toBe("ask"); expect((await chk($, "Edit", { file_path: "src/auth/login.ts" }, "wc")).decision).toBe("allow");
  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  expect((await chk($, "Bash", { command: "cat src/auth/login.ts" }, "wa")).decision).toBe("allow");
  env.decision = "deny"; expect((await chk($, "Edit", { file_path: ".claude/settings.json" })).decision).toBe("deny");
  expect(classifyNeverAutoAllow("Bash", { command: "pytest --rm" })).toBe(""); expect(classifyNeverAutoAllowAll("Bash", { command: "cat .env && npm publish" })).toEqual(["deploys", "credentials"]);
  for (const text of [SHELL_PERMISSIONS_HINT, FILE_PERMISSIONS_HINT, DELEGATION_PERMISSIONS_HINT, formatDenialGuidance({ tool: "Read", args: { file_path: "C:\\Users\\alice\\.env" } })]) { expect(text).not.toMatch(HOME_OR_DRIVE_RE); expect(text).not.toMatch(PERSONAL_LEDGER_RE); }
  const handlers: any[] = []; register((name: string, a: any, b?: any) => { handlers.push(typeof a === "function" ? { name, fn: a } : { name, match: a, fn: b }); return { catch: () => {} }; });
  expect(handlers.some((h) => h.name === "tool.check")).toBe(true);
});

test("verdicts 6a01f5ea + 937a1711 + a7479ee5 + 06936aaf: all 23 P1s (+ P2s + check-deny) fail closed", async ($, on) => {
  const env = setupEnv(on, { files: ["/repo/.envrc", "/repo/docs/report.txt"], links: { "/repo/up": "/" }, errors: { "/repo/notes/statfail.txt": "EACCES" }, fileLinks: { "/repo/.git/hooks/pre-push": "/repo/src/auth/login.ts", "/repo/.claude/hooks/link.js": "/repo/src/auth/login.ts", "/repo/src/env-link.txt": "/repo/.env" }, rawStats: { "/repo/src/nokind.ts": { realPath: "/repo/src/nokind.ts" }, "/repo/src/sock.ts": { kind: "socket", realPath: "/repo/src/sock.ts" }, "/repo/src/rel.ts": { kind: "file", realPath: "src/rel.ts" }, "/repo/src/val-null.ts": null } });
  const nullCalls: string[] = [];
  const bareNullGuard = await evaluateAskGuard({ fs: { stat: async (p: string) => { nullCalls.push(p); return p.endsWith("bare-null.ts") ? null : { value: { kind: "dir", realPath: p } }; } } }, "Write", { file_path: "src/bare-null.ts" }, { denied: new Map(), deniedCategories: new Set(), overflowed: false }, "/repo");
  expect(bareNullGuard?.decision, "a7479ee5:33 bare null").toBe("ask"); expect(nullCalls.some((p) => p.endsWith("bare-null.ts")), "06936aaf:81 bare-null reached").toBe(true); expect(classifyNeverAutoAllow("Read", { file_path: ".envrc" }), "p1-1 .envrc cls").toBe("credentials"); expect(suggestNarrowRule("Edit", { file_path: ".envrc" }), "p1-1 .envrc rule").toBeNull(); expect(classifyNeverAutoAllow("Glob", { pattern: "*.env*" }), "p1-1 *.env* cls").toBe("credentials"); expect(classifyNeverAutoAllow("Grep", { pattern: "x", glob: "*env.*" }), "p1-1 *env.* cls").toBe("credentials");
  on("tool.call", () => ({ deny: "Permission denied" }));
  expect(classifyNeverAutoAllow("Bash", { command: "rm report.txt" }), "6a01f5ea:62 rm").toBe("deletes"); expect(suggestNarrowRule("Bash", { command: "rm report.txt" }), "6a01f5ea:62 rm rule").toBeNull();
  expect(classifyNeverAutoAllow("PowerShell", { command: "Remove-Item report.txt" }), "6a01f5ea:62 ps").toBe("deletes"); expect(suggestNarrowRule("PowerShell", { command: "Remove-Item report.txt" }), "6a01f5ea:62 ps rule").toBeNull();
  expect(suggestNarrowRule("Bash", { command: "git push --dry-run" }), "6a01f5ea:98").toBeNull(); expect(suggestNarrowRule("Edit", { file_path: ".claude/CLAUDE.md" }), "6a01f5ea:107").toBeNull();
  expect(formatDenialGuidance({ tool: "Bash", args: {} }), "6a01f5ea:131").toContain("exact blocked tool action and target"); expect(classifyNeverAutoAllow("Bash", { command: "/bin/rm src/auth/login.ts" }), "a7479ee5:173 cls").toBe("deletes");
  expect(classifyNeverAutoAllow("Bash", { command: 'sudo -u root "/bin/rm" src/auth/login.ts' }), "flash:37 wrap rm").toBe("deletes"); expect(classifyNeverAutoAllow("Bash", { command: 'bash -lc "/bin/rm -rf src"' }), "flash:37 q-c rm").toBe("deletes"); expect(classifyNeverAutoAllow("Bash", { command: "/usr/bin/sudo --user=root -- /bin/rm src/auth/login.ts" }), "flash:37 psudo").toBe("deletes"); expect(classifyNeverAutoAllow("Bash", { command: "npm.cmd publish" }), "flash:38 exe").toBe("deploys"); expect(suggestNarrowRule("Read", { file_path: "{src,.env}" }), "flash:100 brace rule").toBeNull(); expect(suggestNarrowRule("Edit", { file_path: "~alice/config" }), "flash:100 tilde rule").toBeNull();
  await ($.session as any).start({ source: "startup", cwd: "/repo" });
  const envLinkDeny = await call($, "Read", "r122", { file_path: "src/env-link.txt" }, "w-envlink"), gitEnvDeny = await call($, "Bash", "r224", { command: "git diff src/env-link.txt" }, "w-envlink");
  expect(envLinkDeny.deny ?? envLinkDeny.result, "06936aaf:122 no narrow rule on protected symlink").not.toContain("Read(src/env-link.txt)");
  expect(gitEnvDeny.deny ?? gitEnvDeny.result, "flash:224 no narrow rule on Bash git protected symlink").not.toContain("Bash(git diff src/env-link.txt)");
  await call($, "Read", "r176", { file_path: "/repo/docs/secret.txt" }, "w-grep"); for (let i = 0; i < 33; i += 1) await call($, "Edit", `ovf${i}`, { file_path: `f${i}.ts` }, "w-ovf");
  await call($, "Glob", "r216", { pattern: "docs/*.txt" }, "w-glob"); await call($, "Glob", "r103", { pattern: "docs/**/*.txt" }, "w-rglob");
  await call($, "Grep", "r32", { pattern: "x", path: "/" }, "w-root"); await call($, "Bash", "r190", { command: "cat /repo/docs/*.txt" }, "w-absglob"); await call($, "Bash", "r193", { command: "cat ../../etc/*.conf" }, "w-trav"); await call($, "Glob", "r185", { pattern: "{/etc,/var}/*.conf" }, "w-gbrace"); await call($, "Grep", "r185g", { pattern: "x", glob: "../../etc/*.conf" }, "w-grepovf"); await call($, "Bash", "r193v", { command: "cat $SECRET_FILE" }, "w-varovf"); await call($, "Glob", "r186e", { pattern: "!src/**" }, "w-extglob"); await call($, "Bash", "r193c", { command: 'bash -c "cat /repo/docs/secret.txt; true"' }, "w-wrapovf"); await call($, "Bash", "r97", { command: 'cat docs/sec"ret.txt"' }, "w-qsplit"); await call($, "Read", "r198", { file_path: "/repo/notes/statfail.txt" }, "w-unres"); const hs: any[] = []; register((n: string, a: any, b?: any) => { hs.push({ n, fn: typeof a === "function" ? a : b }); return { catch: () => {} }; }); const tc = hs.find((h) => h.n === "tool.check").fn; for (const badCwd of [{ deny: "nope", value: "/repo" }, { isError: true, value: "/repo" }, { error: "bad", value: "/repo" }]) expect((await tc({ session: { cwd: async () => badCwd }, fs: { stat: async (p: string) => ({ value: { kind: "dir", realPath: p } }) } }, { tool: "Edit", input: { file_path: "src/auth/login.ts" } }, async () => ({ decision: "allow" }))).decision, "p1-5 badCwd").toBe("ask");
  env.decision = "deny"; expect((await chk($, "Read", { file_path: "src/auth/login.ts" }, "w-chkdeny")).decision, "a7479ee5:208b deny").toBe("deny"); env.decision = "allow";
  type Row = { lbl: string; tool: string; inp: any; aid?: string; exp: "ask" | "deny" | "allow"; ceil?: any; cwd?: string; failCwd?: boolean; throwCheck?: boolean };
  const rows: Row[] = [
    { lbl: "937a1711:33 mv .git", tool: "Bash", inp: { command: "mv .git .git.bak" }, exp: "ask" }, { lbl: "937a1711:33 rm .git", tool: "Bash", inp: { command: "rm -rf .git" }, exp: "ask" },
    { lbl: "937a1711:35 nokind", tool: "Edit", inp: { file_path: "src/nokind.ts" }, exp: "ask" }, { lbl: "937a1711:35 sock", tool: "Read", inp: { file_path: "src/sock.ts" }, exp: "ask" },
    { lbl: "937a1711:35 rel", tool: "Edit", inp: { file_path: "src/rel.ts" }, exp: "ask" }, { lbl: "937a1711:159 git hook link", tool: "Edit", inp: { file_path: ".git/hooks/pre-push" }, exp: "ask" },
    { lbl: "937a1711:159 claude link", tool: "Write", inp: { file_path: ".claude/hooks/link.js" }, exp: "ask" }, { lbl: "937a1711:176 Grep cwd", tool: "Grep", inp: { pattern: "token" }, aid: "w-grep", exp: "ask" },
    { lbl: "937a1711:176 Grep docs", tool: "Grep", inp: { pattern: "token", path: "docs" }, aid: "w-grep", exp: "ask" }, { lbl: "937a1711:176 Grep src", tool: "Grep", inp: { pattern: "token", path: "src" }, aid: "w-grep", exp: "allow" },
    { lbl: "937a1711:184 npm publish", tool: "Bash", inp: { command: "npm publish" }, aid: "w-fresh", exp: "ask" }, { lbl: "937a1711:184 Read .env", tool: "Read", inp: { file_path: "/repo/.env" }, aid: "w-fresh", exp: "ask" },
    { lbl: "937a1711:191 ovf f0", tool: "Edit", inp: { file_path: "f0.ts" }, aid: "w-ovf", exp: "ask" }, { lbl: "937a1711:191 ovf other", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, aid: "w-ovf", exp: "ask" },
    { lbl: "937a1711:216 Glob match", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-glob", exp: "ask" }, { lbl: "937a1711:216 Glob miss", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-glob", exp: "allow" },
    { lbl: "a7479ee5:33 val null", tool: "Write", inp: { file_path: "src/val-null.ts" }, exp: "ask" }, { lbl: "a7479ee5:33 enoent ok", tool: "Write", inp: { file_path: "src/clean-new.ts" }, exp: "allow" },
    { lbl: "a7479ee5:103 ** child", tool: "Read", inp: { file_path: "docs/my report.md" }, aid: "w-rglob", exp: "ask" }, { lbl: "a7479ee5:162 env link R", tool: "Read", inp: { file_path: "src/env-link.txt" }, exp: "ask" },
    { lbl: "a7479ee5:162 env link E", tool: "Edit", inp: { file_path: "src/env-link.txt" }, exp: "ask" }, { lbl: "a7479ee5:162 env link W", tool: "Write", inp: { file_path: "src/env-link.txt" }, exp: "ask" },
    { lbl: "a7479ee5:173 /bin/rm", tool: "Bash", inp: { command: "/bin/rm src/auth/login.ts" }, exp: "ask" }, { lbl: "a7479ee5:177 Glob .claude", tool: "Glob", inp: { pattern: "*.json" }, cwd: "/repo/.claude", exp: "ask" },
    { lbl: "a7479ee5:177 Grep .git", tool: "Grep", inp: { pattern: "x" }, cwd: "/repo/.git", exp: "ask" }, { lbl: "a7479ee5:181 Grep denied root", tool: "Grep", inp: { pattern: "x" }, aid: "w-glob", exp: "ask" },
    { lbl: "a7479ee5:208a ceil ask", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, ceil: "ask", exp: "ask" }, { lbl: "a7479ee5:208a ceil deny", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, aid: "w-cdeny", ceil: "deny", exp: "deny" },
    { lbl: "a7479ee5:208b check-deny mem", tool: "Bash", inp: { command: "cat src/auth/login.ts" }, aid: "w-chkdeny", exp: "ask" }, { lbl: "06936aaf:32 root / deny", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-root", exp: "ask" },
    { lbl: "06936aaf:51 bash ws", tool: "Bash", inp: { command: "cat 'src/auth/login.ts '" }, exp: "ask" }, { lbl: "06936aaf:51 read ws", tool: "Read", inp: { file_path: "src/auth/login.ts " }, exp: "ask" },
    { lbl: "06936aaf:190 abs glob", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-absglob", exp: "ask" }, { lbl: "06936aaf:190 abs miss", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-absglob", exp: "allow" },
    { lbl: "06936aaf:207 arr ceil", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, aid: "w-arrc", ceil: ["allow"], exp: "deny" }, { lbl: "flash:166 env glob", tool: "Grep", inp: { pattern: "x", glob: "**/.env*" }, exp: "ask" },
    { lbl: "flash:166 brace glob", tool: "Glob", inp: { pattern: "{.claude,.git}/**" }, exp: "ask" }, { lbl: "flash:193 trav ovf", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-trav", exp: "ask" },
    { lbl: "flash:185 glob brace ovf", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-gbrace", exp: "ask" }, { lbl: "flash:168 glob ws", tool: "Glob", inp: { pattern: " docs/*.txt" }, exp: "ask" },
    { lbl: "flash:166 dot glob", tool: "Glob", inp: { pattern: "**/.claude*" }, exp: "ask" }, { lbl: "flash:166 set grep", tool: "Grep", inp: { pattern: "x", glob: "**/settings*.json" }, exp: "ask" },
    { lbl: "flash:166 hooks glob", tool: "Glob", inp: { pattern: "**/hooks*" }, exp: "ask" }, { lbl: "flash:54 brace read", tool: "Read", inp: { file_path: "{src,.env}" }, exp: "ask" },
    { lbl: "flash:185 grep ovf", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-grepovf", exp: "ask" }, { lbl: "flash:193 var ovf", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-varovf", exp: "ask" }, { lbl: "flash:166 pem glob", tool: "Glob", inp: { pattern: "**/*pem*" }, exp: "ask" }, { lbl: "flash:166 key grep", tool: "Grep", inp: { pattern: "x", glob: "*key*" }, exp: "ask" }, { lbl: "flash:186 extglob ovf", tool: "Read", inp: { file_path: "/repo/src/auth/login.ts" }, aid: "w-extglob", exp: "ask" }, { lbl: "flash:172 glob parent", tool: "Glob", inp: { pattern: "**/*", path: ".." }, exp: "ask" }, { lbl: "flash:193 wrap ovf", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-wrapovf", exp: "ask" },
    { lbl: "a7479ee5:204 failCwd", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, failCwd: true, exp: "ask" }, { lbl: "937a1711:208 next throws", tool: "Edit", inp: { file_path: "src/auth/login.ts" }, aid: "w-throw", exp: "deny", throwCheck: true }, { lbl: "p1-1 .envrc read", tool: "Read", inp: { file_path: ".envrc" }, exp: "ask" }, { lbl: "p1-1 *.env* glob", tool: "Glob", inp: { pattern: "*.env*" }, exp: "ask" }, { lbl: "p1-1 *env.* grep", tool: "Grep", inp: { pattern: "x", glob: "*env.*" }, exp: "ask" }, { lbl: "p1-2 sq bs", tool: "Bash", inp: { command: "cat 'docs\\report.txt'" }, exp: "ask" }, { lbl: "p1-3 qsplit", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-qsplit", exp: "ask" }, { lbl: "p1-4 glob up", tool: "Glob", inp: { pattern: "up/**/*.txt" }, exp: "ask" }, { lbl: "p1-6 unres", tool: "Read", inp: { file_path: "/repo/docs/secret.txt" }, aid: "w-unres", exp: "ask" },
  ];
  for (const r of rows) {
    env.cwd = r.cwd ?? "/repo"; env.failCwd = Boolean(r.failCwd); env.throwCheck = Boolean(r.throwCheck);
    expect((await chk($, r.tool, r.inp, r.aid, r.ceil)).decision, r.lbl).toBe(r.exp);
  }
});
