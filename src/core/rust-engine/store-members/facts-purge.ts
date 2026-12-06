/**
 * Group 5 facts members, purge, withdrawal, relink and fence repair (src/core/engine-sql/facts-purge.ts), served from the facts
 * store (rust/crates/gbrain-store/src/facts/purge.rs). Each member sends the arguments of its BrainEngine member and
 * turns the ISO times the store returns into `Date`s, as PGLite returns them.
 *
 * `listFactsReconcileBacklog`, `settleFactsReconcile` and `selectFactsReconcileDrain` read and write the store's
 * `page_facts_reconcile` watermark (facts/reconcile.rs). `lockReconcileRevision` reads the page inside the caller's store
 * transaction, whose single writer is the lock, so the extract_facts commit step (lock, then 'complete' settle) runs whole.
 * `listSingleFactMetadata` is served by facts-trust-reads.ts. `readPurgeSourceLocalPath` and `lockPurgeSource` read the
 * source record, as memory-mutation-reads.ts's `readSourceLocalPath` and `readSourceWriteRow` do.
 * `recordDerivationEdges` and `listDerivedRows` (src/core/engine-sql/facts-trust.ts) write and walk one hop of the store's
 * `derivation_inputs` rows (generations/derivation_inputs.rs, keys `h 0x0A` and `h 0x0B`); the store calls the write
 * `recordDerivationInputs`. `countLegacyDerivedPages` (purge-plan.ts) reads the same rows (facts/purge_plan.rs).
 * `findActiveSingleFact` serves the remote provenance floor for a caller that does not change it (storeFloorPolicy) and
 * `listSimilarActiveFacts` serves `excludePrivate`; each refuses a caller whose policy the store does not model
 * (private-provenance.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;

export const planFactPurgeIds: Member<'planFactPurgeIds'> = (brain, sourceId, visibility, factHash, subject) =>
  storeCall({ member: 'planFactPurgeIds' }, () => brain.planFactPurgeIds({ sourceId, visibility, factHash, subject }));

/**
 * `lockPurgeSource`: the source's incarnation and archived flag from the source record. FOR UPDATE changes nothing
 * here. The purge runs in `engine.transaction`, and the store opens every explicit transaction with the writer held
 * until it ends (`Store::begin_transaction` in rust/crates/gbrain-store/src/transactions.rs: `Kv::begin_write` on
 * redb; `Kv::begin_write_exclusive` when concurrent writes are on, where the commit pipeline lands nothing else until
 * the transaction ends and a concurrent writer that read the source record reruns). So no other write reaches the
 * source record before the purge commits or rolls back.
 */
export const lockPurgeSource: Member<'lockPurgeSource'> = async (brain, sourceId) => {
  const row: { incarnation: string; archived: boolean } | null = await storeCall({ member: 'lockPurgeSource' }, () => brain.readSourceWriteRow(sourceId));
  return row ? { incarnation: row.incarnation, archived: row.archived } : null;
};

/** The ids of a `bigint[]` argument as the store reads them; an id that is not a safe integer is refused, not rounded. */
function purgeIds(member: string, ids: readonly number[]): number[] {
  for (const id of ids) if (!Number.isSafeInteger(id)) refuseMember(member, 'an id that is not an integer');
  return [...ids];
}

/*
 * The writes a purge runs in its transaction (facts/purge_writes.rs). Each answers what the SQL member answers: the
 * number of rows deleted, or the deleted hold ids as text.
 */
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

/**
 * `blankPurgeCoreEditNotices`: the store keeps no core edit notices (their only writer, the core guard in
 * persistence/core-guard.ts, goes through `executeRaw`, which this engine refuses), so it blanks none.
 */
export const blankPurgeCoreEditNotices: Member<'blankPurgeCoreEditNotices'> = async () => 0;

export const deletePurgedFacts: Member<'deletePurgedFacts'> = (brain, factIds, sourceId) =>
  storeCall({ member: 'deletePurgedFacts', sourceId }, () => brain.deletePurgedFacts(purgeIds('deletePurgedFacts', factIds), sourceId));

export const deletePurgedChunks: Member<'deletePurgedChunks'> = (brain, pageIds) =>
  storeCall({ member: 'deletePurgedChunks' }, () => brain.deletePurgedChunks(purgeIds('deletePurgedChunks', pageIds)));

/** The date columns of a page row, which come back `Date`s, as PGLite returns `SELECT p.*`. */
const PAGE_DATES = ['created_at', 'updated_at', 'deleted_at', 'effective_date', 'ingested_at'] as const;

/** `listPagesForPurgeRewrite`: each page as `getPage` gives it, with `body_storage` and its tags as `purge_tags`. */
export const listPagesForPurgeRewrite: Member<'listPagesForPurgeRewrite'> = async (brain, sourceId, pageIds) => {
  const rows: Row[] = await storeCall({ member: 'listPagesForPurgeRewrite', sourceId }, () =>
    brain.listPagesForPurgeRewrite(sourceId, purgeIds('listPagesForPurgeRewrite', pageIds)));
  return rows.map(row => withDates(row, [...PAGE_DATES]));
};

export const updatePageBodyForPurge: Member<'updatePageBodyForPurge'> = async (brain, sourceId, pageId, compiled, timeline, hash) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('updatePageBodyForPurge', 'a page id that is not an integer');
  await storeCall({ member: 'updatePageBodyForPurge', sourceId }, () => brain.updatePageBodyForPurge(sourceId, pageId, compiled, timeline, hash));
};
