/**
 * GBRA-1974: a page's embedding effect also embeds the facts saved with that page.
 *
 * A coordinated save projects the page's facts table into `facts` inside its publication transaction, where no provider
 * call may run, so those rows start without a vector. The dream cycle's extract_facts phase then finds the page in sync
 * and returns before it embeds anything. This is the step that gives them one, right after the save.
 */
import type { BrainEngine } from '../engine.ts';
import { isEmbeddingZeroNormError } from '../ai/embedding-guard.ts';
import { withAIInvocationPreflight } from '../ai/invocation-guard.ts';
import { estimateTokens } from '../chunkers/token-estimate.ts';
import { embedBatch } from '../embedding.ts';
import { readFactsEmbeddingDim } from '../embedding-dim-check.ts';
import { resolveMaxChunkTokens } from '../embedding-input-limit.ts';
import { effectsWithFactsToEmbed, listPageFactsWithoutEmbedding } from '../facts/embedding-identity.ts';
import { acquireFactBackfillLease, factBackfillLeaseUnavailable } from '../page-embedding-lease.ts';
import type { FactEmbeddingInstall } from '../engine-members/part7-facts.ts';
import type { PersistenceEffect } from './effect-model.ts';

/** Facts one provider call carries, as in `gbrain embed --stale --facts`. */
const PAGE_FACT_BATCH = 100;

/** What a fact vector must be made with on this brain. */
type FactEmbeddingTarget = Pick<FactEmbeddingInstall, 'model' | 'dims' | 'columnType'>;

/**
 * The fact vectors `signature` (`model:dimensions`) produces, or null when the database expects another model or width:
 * a brain in the middle of a model change is the migration's to finish, and it embeds every fact itself.
 */
async function factEmbeddingTarget(engine: BrainEngine, signature: string): Promise<FactEmbeddingTarget | null> {
  const cut = signature.lastIndexOf(':');
  const model = signature.slice(0, cut);
  const dims = Number(signature.slice(cut + 1));
  if (await engine.getConfig('embedding_model') !== model || Number(await engine.getConfig('embedding_dimensions')) !== dims) return null;
  const shape = await readFactsEmbeddingDim(engine);
  return shape.exists && shape.columnType && shape.dims === dims ? { model, dims, columnType: shape.columnType } : null;
}

/** Of these embedding effects, the ones whose page still has a fact to embed: the bulk no-op settle leaves them to the runner. */
export async function effectsWithPageFactWork(engine: BrainEngine, ids: readonly string[], signature: string): Promise<Set<string>> {
  const target = ids.length ? await factEmbeddingTarget(engine, signature) : null;
  return new Set(target ? await effectsWithFactsToEmbed(engine, { ids, model: target.model, dims: target.dims }) : []);
}

export interface PageFactEmbeddingOpts {
  signature: string;
  signal?: AbortSignal;
  /** The embedder the effect worker was given; `embedBatch` otherwise, which embeds with the model `signature` names. */
  embedding?: { embed: (texts: string[], options?: { abortSignal?: AbortSignal; maxRetries?: number }) => Promise<Float32Array[]> };
  /** Runs before every provider call: renews the effect's claim and re-checks that embedding is on. */
  beforeCall: () => Promise<void>;
  /** Runs before each wait for a fact backfill batch: renews the effect's claim. */
  whileWaiting: () => Promise<void>;
  /** Runs inside the install transaction: the effect still owns its claim and its source. */
  assertOwned: (tx: BrainEngine) => Promise<void>;
}

/** Embeds the page's facts that have no current vector, each text once; returns how many it installed. */
export async function embedPageFacts(engine: BrainEngine, effect: PersistenceEffect, slug: string, opts: PageFactEmbeddingOpts): Promise<number> {
  const target = await factEmbeddingTarget(engine, opts.signature);
  if (!target) return 0;
  const { model, dims, columnType } = target;
  const maxTokens = resolveMaxChunkTokens();
  let installed = 0;
  let afterId = '0';
  const next = (limit: number) => listPageFactsWithoutEmbedding(engine, { sourceId: effect.source_id, slug, model, dims, afterId, limit });
  if (!(await next(1)).length) return 0;
  // A backfill batch that started before this effect may be sending the same facts: read them again once it is done.
  // One that starts later leaves them to this effect.
  const backfill = await acquireFactBackfillLease(engine, effect.source_id, { signal: opts.signal, whileWaiting: opts.whileWaiting });
  await backfill[Symbol.asyncDispose]();
  if (backfill.busy) throw factBackfillLeaseUnavailable(effect.source_id, false);
  for (;;) {
    const batch = await next(PAGE_FACT_BATCH);
    if (!batch.length) return installed;
    afterId = batch[batch.length - 1]!.id;
    const rows = batch.filter(row => estimateTokens(row.fact) <= maxTokens);
    if (!rows.length) continue;
    const texts = rows.map(row => row.fact);
    const vectors: (Float32Array | null)[] = await withAIInvocationPreflight(opts.beforeCall,
      () => (opts.embedding?.embed ?? embedBatch)(texts, { abortSignal: opts.signal, maxRetries: 0 }))
      .catch((error: unknown) => {
        // #4616: a degenerate vector refuses only its own fact.
        if (isEmbeddingZeroNormError(error) && error.vectors.length === rows.length) return error.vectors;
        throw error;
      });
    const usable = rows.flatMap((row, i) => vectors[i]?.length === dims
      ? [{ id: row.id, version: row.version, embedding: `[${Array.from(vectors[i]!).join(',')}]` }] : []);
    if (!usable.length) continue;
    installed += await engine.transaction(async tx => {
      await opts.assertOwned(tx);
      return (await tx.installFactEmbeddings({ sourceId: effect.source_id, incarnation: effect.source_incarnation, model, dims, columnType,
        expect: { model, dims: String(dims) }, signal: opts.signal, rows: usable })).installed;
    });
  }
}
