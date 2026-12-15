/** Caller-visible citation membership, using actual retrieval witnesses rather than score/cosine inference. */
import type { HybridSearchMeta, SearchOpts, SearchResult } from '../types.ts';
import type { OperationContext } from './contract.ts';
import type { DeliveryScope } from '../search/evidence-delivery.ts';
import type { ParsedQueryOperators } from '../search/query-operators.ts';
import { withoutHiddenCitationHits } from '../search/evidence.ts';
import { queryKeywordCountFilters } from '../search/keyword-paging.ts';
import { buildOrFallbackWebsearchQuery } from '../search/sql-ranking.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { identifierProbeQuery } from '../search/keyword-identifier-probe.ts';
import { hasCJK, cjkMatchGroups, escapeLikePattern } from '../cjk.ts';
import { retrievalProvenance, retrievalRowKey, type LexicalWitness } from '../search/retrieval-provenance.ts';
import { readsAsRemote } from '../access/read-audience.ts';
export { mergePageRetrieval as carryDeliveredRetrieval } from '../search/retrieval-provenance.ts';
export { visibleKeywordFor } from '../search/visible-keyword.ts';
export type { ConfirmedSegmentCites } from '../search/segmented-evidence.ts';

function independent(row: SearchResult): boolean {
  return !!(retrievalProvenance(row)?.vector || row.relational || row.relational_seed || row.relational_via_link_types?.length
    || row.relational_pinned || row.alias_hit || row.qualified_alias_hit || row.exact_lookup || row.fact_row);
}
async function titleWitness(ctx: OperationContext, row: SearchResult, query: string): Promise<boolean> {
  const lang = getFtsLanguage();
  const params: unknown[] = [row.page_id];
  const predicate = hasCJK(query)
    ? cjkMatchGroups(query).map(group => `(${group.map(term => `title ILIKE $${params.push(`%${escapeLikePattern(term)}%`)} ESCAPE '\\'`).join(' AND ')})`).join(' OR ')
    : `to_tsvector('${lang}', gbrain_fts_input(title)) @@ websearch_to_tsquery('${lang}', gbrain_fts_input($${params.push(query)}))`;
  const [title] = predicate ? await ctx.engine.executeRaw<{ m: boolean }>(`SELECT (${predicate}) AS m FROM pages WHERE id = $1`, params) : [];
  return title?.m === true;
}

export async function visibleOpHits(ctx: OperationContext, p: Record<string, unknown>, rows: SearchResult[], scope: DeliveryScope,
  meta: HybridSearchMeta | null, operators?: ParsedQueryOperators): Promise<SearchResult[]> {
  if (!readsAsRemote(ctx) || p.match === 'keyword') return withoutHiddenCitationHits(ctx, p, rows);
  const opts: SearchOpts = { ...scope, requireSafeChunks: true,
    ...(Array.isArray(p.types) ? { types: p.types as string[] } : {}),
    ...queryKeywordCountFilters(p, p.where as SearchOpts['where']),
    ...(meta?.detail_resolved ? { detail: meta.detail_resolved } : {}),
  };
  const strictQuery = operators?.compiledWebsearchQuery ?? String(p.query ?? '');
  const relaxedQuery = operators?.compiledOrFallbackQuery ?? buildOrFallbackWebsearchQuery(strictQuery) ?? strictQuery;
  const witnesses = (row: SearchResult): LexicalWitness[] => {
    if (independent(row)) return [];
    const provenance = retrievalProvenance(row);
    if (provenance) return provenance.lexical;
    // Compatibility for old in-process callers only. Persisted legacy cache entries are misses.
    return meta?.vector_enabled === false && !meta.expansion_applied && row.keyword_hit === true && row.cosine === undefined
      ? [{ query: row.keyword_relaxed ? relaxedQuery : strictQuery, kind: 'body' }] : [];
  };
  const groups = new Map<string, { witness: LexicalWitness; rows: SearchResult[] }>();
  const selected = new Set<SearchResult>();
  for (const row of rows) for (const witness of witnesses(row)) {
    selected.add(row);
    const key = JSON.stringify(witness);
    const group = groups.get(key) ?? { witness, rows: [] };
    group.rows.push(row); groups.set(key, group);
  }
  const visible = new Map<SearchResult, SearchResult>();
  for (const { witness, rows: group } of groups.values()) {
    const query = witness.query;
    const keywordOpts = { ...opts, ...witness.opts, ...scope, requireSafeChunks: true };
    const kept = await withoutHiddenCitationHits(ctx, { ...p, query, match: 'keyword', __keywordOpts: keywordOpts }, group);
    const byChunk = new Map(kept.map(row => [retrievalRowKey(row), row]));
    for (const row of group) {
      if (visible.has(row)) continue;
      const shown = byChunk.get(retrievalRowKey(row));
      if (shown) { visible.set(row, shown); continue; }
      // Titles and identifier probes are readable membership witnesses too.
      const provenance = retrievalProvenance(row);
      const probe = !provenance && !row.keyword_relaxed ? identifierProbeQuery(operators?.cleanQuery ?? String(p.query ?? '')) : null;
      const probeRows = probe ? await withoutHiddenCitationHits(ctx, { ...p, query: probe, match: 'keyword', __keywordOpts: keywordOpts }, [row]) : [];
      if ((witness.kind === 'title' || !provenance) && await titleWitness(ctx, row, query) || probeRows.length) {
        const [redacted] = await withoutHiddenCitationHits(ctx, p, [row]);
        if (redacted) visible.set(row, redacted);
      }
    }
  }
  const redacted = await withoutHiddenCitationHits(ctx, p, rows.filter(row => !selected.has(row)));
  const otherRows = new Map(redacted.map(row => [retrievalRowKey(row), row]));
  return rows.flatMap(row => { const shown = selected.has(row) ? visible.get(row) : otherRows.get(retrievalRowKey(row)); return shown ? [shown] : []; });
}

/**
 * Paging's positive-only recovery marker is internal. It survives the
 * filtering passes so evidence can apply the original query, then leaves at
 * the last row boundary before projection or serialization.
 */
export function withoutKeywordCandidateMarker(rows: SearchResult[]): SearchResult[] {
  return rows.map(({ __keywordCandidateSuperset: _candidate, ...row }: SearchResult & { __keywordCandidateSuperset?: boolean }) => row);
}
