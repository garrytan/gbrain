/** The explain_target trace cut for a remote (or `--as`) reader; used by ops/search.ts finishExplainTarget. */
import type { OperationContext } from '../ops/contract.ts';
import type { SearchResult } from '../types.ts';
import { appliesHiddenCitationPolicy } from './private-visibility.ts';
import { hiddenCitationCut, withoutHiddenCitationHits } from './evidence.ts';
import { hiddenCutTrace, type TargetTrace } from './explain-target.ts';

/**
 * The target page is not among the rows a remote (or `--as`) reader gets, yet the trace saw it at a stage before the limit
 * slice: a hit only a hidden bullet made can be lost there (limit, dedup, rerank, token budget) before the hidden-citation
 * filter ever sees it, so the trace would read as held where an absent word reads as not retrieved. The page's own chunks
 * run through that filter: any chunk it drops or rewrites means the trace cannot be told from a hidden match, so it is
 * cut. A returned page is checked too: its public chunk can come back while a hidden bullet in another chunk made an arm
 * hit that dedup or the limit dropped. A page whose chunks pass whole keeps its trace. Fails closed: a read that throws
 * counts as held.
 */
async function targetHeldByHiddenText(ctx: OperationContext, p: Record<string, unknown>, trace: TargetTrace, results: readonly SearchResult[]): Promise<boolean> {
  if (!trace.observations.some(o => o.present)) return false;
  try {
    const chunks = await ctx.engine.getChunks(trace.target.slug, { ...(trace.target.sourceId ? { sourceId: trace.target.sourceId } : {}), requireSafeChunks: appliesHiddenCitationPolicy(ctx) });
    const rows = chunks.map(c => ({ slug: trace.target.slug, page_id: c.page_id, title: '', type: 'note', chunk_text: c.chunk_text, chunk_source: c.chunk_source, chunk_id: c.id, chunk_index: c.chunk_index, score: 0, stale: false, keyword_hit: true }) as SearchResult);
    const kept = await withoutHiddenCitationHits(ctx, { ...p }, rows);
    return kept.length !== rows.length || kept.some((r, i) => r.chunk_text !== rows[i].chunk_text);
  } catch {
    return true;
  }
}

/** The trace a remote (or `--as`) reader may read: cut when the filter cut rows from the call or the target's own text. */
export async function readerTrace(ctx: OperationContext, p: Record<string, unknown>, trace: TargetTrace, results: readonly SearchResult[]): Promise<TargetTrace> {
  const cut = appliesHiddenCitationPolicy(ctx) && (hiddenCitationCut(p) || await targetHeldByHiddenText(ctx, p, trace, results));
  return cut ? hiddenCutTrace(trace, results) : trace;
}
