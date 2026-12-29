/**
 * GBRA-1974: a page's embedding effect also embeds the facts saved with that page.
 *
 * A coordinated save projects the page's facts table into `facts` inside its publication transaction, where no provider
 * call may run, so those rows start without a vector. The dream cycle's extract_facts phase then finds the page in sync
 * and returns before it embeds anything. This is the step that gives them one, right after the save.
 */
import type { BrainEngine } from '../engine.ts';
import { keptEmbedVectors } from '../ai/embed-batch-plan.ts';
import { isEmbeddingZeroNormError } from '../ai/embedding-guard.ts';
import { withAIInvocationPreflight } from '../ai/invocation-guard.ts';
import { estimateTokens } from '../chunkers/token-estimate.ts';
import { embedBatch } from '../embedding.ts';
import { readFactsEmbeddingDim } from '../embedding-dim-check.ts';
import { resolveMaxChunkTokens } from '../embedding-input-limit.ts';
import { effectsWithFactsToEmbed, listPageFactsWithoutEmbedding, lockFactsForInstall } from '../facts/embedding-identity.ts';
import { acquireFactBackfillLease, acquirePageEmbeddingLease, factBackfillLeaseUnavailable, pageEmbeddingLeaseUnavailable } from '../page-embedding-lease.ts';
import type { FactEmbeddingInstall } from '../engine-members/part7-facts.ts';
import type { PersistenceEffect } from './effect-model.ts';

/** Facts one provider call carries, as in `gbrain embed --stale --facts`. */
const PAGE_FACT_BATCH = 100;
/**
 * Facts one effect embeds, newest first. The page's own text and every later effect wait behind this one, and a facts
 * table can hold thousands of rows without a vector: those past the bound are left to `gbrain embed --stale --facts`,
 * upkeep and the page's next save.
 */
export const PAGE_FACTS_PER_EFFECT = 500;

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
  /** Sends one provider call after `beforeCall`; the effect worker also records on its attempt that the call may have been paid (#12167). */
  send?: <T>(preflight: () => Promise<void>, call: () => Promise<T>) => Promise<T>;
  /** Runs before each wait for a fact backfill batch: renews the effect's claim. */
  whileWaiting: () => Promise<void>;
  /** Runs inside the install transaction: the effect still owns its claim and its source. */
  assertOwned: (tx: BrainEngine) => Promise<void>;
}

/** Embeds the page's facts that have no current vector, up to `PAGE_FACTS_PER_EFFECT`, each text once; returns how many it installed. */
export async function embedPageFacts(engine: BrainEngine, effect: PersistenceEffect, page: { id: number; slug: string }, opts: PageFactEmbeddingOpts): Promise<number> {
  const target = await factEmbeddingTarget(engine, opts.signature);
  if (!target) return 0;
  const { model, dims, columnType } = target;
  const maxTokens = resolveMaxChunkTokens();
  let installed = 0;
  let beforeId: string | null = null;
  const next = (limit: number) => listPageFactsWithoutEmbedding(engine, { sourceId: effect.source_id, slug: page.slug, model, dims, beforeId, limit });
  if (!(await next(1)).length) return 0;
  // The effect of another save of this page reads the same facts: it waits here, and finds them embedded.
  await using lease = await acquirePageEmbeddingLease(engine, page.id, { signal: opts.signal, whileWaiting: opts.whileWaiting });
  if (lease.busy) throw pageEmbeddingLeaseUnavailable(page.id, false);
  // A backfill batch that started before this effect may be sending the same facts: read them again once it is done.
  // One that starts later leaves them to this effect.
  const backfill = await acquireFactBackfillLease(engine, effect.source_id, { signal: opts.signal, whileWaiting: opts.whileWaiting });
  await backfill[Symbol.asyncDispose]();
  if (backfill.busy) throw factBackfillLeaseUnavailable(effect.source_id, false);
  for (let read = 0; read < PAGE_FACTS_PER_EFFECT; read += PAGE_FACT_BATCH) {
    const batch = await next(PAGE_FACT_BATCH);
    if (!batch.length) break;
    beforeId = batch[batch.length - 1]!.id;
    const rows = batch.filter(row => estimateTokens(row.fact) <= maxTokens);
    if (!rows.length) continue;
    const texts = rows.map(row => row.fact);
    // #12110: a call that failed in the middle keeps the vectors it paid for, so the retry buys only the rest.
    let failure: unknown;
    const vectors: (Float32Array | null)[] = await (opts.send ?? withAIInvocationPreflight)(opts.beforeCall,
      () => (opts.embedding?.embed ?? embedBatch)(texts, { abortSignal: opts.signal, maxRetries: 0 }))
      .catch((error: unknown) => {
        // #4616: a degenerate vector refuses only its own fact.
        if (isEmbeddingZeroNormError(error) && error.vectors.length === rows.length) return error.vectors;
        const kept = keptEmbedVectors(error, rows.length);
        if (!kept) throw error;
        failure = error;
        return kept;
      });
    const usable = rows.flatMap((row, i) => vectors[i]?.length === dims
      ? [{ id: row.id, fact: row.fact, embedding: `[${Array.from(vectors[i]!).join(',')}]` }] : []);
    if (usable.length) installed += await engine.transaction(async tx => {
      await opts.assertOwned(tx);
      await lease.assertHeld(tx);
      const ready = await lockFactsForInstall(tx, effect.source_id, usable);
      return (await tx.installFactEmbeddings({ sourceId: effect.source_id, incarnation: effect.source_incarnation, model, dims, columnType,
        expect: { model, dims: String(dims) }, signal: opts.signal, rows: ready.map(({ id, version, embedding }) => ({ id, version, embedding })) })).installed;
    });
    if (failure !== undefined) throw failure;
  }
  return installed;
}
