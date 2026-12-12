import { citationCandidatePresent, filterSourceBlocks, remoteHiddenSource, streamCitationSources } from '../timeline-source-blocks.ts';
import { citationSourceHidden } from '../persistence/citation-source.ts';
import { remoteReadPolicyPart } from '../persistence/page-visibility.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import type { TrustTier } from '../trust/tier.ts';
import type { OperationContext } from './contract.ts';
import { hasUnambiguousTranscriptLine, isOperatorMeetingRef } from '../search/operator-meetings.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';
import { CHUNK_HEADER_RE } from '../chunkers/chunk-header.ts';
import { EVIDENCE_CUT_MARKER, EVIDENCE_OMISSION } from '../search/evidence-delivery.ts';
import type { SegmentedDocument } from '../page-window/segmented.ts';

/**
 * GST-687: an untrusted reader gets an entry of a chat page, or one below the owner's tier, quoted like get_page's timeline.
 * `slug` names the quoted page: one page's slug, or each row's own (the chronicle reads span pages). The entry's free-text
 * `source` is quoted with it (#8384). GST-4961: a verified operator-authored meeting's entries are quoted by their tier alone.
 */
/**
 * The page-policy part getTimeline's `hideSourceMentions` applies for this caller (the part remoteTargetHidden reads)
 * and the caller's trust floor (`sourceMentionFloor`), or none for a trusted local read. With them the conjunct gives
 * citationSourceHidden's whole answer before the limit; quoteTimelineRows still re-checks every source row.
 */
export async function sourceMentionPolicy(ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>): Promise<{ hideSourceMentions?: 'read' | 'access'; sourceMentionFloor?: TrustTier }> {
  if (ctx.remote === false && ctx.applyRemoteReadPolicy !== true) return {};
  // Only engines that apply the WHERE-clause conjunct get the option; any other engine (a third kind
  // included) answers through quoteTimelineRows' row-by-row fallback instead.
  if (!ctx.engine?.capabilities?.has('timeline_source_mentions')) return {};
  // The floor citationSourceHidden applies, so the conjunct and the row re-check decide every source alike.
  const { floor } = await resolveReadEligibility({ engine: ctx.engine, auth: { minTrust: currentCallerAccess().minTrust } });
  return { hideSourceMentions: await remoteReadPolicyPart(ctx.engine), ...(floor ? { sourceMentionFloor: floor } : {}) };
}

export async function quoteTimelineRows<T extends { page_id: number; summary: string; detail?: string | null; source?: string | null; trust_tier: string | null }>(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>, slug: string | ((row: T) => string), rows: T[],
  _opts: { sourcesFiltered?: boolean } = {},
): Promise<Array<T | (T & { quoted: 'transcript' })>> {
  // A readable entity does not make the source of its extracted mention readable. A getTimeline read filters the
  // member-access and privacy part before its backend limit (sourceMentionPolicy); the whole get_page answer (trust
  // floor, quarantine, re-derive hold, a source that does not exist) is applied here, so every read decides alike.
  if ((ctx.remote !== false || ctx.applyRemoteReadPolicy) && rows.length) {
    const pages = await ctx.engine.listPageRefsByIds([...new Set(rows.map(e => e.page_id))]);
    const sourceByPage = new Map(pages.map(page => [Number(page.id), page.source_id]));
    const hidden = new Map<string, boolean>();
    const visible: T[] = [];
    for (const row of rows) {
      if (!row.source) { visible.push(row); continue; }
      const sourceId = sourceByPage.get(row.page_id);
      if (sourceId === undefined) continue;
      const key = `${sourceId}\u0000${row.source}`;
      if (!hidden.has(key)) {
        hidden.set(key, await remoteHiddenSource(ctx.engine, sourceId, row.source));
      }
      if (!hidden.get(key)) visible.push(row);
    }
    rows = visible;
  }
  if (ctx.remote === false || rows.length === 0) return rows;
  const { types, operatorMeetings } = await pageQuoteInfoById(ctx.engine, rows.map(e => e.page_id));
  return rows.map(e => {
    const type = types.get(e.page_id);
    const own = type === 'meeting' && isOperatorMeetingRef(operatorMeetings, e) && !hasUnambiguousTranscriptLine(`${e.summary}\n${e.detail ?? ''}`);
    if (!quotesStored(type, e.trust_tier, own)) return e;
    const quote = (text: string) => quotePageText(text, typeof slug === 'string' ? slug : slug(e), type, own);
    return { ...e, summary: quote(e.summary), ...(e.detail ? { detail: quote(e.detail) } : {}), ...(e.source ? { source: quote(e.source) } : {}), quoted: 'transcript' as const };
  });
}

/** Drop citation blocks only when the current caller cannot read their source page. */
export async function withoutHiddenSourceBullets(ctx: Pick<OperationContext, 'engine'>, sourceId: string, body: string): Promise<string> {
  return filterSourceBlocks(ctx.engine, sourceId, body, source => citationSourceHidden(ctx.engine, sourceId, source));
}

/** True when the body holds at least one citation block this remote caller cannot read. */
export async function hiddenCitationPresent(ctx: Pick<OperationContext, 'engine'>, sourceId: string, body: string): Promise<boolean> {
  if (!citationCandidatePresent(body)) return false;
  return (await filterSourceBlocks(ctx.engine, sourceId, body, slug => remoteHiddenSource(ctx.engine, sourceId, slug))) !== body;
}

/** The stored fields with hidden citation blocks dropped, for containment checks against chunk text. */
export async function visibleCanon(ctx: Pick<OperationContext, 'engine'>, sourceId: string, truth: string, timeline: string): Promise<string[]> {
  return [await withoutHiddenSourceBullets(ctx, sourceId, truth), await withoutHiddenSourceBullets(ctx, sourceId, timeline)];
}

/**
 * The text of one chunk (or delivered window) as this caller may read it: unchanged bytes when the whole text is
 * visible against the page's canonical visible body; the grammar-filtered text when only whole bullets drop; and
 * empty (never a partial continuation) when the text cannot be proven visible. Callers who can read every cited
 * page get their original bytes back.
 */
export async function visibleChunkTextFor(ctx: Pick<OperationContext, 'engine'>, sourceId: string, text: string, canon: string[]): Promise<string> {
  if (!text) return text;
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim();
  const inCanon = (v: string) => !!v && canon.some(c => norm(c).includes(v));
  if (inCanon(norm(text))) return text;
  const filtered = await withoutHiddenSourceBullets(ctx, sourceId, text);
  if (inCanon(norm(filtered))) return filtered;
  // Delivery and chunking wrap a row's text in producer-known decorations the
  // canonical body never carries (a generated code-chunk header, the delivery
  // date header, the omission/cut markers). Their shapes have free-text room
  // (a header's tail, a bracketed prefix) that can hold hidden text, so strip
  // exactly those known shapes, judge the underlying payload against the
  // visible canon, and deliver only that verified payload — never the
  // unverified wrapper bytes. Anything still unproven (a genuine citation
  // continuation included) fails closed.
  for (const candidate of filtered === text ? [text] : [text, filtered]) {
    const payload = stripProducerDecorations(candidate);
    if (payload !== candidate && inCanon(norm(payload))) return payload;
  }
  return '';
}

/** A text minus its producer-known wrappers, or the text unchanged when it carries none. */
function stripProducerDecorations(text: string): string {
  let out = text
    .replace(/^\[observed [^\]\r\n]*\][^\r\n]*\r?\n/, '') // the delivery date header
    .replace(CHUNK_HEADER_RE, ''); // the code chunker's generated `[Lang] path:N-M symbol` header
  if (out.includes(OMISSION_MARKER)) {
    out = out.split(EVIDENCE_OMISSION).join('\n\n');
    if (out.endsWith(EVIDENCE_CUT_MARKER)) out = out.slice(0, -EVIDENCE_CUT_MARKER.length);
  }
  return out;
}

/** The delivery omission marker's own text (`…` between the wrapper newlines). */
const OMISSION_MARKER = '[\u2026]';

/** Scan a segmented document's stream for citation sources hidden from this caller. */
export async function segmentedDocHidden(ctx: Pick<OperationContext, 'engine'>, sourceId: string,
  doc: SegmentedDocument | { stream(): AsyncIterable<Buffer> }): Promise<boolean> {
  // A current writer stores each segment's candidate citation slugs in its manifest row
  // (page_body_manifest.entry_state.cite, page-body/segmenter.ts), so this check reads bounded
  // metadata and resolves visibility for just those slugs — a page with no citations costs no
  // segment reads. Any row an older build wrote (or could not judge) fails closed to the full
  // stream scan below.
  const body = (doc as Partial<SegmentedDocument>).body;
  if (body && typeof body.pageId === 'number') {
    const { derivedCitationSources } = await import('../page-body/read-range.ts');
    const derived = derivedCitationSources(body);
    if (derived) {
      for (const slug of derived) if (await remoteHiddenSource(ctx.engine, sourceId, slug)) return true;
      return false;
    }
  }
  const iter = doc.stream()[Symbol.asyncIterator]();
  let pending: Buffer | null = null;
  const read = async (bytes: number): Promise<Uint8Array | null> => {
    if (pending && pending.length) { const out = pending.subarray(0, bytes); pending = pending.length > bytes ? pending.subarray(bytes) : null; return out; }
    const next = await iter.next();
    if (next.done) return null;
    const buf = Buffer.from(next.value);
    return buf.length > bytes ? (pending = buf.subarray(bytes), buf.subarray(0, bytes)) : buf;
  };
  for (const slug of await streamCitationSources(read)) if (await remoteHiddenSource(ctx.engine, sourceId, slug)) return true;
  return false;
}
