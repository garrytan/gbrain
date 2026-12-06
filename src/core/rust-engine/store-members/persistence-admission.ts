/**
 * The managed-worktree admission members (engine-sql/persistence-admission.ts) the Rust store answers from its refresh
 * keyspace (K1, rust/crates/gbrain-store/src/persistence/worktree_admission.rs).
 *
 * `readWorktreeAdmission` reads the worktree row and the source binding the worktree binding wrote
 * (persistence/worktree_rows.rs): the worktree's state and owner epoch, its active refresh, and whether the binding names
 * this incarnation, worktree and topology generation. No consumer row exists on this engine yet, so `hasDeferralRoom`
 * is true (no live consumer lacks the capability). The row locks change nothing here: each store
 * call is one store write transaction. These members are classified `managed_persistence`, which this engine reports
 * (store-capabilities.ts).
 */
import type { RefreshTiming } from '../../engine-sql/persistence-admission.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readRefreshTiming: StoreMember<[refreshId: string], RefreshTiming | null> = async (brain, refreshId) =>
  (await storeCall({ member: 'readRefreshTiming' }, () => brain.readRefreshTiming(refreshId))) ?? null;
