// Portable stateful permission control-plane plugin for Claude Code (zero deps, air-gapped, repo-generic).
export const CAPABILITIES = Object.freeze(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
export const NEVER_AUTO_ALLOW = Object.freeze(["deploys", "spend", "deletes", "external-messages", "credentials"]);
export const SHELL_PERMISSIONS_HINT = 'Permissions (allow / ask / deny; deny wins fail-closed; enforce hooks with onFailure: "block" and allowManagedHooksOnly): keep allow narrow and exact (e.g. Bash(npm test), Bash(git diff src/app.ts)) rather than broad wildcards (Bash(*), Bash(python *)) or wrappers (eval, sh -c, $()). Never auto-allow deploys, spend, deletes, external messages, credentials, or edits to .claude/settings*.json / hook gates — keep those on ask or deny. On any permission or hook denial, never work around it: state the blocked action, why it is needed, and ask the user for one-time approval or the narrowest rule.';
export const FILE_PERMISSIONS_HINT = 'File permissions: prefer exact validated file rules (e.g. Edit(src/auth/login.ts)) over broad wildcards; never read/write credentials (.env*, keys, tokens) or edit .claude/settings*.json, managed-settings.json, or .claude/hooks/** (enforce hooks with onFailure: "block" and allowManagedHooksOnly); on denial, ask the user instead of writing files through a shell.';
export const DELEGATION_PERMISSIONS_HINT = "Delegation permissions: subagents inherit fail-closed session boundaries — scope tasks to least-privilege paths/commands, never instruct a subagent to bypass a denial or auto-run never-auto-allow actions (deploys, spend, deletes, external messages, credentials), and surface blocked permission requests to the user with the narrowest rule candidate.";

const DESCRIBE_HINTS = { Bash: SHELL_PERMISSIONS_HINT, PowerShell: SHELL_PERMISSIONS_HINT, Edit: FILE_PERMISSIONS_HINT, Write: FILE_PERMISSIONS_HINT, Agent: DELEGATION_PERMISSIONS_HINT, Task: DELEGATION_PERMISSIONS_HINT };
const DEFERRED_TOOLS = new Set(["Agent", "Task"]), GUARDED_CALL_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Agent", "Task"];
const READ_ONLY_BINS = new Set(["cat", "head", "tail", "wc", "stat", "ls", "get-content", "test-path"]);
const SAFE_GIT_SUBS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]), SAFE_PKG_BINS = new Set(["npm", "pnpm", "yarn", "bun", "cargo", "go"]), SAFE_PKG_SUBS = new Set(["test", "check", "lint", "typecheck"]);
const UNSAFE_GIT_FLAG_RE = /^(?:-o|--output|--ext-diff|-c|--exec-path|--git-dir|--work-tree)(?:=|$)/i, UNSAFE_PYTEST_FLAG_RE = /^(?:-o|-c|-p|--override-ini|--basetemp|--rootdir|--confcutdir)(?:=|$)/i;
const MAX_DENIED_PATHS = 32;
const DENIAL_RESULT_RE = /\b(?:permission|denied|not allowed|disallowed|blocked by (?:hook|permission|policy)|pretooluse|approval required|auto-allow|sandbox)\b/i;
const CHAIN_OR_WRAP_RE = /[\r\n;&|`<>]|&&|\|\||\$\(|\beval\b|\b(?:sh|bash|zsh|pwsh|powershell)\s+-(?:c|command|enc|encodedcommand|file)\b/i;
const UNSAFE_PATH_RE = /^[\\/]|^[A-Za-z]:|~\/|\/Users\/|\/home\/|\.\./i;
const CONTROL_PLANE_RAW_RE = /(?:^|[\\/\s"'=])(?:\.claude(?:[\\/]+\.)*[\\/]+(?:settings[^\\/\s"']*\.json|settings\b|hooks(?:[\\/][^\s"']*)?)|managed-settings\.json)(?:$|[\\/\s"'])/i;
const PROTECTED_CANON_RE = /(?:^|\/)(?:\.claude\/(?:settings[^/]*|hooks(?:\/|$)|[*?[\]])|managed-settings[^/]*)$/i;
const PROTECTED_HOOKS_SUB_RE = /(?:^|\/)\.claude\/hooks\//i;
const CREDENTIAL_RE = /(?:^|[\\/\s"'])(?:\.env(?:\.|$|[\s"'])|\.(?:git|ssh|aws|gnupg)(?:[\\/]|$)|managed-settings\.json\b)|\.(?:pem|key)\b|\bid_rsa\b|\bcredentials?\b|\.claude(?:[\\/]+\.)*[\\/]+(?:settings[^\\/\s]*\.json|hooks\b)/i;
const DEPLOY_RE = /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+(?:install|upgrade)|npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/i;
const SPEND_RE = /--confirm-spend|\b(?:aws\s+ec2\s+run-instances|gcloud\s+[^\n]*\bcreate\b|stripe\s+charges)\b/i;
const DELETE_RE = /(?:^|[\s;|&(])(?:rm|unlink|rmdir|remove-item|del|erase|shred)\b|\bgit\s+(?:rm\b|push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\b[^\n]*-[^\n]*[fd]|branch\s+-D|stash\s+(?:drop|clear))\b|\bdrop\s+(?:table|database|schema)\b/i;
const EXTERNAL_MSG_RE = /\b(?:sendmail|gh\s+(?:pr\s+merge|issue\s+comment|pr\s+comment))\b|\bcurl\b[^\n]*(?:slack|discord|webhook|mail)/i;

const isWinPath = (p) => typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || /^\/[A-Za-z](?:\/|$)/.test(p));
const canonPathKey = (p, win) => (!p ? "" : win || /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p);
const isProtectedResolvedPath = (key) => Boolean(key && (PROTECTED_CANON_RE.test(key) || PROTECTED_HOOKS_SUB_RE.test(key)));
export function resolveCanonicalPath(raw, baseCwd = "") {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed) || trimmed.startsWith("~")) return "";
  const text = trimmed.replace(/\\/g, "/");
  if (/^[A-Za-z]:(?![/])/.test(text) || /^\/\/(?![A-Za-z0-9._-]+\/[A-Za-z0-9._$-]+)/.test(text)) return "";
  let joined = text;
  if (!(/^[A-Za-z]:\//.test(text) || text.startsWith("/"))) {
    const base = typeof baseCwd === "string" ? baseCwd.trim().replace(/\\/g, "/") : "";
    if (base) { if (!(/^[A-Za-z]:\//.test(base) || base.startsWith("/"))) return ""; joined = base.replace(/\/+$/, "") + "/" + text; }
  }
  const root = joined.match(/^([A-Za-z]:\/|\/)/)?.[1] ?? "", out = [];
  for (const part of (root ? joined.slice(root.length) : joined).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!out.length) return ""; out.pop(); } else out.push(part);
  }
  return !root && !out.length ? "" : root + out.join("/");
}
function normalizeSafeRuleRelPath(raw) {
  if (typeof raw !== "string") return "";
  const norm = raw.trim().replace(/\\/g, "/");
  if (!norm || /[\0\r\n\s?*[\]"']/.test(norm) || UNSAFE_PATH_RE.test(norm) || norm.split("/").some((p) => !p || p === "." || p === "..")) return "";
  return isProtectedResolvedPath(norm.toLowerCase()) ? "" : norm;
}
function isProvablyReadOnlyShell(cmd) {
  if (typeof cmd !== "string" || !cmd.trim() || /[\0\r\n$&;|<>`]/.test(cmd) || !/^([^'"]|'[^']*'|"([^"\\]|\\.)*")*$/.test(cmd)) return false;
  const first = cmd.trim().match(/^(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s'"]+))(?:\s|$)/);
  const rawBin = first?.[1] ?? first?.[2]?.replace(/\\(["\\])/g, "$1") ?? first?.[3] ?? "";
  return READ_ONLY_BINS.has(rawBin.replace(/\\/g, "/").split("/").pop().toLowerCase());
}

function extractShellPathKeys(cmd, baseCwd) {
  const keys = new Set(), winBase = isWinPath(baseCwd);
  let activeCwd = baseCwd, seg = [];
  const addCand = (raw) => {
    const cleaned = String(raw ?? "").trim().replace(/^[<>]+/, "");
    if (!cleaned || cleaned.startsWith("-")) return;
    const resolved = resolveCanonicalPath(cleaned, activeCwd);
    if (resolved) keys.add(canonPathKey(resolved, winBase || isWinPath(cleaned)));
  };
  const flush = () => {
    if (!seg.length) return;
    if ((seg[0] === "cd" || /^set-location$/i.test(seg[0])) && seg[1] && seg[1] !== "-") { activeCwd = resolveCanonicalPath(seg[1], activeCwd) || activeCwd; seg = []; return; }
    for (const tok of seg) {
      addCand(tok);
      const eq = tok.indexOf("=");
      if (eq > 0 && eq < tok.length - 1) addCand(tok.slice(eq + 1));
      for (const m of tok.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"/g)) addCand(m[1] ?? m[2]);
    }
    seg = [];
  };
  for (const m of cmd.matchAll(/&&|\|\||[;|\r\n]|'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s;&|<>()\r\n'"]+)/g)) {
    if (m[1] !== undefined) seg.push(m[1]); else if (m[2] !== undefined) seg.push(m[2].replace(/\\(["\\])/g, "$1")); else if (m[3] !== undefined) seg.push(m[3]); else flush();
  }
  flush();
  return keys;
}

export function classifyNeverAutoAllowAll(tool, args) {
  const rawPath = typeof (args?.file_path ?? args?.path) === "string" ? String(args.file_path ?? args.path) : "";
  const normPath = rawPath ? resolveCanonicalPath(rawPath, "") || rawPath : "";
  const target = [args?.command, rawPath, normPath].filter((v) => typeof v === "string" && v).join(" ");
  if (!target) return [];
  const cats = [];
  if (DEPLOY_RE.test(target)) cats.push("deploys");
  if (SPEND_RE.test(target)) cats.push("spend");
  if (DELETE_RE.test(target)) cats.push("deletes");
  if (EXTERNAL_MSG_RE.test(target)) cats.push("external-messages");
  if (CREDENTIAL_RE.test(target) || isProtectedResolvedPath(normPath.toLowerCase())) cats.push("credentials");
  return cats;
}

export const classifyNeverAutoAllow = (tool, args) => classifyNeverAutoAllowAll(tool, args)[0] ?? "";
export function suggestNarrowRule(tool, args) {
  if (classifyNeverAutoAllowAll(tool, args).length) return null;
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof args?.command === "string" ? args.command.trim() : "";
    if (!cmd || CHAIN_OR_WRAP_RE.test(cmd) || /[$*?[\]]/.test(cmd)) return null;
    const tokens = cmd.split(/\s+/);
    if (!tokens.length || tokens.some((t) => UNSAFE_PATH_RE.test(t) || !/^[A-Za-z0-9._/-]+$/.test(t))) return null;
    const [bin, sub, third] = tokens, lowerBin = bin.toLowerCase(), exact = `${tool}(${tokens.join(" ")})`;
    if (lowerBin === "git") return sub && SAFE_GIT_SUBS.has(sub) && !tokens.slice(2).some((t) => UNSAFE_GIT_FLAG_RE.test(t)) ? exact : null;
    if (lowerBin === "pytest") return !tokens.slice(1).some((t) => UNSAFE_PYTEST_FLAG_RE.test(t)) ? exact : null;
    if ((lowerBin === "python" || lowerBin === "python3") && sub === "-m" && (third === "unittest" || third === "pytest")) return exact;
    if (lowerBin === "node" && sub === "--test") return exact;
    return SAFE_PKG_BINS.has(lowerBin) && sub && SAFE_PKG_SUBS.has(sub) && tokens.length === 2 ? exact : null;
  }
  if (tool === "Edit" || tool === "Write" || tool === "Read") { const norm = normalizeSafeRuleRelPath(args?.file_path ?? args?.path); return norm ? `${tool}(${norm})` : null; }
  return null;
}

export const isPermissionDenial = (answered) => Boolean(answered && typeof answered === "object" && (answered.deny !== undefined || (answered.isError && typeof answered.result === "string" && DENIAL_RESULT_RE.test(answered.result))));
export function formatDenialGuidance(event) {
  const tool = typeof event?.tool === "string" ? event.tool : "", args = event?.args && typeof event.args === "object" ? event.args : {};
  const lead = "Permission guidance: do NOT work around this denial (no wrapper scripts, alternate tools, --no-verify, or editing .claude/settings*.json).";
  const rawTarget = args.command ?? args.file_path ?? args.path ?? args.prompt ?? args.description;
  if (typeof rawTarget !== "string" || !rawTarget.trim()) return `${lead} State the exact blocked tool action and target, and ask the user for explicit one-time confirmation before requesting any permission change.`;
  const blocked = classifyNeverAutoAllowAll(tool, args);
  if (blocked.length) return `${lead} This action falls under never-auto-allow (${blocked.join(", ")}); keep it out of allow rules and ask the user for explicit one-time confirmation stating the exact target and reason.`;
  const narrow = suggestNarrowRule(tool, args);
  if (narrow) return `${lead} Ask the user in plain text with the blocked action, why it is needed, and request one-time approval or narrow allow rule \`${narrow}\` (avoid broad wildcards).`;
  if ((tool === "Bash" || tool === "PowerShell") && CHAIN_OR_WRAP_RE.test(String(args.command || ""))) return `${lead} Split chained/wrapped commands into a single direct command and ask the user for explicit one-time approval.`;
  return `${lead} Ask the user in plain text for explicit one-time approval of that exact action and target rather than adding a broad persistent rule.`;
}

export function checkControlPlaneBlock(event, scope, cwd = "") {
  const tool = typeof event?.tool === "string" ? event.tool : "", args = event?.args && typeof event.args === "object" ? event.args : null;
  if (tool === "Edit" || tool === "Write") {
    if (!args || (args.file_path !== undefined && args.path !== undefined && args.file_path !== args.path)) return 'Control-plane block: missing or conflicting file target; fail-closed under allowManagedHooksOnly.';
    const rawPath = args.file_path ?? args.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return 'Control-plane block: missing or non-string target path for file mutation; fail-closed under allowManagedHooksOnly.';
    const resolved = resolveCanonicalPath(rawPath, cwd);
    if (!resolved || resolved === "/" || /^[A-Za-z]:\/$/.test(resolved) || /[*?[\]]/.test(resolved)) return 'Control-plane block: target path cannot be resolved safely; fail-closed under allowManagedHooksOnly.';
    return isProtectedResolvedPath(canonPathKey(resolved, isWinPath(cwd) || isWinPath(rawPath))) ? 'Control-plane block: editing settings or hook gates is fail-closed; lock policy hooks with onFailure: "block" and allowManagedHooksOnly, and ask the user to apply policy changes.' : null;
  }
  if (tool === "Bash" || tool === "PowerShell") {
    if (!args || typeof args.command !== "string" || !args.command.trim() || args.command.includes("\0")) return 'Control-plane block: missing or invalid shell command; fail-closed under allowManagedHooksOnly.';
    const cmd = args.command, normCmd = cmd.replace(/\\/g, "/"), readOnly = isProvablyReadOnlyShell(cmd), pathKeys = extractShellPathKeys(cmd, cwd);
    if (!readOnly && (CONTROL_PLANE_RAW_RE.test(normCmd) || /\b(?:allowManagedHooksOnly|onFailure)\b/i.test(cmd) || [...pathKeys].some(isProtectedResolvedPath))) return 'Control-plane block: non-read-only shell operation on settings or hook gates is fail-closed; lock policy hooks with onFailure: "block" and allowManagedHooksOnly, and ask the user to apply policy changes.';
    if (scope?.deniedPaths?.size) {
      for (const key of pathKeys) {
        if (scope.deniedPaths.has(key) && (!readOnly || scope.deniedPaths.get(key) === true)) return "Stateful anti-workaround block: shell access to a recently denied path is blocked. Ask the user for explicit approval or the narrowest rule instead of bypassing via shell.";
        if (!readOnly && /[*?[\]]/.test(key)) { const pfx = key.replace(/[*?[\]].*$/, ""); if (pfx.endsWith("/") && [...scope.deniedPaths.keys()].some((d) => d.startsWith(pfx))) return "Stateful anti-workaround block: wildcard shell operation covering a recently denied path is blocked. Ask the user for explicit approval."; }
      }
    }
    if (scope?.deniedCategories?.size && CHAIN_OR_WRAP_RE.test(cmd)) {
      const overlapped = classifyNeverAutoAllowAll(tool, args).filter((c) => scope.deniedCategories.has(c));
      if (overlapped.length) return `Stateful anti-workaround block: wrapped retry of recently denied never-auto-allow category (${overlapped.join(", ")}) is blocked. Ask the user for explicit one-time confirmation.`;
    }
  }
  return null;
}

async function safeCwd($) { try { const r = await $.session.cwd(); return (typeof r === "string" ? r : typeof r?.value === "string" ? r.value : "").trim(); } catch { return ""; } }
export function register(on) {
  const memoryByScope = new Map();
  let sessionCwd = "";
  const scopeFor = (agentId) => {
    const key = typeof agentId === "string" && agentId ? `agent:${agentId}` : "main";
    let scope = memoryByScope.get(key);
    if (!scope) { scope = { deniedPaths: new Map(), deniedCategories: new Set() }; memoryByScope.set(key, scope); }
    return scope;
  };
  for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") return base;
      const description = base.description.includes(hint) ? base.description : `${base.description}\n\n${hint}`;
      return DEFERRED_TOOLS.has(tool) ? { ...base, description, isDeferred: true } : description === base.description ? base : { ...base, description };
    });
  }
  on("session.start", async ($, event, next) => {
    memoryByScope.clear();
    sessionCwd = typeof event?.cwd === "string" ? event.cwd.trim() : "";
    const started = await next(event);
    if (!sessionCwd && typeof started?.cwd === "string") sessionCwd = started.cwd.trim();
    return started;
  });
  on("agent.spawn", async ($, event, next) => { const s = await next(event); if (typeof s?.agentId === "string" && s.agentId) memoryByScope.delete(`agent:${s.agentId}`); return s; });
  on("tool.call", { tool: GUARDED_CALL_TOOLS }, async ($, event, next) => {
    const scope = scopeFor(event?.agentId), cwd = (await safeCwd($)) || (typeof event?.cwd === "string" ? event.cwd.trim() : "") || sessionCwd;
    try { const blockReason = checkControlPlaneBlock(event, scope, cwd); if (blockReason) return { deny: blockReason }; }
    catch { return { deny: 'Control-plane block: validation failed; fail-closed under onFailure: "block" and allowManagedHooksOnly.' }; }
    const answered = await next(event);
    try {
      if (!isPermissionDenial(answered)) return answered;
      const rawPath = event?.args?.file_path ?? event?.args?.path, resolved = resolveCanonicalPath(rawPath, cwd);
      if (resolved) {
        const key = canonPathKey(resolved, isWinPath(cwd) || isWinPath(rawPath)), blockRead = scope.deniedPaths.get(key) === true || event?.tool === "Read";
        if (scope.deniedPaths.has(key)) scope.deniedPaths.delete(key);
        else if (scope.deniedPaths.size >= MAX_DENIED_PATHS) scope.deniedPaths.delete(scope.deniedPaths.keys().next().value);
        scope.deniedPaths.set(key, blockRead);
      }
      for (const cat of classifyNeverAutoAllowAll(event?.tool, event?.args)) scope.deniedCategories.add(cat);
      const guidance = formatDenialGuidance(event);
      if (typeof answered.deny === "string") return answered.deny.includes("Permission guidance:") ? answered : { ...answered, deny: `${answered.deny}\n\n${guidance}` };
      if (typeof answered.result === "string") return answered.result.includes("Permission guidance:") ? answered : { ...answered, result: `${answered.result}\n\n${guidance}` };
      return answered;
    } catch { return answered; }
  });
}
