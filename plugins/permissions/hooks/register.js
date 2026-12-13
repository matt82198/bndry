// Portable stateful permission control-plane plugin for Claude Code (zero deps, air-gapped, repo-generic).

export const CAPABILITIES = Object.freeze(["permission-tiers", "narrow-allowlists", "never-auto-allow", "denial-request-coach", "stateful-control-plane", "fail-closed-boundaries"]);
export const NEVER_AUTO_ALLOW = Object.freeze(["deploys", "spend", "deletes", "external-messages", "credentials"]);

export const SHELL_PERMISSIONS_HINT = [
  'Permissions (allow / ask / deny; deny wins fail-closed; enforce hooks with onFailure: "block" and allowManagedHooksOnly):',
  "keep allow narrow and prefix-matchable (e.g. Bash(npm test), Bash(git diff *)) rather than broad wildcards (Bash(*), Bash(python *)) or wrappers (eval, sh -c, $()).",
  "Never auto-allow deploys, spend, deletes, external messages, credentials, or edits to .claude/settings*.json / hook gates — keep those on ask or deny.",
  "On any permission or hook denial, never work around it: state the blocked action, why it is needed, and ask the user for one-time approval or the narrowest rule.",
].join(" ");

export const FILE_PERMISSIONS_HINT = [
  "File permissions: prefer narrow workspace globs (e.g. Edit(src/**)) over repo-wide wildcards;",
  'never read/write credentials (.env*, keys, tokens) or edit .claude/settings*.json, managed-settings.json, or .claude/hooks/** (enforce hooks with onFailure: "block" and allowManagedHooksOnly);',
  "on denial, ask the user instead of writing files through a shell.",
].join(" ");

export const DELEGATION_PERMISSIONS_HINT = [
  "Delegation permissions: subagents inherit fail-closed session boundaries — scope tasks to least-privilege paths/commands,",
  "never instruct a subagent to bypass a denial or auto-run never-auto-allow actions (deploys, spend, deletes, external messages, credentials),",
  "and surface blocked permission requests to the user with the narrowest rule candidate.",
].join(" ");

const DESCRIBE_HINTS = { Bash: SHELL_PERMISSIONS_HINT, PowerShell: SHELL_PERMISSIONS_HINT, Edit: FILE_PERMISSIONS_HINT, Write: FILE_PERMISSIONS_HINT, Agent: DELEGATION_PERMISSIONS_HINT, Task: DELEGATION_PERMISSIONS_HINT };
const DEFERRED_TOOLS = new Set(["Agent", "Task"]);
const GUARDED_CALL_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Agent", "Task"];
const SAFE_GIT_SUBS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]);
const SAFE_PKG_BINS = new Set(["npm", "pnpm", "yarn", "bun", "cargo", "go"]);
const SAFE_PKG_SUBS = new Set(["test", "check", "lint", "typecheck"]);
const MAX_DENIED_PATHS = 32;

const DENIAL_RESULT_RE = /\b(?:permission|denied|not allowed|disallowed|blocked by (?:hook|permission|policy)|pretooluse|approval required|auto-allow|sandbox)\b/i;
const CHAIN_OR_WRAP_RE = /[;&|`<>]|&&|\|\||\$\(|\beval\b|\b(?:sh|bash|zsh|pwsh|powershell)\s+-c\b/i;
const UNSAFE_PATH_RE = /^[\\/]|^[A-Za-z]:|~\/|\/Users\/|\/home\/|\.\./i;
const CONTROL_PLANE_PATH_RE = /(?:^|[\\/\s"'=])(?:\.claude[\\/](?:settings[^\\/\s"']*\.json|hooks(?:[\\/][^\s"']*)?)|managed-settings\.json)(?:$|[\\/\s"'])/i;
const SHELL_WRITE_RE = /(?:>{1,2}\s*|\b(?:tee|cp|mv|rm|unlink|rmdir|chmod|chown|set-content|out-file|add-content|remove-item|del|erase)\b|\bsed\s+-i\b|writeFileSync|open\([^)]*['"][wa+])/i;
const CREDENTIAL_RE = /(?:^|[\\/\s"'])(?:\.env(?:\.|$|[\s"'])|\.(?:git|ssh|aws|gnupg)(?:[\\/]|$)|managed-settings\.json\b)|\.(?:pem|key)\b|\bid_rsa\b|\bcredentials?\b|\.claude[\\/](?:settings[^\\/\s]*\.json|hooks\b)/i;
const DEPLOY_RE = /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+(?:install|upgrade)|npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/i;
const SPEND_RE = /--confirm-spend|\b(?:aws\s+ec2\s+run-instances|gcloud\s+[^\n]*\bcreate\b|stripe\s+charges)\b/i;
const DELETE_RE = /(?:^|[\s;|&(])(?:rm|unlink|rmdir|remove-item|del|erase|shred)\b|\bgit\s+(?:rm\b|push\b[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\b[^\n]*-[^\n]*[fd]|branch\s+-D|stash\s+(?:drop|clear))\b|\bdrop\s+(?:table|database|schema)\b/i;
const EXTERNAL_MSG_RE = /\b(?:sendmail|gh\s+(?:pr\s+merge|issue\s+comment|pr\s+comment))\b|\bcurl\b[^\n]*(?:slack|discord|webhook|mail)/i;

function normalizeRelPath(raw) {
  if (typeof raw !== "string") return "";
  const norm = raw.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
  return !norm || /[\s?*[\]]/.test(norm) || UNSAFE_PATH_RE.test(norm) ? "" : norm;
}

function cmdReferencesPath(normCmd, relPath) {
  let idx = normCmd.indexOf(relPath);
  while (idx !== -1) {
    const before = idx === 0 ? " " : normCmd[idx - 1];
    const after = idx + relPath.length >= normCmd.length ? " " : normCmd[idx + relPath.length];
    const okBefore = /[\s"'=:(,>;]/.test(before) || (before === "/" && idx >= 2 && normCmd[idx - 2] === "." && (idx === 2 || /[\s"'=:(,>;]/.test(normCmd[idx - 3])));
    if (okBefore && /[\s"'=),;|&]/.test(after)) return true;
    idx = normCmd.indexOf(relPath, idx + 1);
  }
  return false;
}

export function classifyNeverAutoAllow(tool, args) {
  const target = [args?.command, args?.file_path, args?.path].filter((v) => typeof v === "string").join(" ");
  if (!target) return "";
  if (CREDENTIAL_RE.test(target)) return "credentials";
  if (DEPLOY_RE.test(target)) return "deploys";
  if (SPEND_RE.test(target)) return "spend";
  if (DELETE_RE.test(target)) return "deletes";
  if (EXTERNAL_MSG_RE.test(target)) return "external-messages";
  return "";
}

export function suggestNarrowRule(tool, args) {
  if (classifyNeverAutoAllow(tool, args)) return null;
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof args?.command === "string" ? args.command.trim() : "";
    if (!cmd || CHAIN_OR_WRAP_RE.test(cmd)) return null;
    const tokens = cmd.split(/\s+/);
    if (!tokens.length || tokens.some((t) => UNSAFE_PATH_RE.test(t) || !/^[A-Za-z0-9._/-]+$/.test(t))) return null;
    const [bin, sub, third] = tokens;
    const lowerBin = bin.toLowerCase();
    if (lowerBin === "git") return sub && SAFE_GIT_SUBS.has(sub) ? (tokens.length > 2 ? `${tool}(git ${sub} *)` : `${tool}(git ${sub})`) : null;
    if (lowerBin === "pytest") {
      if (tokens.length === 1) return `${tool}(pytest)`;
      return sub && !sub.startsWith("-") ? (tokens.length > 2 ? `${tool}(pytest ${sub} *)` : `${tool}(pytest ${sub})`) : null;
    }
    if ((lowerBin === "python" || lowerBin === "python3") && sub === "-m" && (third === "unittest" || third === "pytest")) return tokens.length > 3 ? `${tool}(${bin} -m ${third} *)` : `${tool}(${bin} -m ${third})`;
    if (lowerBin === "node" && sub === "--test") return tokens.length > 2 ? `${tool}(node --test *)` : `${tool}(node --test)`;
    if (SAFE_PKG_BINS.has(lowerBin) && sub && SAFE_PKG_SUBS.has(sub) && tokens.length === 2) return `${tool}(${bin} ${sub})`;
    return null;
  }
  if (tool === "Edit" || tool === "Write" || tool === "Read") {
    const norm = normalizeRelPath(args?.file_path ?? args?.path);
    if (!norm) return null;
    const slash = norm.indexOf("/");
    return slash > 0 && !norm.startsWith(".") ? `${tool}(${norm.slice(0, slash)}/**)` : `${tool}(${norm})`;
  }
  return null;
}

export function isPermissionDenial(answered) {
  if (!answered || typeof answered !== "object") return false;
  if (answered.deny !== undefined) return true;
  return Boolean(answered.isError && typeof answered.result === "string" && DENIAL_RESULT_RE.test(answered.result));
}

export function formatDenialGuidance(event) {
  const tool = typeof event?.tool === "string" ? event.tool : "";
  const args = event?.args && typeof event.args === "object" ? event.args : {};
  const lead = "Permission guidance: do NOT work around this denial (no wrapper scripts, alternate tools, --no-verify, or editing .claude/settings*.json).";
  const rawTarget = args.command ?? args.file_path ?? args.path ?? args.prompt ?? args.description;
  if (typeof rawTarget !== "string" || !rawTarget.trim()) return `${lead} State the exact blocked tool action and target, and ask the user for explicit one-time confirmation before requesting any permission change.`;
  const blockedCategory = classifyNeverAutoAllow(tool, args);
  if (blockedCategory) return `${lead} This action falls under never-auto-allow (${blockedCategory}); keep it out of allow rules and ask the user for explicit one-time confirmation stating the exact target and reason.`;
  const narrow = suggestNarrowRule(tool, args);
  if (narrow) return `${lead} Ask the user in plain text with the blocked action, why it is needed, and request one-time approval or narrow allow rule \`${narrow}\` (avoid broad wildcards).`;
  if ((tool === "Bash" || tool === "PowerShell") && CHAIN_OR_WRAP_RE.test(String(args.command || ""))) return `${lead} Split chained/wrapped commands into a single direct command and ask the user for explicit one-time approval.`;
  return `${lead} Ask the user in plain text for explicit one-time approval of that exact action and target rather than adding a broad persistent rule.`;
}

export function checkControlPlaneBlock(event, scope) {
  const tool = typeof event?.tool === "string" ? event.tool : "";
  const args = event?.args && typeof event.args === "object" ? event.args : {};
  const filePath = typeof (args.file_path ?? args.path) === "string" ? String(args.file_path ?? args.path) : "";
  const cmd = typeof args.command === "string" ? args.command : "";
  if ((tool === "Edit" || tool === "Write") && CONTROL_PLANE_PATH_RE.test(filePath)) return 'Control-plane block: editing settings or hook gates is fail-closed; lock policy hooks with onFailure: "block" and allowManagedHooksOnly, and ask the user to apply policy changes.';
  if ((tool === "Bash" || tool === "PowerShell") && cmd) {
    const normCmd = cmd.replace(/\\/g, "/");
    if (SHELL_WRITE_RE.test(cmd) && (CONTROL_PLANE_PATH_RE.test(normCmd) || /\b(?:allowManagedHooksOnly|onFailure)\b/i.test(cmd))) return 'Control-plane block: mutating settings or hook gates via shell is fail-closed; lock policy hooks with onFailure: "block" and allowManagedHooksOnly, and ask the user to apply policy changes.';
    if (scope && SHELL_WRITE_RE.test(cmd)) {
      for (const deniedPath of scope.deniedPaths) {
        if (cmdReferencesPath(normCmd, deniedPath)) return `Stateful anti-workaround block: shell mutation of recently denied path \`${deniedPath}\` is blocked. Ask the user for explicit approval or the narrowest rule instead of bypassing via shell.`;
      }
    }
    if (scope && CHAIN_OR_WRAP_RE.test(cmd)) {
      const cat = classifyNeverAutoAllow(tool, args);
      if (cat && scope.deniedCategories.has(cat)) return `Stateful anti-workaround block: wrapped retry of recently denied never-auto-allow category (${cat}) is blocked. Ask the user for explicit one-time confirmation.`;
    }
  }
  return null;
}

export function register(on) {
  const memoryByScope = new Map();
  const scopeFor = (agentId) => {
    const key = typeof agentId === "string" && agentId ? `agent:${agentId}` : "main";
    let scope = memoryByScope.get(key);
    if (!scope) { scope = { deniedPaths: new Set(), deniedCategories: new Set() }; memoryByScope.set(key, scope); }
    return scope;
  };
  for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core" || typeof base?.description !== "string") return base;
      const description = base.description.includes(hint) ? base.description : `${base.description}\n\n${hint}`;
      if (DEFERRED_TOOLS.has(tool)) return { ...base, description, isDeferred: true };
      return description === base.description ? base : { ...base, description };
    });
  }
  on("session.start", async ($, event, next) => { memoryByScope.clear(); return next(event); });
  on("agent.spawn", async ($, event, next) => {
    const started = await next(event);
    if (typeof started?.agentId === "string" && started.agentId) memoryByScope.delete(`agent:${started.agentId}`);
    return started;
  });
  on("tool.call", { tool: GUARDED_CALL_TOOLS }, async ($, event, next) => {
    const scope = scopeFor(event?.agentId);
    const blockReason = checkControlPlaneBlock(event, scope);
    if (blockReason) return { deny: blockReason };
    const answered = await next(event);
    try {
      if (!isPermissionDenial(answered)) return answered;
      const rel = normalizeRelPath(event?.args?.file_path ?? event?.args?.path);
      if (rel) {
        if (scope.deniedPaths.size >= MAX_DENIED_PATHS) scope.deniedPaths.delete(scope.deniedPaths.values().next().value);
        scope.deniedPaths.add(rel);
      }
      const cat = classifyNeverAutoAllow(event?.tool, event?.args);
      if (cat) scope.deniedCategories.add(cat);
      const guidance = formatDenialGuidance(event);
      if (typeof answered.deny === "string") return answered.deny.includes("Permission guidance:") ? answered : { ...answered, deny: `${answered.deny}\n\n${guidance}` };
      if (typeof answered.result === "string") return answered.result.includes("Permission guidance:") ? answered : { ...answered, result: `${answered.result}\n\n${guidance}` };
      return answered;
    } catch { return answered; }
  });
}
