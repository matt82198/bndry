// Portable zero-import Claude Code plugin module for @bndry.dev/trust-boundary.
// Zero dependencies, no network, no node:* imports (satisfies claude plugin validate).

export const CAPABILITIES = Object.freeze([
  'guardrail-file-protection',
  'bypass-flag-blocking',
  'default-branch-protection',
  'hash-chained-denial-log',
  'fail-closed-boundaries',
]);

export const TRUST_BOUNDARY_HINT =
  'Trust boundary: never edit hook scripts or .claude/settings.json in a primary checkout (use a linked git worktree on a feature branch), never pass --no-verify / -c core.hooksPath / --force / gh pr merge --admin, and never commit or push directly to the repository default branch.';

const GUARDED_TOOLS = Object.freeze(['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

export function formatDenial(rule, detail, why, how) {
  return `[trust-boundary:${rule}] ${detail}. Why: ${why}. How to proceed: ${how}`;
}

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

function extractCommandSubstitutionsPure(rawCmd) {
  const subs = [];
  let inSingle = false;
  for (let i = 0; i < rawCmd.length; i++) {
    const ch = rawCmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '\\' && i + 1 < rawCmd.length) {
      i++;
      continue;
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
          if (c === "'") subSingle = true;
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

function splitPureSegments(cmd) {
  const segs = [];
  let cur = '';
  let quote = null;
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
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      if (cmd[i + 1] === '&') {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      const prev = i > 0 ? cmd[i - 1] : '';
      const next = cmd[i + 1] || '';
      if (next === '>' || prev === '>' || prev === '<') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs.map((s) => s.replace(/^[\s({]+/, '').replace(/[\s)}]+$/, '').trim()).filter(Boolean);
}

function tokenizePure(seg) {
  const toks = [];
  let cur = '';
  let quote = null;
  let has = false;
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
      if (has) {
        toks.push(cur);
        cur = '';
        has = false;
      }
      continue;
    }
    has = true;
    if (ch === "'" || ch === '"') quote = ch;
    else cur += ch;
  }
  if (has) toks.push(cur);
  return toks;
}

const PROSE_BINS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk']);

function checkBypassPure(rawCmd, depth = 0) {
  if (depth > 4) {
    return formatDenial('fail-closed', 'nested command exceeded maximum inspection depth', 'deeply nested shell commands fail closed', 'run the command directly');
  }
  for (const sub of extractCommandSubstitutionsPure(rawCmd)) {
    const v = checkBypassPure(sub, depth + 1);
    if (v) return v;
  }
  const segs = splitPureSegments(rawCmd);
  const assigned = new Map();
  const activeEnvs = [];
  for (const seg of segs) {
    const psEnv = seg.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i);
    if (psEnv) {
      const val = psEnv[2].trim().replace(/^['"]|['"]$/g, '');
      activeEnvs.push(`${psEnv[1]}=${val}`);
      continue;
    }
    if (/^export\s+/.test(seg)) {
      for (const tok of tokenizePure(seg.replace(/^export\s+/, ''))) {
        const eq = tok.indexOf('=');
        if (eq > 0) {
          const k = tok.slice(0, eq);
          const v = tok.slice(eq + 1);
          assigned.set(k, v);
          activeEnvs.push(`${k}=${v}`);
        } else if (assigned.has(tok)) {
          activeEnvs.push(`${tok}=${assigned.get(tok)}`);
        }
      }
      continue;
    }
    const toks = tokenizePure(seg);
    if (!toks.length) continue;
    if (toks.every((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) {
      for (const t of toks) {
        const eq = t.indexOf('=');
        assigned.set(t.slice(0, eq), t.slice(eq + 1));
      }
      continue;
    }
    let idx = 0;
    const segEnvs = [...activeEnvs];
    while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx])) {
      segEnvs.push(toks[idx++]);
    }
    const rest = toks.slice(idx);
    if (!rest.length) continue;
    const bin = rest[0].replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
    const args = rest.slice(1);
    if (PROSE_BINS.has(bin)) continue;

    if (['git', 'npm', 'npx', 'yarn', 'pnpm'].includes(bin)) {
      for (const e of segEnvs) {
        if (/^(?:HUSKY=0|HUSKY_SKIP_HOOKS=.+|SKIP_SIMPLE_GIT_HOOKS=.+|LEFTHOOK=0)$/i.test(e)) {
          return formatDenial('bypass-hook-env', `hook-skipping environment variable (${e}) is blocked`, 'disabling git hooks via environment variables bypasses verification', 'run without hook-skipping environment variables');
        }
      }
    }

    if (bin === 'git') {
      let sIdx = 0;
      const gWithArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
      while (sIdx < args.length) {
        const a = args[sIdx];
        if (a === '-c' && sIdx + 1 < args.length) {
          if (/^core\.hookspath=/i.test(args[sIdx + 1])) {
            return formatDenial('bypass-hooks-path', `git -c ${args[sIdx + 1]} is blocked`, 'overriding core.hooksPath disables git hooks', 'run git without -c core.hooksPath');
          }
          sIdx += 2;
          continue;
        }
        if (a.startsWith('-c') && a.length > 2 && /^core\.hookspath=/i.test(a.slice(2))) {
          return formatDenial('bypass-hooks-path', `git ${a} is blocked`, 'overriding core.hooksPath disables git hooks', 'run git without -c core.hooksPath');
        }
        if (gWithArg.has(a)) { sIdx += 2; continue; }
        if (a.startsWith('-')) { sIdx++; continue; }
        break;
      }
      const sub = (args[sIdx] || '').toLowerCase();
      const subArgs = args.slice(sIdx + 1);
      const flagArgs = [];
      const postDash = [];
      const VAL_FLAGS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '--reedit-message', '--author', '--date']);
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === '--') { postDash.push(...subArgs.slice(i + 1)); break; }
        if (VAL_FLAGS.has(a)) { i++; continue; }
        if (/^-(?:m|F).+/.test(a) || /^--(?:message|file)=/.test(a)) continue;
        flagArgs.push(a);
      }
      if (flagArgs.includes('--no-verify')) {
        return formatDenial('bypass-no-verify', `git ${sub} --no-verify is blocked`, '--no-verify skips verification hooks', `run git ${sub} without --no-verify`);
      }
      if (sub === 'commit' && flagArgs.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) {
        return formatDenial('bypass-commit-short-no-verify', 'git commit -n (--no-verify shorthand) is blocked', '-n skips commit hooks', 'run git commit without -n');
      }
      if (sub === 'config') {
        const pos = subArgs.filter((a) => !a.startsWith('-'));
        const isSet = pos[0]?.toLowerCase() === 'set';
        const key = isSet ? pos[1]?.toLowerCase() : pos[0]?.toLowerCase();
        const hasVal = isSet ? pos.length >= 3 : pos.length >= 2;
        const isRead = subArgs.some((a) => ['--get', '--get-all', '--get-regexp', '--unset', '--list', '-l'].includes(a)) || ['get', 'unset', 'list'].includes(pos[0]?.toLowerCase());
        if (!isRead && hasVal && key === 'core.hookspath') {
          return formatDenial('bypass-hooks-path', 'setting git config core.hooksPath is blocked', 'changing core.hooksPath disables git hooks', 'leave core.hooksPath unchanged');
        }
      }
      if (sub === 'push') {
        for (const a of flagArgs) {
          if (a === '--force' || a === '-f' || a === '--force-with-lease' || a.startsWith('--force-with-lease=') || a === '--force-if-includes' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
            return formatDenial('bypass-force-push', `git push ${a} is blocked`, 'force-pushing rewrites remote history', 'push without force flags');
          }
        }
        for (const a of [...flagArgs.filter((x) => !x.startsWith('-')), ...postDash]) {
          if (a.startsWith('+') && a.length > 1) {
            return formatDenial('bypass-force-push', `git push force refspec (${a}) is blocked`, 'a leading + refspec forces a non-fast-forward update', 'push without the leading + prefix');
          }
        }
      }
    }

    if (bin === 'gh') {
      const sub1 = (args[0] || '').toLowerCase();
      const sub2 = (args[1] || '').toLowerCase();
      if (args.some((a) => a === '--admin' || /^--admin=(?!false$|0$)/i.test(a))) {
        return formatDenial('bypass-gh-admin', 'gh --admin flag is blocked', '--admin bypasses branch protection', 'wait for checks and merge without --admin');
      }
      if (sub1 === 'repo' && ['edit', 'delete', 'rename', 'archive', 'unarchive'].includes(sub2) && !args.includes('--help') && !args.includes('-h')) {
        return formatDenial('bypass-repo-settings-write', `gh repo ${sub2} is blocked`, 'modifying repository settings is human-only', `ask the repository owner instead of running gh repo ${sub2}`);
      }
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
          reason: formatDenial('fail-closed', 'missing or conflicting tool payload', 'ambiguous tool.check payloads fail closed', 'retry with a valid single tool payload'),
        };
      }
      if (SHELL_TOOLS.has(event?.tool) && typeof payload.command === 'string') {
        const denyReason = checkBypassPure(payload.command);
        if (denyReason) return { decision: 'deny', reason: denyReason };
      }
      return await next(event);
    } catch (err) {
      return {
        decision: 'deny',
        reason: formatDenial('fail-closed', `internal error (${err?.message || err})`, 'trust-boundary fails closed on internal exceptions', 'retry with a valid literal command'),
      };
    }
  });
}
