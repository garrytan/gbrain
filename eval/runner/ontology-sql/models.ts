/**
 * Models for the ontology-sql category, one list the runner, the AO route profile and test/eval/model-defaults.test.ts
 * all read (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md, "Arms").
 *
 * Every arm sends the same fixed reasoning setting for a model (plan F10): the agent loop, NVIDIA's one-shot control
 * and every Auto-Ontology role go through this table, the AO roles by way of the metering proxy's AO route profile,
 * which injects it into each translated request.
 */

export const MODELS_UNDER_TEST = ['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'] as const;
export type ModelUnderTest = typeof MODELS_UNDER_TEST[number];

/** GB+ (C2's prompt plus gbrain's tools), the BIRD no-evidence run and the as-shipped sensitivity row run on Opus only. */
export const CONFIRMATORY_MODEL: ModelUnderTest = 'claude-opus-5-5';

/** Builds Auto-Ontology's ontology once per database; the ontology is then reused by every reader model. */
export const ONTOLOGY_BUILDER_MODEL = 'claude-opus-5-5';

/** Auto-Ontology's helper (NON_REASONING) role as NVIDIA's own code ships it; only in the Opus sensitivity row (system-internal). */
export const AO_AS_SHIPPED_HELPER_MODEL = 'claude-sonnet-5-5';

/** Voyage models that replace NVIDIA's Nemotron embedder and reranker for Auto-Ontology (system-internal replacements). */
export const AO_EMBED_MODEL = 'voyage-4-large';
export const AO_EMBED_DIMENSIONS = 2048;
export const AO_RERANK_MODEL = 'rerank-2.5';

/** BEAM lane: the harness's protocol-fixed judge and the per-row cross-family co-judges (never the row's own family, never particle-1). */
export const BEAM_PROTOCOL_JUDGE = 'gemini-3.5-flash';
export const BEAM_CO_JUDGE_FOR: Record<ModelUnderTest, string> = {
  'claude-opus-5-5': 'gpt-6.2-sol',
  'gpt-6.2-sol': 'claude-opus-5-5',
  'particle:particle-1': 'claude-opus-5-5',
};

/** The blind model panel that labels each judge's 100 check outputs (R131; less the judge's own model, majority vote). */
export const JUDGE_CHECK_PANEL = ['gemini-4-neon', 'gemini-4-carbon', 'gpt-6.2-astra', 'claude-opus-5-5'] as const;

export type ReasoningSetting =
  | { provider: 'anthropic'; note: 'Claude 5 thinks by default; max_tokens gets withThinkingRoom' }
  | { provider: 'openai'; reasoning_effort: 'medium' }
  | { provider: 'particle'; reasoning_effort: 'high' };

export const REASONING_SETTING: Record<ModelUnderTest, ReasoningSetting> = {
  'claude-opus-5-5': { provider: 'anthropic', note: 'Claude 5 thinks by default; max_tokens gets withThinkingRoom' },
  'gpt-6.2-sol': { provider: 'openai', reasoning_effort: 'medium' },
  'particle:particle-1': { provider: 'particle', reasoning_effort: 'high' },
};
