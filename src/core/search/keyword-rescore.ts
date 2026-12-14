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
 */
import type { BrainEngine } from '../engine.ts';
import type { SearchOpts, SearchResult } from '../types.ts';
import { hasCJK } from '../cjk.ts';

const keyOf = (row: SearchResult) => `${row.page_id}:${row.chunk_id}`;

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
  const rows = await engine.searchKeywordPages(query, opts, { limit: todo.length, readable: { chunkIds: todo.map(row => row.chunk_id), texts: todo.map(row => row.chunk_text), ...(handles ? { handles } : {}) } });
  const scores = new Map(rows.map(row => [Number(row.chunk_id), Number(row.score)] as const));
  const requested = new Set(todo);
  let changed = false;
  const out: SearchResult[] = [];
  for (const row of shown) {
    if (!requested.has(row)) { out.push(row); continue; }
    const score = scores.get(row.chunk_id);
    if (score === undefined || !Number.isFinite(score)) continue;
    if (score !== row.score) changed = true;
    out.push(score === row.score ? row : { ...row, score });
  }
  return changed ? out.map((row, i) => [row, i] as const).sort(([a, i], [b, j]) => b.score - a.score || i - j).map(([row]) => row) : out;
}
