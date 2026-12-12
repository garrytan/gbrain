/**
 * Part 8 (8.5): the Rust store adapters for the members in engine-members/part8-85.ts (trust tiers, beliefs,
 * contradictions, the decide store and withdrawals). Export only BrainEngine members from this file (index.ts spreads
 * the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember } from './common.ts';
import type { WithdrawnPageRevision, FactWithdrawnSpec, FactWithdrawnRow } from '../../engine-sql/trust-withdrawals.ts';
import { type PendingContradictionRow, normalizeTrustProposal } from '../../engine-sql/trust-proposals.ts';
import { OWNER_TIER_FLOOR } from '../../trust/tier.ts';
import { CONNECTOR_SOURCE_KINDS } from '../../persistence/connector-kinds.ts';
import { withDates } from '../store-codec.ts';
import { storeRemoteFloor } from './remote-floor.ts';
import type { BeliefCoverageRow, BeliefNewestEventRow } from '../../engine-sql/belief-ledger.ts';
import type { PageFeedbackWeightRow } from '../../engine-sql/retrieval-feedback.ts';
import type { TakeTrustRef } from '../../engine-sql/takes-reads.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function requireInteger(member: string, what: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${what} that is not an integer`);
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function wholeId(member: string, id: number | null): void {
  if (id !== null && !Number.isSafeInteger(id)) refuseMember(member, 'an id that is not a whole number');
}

/** Postgres timestamptz text with a date, a time and a zone: `T` or a space between them, a `Z` or an hour offset. */
const PG_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;

function pgInstant(member: string, what: string, value: string | null): string | null {
  if (value === null || (ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value)))) return value;
  const m = PG_INSTANT.exec(value);
  if (m) {
    const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const zone = m[8]!.toUpperCase();
    const offset = zone === 'Z' ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(1).replace(':', '').slice(2) || 0));
    const local = Date.UTC(y, mo - 1, d, h, mi, sec);
    const real = new Date(local);
    if (h < 24 && mi < 60 && sec < 60 && real.getUTCFullYear() === y && real.getUTCMonth() === mo - 1 && real.getUTCDate() === d) {
      const fraction = m[7] ? `.${m[7]}` : '';
      return `${new Date(local - offset * 60_000).toISOString().slice(0, 19)}${fraction}Z`;
    }
  }
  return refuseMember(member, `${what} that is not an ISO instant or Postgres timestamp text`);
}

const rows = (value: unknown) => (value as Array<Record<string, unknown>>).map(normalizeTrustProposal);

type Row = Record<string, unknown>;

function claim(spec: FactWithdrawnSpec, remoteFloor: ReturnType<typeof storeRemoteFloor> | null) {
  return { sourceId: spec.sourceId, visibility: spec.visibility, fact: spec.fact, entitySlug: spec.entitySlug ?? null, ownedPage: spec.ownedPage ?? null, remoteFloor };
}

export const mintBeliefLifetime: Member<'mintBeliefLifetime'> = (brain, mint) =>
  storeCall({ member: 'mintBeliefLifetime', sourceId: mint.sourceId }, () => brain.mintBeliefLifetime(mint));

export const appendFactForgetReason: Member<'appendFactForgetReason'> = (brain, id, sourceId, note) => {
  requireInteger('appendFactForgetReason', 'fact id', id);
  return storeCall({ member: 'appendFactForgetReason', sourceId }, () => brain.appendFactForgetReason(id, sourceId, note));
};

export const bumpWithdrawnPageRevisions: Member<'bumpWithdrawnPageRevisions'> = (brain, sourceId, slugs) =>
  storeCall({ member: 'bumpWithdrawnPageRevisions', sourceId }, () => brain.bumpWithdrawnPageRevisions(sourceId, [...slugs])) as Promise<WithdrawnPageRevision[]>;

export const countBeliefBaselineSlugs: Member<'countBeliefBaselineSlugs'> = (brain, sourceId, runId) =>
  storeCall({ member: 'countBeliefBaselineSlugs', sourceId }, () => brain.countBeliefBaselineSlugs(sourceId, runId));

export const decideWriteGateHold: Member<'decideWriteGateHold'> = (brain, id, status, decidedBy) =>
  storeCall({ member: 'decideWriteGateHold' }, () => brain.decideWriteGateHold(id, status, decidedBy));

export const deleteStaleWriteGateReceipts: Member<'deleteStaleWriteGateReceipts'> = (brain, olderThanDays) =>
  storeCall({ member: 'deleteStaleWriteGateReceipts' }, () => brain.deleteStaleWriteGateReceipts(olderThanDays));

export const expireSupersededFact: Member<'expireSupersededFact'> = async (brain, q) => {
  wholeId('expireSupersededFact', q.oldId);
  wholeId('expireSupersededFact', q.newId);
  const until = pgInstant('expireSupersededFact', 'an until', q.until);
  return Number(await storeCall({ member: 'expireSupersededFact', sourceId: q.sourceId }, () => brain.expireSupersededFact({ ...q, until })));
};

export const hasBeliefBaseline: Member<'hasBeliefBaseline'> = (brain, sourceId, slug, runId) =>
  storeCall({ member: 'hasBeliefBaseline', sourceId }, () => brain.hasBeliefBaseline(sourceId, slug, runId));

export const insertBeliefRedaction: Member<'insertBeliefRedaction'> = (brain, row) =>
  storeCall({ member: 'insertBeliefRedaction', sourceId: row.sourceId }, () => brain.insertBeliefRedaction(row));

export const listBeliefBaselinePending: Member<'listBeliefBaselinePending'> = (brain, sourceId, runId, after, skip, limit) =>
  storeCall({ member: 'listBeliefBaselinePending', sourceId }, () => brain.listBeliefBaselinePending({ sourceId, runId, after, skip: [...skip], limit }));

export const listBeliefDriftCandidates: Member<'listBeliefDriftCandidates'> = (brain, sourceId, incarnation) =>
  storeCall({ member: 'listBeliefDriftCandidates', sourceId }, () => brain.listBeliefDriftCandidates(sourceId, incarnation));

/** The pending decide proposals whose two facts are both active, from the store; `created_at` is the millisecond ISO string the SQL engines return. */
export const listPendingContradictions: Member<'listPendingContradictions'> = async (brain, filter = {}) => {
  const rows: PendingContradictionRow[] = await storeCall({ member: 'listPendingContradictions', sourceId: filter.sourceId },
    () => brain.listPendingContradictions({ sourceId: filter.sourceId ?? null, since: filter.since?.toISOString() ?? null }));
  return rows.map(row => ({ ...row, created_at: new Date(row.created_at as string).toISOString() }));
};

/** The activation-suppressed pages awaiting review, from the store; `updated_at` is the millisecond ISO string the SQL engines return. */
export const listFlaggedPages: Member<'listFlaggedPages'> = async (brain, opts) => {
  const rows: Array<Record<string, unknown>> = await storeCall({ member: 'listFlaggedPages', sourceId: opts.sourceId }, () => brain.listFlaggedPages({
    sourceId: opts.sourceId ?? null, since: opts.since?.toISOString() ?? null,
    ownerFloor: OWNER_TIER_FLOOR, connectorKinds: [...CONNECTOR_SOURCE_KINDS],
  }));
  return rows.map(r => withDates(r, ['updated_at'])) as never;
};

export const listActivationSuppressedPageIds: Member<'listActivationSuppressedPageIds'> = async (brain, ids) => {
  const member = 'listActivationSuppressedPageIds';
  if (ids.length === 0) return [];
  for (const id of ids) requireInteger(member, 'page id', id);
  const got: number[] = await storeCall({ member }, () => brain.listActivationSuppressedPageIds({ ids: [...ids] }));
  return got.map(Number);
};

export const listSegmentedPagesBySlug: Member<'listSegmentedPagesBySlug'> = (brain, sourceId, slugs) =>
  storeCall({ member: 'listSegmentedPagesBySlug', sourceId }, () => brain.listSegmentedPagesBySlug(sourceId, [...slugs]));

export const listStandingPreferences: Member<'listStandingPreferences'> = async (brain, opts) => {
  const rows: Row[] = await storeCall({ member: 'listStandingPreferences', sourceId: opts.sourceId }, () => brain.listStandingPreferences({
    sourceId: opts.sourceId ?? null, since: opts.since?.toISOString() ?? null,
    ownerFloor: OWNER_TIER_FLOOR, connectorKinds: [...CONNECTOR_SOURCE_KINDS],
  }));
  return rows.map(r => withDates(r, ['created_at'])) as never;
};

export const queueWithdrawalReview: Member<'queueWithdrawalReview'> = (brain, sourceId, factRef) =>
  storeCall({ member: 'queueWithdrawalReview', sourceId }, () => brain.queueWithdrawalReview(sourceId, factRef));

export const readFactWithdrawnBacking: Member<'readFactWithdrawnBacking'> = (brain, spec) => {
  const member = 'readFactWithdrawnBacking';
  const remoteFloor = storeRemoteFloor(member);
  return storeCall({ member, sourceId: spec.sourceId }, () => brain.readFactWithdrawnBacking(claim(spec, remoteFloor))) as Promise<{ visible: boolean; hidden: boolean }>;
};

export const readFactWithdrawnRow: Member<'readFactWithdrawnRow'> = (brain, spec) => {
  const member = 'readFactWithdrawnRow';
  const remoteFloor = spec.excludePrivate ? storeRemoteFloor(member) : null;
  return storeCall({ member, sourceId: spec.sourceId }, () => brain.readFactWithdrawnRow(claim(spec, remoteFloor))) as Promise<FactWithdrawnRow | null>;
};

// The store's recorded_at carries microseconds; PGLite returns a Date, which the engine-sql member turns to ISO milliseconds.
export const readLatestBeliefCoverage: Member<'readLatestBeliefCoverage'> = async (brain, sourceId) => {
  const row = await storeCall({ member: 'readLatestBeliefCoverage', sourceId }, () => brain.readLatestBeliefCoverage(sourceId)) as BeliefCoverageRow | null;
  return row ? { ...row, recorded_at: new Date(row.recorded_at).toISOString(), id: Number(row.id) } : null;
};

export const readMovedBeliefLifetimes: Member<'readMovedBeliefLifetimes'> = (brain, pageIds) =>
  storeCall({ member: 'readMovedBeliefLifetimes' }, () => brain.readMovedBeliefLifetimes([...pageIds]));

// The store's recorded_at carries microseconds; PGLite returns a Date, which the engine-sql member turns to ISO milliseconds.
export const readNewestBeliefEvent: Member<'readNewestBeliefEvent'> = async (brain, sourceId, incarnation, slug) => {
  const row = await storeCall({ member: 'readNewestBeliefEvent', sourceId }, () => brain.readNewestBeliefEvent(sourceId, incarnation, slug)) as BeliefNewestEventRow | null;
  return row ? { ...row, recorded_at: new Date(row.recorded_at).toISOString(), id: Number(row.id) } : null;
};

export const readPageFeedbackWeights: StoreMember<[pageIds: readonly number[]], PageFeedbackWeightRow[]> = async (brain, pageIds) => {
  if (!pageIds.length) return [];
  if (!pageIds.every(Number.isSafeInteger)) refuseMember('readPageFeedbackWeights', 'a page id that is not an integer');
  return await storeCall({ member: 'readPageFeedbackWeights' }, () => brain.readPageFeedbackWeights([...pageIds])) as PageFeedbackWeightRow[];
};

export const readPairFactRow: Member<'readPairFactRow'> = async (brain, id, lock) => {
  wholeId('readPairFactRow', id);
  const row: Row | null = await storeCall({ member: 'readPairFactRow' }, () => brain.readPairFactRow({ id, lock: lock ?? false }));
  return row ? withDates(row, ['expired_at', 'valid_from', 'valid_until']) : null;
};

export const readTakeTrustRef: StoreMember<[id: number], TakeTrustRef | null> = (brain, id) =>
  storeCall({ member: 'readTakeTrustRef' }, () => brain.readTakeTrustRef(id));

export const releaseBeliefRedactions: Member<'releaseBeliefRedactions'> = (brain, ids, publicationId, releasedHash) =>
  storeCall({ member: 'releaseBeliefRedactions' }, () => brain.releaseBeliefRedactions({ ids: [...ids], publicationId, releasedHash }));

export const renameBeliefLifetime: Member<'renameBeliefLifetime'> = (brain, lifetime, slug, pageId) =>
  storeCall({ member: 'renameBeliefLifetime' }, () => brain.renameBeliefLifetime({ lifetime, slug, pageId }));

export const restoreSupersededFact: Member<'restoreSupersededFact'> = async (brain, q) => {
  wholeId('restoreSupersededFact', q.oldId);
  wholeId('restoreSupersededFact', q.supersededBy);
  wholeId('restoreSupersededFact', q.expectedSupersededBy);
  const expiredAt = pgInstant('restoreSupersededFact', 'an expiredAt', q.expiredAt);
  const validUntil = pgInstant('restoreSupersededFact', 'a validUntil', q.validUntil);
  return storeCall({ member: 'restoreSupersededFact', sourceId: q.sourceId }, () => brain.restoreSupersededFact({ ...q, expiredAt, validUntil }));
};

export const transitionTrustProposal: Member<'transitionTrustProposal'> = (brain, id, from, to, opts = {}) =>
  storeCall({ member: 'transitionTrustProposal' }, () => brain.transitionTrustProposal(id, from, to, opts.after ?? null,
    opts.decidedBy ? { kind: opts.decidedBy.kind, id: opts.decidedBy.id } : null));

export const updatePendingTrustProposalAfter: Member<'updatePendingTrustProposalAfter'> = async (brain, id, after) => {
  await storeCall({ member: 'updatePendingTrustProposalAfter' }, () => brain.updatePendingTrustProposalAfter(id, after));
};
