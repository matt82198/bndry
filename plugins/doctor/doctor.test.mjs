import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runDoctor } from "./cli/bndry-doctor.mjs";
import { CAPABILITIES, DOCTOR_HINT, register } from "./hooks/register.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli", "bndry-doctor.mjs");
const IS_WIN = process.platform === "win32";
const spawnCli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", windowsHide: true });

function writePyStub(binDir, name, exitCode, ver = "3.12") {
  // POSIX truncates exit 9009 to 49. Exercise the documented Store diagnostic
  // there, and keep the actual 9009 status path covered on Windows.
  const diagnostic = exitCode === 9009 ? "echo 'Microsoft Store' >&2\n" : "";
  const file = join(binDir, IS_WIN ? `${name}.cmd` : name);
  writeFileSync(file, IS_WIN ? `@echo off\r\n${exitCode === 0 ? `echo ${ver}\r\n` : ""}exit /b ${exitCode}\r\n` : `#!/usr/bin/env sh\n${diagnostic}${exitCode === 0 ? `echo ${ver}\n` : ""}exit ${exitCode}\n`, "utf8");
  if (!IS_WIN) chmodSync(file, 0o755);
}

async function withFixture({ py3Code = 0, store = null, bom = false } = {}, fn) {
  const root = mkdtempSync(join(tmpdir(), "bndry-doctor-"));
  const repoDir = join(root, "repo"), configDir = join(root, "claude-cfg"), binDir = join(root, "bin");
  const mapsCache = join(configDir, "plugins", "cache", "bndry", "maps", "0.1.0");
  mkdirSync(join(repoDir, ".git", "hooks"), { recursive: true }); mkdirSync(join(mapsCache, ".claude-plugin"), { recursive: true }); mkdirSync(binDir, { recursive: true });
  writeFileSync(join(mapsCache, ".claude-plugin", "plugin.json"), '{"name":"maps","version":"0.1.0"}\n');
  writeFileSync(join(configDir, "plugins", "installed_plugins.json"), (bom ? "\uFEFF" : "") + JSON.stringify({ version: 2, plugins: { "maps@bndry": [{ scope: "user", installPath: mapsCache, version: "0.1.0" }] } }));
  if (store !== null) {
    mkdirSync(join(configDir, "plugins", "store"), { recursive: true });
    writeFileSync(join(configDir, "plugins", "store", "hook-guidance.json"), (bom ? "\uFEFF" : "") + (typeof store === "string" ? store : JSON.stringify(store)));
  }
  if (py3Code !== null) writePyStub(binDir, "python3", py3Code);
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, Path: `${binDir}${delimiter}${process.env.Path ?? ""}` };
  const run = (extra = []) => spawnCli(["--repo", repoDir, "--claude-config-dir", configDir, ...extra], env);
  try { return await fn({ root, repoDir, configDir, binDir, env, run }); } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("@bndry.dev/doctor (slice 1a)", () => {
  it("exits 0 on a clean fixture and accepts UTF-8 BOM JSON", () => withFixture({ store: {}, bom: true }, ({ run }) => {
    const res = run(["--json"]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: true, exitCode: 0, findings: [] });
  }));
  it("exits 1 when an installed plugin cache directory is missing or empty", () => withFixture({}, ({ configDir, run }) => {
    const missing = join(configDir, "plugins", "cache", "bndry", "ghost", "0.1.0");
    writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "ghost@bndry": [{ installPath: missing }] } }));
    const r1 = run(["--json"]);
    assert.equal(r1.status, 1);
    assert.ok(JSON.parse(r1.stdout).findings.some((f) => f.code === "missing-plugin-cache" && f.plugin === "ghost@bndry"));
    mkdirSync(missing, { recursive: true });
    assert.equal(run(["--json"]).status, 1);
  }));
  it("exits 1 when secret-scanner lacks active git hooks and 0 once wired (incl. worktree)", () => withFixture({}, ({ root, repoDir, configDir, env, run }) => {
    const ssCache = join(configDir, "plugins", "cache", "bndry", "secret-scanner", "0.1.0");
    mkdirSync(ssCache, { recursive: true }); writeFileSync(join(ssCache, "package.json"), '{"name":"@bndry.dev/secret-scanner"}\n');
    writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "secret-scanner@bndry": [{ installPath: ssCache }] } }));
    const miss = run(["--json"]);
    assert.equal(miss.status, 1);
    assert.ok(JSON.parse(miss.stdout).findings.some((f) => f.code === "missing-secret-scanner-hooks" && f.missingHooks.includes("pre-commit")));
    writeFileSync(join(repoDir, ".git", "hooks", "pre-commit"), "#!/usr/bin/env sh\n# exec node bndry-secret-scanner.mjs pre-commit\n");
    writeFileSync(join(repoDir, ".git", "hooks", "pre-push"), "#!/usr/bin/env sh\nexec node bndry-secret-scanner.mjs pre-push\n");
    assert.equal(run().status, 1);
    writeFileSync(join(repoDir, ".git", "hooks", "pre-commit"), "#!/usr/bin/env sh\n# managed-by: @bndry.dev/secret-scanner\nexec node bndry-secret-scanner.mjs pre-commit \"$@\"\n");
    assert.equal(run().status, 0);
    const wtDir = join(root, "wt"), wtGit = join(repoDir, ".git", "worktrees", "wt");
    mkdirSync(wtDir, { recursive: true }); mkdirSync(wtGit, { recursive: true });
    writeFileSync(join(wtGit, "commondir"), "../..\n"); writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGit}\n`);
    assert.equal(spawnCli(["--repo", wtDir, "--claude-config-dir", configDir], env).status, 0);
  }));
  it("exits 1 on a Python Store stub and on Node < 20", () => withFixture({ py3Code: 9009 }, ({ repoDir, configDir, binDir, env, run }) => {
    const res = run(["--json"]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(JSON.parse(res.stdout).findings.some((f) => f.code === "python3-store-stub" && f.message.includes(IS_WIN ? "exit 9009" : "exit 49")));
    const low = runDoctor({ repoDir, claudeConfigDir: configDir, env: { ...env, PATH: binDir, Path: binDir }, nodeVersion: "18.19.0" });
    assert.equal(low.exitCode, 1); assert.ok(low.findings.some((f) => f.code === "node-version"));
  }));
  it("exits 1 on stale hook-guidance writer claims and 0 when only a live-PID claim exists", () => withFixture({ store: { "hook-guidance-wal-abc-writer-999999": 0 } }, ({ configDir, run }) => {
    const stale = run(["--json"]);
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    assert.ok(JSON.parse(stale.stdout).findings.some((f) => f.code === "stale-writer-claim" && f.key === "hook-guidance-wal-abc-writer-999999"));
    const uuidKey = `hook-guidance-wal-abc-writer-${String(process.pid).padStart(8, "0")}-abcd-4ef0-9123-456789abcdef`;
    writeFileSync(join(configDir, "plugins", "store", "hook-guidance.json"), JSON.stringify({ [uuidKey]: 0 })); assert.equal(run(["--json"]).status, 1);
    writeFileSync(join(configDir, "plugins", "store", "hook-guidance.json"), JSON.stringify({ "hook-guidance-wal-abc-writer-live": { pid: process.pid } })); assert.equal(run(["--json"]).status, 0);
  }));
  it("fails closed (exit 2) on malformed JSON or bad args and wires idempotent register.js hooks", () => withFixture({ store: "{bad json" }, async ({ root, repoDir, configDir, env, run }) => {
    const bad = run();
    assert.equal(bad.status, 2); assert.match(bad.stderr, /^FATAL:/);
    assert.equal(spawnCli(["--repo", join(root, "nope"), "--claude-config-dir", configDir], env).status, 2);
    assert.equal(spawnCli(["--repo", repoDir, "--repair-claim"], env).status, 2);
    assert.ok(Object.isFrozen(CAPABILITIES) && CAPABILITIES.includes("tool.describe"));
    const handlers = []; register((ev, f, fn) => handlers.push({ ev, f, fn }));
    const bash = handlers.find((h) => h.ev === "tool.describe" && h.f?.tool === "Bash"), base = { description: "Run shell" };
    const first = await bash.fn({}, { provider: { plugin: "engine", tier: "core" } }, async () => base);
    assert.ok(first.description.includes(DOCTOR_HINT) && DOCTOR_HINT.includes("bndry-doctor.mjs"));
    assert.equal((await bash.fn({}, { provider: { plugin: "engine", tier: "core" } }, async () => first)).description, first.description);
    assert.equal(await bash.fn({}, { provider: { plugin: "ext", tier: "user" } }, async () => base), base);
    const optOut = []; register((ev, f, fn) => optOut.push({ ev, f, fn }), { describeTools: false });
    assert.equal(optOut.length, 0);
  }));
});
