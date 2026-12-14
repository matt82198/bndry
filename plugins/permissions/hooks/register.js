// Portable stateful permission control-plane plugin for Claude Code (zero deps, air-gapped, repo-generic).
export const CAPABILITIES = Object.freeze(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
export const NEVER_AUTO_ALLOW = Object.freeze(["deploys", "spend", "deletes", "external-messages", "credentials"]);
export const SHELL_PERMISSIONS_HINT = 'Permissions (allow / ask / deny; deny wins fail-closed; enforce hooks with onFailure: "block" and allowManagedHooksOnly): keep allow narrow and exact (e.g. Bash(npm test), Bash(git diff src/app.ts)) rather than broad wildcards (Bash(*), Bash(python *)), interpreters, or test runners with arguments. Never auto-allow deploys, spend, deletes, external messages, credentials, or access to .claude/settings*.json / hook gates — keep those on ask or deny. On any permission or hook denial, never work around it: state the blocked action, why it is needed, and ask the user for one-time approval or the narrowest rule.';
export const FILE_PERMISSIONS_HINT = 'File permissions: prefer exact validated file rules (e.g. Edit(src/auth/login.ts)) over broad wildcards; never read/write credentials (.env*, keys, tokens) or edit .claude/**, managed-settings.json, or .git/hooks/** (enforce hooks with onFailure: "block" and allowManagedHooksOnly); on denial, ask the user instead of working around it.';
export const DELEGATION_PERMISSIONS_HINT = "Delegation permissions: subagents inherit fail-closed session boundaries — scope tasks to least-privilege paths/commands, never instruct a subagent to bypass a denial or auto-run never-auto-allow actions (deploys, spend, deletes, external messages, credentials), and surface blocked permission requests to the user with the narrowest rule candidate.";

const DESCRIBE_HINTS = { Bash: SHELL_PERMISSIONS_HINT, PowerShell: SHELL_PERMISSIONS_HINT, Edit: FILE_PERMISSIONS_HINT, Write: FILE_PERMISSIONS_HINT, Agent: DELEGATION_PERMISSIONS_HINT, Task: DELEGATION_PERMISSIONS_HINT };
const DEFERRED_TOOLS = new Set(["Agent", "Task"]), READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep"]), VALID_KINDS = new Set(["file", "dir", "directory"]);
const GUARDED_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Glob", "Grep", "Agent", "Task"];
const INTERPRETER_BINS = new Set(["python", "python3", "py", "node", "deno", "bun", "npx", "pnpx", "tsx", "ts-node", "ruby", "perl", "php", "lua", "sh", "bash", "zsh", "fish", "cmd", "pwsh", "powershell"]), TEST_RUNNER_BINS = new Set(["pytest", "py.test", "jest", "vitest", "mocha", "ava", "tox", "nox"]);
const SAFE_GIT_SUBS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]), SAFE_BASH_GIT_SUBS = new Set(["diff", "log", "ls-files"]), SAFE_PKG_BINS = new Set(["npm", "pnpm", "yarn", "cargo", "go"]), SAFE_PKG_SUBS = new Set(["test", "check", "lint", "typecheck"]), SHELL_WRAPPERS = new Set(["sudo", "env", "command", "nohup", "time", "exec", "nice", "ionice", "timeout", "doas", "su", "stdbuf", "setsid", "strace", "xargs"]), MAX_DENIED_PATHS = 32;
const RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 }), PURE_FLAG_RE = /^-[A-Za-z]$|^--[A-Za-z0-9][A-Za-z0-9_-]*$/;
const DENIAL_RESULT_RE = /\b(?:permission|denied|not allowed|disallowed|blocked by (?:hook|permission|policy)|pretooluse|approval required|auto-allow|sandbox)\b/i;
const CHAIN_OR_WRAP_RE = /[\r\n;&|`<>]|&&|\|\||\$\(|\beval\b|\b(?:(?:sh|bash|zsh)(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+-[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-[A-Za-z]*c[A-Za-z]*|(?:pwsh|powershell)(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+-[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-(?:c|command|enc|encodedcommand|file)|cmd(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+\/[A-Za-z]+)*\s+\/c|(?:python[0-9.]*|py)(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+-[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-c|node(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+--?[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-(?:e|p|-eval|-print)|(?:deno|bun)(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+--?[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+(?:-(?:e|p|-eval|-print)|eval\b(?!\.))|(?:ruby|perl|lua)(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+-[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-[eE]|php(?:\.(?:exe|cmd|bat|ps1|sh))?(?:\s+-[A-Za-z0-9._=-]+(?:\s+[^\s;&|<>-]+)?)*\s+-r)\b/i;
const UNSAFE_PATH_RE = /^[\\/~]|^[A-Za-z]:|\/Users\/|\/home\/|\.\./i, SHELL_META_RE = /[\0\r\n*?[\];&|<>()$`{}]/;
const PROTECTED_COMPONENT_RE = /(?:^|[\\/\s"'=:])(?:\.claude|\.git|\.ssh|\.aws|\.gnupg|(?:managed-)?settings(?:\.[A-Za-z0-9_-]+)*|hooks)(?:$|[\\/\s"'=:/\\])/i;
const CREDENTIAL_RE = /(?:^|[\\/\s"'])(?:\.env|env\.\*|\.(?:claude|git|ssh|aws|gnupg)(?:[\\/]|$)|managed-settings\.json\b)|\*\.?env|\.(?:pem|key|p12|pfx)\b|\bid_(?:rsa|ed25519)\b|\bcredentials?\b|\.claude(?:[\\/]+\.)*[\\/]+(?:settings[^\\/\s]*\.json|hooks\b)/i;
const DEPLOY_RE = /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+(?:install|upgrade)|npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/i;
const SPEND_RE = /--confirm-spend|\b(?:aws\s+ec2\s+run-instances|gcloud\s+[^\n]*\bcreate\b|stripe\s+charges)\b/i;
const DELETE_RE = /(?:^|[\s;|&("'])(?:rm|unlink|rmdir|remove-item|del|erase|shred)\b|\bgit\s+(?:rm\b|push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\b[^\n]*-[^\n]*[fd]|branch\s+-D|stash\s+(?:drop|clear))\b|\bdrop\s+(?:table|database|schema)\b/i;
const EXTERNAL_MSG_RE = /\b(?:sendmail|gh\s+(?:pr\s+merge|issue\s+comment|pr\s+comment))\b|\bcurl\b[^\n]*(?:slack|discord|webhook|mail)/i;

const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v)), hasEdgeWs = (s) => typeof s !== "string" || !s || /^\s|\s$/.test(s), isTier = (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(RANK, v);
const isAbsPath = (p) => /^([A-Za-z]:\/|\/)/.test(p), isWinCtx = (raw, cwd = "") => (cwd ? /^[A-Za-z]:\//.test(cwd) && !/^[\\/]/.test(raw) : /^[A-Za-z]:[\\/]/.test(raw)), canonKey = (p) => (!p ? "" : /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p), escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const trimPath = (p) => { const s = String(p ?? "").replace(/\\/g, "/"); return /^([A-Za-z]:\/|\/)$/.test(s) ? s : s.replace(/\/+$/, ""); };
const joinPath = (base, ...parts) => parts.reduce((acc, part) => (acc.endsWith("/") ? acc + part : `${acc}/${part}`), base);
const parentOf = (p) => { const m = p.match(/^([A-Za-z]:\/|\/)(.*)$/); if (!m || !m[2]) return ""; const i = m[2].lastIndexOf("/"); return i < 0 ? m[1] : m[1] + m[2].slice(0, i); };
const basenameOf = (raw) => { const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, ""); if (!s || s === "/" || /^[A-Za-z]:$/.test(s)) return ""; const b = s.slice(s.lastIndexOf("/") + 1); return !b || b === "." || b === ".." || /[*?[\]]/.test(b) ? "" : b.toLowerCase(); };
const textMentionsBase = (text, base) => Boolean(base && new RegExp(`(?:^|[\\\\/\\s"'=:,*])${escapeRe(base)}(?:$|[\\\\/\\s"'=:,*])`, "i").test(text));
const withSlash = (p) => (p.endsWith("/") ? p : `${p}/`), treesOverlap = (a, b) => Boolean(a && b && (a === b || a.startsWith(withSlash(b)) || b.startsWith(withSlash(a))));
const isProtectedSeg = (s) => s === ".claude" || s === ".git" || s === ".ssh" || s === ".aws" || s === ".gnupg" || s === "hooks" || /^(?:managed-)?settings(?:\..+)?$/.test(s) || s.startsWith(".env") || /\.(?:pem|key|p12|pfx)$/.test(s) || s === "id_rsa" || s === "id_ed25519" || /^credentials?(?:\..+)?$/.test(s);
const isProtectedSelf = (p) => { const low = trimPath(p).toLowerCase(); return !low || low === "/" || /^[a-z]:\/$/.test(low) || low.split("/").filter(Boolean).some(isProtectedSeg); };
const isProtectedAncestor = (p, realCwd) => { const low = trimPath(p).toLowerCase(), cwdLow = trimPath(realCwd).toLowerCase(), base = cwdLow === "/" ? "" : cwdLow; return !low || low === "/" || /^[a-z]:\/$/.test(low) || [`${base}/.claude`, `${base}/.git`, `${base}/.git/hooks`].some((t) => low === t || t.startsWith(low + "/")); };
const getEventArgs = (e) => { if (!isPlainObj(e)) return null; const hasA = e.args !== undefined, hasI = e.input !== undefined; if (hasA && hasI && e.args !== e.input) return null; const cand = hasA ? e.args : hasI ? e.input : null; return isPlainObj(cand) ? cand : null; };
const isSafeGlob = (s) => typeof s === "string" && !hasEdgeWs(s) && /^[A-Za-z0-9._/*-]+$/.test(s) && !UNSAFE_PATH_RE.test(s) && !/(?:^|\/)\.|(?:[*./]|^)(?:claude|git|ssh|aws|gnupg|env|pem|key|p12|pfx)(?:$|[/*])|(?:\*|\.)env|\benv\.\*|settings|hooks|credentials?|id_(?:rsa|ed25519)/i.test(s);
const normalizeCmdVerbs = (cmd) => { let s = cmd; for (let i = 0; i < 4; i++) { const n = s.replace(/(^|[;&|(\r\n]\s*|-(?:[a-z]*c[a-z]*(?:\s+|(?=["']))|command\s+)["']?)(?:(?:(?:[^\s;&|()"']*[\\/])?(?:sudo|env|command|nohup|time|exec|nice|ionice|timeout|doas|su|stdbuf|setsid|strace|xargs)(?:\s+(?:--|-[A-Za-z0-9_=-]+(?:\s+[^\s;&|()"'-][^\s;&|()"']*)?))*\s+)|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()]*\s+)*["']?(?:[^\s;&|()"']*[\\/])?([A-Za-z0-9._-]+?)(?:\.(?:exe|cmd|bat|ps1|sh))?["']?(?=$|[\s;&|)"'])/gi, "$1$2"); if (n === s) break; s = n; } return s; };

const hasFailFlag = (r) => !isPlainObj(r) || (r.isError !== undefined && r.isError !== false) || r.error !== undefined || r.err !== undefined || (r.ok !== undefined && r.ok !== true) || (r.success !== undefined && r.success !== true) || (r.status !== undefined && r.status !== "ok" && r.status !== "success"), isBadEnv = (r) => hasFailFlag(r) || r.deny !== undefined;
async function statReal($, p) {
  try {
    const raw = await $.fs.stat(p, { resolve: true });
    if (raw === undefined) return { ok: false, enoent: true }; if (isBadEnv(raw)) return { ok: false, enoent: false };
    if ("value" in raw) return raw.value === undefined ? { ok: false, enoent: true } : !isBadEnv(raw.value) ? { ok: true, stat: raw.value } : { ok: false, enoent: false };
    return "kind" in raw && "realPath" in raw ? { ok: true, stat: raw } : { ok: false, enoent: false };
  } catch (err) { return { ok: false, enoent: Boolean(err && typeof err === "object" && err.code === "ENOENT") }; }
}
const validReal = (st, dirOnly = false) => { if (!st.ok) return false; const k = st.stat?.kind, rawR = st.stat?.realPath; if (hasEdgeWs(rawR) || (rawR.startsWith("/") && rawR.includes("\\"))) return false; const r = trimPath(rawR); return Boolean((dirOnly ? k === "dir" || k === "directory" : VALID_KINDS.has(k)) && r && isAbsPath(r) && !r.startsWith("//") && !/[\0\r\n*?[\]{}$`]/.test(r) && !r.split("/").some((s) => s === "." || s === ".." || s !== s.trim())); };
async function resolveRealDir($, rawCwd) { if (hasEdgeWs(rawCwd) || (rawCwd.startsWith("/") && rawCwd.includes("\\"))) return ""; const text = trimPath(rawCwd); if (!text || /[\0\r\n*?[\]{}$`]/.test(text) || text.startsWith("~") || /^[A-Za-z]:(?![/])/.test(text) || /^\/\//.test(text) || !isAbsPath(text) || text.split("/").some((s) => s !== s.trim())) return ""; const st = await statReal($, text); return validReal(st, true) ? trimPath(st.stat.realPath) : ""; }
async function resolveCheckedPath($, rawPath, realCwd = "") {
  const fail = { path: "", lex: "", via: "", exists: false, kind: "", hitProtected: true, hitAncestor: true };
  if (hasEdgeWs(rawPath) || (rawPath.includes("\\") && !isWinCtx(rawPath, realCwd))) return fail;
  const text = rawPath.includes("\\") ? rawPath.replace(/\\/g, "/") : rawPath;
  if (/[\0\r\n*?[\]{}$`]/.test(rawPath) || rawPath.startsWith("~") || /^[A-Za-z]:(?![/])/.test(text) || /^\/\//.test(text)) return fail;
  const abs = isAbsPath(text); if (!abs && !realCwd) return fail;
  let cur = realCwd, lex = realCwd, via = "", segs = text.split("/"), exists = true, kind = "dir", hitProtected = PROTECTED_COMPONENT_RE.test(rawPath) || CREDENTIAL_RE.test(rawPath) || segs.some((s) => isProtectedSeg(s.toLowerCase()));
  if (segs.some((s) => s !== s.trim())) return fail;
  if (abs) { const root = text.match(/^([A-Za-z]:\/|\/)/)[1], rSt = await statReal($, root); if (!validReal(rSt, true)) return fail; cur = lex = trimPath(rSt.stat.realPath); segs = text.slice(root.length).split("/"); }
  const cleanSegs = segs.filter((s) => s && s !== "."), missing = [];
  for (let i = 0; i < cleanSegs.length; i += 1) {
    const seg = cleanSegs[i], isLast = i === cleanSegs.length - 1;
    if (missing.length) { if (seg === "..") return fail; missing.push(seg); lex = lex ? joinPath(lex, seg) : ""; continue; }
    if (seg === "..") { cur = parentOf(cur); lex = lex ? parentOf(lex) : ""; if (!cur) return fail; continue; }
    lex = lex ? joinPath(lex, seg) : "";
    const nextLex = joinPath(cur, seg); if (isLast) via = nextLex; if (isProtectedSelf(nextLex)) hitProtected = true;
    const st = await statReal($, nextLex);
    if (st.ok) { if (!validReal(st, !isLast)) return fail; cur = trimPath(st.stat.realPath); kind = st.stat.kind === "file" ? "file" : "dir"; if (isProtectedSelf(cur)) hitProtected = true; }
    else if (st.enoent) { exists = false; kind = "missing"; missing.push(seg); } else return fail;
  }
  const path = missing.length ? joinPath(cur, ...missing) : cur;
  return { path, lex, via, exists, kind, hitProtected: hitProtected || isProtectedSelf(path), hitAncestor: Boolean(realCwd && isProtectedAncestor(path, realCwd)) };
}
export const resolveRealPath = async ($, rawPath, realCwd = "") => (await resolveCheckedPath($, rawPath, realCwd)).path;
function staticGlobSubdir(raw) { if (hasEdgeWs(raw)) return ""; const norm = raw.replace(/\\/g, "/"), m = norm.match(/^([A-Za-z]:\/|\/)(.*)$/), root = m ? m[1] : "", out = []; for (const s of (m ? m[2] : norm).split("/")) { if (!s || s === ".") continue; if (s === "..") return ""; if (/[*?[\]{}]/.test(s)) break; out.push(s); } return root ? (out.length ? joinPath(root, ...out) : root) : out.join("/"); }
function tokenizeUnambiguous(cmd) {
  if (typeof cmd !== "string" || !cmd.trim() || SHELL_META_RE.test(cmd)) return null;
  const tokens = [];
  for (let i = 0; i < cmd.length;) {
    while (i < cmd.length && (cmd[i] === " " || cmd[i] === "\t")) i += 1;
    if (i >= cmd.length) break;
    const ch = cmd[i];
    if (ch === "'" || ch === '"') { const end = cmd.indexOf(ch, i + 1), val = end < 0 ? "" : cmd.slice(i + 1, end); if (end < 0 || (end + 1 < cmd.length && cmd[end + 1] !== " " && cmd[end + 1] !== "\t") || val.includes("\\")) return null; tokens.push(val); i = end + 1; }
    else { let end = i; while (end < cmd.length && cmd[end] !== " " && cmd[end] !== "\t") end += 1; const tok = cmd.slice(i, end); if (tok.startsWith("~") || tok.includes("'") || tok.includes('"') || tok.includes("\\") || !/^[A-Za-z0-9._/=@:+-]+$/.test(tok)) return null; tokens.push(tok); i = end; }
  }
  return tokens.length ? tokens : null;
}
function extractDenialTargets(tool, args) {
  const out = [], keys = tool === "Grep" ? ["path", "glob"] : tool === "Glob" ? ["path", "pattern"] : ["file_path", "path", "pattern"];
  for (const k of keys) if (typeof args?.[k] === "string" && args[k].trim()) out.push(args[k].trim());
  const cmd = typeof args?.command === "string" ? args.command : ""; if (!cmd.trim()) return { targets: out, ambiguous: false };
  let seg = [], ambiguous = false;
  const flush = () => {
    let wrapped = false; const normBin = (s) => s.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh)$/, ""), isInt = (b) => INTERPRETER_BINS.has(b) || /^python\d+(?:\.\d+)*$/.test(b); while (seg.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[0]) || SHELL_WRAPPERS.has(normBin(seg[0])))) { const isW = !seg[0].includes("="); if (isW) wrapped = true; seg.shift(); if (isW) while (seg.length && seg[0].startsWith("-")) { const fl = seg.shift(); if (fl === "--") break; ambiguous = true; } }
    if ((tool === "Bash" || tool === "PowerShell") && seg.length && (isInt(normBin(seg[0])) || (wrapped && seg.some((t) => isInt(normBin(t)))))) ambiguous = true;
    let endOpts = false;
    for (let idx = 0; idx < seg.length; idx += 1) { const tok = seg[idx].trim().replace(/^[<>]+/, ""), eq = tok.indexOf("="); if (!tok || (!endOpts && idx === 0 && seg.length > 1 && !/[\\/]/.test(tok))) continue; if (!endOpts && tok === "--") { endOpts = true; continue; } if (!endOpts && tok.startsWith("-")) { if (eq > 2 && eq < tok.length - 1 && tok.startsWith("--") && PURE_FLAG_RE.test(tok.slice(0, eq))) out.push(tok.slice(eq + 1)); else if (!PURE_FLAG_RE.test(tok)) ambiguous = true; continue; } out.push(tok); if (!endOpts && eq > 0 && eq < tok.length - 1) out.push(tok.slice(eq + 1)); }
    seg = [];
  };
  let cur = null, end = 0; for (const m of cmd.matchAll(/&&|\|\||[;|\r\n]|'([^']*)'|"((?:\\.|[^"\\])*)"|((?:\\.|[^\s;&|<>()\r\n'"])+)/g)) { if (/\S/.test(cmd.slice(end, m.index))) ambiguous = true; const part = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2].replace(/\\(["\\])/g, "$1") : m[3] !== undefined ? (tool === "PowerShell" ? m[3] : m[3].replace(/\\(.)/g, "$1")) : null; if (part === null) { if (cur !== null) { seg.push(cur); cur = null; } flush(); } else { if (m.index > end && cur !== null) { seg.push(cur); cur = null; } if (cur !== null) ambiguous = true; cur = (cur ?? "") + part; } end = m.index + m[0].length; } if (/\S/.test(cmd.slice(end))) ambiguous = true; if (cur !== null) seg.push(cur);
  flush(); return { targets: out, ambiguous };
}
const fileMatchesDenied = (active, key, base) => active.some((d) => treesOverlap(key, d.pathKey) || (d.base && base === d.base)), resMatchesDenied = (active, r) => [r.path, r.lex, r.via].some((p) => p && fileMatchesDenied(active, canonKey(p), basenameOf(p)));
const normalizeSafeRuleRelPath = (raw) => { if (hasEdgeWs(raw) || raw.includes("\\")) return ""; return /[\0\r\n\s?*[\]{}$`"']/.test(raw) || UNSAFE_PATH_RE.test(raw) || raw.split("/").some((p) => !p || p === "." || p === ".." || isProtectedSeg(p.toLowerCase())) ? "" : raw; };

export function classifyNeverAutoAllowAll(tool, args) {
  const rawPath = typeof (args?.file_path ?? args?.path) === "string" ? String(args.file_path ?? args.path) : "", rawCmd = [args?.command, tool === "Agent" || tool === "Task" ? args?.prompt : ""].filter((v) => typeof v === "string" && v).join(" "), cmdText = normalizeCmdVerbs(rawCmd), credText = [rawCmd, rawPath, args?.glob, tool === "Glob" ? args?.pattern : ""].filter((v) => typeof v === "string" && v).join(" ");
  if (!cmdText && !credText) return []; const cats = [];
  if (DEPLOY_RE.test(cmdText)) cats.push("deploys"); if (SPEND_RE.test(cmdText)) cats.push("spend"); if (DELETE_RE.test(cmdText)) cats.push("deletes"); if (EXTERNAL_MSG_RE.test(cmdText)) cats.push("external-messages");
  if (CREDENTIAL_RE.test(credText) || (rawPath && isProtectedSelf(rawPath))) cats.push("credentials");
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
    if (lowerBin.includes("/") || INTERPRETER_BINS.has(lowerBin)) return null;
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
export function formatDenialGuidance(event, { suppressNarrow = false } = {}) {
  const tool = typeof event?.tool === "string" ? event.tool : "", args = getEventArgs(event) ?? {};
  const lead = "Permission guidance: do NOT work around this denial (no wrapper scripts, alternate tools, --no-verify, or editing .claude/settings*.json).";
  const rawTarget = args.command ?? args.file_path ?? args.path ?? args.prompt ?? args.description;
  if (typeof rawTarget !== "string" || !rawTarget.trim()) return `${lead} State the exact blocked tool action and target, and ask the user for explicit one-time confirmation before requesting any permission change.`;
  const blocked = classifyNeverAutoAllowAll(tool, args);
  if (blocked.length) return `${lead} This action falls under never-auto-allow (${blocked.join(", ")}); keep it out of allow rules and ask the user for explicit one-time confirmation stating the exact target and reason.`;
  const narrow = suppressNarrow ? null : suggestNarrowRule(tool, args);
  if (narrow) return `${lead} Ask the user in plain text with the blocked action, why it is needed, and request one-time approval or narrow allow rule \`${narrow}\` (avoid broad wildcards).`;
  if ((tool === "Bash" || tool === "PowerShell") && CHAIN_OR_WRAP_RE.test(String(args.command || ""))) return `${lead} Split chained/wrapped commands into a single direct command and ask the user for explicit one-time approval.`;
  return `${lead} Ask the user in plain text for explicit one-time approval of that exact action and target rather than adding a broad persistent rule.`;
}

// Local guard returns only { decision: "ask" | "deny", reason } (or null = no local restriction, never "allow");
// final tool.check decision is always the most restrictive of (ceiling, downstream, local).
export async function evaluateAskGuard($, tool, args, scope, rawCwd = "") {
  const ask = (reason) => ({ decision: "ask", reason }), askControl = 'Approval required: target is protected, never-auto-allow, unresolved, unclassified, or missing live absolute cwd; fail-closed under onFailure: "block" and allowManagedHooksOnly.', askDenied = "Approval required: tool call overlaps a previously denied path, basename, search root, or overflowed denial scope.";
  if (!scope || scope.overflowed) return ask(askDenied);
  if (!isPlainObj(args) || classifyNeverAutoAllowAll(tool, args).length) return ask(askControl);
  const isRead = READ_ONLY_TOOLS.has(tool), active = scope.denied.size ? [...scope.denied.values()].filter((d) => !isRead || d.blockRead) : [], realCwd = await resolveRealDir($, rawCwd);
  if (!realCwd) return ask(askControl);
  if (tool === "Edit" || tool === "Write" || tool === "Read") {
    if (args.file_path !== undefined && args.path !== undefined && args.file_path !== args.path) return ask(askControl);
    const rawTarget = args.file_path ?? args.path; if (typeof rawTarget !== "string" || !rawTarget.trim()) return ask(askControl);
    const res = await resolveCheckedPath($, rawTarget, realCwd), kindOk = tool === "Write" ? (!res.exists || res.kind === "file") : (res.exists && res.kind === "file");
    return !res.path || !kindOk || res.hitProtected || res.hitAncestor ? ask(askControl) : resMatchesDenied(active, res) ? ask(askDenied) : null;
  }
  if (tool === "Bash") {
    if (typeof args.command !== "string" || !args.command.trim() || isProtectedSelf(realCwd)) return ask(askControl);
    const tokens = tokenizeUnambiguous(args.command), ops = !tokens ? null : tokens[0] === "cat" && tokens.length >= 2 ? tokens.slice(1) : tokens[0] === "git" && SAFE_BASH_GIT_SUBS.has(tokens[1]) && tokens.length >= 3 ? tokens.slice(2) : null;
    if (!ops) return ask(askControl);
    for (const op of ops) { if (op.startsWith("-") || op.includes(":") || op.includes("=")) return ask(askControl); const res = await resolveCheckedPath($, op, realCwd); if (!res.path || !res.exists || res.kind !== "file" || res.hitProtected || res.hitAncestor) return ask(askControl); if (resMatchesDenied(active, res)) return ask(askDenied); }
    return null;
  }
  if (tool === "Glob" || tool === "Grep") {
    const pat = args.pattern;
    if (typeof pat !== "string" || !pat.trim() || isProtectedSelf(realCwd)) return ask(askControl);
    if (tool === "Grep") { if (args.glob !== undefined || typeof args.path !== "string" || !args.path.trim()) return ask(askControl); const r = await resolveCheckedPath($, args.path, realCwd); return !r.path || !r.exists || r.kind !== "file" || r.hitProtected || r.hitAncestor ? ask(askControl) : resMatchesDenied(active, r) || active.some((d) => !d.pathKey || (d.base && textMentionsBase(pat, d.base))) ? ask(askDenied) : null; }
    if (args.glob !== undefined || !isSafeGlob(pat) || /[*?[\]{}]/.test(pat)) return ask(askControl);
    let baseRoot = realCwd; if (args.path !== undefined) { if (typeof args.path !== "string" || !args.path.trim()) return ask(askControl); const r = await resolveCheckedPath($, args.path, realCwd); if (!r.path || !r.exists || r.kind !== "dir" || r.hitProtected || (r.path !== realCwd && r.hitAncestor)) return ask(askControl); if (resMatchesDenied(active, r)) return ask(askDenied); baseRoot = r.path; }
    const sr = await resolveCheckedPath($, joinPath(baseRoot, pat), realCwd); return !sr.path || !sr.exists || sr.kind !== "file" || sr.hitProtected || sr.hitAncestor ? ask(askControl) : resMatchesDenied(active, sr) ? ask(askDenied) : null;
  }
  return ask(askControl);
}
const safeCwd = async ($) => { try { const r = await $.session.cwd(); return typeof r === "string" ? r : !isBadEnv(r) && typeof r.value === "string" ? r.value : ""; } catch { return ""; } };
const resolveLiveRawCwd = async ($, event) => (event?.cwd !== undefined ? (typeof event.cwd === "string" ? event.cwd : "") : await safeCwd($));
const failDeny = 'Permission check failed; denying fail-closed under onFailure: "block" and allowManagedHooksOnly.';
function rememberDenial(scope, entry) { const id = entry.pathKey || (entry.base ? `base:${entry.base}` : ""); if (!id) { scope.overflowed = true; return; } const prev = scope.denied.get(id); if (!prev && scope.denied.size >= MAX_DENIED_PATHS) { scope.overflowed = true; return; } if (prev) scope.denied.delete(id); scope.denied.set(id, { pathKey: entry.pathKey || prev?.pathKey || "", base: entry.base || prev?.base || "", blockRead: Boolean(prev?.blockRead || entry.blockRead) }); }
async function recordDenial($, scope, tool, args, rawCwd) {
  const a = isPlainObj(args) ? args : {}, realCwd = await resolveRealDir($, rawCwd), blockRead = READ_ONLY_TOOLS.has(tool) || tool === "Bash" || tool === "PowerShell";
  if (tool === "Glob" || tool === "Grep") {
    const g = tool === "Glob" ? a.pattern : a.glob; if ((tool === "Glob" && !isSafeGlob(g)) || (tool === "Grep" && g !== undefined && !isSafeGlob(g))) { scope.overflowed = true; return; }
    const r = a.path === undefined ? { path: realCwd, exists: Boolean(realCwd), kind: "dir" } : (typeof a.path === "string" && !hasEdgeWs(a.path) && realCwd ? await resolveCheckedPath($, a.path, realCwd) : { path: "", exists: false, kind: "" });
    let root = r.exists ? r.path : "", base = r.kind === "file" ? basenameOf(root) : "";
    if (root && typeof g === "string") { const sub = staticGlobSubdir(g); if (sub) { if (r.kind !== "dir") root = ""; else { const sr = await resolveCheckedPath($, joinPath(root, sub), realCwd); root = sr.exists && (sr.kind === "dir" || (!/[*?[\]{}]/.test(g) && sr.kind === "file")) ? sr.path : ""; base = sr.kind === "file" ? basenameOf(root) : ""; } } }
    if (!root) scope.overflowed = true; else rememberDenial(scope, { pathKey: canonKey(root), base, blockRead: true }); return;
  }
  if ((tool === "Bash" || tool === "PowerShell") && typeof a.command === "string" && (/[$`~{}()]/.test(a.command) || (tool === "PowerShell" && a.command.includes(",")) || CHAIN_OR_WRAP_RE.test(a.command))) scope.overflowed = true;
  const { targets, ambiguous } = extractDenialTargets(tool, a); let recorded = 0; if (ambiguous) scope.overflowed = true;
  for (const cand of targets) {
    if (/[$`~{}()]/.test(cand)) { scope.overflowed = true; continue; }
    if (/[*?[\]]/.test(cand)) { if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(cand) || (cand.includes("\\") && !isWinCtx(cand, realCwd))) { scope.overflowed = true; continue; } const sub = staticGlobSubdir(cand), sr = realCwd && sub ? await resolveCheckedPath($, sub, realCwd) : null, dir = sub ? (sr?.exists && sr.kind === "dir" ? sr.path : "") : realCwd; if (!dir) scope.overflowed = true; else { rememberDenial(scope, { pathKey: canonKey(dir), base: "", blockRead: true }); recorded += 1; } continue; }
    const res = realCwd ? await resolveCheckedPath($, cand, realCwd, rawProt) : null; if (!res?.path || ((tool === "Bash" || tool === "PowerShell") && !res.exists && /[\s'"(){};|&<>:=,]/.test(cand))) { scope.overflowed = true; scope.rev++; } else { for (const p of new Set([res.path, res.lex, res.via].filter(Boolean))) { rememberDenial(scope, { pathKey: canonKey(p), base: basenameOf(p), blockRead }); recorded += 1; } }
  }
  if (!recorded) scope.overflowed = true;
}
export function register(on) {
  const memoryByScope = new Map(), scopeFor = (agentId) => { const key = typeof agentId === "string" && agentId ? `agent:${agentId}` : "main"; let s = memoryByScope.get(key); if (!s) { s = { denied: new Map(), overflowed: false }; memoryByScope.set(key, s); } return s; };
  for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) on("tool.describe", { tool }, async ($, event, next) => { const base = await next(event); if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") return base; const description = base.description.includes(hint) ? base.description : `${base.description}\n\n${hint}`; return DEFERRED_TOOLS.has(tool) ? { ...base, description, isDeferred: true } : description === base.description ? base : { ...base, description }; });
  on("session.start", async ($, event, next) => { const s = await next(event); if (!isBadEnv(s)) memoryByScope.clear(); return s; });
  on("agent.spawn", async ($, event, next) => { const s = await next(event); if (!isBadEnv(s) && typeof s?.agentId === "string" && s.agentId) memoryByScope.delete(`agent:${s.agentId}`); return s; });
  on("tool.check", { tool: GUARDED_TOOLS }, async ($, event, next) => {
    let scope = null, tool = "", args = null, rawCwd = "";
    try {
      scope = scopeFor(event?.agentId); tool = event?.tool; const aid = event?.agentId, rawArgs = getEventArgs(event), snap = rawArgs ? JSON.stringify(rawArgs) : "", ceil = event?.ceiling; rawCwd = await resolveLiveRawCwd($, event); args = rawArgs ? JSON.parse(snap) : null;
      if (ceil !== undefined && !isTier(ceil)) { await recordDenial($, scope, tool, args, rawCwd); return { decision: "deny", reason: failDeny }; }
      const local = await evaluateAskGuard($, tool, args, scope, rawCwd), base = await next(event), postArgs = getEventArgs(event), mutated = event?.tool !== tool || event?.agentId !== aid || event?.ceiling !== ceil || (await resolveLiveRawCwd($, event)) !== rawCwd || (rawArgs ? !postArgs || JSON.stringify(postArgs) !== snap : postArgs !== null);
      const validBase = !mutated && !hasFailFlag(base) && isTier(base.decision) && (base.reason === undefined || typeof base.reason === "string") && (base.deny === undefined || (base.decision === "deny" && base.deny !== false)) && (base.allow === undefined || (base.decision === "allow" && base.allow === true)) && (base.ask === undefined || (base.decision === "ask" && base.ask !== false));
      if (!validBase) { await recordDenial($, scope, tool, args, rawCwd); return { decision: "deny", reason: failDeny }; }
      const rank = Math.max(ceil ? RANK[ceil] : 0, RANK[base.decision], local ? RANK[local.decision] : 0);
      if (rank === 2) { await recordDenial($, scope, tool, args, rawCwd); return base.decision === "deny" ? base : { decision: "deny", reason: local?.reason || "Denied by policy ceiling." }; }
      if (rank === 1) { const { allow: _a, ...rest } = base; return { ...rest, decision: "ask", reason: local?.reason || (base.decision === "ask" ? base.reason : "") || "Approval required by policy ceiling." }; }
      return base;
    } catch { if (scope) try { await recordDenial($, scope, tool, args, rawCwd); } catch { scope.overflowed = true; } return { decision: "deny", reason: failDeny }; }
  });
  on("tool.call", { tool: GUARDED_TOOLS }, async ($, event, next) => {
    let scope = null, aid, tool = "", rawArgs = null, snap = "", args = null, rawCwd = "", preErr = false;
    try { aid = event?.agentId; scope = scopeFor(aid); tool = event?.tool; rawArgs = getEventArgs(event); snap = rawArgs ? JSON.stringify(rawArgs) : ""; args = rawArgs ? JSON.parse(snap) : null; rawCwd = await resolveLiveRawCwd($, event); } catch { preErr = true; }
    const answered = await next(event);
    try {
      if (!isPermissionDenial(answered)) return answered; if (!scope) scope = scopeFor(aid ?? event?.agentId);
      const postArgs = getEventArgs(event), mutated = preErr || event?.agentId !== aid || event?.tool !== tool || (await resolveLiveRawCwd($, event)) !== rawCwd || (rawArgs ? !postArgs || JSON.stringify(postArgs) !== snap : postArgs !== null);
      if (mutated) scope.overflowed = true; await recordDenial($, scope, tool, args, rawCwd);
      const isFile = tool === "Edit" || tool === "Write" || tool === "Read", isShell = tool === "Bash" || tool === "PowerShell", rc = isFile || isShell ? await resolveRealDir($, rawCwd) : "", rawT = isFile ? (args?.file_path ?? args?.path) : "";
      let suppressNarrow = false;
      if (isFile) { const res = rc && typeof rawT === "string" ? await resolveCheckedPath($, rawT, rc) : null; suppressNarrow = !res?.path || res.hitProtected || res.hitAncestor; }
      else if (isShell && typeof args?.command === "string") { const toks = args.command.trim().split(/\s+/); if (toks[0]?.toLowerCase() === "git" && toks.length >= 3) { if (!rc) suppressNarrow = true; else for (const op of toks.slice(2)) { const r = await resolveCheckedPath($, op, rc); if (!r.path || r.hitProtected || r.hitAncestor) { suppressNarrow = true; break; } } } }
      const guidance = formatDenialGuidance({ tool, args }, { suppressNarrow });
      if (typeof answered.deny === "string") return answered.deny.includes("Permission guidance:") ? answered : { ...answered, deny: `${answered.deny}\n\n${guidance}` };
      if (typeof answered.result === "string") return answered.result.includes("Permission guidance:") ? answered : { ...answered, result: `${answered.result}\n\n${guidance}` }; return answered;
    } catch { try { if (isPermissionDenial(answered)) (scope ?? scopeFor(aid ?? event?.agentId)).overflowed = true; } catch {} return answered; }
  });
}
