/** Housekeeping turn leases on the Rust store. */
import type { HousekeepingTurnClaim } from '../../engine-sql/persistence-housekeeping.ts';
import { storeCall, type StoreMember } from './common.ts';

/** Leases this host's turn when it is free; no resident consumer is ever live on this engine. */
export const claimHousekeepingTurn: StoreMember<[claim: HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }], boolean> =
  (brain, claim) => storeCall({ member: 'claimHousekeepingTurn' }, () => brain.claimHousekeepingTurn({ ...claim, consumerKinds: [...claim.consumerKinds] }));

/** Marks the host's leased turn finished; a turn this host does not hold is left as it is. */
export const completeHousekeepingTurn: StoreMember<[turn: { op: string; hostId: string }, opts?: { direct?: boolean }], void> = async (brain, turn) => {
  await storeCall({ member: 'completeHousekeepingTurn' }, () => brain.completeHousekeepingTurn(turn));
};

import type { ReceiptBudget, ReservationWindowRow } from '../../engine-sql/persistence-housekeeping.ts';
import { requestRow } from '../store-codec.ts';
export const readReceiptBudget: StoreMember<[retentionKey: string, floorDays: number], ReceiptBudget> = (brain, retentionKey, floorDays) =>
  storeCall({ member: 'readReceiptBudget' }, () => brain.readReceiptBudget(retentionKey, floorDays));

export const listReservationsAfter: StoreMember<[after: string, limit: number], ReservationWindowRow[]> = (brain, after, limit) =>
  storeCall({ member: 'listReservationsAfter' }, () => brain.listReservationsAfter(after, limit));

export const listCompactableReceipts: StoreMember<[retentionDays: number], Record<string, unknown>[]> = async (brain, retentionDays) => {
  const rows = await storeCall({ member: 'listCompactableReceipts' }, () => brain.listCompactableReceipts(retentionDays)) as unknown[];
  return rows.map(row => requestRow<Record<string, unknown>>(row)!);
};

// The settlement-time true-up (persistence/receipt-true-up.ts) over the store's members (rust/docs/store/persistence.md
// "listTrueUpRequests" and "trueUpReservations"). An id the SQL's `::uuid[]` refuses, and an effect byte count its
// `::bigint[]` refuses, are refused here first with the Postgres message and code (22P02); the store's own wording differs.
import type { TrueUpCandidate, TrueUpReservation } from '../../engine-sql/persistence-housekeeping.ts';
import { uuidText } from '../store-codec.ts';

/** An effect byte count as the `$4::bigint[]` element cast reads it: optional sign and decimal digits, blanks around them ignored. */
function effectBytesText(text: string): string {
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw Object.assign(new Error(`invalid input syntax for type bigint: "${text}"`), { code: '22P02' });
  return text;
}

export const listTrueUpRequests: StoreMember<[ids: readonly string[]], TrueUpCandidate[]> = async (brain, ids) => {
  const wanted = ids.map(uuidText);
  return await storeCall({ member: 'listTrueUpRequests' }, () => brain.listTrueUpRequests(wanted)) as TrueUpCandidate[];
};

/** The store write is exclusive, so the counter locks the caller took before it are already held. */
export const trueUpReservations: StoreMember<[rows: readonly TrueUpReservation[]], string> = async (brain, rows) => {
  const checked = rows.map(row => ({ id: uuidText(row.id), old: row.old, kept: row.kept, effects: effectBytesText(row.effects) }));
  return await storeCall({ member: 'trueUpReservations' }, () => brain.trueUpReservations(checked)) as string;
};
