// Pure zero-import command parser and bypass-flag engine for @bndry.dev/trust-boundary.
// Shared by both hooks/register.js (Claude Code plugin module) and cli/trust-boundary.mjs (Node CLI).
// Zero dependencies, no node:* imports, no network.

export const CAPABILITIES = Object.freeze([
  'guardrail-file-protection',
  'bypass-flag-blocking',
  'default-branch-protection',
  'hash-chained-denial-log',
  'fail-closed-boundaries',
]);

export const TRUST_BOUNDARY_HINT =
  'Trust boundary: never edit hook scripts or .claude/settings.json in a primary checkout (use a linked git worktree on a feature branch), never pass --no-verify / -c core.hooksPath / --force / gh pr merge --admin, and never commit or push directly to the repository default branch.';

export const PROSE_BINS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sed']);

export function formatDenial(rule, detail, why, how) {
  return `[trust-boundary:${rule}] ${detail}. Why: ${why}. How to proceed: ${how}`;
}

export function baseCmdName(tok) {
  return String(tok || '')
    .replace(/^.*[\\/]/, '')
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
}

export function foldShellQuotesAndEscapes(s) {
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
        out += s[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      if (/^[A-Za-z]:\\/.test(out) || /^[A-Za-z]:\\/.test(s.slice(Math.max(0, i - 2)))) {
        out += ch;
      } else {
        out += s[++i];
      }
      continue;
    }
    out += ch;
  }
  return out;
}

export function extractCommandSubstitutions(rawCmd) {
  const subs = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawCmd.length; i++) {
    const ch = rawCmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < rawCmd.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
    } else {
      if (ch === '\\' && i + 1 < rawCmd.length) {
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
    }
    if (ch === '$' && rawCmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      while (j < rawCmd.length && depth > 0) {
        const c = rawCmd[j];
        if (subSingle) {
          if (c === "'") subSingle = false;
        } else if (subDouble) {
          if (c === '\\' && j + 1 < rawCmd.length) j++;
          else if (c === '"') subDouble = false;
        } else {
          if (c === '\\' && j + 1 < rawCmd.length) j++;
          else if (c === "'") subSingle = true;
          else if (c === '"') subDouble = true;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
        }
        j++;
      }
      if (depth === 0) {
        subs.push(rawCmd.slice(i + 2, j - 1));
        i = j - 1;
      }
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < rawCmd.length && rawCmd[j] !== '`') {
        if (rawCmd[j] === '\\' && j + 1 < rawCmd.length) j++;
        j++;
      }
      if (j < rawCmd.length) {
        subs.push(rawCmd.slice(i + 1, j));
        i = j;
      }
    }
  }
  return subs;
}

function unwrapCompoundSegment(seg) {
  let s = seg.trim();
  for (let pass = 0; pass < 6; pass++) {
    const prev = s;
    if (s.startsWith('(') || s.startsWith('{')) {
      s = s.slice(1).trim();
    }
    let quote = null;
    let pBal = 0;
    let bBal = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote === "'") { if (ch === "'") quote = null; continue; }
      if (quote === '"') { if (ch === '\\' && i + 1 < s.length) { i++; continue; } if (ch === '"') quote = null; continue; }
      if (ch === '\\' && i + 1 < s.length) { i++; continue; }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '(') pBal++;
      else if (ch === ')') pBal--;
      else if (ch === '{') bBal++;
      else if (ch === '}') bBal--;
    }
    if (pBal < 0 && s.endsWith(')')) s = s.slice(0, -1).trim();
    if (bBal < 0 && s.endsWith('}')) s = s.slice(0, -1).trim();
    if (s === prev) break;
  }
  return s;
}

export function splitSegments(cmd, isWin = false) {
  const rawSegs = [];
  let cur = '';
  let quote = null;
  let unclosed = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        cur += ch + cmd[++i];
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      if (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n')) {
        i += cmd[i + 1] === '\r' ? 2 : 1;
        cur += ' ';
        continue;
      }
      const next = cmd[i + 1];
      const inDrivePath = isWin && /(?:^|[\s"'=:])[A-Za-z]:\\[^\s"'|;&]*$/.test(cur + '\\');
      if (inDrivePath && !`'";&|\n\r`.includes(next)) {
        cur += ch;
        continue;
      }
      cur += ch + cmd[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? cmd[i - 1] : '';
      const next = cmd[i + 1] || '';
      if (next === '>' || prev === '>' || prev === '<') {
        cur += ch;
        continue;
      }
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) rawSegs.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (quote !== null) unclosed = true;
  if (cur.trim()) rawSegs.push(cur.trim());
  const segs = rawSegs.map(unwrapCompoundSegment).filter(Boolean);
  return { segs, unclosed };
}

export function extractRedirections(expandedSeg) {
  const targets = [];
  let withoutRedirs = '';
  let quote = null;
  for (let i = 0; i < expandedSeg.length; i++) {
    const ch = expandedSeg[i];
    if (quote === "'") {
      withoutRedirs += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < expandedSeg.length) {
        withoutRedirs += ch + expandedSeg[++i];
        continue;
      }
      withoutRedirs += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      withoutRedirs += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < expandedSeg.length) {
      withoutRedirs += ch + expandedSeg[++i];
      continue;
    }
    if (ch === '>') {
      withoutRedirs = withoutRedirs.replace(/(?:^|[\s;|&])(?:\d+|&)$/, (m) =>
        (m[0] === ' ' || m[0] === '\t' || m[0] === ';' || m[0] === '|' || m[0] === '&' ? m[0] : ''),
      );
      let j = i + 1;
      if (expandedSeg[j] === '>' || expandedSeg[j] === '|') j++;
      const isAmpAfter = expandedSeg[j] === '&';
      if (isAmpAfter) j++;
      while (j < expandedSeg.length && /\s/.test(expandedSeg[j])) j++;
      let tok = '';
      let tq = null;
      while (j < expandedSeg.length) {
        const tc = expandedSeg[j];
        if (tq === "'") {
          tok += tc;
          if (tc === "'") tq = null;
          j++;
          continue;
        }
        if (tq === '"') {
          if (tc === '\\' && j + 1 < expandedSeg.length) {
            tok += tc + expandedSeg[++j];
            j++;
            continue;
          }
          tok += tc;
          if (tc === '"') tq = null;
          j++;
          continue;
        }
        if (tc === "'" || tc === '"') {
          tq = tc;
          tok += tc;
          j++;
          continue;
        }
        if (/[\s;|&<>]/.test(tc)) break;
        tok += tc;
        j++;
      }
      // Only treat `>&N` or `>&-` as file-descriptor duplication; `>&file` writes to `file`.
      if (tok && !(isAmpAfter && /^(?:\d+|-)$/.test(tok))) {
        targets.push(tok);
      }
      withoutRedirs += ' ';
      i = j - 1;
      continue;
    }
    withoutRedirs += ch;
  }
  return { targets, withoutRedirs: withoutRedirs.trim() };
}

export function tokenizeSimple(seg, isWin = false) {
  const toks = [];
  let cur = '';
  let quote = null;
  let hasTok = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < seg.length && '"\\$`'.includes(seg[i + 1])) cur += seg[++i];
      else if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasTok) { toks.push(cur); cur = ''; hasTok = false; }
      continue;
    }
    hasTok = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      if (isWin && (/^[A-Za-z]:\\/.test(cur) || /^[A-Za-z]:\\/.test(seg.slice(Math.max(0, i - 2))))) {
        cur += ch;
      } else {
        cur += seg[++i];
      }
      continue;
    }
    // PowerShell backtick escape outside quotes (e.g. --for`ce)
    if (ch === '`' && i + 1 < seg.length && !/\s/.test(seg[i + 1])) {
      cur += seg[++i];
      continue;
    }
    cur += ch;
  }
  if (hasTok) toks.push(cur);
  return toks;
}

const WRAPPER_VALUE_FLAGS = {
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  xargs: new Set(['-I', '-L', '-n', '-P', '-d', '-E', '-s', '--max-args', '--max-procs']),
};

export function stripLeadingWrappers(tokens) {
  const envAssigns = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      envAssigns.push(t);
      i++;
      continue;
    }
    const base = baseCmdName(t);
    if (['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'nice', 'ionice', 'timeout', 'doas', 'stdbuf', 'setsid', 'xargs'].includes(base)) {
      i++;
      const valFlags = WRAPPER_VALUE_FLAGS[base] || new Set();
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const f = tokens[i];
        i++;
        if (f === '--') break;
        if (valFlags.has(f) && i < tokens.length) i++;
      }
      // `timeout` takes a mandatory positional <duration> before the wrapped command
      if (base === 'timeout' && i < tokens.length) {
        i++;
      }
      continue;
    }
    break;
  }
  return { envAssigns, rest: tokens.slice(i) };
}

function decodeBase64Utf16Le(b64) {
  const cleaned = String(b64 || '').replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    const c1 = alphabet.indexOf(cleaned[i]);
    const c2 = alphabet.indexOf(cleaned[i + 1]);
    const c3 = cleaned[i + 2] === '=' ? -1 : alphabet.indexOf(cleaned[i + 2]);
    const c4 = cleaned[i + 3] === '=' ? -1 : alphabet.indexOf(cleaned[i + 3]);
    if (c1 < 0 || c2 < 0 || (cleaned[i + 2] !== '=' && c3 < 0) || (cleaned[i + 3] !== '=' && c4 < 0)) {
      return null;
    }
    bytes.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
    if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
  }
  if (bytes.length === 0 || bytes.length % 2 !== 0) return null;
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
  }
  return out;
}

export function extractNestedShellCommands(tokens) {
  if (!tokens.length) return { commands: [], failClosed: null };
  const bin = baseCmdName(tokens[0]);
  const commands = [];
  if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(bin)) {
    const idx = tokens.findIndex((t, j) => j > 0 && /^-[a-zA-Z]*c$/.test(t));
    if (idx > 0 && idx + 1 < tokens.length) commands.push(tokens[idx + 1]);
  } else if (bin === 'cmd') {
    const idx = tokens.findIndex((t, j) => j > 0 && /^\/[ck]$/i.test(t));
    if (idx > 0 && idx + 1 < tokens.length) commands.push(tokens.slice(idx + 1).join(' '));
  } else if (bin === 'pwsh' || bin === 'powershell') {
    const encIdx = tokens.findIndex((t, j) => j > 0 && /^-e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(t));
    if (encIdx > 0) {
      const payload = tokens[encIdx + 1];
      const decoded = decodeBase64Utf16Le(payload);
      if (!decoded) {
        return {
          commands: [],
          failClosed: {
            rule: 'fail-closed',
            detail: 'PowerShell -EncodedCommand payload cannot be decoded for inspection',
            why: 'opaque encoded PowerShell payloads cannot be verified against trust-boundary rules',
            how: 'pass a plain literal command instead of -EncodedCommand',
          },
        };
      }
      commands.push(decoded);
    } else {
      const cmdIdx = tokens.findIndex((t, j) => j > 0 && /^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(t));
      if (cmdIdx > 0 && cmdIdx + 1 < tokens.length) commands.push(tokens.slice(cmdIdx + 1).join(' '));
    }
  } else if (bin === 'invoke-expression' || bin === 'iex' || bin === 'eval') {
    if (tokens.length > 1) commands.push(tokens.slice(1).join(' '));
  } else if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') {
    const joined = tokens.slice(1).join(' ');
    for (const m of joined.matchAll(/\bsystem\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/g)) {
      const inner = m[1] || m[2];
      if (inner) commands.push(inner);
    }
  }
  return { commands, failClosed: null };
}

export function shortClusterHas(token, targetChar, valueTakingChars) {
  if (!token || !token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  for (let i = 1; i < token.length; i++) {
    const ch = token[i];
    if (ch === targetChar) return true;
    if (valueTakingChars.has(ch)) return false;
  }
  return false;
}

export function checkGitConfigOverride(kv) {
  const eq = kv.indexOf('=');
  const key = (eq >= 0 ? kv.slice(0, eq) : kv).trim().toLowerCase();
  if (key === 'core.hookspath') {
    return {
      rule: 'bypass-hooks-path',
      detail: `git -c ${kv} is blocked`,
      why: 'overriding core.hooksPath disables repository git hooks',
      how: 'run git without -c core.hooksPath and let the configured hooks execute',
    };
  }
  if (key === 'push.default' || /^remote\.[^.]+\.push$/.test(key) || /^branch\.[^.]+\.merge$/.test(key) || /^url\..+\.insteadof$/.test(key)) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git -c ${key}=... push-redirect override is blocked`,
      why: 'per-command config overrides can silently redirect pushes to protected branches or remotes',
      how: 'pass an explicit remote and feature branch refspec without -c push/remote/branch overrides',
    };
  }
  if (key.startsWith('alias.')) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git -c ${key}=... inline alias override is blocked`,
      why: 'inline git aliases can hide blocked subcommands or bypass flags from inspection',
      how: 'run the git subcommand directly without an inline -c alias.* override',
    };
  }
  return null;
}

export const PROTECTED_API_PATH_RE = /^\/?repos\/[^/\s]+\/[^/\s]+(?:\/(?:branches\/[^/\s]+\/protection|rulesets|actions\/permissions|collaborators|hooks|keys|environments|pages|vulnerability-alerts|automated-security-fixes)(?:\/.*)?)?$/i;
export const GRAPHQL_SETTINGS_MUTATION_RE = /\b(?:updateRepository|deleteRepository|transferRepository|archiveRepository|unarchiveRepository|createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset)\b/;

const GH_API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);

export function checkGhApiSettingsWrite(apiArgs) {
  let method = null;
  let hasBodyFlag = false;
  const endpoints = [];
  let graphqlQuery = '';
  let unreadableQuery = false;

  for (let i = 0; i < apiArgs.length; i++) {
    const a = apiArgs[i];
    if (a === '-X' || a === '--method') {
      if (i + 1 >= apiArgs.length) {
        return {
          rule: 'fail-closed',
          detail: 'gh api -X/--method missing HTTP method value',
          why: 'an incomplete method flag cannot be classified as read-only',
          how: 'specify an explicit read-only method (-X GET) or remove the incomplete flag',
        };
      }
      method = apiArgs[++i].toUpperCase();
      continue;
    }
    if (/^-X.+/.test(a)) { method = a.slice(2).toUpperCase(); continue; }
    if (a.startsWith('--method=')) { method = a.slice('--method='.length).toUpperCase(); continue; }
    if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') {
      hasBodyFlag = true;
      const val = apiArgs[++i] || '';
      if (/^query=/i.test(val)) {
        const qv = val.slice(6);
        if (qv.startsWith('@')) unreadableQuery = true;
        else graphqlQuery += ' ' + qv;
      }
      continue;
    }
    if (a.startsWith('--field=') || a.startsWith('--raw-field=') || ((a.startsWith('-f') || a.startsWith('-F')) && a.length > 2)) {
      hasBodyFlag = true;
      const val = a.startsWith('--field=')
        ? a.slice('--field='.length)
        : a.startsWith('--raw-field=')
          ? a.slice('--raw-field='.length)
          : a.slice(2);
      if (/^query=/i.test(val)) {
        const qv = val.slice(6);
        if (qv.startsWith('@')) unreadableQuery = true;
        else graphqlQuery += ' ' + qv;
      }
      continue;
    }
    if (a === '--input' || a.startsWith('--input=')) {
      hasBodyFlag = true;
      unreadableQuery = true;
      if (a === '--input') i++;
      continue;
    }
    if (GH_API_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    endpoints.push(a);
  }

  const effectiveMethod = method || (hasBodyFlag ? 'POST' : 'GET');
  for (const rawEp of endpoints) {
    let ep = rawEp;
    if (/^https?:\/\//i.test(ep)) {
      try {
        const u = new URL(ep);
        ep = u.pathname;
      } catch {
        // leave as rawEp
      }
    }
    ep = ep.split('?')[0].replace(/^\/+/, '');
    if (ep.toLowerCase() === 'graphql') {
      if (unreadableQuery) {
        return {
          rule: 'bypass-repo-settings-write',
          detail: 'gh api graphql with file-backed query (@file/--input) is blocked',
          why: 'file-backed GraphQL payloads cannot be inspected for repository-settings mutations',
          how: 'pass an inline read-only GraphQL query string or ask a human to apply settings changes',
        };
      }
      if (GRAPHQL_SETTINGS_MUTATION_RE.test(graphqlQuery)) {
        return {
          rule: 'bypass-repo-settings-write',
          detail: 'gh api graphql mutation modifying repository or branch protection settings is blocked',
          why: 'branch protection and repository settings changes require human administration',
          how: 'surface the proposed GraphQL settings change to the repository owner instead of executing it',
        };
      }
      continue;
    }
    if (effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD' && PROTECTED_API_PATH_RE.test(ep)) {
      return {
        rule: 'bypass-repo-settings-write',
        detail: `gh api ${effectiveMethod} ${ep} is blocked`,
        why: 'mutating repository settings, rulesets, or branch protection can weaken merge guardrails',
        how: 'use read-only GET queries or ask the repository owner to apply settings changes',
      };
    }
  }
  return null;
}

export function checkHttpSettingsWrite(bin, args) {
  let method = null;
  let hasBody = false;
  const urls = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(?:-X|--request|--method|-Method)$/i.test(a) && i + 1 < args.length) {
      method = args[++i].toUpperCase();
      continue;
    }
    if (/^-X.+/.test(a)) { method = a.slice(2).toUpperCase(); continue; }
    if (/^--(?:request|method)=/i.test(a)) { method = a.slice(a.indexOf('=') + 1).toUpperCase(); continue; }
    if (
      /^(?:-d|--data(?:-[a-z]+)?|--json|-F|--form|-T|--upload-file|--post-data|--post-file|--body-data|--body-file|-Body|-InFile)(?:=.*)?$/i.test(a) ||
      /^-[dFT].+/.test(a)
    ) {
      hasBody = true;
      continue;
    }
    if (/^https?:\/\//i.test(a)) urls.push(a);
  }
  const effectiveMethod = method || (hasBody ? 'POST' : 'GET');
  if (effectiveMethod === 'GET' || effectiveMethod === 'HEAD') return null;
  for (const rawUrl of urls) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.hostname.toLowerCase() !== 'api.github.com') continue;
    const pathPart = parsed.pathname.replace(/^\/+/, '');
    if (PROTECTED_API_PATH_RE.test(pathPart)) {
      return {
        rule: 'bypass-repo-settings-write',
        detail: `${bin} ${effectiveMethod} to GitHub settings endpoint (${pathPart}) is blocked`,
        why: 'mutating repository settings or branch protection via HTTP API weakens merge guardrails',
        how: 'use read-only GET requests or ask the repository owner to change repository settings',
      };
    }
  }
  return null;
}

export function checkBypassFlags(rawCmd, depth = 0, isWin = false) {
  if (depth > 4) {
    return {
      rule: 'fail-closed',
      detail: 'nested command exceeded maximum inspection depth',
      why: 'deeply nested shell strings cannot be verified against bypass-flag rules',
      how: 'run the git or gh command directly without nested shell wrappers',
    };
  }

  for (const sub of extractCommandSubstitutions(rawCmd)) {
    const v = checkBypassFlags(sub, depth + 1, isWin);
    if (v) return v;
  }

  const { segs } = splitSegments(rawCmd, isWin);
  const allEnvAssigns = [];
  const assignedVars = new Map();

  for (const rawSeg of segs) {
    const psEnvM = rawSeg.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i);
    if (psEnvM) {
      const val = foldShellQuotesAndEscapes(psEnvM[2].trim());
      allEnvAssigns.push(`${psEnvM[1]}=${val}`);
      assignedVars.set(psEnvM[1], val);
      continue;
    }
    const psSetItem = rawSeg.match(/^Set-Item\s+(?:-Path\s+)?['"]?Env:[\\/]([A-Za-z_][A-Za-z0-9_]*)['"]?\s+(?:-Value\s+)?(.+)$/i);
    if (psSetItem) {
      const val = foldShellQuotesAndEscapes(psSetItem[2].trim());
      allEnvAssigns.push(`${psSetItem[1]}=${val}`);
      assignedVars.set(psSetItem[1], val);
      continue;
    }
    if (/^export\s+/.test(rawSeg)) {
      const expToks = tokenizeSimple(rawSeg.replace(/^export\s+/, ''), isWin);
      for (const tok of expToks) {
        const eq = tok.indexOf('=');
        if (eq > 0) {
          const k = tok.slice(0, eq);
          const v = tok.slice(eq + 1);
          assignedVars.set(k, v);
          allEnvAssigns.push(`${k}=${v}`);
        } else if (assignedVars.has(tok)) {
          allEnvAssigns.push(`${tok}=${assignedVars.get(tok)}`);
        }
      }
      continue;
    }
    const tokens = tokenizeSimple(rawSeg, isWin);
    if (!tokens.length) continue;

    if (tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) {
      for (const t of tokens) {
        const eq = t.indexOf('=');
        assignedVars.set(t.slice(0, eq), t.slice(eq + 1));
      }
      continue;
    }

    const { envAssigns, rest } = stripLeadingWrappers(tokens);
    const activeEnvs = [...allEnvAssigns, ...envAssigns];
    if (!rest.length) continue;

    const nested = extractNestedShellCommands(rest);
    if (nested.failClosed) return nested.failClosed;
    for (const inner of nested.commands) {
      const v = checkBypassFlags(inner, depth + 1, isWin);
      if (v) return v;
    }

    const bin = baseCmdName(rest[0]);
    const args = rest.slice(1);

    if (PROSE_BINS.has(bin) || bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') continue;

    if (['git', 'npm', 'npx', 'yarn', 'pnpm'].includes(bin)) {
      for (const e of activeEnvs) {
        if (/^(?:HUSKY=0|HUSKY_SKIP_HOOKS=.+|SKIP_SIMPLE_GIT_HOOKS=.+|LEFTHOOK=0)$/i.test(e)) {
          return {
            rule: 'bypass-hook-env',
            detail: `hook-skipping environment variable (${e}) is blocked`,
            why: 'disabling git hooks via environment variables bypasses pre-commit and pre-push checks',
            how: 'run the command without hook-skipping environment variables and fix any failing check',
          };
        }
        if (/^GIT_CONFIG_(?:KEY_\d+|PARAMETERS)=.*(?:core\.hookspath|alias\.|push\.default)/i.test(e)) {
          return {
            rule: 'bypass-hooks-path',
            detail: `git config env injection (${e}) is blocked`,
            why: 'injecting git config via GIT_CONFIG_* can disable hooks or redirect pushes',
            how: 'run git without GIT_CONFIG_* overrides',
          };
        }
      }
    }

    if (bin === 'git') {
      let subIdx = 0;
      const globalOptsWithArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
      while (subIdx < args.length) {
        const a = args[subIdx];
        if (a === '-c' && subIdx + 1 < args.length) {
          const v = checkGitConfigOverride(args[subIdx + 1]);
          if (v) return v;
          subIdx += 2;
          continue;
        }
        if (a.startsWith('-c') && a.length > 2) {
          const v = checkGitConfigOverride(a.slice(2));
          if (v) return v;
          subIdx++;
          continue;
        }
        if (a.startsWith('--config-env=')) {
          const v = checkGitConfigOverride(a.slice('--config-env='.length));
          if (v) return v;
          subIdx++;
          continue;
        }
        if (a === '--config-env' && subIdx + 1 < args.length) {
          const v = checkGitConfigOverride(args[subIdx + 1]);
          if (v) return v;
          subIdx += 2;
          continue;
        }
        if (globalOptsWithArg.has(a)) { subIdx += 2; continue; }
        if (a.startsWith('-')) { subIdx++; continue; }
        break;
      }

      const sub = (args[subIdx] || '').toLowerCase();
      const subArgs = args.slice(subIdx + 1);

      const flagArgs = [];
      const postDashArgs = [];
      const VALUE_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '--reedit-message', '--author', '--date']);
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === '--') { postDashArgs.push(...subArgs.slice(i + 1)); break; }
        if (VALUE_FLAGS.has(a)) { i++; continue; }
        if (/^-(?:m|F).+/.test(a) || /^--(?:message|file)=/.test(a)) continue;
        flagArgs.push(a);
      }

      // Abbreviated or full --no-verify (Git unambiguous prefix >= 6 chars: --no-v .. --no-verify)
      if (flagArgs.some((a) => a.length >= 6 && '--no-verify'.startsWith(a))) {
        return {
          rule: 'bypass-no-verify',
          detail: `git ${sub} --no-verify is blocked`,
          why: '--no-verify skips pre-commit, commit-msg, and pre-push verification hooks',
          how: `run git ${sub} without --no-verify and address any hook failure directly`,
        };
      }

      // -n on git commit ONLY (cluster scan stops at value-taking options like -m, -F, -C, -c, -t)
      if (sub === 'commit') {
        const COMMIT_VAL_OPTS = new Set(['m', 'F', 'C', 'c', 't', 'u', 'S']);
        if (flagArgs.some((a) => shortClusterHas(a, 'n', COMMIT_VAL_OPTS))) {
          return {
            rule: 'bypass-commit-short-no-verify',
            detail: 'short -n flag on git commit is blocked',
            why: 'the -n shorthand skips pre-commit and commit-msg verification hooks',
            how: 'run git commit without -n (for example: git commit -m "<message>")',
          };
        }
      }

      // git config setting OR unsetting core.hooksPath (only read-only queries allowed)
      if (sub === 'config') {
        const isReadOnly = subArgs.some((a) => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin'].includes(a));
        const isUnsetFlag = subArgs.some((a) => a === '--unset' || a === '--unset-all');
        const pos = [];
        const cfgOptsWithArg = new Set(['--file', '-f', '--blob', '--value', '--comment', '--default', '--type']);
        for (let i = 0; i < subArgs.length; i++) {
          const a = subArgs[i];
          if (cfgOptsWithArg.has(a)) { i++; continue; }
          if (a.startsWith('-')) continue;
          pos.push(a);
        }
        const firstLow = (pos[0] || '').toLowerCase();
        const isSubRead = firstLow === 'get' || firstLow === 'list';
        const isSubSet = firstLow === 'set';
        const isSubUnset = firstLow === 'unset';
        const cfgKey = isSubSet || isSubUnset ? (pos[1] || '').toLowerCase() : firstLow;
        const isMutation = isUnsetFlag || isSubUnset || (isSubSet ? pos.length >= 3 : pos.length >= 2);
        if (!isReadOnly && !isSubRead && isMutation && cfgKey === 'core.hookspath') {
          return {
            rule: 'bypass-hooks-path',
            detail: 'modifying or unsetting git config core.hooksPath is blocked',
            why: 'changing or unsetting core.hooksPath redirects or disables repository git hooks',
            how: 'leave core.hooksPath unchanged; use git config --get core.hooksPath if you only need to inspect it',
          };
        }
      }

      // Force push flags on git push (full, abbreviated long options, --mirror, short clusters, +refspec)
      if (sub === 'push') {
        const PUSH_VAL_OPTS = new Set(['o', 'r']);
        for (const a of flagArgs) {
          if (
            a === '-f' ||
            (a.length >= 6 &&
              ('--force'.startsWith(a) ||
                '--force-with-lease'.startsWith(a) ||
                '--force-if-includes'.startsWith(a) ||
                '--mirror'.startsWith(a))) ||
            /^--force-with-l[a-z-]*=/.test(a)
          ) {
            return {
              rule: 'bypass-force-push',
              detail: `git push ${a} is blocked`,
              why: 'force-pushing or mirroring rewrites remote history and bypasses fast-forward branch safety',
              how: 'push a new commit on your feature branch without force flags (git push -u origin <branch>)',
            };
          }
          if (shortClusterHas(a, 'f', PUSH_VAL_OPTS)) {
            return {
              rule: 'bypass-force-push',
              detail: `git push ${a} (short force flag) is blocked`,
              why: 'force-pushing rewrites remote history and bypasses fast-forward branch safety',
              how: 'push a new commit on your feature branch without -f (git push -u origin <branch>)',
            };
          }
        }
        for (const a of [...flagArgs.filter((x) => !x.startsWith('-')), ...postDashArgs]) {
          if (a.startsWith('+') && a.length > 1) {
            return {
              rule: 'bypass-force-push',
              detail: `git push force refspec (${a}) is blocked`,
              why: 'a leading + refspec forces a non-fast-forward update',
              how: 'push without the leading + prefix (git push origin <branch>)',
            };
          }
        }
      }
    }

    if (bin === 'gh') {
      const sub1 = (args[0] || '').toLowerCase();
      const sub2 = (args[1] || '').toLowerCase();

      if (args.some((a) => a === '--admin' || /^--admin=(?!false$|0$)/i.test(a))) {
        return {
          rule: 'bypass-gh-admin',
          detail: 'gh --admin flag is blocked',
          why: '--admin bypasses required status checks and branch protection rules',
          how: 'wait for required checks and reviews to pass, then merge without --admin',
        };
      }

      if (sub1 === 'pr' && sub2 === 'merge' && args.some((a) => a === '--auto' || /^--auto=(?!false$|0$)/i.test(a))) {
        const hasTarget = args.slice(2).some((a) => !a.startsWith('-') && (/^\d+$/.test(a) || /^https?:\/\//.test(a)));
        if (!hasTarget) {
          return {
            rule: 'bypass-gh-admin',
            detail: 'bare gh pr merge --auto without an explicit PR number or URL is blocked',
            why: 'enabling auto-merge without naming the exact pull request risks merging the wrong branch',
            how: 'specify the pull request number explicitly (gh pr merge <number> --squash)',
          };
        }
      }

      if (sub1 === 'repo' && ['edit', 'delete', 'rename', 'archive', 'unarchive'].includes(sub2)) {
        if (!args.includes('--help') && !args.includes('-h')) {
          return {
            rule: 'bypass-repo-settings-write',
            detail: `gh repo ${sub2} is blocked`,
            why: 'modifying repository settings or lifecycle state is a human-only administrative action',
            how: 'report the desired repository setting change to the repository owner instead of running gh repo ' + sub2,
          };
        }
      }

      if (sub1 === 'api') {
        const v = checkGhApiSettingsWrite(args.slice(1));
        if (v) return v;
      }
    }

    if (['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm'].includes(bin)) {
      const v = checkHttpSettingsWrite(bin, args);
      if (v) return v;
    }
  }
  return null;
}
