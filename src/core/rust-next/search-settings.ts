/**
 * The search settings of a rust-next brain, whether its owner's briefs have his private notes, and how long its request log is kept. They have the names that the other engines keep in the brain's config table, and are in config.json here,
 * under `search`, `context` and `cycle`. A value that means nothing is an error: a mistyped "off" would go on spending money.
 */
import type { GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { DEFAULT_MCP_LOG_RETENTION_DAYS, mcpLogRetentionRefusal, parseMcpLogRetentionDays } from '../mcp-request-log-retention.ts';
import { rerankerReadiness } from '../ai/reranker-readiness.ts';
import { isSearchMode, loadOverridesFromConfig, parseBoolKnob, resolveSearchMode, SEARCH_MODES, type ResolvedSearchKnobs, type SearchKeyOverrides } from '../search/mode.ts';
import { CR_MODES } from '../types.ts';

interface Rule { must: string; example: string; /** The value as it is kept, or undefined if it means nothing. */ read: (value: string) => string | number | boolean | undefined }

/** Whether GBrain can call `model` as a reranker once its key is there. */
export const isReranker = (model: string): boolean => {
  const r = rerankerReadiness(model, {});
  return r.recipeKnown && r.hasTouchpoint && r.modelListed && r.modelId !== '';
};
const yesNo: Pick<Rule, 'must' | 'read'> = { must: 'true or false', read: parseBoolKnob };
const count: Pick<Rule, 'must' | 'read'> = { must: 'a whole number above 0', read: v => (/^[1-9]\d{0,8}$/.test(v.trim()) ? Number(v) : undefined) };
const oneOf = (names: readonly string[], also: (v: string) => boolean = v => names.includes(v)): Pick<Rule, 'must' | 'read'> => ({ must: names.join(', '), read: v => (also(v.trim().toLowerCase()) ? v.trim().toLowerCase() : undefined) });

export const REQUEST_LOG_DAYS = 'cycle.purge.mcp_request_log_retention_days';
const RULES: Readonly<Record<string, Rule>> = {
  'search.mode': { ...oneOf(SEARCH_MODES, isSearchMode), example: 'balanced' },
  'search.reranker.enabled': { ...yesNo, example: 'false' },
  'search.reranker.model': { must: 'a reranker GBrain knows, as provider:model', example: 'voyage:rerank-3-lite', read: v => (isReranker(v.trim()) ? v.trim() : undefined) },
  'search.reranker.top_n_in': { ...count, example: '25' },
  'search.reranker.timeout_ms': { ...count, example: '5000' },
  'search.contextual_retrieval': { ...oneOf(CR_MODES), example: 'title' },
  'search.contextual_retrieval_disabled': { ...yesNo, example: 'true' },
  'context.private_notes': { ...yesNo, example: 'false' },
  'cycle.purge.mcp_request_log_retention_days': { must: 'a whole number of days from 30 to 3650, or off', example: String(DEFAULT_MCP_LOG_RETENTION_DAYS), read: v => (mcpLogRetentionRefusal(v) === null ? parseMcpLogRetentionDays(v) ?? 'off' : undefined) },
};
export const PRIVATE_NOTES = 'context.private_notes';
export const SEARCH_SETTINGS = Object.keys(RULES);

/** The value of a setting as config.json keeps it. */
export function readSetting(key: string, value: string): { value: string | number | boolean } | { problem: string; example: string } {
  const rule = RULES[key]!;
  const read = rule.read(value);
  return read === undefined ? { problem: `${key} must be ${rule.must} (got '${value}').`, example: rule.example } : { value: read };
}

/** What config.json has of them, by the names of the settings. */
export function givenSettings(config: GBrainConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SEARCH_SETTINGS) {
    const value = key.split('.').reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined), config);
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/** `config` with these settings and none of the others. */
export function withSettings<T extends GBrainConfig>(config: T, settings: Record<string, unknown>): T {
  const all = structuredClone(config) as unknown as Record<string, unknown>;
  for (const key of SEARCH_SETTINGS) {
    const path = key.split('.'), leaf = path.pop()!, value = settings[key];
    let at: Record<string, unknown> | undefined = all;
    for (const part of path) at = at?.[part] === undefined && value === undefined ? undefined : at && ((at[part] ??= {}) as Record<string, unknown>);
    if (at && value === undefined) delete at[leaf]; else if (at) at[leaf] = value;
  }
  return all as unknown as T;
}

const checked = (key: string, given: unknown) => {
  const read = readSetting(key, String(given));
  if ('problem' in read) throw opError('config_error', read.problem, `Correct it with \`gbrain config set ${key} ${read.example}\`, or take it out with \`gbrain config unset ${key}\`.`);
  return read.value;
};

/** On unless the owner turned it off. */
export const privateNotes = (config: GBrainConfig): boolean => checked(PRIVATE_NOTES, givenSettings(config)[PRIVATE_NOTES] ?? true) === true;

/** The settings in effect, with what the search mode says about the rest. `search_rerank` stands above them, for one command. */
export function searchSettings(config: GBrainConfig, only?: { reranker: string }): { knobs: ResolvedSearchKnobs; overrides: SearchKeyOverrides } {
  const settings: Record<string, string> = {};
  // How long the request log is kept changes no answer, so a wrong value there stops none. The log then deletes nothing.
  for (const [key, given] of Object.entries(givenSettings(config))) if (key !== REQUEST_LOG_DAYS) settings[key] = String(checked(key, given));
  const overrides = { ...loadOverridesFromConfig(settings), ...(only ? { reranker_enabled: true, reranker_model: only.reranker } : {}) };
  return { knobs: resolveSearchMode({ mode: settings['search.mode'], overrides }), overrides };
}
