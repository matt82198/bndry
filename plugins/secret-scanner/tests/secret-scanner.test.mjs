import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/bndry-secret-scanner.mjs", import.meta.url));
const dummy = ["gh", "p_", "A1b2C3d4E5f6", "G7h8I9j0K1l2M3n4"].join("");

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "bndry-pretooluse-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const options = { cwd, env, encoding: "utf8", windowsHide: true, timeout: 30000 };
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args,
  ], options);
  const write = (name, value) => writeFileSync(join(cwd, name), value + "\n");
  function check(command, expected) {
    const input = JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } });
    const result = execFileSync(process.execPath, [launcher, "pretooluse"], { ...options, input });
    const out = result ? JSON.parse(result).hookSpecificOutput : {};
    assert.ok(!result.includes(dummy), "must mask the dummy value");
    assert.equal(out.permissionDecision, expected, command);
    if (expected === "deny") assert.match(out.permissionDecisionReason, /github_token/, command);
  }
  git("init", "-b", "main");
  write("a.txt", "clean");
  write("b.txt", "clean");
  write("two words.txt", "clean");
  git("add", ".");
  git("commit", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { git, write, check };
}

test("item 3: PreToolUse scans the selected worktree paths even with a clean staged change", (t) => {
  const { git, write, check } = fixture(t);
  write("a.txt", "changed");
  git("add", "a.txt");
  write("b.txt", dummy);
  check("git commit b.txt -m x", "deny");
  check('git commit -m "message --dry-run" -- b.txt', "deny");
  check('git commit -m "only staged files"', undefined);
  check("git commit -m clean -- a.txt", undefined);
  git("reset", "--quiet", "--", "a.txt");
  check("git commit -m clean a.txt", undefined);
  write("two words.txt", dummy);
  check('git commit -m x -- "two words.txt"', "deny");
});

test("item 3: PreToolUse scans every pushed source even when HEAD is up to date", (t) => {
  const { git, write, check } = fixture(t);
  git("switch", "-q", "-c", "feat/dirty");
  write("b.txt", dummy);
  git("commit", "-am", "introduce dummy");
  write("b.txt", "clean");
  git("commit", "-am", "remove dummy");
  git("switch", "-q", "main");
  check("git push origin feat/dirty", "deny");
  check("git push -u origin main +feat/dirty:refs/heads/review", "deny");
  check("git push --all origin", "deny");
  check("git push origin main", undefined);
  git("tag", "snapshot", "feat/dirty");
  git("branch", "-D", "feat/dirty");
  check("git push origin --mirror", "deny");
  check("git push origin --all", undefined);
});
