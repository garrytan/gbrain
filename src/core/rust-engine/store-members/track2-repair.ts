/** Store adapters for the twelve master-derived Track 2 purge and repair members. */
import type { BrainEngine } from '../../engine.ts';
import type { RepairTrack2Members } from '../../engine-members/track2-repair.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof RepairTrack2Members> = RepairTrack2Members[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const rows = (value: unknown): Array<{ id: number }> => (value as Array<{ id: number | string }>).map(row => ({ id: Number(row.id) }));

export const replayPagePurges: Member<'replayPagePurges'> = async (brain, row) => {
  throwIfRequestAborted();
  await storeCall({ member: 'replayPagePurges', sourceId: row.source_id }, () => brain.replayPagePurges({
    sourceId: row.source_id, contentHashes: [...row.content_hashes], slug: row.slug, requestId: row.request ?? null,
  }));
};
export const restoreArchivedSource: Member<'restoreArchivedSource'> = (brain, sourceId, federated) => {
  throwIfRequestAborted();
  return storeCall({ member: 'restoreArchivedSource', sourceId }, () => brain.restoreArchivedSource(sourceId, federated));
};
export const writeReasonPurgeTombstones: Member<'writeReasonPurgeTombstones'> = async (brain, sourceId, pairs) => {
  throwIfRequestAborted();
  const nativePairs = pairs.map(({ commit_sha, path }) => ({ commit_sha, path }));
  return Number(await storeCall({ member: 'writeReasonPurgeTombstones', sourceId }, () => brain.writeReasonPurgeTombstones(sourceId, nativePairs)));
};
export const expireCapturedFacts: Member<'expireCapturedFacts'> = async (brain, args) => {
  throwIfRequestAborted();
  return rows(await storeCall({ member: 'expireCapturedFacts', sourceId: args.sourceId }, () => brain.expireCapturedFacts({
    sourceId: args.sourceId, ids: [...args.ids], context: args.context,
  })));
};
export const reattributeSessionFacts: Member<'reattributeSessionFacts'> = async (brain, args) => {
  throwIfRequestAborted();
  return rows(await storeCall({ member: 'reattributeSessionFacts', sourceId: args.sourceId }, () => brain.reattributeSessionFacts({
    sourceId: args.sourceId, facts: args.facts.map(({ id, note }) => ({ id, note })), separator: args.separator,
  })));
};
export const rehomeEntityFacts: Member<'rehomeEntityFacts'> = async (brain, args) => {
  throwIfRequestAborted();
  await storeCall({ member: 'rehomeEntityFacts', sourceId: args.sourceId }, () => brain.rehomeEntityFacts({
    sourceId: args.sourceId, from: args.from, to: args.to,
  }));
};
export const replaceOpCheckpointAtVersion: Member<'replaceOpCheckpointAtVersion'> = (brain, op, fingerprint, completedKeys, expected) => {
  throwIfRequestAborted();
  return storeCall({ member: 'replaceOpCheckpointAtVersion' }, () => brain.replaceOpCheckpointAtVersion(op, fingerprint, completedKeys, expected));
};
export const restoreOntologyFact: Member<'restoreOntologyFact'> = async (brain, row) => {
  throwIfRequestAborted();
  return (await storeCall<Array<{ id: number | string; expired: boolean }>>({ member: 'restoreOntologyFact', sourceId: row.sourceId }, () => brain.restoreOntologyFact({
    id: row.id, sourceId: row.sourceId, rowNum: row.rowNum, page: row.page, expiredAt: row.expiredAt,
  }))).map((result: { id: number | string; expired: boolean }) => ({ id: Number(result.id), expired: result.expired }));
};
export const retireSessionTakes: Member<'retireSessionTakes'> = async (brain, args) => {
  throwIfRequestAborted();
  return rows(await storeCall({ member: 'retireSessionTakes', sourceId: args.sourceId }, () => brain.retireSessionTakes({
    sourceId: args.sourceId, takeIds: [...args.take_ids],
  })));
};
export const deriveAccessReaders: Member<'deriveAccessReaders'> = async (brain, pageId) => {
  throwIfRequestAborted();
  return rows(await storeCall({ member: 'deriveAccessReaders' }, () => brain.deriveAccessReaders(pageId)));
};
export const rewriteTimelineRow: Member<'rewriteTimelineRow'> = async (brain, row) => {
  throwIfRequestAborted();
  await storeCall({ member: 'rewriteTimelineRow' }, () => brain.rewriteTimelineRowById(row));
};
export const insertImpactLogRow: Member<'insertImpactLogRow'> = async (brain, row) => {
  throwIfRequestAborted();
  await storeCall({ member: 'insertImpactLogRow', sourceId: row.source_id ?? undefined }, () => brain.insertImpactLogRow({
    remediationId: row.remediation_id, metricName: row.metric_name, metricBefore: row.metric_before, metricAfter: row.metric_after,
    jobId: row.job_id, sourceId: row.source_id, brainId: row.brain_id, startedAt: row.started_at,
    idempotencyKey: row.idempotency_key, appliedBy: row.applied_by, details: row.details,
  }));
};
