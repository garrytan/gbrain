/**
 * Keeps a configured gateway on the saved keys the vault holds now, so saving, replacing or removing one needs no
 * restart. The gateway checks on every access (one stat). Only values that came from the vault are touched: a key the
 * gateway got from the environment, config.json or the brain's settings stays, unless the saved one goes first. Then it
 * comes back (`server_keys`) once the saved one is stopped.
 */
import { loadConfig, type GBrainConfig } from '../config.ts';
import { mergedProviderEnv, serverProviderKeys } from './provider-env.ts';
import { RECIPES } from './recipes/index.ts';
import { firstSavedKeys, SAVED_KEY_PROVIDERS, savedKeysRevision, savedProviderKeys, seenSavedKeys, setRedirectedKeys } from './saved-provider-keys.ts';
import type { AIGatewayConfig } from './types.ts';

export interface SavedKeySnapshot {
  revision: string;
  /** The saved keys the gateway's env carries, by env name. */
  applied: Record<string, string>;
  /** A key changed since the default models were resolved, so they may name a provider that is gone. */
  modelsStale: boolean;
}

interface SyncedGateway { config: AIGatewayConfig | null; modelCache: Map<string, unknown>; savedKeys: SavedKeySnapshot | null }

const gatewayKeys = new Set<string>();
/** Every key a gateway env has held for these providers in this process, as env entries, so a call still in flight scrubs its own from the error. */
export const seenGatewayKeys = (): Record<string, string> => Object.fromEntries([...gatewayKeys].map((key, i) => [`GATEWAY_${i}_API_KEY`, key]));
/** Only for a gateway that is torn down (tests, evals), so its made-up keys don't scrub words from a later one's errors. */
export const forgetGatewayKeys = (): void => gatewayKeys.clear();

/** Taken each time the gateway gets another `env`. */
export function savedKeySnapshot(env: Record<string, string | undefined> | undefined, modelsStale = false): SavedKeySnapshot {
  for (const { env: name } of SAVED_KEY_PROVIDERS) if (env?.[name]) gatewayKeys.add(env[name]!);
  const saved = savedProviderKeys();
  return {
    revision: savedKeysRevision(),
    applied: Object.fromEntries(Object.entries(saved).filter(([name, value]) => env?.[name] === value)),
    modelsStale,
  };
}

/**
 * A gateway config whose saved keys go only to an address this computer's owner set. The native providers already take
 * theirs from the environment and config.json alone; an OpenAI-compatible one (Voyage) also takes an address from the
 * brain's settings, which on a shared brain other people can write, so its saved key is then left out. So is one that
 * was stopped or replaced since the caller read it into `config`.
 */
export function withAllowedSavedKeys(config: AIGatewayConfig): AIGatewayConfig {
  const cfg = fileConfig();
  const names = SAVED_KEY_PROVIDERS.map(p => p.env).filter(name => [...RECIPES.values()].some(r => {
    const address = config.base_urls?.[r.id];
    return r.implementation === 'openai-compatible' && r.auth_env?.required.includes(name) && !!address && address !== cfg?.provider_base_urls?.[r.id];
  }));
  const released = setRedirectedKeys(names);
  const seen = Object.values(seenSavedKeys());
  const fromVault = SAVED_KEY_PROVIDERS.map(p => p.env).filter(name => seen.includes(config.env?.[name] ?? ''));
  const first = config.server_keys ? firstSavedKeys() : {}; // one saved while the caller built `config` is not in it yet
  if (fromVault.length + released.length + Object.keys(first).length === 0) return config;
  const own = { ...ownEnv(cfg), ...config.server_keys, ...first };
  const env = { ...config.env, ...first };
  for (const name of fromVault) {
    if (own[name]) env[name] = own[name];
    else delete env[name];
  }
  for (const name of released) env[name] ??= own[name]; // the caller built this env while the key was still withheld
  return { ...config, env };
}

const ownEnv = (cfg: GBrainConfig | null): Record<string, string> => mergedProviderEnv(cfg, process.env);

function fileConfig(): GBrainConfig | null {
  try { return loadConfig(); } catch { return null; /* silent-read-ok: an unreadable config supplies no key and no address, and a key the gateway already took from it stays */ }
}

export function syncSavedProviderKeys<S extends SyncedGateway>(state: S): S {
  if (!state.config || !state.savedKeys || state.savedKeys.revision === savedKeysRevision()) return state;
  const cfg = fileConfig();
  const own = state.config.server_keys;
  const first = own ? firstSavedKeys() : {};
  const next = { ...ownEnv(cfg), ...own, ...(own ? serverProviderKeys(cfg) : {}), ...first };
  const env = { ...state.config.env };
  let changed = false;
  for (const { env: name } of SAVED_KEY_PROVIDERS) {
    const current = env[name];
    if (current && current !== state.savedKeys.applied[name] && !first[name]) continue;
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
