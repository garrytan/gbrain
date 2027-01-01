/**
 * The approved spend cap of a foreground `gbrain embed` run (fix wave 13
 * P1.18, from PR #6400). Consent returns an Authorization with `cap_usd`; the
 * run spends under a BudgetTracker holding that cap, so every embedding,
 * multimodal and OCR call reserves before it is sent. The first refused
 * reservation aborts the run's signal before the refusal propagates: the
 * page and batch catches see a shutdown, not a chunk failure (no quarantine
 * strike, no per-chunk fan-out), vectors already installed stay banked, and
 * the CLI exits BUDGET_STOP_EXIT_CODE with the command that resumes.
 */
import { formatUsdAmount } from './budget/format-usd.ts';
import { withoutCaps, type CapSource } from './consent.ts';
import { BudgetExhausted, BudgetTracker, type PricingOverrides } from './budget/budget-tracker.ts';
import { getCurrentBudgetTracker, withBudgetTracker } from './ai/gateway.ts';
import { shellQuote } from './shell-quote.ts';
import { anyAbortSignal } from './abort-signals.ts';

/** Abort reason set by `embedCostCap` on exhaustion so install paths distinguish a cost-cap stop from operator/watchdog cancellation. */
export const COST_CAP_ABORT_REASON = Symbol.for('gbrain.costCapAbort');

export function isCostCapAbort(signal?: AbortSignal | null): boolean {
  return Boolean(signal?.aborted && signal.reason === COST_CAP_ABORT_REASON);
}

/** Abort reason of a run that used up its own time: what it already paid for is kept, as with a cost-cap stop. */
export const RUN_TIME_ABORT_REASON = Symbol.for('gbrain.embedRunTimeAbort');

/** The run stopped itself, at its cost cap or its time limit, so the vectors in hand are saved; a cancelled caller saves nothing. */
export function stoppedByOwnLimit(signal?: AbortSignal | null): boolean {
  return isCostCapAbort(signal) || Boolean(signal?.aborted && signal.reason === RUN_TIME_ABORT_REASON);
}

/** A caller's own time limit for an embed run: after `ms` the run stops and keeps what it paid for. With `keepOnAbort` it does so too when `signal` stops it. */
export function embedRunTimeLimit(ms: number, signal?: AbortSignal, keepOnAbort = false): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController(), stop = () => controller.abort(RUN_TIME_ABORT_REASON);
  const timer = Number.isFinite(ms) ? setTimeout(stop, Math.min(2 ** 31 - 1, Math.max(1, ms))) : undefined;
  if (keepOnAbort && signal?.aborted) stop();
  else if (keepOnAbort) signal?.addEventListener('abort', stop, { once: true });
  const either = anyAbortSignal(signal && !keepOnAbort ? [signal, controller.signal] : [controller.signal]);
  return { signal: either.signal, dispose: () => { clearTimeout(timer); signal?.removeEventListener?.('abort', stop); either.dispose(); } };
}

/** The same for a job, which its worker stops at `deadlineAtMs`: the run ends up to a minute earlier, so what it paid for is saved while the job still holds its claim. */
export const embedJobTimeLimit = (deadlineAtMs: number | null | undefined, signal?: AbortSignal): { signal: AbortSignal; dispose: () => void } => {
  const left = deadlineAtMs == null ? Infinity : deadlineAtMs - Date.now();
  return embedRunTimeLimit(left - Math.min(60_000, left / 10), signal);
};

/** Such a job isn't done: it fails, so nothing counts it as finished, and the next run goes on. */
export const embedJobTimeLimitError = (job: string, embedded: number): Error =>
  new Error(`${job} stopped at its time limit (aborted: timeout): ${embedded} passage(s) were embedded and saved, and the next embed run goes on with the rest.`);

export interface EmbedCostCap {
  readonly signal: AbortSignal;
  /** The cap's refusal once the run reached it; null while under it. */
  hit(): BudgetExhausted | null;
  /** Dollars the run has spent under the cap so far. */
  spent(): number;
  metered<T>(fn: () => Promise<T>): Promise<T>;
}

export interface EmbedCostStopFields {
  reason?: string;
  /** The tracker's refusal reason: `cost`, or `no_pricing` (a model with no known price under a user cap). */
  budget_reason?: string;
  cap_usd?: number;
  spent_usd?: number;
  /** A refused reservation: the worst-case cost of the request that did not fit, and what in-flight requests held. */
  projected_usd?: number;
  outstanding_usd?: number;
  cap_source?: CapSource;
  resume_command?: string;
}

/** An approved run without a cap shows what it has cost so far. */
export const embedSpendShown = (): boolean => getCurrentBudgetTracker() !== null;
export function showEmbedSpend<T>(pricingOverrides: PricingOverrides | undefined, run: () => Promise<T>): Promise<T> {
  return withBudgetTracker(new BudgetTracker({ label: 'embed', showSpend: true, pricingOverrides }), run);
}

/**
 * Null when the authorization carries no finite positive cap (nothing to meter).
 * `pricingOverrides` is the brain's `pricing.overrides` (loadPricingOverrides),
 * so an operator-declared rate prices the run the same way a queued embed job does.
 */
export function embedCostCap(capUsd: number | null | undefined, capSource: CapSource | null | undefined, pricingOverrides?: PricingOverrides): EmbedCostCap | null {
  if (typeof capUsd !== 'number' || !Number.isFinite(capUsd) || capUsd <= 0) return null;
  const tracker = new BudgetTracker({ maxCostUsd: capUsd, label: 'embed', showSpend: true, ...(capSource ? { capSource } : {}), ...(pricingOverrides ? { pricingOverrides } : {}) });
  const controller = new AbortController();
  let refusal: BudgetExhausted | null = null;
  // The refusal itself (cost, or a model with no price under a user cap) is kept for the verdict.
  const keep = (err: unknown): never => { if (err instanceof BudgetExhausted) refusal ??= err; throw err; };
  const reserve = tracker.reserve.bind(tracker), admit = tracker.admitReservation.bind(tracker);
  tracker.reserve = estimate => { try { return reserve(estimate); } catch (err) { return keep(err); } };
  tracker.admitReservation = (estimate, opts) => admit(estimate, opts).catch(keep);
  tracker.onExhausted(() => controller.abort(COST_CAP_ABORT_REASON));
  return {
    signal: controller.signal,
    hit: () => refusal ?? (controller.signal.aborted
      ? new BudgetExhausted(`embed reached its ${formatUsdAmount(capUsd)} cost cap`, { reason: 'cost', spent: tracker.totalSpent, cap: capUsd })
      : null),
    spent: () => tracker.totalSpent,
    metered: fn => withBudgetTracker(tracker, fn),
  };
}

/**
 * Record the stop on `result`. The resume command is the run itself without
 * its approval flags, so the user approves the rest again: a slug run skips
 * chunks that already have vectors, a stale run picks up where this one stopped,
 * and an `--all` run goes on without `--start-over`, which would pay for every page again.
 */
export function noteEmbedCostStop(result: EmbedCostStopFields, refusal: BudgetExhausted, args: readonly string[]): void {
  const resume = withoutCaps(args).filter(a => a !== '--yes' && a !== '--json' && a !== '--start-over');
  result.reason = 'cost_cap';
  result.budget_reason = refusal.reason;
  result.cap_usd = refusal.cap;
  result.spent_usd = refusal.spent;
  if (refusal.projected !== undefined) result.projected_usd = refusal.projected;
  if (refusal.outstanding !== undefined) result.outstanding_usd = refusal.outstanding;
  if (refusal.capSource) result.cap_source = refusal.capSource;
  result.resume_command = ['gbrain', 'embed', ...resume].map(shellQuote).join(' ');
}

/** The stdout verdict line for a cost-cap stop. */
export function embedCostStopVerdict(result: EmbedCostStopFields, refusal?: BudgetExhausted | null): string {
  // A stop below the cap is a refused reservation: say what was spent and what the next request would have held.
  const fmt4 = (usd: number) => usd === 0 || usd >= 0.0001 ? `$${usd.toFixed(4)}` : formatUsdAmount(usd);
  const shortfall = result.projected_usd !== undefined && (result.spent_usd ?? 0) < (result.cap_usd ?? 0);
  const inFlight = (result.outstanding_usd ?? 0) > 0 ? `, with ${fmt4(result.outstanding_usd ?? 0)} in flight` : '';
  const why = result.budget_reason === 'no_pricing' && refusal
    ? refusal.message
    : shortfall
    ? `the run spent ${fmt4(result.spent_usd ?? 0)} of its approved ${formatUsdAmount(result.cap_usd ?? 0)}${result.cap_source === 'derived' ? ' derived' : ''} cost cap; `
      + `reserving the next request (worst-case ${fmt4(result.projected_usd ?? 0)}${inFlight}) would exceed the cap`
    : `the run reached its approved ${formatUsdAmount(result.cap_usd ?? 0)} cost cap after spending ${fmt4(result.spent_usd ?? 0)}`;
  return `[embed] stopped (reason: cost_cap): ${why}; embeddings already written are kept. `
    + `Resume, after the user approves more spend: ${result.resume_command} --max-usd <usd>`;
}
