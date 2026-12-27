export const CAPABILITIES = Object.freeze([
  "claim-binding",
  "unread-read-cue",
  "adaptive-learning",
  "failure-guidance",
]);

export const DEFERRED_HINTS = {
  SendMessage:
    "If the target worker still has an undrained prior message, wait for lane progress or handback. Route independent work to a separate lane.",
};

export const EAGER_HINTS = {
  Edit:
    "Shell or grep output (cat, sed, head, tail, grep, git diff) and reads of another checkout do not satisfy Read: call Read on this exact file_path in this conversation before Edit.",
  Write:
    "To overwrite an existing file, call Read on that exact file_path in this conversation first; create a new absent file directly with Write without calling Read.",
};

export const EVIDENCE_INVARIANT = {
  name: "claim-binding",
  text: "Before reporting a state, check fresh main-thread evidence for that exact subject.",
};

const STALE_SESSION_NOTICE = {
  name: "hook-guidance-stale-session",
  text: "Hook guidance learning paused because this session predates the retained log. Start a new session to resume learning.",
};

function withSessionNotice(base, snap) {
  if (!Array.isArray(base?.blocks)) return base;
  const blocks = base.blocks.filter(block => block.name !== STALE_SESSION_NOTICE.name);
  if (snap?.walStale) blocks.push(STALE_SESSION_NOTICE);
  else if (blocks.length === base.blocks.length) return base;
  return { ...base, blocks };
}

export const DEFAULT_LEARNING_CONFIG = Object.freeze({
  mode: "auto",
  minCount: 3,
  minSessions: 2,
  maxRulesPerTool: 3,
  maxBytesPerTool: 350,
  ttlDays: 14,
});

export const LEARNABLE_TOOLS = Object.freeze([
  "Agent",
  "Task",
  "SendMessage",
  "Edit",
  "Write",
  "Read",
  "Bash",
  "PowerShell",
  "Grep",
  "Glob",
]);

const DEFERRED_TOOL_SET = new Set(["Agent", "Task", "SendMessage"]);
const CUE_TOOLS = new Set(["Read", "Bash", "PowerShell", "Grep"]);
const LEARNABLE_SET = new Set(LEARNABLE_TOOLS);
const LEARN_STORE_KEY = "learned-hook-rules";
const WAL_STORE_PREFIX = "hook-guidance-wal-";
const MAX_WAL_ENTRIES = 128;
const MAX_WAL_BYTES = 56 * 1024; // Include the store's JSON string escaping.
const WAL_FILE_REL = ".claude/hook-guidance-wal.jsonl";
export const WAL_GENESIS_HASH = "0".repeat(64);
const WAL_COUPLING_WINDOW = 16, WAL_MAX_NEIGHBORS = 32;
const WAL_KINDS = new Set(["deny", "rerouted_ok", "redenied", "gate_changed"]);
// Only a leading, single-line header counts. Diagnostics may quote a gate anywhere else.
const GATE_MARKER_RE = /^[ \t]*(?:Error:[ \t]*)?(?:(?:PreToolUse|PostToolUse|Stop|SubagentStop|SubagentHandback)(?::[A-Za-z0-9_.*-]+)?[ \t]+hook[ \t]+(?:error|blocked|denied|rejected)|permissionDecision[ \t]*[:=][ \t]*(?:deny|"deny"|'deny')|HOOK_GATE_DENY|\[gate:[A-Za-z0-9._-]+\])(?=$|[\s:;,])/i;
const LEARN_CONFIG_REL = ".claude/hook-guidance.json";
const FAILURE_CONFIG_REL = ".claude/failure-guidance.json";
const FAILURE_CANDIDATES_KEY = "failure-guidance-candidates";
const FAILURE_CANDIDATES_REL = ".claude/failure-candidates.json";
const LEARNED_PREFIX = "Learned hook rules: ";
const COUPLED_PTR_PREFIX = "Coupled gate pointers: ";
// Match only our generated bundles so other hooks can add text before or after the hint.
const BUNDLE_PTR = /(?:wal:\w+:|ptr:)bundle-[a-f0-9]{8}@[a-f0-9]{12}(?: -> \S+)? \[stems=\d+,lift=\d\.\d{2}\]/.source;
const DESCRIPTION_PTR_HINT = new RegExp(`\n\n${COUPLED_PTR_PREFIX}${BUNDLE_PTR}(?: \\| ${BUNDLE_PTR})*`);
const GATE_CARDS_DIR_REL = ".claude/gate-cards";
const MAX_GATE_CARD_BYTES = 65536;
const CONTEXT_GATE_TOOLS = Object.freeze(["Stop", "SubagentHandback"]);
const MAX_PTR_BYTES = 350;
const KNOWN_SHAPES_PREFIX = "Known command shapes: ";
const MAX_FAILURE_DESCRIBE_BYTES = 450;
const MAX_FAILURE_ENTRIES = 64;
const MAX_FAILURE_CANDIDATES = 32;
const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);
const PLACEHOLDER_TOKEN_RE = /<(?:path|sha|id)>|\[REDACTED\]|\.\.\.$/;
const MAX_RULE_CHARS = 160;
const MAX_STORE_ENTRIES = 64;
const MAX_SESSIONS_PER_ENTRY = 8;
const MS_PER_DAY = 86_400_000;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

export const DEFAULT_FAILURE_GUIDANCE = deepFreeze({
  version: 1,
  entries: [{
    id: "acr-codex-review-model-id",
    where: {
      tools: ["Bash", "PowerShell"],
      commandIncludes: ["aesop-code-review", "pr-check"],
      flagValues: { "--review-model": ["codex", "codex:gpt-6.3-astra"] },
      events: ["tool.call", "tool.describe"],
    },
    failureSignature: { exitCodes: [2], substrings: ["Codex rejected model gpt-6.3-astra for this ChatGPT account"] },
    passingShape: "Pass an explicit account-supported model ID: aesop-code-review pr-check ... --review-model codex:gpt-6.2-astra",
  }],
});

const TOKEN_RE = /&&|\|\||[;|\n]|'([^']*)'|"((?:\\.|[^"\\])*)"|([^\s;&|'"]+)/g;
const SHELL_SKIP = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "case",
  "esac",
  "echo",
  "export",
  "true",
  "false",
]);
const MAX_STAT_CHECKS = 8;
const MAX_CUE_PATHS = 3;
const UTF8_ENCODER = typeof TextEncoder === "function" ? new TextEncoder() : null;
const isWinPath = (p) => /^[A-Za-z]:[\\/]/.test(p) || /^\/[A-Za-z](?:\/|$)/.test(p);
const canonKey = (p, win) => (!p ? "" : win || /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p);

function utf8ByteLength(str) {
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function sha256Hex(str) {
  const s = String(str ?? "");
  const bytes = UTF8_ENCODER ? UTF8_ENCODER.encode(s) : Uint8Array.from(unescape(encodeURIComponent(s)), (c) => c.charCodeAt(0));
  const bitLen = bytes.length * 8, total = Math.ceil((bytes.length + 9) / 64) * 64, buf = new Uint8Array(total);
  buf.set(bytes); buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer), w = new Uint32Array(64);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(total - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) w[i] = (w[i - 16] + (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) + w[i - 7] + (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10))) >>> 0;
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function createSessionToken() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fallback below
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeMode(raw) {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return v === "auto" || v === "observe" || v === "off" ? v : undefined;
}

function toBoundInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

/** Normalize adaptive-learning configuration from `.claude/hook-guidance.json` and `HOOK_GUIDANCE_LEARN`. */
export function normalizeLearningConfig(rawConfig, envMode) {
  const block =
    rawConfig && typeof rawConfig === "object" && rawConfig.learning && typeof rawConfig.learning === "object"
      ? rawConfig.learning
      : rawConfig && typeof rawConfig === "object"
        ? rawConfig
        : {};
  const envOverride = normalizeMode(envMode);
  const fileMode = normalizeMode(block.mode);
  return {
    mode: envOverride ?? fileMode ?? DEFAULT_LEARNING_CONFIG.mode,
    minCount: toBoundInt(block.minCount, DEFAULT_LEARNING_CONFIG.minCount, 1, 100),
    minSessions: toBoundInt(block.minSessions, DEFAULT_LEARNING_CONFIG.minSessions, 1, MAX_SESSIONS_PER_ENTRY),
    maxRulesPerTool: toBoundInt(block.maxRulesPerTool, DEFAULT_LEARNING_CONFIG.maxRulesPerTool, 0, 10),
    maxBytesPerTool: toBoundInt(block.maxBytesPerTool, DEFAULT_LEARNING_CONFIG.maxBytesPerTool, 0, 2000),
    ttlDays: toBoundInt(block.ttlDays, DEFAULT_LEARNING_CONFIG.ttlDays, 1, 365),
  };
}

function truncateRule(text, maxChars = MAX_RULE_CHARS) {
  if (text.length <= maxChars) return text;
  const hard = text.slice(0, maxChars - 3);
  const lastSpace = hard.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? hard.slice(0, lastSpace) : hard;
  return `${cut.trimEnd()}...`;
}

function sanitizeRuleText(raw) {
  let s = String(raw ?? "");
  for (let k = 0; k < 6; k++) s = s.replace(/^\s*(?:(?:Error:\s*)?(?:PreToolUse|PostToolUse)(?::[A-Za-z0-9_.*-]+)?\s+hook\s+(?:error|blocked|denied):|\[(?!REDACTED\])[^\]]+\]:)\s*/i, "");
  // Redact secret tokens before path stripping so embedded URLs/tokens are sanitized cleanly
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{10,}=*/gi, "Bearer [REDACTED]");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b/g, "[REDACTED]");
  s = s.replace(
    /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
    "[REDACTED]",
  );
  s = s.replace(/\b((?:api[_-]?key|token|secret|password|passwd|auth)\s*[:=]\s*)(?:'[^']+'|"[^"]+"|[^\s,;]{8,})/gi, "$1[REDACTED]");
  // Strip UUIDs and long hex / commit SHAs
  s = s.replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "<id>");
  s = s.replace(/\b0x[0-9a-fA-F]{6,}\b/g, "<sha>");
  s = s.replace(/\b(?:(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{7,}|[0-9a-fA-F]{12,})\b/g, "<sha>");
  // Strip Windows UNC, drive, MSYS, tilde, and POSIX absolute paths
  s = s.replace(/\\\\[A-Za-z0-9._-]+(?:\\[^\s"'`<>|;,()[\]]+)+/g, "<path>");
  s = s.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|;,()[\]]*/g, "<path>");
  s = s.replace(/~\/[^\s"'`<>|;,()[\]]*/g, "<path>");
  s = s.replace(/(^|[\s"'(=:])\/[A-Za-z]\/[^\s"'`<>|;,()[\]]*/g, "$1<path>");
  s = s.replace(
    /(^|[\s"'(=:])\/(?:Users|home|var|tmp|etc|usr|opt|mnt|Volumes|private|root|srv|app|work|repo)\b[^\s"'`<>|;,()[\]]*/g,
    "$1<path>",
  );
  s = s.replace(/(^|[\s"'(=:])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, "$1<path>");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length < 8 || /^(?:<path>|<sha>|<id>|\[REDACTED\]|[\s.,:;!?-]+)+$/.test(s)) return "";
  return truncateRule(s, MAX_RULE_CHARS);
}

// An explicit denial must carry its own text. Never borrow ordinary tool output.
function authenticatedGateText(input) {
  if (!isPlainObj(input) || input.unauthenticated === true) return "";
  const { deny } = input;
  if (deny !== undefined) {
    if (typeof deny === "string") return deny.trim();
    if (!isPlainObj(deny)) return "";
    const reason = typeof deny.reason === "string" ? deny.reason.trim() : "";
    return reason || (typeof deny.message === "string" ? deny.message.trim() : "");
  }
  if (input.isError !== true) return "";
  const text = typeof input.text === "string" && input.text.trim() ? input.text : typeof input.result === "string" ? input.result : "";
  // Text markers assume a host-framed error. A leading marker alone cannot prove origin.
  return GATE_MARKER_RE.test(text) ? text : "";
}

export function isAuthenticatedGateFrame(input) {
  return Boolean(authenticatedGateText(input));
}

/** Parameterized stem canonicalizer normalizing dynamic numbers, counts, PIDs, SHAs, paths, and `(matched: ...)` lists. */
export function canonicalizeDenialStem(tool, rule) {
  const t = typeof tool === "string" ? tool.trim().toLowerCase() : "";
  let s = sanitizeRuleText(rule).toLowerCase();
  if (!t || !s) return "";
  s = s.replace(/\(matched\s*:\s*[^)]*\)/gi, "(matched: <list>)");
  s = s.replace(/\bpid\s*[:= ]\s*\d+\b/gi, "pid=<n>");
  s = s.replace(/#\d+\b/g, "#<n>");
  s = s.replace(/\b\d+(?:\.\d+)?(?:ms|s|m|kb|mb|gb|b)?\b/gi, "<n>");
  s = s.replace(/\s+/g, " ").replace(/[.!?:;,\s]+$/, "").trim();
  return s ? `${t}::${s}` : "";
}

/** Extract a concise, sanitized policy rule from an authenticated tool denial (`HINT:` line first), or `""` otherwise. */
export function extractDenialRule(input) {
  const rawText = (typeof input === "string" ? input : authenticatedGateText(input)).trim();
  if (!rawText) return "";

  const hintMatch = rawText.match(/(?:^|\r?\n)\s*HINT\s*:\s*(.+)/i);
  const hasHint = Boolean(hintMatch && hintMatch[1].trim());
  const isNonPolicyError =
    /\b(?:file does not exist|enoent|no such file or directory|eisdir|enotdir|string to replace not found|old_string not found|not found in file|command not found|not recognized as an internal|exit code \d+)\b/i.test(
      rawText,
    );
  if (typeof input === "string" && isNonPolicyError && !hasHint && !GATE_MARKER_RE.test(rawText)) return "";

  let candidate = "";
  if (hasHint) {
    candidate = hintMatch[1].trim();
  } else {
    // Without a hint, a bare marker must not turn later diagnostics into a rule.
    const firstLine = rawText
      .split(/[\r\n]/, 1)[0]
      .replace(GATE_MARKER_RE, "")
      .replace(/^[\s:;,]+/, "")
      .replace(/^\[[^\]]+\]:\s*/, "")
      .trim();
    const sentenceMatch = firstLine.match(/^(.+?[.!?])(?:\s+|$)/);
    candidate = sentenceMatch ? sentenceMatch[1] : firstLine;
  }

  return sanitizeRuleText(candidate);
}

function normalizeRuleKey(tool, rule) {
  const normTool = typeof tool === "string" ? tool.trim() : "";
  const normRule = String(rule ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?:;,\s]+$/, "")
    .trim();
  return normTool && normRule ? `${normTool}::${normRule}` : "";
}

/** Remove expired entries, cap sessions per entry (`8`), and keep at most `64` entries in store. */
export function pruneAndBoundStore(rawStore, config, nowMs = Date.now()) {
  const cfg = normalizeLearningConfig(config);
  const cutoff = nowMs - cfg.ttlDays * MS_PER_DAY;
  const srcEntries = Array.isArray(rawStore?.entries) ? rawStore.entries : [];
  const deduped = new Map();

  for (const item of srcEntries) {
    if (!item || typeof item !== "object") continue;
    const tool = typeof item.tool === "string" ? item.tool.trim() : "";
    const rule = sanitizeRuleText(item.rule);
    const key = normalizeRuleKey(tool, rule);
    if (!key) continue;
    const lastSeen = Number.isFinite(Number(item.lastSeen)) ? Number(item.lastSeen) : nowMs;
    if (lastSeen < cutoff) continue;
    const firstSeen = Number.isFinite(Number(item.firstSeen)) ? Number(item.firstSeen) : lastSeen;
    const count = toBoundInt(item.count, 1, 1, 1_000_000);
    const sessions = [];
    if (Array.isArray(item.sessions)) {
      for (const s of item.sessions) {
        if (typeof s === "string" && s && !sessions.includes(s)) sessions.push(s);
      }
    }
    const boundedSessions = sessions.slice(-MAX_SESSIONS_PER_ENTRY);
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, {
        key,
        tool,
        rule,
        count,
        sessions: boundedSessions,
        firstSeen,
        lastSeen,
      });
    } else {
      const mergedSessions = [...existing.sessions];
      for (const s of boundedSessions) {
        if (!mergedSessions.includes(s)) mergedSessions.push(s);
      }
      existing.count += count;
      existing.sessions = mergedSessions.slice(-MAX_SESSIONS_PER_ENTRY);
      existing.firstSeen = Math.min(existing.firstSeen, firstSeen);
      if (lastSeen >= existing.lastSeen) {
        existing.lastSeen = lastSeen;
        existing.rule = rule;
      }
    }
  }

  const entries = [...deduped.values()];
  if (entries.length > MAX_STORE_ENTRIES) {
    entries.sort((a, b) => {
      const aProm = a.count >= cfg.minCount && a.sessions.length >= cfg.minSessions ? 1 : 0;
      const bProm = b.count >= cfg.minCount && b.sessions.length >= cfg.minSessions ? 1 : 0;
      if (aProm !== bProm) return bProm - aProm;
      if (a.lastSeen !== b.lastSeen) return b.lastSeen - a.lastSeen;
      return b.count - a.count;
    });
    entries.length = MAX_STORE_ENTRIES;
  }

  return { version: 1, entries };
}

/** Record a single sanitized denial observation into the bounded store. */
export function recordDenialInStore(rawStore, obs, config) {
  const nowMs = Number.isFinite(Number(obs?.nowMs)) ? Number(obs.nowMs) : Date.now();
  const cfg = normalizeLearningConfig(config);
  const store = pruneAndBoundStore(rawStore, cfg, nowMs);
  const tool = typeof obs?.tool === "string" ? obs.tool.trim() : "";
  const rule = sanitizeRuleText(obs?.rule);
  const key = normalizeRuleKey(tool, rule);
  if (!key) return store;

  const sid = typeof obs?.sessionId === "string" ? obs.sessionId.trim() : "";
  const existing = store.entries.find((e) => e.key === key);
  if (existing) {
    existing.count += 1;
    existing.lastSeen = nowMs;
    existing.rule = rule;
    if (sid && !existing.sessions.includes(sid)) {
      existing.sessions.push(sid);
      if (existing.sessions.length > MAX_SESSIONS_PER_ENTRY) {
        existing.sessions = existing.sessions.slice(-MAX_SESSIONS_PER_ENTRY);
      }
    }
    return store;
  }

  store.entries.push({
    key,
    tool,
    rule,
    count: 1,
    sessions: sid ? [sid] : [],
    firstSeen: nowMs,
    lastSeen: nowMs,
  });
  return pruneAndBoundStore(store, cfg, nowMs);
}

/** Format promoted rules for a single tool under the strict UTF-8 byte budget. */
export function formatLearnedRulesHint(rules, maxBytes = DEFAULT_LEARNING_CONFIG.maxBytesPerTool) {
  if (!Array.isArray(rules) || rules.length === 0 || maxBytes <= utf8ByteLength(LEARNED_PREFIX)) return "";
  const chosen = [];
  for (const raw of rules) {
    const rule = typeof raw === "string" ? raw.trim() : "";
    if (!rule) continue;
    const candidate = `${LEARNED_PREFIX}${[...chosen, rule].join(" | ")}`;
    if (utf8ByteLength(candidate) <= maxBytes) chosen.push(rule);
  }
  return chosen.length ? `${LEARNED_PREFIX}${chosen.join(" | ")}` : "";
}

/** Select promoted rules per tool that meet `minCount`, `minSessions`, TTL, and per-tool caps. */
export function selectPromotedRules(rawStore, config, nowMs = Date.now()) {
  const cfg = normalizeLearningConfig(config);
  if (cfg.maxRulesPerTool <= 0 || cfg.maxBytesPerTool <= utf8ByteLength(LEARNED_PREFIX)) return {};
  const store = pruneAndBoundStore(rawStore, cfg, nowMs);
  const byTool = new Map();

  for (const entry of store.entries) {
    if (entry.count < cfg.minCount || entry.sessions.length < cfg.minSessions) continue;
    let bucket = byTool.get(entry.tool);
    if (!bucket) {
      bucket = [];
      byTool.set(entry.tool, bucket);
    }
    bucket.push(entry);
  }

  const out = {};
  for (const [tool, bucket] of byTool.entries()) {
    bucket.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (b.sessions.length !== a.sessions.length) return b.sessions.length - a.sessions.length;
      if (b.lastSeen !== a.lastSeen) return b.lastSeen - a.lastSeen;
      return a.rule.localeCompare(b.rule);
    });
    const chosen = [];
    for (const entry of bucket) {
      if (chosen.length >= cfg.maxRulesPerTool) break;
      const candidate = `${LEARNED_PREFIX}${[...chosen, entry.rule].join(" | ")}`;
      if (utf8ByteLength(candidate) <= cfg.maxBytesPerTool) {
        chosen.push(entry.rule);
      }
    }
    if (chosen.length) out[tool] = chosen;
  }
  return out;
}

export function computeWalEntryHash(e) {
  return sha256Hex(JSON.stringify([2, e.seq, e.ts, e.kind, e.sessionId, e.tool, e.stem, e.rule, e.gateSha256, e.cardSha256, e.prevHash]));
}

function validWalDenialStem({ kind, tool, stem }) {
  if (kind !== "deny" && kind !== "redenied") return true;
  const separator = stem.indexOf("::");
  return separator > 0 && tool === tool.trim() && stem.slice(0, separator) === tool.toLowerCase() && stem.slice(separator + 2).trim() !== "";
}

export function createWalEntry(prevHash, seq, p) {
  const kind = p?.kind;
  if (!WAL_KINDS.has(kind)) throw new TypeError("Invalid WAL kind");
  const base = {
    v: 2, seq, kind, ts: Number.isFinite(Number(p?.ts)) ? Math.trunc(Number(p.ts)) : Date.now(),
    sessionId: typeof p?.sessionId === "string" ? p.sessionId : "",
    tool: typeof p?.tool === "string" ? p.tool.trim() : "",
    stem: typeof p?.stem === "string" ? p.stem.trim() : "",
    rule: typeof p?.rule === "string" ? sanitizeRuleText(p.rule) : "",
    gateSha256: typeof p?.gateSha256 === "string" ? p.gateSha256 : "",
    cardSha256: typeof p?.cardSha256 === "string" ? p.cardSha256 : "",
    prevHash: typeof prevHash === "string" && prevHash ? prevHash : WAL_GENESIS_HASH,
  };
  if (!validWalDenialStem(base)) throw new TypeError("Invalid WAL denial stem");
  return { ...base, entryHash: computeWalEntryHash(base) };
}

export function parseAndVerifyWal(raw) {
  if (raw === null || raw === undefined || raw === "") return { ok: true, entries: [], headHash: WAL_GENESIS_HASH, cursor: 0 };
  let items = Array.isArray(raw) ? raw : null;
  if (typeof raw === "string") {
    const lines = raw.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    items = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) return { ok: false, error: "empty_wal_line", line: i + 1, entries: [] };
      try { items.push(JSON.parse(lines[i])); } catch { return { ok: false, error: "malformed_wal_line", line: i + 1, entries: [] }; }
    }
  }
  if (!items) return { ok: false, error: "invalid_wal_type", line: 0, entries: [] };
  let prev = WAL_GENESIS_HASH;
  const entries = [];
  for (let i = 0; i < items.length; i++) {
    const e = items[i];
    const error = walEntryError(entries.at(-1)?.seq ?? 0, prev, e);
    if (error) return { ok: false, error, line: i + 1, entries: [] };
    prev = e.entryHash; entries.push(e);
  }
  return { ok: true, entries, headHash: prev, cursor: entries.at(-1)?.seq ?? 0 };
}

export function createWalIndex() {
  return { cursor: 0, headHash: WAL_GENESIS_HASH, rules: new Map(), activeBySessionTool: new Map(), recentBySessionTool: new Map(), resolvedBySession: new Map(), edges: new Map() };
}

function walEntryError(cursor, headHash, e) {
  // Only an explicit checkpoint may start a suffix. The first retained entry's
  // original hash still commits to its absolute sequence and dropped predecessor.
  if (e?.checkpoint !== undefined) {
    if (cursor || !Number.isSafeInteger(e.seq) || e.seq <= 1 ||
        typeof e.prevHash !== "string" || e.checkpoint !== e.prevHash ||
        !/^[a-f0-9]{64}$/.test(e.prevHash) || e.prevHash === WAL_GENESIS_HASH) return "invalid_wal_entry";
    cursor = e.seq - 1;
    headHash = e.prevHash;
  }
  if (
    !isPlainObj(e) || e.v !== 2 || !WAL_KINDS.has(e.kind) || !Number.isSafeInteger(e.seq) || e.seq !== cursor + 1 || !Number.isFinite(e.ts) ||
    typeof e.sessionId !== "string" || typeof e.tool !== "string" || typeof e.stem !== "string" ||
    typeof e.rule !== "string" || typeof e.gateSha256 !== "string" || typeof e.cardSha256 !== "string" ||
    e.prevHash !== headHash || typeof e.entryHash !== "string" || !validWalDenialStem(e)
  ) return "invalid_wal_entry";
  return computeWalEntryHash(e) === e.entryHash ? null : "broken_hash_chain";
}

function revokeStemEvidence(index, stem) {
  for (const sessions of [index.resolvedBySession, index.activeBySessionTool, index.recentBySessionTool]) {
    for (const stems of sessions.values()) stems.delete(stem);
  }
  for (const neighbor of index.edges.get(stem) ?? []) index.edges.get(neighbor).delete(stem);
  index.edges.delete(stem);
}

export function applyWalEntry(index, e) {
  if (!index || walEntryError(index.cursor, index.headHash, e)) return index;
  return foldWalEntry(index, e);
}

function rememberNeighbor(edges, stem, neighbor) {
  let links = edges.get(stem);
  if (!links) { links = new Set(); edges.set(stem, links); }
  links.delete(neighbor);
  links.add(neighbor);
  if (links.size <= WAL_MAX_NEIGHBORS) return;
  const oldest = links.values().next().value;
  links.delete(oldest);
  edges.get(oldest).delete(stem);
}

function foldWalEntry(index, e) {
  index.cursor = e.seq; index.headHash = e.entryHash;
  if (e.checkpoint) index.compacted = true;
  const stKey = `${e.sessionId}::${e.tool}`;
  if (e.kind === "deny" || e.kind === "redenied") {
    if (!e.stem || !e.tool) return index;
    let rec = index.rules.get(e.stem);
    const changed = e.gateSha256 && e.gateSha256 !== rec?.gateSha256;
    if (changed) revokeStemEvidence(index, e.stem);
    if (!rec || rec.invalidated || changed) {
      // A denial can reveal a new gate before gate_changed arrives.
      const gateSha256 = e.gateSha256 || rec?.gateSha256 || "";
      rec = { stem: e.stem, tool: e.tool, rule: e.rule, count: 0, sessions: [], firstSeen: e.ts, lastSeen: e.ts, reroutedOk: 0, redenied: 0, gateSha256, cardSha256: e.cardSha256, invalidated: false };
      index.rules.set(e.stem, rec);
    }
    rec.count += 1;
    if (e.kind === "redenied") rec.redenied += 1;
    if (e.rule) rec.rule = e.rule;
    rec.cardSha256 = e.cardSha256 || "";
    rec.invalidated = false; rec.firstSeen = Math.min(rec.firstSeen, e.ts); rec.lastSeen = Math.max(rec.lastSeen, e.ts);
    if (e.sessionId && !rec.sessions.includes(e.sessionId)) rec.sessions.push(e.sessionId);
    index.resolvedBySession.get(e.sessionId)?.delete(e.stem);
    let active = index.activeBySessionTool.get(stKey);
    if (!active) { active = new Set(); index.activeBySessionTool.set(stKey, active); }
    active.add(e.stem);
    // Receipts need all pending stems, coupling only the most recent ones.
    let recent = index.recentBySessionTool.get(stKey);
    if (!recent) { recent = new Set(); index.recentBySessionTool.set(stKey, recent); }
    recent.delete(e.stem);
    for (const prevStem of recent) {
      rememberNeighbor(index.edges, prevStem, e.stem);
      rememberNeighbor(index.edges, e.stem, prevStem);
    }
    recent.add(e.stem);
    if (recent.size > WAL_COUPLING_WINDOW) recent.delete(recent.values().next().value);
  } else if (e.kind === "rerouted_ok") {
    const rec = index.rules.get(e.stem);
    if (!rec || rec.invalidated || rec.gateSha256 !== e.gateSha256) return index;
    rec.reroutedOk += 1;
    rec.lastSeen = Math.max(rec.lastSeen, e.ts);
    let res = index.resolvedBySession.get(e.sessionId);
    if (!res) { res = new Set(); index.resolvedBySession.set(e.sessionId, res); }
    if (e.stem) res.add(e.stem);
    index.activeBySessionTool.get(stKey)?.delete(e.stem);
    index.recentBySessionTool.get(stKey)?.delete(e.stem);
  } else if (e.kind === "gate_changed") {
    for (const rec of index.rules.values()) {
      if (((e.stem === "*" && rec.tool === e.tool) || rec.stem === e.stem) && (!e.gateSha256 || rec.gateSha256 !== e.gateSha256)) {
        rec.invalidated = true; rec.gateSha256 = e.gateSha256;
        revokeStemEvidence(index, rec.stem);
      }
    }
  }
  return index;
}

export function projectWal(entries, existingIndex = null) {
  const index = existingIndex ?? createWalIndex();
  if (!Array.isArray(entries)) return index;
  // A compacted snapshot replaces its prefix. Do not keep counts for evicted
  // rows, or replace a live projection before verifying the shared head.
  if (index.cursor && entries[0]?.checkpoint !== undefined) {
    const snapshot = parseAndVerifyWal(entries);
    if (!snapshot.ok || snapshot.cursor <= index.cursor || !containsWalHead(snapshot.entries, index)) return index;
    const replacement = createWalIndex();
    for (const entry of snapshot.entries) foldWalEntry(replacement, entry);
    return Object.assign(index, replacement);
  }
  // A replay can start inside the indexed history. Verify the whole chain
  // and require any overlap to reach the same head before folding new rows.
  let { cursor, headHash } = index;
  const start = entries[0]?.seq;
  if (Number.isSafeInteger(start) && start > 0 && start <= index.cursor) {
    cursor = start - 1;
    headHash = cursor === 0 ? WAL_GENESIS_HASH : entries[0].prevHash;
    if (typeof headHash !== "string") return index;
  }
  for (const e of entries) {
    if (walEntryError(cursor, headHash, e)) return index;
    cursor = e.seq; headHash = e.entryHash;
    if (cursor === index.cursor && headHash !== index.headHash) return index;
  }
  for (const e of entries) if (e.seq > index.cursor) foldWalEntry(index, e);
  return index;
}

export function selectPromotedFromWalIndex(index, config, nowMs = Date.now()) {
  const cfg = normalizeLearningConfig(config);
  if (!index || cfg.maxRulesPerTool <= 0 || cfg.maxBytesPerTool <= utf8ByteLength(LEARNED_PREFIX)) return {};
  const cutoff = nowMs - cfg.ttlDays * MS_PER_DAY, byTool = new Map();
  for (const rec of index.rules.values()) {
    if (rec.invalidated || !rec.rule || rec.lastSeen < cutoff || rec.count < cfg.minCount || rec.sessions.length < cfg.minSessions) continue;
    let bucket = byTool.get(rec.tool);
    if (!bucket) { bucket = []; byTool.set(rec.tool, bucket); }
    bucket.push(rec);
  }
  const out = {};
  for (const [tool, bucket] of byTool.entries()) {
    bucket.sort((a, b) => (b.count - a.count) || (b.sessions.length - a.sessions.length) || (b.lastSeen - a.lastSeen) || a.rule.localeCompare(b.rule));
    const chosen = [];
    for (const rec of bucket) {
      if (chosen.length >= cfg.maxRulesPerTool) break;
      if (utf8ByteLength(`${LEARNED_PREFIX}${[...chosen, rec.rule].join(" | ")}`) <= cfg.maxBytesPerTool) chosen.push(rec.rule);
    }
    if (chosen.length) out[tool] = chosen;
  }
  return out;
}

export function computeLiftScore(reroutedOk, redenied) {
  const ok = Number(reroutedOk) || 0, red = Number(redenied) || 0;
  return ok + red > 0 ? ok / (ok + red) : 0.5;
}

export function isSuppressedInSession(index, sessionId, stems) {
  const res = sessionId ? index?.resolvedBySession?.get(sessionId) : null;
  if (!res || !res.size) return false;
  if (typeof stems === "string") return res.has(stems);
  return Array.isArray(stems) && stems.length > 0 && stems.every((s) => res.has(s));
}

export function getCoupledBundle(index, stem, cutoff = -Infinity) {
  const root = index?.rules?.get(stem);
  if (!root || root.invalidated) return [];
  const seen = new Set([stem]), out = [];
  for (const cur of seen) {
    const rec = index.rules.get(cur);
    if (!rec || rec.invalidated || rec.tool !== root.tool || rec.lastSeen < cutoff) continue;
    out.push(rec);
    for (const nxt of index.edges.get(cur) ?? []) seen.add(nxt);
  }
  return out.sort((a, b) => a.stem.localeCompare(b.stem));
}

export function formatCoupledPointer(tool, records) {
  const stems = records.map((r) => r.stem).sort();
  const bundleId = `bundle-${sha256Hex(stems.join("|")).slice(0, 8)}`;
  const firstHash = records[0]?.cardSha256;
  const cardSha256 = typeof firstHash === "string" && /^[a-f0-9]{64}$/i.test(firstHash)
    && records.every((r) => r.cardSha256 === firstHash) ? firstHash : "";
  let reroutedOk = 0, redenied = 0, count = 0, gateSha256 = "", gateTs = -1;
  for (const r of records) {
    reroutedOk += r.reroutedOk || 0; redenied += r.redenied || 0; count += r.count || 0;
    if (r.gateSha256 && r.lastSeen >= gateTs) { gateSha256 = r.gateSha256; gateTs = r.lastSeen; }
  }
  // A shared WAL card hash is historical. Only extractGateCardPointers sees live headings.
  const bundleSha256 = sha256Hex(records.map((r) => `${r.stem}|${r.rule}|${r.gateSha256}`).join("\n"));
  const lift = computeLiftScore(reroutedOk, redenied), demoted = redenied >= 2 && lift < 0.25;
  const tokens = `stems=${records.length},lift=${lift.toFixed(2)}${demoted ? ",demoted" : ""}`;
  const pointer = `wal:${tool}:${bundleId}@${bundleSha256.slice(0, 12)} [${tokens}]`;
  return { bundleId, tool, stems, rules: records.map((r) => r.rule).filter(Boolean), cardSha256, bundleSha256, gateSha256, reroutedOk, redenied, count, lift, demoted, pointer };
}

function appendDenialRules(text, ptr, snap, stem, denialRule) {
  const { maxRulesPerTool, maxBytesPerTool } = snap.config;
  const header = (text ? "\n\n" : "") + ptr.pointer;
  if (utf8ByteLength(header) > maxBytesPerTool) return text;
  const neighbors = [...(snap.walIndex.edges.get(stem) ?? [])].reverse();
  const live = new Set(ptr.stems);
  const rules = neighbors.filter(key => live.has(key)).map(key => snap.walIndex.rules.get(key)?.rule);
  return text + (formatCoupledPointersHint([denialRule, ...rules], maxBytesPerTool, header + "\n", maxRulesPerTool) || header);
}

export function rankCoupledPointers(index, tool, options = {}) {
  if (!index?.rules?.size || typeof tool !== "string" || !tool) return [];
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const ttlDays = toBoundInt(options.ttlDays, DEFAULT_LEARNING_CONFIG.ttlDays, 1, 365);
  const sessionId = typeof options.sessionId === "string" ? options.sessionId : "";
  const cutoff = nowMs - ttlDays * MS_PER_DAY;
  const visited = new Set(), bundles = [];
  for (const rec of index.rules.values()) {
    if (rec.tool !== tool || rec.invalidated || rec.lastSeen < cutoff || visited.has(rec.stem)) continue;
    const comp = getCoupledBundle(index, rec.stem, cutoff);
    for (const r of comp) visited.add(r.stem);
    if (comp.length < 2 || isSuppressedInSession(index, sessionId, comp.map((r) => r.stem))) continue;
    bundles.push(formatCoupledPointer(tool, comp));
  }
  return bundles.sort((a, b) => (Number(a.demoted) - Number(b.demoted)) || (b.lift - a.lift) || (b.reroutedOk - a.reroutedOk) || (b.count - a.count) || a.bundleId.localeCompare(b.bundleId));
}

export function extractGateCardPointers(tool, content) {
  if (typeof content !== "string" || !content.trim()) return [];
  const sha12 = sha256Hex(content).slice(0, 12), t = String(tool).toLowerCase(), out = [];
  for (const line of content.split(/\r?\n/, 200)) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (!m || SECRET_TOKEN_RE.test(m[1])) continue;
    const slug = m[1].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!slug || SECRET_TOKEN_RE.test(slug)) continue;
    const ptr = `ptr:${slug}@${sha12} -> ${GATE_CARDS_DIR_REL}/${t}.md#${slug} [card]`;
    if (!out.includes(ptr)) { out.push(ptr); if (out.length >= 8) break; }
  }
  return out;
}

export function formatCoupledPointersHint(pointers, maxBytes = MAX_PTR_BYTES, prefix = COUPLED_PTR_PREFIX, limit = Infinity) {
  if (!Array.isArray(pointers) || !pointers.length || maxBytes <= utf8ByteLength(prefix)) return "";
  const chosen = [];
  for (const p of pointers) {
    if (chosen.length >= limit) break;
    if (typeof p !== "string" || !p.trim()) continue;
    if (utf8ByteLength(`${prefix}${[...chosen, p].join(" | ")}`) <= maxBytes) chosen.push(p);
  }
  return chosen.length ? `${prefix}${chosen.join(" | ")}` : "";
}

const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/;

const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const WHERE_KEYS = new Set(["tools", "events", "commandIncludes", "commandGlob", "flagValues"]);
const SIG_KEYS = new Set(["exitCodes", "substrings"]);

export function matchLinearGlob(glob, text) {
  if (typeof glob !== "string" || typeof text !== "string" || !glob || glob.length > 240) return false;
  let gi = 0, ti = 0, starIdx = -1, matchIdx = 0;
  while (ti < text.length) {
    if (gi < glob.length && (glob[gi] === "?" || glob[gi] === text[ti])) { gi++; ti++; }
    else if (gi < glob.length && glob[gi] === "*") { starIdx = gi++; matchIdx = ti; }
    else if (starIdx !== -1) { gi = starIdx + 1; ti = ++matchIdx; }
    else return false;
  }
  while (gi < glob.length && glob[gi] === "*") gi++;
  return gi === glob.length;
}

function extractCommandWords(cmdSlice) {
  const words = [];
  let prevEnd = -1;
  for (const m of cmdSlice.matchAll(TOKEN_RE)) {
    const piece = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2].replace(/\\(["\\])/g, "$1") : m[3];
    if (piece === undefined) { words.push(null); prevEnd = -1; }
    else if (prevEnd === m.index && typeof words[words.length - 1] === "string") words[words.length - 1] += piece;
    else words.push(piece);
    if (piece !== undefined) prevEnd = m.index + m[0].length;
  }
  return words;
}

function matchesFlagValues(flagValues, words) {
  for (const [flag, allowed] of Object.entries(flagValues)) {
    let hit = false;
    const eqPrefix = flag + "=";
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (typeof w !== "string") continue;
      if (w === flag && typeof words[i + 1] === "string" && allowed.includes(words[i + 1])) { hit = true; break; }
      if (w.startsWith(eqPrefix) && allowed.includes(w.slice(eqPrefix.length))) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

export function validateFailureEntry(raw) {
  if (!isPlainObj(raw) || raw.enabled === false || !isPlainObj(raw.where)) return null;
  if (Object.keys(raw.where).some((k) => !WHERE_KEYS.has(k))) return null;
  if (raw.failureSignature !== undefined && (!isPlainObj(raw.failureSignature) || Object.keys(raw.failureSignature).some((k) => !SIG_KEYS.has(k)))) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(id)) return null;
  const rawTools = raw.where.tools;
  const rawEvents = raw.where.events === undefined ? ["tool.call"] : raw.where.events;
  const rawInc = raw.where.commandIncludes === undefined ? [] : raw.where.commandIncludes;
  if (!Array.isArray(rawTools) || !rawTools.length || !rawTools.every((t) => typeof t === "string" && LEARNABLE_SET.has(t))) return null;
  if (!Array.isArray(rawEvents) || !rawEvents.length || !rawEvents.every((e) => e === "tool.call" || e === "tool.describe")) return null;
  if (!Array.isArray(rawInc) || rawInc.length > 8 || !rawInc.every((s) => typeof s === "string" && s.trim() && s.length <= 120)) return null;
  let commandGlob = "";
  if (raw.where.commandGlob !== undefined) {
    if (typeof raw.where.commandGlob !== "string" || !raw.where.commandGlob.trim() || raw.where.commandGlob.length > 240) return null;
    commandGlob = raw.where.commandGlob;
  }
  const flagValues = {};
  if (raw.where.flagValues !== undefined) {
    if (!isPlainObj(raw.where.flagValues) || Object.keys(raw.where.flagValues).length > 8) return null;
    for (const [k, vals] of Object.entries(raw.where.flagValues)) {
      if (!/^--?[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(k)) return null;
      if (!Array.isArray(vals) || !vals.length || vals.length > 8 || !vals.every((v) => typeof v === "string" && v.length > 0 && v.length <= 120)) return null;
      flagValues[k] = [...new Set(vals)];
    }
  }
  const sigObj = raw.failureSignature ?? {};
  const rawCodes = sigObj.exitCodes === undefined ? [] : sigObj.exitCodes;
  const rawSubs = sigObj.substrings === undefined ? [] : sigObj.substrings;
  if (!Array.isArray(rawCodes) || rawCodes.length > 8 || !rawCodes.every((n) => Number.isSafeInteger(n) && n >= -1 && n <= 255)) return null;
  if (!Array.isArray(rawSubs) || rawSubs.length > 8 || !rawSubs.every((s) => typeof s === "string" && s.trim() && s.length <= 200)) return null;
  const tools = [...new Set(rawTools)], events = [...new Set(rawEvents)], exitCodes = [...new Set(rawCodes)];
  const hasCmd = rawInc.length > 0 || Boolean(commandGlob) || Object.keys(flagValues).length > 0;
  if (!rawSubs.length && !(exitCodes.length && hasCmd)) return null;
  const passingShape = typeof raw.passingShape === "string" ? raw.passingShape.replace(/\s+/g, " ").trim() : "";
  if (passingShape.length < 8 || passingShape.length > 280 || SECRET_TOKEN_RE.test(passingShape)) return null;
  return deepFreeze({ id, where: { tools, commandIncludes: [...rawInc], commandGlob, flagValues, events }, failureSignature: { exitCodes, substrings: [...rawSubs] }, passingShape });
}

export function normalizeFailureCatalog(rawFile, baseCatalog = DEFAULT_FAILURE_GUIDANCE) {
  if (isPlainObj(rawFile) && rawFile.enabled === false) return [];
  const byId = new Map();
  for (const item of Array.isArray(baseCatalog?.entries) ? baseCatalog.entries : []) {
    const valid = validateFailureEntry(item);
    if (valid) byId.set(valid.id, valid);
  }
  for (const item of isPlainObj(rawFile) && Array.isArray(rawFile.entries) ? rawFile.entries : []) {
    if (!isPlainObj(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (item.enabled === false && id) byId.delete(id);
    else { const valid = validateFailureEntry(item); if (valid) byId.set(valid.id, valid); }
  }
  return [...byId.values()].slice(0, MAX_FAILURE_ENTRIES);
}

const DEFAULT_NORMALIZED_FAILURES = Object.freeze(normalizeFailureCatalog(undefined));

function parseExitCodeFromText(text) {
  const m = String(text ?? "").match(/\b(?:exit(?:ed with)?\s+code|exit_code)\s*[:=]?\s*(-?\d{1,3})\b/i);
  const code = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(code) && code >= -1 && code <= 255 ? code : null;
}

export function extractFailureObservation(event, answered) {
  if (!answered || typeof answered !== "object" || answered.deny !== undefined) return null;
  const hasStructured = answered.exitCode !== undefined || answered.exit_code !== undefined;
  const rawExit = answered.exitCode !== undefined ? answered.exitCode : answered.exit_code;
  const validExit = Number.isSafeInteger(rawExit) && rawExit >= -1 && rawExit <= 255;
  if (answered.isError !== true && !(validExit && rawExit !== 0)) return null;
  const output = [answered.result, answered.text, answered.stderr, answered.stdout, answered.error].filter((v) => typeof v === "string" && v).join("\n");
  const exitCode = hasStructured ? (validExit ? rawExit : null) : parseExitCodeFromText(output);
  const command = typeof event?.args?.command === "string" ? event.args.command : typeof event?.command === "string" ? event.command : "";
  return { tool: typeof event?.tool === "string" ? event.tool : "", command, exitCode, output };
}

export function matchFailureGuidance(entries, obs) {
  if (!obs || !Array.isArray(entries) || !entries.length) return [];
  const cmdSlice = String(obs.command ?? "").slice(0, 4096), outSlice = String(obs.output ?? "").slice(0, 16384);
  let words = null;
  const matched = [];
  for (const entry of entries) {
    if (!entry?.where?.tools?.includes(obs.tool) || !entry.where.events.includes("tool.call")) continue;
    const sig = entry.failureSignature;
    if (sig.exitCodes.length > 0 && (obs.exitCode === null || !sig.exitCodes.includes(obs.exitCode))) continue;
    if (sig.substrings.some((sub) => !outSlice.includes(sub)) || entry.where.commandIncludes.some((inc) => !cmdSlice.includes(inc))) continue;
    if (entry.where.commandGlob && !matchLinearGlob(entry.where.commandGlob, cmdSlice)) continue;
    if (Object.keys(entry.where.flagValues).length > 0 && !matchesFlagValues(entry.where.flagValues, (words = words ?? extractCommandWords(cmdSlice)))) continue;
    matched.push(entry);
    if (matched.length >= 3) break;
  }
  return matched;
}

export function formatFailureGuidanceBlock(entries, obs) {
  return entries.map((e) => {
    const exitLabel = obs?.exitCode !== null && obs?.exitCode !== undefined ? `exit ${obs.exitCode} matched` : "matched";
    const detail = e.failureSignature.substrings[0] ? ` ("${e.failureSignature.substrings[0]}")` : "";
    return `Failure guidance [${e.id}]: ${exitLabel}${detail}. Passing shape: ${e.passingShape}`;
  }).join("\n");
}

export function formatFailureDescribeHint(entries, tool, maxBytes = MAX_FAILURE_DESCRIBE_BYTES) {
  if (!Array.isArray(entries) || maxBytes <= utf8ByteLength(KNOWN_SHAPES_PREFIX)) return "";
  const chosen = [];
  for (const entry of entries) {
    if (!entry?.where?.tools?.includes(tool) || !entry.where.events.includes("tool.describe")) continue;
    const item = `[${entry.id}] ${entry.passingShape}`;
    const candidate = `${KNOWN_SHAPES_PREFIX}${[...chosen, item].join(" | ")}`;
    if (utf8ByteLength(candidate) <= maxBytes) chosen.push(item);
  }
  return chosen.length ? `${KNOWN_SHAPES_PREFIX}${chosen.join(" | ")}` : "";
}

function extractCommandStem(command) {
  const words = extractCommandWords(String(command ?? "").slice(0, 1024));
  let i = 0;
  while (i < words.length && typeof words[i] === "string" && /^[A-Za-z_]\w*=/.test(words[i])) i++;
  const bin = typeof words[i] === "string" ? words[i].replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "") : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(bin) || SHELL_SKIP.has(bin)) return "";
  const sub = words[i + 1];
  return typeof sub === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(sub) && !SECRET_TOKEN_RE.test(sub) ? `${bin} ${sub}` : bin;
}

export function extractFailureCandidate(obs) {
  if (!obs || !COMMAND_TOOLS.has(obs.tool) || !Number.isSafeInteger(obs.exitCode) || obs.exitCode < -1 || obs.exitCode > 255 || obs.exitCode === 0) return null;
  const hasStem = obs.commandStem !== undefined, rawStem = typeof obs.commandStem === "string" ? obs.commandStem.trim() : "";
  const commandStem = hasStem ? (/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}(?: [A-Za-z0-9][A-Za-z0-9._-]{0,31})?$/.test(rawStem) ? rawStem : "") : extractCommandStem(obs.command);
  if (!commandStem || (hasStem && obs.command !== undefined && extractCommandStem(obs.command) !== commandStem) || SECRET_TOKEN_RE.test(commandStem)) return null;
  const lines = String(obs.signature ?? obs.output ?? "").slice(0, 4096).split(/\r?\n/, 24);
  const first = lines.map((l) => l.trim()).find((l) => l && !/^(?:exit(?:ed with)?\s+code|exit_code)\s*[:=]?\s*-?\d+$/i.test(l)) ?? "";
  const signature = sanitizeRuleText(first);
  return signature && !/^(?:exit(?:ed with)?\s+code|exit_code)\s*[:=]?\s*-?\d+$/i.test(signature) ? { key: `${obs.tool}::${commandStem.toLowerCase()}::${obs.exitCode}::${signature.toLowerCase()}`, tool: obs.tool, commandStem, exitCode: obs.exitCode, signature } : null;
}

export function pruneFailureCandidates(rawStore, config, nowMs = Date.now()) {
  if (rawStore !== undefined && rawStore !== null && (!isPlainObj(rawStore) || rawStore.version !== 1 || !Array.isArray(rawStore.entries) || Object.keys(rawStore).some((k) => k !== "version" && k !== "entries"))) return null;
  const cfg = normalizeLearningConfig(config), cutoff = nowMs - cfg.ttlDays * MS_PER_DAY, deduped = new Map();
  for (const item of rawStore ? rawStore.entries : []) {
    const cand = isPlainObj(item) ? extractFailureCandidate(item) : null;
    if (!isPlainObj(item) || !cand || typeof item.key !== "string" || item.key !== cand.key || typeof item.commandStem !== "string" || typeof item.signature !== "string" || cand.commandStem !== item.commandStem.trim()) return null;
    for (const timestamp of [item.lastSeen, item.firstSeen]) {
      if (timestamp !== undefined && (!Number.isFinite(timestamp) || timestamp <= 0)) return null;
    }
    const { lastSeen = nowMs, firstSeen = lastSeen } = item;
    if (lastSeen < cutoff) continue;
    const count = toBoundInt(item.count, 1, 1, 1_000_000);
    const sessions = Array.isArray(item.sessions) ? [...new Set(item.sessions.filter((s) => typeof s === "string" && s))].slice(-MAX_SESSIONS_PER_ENTRY) : [];
    const prev = deduped.get(cand.key);
    if (!prev) deduped.set(cand.key, { ...cand, count, sessions, firstSeen, lastSeen });
    else {
      prev.count += count; prev.firstSeen = Math.min(prev.firstSeen, firstSeen);
      prev.sessions = [...new Set([...prev.sessions, ...sessions])].slice(-MAX_SESSIONS_PER_ENTRY);
      if (lastSeen >= prev.lastSeen) { prev.lastSeen = lastSeen; prev.signature = cand.signature; }
    }
  }
  const entries = [...deduped.values()];
  if (entries.length > MAX_FAILURE_CANDIDATES) {
    entries.sort((a, b) => (b.lastSeen !== a.lastSeen ? b.lastSeen - a.lastSeen : b.count - a.count));
    entries.length = MAX_FAILURE_CANDIDATES;
  }
  return { version: 1, entries };
}

export function recordFailureCandidateInStore(rawStore, obs, config) {
  const nowMs = Number.isFinite(Number(obs?.nowMs)) ? Number(obs.nowMs) : Date.now();
  const store = pruneFailureCandidates(rawStore, config, nowMs);
  if (!store) return null;
  const cand = extractFailureCandidate(obs);
  if (!cand) return store;
  const sid = typeof obs?.sessionId === "string" ? obs.sessionId.trim() : "";
  const existing = store.entries.find((e) => e.key === cand.key);
  if (existing) {
    existing.count += 1; existing.lastSeen = nowMs; existing.signature = cand.signature;
    if (sid && !existing.sessions.includes(sid)) existing.sessions = [...existing.sessions, sid].slice(-MAX_SESSIONS_PER_ENTRY);
    return store;
  }
  store.entries.push({ ...cand, count: 1, sessions: sid ? [sid] : [], firstSeen: nowMs, lastSeen: nowMs });
  return pruneFailureCandidates(store, config, nowMs);
}

const INTAKE_FLAGS = { add: new Set(["--id", "--passing-shape", "--tool", "--events", "--command-include", "--command-glob", "--flag-value", "--exit-code", "--substring", "--file"]), promote: new Set(["--candidate", "--id", "--passing-shape", "--events", "--substring", "--candidates-file", "--file"]), disable: new Set(["--id", "--file"]), list: new Set(["--file"]) };
const SINGLE_FLAGS = new Set(["--id", "--passing-shape", "--command-glob", "--candidate", "--file", "--candidates-file"]);
const NON_DASH_FLAGS = new Set(["--id", "--tool", "--events", "--exit-code", "--candidate", "--file", "--candidates-file"]);

export function parseIntakeArgs(argv) {
  if (!Array.isArray(argv) || !argv.length || typeof argv[0] !== "string") return { ok: false, error: "Usage: <add|promote|disable|list> [options]" };
  const cmd = argv[0].trim(), allowed = Object.hasOwn(INTAKE_FLAGS, cmd) ? INTAKE_FLAGS[cmd] : null;
  if (!allowed) return { ok: false, error: `Unknown intake command: ${cmd}` };
  const out = { ok: true, cmd, id: "", passingShape: "", tools: [], events: [], commandIncludes: [], commandGlob: "", flagValues: {}, exitCodes: [], substrings: [], candidate: "", file: "", candidatesFile: "" };
  const seen = new Set();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i], val = argv[i + 1];
    if (typeof flag !== "string" || !allowed.has(flag) || typeof val !== "string" || !val.trim() || (NON_DASH_FLAGS.has(flag) && val.trim().startsWith("--"))) {
      return { ok: false, error: `Invalid or incomplete option: ${String(flag)}` };
    }
    if (SINGLE_FLAGS.has(flag) && (seen.has(flag) || !seen.add(flag))) return { ok: false, error: `Duplicate option: ${flag}` };
    if (flag === "--id") out.id = val.trim();
    else if (flag === "--passing-shape") out.passingShape = val;
    else if (flag === "--command-glob") out.commandGlob = val;
    else if (flag === "--candidate") out.candidate = val.trim();
    else if (flag === "--file") out.file = val.trim();
    else if (flag === "--candidates-file") out.candidatesFile = val.trim();
    else if (flag === "--command-include") out.commandIncludes.push(val);
    else if (flag === "--substring") out.substrings.push(val);
    else if (flag === "--tool" || flag === "--events") {
      const parts = val.split(",").map((s) => s.trim());
      if (parts.some((p) => !p)) return { ok: false, error: `Empty segment in ${flag}` };
      (flag === "--tool" ? out.tools : out.events).push(...parts);
    } else if (flag === "--exit-code") {
      for (const part of val.split(",").map((s) => s.trim())) {
        const n = /^-?\d{1,3}$/.test(part) ? Number(part) : NaN;
        if (!Number.isSafeInteger(n) || n < -1 || n > 255) return { ok: false, error: `Invalid --exit-code: ${part}` };
        out.exitCodes.push(n);
      }
    } else if (flag === "--flag-value") {
      const eq = val.indexOf("="), fk = eq > 1 ? val.slice(0, eq) : "", vals = eq > 1 ? val.slice(eq + 1).split(",").filter(Boolean) : [];
      if (!/^--?[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(fk) || !vals.length) return { ok: false, error: `Invalid --flag-value: ${val}` };
      out.flagValues[fk] = [...(Object.hasOwn(out.flagValues, fk) ? out.flagValues[fk] : []), ...vals];
    }
  }
  return out;
}

function parseExistingCatalog(existingText) {
  if (existingText === null || existingText === undefined) return { ok: true, doc: { version: 1, entries: [] } };
  if (typeof existingText !== "string" || !existingText.trim() || utf8ByteLength(existingText) > 65536) return { ok: false, error: "Catalog file is empty or exceeds 65536 bytes" };
  let doc;
  try { doc = JSON.parse(existingText.replace(/^\uFEFF/, "")); } catch { return { ok: false, error: "Catalog file is not valid JSON" }; }
  if (!isPlainObj(doc) || Object.keys(doc).some((k) => k !== "version" && k !== "enabled" && k !== "entries")) return { ok: false, error: "Invalid catalog root keys" };
  if ((doc.version !== undefined && doc.version !== 1) || (doc.enabled !== undefined && typeof doc.enabled !== "boolean") || (doc.entries !== undefined && !Array.isArray(doc.entries))) return { ok: false, error: "Invalid catalog header fields" };
  for (const item of doc.entries ?? []) {
    const tombstone = isPlainObj(item) && item.enabled === false && typeof item.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(item.id.trim()) && Object.keys(item).every((k) => k === "id" || k === "enabled");
    if (!tombstone && !validateFailureEntry(item)) return { ok: false, error: "Existing catalog contains malformed entry" };
  }
  return { ok: true, doc: { version: 1, ...(doc.enabled !== undefined ? { enabled: doc.enabled } : {}), entries: [...(doc.entries ?? [])] } };
}

export function upsertFailureGuidanceCatalog(existingText, parsed, candidatesText = null) {
  if (!parsed?.ok) return { ok: false, exitCode: 2, error: parsed?.error || "Invalid arguments" };
  const loaded = parseExistingCatalog(existingText);
  if (!loaded.ok) return { ok: false, exitCode: 2, error: loaded.error };
  if (parsed.cmd === "list") return { ok: true, exitCode: 0, write: false, lines: normalizeFailureCatalog(loaded.doc).map((e) => `${e.id}\t${e.where.tools.join(",")}\t${e.passingShape}`) };
  let entryToWrite = null;
  if (parsed.cmd === "disable") {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(parsed.id)) return { ok: false, exitCode: 2, error: "Invalid --id" };
    entryToWrite = { id: parsed.id, enabled: false };
  } else {
    let draft;
    if (parsed.cmd === "promote") {
      if (!parsed.candidate || typeof candidatesText !== "string" || utf8ByteLength(candidatesText) > 65536) return { ok: false, exitCode: 2, error: "Missing or unreadable candidates file" };
      let cDoc;
      try {
        cDoc = JSON.parse(candidatesText);
        if (isPlainObj(cDoc) && FAILURE_CANDIDATES_KEY in cDoc) cDoc = typeof cDoc[FAILURE_CANDIDATES_KEY] === "string" ? JSON.parse(cDoc[FAILURE_CANDIDATES_KEY]) : cDoc[FAILURE_CANDIDATES_KEY];
      } catch { return { ok: false, exitCode: 2, error: "Candidates file is not valid JSON" }; }
      if (!isPlainObj(cDoc) || cDoc.version !== 1 || !Array.isArray(cDoc.entries) || Object.keys(cDoc).some((k) => k !== "version" && k !== "entries")) return { ok: false, exitCode: 2, error: "Invalid candidates file header" };
      const cands = cDoc.entries.map((c) => isPlainObj(c) && typeof c.key === "string" && typeof c.commandStem === "string" && typeof c.signature === "string" ? (() => { const cand = extractFailureCandidate(c); return cand && cand.key === c.key && cand.commandStem === c.commandStem.trim() ? { rawSig: c.signature.trim(), cand } : null; })() : null);
      if (cands.some((x) => !x)) return { ok: false, exitCode: 2, error: "Malformed candidate entry or key mismatch" };
      const hits = cands.filter((x) => x.cand.key === parsed.candidate || x.cand.commandStem === parsed.candidate);
      if (hits.length !== 1) return { ok: false, exitCode: 2, error: hits.length ? "Ambiguous candidate stem; pass exact candidate key" : "Candidate not found" };
      const { rawSig, cand } = hits[0];
      if (!rawSig || SECRET_TOKEN_RE.test(rawSig) || (!parsed.substrings.length && (PLACEHOLDER_TOKEN_RE.test(rawSig) || PLACEHOLDER_TOKEN_RE.test(cand.signature)))) return { ok: false, exitCode: 2, error: "Candidate signature requires explicit --substring" };
      draft = { id: parsed.id, passingShape: parsed.passingShape, where: { tools: [cand.tool], commandIncludes: cand.commandStem.split(" ").filter(Boolean), events: parsed.events.length ? parsed.events : ["tool.call", "tool.describe"] }, failureSignature: { exitCodes: [cand.exitCode], substrings: parsed.substrings.length ? parsed.substrings : [cand.signature] } };
    } else {
      draft = { id: parsed.id, passingShape: parsed.passingShape, where: { tools: parsed.tools.length ? parsed.tools : ["Bash", "PowerShell"], events: parsed.events.length ? parsed.events : ["tool.call", "tool.describe"], ...(parsed.commandIncludes.length ? { commandIncludes: parsed.commandIncludes } : {}), ...(parsed.commandGlob ? { commandGlob: parsed.commandGlob } : {}), ...(Object.keys(parsed.flagValues).length ? { flagValues: parsed.flagValues } : {}) }, failureSignature: { ...(parsed.exitCodes.length ? { exitCodes: parsed.exitCodes } : {}), ...(parsed.substrings.length ? { substrings: parsed.substrings } : {}) } };
    }
    const v = validateFailureEntry(draft);
    if (!v) return { ok: false, exitCode: 2, error: "Entry failed schema validation" };
    entryToWrite = { id: v.id, passingShape: v.passingShape, where: { tools: [...v.where.tools], events: [...v.where.events], ...(v.where.commandIncludes.length ? { commandIncludes: [...v.where.commandIncludes] } : {}), ...(v.where.commandGlob ? { commandGlob: v.where.commandGlob } : {}), ...(Object.keys(v.where.flagValues).length ? { flagValues: JSON.parse(JSON.stringify(v.where.flagValues)) } : {}) }, failureSignature: { ...(v.failureSignature.exitCodes.length ? { exitCodes: [...v.failureSignature.exitCodes] } : {}), ...(v.failureSignature.substrings.length ? { substrings: [...v.failureSignature.substrings] } : {}) } };
  }
  const entries = [...loaded.doc.entries.filter((e) => typeof e?.id !== "string" || e.id.trim() !== entryToWrite.id), entryToWrite];
  if (entries.length > MAX_FAILURE_ENTRIES) return { ok: false, exitCode: 2, error: `Catalog exceeds ${MAX_FAILURE_ENTRIES} entries` };
  const serialized = JSON.stringify({ ...loaded.doc, entries }, null, 2) + "\n";
  if (utf8ByteLength(serialized) > 65536) return { ok: false, exitCode: 2, error: "Serialized catalog exceeds 65536 bytes" };
  return { ok: true, exitCode: 0, write: true, serialized, lines: [`${parsed.cmd}:${entryToWrite.id}`] };
}

export function writeCatalogAtomic(fsMod, dirPath, targetPath, content, pid = process.pid) {
  fsMod.mkdirSync(dirPath, { recursive: true });
  const tmp = `${targetPath}.${pid}.tmp`;
  let fd = -1, created = false;
  try {
    fd = fsMod.openSync(tmp, "wx", 0o600); created = true;
    fsMod.writeFileSync(fd, content, "utf8"); fsMod.closeSync(fd); fd = -1;
    fsMod.renameSync(tmp, targetPath);
  } catch (err) {
    if (fd >= 0) { try { fsMod.closeSync(fd); } catch {} }
    if (created) { try { fsMod.unlinkSync(tmp); } catch {} }
    throw err;
  }
}

export function readNewestCandidatesFromStores(files, readStore) {
  for (const f of Array.isArray(files) ? files : []) {
    const raw = readStore(f);
    if (typeof raw !== "string" || !raw.trim()) throw new Error("Unreadable or empty plugin store");
    const doc = JSON.parse(raw);
    if (!isPlainObj(doc)) throw new Error("Malformed plugin store");
    if (!Object.hasOwn(doc, FAILURE_CANDIDATES_KEY)) continue;
    const v = doc[FAILURE_CANDIDATES_KEY];
    if (typeof v === "string") return v;
    if (isPlainObj(v)) return JSON.stringify(v);
    throw new Error("Malformed failure-guidance-candidates store entry");
  }
  return null;
}

export function runIntakeCli(argv, io) {
  if (!io || typeof io.readFile !== "function" || typeof io.writeFile !== "function") return 2;
  const parsed = parseIntakeArgs(argv);
  if (!parsed.ok) { io.stderr?.(parsed.error); return 2; }
  const cwd = typeof io.cwd === "string" ? io.cwd : "", win = isWinPath(cwd) || isWinPath(parsed.file) || isWinPath(parsed.candidatesFile);
  const targetPath = resolvePath(parsed.file || FAILURE_CONFIG_REL, cwd, win);
  const candPath = parsed.cmd === "promote" ? resolvePath(parsed.candidatesFile || FAILURE_CANDIDATES_REL, cwd, win) : "";
  if (!targetPath || (parsed.cmd === "promote" && !candPath)) { io.stderr?.("Invalid target file path"); return 2; }
  const runOp = () => {
    const cands = parsed.cmd === "promote" ? (io.readFile(candPath) ?? (!parsed.candidatesFile ? io.readCandidatesStore?.() ?? null : null)) : null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = io.readFile(targetPath), res = upsertFailureGuidanceCatalog(before, parsed, cands);
      if (!res.ok) { io.stderr?.(res.error); return 2; }
      if (!res.write) { for (const line of res.lines) io.stdout?.(line); return 0; }
      if (io.readFile(targetPath) !== before) continue;
      io.writeFile(targetPath, res.serialized);
      for (const line of res.lines) io.stdout?.(line);
      return 0;
    }
    io.stderr?.("Concurrent catalog modification detected; retry command");
    return 2;
  };
  try { return parsed.cmd !== "list" && typeof io.withLock === "function" ? io.withLock(targetPath, runOp) : runOp(); }
  catch (err) { io.stderr?.(String(err?.message || err)); return 2; }
}

function resolvePath(raw, cwd, win) {
  if (typeof raw !== "string") return "";
  let text = raw.trim().replace(/^:\(literal\)/, "");
  if (!text || text.length > 320 || text.includes("://") || text === "/dev/null" || text === "NUL") return "";
  text = text.replace(/\\/g, "/");
  if (win && /^\/[A-Za-z](?:\/|$)/.test(text)) text = text[1].toUpperCase() + ":" + text.slice(2);
  let base = typeof cwd === "string" ? cwd.replace(/\\/g, "/") : "";
  if (win && /^\/[A-Za-z](?:\/|$)/.test(base)) base = base[1].toUpperCase() + ":" + base.slice(2);
  const abs = /^[A-Za-z]:\//.test(text) || text.startsWith("/");
  const joined = abs ? text : base ? base.replace(/\/+$/, "") + "/" + text : text;
  const root = joined.match(/^([A-Za-z]:\/|\/)/)?.[1] ?? "";
  const out = [];
  for (const part of (root ? joined.slice(root.length) : joined).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return root + out.join("/");
}

function isPathWord(w) {
  if (
    !w ||
    w.startsWith("-") ||
    /^[A-Za-z_]\w*=/.test(w) ||
    /[0-9A-Za-z_.-]+\.\.[0-9A-Za-z_.-]+/.test(w) ||
    /[*?$<>|`()]/.test(w)
  ) {
    return false;
  }
  return w.includes("/") || w.includes("\\") || /\.[A-Za-z0-9]{1,8}$/.test(w) || /^(?:Makefile|Dockerfile)$/i.test(w);
}

function extractShellCandidates(command, baseCwd, win) {
  if (typeof command !== "string" || !command) return [];
  let activeCwd = baseCwd;
  const candidates = [];
  let seg = [];
  const flush = () => {
    let idx = 0;
    while (idx < seg.length && /^[A-Za-z_]\w*=/.test(seg[idx])) idx++;
    if (idx >= seg.length) {
      seg = [];
      return;
    }
    const cmd = seg[idx];
    if ((cmd === "cd" || cmd === "Set-Location") && seg[idx + 1] && seg[idx + 1] !== "-") {
      activeCwd = resolvePath(seg[idx + 1], activeCwd, win) || activeCwd;
      seg = [];
      return;
    }
    const gitRepo = (cmd === "git" || cmd.endsWith("/git")) && seg[idx + 1] === "-C" && seg[idx + 2];
    const segCwd = gitRepo ? resolvePath(seg[idx + 2], activeCwd, win) || activeCwd : activeCwd;
    for (let i = gitRepo ? idx + 3 : idx + 1; i < seg.length && candidates.length < MAX_STAT_CHECKS; i++) {
      if (SHELL_SKIP.has(seg[i]) || !isPathWord(seg[i])) continue;
      const resolved = resolvePath(seg[i], segCwd, win);
      if (resolved && !candidates.includes(resolved)) candidates.push(resolved);
    }
    seg = [];
  };
  for (const m of command.matchAll(TOKEN_RE)) {
    if (m[1] !== undefined) seg.push(m[1]);
    else if (m[2] !== undefined) seg.push(m[2].replace(/\\(["\\])/g, "$1"));
    else if (m[3] !== undefined) seg.push(m[3]);
    else flush();
    if (candidates.length >= MAX_STAT_CHECKS) break;
  }
  if (candidates.length < MAX_STAT_CHECKS) flush();
  return candidates;
}

function extractGrepCandidates(args, resultText, baseCwd, win) {
  const out = [];
  if (typeof args?.path === "string" && args.path.trim()) {
    const direct = resolvePath(args.path, baseCwd, win);
    if (direct) out.push(direct);
  }
  for (const line of String(resultText ?? "").split(/\r?\n/, 20)) {
    if (out.length >= MAX_STAT_CHECKS) break;
    const m = line.match(/^((?:[A-Za-z]:[\\/]|\/)?[^\r\n:]+?\.[A-Za-z0-9]{1,8})(?::\d+:|$)/);
    const resolved = m ? resolvePath(m[1], baseCwd, win) : "";
    if (resolved && !out.includes(resolved)) out.push(resolved);
  }
  return out;
}

async function safeCwd($) {
  try {
    return (await $.session.cwd()) || "";
  } catch {
    return "";
  }
}

async function safeStat($, target) {
  try {
    return await $.fs.stat(target);
  } catch {
    return undefined;
  }
}

// Only a confirmed missing WAL may be initialized from the mirror or genesis.
async function statWal($, path) {
  if (!path) return undefined;
  try {
    return await $.fs.stat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function safeRead($, target) {
  try {
    const content = await $.fs.read(target);
    return typeof content === "string" ? content : undefined;
  } catch {
    return undefined;
  }
}

async function safeWrite($, target, content) {
  try {
    return (await $.fs.write(target, content)) !== false;
  } catch {
    return false;
  }
}

async function safeEnvLearnMode($) {
  try {
    return await $.env.get("HOOK_GUIDANCE_LEARN");
  } catch {
    return undefined;
  }
}

async function safeStoreGet($, key) {
  try {
    return await $.store.get(key);
  } catch {
    return undefined;
  }
}

async function safeStoreSet($, key, value) {
  try {
    return (await $.store.set(key, value)) !== false;
  } catch {
    return false;
  }
}

async function readJsonFileIfSmall($, relPath, cwd, maxBytes = 65536) {
  if (!cwd) return undefined;
  const target = resolvePath(relPath, cwd, isWinPath(cwd));
  if (!target) return undefined;
  const stat = await safeStat($, target);
  if (stat?.kind !== "file" || (maxBytes > 0 && typeof stat.size === "number" && stat.size > maxBytes)) return undefined;
  const raw = await safeRead($, target);
  if (typeof raw !== "string" || !raw.trim() || (maxBytes > 0 && utf8ByteLength(raw) > maxBytes)) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

function containsWalHead(entries, { cursor, headHash }) {
  if (!cursor) return true;
  const first = entries[0];
  if (!first) return false;
  return cursor === first.seq - 1 ? first.checkpoint === headHash
    : entries[cursor - first.seq]?.entryHash === headHash;
}

function verifyWalSnapshot(fileRaw, mirrorRead) {
  if (!mirrorRead.ok) return { ok: false, error: "wal_mirror_unavailable", entries: [] };
  const mirrorRaw = mirrorRead.value;
  const verified = parseAndVerifyWal(fileRaw ?? mirrorRaw);
  if (!verified.ok || fileRaw === undefined || fileRaw === mirrorRaw) return verified;

  // File writes precede mirror writes. A newer file must extend the mirrored chain.
  const mirror = parseAndVerifyWal(mirrorRaw);
  if (!mirror.ok) return mirror;
  const mismatch = { ok: false, error: "wal_mirror_mismatch", entries: [] };
  if (!containsWalHead(verified.entries, mirror) || verified.entries[0]?.seq < mirror.entries[0]?.seq) return mismatch;
  if (verified.entries[0]?.seq > mirror.entries[0]?.seq) {
    // A checkpoint must not discard evidence that still fits in the window.
    const newer = verified.entries.filter(e => e.seq > mirror.cursor);
    if (!newer.length || boundedWal(mirror.entries.concat(newer)).length > verified.entries.length) return mismatch;
  }
  return { ...verified, mirrorCursor: mirror.cursor };
}

function selectSessionPromotions(walIndex, config, legacyPromoted) {
  // Even an invalidated WAL rule supersedes legacy promotion for that tool.
  // An evicted gate change must never resurrect a superseded legacy rule.
  const fallback = walIndex.compacted ? {} : { ...legacyPromoted };
  for (const rule of walIndex.rules.values()) delete fallback[rule.tool];
  return { ...fallback, ...selectPromotedFromWalIndex(walIndex, config) };
}

async function loadLearningSnapshot($) {
  const envMode = await safeEnvLearnMode($);
  const cwd = await safeCwd($);
  const win = isWinPath(cwd);
  const walPath = cwd ? resolvePath(WAL_FILE_REL, cwd, win) : "";
  // The old unscoped mirror has no trustworthy workspace identity.
  const walKey = WAL_STORE_PREFIX + (walPath ? sha256Hex(canonKey(walPath, win)) : "store-only");
  const [cardStats, parsedFile, parsedFailures, walStat] = await Promise.all([
    Promise.all(CONTEXT_GATE_TOOLS.map(async (t) => {
      const p = cwd ? resolvePath(`${GATE_CARDS_DIR_REL}/${t.toLowerCase()}.md`, cwd, win) : "";
      const st = p && await safeStat($, p);
      if (st?.kind !== "file" || !Number.isSafeInteger(st.size) || st.size < 0 || st.size > MAX_GATE_CARD_BYTES) return;
      const raw = await safeRead($, p);
      if (raw && raw.length <= MAX_GATE_CARD_BYTES && utf8ByteLength(raw) <= MAX_GATE_CARD_BYTES) return raw;
    })),
    readJsonFileIfSmall($, LEARN_CONFIG_REL, cwd, 0),
    readJsonFileIfSmall($, FAILURE_CONFIG_REL, cwd, 65536),
    statWal($, walPath),
  ]);
  const walFileRaw = walStat?.kind === "file" ? await safeRead($, walPath) : undefined;
  const contextCardPointers = CONTEXT_GATE_TOOLS.flatMap((t, i) => extractGateCardPointers(t, cardStats[i]));
  const config = normalizeLearningConfig(parsedFile, envMode);
  const failureEntries = Object.freeze(normalizeFailureCatalog(parsedFailures));
  const verified = walStat && (walStat.kind !== "file" || typeof walFileRaw !== "string")
    ? { ok: false } : verifyWalSnapshot(walFileRaw, await safeStoreRead($, walKey));
  const walIndex = verified.ok ? projectWal(verified.entries) : createWalIndex();
  let legacyPromoted = {};
  let promotedByTool = {};
  if (config.mode === "auto" && verified.ok) {
    legacyPromoted = selectPromotedRules(await safeStoreGet($, LEARN_STORE_KEY), config);
    promotedByTool = selectSessionPromotions(walIndex, config, legacyPromoted);
  }
  return { mode: config.mode, config, promotedByTool, legacyPromoted, failureEntries, walIndex, walCorrupt: !verified.ok, walPath, walKey, contextCardPointers };
}

async function safeStoreRead($, key) {
  try { return { ok: true, value: await $.store.get(key) }; } catch { return { ok: false, value: undefined }; }
}

// Registrations in this runtime can target the same WAL.
let walWrites = Promise.resolve();

function appendWalAndProject($, snap, payloads) {
  if (!snap || snap.walCorrupt || snap.mode === "off" || !payloads.length) return;
  const write = walWrites.then(() => withWalWriter($, snap, payloads));
  walWrites = write.catch(() => {});
  return write;
}

// Neither write supports conditional replacement. Publish a non-expiring claim
// before listing peers. A crashed owner needs manual cleanup once confirmed dead.
const WAL_WRITER_ACTIVE = 0;
const WAL_CLEANUP_LEASE_MS = 60_000;

async function releaseWalClaim($, key) {
  try { await $.store.delete(key); } catch { /* An expired claim cannot block later writers. */ }
}

// Bound contention work in a tool hook. Ordering decides who yields, never
// who may write: even the lowest key must wait for an existing owner to leave.
async function waitForWalTurn($, prefix, claim) {
  let held = true;
  for (let attempt = 0; attempt < 16; attempt++) {
    const keys = await $.store.keys();
    if (!Array.isArray(keys) || (held && !keys.includes(claim))) return false;
    let busy = false;
    for (const key of keys) {
      if (key === claim || !key.startsWith(prefix)) continue;
      const peer = await safeStoreGet($, key);
      if (Number.isSafeInteger(peer) && peer > 0 && peer <= Date.now()) {
        await releaseWalClaim($, key);
        continue;
      }
      // A peer may vanish between keys and get. Re-list before proceeding.
      busy = true;
      if (held && key < claim) {
        await releaseWalClaim($, claim);
        held = false;
      }
    }
    if (busy) continue;
    if (held) return true;
    held = await safeStoreSet($, claim, WAL_WRITER_ACTIVE);
    if (!held) return false;
  }
  return false;
}

export async function withWalWriter($, snap, payloads) {
  if (snap.walStale) return;
  const prefix = snap.walKey + "-writer-";
  const claim = prefix + createSessionToken();
  if (!await safeStoreSet($, claim, WAL_WRITER_ACTIVE)) return;
  try {
    if (!await waitForWalTurn($, prefix, claim)) return;
    const ownsClaim = async () => (await safeStoreGet($, claim)) === WAL_WRITER_ACTIVE;
    return await commitWalAppend($, snap, payloads, ownsClaim);
  } finally {
    // Only a retired writer can be reaped if deletion fails.
    await safeStoreSet($, claim, Date.now() + WAL_CLEANUP_LEASE_MS);
    await releaseWalClaim($, claim);
  }
}

function boundedWal(entries) {
  let start = entries.length;
  const escapedBytes = text => utf8ByteLength(JSON.stringify(text)) - 2;
  let bytes = 2; // One pair of quotes encloses the entire stored string.
  while (start && entries.length - start < MAX_WAL_ENTRIES) {
    const entry = entries[start - 1];
    bytes += escapedBytes(JSON.stringify(entry) + "\n");
    const checkpointBytes = escapedBytes(`,"checkpoint":"${entry.prevHash}"`);
    const extra = start > 1 && !entry.checkpoint ? checkpointBytes : 0;
    if (bytes + extra > MAX_WAL_BYTES) break;
    // When joining a mirror to a newer suffix, its checkpoint becomes interior.
    if (entry.checkpoint) bytes -= checkpointBytes;
    start--;
  }
  const retained = entries.slice(start);
  if (start && retained.length) retained[0] = { ...retained[0], checkpoint: retained[0].prevHash };
  return retained;
}

async function commitWalAppend($, snap, payloads, ownsClaim) {
  // Only a verified extension of this session history may advance the cursor.
  const stat = await statWal($, snap.walPath);
  if (stat && stat.kind !== "file") return;
  const raw = stat ? await $.fs.read(snap.walPath) : undefined;
  if (stat && typeof raw !== "string") return;
  const current = verifyWalSnapshot(raw, await safeStoreRead($, snap.walKey));
  if (!current.ok) return;
  // A session that started at genesis must also pause after a history gap.
  // An empty mirror on initial load is still valid and checked separately.
  if (current.entries[0]?.seq > snap.walIndex.cursor + 1) {
    snap.walStale = true;
    snap.mode = "off";
    snap.promotedByTool = {};
    return;
  }
  if (!containsWalHead(current.entries, snap.walIndex)) return;
  if (!Number.isSafeInteger(current.cursor + payloads.length)) return;
  let { headHash, cursor } = current;
  const entries = payloads.map((payload) => {
    const entry = createWalEntry(headHash, ++cursor, payload);
    headHash = entry.entryHash;
    return entry;
  });
  const retained = boundedWal(current.entries.concat(entries));
  if (retained.length < entries.length) return; // Never drop part of this append.
  const serialized = retained.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  // If previous mirror writes failed for an entire window, repair the mirror
  // before dropping its last verifiable hash. Leave the file intact on failure.
  if (current.mirrorCursor && current.mirrorCursor < retained[0].seq - 1) {
    if (!await ownsClaim() || !await safeStoreSet($, snap.walKey, raw)) return;
  }
  // Once a file exists it wins on reload. Never advance its mirror past a failed write.
  if (snap.walPath && !await ownsClaim()) return;
  const wroteFile = snap.walPath && await safeWrite($, snap.walPath, serialized);
  if (!wroteFile && stat) return;
  if (!await ownsClaim()) return;
  const wroteStore = await safeStoreSet($, snap.walKey, serialized);
  if (!wroteFile && !wroteStore) return;
  snap.walIndex = projectWal(retained);
  if (snap.mode === "auto") {
    snap.promotedByTool = selectSessionPromotions(snap.walIndex, snap.config, snap.legacyPromoted);
  }
  return true;
}

async function persistFailureCandidate($, obs, sessionId, config) {
  const read = await safeStoreRead($, FAILURE_CANDIDATES_KEY);
  if (!read.ok) return;
  const nextStore = recordFailureCandidateInStore(read.value, { ...obs, sessionId, nowMs: Date.now() }, config);
  if (nextStore) await safeStoreSet($, FAILURE_CANDIDATES_KEY, nextStore);
}

function ensureSnapshot($, state, force = false) {
  if (!force && state.activeSnapshot) return Promise.resolve(state.activeSnapshot);
  if (!force && state.snapshotPromise) return state.snapshotPromise;
  const pending = loadLearningSnapshot($).then(
    (snap) => {
      state.activeSnapshot = snap;
      if (state.snapshotPromise === pending) state.snapshotPromise = null;
      return snap;
    },
    () => {
      const fallback = {
        mode: "off",
        config: { ...DEFAULT_LEARNING_CONFIG, mode: "off" },
        promotedByTool: {},
        failureEntries: DEFAULT_NORMALIZED_FAILURES,
        walIndex: createWalIndex(),
        walCorrupt: true, // An uninitialized WAL must never seed a new chain.
        walPath: "",
        contextCardPointers: [],
      };
      state.activeSnapshot = fallback;
      if (state.snapshotPromise === pending) state.snapshotPromise = null;
      return fallback;
    },
  );
  state.snapshotPromise = pending;
  return pending;
}

// Keep argument fingerprints in the live snapshot only. Replayed denials have
// no operation evidence, so a later success cannot resolve them by tool alone.
function operationFingerprints(event, success = false) {
  const fingerprint = (value) => sha256Hex(JSON.stringify([event.agentId ?? "", value]));
  if (COMMAND_TOOLS.has(event?.tool)) {
    const command = event.args?.command ?? event.command;
    if (typeof command !== "string" || !command.trim()) return [];
    const exact = command.trim();
    // Accept a simple prerequisite followed by the exact retry. Do not match
    // arbitrary substrings, quoted text, or short-circuited alternatives.
    const retry = success ? exact.replace(/^[\w./: -]+&&[ \t]*/, "") : exact;
    return retry && retry !== exact ? [fingerprint(exact), fingerprint(retry)] : [fingerprint(exact)];
  }
  if (!isPlainObj(event?.args) || !Object.keys(event.args).length) return [];
  return [fingerprint(event.args)];
}

/** Register native Claude Code Mods handlers (`tool.describe`, `prompt.context`, `session.start`, `agent.spawn`, `tool.call`). */
export function register(on) {
  const scopes = new Map();
  let sessionToken = createSessionToken();
  const eventSessionId = (event) =>
    (typeof event?.sessionId === "string" && event.sessionId) ||
    (typeof event?.session_id === "string" && event.session_id) || sessionToken;
  const learnState = { activeSnapshot: null, snapshotPromise: null };
  let storeChain = Promise.resolve();

  const scopeFor = (agentId) => {
    const key = typeof agentId === "string" && agentId ? "agent:" + agentId : "main";
    let entry = scopes.get(key);
    if (!entry) {
      entry = { reads: new Set(), cued: new Set() };
      scopes.set(key, entry);
    }
    return entry;
  };

  for (const tool of LEARNABLE_TOOLS) {
    const defer = DEFERRED_TOOL_SET.has(tool);
    const staticHint = DEFERRED_HINTS[tool] ?? EAGER_HINTS[tool] ?? "";
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core") return base;
      if (typeof base?.description !== "string") return base;

      let description = base.description;
      if (staticHint && !description.includes(staticHint)) {
        description = `${description}\n\n${staticHint}`;
      }

      const snap = await ensureSnapshot($, learnState);
      if (!description.includes(KNOWN_SHAPES_PREFIX)) {
        const shapeHint = formatFailureDescribeHint(snap.failureEntries, tool);
        if (shapeHint && !description.includes(shapeHint)) {
          description = `${description}\n\n${shapeHint}`;
        }
      }
      if (snap.mode === "auto" && !description.includes(LEARNED_PREFIX)) {
        const learnedHint = formatLearnedRulesHint(snap.promotedByTool[tool], snap.config.maxBytesPerTool);
        if (learnedHint) {
          description = `${description}\n\n${learnedHint}`;
        }
      }
      let ptrHint = "";
      if (snap.mode === "auto" && !snap.walCorrupt) {
        const sid = eventSessionId(event);
        const ptrs = rankCoupledPointers(snap.walIndex, tool, { sessionId: sid, ttlDays: snap.config.ttlDays }).filter((p) => !p.demoted).map((p) => p.pointer);
        ptrHint = formatCoupledPointersHint(ptrs, MAX_PTR_BYTES);
      }
      const paragraph = ptrHint ? `\n\n${ptrHint}` : "";
      description = DESCRIPTION_PTR_HINT.test(description)
        ? description.replace(DESCRIPTION_PTR_HINT, paragraph)
        : description + paragraph;

      if (defer) return { ...base, description, isDeferred: true };
      return description === base.description ? base : { ...base, description };
    });
  }

  on("prompt.context", async ($, event, next) => {
    const base = withSessionNotice(await next(event), learnState.activeSnapshot);
    if (!Array.isArray(base?.blocks)) return base;
    // The host can return our previous context. Rebuild its pointer block even when none qualify.
    const pointerName = "coupled-gate-pointers";
    let blocks = base.blocks.filter((block) => block.name !== pointerName);
    if (blocks.length === base.blocks.length) blocks = base.blocks;
    const hasEvidence = blocks.some(b => b.name === EVIDENCE_INVARIANT.name && b.text === EVIDENCE_INVARIANT.text);
    if (!hasEvidence) blocks = [...blocks, EVIDENCE_INVARIANT];
    const snap = await ensureSnapshot($, learnState);
    if (snap && snap.mode !== "off" && !snap.walCorrupt) {
      const sid = eventSessionId(event);
      const walPtrs = CONTEXT_GATE_TOOLS.flatMap((t) => rankCoupledPointers(snap.walIndex, t, { sessionId: sid, ttlDays: snap.config.ttlDays }).filter((p) => !p.demoted).map((p) => p.pointer));
      const allPtrs = [...new Set([...walPtrs, ...(snap.contextCardPointers ?? [])])];
      const text = formatCoupledPointersHint(allPtrs, 512);
      if (text) blocks = [...blocks, { name: pointerName, text }];
    }
    return blocks === base.blocks ? base : { ...base, blocks };
  });

  on("session.start", async ($, event, next) => {
    scopes.clear();
    sessionToken =
      (typeof event?.sessionId === "string" && event.sessionId) ||
      (typeof event?.session_id === "string" && event.session_id) ||
      createSessionToken();
    learnState.activeSnapshot = null;
    learnState.snapshotPromise = null;
    await ensureSnapshot($, learnState, true);
    return next(event);
  });

  on("agent.spawn", async ($, event, next) => {
    const started = await next(event);
    if (typeof started?.agentId === "string" && started.agentId) scopes.delete("agent:" + started.agentId);
    return started;
  });

  on("tool.call", { tool: [...LEARNABLE_TOOLS] }, async ($, event, next) => {
    let answered = await next(event);
    if (!answered) return answered;

    const sid = eventSessionId(event);
    const obs = extractFailureObservation(event, answered);
    if (answered.deny !== undefined || answered.isError || obs) {
      let snap = null;
      let denialRule = "";
      if (answered.deny !== undefined || answered.isError) {
        denialRule = extractDenialRule(answered);
        if (denialRule) {
          snap = await ensureSnapshot($, learnState);
          if (snap.mode !== "off" && !snap.walCorrupt) {
            const stem = canonicalizeDenialStem(event?.tool, denialRule);
            if (stem) {
              storeChain = storeChain.then(async () => {
                const pending = snap.walIndex.activeBySessionTool.get(`${sid}::${event.tool}`);
                const kind = pending?.has(stem) ? "redenied" : "deny";
                const saved = await appendWalAndProject($, snap, [{ ts: Date.now(), kind, sessionId: sid, tool: event.tool, stem, rule: denialRule }]);
                if (!saved) return;
                snap.pendingOperations ??= new Map();
                snap.pendingOperations.set(JSON.stringify([sid, event.tool, stem]), operationFingerprints(event)[0]);
              }).catch(() => {});
              await storeChain;
              const cutoff = Date.now() - snap.config.ttlDays * MS_PER_DAY;
              const bundleRecs = snap.mode === "off" ? [] : getCoupledBundle(snap.walIndex, stem, cutoff);
              if (bundleRecs.length >= 2 && !isSuppressedInSession(snap.walIndex, sid, bundleRecs.map((r) => r.stem))) {
                const ptr = formatCoupledPointer(event?.tool, bundleRecs);
                const field = typeof answered.result === "string" ? "result" : typeof answered.text === "string" ? "text" : typeof answered.deny === "string" ? "deny" : "";
                if (field && !answered[field].includes(ptr.pointer)) {
                  answered = { ...answered, [field]: appendDenialRules(answered[field], ptr, snap, stem, denialRule) };
                }
              }
            }
          }
        }
      }
      if (obs) {
        snap = snap ?? (await ensureSnapshot($, learnState));
        const allMatches = matchFailureGuidance(snap.failureEntries, obs);
        if (allMatches.length) {
          const field = typeof answered.result === "string" ? "result" : typeof answered.text === "string" ? "text" : "";
          if (field) {
            const current = answered[field];
            const fresh = allMatches.filter((e) => !current.includes(`Failure guidance [${e.id}]:`));
            if (fresh.length) {
              const block = formatFailureGuidanceBlock(fresh, obs);
              return { ...answered, [field]: current ? `${current}\n\n${block}` : block };
            }
          }
        } else if (!denialRule && snap.mode !== "off" && extractFailureCandidate(obs)) {
          storeChain = storeChain.then(() => persistFailureCandidate($, obs, sid, snap.config)).catch(() => {});
          await storeChain;
        }
      }
      return answered;
    }

    const activeSnap = learnState.activeSnapshot;
    if (activeSnap && !activeSnap.walCorrupt && activeSnap.mode !== "off") {
      storeChain = storeChain.then(async () => {
        const pending = activeSnap.walIndex.activeBySessionTool.get(`${sid}::${event.tool}`);
        if (!pending?.size || !activeSnap.pendingOperations?.size) return;
        const fingerprints = operationFingerprints(event, true);
        const key = (stem) => JSON.stringify([sid, event.tool, stem]);
        const matched = [...pending].filter((stem) => fingerprints.includes(activeSnap.pendingOperations.get(key(stem))));
        if (!matched.length) return;
        const saved = await appendWalAndProject($, activeSnap, matched.map((stem) => ({ ts: Date.now(), kind: "rerouted_ok", sessionId: sid, tool: event.tool, stem, rule: "" })));
        if (saved) for (const stem of matched) activeSnap.pendingOperations.delete(key(stem));
      }).catch(() => {});
      await storeChain;
    }

    if (!CUE_TOOLS.has(event?.tool)) return answered;

    try {
      const cwd = await safeCwd($);
      const win = isWinPath(cwd) || isWinPath(String(event?.args?.file_path ?? event?.args?.path ?? ""));
      const scope = scopeFor(event?.agentId);
      if (event?.tool === "Read") {
        const key = canonKey(resolvePath(event?.args?.file_path, cwd, win), win);
        if (key) scope.reads.add(key);
        return answered;
      }
      if (typeof answered.result !== "string") return answered;
      const candidates =
        event?.tool === "Grep"
          ? extractGrepCandidates(event?.args, answered.result, cwd, win)
          : extractShellCandidates(event?.args?.command, cwd, win);
      const unread = [];
      for (const candidate of candidates) {
        const key = canonKey(candidate, win);
        if (!key || scope.reads.has(key) || scope.cued.has(key)) continue;
        const stat = await safeStat($, candidate);
        if (stat?.kind === "file") {
          scope.cued.add(key);
          unread.push(candidate);
          if (unread.length >= MAX_CUE_PATHS) break;
        }
      }
      if (!unread.length) return answered;
      const cue = `This existing target has no Read in this conversation (${unread.join(", ")}). Call Read on it before drafting Edit or Write.`;
      return { ...answered, result: answered.result + (answered.result ? "\n\n" : "") + cue };
    } catch {
      return answered;
    }
  });
}
