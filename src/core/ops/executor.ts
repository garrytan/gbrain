/**
 * External-executor operations (docs/guides/external-executor.md).
 *
 * An external executor runs this brain's background work when
 * `jobs.executor = external`. It reads work signals from the outbox
 * (`list_events`), runs inline maintenance phases in bounded slices
 * (`run_maintenance`), and does the agentic phases with its own agents
 * (`plan_maintenance` → `submit_maintenance_result`). The operations also work
 * in `minions` mode, for testing.
 *
 * Every op but list_maintenance_phases needs the `executor` scope (a sibling
 * scope, not implied by admin). A source-bound grant may only name its own
 * sources. Never import from '../operations.ts' here (cycle).
 */
import type { Operation, OperationContext } from './contract.ts';
import { opError } from './contract.ts';
import { sourceScopeOpts } from './context.ts';

/** The source a call acts on: the named one when the grant covers it, else the grant's only source, else default. */
function executorSource(ctx: OperationContext, requested: unknown): string {
  const want = typeof requested === 'string' && requested ? requested : null;
  if (ctx.remote === false) return want ?? ctx.sourceId ?? 'default';
  const scope = sourceScopeOpts(ctx);
  const allowed = scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : null);
  if (!allowed) return want ?? 'default';
  if (want && !allowed.includes(want)) {
    throw opError('permission_denied', `This executor grant does not cover source ${want}.`, 'Call again with a source the grant names, or ask the brain host operator to bind the executor client to it.');
  }
  return want ?? allowed[0];
}

function allowedEventSources(ctx: OperationContext): string[] | null {
  if (ctx.remote === false) return null;
  const scope = sourceScopeOpts(ctx);
  return scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : null);
}

const list_maintenance_phases: Operation = {
  name: 'list_maintenance_phases',
  description: 'Maintenance phases an external executor can run: kind inline (run in bounded slices) or agentic (planned items an agent completes and submits back), whether a phase needs a source, and whether it spends on a model.',
  params: {},
  mutating: false,
  idempotent: true,
  scope: 'read',
  outputRedaction: 'no_stored_text', // static phase catalogue
  handler: async () => {
    const { listMaintenancePhases } = await import('../executor/external/maintenance.ts');
    return { phases: await listMaintenancePhases() };
  },
};

const run_maintenance: Operation = {
  name: 'run_maintenance',
  description: 'Run one bounded slice (about 60 s) of an inline maintenance phase under the brain cycle lock. Resume with next_cursor until done; the same idempotency_key and cursor return the stored result. A held lock answers maintenance_busy with retry_after_ms.',
  params: {
    phase: { type: 'string', required: true, description: 'An inline phase from list_maintenance_phases.' },
    source_id: { type: 'string', description: 'Source to run a source-scoped phase on; defaults to the grant\'s source.' },
    cursor: { type: 'string', description: 'next_cursor of the previous slice; omit to start.' },
    max_items: { type: 'number', description: 'Upper bound on items this slice handles, where the phase counts items.' },
    max_usd: { type: 'number', description: 'Spend ceiling for this slice; phases also keep their own configured budgets.' },
    dry_run: { type: 'boolean', description: 'Report what would run without writing.' },
    idempotency_key: { type: 'string', description: 'Repeat-safe key; the same key and cursor return the first result.' },
  },
  mutating: true,
  idempotent: true,
  scope: 'executor',
  outputRedaction: 'no_stored_text', // counts and phase summaries
  handler: async (ctx, p) => {
    const { runMaintenance } = await import('../executor/external/maintenance.ts');
    const sourceId = executorSource(ctx, p.source_id);
    return runMaintenance(ctx.engine, { phase: String(p.phase ?? ''), source_id: sourceId, cursor: (p.cursor as string | undefined) ?? null,
      max_items: p.max_items as number | undefined, max_usd: p.max_usd as number | undefined, dry_run: p.dry_run === true || ctx.dryRun === true,
      idempotency_key: p.idempotency_key as string | undefined }, { remote: ctx.remote !== false });
  },
};

const plan_maintenance: Operation = {
  name: 'plan_maintenance',
  description: 'Plan work items for an agentic maintenance phase (synthesize, patterns, drift). Each item carries instructions, context, the slug prefixes its result may write, the read operations its agent may use, and a spend cap.',
  params: {
    phase: { type: 'string', required: true, description: 'An agentic phase from list_maintenance_phases.' },
    source_id: { type: 'string', description: 'Source to plan for; defaults to the grant\'s source.' },
    max_items: { type: 'number', description: 'Items per page (default 5, at most 25).' },
    cursor: { type: 'string', description: 'next_cursor of the previous page.' },
  },
  mutating: true,
  idempotent: true,
  scope: 'executor',
  outputRedaction: 'retrieval',
  handler: async (ctx, p) => {
    const { planMaintenance } = await import('../executor/external/agentic-phases.ts');
    return planMaintenance(ctx.engine, { phase: String(p.phase ?? ''), source_id: executorSource(ctx, p.source_id),
      max_items: p.max_items as number | undefined, cursor: (p.cursor as string | undefined) ?? null });
  },
};

const submit_maintenance_result: Operation = {
  name: 'submit_maintenance_result',
  description: 'Submit the result of one planned agentic maintenance item. gbrain validates it, writes it under the item\'s slug prefixes with derived-write trust caps, and accepts each item once (the same idempotency_key returns the first outcome).',
  params: {
    phase: { type: 'string', required: true, description: 'The item\'s phase.' },
    item_id: { type: 'string', required: true, description: 'item_id from plan_maintenance.' },
    result: { type: 'object', required: true, description: 'The phase\'s result object, shaped as the item\'s instructions say.' },
    idempotency_key: { type: 'string', required: true, description: 'Repeat-safe key for this submission.' },
  },
  mutating: true,
  idempotent: true,
  scope: 'executor',
  outputRedaction: 'no_stored_text',
  handler: async (ctx, p) => {
    const { submitMaintenanceResult } = await import('../executor/external/agentic-phases.ts');
    if (ctx.dryRun) return { dry_run: true, action: 'submit_maintenance_result' };
    const [row] = await ctx.engine.executeRaw<{ source_id: string | null }>('SELECT source_id FROM gbrain_maintenance_items WHERE phase = $1 AND item_id = $2',
      [String(p.phase ?? ''), String(p.item_id ?? '')]);
    if (row?.source_id) executorSource(ctx, row.source_id);
    return submitMaintenanceResult(ctx.engine, { phase: String(p.phase ?? ''), item_id: String(p.item_id ?? ''), result: p.result,
      idempotency_key: String(p.idempotency_key ?? '') });
  },
};

const list_events: Operation = {
  name: 'list_events',
  description: 'Read work signals from the brain\'s outbox (source_changed, ingest_received, github_webhook, facts_pending, embed_backlog), oldest first, after a cursor. Events are kept 7 days; the executor keeps its own cursor.',
  params: {
    after: { type: 'string', description: 'next_cursor of the previous call; omit to read from the oldest retained event.' },
    limit: { type: 'number', description: 'Events per call (default 100, at most 500).' },
    types: { type: 'array', items: { type: 'string' }, description: 'Only these event types.' },
  },
  mutating: false,
  idempotent: true,
  scope: 'executor',
  outputRedaction: 'no_stored_text', // work-signal metadata (ids, hashes, counts)
  handler: async (ctx, p) => {
    const { listOutboxEvents, maybePruneOutbox } = await import('../executor/external/outbox.ts');
    await maybePruneOutbox(ctx.engine);
    let page;
    try {
      page = await listOutboxEvents(ctx.engine, { after: p.after, limit: p.limit as number | undefined, types: p.types as string[] | undefined });
    } catch (e) {
      throw opError('invalid_params', (e as Error).message, 'Pass back a next_cursor from list_events unchanged, or omit after.');
    }
    const allowed = allowedEventSources(ctx);
    return allowed ? { ...page, events: page.events.filter(e => e.source_id === null || allowed.includes(e.source_id)) } : page;
  },
};

export const executorOperations: Operation[] = [list_maintenance_phases, run_maintenance, plan_maintenance, submit_maintenance_result, list_events];
