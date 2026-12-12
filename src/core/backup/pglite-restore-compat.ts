import { AgentInstallError } from '../agent-install/state.ts';
import { matchingPurgeIntents, restoreSources, type PurgeMirrorLine } from '../belief/purge-mirror.ts';
import type { BrainEngine } from '../engine.ts';
import { restoreColumns, restoreWork } from '../engine-sql/restore-compat.ts';
import { opError } from '../ops/contract.ts';
import { PURGE_SWEEP_STORES } from '../persistence/page-purge.ts';

const CORE = ['sources', 'pages', 'config', 'minion_jobs'];
const PURGES = ['fact_purges', 'take_purges', 'page_purges'];
const SEGMENTS = ['page_body_manifest', 'page_body_stagings', 'page_body_staging_texts', 'page_segment_texts'];
const RESTORE_TABLES = [
  ...CORE, ...PURGES, ...SEGMENTS, 'page_body_staging_parts', 'page_view_digests', 'page_versions', 'facts', 'takes',
  'belief_events', 'belief_page_lifetimes', 'belief_redactions', 'belief_commit_marks', 'derivation_inputs',
  ...PURGE_SWEEP_STORES, 'persistence_brain', 'persistence_counters', 'persistence_topology_changes',
  'persistence_worktrees', 'persistence_writer_protocols', 'persistence_source_bindings', 'persistence_host_bindings', 'persistence_local_writers',
  'shared_skill_state', 'shared_skill_policies', 'shared_skill_members', 'shared_skill_revision_leases',
  'access_tokens', 'oauth_clients', 'oauth_tokens', 'oauth_codes',
];

export interface PgliteRestoreSchema {
  tables: ReadonlySet<string>;
  columns: ReadonlyMap<string, ReadonlySet<string>>;
  hasTable(table: string): boolean;
  hasCol(table: string, column: string): boolean;
}

export async function probePgliteRestoreSchema(engine: BrainEngine): Promise<PgliteRestoreSchema> {
  const rows = await restoreColumns(engine, RESTORE_TABLES);
  const columns = new Map<string, Set<string>>();
  for (const { table_name, column_name } of rows) {
    if (!columns.has(table_name)) columns.set(table_name, new Set());
    columns.get(table_name)!.add(column_name);
  }
  const tables = new Set(columns.keys());
  return { tables, columns, hasTable: t => tables.has(t), hasCol: (t, c) => columns.get(t)?.has(c) === true };
}

interface RestoreContext { schemaVersion: number; mode: 'new_brain' | 'recovery'; into: string }
const STEPS = {
  schema_below_floor: 'quarantine of sources, settings and unfinished jobs',
  pending_requests_schema_incompatible: 'cancellation of pending write requests',
  pending_effects_true_up_incompatible: 'cancellation of pending effects and receipt true-up',
  purge_replay_schema_incompatible: 'replay of committed purges',
};

export function pgliteRestoreUnsupported(opts: RestoreContext, reason: keyof typeof STEPS, missing: string[]): never {
  const why = `Restore cannot safely skip ${STEPS[reason]}.`;
  const advice = 'Upgrade and reconcile a copy of the original brain before creating a new backup, or restore a compatible idle archive. Retry with a fresh, absent --into path. Never reuse the failed target.';
  throw opError('pglite_restore_step_unsupported',
    `PGLite archive schema v${opts.schemaVersion} in ${opts.mode} mode cannot perform ${STEPS[reason]} (missing ${missing.join(', ')}). `
      + `The backup archive and original brain are untouched. Nothing was published. The reserved target ${opts.into} holds only a private failed restore-receipt.json and staging folder.`,
    advice, { reason, why, fix: { ask_user: true, actor: 'user', consent: [], requires_exclusive: false, why, user_message: advice } });
}

export async function preflightPgliteRestoreCompat(engine: BrainEngine, compat: PgliteRestoreSchema, opts: RestoreContext & {
  purgeMirrorLines: PurgeMirrorLine[] | null; archivedAt: string;
}): Promise<void> {
  function requireSchema(reason: keyof typeof STEPS, tables: string[], requestColumns: string[] = []) {
    const missing = tables.filter(t => !compat.hasTable(t));
    for (const col of requestColumns) if (!compat.hasCol('persistence_requests', col)) missing.push(`persistence_requests.${col}`);
    if (missing.length) pgliteRestoreUnsupported(opts, reason, missing);
  }
  requireSchema('schema_below_floor', CORE);
  if (compat.hasTable('persistence_brain') && !compat.hasTable('shared_skill_state')) {
    pgliteRestoreUnsupported(opts, 'schema_below_floor', ['shared_skill_state']);
  }
  if (compat.hasTable('shared_skill_state')) {
    const missing: string[] = [];
    for (const col of ['execution_token', 'claim_expires_at']) if (!compat.hasCol('persistence_requests', col)) missing.push(`persistence_requests.${col}`);
    for (const col of ['state', 'execution_token', 'claim_expires_at', 'error_code', 'updated_at']) if (!compat.hasCol('persistence_effects', col)) missing.push(`persistence_effects.${col}`);
    if (missing.length) pgliteRestoreUnsupported(opts, 'pending_effects_true_up_incompatible', missing);
  }
  const work = await restoreWork(engine, compat);
  if (work.recovery) throw new AgentInstallError('restore_recovery_required', 'This backup contains unresolved file recovery. Preserve the archive and source installation; reconcile recovery with the current canonical owner and create a new backup before restoring.');
  if (work.requests) {
    requireSchema('pending_requests_schema_incompatible', ['shared_skill_state', 'persistence_counters', 'persistence_effects', 'fact_purges', 'page_purges'],
      ['state', 'consumer_version', 'consumer_host_id', 'published_at', 'error_detail', 'preparation_attempts', 'consumer_segment_reader', 'terminal_reservation', 'intent_bytes']);
  }
  if (work.effects) {
    requireSchema('pending_effects_true_up_incompatible', ['shared_skill_state', 'persistence_requests', 'persistence_counters'],
      ['error_detail', 'client_request_id', 'terminal_reservation', 'compacted']);
  }

  const lines = opts.purgeMirrorLines ?? [];
  const newerIntents = lines.filter(l => l.kind === 'intent' && l.recorded_at > opts.archivedAt);
  if (!newerIntents.length) return;
  if (!compat.hasCol('sources', 'incarnation')) pgliteRestoreUnsupported(opts, 'purge_replay_schema_incompatible', ['sources.incarnation']);
  const committed = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
  const intents = newerIntents.filter(l => committed.has(l.request));
  if (!intents.length) return;
  const matching = matchingPurgeIntents(intents, await restoreSources(engine));
  if (!matching.length) return;
  const tables = [...PURGES, ...SEGMENTS];
  if (matching.some(intent => intent.scope === 'fact')) tables.push('page_body_staging_parts', 'page_view_digests');
  requireSchema('purge_replay_schema_incompatible', tables);
}
