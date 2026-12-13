/**
 * Part 7b (7.3 purge, 7.5 repair): the Rust store adapters for the failed-writes scans, the attribution backfill, the
 * planner and write-scope settings, and the purge-mirror reads of engine-members/part7b-7375-r.ts, over the natives of
 * `persistence::failed_write_scans`, `repair_attribution`, `jobs::facts_absorb_run` and `trust::belief_purge_mirror`.
 */
import type { Part7b7375RepairMembers } from '../../engine-members/part7b-7375-r.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, type StoreMember } from './common.ts';
import { applyTransactionSettings, readTransactionSettings } from './transactions.ts';
import { WRITE_SOURCES } from './write-scope.ts';
import { checkPgIntegerList, checkPgIntegers } from './pg-integer.ts';
import { attributionPhase } from '../../engine-sql/part7b-7375-s.ts';

type Member<K extends keyof Part7b7375RepairMembers> = Part7b7375RepairMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** `enable_nestloop`: the planner setting the attribution backfill turns off; the store has no planner, so it is kept as the transaction's setting. */
const NEST_LOOP = 'enable_nestloop';

export const listFactExtractionRequests: Member<'listFactExtractionRequests'> = (brain, sourceIds, digests) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listFactExtractionRequests' }, () => brain.listFactExtractionRequests([...sourceIds], [...digests])) as ReturnType<Member<'listFactExtractionRequests'>>;
};

export const readFactsAbsorbRun: Member<'readFactsAbsorbRun'> = (brain, key) => {
  throwIfRequestAborted();
  return storeCall({ member: 'readFactsAbsorbRun' }, () => brain.readFactsAbsorbRun(key)) as ReturnType<Member<'readFactsAbsorbRun'>>;
};

export const listLostCallerWrites: Member<'listLostCallerWrites'> = (brain, sourceIds, replayable) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listLostCallerWrites' }, () => brain.listLostCallerWrites([...sourceIds], [...replayable])) as ReturnType<Member<'listLostCallerWrites'>>;
};

export const countCompactedCallerRefusals: Member<'countCompactedCallerRefusals'> = async (brain, sourceIds, operations) => {
  throwIfRequestAborted();
  return Number(await storeCall({ member: 'countCompactedCallerRefusals' }, () => brain.countCompactedCallerRefusals([...sourceIds], [...operations])));
};

export const listCommittedSlugSpans: Member<'listCommittedSlugSpans'> = (brain, sourceIds, slugs, removals) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listCommittedSlugSpans' }, () => brain.listCommittedSlugSpans([...sourceIds], [...slugs], [...removals])) as ReturnType<Member<'listCommittedSlugSpans'>>;
};

export const listCommittedDigestSpans: Member<'listCommittedDigestSpans'> = (brain, sourceIds, slugs, digests) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listCommittedDigestSpans' }, () => brain.listCommittedDigestSpans([...sourceIds], [...slugs], [...digests])) as ReturnType<Member<'listCommittedDigestSpans'>>;
};

export const listLaterRequestCounts: Member<'listLaterRequestCounts'> = async (brain, ids) => {
  throwIfRequestAborted();
  const rows = await storeCall({ member: 'listLaterRequestCounts' }, () => brain.listLaterRequestCounts([...ids])) as Array<{ source_id: string; slug: string; later: unknown }>;
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug, later: Number(row.later) }));
};

export const readPageUpdatedAfter: Member<'readPageUpdatedAfter'> = (brain, sourceId, slug, at) => {
  throwIfRequestAborted();
  // The text goes to the store as sent: the SQL cast reads it (to the microsecond, with its own error for text it cannot read); only a Date is spelled.
  const instant = at instanceof Date ? at.toISOString() : at;
  return storeCall({ member: 'readPageUpdatedAfter' }, () => brain.readPageUpdatedAfter(sourceId, slug, instant)) as ReturnType<Member<'readPageUpdatedAfter'>>;
};

export const listSupersedingRequests: Member<'listSupersedingRequests'> = (brain, ids) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listSupersedingRequests' }, () => brain.listSupersedingRequests([...ids])) as ReturnType<Member<'listSupersedingRequests'>>;
};

export const readPlannerNestLoop = async function readPlannerNestLoop(this: RustEngine, brain: StoreBrain): Promise<string> {
  throwIfRequestAborted();
  return (await readTransactionSettings.call(this, brain, [NEST_LOOP]))[0] ?? 'on';
};

export const disablePlannerNestLoop = async function disablePlannerNestLoop(this: RustEngine, brain: StoreBrain): Promise<void> {
  throwIfRequestAborted();
  await applyTransactionSettings.call(this, brain, [NEST_LOOP], ['off']);
};

export const restorePlannerNestLoop = async function restorePlannerNestLoop(this: RustEngine, brain: StoreBrain, prior: string): Promise<void> {
  throwIfRequestAborted();
  await applyTransactionSettings.call(this, brain, [NEST_LOOP], [prior]);
};

export const setWriteSources = async function setWriteSources(this: RustEngine, brain: StoreBrain, sourceIds: readonly string[]): Promise<void> {
  throwIfRequestAborted();
  await applyTransactionSettings.call(this, brain, [WRITE_SOURCES], [JSON.stringify([...sourceIds])]);
};

/** The id range binds to the table's own `id` column: `integer` for pages and page_versions, `bigint` for facts (as the statement's `t.id BETWEEN $2 AND $3` types it). */
const checkAttributionRange = (table: string, first: number, last: number): void => {
  attributionPhase(table);
  checkPgIntegers(table === 'facts' ? 'int8' : 'int4', first, last);
};

export const listProvenAttributionBatch: Member<'listProvenAttributionBatch'> = (brain, table, sourceIds, first, last) => {
  throwIfRequestAborted();
  checkAttributionRange(table, first, last);
  return storeCall({ member: 'listProvenAttributionBatch' }, () => brain.listProvenAttributionBatch(table, [...sourceIds], first, last)) as ReturnType<Member<'listProvenAttributionBatch'>>;
};

export const fillProvenAttribution: Member<'fillProvenAttribution'> = async (brain, table, sourceIds, first, last) => {
  throwIfRequestAborted();
  checkAttributionRange(table, first, last);
  const ids = await storeCall({ member: 'fillProvenAttribution' }, () => brain.fillProvenAttribution(table, [...sourceIds], first, last)) as unknown[];
  return ids.map(Number);
};

export const readReplayedPage: Member<'readReplayedPage'> = async (brain, intent, ledger) => {
  throwIfRequestAborted();
  const row = await storeCall({ member: 'readReplayedPage' }, () =>
    brain.readReplayedPage(intent.source_id, [...intent.content_hashes ?? []], [...intent.lifetimes], intent.slug ?? null, ledger)) as { id: unknown; slug: string; source_path: string | null } | null;
  return row === null ? null : { id: Number(row.id), slug: row.slug, source_path: row.source_path };
};

export const listFactsByFingerprint: Member<'listFactsByFingerprint'> = (brain, sourceId, factHash, visibility, subject) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listFactsByFingerprint' }, () => brain.listFactsByFingerprint(sourceId, factHash, visibility, subject)) as ReturnType<Member<'listFactsByFingerprint'>>;
};

export const listTakesByFingerprint: Member<'listTakesByFingerprint'> = (brain, sourceId, claimHash, subject) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listTakesByFingerprint' }, () => brain.listTakesByFingerprint(sourceId, claimHash, subject)) as ReturnType<Member<'listTakesByFingerprint'>>;
};

export const listPagesBySlugsOrIds: Member<'listPagesBySlugsOrIds'> = (brain, sourceId, slugs, pageIds) => {
  throwIfRequestAborted();
  checkPgIntegerList('int4', pageIds); // the statement binds `$3::int[]`
  return storeCall({ member: 'listPagesBySlugsOrIds' }, () => brain.listPagesBySlugsOrIds(sourceId, [...slugs], [...pageIds])) as ReturnType<Member<'listPagesBySlugsOrIds'>>;
};

export const readKnownFactBeliefKey: Member<'readKnownFactBeliefKey'> = (brain, sourceId, claimFp) => {
  throwIfRequestAborted();
  return storeCall({ member: 'readKnownFactBeliefKey' }, () => brain.readKnownFactBeliefKey(sourceId, claimFp)) as ReturnType<Member<'readKnownFactBeliefKey'>>;
};

export const hasPurgeTombstoneForRequest: Member<'hasPurgeTombstoneForRequest'> = async (brain, requestId) => {
  throwIfRequestAborted();
  return Boolean(await storeCall({ member: 'hasPurgeTombstoneForRequest' }, () => brain.hasPurgeTombstoneForRequest(requestId)));
};

export const hasCoverageBeliefEvent: Member<'hasCoverageBeliefEvent'> = async (brain, sourceId, incarnation) => {
  throwIfRequestAborted();
  return Boolean(await storeCall({ member: 'hasCoverageBeliefEvent' }, () => brain.hasCoverageBeliefEvent(sourceId, incarnation)));
};

export const listRestoreCoverageEvents: Member<'listRestoreCoverageEvents'> = (brain) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listRestoreCoverageEvents' }, () => brain.listRestoreCoverageEvents()) as ReturnType<Member<'listRestoreCoverageEvents'>>;
};

export const listFactPurgeTombstones: Member<'listFactPurgeTombstones'> = (brain) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listFactPurgeTombstones' }, () => brain.listNamedFactPurgeTombstones()) as ReturnType<Member<'listFactPurgeTombstones'>>;
};

export const listTakePurgeTombstones: Member<'listTakePurgeTombstones'> = (brain) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listTakePurgeTombstones' }, () => brain.listNamedTakePurgeTombstones()) as ReturnType<Member<'listTakePurgeTombstones'>>;
};

export const listPagePurgeTombstones: Member<'listPagePurgeTombstones'> = (brain) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listPagePurgeTombstones' }, () => brain.listNamedPagePurgeTombstones()) as ReturnType<Member<'listPagePurgeTombstones'>>;
};

export const listAllSourceIncarnations: Member<'listAllSourceIncarnations'> = (brain) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listAllSourceIncarnations' }, () => brain.listAllSourceIncarnations()) as ReturnType<Member<'listAllSourceIncarnations'>>;
};
