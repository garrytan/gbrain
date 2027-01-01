/**
 * `extract-conversation-facts` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import { rethrowIfAborted } from '../../abort-check.ts';
import type { BrainEngine } from '../../engine.ts';
import { OperationError } from '../../ops/contract.ts';
import { UnrecoverableError } from '../errors.ts';
import type { MinionHandler } from '../types.ts';
import { loadPricingOverrides } from '../../budget/budget-tracker.ts';
import { conversationFactsCostCap } from '../../facts/conversation-budget.ts';
import { dateRefusal, readDateFilter } from '../../date-filter.ts';
// Leaf module (no flag surface of its own) — see that file for why this
// isn't imported from extract-conversation-facts.ts directly (#4135).
import { ALLOWED_TYPES, type AllowedType } from '../../facts/conversation-types.ts';

/**
 * v0.41.11.0 — extract-conversation-facts. NOT in PROTECTED_JOB_NAMES
 * because per-call cost is bounded by `data.max_cost_usd` (default
 * DEFAULT_MAX_COST_USD = $5) and the handler re-creates the
 * BudgetTracker inside its own process. BudgetExhausted is caught at
 * the core level and returned as `result.budget_exhausted: true` (NOT
 * a job failure) so the user can resume with a higher cap.
 */
export function makeExtractConversationFactsHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    rethrowIfAborted(job.signal, 'extract-conversation-facts aborted');
    const { DEFAULT_MAX_COST_USD, runExtractConversationFactsCore } = await import('../../../commands/extract-conversation-facts.ts');
    // ALLOWED_TYPES is the single source of truth for the conversation-facts
    // type allowlist (see src/core/facts/conversation-types.ts).
    const types = Array.isArray(job.data.types)
      ? (job.data.types as string[]).filter(
          (t): t is AllowedType => (ALLOWED_TYPES as readonly string[]).includes(t),
        )
      : undefined;
    // A row queued by an older release, or written past MinionQueue.add, can still hold a date nobody can read.
    const sinceIso = job.data.sinceIso == null ? undefined : readDateFilter(job.data.sinceIso);
    if (sinceIso === null) throw new UnrecoverableError(dateRefusal('sinceIso', job.data.sinceIso).message);
    const run = (sourceId: string, maxCostUsd: number | undefined) => runExtractConversationFactsCore(engine, {
      sourceId,
      types,
      slug: typeof job.data.slug === 'string' ? job.data.slug : undefined,
      slugs: Array.isArray(job.data.slugs) ? (job.data.slugs as unknown[]).filter((v): v is string => typeof v === 'string') : undefined,
      dryRun: !!job.data.dryRun,
      limit: typeof job.data.limit === 'number' ? job.data.limit : undefined,
      sinceIso,
      force: !!job.data.force,
      retryPaused: !!job.data.retryPaused,
      sleepMs: typeof job.data.sleepMs === 'number' ? job.data.sleepMs : undefined,
      segmentLimit: typeof job.data.segmentLimit === 'number' ? job.data.segmentLimit : undefined,
      maxCostUsd,
      overrideDisabled: !!job.data.overrideDisabled,
      includeCron: typeof job.data.includeCron === 'boolean' || typeof job.data.includeCron === 'string' ? job.data.includeCron : undefined,
      // v0.41.15.0 (D9): round-trip --workers via job.data.workers so
      // `gbrain extract-conversation-facts --background --workers 20`
      // works end-to-end.
      workers: typeof job.data.workers === 'number' ? job.data.workers : undefined,
    }, job.signal);
    let cap = typeof job.data.maxCostUsd === 'number' ? job.data.maxCostUsd : undefined;
    if (typeof job.data.sourceId === 'string' && job.data.sourceId) {
      const result = await run(job.data.sourceId, cap);
      rethrowIfAborted(job.signal, 'extract-conversation-facts aborted');
      return result;
    }
    // No source named: the sources the nightly phase reads. The job's cap, the default one too, covers them all together.
    cap ??= await conversationFactsCostCap(engine, DEFAULT_MAX_COST_USD, false, await loadPricingOverrides(engine));
    const sources: Array<{ source_id: string } & Awaited<ReturnType<typeof run>>> = [];
    const { conversationFactsSources } = await import('../../cycle/conversation-facts-backfill.ts');
    // Pages the job names are read wherever they are, as the same command does in the foreground.
    const named = job.data.slug != null || job.data.slugs != null;
    const { sources: readable, excluded } = await conversationFactsSources(engine, named ? [] : undefined);
    const notOwned: string[] = [];
    let spent = 0;
    for (const { id } of readable) {
      if (cap !== undefined && spent >= cap) break;
      const result = await run(id, cap === undefined ? undefined : cap - spent).catch((error: unknown) => {
        if (!named && error instanceof OperationError && error.code === 'owner_unavailable') return null;
        throw error;
      });
      if (!result) { notOwned.push(id); continue; }
      rethrowIfAborted(job.signal, 'extract-conversation-facts aborted');
      spent += result.spent_usd ?? 0;
      sources.push({ source_id: id, ...result });
    }
    return {
      sources,
      ...(excluded.length ? { sources_excluded: excluded } : {}),
      ...(notOwned.length ? { sources_skipped_not_owner: notOwned } : {}),
      facts_inserted: sources.reduce((n, s) => n + s.facts_inserted, 0),
      pages_processed: sources.reduce((n, s) => n + s.pages_processed, 0),
      pages_failed: sources.reduce((n, s) => n + s.pages_failed, 0),
      spent_usd: spent,
      budget_exhausted: (cap !== undefined && spent >= cap) || sources.some(s => s.budget_exhausted),
    };
  };
}
