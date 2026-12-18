// Portable zero-import Claude Code plugin module for @bndry.dev/trust-boundary.
// Zero dependencies, no network, no node:* imports (imports only relative ./bypass-core.js).

import {
  CAPABILITIES,
  TRUST_BOUNDARY_HINT,
  checkBypassFlags,
  formatDenial,
} from './bypass-core.js';

export { CAPABILITIES, TRUST_BOUNDARY_HINT, formatDenial };

const GUARDED_TOOLS = Object.freeze(['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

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
      if (SHELL_TOOLS.has(event?.tool) && typeof payload.command === 'string') {
        const hit = checkBypassFlags(payload.command, 0, event?.tool === 'PowerShell');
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
