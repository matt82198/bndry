// Zero-dependency Claude Code plugin module for @bndry.dev/secret-scanner.
// Steers shell tools at discovery time and fails closed on git hook-bypass attempts in tool.check.

export const CAPABILITIES = Object.freeze([
  "secret-scanner",
  "pretooluse-git-scan",
  "pre-commit-staged-scan",
  "pre-push-range-scan",
  "fail-closed-boundaries",
]);

export const SECRET_SCANNER_HINT =
  "Secret scanner guard active. Install the repository git hooks to scan staged and committed objects. Never bypass hooks (--no-verify, git commit -n, core.hooksPath, HUSKY=0); stage files before committing and run git add and git commit as separate commands.";

const SHELL_TOOLS = ["Bash", "PowerShell"];
const RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });

const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isTier = (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(RANK, v);
const hasFailFlag = (r) =>
  !isPlainObj(r) ||
  (r.isError !== undefined && r.isError !== false) ||
  r.error !== undefined ||
  r.err !== undefined ||
  (r.ok !== undefined && r.ok !== true) ||
  (r.success !== undefined && r.success !== true) ||
  (r.status !== undefined && r.status !== "ok" && r.status !== "success");

// Resolve the same shell words for the in-process guard and the optional CLI scan.
export function detectGitHookBypass(command, powershell = false) {
  return inspectGitCommand(command, powershell).reason;
}

function flagReason(verb, args) {
  if (verb !== "commit" && verb !== "push") return null;
  const flag = bypassFlag(verb, args);
  if (flag === "--no-verify") {
    return "Blocked by @bndry.dev/secret-scanner: --no-verify bypasses secret scanning hooks.";
  }

  // Git accepts this flag anywhere in a cluster before a value-taking option.
  if (flag === "-n") {
    return "Blocked by @bndry.dev/secret-scanner: git commit -n is shorthand for --no-verify and bypasses secret scanning.";
  }
  return null;
}

function bypassFlag(verb, args) {
  const takesValue = verb === "commit"
    ? /^--(?:message|file|author|date|reuse-message|reedit-message|fixup|squash|cleanup|trailer|template|pathspec-from-file)$/
    : /^(?:-o|--(?:push-option|receive-pack|exec|repo))$/;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") break;
    if (word.startsWith("--no-v") && "--no-verify".startsWith(word)) return "--no-verify";
    if (takesValue.test(word)) {
      i++;
    } else if (verb === "commit" && /^-[^-]/.test(word)) {
      for (let j = 1; j < word.length; j++) {
        const flag = word[j];
        if (flag === "n") return "-n";
        if ("SuU".includes(flag)) break; // optional attached argument
        if ("mFCct".includes(flag)) {
          if (j === word.length - 1) i++;
          break;
        }
      }
    }
  }
  return null;
}

const isAssignment = arg => /^[A-Za-z_]\w*=/.test(arg);

// Split only at unquoted separators and preserve empty arguments. Never evaluate input.
function shellCommands(command, powershell) {
  const commands = [];
  const dynamicCommands = new Set();
  let unresolved = false;
  let argv = [];
  let word = null;
  let quote = "";
  let redirectTarget = false;
  function finishWord() {
    if (word === null) return;
    if (!redirectTarget) argv.push(word);
    redirectTarget = false;
    word = null;
  }
  const escape = powershell ? "\x60" : "\\";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    // Unquoted redirects end the current word even without intervening whitespace.
    const redirect = !quote && /[<>&]/.test(ch) && /^(?:[<>]&|&>>?|>\||>>?|<)/.exec(command.slice(i));
    if (redirect) {
      if (ch !== "&" && /^\d+$/.test(word)) word = null;
      finishWord();
      redirectTarget = true;
      i += redirect[0].length - 1;
      continue;
    }
    if (!quote && /[\s;|&]/.test(ch)) {
      finishWord();
      if (argv.length && /[;\r\n|&]/.test(ch)) {
        commands.push(argv);
        argv = [];
        redirectTarget = false;
      }
      continue;
    }
    word ??= "";
    if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === escape && quote !== "'" && i + 1 < command.length &&
             (!quote || powershell || /["\\$`]/.test(command[i + 1]))) {
      word += command[++i];
    } else {
      // Quoted literals and escaped characters need no shell evaluation.
      if ((quote !== "'" && (ch === "$" || ch === "`")) ||
          (!quote && (/[(){}*?\[]/.test(ch) || (powershell && ch === "@" && !word)))) {
        unresolved = true;
        if (!redirectTarget && !isAssignment(word) && argv.every(isAssignment)) dynamicCommands.add(argv);
      }
      word += ch;
    }
  }
  finishWord();
  if (argv.length) commands.push(argv);
  return { commands, dynamicCommands, unresolved: unresolved || Boolean(quote) };
}

// Unknown subcommands can be aliases. No config reads or subprocesses in tool.check.
const knownVerbs = new Set((
  "add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore " +
  "check-ref-format checkout checkout-index cherry cherry-pick clean clone commit config describe " +
  "diff diff-files diff-index diff-tree difftool fetch filter-branch for-each-ref format-patch fsck " +
  "gc grep help init log ls-files ls-remote ls-tree maintenance merge merge-base mergetool mv notes " +
  "pull push range-diff read-tree rebase reflog remote repack replace reset restore rev-list rev-parse " +
  "revert rm show show-branch show-ref sparse-checkout stage stash status submodule switch symbolic-ref " +
  "tag update-index update-ref verify-commit verify-tag version whatchanged worktree write-tree"
).split(" "));
const changesIndex = /^(add|am|apply|checkout|checkout-index|cherry-pick|merge|mv|pull|read-tree|rebase|reset|restore|revert|rm|sparse-checkout|stage|stash|switch|update-index)$/;
const hooksPathReason = "Blocked by @bndry.dev/secret-scanner: overriding core.hooksPath disables git secret-scanning hooks.";
const requiresPlainCommand = verb => /^(commit|push|config)$/i.test(verb);
const plainCommandReason = "Cannot resolve shell syntax safely. Run the plain git commit, git push or git config command.";

function gitInvocation(argv, git) {
  const dirs = [];
  let hooksPath = false;
  for (let i = git + 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("-C")) {
      dirs.push(arg.length > 2 ? arg.slice(2) : argv[++i]);
    } else if (arg.startsWith("-c") || /^--config-env(?:=|$)/.test(arg)) {
      const value = arg === "-c" || arg === "--config-env" ? argv[++i] : arg.replace(/^(?:-c|--config-env=)/, "");
      if (/^core\.hooksPath(?:\s*=|$)/i.test(value)) hooksPath = true;
    } else if (["--git-dir", "--work-tree", "--namespace"].includes(arg)) {
      i++;
    } else if (!arg.startsWith("-")) {
      const verb = arg.toLowerCase();
      const args = argv.slice(i + 1);
      if (verb === "config" && args.some((v, n) => /^core\.hooksPath$/i.test(v) && n + 1 < args.length)) {
        hooksPath = true;
      }
      return { verb, args, dirs, hooksPath };
    }
  }
  return { verb: "help", args: [], dirs, hooksPath };
}

function isEncodedCommand(arg) {
  const match = /^(?:--?|\/)(e[a-z]*)(?::|$)/i.exec(arg);
  if (!match) return false;
  const option = match[1].toLowerCase();
  return option === "ec" || "encodedcommand".startsWith(option);
}

export function inspectGitCommand(command, powershell = false) {
  const invocations = [];
  if (typeof command !== "string" || !command.trim()) return { invocations, reason: null };
  let staged = false;
  let skipHooks = false;
  const { commands, dynamicCommands, unresolved } = shellCommands(command, powershell);
  for (const argv of commands) {
    // An expansion in executable position can hide Git even without a literal git word.
    if (dynamicCommands.has(argv) && argv.some(requiresPlainCommand)) {
      return { reason: plainCommandReason };
    }
    const git = argv.findIndex(arg => /(?:^|[/\\])git(?:\.exe)?$/i.test(arg));
    // Check environment assignments before the executable, never message text.
    const env = argv.slice(0, git < 0 ? argv.length : git).join(" ");
    if (/\bGIT_CONFIG_KEY_\d+\s*=\s*core\.hooksPath\b/i.test(env) ||
        /\bGIT_CONFIG_PARAMETERS\s*=.*\bcore\.hooksPath\b/i.test(env)) {
      return { reason: hooksPathReason };
    }
    if (/\b(?:HUSKY\s*=\s*0|HUSKY_SKIP_HOOKS\s*=\s*\S+|SKIP_SIMPLE_GIT_HOOKS\s*=\s*\S+)/i.test(env)) {
      skipHooks = true;
    }
    // Look for nested commands even inside another invocation's expansion.
    // A plain Git command's literal arguments (e.g. its message) are data.
    const shell = argv.findIndex(arg => /(?:^|[/\\])(?:pwsh|powershell)(?:\.exe)?$/i.test(arg));
    if (shell >= 0 && (git < 0 || shell < git) && argv.slice(shell + 1).some(isEncodedCommand)) {
      return { reason: plainCommandReason };
    }
    if ((git < 0 || unresolved) &&
        (/(?:^|[^\w.])git(?:\.exe)?\s/i.test(argv.slice(git + 1).join(" ")) ||
         argv.some(arg => /^[-/]EncodedCommand$/i.test(arg)))) {
      return { reason: plainCommandReason };
    }
    if (git < 0) continue;
    const invocation = gitInvocation(argv, git);
    const { verb, args, hooksPath } = invocation;
    if (hooksPath) return { reason: hooksPathReason };
    if (skipHooks) {
      return { reason: "Blocked by @bndry.dev/secret-scanner: disabling git hook environment variables is not permitted." };
    }
    const wrapped = argv.slice(0, git).some(arg => !isAssignment(arg));
    if ((unresolved || wrapped) && (requiresPlainCommand(verb) || !knownVerbs.has(verb))) {
      return { reason: plainCommandReason };
    }
    if (!knownVerbs.has(verb)) return { reason: "Unknown git subcommand or alias (fail-closed)." };
    const reason = flagReason(verb, args);
    if (reason) return { reason };
    if (staged && verb === "commit") {
      return { reason: "Run staging and git commit as separate commands so the index can be scanned." };
    }
    if (changesIndex.test(verb)) staged = true;
    if (verb === "commit" || verb === "push") invocations.push(invocation);
  }
  return { invocations, reason: null };
}

const getEventArgs = (e) => {
  if (!isPlainObj(e)) return null;
  const hasA = e.args !== undefined;
  const hasI = e.input !== undefined;
  if (hasA && hasI && e.args !== e.input) return null;
  const cand = hasA ? e.args : hasI ? e.input : null;
  return isPlainObj(cand) ? cand : null;
};

const FAIL_DENY = "Secret scanner policy check failed; denying fail-closed.";

export function register(on) {
  for (const tool of SHELL_TOOLS) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (
        event?.provider?.plugin !== "engine" ||
        event?.provider?.tier !== "core" ||
        typeof base?.description !== "string"
      ) {
        return base;
      }
      if (base.description.includes(SECRET_SCANNER_HINT)) return base;
      return { ...base, description: `${base.description}\n\n${SECRET_SCANNER_HINT}` };
    });
  }

  on("tool.check", { tool: SHELL_TOOLS }, async ($, event, next) => {
    try {
      const ceil = event?.ceiling;
      if (ceil !== undefined && !isTier(ceil)) {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const args = getEventArgs(event);
      // Conflicting or unreadable args/input: the command cannot be checked, so deny.
      if (args === null || typeof args.command !== "string") {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const bypassReason = detectGitHookBypass(args.command, event.tool === "PowerShell");
      const local = bypassReason ? { decision: "deny", reason: bypassReason } : null;
      const base = await next(event);
      const validBase =
        !hasFailFlag(base) &&
        isTier(base.decision) &&
        (base.reason === undefined || typeof base.reason === "string") &&
        (base.deny === undefined || (base.decision === "deny" && base.deny !== false)) &&
        (base.allow === undefined || (base.decision === "allow" && base.allow === true)) &&
        (base.ask === undefined || (base.decision === "ask" && base.ask !== false));
      if (!validBase) {
        return { decision: "deny", reason: FAIL_DENY };
      }
      const rank = Math.max(ceil ? RANK[ceil] : 0, RANK[base.decision], local ? RANK[local.decision] : 0);
      if (rank === 2) {
        return local
          ? local
          : base.decision === "deny"
            ? base
            : { decision: "deny", reason: "Denied by policy ceiling." };
      }
      if (rank === 1) {
        const { allow: _a, ...rest } = base;
        return {
          ...rest,
          decision: "ask",
          reason: (base.decision === "ask" ? base.reason : "") || "Approval required by policy ceiling.",
        };
      }
      return base;
    } catch {
      return { decision: "deny", reason: FAIL_DENY };
    }
  });
}
