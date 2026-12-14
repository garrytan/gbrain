/**
 * What a remote caller may see of the keyword statement's rows (SearchOpts.visibleKeyword).
 *
 * The keyword arms take decisions on their rows: whether the strict statement found anything (the any-word retry),
 * whether the identifier probe adds rows, whether the keyless page is full. Taken on the engine's raw rows, those
 * decisions change with a match that sits only in a citation line whose source page the caller cannot read, so the
 * response of "a word only hidden text holds" differs from that of "a word nothing holds". Every decision is taken
 * here on the rows the caller can see instead; local callers carry no hook and are unchanged.
 */
import type { OperationContext } from '../ops/contract.ts';
import type { SearchOpts, SearchResult } from '../types.ts';
import { withoutHiddenCitationHits } from './evidence.ts';
import { visibleKeywordPrefix } from './keyword-paging.ts';
import { rescoreReadable } from './keyword-rescore.ts';
import { parseQueryOperators } from './query-operators.ts';
import { readsAsRemote } from '../access/read-audience.ts';

/** Options a nested read must not inherit: the hook itself, and the retries and probes the caller's own statement decides. */
function plainKeywordOpts(opts: SearchOpts): SearchOpts {
  const { visibleKeyword: _hook, orFallback: _or, recallProbes: _probes, orFill: _fill, ...rest } = opts;
  return rest;
}


/** What a remote caller may see of keyword rows: rows it cannot read dropped, text and scores read over what it can (search/visible-keyword.ts). */
export interface VisibleKeyword {
  /** The strict statement's rows for `query` at `window`: unreadable matches dropped, text redacted, rows an exclusion dropped on hidden text recovered. */
  strict(query: string, rows: SearchResult[], opts: SearchOpts, window: { limit: number; offset: number }): Promise<SearchResult[]>;
  /** Rows of a retry, probe or fill statement that matched `matchQuery`: those the caller can see matching it, redacted. */
  rows(matchQuery: string, rows: SearchResult[], opts: SearchOpts, rankQuery?: string): Promise<SearchResult[]>;
  /**
   * Rows of an arm with no keyword statement to witness them (vector, slug handle): redacted, none dropped. `handles`: the
   * rows are a handle-pages read for `query` under `opts` naming these handles, so each redacted row's handle score
   * (`1 + rank`) is read again over its readable text (keyword-rescore.ts), never kept from the hidden text.
   */
  redact(rows: SearchResult[], handles?: { query: string; opts: SearchOpts; handles: readonly string[] }): Promise<SearchResult[]>;
}

export function visibleKeywordFor(ctx: OperationContext): { visibleKeyword?: VisibleKeyword } {
  if (!readsAsRemote(ctx)) return {};
  const witness = (query: string, opts: SearchOpts, rows: SearchResult[], superset = false) =>
    // A recovered row is marked: the original statement dropped it, so every later check judges it against the original query over its readable text.
    withoutHiddenCitationHits(ctx, { query, match: 'keyword', __keywordOpts: opts, ...(superset ? { __keywordCandidateSuperset: true } : {}) },
      superset ? rows.map(row => ({ ...row, __keywordCandidateSuperset: true })) : rows);
  return {
    visibleKeyword: {
      async strict(query, rows, opts, window) {
        const plain = plainKeywordOpts(opts);
        if (!parseQueryOperators(query).hasExclusions) {
          const shown = await rescoreReadable(ctx.engine, query, plain, rows, await witness(query, plain, rows));
          // The engine cut `rows` by scores over the whole text, hidden citation included. Only a first window that holds the whole
          // population can be re-ranked here by readable score; a deeper window, or a cut one whose scores moved, is read from the visible population.
          const was = new Map(rows.map(row => [`${row.page_id}:${row.chunk_id}`, row.score] as const));
          const rescored = shown.some(row => was.get(`${row.page_id}:${row.chunk_id}`) !== row.score);
          if (window.offset === 0 && (rescored ? rows.length < window.limit : shown.length === rows.length || rows.length < window.limit)) return shown;
        }
        // An exclusion can drop a page on text the caller cannot read, and a full page that lost a row to a hidden match
        // would otherwise be refilled differently from one that never held it: read the visible population and window it.
        // The read stops once the window is settled (search/visible-keyword-prefix.ts), never deeper than the window needs.
        const end = window.offset + window.limit;
        const { rows: all } = await visibleKeywordPrefix(ctx.engine, query, plain, (batch, superset) => witness(query, plain, batch, superset), settled => settled.length >= end, end);
        return all.slice(window.offset, end);
      },
      async rows(matchQuery, rows, opts, rankQuery = matchQuery) {
        const plain = plainKeywordOpts(opts);
        return rescoreReadable(ctx.engine, rankQuery, plain, rows, await witness(matchQuery, plain, rows));
      },
      async redact(rows, handles) {
        const shown = await withoutHiddenCitationHits(ctx, undefined, rows);
        if (!handles) return shown;
        // The handle-pages statement ranks by the query itself, never by the caller's rankQuery, and orders by score, then page id:
        // the rows are put in that order again, so a tie the readable scores make is not broken by the order the hidden text gave.
        const { rankQuery: _rank, ...plain } = plainKeywordOpts(handles.opts);
        const rescored = await rescoreReadable(ctx.engine, handles.query, plain, rows, shown, false, handles.handles);
        return [...rescored].sort((x, y) => y.score - x.score || Number(x.page_id) - Number(y.page_id));
      },
    },
  };
}
