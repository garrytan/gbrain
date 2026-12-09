/**
 * The managed sync checkpoint's validation reads (BrainEngine readIncompleteSyncReceipt, readOpenPassWork and readIncompleteSyncReceiptRows;
 * SQL in engine-sql/checkpoint-validation.ts), served from the store's request records (gbrain-store `persistence::checkpoint_validation`).
 *
 * Every request here has a null worktree, so no request matches the worktree the statements key on and each read answers no blocker, as
 * Postgres answers a worktree with no rows. What each read judges and why: rust/docs/store/persistence.md, "Checkpoint validation".
 */
import type { BrainEngine } from '../../engine.ts';
import type { IncompleteSyncReceiptRow } from '../../engine-sql/checkpoint-validation.ts';
import { uuidText } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The receipt that blocks the run's checkpoint. */
export const readIncompleteSyncReceipt: Member<'readIncompleteSyncReceipt'> = async (brain, spec) => {
  const worktreeId = uuidText(spec.worktreeId);
  return await storeCall({ member: 'readIncompleteSyncReceipt' },
    () => brain.readIncompleteSyncReceipt({ ...spec, worktreeId, superseded: [...spec.superseded], ranges: spec.ranges.map(range => [range[0], range[1]]) })) as string | null;
};

/** The work that blocks a pass stamp. */
export const readOpenPassWork: Member<'readOpenPassWork'> = async (brain, spec) => {
  const worktreeId = uuidText(spec.worktreeId);
  const selfRequestId = uuidText(spec.selfRequestId);
  return await storeCall({ member: 'readOpenPassWork' }, () => brain.readOpenPassWork({ ...spec, worktreeId, selfRequestId })) as string | null;
};

/** The blocking receipts `sync status` lists. */
export const readIncompleteSyncReceiptRows: Member<'readIncompleteSyncReceiptRows'> = async (brain, spec) => {
  const worktreeId = uuidText(spec.worktreeId);
  const rows = await storeCall({ member: 'readIncompleteSyncReceiptRows' },
    () => brain.readIncompleteSyncReceiptRows({ ...spec, worktreeId, superseded: [...spec.superseded], ranges: spec.ranges.map(range => [range[0], range[1]]) })) as Array<IncompleteSyncReceiptRow & { internal_id: string }>;
  return rows.map(({ internal_id: _internalId, ...row }) => row);
};
