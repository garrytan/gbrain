/**
 * judge-runner.ts — prompt-agnostic LLM-as-judge call runner (plan D5/D10).
 *
 * Owns everything about a judge call that is NOT dataset-specific: the chat
 * client seam, bounded retries with backoff, the closed `judge_error`
 * vocabulary, usage capture, per-call cost via the ONE canonical pricing
 * table, and a running spend ledger with a soft-stop. The prompt text and
 * the verdict-parsing rule come from the caller (LongMemEval's live in
 * `src/eval/longmemeval/judge.ts`; LoCoMo/BEAM later reuse this file).
 *
 * INVARIANT (D10/D11): a judge malfunction is a `judge_error`, never a
 * `verdict: 'incorrect'`. Timeouts and 429s are retried twice with
 * exponential backoff; when exhausted they land as `timeout` / `rate_limit`.
 * A refusal / content-filter stop, an empty completion, a completion the
 * caller's parser cannot classify (`malformed`), and any other transport
 * failure (`provider_error`) are errors too. The caller decides how the
 * headline scores them (LongMemEval: as incorrect, plan D16) — this module
 * only keeps the two classes apart.
 *
 * INVARIANT: cost is derived from the RETURNED usage through
 * `canonicalLookup` (model-pricing.ts). An unpriced model yields
 * `cost_usd: null`, never 0 — the ledger counts such calls separately so a
 * budget can refuse to run against a model it cannot price.
 */

import type { ChatOpts, ChatResult } from '../../core/ai/gateway.ts';
import { canonicalLookup } from '../../core/model-pricing.ts';
import {
  cacheBuckets, conservativeCapHoldUsd, evalChatCostUsd, knownChatUsage,
  measuredInputTokens, reportedInputTokens, reportedOutputTokens, summarizeFailedCall, type ChatCallUsage,
} from '../../core/budget/chat-usage.ts';
import { overrideFor, type PricingOverrides } from '../../core/budget/reservation-cost.ts';

/** The judge chat seam: the gateway's `chat` in production, a canned fn in tests. */
export type JudgeChatFn = (opts: ChatOpts) => Promise<ChatResult>;

export type JudgeVerdict = 'correct' | 'incorrect';

/** Closed vocabulary; pinned by test/longmemeval-judge.test.ts. */
export type JudgeErrorClass = 'timeout' | 'rate_limit' | 'empty' | 'refusal' | 'malformed' | 'provider_error';
export const JUDGE_ERROR_CLASSES: readonly JudgeErrorClass[] = Object.freeze(['timeout', 'rate_limit', 'empty', 'refusal', 'malformed', 'provider_error']);

export type JudgeUsage = ChatCallUsage;

interface JudgeOutcomeBase {
  /** Requested `provider:model` id. */
  model: string;
  /** API-returned model snapshot id when the provider reported one (D30). */
  response_model: string | null;
  /** Completion text of the LAST attempt (empty when every attempt threw). */
  raw: string;
  /** Summed over every attempt — retries cost money too. */
  usage: JudgeUsage;
  /** null when the model is unpriced. */
  cost_usd: number | null;
  unknown_attempts?: number;
  unknown_hold_usd?: number;
  attempts: number;
}

export type JudgeOutcome =
  | (JudgeOutcomeBase & { kind: 'verdict'; verdict: JudgeVerdict })
  | (JudgeOutcomeBase & { kind: 'error'; judge_error: JudgeErrorClass; detail: string });

export interface JudgeAttemptSettlement {
  knownCostUsd: number | null;
  unknownHoldUsd: number;
  unknownAttempts?: number;
  unbilled: boolean;
  reportedInputTokens: number;
}

export interface RunJudgeOpts {
  client: JudgeChatFn;
  overrides?: PricingOverrides;
  model: string;
  /** The single user message (the official scorers send exactly one). */
  prompt: string;
  system?: string;
  maxTokens: number;
  maxRetries?: number;
  temperature?: number;
  /** `'off'`: the lowest thinking setting the model accepts (`ChatOpts.thinking`). Pass a `maxTokens` that leaves room for it. */
  thinking?: 'off';
  /**
   * Dataset-specific verdict rule over the trimmed, non-empty completion.
   * Return null when the text is neither a yes nor a no → `malformed`.
   */
  parse: (raw: string) => JudgeVerdict | null;
  /** Retries after the first attempt on timeout / rate_limit (default 2). */
  retries?: number;
  /** Base backoff in ms; attempt i sleeps backoffMs * 2^i (default 500). Test seam. */
  backoffMs?: number;
  /** Sleep seam (default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Estimated input tokens for conservative partial/unknown attempt holds. */
  estimatedInputTokens?: number;
  /** Reserve headroom before a retry attempt (attempt >= 1). Returning null stops retries. */
  reserveRetry?: () => number | null;
  /** Settle each attempt immediately after it finishes (before retry reservation or sleep). */
  onAttemptSettled?: (attemptIndex: number, holdUsd: number | null, settlement: JudgeAttemptSettlement) => void;
  /** Hold reserved by the caller for attempt 0 (forwarded to onAttemptSettled). */
  initialHoldUsd?: number | null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function numericStatus(err: unknown): number | undefined {
  const e = err as { status?: unknown; statusCode?: unknown; cause?: unknown } | null | undefined;
  if (!e || typeof e !== 'object') return undefined;
  for (const k of ['status', 'statusCode'] as const) {
    if (typeof e[k] === 'number') return e[k] as number;
  }
  return e.cause ? numericStatus(e.cause) : undefined;
}

/** Transport-failure classifier: 429 / rate-limit prose → rate_limit; abort / timeout → timeout; else provider_error. */
export function classifyJudgeTransportError(err: unknown): Extract<JudgeErrorClass, 'timeout' | 'rate_limit' | 'provider_error'> {
  const status = numericStatus(err);
  if (status === 429) return 'rate_limit';
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (/\b429\b|rate.?limit|too many requests|overloaded/.test(msg)) return 'rate_limit';
  if (/timeout|timed.?out|etimedout|deadline exceeded|aborted/.test(msg)) return 'timeout';
  return 'provider_error';
}

/** Cost of one call from returned usage; null when the model has no canonical price. */
export function judgeCallCostUsd(model: string, usage: JudgeUsage, overrides?: PricingOverrides): number | null {
  if (!knownChatUsage(usage)) return null;
  return evalChatCostUsd(model, usage.input_tokens, usage.output_tokens, overrides, cacheBuckets(usage));
}

/** Pre-call estimate from token counts; null when unpriced. */
export function estimateJudgeCallUsd(model: string, inputTokens: number, outputTokens: number, overrides?: PricingOverrides): number | null {
  return evalChatCostUsd(model, inputTokens, outputTokens, overrides);
}

export function isJudgeModelPriced(model: string, overrides?: PricingOverrides): boolean {
  return !!(overrideFor(model, overrides) ?? canonicalLookup(model));
}

/**
 * Run one judge call with bounded retries. Never throws for a transport
 * failure — every path returns a `JudgeOutcome`. Only the caller's
 * `AbortSignal` (already-aborted) or a bug in `parse` can surface as a throw.
 */
function accumulateUsage(target: JudgeUsage, src: ChatCallUsage): void {
  target.input_tokens += reportedInputTokens(src);
  target.output_tokens += reportedOutputTokens(src);
  for (const key of ['cache_read_tokens', 'cache_creation_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens'] as const) {
    const val = src[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) target[key] = (target[key] ?? 0) + val;
  }
  if (src.cache_write_ttl) target.cache_write_ttl = src.cache_write_ttl;
}

function settleAttemptAccounting(
  opts: RunJudgeOpts, usage: JudgeUsage, attemptUsage: JudgeUsage | null | undefined,
  effectiveInputTokens: number,
): { cost: number | null; markUnknown: boolean; settlement: JudgeAttemptSettlement } {
  if (knownChatUsage(attemptUsage)) {
    accumulateUsage(usage, attemptUsage);
    const cost = judgeCallCostUsd(opts.model, attemptUsage, opts.overrides);
    const hold = cost === null ? (conservativeCapHoldUsd(opts.model, attemptUsage, effectiveInputTokens, opts.maxTokens, opts.overrides) ?? 0) : 0;
    return { cost, markUnknown: false, settlement: { knownCostUsd: cost, unknownHoldUsd: hold, unbilled: false, reportedInputTokens: measuredInputTokens(attemptUsage) } };
  }
  const hold = conservativeCapHoldUsd(opts.model, attemptUsage, effectiveInputTokens, opts.maxTokens, opts.overrides) ?? 0;
  return { cost: null, markUnknown: true, settlement: { knownCostUsd: null, unknownHoldUsd: hold, unknownAttempts: 1, unbilled: false, reportedInputTokens: measuredInputTokens(attemptUsage) } };
}

function settleFailedAttemptAccounting(
  opts: RunJudgeOpts, usage: JudgeUsage, err: unknown,
  effectiveInputTokens: number,
): { cost: number | null; markUnknown: boolean; recordCost: boolean; settlement: JudgeAttemptSettlement } {
  const failed = summarizeFailedCall(err, opts.model, effectiveInputTokens, opts.maxTokens, opts.overrides);
  if (failed.usage) accumulateUsage(usage, failed.usage);
  const hasKnown = failed.knownCostUsd !== null && (failed.knownCostUsd > 0 || !failed.hasUnknownAttempt);
  const markUnknown = failed.hasUnknownAttempt && (failed.usage !== null || (failed.knownCostUsd ?? 0) > 0);
  const cost = failed.unbilled ? 0 : (hasKnown ? failed.knownCostUsd : null);
  return {
    cost,
    markUnknown,
    recordCost: failed.usage !== null || markUnknown,
    settlement: {
      knownCostUsd: cost,
      unknownHoldUsd: failed.unbilled ? 0 : failed.unknownHoldUsd,
      ...(!failed.unbilled && failed.hasUnknownAttempt ? { unknownAttempts: Math.max(1, failed.unknownAttemptCount) } : {}),
      unbilled: failed.unbilled,
      reportedInputTokens: failed.maxReportedInputTokens,
    },
  };
}

export async function runJudge(opts: RunJudgeOpts): Promise<JudgeOutcome> {
  const retries = opts.retries ?? 2;
  const backoffMs = opts.backoffMs ?? 500;
  const sleep = opts.sleep ?? defaultSleep;
  const usage: JudgeUsage = { input_tokens: 0, output_tokens: 0 };
  const priced = isJudgeModelPriced(opts.model, opts.overrides);
  let knownCostUsd = 0;
  let hasKnownCost = false;
  let sawUnknownCost = false;
  const recordAttemptCost = (cost: number | null) => {
    if (!priced) return;
    if (cost !== null && Number.isFinite(cost)) {
      knownCostUsd += cost;
      hasKnownCost = true;
    } else {
      sawUnknownCost = true;
    }
  };
  let attempts = 0;
  let unknownAttempts = 0;
  let unknownHoldUsd = 0;
  let responseModel: string | null = null;
  const base = (raw: string): JudgeOutcomeBase => ({
    model: opts.model,
    response_model: responseModel,
    raw,
    usage: { ...usage },
    cost_usd: !priced ? null : (hasKnownCost ? knownCostUsd : (sawUnknownCost ? null : 0)),
    ...(unknownAttempts > 0 ? { unknown_attempts: unknownAttempts } : {}),
    ...(unknownHoldUsd > 0 ? { unknown_hold_usd: unknownHoldUsd } : {}),
    attempts,
  });

  let effectiveInputTokens = opts.estimatedInputTokens ?? 0;
  let currentHold: number | null = opts.initialHoldUsd ?? null;
  const settle = (attempt: number, settlement: JudgeAttemptSettlement) => {
    effectiveInputTokens = Math.max(effectiveInputTokens, settlement.reportedInputTokens);
    unknownAttempts += settlement.unknownAttempts ?? 0;
    unknownHoldUsd += settlement.unknownHoldUsd;
    opts.onAttemptSettled?.(attempt, currentHold, settlement);
    currentHold = null;
  };
  for (let attempt = 0; ; attempt++) {
    attempts++;
    let res: ChatResult;
    try {
      res = await opts.client({
        model: opts.model,
        ...(opts.system !== undefined ? { system: opts.system } : {}),
        messages: [{ role: 'user', content: opts.prompt }],
        maxTokens: opts.maxTokens,
        ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.thinking ? { thinking: opts.thinking } : {}),
        ...(opts.signal ? { abortSignal: opts.signal } : {}),
        allowFallback: false,
      });
    } catch (err) {
      const { cost, markUnknown, recordCost, settlement } = settleFailedAttemptAccounting(opts, usage, err, effectiveInputTokens);
      if (markUnknown) usage.unknown_usage = true;
      if (recordCost) recordAttemptCost(cost);
      settle(attempt, settlement);
      const cls = classifyJudgeTransportError(err);
      const retryable = cls === 'timeout' || cls === 'rate_limit';
      if (retryable && attempt < retries && !opts.signal?.aborted) {
        if (opts.reserveRetry) {
          const nextHold = opts.reserveRetry();
          if (nextHold === null) {
            return { kind: 'error', judge_error: cls, detail: err instanceof Error ? err.message : String(err), ...base('') };
          }
          currentHold = nextHold;
        }
        try {
          await sleep(backoffMs * 2 ** attempt);
        } catch (sleepErr) {
          if (currentHold !== null) {
            opts.onAttemptSettled?.(attempt + 1, currentHold, { knownCostUsd: 0, unknownHoldUsd: 0, unbilled: true, reportedInputTokens: 0 });
            currentHold = null;
          }
          throw sleepErr;
        }
        continue;
      }
      return { kind: 'error', judge_error: cls, detail: err instanceof Error ? err.message : String(err), ...base('') };
    }
    const { cost, markUnknown, settlement } = settleAttemptAccounting(opts, usage, res.usage, effectiveInputTokens);
    if (markUnknown) usage.unknown_usage = true;
    recordAttemptCost(cost);
    settle(attempt, settlement);
    responseModel = res.responseModel ?? null;
    const raw = typeof res.text === 'string' ? res.text : '';
    if (res.stopReason === 'refusal' || res.stopReason === 'content_filter') {
      return { kind: 'error', judge_error: 'refusal', detail: `stop_reason=${res.stopReason}`, ...base(raw) };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { kind: 'error', judge_error: 'empty', detail: `empty completion (stop_reason=${res.stopReason})`, ...base(raw) };
    }
    const verdict = opts.parse(trimmed);
    if (verdict === null) {
      return { kind: 'error', judge_error: 'malformed', detail: 'completion is neither a yes nor a no', ...base(raw) };
    }
    return { kind: 'verdict', verdict, ...base(raw) };
  }
}

/**
 * Running spend ledger for one judge lane. `maxUsd === null` means no cap
 * (`--max-usd off`). The soft-stop is PROJECTED: `canAfford(next)` is false
 * once actual + next would exceed the cap, so a run never overshoots by more
 * than the calls already in flight. Unpriced calls are counted, not summed.
 */
export class BudgetLedger {
  actualUsd = 0;
  unknownHoldUsd = 0;
  unknownAttempts = 0;
  inFlightUsd = 0;
  calls = 0;
  unpricedCalls = 0;
  skipped = 0;

  constructor(readonly maxUsd: number | null, readonly estimateUsd: number | null) {}

  canAfford(nextUsd: number | null): boolean {
    if (this.maxUsd === null) return true;
    if (nextUsd === null || !Number.isFinite(nextUsd) || nextUsd < 0) return false;
    return this.actualUsd + this.unknownHoldUsd + this.inFlightUsd + nextUsd <= this.maxUsd;
  }

  reserve(projectedUsd: number | null): number | null {
    if (!this.canAfford(projectedUsd)) return null;
    const hold = projectedUsd !== null && Number.isFinite(projectedUsd) && projectedUsd > 0 ? projectedUsd : 0;
    this.inFlightUsd += hold;
    return hold;
  }

  settleAttempt(holdUsd: number, knownCostUsd: number | null, unknownHoldUsd = 0, unknownAttempts = unknownHoldUsd > 0 ? 1 : 0): void {
    this.inFlightUsd = Math.max(0, this.inFlightUsd - holdUsd);
    if (knownCostUsd !== null && Number.isFinite(knownCostUsd) && knownCostUsd > 0) {
      this.actualUsd += knownCostUsd;
    }
    if (Number.isFinite(unknownHoldUsd) && unknownHoldUsd > 0) {
      this.unknownHoldUsd += unknownHoldUsd;
    }
    if (Number.isSafeInteger(unknownAttempts) && unknownAttempts > 0) this.unknownAttempts += unknownAttempts;
  }

  recordRow(costUsd: number | null): void {
    this.calls++;
    if (costUsd === null) this.unpricedCalls++;
  }

  settle(holdUsd: number, costUsd: number | null, fallbackCapUsd?: number | null): void {
    this.settleAttempt(holdUsd, costUsd, costUsd === null && fallbackCapUsd != null ? fallbackCapUsd : 0);
    this.recordRow(costUsd);
  }

  record(costUsd: number | null): void {
    this.calls++;
    if (costUsd === null) this.unpricedCalls++;
    else this.actualUsd += costUsd;
  }

  markSkipped(): void {
    this.skipped++;
  }

  get exhausted(): boolean {
    return this.maxUsd !== null && this.actualUsd + this.unknownHoldUsd > this.maxUsd;
  }

  snapshot() {
    return {
      max_usd: this.maxUsd,
      estimate_usd: this.estimateUsd,
      actual_usd: this.actualUsd,
      ...(this.unknownHoldUsd > 0 ? { unknown_hold_usd: this.unknownHoldUsd } : {}),
      ...(this.unknownAttempts > 0 ? { unknown_attempts: this.unknownAttempts } : {}),
      calls: this.calls,
      unpriced_calls: this.unpricedCalls,
      skipped: this.skipped,
    };
  }
}
