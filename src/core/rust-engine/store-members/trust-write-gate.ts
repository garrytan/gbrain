/**
 * Trust: the write gate's receipt and hold members (BrainEngine upsertWriteGateReceipt, upsertPageWriteGateReceipt,
 * deleteStalePageWriteGateReceipts, listWriteGateReceiptsFor, deleteStaleWriteGateReceipts, upsertWriteGateHold,
 * listWriteGateHoldRows, getWriteGateHoldRow, decideWriteGateHold), over
 * `rust/crates/gbrain-store/src/trust/write_gate.rs`. The store returns times as ISO text; these members turn them
 * into Dates, as the SQL engines return them (rust/docs/store/trust.md). The owner's allow rules (`trust allow`:
 * addTrustAllowRule, removeTrustAllowRule, readTrustAllowRule, listTrustAllowRuleRows) are served from
 * `trust/allow_rules.rs`. A rule id that is not a whole number fails as Postgres fails the bigint cast (22P02); a whole id
 * below 1 names no rule, so it answers null without a store call.
 */
import type { BrainEngine } from '../../engine.ts';
import type { WriteGateHoldRow } from '../../engine-sql/trust-write-gate.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const HOLD_DATES = ['created_at', 'last_seen_at', 'decided_at'];
// The Rust store keeps holds by slug only (the hold-by-page-id contract of master #10200 is a named swap row: a Rust hold does not follow its
// page through a rename), so its rows carry no page binding.
const toHoldRow = (row: Record<string, unknown>) => ({ page_id: null, page_candidates: null, ...withDates(row, HOLD_DATES) }) as unknown as WriteGateHoldRow;

export const upsertPageWriteGateReceipt: Member<'upsertPageWriteGateReceipt'> = (brain, sourceId, slug, receipt) =>
  storeCall({ member: 'upsertPageWriteGateReceipt', sourceId, slug }, () => brain.upsertPageWriteGateReceipt(sourceId, slug, receipt));

export const deleteStalePageWriteGateReceipts: Member<'deleteStalePageWriteGateReceipts'> = async (brain, sourceId, slug, contentHash) => {
  await storeCall({ member: 'deleteStalePageWriteGateReceipts', sourceId, slug },
    () => brain.deleteStalePageWriteGateReceipts(sourceId, slug, contentHash ?? null));
};

export const deleteStaleWriteGateReceipts: Member<'deleteStaleWriteGateReceipts'> = (brain, olderThanDays) =>
  storeCall({ member: 'deleteStaleWriteGateReceipts' }, () => brain.deleteStaleWriteGateReceipts(olderThanDays));

export const getWriteGateHoldRow: Member<'getWriteGateHoldRow'> = async (brain, id) => {
  const row: Record<string, unknown> | null = await storeCall({ member: 'getWriteGateHoldRow' }, () => brain.getWriteGateHoldRow(id));
  return row ? toHoldRow(row) : null;
};

export const decideWriteGateHold: Member<'decideWriteGateHold'> = (brain, id, status, decidedBy) =>
  storeCall({ member: 'decideWriteGateHold' }, () => brain.decideWriteGateHold(id, status, decidedBy));
