/**
 * model-pricing.ts — single source of truth for paid cloud CHAT/completion
 * model pricing (USD per 1M tokens, input | output).
 *
 * Every chat-pricing site in the codebase derives its numbers from this table:
 *   - anthropic-pricing.ts          (bare-keyed Anthropic view + estimateMaxCostUsd)
 *   - takes-quality-eval/pricing.ts (curated fail-closed allowlist)
 *   - eval-contradictions/cost-tracker.ts (silent-Haiku-fallback view)
 *   - cross-modal-eval/runner.ts    (multi-provider eval panel)
 *   - skillopt/preflight.ts         (Sonnet-fallback warn-only estimate)
 * The bare-keyed `ANTHROPIC_PRICING` view is itself consumed by budget/budget-tracker.ts
 * and cycle/budget-meter.ts — so those inherit canonical too.
 *
 * The dollar amounts live HERE ONCE — update prices in this file only. Each
 * consumer keeps its own key allowlist and miss-handling policy (fail-closed
 * vs warn-only vs null); this module owns the values, not the policy. Because
 * every other table is DERIVED from this one (not a hand-copied duplicate),
 * cross-table price drift — the kind that left Opus 4.7 at $15/$75 in one table
 * for months — is structurally impossible. test/model-pricing.test.ts pins that:
 * its "drift guard" asserts each derived view still equals canonical (a
 * regression trip-wire if anyone later re-hardcodes a view back into a duplicate)
 * and that the cross-modal panel models are all present in canonical.
 *
 * Prices verified 2026-07-26 against published provider pricing:
 *   - Anthropic: https://platform.claude.com/docs/en/about-claude/models/overview
 *   - OpenAI:    https://openai.com/api/pricing
 *   - Google:    https://ai.google.dev/gemini-api/docs/pricing
 * The dream-budget audit JSONL snapshots the rate per call, so historical
 * estimates stay reproducible even after this table changes.
 *
 * Scope: PAID CLOUD chat models only. Free/local providers (llama-server,
 * zero-cost rerankers) are intentionally absent — callers treat those as
 * zero-cost elsewhere. Embeddings live in embedding-pricing.ts (different unit:
 * per-MTok, char-based).
 */

import { splitProviderModelId } from './model-id.ts';

export interface ModelPricing {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /**
   * #4218 — USD per 1M prompt-cache-READ tokens. Optional: present for rows
   * whose published cache-read pricing is verified (Anthropic, plus Dec 2026
   * frontier Google, OpenAI, DeepSeek, xAI, and Meta entries). Consumers that
   * price cache tokens fall back to the input rate when absent (conservative
   * over-estimate for reads).
   */
  cache_read?: number;
  /**
   * #4218 — USD per 1M prompt-cache-WRITE tokens at the default 5-minute
   * TTL (Anthropic: 1.25x input; the 1h TTL bills 2x and is NOT modeled —
   * gbrain's gateway requests the default TTL unless config overrides it,
   * so 5m is the honest best-effort rate). Fall back to input rate when
   * absent (under-estimate for writes; documented, not silent).
   */
  cache_write?: number;
  /**
   * #6448 item 1 — long-prompt tier. Some providers bill the WHOLE request at
   * higher rates once its prompt exceeds `threshold_tokens` input tokens
   * (Anthropic's long-context pricing: Haiku 5.5 bills 5x on input, cache
   * and output above 100K). `priceAtPromptSize()` selects this tier from the
   * request's total input tokens (cache reads and writes included; they are
   * part of the prompt). Absent when the provider publishes one flat rate.
   */
  long_prompt?: LongPromptTier;
}

/** The rates a request pays once its prompt exceeds `threshold_tokens` (strictly greater). */
export interface LongPromptTier {
  threshold_tokens: number;
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

/**
 * Anthropic's long-context boundary: a prompt of MORE than 100,000 input
 * tokens bills at the long-prompt tier (platform.claude.com/docs/en/about-claude/pricing,
 * checked 2026-10-11). Exactly 100,000 is still the base tier.
 */
export const ANTHROPIC_LONG_PROMPT_THRESHOLD_TOKENS = 100_000;

/** OpenAI's long-context boundary: prompts > 272,000 input tokens bill the whole request at long-context rates (developers.openai.com/api/docs/pricing, verified 2026-12-23). */
const OPENAI_LONG_PROMPT_THRESHOLD_TOKENS = 272_000;

/**
 * The flat rates a request of `inputTokens` prompt tokens pays: the
 * `long_prompt` tier when the prompt exceeds its threshold, else the base
 * row. Returns a tier-free `ModelPricing` so every consumer prices with one
 * `input`/`output`/`cache_*` set and cannot apply the base rate to part of a
 * long prompt. A missing or non-finite size prices at the base tier.
 */
export function priceAtPromptSize(pricing: ModelPricing, inputTokens: number | null | undefined): ModelPricing {
  const tier = pricing.long_prompt;
  if (!tier || typeof inputTokens !== 'number' || !Number.isFinite(inputTokens) || inputTokens <= tier.threshold_tokens) {
    if (!tier) return pricing;
    const { long_prompt: _omit, ...base } = pricing;
    return base;
  }
  return {
    input: tier.input,
    output: tier.output,
    ...(tier.cache_read !== undefined ? { cache_read: tier.cache_read } : {}),
    ...(tier.cache_write !== undefined ? { cache_write: tier.cache_write } : {}),
  };
}

/** Anthropic prompt-cache multipliers (verified 2026-08 against published
 * provider pricing): reads bill 0.1x the base input rate; 5-minute-TTL
 * writes bill 1.25x. Exported so the drift guard can assert every
 * anthropic: row's cache fields stay derived from its input rate. */
export const ANTHROPIC_CACHE_READ_MULT = 0.1;
export const ANTHROPIC_CACHE_WRITE_5M_MULT = 1.25;
function anthro(input: number, output: number, cacheReadMult = ANTHROPIC_CACHE_READ_MULT): ModelPricing {
  return {
    input,
    output,
    cache_read: input * cacheReadMult,
    cache_write: input * ANTHROPIC_CACHE_WRITE_5M_MULT,
  };
}

/**
 * Anthropic's Message Batches API bills every token class (input, output,
 * cache reads and writes, both prompt tiers) at half the synchronous rate
 * (platform.claude.com/docs/en/build-with-claude/batch-processing, checked
 * 2026-11-29). Applied in one place, `pricingForRoute`.
 */
export const ANTHROPIC_BATCH_MULT = 0.5;
export type PricingRoute = 'sync' | 'batch';

/** The rates a request pays on `route`: the batch route halves every rate of the row, long-prompt tier included. */
export function pricingForRoute(pricing: ModelPricing, route: PricingRoute): ModelPricing {
  if (route === 'sync') return pricing;
  const half = (n: number | undefined) => (n === undefined ? undefined : n * ANTHROPIC_BATCH_MULT);
  const scale = <T extends { input: number; output: number; cache_read?: number; cache_write?: number }>(row: T): T => ({
    ...row,
    input: row.input * ANTHROPIC_BATCH_MULT,
    output: row.output * ANTHROPIC_BATCH_MULT,
    ...(row.cache_read !== undefined ? { cache_read: half(row.cache_read) } : {}),
    ...(row.cache_write !== undefined ? { cache_write: half(row.cache_write) } : {}),
  });
  return { ...scale(pricing), ...(pricing.long_prompt ? { long_prompt: scale(pricing.long_prompt) } : {}) };
}

/** Per-model cache-read multiplier overrides. Anthropic bills cache hits at
 *  ANTHROPIC_CACHE_READ_MULT (0.1x) except where listed here. Keys match
 *  CANONICAL_PRICING keys; the drift guard asserts both directions. */
export const ANTHROPIC_CACHE_READ_MULT_OVERRIDES: Record<string, number> = {
  // Fable 5.1 bills cache hits at 0.025x base input ($0.25/MTok on $10).
  'anthropic:claude-fable-5-1': 0.025,
  // Fable 5.2 bills cache hits at 0.025x base input ($0.20/MTok on $8),
  // checked 2026-11-22 against platform.claude.com's pricing page.
  'anthropic:claude-fable-5-2': 0.025,
  // Opus 5.5 bills cache hits at 0.05x base input ($0.20/MTok on $4),
  // verified 2026-10-01 against the published Opus 5.5 price list.
  'anthropic:claude-opus-5-5': 0.05,
  // Sonnet 5.5 bills cache hits at 0.05x base input ($0.10/MTok on $2),
  // checked 2026-11-19 against the published Sonnet 5.5 price list (#9775).
  'anthropic:claude-sonnet-5-5': 0.05,
  // Opus 5.6 and Sonnet 5.6 bill cache hits at 0.05x base input ($0.20/MTok
  // on $4, $0.10/MTok on $2), checked 2026-12-23 against
  // platform.claude.com's pricing page (#13105).
  'anthropic:claude-opus-5-6': 0.05,
  'anthropic:claude-sonnet-5-6': 0.05,
};

/**
 * Version stamp for CANONICAL_PRICING (shared across local usage ledgers and
 * pricing responses; bump whenever a rate or tier in CANONICAL_PRICING changes).
 */
export const CANONICAL_PRICING_VERSION = '2026-12-23.v1' as const;

/**
 * Canonical price table. Keys are provider-prefixed (`provider:model`),
 * matching the exact id strings consumers pass. One physical model may carry
 * more than one key when a provider ships multiple id spellings (e.g.
 * `google:gemini-2.0-flash` plus the legacy `google:gemini-2-flash` alias) —
 * keep aliases in lockstep; the drift guard asserts they agree.
 */
export const CANONICAL_PRICING: Record<string, ModelPricing> = {
  // ── Anthropic ──────────────────────────────────────────────────────────
  // All Anthropic rows carry derived cache_read/cache_write fields (#4218);
  // see the anthro() helper + multiplier constants above.
  // Fable 5: Anthropic's top tier, above Opus. $10 in / $50 out.
  'anthropic:claude-fable-5':             anthro(10.00, 50.00),
  // Fable 5.1: same $10/$50 sticker as Fable 5, but cache hits bill 0.025x
  // ($0.25/MTok) instead of 0.1x — the only rate that changed.
  'anthropic:claude-fable-5-1':           anthro(10.00, 50.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-fable-5-1']),
  // Fable 5.2: $8 in / $40 out, cache writes 1.25x ($10), checked 2026-11-22.
  'anthropic:claude-fable-5-2':           anthro( 8.00, 40.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-fable-5-2']),
  // Opus 4.x/5: $5 in / $25 out. Opus 5 (new generation) shares the same
  // per-token rate as 4.8 (released 2026-05-28) — closes gbrain#1819.
  // Opus 5.5 (released 2026-09-22): $4 in / $20 out, cache writes 1.25x
  // ($5). Fast mode ($8/$40) is not modeled. Closes gbrain#5359.
  // Opus 5.6 (released 2026-12-21) keeps the 5.5 rates.
  'anthropic:claude-opus-5-6':            anthro( 4.00, 20.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-opus-5-6']),
  'anthropic:claude-opus-5-5':            anthro( 4.00, 20.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-opus-5-5']),
  'anthropic:claude-opus-5':              anthro( 5.00, 25.00),
  'anthropic:claude-opus-4-8':            anthro( 5.00, 25.00),
  'anthropic:claude-opus-4-7':            anthro( 5.00, 25.00),
  'anthropic:claude-opus-4-6':            anthro( 5.00, 25.00),
  // Sonnet 5 / 5.5: $2 in / $10 out. Anthropic made Sonnet 5's launch
  // price the standard rate — the scheduled 2026-09-01 increase to $3/$15
  // did not happen (pricing page footnote). Sonnet 5.5 (released
  // 2026-09-28) and Sonnet 5.6 (2026-12-21) ship at the same rate.
  'anthropic:claude-sonnet-5-6':          anthro( 2.00, 10.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-sonnet-5-6']),
  'anthropic:claude-sonnet-5-5':          anthro( 2.00, 10.00, ANTHROPIC_CACHE_READ_MULT_OVERRIDES['anthropic:claude-sonnet-5-5']),
  'anthropic:claude-sonnet-5':            anthro( 2.00, 10.00),
  'anthropic:claude-sonnet-4-6':          anthro( 3.00, 15.00),
  // Haiku 5.5: $0.10 in / $0.50 out for prompts up to 100,000 tokens
  // (platform.claude.com/docs/en/about-claude/pricing, checked 2026-10-11).
  // Longer prompts bill 5x on every rate ($0.50 in / $0.625 5m cache write /
  // $0.05 cache read / $2.50 out) — the `long_prompt` tier, selected per
  // request by priceAtPromptSize() (#6448 item 1). The 1h cache-write rate
  // ($0.20 / $1.00) stays unmodeled. The default facts extraction model on
  // Anthropic-keyed installs.
  'anthropic:claude-haiku-5-5':           {
    ...anthro( 0.10,  0.50),
    long_prompt: { threshold_tokens: ANTHROPIC_LONG_PROMPT_THRESHOLD_TOKENS, ...anthro( 0.50,  2.50) },
  },
  // Haiku 4.5 — both the dateless canonical id and the dated snapshot.
  'anthropic:claude-haiku-4-5':           anthro( 1.00,  5.00),
  'anthropic:claude-haiku-4-5-20251001':  anthro( 1.00,  5.00),
  'anthropic:claude-3-5-sonnet-20241022': anthro( 3.00, 15.00),
  'anthropic:claude-3-5-haiku-20241022':  anthro( 0.80,  4.00),

  // ── OpenAI ─────────────────────────────────────────────────────────────
  'openai:gpt-4o':                        { input:  2.50, output: 10.00 },
  'openai:gpt-4o-mini':                   { input:  0.15, output:  0.60 },
  'openai:gpt-5':                         { input:  1.25, output: 10.00, cache_read: 0.125 },
  // gpt-5.2: OpenAI API Standard table rates ($1.75/1M input, $14.00/1M output, $0.175/1M cached input).
  // Needed here because it's the cross-modal DEFAULT_SLOTS slot-A model —
  // without a canonical entry estimateCost silently drops slot A from the
  // --max-usd pre-flight and est_cost_usd audit rows.
  'openai:gpt-5.2':                       { input:  1.75, output: 14.00, cache_read: 0.175 },
  // gpt-5.5: Standard table rates (developers.openai.com/api/docs/pricing, checked 2026-12-23).
  'openai:gpt-5.5':                       {
    input: 5.00,
    output: 30.00,
    cache_read: 0.50,
    long_prompt: { threshold_tokens: OPENAI_LONG_PROMPT_THRESHOLD_TOKENS, input: 10.00, output: 45.00, cache_read: 1.00 },
  },
  // gpt-5.6 family (GA 2026-07-09; rates cross-checked 2026-08-17 across
  // aggregator trackers — re-verify against platform.openai.com/pricing at
  // next release). The bare `gpt-5.6` id is OpenAI's rolling alias for the
  // family flagship (sol). These rows are LOAD-BEARING for latest-model
  // discovery (src/core/ai/openai-latest.ts): only priced ids are eligible
  // as defaults, so budget caps never fail closed on a discovered model.
  'openai:gpt-5.6':                       { input:  5.00, output: 30.00 },
  'openai:gpt-5.6-sol':                   { input:  5.00, output: 30.00 },
  // gpt-5.6-terra: Standard table rates (developers.openai.com/api/docs/pricing, checked 2026-12-23).
  'openai:gpt-5.6-terra':                 {
    input: 2.00,
    output: 12.00,
    cache_read: 0.20,
    long_prompt: { threshold_tokens: OPENAI_LONG_PROMPT_THRESHOLD_TOKENS, input: 4.00, output: 18.00, cache_read: 0.40 },
  },
  'openai:gpt-5.6-luna':                  { input:  0.20, output:  1.20 },
  // gpt-6.1-sol: list rate from platform.openai.com/docs/models/gpt-6.1-sol
  // (checked 2026-10-06; short-context standard tier). Priced so the fence
  // repair default (#6188) meters exactly.
  'openai:gpt-6.1-sol':                   { input:  2.00, output: 10.00 },
  // gpt-6.2-sol: list rate from developers.openai.com/api/docs/models/gpt-6.2-sol
  // (re-checked 2026-12-01; standard tier + cached input). Priced so the
  // skill resolver's model picker meters exactly and tier discovery can pick it.
  'openai:gpt-6.2-sol':                   { input:  2.00, output: 10.00, cache_read: 0.10 },
  // gpt-6-astra, gpt-6.2-astra, and gpt-6.3-astra: list rates from
  // developers.openai.com/api/docs/models/gpt-6.3-astra (gpt-6.3-astra verified
  // 2026-12-11; short-context <=272K $8/$40/$0.40, long-context >272K $16/$60/$0.80).
  // Cache-write retention tiers (30m $10/$20, 12h $20/$40) are omitted from the
  // canonical row so usage-ledger events with measured writes fail closed as unknown
  // when retention is unspecified. Tier discovery ignores the astra suffix.
  'openai:gpt-6-astra':                   { input: 10.00, output: 50.00 },
  'openai:gpt-6.2-astra':                 { input:  8.00, output: 40.00, cache_read: 0.40 },
  'openai:gpt-6.3-astra':                 {
    input: 8.00,
    output: 40.00,
    cache_read: 0.40,
    long_prompt: {
      threshold_tokens: OPENAI_LONG_PROMPT_THRESHOLD_TOKENS,
      input: 16.00,
      output: 60.00,
      cache_read: 0.80,
    },
  },
  // gpt-6.1-terra: list rate from developers.openai.com/api/docs/models/gpt-6.1-terra
  // (checked 2026-12-01; standard tier + cached input).
  'openai:gpt-6.1-terra':                 { input:  1.00, output:  5.00, cache_read: 0.05 },
  // gpt-6-luna: list rate from developers.openai.com/api/docs/models/gpt-6-luna
  // (re-checked 2026-12-01; standard tier + cached input). Priced so the skill
  // resolver's model picker meters exactly and tier discovery can pick it.
  'openai:gpt-6-luna':                    { input:  0.10, output:  0.50, cache_read: 0.01 },

  // ── Google ─────────────────────────────────────────────────────────────
  // `gemini-1.5-pro` was retired by Google (#3510); kept so historical
  // usage/audit rows still price. Not a valid default — it's deliberately
  // absent from the google recipe's chat list.
  'google:gemini-1.5-pro':                { input:  1.25, output:  5.00 },
  // The whole `gemini-2.0` family was retired the same way; kept for the same
  // reason, and equally absent from the recipe's chat list. `gemini-2-flash`
  // is the legacy id spelling of `gemini-2.0-flash` — keep the pair in
  // lockstep (the drift guard asserts they agree).
  'google:gemini-2.0-flash':              { input:  0.10, output:  0.40 },
  'google:gemini-2-flash':                { input:  0.10, output:  0.40 },
  // Gemini 2.5 Flash / Flash-Lite. Rates from Google's published pricing
  // (2026-08-02). 2.5-flash retires 2026-12-01 (#9776) and leaves the recipe's
  // chat list; its row stays so historical usage/audit rows still price.
  'google:gemini-2.5-flash':              { input:  0.30, output:  2.50 },
  'google:gemini-2.5-flash-lite':         { input:  0.10, output:  0.40 },
  // Gemini 3.5 Flash-Lite: Google's named replacement for 2.5-flash and the
  // recipe's chat default. Standard paid tier, checked 2026-12-23 at
  // https://ai.google.dev/gemini-api/docs/pricing.
  'google:gemini-3.5-flash-lite':         { input:  0.30, output:  2.50, cache_read: 0.03 },
  // Gemini 3.8 Flash + Gemini 4 family: Paid Tier + implicit context-caching
  // rates verified 2026-12-01 at https://ai.google.dev/gemini-api/docs/pricing.
  // gemini-3.8-flash holds the rate billed from 2027-01-01 (re-checked
  // 2026-12-23); through 2026-12-31 Google bills half of it.
  // Gemini 4 cache writes bill 1.25x input from 2027-01-12. Google's usage
  // data carries no written-token count, so a normal call counts them as input.
  'google:gemini-3.8-flash':              { input:  1.50, output:  7.50, cache_read: 0.15 },
  'google:gemini-4-hydrogen':             { input:  1.50, output:  7.50, cache_read: 0.075, cache_write: 1.875 },
  'google:gemini-4-carbon':               { input:  4.00, output: 20.00, cache_read: 0.20, cache_write: 5.00 },
  'google:gemini-4-argon':                { input:  4.00, output: 20.00, cache_read: 0.20, cache_write: 5.00 },
  'google:gemini-4-neon':                 { input:  3.00, output: 15.00, cache_read: 0.15, cache_write: 3.75 },

  // ── Together / DeepSeek / xAI / Meta (cross-modal-eval panel) ──────────
  'together:meta-llama/Llama-3.3-70B-Instruct-Turbo': { input: 0.88, output: 0.88 },
  // `deepseek-chat` was retired by DeepSeek 2026-07-24 (#1255); kept so
  // historical usage/audit rows still price. New calls use the v4 names.
  'deepseek:deepseek-chat':               { input:  0.14, output:  0.28 },
  // DeepSeek (re-verified 2026-12-01 at https://api-docs.deepseek.com/quick_start/pricing):
  // PEAK cache-miss rates, an upper bound. DeepSeek bills half these rates
  // off-peak (outside 01:00-04:00 and 06:00-10:00 UTC on weekdays); a static
  // row cannot know the hour and a cap must bound the worst case, so caps
  // and estimates use peak. `deepseek-flash` (DeepSeek-V4.1-Flash) is the
  // current name; the legacy `deepseek-v4-flash` is served by the same model
  // and billed at the Flash price, so the pair stays in lockstep.
  'deepseek:deepseek-flash':              { input:  0.30, output:  1.20, cache_read: 0.006 },
  'deepseek:deepseek-v4-flash':           { input:  0.30, output:  1.20, cache_read: 0.006 },
  'deepseek:deepseek-v4.1-flash-1017':    { input:  0.30, output:  1.20, cache_read: 0.006 },
  'deepseek:deepseek-v4-pro':             { input:  1.32, output:  3.96, cache_read: 0.044 },
  // xAI (https://docs.x.ai/developers/models) / Meta (Muse Spark 1.3 list rate),
  // verified 2026-12-01 (standard tier + cache read).
  'xai:grok-4.7':                         { input:  2.00, output:  6.00, cache_read: 0.50 },
  'meta:muse-spark-1.3':                  { input:  1.25, output:  4.25, cache_read: 0.15 },
  // Particle (read 2026-10-31 at https://platform.particle.ai): reasoning
  // bills as output. Requests name `particle-1`; responses report
  // `particle-ai/particle-1`, so both ids price. Particle lists cached input
  // at $0.03/M; like other non-Anthropic rows this one carries no cache
  // field until that rate is verified, so caps price cached input at the
  // input rate, an upper bound.
  'particle:particle-1':                  { input:  0.25, output:  1.00 },
  'particle:particle-ai/particle-1':      { input:  0.25, output:  1.00 },
  // ── Z.ai / GLM (via LiteLLM proxy) ───────────────────────────────────
  // GLM-5.2 from Z.ai: $1.40/M input, $4.40/M output (verified 2026-08-16
  // against OpenRouter provider listings — z.ai's own direct rates).
  'litellm:z-ai/glm-5.2':                 { input: 1.40, output: 4.40 },

  // ── OpenRouter (router-prefixed, own catalogue rate) ────────────────────
  // Static entries pulled from OpenRouter's published `/api/v1/models`
  // catalogue (verified 2026-08-17; re-checked 2026-10-05), NOT aliased to the inner vendor's
  // direct rate — a router bills its own spread, and canonicalLookup's
  // nested-id miss (see doc comment below) exists precisely to stop a
  // router-prefixed id from silently matching the vendor's key instead.
  // These are exact-key entries for the router id itself, so that miss
  // path is untouched; only ids listed here resolve, everything else still
  // returns undefined and the caller's no-pricing refusal still applies.
  //
  // Scoped to the three models this fork's OpenRouter fallback tier
  // actually routes through (model-fallback-probe.ts's FALLBACK map) —
  // add more entries here as needed rather than fetching the catalogue
  // live; see PR discussion on gbrain#3848 for why a dynamic fetch/cache
  // didn't merge (default-on network behavior, new pricing-source surface).
  //
  // deepseek/deepseek-v4-flash-0731 re-verified 2026-10-05 against the
  // catalogue's own rate ($0.0152 in / $1.28 out), which no longer matches
  // the vendor row above: a router row is read from the router, never
  // copied from the vendor.
  'openrouter:deepseek/deepseek-v4-flash-0731': { input: 0.0152, output: 1.28 },
  'openrouter:qwen/qwen3.7-flash':              { input: 0.03,  output: 0.13 },
  'openrouter:qwen/qwen3.6-plus':               { input: 0.325, output: 1.95 },
};

/**
 * Router / multi-vendor-proxy prefixes whose CANONICAL_PRICING rows carry a
 * router-specific spread (never native vendor rates) and must never satisfy a
 * bare (provider-less) model lookup.
 */
const ROUTER_PRICING_PROVIDERS: ReadonlySet<string> = new Set(['openrouter', 'litellm', 'together']);

/**
 * Resolve a model id to its canonical pricing, or `undefined` on miss.
 *
 * Accepts colon (`google:gemini-4-neon`), slash (`google/gemini-4-neon`),
 * and bare (`gemini-4-neon`, `claude-opus-5-5`) forms.
 *
 * When a provider prefix is present, lookup stays strictly within that
 * provider: nested OpenRouter ids (`openrouter:anthropic/claude-...`), proxy
 * aliases (`proxy:gemini-4-neon`), and mismatched providers
 * (`anthropic:gemini-4-neon`) intentionally MISS so router/proxy markup is
 * never repriced as the native vendor.
 *
 * When no provider prefix is present (bare id), `anthropic:<model>` wins
 * first (matching legacy bare Claude tables), followed by any unique
 * direct-provider row in CANONICAL_PRICING (excluding router/proxy rows).
 * Ambiguous bare tails, malformed leading separators (`:foo`, `/foo`), and
 * Object.prototype keys (`constructor`, `__proto__`) return `undefined`.
 */
export function canonicalLookup(
  modelId: string | null | undefined,
): ModelPricing | undefined {
  if (!modelId) return undefined;
  // 1. Exact key — colon form, already-canonical ids, and slash-bearing model
  //    tails carried verbatim as keys (e.g. together:.../Llama-3.3-70B-...).
  if (Object.hasOwn(CANONICAL_PRICING, modelId)) return CANONICAL_PRICING[modelId];
  // 2. Normalize bare/slash via the shared splitter (colon-first precedence).
  const { provider, model } = splitProviderModelId(modelId);
  if (!model || provider === '') return undefined;
  const folded = canonicalFoldedView();
  if (provider !== null) {
    const key = `${provider}:${model}`;
    if (Object.hasOwn(CANONICAL_PRICING, key)) return CANONICAL_PRICING[key];
    // #4123 (TODOS P3 case-sensitivity): case-insensitive fallback, folding
    // BOTH sides — some canonical keys carry cased model tails verbatim
    // (Llama-3.3-70B-...). Safe only while no two canonical keys collide
    // case-insensitively — pinned by test/model-pricing.test.ts.
    return folded[modelId.toLowerCase()] ?? folded[key.toLowerCase()];
  }
  // 3. Bare model id: prefer Anthropic, then unique direct-provider entries.
  const anthroKey = `anthropic:${model}`;
  if (Object.hasOwn(CANONICAL_PRICING, anthroKey)) return CANONICAL_PRICING[anthroKey];
  const anthroFolded = folded[anthroKey.toLowerCase()];
  if (anthroFolded) return anthroFolded;
  return canonicalBareDirectView()[model.toLowerCase()];
}

let _canonicalFoldedView: Record<string, ModelPricing> | null = null;
function canonicalFoldedView(): Record<string, ModelPricing> {
  if (!_canonicalFoldedView) {
    const map: Record<string, ModelPricing> = Object.create(null);
    for (const [k, v] of Object.entries(CANONICAL_PRICING)) {
      map[k.toLowerCase()] = v;
    }
    _canonicalFoldedView = map;
  }
  return _canonicalFoldedView;
}

let _canonicalBareDirectView: Record<string, ModelPricing> | null = null;
function canonicalBareDirectView(): Record<string, ModelPricing> {
  if (!_canonicalBareDirectView) {
    const map: Record<string, ModelPricing> = Object.create(null);
    const ambiguous = new Set<string>();
    for (const [k, v] of Object.entries(CANONICAL_PRICING)) {
      const colon = k.indexOf(':');
      if (colon === -1) continue;
      const provider = k.slice(0, colon).toLowerCase();
      if (ROUTER_PRICING_PROVIDERS.has(provider)) continue;
      const tail = k.slice(colon + 1).toLowerCase();
      if (!tail || tail.includes('/')) continue;
      if (tail in map) ambiguous.add(tail);
      else map[tail] = v;
    }
    for (const dup of ambiguous) delete map[dup];
    _canonicalBareDirectView = map;
  }
  return _canonicalBareDirectView;
}
