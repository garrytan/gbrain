/**
 * The managed-worktree admission members (engine-sql/persistence-admission.ts) the Rust store answers from its refresh
 * keyspace (rust/crates/gbrain-store/src/persistence/worktree_admission.rs).
 *
 * The store checks the binding's incarnation and topology generation. These bindings do not change the capability
 * gate: managed_persistence remains unavailable while other members in that capability still refuse.
 */
import type { RefreshTiming, WorktreeAdmission, WorktreeAdmissionKey } from '../../engine-sql/persistence-admission.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readWorktreeAdmission: StoreMember<[key: WorktreeAdmissionKey, opts?: { lockRefresh?: boolean }], WorktreeAdmission> = (brain, key) =>
  storeCall({ member: 'readWorktreeAdmission' }, () => brain.readWorktreeAdmission(key.worktreeId, key.sourceId, key.sourceIncarnation,
    key.topologyGeneration == null ? null : String(key.topologyGeneration)));

export const completeSyncedRefresh: StoreMember<[refreshId: string], boolean> = (brain, refreshId) =>
  storeCall({ member: 'completeSyncedRefresh' }, () => brain.completeSyncedRefresh(refreshId));

export const hasDeferralRoom: StoreMember<[worktreeId: string, capability: string, liveMs: number], boolean> = (brain, worktreeId, _capability, liveMs) =>
  storeCall({ member: 'hasDeferralRoom' }, () => brain.hasDeferralRoom(worktreeId, liveMs));

export const readRefreshTiming: StoreMember<[refreshId: string], RefreshTiming | null> = async (brain, refreshId) =>
  (await storeCall({ member: 'readRefreshTiming' }, () => brain.readRefreshTiming(refreshId))) ?? null;

export const countHeldBehindImport: StoreMember<[sourceId: string, principal: { kind: string; id: string } | null], { count: number; bytes: number }> = (brain, sourceId, principal) =>
  storeCall({ member: 'countHeldBehindImport' }, () => brain.countHeldBehindImport(sourceId, principal?.kind ?? null, principal?.id ?? null));
