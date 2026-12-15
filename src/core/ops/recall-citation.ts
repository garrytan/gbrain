/** Caller-visible lexical membership for recall's direct keyless page arm. */
import type { SearchOpts, SearchResult } from '../types.ts';
import type { ParsedQueryOperators } from '../search/query-operators.ts';
import { sanitizeLiteralWebsearchQuery } from '../search/query-operators.ts';
import { buildOrFallbackWebsearchQuery } from '../search/sql-ranking.ts';
import type { OperationContext } from './contract.ts';
import { visibleOpHits } from './search-citation.ts';
import { hiddenCitationRedactor, withoutHiddenCitationHits } from '../search/evidence.ts';
import { countEvidenceTokens } from '../search/evidence-delivery.ts';
import { resultTokens } from '../search/token-budget.ts';
import type { AssembleEvidenceInput, AssembleEvidenceOutput, DeliveryMeta } from '../search/evidence-delivery.ts';
import type { ConfirmedSegmentCites } from '../search/segmented-evidence.ts';
import { readsAsRemote } from '../access/read-audience.ts';
import type { ThinkHiddenCitations } from '../think/index.ts';

export async function visibleRecallKeywordRows(ctx: OperationContext, queryText: string, rows: SearchResult[],
  opts: SearchOpts, operators?: ParsedQueryOperators): Promise<SearchResult[]> {
  const strictQuery = operators?.compiledWebsearchQuery ?? sanitizeLiteralWebsearchQuery(queryText);
  const relaxedQuery = operators?.compiledOrFallbackQuery ?? buildOrFallbackWebsearchQuery(strictQuery) ?? strictQuery;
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
  if (!readsAsRemote(ctx)) return rows;
  return searched ? visibleOpHits(ctx, { query }, rows, opts, null, operators) : visibleRecallKeywordRows(ctx, query, rows, opts, operators);
}

/**
 * A result row's cost in recall's packing. A delivered block costs what delivery counted (its text and title in
 * delivery's tokenizer), so recall never re-cuts a set delivery already fit using a different estimator.
 */

export function recallResultCost(delivery: DeliveryMeta | undefined): (r: SearchResult) => number {
  if (!delivery) return resultTokens;
  return r => r.delivered ? r.delivered.tokens + countEvidenceTokens(r.title ?? '', delivery.tokenizer) : resultTokens(r);
}

/**
 * The final hidden-citation safety filter can drop a delivered row or redact its text after
 * deliverEvidence already computed the delivery aggregates. When it changed any row's text or the
 * membership, recount the aggregates from the rows actually delivered; when nothing changed, the
 * metadata stays exactly as computed (a full-visibility reader keeps master's bytes).
 */
export function recountDeliveryAfterSafetyFilter(delivery: DeliveryMeta | undefined, before: SearchResult[], after: SearchResult[]): DeliveryMeta | undefined {
  if (!delivery) return undefined;
  const changed = before.length !== after.length
    || before.some((r, i) => r !== after[i]
      && (r.page_id !== after[i].page_id || r.chunk_id !== after[i].chunk_id || r.chunk_text !== after[i].chunk_text));
  if (!changed) return delivery;
  const tokensDelivered = after.reduce((n, r) => n + countEvidenceTokens(r.chunk_text ?? '', delivery.tokenizer), 0);
  return {
    ...delivery,
    tokens_delivered: tokensDelivered,
    budget_used: tokensDelivered + after.reduce((n, r) => n + countEvidenceTokens(r.title ?? '', delivery.tokenizer), 0),
    blocks: after.length,
  };
}

/** assemble_evidence's remote options: a remote reader's hits and pages are cut to what it may read before anything is packed or counted. */
export function remoteEvidenceInput(ctx: OperationContext): Pick<AssembleEvidenceInput, 'redactor' | 'redactHits'> {
  return readsAsRemote(ctx) ? { redactor: hiddenCitationRedactor(ctx), redactHits: rows => withoutHiddenCitationHits(ctx, undefined, rows) } : {};
}

/** Every window assemble_evidence delivered answers through the same hidden-citation filter as the search rows; the counts follow the rows kept. */
export async function filterRemoteEvidence(ctx: OperationContext, out: AssembleEvidenceOutput, confirmedCites?: ConfirmedSegmentCites): Promise<void> {
  if (!readsAsRemote(ctx)) return;
  const delivered = out.results;
  out.results = await withoutHiddenCitationHits(ctx, undefined, out.results, confirmedCites);
  out.delivery = recountDeliveryAfterSafetyFilter(out.delivery ?? undefined, delivered, out.results) ?? out.delivery;
}

/** think's remote view: gathered pages and delivered evidence are cut to what the reader may read, and the delivery
 *  counts follow the rows kept. Undefined for a trusted local caller. */
export function remoteThinkView(ctx: OperationContext): ThinkHiddenCitations | undefined {
  if (!readsAsRemote(ctx)) return undefined;
  const filter = (rows: SearchResult[]) => withoutHiddenCitationHits(ctx, undefined, rows);
  return {
    filter,
    redactor: hiddenCitationRedactor(ctx),
    filterDelivered: async (before, delivery) => {
      const results = await filter(before);
      return { results, delivery: recountDeliveryAfterSafetyFilter(delivery, before, results) ?? delivery };
    },
  };
}
