import type { TakesLeavingFence } from '../../engine-sql/takes-reads.ts';
import type { PageTierRef } from '../../engine-sql/takes-reads.ts';
import { storedTrustTier } from '../../trust/tier.ts';
import { refuseMember } from './common.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import type { PurgeTakesSpec } from '../../engine-sql/takes-reads.ts';
import { storeCall, type StoreMember } from './common.ts';
export const planFactPurgeTakes: StoreMember<[spec: PurgeTakesSpec], Array<{ id: number; page_id: number }>> = (brain, spec) =>
  storeCall({ member: 'planFactPurgeTakes' }, () => brain.planFactPurgeTakes({
    sourceId: spec.sourceId, factIds: [...spec.factIds], factHash: spec.factHash, subject: spec.subject,
  }));

function ints(member: string, values: readonly number[]): number[] {
  if (!values.every(Number.isSafeInteger)) refuseMember(member, 'an id or row number that is not an integer');
  return [...values];
}

export const readPageTierRef: StoreMember<[pageId: number], PageTierRef | null> = async (brain, pageId) => {
  ints('readPageTierRef', [pageId]);
  const page = await storeCall({ member: 'readPageTierRef' }, () => brain.readPageTierRef(pageId)) as { source_id: string; slug: string; trust_tier: string } | null;
  return page ? { source_id: page.source_id, slug: page.slug, trust_tier: storedTrustTier(page.trust_tier) } : null;
};

export const readPageTierRows: StoreMember<[ids: readonly number[]], Array<PageTierRef & { id: number }>> = async (brain, ids) => {
  const wanted = ints('readPageTierRows', ids);
  const rows = await storeCall({ member: 'readPageTierRows' }, () => brain.readPageTierRows(wanted)) as Array<{ id: number; source_id: string; slug: string; trust_tier: string }>;
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, trust_tier: storedTrustTier(r.trust_tier) }));
};

export const pageHasFrontmatterKey: StoreMember<[pageId: number, key: string], boolean> = async (brain, pageId, key) => {
  ints('pageHasFrontmatterKey', [pageId]);
  return (await storeCall({ member: 'pageHasFrontmatterKey' }, () => brain.pageHasFrontmatterKey(pageId, key))) === true;
};

export const listTakeIdsLeavingFence: StoreMember<[pageId: number, fence: TakesLeavingFence], number[]> = async (brain, pageId, fence) => {
  const member = 'listTakeIdsLeavingFence';
  ints(member, [pageId]);
  const arg = fence.change === 'removed'
    ? { change: 'removed', rowNums: ints(member, fence.rowNums) }
    : { change: 'replaced', rows: fence.rows.map(r => ({ row_num: ints(member, [r.row_num])[0], claim: r.claim })) };
  const ids = await storeCall({ member }, () => brain.listTakeIdsLeavingFence(pageId, arg)) as number[];
  return ids.map(Number);
};

export const deleteTakesByIds: StoreMember<[ids: readonly number[]], void> = async (brain, ids) => {
  const wanted = ints('deleteTakesByIds', ids);
  if (!wanted.length) return;
  await storeCall({ member: 'deleteTakesByIds' }, () => brain.deleteTakesByIds(wanted));
};

import type { HeldFenceTakeRow, HeldFenceTakeSpec } from '../../engine-sql/takes-reads.ts';
export const countOffGridTakeWeights: StoreMember<[], { off_grid: number; total: number }> = (brain) =>
  storeCall({ member: 'countOffGridTakeWeights' }, () => brain.countOffGridTakeWeights());
export const listTakeRowsForPage: StoreMember<[pageId: number], Array<{ row_num: number; claim: string }>> = (brain, pageId) =>
  storeCall({ member: 'listTakeRowsForPage' }, () => brain.listTakeRowsForPage(pageId));
export const listHeldFenceTakeRows: StoreMember<[spec: HeldFenceTakeSpec], HeldFenceTakeRow[]> = async (brain, spec) => {
  const rows = await storeCall<HeldFenceTakeRow[]>({ member: 'listHeldFenceTakeRows', sourceId: spec.sourceId }, () => brain.listHeldFenceTakeRows({
    sourceId: spec.sourceId, kind: spec.kind, ownerKey: spec.ownerKey, pageId: spec.pageId }));
  return rows.map(row => ({ ...row, resolved_at: row.resolved_at == null ? null : new Date(row.resolved_at) }));
};
export const readTakeRowTrust: StoreMember<[pageId: number, rowNum: number], { id: number; claim: string; trust_tier: string } | null> =
  (brain, pageId, rowNum) => storeCall({ member: 'readTakeRowTrust' }, () => brain.readTakeRowTrust(pageId, rowNum));
export const countZeroWeightWithTakes: StoreMember<[], { zero_weight_with_takes: number; nonzero_weight: number }> = (brain) =>
  storeCall({ member: 'countZeroWeightWithTakes' }, () => brain.countZeroWeightWithTakes());

/** Exact-21 7.5: the take supersession repair's stored-pointer write (positional napi args, no arg object). */
export const setTakeSupersededBy: StoreMember<[pageId: number, rowNum: number, supersededBy: number | null], void> = async (brain, pageId, rowNum, supersededBy) => {
  ints('setTakeSupersededBy', [pageId, rowNum, ...(supersededBy === null ? [] : [supersededBy])]);
  // The binding takes row_num and superseded_by as i32 and napi truncates a wider number; Postgres INTEGER refuses it.
  if (![rowNum, ...(supersededBy === null ? [] : [supersededBy])].every(n => n >= -2147483648 && n <= 2147483647)) {
    refuseMember('setTakeSupersededBy', 'a row number outside the signed 32-bit range');
  }
  throwIfRequestAborted(); // a cancelled request writes no pointer, as the SQL arms' executor refuses each statement
  await storeCall({ member: 'setTakeSupersededBy' }, () => brain.setTakeSupersededBy(pageId, rowNum, supersededBy));
};
