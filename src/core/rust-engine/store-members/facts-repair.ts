/**
 * Group 5 facts members, repair classifiers and loop retirement (src/core/engine-sql/facts-repair.ts), served from the facts store
 * (rust/crates/gbrain-store/src/facts/repair.rs). A member not exported here refuses with `engine_capability_missing`.
 *
 * Served from facts/captured.rs: listActiveSourceIds, readRepairBrainId (the persistence brain id), listFenceRewriteRows,
 * expireCapturedFacts, listExpiredFactIds, listPagelessEntityFacts, readEntityRehomeState and
 * rehomeEntityFacts. The two writers (expireCapturedFacts, rehomeEntityFacts) write through the store's fact writer, and
 * rehomeEntityFacts also applies the withdrawal guard (facts/withdrawal_guard.rs) the SQL gets from its trigger.
 * Served from facts/session_takes.rs (`gbrain repair agent-session-facts`): listAgentSessionTakeCandidates,
 * listSettledSessionFacts, reattributeSessionFacts, retireSessionTakes, listOtherAttributedFactIds and listInactiveTakeIds.
 * reattributeSessionFacts writes through the store's fact writer and retireSessionTakes through its take writer.
 * Served: listSessionFactsForClassification, listSessionFactTwins, listCapturedFactsForClassification and
 * listWorldFactsFromPrivateSources, which read only `facts` and `pages`, countLabelFacts, whose label line this member
 * reads into literal labels (label-line.ts), and countPurgedPageFacts, which reads the store's `page_purges` ledger. No
 * member writes that ledger on Rust: the page purge sweep and the restore replay write it with raw SQL in the write
 * journal's transaction and refuse, so on Rust every counted fact is ambiguous. (`insertFactPurge` and `insertHoldingPagePurges` are
 * served, but they write the `fact_purges` ledger, not `page_purges`, so they do not change that.) listUnwithdrawnFacts reads
 * the store's derived generation ledger (facts/generations.rs), which no member writes on Rust either: the fence writer publishes
 * generations with raw SQL and refuses, so on Rust it lists nothing. loopFactDrift and closedLoopWithActiveFact are
 * served from open-loops.ts. listExtractorFactsForClassification reads its receipts from
 * the write journal's committed requests (`persistence_requests` on SQL), the requests the store's journal records.
 *
 * An id list binds as `bigint[]` on PGLite, so an id that is not an integer refuses rather than guess at its cast error.
 */
import type { BrainEngine } from '../../engine.ts';
import { privacyAliasSql, privateSnapshotFilterFragment } from '../../search/private-visibility.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function wholeIds(member: string, ids: readonly number[] | null): void {
  for (const id of ids ?? []) if (!Number.isSafeInteger(id)) refuseMember(member, 'a fact id that is not an integer');
}

/** `listActiveSourceIds`: the unarchived sources by id. */
export const listActiveSourceIds: Member<'listActiveSourceIds'> = (brain) =>
  storeCall({ member: 'listActiveSourceIds' }, () => brain.listActiveSourceIds());

/**
 * `listWorldFactsFromPrivateSources`: by id. `honorAliases` is read off the rendered snapshot filter, the one process
 * setting the statement carries. A folder rule is never read: the store holds no access tables.
 */
export const listWorldFactsFromPrivateSources: Member<'listWorldFactsFromPrivateSources'> = (brain, sourceIds, ids) => {
  wholeIds('listWorldFactsFromPrivateSources', ids);
  const honorAliases = privateSnapshotFilterFragment('h').includes(privacyAliasSql('h'));
  return storeCall({ member: 'listWorldFactsFromPrivateSources' }, () => brain.listWorldFactsFromPrivateSources({ sourceIds, ids, honorAliases }));
};

export const readFactSnapshots: Member<'readFactSnapshots'> = (brain, sourceId, ids, lock) => {
  if (lock) refuseMember('readFactSnapshots', 'a row lock (FOR UPDATE)');
  wholeIds('readFactSnapshots', ids);
  return storeCall({ member: 'readFactSnapshots' }, () => brain.readFactSnapshots({ sourceId, ids }));
};

export const listDuplicateFactRows: Member<'listDuplicateFactRows'> = (brain, sourceIds, excludedSources) =>
  storeCall({ member: 'listDuplicateFactRows' }, () => brain.listDuplicateFactRows({ sourceIds, excludedSources }));
export const listPagelessEntityFacts: Member<'listPagelessEntityFacts'> = (brain, sourceIds) =>
  storeCall({ member: 'listPagelessEntityFacts' }, () => brain.listPagelessEntityFacts({ sourceIds }));
export const listClosedConsolidationTies: Member<'listClosedConsolidationTies'> = (brain, sourceIds) =>
  storeCall({ member: 'listClosedConsolidationTies' }, () => brain.listClosedConsolidationTies({ sourceIds }));
