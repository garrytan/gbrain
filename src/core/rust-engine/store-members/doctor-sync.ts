/**
 * Doctor sync reads (src/core/engine-sql/doctor-sync.ts) on the Rust engine
 * (rust/crates/gbrain-store/src/cli_reads/doctor_sync.rs, rust/docs/store/cli-reads-doctor-sync.md).
 *
 * Each read is the member of the same name the sync status and orphan classification already use, over the store's
 * managed-sync cursor, failure, pass and request records (sync-status-reads.ts, managed-sync-orphans.ts). The doctor's
 * orphan rowsets take the moved-checkpoint refusal text as an argument; the classification itself does not change.
 */
import type { BrainEngine } from '../../engine.ts';
import { readManagedSyncOrphanRows, listManagedSyncFailureKeys } from './managed-sync-orphans.ts';
import { readManagedSyncFailureRows } from './sync-status-reads.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listManagedSyncCursorFailureRows: Member<'listManagedSyncCursorFailureRows'> = (brain, sourceIds) =>
  readManagedSyncFailureRows(brain, sourceIds) as ReturnType<Member<'listManagedSyncCursorFailureRows'>>;
export const listManagedSyncOrphanRowsets: Member<'listManagedSyncOrphanRowsets'> = (brain, sourceIds, movedMessage) =>
  readManagedSyncOrphanRows(brain, 'listManagedSyncOrphanRowsets', sourceIds, movedMessage);
export const listDurableManagedSyncFailureKeys: Member<'listDurableManagedSyncFailureKeys'> = (brain, keys) =>
  listManagedSyncFailureKeys(brain, keys);
