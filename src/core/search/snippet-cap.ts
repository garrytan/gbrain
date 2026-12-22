/**
 * #3800: subagent token economy — cap the `chunk_text` payload of search
 * results at the OP layer (search + query), so an LLM tool loop reading
 * 20 results doesn't pay for 20 full chunks (~400 tokens each) when a
 * ~300-char snippet answers "is this the right page?". The full text is one
 * `get_page` away, and the marker tells the agent exactly that.
 *
 * Resolution (op layer): explicit `snippet_chars` param wins; else, when the
 * caller is a subagent tool loop (`ctx.viaSubagent`), the
 * `agent.search_snippet_chars` config applies (default 300; 0 = full text);
 * every other caller gets full text — this changes nothing for humans, MCP
 * clients, or internal consumers.
 *
 * Truncation is chunk_text-only and NON-mutating: results may be shared with
 * a pending semantic-cache write (hybridSearchCached stores fire-and-forget),
 * so capped copies are new objects — a truncated snippet must never be what
 * gets cached.
 */

import { atomicRedactionSplit } from './output-redaction.ts';
import { safeSplitIndex } from '../text-safe.ts';

/** Default snippet budget (chars) for subagent callers when config is unset. */
export const DEFAULT_AGENT_SNIPPET_CHARS = 300;

/**
 * #7164: the most chunk text one search/query row returns when the caller set
 * no snippet cap. The chunker stores at most a few thousand characters per
 * chunk; a chunk written before that cap can hold tens of thousands, which a
 * caller asking for ten rows never budgeted for. The marker names the window read
 * that returns the rest; `snippet_chars: 0` returns full text.
 */
export const RESULT_CHUNK_CHARS = 8000;

/** The cap for one call: an explicit `snippet_chars` (0 = full text) wins, then the resolved snippet cap, then RESULT_CHUNK_CHARS. */
export function resultChunkCap(snippetChars: unknown, snippetCap: number): number {
  if (typeof snippetChars === 'number' && Number.isFinite(snippetChars)) return snippetCap;
  return snippetCap > 0 ? snippetCap : RESULT_CHUNK_CHARS;
}

export function buildSnippetMarker(slug: string | undefined, droppedChars: number, followUp?: { op: string; args: Record<string, string> }, chunkId?: number): string {
  // Large pages: a hit past the first chunk points at its own window (get_page around_chunk_id), not at the whole page.
  if (!followUp && slug && Number.isSafeInteger(chunkId) && (chunkId as number) > 0) {
    return `… [truncated ${droppedChars} chars — get_page ${slug} around_chunk_id=${chunkId}]`;
  }
  const target = followUp ? `${followUp.op} ${JSON.stringify(followUp.args)}` : slug && slug.length > 0 ? `get_page ${slug}` : 'get_page <slug>';
  return `… [truncated ${droppedChars} chars — ${target} for full text]`;
}

/**
 * Cap each result's `chunk_text` at `chars` characters, appending a marker
 * naming the recovery move. `chars <= 0` (or non-finite) means "no cap".
 * Returns the ORIGINAL array (same object identities) when nothing needed
 * truncation, so untouched paths stay allocation-free.
 */
const DATE_BRACKET_RE = /^(\[observed [^\]\n]*\])([^\n]*)\n/;

export interface CappedDeliveredText {
  text: string;
  keep: number;
  keptPrefix: string;
  fullHeadLen: number;
  keptHeadLen: number;
  markerOmitted: boolean;
}

export function capDeliveredRowText(
  chunkText: string,
  cap: number,
  hasDateHeader: boolean,
  slug: string | undefined,
  followUp: { op: string; args: Record<string, string> } | undefined,
  autoPack?: { countTokens: (s: string) => number; sliceToTokens: (s: string, max: number) => string },
): CappedDeliveredText | null {
  const hdr = hasDateHeader ? DATE_BRACKET_RE.exec(chunkText) : null;
  const fullHead = hdr ? hdr[0] : '';
  const bareHead = hdr ? `${hdr[1]!}\n` : '';
  let keptHead = hdr ? (fullHead.length <= Math.max(cap, 64) ? fullHead : bareHead) : '';
  const fullBody = hdr ? chunkText.slice(fullHead.length) : chunkText;
  if (fullBody.length <= cap && keptHead === fullHead) return null;
  let keepBody = fullBody.length <= cap ? fullBody.length : safeSplitIndex(fullBody, atomicRedactionSplit(fullBody, cap, { keepLeading: true }));
  if (keepBody >= fullBody.length && keptHead === fullHead) return null;
  let keep = fullHead.length + keepBody;
  let keptPrefix = keptHead + fullBody.slice(0, keepBody);
  const droppedBody = fullBody.length - keepBody;
  let text = droppedBody > 0 ? keptPrefix + buildSnippetMarker(slug, droppedBody, followUp) : keptPrefix;
  let markerOmitted = false;
  if (autoPack) {
    const allowed = autoPack.countTokens(chunkText);
    if (autoPack.countTokens(text) > allowed) {
      const markerTok = autoPack.countTokens(buildSnippetMarker(slug, chunkText.length, followUp));
      if (hdr) {
        let useHead = keptHead;
        let headTok = autoPack.countTokens(useHead);
        if (headTok > allowed && useHead !== bareHead) { useHead = bareHead; headTok = autoPack.countTokens(useHead); }
        const bodySrc = fullBody.slice(0, keepBody);
        const remWithMarker = allowed - headTok - markerTok;
        const remNoMarker = allowed - headTok;
        if (remWithMarker >= 1) {
          const trimmed = autoPack.sliceToTokens(bodySrc, remWithMarker);
          keepBody = trimmed.length; keep = fullHead.length + keepBody; keptHead = useHead; keptPrefix = useHead + trimmed;
          text = keptPrefix + buildSnippetMarker(slug, Math.max(1, fullBody.length - keepBody), followUp);
        } else if (remNoMarker >= 0) {
          const trimmed = remNoMarker > 0 ? autoPack.sliceToTokens(bodySrc, remNoMarker) : '';
          keepBody = trimmed.length; keep = fullHead.length + keepBody; keptHead = useHead; keptPrefix = useHead + trimmed;
          text = keptPrefix; markerOmitted = true;
        } else {
          keepBody = 0; keep = fullHead.length; keptHead = bareHead; keptPrefix = bareHead; text = bareHead; markerOmitted = true;
        }
      } else {
        const withMarker = allowed - markerTok >= 1;
        const body = autoPack.sliceToTokens(chunkText.slice(0, keep), withMarker ? allowed - markerTok : allowed);
        keep = body.length; keptPrefix = body;
        text = withMarker ? body + buildSnippetMarker(slug, Math.max(1, chunkText.length - keep), followUp) : body;
        if (!withMarker) markerOmitted = true;
      }
    }
  }
  return { text, keep, keptPrefix, fullHeadLen: fullHead.length, keptHeadLen: keptHead.length, markerOmitted };
}

export function applySnippetCap<T extends { chunk_text?: unknown; slug?: unknown; chunk_id?: unknown; chunk_index?: unknown; follow_up?: { op: string; args: Record<string, string> } }>(
  results: T[],
  chars: number,
  hasDateHeader = false,
): T[] {
  if (!Number.isFinite(chars) || chars <= 0) return results;
  let anyTruncated = false;
  const out = results.map((r) => {
    const text = r.chunk_text;
    if (typeof text !== 'string') return r;
    const headMatch = hasDateHeader ? DATE_BRACKET_RE.exec(text) : null;
    if (headMatch) {
      const fullHead = headMatch[0];
      const keptHead = fullHead.length <= Math.max(chars, 64) ? fullHead : `${headMatch[1]!}\n`;
      const body = text.slice(fullHead.length);
      if (body.length <= chars) {
        if (keptHead === fullHead) return r;
        anyTruncated = true;
        return { ...r, chunk_text: keptHead + body };
      }
      const keepBody = safeSplitIndex(body, atomicRedactionSplit(body, chars, { keepLeading: true }));
      if (keepBody >= body.length) {
        if (keptHead === fullHead) return r;
        anyTruncated = true;
        return { ...r, chunk_text: keptHead + body };
      }
      anyTruncated = true;
      const slug = typeof r.slug === 'string' ? r.slug : undefined;
      return {
        ...r,
        chunk_text: keptHead + body.slice(0, keepBody) + buildSnippetMarker(slug, Math.max(1, body.length - keepBody), r.follow_up,
          typeof r.chunk_index === 'number' && r.chunk_index > 0 && typeof r.chunk_id === 'number' ? r.chunk_id : undefined),
      };
    }
    if (text.length <= chars) return r;
    const keep = safeSplitIndex(text, atomicRedactionSplit(text, chars, { keepLeading: true }));
    if (keep >= text.length) return r;
    anyTruncated = true;
    const slug = typeof r.slug === 'string' ? r.slug : undefined;
    return {
      ...r,
      chunk_text: text.slice(0, keep) + buildSnippetMarker(slug, Math.max(1, text.length - keep), r.follow_up,
        typeof r.chunk_index === 'number' && r.chunk_index > 0 && typeof r.chunk_id === 'number' ? r.chunk_id : undefined),
    };
  });
  return anyTruncated ? out : results;
}
