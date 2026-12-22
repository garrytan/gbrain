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
  redactRetrievalOutput,
  redactionAltersValue,
} from '../core/search/output-redaction.ts';

export { isRetrievalRedactedPolicy };

function cursorCarriesRedactedData(cursor: unknown): boolean {
  if (typeof cursor !== 'string' || cursor.length === 0) return false;
  if (redactionAltersValue(cursor)) return true;
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  if (!decoded) return false;
  if (redactionAltersValue(decoded)) return true;
  try {
    const parsed = JSON.parse(decoded) as unknown;
    if (redactionAltersValue(parsed)) return true;
  } catch {
    // Non-JSON cursor already checked as UTF-8 above.
  }
  return false;
}

function sanitizeRetrievalNext(
  meta: Record<string, unknown>,
  shown: Notice[],
): { meta: Record<string, unknown>; shown: Notice[] } {
  const retrieval = meta.retrieval;
  if (!retrieval || typeof retrieval !== 'object' || Array.isArray(retrieval)) {
    return { meta, shown };
  }
  const r = retrieval as Record<string, unknown>;
  if (!('next' in r) || r.next === undefined) return { meta, shown };
  const nextObj = r.next as { cursor?: unknown } | null;
  const unsafe = redactionAltersValue(r.next) || cursorCarriesRedactedData(nextObj?.cursor);
  if (!unsafe) return { meta, shown };

  const safeRetrieval: Record<string, unknown> = { ...r, truncated: true };
  delete safeRetrieval.next;
  const safeShown = shown.map(n => {
    if (n.code !== 'search_result_compacted' || typeof n.why !== 'string') return n;
    const rewritten = n.why.replace(
      /continue with the returned next\.cursor \(or (pass offset: \d+[^)]*)\)/,
      '$1',
    );
    return rewritten === n.why ? n : { ...n, why: rewritten };
  });
  return { meta: { ...meta, retrieval: safeRetrieval }, shown: safeShown };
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
  const { meta: safeMeta, shown: safeShown } = sanitizeRetrievalNext(meta, shown);
  const redacted = redactRetrievalOutput([body, safeShown, stamped, hook], safeMeta, { uncapped: true });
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
