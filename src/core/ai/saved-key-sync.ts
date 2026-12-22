/**
 * Keeps a configured gateway on the saved keys the vault holds now, so saving, replacing or removing one needs no
 * restart. The gateway checks on every access (one stat). Only values that came from the vault are touched: a key the
 * gateway got from the environment, config.json or the brain's settings stays.
 */
import { loadConfig, type GBrainConfig } from '../config.ts';
import { mergedProviderEnv } from './provider-env.ts';
import { SAVED_KEY_PROVIDERS, savedKeysRevision, savedProviderKeys } from './saved-provider-keys.ts';
import type { AIGatewayConfig } from './types.ts';

export interface SavedKeySnapshot {
  revision: string;
  /** The saved keys the gateway's env carries, by env name. */
  applied: Record<string, string>;
  /** A key changed since the default models were resolved, so they may name a provider that is gone. */
  modelsStale: boolean;
}

interface SyncedGateway { config: AIGatewayConfig | null; modelCache: Map<string, unknown>; savedKeys: SavedKeySnapshot | null }

export function savedKeySnapshot(env: Record<string, string | undefined> | undefined, modelsStale = false): SavedKeySnapshot {
  const saved = savedProviderKeys();
  return {
    revision: savedKeysRevision(),
    applied: Object.fromEntries(Object.entries(saved).filter(([name, value]) => env?.[name] === value)),
    modelsStale,
  };
}

export function syncSavedProviderKeys<S extends SyncedGateway>(state: S): S {
  if (!state.config || !state.savedKeys || state.savedKeys.revision === savedKeysRevision()) return state;
  let cfg: GBrainConfig | null = null;
  try { cfg = loadConfig(); } catch { /* silent-read-ok: an unreadable config supplies no key, and a key the gateway already took from it stays */ }
  const next = mergedProviderEnv(cfg, process.env);
  const env = { ...state.config.env };
  let changed = false;
  for (const { env: name } of SAVED_KEY_PROVIDERS) {
    const current = env[name];
    if (current && current !== state.savedKeys.applied[name]) continue;
    if (current === next[name]) continue;
    if (next[name]) env[name] = next[name];
    else delete env[name];
    changed = true;
  }
  const modelsStale = state.savedKeys.modelsStale || changed;
  state.savedKeys = savedKeySnapshot(env, modelsStale);
  if (!changed) return state;
  state.config = { ...state.config, env };
  state.modelCache.clear();
  return state;
}
