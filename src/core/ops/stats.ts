/**
 * Thin op module for `get_stats` (GST-7094): keeps `gbrain stats` off the
 * heavier `ops/admin.ts` and `ops/stats-by.ts` import graphs on plain counter
 * reads while preserving the exact canonical `operations` order and behavior.
 */
import type { Operation, OperationContext, ParamDef } from './contract.ts';
import { localFederatedScope, sourceScopeOpts } from './context.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';

export const STATS_BY_PARAMS: Record<string, ParamDef> = {
  by: { type: 'string', description: "Group page counts: 'source', 'type' or 'source,type'." },
  since: { type: 'string', description: 'Effective date on/after: YYYY-MM-DD or 7d/2w/1y.' },
  collapse_aliases: { type: 'boolean', description: "Merge near-duplicate type names; lists each group's member types." },
};

const blank = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** Grouped mode runs when the caller passed any of the grouping params. */
export function wantsStatsBy(p: Record<string, unknown>): boolean {
  return !blank(p.by) || !blank(p.since) || p.collapse_aliases === true;
}

/**
 * #4592: the #4433 ladder, shared by the three diagnostic aggregates
 * (get_stats / get_health / get_brain_identity). Trusted local CLI keeps the
 * brain-wide view; every remote caller is confined to sourceScopeOpts(ctx)
 * (federated array > scalar > the unmatchable __all__ sentinel, which
 * fail-closes to zeros). Aggregates leak by subtraction, so they scope like
 * reads.
 */
export function diagnosticScope(ctx: OperationContext): { sourceId?: string; sourceIds?: string[] } {
  return !appliesRemoteReadPolicy(ctx.remote) ? {} : ctx.remote === false ? localFederatedScope(ctx) : sourceScopeOpts(ctx);
}

const get_stats: Operation = {
  name: 'get_stats',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Brain statistics (page count, chunk count, etc.) — remote callers see counters confined to their source grant. ' +
    'Pass by (source, type or source,type), since or collapse_aliases for live page counts per group instead, with distinct-slug totals so cross-source twins are not double counted.',
  params: STATS_BY_PARAMS,
  handler: async (ctx, p) => {
    if (wantsStatsBy(p)) return (await import('./stats-by.ts')).statsBy(ctx, p, diagnosticScope(ctx));
    return ctx.engine.getStats(diagnosticScope(ctx));
  },
  scope: 'admin',
  cliHints: { name: 'stats' },
};

export const statsOperations: Operation[] = [get_stats];
