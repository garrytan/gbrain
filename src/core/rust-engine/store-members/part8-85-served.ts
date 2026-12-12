/**
 * Part 8 (8.5): the Rust store adapters for members part 8 declared and held, now served (trust proposals, the write gate,
 * the trust scan, valid-time editions, belief history and page lifetimes, withdrawn pages). Export only BrainEngine
 * members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember } from './common.ts';
import { normalizeTrustProposal, trustProposalLimit } from '../../engine-sql/trust-proposals.ts';
import { withDates } from '../store-codec.ts';
import type { WriteGateHoldRow } from '../../engine-sql/trust-write-gate.ts';
import { validDate } from '../../valid-time.ts';
import { storePageTextPolicy, storePagePolicy, storeNativeCached, normalizeConceptInputs } from './private-provenance.ts';
import { remoteReadFloorSql, privatePagesFilterForCaller, privatePagesFilterFragment, withoutCallerAccess, withCallerAccess, currentCallerAccess, callerReadersAllowedSql, privacyForCaller, privateSnapshotFilterFragment } from '../../search/private-visibility.ts';
import { CONNECTOR_SOURCE_KINDS } from '../../persistence/connector-identity.ts';
import type { TrustScanTable } from '../../engine-sql/trust-tier-reads.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function requireInteger(member: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${name} that is not an integer`);
}

const HOLD_DATES = ['created_at', 'last_seen_at', 'decided_at'];

// A hold row carries the page it is bound to (`page_id`, null when it is bound to none) as the store keeps it: a hold written with a page id
// (or at the slug of a page in its source) is bound to that page and follows it through a rename. The store keeps no candidate pages
// and binds a hold that waits for a page created later when the page is first created at its slug, but does not walk aliases or rename history
// (engine-sql/hold-binding.ts), so `page_candidates` is always null.
const toHoldRow = (row: Record<string, unknown>) => ({ page_id: null, page_candidates: null, ...withDates(row, HOLD_DATES) }) as unknown as WriteGateHoldRow;

const numbered = <T extends { id: unknown }>(rows: T[]) => rows.map(row => ({ ...row, id: Number(row.id) }));

function requireCount(member: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) refuseMember(member, `a ${name} that is not a non-negative integer`);
}

const rows = (value: unknown) => (value as Array<Record<string, unknown>>).map(normalizeTrustProposal);

/** The remote read floor over `p` that `stream_visible` and the visible lifetimes are judged by. */
const beliefFloor = (member: string) => storePageTextPolicy(member, () => remoteReadFloorSql('p'));

/** The snapshot visibility the pick reports for a version row, in the current context. */
const snapshotVisibleSql = () => `${callerReadersAllowedSql('pv', 'snapshot')} AND ${privacyForCaller('p', privateSnapshotFilterFragment('pv'))}`;

const asDate = (v: unknown): Date | null => (typeof v === 'string' ? new Date(v) : null);

export const countUnscannedTrustRows: Member<'countUnscannedTrustRows'> = (brain, spec) => {
  const member = 'countUnscannedTrustRows';
  requireInteger(member, 'cursor', spec.afterId);
  if (spec.until !== null) requireInteger(member, 'ceiling', spec.until);
  return storeCall({ member }, () => brain.countUnscannedTrustRows({ table: spec.table, afterId: spec.afterId, until: spec.until, tiers: [...spec.tiers] }));
};

export const getTrustProposal: Member<'getTrustProposal'> = async (brain, id) => {
  const row: Record<string, unknown> | null = await storeCall({ member: 'getTrustProposal' }, () => brain.getTrustProposal(id));
  return row ? normalizeTrustProposal(row) : null;
};

export const getWriteGateHoldRow: Member<'getWriteGateHoldRow'> = async (brain, id) => {
  const row: Record<string, unknown> | null = await storeCall({ member: 'getWriteGateHoldRow' }, () => brain.getWriteGateHoldRow(id));
  return row ? toHoldRow(row) : null;
};

export const insertTrustProposal: Member<'insertTrustProposal'> = async (brain, input) => {
  const out: { id: number; created: boolean } = await storeCall({ member: 'insertTrustProposal', sourceId: input.sourceId },
    () => brain.insertTrustProposal({
      action: input.action, sourceId: input.sourceId, target: { table: input.target.table, id: input.target.id },
      related: input.related ? { table: input.related.table, id: input.related.id } : null,
      before: input.before, after: input.after ?? {}, proposer: input.proposer,
    }));
  return { id: Number(out.id), created: out.created };
};

export const invalidateWithdrawnPages: StoreMember<Parameters<BrainEngine['invalidateWithdrawnPages']>, Awaited<ReturnType<BrainEngine['invalidateWithdrawnPages']>>> =
  async (brain, sourceId, slugs) =>
    numbered(await storeCall({ member: 'invalidateWithdrawnPages' }, () => brain.invalidateWithdrawnPages(sourceId, [...slugs])));

export const listAmendmentsNotApplied: Member<'listAmendmentsNotApplied'> = (brain, spec) => {
  const member = 'listAmendmentsNotApplied';
  requireInteger(member, 'page id', spec.pageId);
  requireCount(member, 'limit', spec.limit);
  if (validDate(spec.editionFrom) !== spec.editionFrom || validDate(spec.asOf) !== spec.asOf) {
    refuseMember(member, 'an edition or as-of date that is not YYYY-MM-DD');
  }
  const excludePrivate = spec.excludePrivate ? storePageTextPolicy(member, () => remoteReadFloorSql('p')) : null;
  return storeCall({ member }, () => brain.listAmendmentsNotApplied({
    pageId: spec.pageId, editionFrom: spec.editionFrom, asOf: spec.asOf, excludePrivate,
    sourceIds: spec.sourceIds ? [...spec.sourceIds] : null, limit: spec.limit,
  }));
};

/** The claimed sources whose lift has not finished, by id (byte order). */
export const listClaimPendingSourceIds: StoreMember<[], string[]> = (brain) =>
  storeCall({ member: 'listClaimPendingSourceIds' }, () => brain.listClaimPendingSourceIds({ connectorKinds: [...CONNECTOR_SOURCE_KINDS] }));

export const listCorePageRows: Member<'listCorePageRows'> = (brain, spec) => {
  const member = 'listCorePageRows';
  requireCount(member, 'limit', spec.limit);
  const policy = spec.excludePrivate
    ? spec.forCaller
      ? storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true })
      : storePageTextPolicy(member, () => remoteReadFloorSql('p'))
    : null;
  const e = spec.eligibility;
  return storeCall({ member }, () => brain.listCorePageRows({
    sourceIds: spec.sourceIds ? [...spec.sourceIds] : null,
    exclude: spec.exclude ?? null,
    excludePrivate: policy,
    eligible: e !== undefined,
    minTrust: e?.floor || null,
    suppressFlagged: e?.suppressFlagged === true,
    limit: spec.limit,
  }));
};

export const listPageRefsByIds: Member<'listPageRefsByIds'> = async (brain, ids) => {
  const member = 'listPageRefsByIds';
  if (ids.length === 0) return [];
  for (const id of ids) requireInteger(member, 'page id', id);
  const rows: Array<{ id: number; source_id: string; slug: string; type: string | null }> =
    await storeCall({ member }, () => brain.listPageRefsByIds({ ids: [...ids] }));
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, type: r.type ?? null }));
};

export const listPageTrustTiersByKey: Member<'listPageTrustTiersByKey'> = async (brain, refs) => {
  if (refs.length === 0) return [];
  const rows: Array<{ id: number; source_id: string; slug: string; trust_tier: string | null }> = await storeCall(
    { member: 'listPageTrustTiersByKey' }, () => brain.listPageTrustTiersByKey(refs.map(r => ({ source_id: r.source_id, slug: r.slug }))));
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, trust_tier: r.trust_tier ?? null }));
};

/** A row number outside 32 bits fails the SQL's `row_num integer` column; the store reads it as one, so it refuses it here. */
export const listPurgedTakeRows: Member<'listPurgedTakeRows'> = async (brain, sourceId, takes, subject) => {
  for (const t of takes) if (!Number.isInteger(t.row_num) || Math.abs(t.row_num) > 2 ** 31 - 1) refuseMember('listPurgedTakeRows', 'a take row number that is not a 32-bit integer');
  if (!takes.length) return [];
  return storeCall({ member: 'listPurgedTakeRows', sourceId },
    () => brain.listPurgedTakeRows(sourceId, takes.map(t => ({ row_num: t.row_num, claim: t.claim })), subject ?? null));
};

export const listSegmentedPages: StoreMember<Parameters<BrainEngine['listSegmentedPages']>, Awaited<ReturnType<BrainEngine['listSegmentedPages']>>> =
  async (brain, sourceId, slugs) =>
    numbered(await storeCall({ member: 'listSegmentedPages' }, () => brain.listSegmentedPages(sourceId, [...slugs])));

export const listTrustProposals: Member<'listTrustProposals'> = async (brain, filter = {}) =>
  rows(await storeCall({ member: 'listTrustProposals', sourceId: filter.sourceId }, () => brain.listTrustProposals({
    status: filter.status ?? null, sourceId: filter.sourceId ?? null, action: filter.action ?? null,
    since: filter.since?.toISOString() ?? null, limit: trustProposalLimit(filter.limit),
  })));

export const listTrustScanRows: Member<'listTrustScanRows'> = (brain, spec) => {
  const member = 'listTrustScanRows';
  requireInteger(member, 'cursor', spec.afterId);
  requireCount(member, 'limit', spec.limit);
  return storeCall({ member }, () => brain.listTrustScanRows({ table: spec.table, afterId: spec.afterId, limit: spec.limit, tiers: [...spec.tiers] }));
};

export const listValidTimeIdentities: Member<'listValidTimeIdentities'> = async (brain, spec) => {
  const member = 'listValidTimeIdentities';
  const excludePrivate = await storePagePolicy(brain, member, spec.excludePrivate, { callerReaders: true }) ?? null;
  const world = storePageTextPolicy(member, () => privatePagesFilterFragment('p'));
  return storeCall({ member }, () => brain.listValidTimeIdentities({
    slug: spec.slug, sourceId: spec.sourceId, sourceIds: spec.sourceIds ? [...spec.sourceIds] : null, excludePrivate, world,
  }));
};

export const listVisibleBeliefLifetimes: Member<'listVisibleBeliefLifetimes'> = async (brain, lifetimes) => {
  const member = 'listVisibleBeliefLifetimes';
  const floor = beliefFloor(member);
  return storeCall({ member }, () => brain.listVisibleBeliefLifetimes({ lifetimes: [...lifetimes], floor }));
};

export const listWriteGateHoldRows: Member<'listWriteGateHoldRows'> = async (brain, opts) => {
  const rows: Record<string, unknown>[] = await storeCall({ member: 'listWriteGateHoldRows', sourceId: opts.sourceId },
    () => brain.listWriteGateHoldRows(opts));
  return rows.map(toHoldRow);
};

/** A store transaction is serialized, so the live check needs no row lock: no other write runs until it commits. */
export const lockLivePagesByKey: Member<'lockLivePagesByKey'> = async (brain, refs) => {
  if (refs.length === 0) return [];
  return storeCall({ member: 'lockLivePagesByKey' }, () => brain.lockLivePagesByKey(refs.map(r => ({ source_id: r.source_id, slug: r.slug }))));
};

/** Whether a purge marked the page in `needs_rederive` (generations/needs_rederive.rs); false for a missing page. */
export const pageAwaitsRederive: Member<'pageAwaitsRederive'> = async (brain, pageId) => {
  requireInteger('pageAwaitsRederive', 'page id', pageId);
  return storeCall({ member: 'pageAwaitsRederive' }, () => brain.pageAwaitsRederive(pageId));
};

export const pickValidTimeEdition: Member<'pickValidTimeEdition'> = async (brain, spec) => {
  const member = 'pickValidTimeEdition';
  requireInteger(member, 'page id', spec.pageId);
  if (spec.pinOrd !== null) requireInteger(member, 'pinned ordinal', spec.pinOrd);
  requireCount(member, 'inline byte limit', spec.inlineMaxBytes);
  if (validDate(spec.asOf) !== spec.asOf) refuseMember(member, 'an as-of date that is not YYYY-MM-DD');
  const policy = storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, nativeStore: await storeNativeCached(brain) });
  // The store judges a version by the page policy's readers: the caller's snapshot text must be the canonical one for them.
  // A caller whose snapshot text is neither the no-caller one nor the reader-only canonical one (a labelled-only grant, an
  // audience, lineage) refuses, so a version is never shown the SQL read would hide.
  const readers = { identity: policy.identity ?? [], privateReadableSources: policy.privateReadableSources ?? [] };
  const access = currentCallerAccess();
  const text = normalizeConceptInputs(snapshotVisibleSql());
  const canonical = withoutCallerAccess(() => withCallerAccess(
    { ...readers, hidePrivate: true, restricted: access.restricted, ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}) }, () => normalizeConceptInputs(snapshotVisibleSql())));
  if (text !== normalizeConceptInputs(withoutCallerAccess(snapshotVisibleSql)) && text !== canonical) {
    refuseMember(member, 'a caller whose snapshot policy is not the canonical one for its readers');
  }
  const got = await storeCall({ member }, () => brain.pickValidTimeEdition({
    pageId: spec.pageId, asOf: spec.asOf, excludePrivate: spec.excludePrivate, pinOrd: spec.pinOrd, inlineMaxBytes: spec.inlineMaxBytes,
    policy,
  })) as { row: Record<string, unknown> | null };
  if (!got.row) return null;
  const row = got.row;
  return {
    ...row, replaced_at: asDate(row.replaced_at), recorded_since: asDate(row.recorded_since), gap_at: asDate(row.gap_at),
    created_at: asDate(row.created_at),
  };
};

export const readBeliefHistoryRows: Member<'readBeliefHistoryRows'> = async (brain, q) => {
  const member = 'readBeliefHistoryRows';
  requireInteger(member, 'cursor', q.afterId);
  requireCount(member, 'limit', q.limit);
  if (q.beforeId !== null) requireInteger(member, 'cursor', q.beforeId);
  const floor = beliefFloor(member);
  const rows: Array<Record<string, unknown>> = await storeCall({ member }, () => brain.readBeliefHistoryRows({
    sourceId: q.sourceId, slug: q.slug, subjectKey: q.subjectKey, afterId: q.afterId, limit: q.limit,
    recordedAfter: q.recordedAfter, recordedUntil: q.recordedUntil, subjectKeys: q.subjectKeys ? [...q.subjectKeys] : null,
    beforeId: q.beforeId, descending: q.descending, floor,
  }));
  // PGLite answers timestamptz columns as dates.
  return rows.map(r => ({ ...r, recorded_at: asDate(r.recorded_at), source_time: asDate(r.source_time) }));
};

export const readCursorEdition: Member<'readCursorEdition'> = (brain, spec) => {
  const member = 'readCursorEdition';
  requireInteger(member, 'page id', spec.pageId);
  return storeCall({ member }, () => brain.readCursorEdition({ pageId: spec.pageId, revision: String(spec.revision) }));
};

export const readPageVersionEdition: Member<'readPageVersionEdition'> = (brain, spec) => {
  const member = 'readPageVersionEdition';
  requireInteger(member, 'page id', spec.pageId);
  requireInteger(member, 'version id', spec.versionId);
  return storeCall({ member }, () => brain.readPageVersionEdition({ pageId: spec.pageId, versionId: spec.versionId }));
};

/** Each scanned table's max id; 0 for an empty table. */
export const readTrustScanCeilings: StoreMember<[], Record<TrustScanTable, number>> = (brain) =>
  storeCall({ member: 'readTrustScanCeilings' }, () => brain.readTrustScanCeilings());

/** The cursor row's `completed_keys`, or null when the scan has no cursor. */
export const readTrustScanCursor: StoreMember<[], unknown> = async (brain) =>
  (await storeCall({ member: 'readTrustScanCursor' }, () => brain.readTrustScanCursor())) ?? null;

export const upsertPageWriteGateReceipt: Member<'upsertPageWriteGateReceipt'> = (brain, sourceId, slug, receipt) =>
  storeCall({ member: 'upsertPageWriteGateReceipt', sourceId, slug }, () => brain.upsertPageWriteGateReceipt(sourceId, slug, receipt));

export const upsertWriteGateHold: Member<'upsertWriteGateHold'> = (brain, input) =>
  storeCall({ member: 'upsertWriteGateHold', sourceId: input.source_id, slug: input.slug }, () => brain.upsertWriteGateHold(input));

export const upsertWriteGateReceipt: Member<'upsertWriteGateReceipt'> = (brain, input) =>
  storeCall({ member: 'upsertWriteGateReceipt', sourceId: input.source_id ?? undefined }, () => brain.upsertWriteGateReceipt(input));

/** The cursor row's keys replaced with `completedKeys`, stamped now. */
export const writeTrustScanCursor: StoreMember<[completedKeys: readonly unknown[]], void> = async (brain, completedKeys) => {
  await storeCall({ member: 'writeTrustScanCursor' }, () => brain.writeTrustScanCursor([...completedKeys]));
};
