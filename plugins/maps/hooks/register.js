// Just-In-Time (JIT) codebase map discovery for Agent and Task tool schemas.
// Dynamically surfaces verified map paths and top ## headings on ToolSearch discovery with zero boot cost.

export const CAPABILITIES = Object.freeze(["maps", "map-pointers"]);

export const DEFAULT_MAP_CANDIDATES = Object.freeze([
  "CLAUDE.md",
  "AGENTS.md",
  "docs/PROJECTS.md",
  "docs/SYSTEM-MAP.md",
  "docs/MACHINERY-MAP.md",
  "docs/ARCHITECTURE.md",
  "docs/MAP.md",
  "MAP.md",
]);

const MAP_TOOLS = ["Agent", "Task"];
const MAPS_CONFIG_PATH = ".claude/maps.json";
const MAPS_PREFIX = "Maps (read headings, never whole maps):";
const FALLBACK_MAPS_HINT =
  `${MAPS_PREFIX} check conventional map paths in the workspace if present (CLAUDE.md ## Domain map, AGENTS.md, docs/ARCHITECTURE.md, docs/SYSTEM-MAP.md).`;

const MAX_CONFIG_MAPS = 12;
const MAX_STAT_CHECKS = 16;
const MAX_MAPS_SHOWN = 8;
const MAX_HEADINGS_PER_MAP = 5;
const MAX_HEADING_CHARS = 48;
const MAX_SCAN_LINES = 250;

function normalizeCwd(raw) {
  if (typeof raw !== "string") return "";
  let base = raw.trim().replace(/\\/g, "/");
  if (!base) return "";
  if (/^\/[A-Za-z](?:\/|$)/.test(base)) base = base[1].toUpperCase() + ":" + base.slice(2);
  if (base === "/" || /^[A-Za-z]:\/$/.test(base)) return base;
  return base.replace(/\/+$/, "");
}

function normalizeRelCandidate(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240 || trimmed.includes("\0") || trimmed.includes("://")) return "";
  const slashed = trimmed.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return "";
  const out = [];
  for (const part of slashed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return "";
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

function joinUnderCwd(cwd, rel) {
  return cwd.endsWith("/") ? `${cwd}${rel}` : `${cwd}/${rel}`;
}

function extractTopHeadings(text) {
  if (typeof text !== "string" || !text) return [];
  const headings = [];
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/, MAX_SCAN_LINES)) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = rawLine.match(/^##\s+(.+?)\s*$/);
    if (!match) continue;
    let heading = match[1].replace(/\s+#+\s*$/, "").replace(/\s+/g, " ").trim();
    if (!heading) continue;
    if (heading.length > MAX_HEADING_CHARS) heading = `${heading.slice(0, MAX_HEADING_CHARS - 3).trimEnd()}...`;
    if (!headings.includes(heading)) {
      headings.push(heading);
      if (headings.length >= MAX_HEADINGS_PER_MAP) break;
    }
  }
  return headings;
}

async function safeCwd($) {
  try {
    const cwd = await $.session.cwd();
    return normalizeCwd(cwd);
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

async function safeRead($, target) {
  try {
    const content = await $.fs.read(target);
    return typeof content === "string" ? content : undefined;
  } catch {
    return undefined;
  }
}

async function readConfiguredMaps($, cwd) {
  const configPath = joinUnderCwd(cwd, MAPS_CONFIG_PATH);
  const stat = await safeStat($, configPath);
  if (stat?.kind !== "file") return [];
  const raw = await safeRead($, configPath);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!Array.isArray(parsed?.maps)) return [];
    const out = [];
    for (const item of parsed.maps) {
      const rel = normalizeRelCandidate(item);
      if (rel && !out.includes(rel)) {
        out.push(rel);
        if (out.length >= MAX_CONFIG_MAPS) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Discover existing workspace map files and their top `## ` headings under `$.session.cwd()`. */
export async function discoverMaps($) {
  const cwd = await safeCwd($);
  if (!cwd) return [];

  const win = /^[A-Za-z]:\//.test(cwd);
  const configured = await readConfiguredMaps($, cwd);
  const candidates = [];
  const seen = new Set();

  for (const raw of [...configured, ...DEFAULT_MAP_CANDIDATES]) {
    const rel = normalizeRelCandidate(raw);
    if (!rel) continue;
    const key = win ? rel.toLowerCase() : rel;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(rel);
    if (candidates.length >= MAX_STAT_CHECKS) break;
  }

  const discovered = [];
  for (const rel of candidates) {
    if (discovered.length >= MAX_MAPS_SHOWN) break;
    const fullPath = joinUnderCwd(cwd, rel);
    const stat = await safeStat($, fullPath);
    if (stat?.kind !== "file") continue;
    const content = await safeRead($, fullPath);
    const headings = extractTopHeadings(content);
    discovered.push({ path: rel, fullPath, headings });
  }
  return discovered;
}

/** Format discovered maps into a single concise schema hint, or emit a crisp fallback when none exist. */
export function formatMapsHint(maps) {
  if (!Array.isArray(maps) || maps.length === 0) return FALLBACK_MAPS_HINT;
  const parts = [];
  for (const item of maps.slice(0, MAX_MAPS_SHOWN)) {
    const mapPath = typeof item === "string" ? item : item?.path;
    if (typeof mapPath !== "string" || !mapPath.trim()) continue;
    const headings = Array.isArray(item?.headings)
      ? item.headings.filter((h) => typeof h === "string" && h.trim()).slice(0, MAX_HEADINGS_PER_MAP)
      : [];
    parts.push(headings.length ? `${mapPath} (${headings.map((h) => `## ${h}`).join(", ")})` : mapPath);
  }
  return parts.length ? `${MAPS_PREFIX} ${parts.join("; ")}.` : FALLBACK_MAPS_HINT;
}

/** Register deferred `tool.describe` map-pointer hooks on `Agent` and `Task`. */
export function register(on) {
  for (const tool of MAP_TOOLS) {
    on("tool.describe", { tool }, async ($, event, next) => {
      const base = await next(event);
      if (event?.provider?.plugin !== "engine" || event?.provider?.tier !== "core") return base;
      if (typeof base?.description !== "string") return base;
      if (base.description.includes(MAPS_PREFIX)) {
        return base.isDeferred === true ? base : { ...base, isDeferred: true };
      }

      let hint = FALLBACK_MAPS_HINT;
      try {
        const maps = await discoverMaps($);
        hint = formatMapsHint(maps);
      } catch {
        hint = FALLBACK_MAPS_HINT;
      }

      if (base.description.includes(hint)) {
        return base.isDeferred === true ? base : { ...base, isDeferred: true };
      }
      const description = `${base.description}\n\n${hint}`;
      return { ...base, description, isDeferred: true };
    });
  }
}
