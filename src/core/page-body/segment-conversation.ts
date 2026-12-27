/**
 * Segmented page storage (Wave B, spec 8, PR 2 full-pass mode): the
 * conversation parser input of a segmented page, through ranged reads.
 *
 * The input is readSummaryBody's join of the trusted stored body
 * (`${compiled_truth}\n\n${timeline}`, either side alone when the other is
 * empty), as readPageSnapshot gives it for an inline page. A body within
 * CONVERSATION_WINDOW_BYTES is read whole, exactly as an inline page of that
 * size. A larger body, which Wave A could only skip, is read as its newest
 * window: the last whole segments (never starting inside a run of forced
 * cuts) that fit the window, so the extraction covers the newest messages,
 * as Wave A's tail windows do for appended text. Conversation segments cut at
 * message lines and day headers, and the window's first segment carries the
 * day-header date in its entry state, which the parse takes as its fallback
 * date. Reads at most the window's bytes.
 */
import type { BrainEngine } from '../engine.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { readEntryState } from './entry-state.ts';
import { openSegmentedBody, readBodyRange, type BodyRow, type SegmentedBody } from './read-range.ts';
import { readGarbageCollector, segmentedPassWork } from './segment-blocks.ts';
import { ledgerApplies } from './segment-ledger.ts';
import { projectionStaleError } from './segment-projection.ts';
import { regionTrust, segmentProjectionParts, segmentString, type StoredRegion } from './segmenter.ts';
import { sanitizeText } from '../batch-rows.ts';
import { stripProtectedFencesForLlmExtraction } from '../facts/durable-coverage.ts';
import type { BodyRegion } from './types.ts';
import { isMailPage, OWN_TEXT_BEGIN, OWN_TEXT_END, ownTextSpans, rowWithoutOwnText } from '../google/own-text-section.ts';
import type { Page } from '../types.ts';

/** The largest parser input held as one string: Wave A's single-string ceiling. */
export const CONVERSATION_WINDOW_BYTES = PAGE_MAX_BYTES;

/** A parser input that is the newest window of a larger body. */
export interface ConversationWindow {
  /** UTF-8 bytes of the whole stored body (truth plus timeline). */
  totalBytes: number;
  /** The day-header date in force where the window starts, or null. */
  fallbackDate: string | null;
  /** The window was not read: the page has this many conversation facts, which a window run would clear (conversation-parser/body.ts). */
  priorFacts?: number;
}

export interface SegmentedConversationInput { body: string; window?: ConversationWindow }

/**
 * A row's text without its part of the notes somebody added to a mail page: they are not the last sender's words, also when
 * they fill rows of their own (#13306). `rows` are the page's, truth first; only those that name a mark are read for it.
 */
async function ownTextCut(engine: BrainEngine, body: SegmentedBody, rows: readonly BodyRow[], page: ConversationPage): Promise<((index: number, text: string) => string) | null> {
  if (!isMailPage(page)) return null;
  const named = new Set((await engine.executeRaw<{ seq: number }>(`SELECT m.seq FROM page_body_manifest m JOIN page_segment_texts t ON t.source_id=m.source_id AND t.sha256=m.sha256
      WHERE m.page_id=$1 AND m.staging_id IS NULL AND m.gen_from<=$2 AND (m.gen_to IS NULL OR m.gen_to>$2) AND m.region='truth'
        AND (position(convert_to($3, 'UTF8') IN t.body) > 0 OR position(convert_to($4, 'UTF8') IN t.body) > 0)`, [body.pageId, body.generation, OWN_TEXT_BEGIN, OWN_TEXT_END])).map(row => Number(row.seq)));
  const texts: Array<{ index: number; text: string }> = [];
  for (const [index, row] of rows.entries()) if (row.region === 'truth' && named.has(row.seq)) texts.push({ index, text: await readOccurrenceText(engine, body, row) });
  const spans = ownTextSpans(texts);
  return spans.length ? (index, text) => rowWithoutOwnText(spans, index, text) : null;
}

type ConversationPage = Pick<Page, 'id'> & Partial<Pick<Page, 'type' | 'frontmatter'>>;

/** The parser input of a segmented page: its whole summary body within `cap` bytes, else its newest window. */
export async function readSegmentedConversationInput(engine: BrainEngine, page: ConversationPage,
  cap = CONVERSATION_WINDOW_BYTES): Promise<SegmentedConversationInput> {
  const body = await openSegmentedBody(engine, { pageId: Number(page.id) });
  const rows = [...body.rows.filter(row => row.region === 'truth'), ...body.rows.filter(row => row.region === 'timeline')];
  let first = 0;
  let window: ConversationWindow | undefined;
  if (body.bodyBytes > cap) {
    const forced = new Set((await engine.executeRaw<{ seq: number }>(`SELECT seq FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL
        AND gen_from<=$2 AND (gen_to IS NULL OR gen_to>$2) AND cut_kind='forced'`, [body.pageId, body.generation])).map(row => Number(row.seq)));
    let bytes = 0;
    first = rows.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      bytes += rows[i]!.byteLen;
      if (bytes > cap) break;
      const startsFresh = i === 0 || rows[i - 1]!.region !== rows[i]!.region || !forced.has(rows[i - 1]!.seq);
      if (startsFresh) first = i;
    }
    const [entry] = first < rows.length ? await engine.executeRaw<{ entry_state: unknown }>(`SELECT entry_state FROM page_body_manifest
        WHERE page_id=$1 AND seq=$2 AND staging_id IS NULL AND gen_from<=$3 AND (gen_to IS NULL OR gen_to>$3)`, [body.pageId, rows[first]!.seq, body.generation]) : [];
    const state = readEntryState(typeof entry?.entry_state === 'string' ? JSON.parse(entry.entry_state) : entry?.entry_state);
    window = { totalBytes: body.bodyBytes, fallbackDate: state?.conversation.fallbackDate ?? null };
  }
  const cut = await ownTextCut(engine, body, rows, page);
  const collect = readGarbageCollector();
  const regionText = async (region: BodyRegion): Promise<string> => {
    const own = rows.slice(first).filter(row => row.region === region);
    if (!own.length) return '';
    const parts: Buffer[] = [];
    const start = own[0]!.byteStart;
    const end = own[own.length - 1]!.byteStart + own[own.length - 1]!.byteLen;
    for await (const piece of readBodyRange(engine, { pageId: body.pageId, space: 'stored', start, end, audience: 'trusted', region, body })) {
      parts.push(piece.bytes);
      segmentedPassWork.bytes += piece.bytes.length;
      collect(piece.bytes.length);
    }
    return Buffer.concat(parts).toString('utf8');
  };
  const truthWithoutOwnText = async (): Promise<string> => {
    const parts: string[] = [];
    for (const [index, row] of rows.entries()) if (index >= first && row.region === 'truth') parts.push(cut!(index, await readOccurrenceText(engine, body, row)));
    return parts.join('').trimEnd();
  };
  const truth = cut ? await truthWithoutOwnText() : await regionText('truth');
  const timeline = await regionText('timeline');
  const text = !truth ? timeline : !timeline ? truth : `${truth}\n\n${timeline}`;
  return window ? { body: text, window } : { body: text };
}

/** A live occurrence of a segmented page with the conversation context its entry state carries in (entry-state.ts). */
export interface ConversationOccurrence {
  row: BodyRow;
  conversation: EntryStateConversation | null;
  entryState?: unknown;
  protectedRegions?: StoredRegion[];
}
type EntryStateConversation = { pattern: string | null; fallbackDate: string | null; lastDate: string | null; open: boolean };

/**
 * The live occurrences of a segmented page in parser-input order (truth, then timeline, as readSummaryBody joins them)
 * with each one's entry state and stored protected regions: manifest metadata only, no segment text.
 */
export async function readConversationOccurrences(engine: BrainEngine, pageId: number): Promise<{ body: SegmentedBody; occurrences: ConversationOccurrence[] }> {
  const body = await openSegmentedBody(engine, { pageId });
  const metaRows = await engine.executeRaw<{ seq: number; entry_state: unknown; protected_regions: unknown }>(
    `SELECT seq, entry_state, protected_regions
      FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL AND gen_from<=$2 AND (gen_to IS NULL OR gen_to>$2)`,
    [body.pageId, body.generation],
  );
  const metaBySeq = new Map(metaRows.map(m => {
    const entryState = parseManifestJson(m.entry_state);
    const rawRegions = parseManifestJson(m.protected_regions);
    const protectedRegions = Array.isArray(rawRegions) ? rawRegions as StoredRegion[] : [];
    const conv = entryState && typeof entryState === 'object'
      ? ((entryState as { conversation?: EntryStateConversation | null }).conversation ?? null)
      : null;
    return [Number(m.seq), { conversation: conv, entryState, protectedRegions }];
  }));
  const rows = [...body.rows.filter(row => row.region === 'truth'), ...body.rows.filter(row => row.region === 'timeline')];
  return {
    body,
    occurrences: rows.map(row => {
      const m = metaBySeq.get(row.seq);
      return {
        row,
        conversation: m?.conversation ?? null,
        entryState: m?.entryState,
        protectedRegions: m?.protectedRegions ?? [],
      };
    }),
  };
}

/** Reads the text of an occurrence of `occurrences` as the parser takes it: without the notes somebody added to a mail page. */
export async function occurrenceReader(engine: BrainEngine, page: ConversationPage, body: SegmentedBody, occurrences: readonly ConversationOccurrence[]): Promise<(index: number, opts?: { detection?: boolean }) => Promise<string>> {
  const cut = await ownTextCut(engine, body, occurrences.map(o => o.row), page);
  return async (index, opts) => {
    const text = await readOccurrenceText(engine, body, occurrences[index]!.row, opts);
    return cut ? cut(index, text) : text;
  };
}

/** Bytes conversation facts read to detect a page's grammar over the whole page (conversation-incremental.ts), apart from segmentedPassWork. */
export const conversationDetectionWork = { bytes: 0 };

/** One occurrence's trusted stored text: reads exactly its segment's bytes, counted in segmentedPassWork (conversationDetectionWork with `detection`). */
export async function readOccurrenceText(engine: BrainEngine, body: SegmentedBody, row: BodyRow, opts: { detection?: boolean } = {}): Promise<string> {
  const collect = readGarbageCollector();
  const parts: Buffer[] = [];
  for await (const piece of readBodyRange(engine, { pageId: body.pageId, space: 'stored', start: row.byteStart, end: row.byteStart + row.byteLen,
    audience: 'trusted', region: row.region, body })) {
    parts.push(piece.bytes);
    if (opts.detection) conversationDetectionWork.bytes += piece.bytes.length;
    else segmentedPassWork.bytes += piece.bytes.length;
    collect(piece.bytes.length);
  }
  return Buffer.concat(parts).toString('utf8');
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseManifestJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * One occurrence's LLM-extractable text with all protected ## Facts / ## Takes / truncated
 * regions stripped fail-closed BEFORE windowing using stored segmenter entry_state and
 * protected_regions metadata (preventing private rows spanning segment or 8k window cuts
 * from leaking to the chat provider).
 */
export async function readOccurrenceExtractableText(
  engine: BrainEngine,
  body: SegmentedBody,
  occurrence: ConversationOccurrence,
): Promise<string> {
  const { row } = occurrence;
  const raw = await readOccurrenceText(engine, body, row);
  if (!raw) return '';
  const cleanRaw = sanitizeText(raw);
  const entry = readEntryState(occurrence.entryState);
  const storedRegions = occurrence.protectedRegions ?? [];
  if (!entry || entry.region !== row.region) {
    const singleWholeRegion =
      row.byteStart === 0
      && body.rows.filter(r => r.region === row.region).length === 1;
    if (!singleWholeRegion) {
      throw projectionStaleError(row.byteStart, 'its entry state is missing or of another version');
    }
    return stripProtectedFencesForLlmExtraction(cleanRaw);
  }
  const fenceTrust = regionTrust(body.flags, row.region);
  const recompute = body.stale || cleanRaw !== raw || ledgerApplies(body.ledger) || Buffer.byteLength(cleanRaw, 'utf8') !== row.byteLen;
  const parts = recompute
    ? segmentString(cleanRaw, entry, {
        byteStart: row.byteStart,
        lineStart: row.lineStart,
        fenceTrust,
        end: 'eof',
      }).flatMap(out => segmentProjectionParts(utf8Strict.decode(out.bytes), out.protectedRegions, out.byteStart))
    : segmentProjectionParts(cleanRaw, storedRegions, row.byteStart);
  const stripped = parts.filter(p => p.kind === 'text' || p.kind === 'pem').map(p => p.text).join('');
  return stripProtectedFencesForLlmExtraction(stripped);
}
