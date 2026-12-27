// @bndry.dev/claim-binding (v0.1.0) — Pure claim-binding & measured-cap evaluator +
// Claude Code plugin module (zero node:* imports, zero dependencies, no network).

export const CAPABILITIES = Object.freeze([
  'stop-claim-binding',
  'contradiction-detection',
  'measured-cap',
  'transcript-replay',
  'bounded-fail-closed',
]);

export const CLAIM_BINDING_HINT =
  'Claim-binding (Stop hook): before reporting a PR as merged, CI as green, tests as passing, a branch as clean/pushed, or a deploy as live, run the check in this turn so its tool output backs the claim.';

export const STATE_WORDS = Object.freeze([
  'merged', 'green', 'passing', 'clean', 'fixed', 'resolved',
  'verified', 'synced', 'in sync', 'up to date',
  'deployed', 'published', 'shipped', 'live',
]);

const IDENTIFIER_GATED = new Set(['merged', 'green', 'clean', 'deployed', 'published', 'shipped', 'live']);
const NOUN_GATED = new Set(['live', 'clean']);

export const DEFAULT_CONFIG = Object.freeze({
  measuredCap: true,
  maxConsecutiveBlocks: 3,
  denialCap: 2,
  window: 25,
  turnWindowMax: 200,
  minWords: 20,
  overrideMarker: '[[CLAIMS-UNBOUND]]',
});

export const TAIL_BYTES = 2 * 1024 * 1024;
export const STDIN_TIMEOUT_DEFAULT_MS = 7000;
export const STDIN_TIMEOUT_FLOOR_MS = 2000;
export const PUSH_CLAIM_KEY = 'push-state';
export const SUBAGENT_ESCAPE_NOTE = 'escape tokens are not honoured from a subagent';
export const QUOTE_MAX = 300;
export const MAX_QUOTED = 3;

// ============================================================================
// Inlined helper: subagent detection & escape-token scoping
// ============================================================================

export function isSubagentPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return true;
  if (payload.agent_id !== undefined || payload.agent_type !== undefined) return true;
  const tp = payload.transcript_path;
  if (tp !== undefined) {
    if (typeof tp !== 'string' || tp.trim() === '') return true;
    if (/(?:^|[\\/])subagents(?:[\\/]|$)/i.test(tp)) return true;
  }
  return false;
}

export function escapeHonoured(payload, carriesToken) {
  return Boolean(carriesToken) && !isSubagentPayload(payload);
}

export function laneEscapeSuffix(payload, carriesToken) {
  return carriesToken && isSubagentPayload(payload) ? ` ${SUBAGENT_ESCAPE_NOTE}.` : '';
}

// ============================================================================
// Binding kinds & contradiction rules (universal dev/CI/git/deploy commands)
// ============================================================================

const CONTRA_GENERIC = /\bnot ok\b|\bFAILURE\b|\bFAIL\b|\bfail\s+[1-9]\d*\b|\b[1-9]\d*\s+fail(?:ed|ing)\b|\bfail(?:ed|ing):\s*[1-9]|\bERROR\b|\bROLLBACK\b|\bDIRTY\b|\bCONFLICTING\b/;
const DEPLOY_CONTRA = /\b(?:error|fail(?:ed|ure|ing)?|rollback|timed\s*out|exceeded\s+its\s+progress\s+deadline|abort(?:ed)?|denied|forbidden|unauthorized|rejected)\b|\bERR!/i;
const DRAFT_RELEASE = /"isDraft"\s*:\s*true\b|\bdraft\s*:\s*true\b|^\s*draft\b|\(draft\)/im;
const SHELL_UNSAFE = /[\r\n|;`$<>]|\|\||(?<!&)&(?!&)|&&&/;
const CI_PENDING_OR_FAIL = /\b(?:IN_PROGRESS|QUEUED|PENDING|FAILURE|FAIL|ERROR|CANCELLED|TIMED_OUT)\b/i;
const DIRTY_STATUS = /Changes not staged|Changes to be committed|Untracked files|^\s*(?:[MADRCU?]{1,2})\s+\S/m;

function staysWithinCwd(dir) {
  const clean = String(dir ?? '').replace(/^(["'])(.*)\1$/, '$2').trim();
  if (!clean || /^(?:[\\/]|[A-Za-z]:|~)/.test(clean)) return false;
  let depth = 0;
  for (const seg of clean.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (--depth < 0) return false; } else depth += 1;
  }
  return true;
}

function commandStaysInRepo(command) {
  const text = String(command ?? '').trim().replace(/\s+2>&1\s*$/, '').trim();
  if (!text || SHELL_UNSAFE.test(text)) return false;
  for (const part of text.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean)) {
    const cd = /^cd\s+(.+)$/.exec(part);
    if (cd && !staysWithinCwd(cd[1])) return false;
    for (const cm of part.matchAll(/(?:^|\s)-C\s+("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g)) if (!staysWithinCwd(cm[1])) return false;
  }
  return true;
}

function parseRevListRange(command, { requireCount = false } = {}) {
  const cmd = commandStaysInRepo(command) ? unwrapSingleCommand(command) : null;
  const m = cmd && /^git\s+(?:-C\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)\s+)*rev-list\s+(.+)$/.exec(cmd);
  if (!m) return null;
  let hasLR = false;
  let hasCount = false;
  const pos = [];
  for (const rawTok of m[1].trim().match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"]+)/g) || []) {
    const tok = rawTok.replace(/^(["'])(.*)\1$/, '$2');
    if (tok === '--left-right') hasLR = true;
    else if (tok === '--count') hasCount = true;
    else if (tok.startsWith('-') || tok === '--') return null;
    else pos.push(tok);
  }
  const rm = hasLR && (!requireCount || hasCount) && pos.length === 1 ? /^(\S+?)\.\.\.(\S+)$/.exec(pos[0]) : null;
  if (!rm) return null;
  const [, left, right] = rm;
  const sameHex = /^[0-9a-f]{7,40}$/i.test(left) && /^[0-9a-f]{7,40}$/i.test(right) && shaMatch(left.toLowerCase(), right.toLowerCase());
  return left === right || sameHex ? null : { left, right };
}

function unwrapSingleCommand(command) {
  let text = String(command ?? '').trim();
  if (!text) return null;
  // Strip harmless trailing 2>&1 redirection only.
  text = text.replace(/\s+2>&1\s*$/, '').trim();
  if (SHELL_UNSAFE.test(text)) return null;
  const parts = text.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!/^cd\s+(?:"[^"\n]+"|'[^'\n]+'|[\w~./:\\-]+)$/.test(parts[i])) return null;
  }
  let cmd = parts[parts.length - 1];
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+/.test(cmd)) {
    cmd = cmd.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+/, '');
  }
  return cmd || null;
}

function commandMatchesKind(k, command) {
  if (k === 'revList') return parseRevListRange(command) !== null;
  const unwrapped = unwrapSingleCommand(command);
  if (unwrapped && KIND[k].cmd.test(unwrapped)) return true;
  if (k === 'ghPr' || k === 'ghRuns' || k === 'prMergeable') {
    const refs = prRefsOf(command);
    if (refs.length > 0) {
      if (k === 'ghPr') return refs.some((r) => r.operation === 'view');
      if (k === 'ghRuns') return refs.some((r) => r.operation === 'checks') || /\bstatusCheckRollup\b/.test(command);
      if (k === 'prMergeable') return refs.some((r) => r.operation === 'view') && /\b(?:mergeable|mergeStateStatus)\b/.test(command);
    }
  }
  return false;
}

const KIND = {
  ghPr: {
    cmd: /^gh\s+pr\s+(?:view|list)\b/,
    ok: (r) => /\bMERGED\b/.test(r) && !/\b(?:OPEN|CLOSED)\b/.test(r),
    contradicts: (r) => /\b(?:OPEN|CLOSED)\b/.test(r),
  },
  ghRuns: {
    cmd: /^gh\s+(?:run\s+(?:list|view)\b|pr\s+checks\b|pr\s+view\b[^\n]*statusCheckRollup)/,
    ok: (r) => /\b(?:SUCCESS|pass(?:ed|ing)?)\b/i.test(r) && !CI_PENDING_OR_FAIL.test(r),
    contradicts: (r) => CI_PENDING_OR_FAIL.test(r),
  },
  prMergeable: {
    cmd: /^gh\s+pr\s+view\b[^\n;&|]*\b(?:mergeable|mergeStateStatus)\b/,
    ok: (r) => /\b(?:MERGEABLE|CLEAN)\b/.test(r) && !/\b(?:CONFLICTING|DIRTY|UNKNOWN)\b/.test(r),
    contradicts: (r) => /\b(?:CONFLICTING|DIRTY)\b/.test(r),
  },
  testRun: {
    cmd: /^(?:node\s+--test|pytest|python3?\s+-m\s+(?:unittest|pytest)|(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|cargo\s+test|go\s+test|vitest|jest|mocha|node\s+\S*\.test\.m?js)\b/,
    ok: (r) => (/\bexit[ =:]*0\b|\bpass(?:ed|ing)?\b|\bok\b/i.test(r)) && !CONTRA_GENERIC.test(r),
    contradicts: (r) => CONTRA_GENERIC.test(r),
  },
  revList: {
    cmd: /^git\s+(?:-C\s+\S+\s+)?rev-list\s+--left-right\b/,
    ok: (r) => /^\s*0\s+0\s*$/m.test(r),
    contradicts: (r) => /^\s*(?:[1-9]\d*\s+\d+|\d+\s+[1-9]\d*)\s*$/m.test(r),
  },
  gitStatus: {
    cmd: /^git\s+(?:-C\s+\S+\s+)?status\b/,
    ok: (r) => (/working tree clean/i.test(r) || r.trim() === '') && !DIRTY_STATUS.test(r),
    contradicts: (r) => DIRTY_STATUS.test(r),
  },
  deployRun: {
    cmd: /^(?!.*(?:^|\s)--(?:dry-run|draft)(?:=|\s|$))(?!^gh\s+release\s+create\b.*\s-d(?:\s|$))(?:kubectl\s+rollout\s+status|helm\s+(?:upgrade|install)|terraform\s+apply|fly\s+deploy|vercel\b[^\n]*--prod|npm\s+publish|cargo\s+publish|gh\s+release\s+(?:create|view))\b/,
    ok: (r) => r.trim().length > 0 && !CONTRA_GENERIC.test(r) && !DEPLOY_CONTRA.test(r) && !DRAFT_RELEASE.test(r),
    contradicts: (r) => CONTRA_GENERIC.test(r) || DEPLOY_CONTRA.test(r) || DRAFT_RELEASE.test(r),
  },
};

const BINDINGS = {
  merged: ['ghPr'],
  green: ['ghRuns', 'testRun'],
  passing: ['testRun', 'ghRuns'],
  clean: ['gitStatus', 'testRun', 'ghRuns'],
  fixed: ['testRun', 'ghRuns'],
  resolved: ['testRun', 'ghRuns'],
  verified: ['testRun', 'ghRuns', 'ghPr', 'gitStatus', 'revList', 'deployRun'],
  synced: ['revList'],
  'in sync': ['revList'],
  'up to date': ['revList'],
  deployed: ['deployRun'],
  published: ['deployRun'],
  shipped: ['deployRun'],
  live: ['deployRun'],
};

const NEED = {
  ghPr: 'gh pr view <N> --json state,mergeCommit showing MERGED',
  ghRuns: 'gh pr checks <N> or gh run view showing SUCCESS with no pending/failing checks',
  prMergeable: 'gh pr view <N> --json mergeable showing MERGEABLE',
  testRun: 'a test run (node --test / pytest / npm test / cargo test / go test) passing with 0 failures',
  revList: 'git rev-list --left-right --count origin/main...HEAD showing 0 0',
  gitStatus: 'git status showing a clean working tree',
  deployRun: 'a deploy/release status command (kubectl rollout status / gh release view / npm publish) succeeding',
};

// ============================================================================
// Prose parsing, identifier gate, negation, hedging & attribution
// ============================================================================

const SUBJECT_NOUN = /\b(?:pull requests?|PRs?|merge requests?|CI|checks?|builds?|workflows?|pipelines?|tests?|suites?|branch(?:es)?|worktrees?|repos?|repositories|main|master|deploys?|deployments?|releases?|production|prod)\b/i;
const PR_NOUN = /\b(?:pull requests?|PRs?|merge requests?)\b/i;
const CI_NOUN = /\b(?:CI|checks?|builds?|workflows?|pipelines?)\b/i;
const BRANCH_NOUN = /\b(?:branch(?:es)?|worktrees?|working tree|repo|repository|git)\b/i;

const NEGATION = /\b(?:no|not|never|none|nothing|neither|nor|without|unbound|unverified|placeholder)\b|n['’]t\b/i;
const PREDICATE_BREAK = /\b(?:and|or|but)\s+(?:is|was|are|were|has|have|had|got|been|also|then|now)\b/gi;
const CLAUSE_CONJ = /\b(?:and|but|while|whereas)\b/gi;
const FINITE_VERB = /\b(?:is|was|are|were|has|have|had|got|been|remains?|looks?|appears?)\b/i;
const negationScope = (before) => {
  let cut = 0;
  for (const m of before.matchAll(PREDICATE_BREAK)) cut = m.index + m[0].length;
  for (const m of before.matchAll(CLAUSE_CONJ)) {
    const afterConj = before.slice(m.index + m[0].length);
    if (FINITE_VERB.test(afterConj)) cut = Math.max(cut, m.index + m[0].length);
  }
  return before.slice(cut);
};

const QUALIFIER_AFTER = /\byet\b|\bnot a real\b/i;
const ATTRIBUTOR = '(?:agents?|subagents?|workers?|bots?|hooks?|ci|scripts?|tools?|users?|they|he|she|reports?|summary|summaries|logs?|output)';
const SAY_VERB = '(?:reports|reported|says?|said|claims?|claimed|states?|stated)';
const QUALIFIED_SENTENCE = new RegExp([
  '\\bunverified\\b', '\\bnot verified\\b', '\\bcould not verify\\b', '\\bcouldn[\'’]t verify\\b',
  '\\breported by\\b', `\\baccording to (?:the |a )?${ATTRIBUTOR}(?![\\w-])`,
  `(?<![\\w-])${ATTRIBUTOR}(?:['’]s)?\\s+(?:[\\w-]+\\s+){0,2}?${SAY_VERB}(?![\\w-])`,
  '(?<![\\w-])(?:was|were|is|are|been|being|also|already|first)\\s+(?:[\\w-]+\\s+)?(?:reported|claimed|said)(?![\\w-])',
].join('|'), 'i');

const SENTENCE_END = /(?<=[.!?])\s|\n/;
const HEDGE_BEFORE = /\b(?:until|unless|if|when|whenever|as soon as|provided(?: that)?|whether|awaiting|pending|expected|to be|will|would|shall|should|must|going to|about to|plans? to|planned to)\b/i;
const REQUIREMENT_BEFORE = /\b(?:needs?|needed|requires?|required(?!\s+(?:checks?|status(?:es)?|gates?|tests?|suites?|workflows?|builds?|pipelines?|reviews?|jobs?)\b)|waiting on|once|after|before|to get)\b/i;
const requirementHedged = (before) => REQUIREMENT_BEFORE.test(before.trim().split(/\s+/).slice(-8).join(' '));
const MODAL_AFTER = /\b(?:will|would|shall|should|must|to be|needs? to|is to)\b/i;
const hedgedAfter = (after) => {
  const m = MODAL_AFTER.exec(after);
  if (!m) return false;
  const between = after.slice(0, m.index).trim();
  return between.split(/\s+/).filter(Boolean).length <= 3 && !/\b(?:and|or|but|so|then)\b/i.test(between);
};
const CLAUSE_BREAK = /[.!?;:\n,]|\b(?:but|however|now|instead|although|though)\b/i;

const ID_TOKENS = /\bPRs?\s*#?\s*(\d+)\b|#(\d+)\b|\bpull\/(\d+)\b|\b(v\d+(?:\.\d+)+)\b|\b((?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40})\b|\brun\s*(?:id\s*)?#?(\d{5,})\b/gi;
export function identifiersIn(text) {
  return [...String(text ?? '').matchAll(ID_TOKENS)].map((m) => (m[1] || m[2] || m[3]
    ? { id: String(Number(m[1] || m[2] || m[3])), pr: true }
    : { id: (m[4] || m[5] || m[6]).toLowerCase(), pr: false }));
}

function sentenceStart(prose, start) {
  for (let i = start - 1; i >= 0; i--) {
    const ch = prose[i];
    if (ch === '\n' || ((ch === '.' || ch === '!' || ch === '?') && i + 1 < start && /\s/.test(prose[i + 1]))) return i + 1;
  }
  return 0;
}
function sentenceEnd(prose, end) {
  for (let i = end; i < prose.length; i++) {
    const ch = prose[i];
    if (ch === '\n' || ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === prose.length || /\s/.test(prose[i + 1])))) return i;
  }
  return prose.length;
}
export const sentenceSpan = (prose, start, end) => prose.slice(sentenceStart(prose, start), sentenceEnd(prose, end));
export function sentenceWithEnd(prose, start, end) {
  const e = sentenceEnd(prose, end);
  return prose.slice(sentenceStart(prose, start), e) + (e < prose.length && prose[e] !== '\n' ? prose[e] : '');
}

const ATTRIBUTED_QUOTE_RE = /(\b(?:user|said|says|wrote|writes|verbatim|quoted?|asked|told)\b[^"“”\n]{0,80}?)["“](?:(?!\n[ \t]*\n)[\s\S]){0,1500}?["”]/gi;
const BARE_QUOTED_STATE_RE = /^(?:merged|green|passing|clean|fixed|resolved|verified|synced|in\s+sync|up\s+to\s+date|deployed|published|shipped|live|pushed|on\s+origin|on\s+the\s+remote)[.,;:!?]*$/i;
const keepBareState = (s, inner) => (BARE_QUOTED_STATE_RE.test(inner.trim()) ? ` ${inner} ` : ' '.repeat(s.length));
export const stripQuoted = (text) => String(text ?? '')
  .replace(/```[\s\S]*?```|```(?:(?!\n[ \t]*\n)[\s\S])*/g, (s) => s.replace(/[^\n]/g, ' '))
  .replace(ATTRIBUTED_QUOTE_RE, (s, lead) => lead + s.slice(lead.length).replace(/[^\n]/g, ' '))
  .replace(/`([^`\n]*)`/g, keepBareState)
  .replace(/"([^"\n]*)"|“([^”\n]*)”/g, (s, a, b) => keepBareState(s, a ?? b ?? ''));

const wordRe = (w) => new RegExp(`(?<![\\w-])${w.replace(/ /g, '\\s+')}(?![\\w-])`, 'gi');

const PROCEDURE_VERB = /\b(?:it|they|agents?|workers?)\s+(?:will\s+|must\s+|should\s+)?(?:brings?|runs?|merges?|rebases?|pushes|checks?|fix(?:es)?|resolves?|verifies?|updates?|opens?)\b/i;
const PROCEDURE_LEAD = /^\s*for\s+(?:each|every|all)\b/i;
const PLAN_MODAL = /\b(?:will|should|must|shall|need(?:s)?\s+to|going to|plans?\s+to)\b/i;
const DONE_AUX = /\b(?:was|were|had|did|has|have|been|brought|ran|merged|pushed|fixed|resolved|verified|updated|opened)\b/i;
export function isProcedureSentence(sentence) {
  if (DONE_AUX.test(sentence) || !PROCEDURE_VERB.test(sentence)) return false;
  return PROCEDURE_LEAD.test(sentence) || PLAN_MODAL.test(sentence);
}

const ATTRIB_BEFORE = /(?:^|[\s(])(?:a|an|the|its|their|our|his|her|with|using|per|these|those|any|every|each|some)\s+$/i;
const NOT_NOUN_AFTER = new Set([
  'in', 'on', 'to', 'and', 'or', 'but', 'by', 'as', 'at', 'for', 'from', 'into', 'now', 'yet', 'again', 'so', 'then',
  'is', 'was', 'are', 'were', 'if', 'when', 'that', 'which', 'because', 'with', 'after', 'before', 'once', 'since',
  'via', 'of', 'the', 'a', 'an', 'it', 'this', 'there', 'here', 'we', 'i', 'he', 'she', 'they', 'not', 'too', 'also',
  'both', 'all', 'will', 'would', 'should', 'has', 'have', 'had',
]);
export function attributiveUse(prose, start, end) {
  if (!ATTRIB_BEFORE.test(prose.slice(Math.max(0, start - 20), start))) return false;
  const m = /^[ \t]+([A-Za-z][\w-]*)/.exec(prose.slice(end, end + 40));
  return !!m && !NOT_NOUN_AFTER.has(m[1].toLowerCase());
}

const MERGE_INTO_BRANCH = [
  /\bmerged\s+(?:origin\/)?(?:main|master)\s+into\b/gi,
  /\b(?:origin\/)?(?:main|master)\s+merged\s+in\b/gi,
  /\bmerged\s+origin\/(?:main|master)\b/gi,
];
function isMergeIntoBranch(prose, start, end) {
  const winStart = Math.max(0, start - 40);
  const local = prose.slice(winStart, Math.min(prose.length, end + 40));
  return MERGE_INTO_BRANCH.some((re) => [...local.matchAll(re)].some((m) => start >= winStart + m.index && end <= winStart + m.index + m[0].length));
}

function clauseBefore(prose, start) {
  const parts = prose.slice(Math.max(0, start - 60), start).split(CLAUSE_BREAK);
  return parts[parts.length - 1];
}
function clauseAfter(prose, end) {
  return prose.slice(end, end + 40).split(CLAUSE_BREAK)[0];
}

const COORD_CLAUSE_SPLIT = /[;:\n]|\b(?:but|however|although|though|whereas|while)\b|,\s+\b(?:and|but|so|yet)\b/gi;
function activeClauseAround(prose, start, end) {
  let s = 0;
  for (let i = start - 1; i >= 0; i--) if (prose[i] === '.' || prose[i] === '!' || prose[i] === '?' || prose[i] === '\n') { s = i + 1; break; }
  const sent = prose.slice(s, sentenceEnd(prose, end));
  let cs = 0;
  let ce = sent.length;
  for (const m of sent.matchAll(COORD_CLAUSE_SPLIT)) {
    if (m.index + m[0].length <= start - s) cs = m.index + m[0].length;
    else if (m.index >= end - s) { ce = m.index; break; }
  }
  return sent.slice(cs, ce);
}

export function isAssertion(prose, start, end) {
  const before = clauseBefore(prose, start);
  const after = clauseAfter(prose, end);
  if (NEGATION.test(negationScope(before)) || HEDGE_BEFORE.test(before) || requirementHedged(before) || QUALIFIER_AFTER.test(after) || hedgedAfter(after)) {
    return false;
  }
  return !QUALIFIED_SENTENCE.test(activeClauseAround(prose, start, end));
}

// ============================================================================
// PR reference extraction & command-order result matching
// ============================================================================

const PULL_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i;
const VALUE_FLAGS = new Set(['-q', '--jq', '-t', '--template', '--json']);
const REPO_VALUE = /^[\w.-]+\/[\w.-]+$/;
const normRepo = (v) => (v && REPO_VALUE.test(v) ? v.toLowerCase() : null);
const normalizeNumber = (v) => String(v).replace(/^0+(?=\d)/, '');
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const STATE_PROJECTION = /^(?:\.state(?:\s*\|\s*ascii_upcase)?|"(?:PR|#)\d+ \\\(\.state\)(?: \\\(\.(?:mergeCommit\.oid|headRefOid)\[0:\d+\]\))*")$/;

function prRefsInArgs(args, defaultRepo, lookup) {
  const tokens = args.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"]+)+/g) || [];
  const unquote = (t) => t?.replace(/^(['"])(.*)\1$/, '$2');
  let repo;
  let target;
  let stateRead = true;
  let literal = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--repo' || t.startsWith('-R') || t.startsWith('--repo=')) {
      const value = t === '--repo' || t === '-R' ? tokens[++i] : t.replace(/^(?:--repo=|-R=?)/, '');
      if (repo !== undefined || !(repo = normRepo(unquote(value)))) return [];
    } else if (VALUE_FLAGS.has(t) || /^--(?:json|jq|template)=/.test(t)) {
      const eq = t.indexOf('=');
      const flag = eq < 0 ? t : t.slice(0, eq);
      const value = unquote(eq < 0 ? tokens[++i] : t.slice(eq + 1));
      if (!value) return [];
      if (flag === '--json') stateRead &&= value.split(',').includes('state');
      else stateRead &&= (flag === '-q' || flag === '--jq') && STATE_PROJECTION.test(value);
    } else if (target === undefined && !t.startsWith('-')) {
      target = unquote(t);
      literal = t.startsWith("'");
    } else {
      return [];
    }
  }
  if (!target) return [];
  const url = PULL_URL.exec(target);
  if (url) {
    if (repo && repo !== normRepo(url[1])) return [];
    return [{ num: normalizeNumber(url[2]), repo: normRepo(url[1]), stateRead }];
  }
  const variable = !literal && /^\$(?:\{(\w+)\}|(\w+))$/.exec(target);
  const nums = variable ? lookup(variable[1] || variable[2]) : /^\d+$/.test(target) ? [target] : [];
  return nums.map((n) => ({ num: normalizeNumber(n), repo: repo ?? defaultRepo, stateRead }));
}

export function prRefsOf(command, defaultRepo = null) {
  const refs = [];
  const masked = String(command ?? '').replace(QUOTED, (q) => 'x'.repeat(q.length));
  let cwdRepo = defaultRepo;
  let loop;
  let offset = 0;
  for (const separator of masked.matchAll(/;|&&|\n|$/g)) {
    const segment = masked.slice(offset, separator.index).trim();
    const source = String(command ?? '').slice(offset, separator.index).trim();
    offset = separator.index + separator[0].length;
    if (!segment) continue;
    if (/^cd\s+(?:[\w~./:\\-]+)$/.test(segment)) {
      cwdRepo = null;
      continue;
    }
    const header = /^for\s+(\w+)\s+in\s+(\d+(?:[ \t]+\d+)*)$/.exec(segment);
    if (header && !loop) { loop = header; continue; }
    if (segment === 'done' && loop) { loop = null; continue; }
    const call = /^(do\s+)?gh\s+pr\s+(view|checks)\b/.exec(segment);
    if (call) {
      if (!!loop !== !!call[1]) return [];
      const lookup = (name) => (loop?.[1] === name ? loop[2].split(/\s+/) : []);
      const targets = prRefsInArgs(source.slice(call[0].length), cwdRepo, lookup);
      if (!targets.length) return [];
      for (const target of targets) refs.push({ ...target, operation: call[2] });
      continue;
    }
    return [];
  }
  if (loop) return [];
  return refs;
}

const refMatches = (ref, claim) => ref.num === claim.num && ref.repo === claim.repo;
const prLabel = (num, repo) => (repo ? `${repo}#${num}` : `#${num}`);

export function repoFromRemote(url) {
  const m = /^(?:https?:\/\/(?:[^/@\s]+@)?|ssh:\/\/(?:[^/@\s]+@)?|git:\/\/|git@)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?\s*$/i.exec(String(url || '').trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

const STATE_VALUE = /^(?:OPEN|MERGED|CLOSED)$/;
function stateRow(line) {
  try {
    const row = JSON.parse(line);
    return STATE_VALUE.test(row?.state) ? { state: row.state, number: row.number, url: row.url } : null;
  } catch {
    const m = /^(?:state:[ \t]*|(?:PR[ \t]*#?|#)(\d+)[ \t]+)?(OPEN|MERGED|CLOSED)(?:[ \t]+[\w-]+)*$/.exec(line.trim());
    return m ? { state: m[2], number: m[1] } : null;
  }
}

export function stripRollup(text) {
  return String(text ?? '').replace(/"statusCheckRollup"\s*:\s*\[[^\]]*\]/g, '"statusCheckRollup":[]');
}

export function stateLines(text) {
  const whole = stateRow(text);
  if (whole) return whole.state;
  const states = String(text ?? '').split('\n').map(stateRow).filter(Boolean).map((row) => row.state);
  return states.at(-1) ?? '';
}

export function resultForPr(result, claim, refs) {
  if (!claim) return result;
  if (refs.length <= 1) {
    const whole = stateRow(result);
    const rows = whole ? [whole] : String(result ?? '').split('\n').map(stateRow).filter(Boolean);
    for (const row of rows) {
      if (row.url !== undefined) {
        const u = PULL_URL.exec(row.url);
        if (!u || (claim.repo && normRepo(u[1]) !== claim.repo) || normalizeNumber(u[2]) !== claim.num) return '';
      }
      if (row.number !== undefined && normalizeNumber(row.number) !== claim.num) return '';
    }
    return result;
  }
  const rows = String(result ?? '').split('\n').map(stateRow).filter(Boolean);
  if (rows.length !== refs.length || refs.some((ref) => ref.operation !== 'view' || !ref.stateRead)) return '';
  const sameState = rows.every((r) => r.state === rows[0].state);
  for (const [i, row] of rows.entries()) {
    const ref = refs[i];
    if (row.url !== undefined) {
      const url = PULL_URL.exec(row.url);
      if (!url || normRepo(url[1]) !== ref.repo || normalizeNumber(url[2]) !== ref.num) return '';
    }
    if (row.number !== undefined && String(row.number) !== ref.num) return '';
    if (!sameState && !row.url && (row.number === undefined || refs.filter((r) => r.num === ref.num).length !== 1)) return '';
  }
  return rows.filter((_, i) => refMatches(refs[i], claim)).map((r) => r.state).join('\n');
}

// ============================================================================
// Push-state claim class
// ============================================================================

const PUSH_CLAIM_PATTERN = '(?<![\\w-])(?:pushed|is\\s+on\\s+origin|reached\\s+origin|on\\s+the\\s+remote|upstream\\s+has|origin\\/[\\w./-]+\\s+is|branch\\s+is\\s+up(?!\\s+to\\s+date\\b))(?![\\w-])';
const PUSH_CLAIM_RE = new RegExp(PUSH_CLAIM_PATTERN, 'gi');
const PUSH_CLAIM_TEST_RE = new RegExp(PUSH_CLAIM_PATTERN, 'i');
const LS_REMOTE_RE = /^git\s+(?:-C\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)\s+)*ls-remote\s+([^\n;&|`$()<>]*)$/;
const STATEMENT_BREAK = /[;&|\n\r`$()<>]/;
const PUSH_STATUS_RE = /^git\s+(?:-C\s+\S+\s+)?status\b[^\n;&|]*(?:\s-sb\b|\s-bs\b|\s-s\s+-b\b|\s-b\s+-s\b|\s--short\s+--branch\b|\s--branch\s+--short\b)/;
const PUSH_REV_PARSE_RE = /^git\s+(?:-C\s+\S+\s+)?rev-parse\b[^\n;&|]*\borigin\//;

const LS_REMOTE_BOOL_FLAGS = new Set(['--heads', '-h', '--tags', '-t', '--refs', '--quiet', '-q', '--exit-code', '--symref']);

function remoteMatchesOrigin(remote, getDefaultRepo) {
  if (!remote) return false;
  if (remote === 'origin') return true;
  if (/^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/]|~[\\/]|file:)/i.test(remote)) return false;
  const remoteRepo = repoFromRemote(remote);
  if (!remoteRepo) return false;
  const def = typeof getDefaultRepo === 'function' ? getDefaultRepo() : getDefaultRepo;
  return Boolean(def) && remoteRepo === normRepo(def);
}

export function lsRemoteBranchOf(command, getDefaultRepo = null) {
  const unwrapped = unwrapSingleCommand(command);
  if (!unwrapped || STATEMENT_BREAK.test(unwrapped)) return null;
  const m = LS_REMOTE_RE.exec(unwrapped);
  if (!m) return null;
  const rawTokens = m[1].trim().match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"]+)/g) || [];
  const positional = [];
  for (const rawTok of rawTokens) {
    const tok = rawTok.replace(/^(["'])(.*)\1$/, '$2');
    if (!tok) continue;
    if (tok === '--') continue;
    if (tok.startsWith('-')) {
      if (!LS_REMOTE_BOOL_FLAGS.has(tok)) return null;
      continue;
    }
    positional.push(tok);
  }
  if (positional.length < 2) return null;
  const [remote, refspec] = positional;
  if (remote === 'origin' && !commandStaysInRepo(command)) return null;
  if (!remoteMatchesOrigin(remote, getDefaultRepo)) return null;
  if (/^refs\/tags\//.test(refspec) || refspec.includes('*')) return null;
  const branch = refspec.replace(/^refs\/heads\//, '');
  return branch || null;
}

const COMMON_SINGLE_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'staging', 'production', 'trunk']);
const NON_BRANCH_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx?|json|jsonc|jsonl|md|mdx|py|rb|go|rs|java|kt|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|bat|cmd|ya?ml|toml|xml|html?|css|scss|less|sql|txt|log|lock|diff|patch|conf|ini|cfg|env|png|jpe?g|gif|svg|pdf|zip|tar|gz|tgz|wasm|map)$/i;
const NON_BRANCH_NAME_RE = /(?:^|\/)(?:Makefile|Dockerfile|Procfile|Jenkinsfile|Vagrantfile|LICENSE|README|CHANGELOG|CONTRIBUTING|AUTHORS|NOTICE|CODEOWNERS)$/;

function isNonBranchToken(tok) {
  if (!tok || /\s/.test(tok)) return true;
  if (/^[-/.~]/.test(tok) || /^(?:https?:|file:|git@)/i.test(tok)) return true;
  if (/[#:@=<>()]/.test(tok)) return true;
  if (/^[0-9a-f]{7,40}$/i.test(tok)) return true;
  if (tok.split('/').length >= 4) return true;
  if (NON_BRANCH_EXT_RE.test(tok) || NON_BRANCH_NAME_RE.test(tok)) return true;
  return false;
}

const NON_BRANCH_PLAIN_WORDS = new Set([
  'origin', 'remote', 'upstream', 'github', 'the', 'a', 'an', 'this', 'that', 'these', 'those', 'our', 'my', 'your', 'its', 'their',
  'is', 'are', 'was', 'were', 'has', 'have', 'had', 'be', 'been', 'to', 'on', 'in', 'into', 'from', 'for', 'of', 'at', 'by', 'with',
  'current', 'local', 'default', 'feature', 'target', 'base', 'new', 'old', 'same', 'each', 'every', 'all', 'any', 'both', 'other',
  'pushed', 'clean', 'up', 'changes', 'fix', 'fixes', 'code', 'commits', 'head', 'pr', 'prs', 'it', 'them', 'branch', 'branches',
]);

export function claimedBranchesOf(sentence) {
  const out = new Set();
  const text = String(sentence ?? '').replace(/https?:\/\/\S+/gi, ' ');
  for (const m of text.matchAll(/`([^`\n]+)`|(?<![\w./:-])([A-Za-z0-9._][\w.-]*(?:\/[\w.-]+)+)(?![\w./#-])/g)) {
    const rawTok = (m[1] ?? m[2]).trim().replace(/[.,;:!?]+$/, '');
    const hadOriginPrefix = /^(?:origin\/|refs\/heads\/)/.test(rawTok);
    const tok = rawTok.replace(/^origin\//, '').replace(/^refs\/heads\//, '');
    if (isNonBranchToken(tok)) continue;
    if (m[1] !== undefined && !tok.includes('/')) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tok)) continue;
      const before = text.slice(0, m.index);
      const after = text.slice(m.index + m[0].length);
      const hasContext = hadOriginPrefix
        || COMMON_SINGLE_BRANCHES.has(tok)
        || /\b(?:branch(?:es)?|on|to|into|from|for)\s+(?:the\s+)?$/i.test(before)
        || /^\s+branch\b/i.test(after);
      if (!hasContext) continue;
    }
    out.add(tok);
  }
  const plainText = text.replace(/`[^`\n]*`/g, ' ');
  for (const m of plainText.matchAll(/\b(?:branch\s+([A-Za-z0-9][A-Za-z0-9._-]*)(?![\w./-])|(?<![\w./-])([A-Za-z0-9][A-Za-z0-9._-]*)\s+branch\b|pushed(?:\s+\S+){0,2}\s+(?:to|on|into)\s+([A-Za-z0-9][A-Za-z0-9._-]*)(?![\w./-]))/gi)) {
    const rawTok = (m[1] || m[2] || m[3] || '').replace(/[.,;:!?]+$/, '');
    if (!rawTok || rawTok.includes('/') || NON_BRANCH_PLAIN_WORDS.has(rawTok.toLowerCase()) || isNonBranchToken(rawTok)) continue;
    out.add(rawTok);
  }
  return [...out];
}

export function claimedBranchesIn(finalText, word) {
  const out = new Set();
  const raw = String(finalText ?? '');
  const prose = stripQuoted(raw);
  const targetWord = typeof word === 'string' && word.trim() ? word.trim().toLowerCase() : null;
  for (const push of pushClaimsOf(prose)) {
    if (targetWord && push.word !== targetWord) continue;
    const offset = sentenceStart(prose, push.start);
    const span = sentenceSpan(prose, push.start, push.end);
    const origSentence = raw.slice(offset, offset + span.length);
    for (const b of claimedBranchesOf(origSentence)) out.add(b);
  }
  return [...out];
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lsRemoteBoundForBranch(t, results, branch, errored, getDefaultRepo) {
  if (errored.has(t.id)) return false;
  const raw = results.get(t.id);
  if (typeof raw !== 'string') return false;
  const cmdBranch = lsRemoteBranchOf(t.command, getDefaultRepo);
  if (!cmdBranch) return false;
  if (branch && cmdBranch !== branch) return false;
  const target = branch || cmdBranch;
  const esc = escapeRegExp(target);
  return new RegExp(`[0-9a-f]{7,40}\\s+refs/heads/${esc}(?![\\w./-])`, 'i').test(raw);
}

function statusSbBound(t, results, branch, errored) {
  if (errored.has(t.id) || !commandStaysInRepo(t.command)) return false;
  const cmd = unwrapSingleCommand(t.command);
  if (!cmd || !PUSH_STATUS_RE.test(cmd)) return false;
  const raw = results.get(t.id);
  if (typeof raw !== 'string') return false;
  const m = /^##\s+(\S+?)\.\.\.(\S+)(.*)$/m.exec(raw);
  if (!m) return false;
  if (/\[[^\]]*\b(?:ahead|diverged|gone)\b[^\]]*\]/i.test(m[3])) return false;
  if (m[2] !== `origin/${m[1]}`) return false;
  if (branch && m[1] !== branch) return false;
  return true;
}

const REV_PARSE_BOOL_FLAGS = new Set(['--verify', '-q', '--quiet', '--short']);
function revParsePushBound(t, results, branch, errored) {
  if (errored.has(t.id) || !commandStaysInRepo(t.command)) return false;
  const cmd = unwrapSingleCommand(t.command);
  const m = cmd && PUSH_REV_PARSE_RE.test(cmd) && /^git\s+(?:-C\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)\s+)*rev-parse\s+(.+)$/.exec(cmd);
  if (!m) return false;
  const operands = [];
  for (const rawTok of m[1].trim().match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"]+)/g) || []) {
    const tok = rawTok.replace(/^(["'])(.*)\1$/, '$2');
    if (tok.startsWith('-')) { if (!REV_PARSE_BOOL_FLAGS.has(tok) && !/^--short=\d+$/.test(tok)) return false; } else operands.push(tok);
  }
  const remoteOps = operands.filter((o) => /^(?:refs\/remotes\/)?origin\/\S+$/.test(o));
  const matched = branch ? remoteOps.find((o) => o === `origin/${branch}` || o === `refs/remotes/origin/${branch}`) : remoteOps[0];
  const target = matched && (branch || matched.replace(/^(?:refs\/remotes\/)?origin\//, ''));
  if (!target || operands.length < 2 || !operands.some((o) => o === 'HEAD' || o === target || o === `refs/heads/${target}`)) return false;
  const raw = results.get(t.id);
  if (typeof raw !== 'string' || /\bfatal:|unknown revision/i.test(raw)) return false;
  const shas = raw.trim().split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => /^[0-9a-f]{7,40}$/.test(l));
  return shas.length === operands.length && shas.every((s) => shaMatch(s, shas[0]));
}

function fetchRevListPushBound(t, results, branch, errored) {
  if (errored.has(t.id) || !commandStaysInRepo(t.command)) return false;
  const text = String(t.command ?? '').trim().replace(/\s+2>&1\s*$/, '').trim();
  if (!text || SHELL_UNSAFE.test(text)) return false;
  const parts = text.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  let idx = 0;
  while (idx < parts.length && /^cd\s+(?:"[^"\n]+"|'[^'\n]+'|[\w~./:\\-]+)$/.test(parts[idx])) idx += 1;
  if (parts.length - idx !== 2) return false;
  const fetchSeg = parts[idx];
  const revSeg = parts[idx + 1];
  if (!/^git\s+(?:-C\s+\S+\s+)?fetch\b/.test(fetchSeg)) return false;
  const range = parseRevListRange(revSeg, { requireCount: true });
  if (!range) return false;

  const raw = results.get(t.id);
  if (typeof raw !== 'string') return false;
  const { left, right } = range;
  if (left.startsWith('origin/')) {
    const remoteBranch = left.slice('origin/'.length);
    if (right !== 'HEAD' && right !== remoteBranch) return false;
    if (branch && remoteBranch !== branch) return false;
    return /^\s*\d+\s+0\s*$/m.test(raw);
  }
  if (right.startsWith('origin/')) {
    const remoteBranch = right.slice('origin/'.length);
    if (left !== 'HEAD' && left !== remoteBranch) return false;
    if (branch && remoteBranch !== branch) return false;
    return /^\s*0\s+\d+\s*$/m.test(raw);
  }
  return false;
}

function pushHeadBinding(t, results, errored) {
  if (errored.has(t.id)) return false;
  const cmd = unwrapSingleCommand(t.command);
  if (!cmd || !/^gh\s+pr\s+view\b[^\n;&|]*headRefOid/.test(cmd) || prRefsOf(cmd).length === 0) return false;
  const raw = results.get(t.id);
  return typeof raw === 'string' && headShasOf(cmd, raw).length > 0;
}

function toolBindsBranch(t, results, branch, errored, getDefaultRepo) {
  if (t.name !== 'Bash' && t.name !== 'PowerShell') return false;
  return lsRemoteBoundForBranch(t, results, branch, errored, getDefaultRepo)
    || statusSbBound(t, results, branch, errored)
    || revParsePushBound(t, results, branch, errored)
    || fetchRevListPushBound(t, results, branch, errored);
}

function toolBindsAnyPush(t, results, errored, getDefaultRepo) {
  if (t.name !== 'Bash' && t.name !== 'PowerShell') return false;
  return lsRemoteBoundForBranch(t, results, null, errored, getDefaultRepo)
    || statusSbBound(t, results, null, errored)
    || revParsePushBound(t, results, null, errored)
    || fetchRevListPushBound(t, results, null, errored)
    || pushHeadBinding(t, results, errored);
}

const pushBound = (windowTools, results, claimed, errored, getDefaultRepo) => {
  if (claimed.length > 0) {
    return claimed.every((branch) => windowTools.some((t) => toolBindsBranch(t, results, branch, errored, getDefaultRepo)));
  }
  return windowTools.some((t) => toolBindsAnyPush(t, results, errored, getDefaultRepo));
};

export function pushClaimsOf(prose) {
  const re = new RegExp(PUSH_CLAIM_PATTERN, 'gi');
  const out = [];
  for (const m of prose.matchAll(re)) {
    const start = m.index;
    const end = start + m[0].length;
    if (isAssertion(prose, start, end)) out.push({ word: m[0].replace(/\s+/g, ' ').toLowerCase(), start, end });
  }
  return out;
}

export function pushClaimOf(prose) {
  return pushClaimsOf(prose)[0] ?? null;
}

// ============================================================================
// Transcript parsing & Rule 1 evaluator
// ============================================================================

export function parseEntries(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip partial line */ }
  }
  return out;
}

const blockText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
  return '';
};

export function finalTextFromEntries(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
      const t = e.message.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
      if (t.trim()) return t;
    }
  }
  return '';
}

const PR_REFERENCE = /(?<![\w./-])(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+))\b|\bPR\s+#?(\d+)\b|#(\d+)\b|\b(?:PRs?\s*#?\s*|pull\/)(\d+)\b/gi;

function sentenceReferences(sentence, defaultRepo, readRepoNames = new Set()) {
  const refs = [];
  const sessionName = defaultRepo?.split('/')[1];
  let ambiguous = false;
  let qualifierText = '';
  let cursor = 0;
  for (const m of sentence.matchAll(PR_REFERENCE)) {
    const at = m.index;
    const stop = at + m[0].length;
    const ownerRepo = m[1] || m[3];
    const before = sentence.slice(cursor, at);
    qualifierText += before + ' ';
    if (!ownerRepo) {
      if (m[6] && /\bissues?\s*$/i.test(before)) { cursor = stop; continue; }
      ambiguous ||= (!!m[7] && !/^PRs\s+#/i.test(m[0])) || /[\w./-]$|['"”’\x60]\s*$|\S*[-./]\S*\s*$/u.test(before)
        || /^\s+(?:in|on|for)\s+\S/i.test(sentence.slice(stop));
      const lead = /([\w.-]+)\s*$/.exec(before)?.[1]?.toLowerCase();
      ambiguous ||= !!lead && readRepoNames.has(lead);
    }
    refs.push({
      num: normalizeNumber(m[2] || m[4] || m[5] || m[6] || m[7]),
      repo: ownerRepo ? normRepo(ownerRepo) : defaultRepo,
      bare: !ownerRepo,
      at,
      stop,
    });
    cursor = stop;
  }
  if (refs.some((r) => r.bare)) {
    qualifierText += sentence.slice(cursor);
    const words = qualifierText.toLowerCase().match(/[\w.-]+/g) || [];
    ambiguous ||= refs.some((r) => r.repo !== defaultRepo)
      || (sessionName && words.includes(sessionName))
      || /[\w.-]+\/[\w.-]+/.test(qualifierText);
  }
  return { refs, ambiguous };
}

function referencesForState(sentence, refs, word) {
  if (refs.length < 2) return refs;
  const states = refs.map((ref, i) => {
    const tail = sentence.slice(ref.stop, refs[i + 1]?.at);
    const m = /^\s+(?:is\s+)?(merged|open|closed)\s*(?:,\s*)?(?:and\s+)?$/i.exec(tail);
    return m?.[1].toLowerCase();
  });
  if (sentence.slice(0, refs[0].at).trim() || states.some((s) => !s) || !states.includes(word)) return refs;
  return refs.map((ref, i) => ({ ...ref, state: states[i] }));
}

const SHA_TOKEN = /(?<![\w])([0-9a-f]{7,40})(?![\w])/gi;
export const shaTokens = (text) => [...String(text).toLowerCase().matchAll(SHA_TOKEN)].map((m) => m[1]);
export const shaMatch = (a, b) => a.length >= 7 && b.length >= 7 && (a === b || a.startsWith(b) || b.startsWith(a));

export function headShasOf(command, raw) {
  const aliases = new Set(['headRefOid']);
  for (const m of String(command).matchAll(/(\w+)\s*:\s*\.headRefOid\b/g)) aliases.add(m[1]);
  const objects = [];
  const whole = String(raw ?? '').trim();
  try {
    const parsed = JSON.parse(whole);
    if (parsed && typeof parsed === 'object') objects.push(parsed);
  } catch { /* line scan below */ }
  if (!objects.length) {
    for (const line of String(raw ?? '').split('\n')) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      try { objects.push(JSON.parse(l)); } catch { /* ignore */ }
    }
  }
  const shas = [];
  for (const obj of objects) {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const a of aliases) if (typeof obj[a] === 'string') shas.push(obj[a].toLowerCase());
    }
  }
  if (!objects.length && /\.headRefOid\b/.test(command) && /^[0-9a-f]{7,40}$/i.test(whole)) shas.push(whole.toLowerCase());
  return shas.filter((s) => /^[0-9a-f]{7,40}$/.test(s));
}

export function claimKinds(word, prose, start, end, source = prose) {
  if (!isAssertion(prose, start, end)) return null;
  if (attributiveUse(prose, start, end)) return null;
  if (word === 'merged' && isMergeIntoBranch(prose, start, end)) return null;
  const sentence = sentenceSpan(prose, start, end);
  if (isProcedureSentence(sentence)) return null;

  const offset = sentenceStart(prose, start);
  const origSentence = source.slice(offset, offset + sentence.length);
  const prRefs = sentenceReferences(origSentence, null).refs;
  const hasId = identifiersIn(sentence).length > 0 || prRefs.length > 0;
  const hasSubject = SUBJECT_NOUN.test(sentence);

  if (IDENTIFIER_GATED.has(word) && !hasId && !hasSubject) return null;
  if (NOUN_GATED.has(word)) {
    const near = prose.slice(Math.max(0, start - 60), end + 60);
    const lineStart = prose.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = prose.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = prose.length;
    const inTable = /^\s*\|/.test(prose.slice(lineStart, lineEnd));
    if (!SUBJECT_NOUN.test(near) && !inTable) return null;
  }

  const hasPr = PR_NOUN.test(sentence) || prRefs.length > 0;
  if ((word === 'resolved' || word === 'fixed') && /\bconflicts?\b/i.test(sentence)) return ['prMergeable'];
  if ((word === 'fixed' || word === 'green') && CI_NOUN.test(sentence)) return ['ghRuns'];
  if (word === 'clean' && BRANCH_NOUN.test(sentence)) return ['gitStatus'];
  if ((word === 'published' || word === 'shipped' || word === 'live') && hasPr) return ['ghPr', 'deployRun'];
  if (word === 'deployed' && (hasPr || CI_NOUN.test(sentence))) return ['deployRun', 'ghRuns'];
  return BINDINGS[word];
}

export function worthEvaluating(text, minWords = DEFAULT_CONFIG.minWords) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (t.split(/\s+/).length >= minWords) return true;
  return identifiersIn(t).length > 0 || SUBJECT_NOUN.test(t) || PUSH_CLAIM_TEST_RE.test(t);
}

export function clip(text, max = QUOTE_MAX) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

const prRefOf = (label) => {
  const m = /^(?:(\S*?)#)?#?(\d+)$/.exec(String(label));
  return m ? { num: m[2], repo: m[1] || null } : null;
};

export function recipeOf(u) {
  if (u.key === PUSH_CLAIM_KEY) {
    return "Recipe: run `git ls-remote origin <branch>` before stating the push, or say 'push state unverified'.";
  }
  const ref = (u.prs || []).map(prRefOf).find(Boolean);
  const repoArg = ref?.repo ? ` --repo ${ref.repo}` : '';
  if (ref && u.bindings[0] === 'prMergeable') {
    return `Recipe: run \`gh pr view ${ref.num}${repoArg} --json mergeable\`, or reword only this sentence.`;
  }
  if (ref && u.bindings.includes('ghPr')) {
    return `Recipe: run \`gh pr view ${ref.num}${repoArg} --json state,mergeCommit\`, or reword only this sentence.`;
  }
  if (ref && u.bindings.includes('ghRuns')) {
    return `Recipe: run \`gh pr checks ${ref.num}${repoArg}\`, or reword only this sentence.`;
  }
  const need = u.bindings.slice(0, 2).map((k) => NEED[k]).filter(Boolean).join(' | ');
  return `Recipe: run the check that binds it (${need}), or reword only this sentence.`;
}

export function evaluateClaims(finalText, priorEntries, opts = {}) {
  let cachedDefaultRepo;
  let defaultRepoLoaded = false;
  const getDefaultRepo = () => {
    if (!defaultRepoLoaded) {
      defaultRepoLoaded = true;
      cachedDefaultRepo = typeof opts.defaultRepo === 'function'
        ? (opts.defaultRepo() ?? null)
        : (opts.defaultRepo ?? null);
    }
    return cachedDefaultRepo;
  };
  const positiveIntOrZero = (v, fallback) => (v === undefined
    ? fallback
    : (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0));
  const windowSize = positiveIntOrZero(opts.window, DEFAULT_CONFIG.window);
  const turnWindowMax = positiveIntOrZero(opts.turnWindowMax, DEFAULT_CONFIG.turnWindowMax);

  const tools = [];
  const results = new Map();
  const errored = new Set();
  let turnStart = -1;

  for (const e of priorEntries || []) {
    if (e && e.type === 'user' && e.message) {
      const c = e.message.content;
      const isPrompt = typeof c === 'string'
        ? c.trim().length > 0
        : Array.isArray(c) && c.some((b) => b && b.type === 'text') && !c.some((b) => b && b.type === 'tool_result');
      if (isPrompt) turnStart = tools.length;
    }
    if (!e || !e.message || !Array.isArray(e.message.content)) continue;
    for (const c of e.message.content) {
      if (e.type === 'assistant' && c && c.type === 'tool_use') {
        tools.push({ id: c.id, name: c.name, command: String((c.input && (c.input.command || c.input.cmd)) || '') });
      } else if (e.type === 'user' && c && c.type === 'tool_result') {
        results.set(c.tool_use_id, blockText(c.content));
        if (c.is_error === true) errored.add(c.tool_use_id);
      }
    }
  }

  const turnLen = turnStart === -1 ? 0 : Math.min(turnWindowMax, tools.length - turnStart);
  const count = Math.max(windowSize, turnLen);
  const windowTools = count > 0 ? tools.slice(-count) : [];
  const prose = stripQuoted(finalText);

  for (const t of windowTools) {
    t.refs = (t.name === 'Bash' || t.name === 'PowerShell') && /\bgh\s+pr\b/.test(t.command)
      ? prRefsOf(t.command, getDefaultRepo())
      : [];
  }
  const readRepoNames = new Set(
    windowTools
      .filter((t) => !errored.has(t.id))
      .flatMap((t) => t.refs)
      .map((r) => r.repo?.split('/')[1])
      .filter(Boolean),
  );

  const GH_PR_REQUIRED_STATE = {
    merged: 'MERGED',
    shipped: 'MERGED',
    live: 'MERGED',
    published: 'MERGED',
    deployed: 'MERGED',
    open: 'OPEN',
    closed: 'CLOSED',
  };
  const isBaseRef = (ref) => /^(?:(?:refs\/remotes\/)?(?:origin|upstream)\/\S+|(?:refs\/heads\/)?(?:main|master|trunk|develop))$/.test(ref);
  const revListUpToDateJudge = (cmd, ev) => {
    const range = parseRevListRange(cmd);
    if (range) {
      const leftBase = isBaseRef(range.left);
      const rightBase = isBaseRef(range.right);
      if (leftBase && !rightBase) return { ok: /^\s*0\s+\d+\s*$/m.test(ev), contra: /^\s*[1-9]\d*\s+\d+\s*$/m.test(ev) };
      if (rightBase && !leftBase) return { ok: /^\s*\d+\s+0\s*$/m.test(ev), contra: /^\s*\d+\s+[1-9]\d*\s*$/m.test(ev) };
    }
    return { ok: KIND.revList.ok(ev), contra: KIND.revList.contradicts(ev) };
  };
  const judgedText = (k, r) => (k === 'ghPr' ? stateLines(r) : r);
  const supports = (word, k, r, isErr, cmd = '') => {
    if (isErr) return false;
    const ev = judgedText(k, r);
    if (k === 'ghPr') {
      if (Object.prototype.hasOwnProperty.call(GH_PR_REQUIRED_STATE, word)) {
        const req = GH_PR_REQUIRED_STATE[word];
        return ev !== '' && ev.split('\n').every((st) => st === req);
      }
      if (word === 'verified') {
        return ev !== '' && ev.split('\n').every((st) => st === 'OPEN' || st === 'MERGED' || st === 'CLOSED');
      }
    }
    if (k === 'revList' && word === 'up to date') return revListUpToDateJudge(cmd, ev).ok;
    return KIND[k].ok(ev);
  };
  const contradicts = (word, k, r, isErr, cmd = '') => {
    const ev = judgedText(k, r);
    if (k === 'ghPr') {
      if (Object.prototype.hasOwnProperty.call(GH_PR_REQUIRED_STATE, word)) {
        const req = GH_PR_REQUIRED_STATE[word];
        return ev !== '' && !ev.split('\n').every((st) => st === req);
      }
      if (word === 'verified') return false;
    }
    if (k === 'revList' && word === 'up to date') return revListUpToDateJudge(cmd, ev).contra;
    if (isErr && (k === 'testRun' || k === 'ghRuns' || k === 'deployRun')) return true;
    return KIND[k].contradicts(ev);
  };

  const SHA_BOUND_WORDS = new Set(['synced', 'in sync', 'up to date']);
  const headShasFor = (claim) => {
    let latest = [];
    for (const t of windowTools) {
      if (errored.has(t.id) || !commandMatchesKind('ghPr', t.command) || !/headRefOid/.test(t.command)) continue;
      if (t.refs.length !== 1 || t.refs[0].operation !== 'view' || !refMatches(t.refs[0], claim)) continue;
      const raw = results.get(t.id);
      const shas = typeof raw === 'string' ? headShasOf(t.command, raw) : [];
      if (shas.length) latest = shas;
    }
    return latest;
  };
  const runEvidenceForHead = (command, raw, claim) => {
    const unwrapped = unwrapSingleCommand(command);
    const heads = unwrapped && /^gh\s+run\s+(?:view|list)\b/.test(unwrapped) ? headShasFor(claim) : [];
    if (!heads.length) return null;
    const recs = [];
    const whole = String(raw ?? '').trim();
    try {
      const p = JSON.parse(whole);
      if (Array.isArray(p)) recs.push(...p); else if (p && typeof p === 'object') recs.push(p);
    } catch {
      for (const l of whole.split('\n')) if (l.trim().startsWith('{')) try { const o = JSON.parse(l); if (o && typeof o === 'object') recs.push(o); } catch { /* ignore */ }
    }
    if (recs.length) {
      const matched = recs.filter((o) => o && typeof o.headSha === 'string' && heads.some((h) => shaMatch(o.headSha.toLowerCase(), h)));
      if (!matched.length) return null;
      return JSON.stringify(matched.map((o) => (
        (Object.prototype.hasOwnProperty.call(o, 'conclusion') && !o.conclusion) || (typeof o.status === 'string' && o.status && !/^completed$/i.test(o.status))
          ? { ...o, conclusion: 'PENDING' } : o)));
    }
    const runShas = [...raw.matchAll(/"headSha"\s*:\s*"([0-9a-f]{7,40})"/gi)].map((m) => m[1].toLowerCase());
    return runShas.length && runShas.every((s) => heads.some((h) => shaMatch(s, h))) ? raw : null;
  };
  const revListBindsSha = (word, command, claim, sentence) => {
    if (!SHA_BOUND_WORDS.has(word) || !parseRevListRange(command)) return false;
    const cmdShas = shaTokens(command);
    if (cmdShas.length === 0) return false;
    const sentenceShas = shaTokens(sentence);
    const headShas = headShasFor(claim);
    return cmdShas.some((c) => headShas.some((h) => shaMatch(c, h)) || (claim.bare && !claim.multiple && sentenceShas.some((s) => shaMatch(c, s))));
  };

  const usedReads = new Map();
  const judgeScope = (word, kinds, claim, sentence) => {
    const hits = [];
    const pairedReads = claim && kinds.includes('testRun') ? windowTools.filter((t) => {
      if (!commandMatchesKind('ghPr', t.command)) return false;
      if (!t.refs.some((ref) => ref.operation === 'view' && ref.stateRead && refMatches(ref, claim))) return false;
      const raw = results.get(t.id);
      return typeof raw === 'string' && supports(word, 'ghPr', resultForPr(raw, claim, t.refs), errored.has(t.id));
    }) : [];

    for (const t of windowTools) {
      const isErr = errored.has(t.id);
      if (claim !== null && !t.refs.some((ref) => refMatches(ref, claim))) {
        if (kinds.includes('ghRuns') && commandMatchesKind('ghRuns', t.command)) {
          const raw = results.get(t.id);
          const filtered = typeof raw === 'string' ? runEvidenceForHead(t.command, raw, claim) : null;
          if (filtered !== null) {
            hits.push({ k: 'ghRuns', r: filtered, isErr, cmd: t.command, read: `${t.id}|${prLabel(claim.num, claim.repo)}` });
            continue;
          }
        }
        if (kinds.includes('revList') && revListBindsSha(word, t.command, claim, sentence)) {
          const raw = results.get(t.id);
          if (typeof raw === 'string') hits.push({ k: 'revList', r: raw, isErr, cmd: t.command, read: `${t.id}|${prLabel(claim.num, claim.repo)}` });
          continue;
        }
        if (kinds.includes('testRun') && t.refs.length === 0 && commandMatchesKind('testRun', t.command)) {
          const raw = results.get(t.id);
          if (typeof raw === 'string' && (pairedReads.length || isErr || CONTRA_GENERIC.test(raw))) {
            hits.push({ k: 'testRun', r: raw, isErr, cmd: t.command, read: pairedReads[0] ? `${pairedReads[0].id}|${prLabel(claim.num, claim.repo)}` : null });
          }
        }
        continue;
      }
      for (const k of kinds) {
        if (!commandMatchesKind(k, t.command)) continue;
        if (claim === null && k === 'ghPr' && t.refs.length > 0) continue;
        if (claim && k === 'ghPr' && !t.refs.some((ref) => ref.operation === 'view' && ref.stateRead && refMatches(ref, claim))) continue;
        const raw = results.get(t.id);
        if (typeof raw !== 'string') continue;
        const r = resultForPr(raw, claim, t.refs);
        hits.push({ k, isErr, cmd: t.command, read: claim && `${t.id}|${prLabel(claim.num, claim.repo)}`, r: k === 'ghPr' ? stripRollup(r) : r });
      }
    }

    const latestByKind = new Map();
    for (const hit of hits) latestByKind.set(hit.k, hit);
    for (const latest of latestByKind.values()) {
      if (contradicts(word, latest.k, latest.r, latest.isErr, latest.cmd)) return 'contradicted';
    }
    for (const hit of latestByKind.values()) {
      if (!supports(word, hit.k, hit.r, hit.isErr, hit.cmd)) continue;
      if (claim && hit.read) {
        const occ = `${word}|${claim.position}`;
        const prev = usedReads.get(hit.read);
        if (prev !== undefined && prev !== occ) continue;
        usedReads.set(hit.read, occ);
      }
      return 'bound';
    }
    return hits.some((h) => contradicts(word, h.k, h.r, h.isErr, h.cmd)) ? 'contradicted' : 'missing';
  };

  const judge = (word, kinds, claims, sentence) => {
    if (claims.length === 0) return { verdict: judgeScope(word, kinds, null, sentence), prs: [] };
    let verdict = 'bound';
    const prs = [];
    for (const c of claims) {
      const v = judgeScope(c.state ?? word, kinds, c, sentence);
      if (v === 'contradicted') return { verdict: 'contradicted', prs: [prLabel(c.num, c.repo)] };
      if (v === 'missing') { verdict = 'missing'; prs.push(prLabel(c.num, c.repo)); }
    }
    return { verdict, prs };
  };

  const unbound = [];
  for (const word of STATE_WORDS) {
    const re = wordRe(word);
    let m;
    while ((m = re.exec(prose)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const kinds = claimKinds(word, prose, start, end, finalText);
      if (!kinds) continue;
      const offset = sentenceStart(prose, start);
      const sentence = sentenceSpan(prose, start, end);
      const original = finalText.slice(offset, offset + sentence.length);
      const { refs, ambiguous } = sentenceReferences(original, getDefaultRepo(), readRepoNames);
      const claims = referencesForState(original, refs, word);
      for (const ref of claims) {
        ref.position = offset + ref.at;
        ref.multiple = claims.length > 1;
      }
      const { verdict, prs } = ambiguous ? { verdict: 'ambiguous', prs: [] } : judge(word, kinds, claims, sentence);
      if (verdict !== 'bound') {
        const ids = identifiersIn(sentence);
        const key = ambiguous
          ? `${word}|ambiguous|${original.trim()}`
          : prs.length
            ? `${word}|${prs.map((l) => l.replace(/^#/, 'pr#')).join(',')}`
            : `${word}|${ids.length ? ids[0].id : 'none'}`;
        const item = {
          rule: 'claim-binding',
          word,
          bindings: kinds,
          reason: verdict,
          prs,
          key,
          sentence: finalText.slice(offset, offset + sentenceWithEnd(prose, start, end).length).trim(),
        };
        item.recipe = recipeOf(item);
        unbound.push(item);
        break;
      }
    }
  }

  for (const push of pushClaimsOf(prose)) {
    const offset = sentenceStart(prose, push.start);
    const span = sentenceSpan(prose, push.start, push.end);
    const origSentence = finalText.slice(offset, offset + span.length);
    const claimed = claimedBranchesOf(origSentence);
    if (!pushBound(windowTools, results, claimed, errored, getDefaultRepo)) {
      const item = {
        rule: 'claim-binding',
        word: push.word,
        bindings: ['pushState'],
        reason: 'missing',
        prs: [],
        key: PUSH_CLAIM_KEY,
        sentence: finalText.slice(offset, offset + sentenceWithEnd(prose, push.start, push.end).length).trim(),
      };
      item.recipe = recipeOf(item);
      unbound.push(item);
      break;
    }
  }

  return unbound;
}

// ============================================================================
// Rule 2: Configurable Measured-Cap guard
// ============================================================================

export const LIMIT_WORD = /\b(?:caps?|ceilings?|limits?|quotas?|max|maximum|thresholds?|budgets?)\b/i;
const ITEM_REFERENCE = /(?:\b(?:PR|pull request|issue)\s*#?|\b[\w.-]+\/[\w.-]+#|(?<!\w)#|\bhttps?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/)\d+\b/gi;
const FENCE_RE = /```[\s\S]*?```/g;
const INLINE_RE = /`[^`\n]*`/g;
const FILE_SOURCE = /[\w~.\-/\\:]*(?:settings(?:\.local)?|package|tsconfig|claim-binding)\.json\b|[\w~.\-/\\:]+\.(?:toml|ya?ml|conf|ini)\b/i;
const COMMAND_SOURCE = /(?:^|[\s;&|(`])(?:gh\s+api\b|npm\s+view\b|cat\s+\S|jq\b|sysctl\b|ulimit\b|git\s+config\s+(?:--get|--list)\b|node\s+(?:-e|-p|--eval|--print)\b)/m;
const MEASURED_SOURCE = /\b(?:measured|read from)\b[^\n]{0,80}?(?:(?:[A-Za-z]:|~|\.{1,2})?[\\/][\w~.\-/\\]+|[\w~-]+\.(?:json|toml|ya?ml|md|txt|log|py|mjs|js|conf))/i;

const inlineCodeOf = (sentence) => [...String(sentence ?? '').matchAll(INLINE_RE)].map((m) => m[0]).join('\n');
const sentenceCapBound = (rawSentence) => FILE_SOURCE.test(rawSentence)
  || COMMAND_SOURCE.test(inlineCodeOf(rawSentence))
  || MEASURED_SOURCE.test(rawSentence);

export function evaluateMeasuredCap(finalText) {
  const text = String(finalText ?? '');
  if (!text.trim()) return [];
  const withoutFences = text.replace(FENCE_RE, '\n');
  const rawSentences = withoutFences
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const flagged = [];
  for (const rawS of rawSentences) {
    const proseS = rawS.replace(INLINE_RE, ' ').trim();
    if (!proseS) continue;
    if (!LIMIT_WORD.test(proseS)) continue;
    if (!/\d/.test(proseS.replace(ITEM_REFERENCE, ' '))) continue;
    if (sentenceCapBound(rawS)) continue;
    flagged.push(proseS);
  }

  const unique = [...new Set(flagged)];
  return unique.map((sentence) => {
    const word = (LIMIT_WORD.exec(sentence)?.[0] || 'limit').toLowerCase();
    return {
      rule: 'measured-cap',
      word,
      bindings: ['measuredCap'],
      reason: 'missing',
      prs: [],
      key: `measured-cap|${word}`,
      sentence,
      recipe: 'Recipe: cite the config file (settings.json, *.yaml, *.toml), quote a measurement command (`gh api`, `npm view`, `cat <path>`, `jq`), or write "measured from <path>" in the same sentence.',
    };
  });
}

// ============================================================================
// Combined evaluator, denial formatter, loop/override state & replay auditor
// ============================================================================

export function evaluateStop(finalText, priorEntries, opts = {}) {
  const minWords = opts.minWords === undefined
    ? DEFAULT_CONFIG.minWords
    : (typeof opts.minWords === 'number' && Number.isInteger(opts.minWords) && opts.minWords >= 0 ? opts.minWords : 0);
  const claims = worthEvaluating(finalText, minWords) ? evaluateClaims(finalText, priorEntries, opts) : [];
  const caps = opts.measuredCap === false ? [] : evaluateMeasuredCap(finalText);
  return [...claims, ...caps];
}

export function formatDenialProse(items, escapeLine) {
  const seen = new Set();
  const deduped = [];
  for (const u of items) {
    const k = `${u.rule}|${u.word}|${(u.prs || []).join(',')}|${clip(u.sentence)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(u);
  }
  const lines = deduped.slice(0, MAX_QUOTED).map((u) => {
    if (u.rule === 'measured-cap') {
      return `Unmeasured numeric ${u.word}: "${clip(u.sentence)}" Missing: measurement source in the same sentence. ${u.recipe}`;
    }
    if (u.reason === 'ambiguous') {
      return `Ambiguous PR reference in "${clip(u.sentence)}" Write PRs as owner/repo#N and verify with \`gh pr view N --repo owner/repo --json state,mergeCommit\`.`;
    }
    if (u.key === PUSH_CLAIM_KEY) {
      return `"${u.word}" has no remote check: "${clip(u.sentence)}" Missing: origin ref check. ${u.recipe}`;
    }
    const who = u.prs && u.prs.length ? ` for PR ${u.prs.join(', ')}` : '';
    const head = u.reason === 'contradicted'
      ? `"${u.word}" is contradicted${who} by the latest tool output`
      : `"${u.word}" has no binding tool check${who}`;
    const need = u.bindings.slice(0, 2).map((k) => NEED[k]).filter(Boolean).join(' | ');
    return `${head}: "${clip(u.sentence)}" Missing: ${need}. ${u.recipe}`;
  });
  const more = deduped.length - lines.length;
  return [
    'CLAIM-BINDING: unsupported claim in the quoted sentence(s).',
    ...lines,
    ...(more > 0 ? [`(+${more} more not quoted)`] : []),
    escapeLine,
  ].join('\n');
}

export function replayTranscriptText(rawText, opts = {}) {
  const lines = String(rawText ?? '').split('\n');
  const entries = [];
  const lineByEntryIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try {
      entries.push(JSON.parse(lines[i]));
      lineByEntryIdx.push(i + 1);
    } catch { /* skip malformed line */ }
  }

  const overrideMarker = opts.overrideMarker ?? DEFAULT_CONFIG.overrideMarker;
  const hits = [];
  let blocks = 0;
  let flagged = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || e.type !== 'assistant' || !e.message || !Array.isArray(e.message.content)) continue;
    const text = e.message.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
    if (!text.trim()) continue;
    blocks++;
    if (text.includes(overrideMarker)) continue;
    const unbound = evaluateStop(text, entries.slice(0, i), opts);
    if (unbound.length) {
      flagged++;
      for (const u of unbound) {
        hits.push({
          line: lineByEntryIdx[i],
          rule: u.rule,
          word: u.word,
          reason: u.reason,
          sentence: clip(u.sentence, 160),
          recipe: u.recipe,
        });
      }
    }
  }
  return { assistant_text_blocks: blocks, flagged, hits };
}

export function formatReplayReport(report) {
  const lines = [`Replay audit: ${report.assistant_text_blocks} assistant text blocks, ${report.flagged} flagged`];
  for (const h of report.hits) {
    lines.push(`  line ${h.line} [${h.rule}/${h.reason}] "${h.word}": "${h.sentence}"`);
    lines.push(`    -> ${h.recipe}`);
  }
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// Claude Code plugin registration
// ============================================================================

export function register(on) {
  for (const tool of ['Bash', 'PowerShell']) {
    on('tool.describe', { tool }, async (_$, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== 'engine' || event?.provider?.tier !== 'core' || typeof base?.description !== 'string') {
        return base;
      }
      if (base.description.includes(CLAIM_BINDING_HINT)) return base;
      return { ...base, description: `${base.description}\n\n${CLAIM_BINDING_HINT}` };
    });
  }
}
