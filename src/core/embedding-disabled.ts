/**
 * Is this brain keyless by choice (`init --no-embedding`)? One predicate for
 * every consumer that must stop recommending embedding work on such a brain
 * (doctor, onboard, features, jobs): the file-plane `embedding_disabled`
 * sentinel, or the DB-plane row init also writes. Never throws.
 */
import { readSwitch } from './config-switches.ts';
import { loadConfig, type GBrainConfig } from './config.ts';
import type { BrainEngine } from './engine.ts';

let readConsumerConfig: ((engine: BrainEngine) => GBrainConfig | undefined) | null = null;

/**
 * persistence/service.ts registers its consumer-config reader as it loads. A
 * process that never loaded it runs no persistence consumer, so a read-only
 * command (search, query) never pays for that module graph here.
 */
export function registerPersistenceConsumerConfig(read: (engine: BrainEngine) => GBrainConfig | undefined): void {
  readConsumerConfig = read;
}

export async function embeddingsDisabled(engine?: { getConfig(key: string): Promise<string | null> } | null, onReadFailure = false): Promise<boolean> {
  try {
    if (loadConfig()?.embedding_disabled === true) return true;
  } catch { /* unreadable config: fall through to the DB plane */ }
  if (!engine) return false;
  try {
    return await readSwitch(engine, 'embedding_disabled', false);
  } catch {
    return onReadFailure;
  }
}

/**
 * The guard for a route that would send brain text to the embedding provider:
 * embeddingsDisabled, except that a DB-plane read that fails answers true, so
 * an unknown policy never sends text out.
 */
export function embeddingSendBlocked(engine?: { getConfig(key: string): Promise<string | null> } | null): Promise<boolean> {
  return embeddingsDisabled(engine, true);
}

/**
 * May a fact write send its text to the embedding provider? No when the
 * effective config disables embedding (the caller's config, else the config
 * this process's persistence consumer prepares with) or the brain itself does
 * (file or DB plane). A brain keyless by choice never sends fact text to a
 * provider, even when a key sits in the environment. Never throws.
 */
export async function factEmbeddingDisabled(engine: BrainEngine | null | undefined, config?: GBrainConfig | null): Promise<boolean> {
  let effective = config ?? null;
  if (!effective && engine && readConsumerConfig) effective = readConsumerConfig(engine) ?? null;
  if (effective?.embedding_disabled === true) return true;
  return embeddingSendBlocked(engine);
}
