// Portable stateful permission control-plane plugin for Claude Code (zero deps, air-gapped, repo-generic).
export const CAPABILITIES = Object.freeze(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
export const NEVER_AUTO_ALLOW = Object.freeze(["deploys", "spend", "deletes", "external-messages", "credentials"]);
export const SHELL_PERMISSIONS_HINT = 'Permissions (allow / ask / deny; deny wins fail-closed; enforce hooks with onFailure: "block" and allowManagedHooksOnly): keep allow narrow and exact (e.g. Bash(npm test), Bash(git diff src/app.ts)) rather than broad wildcards (Bash(*), Bash(python *)), interpreters, or test runners with arguments. Never auto-allow deploys, spend, deletes, external messages, credentials, or access to .claude/settings*.json / hook gates — keep those on ask or deny. On any permission or hook denial, never work around it: state the blocked action, why it is needed, and ask the user for one-time approval or the narrowest rule.';
export const FILE_PERMISSIONS_HINT = 'File permissions: prefer exact validated file rules (e.g. Edit(src/auth/login.ts)) over broad wildcards; never read/write credentials (.env*, keys, tokens) or edit .claude/**, managed-settings.json, or .git/hooks/** (enforce hooks with onFailure: "block" and allowManagedHooksOnly); on denial, ask the user instead of working around it.';
export const DELEGATION_PERMISSIONS_HINT = "Delegation permissions: subagents inherit fail-closed session boundaries — scope tasks to least-privilege paths/commands, never instruct a subagent to bypass a denial or auto-run never-auto-allow actions (deploys, spend, deletes, external messages, credentials), and surface blocked permission requests to the user with the narrowest rule candidate.";

const DESCRIBE_HINTS = { Bash: SHELL_PERMISSIONS_HINT, PowerShell: SHELL_PERMISSIONS_HINT, Edit: FILE_PERMISSIONS_HINT, Write: FILE_PERMISSIONS_HINT, Agent: DELEGATION_PERMISSIONS_HINT, Task: DELEGATION_PERMISSIONS_HINT };
const DEFERRED_TOOLS = new Set(["Agent", "Task"]), READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep"]);
const GUARDED_CHECK_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Glob", "Grep"];
const GUARDED_CALL_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Glob", "Grep", "Agent", "Task"];
const INTERPRETER_BINS = new Set(["python", "python3", "py", "node", "deno", "bun", "npx", "pnpx", "tsx", "ts-node", "ruby", "perl", "php", "lua", "sh", "bash", "zsh", "fish", "cmd", "pwsh", "powershell"]), TEST_RUNNER_BINS = new Set(["pytest", "py.test", "jest", "vitest", "mocha", "ava", "tox", "nox"]);
const SAFE_GIT_SUBS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]), SAFE_PKG_BINS = new Set(["npm", "pnpm", "yarn", "cargo", "go"]), SAFE_PKG_SUBS = new Set(["test", "check", "lint", "typecheck"]), SHELL_WRAPPERS = new Set(["sudo", "env", "command", "nohup", "time"]), MAX_DENIED_PATHS = 32;
const DENIAL_RESULT_RE = /\b(?:permission|denied|not allowed|disallowed|blocked by (?:hook|permission|policy)|pretooluse|approval required|auto-allow|sandbox)\b/i;
const CHAIN_OR_WRAP_RE = /[\r\n;&|`<>]|&&|\|\||\$\(|\beval\b|\b(?:sh|bash|zsh|pwsh|powershell)\s+-(?:c|command|enc|encodedcommand|file)\b/i;
const UNSAFE_PATH_RE = /^[\\/]|^[A-Za-z]:|~\/|\/Users\/|\/home\/|\.\./i, SHELL_META_RE = /[\0\r\n*?[\];&|<>()$`{}]/;
const PROTECTED_COMPONENT_RE = /(?:^|[\\/\s"'=:])(?:\.claude|(?:managed-)?settings(?:\.[A-Za-z0-9_-]+)*|hooks)(?:$|[\\/\s"'=:/\\])/i;
const PROTECTED_TARGET_RE = /(?:^|\/)(?:\.claude(?:\/|$)|\.git\/hooks(?:\/|$)|(?:managed-)?settings(?:\.[^/]*)?$)/i;
const CREDENTIAL_RE = /(?:^|[\\/\s"'])(?:\.env(?:\.|$|[\s"'])|\.(?:git|ssh|aws|gnupg)(?:[\\/]|$)|managed-settings\.json\b)|\.(?:pem|key)\b|\bid_rsa\b|\bcredentials?\b|\.claude(?:[\\/]+\.)*[\\/]+(?:settings[^\\/\s]*\.json|hooks\b)/i;
const DEPLOY_RE = /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+(?:install|upgrade)|npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/i;
const SPEND_RE = /--confirm-spend|\b(?:aws\s+ec2\s+run-instances|gcloud\s+[^\n]*\bcreate\b|stripe\s+charges)\b/i;
const DELETE_RE = /(?:^|[\s;|&(])(?:rm|unlink|rmdir|remove-item|del|erase|shred)\b|\bgit\s+(?:rm\b|push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\b[^\n]*-[^\n]*[fd]|branch\s+-D|stash\s+(?:drop|clear))\b|\bdrop\s+(?:table|database|schema)\b/i;
const EXTERNAL_MSG_RE = /\b(?:sendmail|gh\s+(?:pr\s+merge|issue\s+comment|pr\s+comment))\b|\bcurl\b[^\n]*(?:slack|discord|webhook|mail)/i;

const isAbsPath = (p) => /^([A-Za-z]:\/|\/)/.test(p), canonKey = (p) => (!p ? "" : /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p), escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const trimPath = (p) => { const s = String(p ?? "").trim().replace(/\\/g, "/"); return /^([A-Za-z]:\/|\/)$/.test(s) ? s : s.replace(/\/+$/, ""); };
const joinPath = (base, ...parts) => parts.reduce((acc, part) => (acc.endsWith("/") ? acc + part : `${acc}/${part}`), base);
const parentOf = (p) => { const m = p.match(/^([A-Za-z]:\/|\/)(.*)$/); if (!m || !m[2]) return ""; const i = m[2].lastIndexOf("/"); return i < 0 ? m[1] : m[1] + m[2].slice(0, i); };
const basenameOf = (raw) => { const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, ""); if (!s || s === "/" || /^[A-Za-z]:$/.test(s)) return ""; const b = s.slice(s.lastIndexOf("/") + 1); return !b || b === "." || b === ".." || /[*?[\]]/.test(b) ? "" : b.toLowerCase(); };
const getEventArgs = (e) => (e?.args && typeof e.args === "object" ? e.args : e?.input && typeof e.input === "object" ? e.input : e && typeof e === "object" ? e : null);
const textMentionsBase = (text, base) => Boolean(base && new RegExp(`(?:^|[\\\\/\\s"'=:,])${escapeRe(base)}(?:$|[\\\\/\\s"'=:,])`, "i").test(text));
const matchesDenied = (active, key, base, rawText) => active.some((d) => (d.pathKey && key && (key === d.pathKey || d.pathKey.startsWith(key + "/"))) || (d.base && (base === d.base || textMentionsBase(rawText, d.base))));
const isProtectedOrAncestor = (realPath, realCwd) => { const low = trimPath(realPath).toLowerCase(), cwdLow = trimPath(realCwd).toLowerCase(), protClaude = (cwdLow === "/" ? "" : cwdLow) + "/.claude"; return !low || low === "/" || /^[a-z]:\/$/.test(low) || PROTECTED_TARGET_RE.test(low) || low === protClaude || protClaude.startsWith(low + "/"); };
const statReal = async ($, p) => { try { const raw = await $.fs.stat(p, { resolve: true }), stat = raw && typeof raw === "object" && "value" in raw ? raw.value : raw; return stat == null ? { ok: false, enoent: true } : { ok: true, stat }; } catch (err) { return { ok: false, enoent: /ENOENT/i.test(String(err?.message ?? err ?? "")) }; } };
const validReal = (st, dirOnly = false) => Boolean(st.ok && (!dirOnly ? st.stat?.kind !== "other" : st.stat?.kind === "dir" || st.stat?.kind === "directory") && typeof st.stat?.realPath === "string" && st.stat.realPath.trim());

async function resolveRealDir($, rawCwd) {
  const text = typeof rawCwd === "string" ? trimPath(rawCwd) : "";
  if (!text || /[\0\r\n*?[\]]/.test(text) || text.startsWith("~") || /^[A-Za-z]:(?![/])/.test(text) || /^\/\//.test(text) || !isAbsPath(text)) return "";
  const st = await statReal($, text); if (!validReal(st, true)) return "";
  const real = trimPath(st.stat.realPath); return isAbsPath(real) ? real : "";
}
export async function resolveRealPath($, rawPath, realCwd = "") {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "", text = trimmed.replace(/\\/g, "/");
  if (!trimmed || /[\0\r\n*?[\]]/.test(trimmed) || trimmed.startsWith("~") || /^[A-Za-z]:(?![/])/.test(text) || /^\/\//.test(text)) return "";
  const abs = isAbsPath(text); if (!abs && !realCwd) return "";
  let cur = realCwd, segs = text.split("/");
  if (abs) { const root = text.match(/^([A-Za-z]:\/|\/)/)[1], rSt = await statReal($, root); if (!validReal(rSt)) return ""; cur = trimPath(rSt.stat.realPath); segs = text.slice(root.length).split("/"); }
  const missing = [];
  for (const seg of segs) {
    if (!seg || seg === ".") continue;
    if (missing.length) { if (seg === "..") return ""; missing.push(seg); continue; }
    if (seg === "..") { cur = parentOf(cur); if (!cur) return ""; continue; }
    const st = await statReal($, joinPath(cur, seg));
    if (st.ok) { if (!validReal(st)) return ""; cur = trimPath(st.stat.realPath); } else if (st.enoent) missing.push(seg); else return "";
  }
  return missing.length ? joinPath(cur, ...missing) : cur;
}
function tokenizeUnambiguous(tool, cmd) {
  if (typeof cmd !== "string" || !cmd.trim() || SHELL_META_RE.test(cmd)) return null;
  const tokens = [];
  for (let i = 0; i < cmd.length;) {
    while (i < cmd.length && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
    if (i >= cmd.length) break;
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
      const end = cmd.indexOf(ch, i + 1), val = end < 0 ? "" : cmd.slice(i + 1, end);
      if (end < 0 || (end + 1 < cmd.length && cmd[end + 1] !== " " && cmd[end + 1] !== "\t") || (ch === '"' && val.includes("\\"))) return null;
      tokens.push(val); i = end + 1;
    } else {
      let end = i; while (end < cmd.length && cmd[end] !== " " && cmd[end] !== "\t") end += 1;
      const tok = cmd.slice(i, end);
      if (tok.startsWith("~") || tok.includes("'") || tok.includes('"') || (tool !== "PowerShell" && tok.includes("\\")) || tok.startsWith("\\\\") || !/^[A-Za-z0-9._/=@:+\\-]+$/.test(tok)) return null;
      tokens.push(tok); i = end;
    }
  }
  return tokens.length ? tokens : null;
}
function extractDenialTargets(tool, args) {
  const out = [];
  for (const k of ["file_path", "path", "pattern"]) if (typeof args?.[k] === "string" && args[k].trim()) out.push(args[k].trim());
  const cmd = typeof args?.command === "string" ? args.command : ""; if (!cmd.trim()) return out;
  let seg = [];
  const flush = () => {
    while (seg.length && (SHELL_WRAPPERS.has(seg[0].toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[0]))) seg.shift();
    for (let idx = 0; idx < seg.length; idx += 1) {
      const tok = seg[idx].trim().replace(/^[<>]+/, ""), eq = tok.indexOf("=");
      if (!tok || (idx === 0 && seg.length > 1 && !/[\\/]/.test(tok))) continue;
      if (tok.startsWith("-")) { if (eq > 0 && eq < tok.length - 1) out.push(tok.slice(eq + 1)); continue; }
      out.push(tok); if (eq > 0 && eq < tok.length - 1) out.push(tok.slice(eq + 1));
    }
    seg = [];
  };
  for (const m of cmd.matchAll(/&&|\|\||[;|\r\n]|'([^']*)'|"((?:\\.|[^"\\])*)"|((?:\\.|[^\s;&|<>()\r\n'"])+)/g)) {
    if (m[1] !== undefined) seg.push(m[1]); else if (m[2] !== undefined) seg.push(m[2].replace(/\\(["\\])/g, "$1")); else if (m[3] !== undefined) seg.push(tool === "PowerShell" ? m[3] : m[3].replace(/\\(.)/g, "$1")); else flush();
  }
  flush(); return out;
}
function globCouldMatch(rawPat, realCwd, entry) {
  const pat = String(rawPat ?? "").trim().replace(/\\/g, "/"); if (!pat || pat.includes("[") || pat.includes("..")) return true;
  const toRe = (s) => new RegExp("^" + s.split("**").map((p) => escapeRe(p).replace(/\\\*/g, "[^/]*").replace(/\\\?/g, "[^/]")).join(".*") + "$", "i");
  const re = toRe(pat), cwdLow = trimPath(realCwd).toLowerCase(), pk = entry.pathKey.toLowerCase(), rel = cwdLow && pk.startsWith(cwdLow + "/") ? pk.slice(cwdLow.length + 1) : "";
  return Boolean((entry.base && (re.test(entry.base) || (pat.includes("/") && toRe(pat.slice(pat.lastIndexOf("/") + 1)).test(entry.base)))) || (pk && re.test(pk)) || (rel && re.test(rel)));
}
const normalizeSafeRuleRelPath = (raw) => { const norm = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : ""; return !norm || /[\0\r\n\s?*[\]"']/.test(norm) || UNSAFE_PATH_RE.test(norm) || norm.split("/").some((p) => !p || p === "." || p === "..") || PROTECTED_TARGET_RE.test(norm.toLowerCase()) || PROTECTED_COMPONENT_RE.test(norm) ? "" : norm; };

export function classifyNeverAutoAllowAll(tool, args) {
  const rawPath = typeof (args?.file_path ?? args?.path) === "string" ? String(args.file_path ?? args.path) : "", target = [args?.command, rawPath].filter((v) => typeof v === "string" && v).join(" ");
  if (!target) return [];
  const cats = [];
  if (DEPLOY_RE.test(target)) cats.push("deploys");
  if (SPEND_RE.test(target)) cats.push("spend");
  if (DELETE_RE.test(target)) cats.push("deletes");
  if (EXTERNAL_MSG_RE.test(target)) cats.push("external-messages");
  if (CREDENTIAL_RE.test(target) || PROTECTED_TARGET_RE.test(rawPath.replace(/\\/g, "/").toLowerCase())) cats.push("credentials");
  return cats;
}
export const classifyNeverAutoAllow = (tool, args) => classifyNeverAutoAllowAll(tool, args)[0] ?? "";
export function suggestNarrowRule(tool, args) {
  if (classifyNeverAutoAllowAll(tool, args).length) return null;
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof args?.command === "string" ? args.command.trim() : "";
    if (!cmd || CHAIN_OR_WRAP_RE.test(cmd) || /[$*?[\]\\`]/.test(cmd) || PROTECTED_COMPONENT_RE.test(cmd)) return null;
    const tokens = cmd.split(/\s+/); if (!tokens.length || tokens.some((t) => UNSAFE_PATH_RE.test(t) || !/^[A-Za-z0-9._/-]+$/.test(t))) return null;
    const [bin, sub] = tokens, lowerBin = bin.toLowerCase(), exact = `${tool}(${tokens.join(" ")})`;
    if (INTERPRETER_BINS.has(lowerBin)) return null;
    if (TEST_RUNNER_BINS.has(lowerBin)) return tokens.length === 1 ? exact : null;
    if (lowerBin === "git") return sub && SAFE_GIT_SUBS.has(sub) && !tokens.slice(2).some((t) => t.startsWith("-")) ? exact : null;
    return SAFE_PKG_BINS.has(lowerBin) && sub && SAFE_PKG_SUBS.has(sub) && tokens.length === 2 ? exact : null;
  }
  if (tool === "Edit" || tool === "Write" || tool === "Read") {
    if (args?.file_path !== undefined && args?.path !== undefined && args.file_path !== args.path) return null;
    const norm = normalizeSafeRuleRelPath(args?.file_path ?? args?.path); return norm ? `${tool}(${norm})` : null;
  }
  return null;
}

export const isPermissionDenial = (answered) => Boolean(answered && typeof answered === "object" && (answered.deny !== undefined || (answered.isError && typeof answered.result === "string" && DENIAL_RESULT_RE.test(answered.result))));
export function formatDenialGuidance(event) {
  const tool = typeof event?.tool === "string" ? event.tool : "", args = getEventArgs(event) ?? {};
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

export async function evaluateAskGuard($, tool, args, scope, rawCwd = "") {
  const askControl = 'Approval required: target is protected, unresolved, ambiguous, or missing absolute cwd; fail-closed under onFailure: "block" and allowManagedHooksOnly.';
  const askDenied = "Approval required: tool call overlaps a previously denied path, basename, glob, or never-auto-allow category.";
  const isRead = READ_ONLY_TOOLS.has(tool), active = scope?.denied?.size ? [...scope.denied.values()].filter((d) => !isRead || d.blockRead) : [];
  if (tool === "Edit" || tool === "Write") {
    if (!args || (args.file_path !== undefined && args.path !== undefined && args.file_path !== args.path)) return askControl;
    const rawTarget = args.file_path ?? args.path, realCwd = typeof rawTarget === "string" && rawTarget.trim() ? await resolveRealDir($, rawCwd) : "", realTarget = realCwd ? await resolveRealPath($, rawTarget, realCwd) : "";
    if (!realCwd || !realTarget || isProtectedOrAncestor(realTarget, realCwd)) return askControl;
    if (matchesDenied(active, canonKey(realTarget), basenameOf(realTarget), rawTarget)) return askDenied;
  } else if (tool === "Bash" || tool === "PowerShell") {
    if (!args || typeof args.command !== "string" || !args.command.trim()) return askControl;
    const cmd = args.command, realCwd = await resolveRealDir($, rawCwd), tokens = tokenizeUnambiguous(tool, cmd);
    if (!realCwd || !tokens || PROTECTED_COMPONENT_RE.test(cmd) || /\b(?:allowManagedHooksOnly|onFailure)\b/i.test(cmd)) return askControl;
    for (const tok of tokens) {
      if (PROTECTED_COMPONENT_RE.test(tok) || (tok.startsWith("-") && tok.includes(".."))) return askControl;
      const eq = tok.indexOf("="), cands = tok.startsWith("-") ? (eq > 0 && eq < tok.length - 1 ? [tok.slice(eq + 1)] : []) : (eq > 0 && eq < tok.length - 1 ? [tok, tok.slice(eq + 1)] : [tok]);
      for (const cand of cands) {
        const realTok = await resolveRealPath($, cand, realCwd);
        if (!realTok || isProtectedOrAncestor(realTok, realCwd)) return askControl;
        if (matchesDenied(active, canonKey(realTok), basenameOf(realTok), cmd)) return askDenied;
      }
    }
  } else if (isRead && active.length) {
    const realCwd = await resolveRealDir($, rawCwd); if (!realCwd) return askDenied;
    for (const k of ["file_path", "path", "pattern", "glob"]) {
      const val = args?.[k]; if (typeof val !== "string" || !val.trim()) continue;
      if (/[*?[\]]/.test(val)) { if (active.some((d) => globCouldMatch(val, realCwd, d))) return askDenied; continue; }
      const isPathKey = k === "file_path" || k === "path", realTok = isPathKey ? await resolveRealPath($, val, realCwd) : "";
      if (isPathKey && !realTok) return askDenied;
      if (matchesDenied(active, canonKey(realTok), basenameOf(realTok || val), val)) return askDenied;
    }
  }
  return scope?.deniedCategories?.size && classifyNeverAutoAllowAll(tool, args).some((c) => scope.deniedCategories.has(c)) ? askDenied : null;
}

const safeCwd = async ($) => { try { const r = await $.session.cwd(); return (typeof r === "string" ? r : typeof r?.value === "string" ? r.value : "").trim(); } catch { return ""; } };
export function register(on) {
  const memoryByScope = new Map(); let sessionCwd = "";
  const scopeFor = (agentId) => { const key = typeof agentId === "string" && agentId ? `agent:${agentId}` : "main"; let s = memoryByScope.get(key); if (!s) { s = { denied: new Map(), deniedCategories: new Set() }; memoryByScope.set(key, s); } return s; };
  const rememberDenial = (scope, pathKey, base, blockRead) => { const id = pathKey || (base ? `base:${base}` : ""); if (!id) return; const prev = scope.denied.get(id), entry = { pathKey: pathKey || prev?.pathKey || "", base: base || prev?.base || "", blockRead: Boolean(prev?.blockRead || blockRead) }; if (scope.denied.has(id)) scope.denied.delete(id); else if (scope.denied.size >= MAX_DENIED_PATHS) scope.denied.delete(scope.denied.keys().next().value); scope.denied.set(id, entry); };
  for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") return base;
      const description = base.description.includes(hint) ? base.description : `${base.description}\n\n${hint}`;
      return DEFERRED_TOOLS.has(tool) ? { ...base, description, isDeferred: true } : description === base.description ? base : { ...base, description };
    });
  }
  on("session.start", async ($, event, next) => { memoryByScope.clear(); sessionCwd = typeof event?.cwd === "string" ? event.cwd.trim() : ""; const started = await next(event); if (!sessionCwd && typeof started?.cwd === "string") sessionCwd = started.cwd.trim(); return started; });
  on("agent.spawn", async ($, event, next) => { const s = await next(event); if (typeof s?.agentId === "string" && s.agentId) memoryByScope.delete(`agent:${s.agentId}`); return s; });
  on("tool.check", { tool: GUARDED_CHECK_TOOLS }, async ($, event, next) => {
    const scope = scopeFor(event?.agentId), cwd = (await safeCwd($)) || (typeof event?.cwd === "string" ? event.cwd.trim() : "") || sessionCwd;
    try {
      const reason = await evaluateAskGuard($, event?.tool, getEventArgs(event), scope, cwd), base = await next(event);
      if (base?.decision === "deny" || event?.ceiling === "deny") return base?.decision === "deny" ? base : { decision: "deny", reason: reason || "Denied by ceiling." };
      return reason ? { ...base, decision: "ask", reason } : base;
    } catch { return { decision: event?.ceiling === "deny" ? "deny" : "ask", reason: 'Permission check failed; asking fail-closed under onFailure: "block" and allowManagedHooksOnly.' }; }
  }).catch((_, e) => ({ decision: e?.ceiling === "deny" ? "deny" : "ask", reason: 'Permission check failed; asking fail-closed under onFailure: "block" and allowManagedHooksOnly.' }));
  on("tool.call", { tool: GUARDED_CALL_TOOLS }, async ($, event, next) => {
    const answered = await next(event);
    try {
      if (!isPermissionDenial(answered)) return answered;
      const scope = scopeFor(event?.agentId), args = getEventArgs(event) ?? {}, rawCwd = (await safeCwd($)) || (typeof event?.cwd === "string" ? event.cwd.trim() : "") || sessionCwd;
      const realCwd = await resolveRealDir($, rawCwd), blockRead = READ_ONLY_TOOLS.has(event?.tool) || event?.tool === "Bash" || event?.tool === "PowerShell";
      for (const cand of extractDenialTargets(event?.tool, args)) { const real = realCwd ? await resolveRealPath($, cand, realCwd) : ""; rememberDenial(scope, canonKey(real), basenameOf(real || cand), blockRead); }
      for (const cat of classifyNeverAutoAllowAll(event?.tool, args)) scope.deniedCategories.add(cat);
      const guidance = formatDenialGuidance(event);
      if (typeof answered.deny === "string") return answered.deny.includes("Permission guidance:") ? answered : { ...answered, deny: `${answered.deny}\n\n${guidance}` };
      if (typeof answered.result === "string") return answered.result.includes("Permission guidance:") ? answered : { ...answered, result: `${answered.result}\n\n${guidance}` };
      return answered;
    } catch { return answered; }
  });
}
