import {mapStoreError,storeErrorCode} from '../store-errors.ts';
import type { BrainEngine } from '../../engine.ts';
import { storeCall, refuseMember, type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';
import { storeFloorPolicy, storePrivacyPolicy } from './private-provenance.ts';
import { privateProvenanceFilterUnderPolicy } from '../../search/private-visibility.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;
export const planFactPurgeIds: Member<'planFactPurgeIds'> = (brain, sourceId, visibility, factHash, subject) =>
  storeCall({ member: 'planFactPurgeIds' }, () => brain.planFactPurgeIds({ sourceId, visibility, factHash, subject }));

export const lockPurgeSource: Member<'lockPurgeSource'> = async (brain, sourceId) => {
  const row: { incarnation: string; archived: boolean } | null = await storeCall({ member: 'lockPurgeSource' }, () => brain.readSourceWriteRow(sourceId));
  return row ? { incarnation: row.incarnation, archived: row.archived } : null;
};

function purgeIds(member: string, ids: readonly number[]): number[] {
  for (const id of ids) if (!Number.isSafeInteger(id)) refuseMember(member, 'an id that is not an integer');
  return [...ids];
}

export const listSimilarActiveFacts: Member<'listSimilarActiveFacts'> = async (brain, opts) => {
  // A caller with a reader identity and a private-readable grant is served (`callerReaders`).
  const excludePrivate = await storePrivacyPolicy(brain, 'listSimilarActiveFacts', opts.excludePrivate, () => privateProvenanceFilterUnderPolicy('facts'),
    { callerReaders: true });
  return storeCall({ member: 'listSimilarActiveFacts' }, () => brain.listSimilarActiveFacts({
    sourceId: opts.sourceId, factId: opts.factId, remote: opts.remote, minCosine: opts.minCosine, limit: opts.limit, excludePrivate }));
};

export const deletePurgedTakes: Member<'deletePurgedTakes'> = (brain, takeIds) =>
  storeCall({ member: 'deletePurgedTakes' }, () => brain.deletePurgedTakes(purgeIds('deletePurgedTakes', takeIds)));

export const deletePurgeTrustProposals: Member<'deletePurgeTrustProposals'> = (brain, sourceId, factIds, takeIds) =>
  storeCall({ member: 'deletePurgeTrustProposals', sourceId }, () => brain.deletePurgeTrustProposals(sourceId,
    purgeIds('deletePurgeTrustProposals', factIds), purgeIds('deletePurgeTrustProposals', takeIds)));

export const deletePurgeOpenLoops: Member<'deletePurgeOpenLoops'> = (brain, sourceId, factIds) =>
  storeCall({ member: 'deletePurgeOpenLoops', sourceId }, () => brain.deletePurgeOpenLoops(sourceId, purgeIds('deletePurgeOpenLoops', factIds)));

export const deletePurgeWriteGateHolds: Member<'deletePurgeWriteGateHolds'> = (brain, sourceId, factHash) =>
  storeCall({ member: 'deletePurgeWriteGateHolds', sourceId }, () => brain.deletePurgeWriteGateHolds(sourceId, factHash));

export const deletePurgeWriteGateReceipts: Member<'deletePurgeWriteGateReceipts'> = (brain, factIds, takeIds, holdIds) =>
  storeCall({ member: 'deletePurgeWriteGateReceipts' }, () => brain.deletePurgeWriteGateReceipts([...factIds], [...takeIds], [...holdIds]));

export const deletePurgedFacts: Member<'deletePurgedFacts'> = (brain, factIds, sourceId) =>
  storeCall({ member: 'deletePurgedFacts', sourceId }, () => brain.deletePurgedFacts(purgeIds('deletePurgedFacts', factIds), sourceId));

export const deletePurgedChunks: Member<'deletePurgedChunks'> = (brain, pageIds) =>
  storeCall({ member: 'deletePurgedChunks' }, () => brain.deletePurgedChunks(purgeIds('deletePurgedChunks', pageIds)));

export const deleteProbePageFacts: Member<'deleteProbePageFacts'> = async (brain, sourceId, slugs) => {
  await storeCall({ member: 'deleteProbePageFacts', sourceId }, () => brain.deleteProbePageFacts(sourceId, [...slugs]));
};

const PAGE_DATES = ['created_at', 'updated_at', 'deleted_at', 'effective_date', 'ingested_at'] as const;

export const listPagesForPurgeRewrite: Member<'listPagesForPurgeRewrite'> = async (brain, sourceId, pageIds) => {
  const rows: Row[] = await storeCall({ member: 'listPagesForPurgeRewrite', sourceId }, () =>
    brain.listPagesForPurgeRewrite(sourceId, purgeIds('listPagesForPurgeRewrite', pageIds)));
  return rows.map(row => withDates(row, [...PAGE_DATES]));
};

export const updatePageBodyForPurge: Member<'updatePageBodyForPurge'> = async (brain, sourceId, pageId, compiled, timeline, hash) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('updatePageBodyForPurge', 'a page id that is not an integer');
  await storeCall({ member: 'updatePageBodyForPurge', sourceId }, () => brain.updatePageBodyForPurge(sourceId, pageId, compiled, timeline, hash));
};

export const recordDerivationEdges: Member<'recordDerivationEdges'> = async (brain, derived, sourceId, edges) => {
  try {
    await brain.recordDerivationInputs({
      derived: { table: derived.table, id: derived.id }, sourceId, inputs: edges.map((e) => ({ table: e.table, id: e.id })) });
  } catch (error) {
    if (storeErrorCode(error) === 'source_not_found') {
      throw Object.assign(new Error('insert or update on table "derivation_inputs" violates foreign key constraint "derivation_inputs_source_id_fkey"'),
        { code: '23503' });
    }
    throw mapStoreError(error, { member: 'recordDerivationEdges' });
  }
};

/** `listPageGitEffectsForStrip`: the source's slug Git effects that carry a commit line or trailers, in id order. */
export const listPageGitEffectsForStrip: Member<'listPageGitEffectsForStrip'> = (brain, sourceId, slug) =>
  storeCall({ member: 'listPageGitEffectsForStrip', sourceId }, () => brain.listPageGitEffectsForStrip({ sourceId, slug }));

/** The date columns of a `SELECT * FROM facts` row. */
const FACT_DATES = ['valid_from', 'valid_until', 'expired_at', 'consolidated_at', 'embedded_at', 'created_at', 'last_written_at'] as const;

/** `findActiveSingleFact`: serves the remote provenance floor for a caller that does not change it (storeFloorPolicy). */
export const findActiveSingleFact: Member<'findActiveSingleFact'> = async (brain, opts) => {
  const remoteFloor = opts.remoteFloor ? storeFloorPolicy('findActiveSingleFact') : undefined;
  const row: Row | null = await storeCall({ member: 'findActiveSingleFact' }, () => brain.findActiveSingleFact({
    sourceId: opts.sourceId, entitySlug: opts.entitySlug, visibility: opts.visibility, fact: opts.fact,
    attributedTo: opts.attributedTo, pageSlug: opts.pageSlug, remoteFloor, newest: opts.newest === true }));
  return row === null ? null : withDates(row, FACT_DATES) as never;
};

/**
 * `findActiveUnlinkedFactCopy`: the store's single-fact match with no entity and no speaker slot, newest first. The
 * remote provenance floor applies only with `excludePrivate` and no `pageSlug`, as the SQL renders it (storeFloorPolicy).
 */
export const findActiveUnlinkedFactCopy: Member<'findActiveUnlinkedFactCopy'> = async (brain, opts) => {
  const remoteFloor = opts.excludePrivate && !opts.pageSlug ? storeFloorPolicy('findActiveUnlinkedFactCopy') : undefined;
  const row: Row | null = await storeCall({ member: 'findActiveUnlinkedFactCopy' }, () => brain.findActiveSingleFact({
    sourceId: opts.sourceId, entitySlug: null, visibility: opts.visibility, fact: opts.fact,
    attributedTo: null, pageSlug: opts.pageSlug, remoteFloor, newest: true }));
  return row === null ? null : { id: Number(row.id) };
};
