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

/** `listPagelessEntityFacts`: per page-less entity of the sources, its database-only fact ids and its fenced count. */
export const listPagelessEntityFacts: Member<'listPagelessEntityFacts'> = (brain, sourceIds) =>
  storeCall({ member: 'listPagelessEntityFacts' }, () => brain.listPagelessEntityFacts({ sourceIds }));

/**
 * `listWorldFactsFromPrivateSources`: by id. `honorAliases` is read off the rendered snapshot filter, the one process
 * setting the statement carries. A folder rule is never read: the store holds no access tables.
 */
export const listWorldFactsFromPrivateSources: Member<'listWorldFactsFromPrivateSources'> = (brain, sourceIds, ids) => {
  wholeIds('listWorldFactsFromPrivateSources', ids);
  const honorAliases = privateSnapshotFilterFragment('h').includes(privacyAliasSql('h'));
  return storeCall({ member: 'listWorldFactsFromPrivateSources' }, () => brain.listWorldFactsFromPrivateSources({ sourceIds, ids, honorAliases }));
};

/**
 * `countPurgedPageFacts`: the store lists, for up to `LIMIT cap + 1` gone-page facts, whether a purge record is the
 * evidence; this member keeps the first `cap` and counts them, as the SQL does. A cap that is not an integer, or one whose
 * `LIMIT` would be negative, refuses.
 */
export const countPurgedPageFacts: Member<'countPurgedPageFacts'> = (brain, sourceIds, cap) => {
  const m = 'countPurgedPageFacts';
  if (!Number.isSafeInteger(cap) || cap + 1 < 0) refuseMember(m, 'a cap that is not an integer of -1 or more');
  return storeCall({ member: m }, async () => {
    const rows = (await brain.countPurgedPageFacts({ sourceIds, limit: cap + 1 })) as boolean[];
    const kept = rows.slice(0, Math.max(cap, 0));
    const evidenced = kept.filter(Boolean).length;
    return { evidenced, ambiguous: kept.length - evidenced, capped: rows.length > cap };
  });
};

/**
 * The previews of `gbrain repair consolidate-ties`, `facts-rehome`, `ontology-facts` and `duplicate-facts`: the store reads its
 * facts (and pages and withdrawals) and answers the rows of the SQL in its order. Text columns order by byte, as the lowercase
 * ids, slugs and hex fingerprints they hold do under a database collation.
 */
export const listClosedConsolidationTies: Member<'listClosedConsolidationTies'> = (brain, sourceIds) =>
  storeCall({ member: 'listClosedConsolidationTies' }, () => brain.listClosedConsolidationTies({ sourceIds }));

export const listDuplicateFactRows: Member<'listDuplicateFactRows'> = (brain, sourceIds, excludedSources) =>
  storeCall({ member: 'listDuplicateFactRows' }, () => brain.listDuplicateFactRows({ sourceIds, excludedSources }));

/** `listPurgedPageFactCandidates`: the store answers the rows of the SQL in its order; `purged` reads its `page_purges` ledger, which no member writes on Rust. */
export const listPurgedPageFactCandidates: Member<'listPurgedPageFactCandidates'> = (brain, sourceIds, ids) => {
  wholeIds('listPurgedPageFactCandidates', ids);
  return storeCall({ member: 'listPurgedPageFactCandidates' }, () => brain.listPurgedPageFactCandidates({ sourceIds, ids }));
};

export const readFactSnapshots: Member<'readFactSnapshots'> = (brain, sourceId, ids, lock) => {
  if (lock) refuseMember('readFactSnapshots', 'a row lock (FOR UPDATE)');
  wholeIds('readFactSnapshots', ids);
  return storeCall({ member: 'readFactSnapshots' }, () => brain.readFactSnapshots({ sourceId, ids }));
};
