/** Caller-visible lexical membership for recall's direct keyless page arm. */
import type { SearchOpts, SearchResult } from '../types.ts';
import type { ParsedQueryOperators } from '../search/query-operators.ts';
import type { OperationContext } from './contract.ts';
import { visibleOpHits } from './search-citation.ts';
import { withoutHiddenCitationHits } from '../search/evidence.ts';

export async function visibleRecallKeywordRows(ctx: OperationContext, queryText: string, rows: SearchResult[],
  opts: SearchOpts, operators?: ParsedQueryOperators): Promise<SearchResult[]> {
  const strictQuery = operators?.compiledWebsearchQuery ?? queryText;
  const relaxedQuery = operators?.compiledOrFallbackQuery;
  const groups = relaxedQuery
    ? [{ query: strictQuery, rows: rows.filter(r => !r.keyword_relaxed) },
      { query: relaxedQuery, rows: rows.filter(r => r.keyword_relaxed) }]
    : [{ query: strictQuery, rows }];
  const visible = (await Promise.all(groups.map(group => withoutHiddenCitationHits(ctx, {
    query: group.query, match: 'keyword', __keywordOpts: opts,
  }, group.rows)))).flat();
  const key = (row: SearchResult) => JSON.stringify([row.page_id, row.chunk_id, row.chunk_index]);
  const byChunk = new Map(visible.map(row => [key(row), row]));
  return rows.flatMap(row => { const shown = byChunk.get(key(row)); return shown ? [shown] : []; });
}

/**
 * The keyless arm's visibility filter, bound to its query and scope. Candidate reads that cut at a
 * rank bound (recall-collapse.ts's refill) apply it before the cut, so a raw top candidate matching
 * only through a hidden citation never consumes a visible slot.
 */
export function recallVisibleKeywordFilter(ctx: OperationContext, queryText: string, opts: SearchOpts,
  operators?: ParsedQueryOperators): (rows: SearchResult[]) => Promise<SearchResult[]> {
  return rows => visibleRecallKeywordRows(ctx, queryText, rows, opts, operators);
}

export async function visibleRecallPageRows(ctx: OperationContext, query: string, rows: SearchResult[], searched: boolean,
  opts: SearchOpts, operators?: ParsedQueryOperators): Promise<SearchResult[]> {
  if (ctx.remote === false) return rows;
  return searched ? visibleOpHits(ctx, { query }, rows, opts, null, operators) : visibleRecallKeywordRows(ctx, query, rows, opts, operators);
}
