/**
 * The housekeeping members the Rust store answers (engine-sql/persistence-housekeeping.ts): the host's housekeeping turn
 * (claimHousekeepingTurn, completeHousekeepingTurn), the receipt reads (readReceiptBudget, listCompactableReceipts,
 * listReservationsAfter, listTrueUpRequests), `repair receipt-compaction`'s reads (readReceiptCompactionWindow,
 * listReceiptCompactionCandidates, countKeptFailedReceipts), the true-up's write (trueUpReservations), the capacity forecast's reads
 * (readCapacityForecastInputs) and the projection queue reads (listPendingSegmentedProjections, selectProjectionWindowJobs),
 * the segmented projector's queue writes (claimSegmentedProjection, renewSegmentedProjectionClaim, releaseSegmentedProjectionClaim,
 * deleteProjectionJob, markProjectionRebuildFailed) and the writer-version reads (readWriterVersionCutoff, listWriterVersions,
 * recentWriterVersions, readSegmentedGateEvidence).
 *
 * The store keeps no `persistence_consumers` rows and no worktree topology, so a live consumer never blocks a turn. Its
 * `persistence_effects` rows size the true-up as on Postgres. It keeps the page projection queue: every page write
 * updates it as PGLite's `gbrain_queue_page_projection` trigger does. The Postgres `direct` route changes nothing here.
 *
 * What each member answers and why: rust/docs/store/persistence.md ("Housekeeping").
 */
import type { HousekeepingTurnClaim, ReceiptBudget } from '../../engine-sql/persistence-housekeeping.ts';
import { requestRow } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

/** Leases this host's turn when it is free; no resident consumer is ever live on this engine. */
export const claimHousekeepingTurn: StoreMember<[claim: HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }], boolean> =
  (brain, claim) => storeCall({ member: 'claimHousekeepingTurn' }, () => brain.claimHousekeepingTurn({ ...claim, consumerKinds: [...claim.consumerKinds] }));

/** Marks the host's leased turn finished; a turn this host does not hold is left as it is. */
export const completeHousekeepingTurn: StoreMember<[turn: { op: string; hostId: string }, opts?: { direct?: boolean }], void> = async (brain, turn) => {
  await storeCall({ member: 'completeHousekeepingTurn' }, () => brain.completeHousekeepingTurn(turn));
};

export const readReceiptBudget: StoreMember<[retentionKey: string, floorDays: number], ReceiptBudget> = (brain, retentionKey, floorDays) =>
  storeCall({ member: 'readReceiptBudget' }, () => brain.readReceiptBudget(retentionKey, floorDays));

/** No effect is ever unsettled and no managed sync cursor is ever open here, so only the age and refusal tests apply. */
export const listCompactableReceipts: StoreMember<[retentionDays: number], Record<string, unknown>[]> = async (brain, retentionDays) => {
  const rows = await storeCall({ member: 'listCompactableReceipts' }, () => brain.listCompactableReceipts(retentionDays)) as unknown[];
  return rows.map(row => requestRow<Record<string, unknown>>(row)!);
};
