/**
 * Scores that come from text the caller can read.
 *
 * A keyword statement scores a chunk by ts_rank over the whole chunk, citation lines the caller cannot read
 * included. So a page that shows the caller only its readable text still carries a score earned partly by the
 * hidden text: a word found only in a hidden line raises it (an any-word retry), and a page an exclusion dropped on
 * hidden text is recovered with a score from a different statement. Compared across two calls, those scores tell a
 * remote caller that a word exists in text it cannot read. A row whose text was redacted for the caller is therefore
 * scored again by the same score expression the statement used (engine.searchKeywordPages with `readable`), over the vector of the text the caller can read.
 *
 * A CJK query is scored by a different statement (term-frequency sum, contiguous bonus, position tiebreaker, over the
 * whole chunk) that has no readable form yet, so a row whose text was redacted fails closed instead: it is dropped,
 * never shown with a score the hidden text earned. Rows whose text is unchanged keep their score.
 *
 * A page row is the page's best chunk, chosen by rank over the whole stored text. Scoring only that chunk again would
 * still let a hidden word choose which chunk the page shows, and so its score. The hidden citation witness therefore
 * attaches to a redacted page row every chunk of the page whose readable text still matches (withReadableCandidates);
 * all of them are scored here, and the row becomes the best of them (highest score, then lowest chunk id, the
 * statement's own order), as it would be had the hidden text never been stored.
 */
import type { BrainEngine } from '../engine.ts';
import type { SearchOpts, SearchResult } from '../types.ts';
import { hasCJK } from '../cjk.ts';

const keyOf = (row: SearchResult) => `${row.page_id}:${row.chunk_id}`;

/** One chunk of a page whose readable text still matches the query, as the hidden citation witness read it. */
export interface ReadableCandidate { chunk_id: number; chunk_index?: number; chunk_source?: string; chunk_text: string }

const CANDIDATES = Symbol('gbrain.readableCandidates');

/**
 * `row` carrying the page's readable candidates for rescoreReadable. The mark is not enumerable, so it never travels
 * in a spread copy, a response or across the owner socket; a row without it is scored over its own chunk only.
 */
export function withReadableCandidates(row: SearchResult, candidates: readonly ReadableCandidate[]): SearchResult {
  Object.defineProperty(row, CANDIDATES, { value: candidates, enumerable: false, configurable: true });
  return row;
}

function candidatesOf(row: SearchResult): readonly ReadableCandidate[] | undefined {
  const value = (row as SearchResult & { [CANDIDATES]?: readonly ReadableCandidate[] })[CANDIDATES];
  return value && value.length > 0 ? value : undefined;
}

/** `row` shown as `best`, another chunk of its page: no line range, match spans or delivery count of the old chunk travel with it. */
function asCandidate(row: SearchResult, best: ReadableCandidate, score: number): SearchResult {
  const { line_start: _ls, line_end: _le, delivered: _d, ...rest } = row;
  return {
    ...rest, chunk_id: best.chunk_id, chunk_text: best.chunk_text, score,
    ...(best.chunk_index !== undefined ? { chunk_index: best.chunk_index } : {}),
    ...(best.chunk_source !== undefined ? { chunk_source: best.chunk_source as SearchResult['chunk_source'] } : {}),
  };
}

/**
 * `shown` with the score of every row re-read over its readable text: those whose text differs from `before`'s, or
 * every row with `all`. `handles`: the rows are those of the pages statement, so a page a slug handle of the query names
 * keeps its handle score (`1 + rank`) over the readable text (keyword-statement.ts); a list names the handles a
 * handle-pages read used instead of those the pages statement reads from the query. `rankQuery` is the query the statement ranked by (the caller's own `opts.rankQuery` wins, for
 * the CJK rule and the read alike). A re-read row with no finite replacement score (its chunk is gone) is dropped,
 * never shown with the score its hidden text earned. Rows keep their order unless a score changed, then they are
 * stably ordered by score.
 */
export async function rescoreReadable(engine: BrainEngine, rankQuery: string, opts: SearchOpts, before: SearchResult[], shown: SearchResult[], all = false, handles: boolean | readonly string[] = false): Promise<SearchResult[]> {
  if (shown.length === 0) return shown;
  const was = new Map(before.map(row => [keyOf(row), row.chunk_text] as const));
  const query = opts.rankQuery ?? rankQuery;
  if (hasCJK(query)) return shown.filter(row => typeof row.chunk_text !== 'string' || was.get(keyOf(row)) === row.chunk_text);
  const todo = shown.filter(row => typeof row.chunk_id === 'number' && typeof row.chunk_text === 'string' && (all || was.get(keyOf(row)) !== row.chunk_text));
  if (todo.length === 0) return shown;
  // Each row's own chunk, or every readable candidate of its page; one chunk id carries one readable text.
  const pairs = new Map<number, string>();
  for (const row of todo) for (const c of candidatesOf(row) ?? [{ chunk_id: row.chunk_id, chunk_text: row.chunk_text }]) pairs.set(c.chunk_id, c.chunk_text);
  const rows = await engine.searchKeywordPages(query, opts, { limit: pairs.size, readable: { chunkIds: [...pairs.keys()], texts: [...pairs.values()], ...(handles ? { handles } : {}) } });
  const scores = new Map(rows.map(row => [Number(row.chunk_id), Number(row.score)] as const));
  const requested = new Set(todo);
  let changed = false;
  const out: SearchResult[] = [];
  for (const row of shown) {
    if (!requested.has(row)) { out.push(row); continue; }
    const candidates = candidatesOf(row);
    if (candidates) {
      let best: ReadableCandidate | undefined, bestScore = -Infinity;
      for (const c of candidates) {
        const score = scores.get(c.chunk_id);
        if (score === undefined || !Number.isFinite(score)) continue;
        if (!best || score > bestScore || (score === bestScore && c.chunk_id < best.chunk_id)) { best = c; bestScore = score; }
      }
      if (!best) continue;
      if (best.chunk_id === row.chunk_id && best.chunk_text === row.chunk_text) {
        if (bestScore !== row.score) changed = true;
        out.push(bestScore === row.score ? row : { ...row, score: bestScore });
      } else {
        changed = true;
        out.push(asCandidate(row, best, bestScore));
      }
      continue;
    }
    const score = scores.get(row.chunk_id);
    if (score === undefined || !Number.isFinite(score)) continue;
    if (score !== row.score) changed = true;
    out.push(score === row.score ? row : { ...row, score });
  }
  return changed ? out.map((row, i) => [row, i] as const).sort(([a, i], [b, j]) => b.score - a.score || i - j).map(([row]) => row) : out;
}
