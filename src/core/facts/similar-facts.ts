/**
 * The facts a `remember` reply names beside the one it saved. GBrain ends no fact because another one reads like it: both
 * stay, and the caller's agent, which knows what the user meant, passes `replaces` when one of these is no longer true.
 *
 * Candidates are active facts about the same entity, under the caller's own recall policy (search/fact-relevance.ts), so
 * a reply never names a fact its caller could not recall. They rank by the vector the save already stored, or by shared
 * words on a brain without an embedding model: no provider call. A remote caller gets third-party text quoted, as recall
 * gives it (`untrusted`). Advisory: a failed or slow read names none, and the save stands.
 */
import type { BrainEngine } from '../engine.ts';
import { getEmbeddingModel, isAvailable } from '../ai/gateway.ts';
import { slugUnderBoundPrefixes } from '../ops/context.ts';
import { boundedReads } from '../persistence/bounded-reads.ts';
import type { ClaimPhaseClock } from '../persistence/claim-phase.ts';
import { collectFactCandidates, FACTS_ARM_COSINE_MIN, scoreFactCandidates, type FactPoolScope } from '../search/fact-relevance.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import { quoteFacts } from '../search/transcript-quote.ts';
import { parseEmbedding } from '../utils.ts';

export interface SimilarFact { fact_id: string; fact: string; valid_from: string | null }

export const SIMILAR_FACTS_MAX = 5;
const POOL_DEPTH = 100;
const TEXT_MAX = 300;

/** The claim without the entity's own name, which every fact about it shares. */
function claimWords(fact: string, entitySlug: string): string {
  const names = new Set(entitySlug.split('/').at(-1)!.toLowerCase().split('-'));
  return fact.replace(/[\p{L}\p{N}]+/gu, word => (names.has(word.toLowerCase()) ? ' ' : word));
}

export async function findSimilarFacts(sourceEngine: BrainEngine, saved: { id: number; sourceId: string; fact: string; entitySlug: string },
  scope: Omit<FactPoolScope, 'sourceId' | 'sourceIds'>, opts: { slugPrefixes?: readonly string[] | null; memberPage?: string | null; untrusted: boolean }, clock?: ClaimPhaseClock): Promise<SimilarFact[]> {
  try {
    const engine = boundedReads(sourceEngine, clock);
    const pool = { ...scope, sourceIds: [saved.sourceId] };
    const [row] = await engine.executeRaw<{ embedding: unknown; embedding_model: string | null }>(
      'SELECT embedding, embedding_model FROM facts WHERE id = $1 AND source_id = $2', [saved.id, saved.sourceId]);
    const embedding = row?.embedding_model && isAvailable('embedding') && row.embedding_model === getEmbeddingModel() ? parseEmbedding(row.embedding) : null;
    const claim = claimWords(saved.fact, saved.entitySlug);
    const found = await collectFactCandidates(engine, claim, pool, embedding, {
      depth: { keyword: POOL_DEPTH, cosine: POOL_DEPTH, entity: POOL_DEPTH }, cosineForAll: true, distinctiveTerms: true,
      filters: { entities: [{ sourceId: saved.sourceId, slug: saved.entitySlug }] }, resolvedEntity: { source_id: saved.sourceId, slug: saved.entitySlug },
    });
    const close = scoreFactCandidates(claim, found.candidates, found.terms, found.stems, found.literal)
      .filter(s => (s.matched > 0 || s.cosine >= FACTS_ARM_COSINE_MIN) && Number(s.candidate.id) < saved.id // saved before this one, so a repeated request names the same
        // A member's save replaces facts on its own member page only, so it hears of no other.
        && (!opts.memberPage || s.candidate.source_markdown_slug === opts.memberPage)
        && (!opts.slugPrefixes || !s.candidate.source_markdown_slug || slugUnderBoundPrefixes(opts.slugPrefixes, s.candidate.source_markdown_slug)))
      .map(s => s.candidate);
    const current = await applySlotEnds(engine, pool, close, { activeOnly: true });
    const named = current.slice(0, SIMILAR_FACTS_MAX).map(c => ({ ...c, fact: c.fact.length > TEXT_MAX ? `${c.fact.slice(0, TEXT_MAX - 1)}…` : c.fact }));
    return (opts.untrusted ? await quoteFacts(engine, named, true) : named).map(c => ({ fact_id: String(c.id), fact: c.fact,
      valid_from: c.valid_from ? new Date(c.valid_from).toISOString() : null }));
  // silent-read-ok: advisory list on a reply whose fact is already committed; a failed read names no similar fact
  } catch { // capability-refusal-ok: the reply leaves the list out on an engine without the raw fact read
    return [];
  }
}
