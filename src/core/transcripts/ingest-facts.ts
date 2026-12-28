/**
 * ingest-facts.ts — the `--facts` lane of transcripts ingest (cathedral-4).
 *
 * ONE `runExtractConversationFactsCore` invocation per run (the batch
 * `slugs` selector), wrapped in ONE `withBudgetTracker` — passing a tracker
 * via opts alone is not accounting (the gateway reads AsyncLocalStorage),
 * and per-slug core invocations multiply config resolution, checkpoint IO,
 * and receipt writes by page count.
 *
 * Targets EVERY slug the ingest touched, INCLUDING hash-skipped pages (an
 * earlier no-facts import then a re-run with the facts flag must still
 * extract); the extractor's durable-outcome/version-token gate dedupes the
 * already-extracted ones. Respects the brain-wide `facts.extraction_enabled`
 * kill-switch with a notice, never a throw (the core throws on disabled; the
 * pre-check is the sweep pattern).
 */

import type { BrainEngine } from '../engine.ts';
import { isFactsExtractionEnabled } from '../facts/extract.ts';
import { BudgetTracker, loadPricingOverrides, type BudgetReason } from '../budget/budget-tracker.ts';
import { withBudgetTracker } from '../ai/gateway.ts';
import { conversationFactsCostCap } from '../facts/conversation-budget.ts';
import {
  DEFAULT_MAX_COST_USD,
  runExtractConversationFactsCore,
} from '../../commands/extract-conversation-facts.ts';

export interface IngestFactsResult {
  pages: number;
  pagesFailed: number;
  spentUsd?: number;
  skippedDisabled?: boolean;
  budgetExhausted?: boolean;
  budgetReason?: BudgetReason;
  pagesSkippedTooLarge?: number;
  pagesLockSkipped?: number;
  pagesSkippedRetryPaused?: number;
  pagesRetryPaused?: number;
}

export async function runIngestFacts(
  engine: BrainEngine,
  opts: { sourceId: string; slugs: string[]; maxCostUsd?: number; quiet?: boolean },
): Promise<IngestFactsResult & { complete: boolean }> {
  if (!(await isFactsExtractionEnabled(engine))) {
    if (!opts.quiet) {
      console.error(
        'transcripts ingest: facts extraction is disabled brain-wide ' +
          '(facts.extraction_enabled=false) — pages imported, facts skipped',
      );
    }
    return { pages: 0, pagesFailed: 0, skippedDisabled: true, complete: false };
  }

  const pricingOverrides = await loadPricingOverrides(engine);
  const tracker = new BudgetTracker({
    maxCostUsd: await conversationFactsCostCap(engine, opts.maxCostUsd ?? DEFAULT_MAX_COST_USD, opts.maxCostUsd !== undefined, pricingOverrides),
    label: 'transcripts-ingest-facts',
    pricingOverrides,
  });
  const result = await withBudgetTracker(tracker, () =>
    runExtractConversationFactsCore(engine, {
      sourceId: opts.sourceId,
      slugs: opts.slugs,
      budgetTracker: tracker,
    }),
  );
  // Count finished pages on both publication paths, including durable outcomes
  // found on replay. A lock skip or a pending managed batch still needs a retry.
  const finished = result.pages_processed + result.pages_marked_non_extractable
    + result.pages_skipped_completed + result.pages_skipped_non_extractable;
  return { complete: !result.budget_exhausted && finished === opts.slugs.length,
    pages: opts.slugs.length, pagesFailed: result.pages_failed, spentUsd: tracker.totalSpent,
    pagesSkippedRetryPaused: result.pages_skipped_retry_paused, pagesRetryPaused: result.pages_retry_paused,
    budgetExhausted: result.budget_exhausted === true, ...(result.budget_reason ? { budgetReason: result.budget_reason } : {}),
    pagesSkippedTooLarge: result.pages_skipped_too_large, pagesLockSkipped: result.pages_lock_skipped };
}
