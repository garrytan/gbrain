/**
 * Final MCP egress redaction for retrieval-redacted operations.
 *
 * Runs at the end of dispatch assembly (after inline budgeting, keyword cursor
 * rebinding, room marking, notice admission, and meta hooks) so no later code
 * can write unredacted stored text into `next`, `cursor`, notices, or `_meta`.
 */

import type { Notice } from '../core/agent-output.ts';
import {
  isRetrievalRedactedPolicy,
  preserveGuestStamps,
  redactLowercasedAliasText,
  redactLowercasedAliasValue,
  redactRetrievalOutput,
  redactionAltersAliasValue,
} from '../core/search/output-redaction.ts';

export { isRetrievalRedactedPolicy };

function cursorCarriesRedactedData(cursor: unknown, depth = 0): boolean {
  if (depth > 3 || typeof cursor !== 'string' || cursor.length === 0) return false;
  if (redactionAltersAliasValue(cursor)) return true;
  const payload = cursor.startsWith('d1.') ? cursor.slice(3) : cursor;
  let decoded: string;
  try {
    decoded = Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  if (!decoded) return false;
  if (redactionAltersAliasValue(decoded)) return true;
  try {
    const parsed = JSON.parse(decoded) as Record<string, unknown> | null;
    if (redactionAltersAliasValue(parsed)) return true;
    if (parsed && typeof parsed === 'object' && typeof parsed.c === 'string' && cursorCarriesRedactedData(parsed.c, depth + 1)) {
      return true;
    }
  } catch {
    // Non-JSON cursor already checked as UTF-8 above.
  }
  return false;
}

function sanitizeRetrievalAliasesAndNext(
  body: unknown,
  meta: Record<string, unknown>,
  shown: Notice[],
): { body: unknown; meta: Record<string, unknown>; shown: Notice[] } {
  let safeBody = body;
  if (Array.isArray(body) && body.some(r => r && typeof r === 'object' && typeof (r as { matched_alias?: unknown }).matched_alias === 'string')) {
    safeBody = body.map(r => {
      if (!r || typeof r !== 'object') return r;
      const rec = r as Record<string, unknown>;
      if (typeof rec.matched_alias !== 'string') return r;
      const cleaned = redactLowercasedAliasText(rec.matched_alias);
      if (cleaned === rec.matched_alias) return r;
      const copy = { ...rec, matched_alias: cleaned };
      preserveGuestStamps(rec, copy);
      return copy;
    });
  }
  let safeShown = shown.map(n => {
    if (n.code !== 'alias_fanout' || typeof n.why !== 'string') return n;
    const cleaned = redactLowercasedAliasText(n.why);
    return cleaned === n.why ? n : { ...n, why: cleaned };
  });
  const retrieval = meta.retrieval;
  if (!retrieval || typeof retrieval !== 'object' || Array.isArray(retrieval)) {
    return { body: safeBody, meta, shown: safeShown };
  }
  const r = retrieval as Record<string, unknown>;
  let nextRetrieval: Record<string, unknown> = r;
  if (Array.isArray(r.match_names)) {
    const cleanedNames = redactLowercasedAliasValue(r.match_names);
    if (JSON.stringify(cleanedNames) !== JSON.stringify(r.match_names)) {
      nextRetrieval = { ...nextRetrieval, match_names: cleanedNames };
    }
  }
  if (r.fanout && typeof r.fanout === 'object' && !Array.isArray(r.fanout)) {
    const fanoutObj = r.fanout as Record<string, unknown>;
    let nextFanout: Record<string, unknown> = fanoutObj;
    if (Array.isArray(fanoutObj.aliases_searched)) {
      let searchedChanged = false;
      const nextSearched = fanoutObj.aliases_searched.map(entry => {
        if (!entry || typeof entry !== 'object') return entry;
        const e = entry as Record<string, unknown>;
        if (typeof e.alias !== 'string') return entry;
        const cleaned = redactLowercasedAliasText(e.alias);
        if (cleaned === e.alias) return entry;
        searchedChanged = true;
        return { ...e, alias: cleaned };
      });
      if (searchedChanged) nextFanout = { ...nextFanout, aliases_searched: nextSearched };
    }
    if (Array.isArray(fanoutObj.aliases_skipped)) {
      let skippedChanged = false;
      const nextSkipped = fanoutObj.aliases_skipped.map(item => {
        if (typeof item !== 'string') return item;
        const cleaned = redactLowercasedAliasText(item);
        if (cleaned === item) return item;
        skippedChanged = true;
        return cleaned;
      });
      if (skippedChanged) nextFanout = { ...nextFanout, aliases_skipped: nextSkipped };
    }
    if (nextFanout !== fanoutObj) {
      nextRetrieval = { ...nextRetrieval, fanout: nextFanout };
    }
  }
  if (Array.isArray(r.alias_fanout)) {
    const cleanedFanout = redactLowercasedAliasValue(r.alias_fanout);
    if (JSON.stringify(cleanedFanout) !== JSON.stringify(r.alias_fanout)) {
      nextRetrieval = { ...nextRetrieval, alias_fanout: cleanedFanout };
    }
  }
  if ('next' in nextRetrieval && nextRetrieval.next !== undefined) {
    const nextObj = nextRetrieval.next as { cursor?: unknown } | null;
    const unsafe = redactionAltersAliasValue(nextRetrieval.next) || cursorCarriesRedactedData(nextObj?.cursor);
    if (unsafe) {
      nextRetrieval = { ...nextRetrieval, truncated: true };
      delete nextRetrieval.next;
      safeShown = safeShown.map(n => {
        if (n.code !== 'search_result_compacted' || typeof n.why !== 'string') return n;
        const rewritten = n.why.replace(
          /continue with the returned next\.cursor \(or (pass offset: \d+[^)]*)\)/,
          '$1',
        );
        return rewritten === n.why ? n : { ...n, why: rewritten };
      });
    }
  }
  const safeMeta = nextRetrieval === r ? meta : { ...meta, retrieval: nextRetrieval };
  return { body: safeBody, meta: safeMeta, shown: safeShown };
}

export interface RedactedEgressPayload {
  body: unknown;
  shown: Notice[];
  stamped: Notice[];
  meta: Record<string, unknown>;
  hook: Record<string, unknown> | undefined;
}

/**
 * Strip unsafe continuation cursors/next params and run one shared-echo
 * uncapped retrieval redaction pass over every caller-visible structure before
 * ToolResult assembly.
 */
export function prepareRedactedEgress(
  body: unknown,
  shown: Notice[],
  stamped: Notice[],
  meta: Record<string, unknown>,
  hook: Record<string, unknown> | undefined,
): RedactedEgressPayload {
  const { body: safeBody, meta: safeMeta, shown: safeShown } = sanitizeRetrievalAliasesAndNext(body, meta, shown);
  const redacted = redactRetrievalOutput([safeBody, safeShown, stamped, hook], safeMeta, { uncapped: true });
  return {
    body: redacted.results[0],
    shown: redacted.results[1] as Notice[],
    stamped: redacted.results[2] as Notice[],
    meta: redacted.meta,
    hook: redacted.results[3] as Record<string, unknown> | undefined,
  };
}

/**
 * Final sweep over synthesized extra text blocks (evidence blocks, search
 * count lines, rendered notices, tool tails) immediately before returning.
 */
export function sweepRedactedToolBlocks(built: { content: Array<{ type: 'text'; text: string }> }): void {
  if (built.content.length <= 1) return;
  const swept = redactRetrievalOutput(built.content.slice(1), {}, { uncapped: true }).results;
  for (let i = 1; i < built.content.length; i++) {
    built.content[i] = swept[i - 1]!;
  }
}
