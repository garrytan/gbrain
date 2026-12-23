/** Vectors for the rows extract_facts is about to insert from a page's facts fence. */
import { embed, getEmbeddingDimensions, getEmbeddingModel, isAvailable } from '../ai/gateway.ts';
import { EmbedSkipMarkedError, sendIfUnmarked } from '../embed-skip-guard.ts';
import { embeddingSendBlocked } from '../embedding-disabled.ts';
import type { BrainEngine } from '../engine.ts';
import { factsFromMarkedPages } from '../engine-sql/marked-origin.ts';
import type { FenceExtractedFact } from '../facts/extract-from-fence.ts';

/** #13533: the rows taken from a page marked `embed_skip`. */
export async function factsNeverSent(db: BrainEngine, sourceId: string, facts: readonly FenceExtractedFact[]): Promise<Set<FenceExtractedFact>> {
  const marked = await factsFromMarkedPages(db, sourceId, facts);
  return new Set(facts.filter((_, i) => marked.has(i)));
}

/**
 * v0.35.4 (D-CDX-3): batch-embed new rows before insert so consolidate's cosine clustering and find_trajectory's
 * drift_score see them. Rows updated in place keep their vectors: the claim text is unchanged. Falls open without an
 * embedding provider, with a warning. When a page is marked while the batch is on its way out, `plan.neverSent` is read
 * again and only the rest is sent.
 */
export async function embedNewFacts(
  engine: BrainEngine, sourceId: string, slug: string,
  plan: { toInsert: FenceExtractedFact[]; neverSent: Set<FenceExtractedFact> }, warnings: string[], signal?: AbortSignal,
): Promise<void> {
  for (;;) {
    const toSend = plan.toInsert.filter(f => !plan.neverSent.has(f));
    if (toSend.length === 0) return;
    if (!isAvailable('embedding') || await embeddingSendBlocked(engine)) {
      // #2821: same fail-open contract, never silently.
      warnings.push(`${slug}: embedding gateway unavailable — ${toSend.length} fact(s) need embeddings (NULL embeddings won't cluster in consolidate until re-embedded)`);
      return;
    }
    try {
      const embeddingModel = getEmbeddingModel();
      const dimensions = getEmbeddingDimensions();
      // #1972: forward the abort signal so a cancelled cycle's in-flight batch embed is itself abortable.
      const embeddings = await sendIfUnmarked(async () => (await factsNeverSent(engine, sourceId, toSend)).size === 0,
        () => embed(toSend.map(f => f.fact), { abortSignal: signal, embeddingModel, dimensions, inputType: 'document' }));
      if (embeddings.length !== toSend.length || embeddings.some(vector => vector?.length !== dimensions || !vector.every(Number.isFinite))) {
        throw new Error('embedding provider returned an incomplete or invalid fact batch');
      }
      toSend.forEach((fact, i) => {
        fact.embedding = embeddings[i];
        fact.embedding_model = embeddingModel;
      });
      return;
    } catch (err) {
      if (err instanceof EmbedSkipMarkedError) {
        plan.neverSent = await factsNeverSent(engine, sourceId, plan.toInsert);
        continue;
      }
      // #3044: non-fatal, but never silent — the cycle folds warnings into a 'warn' phase status.
      warnings.push(`${slug}: extract_facts batch embed failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  }
}
