/**
 * The rows a repair's busy set is built from (`src/core/persistence/repair-busy.ts`): the open requests of a source, the
 * unfinished managed sync cursors of one source incarnation and the paths that incarnation holds. The statements are the
 * ones `loadRepairBusySet` ran through `executeRaw`; each now sorts, as the Rust store does
 * (`rust/crates/gbrain-store/src/repair_plan_scans.rs`), and the caller only builds sets from the rows.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import { GIT_HOLD_OP } from './persistence-journal.ts';

/** One open request of the source: its slug, path, origin path and both endpoints of a rename. */
export interface RepairBusyPendingRow { slug: string | null; path: string | null; source_path: string | null; rename_slug: string | null; rename_source_path: string | null }
/** One unfinished managed sync cursor: its run id and the index of the next manifest entry it admits. */
export interface RepairBusyCursorRow { run_id: string | null; index: string | number | null }
export interface RepairBusyRows { pending: RepairBusyPendingRow[]; cursors: RepairBusyCursorRow[]; held: string[] }
export interface RepairBusyOptions { excludeIds?: readonly string[]; ignoreNonSyncQueued?: boolean }

const PENDING_HEAD = `SELECT slug, intent->>'path' AS path, intent->>'sourcePath' AS source_path,
        intent->'renameFrom'->>'slug' AS rename_slug, intent->'renameFrom'->>'sourcePath' AS rename_source_path
      FROM persistence_requests WHERE source_id=$1 AND NOT (id = ANY($2::uuid[])) AND `;
export const REPAIR_BUSY_SQL = {
  pendingAllOpen: `${PENDING_HEAD}(state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL) ORDER BY sequence`,
  pendingSyncOnly: `${PENDING_HEAD}(state IN ('deferred','running','recovering') OR recovery IS NOT NULL OR (state='queued' AND (operation='submit_job' OR COALESCE(intent->>'kind','') LIKE 'managed_sync_%' OR intent ? 'renameFrom'))) ORDER BY sequence`,
  cursors: `SELECT completed_keys->0->>'runId' AS run_id, completed_keys->0->>'index' AS index
      FROM op_checkpoints WHERE op='managed-sync' AND COALESCE(completed_keys->0->>'done','false')<>'true'
        AND completed_keys->0->>'sourceId'=$1 AND completed_keys->0->>'incarnation'=$2 ORDER BY fingerprint COLLATE "C"`,
  held: `SELECT completed_keys->0->>'path' AS path FROM op_checkpoints
      WHERE op=$1 AND completed_keys->0->>'source_id'=$2 AND completed_keys->0->>'incarnation'=$3 ORDER BY fingerprint COLLATE "C"`,
} as const;

/**
 * Requests of `sourceId` that are queued, deferred, running or recovering, or carry a recovery (with `ignoreNonSyncQueued`, a
 * queued one only when it is a job submit, a managed sync or a rename), minus `excludeIds`, by sequence; the unfinished
 * `managed-sync` cursors of `sourceId` at `incarnation`; and, when a cursor is open, the paths of its Git holds at
 * `incarnation`. Cursors and holds sort by fingerprint in byte order.
 */
export async function readRepairBusyRows(exec: LegacyUnscopedRead, sourceId: string, incarnation: string, opts: RepairBusyOptions = {}): Promise<RepairBusyRows> {
  const pending = await exec.executeRaw<RepairBusyPendingRow>(opts.ignoreNonSyncQueued ? REPAIR_BUSY_SQL.pendingSyncOnly : REPAIR_BUSY_SQL.pendingAllOpen,
    [sourceId, opts.excludeIds?.length ? [...new Set(opts.excludeIds)] : []]);
  const cursors = await exec.executeRaw<RepairBusyCursorRow>(REPAIR_BUSY_SQL.cursors, [sourceId, incarnation]);
  if (!cursors.length) return { pending, cursors, held: [] };
  const held = await exec.executeRaw<{ path: string | null }>(REPAIR_BUSY_SQL.held, [GIT_HOLD_OP, sourceId, incarnation]);
  return { pending, cursors, held: held.flatMap(row => row.path === null ? [] : [row.path]) };
}
