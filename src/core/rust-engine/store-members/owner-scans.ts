/**
 * The owner scans the Rust store answers (engine-sql/persistence-owner-scans.ts): the reads the write owner's
 * housekeeping makes on each scan tick (listOverdueHeldWrites, lockOverdueHold, listOwnerRecoveryHeads,
 * listResumableRefreshes, listSourceLastCommits).
 *
 * Each scan joins a write request to a persistence worktree the host owns, read from the store's worktree rows. No
 * caller here writes a refresh row, so no refresh is interrupted. Each member still refuses the arguments the Postgres
 * casts refuse (an id that is not a uuid).
 *
 * What each member answers and why: rust/docs/store/persistence.md ("Owner scans").
 */
import type { OverdueHoldKind } from '../../engine-sql/persistence-owner-scans.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The deferred writes on worktrees `hostId` owns whose `hold` is past `maxWaitMs`, in sequence order. */
export const listOverdueHeldWrites: StoreMember<[hostId: string, maxWaitMs: number, hold: OverdueHoldKind, opts?: { signal?: AbortSignal }], Record<string, unknown>[]> =
  (brain, hostId, maxWaitMs, hold) => storeCall({ member: 'listOverdueHeldWrites' }, () => brain.listOverdueHeldWrites(hostId, maxWaitMs, hold));
