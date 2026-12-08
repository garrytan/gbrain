/**
 * Doctor persistence reads (src/core/engine-sql/doctor-persistence.ts).
 *
 * Served from the store (rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs): the reads over the request
 * journal and the counters, which the store keeps, the stale embedding effects (persistence/embedding_candidates.rs),
 * the effect and movement reads (persistence/writer_status_queue.rs) and the worktree binding reads
 * (persistence/binding_reads.rs) and the derivation sweep records (page_body/purge_sweep_list.rs). Answered in
 * TypeScript with no store call: the reads over a relation the store has no writer for (consumers), which holds no row
 * on this engine, so each answers the empty state the same read gives on a PGLite brain with none. rust/docs/store/cli-reads-doctor-per.md names each member and the reason.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { managedServed } from './managed-hold.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import type { GitPushHoldRow, OwnerBindingRow, StalledCatchupRow } from '../../engine-sql/doctor-persistence.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

// ---- served from the store ----------------------------------------------------------------------------------------

export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

/**
 * A running claim on a worktree is judged by the host that owns the worktree (its record); a claim on none is every host's.
 * While the managed hold is on (store-members/managed-hold.ts) the list answers as it did before: only the claims on no
 * worktree, since a user's Rust brain holds no managed worktree request.
 */
export const listRunningClaimOwners = async function (this: unknown, brain: StoreBrain, hostId: string): ReturnType<Member<'listRunningClaimOwners'>> {
  return await storeCall({ member: 'listRunningClaimOwners' }, () => brain.listRunningClaimOwners(managedServed(this) ? hostId : null)) as Awaited<ReturnType<BrainEngine['listRunningClaimOwners']>>;
};
/** Worktrees a host other than `hostId` owns (not recovering), with the owner's path and source ids, oldest first. */
export const listOwnerBindings: Member<'listOwnerBindings'> = async (brain, hostId) =>
  storeCall({ member: 'listOwnerBindings' }, () => brain.listOwnerBindings(hostId)) as Promise<OwnerBindingRow[]>;

/**
 * The online-built request indexes: the Rust store keeps no SQL indexes; its request lookups are key scans of the request
 * records, so no index can be missing, invalid or still being built. Every name reads valid: doctor
 * `persistence_request_indexes` prints what a healthy SQL brain prints and `gbrain repair request-indexes` applies nothing.
 */
export const readRequestIndexStates: Member<'readRequestIndexStates'> = async (_brain, names) =>
  names.map(name => ({ name, valid: true, phase: null, blocks_done: null, blocks_total: null }));
/** Served from the store's effect, request, host binding and source binding records; `oldest_at` as a `Date`, as the SQL engines return it. */
export const listGitPushHoldRows: Member<'listGitPushHoldRows'> = async (brain, codes, sourceIds) => {
  const rows = await storeCall({ member: 'listGitPushHoldRows' }, () => brain.gitPushHoldRows([...codes], sourceIds)) as Array<Omit<GitPushHoldRow, 'oldest_at'> & { oldest_at: string }>;
  return rows.map(row => ({ ...row, oldest_at: new Date(row.oldest_at) }));
};
/** Served from the store's effect records (persistence/writer_status_queue.rs); `since` as a `Date`, as the SQL engines return it. */
export const listStalledCatchupRows: Member<'listStalledCatchupRows'> = async (brain, sourceIds, stallMs) => {
  const rows = await storeCall({ member: 'listStalledCatchupRows' }, () => brain.stalledCatchupRows(sourceIds, stallMs)) as Array<Omit<StalledCatchupRow, 'since'> & { since: string }>;
  return rows.map(row => ({ ...row, since: new Date(row.since) }));
};
/** Served from the store's effect, request, source binding and source records (persistence/writer_status_queue.rs). */
export const listParkedGroupRows: Member<'listParkedGroupRows'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listParkedGroupRows' }, () => brain.parkedGroupRows(sourceIds)) as Awaited<ReturnType<BrainEngine['listParkedGroupRows']>>;
/** Served from the store's source binding, worktree and source records (persistence/writer_status_queue.rs). */
export const listSourceBindingsForMovement: Member<'listSourceBindingsForMovement'> = async (brain, sourceIds) =>
  await storeCall({ member: 'listSourceBindingsForMovement' }, () => brain.movementBindingRows(sourceIds)) as Awaited<ReturnType<BrainEngine['listSourceBindingsForMovement']>>;
export const listConsumerOwners: Member<'listConsumerOwners'> = async () => [];
// A brain that does not serve managed mode (a user's, while the hold is on) has no refresh row: none is stuck.
export const listStuckWorktreeRefreshes = async function listStuckWorktreeRefreshes(this: RustEngine, brain: StoreBrain, minutes: number): ReturnType<Member<'listStuckWorktreeRefreshes'>> {
  if (!managedServed(this)) return [];
  return storeCall({ member: 'listStuckWorktreeRefreshes' }, () => brain.refreshRows({ kind: 'stuck', minutes })) as ReturnType<Member<'listStuckWorktreeRefreshes'>>;
};
