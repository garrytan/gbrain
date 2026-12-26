import type { BrainEngine } from '../../src/core/engine.ts';

/** A `gbrain sources refresh` row holding the source's checkout, as a running, orphaned or stuck refresh leaves it. */
export async function refreshStarts(engine: BrainEngine, sourceId: string, state: 'syncing' | 'draining' | 'recovery_required' = 'syncing'): Promise<void> {
  await engine.executeRaw(`INSERT INTO persistence_worktree_refreshes
      (worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref)
    SELECT b.worktree_id, ARRAY[$1::text], gen_random_uuid(), w.owner_epoch, b.topology_generation, $2, repeat('a',40), repeat('a',40), 'origin/main'
      FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE b.source_id=$1`, [sourceId, state]);
}

export async function refreshEnds(engine: BrainEngine, sourceId: string): Promise<void> {
  await engine.executeRaw(`UPDATE persistence_worktree_refreshes SET state='completed',completed_at=now(),released_at=now(),updated_at=now()
    WHERE state<>'completed' AND $1=ANY(source_ids)`, [sourceId]);
}
