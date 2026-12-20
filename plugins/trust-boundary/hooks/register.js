// Self-contained, zero-import Claude Code plugin module and pure parser engine for @bndry.dev/trust-boundary.
// Zero dependencies, no node:* imports, no external module imports, no network.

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

export const MAX_COMMAND_LENGTH = 32768;
export const MAX_SEGMENTS = 128;
export const MAX_REDIRECTIONS_PER_SEGMENT = 64;

const GUARDED_TOOLS = Object.freeze(['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell']);
const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const SHELL_OR_INTERPRETER_BINS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh',
  'pwsh', 'powershell', 'cmd', 'eval', 'iex', 'invoke-expression',
  'py', 'node', 'deno', 'bun', 'ruby', 'perl', 'php',
]);

const PLAIN_READONLY_BINS_PURE = new Set([
  'cat', 'head', 'tail', 'wc', 'stat', 'ls', 'dir', 'file',
  'grep', 'egrep', 'fgrep', 'rg', 'diff', 'cmp', 'md5sum', 'sha256sum', 'shasum',
  'echo', 'printf', 'test', '[', 'true', 'false', 'pwd', 'whoami', 'which', 'where',
  'type', 'get-content', 'gc', 'get-item', 'gi', 'get-childitem', 'gci', 'test-path',
  'select-string', 'get-filehash', 'write-output', 'write-host',
]);

function isShellOrInterpreterBin(bin) {
  return SHELL_OR_INTERPRETER_BINS.has(bin) || /^python\d*(?:\.\d+)?$/.test(bin);
}

export function formatDenial(rule, detail, why, how) {
  return `[trust-boundary:${rule}] ${detail}. Why: ${why}. How to proceed: ${how}`;
}

export function baseCmdName(tok) {
  return String(tok || '')
    .replace(/^.*[\\/]/, '')
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
}

function decodeAnsiCQuote(s, startAfterDollarQuote) {
  let text = '';
  let i = startAfterDollarQuote;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") {
      return { text, endIdx: i, unclosed: false };
    }
    if (ch === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === '\\' || next === "'" || next === '"' || next === '?') {
        text += next;
        i += 2;
        continue;
      }
      const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
      if (Object.prototype.hasOwnProperty.call(simple, next)) {
        text += simple[next];
        i += 2;
        continue;
      }
      if (next === 'x') {
        const m = s.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/);
        if (m) {
          text += String.fromCharCode(parseInt(m[0], 16));
          i += 2 + m[0].length;
          continue;
        }
      }
      if (next === 'u' || next === 'U') {
        const maxLen = next === 'u' ? 4 : 8;
        const m = s.slice(i + 2).match(new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`));
        if (m) {
          const cp = parseInt(m[0], 16);
          if (cp <= 0x10ffff) text += String.fromCodePoint(cp);
          i += 2 + m[0].length;
          continue;
        }
      }
      if (next >= '0' && next <= '7') {
        const m = s.slice(i + 1).match(/^[0-7]{1,3}/);
        if (m) {
          text += String.fromCharCode(parseInt(m[0], 8) & 0xff);
          i += 1 + m[0].length;
          continue;
        }
      }
      if (next === 'c' && i + 2 < s.length) {
        text += String.fromCharCode(s.charCodeAt(i + 2) & 0x1f);
        i += 3;
        continue;
      }
      text += '\\' + next;
      i += 2;
      continue;
    }
    text += ch;
    i++;
  }
  return { text, endIdx: s.length, unclosed: true };
}

function isWinDriveBackslash(tokenTail, nextCh, preserveUnc = false) {
  if (nextCh && `'";&|\n\r`.includes(nextCh)) return false;
  if (/(?:^|[=:])[A-Za-z]:\\/.test(tokenTail + '\\')) return true;
  if (preserveUnc && /^(?:[^=:\s]*[=:])?\\\\/.test(tokenTail + '\\')) return true;
  return false;
}

export function stripLineContinuations(raw, isPowerShell = false) {
  const s = String(raw ?? '');
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === "$'") {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[++i];
        continue;
      }
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) {
          if (s[i + 1] === '\n') { i += 1; continue; }
          if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
          out += ch + s[++i];
          continue;
        }
      } else if (ch === '\\' && i + 1 < s.length) {
        if (s[i + 1] === '\n') { i += 1; continue; }
        if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
        out += ch + s[++i];
        continue;
      }
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (!isPowerShell && ch === '$' && s[i + 1] === "'") {
      quote = "$'";
      out += "$'";
      i++;
      continue;
    }
    if (!isPowerShell && ch === '$' && s[i + 1] === '"') {
      quote = '"';
      out += '$"';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < s.length) {
        if (s[i + 1] === '\n') { i += 1; continue; }
        if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
        out += ch + s[++i];
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '\n') { i += 1; continue; }
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
      out += ch + s[++i];
      continue;
    }
    out += ch;
  }
  return out;
}

export function foldShellQuotesAndEscapes(raw, isPowerShell = false) {
  const s = stripLineContinuations(raw, isPowerShell);
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && s[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          quote = null;
        }
      } else {
        out += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) {
          out += s[++i];
        } else if (ch === '"') {
          quote = null;
        } else {
          out += ch;
        }
        continue;
      }
      if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
        out += s[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        out += ch;
      }
      continue;
    }
    if (!isPowerShell && ch === '$' && s[i + 1] === "'") {
      const dec = decodeAnsiCQuote(s, i + 2);
      out += dec.text;
      i = dec.endIdx;
      continue;
    }
    if (!isPowerShell && ch === '$' && s[i + 1] === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < s.length && !/\s/.test(s[i + 1])) {
        out += s[++i];
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      const tailMatch = out.match(/[^\s"'|;&<>]*$/);
      const tokenTail = tailMatch ? tailMatch[0] : '';
      if (isWinDriveBackslash(tokenTail, s[i + 1], false)) {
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

function scanBalancedParens(s, openParenIdx, isPowerShell = false) {
  let depth = 1;
  let j = openParenIdx + 1;
  let subSingle = false;
  let subDouble = false;
  while (j < s.length && depth > 0) {
    const c = s[j];
    if (subSingle) {
      if (c === "'") subSingle = false;
      j++;
      continue;
    }
    if (subDouble) {
      if (isPowerShell) {
        if (c === '`' && j + 1 < s.length) { j += 2; continue; }
      } else if (c === '\\' && j + 1 < s.length) {
        j += 2;
        continue;
      }
      if (c === '"') subDouble = false;
      j++;
      continue;
    }
    if (!isPowerShell && c === '$' && s[j + 1] === "'") {
      const dec = decodeAnsiCQuote(s, j + 2);
      j = dec.endIdx + 1;
      continue;
    }
    if (isPowerShell) {
      if (c === '`' && j + 1 < s.length) { j += 2; continue; }
    } else if (c === '\\' && j + 1 < s.length) {
      j += 2;
      continue;
    }
    if (c === "'") { subSingle = true; j++; continue; }
    if (c === '"') { subDouble = true; j++; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    j++;
  }
  return depth === 0 ? j - 1 : -1;
}

export function extractCommandSubstitutions(rawCmd, isPowerShell = false) {
  const s = stripLineContinuations(rawCmd, isPowerShell);
  const subs = [];
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) { i++; continue; }
      } else if (ch === '\\' && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
    } else {
      if (!isPowerShell && ch === '$' && s[i + 1] === "'") {
        const dec = decodeAnsiCQuote(s, i + 2);
        i = dec.endIdx;
        continue;
      }
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) { i++; continue; }
      } else if (ch === '\\' && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (!isPowerShell && (ch === '<' || ch === '>') && s[i + 1] === '(') {
        const closeIdx = scanBalancedParens(s, i + 1, false);
        if (closeIdx > i + 1) {
          subs.push(s.slice(i + 2, closeIdx));
          i = closeIdx;
        }
        continue;
      }
    }
    if (ch === '$' && s[i + 1] === '(') {
      const closeIdx = scanBalancedParens(s, i + 1, isPowerShell);
      if (closeIdx > i + 1) {
        subs.push(s.slice(i + 2, closeIdx));
        i = closeIdx;
      }
      continue;
    }
    if (!isPowerShell && ch === '`') {
      let j = i + 1;
      while (j < s.length && s[j] !== '`') {
        if (s[j] === '\\' && j + 1 < s.length) j++;
        j++;
      }
      if (j < s.length) {
        subs.push(s.slice(i + 1, j));
        i = j;
      }
    }
  }
  return subs;
}

export function splitSegments(rawCmd, isPowerShell = false) {
  const cmd = stripLineContinuations(rawCmd, isPowerShell);
  const segs = [];
  const pipedIndices = new Set();
  let cur = '';
  let quote = null;
  let unclosed = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let inBacktick = false;
  let nextPiped = false;

  const pushCur = (isPipeAfter = false) => {
    const trimmed = cur.trim();
    if (trimmed) {
      if (nextPiped) pipedIndices.add(segs.length);
      segs.push(trimmed);
      nextPiped = isPipeAfter;
    } else if (isPipeAfter) {
      nextPiped = true;
    } else {
      nextPiped = false;
    }
    cur = '';
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < cmd.length) {
          cur += ch + cmd[++i];
          continue;
        }
      } else if (ch === '\\' && i + 1 < cmd.length) {
        cur += ch + cmd[++i];
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (!isPowerShell && ch === '$' && cmd[i + 1] === "'") {
      const dec = decodeAnsiCQuote(cmd, i + 2);
      if (dec.unclosed) unclosed = true;
      cur += cmd.slice(i, dec.endIdx + 1);
      i = dec.endIdx;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < cmd.length) {
        cur += ch + cmd[++i];
        continue;
      }
    } else if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      const tailMatch = cur.match(/[^\s"'|;&<>]*$/);
      const tokenTail = tailMatch ? tailMatch[0] : '';
      if (isWinDriveBackslash(tokenTail, next, false)) {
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
    if (!isPowerShell && ch === '`') {
      inBacktick = !inBacktick;
      cur += ch;
      continue;
    }
    if (!inBacktick) {
      if (ch === '(') {
        parenDepth++;
        cur += ch;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth--;
        cur += ch;
        continue;
      }
      if (ch === '{' && (cur.trim() === '' || /[;&|(\s]$/.test(cur)) && /\s/.test(cmd[i + 1] || '')) {
        braceDepth++;
        cur += ch;
        continue;
      }
      if (ch === '}' && braceDepth > 0) {
        braceDepth--;
        cur += ch;
        continue;
      }
    }

    if (parenDepth > 0 || braceDepth > 0 || inBacktick) {
      cur += ch;
      continue;
    }

    if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      pushCur(false);
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushCur(false);
      continue;
    }
    if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      pushCur(false);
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
      pushCur(false);
      continue;
    }
    if (ch === '|') {
      // Preserve POSIX noclobber-override redirection operator `>|` inside the same segment
      if (i > 0 && cmd[i - 1] === '>') {
        cur += ch;
        continue;
      }
      pushCur(true);
      continue;
    }
    cur += ch;
  }
  if (quote !== null || parenDepth > 0 || braceDepth > 0 || inBacktick) unclosed = true;
  pushCur(false);
  return { segs, unclosed, pipedIndices };
}

export function unwrapOuterGroup(withoutRedirs, isPowerShell = false) {
  const s = String(withoutRedirs ?? '').trim();
  if (!s) return null;
  if (s.startsWith('(')) {
    const closeIdx = scanBalancedParens(s, 0, isPowerShell);
    if (closeIdx === s.length - 1) {
      return { kind: 'subshell', inner: s.slice(1, -1).trim() };
    }
  }
  if (s.startsWith('{') && /\s/.test(s[1] || '')) {
    let depth = 0;
    let quote = null;
    let matchIdx = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (isPowerShell) {
          if (ch === '`' && i + 1 < s.length) { i++; continue; }
        } else if (ch === '\\' && i + 1 < s.length) {
          i++;
          continue;
        }
        if (ch === '"') quote = null;
        continue;
      }
      if (!isPowerShell && ch === '$' && s[i + 1] === "'") {
        const dec = decodeAnsiCQuote(s, i + 2);
        i = dec.endIdx;
        continue;
      }
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) { i++; continue; }
      } else if (ch === '\\' && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          matchIdx = i;
          break;
        }
      }
    }
    if (matchIdx === s.length - 1) {
      return { kind: 'brace', inner: s.slice(1, -1).trim().replace(/;\s*$/, '').trim() };
    }
  }
  return null;
}

export function extractRedirections(rawSeg, isPowerShell = false) {
  const expandedSeg = stripLineContinuations(rawSeg, isPowerShell);
  const targets = [];
  let withoutRedirs = '';
  let hasStdinRedir = false;
  let exceededLimit = false;
  let quote = null;
  for (let i = 0; i < expandedSeg.length; i++) {
    const ch = expandedSeg[i];
    if (quote === "'") {
      withoutRedirs += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < expandedSeg.length) {
          withoutRedirs += ch + expandedSeg[++i];
          continue;
        }
      } else if (ch === '\\' && i + 1 < expandedSeg.length) {
        withoutRedirs += ch + expandedSeg[++i];
        continue;
      }
      withoutRedirs += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (!isPowerShell && ch === '$' && expandedSeg[i + 1] === "'") {
      const dec = decodeAnsiCQuote(expandedSeg, i + 2);
      withoutRedirs += expandedSeg.slice(i, dec.endIdx + 1);
      i = dec.endIdx;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      withoutRedirs += ch;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < expandedSeg.length) {
        withoutRedirs += ch + expandedSeg[++i];
        continue;
      }
    } else if (ch === '\\' && i + 1 < expandedSeg.length) {
      withoutRedirs += ch + expandedSeg[++i];
      continue;
    }
    if (!isPowerShell && (ch === '<' || ch === '>') && expandedSeg[i + 1] === '(') {
      const closeIdx = scanBalancedParens(expandedSeg, i + 1, false);
      if (closeIdx > i + 1) {
        withoutRedirs += expandedSeg.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }
    if (ch === '<' && expandedSeg[i + 1] !== '>') {
      hasStdinRedir = true;
      withoutRedirs += ch;
      continue;
    }
    if (ch === '>' || (ch === '<' && expandedSeg[i + 1] === '>')) {
      const isReadWrite = ch === '<' && expandedSeg[i + 1] === '>';
      withoutRedirs = withoutRedirs.replace(/(?:^|[\s;|&])(?:\d+|&)$/, (m) =>
        (m[0] === ' ' || m[0] === '\t' || m[0] === ';' || m[0] === '|' || m[0] === '&' ? m[0] : ''),
      );
      let j = i + (isReadWrite ? 2 : 1);
      if (!isReadWrite && (expandedSeg[j] === '>' || expandedSeg[j] === '|')) j++;
      const isAmpAfter = !isReadWrite && expandedSeg[j] === '&';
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
          if (isPowerShell) {
            if (tc === '`' && j + 1 < expandedSeg.length) {
              tok += tc + expandedSeg[++j];
              j++;
              continue;
            }
          } else if (tc === '\\' && j + 1 < expandedSeg.length) {
            tok += tc + expandedSeg[++j];
            j++;
            continue;
          }
          tok += tc;
          if (tc === '"') tq = null;
          j++;
          continue;
        }
        if (!isPowerShell && tc === '$' && expandedSeg[j + 1] === "'") {
          const dec = decodeAnsiCQuote(expandedSeg, j + 2);
          tok += expandedSeg.slice(j, dec.endIdx + 1);
          j = dec.endIdx + 1;
          continue;
        }
        if (isPowerShell) {
          if (tc === '`' && j + 1 < expandedSeg.length) {
            tok += tc + expandedSeg[++j];
            j++;
            continue;
          }
        } else if (tc === '\\' && j + 1 < expandedSeg.length) {
          tok += tc + expandedSeg[++j];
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
        if (targets.length > MAX_REDIRECTIONS_PER_SEGMENT) {
          exceededLimit = true;
          break;
        }
      }
      withoutRedirs += ' ';
      i = j - 1;
      continue;
    }
    withoutRedirs += ch;
  }
  return { targets, withoutRedirs: withoutRedirs.trim(), hasStdinRedir, exceededLimit };
}

export function tokenizeSimple(rawSeg, isPowerShell = false) {
  const seg = stripLineContinuations(rawSeg, isPowerShell);
  const toks = [];
  let cur = '';
  let quote = null;
  let hasTok = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && seg[i + 1] === "'") { cur += "'"; i++; }
        else quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < seg.length) cur += seg[++i];
        else if (ch === '"') quote = null;
        else cur += ch;
        continue;
      }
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
    if (!isPowerShell && ch === '$' && seg[i + 1] === "'") {
      const dec = decodeAnsiCQuote(seg, i + 2);
      cur += dec.text;
      i = dec.endIdx;
      continue;
    }
    if (!isPowerShell && ch === '$' && seg[i + 1] === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < seg.length && !/\s/.test(seg[i + 1])) {
        cur += seg[++i];
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      if (isWinDriveBackslash(cur, seg[i + 1], false)) {
        cur += ch;
      } else {
        cur += seg[++i];
      }
      continue;
    }
    cur += ch;
  }
  if (hasTok) toks.push(cur);
  return toks;
}

export function findActiveVarTokenIndices(rawSeg, isPowerShell = false) {
  const seg = stripLineContinuations(rawSeg, isPowerShell);
  const active = new Set();
  let tokIdx = 0;
  let quote = null;
  let hasTok = false;
  let curHasVar = false;
  let cur = '';
  const flush = () => {
    if (hasTok) {
      if (curHasVar) active.add(tokIdx);
      tokIdx++;
      hasTok = false;
      curHasVar = false;
      cur = '';
    }
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") {
        if (isPowerShell && seg[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < seg.length) { i++; continue; }
      } else if (ch === '\\' && i + 1 < seg.length && '"\\$`'.includes(seg[i + 1])) {
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '$' && /^(?:\$(?:[A-Za-z_0-9{@*?#!-]|env:))/i.test(seg.slice(i))) {
        curHasVar = true;
      } else if (isPowerShell && ch === '%' && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(seg.slice(i))) {
        curHasVar = true;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    hasTok = true;
    if (!isPowerShell && ch === '$' && seg[i + 1] === "'") {
      const dec = decodeAnsiCQuote(seg, i + 2);
      i = dec.endIdx;
      continue;
    }
    if (!isPowerShell && ch === '$' && seg[i + 1] === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (isPowerShell) {
      if (ch === '`' && i + 1 < seg.length && !/\s/.test(seg[i + 1])) {
        cur += seg[++i];
        continue;
      }
    } else if (ch === '\\' && i + 1 < seg.length) {
      if (isWinDriveBackslash(cur, seg[i + 1], false)) {
        cur += ch;
      } else {
        cur += seg[++i];
      }
      continue;
    }
    if (ch === '$' && /^(?:\$(?:[A-Za-z_0-9{@*?#!-]|env:))/i.test(seg.slice(i))) {
      curHasVar = true;
    } else if (isPowerShell && ch === '%' && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(seg.slice(i))) {
      curHasVar = true;
    }
    cur += ch;
  }
  flush();
  return active;
}

export function expandBracePatterns(rawTarget, maxExpansions = 32) {
  const s = String(rawTarget ?? '');
  if (!s.includes('{') || !s.includes('}')) {
    return { ok: true, values: [s] };
  }
  const expandOne = (str, budget) => {
    let open = -1;
    let depth = 0;
    let close = -1;
    let hasCommaOrRange = false;
    const parts = [];
    let partStart = -1;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '{') {
        if (depth === 0) {
          open = i;
          partStart = i + 1;
          parts.length = 0;
          hasCommaOrRange = false;
        }
        depth++;
      } else if (ch === ',' && depth === 1) {
        hasCommaOrRange = true;
        parts.push(str.slice(partStart, i));
        partStart = i + 1;
      } else if (ch === '.' && str[i + 1] === '.' && depth === 1) {
        hasCommaOrRange = true;
      } else if (ch === '}') {
        if (depth > 0) {
          depth--;
          if (depth === 0) {
            if (hasCommaOrRange) {
              parts.push(str.slice(partStart, i));
              close = i;
              break;
            }
            open = -1;
          }
        }
      }
    }
    if (open < 0 || close < 0) return { ok: true, values: [str] };
    // Range brace expansion like {a..z} fails closed
    if (parts.length === 1 && parts[0].includes('..')) {
      return { ok: false, values: [s] };
    }
    const prefix = str.slice(0, open);
    const suffix = str.slice(close + 1);
    const out = [];
    for (const item of parts) {
      const sub = expandOne(`${prefix}${item}${suffix}`, budget);
      if (!sub.ok) return { ok: false, values: [s] };
      for (const v of sub.values) {
        out.push(v);
        if (out.length > budget) return { ok: false, values: [s] };
      }
    }
    return { ok: true, values: out };
  };
  return expandOne(s, maxExpansions);
}

export function parseShellAssignments(rawSeg, isPowerShell = false) {
  const s = stripLineContinuations(rawSeg, isPowerShell).trim();
  if (!s) return null;
  const isExport = /^export\s+/.test(s);
  const body = isExport ? s.replace(/^export\s+/, '').trim() : s;
  if (!body) return null;

  const rawTokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < body.length) { cur += ch + body[++i]; continue; }
      } else if (ch === '\\' && i + 1 < body.length) {
        cur += ch + body[++i];
        continue;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (!isPowerShell && ch === '$' && body[i + 1] === "'") {
      const dec = decodeAnsiCQuote(body, i + 2);
      cur += body.slice(i, dec.endIdx + 1);
      i = dec.endIdx;
      continue;
    }
    if (!isPowerShell && ch === '\\' && i + 1 < body.length) {
      cur += ch + body[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { rawTokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) rawTokens.push(cur);
  if (rawTokens.length === 0) return null;

  if (isExport) {
    if (!rawTokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*(?:=.*)?$/.test(t))) return null;
    return { isExport: true, tokens: rawTokens };
  }
  if (!rawTokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) return null;
  return { isExport: false, tokens: rawTokens };
}

export function expandVarsOutsideSingleQuotes(rawStr, vars, isPowerShell = false) {
  if (!vars || vars.size === 0) return String(rawStr ?? '');
  const s = String(rawStr ?? '');
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === "$'") {
      if (ch === '\\' && i + 1 < s.length) { out += ch + s[++i]; continue; }
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) { out += ch + s[++i]; continue; }
      } else if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[++i];
        continue;
      }
      if (ch === '"') { quote = null; out += ch; continue; }
    } else {
      if (!isPowerShell && ch === '$' && s[i + 1] === "'") {
        quote = "$'";
        out += "$'";
        i++;
        continue;
      }
      if (isPowerShell) {
        if (ch === '`' && i + 1 < s.length) { out += ch + s[++i]; continue; }
      } else if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[++i];
        continue;
      }
      if (ch === "'") { quote = "'"; out += ch; continue; }
      if (ch === '"') { quote = '"'; out += ch; continue; }
    }
    if (ch === '$') {
      const m = s.slice(i).match(/^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))/);
      if (m) {
        const key = m[1] || m[2];
        if (vars.has(key)) {
          out += vars.get(key);
          i += m[0].length - 1;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

export function hasUnexpandedShellVar(str, allowHomeEnv = false) {
  let s = String(str ?? '');
  if (!s) return false;
  if (allowHomeEnv) {
    s = s.replace(/\$env:USERPROFILE|\$env:HOME|\$\{HOME\}|\$HOME(?![A-Za-z0-9_])|%USERPROFILE%/gi, '');
  }
  return /(?:\$(?:[A-Za-z_0-9{@*?#!-]|env:)|%[A-Za-z_][A-Za-z0-9_]*%)/i.test(s);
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

export function extractNestedShellCommands(tokens, parentIsPowerShell = false) {
  if (!tokens.length) return { commands: [], commandModes: [], failClosed: null };
  const bin = baseCmdName(tokens[0]);
  const commands = [];
  const commandModes = [];
  if (['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh'].includes(bin)) {
    let hasC = false;
    let hasS = false;
    let cmdArg = null;
    for (let j = 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t === '--') {
        if (j + 1 < tokens.length) cmdArg = tokens[j + 1];
        break;
      }
      if (t === '-o' || t === '+o' || t === '-O' || t === '+O' || t === '--rcfile' || t === '--init-file') {
        j++;
        continue;
      }
      if (t.startsWith('--')) continue;
      if ((t.startsWith('-') || t.startsWith('+')) && t.length > 1) {
        if (t.startsWith('-')) {
          if (shortClusterHas(t, 'c', new Set(['o', 'O']))) hasC = true;
          if (shortClusterHas(t, 's', new Set(['o', 'O']))) hasS = true;
        }
        const lastCh = t[t.length - 1];
        if ((lastCh === 'o' || lastCh === 'O') && j + 1 < tokens.length) j++;
        continue;
      }
      cmdArg = t;
      break;
    }
    if (hasS) {
      return {
        commands: [],
        commandModes: [],
        failClosed: {
          rule: 'fail-closed',
          detail: `nested ${bin} -s reads commands from stdin and cannot be inspected`,
          why: 'stdin-fed nested shells cannot be verified against trust-boundary rules',
          how: 'run the plain literal command directly instead of a nested shell',
        },
      };
    }
    if (hasC) {
      if (cmdArg === null) {
        return {
          commands: [],
          commandModes: [],
          failClosed: {
            rule: 'fail-closed',
            detail: `nested ${bin} -c missing literal command string`,
            why: 'incomplete or dynamic nested shell invocations cannot be verified',
            how: 'run the plain literal command directly instead of a nested shell',
          },
        };
      }
      commands.push(cmdArg);
      commandModes.push(false);
    }
  } else if (bin === 'cmd') {
    const idx = tokens.findIndex((t, j) => j > 0 && /^\/[ck]$/i.test(t));
    if (idx > 0 && idx + 1 < tokens.length) {
      commands.push(tokens.slice(idx + 1).join(' '));
      commandModes.push(true);
    }
  } else if (bin === 'pwsh' || bin === 'powershell') {
    let encPayload = null;
    let sawEnc = false;
    let cmdPayload = null;
    for (let j = 1; j < tokens.length; j++) {
      const t = tokens[j];
      const colonIdx = t.indexOf(':');
      const flag = colonIdx > 0 ? t.slice(0, colonIdx) : t;
      const attachedVal = colonIdx > 0 ? t.slice(colonIdx + 1) : null;
      if (/^-e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(flag)) {
        sawEnc = true;
        encPayload = attachedVal !== null && attachedVal.length > 0 ? attachedVal : (tokens[j + 1] || '');
        break;
      }
      if (/^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(flag)) {
        if (attachedVal !== null && attachedVal.length > 0) {
          cmdPayload = [attachedVal, ...tokens.slice(j + 1)].join(' ');
        } else if (j + 1 < tokens.length) {
          cmdPayload = tokens.slice(j + 1).join(' ');
        }
        break;
      }
    }
    if (sawEnc) {
      const decoded = decodeBase64Utf16Le(encPayload);
      if (!decoded) {
        return {
          commands: [],
          commandModes: [],
          failClosed: {
            rule: 'fail-closed',
            detail: 'PowerShell -EncodedCommand payload cannot be decoded for inspection',
            why: 'opaque encoded PowerShell payloads cannot be verified against trust-boundary rules',
            how: 'pass a plain literal command instead of -EncodedCommand',
          },
        };
      }
      commands.push(decoded);
      commandModes.push(true);
    } else if (cmdPayload !== null) {
      commands.push(cmdPayload);
      commandModes.push(true);
    }
  } else if (bin === 'invoke-expression' || bin === 'iex' || bin === 'eval') {
    if (tokens.length > 1) {
      commands.push(tokens.slice(1).join(' '));
      commandModes.push(bin === 'eval' ? parentIsPowerShell : true);
    }
  } else if (bin === 'awk' || bin === 'gawk' || bin === 'mawk' || bin === 'nawk') {
    const joined = tokens.slice(1).join(' ');
    for (const m of joined.matchAll(/\bsystem\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/g)) {
      const inner = m[1] || m[2];
      if (inner) {
        commands.push(inner);
        commandModes.push(false);
      }
    }
  }
  return { commands, commandModes, failClosed: null };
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
  if (key === 'include.path' || /^includeif\..+\.path$/.test(key)) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git config ${key} override is blocked`,
      why: 'include.path and includeIf.*.path load external config files that can override core.hooksPath or redirect pushes',
      how: 'run git without include.path or includeIf.*.path overrides',
    };
  }
  if (key === 'push.default' || /^remote\.[^.]+\.push$/.test(key) || /^branch\.[^.]+\.merge$/.test(key) || /^url\..+\.insteadof$/.test(key)) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git config ${key} push-redirect override is blocked`,
      why: 'config overrides can silently redirect pushes to protected branches or remotes',
      how: 'pass an explicit remote and feature branch refspec without push/remote/branch config overrides',
    };
  }
  if (key.startsWith('alias.')) {
    return {
      rule: 'bypass-git-config-override',
      detail: `git config ${key} alias override is blocked`,
      why: 'git aliases can hide blocked subcommands or bypass flags from inspection',
      how: 'run the git subcommand directly without an alias.* override',
    };
  }
  return null;
}

function checkGitConfigParametersEnv(rawVal) {
  const trimmed = String(rawVal ?? '').trim();
  if (!trimmed) return null;
  const entries = tokenizeSimple(trimmed, false);
  if (!entries.length) {
    return {
      rule: 'fail-closed',
      detail: 'unparseable GIT_CONFIG_PARAMETERS environment value',
      why: 'unparseable git config parameters cannot be verified against hook or push overrides',
      how: 'run plain git without GIT_CONFIG_PARAMETERS',
    };
  }
  for (const entry of entries) {
    const cleaned = entry.replace(/^'+|'+$/g, '');
    const v = checkGitConfigOverride(cleaned);
    if (v) return v;
  }
  return null;
}

export const PROTECTED_API_PATH_RE = /^\/?repos\/[^/\s]+\/[^/\s]+(?:\/(?:branches\/[^/\s]+\/protection|rulesets|actions\/permissions|collaborators|hooks|keys|environments|pages|vulnerability-alerts|automated-security-fixes)(?:\/.*)?)?$/i;
export const GRAPHQL_SETTINGS_MUTATION_RE = /\b(?:updateRepository|deleteRepository|transferRepository|archiveRepository|unarchiveRepository|createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset)\b/;

const GH_API_VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);

function normalizeApiPath(rawPathOrUrl, isFullUrl = false) {
  try {
    const base = 'https://api.github.com/';
    const u = isFullUrl
      ? new URL(rawPathOrUrl)
      : new URL(String(rawPathOrUrl || '').replace(/^\/+/, ''), base);
    const decoded = decodeURIComponent(u.pathname);
    const norm = new URL(decoded.replace(/^\/+/, ''), base);
    return {
      ok: true,
      hostname: u.hostname.toLowerCase(),
      pathPart: norm.pathname.replace(/^\/+|\/+$/g, ''),
    };
  } catch {
    return { ok: false, hostname: '', pathPart: '' };
  }
}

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
    const isFullUrl = /^https?:\/\//i.test(rawEp);
    const norm = normalizeApiPath(rawEp, isFullUrl);
    if (!norm.ok) {
      if (effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD') {
        return {
          rule: 'fail-closed',
          detail: `gh api endpoint (${rawEp}) could not be normalized`,
          why: 'unparseable or malformed API endpoints cannot be verified against settings-write rules',
          how: 'pass a plain normalized GitHub API endpoint without malformed escapes or dot segments',
        };
      }
      continue;
    }
    const ep = norm.pathPart;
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
  let unreadableBody = false;
  let bodyText = '';
  const urls = [];

  const recordBodyVal = (val) => {
    hasBody = true;
    const v = String(val ?? '').trim();
    if (!v || v.startsWith('@') || v === '-' || v.startsWith('<-')) {
      unreadableBody = true;
    } else {
      bodyText += ' ' + v;
    }
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(?:-X|--request|--method|-Method)$/i.test(a) && i + 1 < args.length) {
      method = args[++i].toUpperCase();
      continue;
    }
    if (/^-X.+/.test(a)) { method = a.slice(2).toUpperCase(); continue; }
    if (/^(?:--request|--method|-Method)[:=]/i.test(a)) {
      method = a.slice(a.search(/[:=]/) + 1).toUpperCase();
      continue;
    }
    if (/^(?:--url|-Uri)$/i.test(a) && i + 1 < args.length) {
      urls.push(args[++i]);
      continue;
    }
    if (/^(?:--url=|-Uri[:=])/i.test(a)) {
      urls.push(a.slice(a.search(/[:=]/) + 1));
      continue;
    }
    if (/^(?:-T|--upload-file|--post-file|--body-file|-InFile)$/i.test(a)) {
      hasBody = true;
      unreadableBody = true;
      if (i + 1 < args.length) i++;
      continue;
    }
    if (/^(?:--upload-file=|--post-file=|--body-file=|-InFile[:=]|-T.+)/i.test(a)) {
      hasBody = true;
      unreadableBody = true;
      continue;
    }
    if (/^(?:-d|--data(?:-[a-z]+)?|--json|-F|--form|--post-data|--body-data|-Body)$/i.test(a)) {
      recordBodyVal(i + 1 < args.length ? args[++i] : '');
      continue;
    }
    if (/^(?:--data(?:-[a-z]+)?=|--json=|--form=|--post-data=|--body-data=|-Body[:=])/i.test(a)) {
      recordBodyVal(a.slice(a.search(/[:=]/) + 1));
      continue;
    }
    if (/^-[dF].+/.test(a)) {
      recordBodyVal(a.slice(2));
      continue;
    }
    if (/^https?:\/\//i.test(a) || /^api\.github\.com(?:[:/]|$)/i.test(a)) {
      urls.push(a);
      continue;
    }
    const embeddedUrl = a.match(/https?:\/\/[^\s'"]+/i);
    if (embeddedUrl) {
      urls.push(embeddedUrl[0]);
    }
  }
  const effectiveMethod = method || (hasBody ? 'POST' : 'GET');
  if (effectiveMethod === 'GET' || effectiveMethod === 'HEAD') return null;
  for (const rawUrl of urls) {
    const normalizedInput = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const norm = normalizeApiPath(normalizedInput, true);
    if (!norm.ok) continue;
    if (norm.hostname !== 'api.github.com') continue;
    const pathPart = norm.pathPart;
    if (pathPart.toLowerCase() === 'graphql') {
      if (unreadableBody || !bodyText.trim() || GRAPHQL_SETTINGS_MUTATION_RE.test(bodyText)) {
        return {
          rule: 'bypass-repo-settings-write',
          detail: `${bin} ${effectiveMethod} to GitHub GraphQL endpoint (${pathPart}) is blocked`,
          why: 'GraphQL mutations or uninspectable file/stdin payloads against api.github.com/graphql can alter repository settings or branch protection',
          how: 'use read-only inline GraphQL queries or ask the repository owner to change repository settings',
        };
      }
      continue;
    }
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

const GIT_PUSH_PLAIN_LONG = new Set([
  '--all', '--branches', '--tags', '--follow-tags', '--atomic', '--dry-run', '--porcelain',
  '--delete', '--prune', '--verbose', '--quiet', '--set-upstream', '--progress', '--no-progress',
  '--recurse-submodules', '--verify', '--no-thin', '--thin', '--signed', '--no-signed',
  '--ipv4', '--ipv6', '--push-option', '--receive-pack', '--exec', '--repo', '--no-recurse-submodules',
  '--no-prune', '--no-atomic', '--no-tags', '--no-follow-tags',
]);
const GIT_PUSH_PLAIN_SHORT = new Set(['u', 'v', 'q', 'n', 'd', '4', '6', 'o']);

const GIT_COMMIT_PLAIN_LONG = new Set([
  '--all', '--patch', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--reset-author',
  '--short', '--branch', '--porcelain', '--long', '--null', '--file', '--author', '--date',
  '--message', '--template', '--signoff', '--no-signoff', '--trailer', '--verify', '--allow-empty',
  '--allow-empty-message', '--cleanup', '--edit', '--no-edit', '--amend', '--no-post-rewrite',
  '--include', '--only', '--pathspec-from-file', '--pathspec-file-nul', '--untracked-files',
  '--verbose', '--quiet', '--dry-run', '--status', '--no-status', '--gpg-sign', '--no-gpg-sign',
  '--ahead-behind', '--no-ahead-behind', '--interactive',
]);
const GIT_COMMIT_PLAIN_SHORT = new Set(['a', 'p', 'z', 's', 'v', 'q', 'e', 'i', 'o', 'S', 'u', 'm', 'F', 'C', 'c', 't']);
const GIT_COMMIT_SHORT_VAL = new Set(['m', 'F', 'C', 'c', 't', 'u', 'S']);

function isPlainShortCluster(tok, allowedChars, valueTakingChars) {
  if (!tok.startsWith('-') || tok.startsWith('--') || tok.length < 2) return false;
  for (let i = 1; i < tok.length; i++) {
    const ch = tok[i];
    if (!allowedChars.has(ch)) return false;
    if (valueTakingChars.has(ch)) return true;
  }
  return true;
}

function stripGhGlobalFlags(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-R' || a === '--repo' || a === '--hostname') && i + 1 < args.length) {
      i++;
      continue;
    }
    if (/^(?:-R.+|--repo=|--hostname=)/.test(a)) continue;
    rest.push(a);
  }
  return rest;
}

export function checkBypassFlags(rawCmd, depth = 0, isPowerShell = false, inheritedEnvs = [], inheritedVars = null) {
  if (depth > 4) {
    return {
      rule: 'fail-closed',
      detail: 'nested command exceeded maximum inspection depth',
      why: 'deeply nested shell strings cannot be verified against bypass-flag rules',
      how: 'run the git or gh command directly without nested shell wrappers',
    };
  }
  if (typeof rawCmd === 'string' && rawCmd.length > MAX_COMMAND_LENGTH) {
    return {
      rule: 'fail-closed',
      detail: `command length (${rawCmd.length}) exceeds maximum inspectable limit (${MAX_COMMAND_LENGTH})`,
      why: 'oversized commands risk hook timeout and cannot be verified within the fail-closed latency budget',
      how: 'split the work into smaller plain commands',
    };
  }

  const { segs, unclosed, pipedIndices } = splitSegments(rawCmd, isPowerShell);
  if (segs.length > MAX_SEGMENTS) {
    return {
      rule: 'fail-closed',
      detail: `command segment count (${segs.length}) exceeds maximum inspectable limit (${MAX_SEGMENTS})`,
      why: 'excessively chained commands risk hook timeout and cannot be verified safely',
      how: 'split the work into smaller plain commands',
    };
  }
  if (unclosed && /(?:\b(?:git|gh|curl|wget|iwr|irm|husky|lefthook|hookspath|rulesets|graphql)\b|(?:^|[\s;|&(])claude\s+plugin\b|--(?:no-v|force|admin))/i.test(rawCmd)) {
    return {
      rule: 'fail-closed',
      detail: 'unclosed quote or compound group in guarded command',
      why: 'unparseable shell commands cannot be verified against bypass-flag rules',
      how: 'fix quoting and run the plain command directly',
    };
  }

  const allEnvAssigns = [...inheritedEnvs];
  const assignedVars = inheritedVars ? new Map(inheritedVars) : new Map();

  for (let segIdx = 0; segIdx < segs.length; segIdx++) {
    const rawSeg = segs[segIdx];

    for (const sub of extractCommandSubstitutions(rawSeg, isPowerShell)) {
      const v = checkBypassFlags(sub, depth + 1, isPowerShell, allEnvAssigns, assignedVars);
      if (v) return v;
    }

    const psEnvM = rawSeg.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i);
    if (psEnvM) {
      const val = foldShellQuotesAndEscapes(expandVarsOutsideSingleQuotes(psEnvM[2].trim(), assignedVars, isPowerShell), isPowerShell);
      allEnvAssigns.push(`${psEnvM[1]}=${val}`);
      assignedVars.set(psEnvM[1], val);
      continue;
    }
    const psVarM = rawSeg.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
    if (psVarM) {
      const val = foldShellQuotesAndEscapes(expandVarsOutsideSingleQuotes(psVarM[2].trim(), assignedVars, isPowerShell), isPowerShell);
      assignedVars.set(psVarM[1], val);
      continue;
    }
    const psSetItem = rawSeg.match(/^Set-Item\s+(?:-Path\s+)?['"]?Env:[\\/]([A-Za-z_][A-Za-z0-9_]*)['"]?\s+(?:-Value\s+)?(.+)$/i);
    if (psSetItem) {
      const val = foldShellQuotesAndEscapes(expandVarsOutsideSingleQuotes(psSetItem[2].trim(), assignedVars, isPowerShell), isPowerShell);
      allEnvAssigns.push(`${psSetItem[1]}=${val}`);
      assignedVars.set(psSetItem[1], val);
      continue;
    }

    const parsedAssign = parseShellAssignments(rawSeg, isPowerShell);
    if (parsedAssign) {
      for (const tok of parsedAssign.tokens) {
        const eq = tok.indexOf('=');
        if (eq > 0) {
          const k = tok.slice(0, eq);
          const v = foldShellQuotesAndEscapes(expandVarsOutsideSingleQuotes(tok.slice(eq + 1), assignedVars, isPowerShell), isPowerShell);
          assignedVars.set(k, v);
          if (parsedAssign.isExport) allEnvAssigns.push(`${k}=${v}`);
        } else if (parsedAssign.isExport && assignedVars.has(tok)) {
          allEnvAssigns.push(`${tok}=${assignedVars.get(tok)}`);
        }
      }
      continue;
    }

    const expandedSeg = expandVarsOutsideSingleQuotes(rawSeg, assignedVars, isPowerShell);
    const { withoutRedirs, hasStdinRedir, exceededLimit } = extractRedirections(expandedSeg, isPowerShell);
    if (exceededLimit) {
      return {
        rule: 'fail-closed',
        detail: `redirection count exceeds maximum inspectable limit (${MAX_REDIRECTIONS_PER_SEGMENT})`,
        why: 'excessive redirections risk hook timeout and fail closed',
        how: 'reduce redirections and run a plain command',
      };
    }
    if (!withoutRedirs) continue;

    const grouped = unwrapOuterGroup(withoutRedirs, isPowerShell);
    if (grouped) {
      const v = checkBypassFlags(grouped.inner, depth + 1, isPowerShell, allEnvAssigns, assignedVars);
      if (v) return v;
      continue;
    }

    const tokens = tokenizeSimple(withoutRedirs, isPowerShell);
    if (!tokens.length) continue;
    const activeVarIdx = findActiveVarTokenIndices(withoutRedirs, isPowerShell);

    const { envAssigns, rest } = stripLeadingWrappers(tokens);
    const wrapperCount = tokens.length - rest.length;
    const activeEnvs = [...allEnvAssigns, ...envAssigns];
    if (!rest.length) continue;

    const nested = extractNestedShellCommands(rest, isPowerShell);
    if (nested.failClosed) return nested.failClosed;
    for (let ni = 0; ni < nested.commands.length; ni++) {
      const v = checkBypassFlags(nested.commands[ni], depth + 1, nested.commandModes[ni], activeEnvs, assignedVars);
      if (v) return v;
    }

    const bin = baseCmdName(rest[0]);
    const args = rest.slice(1);

    if ((pipedIndices.has(segIdx) || hasStdinRedir) && isShellOrInterpreterBin(bin)) {
      return {
        rule: 'fail-closed',
        detail: `piping or redirecting script input into ${bin} is blocked`,
        why: 'commands streamed into a shell or interpreter via pipe or stdin cannot be verified safely',
        how: 'run the plain literal command directly instead of piping into a shell or interpreter',
      };
    }

    if (activeVarIdx.has(wrapperCount) && hasUnexpandedShellVar(rest[0])) {
      return {
        rule: 'fail-closed',
        detail: `unexpanded variable in command (${rest[0]}) is blocked`,
        why: 'dynamic command names cannot be verified against trust-boundary rules',
        how: 'run the plain literal command without variable indirection',
      };
    }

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
        const keyEnvM = e.match(/^GIT_CONFIG_KEY_\d+=(.+)$/i);
        if (keyEnvM) {
          const v = checkGitConfigOverride(keyEnvM[1]);
          if (v) return v;
        }
        const paramsEnvM = e.match(/^GIT_CONFIG_PARAMETERS=(.+)$/i);
        if (paramsEnvM) {
          const v = checkGitConfigParametersEnv(paramsEnvM[1]);
          if (v) return v;
        }
        if (/^GIT_CONFIG_(?:GLOBAL|SYSTEM)=.+$/i.test(e)) {
          return {
            rule: 'bypass-git-config-override',
            detail: `git config file override (${e}) is blocked`,
            why: 'overriding GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM can inject uninspected core.hooksPath or push redirects',
            how: 'run plain git without GIT_CONFIG_GLOBAL/GIT_CONFIG_SYSTEM overrides',
          };
        }
      }
    }

    if (['git', 'gh', 'claude', 'curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm'].includes(bin)) {
      const skipMsgFlag = bin === 'git';
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (skipMsgFlag && (a === '-m' || a === '--message') && i + 1 < args.length) {
          i++;
          continue;
        }
        if (skipMsgFlag && (/^-m.+/.test(a) || a.startsWith('--message='))) continue;
        if (activeVarIdx.has(wrapperCount + 1 + i) && hasUnexpandedShellVar(a)) {
          return {
            rule: 'fail-closed',
            detail: `unexpanded variable (${a}) in ${bin} command is blocked`,
            why: 'unexpanded shell variables in guarded commands cannot be verified',
            how: `run the plain ${bin} command with literal flags and arguments`,
          };
        }
      }
    }

    if (bin === 'claude') {
      const claudePos = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--help' || a === '-h') { claudePos.length = 0; break; }
        if (a.startsWith('-')) continue;
        claudePos.push(a.toLowerCase());
      }
      if ((claudePos[0] === 'plugin' || claudePos[0] === 'plugins') && ['disable', 'uninstall', 'remove', 'rm'].includes(claudePos[1])) {
        return {
          rule: 'guardrail-file-write',
          detail: `claude ${claudePos[0]} ${claudePos[1]} is blocked`,
          why: 'disabling or uninstalling plugins mutates live Claude Code settings and can disarm active guardrails',
          how: 'ask the user directly before disabling or removing installed Claude Code plugins',
        };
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
      const VALUE_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '--reedit-message', '--author', '--date', '-o', '--push-option', '--receive-pack', '--exec', '--repo']);
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === '--') { postDashArgs.push(...subArgs.slice(i + 1)); break; }
        if (VALUE_FLAGS.has(a)) { i++; continue; }
        if (/^-(?:m|F|o).+/.test(a) || /^--(?:message|file|push-option|receive-pack|exec|repo)=/.test(a)) continue;
        flagArgs.push(a);
      }

      if (flagArgs.some((a) => {
        const eq = a.indexOf('=');
        const optName = eq >= 0 ? a.slice(0, eq) : a;
        return optName.length >= 6 && '--no-verify'.startsWith(optName);
      })) {
        return {
          rule: 'bypass-no-verify',
          detail: `git ${sub} --no-verify is blocked`,
          why: '--no-verify skips pre-commit, commit-msg, and pre-push verification hooks',
          how: `run git ${sub} without --no-verify and address any hook failure directly`,
        };
      }

      if (sub === 'commit') {
        if (flagArgs.some((a) => shortClusterHas(a, 'n', GIT_COMMIT_SHORT_VAL))) {
          return {
            rule: 'bypass-commit-short-no-verify',
            detail: 'short -n flag on git commit is blocked',
            why: 'the -n shorthand skips pre-commit and commit-msg verification hooks',
            how: 'run git commit without -n (for example: git commit -m "<message>")',
          };
        }
        for (const a of flagArgs) {
          if (!a.startsWith('-')) continue;
          const eq = a.indexOf('=');
          const optName = eq >= 0 ? a.slice(0, eq) : a;
          if (a.startsWith('--')) {
            if (!GIT_COMMIT_PLAIN_LONG.has(optName)) {
              return {
                rule: 'fail-closed',
                detail: `unrecognized or non-plain git commit option (${a}) is blocked`,
                why: 'abbreviated or unrecognized flags on git commit cannot be verified safely',
                how: 'run a plain git commit command using full standard option names',
              };
            }
          } else if (!isPlainShortCluster(a, GIT_COMMIT_PLAIN_SHORT, GIT_COMMIT_SHORT_VAL)) {
            return {
              rule: 'fail-closed',
              detail: `unrecognized short flag (${a}) on git commit is blocked`,
              why: 'unmodeled short flag clusters on git commit cannot be verified safely',
              how: 'run a plain git commit command using standard flags (for example: git commit -m "<message>")',
            };
          }
        }
      }

      // git config mutations: delegate all protected keys (core.hooksPath, include.path, includeIf.*.path, remote.*.push, push.default, branch.*.merge, url.*.insteadOf, alias.*)
      if (sub === 'config') {
        if (subArgs.some((a) => a === '-e' || a === '--edit')) {
          return {
            rule: 'bypass-git-config-override',
            detail: 'git config --edit is blocked',
            why: 'interactive git config edits can modify core.hooksPath, include.path, or push rules outside inspection',
            how: 'use read-only git config --get queries instead',
          };
        }
        const isReadOnly = subArgs.some((a) => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin'].includes(a));
        const isUnsetFlag = subArgs.some((a) => a === '--unset' || a === '--unset-all' || a === '--add' || a === '--replace-all');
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
        if (!isReadOnly && !isSubRead && isMutation && cfgKey) {
          const ov = checkGitConfigOverride(cfgKey);
          if (ov) return ov;
        }
      }

      if (sub === 'push') {
        const PUSH_VAL_OPTS = new Set(['o', 'r']);
        for (const a of flagArgs) {
          if (!a.startsWith('-')) continue;
          const eq = a.indexOf('=');
          const optName = eq >= 0 ? a.slice(0, eq) : a;
          const isFollowTags = eq < 0 && optName.length >= 5 && '--follow-tags'.startsWith(optName);
          if (
            a === '-f' ||
            (optName.length >= 4 && '--mirror'.startsWith(optName)) ||
            (optName.startsWith('--f') && !isFollowTags)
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
          if (a.startsWith('--')) {
            if (!GIT_PUSH_PLAIN_LONG.has(optName)) {
              return {
                rule: 'fail-closed',
                detail: `unrecognized or abbreviated git push option (${a}) is blocked`,
                why: 'abbreviated or unrecognized flags on git push cannot be verified safely',
                how: 'run a plain git push command using full standard option names (for example: git push -u origin <branch>)',
              };
            }
          } else if (!isPlainShortCluster(a, GIT_PUSH_PLAIN_SHORT, PUSH_VAL_OPTS)) {
            return {
              rule: 'fail-closed',
              detail: `unrecognized short flag (${a}) on git push is blocked`,
              why: 'unmodeled short flag clusters on git push cannot be verified safely',
              how: 'run a plain git push command using standard flags (for example: git push -u origin <branch>)',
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
      const ghRest = stripGhGlobalFlags(args);
      const sub1 = (ghRest[0] || '').toLowerCase();
      const sub2 = (ghRest[1] || '').toLowerCase();

      if (args.some((a) => {
        const eq = a.indexOf('=');
        const optName = (eq >= 0 ? a.slice(0, eq) : a).toLowerCase();
        const optVal = eq >= 0 ? a.slice(eq + 1).toLowerCase() : null;
        return optName.length >= 5 && '--admin'.startsWith(optName) && optVal !== 'false' && optVal !== '0';
      })) {
        return {
          rule: 'bypass-gh-admin',
          detail: 'gh --admin flag is blocked',
          why: '--admin bypasses required status checks and branch protection rules',
          how: 'wait for required checks and reviews to pass, then merge without --admin',
        };
      }

      if (sub1 === 'pr' && sub2 === 'merge' && args.some((a) => a === '--auto' || /^--auto=(?!false$|0$)/i.test(a))) {
        const hasTarget = ghRest.slice(2).some((a) => !a.startsWith('-') && (/^\d+$/.test(a) || /^https?:\/\//.test(a)));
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
        const v = checkGhApiSettingsWrite(ghRest.slice(1));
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

// ---- Self-contained Claude Code plugin module (`register(on)`) ----

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function getEventPayload(event) {
  if (!isPlainObj(event)) return null;
  const hasArgs = event.args !== undefined;
  const hasInput = event.input !== undefined;
  if (hasArgs && hasInput && event.args !== event.input) return null;
  const cand = hasArgs ? event.args : hasInput ? event.input : null;
  return isPlainObj(cand) ? cand : null;
}

function unwrapCapability(res) {
  if (res === null || res === undefined) return { ok: false, value: null };
  if (typeof res === 'string') return { ok: true, value: res };
  if (typeof res === 'object' && 'ok' in res) {
    return res.ok ? { ok: true, value: res.value } : { ok: false, value: null };
  }
  return { ok: true, value: res };
}

function normPureSlash(p) {
  let s = String(p ?? '').trim().replace(/\\/g, '/');
  if (!s) return '';
  s = s.replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[A-Za-z]:\/)/i, '');
  return s.replace(/\/+$/, '') || '/';
}

function resolvePurePath(rawPath, cwd, homeDir) {
  let s = String(rawPath ?? '').trim();
  if (!s) return '';
  const home = normPureSlash(homeDir);
  if (home) {
    if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
      s = home + s.slice(1);
    }
    s = s
      .replace(/\$\{HOME\}/g, home)
      .replace(/\$HOME(?![A-Za-z0-9_])/g, home)
      .replace(/\$env:USERPROFILE/gi, home)
      .replace(/\$env:HOME/gi, home)
      .replace(/%USERPROFILE%/gi, home);
  }
  if (/[$`]|%[A-Za-z_][A-Za-z0-9_]*%/.test(s)) return '';
  const norm = normPureSlash(s);
  const isAbs = norm.startsWith('/') || /^[A-Za-z]:(?:\/|$)/.test(norm);
  let combined = norm;
  if (!isAbs && cwd) {
    combined = `${normPureSlash(cwd)}/${norm}`;
  }
  let prefix = '';
  let rest = combined;
  if (combined.startsWith('//')) {
    prefix = '//';
    rest = combined.slice(2);
  } else if (/^[A-Za-z]:(?:\/|$)/.test(combined)) {
    prefix = `${combined.slice(0, 2)}/`;
    rest = combined.slice(3);
  } else if (combined.startsWith('/')) {
    prefix = '/';
    rest = combined.slice(1);
  }
  const stack = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
      else if (!prefix) stack.push('..');
    } else {
      stack.push(seg.replace(/:[^/]*$/, '').replace(/[. ]+$/, '') || seg);
    }
  }
  return prefix + stack.join('/');
}

function pureDirname(p) {
  const n = normPureSlash(p);
  if (!n || n === '/' || /^[A-Za-z]:\/?$/.test(n)) return n;
  const idx = n.lastIndexOf('/');
  if (idx <= 0) return n.startsWith('/') ? '/' : '';
  const parent = n.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

function pureKey(p) {
  return normPureSlash(p).toLowerCase();
}

function pureOverlaps(target, protectedPath) {
  const t = pureKey(target);
  const p = pureKey(protectedPath);
  if (!t || !p) return false;
  return (
    t === p ||
    t.startsWith(p === '/' ? '/' : `${p}/`) ||
    p.startsWith(t === '/' ? '/' : `${t}/`)
  );
}

async function safeFsStat($, p) {
  try {
    const r = unwrapCapability(await $.fs.stat(p));
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

async function safeFsRead($, p) {
  try {
    const r = unwrapCapability(await $.fs.read(p));
    if (!r.ok || r.value === null || r.value === undefined) return null;
    if (typeof r.value === 'string') return r.value;
    if (typeof r.value === 'object') return r.value.text ?? r.value.content ?? null;
    return null;
  } catch {
    return null;
  }
}

async function safeSessionCwd($) {
  try {
    const c = unwrapCapability(await $.session.cwd());
    return c.ok && typeof c.value === 'string' ? c.value : '';
  } catch {
    return '';
  }
}

async function safeHomeDir($) {
  try {
    const a = unwrapCapability(await $.env.get('BNDRY_TRUST_BOUNDARY_HOME'));
    if (a.ok && typeof a.value === 'string' && a.value.trim()) return a.value.trim();
  } catch {}
  try {
    const b = unwrapCapability(await $.env.get('HOME'));
    if (b.ok && typeof b.value === 'string' && b.value.trim()) return b.value.trim();
  } catch {}
  try {
    const c = unwrapCapability(await $.env.get('USERPROFILE'));
    if (c.ok && typeof c.value === 'string' && c.value.trim()) return c.value.trim();
  } catch {}
  return '';
}

async function inspectRepoViaDollar($, startDir) {
  if (!startDir) return null;
  let cur = normPureSlash(startDir);
  for (let i = 0; i < 48; i++) {
    const dotGit = `${cur}/.git`;
    const st = await safeFsStat($, dotGit);
    if (st) {
      const isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : Boolean(st.isDirectory || st.type === 'directory');
      const isFile = typeof st.isFile === 'function' ? st.isFile() : Boolean(st.isFile || st.type === 'file');
      let gitDir = '';
      let gitCommonDir = '';
      let isLinkedWorktree = false;
      if (isDir) {
        gitDir = dotGit;
        gitCommonDir = dotGit;
      } else if (isFile) {
        const content = await safeFsRead($, dotGit);
        const m = content && content.match(/^gitdir:\s*(.+)$/m);
        if (m) {
          gitDir = resolvePurePath(m[1].trim(), cur, '');
          const commonTxt = await safeFsRead($, `${gitDir}/commondir`);
          gitCommonDir = commonTxt ? resolvePurePath(commonTxt.trim(), gitDir, '') : gitDir;
          const backPtr = await safeFsRead($, `${gitDir}/gitdir`);
          const backResolved = backPtr ? resolvePurePath(backPtr.trim(), gitDir, '') : '';
          const primaryOfCommon = pureKey(gitCommonDir).endsWith('/.git') ? pureDirname(gitCommonDir) : '';
          const verified =
            pureKey(gitDir) !== pureKey(gitCommonDir) &&
            pureKey(pureDirname(gitDir)) === pureKey(`${gitCommonDir}/worktrees`) &&
            pureKey(backResolved) === pureKey(dotGit) &&
            (!primaryOfCommon || !pureKey(cur).startsWith(`${pureKey(primaryOfCommon)}/`) && pureKey(cur) !== pureKey(primaryOfCommon));
          if (!verified) {
            const parent = pureDirname(cur);
            if (!parent || parent === cur) break;
            cur = parent;
            continue;
          }
          isLinkedWorktree = true;
        }
      }
      if (gitDir) {
        let branch = 'HEAD';
        const headTxt = await safeFsRead($, `${gitDir}/HEAD`);
        const refM = headTxt && headTxt.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
        if (refM) branch = refM[1].trim();
        let defBranch = null;
        const originHead = await safeFsRead($, `${gitCommonDir}/refs/remotes/origin/HEAD`);
        const om = originHead && originHead.trim().match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
        if (om) defBranch = om[1].trim();
        if (!defBranch) {
          const hasMain = Boolean(await safeFsStat($, `${gitCommonDir}/refs/heads/main`));
          const hasMaster = Boolean(await safeFsStat($, `${gitCommonDir}/refs/heads/master`));
          if (hasMain && !hasMaster) defBranch = 'main';
          else if (hasMaster && !hasMain) defBranch = 'master';
        }
        return { topLevel: cur, gitDir, gitCommonDir, branch, defBranch, isLinkedWorktree };
      }
    }
    const parent = pureDirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

async function checkPluginProtectedPath($, rawTarget, cwd, homeDir) {
  const expanded = expandBracePatterns(rawTarget);
  if (!expanded.ok) {
    return {
      rule: 'fail-closed',
      detail: `unexpanded brace pattern (${rawTarget}) in write target is blocked`,
      why: 'complex brace expansions cannot be verified against guardrail paths',
      how: 'supply literal target paths inside a linked worktree',
    };
  }
  for (const candidate of expanded.values) {
    const resolved = resolvePurePath(candidate, cwd, homeDir);
    if (!resolved) {
      return {
        rule: 'fail-closed',
        detail: 'target file path could not be resolved',
        why: 'unresolvable paths cannot be verified against protected guardrail locations',
        how: 'supply a literal, non-empty file path inside a linked worktree',
      };
    }
    const low = pureKey(resolved);
    if (
      /(?:^|\/)\.git(?:\/|$)/.test(low) ||
      /(?:^|\/)\.bndry(?:\/|$)/.test(low) ||
      /(?:^|\/)\.claude\/plugins(?:\/|$)/.test(low) ||
      /(?:^|\/)\.gitconfig$/.test(low) ||
      /(?:^|\/)\.config\/git(?:\/|$)/.test(low) ||
      (homeDir && pureOverlaps(resolved, `${normPureSlash(homeDir)}/.claude`))
    ) {
      return {
        rule: 'guardrail-file-write',
        detail: `in-place write to protected path (${resolved}) is blocked`,
        why: 'mutating .git, .bndry, ~/.claude, or installed plugins can disarm guardrails',
        how: 'edit tracked guardrail templates only in a linked worktree on a feature branch',
      };
    }

    const hitsGuardrail =
      /(?:^|\/)\.claude(?:\/(?:hooks(?:\/|$)|settings\.json$|settings\.local\.json$)|$)/.test(low) ||
      /(?:^|\/)\.bndry-trust-boundary\.json$/.test(low);
    if (!hitsGuardrail) continue;

    const repo = await inspectRepoViaDollar($, pureDirname(resolved) || cwd);
    if (
      repo &&
      repo.isLinkedWorktree &&
      repo.defBranch &&
      repo.branch &&
      repo.branch !== repo.defBranch &&
      repo.branch !== 'HEAD' &&
      (pureKey(resolved) === pureKey(repo.topLevel) || pureKey(resolved).startsWith(`${pureKey(repo.topLevel)}/`))
    ) {
      continue;
    }
    return {
      rule: 'guardrail-file-write',
      detail: `in-place write to protected guardrail path (${resolved}) is blocked`,
      why: 'guardrail files may only be edited in a verified linked worktree on a non-default feature branch',
      how: 'create a linked worktree on a feature branch and make the edit there',
    };
  }
  return null;
}

async function checkPluginShellGuards($, rawCmd, isPowerShell, cwd, homeDir) {
  const { segs } = splitSegments(rawCmd, isPowerShell);
  for (const rawSeg of segs) {
    const { targets, withoutRedirs } = extractRedirections(rawSeg, isPowerShell);
    for (const rt of targets) {
      const v = await checkPluginProtectedPath($, foldShellQuotesAndEscapes(rt, isPowerShell), cwd, homeDir);
      if (v) return v;
    }
    if (!withoutRedirs) continue;
    const tokens = tokenizeSimple(withoutRedirs, isPowerShell);
    if (!tokens.length) continue;
    const { rest } = stripLeadingWrappers(tokens);
    if (!rest.length) continue;
    const bin = baseCmdName(rest[0]);
    const args = rest.slice(1);

    if (bin === 'git') {
      let subIdx = 0;
      const gOpts = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
      while (subIdx < args.length) {
        if (gOpts.has(args[subIdx])) { subIdx += 2; continue; }
        if (args[subIdx].startsWith('-')) { subIdx++; continue; }
        break;
      }
      const sub = (args[subIdx] || '').toLowerCase();
      const subArgs = args.slice(subIdx + 1);
      if (sub === 'apply' || sub === 'am') {
        const repo = await inspectRepoViaDollar($, cwd);
        if (repo && (!repo.isLinkedWorktree || repo.branch === repo.defBranch)) {
          return {
            rule: 'guardrail-file-write',
            detail: `git ${sub} in primary checkout is blocked`,
            why: 'patch commands can rewrite guardrail files in place without naming them',
            how: 'apply patches in a linked worktree on a feature branch',
          };
        }
      }
      if (['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'branch'].includes(sub) && cwd) {
        const repo = await inspectRepoViaDollar($, cwd);
        if (repo && repo.defBranch) {
          if (['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am'].includes(sub) && repo.branch === repo.defBranch) {
            return {
              rule: 'default-branch-commit',
              detail: `git ${sub} on default branch '${repo.defBranch}' is blocked`,
              why: 'modifying the default branch directly bypasses pull-request review',
              how: 'create a linked worktree on a feature branch first',
            };
          }
          if (sub === 'branch' && subArgs.some((a) => /^-(?:f|M|m|D|d)$|^--(?:force|move|delete)$/.test(a))) {
            const hitsDef = subArgs.some((a) => !a.startsWith('-') && a.replace(/^(?:refs\/)?heads\//, '') === repo.defBranch);
            if (hitsDef) {
              return {
                rule: 'default-branch-commit',
                detail: `git branch modifying default branch '${repo.defBranch}' is blocked`,
                why: 'force-moving or deleting the default branch bypasses branch protection',
                how: 'work on a feature branch instead',
              };
            }
          }
          if (sub === 'push') {
            if (subArgs.some((a) => a === '--all' || a === '--branches' || a === '--mirror') || repo.branch === repo.defBranch) {
              return {
                rule: 'default-branch-push',
                detail: `git push targeting default branch '${repo.defBranch}' is blocked`,
                why: 'direct pushes to the default branch bypass pull-request review',
                how: 'push a feature branch instead (git push -u origin feat/<name>)',
              };
            }
          }
        }
      }
      continue;
    }

    if (PLAIN_READONLY_BINS_PURE.has(bin)) continue;
    for (const a of args) {
      let cand = a;
      if (a.startsWith('-')) {
        const cm = a.match(/^-[A-Za-z][A-Za-z0-9-]*:(.+)$/);
        const eq = a.indexOf('=');
        if (cm) cand = cm[1];
        else if (eq > 0 && eq < a.length - 1) cand = a.slice(eq + 1);
        else continue;
      }
      const v = await checkPluginProtectedPath($, cand, cwd, homeDir);
      if (v) return v;
    }
  }
  return null;
}

export function register(on) {
  for (const tool of GUARDED_TOOLS) {
    on('tool.describe', { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') {
        return base;
      }
      if (base.description.includes(TRUST_BOUNDARY_HINT)) return base;
      return { ...base, description: `${base.description}\n\n${TRUST_BOUNDARY_HINT}` };
    });
  }

  on('tool.check', { tool: GUARDED_TOOLS }, async ($, event, next) => {
    try {
      const payload = getEventPayload(event);
      if (!payload) {
        return {
          decision: 'deny',
          reason: formatDenial(
            'fail-closed',
            'missing or conflicting tool payload',
            'ambiguous tool.check payloads fail closed',
            'retry with a valid single tool payload',
          ),
        };
      }
      let cwd = typeof event?.cwd === 'string' && event.cwd.trim() ? event.cwd.trim() : '';
      if (!cwd) {
        cwd = await safeSessionCwd($);
      }
      const homeDir = await safeHomeDir($);

      if (FILE_TOOLS.has(event?.tool)) {
        const rawTarget = event.tool === 'NotebookEdit'
          ? (payload.notebook_path ?? payload.file_path)
          : (payload.file_path ?? payload.path);
        if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
          return {
            decision: 'deny',
            reason: formatDenial(
              'fail-closed',
              `missing file path for ${event.tool}`,
              'file edits without a resolvable path fail closed',
              'provide a literal file_path inside your target worktree',
            ),
          };
        }
        const hit = await checkPluginProtectedPath($, rawTarget, cwd, homeDir);
        if (hit) {
          return {
            decision: 'deny',
            reason: formatDenial(hit.rule, hit.detail, hit.why, hit.how),
          };
        }
      } else if (SHELL_TOOLS.has(event?.tool) && typeof payload.command === 'string') {
        const isPs = event.tool === 'PowerShell';
        const hit =
          checkBypassFlags(payload.command, 0, isPs) ||
          await checkPluginShellGuards($, payload.command, isPs, cwd, homeDir);
        if (hit) {
          return {
            decision: 'deny',
            reason: formatDenial(hit.rule, hit.detail, hit.why, hit.how),
          };
        }
      }
      return await next(event);
    } catch (err) {
      return {
        decision: 'deny',
        reason: formatDenial(
          'fail-closed',
          `internal error (${err?.message || err})`,
          'trust-boundary fails closed on internal exceptions',
          'retry with a valid literal command',
        ),
      };
    }
  });
}
