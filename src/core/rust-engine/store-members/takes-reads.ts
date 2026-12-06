/**
 * The count and list reads of takes, salience and code edges (engine-sql/takes-reads.ts), served by the store
 * (rust/docs/store/takes-reads.md).
 *
 * `countMcpResolvedTakes` reads the caller's source and holder scope. Under `excludePrivate` the SQL adds the page
 * policy of the caller in context (`privatePagesFilterForCaller('p')`): `storePagePolicy` sends the flags the store
 * applies, with the caller's reader identity and private-readable grant (the same caller the scorecard it decorates
 * serves), and refuses with `engine_capability_missing` for a caller whose folder rules, audience or lineage widen
 * the policy.
 *
 * The reads and the delete of `gbrain extract takes` (readLivePageIdBySlug through findTakeId) and stampTakeResolvedAt refuse a page, take or
 * row id that is not an integer, as the SQL's integer casts refuse it.
 */
import { checkTakePreimageRead } from '../../engine-sql/takes-reads.ts';
import type { AbandonedTakeRow, AcceptedTakeRemoval, HeldFenceTakeRow, HeldFenceTakeSpec, HolderResolvedTakeRow, HorizonBasis, HorizonScanRow, PageTierRef, PurgeTakesSpec, TakeHorizonRow, TakePreimage, TakePreimageRead, TakesLeavingFence } from '../../engine-sql/takes-reads.ts';
import { storedTrustTier } from '../../trust/tier.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

export const countOffGridTakeWeights: StoreMember<[], { off_grid: number; total: number }> = (brain) =>
  storeCall({ member: 'countOffGridTakeWeights' }, () => brain.countOffGridTakeWeights());

export const planFactPurgeTakes: StoreMember<[spec: PurgeTakesSpec], Array<{ id: number; page_id: number }>> = (brain, spec) =>
  storeCall({ member: 'planFactPurgeTakes' }, () => brain.planFactPurgeTakes({
    sourceId: spec.sourceId, factIds: [...spec.factIds], factHash: spec.factHash, subject: spec.subject,
  }));

export const listTakeRowsForPage: StoreMember<[pageId: number], Array<{ row_num: number; claim: string }>> = (brain, pageId) =>
  storeCall({ member: 'listTakeRowsForPage' }, () => brain.listTakeRowsForPage(pageId));

/** The store reads the page's takes by row number and joins the incoming rows as the SQL does; the arguments are checked first. */
export const readTakePreimages: StoreMember<[read: TakePreimageRead], Array<{ preimage: TakePreimage; gone: boolean }>> = async (brain, read) => {
  checkTakePreimageRead(read);
  if (!read.gone.length && !read.incoming.length) return [];
  return storeCall({ member: 'readTakePreimages' }, () => brain.readTakePreimages({
    pageId: read.pageId, by: read.by, gone: [...read.gone], incoming: read.incoming.map(take => ({ ...take })),
  }));
};

/**
 * The page's takes by row number while its take_fence generation is held `fence_absent` in the store's generation
 * ledger (`derived_generations`), none otherwise. `resolved_at` comes back as a Date, as the SQL engines read it.
 */
export const listHeldFenceTakeRows: StoreMember<[spec: HeldFenceTakeSpec], HeldFenceTakeRow[]> = async (brain, spec) => {
  const rows = await storeCall<HeldFenceTakeRow[]>({ member: 'listHeldFenceTakeRows', sourceId: spec.sourceId }, () => brain.listHeldFenceTakeRows({
    sourceId: spec.sourceId, kind: spec.kind, ownerKey: spec.ownerKey, pageId: spec.pageId }));
  return rows.map(row => ({ ...row, resolved_at: row.resolved_at == null ? null : new Date(row.resolved_at) }));
};

export const readTakeRowTrust: StoreMember<[pageId: number, rowNum: number], { id: number; claim: string; trust_tier: string } | null> =
  (brain, pageId, rowNum) => storeCall({ member: 'readTakeRowTrust' }, () => brain.readTakeRowTrust(pageId, rowNum));

export const listTakeSupersessionCandidates: StoreMember<[sourceIds: readonly string[]], Array<{ id: number; source_id: string; slug: string }>> =
  (brain, sourceIds) => storeCall({ member: 'listTakeSupersessionCandidates' }, () => brain.listTakeSupersessionCandidates([...sourceIds]));

export const listTakePointers: StoreMember<[pageId: number], Array<{ row_num: number; superseded_by: number | null }>> = (brain, pageId) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('listTakePointers', 'a page id that is not an integer');
  return storeCall({ member: 'listTakePointers' }, () => brain.listTakePointers(pageId));
};

export const listTakeSupersedeReceipts: StoreMember<[sourceId: string, pageId: number, slug: string], Array<{ old_row: string | null; new_row: string | null }>> =
  (brain, sourceId, pageId, slug) => {
    if (!Number.isSafeInteger(pageId)) refuseMember('listTakeSupersedeReceipts', 'a page id that is not an integer');
    return storeCall({ member: 'listTakeSupersedeReceipts' }, () => brain.listTakeSupersedeReceipts(sourceId, pageId, slug));
  };

export const setTakeSupersededBy: StoreMember<[pageId: number, rowNum: number, supersededBy: number | null], void> = (brain, pageId, rowNum, supersededBy) => {
  if (!Number.isSafeInteger(pageId) || !Number.isSafeInteger(rowNum) || (supersededBy !== null && !Number.isSafeInteger(supersededBy))) {
    refuseMember('setTakeSupersededBy', 'a page id or row number that is not an integer');
  }
  return storeCall({ member: 'setTakeSupersededBy' }, () => brain.setTakeSupersededBy(pageId, rowNum, supersededBy));
};

/** The accepted take removals of the sources, by proposal id (trust/proposals.rs, read with the journal's committed requests). */
export const listAcceptedTakeRemovals: StoreMember<[sourceIds: readonly string[], proposalId: number | null], AcceptedTakeRemoval[]> = (brain, sourceIds, proposalId) => {
  if (proposalId !== null && !Number.isSafeInteger(proposalId)) refuseMember('listAcceptedTakeRemovals', 'a proposal id that is not an integer');
  return storeCall({ member: 'listAcceptedTakeRemovals' }, () => brain.listAcceptedTakeRemovals({ sourceIds: [...sourceIds], proposalId }));
};

export const readTakeRowTier: StoreMember<[pageId: number, rowNum: number], { id: number; trust_tier: string } | null> = (brain, pageId, rowNum) => {
  if (!Number.isSafeInteger(pageId) || !Number.isSafeInteger(rowNum)) refuseMember('readTakeRowTier', 'a page id or row number that is not an integer');
  return storeCall({ member: 'readTakeRowTier' }, () => brain.readTakeRowTier(pageId, rowNum));
};

export const countZeroWeightWithTakes: StoreMember<[], { zero_weight_with_takes: number; nonzero_weight: number }> = (brain) =>
  storeCall({ member: 'countZeroWeightWithTakes' }, () => brain.countZeroWeightWithTakes());

export const hasCodeEdgesSymbol: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasCodeEdgesSymbol' }, () => brain.hasCodeEdgesSymbol(sourceId));

/** The holder's 25 heaviest active resolved takes (the calibration pattern drill-down). */
export const listTopResolvedTakesForHolder: StoreMember<[holder: string, holders?: readonly string[]], HolderResolvedTakeRow[]> = async (brain, holder, holders) => {
  const read = (one: string): Promise<HolderResolvedTakeRow[]> => storeCall({ member: 'listTopResolvedTakesForHolder' }, () => brain.listTopResolvedTakesForHolder(one));
  if (!holders || holders.length < 2) return read(holder);
  // Owner-holder aliases: the store reads one holder per call, so merge the calls in the SQL's order (weight, then
  // `since_date` newest first with NULLs first as a descending sort puts them, then the lowest id) and keep 25.
  const rows = (await Promise.all([...new Set(holders)].map(read))).flat();
  const date = (r: HolderResolvedTakeRow): string | null => r.since_date ?? null;
  rows.sort((a, b) => {
    if (a.weight !== b.weight) return b.weight - a.weight;
    const [da, db] = [date(a), date(b)];
    if (da !== db) return da === null ? -1 : db === null ? 1 : da < db ? 1 : -1;
    const [ia, ib] = [BigInt(a.id), BigInt(b.id)];
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });
  return rows.slice(0, 25);
};

/** The five oldest abandoned high-conviction takes (the calibration abandoned-threads card). */
export const listAbandonedTakes: StoreMember<[], AbandonedTakeRow[]> =
  (brain) => storeCall({ member: 'listAbandonedTakes' }, () => brain.listAbandonedTakes());

// ---- The reads and the delete of `gbrain extract takes` ----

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

/** A remote takes write's holder check (persistence/authority.ts): the distinct holders of the takes at those rows. */
export const listTakeHoldersAtRows: StoreMember<[pageId: number, rowNums: readonly number[]], string[]> = async (brain, pageId, rowNums) => {
  ints('listTakeHoldersAtRows', [pageId, ...rowNums]);
  return await storeCall({ member: 'listTakeHoldersAtRows' }, () => brain.listTakeHoldersAtRows(pageId, [...rowNums])) as string[];
};

/** The takes publication's prepare step: `resolved_at` of the take at a row number (carried from 098c048ad6). */
export const stampTakeResolvedAt: StoreMember<[pageId: number, rowNum: number, resolvedAt: string], void> =
  async (brain, pageId, rowNum, resolvedAt) => {
    ints('stampTakeResolvedAt', [pageId, rowNum]);
    await storeCall({ member: 'stampTakeResolvedAt' }, () => brain.stampTakeResolvedAt(pageId, rowNum, resolvedAt));
  };

/** The takes publication's prepare step: the holders a request used, kept in its authority. */
export const recordTakeHoldersUsed: StoreMember<[requestId: string, holders: readonly string[]], void> = async (brain, requestId, holders) => {
  await storeCall({ member: 'recordTakeHoldersUsed' }, () => brain.recordTakeHoldersUsed(requestId, [...holders]));
};

// take_horizons (store A 0x06, takes/horizons.rs): `gbrain takes horizon` and the forecast journal.
export const readTakeClaim: StoreMember<[takeId: number], string | null> = async (brain, takeId) => {
  ints('readTakeClaim', [takeId]);
  const claim = await storeCall({ member: 'readTakeClaim' }, () => brain.readTakeClaim(takeId)) as string | null;
  return claim ?? null;
};

export const upsertTakeHorizon: StoreMember<[h: { takeId: number; claimSha256: string; horizonDate: string; basis: HorizonBasis }], void> =
  async (brain, h) => {
    ints('upsertTakeHorizon', [h.takeId]);
    await storeCall({ member: 'upsertTakeHorizon' }, () =>
      brain.upsertTakeHorizon({ takeId: h.takeId, claimSha256: h.claimSha256, horizonDate: h.horizonDate, basis: h.basis }));
  };

export const deleteTakeHorizon: StoreMember<[takeId: number], boolean> = async (brain, takeId) => {
  ints('deleteTakeHorizon', [takeId]);
  return (await storeCall({ member: 'deleteTakeHorizon' }, () => brain.deleteTakeHorizon(takeId))) === true;
};

export const listTakeHorizons: StoreMember<[takeIds: readonly number[] | null], TakeHorizonRow[]> = async (brain, takeIds) => {
  const ids = takeIds === null ? null : ints('listTakeHorizons', takeIds);
  const rows = await storeCall({ member: 'listTakeHorizons' }, () => brain.listTakeHorizons(ids)) as TakeHorizonRow[];
  return rows.map(r => ({
    take_id: Number(r.take_id), horizon_date: r.horizon_date, basis: r.basis, set_at: new Date(r.set_at).toISOString(),
    claim_sha256: r.claim_sha256, claim: r.claim,
  }));
};

export const listHorizonScanRows: StoreMember<[sourceId: string | null], HorizonScanRow[]> = async (brain, sourceId) => {
  const rows = await storeCall({ member: 'listHorizonScanRows' }, () => brain.listHorizonScanRows(sourceId)) as HorizonScanRow[];
  return rows.map(r => ({
    id: Number(r.id), claim: r.claim, since_date: r.since_date ?? null, basis: r.basis ?? null,
    claim_sha256: r.claim_sha256 ?? null, horizon_date: r.horizon_date ?? null,
  }));
};
