/**
 * The store work of `gbrain sources writer release --lost-owner` (persistence/lost-owner.ts): what a computer that is
 * gone still held, and the move of that work to the database. Every parameter `worktrees` is the lost computer's
 * worktree ids. The writes run in the caller's transaction, which holds the brain, worktree, source and counter rows.
 */
import type { BrainEngine } from '../engine.ts';
import type { TopologyChange } from '../persistence/topology-receipts.ts';
import type { WriteRequest } from '../persistence/model.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

// A request in state queued, deferred, running or recovering never ended. One with operation submit_job, or whose target is
// not a page, is work on files of the lost computer (an import, a repair or a skill folder): it cannot be finished without
// them, and none of it is something a person saved.

export interface LostOwnerHeld {
  sources: Array<{ id: string; local_path: string | null }>;
  /** Saves that move to the database, with the first 20 pages. */
  saves: number; pages: string[];
  imports: number;
  /** Pages whose file the lost computer had not committed, first 20. */
  uncommitted: number; uncommitted_pages: string[];
}

export async function lostOwnerWorktrees(exec: RawSql, host: string): Promise<string[]> {
  return (await exec.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_worktrees WHERE owner_host_id=$1::uuid AND state<>'retired' ORDER BY id", [host])).map(row => row.id);
}

/** How many seconds a save, or work after a save, stays claimed from now on; 0 when none is. Only a running gbrain renews a claim. */
export async function lostOwnerClaimSeconds(exec: RawSql, worktrees: readonly string[]): Promise<number> {
  const [row] = await exec.executeRaw<{ seconds: number }>(`SELECT COALESCE(ceil(extract(epoch FROM max(claim_expires_at)-now())),0)::int AS seconds FROM (
    SELECT claim_expires_at FROM persistence_requests WHERE worktree_id=ANY($1::uuid[]) AND state='running' AND claim_expires_at>now()
    UNION ALL SELECT claim_expires_at FROM persistence_effects WHERE worktree_id=ANY($1::uuid[]) AND state='running' AND claim_expires_at>now()) claims`, [worktrees]);
  return row?.seconds ?? 0;
}

export async function lostOwnerHeld(exec: RawSql, worktrees: readonly string[]): Promise<LostOwnerHeld> {
  const sources = await exec.executeRaw<{ id: string; local_path: string | null }>(
    `SELECT s.id, COALESCE(s.local_path, CASE WHEN s.id='default' THEN (SELECT value FROM config WHERE key='sync.repo_path') END) AS local_path
     FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id WHERE b.worktree_id=ANY($1::uuid[]) ORDER BY s.id COLLATE "C"`, [worktrees]);
  const open = await exec.executeRaw<{ needs_files: boolean; page: string; total: number }>(
    `SELECT (operation='submit_job' OR target_kind<>'page') AS needs_files, source_id||':'||slug AS page, count(*) OVER (PARTITION BY (operation='submit_job' OR target_kind<>'page'))::int AS total
     FROM persistence_requests WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','deferred','running','recovering') ORDER BY 1, sequence LIMIT 21`, [worktrees]);
  const [stopped] = await exec.executeRaw<{ total: number }>(`SELECT count(*)::int AS total FROM persistence_requests WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','deferred','running','recovering') AND (operation='submit_job' OR target_kind<>'page')`, [worktrees]);
  const files = await exec.executeRaw<{ page: string; total: number }>(
    `SELECT r.source_id||':'||COALESCE(e.data->>'slug',r.slug) AS page, count(*) OVER ()::int AS total FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id
     WHERE e.worktree_id=ANY($1::uuid[]) AND e.kind='git' AND (e.state IN ('queued','running') OR e.recovery IS NOT NULL) ORDER BY e.id LIMIT 20`, [worktrees]);
  const saves = open.filter(row => !row.needs_files);
  return { sources, saves: saves[0]?.total ?? 0, pages: saves.slice(0, 20).map(row => row.page), imports: stopped?.total ?? 0,
    uncommitted: files[0]?.total ?? 0, uncommitted_pages: files.map(row => row.page) };
}

/** The open work on the lost computer's files, to be ended by the caller; a claim or recovery it held is dropped first. */
export async function takeLostFileWork(tx: RawSql, worktrees: readonly string[]): Promise<WriteRequest[]> {
  await dropLostRecoveries(tx, worktrees);
  await tx.executeRaw(`UPDATE persistence_worktree_refreshes SET state='aborted', released_at=COALESCE(released_at,now()), completed_at=now(), updated_at=now()
    WHERE worktree_id=ANY($1::uuid[]) AND state NOT IN ('completed','aborted')`, [worktrees]);
  await tx.executeRaw(`UPDATE persistence_requests SET state='queued', execution_token=NULL, claim_expires_at=NULL, publication_started=false, blocked_reason=NULL,
    deferred_refresh_id=NULL, deferred_import_from=NULL, updated_at=now() WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','deferred','running','recovering')`, [worktrees]);
  return tx.executeRaw<WriteRequest>(`SELECT * FROM persistence_requests WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','deferred','running','recovering') AND (operation='submit_job' OR target_kind<>'page') ORDER BY sequence`, [worktrees]);
}

/** A recovery record says how to finish or undo one file on the lost computer; the page row it belongs to was never changed or is already saved. */
async function dropLostRecoveries(tx: RawSql, worktrees: readonly string[]): Promise<void> {
  await tx.executeRaw(`WITH held AS (SELECT worktree_id, sum(recovery_bytes) AS bytes FROM (
      SELECT worktree_id, recovery_bytes FROM persistence_requests WHERE worktree_id=ANY($1::uuid[]) AND recovery IS NOT NULL
      UNION ALL SELECT worktree_id, recovery_bytes FROM persistence_effects WHERE worktree_id=ANY($1::uuid[]) AND recovery IS NOT NULL) r GROUP BY worktree_id)
    UPDATE persistence_counters c SET recovery_bytes=GREATEST(0, c.recovery_bytes-CASE WHEN c.key='brain' THEN (SELECT sum(bytes) FROM held)
      ELSE (SELECT bytes FROM held WHERE 'worktree:'||worktree_id::text=c.key) END)
    WHERE EXISTS (SELECT 1 FROM held WHERE c.key='brain' OR c.key='worktree:'||worktree_id::text)`, [worktrees]);
  await tx.executeRaw('UPDATE persistence_requests SET recovery=NULL, recovery_bytes=0 WHERE worktree_id=ANY($1::uuid[]) AND recovery IS NOT NULL', [worktrees]);
  await tx.executeRaw('UPDATE persistence_effects SET recovery=NULL, recovery_bytes=0 WHERE worktree_id=ANY($1::uuid[]) AND recovery IS NOT NULL', [worktrees]);
}

/** Every remaining save, and the work after a save, goes on without a folder, so any computer that runs gbrain finishes it. */
export async function moveLostWorkToDatabase(tx: RawSql, worktrees: readonly string[]): Promise<WriteRequest[]> {
  const saves = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET worktree_id=NULL, topology_generation=NULL WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','deferred','running','recovering') RETURNING *`, [worktrees]);
  await tx.executeRaw(`UPDATE persistence_effects SET worktree_id=NULL, state='queued', execution_token=NULL, claim_expires_at=NULL, claim_owner=NULL, next_attempt_at=now(), updated_at=now()
    WHERE worktree_id=ANY($1::uuid[]) AND state IN ('queued','running')`, [worktrees]);
  return saves;
}

/** Changes of a source's folder the lost computer had begun and not finished. */
export function unfinishedLostTopology(tx: RawSql, worktrees: readonly string[]): Promise<TopologyChange[]> {
  return tx.executeRaw<TopologyChange>("SELECT * FROM persistence_topology_changes WHERE worktree_ids && $1::uuid[] AND recovery IS NOT NULL ORDER BY created_at", [worktrees]);
}

export async function detachLostOwner(tx: RawSql, worktrees: readonly string[], sources: readonly string[]): Promise<void> {
  await tx.executeRaw('UPDATE sources SET local_path=NULL WHERE id=ANY($1::text[])', [sources]);
  await tx.executeRaw('DELETE FROM persistence_writer_protocols WHERE worktree_id=ANY($1::uuid[])', [worktrees]);
  await tx.executeRaw('DELETE FROM persistence_source_bindings WHERE worktree_id=ANY($1::uuid[])', [worktrees]);
  await tx.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id=ANY($1::uuid[])', [worktrees]);
  await tx.executeRaw("UPDATE persistence_worktrees SET state='retired', owner_epoch=owner_epoch+1, topology_generation=topology_generation+1, manifest=NULL WHERE id=ANY($1::uuid[])", [worktrees]);
}

export interface ReleasedFolders { held: string[]; roots: string[]; loose: string[]; released_at: string | Date }

/** Each `writer release --lost-owner` that named this computer, newest first: what it held, and `loose`, the sources of it that no computer has a folder for now. */
export function releasesOf(exec: RawSql, host: string): Promise<ReleasedFolders[]> {
  return exec.executeRaw<ReleasedFolders>(`SELECT c.outcome->'sources' AS held, COALESCE(c.outcome->'source_roots','[]'::jsonb) AS roots, c.created_at AS released_at,
      ARRAY(SELECT s.id FROM sources s WHERE c.outcome->'sources' ? s.id AND s.local_path IS NULL AND NOT s.archived
        AND NOT EXISTS (SELECT 1 FROM persistence_source_bindings b WHERE b.source_id=s.id) ORDER BY s.id) AS loose
    FROM persistence_topology_changes c WHERE c.operation='writer_release' AND c.state='committed' AND c.outcome->>'lost_owner'=$1 ORDER BY c.created_at DESC`, [host]);
}
