/**
 * What the owner sees about each saved provider key: which key is in use, what may call the provider, and the spending
 * limits in force. Read by the connections API and `gbrain creds`. It answers with names and states, never a key, and
 * works out "in use" with the same code that picks the key (`providerKeySource`).
 */
import { loadConfig, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { getImageOcrModel, getChatFallbackChain, getChatModel, getEmbeddingModelProvenance, getExpansionModel, getMultimodalModel } from './gateway.ts';
import { getGatewayModelSource } from './gateway-model-sources.ts';
import { splitProviderModelId } from '../model-id.ts';
import { getRecipe } from './recipes/index.ts';
import { mergedProviderEnv, providerKeySource, type ProviderKeySource } from './provider-env.ts';
import { ALL_SAVED_KEY_PROVIDERS, firstSavedKeys, savedKeyCanGoFirst, savedKeyReason, savedKeyStatuses, savedProviderKeys, savedServiceKey, SERVICE_KEY_PROVIDERS, type SavedKeyProvider, type SavedKeyState, type SavedKeyStatus } from './saved-provider-keys.ts';

type Env = Record<string, string | undefined>;
export type KeyInUse = 'environment' | 'config_file' | 'saved' | 'none';
export type SavedKeySwitch = 'none' | 'on' | 'off' | 'removed' | 'expired' | 'unavailable';
export interface KeyUse { feature: 'search_index' | 'images' | 'image_text' | 'query_expansion' | 'chat' | 'chat_fallback' | 'ranking' | 'duplicate_search'; model: string }
/** `usd` null means no limit. */
export interface SpendingLimit { label: string; usd: number | null; per: string; setting: string }

export interface ProviderKeyReport {
  provider: string;
  display_name: string;
  key_in_use: KeyInUse;
  env_var_name: string | null;
  saved_key: SavedKeySwitch;
  saved_key_note: string | null;
  /** Whether a key saved now with `use_first` would be used before the server's own. */
  saved_key_can_go_first: boolean;
  /** The saved key is marked to go first. It stays marked while it is off or expired; `key_in_use` says what is used. */
  saved_key_first: boolean;
  /** While the saved key is in use: the server's own key, which is used again once the saved one is removed, switched off or expired. */
  fallback_key: Exclude<KeyInUse, 'saved'>;
  fallback_env_var_name: string | null;
  used_for: KeyUse[];
  background_jobs: Array<{ name: string; label: string }>;
  /** 'all': any source may cause a call. null: a key outside AI calls. */
  sources: 'all' | null;
  spending_limits: SpendingLimit[];
}

/** Queued jobs that can call a provider, by what they call it for. test/saved-provider-keys.test.ts keeps this in step with GATEWAY_REFRESH_JOB_NAMES. */
export const PAID_JOB_LABELS: Record<'search_index' | 'chat', Record<string, string>> = {
  search_index: {
    embed: 'Make new and changed pages searchable by meaning',
    'embed-backfill': 'Make older pages searchable by meaning',
    'embed-catch-up': 'Catch up on pages that are not searchable by meaning yet',
    'connector-sync': 'Bring in new items from connected apps',
    'connector-sync-account': 'Bring in new items from another account of a connected app',
    contextual_reindex_per_chunk: 'Rebuild the search index with more context',
    'autopilot-cycle': 'Regular upkeep of the brain',
  },
  chat: {
    'facts-absorb': 'Pull facts out of new pages',
    extract_facts: 'Pull facts out of pages during upkeep',
    'extract-conversation-facts': 'Pull facts out of conversations',
    'extract-atoms-drain': 'Pull short ideas out of pages',
    'extract-takes-from-pages': 'Pull opinions out of pages',
    chronicle_extract: 'Pull dated events out of pages',
    loops_extract: 'Find promises and open questions in email',
    synthesize: 'Write summaries of conversations',
    patterns: 'Look for patterns across notes',
    contextual_reindex_per_chunk: 'Rebuild the search index with more context',
    subagent: 'Run a helper agent you started',
    'autopilot-cycle': 'Regular upkeep of the brain',
  },
};

const fileConfig = (): GBrainConfig | null => {
  try { return loadConfig(); } catch { return null; } // silent-read-ok: a config that can't be read supplies no key, as for the calls themselves
};

const isService = (p: SavedKeyProvider): p is SavedKeyProvider & { provider: 'exa' | 'github' } => SERVICE_KEY_PROVIDERS.some(s => s.provider === p.provider);

function sourceOf(p: SavedKeyProvider, env: Env, cfg: GBrainConfig | null): ProviderKeySource {
  if (isService(p)) {
    if (env[p.env]?.trim()) return { kind: 'env', variable: p.env, shadows_config: false };
    return savedServiceKey(p.provider) ? { kind: 'saved', variable: p.env, credential_id: `${p.provider}:default` } : { kind: 'missing', variable: p.env };
  }
  return providerKeySource(cfg, env, p.env, savedProviderKeys(), firstSavedKeys());
}

const IN_USE = { env: 'environment', config: 'config_file', saved: 'saved', missing: 'none' } as const satisfies Record<ProviderKeySource['kind'], KeyInUse>;
const SWITCH: Record<SavedKeyState, SavedKeySwitch> = {
  none: 'none', usable: 'on', waiting: 'off', declined: 'off', off: 'off', removed: 'removed', expired: 'expired', redirected: 'unavailable',
  other_brain: 'unavailable', brain_unclear: 'unavailable', config_unreadable: 'unavailable', unreadable: 'unavailable',
};

/** "OPENAI_API_KEY" or "openai_api_key in config.json" when such a key wins over a saved one, else null. */
function winner(source: ProviderKeySource): string | null {
  if (source.kind === 'env') return source.variable;
  return source.kind === 'config' ? `${source.config_key} in config.json` : null;
}

const find = (provider: string): SavedKeyProvider | undefined => ALL_SAVED_KEY_PROVIDERS.find(p => p.provider === provider);

/** After a save: which other key is still in use, or why the new one is not. Null when the saved key is in use. */
export function savedKeyWarning(provider: string, env: Env = process.env): string | null {
  const p = find(provider);
  if (!p) return null;
  const other = winner(sourceOf(p, env, fileConfig()));
  if (other) return `Saved, but ${other} is in use.`;
  return savedKeyReason(statusOf(provider));
}

const SERVICE_SAVED: Readonly<Record<string, string>> = {
  exa: 'GBrain now searches the web with it when you run gbrain dedupe with --exa and dedupe.exa is on. To stop that and keep the key: gbrain creds use exa off',
  github: 'A GitHub source reads with it once you allow that source. To see which repositories one would read, and decide: gbrain creds use github on --source <id>',
};

/** The line `gbrain creds set` prints: the warning, or that GBrain now spends with the key and how to stop it. */
export function savedKeySavedNotice(provider: string, env: Env = process.env): string {
  return savedKeyWarning(provider, env)
    ?? SERVICE_SAVED[provider] ?? `GBrain now calls ${find(provider)?.name ?? provider} with it, background jobs included. To stop that and keep the key: gbrain creds use ${provider} off`;
}

/** After a removal or a switch: the other key that is in use, or null when none is. `wentFirst`: the saved key had been used before it. */
export function otherKeyInUseNotice(provider: string, env: Env = process.env, wentFirst = false): string | null {
  const p = find(provider);
  const other = p && winner(sourceOf(p, env, fileConfig()));
  return other ? wentFirst ? `GBrain calls ${p!.name} with ${other} again.` : `GBrain still calls ${p!.name} with ${other}.` : null;
}

const statusOf = (provider: string): SavedKeyStatus => savedKeyStatuses(ALL_SAVED_KEY_PROVIDERS).find(s => s.provider === provider)!;

const callsWith = (model: string | null | undefined, envName: string): model is string => {
  const provider = model ? splitProviderModelId(model).provider : null;
  return !!provider && !!getRecipe(provider.trim().toLowerCase())?.auth_env?.required.includes(envName);
};

async function usesOf(p: SavedKeyProvider, cfg: GBrainConfig | null, engine: BrainEngine | undefined): Promise<KeyUse[]> {
  const uses: KeyUse[] = [];
  const add = (feature: KeyUse['feature'], model: string | null | undefined) => { if (callsWith(model, p.env)) uses.push({ feature, model }); };
  const { resolveEffectiveChatModel, resolveEffectiveExpansionModel } = await import('../model-config.ts');
  // A default model follows the keys present, so show what it is once this provider has one.
  const withKey = { ...mergedProviderEnv(cfg, process.env), [p.env]: 'present' };
  const isDefault = (touchpoint: 'chat' | 'expansion', model: string) => ['tier_default', 'fallback', undefined].includes(getGatewayModelSource(touchpoint, model)?.source);
  try {
    const [chat, expansion] = [getChatModel(), getExpansionModel()];
    add('search_index', getEmbeddingModelProvenance());
    add('images', getMultimodalModel());
    add('image_text', getImageOcrModel());
    add('query_expansion', isDefault('expansion', expansion) ? resolveEffectiveExpansionModel(cfg, withKey).model : expansion);
    add('chat', isDefault('chat', chat) ? resolveEffectiveChatModel(cfg, withKey).model : chat);
    for (const model of getChatFallbackChain()) add('chat_fallback', model);
  } catch { /* silent-read-ok: a gateway with no config calls no provider */ }
  if (engine) {
    try {
      const { loadSearchModeConfig, resolveSearchMode } = await import('../search/mode.ts');
      const knobs = resolveSearchMode(await loadSearchModeConfig(engine));
      if (knobs.reranker_enabled) add('ranking', knobs.reranker_model);
    } catch { /* silent-read-ok: the list then omits ranking, which has no background jobs or limits of its own */ }
  }
  return uses;
}

const chatUse = (u: KeyUse) => u.feature === 'chat' || u.feature === 'chat_fallback' || u.feature === 'query_expansion';

function jobsOf(uses: KeyUse[]): ProviderKeyReport['background_jobs'] {
  const jobs = new Map<string, string>();
  const take = (labels: Record<string, string>) => { for (const [name, label] of Object.entries(labels)) jobs.set(name, label); };
  if (uses.some(u => u.feature === 'search_index' || u.feature === 'images')) take(PAID_JOB_LABELS.search_index);
  if (uses.some(chatUse)) take(PAID_JOB_LABELS.chat);
  return [...jobs].map(([name, label]) => ({ name, label }));
}

async function limitsOf(uses: KeyUse[], engine: BrainEngine | undefined): Promise<SpendingLimit[]> {
  if (!engine || uses.length === 0) return [];
  const usd = (n: number): number | null => Number.isFinite(n) ? n : null;
  const limits: SpendingLimit[] = [];
  if (uses.some(u => u.feature === 'search_index')) {
    const [{ readBackfillDailyCapUsd, SPEND_CAP_CONFIG_KEY }, { readEmbedBackfillJobCap }, { resolvePageEmbedCapUsd }, { resolveSpendPosture }] = await Promise.all([
      import('../embed-backfill-submit.ts'), import('../embed-backfill-spend.ts'), import('../page-embedding-budget.ts'), import('../spend-posture.ts')]);
    const uncapped = await resolveSpendPosture(engine) === 'tokenmax';
    limits.push(
      { label: 'Making older pages searchable, for each source', usd: uncapped ? null : usd(await readBackfillDailyCapUsd(engine)), per: 'day', setting: SPEND_CAP_CONFIG_KEY },
      { label: 'Making older pages searchable, for each job', usd: uncapped ? null : usd(await readEmbedBackfillJobCap(engine)), per: 'job', setting: 'embed.backfill_max_usd' },
      { label: 'Making one page searchable', usd: usd(await resolvePageEmbedCapUsd(engine)), per: 'page', setting: 'embed.max_usd_per_page' },
    );
  }
  if (uses.some(chatUse)) {
    const [{ factsDrainSettings }, { readLoopsExtractDailyCap, LOOPS_EXTRACT_MAX_USD_PER_DAY_KEY }, { resolvePageDerivationCapUsd, PAGE_DERIVATION_CAP_KEY }, { chronicleSettings }] = await Promise.all([
      import('../facts/drain.ts'), import('../google/loops-spend.ts'), import('../page-spend.ts'), import('../chronicle/config.ts')]);
    const facts = await factsDrainSettings(engine);
    limits.push(
      { label: 'Pulling facts out of queued pages', usd: facts.dailyBudgetUsd, per: 'day', setting: 'facts.drain_daily_budget_usd' },
      { label: 'Finding promises and open questions in email', usd: (await readLoopsExtractDailyCap(engine)).capUsd, per: 'day', setting: LOOPS_EXTRACT_MAX_USD_PER_DAY_KEY },
      { label: 'Pulling dated events out of one page', usd: (await chronicleSettings(engine)).jobBudgetUsd, per: 'page', setting: 'chronicle.job_budget_usd' },
      { label: 'Pulling facts and summaries out of one page', usd: usd(await resolvePageDerivationCapUsd(engine)), per: 'page', setting: PAGE_DERIVATION_CAP_KEY },
    );
  }
  return limits;
}

function noteFor(status: SavedKeyStatus, source: ProviderKeySource): string | null {
  const other = winner(source);
  if (other && status.state === 'usable') return `Saved, but ${other} is in use.`;
  if (other && (status.state === 'removed' || status.state === 'off' || status.state === 'declined')) return `The saved key is ${status.state === 'removed' ? 'removed' : 'switched off'}. GBrain still calls ${status.name} with ${other}.`;
  return savedKeyReason(status);
}

const reportOf = (p: SavedKeyProvider, source: ProviderKeySource, status: SavedKeyStatus) => ({
  provider: p.provider, display_name: p.name, key_in_use: IN_USE[source.kind], env_var_name: source.kind === 'env' ? source.variable : null,
  saved_key: SWITCH[status.state], saved_key_note: noteFor(status, source),
});

/** Exa is called only by `gbrain dedupe --exa`, and only while dedupe.exa is on. */
async function exaUse(engine: BrainEngine | undefined): Promise<Partial<ProviderKeyReport>> {
  if (!engine) return {};
  const { exaSettings, EXA_COST_PER_QUERY_USD, EXA_RUN_CAP_KEY, EXA_SEARCH_TYPE, EXA_TOTAL_CAP_KEY } = await import('../entities/evidence/exa.ts');
  const settings = await exaSettings(engine, {});
  if (!settings.enabled) return {};
  return {
    used_for: [{ feature: 'duplicate_search', model: `exa:${EXA_SEARCH_TYPE}` }],
    spending_limits: [
      { label: 'Searching the web for duplicate people, in one run', usd: settings.runCap * EXA_COST_PER_QUERY_USD, per: 'run', setting: EXA_RUN_CAP_KEY },
      { label: 'Searching the web for duplicate people, in total', usd: settings.totalCapUsd, per: 'brain', setting: EXA_TOTAL_CAP_KEY },
    ],
  };
}

export async function providerKeyReport(provider: string, env: Env, engine?: BrainEngine): Promise<ProviderKeyReport | null> {
  const p = find(provider);
  if (!p) return null;
  const cfg = fileConfig();
  const source = sourceOf(p, env, cfg);
  const status = statusOf(provider);
  if (isService(p)) return {
    ...reportOf(p, source, status), saved_key_can_go_first: false, saved_key_first: false, fallback_key: 'none', fallback_env_var_name: null,
    used_for: [], background_jobs: [], sources: null, spending_limits: [], ...(p.provider === 'exa' ? await exaUse(engine) : {}),
  };
  const fallback = source.kind === 'saved' ? providerKeySource(cfg, env, p.env, {}, {}) : null;
  const used_for = await usesOf(p, cfg, engine);
  return {
    ...reportOf(p, source, status),
    saved_key_can_go_first: savedKeyCanGoFirst(p.env), saved_key_first: status.first,
    fallback_key: fallback && fallback.kind !== 'saved' ? IN_USE[fallback.kind] : 'none', fallback_env_var_name: fallback?.kind === 'env' ? fallback.variable : null,
    used_for, background_jobs: jobsOf(used_for), sources: 'all', spending_limits: await limitsOf(used_for, engine),
  };
}
