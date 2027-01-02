/**
 * Execution-mode classifier for one-shot CLI read connects (GST-7094).
 *
 * Keeps authorization scope (`op.scope`: 'read' | 'write' | 'admin' | 'agent')
 * distinct from CLI connection execution mode (`oneShotRead`, which selects
 * 32 MB PGLite shared_buffers, bounded Postgres pool, startup config snapshot,
 * and skips write-only retired-marker cleanup and capacity-shared-cache).
 *
 * Non-`read`-scope operations are NEVER blanket-reclassified on `mutating: false`:
 * only explicitly audited pure read-only operations with zero write/lapsing side
 * effects, zero capacity/persistence-journal inspection, zero long-polling, and
 * zero large-scan buffer needs are admitted below.
 *
 * Explicitly excluded after per-op audit (11 of 28 non-read `mutating: false` ops):
 * - `get_page_upload` (calls `settleLapse`, which settles lapsed upload state)
 * - `get_write_request`, `list_write_requests`, `list_watches` (persistence journal / write-scope state)
 * - `run_doctor`, `get_status_snapshot`, `get_skill_retention` (capacity / sync-status / full diagnostic checks)
 * - `quarantine_list`, `file_verify` (large page/object scans)
 * - `wait_job` (long-polling loop; must not hold a startup config snapshot)
 * - `reload_schema_pack` (mutates in-process schema pack cache)
 */
import type { OperationMeta } from '../core/ops/contract.ts';

export const AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS: ReadonlySet<string> = new Set([
  'get_stats',
  'get_health',
  'search_stats',
  'search_tune',
  'cache_stats',
  'get_write_attribution',
  'get_skill_policy',
  'get_usage',
  'file_list',
  'file_url',
  'get_job',
  'list_jobs',
  'get_job_progress',
  'get_agent_job',
  'get_job_stats',
  'list_page_purges',
  'x_search',
]);

export function isOneShotReadOperation(
  op: Pick<OperationMeta, 'name' | 'scope' | 'mutating'>,
  params: Record<string, unknown>,
): boolean {
  if (op.scope === 'read') return true;
  if (op.mutating === true && params.dry_run === true) return true;
  return op.mutating === false && AUDITED_ONESHOT_READ_NON_READ_SCOPE_OPS.has(op.name);
}
