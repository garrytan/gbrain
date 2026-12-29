/**
 * GBRA-248 W0b: a re-init that fell back to keyless only because no provider
 * key was in reach (a cold GBRAIN_HOME, a container restarted without its
 * key) must not write embedding_disabled over a content database that already
 * carries an embedding identity. It keeps the database's model and width in
 * the file plane instead and says which key to set. Only stored vectors make
 * the identity worth keeping: a database with none (a fresh one, or a keyless
 * brain whose config row holds only the new-install default) still gets
 * embedding_disabled, as does an explicit --no-embedding.
 */
import { readSwitch } from '../core/config-switches.ts';
import { splitProviderModelId } from '../core/model-id.ts';
import type { BrainEngine } from '../core/engine.ts';
import { readPrimaryEmbeddingStores, readStoredEmbeddingIdentity } from '../core/stored-embedding-identity.ts';
import { resolveRecipe } from '../core/ai/model-resolver.ts';
import type { ResolvedAIOptions } from './init.ts';

/** The database identity the file plane keeps. Vectors whose model or width cannot be confirmed keep nothing: embedding_disabled is written as before, and doctor embedding_plane_disagreement points at migrate embeddings --status. */
export interface KeptEmbedding { model: string; dimensions: number }

export async function keptEmbeddingIdentity(engine: BrainEngine, aiOpts: ResolvedAIOptions | undefined, fresh: boolean): Promise<KeptEmbedding | null> {
  if (!aiOpts?.noEmbedding || !aiOpts.implicitKeyless || fresh) return null;
  if (await readSwitch(engine, 'embedding_disabled', false).catch(() => false)) return null;
  let embedded = false;
  for (const table of await readPrimaryEmbeddingStores(engine)) {
    if (await engine.hasStoredVectors(table)) { embedded = true; break; }
  }
  if (!embedded) return null;
  const stored = await readStoredEmbeddingIdentity(engine).catch(() => null);
  const configured = Number(await engine.getConfig('embedding_dimensions').catch(() => null) ?? NaN);
  const agrees = stored?.model && (!Number.isFinite(configured) || configured === stored.dimensions);
  return agrees ? { model: stored!.model!, dimensions: stored!.dimensions } : null;
}

/**
 * #9451: an init that resolved an embedding model clears embedding_disabled and records the model and width in the
 * database plane too. assertInitEmbeddingIdentity already refused when stored vectors belong to another model, so only a
 * brain with no vectors (or the same model) gets here.
 */
export async function recordInitEmbedding(engine: BrainEngine, model: string, dimensions: number): Promise<void> {
  await engine.unsetConfig('embedding_disabled');
  await engine.setConfig('embedding_model', model);
  await engine.setConfig('embedding_dimensions', String(dimensions));
}

/** The notice init prints instead of the deferred-setup hint when it kept the database's identity. */
export function keptEmbeddingNotice(kept: KeptEmbedding): string {
  let key = 'the provider API key';
  try { key = resolveRecipe(splitProviderModelId(kept.model).provider !== null ? kept.model : `openai:${kept.model}`).recipe.auth_env?.required?.[0] ?? key; } catch { /* unknown provider: generic wording */ }
  return `  Embedding: kept this database's ${kept.model} (${kept.dimensions}d) instead of disabling embeddings; no provider key was found. Set ${key}, then run gbrain embed --stale to embed pages written meanwhile.`;
}
