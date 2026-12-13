// Portable permission governance plugin for Claude Code (zero deps, air-gapped, repo-generic).

export const CAPABILITIES = Object.freeze([
  "permission-tiers",
  "narrow-allowlists",
  "never-auto-allow",
  "denial-request-coach",
]);

export const NEVER_AUTO_ALLOW = Object.freeze([
  "deploys",
  "spend",
  "deletes",
  "external-messages",
  "credentials",
]);

export const SHELL_PERMISSIONS_HINT = [
  "Permissions (allow / ask / deny; deny wins fail-closed):",
  "keep allow narrow and prefix-matchable (e.g. Bash(npm test), Bash(git diff *)) rather than broad wildcards (Bash(*), Bash(python *)) or wrappers (eval, sh -c, $()).",
  "Never auto-allow deploys, spend, deletes, external messages, credentials, or edits to .claude/settings*.json / hook gates — keep those on ask or deny.",
  "On any permission or hook denial, never work around it: state the blocked action, why it is needed, and ask the user for one-time approval or the narrowest rule.",
].join(" ");

export const FILE_PERMISSIONS_HINT = [
  "File permissions: prefer narrow workspace globs (e.g. Edit(src/**)) over repo-wide wildcards;",
  "never read/write credentials (.env*, keys, tokens) or edit .claude/settings*.json / hook gates to self-grant permissions;",
  "on denial, ask the user instead of writing files through a shell.",
].join(" ");

export const DELEGATION_PERMISSIONS_HINT = [
  "Delegation permissions: subagents inherit session boundaries — scope tasks to least-privilege paths/commands,",
  "never instruct a subagent to bypass a denial or auto-run never-auto-allow actions (deploys, spend, deletes, external messages, credentials),",
  "and surface blocked permission requests to the user with the narrowest rule candidate.",
].join(" ");

const DESCRIBE_HINTS = {
  Bash: SHELL_PERMISSIONS_HINT,
  PowerShell: SHELL_PERMISSIONS_HINT,
  Edit: FILE_PERMISSIONS_HINT,
  Write: FILE_PERMISSIONS_HINT,
  Agent: DELEGATION_PERMISSIONS_HINT,
  Task: DELEGATION_PERMISSIONS_HINT,
};

const DEFERRED_TOOLS = new Set(["Agent", "Task"]);
const GUARDED_CALL_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "Read", "Agent", "Task"];
const INTERPRETERS = new Set([
  "python", "python3", "node", "npx", "ruby", "perl", "sh", "bash", "zsh", "pwsh", "powershell",
]);

const DENIAL_RESULT_RE =
  /\b(?:permission|denied|not allowed|disallowed|blocked by (?:hook|permission|policy)|pretooluse|approval required|auto-allow|sandbox)\b/i;
const CHAIN_OR_WRAP_RE = /[;&|`]|&&|\|\||\$\(|\beval\b|\b(?:sh|bash|zsh|pwsh|powershell)\s+-c\b/i;
const UNSAFE_PATH_RE = /^[\\/]|^[A-Za-z]:|~\/|\/Users\/|\/home\/|\.\./i;
const CREDENTIAL_RE =
  /(?:^|[\\/\s"'])\.env(?:\.|$|[\s"'])|\.(?:pem|key)\b|\bid_rsa\b|\bcredentials?\b|\.claude[\\/](?:settings[^\\/\s]*\.json|hooks\b)/i;
const DEPLOY_RE =
  /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+(?:install|upgrade)|npm\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create)\b/i;
const SPEND_RE = /--confirm-spend|\b(?:aws\s+ec2\s+run-instances|gcloud\s+[^\n]*\bcreate\b|stripe\s+charges)\b/i;
const DELETE_RE =
  /\b(?:rm\s+-[^\n]*r[^\n]*f|rm\s+-[^\n]*f[^\n]*r|remove-item\b[^\n]*-recurse|git\s+push\b[^\n]*--force|git\s+reset\s+--hard|git\s+clean\s+-[^\n]*f|drop\s+(?:table|database))\b/i;
const EXTERNAL_MSG_RE =
  /\b(?:sendmail|gh\s+(?:pr\s+merge|issue\s+comment|pr\s+comment))\b|\bcurl\b[^\n]*(?:slack|discord|webhook|mail)/i;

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
    const rawTokens = cmd.split(/\s+/);
    let idx = 0;
    while (idx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx])) idx += 1;
    const tokens = rawTokens.slice(idx);
    if (!tokens.length || tokens.some((t) => UNSAFE_PATH_RE.test(t))) return null;
    const [bin, sub, third] = tokens;
    if (!/^[A-Za-z0-9._-]+$/.test(bin)) return null;
    const lowerBin = bin.toLowerCase();
    if (INTERPRETERS.has(lowerBin)) {
      if ((lowerBin === "python" || lowerBin === "python3") && sub === "-m" && (third === "unittest" || third === "pytest")) {
        return `${tool}(${bin} -m ${third} *)`;
      }
      if (lowerBin === "node" && sub === "--test") return `${tool}(node --test *)`;
      return null;
    }
    if (sub && /^[A-Za-z0-9._/-]+$/.test(sub)) {
      return tokens.length > 2 ? `${tool}(${bin} ${sub} *)` : `${tool}(${bin} ${sub})`;
    }
    return tokens.length === 1 ? `${tool}(${bin})` : null;
  }
  if (tool === "Edit" || tool === "Write" || tool === "Read") {
    const raw = typeof (args?.file_path ?? args?.path) === "string" ? String(args.file_path ?? args.path).trim() : "";
    const norm = raw.replace(/\\/g, "/");
    if (!norm || /\s/.test(norm) || UNSAFE_PATH_RE.test(norm)) return null;
    const slash = norm.indexOf("/");
    return slash > 0 ? `${tool}(${norm.slice(0, slash)}/**)` : `${tool}(${norm})`;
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
  const lead =
    "Permission guidance: do NOT work around this denial (no wrapper scripts, alternate tools, --no-verify, or editing .claude/settings*.json).";
  const blockedCategory = classifyNeverAutoAllow(tool, args);
  if (blockedCategory) {
    return `${lead} This action falls under never-auto-allow (${blockedCategory}); keep it out of allow rules and ask the user for explicit one-time confirmation stating the exact target and reason.`;
  }
  const narrow = suggestNarrowRule(tool, args);
  if (narrow) {
    return `${lead} Ask the user in plain text with the blocked action, why it is needed, and request one-time approval or narrow allow rule \`${narrow}\` (avoid broad wildcards).`;
  }
  return `${lead} Split chained/wrapped commands into a single direct command and ask the user for one-time approval or the narrowest prefix rule (avoid broad wildcards).`;
}

export function register(on) {
  for (const [tool, hint] of Object.entries(DESCRIBE_HINTS)) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core") return base;
      if (typeof base?.description !== "string") return base;
      const description = base.description.includes(hint) ? base.description : `${base.description}\n\n${hint}`;
      if (DEFERRED_TOOLS.has(tool)) return { ...base, description, isDeferred: true };
      return description === base.description ? base : { ...base, description };
    });
  }

  on("tool.call", { tool: GUARDED_CALL_TOOLS }, async ($, event, next) => {
    const answered = await next(event);
    try {
      if (!isPermissionDenial(answered)) return answered;
      const guidance = formatDenialGuidance(event);
      if (typeof answered.deny === "string") {
        if (answered.deny.includes("Permission guidance:")) return answered;
        return { ...answered, deny: `${answered.deny}\n\n${guidance}` };
      }
      if (typeof answered.result === "string") {
        if (answered.result.includes("Permission guidance:")) return answered;
        return { ...answered, result: `${answered.result}\n\n${guidance}` };
      }
      return answered;
    } catch {
      return answered;
    }
  });
}
