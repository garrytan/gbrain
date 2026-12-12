import type { BrainEngine } from '../../engine.ts';
import type { SourceMovementBinding, SourceMovementRows } from '../../engine-sql/applied-watermark-reads.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

/** Every active source bound to a worktree, with the worktree's owner host, in source id (byte) order. */
export const listSourceBindingsForMovement: Member<'listSourceBindingsForMovement'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listSourceBindingsForMovement' }, () => brain.movementBindingRows(sourceIds === null ? undefined : [...sourceIds])) as Awaited<ReturnType<BrainEngine['listSourceBindingsForMovement']>>;

/**
 * Where each source is checked out on the host: the store's worktree binding as that host sees it (worktrees.rs
 * worktree_binding_in), kept when the host has a path for the worktree. One row per source; the SQL engines return
 * the rows in no set order, this adapter in the order of `sourceIds`.
 */
export const listHostCheckoutBindings: Member<'listHostCheckoutBindings'> = async (brain, sourceIds, hostId) => {
  const out: Awaited<ReturnType<BrainEngine['listHostCheckoutBindings']>> = [];
  for (const sourceId of new Set(sourceIds)) {
    const binding = await storeCall({ member: 'listHostCheckoutBindings', sourceId }, () => brain.getWorktreeBinding(sourceId, hostId)) as
      { source_id: string; local_path: string | null; relative_path: string } | null;
    if (binding && binding.local_path !== null && binding.local_path !== undefined) out.push({ source_id: binding.source_id, local_path: binding.local_path, relative_path: binding.relative_path });
  }
  return out;
};

/**
 * One source binding's managed-sync watermark, head request and git hold summary, from the store's request and op-checkpoint
 * records (rust/crates/gbrain-store/src/persistence/writer_status_queue.rs). Times are ISO text; readSourceMovement reads
 * them as it reads the SQL engines' `Date`s.
 */
export const readSourceMovementRows: StoreMember<[binding: SourceMovementBinding], SourceMovementRows> = async (brain, binding) =>
  await storeCall({ member: 'readSourceMovementRows', sourceId: binding.source_id },
    () => brain.sourceMovementRows(binding.source_id, binding.worktree_id, binding.source_incarnation)) as SourceMovementRows;

/** The active `sync` job with a live lock that drains a source, from the store's job records (writer_status_queue.rs live_sync_job_id_in). */
export const readLiveSyncJobId: StoreMember<[sourceId: string], number | null> = async (brain, sourceId) => {
  const id = await storeCall({ member: 'readLiveSyncJobId', sourceId }, () => brain.liveSyncJobId(sourceId)) as number | string | null;
  return id === null ? null : Number(id);
};
