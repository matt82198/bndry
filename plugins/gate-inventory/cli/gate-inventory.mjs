#!/usr/bin/env node
// Fail-closed dead-gate detector and Claude Code plugin (zero deps, no network, repo-generic).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_CONFIG_NAME = ".bndry-gate-inventory.json";
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__"]);
const DOC_OR_NON_INVOKER_EXTS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc"]);
const GIT_HOOK_NAMES = new Set([
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
]);
const NON_EXEC_SHELL_CMDS = new Set([
  "echo", "printf", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "paste",
  "ls", "dir", "pwd", "cd", "pushd", "popd", "mkdir", "rmdir",
  "rm", "cp", "mv", "ln", "chmod", "chown", "chgrp", "touch", "stat", "file",
  "grep", "egrep", "fgrep", "rg", "diff", "cmp",
  "sha256sum", "sha1sum", "md5sum", "shasum", "cksum",
  "test", "[", "[[", "true", "false", ":",
]);
const SHELL_INTERPRETER_RE = /^(?:sh|bash|zsh|dash|ksh|python[0-9.]*|py|node|deno|bun|pwsh|powershell|perl|ruby)(?:\.exe)?$/i;

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function normalizeRelPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const posix = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!posix || posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) return null;
  const parts = posix.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

function resolveRealOrExistingAncestor(targetPath) {
  let curr = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(curr);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) {
        throw err;
      }
      const parent = path.dirname(curr);
      if (parent === curr) {
        return path.resolve(targetPath);
      }
      tail.push(path.basename(curr));
      curr = parent;
    }
  }
}

function isWithinRoot(rootReal, targetPath) {
  let targetReal;
  try {
    targetReal = resolveRealOrExistingAncestor(targetPath);
  } catch {
    return false;
  }
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function globSegmentToRegExp(segment, fullPattern) {
  let re = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === "*") {
      if (segment[i + 1] === "*") {
        if (segment[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      const alts = [];
      let altStart = j;
      while (j < segment.length && depth > 0) {
        if (segment[j] === "{") depth += 1;
        else if (segment[j] === "}") {
          depth -= 1;
          if (depth === 0) {
            alts.push(segment.slice(altStart, j));
            break;
          }
        } else if (segment[j] === "," && depth === 1) {
          alts.push(segment.slice(altStart, j));
          altStart = j + 1;
        }
        j += 1;
      }
      if (depth !== 0) {
        throw new ConfigError(`Invalid glob pattern (unbalanced braces): ${fullPattern}`);
      }
      re += `(?:${alts.map((alt) => globSegmentToRegExp(alt, fullPattern)).join("|")})`;
      i = j + 1;
    } else if (ch === "}") {
      throw new ConfigError(`Invalid glob pattern (unbalanced braces): ${fullPattern}`);
    } else {
      re += escapeRe(ch);
      i += 1;
    }
  }
  return re;
}

export function globToRegExp(pattern) {
  const norm = String(pattern).trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return new RegExp(`^${globSegmentToRegExp(norm, pattern)}$`);
}

function walkFiles(rootDir, opts = {}) {
  const results = [];
  const skipDirs = opts.skipDirs ?? SKIP_DIRS;
  function visit(absDir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      throw new ConfigError(`Failed to read directory ${relPrefix || "."}: ${err.message}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        visit(path.join(absDir, entry.name), nextRel);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const absFile = path.join(absDir, entry.name);
        try {
          if (!fs.statSync(absFile).isFile()) continue;
        } catch (err) {
          if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
          throw new ConfigError(`Failed to stat file ${relPrefix ? `${relPrefix}/${entry.name}` : entry.name}: ${err.message}`);
        }
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        results.push(nextRel);
      }
    }
  }
  visit(rootDir, "");
  return results;
}

const HEREDOC_AFTER_OP_RE =
  /^(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|\\?([A-Za-z_][A-Za-z0-9_-]*))(?=[ \t;|&<>#]|$)/;

function interpreterLangForCmd(word) {
  if (!word) return null;
  const base = path.posix.basename(word.replace(/\\/g, "/")).replace(/\.exe$/i, "").toLowerCase();
  if (/^python[0-9.]*$|^py$/.test(base)) return "py";
  if (base === "node" || base === "deno" || base === "bun") return "js";
  if (base === "pwsh" || base === "powershell") return "ps1";
  if (base === "sh" || base === "bash" || base === "zsh" || base === "dash" || base === "ksh" || base === "perl" || base === "ruby") {
    return "sh";
  }
  return null;
}

function extractLeadingShellCommand(segment) {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length) {
    const raw = tokens[idx].replace(/^['"]|['"]$/g, "");
    if (
      raw === "if" || raw === "then" || raw === "else" || raw === "elif" || raw === "do" ||
      raw === "while" || raw === "until" || raw === "time" || raw === "!" || raw === "{" ||
      raw === "command" || raw === "builtin" || raw === "exec" || raw === "nohup"
    ) {
      idx += 1;
      continue;
    }
    if (raw === "env" || raw.endsWith("/env")) {
      idx += 1;
      while (idx < tokens.length && (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) {
        idx += 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      idx += 1;
      continue;
    }
    return raw;
  }
  return "";
}

function detectHeredocInterpreterLang(lineBeforeOp, lineAfterOp) {
  const segBefore = lineBeforeOp.split(/[;|&(]/).pop() || "";
  const leadingCmd = extractLeadingShellCommand(segBefore);
  const directLang = interpreterLangForCmd(leadingCmd);
  if (directLang) return directLang;
  const pipeIdx = lineAfterOp.indexOf("|");
  if (pipeIdx !== -1 && lineAfterOp[pipeIdx + 1] !== "|") {
    const afterPipe = lineAfterOp.slice(pipeIdx + 1).split(/[;|&)]/)[0] || "";
    const pipedCmd = extractLeadingShellCommand(afterPipe);
    return interpreterLangForCmd(pipedCmd);
  }
  return null;
}

function stripNonExecutingShellCommands(shellCode) {
  if (!shellCode || !shellCode.trim()) return shellCode;
  // Join unquoted trailing backslash line continuations so `echo \\\n  gates/x.sh` stays one command.
  const joined = shellCode.replace(/\\\r?\n/g, " ");
  const rawSegments = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  function pushSeg(sep) {
    rawSegments.push({ text: current, followedByPipe: sep === "|" });
    current = "";
  }

  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < joined.length) {
        current += ch + joined[++i];
        continue;
      }
      if (ch === "$" && joined[i + 1] === "(") {
        // Extract $(...) inside double quotes as its own command segment.
        let depth = 1;
        let j = i + 2;
        while (j < joined.length && depth > 0) {
          if (joined[j] === "\\" && j + 1 < joined.length) { j += 2; continue; }
          if (joined[j] === "(") depth += 1;
          else if (joined[j] === ")") depth -= 1;
          j += 1;
        }
        const inner = joined.slice(i + 2, depth === 0 ? j - 1 : j);
        rawSegments.push({ text: stripNonExecutingShellCommands(inner), followedByPipe: false });
        current += " ";
        i = j - 1;
        continue;
      }
      if (ch === "`") {
        let j = i + 1;
        while (j < joined.length && joined[j] !== "`") {
          if (joined[j] === "\\" && j + 1 < joined.length) j += 2;
          else j += 1;
        }
        const inner = joined.slice(i + 1, j);
        rawSegments.push({ text: stripNonExecutingShellCommands(inner), followedByPipe: false });
        current += " ";
        i = j;
        continue;
      }
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? joined[i - 1] : "";
      if (!/[A-Za-z0-9_]/.test(prev)) inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < joined.length) {
      current += ch + joined[++i];
      continue;
    }
    if (ch === "$" && joined[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < joined.length && depth > 0) {
        if (joined[j] === "\\" && j + 1 < joined.length) { j += 2; continue; }
        if (joined[j] === "(") depth += 1;
        else if (joined[j] === ")") depth -= 1;
        j += 1;
      }
      const inner = joined.slice(i + 2, depth === 0 ? j - 1 : j);
      rawSegments.push({ text: stripNonExecutingShellCommands(inner), followedByPipe: false });
      current += " ";
      i = j - 1;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < joined.length && joined[j] !== "`") {
        if (joined[j] === "\\" && j + 1 < joined.length) j += 2;
        else j += 1;
      }
      const inner = joined.slice(i + 1, j);
      rawSegments.push({ text: stripNonExecutingShellCommands(inner), followedByPipe: false });
      current += " ";
      i = j;
      continue;
    }
    if (ch === "|" && joined[i + 1] === "|") {
      pushSeg("||");
      i += 1;
      continue;
    }
    if (ch === "&" && joined[i + 1] === "&") {
      pushSeg("&&");
      i += 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "\n" || ch === "&" || ch === "(" || ch === ")") {
      pushSeg(ch);
      continue;
    }
    current += ch;
  }
  pushSeg("");

  const kept = [];
  for (let idx = 0; idx < rawSegments.length; idx++) {
    const seg = rawSegments[idx];
    const trimmed = seg.text.trim();
    if (!trimmed) continue;
    // Strip output redirection targets (e.g. `> gates/out.sh`, `2>> gates/out.sh`) so redirected paths are never treated as executed.
    const noOutRedir = trimmed.replace(/(?:^|[ \t])(?:\d*>>?)(?:&)?\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&()<>]+)/g, " ");
    const cmd = extractLeadingShellCommand(noOutRedir);
    const cmdBase = path.posix.basename(cmd.replace(/\\/g, "/")).replace(/\.exe$/i, "").toLowerCase();
    if (cmdBase === "cat" || cmdBase === "tac") {
      const nextCmd = seg.followedByPipe && idx + 1 < rawSegments.length
        ? extractLeadingShellCommand(rawSegments[idx + 1].text)
        : "";
      if (!SHELL_INTERPRETER_RE.test(path.posix.basename(nextCmd.replace(/\\/g, "/")))) {
        continue;
      }
    } else if (NON_EXEC_SHELL_CMDS.has(cmdBase)) {
      continue;
    }
    kept.push(noOutRedir);
  }
  return kept.join("\n");
}

export function stripShellComments(text, { filterNonExec = true } = {}) {
  const lines = text.split(/\r?\n/);
  const outLines = [];
  let heredocState = null;

  function flushHeredoc(state) {
    if (!state.lang) {
      for (let k = 0; k < state.bodyLines.length; k++) outLines.push("");
      return;
    }
    const bodyText = state.bodyLines.join("\n");
    if (state.lang === "py") outLines.push(stripPythonComments(bodyText));
    else if (state.lang === "js") outLines.push(stripJsComments(bodyText));
    else if (state.lang === "ps1") outLines.push(stripPowerShellComments(bodyText));
    else outLines.push(stripShellComments(bodyText, { filterNonExec }));
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (heredocState !== null) {
      const candidate = heredocState.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === heredocState.delim) {
        flushHeredoc(heredocState);
        heredocState = null;
        outLines.push("");
      } else {
        heredocState.bodyLines.push(line);
      }
      continue;
    }

    let out = "";
    let inSingle = false;
    let inDouble = false;
    let pendingHeredoc = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inSingle) {
        out += ch;
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        out += ch;
        if (ch === "\\" && i + 1 < line.length) {
          out += line[++i];
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (ch === "'") {
        // Ignore contractions / apostrophes preceded by a word character (e.g. "Don't skip lint")
        const prev = i > 0 ? line[i - 1] : "";
        if (/[A-Za-z0-9_]/.test(prev)) {
          out += ch;
          continue;
        }
        inSingle = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        out += ch;
        continue;
      }
      if (ch === "\\" && i + 1 < line.length) {
        out += ch + line[++i];
        continue;
      }
      if (ch === "#") {
        const prev = i === 0 ? "\n" : line[i - 1];
        if (prev === "\n" || prev === "\r" || prev === " " || prev === "\t" || prev === ";" || prev === "|" || prev === "&" || prev === "(") {
          break;
        }
      }
      if (
        pendingHeredoc === null &&
        ch === "<" &&
        line[i + 1] === "<" &&
        line[i + 2] !== "<" &&
        (i === 0 || line[i - 1] !== "<")
      ) {
        const afterOp = line.slice(i + 2);
        const hdMatch = HEREDOC_AFTER_OP_RE.exec(afterOp);
        if (hdMatch) {
          const stripTabs = hdMatch[1] === "-";
          const delim = hdMatch[2] || hdMatch[3] || hdMatch[4];
          const afterDelim = afterOp.slice(hdMatch[0].length);
          const lang = detectHeredocInterpreterLang(out, afterDelim);
          pendingHeredoc = { delim, stripTabs, lang, bodyLines: [] };
        }
      }
      out += ch;
    }

    outLines.push(filterNonExec ? stripNonExecutingShellCommands(out) : out);
    if (pendingHeredoc !== null) {
      heredocState = pendingHeredoc;
    }
  }
  if (heredocState !== null) {
    flushHeredoc(heredocState);
  }
  return outLines.join("\n");
}

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "yield", "await", "else", "do",
]);

export function stripJsComments(text) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  const templateBraceStack = [];
  let canStartRegex = true;
  let lastWord = "";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) out += text[++i];
      else if (ch === "'" || ch === "\n") { inSingle = false; canStartRegex = ch === "\n"; }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) out += text[++i];
      else if (ch === '"' || ch === "\n") { inDouble = false; canStartRegex = ch === "\n"; }
      continue;
    }
    if (inTemplate) {
      if (ch === "\\" && i + 1 < text.length) {
        out += ch + text[++i];
      } else if (ch === "$" && next === "{") {
        out += "${";
        i += 1;
        inTemplate = false;
        templateBraceStack.push(0);
        canStartRegex = true;
        lastWord = "";
      } else if (ch === "`") {
        out += ch;
        inTemplate = false;
        canStartRegex = false;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      lastWord = "";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 1;
      out += " ";
      lastWord = "";
      continue;
    }
    if (ch === "/" && canStartRegex) {
      // Consume regex literal /.../flags so quotes inside regex (e.g. /'/g) never open string state
      out += ch;
      i += 1;
      let inClass = false;
      while (i < text.length && text[i] !== "\n") {
        const rc = text[i];
        out += rc;
        if (rc === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
          out += text[++i];
        } else if (rc === "[") {
          inClass = true;
        } else if (rc === "]" && inClass) {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          break;
        }
        i += 1;
      }
      canStartRegex = false;
      lastWord = "";
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      lastWord = "";
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      out += ch;
      lastWord = "";
      continue;
    }
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          inTemplate = true;
          out += ch;
          lastWord = "";
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
    }
    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord += ch;
      canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(lastWord);
    } else if (!/\s/.test(ch)) {
      lastWord = "";
      canStartRegex = "([{:;,=!&|^~+-*%<>?".includes(ch);
    } else if (lastWord) {
      canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(lastWord);
      lastWord = "";
    }
  }
  return out;
}

export function stripPythonComments(text) {
  let out = "";
  let i = 0;
  let lineStart = true;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      out += "\n";
      lineStart = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      out += ch;
      i += 1;
      continue;
    }
    // Triple-quoted strings: strip if at top-level statement start (docstring), preserve inside calls/expressions.
    if ((ch === '"' || ch === "'") && text[i + 1] === ch && text[i + 2] === ch) {
      const quote = ch + ch + ch;
      const isDocstring = lineStart && bracketDepth === 0;
      let j = i + 3;
      while (j < text.length) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text.slice(j, j + 3) === quote) {
          j += 3;
          break;
        }
        j += 1;
      }
      if (isDocstring) {
        out += text.slice(i, j).replace(/[^\n]/g, " ");
      } else {
        out += text.slice(i, j);
      }
      lineStart = false;
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      lineStart = false;
      out += ch;
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out += c;
        if (c === "\\" && i + 1 < text.length) {
          out += text[++i];
        } else if (c === ch || c === "\n") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") bracketDepth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") bracketDepth = Math.max(0, bracketDepth - 1);
    lineStart = false;
    out += ch;
    i += 1;
  }
  return out;
}

export function stripPowerShellComments(text) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += text[++i];
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "`" && i + 1 < text.length) {
        out += text[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "<" && next === "#") {
      i += 2;
      while (i < text.length && !(text[i] === "#" && text[i + 1] === ">")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      out += " ";
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "`" && i + 1 < text.length) {
      out += ch + text[++i];
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

function stripCommentsForFile(filePath, text) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts" || ext === ".mts" || ext === ".cts") {
    return stripJsComments(text);
  }
  if (ext === ".py") {
    return stripPythonComments(text);
  }
  if (ext === ".ps1" || ext === ".psm1" || ext === ".psd1") {
    return stripPowerShellComments(text);
  }
  if (ext === ".sh" || ext === ".bash" || ext === ".zsh" || ext === ".yml" || ext === ".yaml") {
    return stripShellComments(text);
  }
  const firstLine = text.split(/\r?\n/, 1)[0] || "";
  if (/^#!.*\b(node|deno|bun)\b/i.test(firstLine)) {
    return stripJsComments(text);
  }
  if (/^#!.*\bpython/i.test(firstLine)) {
    return stripPythonComments(text);
  }
  if (/^#!.*\b(pwsh|powershell)\b/i.test(firstLine)) {
    return stripPowerShellComments(text);
  }
  return stripShellComments(text);
}

export function extractWorkflowCommands(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const commands = [];
  let inBlock = false;
  let blockBaseIndent = 0;
  let blockLines = [];
  let stepsIndent = -1;
  let stepPropIndent = -1;

  function flushBlock() {
    if (blockLines.length > 0) {
      const nonEmptyIndents = blockLines
        .filter((l) => l.trim() !== "")
        .map((l) => l.length - l.trimStart().length);
      const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
      const dedented = blockLines.map((l) => (l.trim() === "" ? "" : l.slice(minIndent)));
      const stripped = stripShellComments(dedented.join("\n"));
      if (stripped.trim()) commands.push(stripped);
      blockLines = [];
    }
    inBlock = false;
  }

  function handleRunRhs(rhs, baseIndent) {
    if (!rhs) return;
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(rhs)) {
      inBlock = true;
      blockBaseIndent = baseIndent;
      blockLines = [];
      return;
    }
    let cmd = rhs;
    if ((cmd.startsWith('"') && cmd.endsWith('"') && cmd.length >= 2) || (cmd.startsWith("'") && cmd.endsWith("'") && cmd.length >= 2)) {
      cmd = cmd.slice(1, -1);
    }
    const stripped = stripShellComments(cmd).trim();
    if (stripped) commands.push(stripped);
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (inBlock) {
      if (trimmed === "") {
        blockLines.push("");
        continue;
      }
      if (indent > blockBaseIndent) {
        blockLines.push(line);
        continue;
      }
      flushBlock();
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    if (stepsIndent >= 0) {
      const isListAtSteps = indent === stepsIndent && /^-(?:\s|$)/.test(trimmed);
      if (indent < stepsIndent || (indent === stepsIndent && !isListAtSteps)) {
        stepsIndent = -1;
        stepPropIndent = -1;
      }
    }

    const mSteps = line.match(/^(\s*)steps\s*:(?:\s+#.*|\s*)$/);
    if (mSteps) {
      stepsIndent = mSteps[1].length;
      stepPropIndent = -1;
      continue;
    }

    if (stepsIndent < 0) continue;

    const mItem = line.match(/^(\s*)-\s+(.*)$/);
    if (mItem && mItem[1].length >= stepsIndent && (stepPropIndent === -1 || mItem[1].length < stepPropIndent)) {
      const dashIndent = mItem[1].length;
      stepPropIndent = line.length - mItem[2].length;
      const mRunInline = mItem[2].match(/^run\s*:\s*(.*)$/);
      if (mRunInline) {
        handleRunRhs(mRunInline[1].trim(), dashIndent);
      }
      continue;
    }

    if (stepPropIndent >= 0) {
      if (indent < stepPropIndent) {
        stepPropIndent = -1;
      } else if (indent === stepPropIndent) {
        const mRunProp = trimmed.match(/^run\s*:\s*(.*)$/);
        if (mRunProp) {
          handleRunRhs(mRunProp[1].trim(), stepPropIndent);
        }
      }
    }
  }
  if (inBlock) flushBlock();
  return commands;
}

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  delete env.GIT_INDEX_FILE;
  return env;
}

function resolveGitHooksDir(root) {
  try {
    const out = execFileSync("git", ["config", "--path", "--get", "core.hooksPath"], {
      cwd: root,
      env: cleanGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (out) {
      return { dir: path.resolve(root, out), label: `core.hooksPath(${out})` };
    }
  } catch {
    // core.hooksPath unset or not a git repository; fall back to .git/hooks.
  }

  const dotGit = path.join(root, ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      return { dir: path.join(dotGit, "hooks"), label: ".git/hooks" };
    }
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m) {
        const gitDir = path.resolve(root, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonDirFile)) {
          try {
            const commonRel = fs.readFileSync(commonDirFile, "utf8").trim();
            if (commonRel) {
              const commonDir = path.resolve(gitDir, commonRel);
              return { dir: path.join(commonDir, "hooks"), label: ".git/hooks" };
            }
          } catch {
            // Fall through to gitDir/hooks if commondir is unreadable.
          }
        }
        return { dir: path.join(gitDir, "hooks"), label: ".git/hooks" };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function collectCommandsFromClaudeJson(obj, commands, inHooksContext) {
  if (Array.isArray(obj)) {
    for (const item of obj) collectCommandsFromClaudeJson(item, commands, inHooksContext);
    return;
  }
  if (!isPlainObj(obj)) return;
  for (const [key, val] of Object.entries(obj)) {
    if (key === "hooks") {
      collectCommandsFromClaudeJson(val, commands, true);
    } else if (inHooksContext && key === "command" && typeof val === "string") {
      const stripped = stripShellComments(val).trim();
      if (stripped) commands.push(stripped);
    } else if (val && typeof val === "object") {
      collectCommandsFromClaudeJson(val, commands, inHooksContext);
    }
  }
}

function readJsonStrict(absPath, label) {
  let raw;
  try {
    raw = fs.readFileSync(absPath, "utf8");
  } catch (err) {
    throw new ConfigError(`Failed to read ${label}: ${err.message}`);
  }
  try {
    // Windows editors and shells often save JSON with a UTF-8 BOM, which JSON.parse rejects.
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new ConfigError(`Invalid JSON in ${label}: ${err.message}`);
  }
}

export function loadConfig(root, configPath) {
  const absConfig = configPath ? path.resolve(root, configPath) : path.join(root, DEFAULT_CONFIG_NAME);
  if (!fs.existsSync(absConfig)) {
    throw new ConfigError(`Config file not found: ${configPath ?? DEFAULT_CONFIG_NAME}`);
  }
  const parsed = readJsonStrict(absConfig, configPath ?? DEFAULT_CONFIG_NAME);
  if (!isPlainObj(parsed)) {
    throw new ConfigError("Config must be a JSON object.");
  }
  if (!Array.isArray(parsed.gateGlobs) || parsed.gateGlobs.length === 0) {
    throw new ConfigError("Config must include a non-empty 'gateGlobs' array.");
  }
  const gateGlobs = [];
  for (const g of parsed.gateGlobs) {
    if (typeof g !== "string" || !g.trim()) {
      throw new ConfigError("Every entry in 'gateGlobs' must be a non-empty string.");
    }
    gateGlobs.push(g.trim());
  }

  let documentedGates = [];
  if (parsed.documentedGates !== undefined) {
    if (!Array.isArray(parsed.documentedGates)) {
      throw new ConfigError("'documentedGates' must be an array of gate paths.");
    }
    for (const d of parsed.documentedGates) {
      const norm = normalizeRelPath(d);
      if (!norm) {
        throw new ConfigError(`Invalid repo-relative path in 'documentedGates': ${JSON.stringify(d)}`);
      }
      documentedGates.push(norm);
    }
  }

  return {
    configPath: absConfig,
    gateGlobs,
    documentedGates,
    allowlist: parsed.allowlist,
  };
}

function loadAllowlist(root, rootReal, configAllowlist, cliAllowlistPath) {
  let hasAllowlist = false;
  let rawObj = null;
  let sourceLabel = "allowlist";

  if (cliAllowlistPath !== undefined && cliAllowlistPath !== null) {
    if (typeof cliAllowlistPath !== "string" || !cliAllowlistPath.trim()) {
      throw new ConfigError("--allowlist requires a non-empty file path.");
    }
    const absPath = path.resolve(root, cliAllowlistPath);
    if (!fs.existsSync(absPath)) {
      throw new ConfigError(`Allowlist file not found: ${cliAllowlistPath}`);
    }
    hasAllowlist = true;
    sourceLabel = cliAllowlistPath;
    rawObj = readJsonStrict(absPath, sourceLabel);
  } else if (configAllowlist !== undefined && configAllowlist !== null) {
    if (typeof configAllowlist === "string") {
      if (!configAllowlist.trim()) {
        throw new ConfigError("Config 'allowlist' path must be a non-empty string.");
      }
      const absPath = path.resolve(root, configAllowlist);
      if (!fs.existsSync(absPath)) {
        throw new ConfigError(`Allowlist file not found: ${configAllowlist}`);
      }
      hasAllowlist = true;
      sourceLabel = configAllowlist;
      rawObj = readJsonStrict(absPath, sourceLabel);
    } else if (isPlainObj(configAllowlist)) {
      hasAllowlist = true;
      rawObj = configAllowlist;
      sourceLabel = "config.allowlist";
    } else {
      throw new ConfigError("Config 'allowlist' must be a file path string or an object.");
    }
  }

  const validAllowlist = new Map();
  const allowlistErrors = [];
  if (!hasAllowlist) return { validAllowlist, allowlistErrors };

  if (!isPlainObj(rawObj) || !isPlainObj(rawObj.entries)) {
    throw new ConfigError(`${sourceLabel} must be an object with an 'entries' object.`);
  }

  for (const [rawKey, meta] of Object.entries(rawObj.entries)) {
    const norm = normalizeRelPath(rawKey);
    if (!norm) {
      throw new ConfigError(`Invalid repo-relative path in ${sourceLabel}: ${JSON.stringify(rawKey)}`);
    }
    const absEntry = path.resolve(rootReal, norm);
    if (!isWithinRoot(rootReal, absEntry)) {
      throw new ConfigError(`Allowlist path escapes repository root: ${rawKey}`);
    }
    const reason = isPlainObj(meta) && typeof meta.reason === "string" ? meta.reason.trim() : "";
    let exists = false;
    try {
      exists = fs.statSync(absEntry).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      allowlistErrors.push({ path: norm, kind: "stale-entry", message: `Allowlisted gate does not exist: ${norm}` });
      continue;
    }
    if (!reason) {
      allowlistErrors.push({ path: norm, kind: "missing-reason", message: `Allowlisted gate is missing a non-empty reason: ${norm}` });
      continue;
    }
    validAllowlist.set(norm, reason);
  }

  return { validAllowlist, allowlistErrors };
}

function collectRootInvokers(root, allFiles) {
  const textInvokers = []; // { label, sourceRelPath, text }
  const directModuleInvokers = []; // { label, targetRelPath }

  // 1. .github/workflows/*.yml and *.yaml
  const workflowFiles = allFiles.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f));
  for (const wf of workflowFiles) {
    const abs = path.join(root, wf);
    let content;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch (err) {
      throw new ConfigError(`Failed to read workflow ${wf}: ${err.message}`);
    }
    const commands = extractWorkflowCommands(content);
    if (commands.length > 0) {
      textInvokers.push({ label: `workflow:${wf}`, sourceRelPath: wf, text: commands.join("\n") });
    }
  }

  // 2. Git hooks (core.hooksPath if set, else .git/hooks)
  const hooksInfo = resolveGitHooksDir(root);
  if (hooksInfo && fs.existsSync(hooksInfo.dir)) {
    let entries;
    try {
      entries = fs.readdirSync(hooksInfo.dir, { withFileTypes: true });
    } catch (err) {
      throw new ConfigError(`Failed to read git hooks directory ${hooksInfo.label}: ${err.message}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!GIT_HOOK_NAMES.has(entry.name)) continue;
      const absHook = path.join(hooksInfo.dir, entry.name);
      let st;
      try {
        st = fs.statSync(absHook);
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        throw new ConfigError(`Failed to stat git hook ${hooksInfo.label}/${entry.name}: ${err.message}`);
      }
      if (!st.isFile()) continue;
      if (process.platform !== "win32" && (st.mode & 0o111) === 0) continue;
      let raw;
      try {
        raw = fs.readFileSync(absHook, "utf8");
      } catch (err) {
        throw new ConfigError(`Failed to read git hook ${hooksInfo.label}/${entry.name}: ${err.message}`);
      }
      const stripped = stripCommentsForFile(absHook, raw);
      const relHook = normalizeRelPath(path.relative(root, absHook));
      textInvokers.push({
        label: `git-hook:${hooksInfo.label}/${entry.name}`,
        sourceRelPath: relHook,
        text: stripped,
      });
    }
  }

  // 3. package.json scripts
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    const pkg = readJsonStrict(pkgPath, "package.json");
    if (isPlainObj(pkg) && isPlainObj(pkg.scripts)) {
      for (const [scriptName, cmd] of Object.entries(pkg.scripts)) {
        if (typeof cmd !== "string") continue;
        const stripped = stripShellComments(cmd).trim();
        if (stripped) {
          textInvokers.push({
            label: `package.json#scripts.${scriptName}`,
            sourceRelPath: "package.json",
            text: stripped,
          });
        }
      }
    }
  }

  // 4. Claude Code settings*.json and hooks.json
  const claudeJsonFiles = allFiles.filter(
    (f) =>
      f === ".claude/settings.json" ||
      f === ".claude/settings.local.json" ||
      f === ".claude/hooks.json" ||
      f === "hooks/hooks.json" ||
      f.endsWith("/hooks/hooks.json")
  );
  for (const rel of claudeJsonFiles) {
    const abs = path.join(root, rel);
    const parsed = readJsonStrict(abs, rel);
    const isHooksFile = rel.endsWith("hooks.json");
    const commands = [];
    collectCommandsFromClaudeJson(parsed, commands, isHooksFile);
    if (commands.length > 0) {
      textInvokers.push({ label: `claude:${rel}`, sourceRelPath: rel, text: commands.join("\n") });
    }
    if (isHooksFile && isPlainObj(parsed) && Array.isArray(parsed.modules)) {
      const baseDir = path.posix.dirname(rel);
      for (const modSpec of parsed.modules) {
        if (typeof modSpec !== "string" || !modSpec.trim()) continue;
        const joined = baseDir === "." ? modSpec.trim() : path.posix.join(baseDir, modSpec.trim());
        const resolved = normalizeRelPath(path.posix.normalize(joined));
        if (resolved) {
          directModuleInvokers.push({ label: `claude:${rel}#modules`, targetRelPath: resolved });
        }
      }
    }
  }

  return { textInvokers, directModuleInvokers };
}

function resolvePluginRootForSource(absRoot, sourceRelPath) {
  if (!sourceRelPath) return null;
  if (sourceRelPath === "hooks/hooks.json") return "";
  if (sourceRelPath.endsWith("/hooks/hooks.json")) {
    return sourceRelPath.slice(0, -"/hooks/hooks.json".length);
  }
  let dir = path.posix.dirname(sourceRelPath);
  for (let i = 0; i < 32; i++) {
    const manifestPath = dir === "." ? path.join(absRoot, ".claude-plugin", "plugin.json") : path.join(absRoot, dir, ".claude-plugin", "plugin.json");
    if (fs.existsSync(manifestPath)) {
      return dir === "." ? "" : dir;
    }
    if (dir === "." || dir === "") break;
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isShellSourceFile(filePath, rawContent) {
  if (!filePath) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".sh" || ext === ".bash" || ext === ".zsh" || ext === ".dash" || ext === ".ksh") return true;
  if (ext) return false;
  const firstLine = (rawContent || "").split(/\r?\n/, 1)[0] || "";
  return /^#!.*\b(sh|bash|zsh|dash|ksh)\b/i.test(firstLine);
}

function canonicalRealKey(absPath) {
  const real = fs.realpathSync(absPath);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function findReferencedGates(
  text,
  sourceRelPath,
  gateSet,
  {
    isRootInvoker = false,
    rootPosix = "",
    pluginRoot = null,
    absRoot = "",
    realToGates = null,
    realpathCache = null,
    resolveDotFromRoot = false,
  } = {}
) {
  const matched = new Set();
  const normalizedText = text.replace(/\\/g, "/");
  const normRoot = rootPosix ? path.posix.normalize(rootPosix) : "";
  const rootPrefix = normRoot ? (normRoot.endsWith("/") ? normRoot : `${normRoot}/`) : "";
  const rootPrefixLow = process.platform === "win32" ? rootPrefix.toLowerCase() : rootPrefix;
  const sourceDir = sourceRelPath ? path.posix.dirname(sourceRelPath) : ".";

  const pluginVarRe = /^(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT)\/+/;
  const repoRootVarRe = /^(?:\$\{(?:GITHUB_WORKSPACE|REPO_ROOT|ROOT)\}|\$(?:GITHUB_WORKSPACE|REPO_ROOT|ROOT))\/+/;
  const scriptDirVarRe = /^(?:\$\(dirname\s+["']?(?:\$0|\$\{?BASH_SOURCE(?:\[0\])?\}?)["']?\)|\$\{0%\/\*\}|\$PSScriptRoot)\/+/;

  const candidates = [];
  // 1. Extract unquoted/delimited tokens (preserving leading Windows drive prefix C:/...).
  const tokenRe = /(?:^|[\s"'`(\[=:,;|&])((?:[A-Za-z]:\/)?[^\s"'`()[\]=:,;|&<>]+)(?=$|[\s"'`)\],;:&|><])/g;
  let m;
  while ((m = tokenRe.exec(normalizedText)) !== null) {
    candidates.push(m[1]);
  }
  // 2. Also extract whole quoted string literals so quoted paths with spaces (e.g. "gates/pre commit.mjs") match intact.
  const quotedRe = /"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  while ((m = quotedRe.exec(normalizedText)) !== null) {
    const q = m[1] ?? m[2];
    if (q && q === q.trim() && q.includes(" ")) {
      candidates.push(q);
    }
  }

  for (const rawTok of candidates) {
    let tok = rawTok;
    let rootAnchored = false;
    let sourceDirAnchored = false;

    // Resolve ${CLAUDE_PLUGIN_ROOT}/... strictly against the plugin's own directory (never repo root by default)
    if (pluginVarRe.test(tok)) {
      if (pluginRoot === null) continue;
      const tail = tok.replace(pluginVarRe, "");
      tok = pluginRoot ? `${pluginRoot}/${tail}` : tail;
      rootAnchored = true;
    } else if (repoRootVarRe.test(tok)) {
      // Strip known repo-root variable prefixes (e.g. $GITHUB_WORKSPACE/..., $REPO_ROOT/..., $ROOT/...)
      tok = tok.replace(repoRootVarRe, "");
      rootAnchored = true;
    } else if (scriptDirVarRe.test(tok)) {
      tok = tok.replace(scriptDirVarRe, "");
      sourceDirAnchored = true;
    } else if (rootPrefix && (tok.startsWith("/") || /^[A-Za-z]:\//.test(tok))) {
      // Normalize absolute path segments (., .., //) before comparing against the canonical repo root prefix
      const normAbs = path.posix.normalize(tok);
      const cmp = process.platform === "win32" ? normAbs.toLowerCase() : normAbs;
      if (cmp.startsWith(rootPrefixLow)) {
        tok = normAbs.slice(rootPrefix.length);
        rootAnchored = true;
      } else {
        tok = normAbs;
      }
    }

    let resolved = null;
    if (sourceDirAnchored) {
      const joined = sourceDir === "." ? tok : path.posix.join(sourceDir, tok);
      resolved = normalizeRelPath(path.posix.normalize(joined));
    } else if (!rootAnchored && (tok.startsWith("./") || tok.startsWith("../"))) {
      if (isRootInvoker || resolveDotFromRoot) {
        resolved = normalizeRelPath(path.posix.normalize(tok));
      } else if (sourceRelPath) {
        const joined = sourceDir === "." ? tok : path.posix.join(sourceDir, tok);
        resolved = normalizeRelPath(path.posix.normalize(joined));
      }
    } else {
      resolved = normalizeRelPath(path.posix.normalize(tok));
    }

    if (!resolved) continue;
    if (resolved !== sourceRelPath && gateSet.has(resolved)) {
      matched.add(resolved);
    }
    if (absRoot && realToGates) {
      let realKey;
      if (realpathCache && realpathCache.has(resolved)) {
        realKey = realpathCache.get(resolved);
      } else {
        try {
          realKey = canonicalRealKey(path.join(absRoot, resolved));
        } catch {
          realKey = null;
        }
        if (realpathCache) realpathCache.set(resolved, realKey);
      }
      if (realKey && realToGates.has(realKey)) {
        for (const gateRel of realToGates.get(realKey)) {
          if (gateRel !== sourceRelPath) matched.add(gateRel);
        }
      }
    }
  }

  return matched;
}

export function checkGateInventory({ root = process.cwd(), configPath, allowlistPath } = {}) {
  const absRoot = path.resolve(root);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    throw new ConfigError(`Repository root does not exist or is not a directory: ${absRoot}`);
  }
  const rootReal = fs.realpathSync(absRoot);

  const config = loadConfig(absRoot, configPath);
  const { validAllowlist, allowlistErrors } = loadAllowlist(absRoot, rootReal, config.allowlist, allowlistPath);

  const allFiles = walkFiles(absRoot);
  const globRegexes = config.gateGlobs.map(globToRegExp);
  const gateRelPaths = allFiles.filter((rel) => {
    const ext = path.extname(rel).toLowerCase();
    if (DOC_OR_NON_INVOKER_EXTS.has(ext)) return false;
    return globRegexes.some((re) => re.test(rel));
  });

  if (gateRelPaths.length === 0) {
    throw new ConfigError(`No gate files matched gateGlobs: ${JSON.stringify(config.gateGlobs)}`);
  }

  const gateSet = new Set(gateRelPaths);
  const documentedGateSet = new Set(config.documentedGates);
  const rootPosix = rootReal.replace(/\\/g, "/");
  const realToGates = new Map();
  const realpathCache = new Map();
  for (const gateRel of gateRelPaths) {
    try {
      const key = canonicalRealKey(path.join(absRoot, gateRel));
      realpathCache.set(gateRel, key);
      if (!realToGates.has(key)) realToGates.set(key, []);
      realToGates.get(key).push(gateRel);
    } catch {
      // Ignore unresolvable paths here; read errors fail closed during BFS.
    }
  }

  const { textInvokers, directModuleInvokers } = collectRootInvokers(absRoot, allFiles);

  const invokersByGate = new Map(gateRelPaths.map((p) => [p, []]));
  const liveSet = new Set();
  const queuedSet = new Set();
  const queue = [];

  function markGateLive(targetRel, label) {
    if (!invokersByGate.get(targetRel).includes(label)) {
      invokersByGate.get(targetRel).push(label);
    }
    if (!liveSet.has(targetRel)) {
      liveSet.add(targetRel);
    }
    if (!queuedSet.has(targetRel)) {
      queuedSet.add(targetRel);
      queue.push(targetRel);
    }
  }

  for (const dm of directModuleInvokers) {
    let matchedGate = false;
    if (gateSet.has(dm.targetRelPath)) {
      markGateLive(dm.targetRelPath, dm.label);
      matchedGate = true;
    }
    let dmRealKey = null;
    try {
      dmRealKey = canonicalRealKey(path.join(absRoot, dm.targetRelPath));
    } catch {
      dmRealKey = null;
    }
    if (dmRealKey && realToGates.has(dmRealKey)) {
      for (const gateRel of realToGates.get(dmRealKey)) {
        markGateLive(gateRel, dm.label);
        matchedGate = true;
      }
    }
    // Even if a registered hooks.json module is outside gateGlobs, traverse it so gates it imports/invokes are marked LIVE.
    if (!matchedGate && !queuedSet.has(dm.targetRelPath)) {
      const absMod = path.join(absRoot, dm.targetRelPath);
      const ext = path.extname(dm.targetRelPath).toLowerCase();
      if (!DOC_OR_NON_INVOKER_EXTS.has(ext) && fs.existsSync(absMod)) {
        queuedSet.add(dm.targetRelPath);
        queue.push(dm.targetRelPath);
      }
    }
  }

  for (const inv of textInvokers) {
    const pluginRoot = resolvePluginRootForSource(absRoot, inv.sourceRelPath);
    const refs = findReferencedGates(inv.text, inv.sourceRelPath, gateSet, {
      isRootInvoker: true,
      rootPosix,
      pluginRoot,
      absRoot,
      realToGates,
      realpathCache,
    });
    for (const target of refs) {
      markGateLive(target, inv.label);
    }
  }

  // BFS fixed-point reachability from live root invokers only.
  // A gate invoked only by another dead gate (or in a disconnected cycle) stays DEAD.
  while (queue.length > 0) {
    const current = queue.shift();
    const absCurrent = path.join(absRoot, current);
    let content;
    try {
      content = fs.readFileSync(absCurrent, "utf8");
    } catch (err) {
      throw new ConfigError(`Failed to read live invoker/gate ${current}: ${err.message}`);
    }
    const stripped = stripCommentsForFile(absCurrent, content);
    const pluginRoot = resolvePluginRootForSource(absRoot, current);
    const isShell = isShellSourceFile(absCurrent, content);
    const shellChangesDir = isShell && /\b(?:cd|pushd)\s+/.test(stripped);
    const refs = findReferencedGates(stripped, current, gateSet, {
      isRootInvoker: false,
      rootPosix,
      pluginRoot,
      absRoot,
      realToGates,
      realpathCache,
      resolveDotFromRoot: isShell && !shellChangesDir,
    });
    for (const target of refs) {
      markGateLive(target, `transitive:${current}`);
    }
  }

  // Reject stale allowlist entries that point to non-gate files or gates that are already LIVE.
  for (const allowPath of [...validAllowlist.keys()]) {
    if (!gateSet.has(allowPath) && !documentedGateSet.has(allowPath)) {
      validAllowlist.delete(allowPath);
      allowlistErrors.push({
        path: allowPath,
        kind: "stale-entry",
        message: `Allowlisted path does not match any configured gate: ${allowPath}`,
      });
    } else if (liveSet.has(allowPath)) {
      validAllowlist.delete(allowPath);
      allowlistErrors.push({
        path: allowPath,
        kind: "stale-entry",
        message: `Allowlisted gate is already wired (LIVE); remove stale allowlist entry: ${allowPath}`,
      });
    }
  }

  const results = [];
  const deadGates = [];
  const allowlistedGates = [];
  const liveGates = [];

  for (const relPath of gateRelPaths) {
    if (liveSet.has(relPath)) {
      liveGates.push(relPath);
      results.push({ path: relPath, status: "LIVE", invokers: invokersByGate.get(relPath) });
    } else if (validAllowlist.has(relPath)) {
      allowlistedGates.push(relPath);
      results.push({ path: relPath, status: "ALLOWLISTED", invokers: [], reason: validAllowlist.get(relPath) });
    } else {
      deadGates.push(relPath);
      results.push({ path: relPath, status: "DEAD", invokers: [] });
    }
  }

  const deadDocumentedGates = [];
  const missingDocumentedGates = []; // subset of deadDocumentedGates whose path does not exist
  for (const docGate of config.documentedGates) {
    const wired = liveSet.has(docGate) || validAllowlist.has(docGate);
    if (!wired) {
      deadDocumentedGates.push(docGate);
      if (!fs.statSync(path.join(absRoot, docGate), { throwIfNoEntry: false })) {
        missingDocumentedGates.push(docGate);
      }
    }
  }

  const ok = deadGates.length === 0 && deadDocumentedGates.length === 0 && allowlistErrors.length === 0;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    totalGates: gateRelPaths.length,
    liveGates,
    allowlistedGates,
    deadGates,
    deadDocumentedGates,
    missingDocumentedGates,
    allowlistErrors,
    gates: results,
  };
}

function parseCliArgs(argv) {
  const opts = { root: process.cwd(), configPath: undefined, allowlistPath: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--root" || arg === "--config" || arg === "--allowlist") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        throw new ConfigError(`Option ${arg} requires a value.`);
      }
      const val = argv[++i];
      if (arg === "--root") opts.root = val;
      else if (arg === "--config") opts.configPath = val;
      else if (arg === "--allowlist") opts.allowlistPath = val;
    } else {
      throw new ConfigError(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
    const report = checkGateInventory(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      for (const g of report.gates) {
        if (g.status === "LIVE") {
          process.stdout.write(`LIVE        ${g.path} (${g.invokers.join(", ")})\n`);
        } else if (g.status === "ALLOWLISTED") {
          process.stdout.write(`ALLOWLISTED ${g.path} (reason: ${g.reason})\n`);
        } else {
          process.stdout.write(`DEAD        ${g.path}\n`);
        }
      }
      for (const d of report.deadDocumentedGates) {
        const problem = report.missingDocumentedGates.includes(d) ? "does not exist" : "is not wired";
        process.stderr.write(`ERROR: documented gate ${problem}: ${d}\n`);
      }
      for (const err of report.allowlistErrors) {
        process.stderr.write(`ERROR: ${err.message}\n`);
      }
      process.stdout.write(
        `Summary: ${report.liveGates.length} live, ${report.allowlistedGates.length} allowlisted, ${report.deadGates.length} dead (total ${report.totalGates})\n`
      );
    }
    return report.exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`FATAL: ${message}\n`);
    return 2;
  }
}

function isEntry() {
  if (!process.argv[1]) return false;
  try {
    let selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    let argPath = fs.realpathSync(path.resolve(process.argv[1]));
    if (process.platform === "win32") {
      selfPath = selfPath.toLowerCase();
      argPath = argPath.toLowerCase();
    }
    return selfPath === argPath;
  } catch {
    return false;
  }
}

if (isEntry()) {
  process.exitCode = runCli();
}
