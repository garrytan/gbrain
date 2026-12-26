/** Degradation-stamp helpers shared by hybridSearch, its stages and hybridSearchCached. */
import type { DegradedStage, DegradedStageEntry, DegradedReason } from '../../types.ts';
import type { TokenBudgetMeta } from '../token-budget.ts';
import { isSpendHookStop } from '../../spend-hook/setting.ts';
import { isStatementTimeoutError } from '../../retry-matcher.ts';

/**
 * WP2/T3 — classify an embed/vector failure as a timeout vs a provider
 * error for the enumerated degraded[] reason codes (D6). Matches both the
 * embedQueryBounded deadline rejection and AbortSignal.timeout's
 * TimeoutError/AbortError, and a Postgres statement timeout (SQLSTATE 57014,
 * the keyword and title arms' `SET LOCAL statement_timeout`). The raw error text never rides the wire and
 * never reaches stderr either: the warnings name this class only.
 */
export function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/deadline \d+ms exceeded/.test(err.message)) return true;
  if (isStatementTimeoutError(err)) return true;
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

/** Why a stage that calls a model failed. `spend_hook`: the owner's spending hook stopped the call. */
export function failureReason(err: unknown): 'timeout' | 'spend_hook' | 'provider_error' {
  return isTimeoutError(err) ? 'timeout' : isSpendHookStop(err) ? 'spend_hook' : 'provider_error';
}

/** WP2/T3 — append a degraded stage once (stages are set-like per response). */
export function pushDegraded(
  list: DegradedStageEntry[],
  stage: DegradedStage,
  reason?: DegradedReason,
): void {
  if (list.some((d) => d.stage === stage)) return;
  list.push(reason ? { stage, reason } : { stage });
}

/**
 * WP2/T3 — budget-stage stamp shared by the enforceTokenBudget call sites.
 * Two distinct stages so consumers can tell "empty" from "clipped":
 * budget_truncated when the minKeep failsafe kept one truncated copy
 * (results non-empty); budget_dropped_all when the strict packer returned
 * [] (kept 0 with drops, under GBRAIN_SEARCH_SALVAGE=off).
 */
export function stampBudgetStage(list: DegradedStageEntry[], meta: TokenBudgetMeta): void {
  if (meta.truncated) pushDegraded(list, 'budget_truncated', 'first_result_truncated');
  else if (meta.kept === 0 && meta.dropped > 0) pushDegraded(list, 'budget_dropped_all');
  // Rows were cut from a page that still has some: without a mark, the next offset page skips them unseen.
  else if (meta.dropped > 0) pushDegraded(list, 'budget_truncated');
}
