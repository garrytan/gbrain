/**
 * `enrich` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import { rethrowIfAborted } from '../../abort-check.ts';
import type { BrainEngine } from '../../engine.ts';
import { opError } from '../../ops/contract.ts';
import type { MinionHandler } from '../types.ts';

/**
 * v0.41.39 (#1700) — enrich. NOT in PROTECTED_JOB_NAMES: per-call cost is
 * bounded by data.maxCostUsd (default DEFAULT_MAX_COST_USD, or the job's
 * spend authorization cap) and the handler re-creates the BudgetTracker in
 * its own process. BudgetExhausted is caught at the core level and returned
 * as result.budget_exhausted; under a spend authorization (`ctx.spend`) it is
 * terminal instead: the job dies with the group's exhaustion envelope.
 * Strict per-source: the CLI fans out one job per source when --source is
 * omitted, so a job ALWAYS carries data.sourceId.
 */
export function makeEnrichHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    rethrowIfAborted(job.signal, 'enrich aborted');
    const { runEnrichCore } = await import('../../../commands/enrich.ts');
    const sourceId = typeof job.data.sourceId === 'string' ? job.data.sourceId : undefined;
    if (!sourceId) {
      throw new Error('enrich Minion job requires data.sourceId (CLI fans out one job per source)');
    }
    const types = Array.isArray(job.data.types)
      ? (job.data.types as string[])
      : undefined;
    const order = typeof job.data.order === 'string' ? job.data.order : undefined;
    // A run of this job that lost its answers is not repeated by the job's own retry, also with --force.
    const [queued] = job.data.force ? await engine.executeRaw<{ created_at: string | Date }>('SELECT created_at FROM minion_jobs WHERE id=$1', [job.id]) : [];
    const result = await runEnrichCore(engine, {
      sourceId,
      types: types as import('../../types.ts').PageType[] | undefined,
      order: order as import('../../../commands/enrich.ts').EnrichOrder | undefined,
      limit: typeof job.data.limit === 'number' ? job.data.limit : undefined,
      workers: typeof job.data.workers === 'number' ? job.data.workers : undefined,
      model: typeof job.data.model === 'string' ? job.data.model : undefined,
      maxCostUsd: typeof job.data.maxCostUsd === 'number' ? job.data.maxCostUsd
        : job.spend ? (job.spend.record.cap_usd ?? Infinity) : undefined,
      minContextChars: typeof job.data.minContextChars === 'number' ? job.data.minContextChars : undefined,
      thinThreshold: typeof job.data.thinThreshold === 'number' ? job.data.thinThreshold : undefined,
      reenrichAfterMs: typeof job.data.reenrichAfterMs === 'number' ? job.data.reenrichAfterMs : undefined,
      dryRun: !!job.data.dryRun,
      force: !!job.data.force,
      ...(queued ? { forcedAt: new Date(queued.created_at) } : {}),
    }, job.signal);
    rethrowIfAborted(job.signal, 'enrich aborted');
    if (result.pages_outcome_unknown) {
      throw opError('write_outcome_unknown', `${result.pages_enriched} page(s) enriched; for ${result.pages_outcome_unknown} the model answered but the database stayed unreachable, so whether they were saved is unknown (first: ${result.first_failure ?? 'unknown page'}).`,
        'gbrain does not ask the model about these pages again by itself, because that could pay twice. If the user agrees to pay again, run gbrain enrich --thin --force.',
        { reason: 'paid_call_unanswered', retryable: false });
    }
    if (job.spend && result.budget_exhausted && result.budget_exhausted_reason !== 'hook') {
      const { spendRefusal } = await import('../spend-authorization.ts');
      throw await spendRefusal(engine, job, job.spend.record, result.budget_exhausted_reason === 'no_pricing' && result.budget_exhausted_model
        ? { kind: 'no_pricing', model: result.budget_exhausted_model }
        : { kind: 'cost' });
    }
    return result;
  };
}
