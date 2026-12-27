/**
 * takes-quality-eval/runner — orchestrator for one `eval takes-quality run`.
 *
 * Three-model panel scored over a sample of takes. Each cycle dispatches
 * gateway.chat() to all 3 models in parallel via Promise.allSettled (thinking
 * off, #5331), parses the JSON via the shared eval-shared/json-repair, re-asks
 * each malformed slot once with the same model and sample (#5325; a correction
 * replaces the first attempt only when it validates), drops models with
 * incomplete dim scores (codex review #5), aggregates, and stops early on
 * PASS or INCONCLUSIVE.
 *
 * Budget enforcement: if --budget-usd is set, the runner aborts BEFORE the
 * next call's projected cost would exceed the cap. Pricing comes from
 * pricing.ts (registered overrides, then the canonical table). An unpriced
 * model refuses up front under a cap (`no_pricing`, fix: register the rate)
 * and runs with a warning without one.
 *
 * NB: this module is engine-aware (samples takes from DB) but the runner
 * itself doesn't write the receipt — that's `runEval()`'s caller's job
 * (the CLI wires receipt-write after the runner returns).
 */
import type { BrainEngine } from '../engine.ts';
import { chat, isAvailable, thinkingOffOutputCap } from '../ai/gateway.ts';
import { getRecipe } from '../ai/recipes/index.ts';
import { isNativeAnthropicAdaptiveOnly } from '../ai/thinking-off.ts';
import { splitProviderModelId } from '../model-id.ts';
import { parseModelJSON } from '../eval-shared/json-repair.ts';
import { aggregate, slotFormatFailure, type SlotResult, type AggregateResult } from './aggregate.ts';
import {
  MIN_SUCCESSES_FOR_VERDICT,
  RUBRIC_VERSION,
  rubricSha8,
  renderJudgePrompt,
} from './rubric.ts';
import {
  corpusSha8,
  modelSetSha8,
} from './receipt-name.ts';
import type { TakesQualityCorrection, TakesQualityReceipt } from './receipt.ts';
import { estimateCost, getPricing, unpricedUnderCapError, unpricedWarning } from './pricing.ts';
import type { PricingOverrides } from '../budget/reservation-cost.ts';
import { loadPricingOverrides } from '../budget/budget-tracker.ts';
import {
  cacheBuckets, conservativeCapHoldUsd, extractChatUsageFromError,
  isDefinitivelyUnbilledError, knownChatUsage, measuredInputTokens, summarizeFailedCall, type ChatCallUsage,
} from '../budget/chat-usage.ts';
import { estimateTokens } from '../search/token-budget.ts';
import { DEFAULT_CYCLES_NONTTY } from '../eval/cycle-default.ts';
import { TIER_DEFAULTS } from '../model-config.ts';

/**
 * Three distinct providers (uncorrelated judge blind spots). Every entry MUST
 * be listed in its recipe's chat touchpoint AND priced for takes-quality
 * (pricing.ts) — pinned by test/default-model-panels.test.ts.
 * google:gemini-1.5-pro (retired by Google) and openai:gpt-4o (dropped from
 * the OpenAI recipe's chat list) sat here dead until #3510; gemini-2.0-flash
 * replaced the former and was itself retired before it was ever swept.
 */
/** Receipt `protocol_version`: thinking-off judges plus one correction per malformed slot. */
export const TAKES_QUALITY_PROTOCOL_VERSION = 2;

function correctionPrompt(prompt: string, formatFailure: string): string {
  return `${prompt}\n\nYour previous response failed validation: ${formatFailure}\n` +
    'Return a complete replacement in the requested JSON shape, with a score for every dimension. ' +
    'Do not invent scores when evidence is insufficient.';
}

/** Each judge call's requested output cap; `judgeCallCostUsd` prices the cap `chat()` actually sends. */
export const JUDGE_MAX_TOKENS = 2000;
/** Output cap for native Anthropic adaptive-only judges (Opus 5.5, Opus and Sonnet 5.6, Fable 5.x); mirrors grade-takes.ts. */
export const JUDGE_ADAPTIVE_MAX_TOKENS = 4096;
/** Assumed judge prompt size for the pre-call projection (real usage is counted after each call). */
const PROJECTED_INPUT_TOKENS = 5000;
export const TAKES_JUDGE_SYSTEM_PROMPT = 'You are an evaluation judge. Return strict JSON in the requested shape. Do not include markdown fences in your final response.';

export interface TakesJudgeCallOptions {
  maxTokens: number;
  thinking?: 'off';
  providerOptions?: { anthropic: { thinking: { type: 'adaptive' }; effort: 'low' } };
  budgetedOutputTokens: number;
}

/** Resolve chat options and budgeted output cap for one takes-quality judge call. */
export function resolveTakesJudgeCallOptions(modelId: string, requestedMaxTokens: number = JUDGE_MAX_TOKENS): TakesJudgeCallOptions {
  if (isNativeAnthropicAdaptiveOnly(modelId)) {
    const cap = Math.max(requestedMaxTokens, JUDGE_ADAPTIVE_MAX_TOKENS);
    return {
      maxTokens: cap,
      providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } },
      budgetedOutputTokens: cap,
    };
  }
  return {
    maxTokens: requestedMaxTokens,
    thinking: 'off',
    budgetedOutputTokens: thinkingOffOutputCap(modelId, requestedMaxTokens),
  };
}

/** Worst-case price of one judge call (or correction) to `modelId`, or null when unpriced. */
export function judgeCallCostUsd(modelId: string, overrides?: PricingOverrides, inputTokens = PROJECTED_INPUT_TOKENS): number | null {
  return estimateCost(modelId, inputTokens, resolveTakesJudgeCallOptions(modelId).budgetedOutputTokens, overrides);
}

// Matches gbrain eval cross-modal's 3-provider frontier panel (Google,
// Anthropic, DeepSeek) so replacing openai:gpt-6.2-sol with
// google:gemini-4-neon keeps three distinct provider families.
export const DEFAULT_MODEL_PANEL = [
  'google:gemini-4-neon',
  TIER_DEFAULTS.deep,
  'deepseek:deepseek-v4-pro',
] as const;

function formatUnavailableJudgeHint(modelId: string): string {
  const { provider } = splitProviderModelId(modelId);
  const required = provider ? getRecipe(provider)?.auth_env?.required : undefined;
  return required && required.length > 0 ? `${modelId} (set ${required.join(', ')})` : modelId;
}

export interface JudgePanelQuorumResult {
  ok: boolean;
  usable: string[];
  unavailable: string[];
  message?: string;
}

/**
 * Partition panel models into usable vs unavailable providers before any paid
 * call so missing quorum returns a zero-call inconclusive receipt (exit 2) and
 * partial 2/3 panels only price and call their usable slots.
 */
export function checkJudgePanelQuorum(
  models: readonly string[],
  available: (modelId: string) => boolean = (m) => isAvailable('chat', m),
): JudgePanelQuorumResult {
  const usable: string[] = [];
  const unavailable: string[] = [];
  for (const m of models) {
    if (available(m)) usable.push(m);
    else unavailable.push(m);
  }
  const required = Math.min(models.length, MIN_SUCCESSES_FOR_VERDICT);
  if (usable.length >= required) {
    return { ok: true, usable, unavailable };
  }
  const usableDesc = usable.length > 0 ? usable.join(', ') : 'none';
  const missingDesc = unavailable.map(formatUnavailableJudgeHint).join(', ');
  return {
    ok: false,
    usable,
    unavailable,
    message:
      `INCONCLUSIVE: eval takes-quality requires at least ${required} usable judge model${required === 1 ? '' : 's'} for quorum, ` +
      `but only ${usable.length}/${models.length} can run (usable: ${usableDesc}). ` +
      `Unavailable: ${missingDesc}. Configure the missing provider key(s) or pass --models <a,b,c> with at least ${required} configured model${required === 1 ? '' : 's'}.`,
  };
}

export interface RunOpts {
  /** Sample size from the takes table. Default 100. */
  limit?: number;
  /** Optional deterministic seed; same seed + same corpus = same sample. */
  seed?: number;
  /** Budget cap in USD; runner aborts before next call would exceed. null = no cap. */
  budgetUsd?: number | null;
  /** 'db' samples from takes table; 'fs' walks markdown (not yet wired). */
  source?: 'db' | 'fs';
  /** Filter to slugs starting with this prefix (DB source). */
  slugPrefix?: string | null;
  /** Cycles to run per panel. Default 3 in TTY, 1 in non-TTY. */
  cycles?: number;
  /** Override the default 3-model panel. */
  models?: readonly string[];
  /** Abort signal from the CLI (Ctrl-C, etc.). */
  abortSignal?: AbortSignal;
}

export interface RunResult {
  receipt: TakesQualityReceipt;
  /** True when the budget cap aborted the run before all cycles ran. */
  budgetAborted: boolean;
}

/**
 * Sample N takes from the DB, render them as text the judge model sees.
 * Random sampling via tablesample (Postgres) or ORDER BY random() (PGLite,
 * acceptable on 100K rows for an eval). For deterministic re-runs we'd
 * need a seed; v1 ships non-seeded random sampling.
 */
async function sampleTakesAsText(
  engine: BrainEngine,
  opts: { limit: number; slugPrefix: string | null },
): Promise<{ takesText: string; nTakes: number }> {
  const params: any[] = [opts.limit];
  let where = '';
  if (opts.slugPrefix) {
    params.push(opts.slugPrefix + '%');
    where = `JOIN pages p ON p.id = t.page_id WHERE p.slug LIKE $${params.length}`;
  }
  const rows = await engine.executeRaw<{
    claim: string;
    kind: string;
    holder: string;
    weight: number;
    since_date: string | null;
    source: string | null;
    page_slug: string | null;
  }>(
    `SELECT t.claim, t.kind, t.holder, t.weight, t.since_date, t.source,
            ${opts.slugPrefix ? 'p.slug' : 'NULL'} AS page_slug
       FROM takes t ${where || 'JOIN pages p ON p.id = t.page_id'}
       ${where ? '' : ''}
       ORDER BY random()
       LIMIT $1`,
    params,
  );
  const lines = rows.map(r => {
    const since = r.since_date ?? '—';
    const src = r.source ?? '—';
    const slug = r.page_slug ? ` [page=${r.page_slug}]` : '';
    return `- ${r.kind} | holder=${r.holder} | weight=${r.weight} | since=${since} | src=${src}${slug}\n  ${r.claim}`;
  });
  return { takesText: lines.join('\n'), nTakes: rows.length };
}

type JudgeSlot = SlotResult & { _usage?: ChatCallUsage; _unknownUsage?: boolean; _unbilled?: boolean; _error?: unknown };

async function callOneModel(
  modelId: string,
  systemPrompt: string,
  budgetUsd: number | null,
  abortSignal?: AbortSignal,
): Promise<JudgeSlot> {
  try {
    const callOpts = resolveTakesJudgeCallOptions(modelId);
    const result = await chat({
      model: modelId,
      system: TAKES_JUDGE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: systemPrompt }],
      maxTokens: callOpts.maxTokens,
      ...(budgetUsd !== null ? { maxRetries: 0 } : {}),
      abortSignal,
      allowFallback: false,
      ...(callOpts.thinking ? { thinking: callOpts.thinking } : {}),
      ...(callOpts.providerOptions ? { providerOptions: callOpts.providerOptions } : {}),
    });
    const usage = { _usage: result.usage, _unknownUsage: !knownChatUsage(result.usage) };
    try {
      const parsed = parseModelJSON(result.text);
      return {
        ok: true,
        modelId,
        parsed,
        ...usage,
      };
    } catch (parseErr) {
      return {
        ok: false,
        modelId,
        error: `parse_failed: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        ...usage,
      };
    }
  } catch (err) {
    const errUsage = extractChatUsageFromError(err);
    const unbilled = isDefinitivelyUnbilledError(err);
    return {
      ok: false,
      modelId,
      error: `provider_error: ${err instanceof Error ? err.message : String(err)}`,
      ...(errUsage ? { _usage: errUsage } : {}),
      _unknownUsage: !knownChatUsage(errUsage),
      ...(unbilled ? { _unbilled: true } : {}),
      _error: err,
    };
  }
}

export async function runEval(engine: BrainEngine, opts: RunOpts = {}): Promise<RunResult> {
  const limit = opts.limit ?? 100;
  // Library core stays TTY-agnostic (#1784): default to the cost-conservative
  // value. The CLI layer (eval-takes-quality.ts) owns the TTY=3 upgrade + the
  // banner annotation; it always passes an explicit `cycles` down.
  const cycles = opts.cycles ?? DEFAULT_CYCLES_NONTTY;
  const models = opts.models ?? DEFAULT_MODEL_PANEL;
  const budgetUsd = opts.budgetUsd ?? null;
  const source = opts.source ?? 'db';

  if (source === 'fs') {
    throw new Error('fs source not yet wired in v0.32; use --source db');
  }

  // Check panel quorum up front so unavailable slots on a multi-model panel
  // are never priced, noted, or invoked. Single-model panels keep full pricing
  // enforcement for all requested models.
  const quorum = checkJudgePanelQuorum(models);
  const unavailableSet = new Set(quorum.unavailable);
  const pricedModels = models.length >= MIN_SUCCESSES_FOR_VERDICT
    ? (quorum.ok ? quorum.usable : [])
    : [...models];

  // Pre-flight pricing: a cap is enforceable only when every runnable model is priced.
  const overrides = await loadPricingOverrides(engine);
  for (const m of pricedModels) {
    if (getPricing(m, overrides)) continue;
    if (budgetUsd !== null) throw unpricedUnderCapError(m, budgetUsd);
    process.stderr.write(`${unpricedWarning(m)}\n`);
  }
  for (const m of pricedModels) {
    const cap = resolveTakesJudgeCallOptions(m).budgetedOutputTokens;
    if (cap === JUDGE_MAX_TOKENS) continue;
    process.stderr.write(
      `[eval takes-quality] note: ${m} cannot turn thinking off; its calls send and are priced at a ${cap}-token output cap\n`,
    );
  }

  // Sample the corpus.
  const { takesText, nTakes } = await sampleTakesAsText(engine, { limit, slugPrefix: opts.slugPrefix ?? null });
  if (nTakes === 0) {
    throw new Error('no takes to evaluate (empty corpus). Run `gbrain extract takes` first or check --slug-prefix.');
  }

  const corpus_sha8 = corpusSha8(takesText);
  const { prompt, sha8: prompt_sha8 } = renderJudgePrompt(takesText);
  const models_sha8 = modelSetSha8(models);
  const rubric_sha8 = rubricSha8();

  const ts = new Date().toISOString();

  // When fewer than MIN_SUCCESSES_FOR_VERDICT panel models have usable providers,
  // return a zero-call inconclusive receipt (exit 2) naming missing keys and --models.
  if (!quorum.ok) {
    const receipt: TakesQualityReceipt = {
      schema_version: 1,
      ts,
      rubric_version: RUBRIC_VERSION,
      rubric_sha8,
      corpus: { source, n_takes: nTakes, slug_prefix: opts.slugPrefix ?? null, corpus_sha8 },
      prompt_sha8,
      models_sha8,
      models: [...models],
      cycles_run: 0,
      successes_per_cycle: [],
      verdict: 'inconclusive',
      scores: {},
      overall_score: null,
      cost_usd: 0,
      improvements: [],
      errors: quorum.unavailable.map(m => ({
        modelId: m,
        error: `provider_unavailable: ${formatUnavailableJudgeHint(m)}`,
      })),
      verdictMessage: quorum.message,
      protocol_version: TAKES_QUALITY_PROTOCOL_VERSION,
      correction_selection_rule: 'corrected_if_valid',
    };
    return { receipt, budgetAborted: false };
  }

  const successes_per_cycle: number[] = [];
  const systemTokens = estimateTokens(TAKES_JUDGE_SYSTEM_PROMPT);
  const basePromptInputTokens = Math.max(PROJECTED_INPUT_TOKENS, systemTokens + estimateTokens(prompt));
  const measuredInputTokensByModel = new Map<string, number>();
  const measuredCorrectionInputByKey = new Map<string, number>();
  let cumulativeCost = 0;
  let unknownBudgetHold = 0;
  const settle = (slot: JudgeSlot, projected: number | null, reservedInput: number, isRetry: boolean, corrKey?: string) => {
    const { modelId, _usage: usage } = slot;
    if (slot._error !== undefined) {
      const outCap = resolveTakesJudgeCallOptions(modelId).budgetedOutputTokens;
      const failed = summarizeFailedCall(slot._error, modelId, reservedInput, outCap, overrides);
      if (failed.maxReportedInputTokens > 0) {
        if (!isRetry) measuredInputTokensByModel.set(modelId, Math.max(measuredInputTokensByModel.get(modelId) ?? 0, failed.maxReportedInputTokens));
        else if (corrKey) measuredCorrectionInputByKey.set(corrKey, Math.max(measuredCorrectionInputByKey.get(corrKey) ?? 0, failed.maxReportedInputTokens));
      }
      if (failed.knownCostUsd !== null && failed.knownCostUsd > 0) cumulativeCost += failed.knownCostUsd;
      if (budgetUsd !== null && !failed.unbilled && failed.hasUnknownAttempt) {
        const floor = (failed.knownCostUsd ?? 0) === 0 ? Math.max(projected ?? 0, failed.unknownHoldUsd) : failed.unknownHoldUsd;
        unknownBudgetHold += floor;
      }
      return;
    }
    const measuredIn = measuredInputTokens(usage);
    if (measuredIn > 0) {
      if (!isRetry) measuredInputTokensByModel.set(modelId, Math.max(measuredInputTokensByModel.get(modelId) ?? 0, measuredIn));
      else if (corrKey) measuredCorrectionInputByKey.set(corrKey, Math.max(measuredCorrectionInputByKey.get(corrKey) ?? 0, measuredIn));
    }
    if (knownChatUsage(usage)) {
      const usd = estimateCost(modelId, usage.input_tokens, usage.output_tokens, overrides, cacheBuckets(usage));
      if (usd !== null) {
        cumulativeCost += usd;
        return;
      }
    }
    if (budgetUsd !== null && !slot._unbilled && (slot._unknownUsage || usage)) {
      const outCap = resolveTakesJudgeCallOptions(modelId).budgetedOutputTokens;
      const floor = conservativeCapHoldUsd(modelId, usage, reservedInput, outCap, overrides);
      unknownBudgetHold += Math.max(projected ?? 0, floor ?? 0);
    }
  };
  let budgetAborted = false;
  let lastAggregate: AggregateResult | null = null;
  const corrections: TakesQualityCorrection[] = [];

  for (let cycle = 0; cycle < cycles; cycle++) {
    if (opts.abortSignal?.aborted) {
      process.stderr.write('[eval takes-quality] aborted by signal\n');
      break;
    }

    // Project the worst-case spend for runnable judges in this cycle if budget
    // is set (~5k input tokens plus each runnable judge's output cap). Unavailable
    // slots are not called and are recorded as provider_unavailable in the receipt.
    const projectedByModel = new Map<string, number>();
    const inputEstByModel = new Map<string, number>();
    if (budgetUsd !== null) {
      let projected = 0;
      for (const m of models) {
        if (unavailableSet.has(m)) continue;
        const inputEst = Math.max(basePromptInputTokens, measuredInputTokensByModel.get(m) ?? 0);
        const callEst = judgeCallCostUsd(m, overrides, inputEst);
        if (callEst === null) throw unpricedUnderCapError(m, budgetUsd);
        projectedByModel.set(m, callEst);
        inputEstByModel.set(m, inputEst);
        projected += callEst;
      }
      if (cumulativeCost + unknownBudgetHold + projected > budgetUsd) {
        process.stderr.write(
          `[eval takes-quality] budget cap hit: cumulative=$${cumulativeCost.toFixed(2)} ` +
          `projected_next=$${projected.toFixed(2)} cap=$${budgetUsd.toFixed(2)}; aborting before cycle ${cycle + 1}\n`,
        );
        budgetAborted = true;
        break;
      }
    }

    const settled = await Promise.allSettled(
      models.map(m =>
        unavailableSet.has(m)
          ? Promise.resolve<SlotResult>({
              ok: false,
              modelId: m,
              error: `provider_unavailable: ${formatUnavailableJudgeHint(m)}`,
            })
          : callOneModel(m, prompt, budgetUsd, opts.abortSignal),
      ),
    );
    const slots: JudgeSlot[] = [];
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i];
      const m = models[i];
      if (s.status === 'fulfilled') {
        settle(s.value, projectedByModel.get(m) ?? null, inputEstByModel.get(m) ?? basePromptInputTokens, false);
        slots.push(s.value);
      } else {
        slots.push({ ok: false, modelId: m, error: `allSettled_rejected: ${String(s.reason)}` });
      }
    }
    // #5325: one same-model correction per malformed slot, priced against the
    // cap before it is sent. Provider errors and valid low scores never re-run.
    for (let i = 0; i < slots.length; i++) {
      const firstError = slotFormatFailure(slots[i]!);
      if (!firstError) continue;
      const m = models[i]!;
      const corrPrompt = correctionPrompt(prompt, firstError);
      const firstUsage = slots[i]!._usage;
      const firstMeasured = measuredInputTokens(firstUsage);
      const baseMeasured = Math.max(firstMeasured, measuredInputTokensByModel.get(m) ?? 0);
      const corrKey = `${m}\0${corrPrompt}`;
      const corrInputTokens = Math.max(
        PROJECTED_INPUT_TOKENS, systemTokens + estimateTokens(corrPrompt),
        baseMeasured > 0 ? baseMeasured + estimateTokens(corrPrompt.slice(prompt.length)) : 0,
        measuredCorrectionInputByKey.get(corrKey) ?? 0,
      );
      const corrProjected = judgeCallCostUsd(m, overrides, corrInputTokens);
      const skipped = opts.abortSignal?.aborted ? 'aborted'
        : budgetUsd !== null && (corrProjected === null || cumulativeCost + unknownBudgetHold + corrProjected > budgetUsd) ? 'budget'
        : null;
      if (skipped) {
        corrections.push({ cycle, modelId: m, first_error: firstError, corrected: null, skipped_reason: skipped });
        continue;
      }
      const retry = await callOneModel(m, corrPrompt, budgetUsd, opts.abortSignal);
      settle(retry, corrProjected, corrInputTokens, true, corrKey);
      const retryError = retry.ok ? slotFormatFailure(retry) : retry.error;
      corrections.push({
        cycle, modelId: m, first_error: firstError,
        corrected: retryError === null ? 'valid' : 'invalid',
        ...(retryError !== null ? { corrected_error: retryError } : {}),
      });
      if (retryError === null) slots[i] = retry;
    }
    const agg = aggregate({ slots });
    lastAggregate = agg;
    successes_per_cycle.push(agg.successes);
    if (agg.verdict === 'pass' || agg.verdict === 'inconclusive') break;
  }

  if (!lastAggregate) {
    // Budget aborted before any cycle ran.
    lastAggregate = {
      verdict: 'inconclusive',
      successes: 0,
      failures: 0,
      dimensions: {},
      overall: undefined,
      topImprovements: [],
      errors: [],
      verdictMessage: 'INCONCLUSIVE: budget cap exceeded before any cycle completed.',
    };
  }

  const receipt: TakesQualityReceipt = {
    schema_version: 1,
    ts,
    rubric_version: RUBRIC_VERSION,
    rubric_sha8,
    corpus: { source, n_takes: nTakes, slug_prefix: opts.slugPrefix ?? null, corpus_sha8 },
    prompt_sha8,
    models_sha8,
    models: [...models],
    cycles_run: successes_per_cycle.length,
    successes_per_cycle,
    verdict: lastAggregate.verdict,
    scores: lastAggregate.dimensions,
    overall_score: lastAggregate.overall ?? null,
    cost_usd: roundCost(cumulativeCost),
    improvements: lastAggregate.topImprovements,
    errors: lastAggregate.errors,
    verdictMessage: lastAggregate.verdictMessage,
    protocol_version: TAKES_QUALITY_PROTOCOL_VERSION,
    correction_selection_rule: 'corrected_if_valid',
    ...(corrections.length > 0 ? { corrections } : {}),
  };

  return { receipt, budgetAborted };
}

function roundCost(n: number): number {
  return Math.round(n * 10000) / 10000;
}
