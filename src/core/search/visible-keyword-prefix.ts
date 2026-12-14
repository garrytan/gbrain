/**
 * The first rows of a caller's visible keyword population, read only as deep as a page needs.
 *
 * A remote or member-preview keyword page orders the rows the caller can see by their readable score (a row whose text
 * was redacted is scored again over what is left, search/keyword-rescore.ts). Reading the whole population to show one
 * page costs a scan of every match. Instead the engine's rows are read in its own order (score desc, page_id asc) in
 * growing batches, and the read stops once enough visible rows are settled: no row not yet read can come before them.
 *
 * Settled rule. Let `bound` be the last raw row read. Every unread row u has raw(u) <= bound.score, with ties only at a
 * greater page_id. Its readable score is never above its raw score (text removed, ts_rank without length
 * normalization), so a read visible row s precedes every unread row when v(s) > bound.score, or v(s) == bound.score and
 * s.page_id <= bound.page_id. The rule rests on readable <= raw; a batch where a readable score rose above its raw score
 * returns null and the caller reads the population exhaustively instead.
 */
import type { SearchResult } from '../types.ts';
import type { KeywordPageAfter } from './keyword-statement.ts';
import { requestSignal } from '../request-signal.ts';

/** One raw batch from `after` (exclusive) of `size` rows, and the rows the caller can see of it with readable scores. */
export type VisibleBatch = (after: KeywordPageAfter | undefined, size: number) => Promise<{ raw: SearchResult[]; shown: SearchResult[] }>;

export interface VisiblePrefix {
  /** Visible rows by readable score: the whole population when `complete`, else only the settled prefix. */
  rows: SearchResult[];
  complete: boolean;
  /** Visible rows read so far, settled or not, and where the raw read stopped: a count resumes from there. */
  seen: number;
  after?: KeywordPageAfter;
}

export const MAX_VISIBLE_BATCH = 256;

export const byReadableScore = (rows: SearchResult[]): SearchResult[] => rows.sort((a, b) => b.score - a.score || a.page_id - b.page_id);

/** The first batch for a page that needs `need` settled rows: twice that, within [32, 256]. */
export const firstVisibleBatch = (need: number): number => Math.min(MAX_VISIBLE_BATCH, Math.max(32, need * 2));

/**
 * Read until `enough(settled)` holds or the population ends. Null when a readable score rose above its raw score
 * (the settled rule does not hold; read exhaustively).
 */
export async function readVisiblePrefix(batch: VisibleBatch, enough: (settled: SearchResult[]) => boolean, firstSize: number): Promise<VisiblePrefix | null> {
  const shown: SearchResult[] = [];
  let after: KeywordPageAfter | undefined;
  let size = Math.max(1, Math.min(MAX_VISIBLE_BATCH, firstSize));
  for (;;) {
    requestSignal()?.throwIfAborted();
    const { raw, shown: got } = await batch(after, size);
    const rawScore = new Map(raw.map(row => [row.page_id, row.score] as const));
    if (got.some(row => !(row.score <= (rawScore.get(row.page_id) ?? Number.NEGATIVE_INFINITY)))) return null;
    shown.push(...got);
    if (raw.length < size) return { rows: byReadableScore(shown), complete: true, seen: shown.length };
    const bound = raw.at(-1)!;
    after = { score: bound.score, page_id: bound.page_id };
    const sorted = byReadableScore(shown);
    let settledCount = 0;
    while (settledCount < sorted.length) {
      const row = sorted[settledCount]!;
      if (!(row.score > bound.score || (row.score === bound.score && row.page_id <= bound.page_id))) break;
      settledCount++;
    }
    const settled = sorted.slice(0, settledCount);
    if (enough(settled)) return { rows: settled, complete: false, seen: shown.length, after };
    size = Math.min(MAX_VISIBLE_BATCH, size * 2);
  }
}

/** Visible rows from `from` on, counted (not kept) until the total passes `cap`: `seen` plus what the rest of the read shows. */
export async function countVisibleFrom(batch: VisibleBatch, from: Pick<VisiblePrefix, 'seen' | 'after'>, cap: number): Promise<number> {
  let n = from.seen;
  let after = from.after;
  for (;;) {
    requestSignal()?.throwIfAborted();
    if (n > cap) return n;
    const { raw, shown } = await batch(after, MAX_VISIBLE_BATCH);
    n += shown.length;
    if (raw.length < MAX_VISIBLE_BATCH) return n;
    const last = raw.at(-1)!;
    after = { score: last.score, page_id: last.page_id };
  }
}
