/**
 * BrainEngine parity — every member that opens a nested transaction is refused through the enclosing handle from inside a
 * nested callback, and only those (round 24, B3).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a member whose body opens a transaction of its own (a savepoint or a page lock), called through an enclosing
 *    transaction's handle from inside a nested callback, is refused (`NestedTransactionUnsafeError`) and writes nothing. A call
 *    of the same member that never reaches that transaction (an empty batch, a dry run, a read arm that opens none) is not.
 *  - Regression: the Rust engine kept a list of member NAMES for the refusal. The list covered the members round 23 found
 *    (putPage, addTag, ...) and missed fifteen more that SQL refuses, and it refused two (deletePages([]) and
 *    replaceDerivedLinksBatch([])) that SQL answers.
 *  - Why existing coverage misses it: nested-transaction-handles.test.ts pins the eleven members round 23 listed, each with
 *    the argument that reaches the nested transaction. It has no case for the rest, and none for the same member's argument
 *    that does not reach it.
 *  - Seam: typed members only (no executeRaw: D18). One case per member so a failure names it.
 *  - Not asserted: `insertFact` without `supersedeId` and `searchKeyword`. SQL itself disagrees on them (Postgres opens a
 *    nested transaction, PGLite does not); see the round 24 matrix.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { basisEmbedding, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
const SEED = 'notes/nested-opening-seed';
const OTHER = 'notes/nested-opening-other';
const lit = (v: Float32Array) => `[${Array.from(v).join(',')}]`;
const vector = { literal: lit(basisEmbedding(0)), type: 'halfvec' as const, model: 'm1', dims: 1536 };
const scope = { sourceId: 'default', worldOnly: false, excludePrivate: false } as never;

/** 'refused' when the call was stopped by the nested-transaction refusal; 'ran' when it got past it (whatever it then did). */
async function reach(run: () => Promise<unknown>): Promise<'refused' | 'ran'> {
  try { await run(); return 'ran'; } catch (error) { return error instanceof Error && error.name === 'NestedTransactionUnsafeError' ? 'refused' : 'ran'; }
}

interface Case { expected: 'refused' | 'ran'; call: (tx: BrainEngine, page: { id: number }) => Promise<unknown> }

const CASES: Record<string, Case> = {
  // Members whose body always opens a nested transaction.
  'countUncomparableFacts': { expected: 'refused', call: tx => tx.countUncomparableFacts({ scope, dims: 1536, model: 'm1', declared: true } as never) },
  'supersedeTake': { expected: 'refused', call: (tx, p) => tx.supersedeTake(p.id, 1, { claim: 'successor', kind: 'take', holder: 'carol-example', weight: 0.5 } as never) },
  'insertAccessMember': { expected: 'refused', call: tx => tx.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null } as never) },
  'tombstoneAccessMember': { expected: 'refused', call: tx => tx.tombstoneAccessMember('bob-example' as never) },
  'addAccessGroupMembers': { expected: 'refused', call: tx => tx.addAccessGroupMembers('acme-example' as never, [] as never) },
  'reservePageEmbedding': { expected: 'refused', call: (tx, p) => tx.reservePageEmbedding(p.id, { approved: true, approvedCapUsd: null, configuredCapUsd: 1, signature: null, chunks: [], junk: null } as never) },
  'reserveChronicleJudgeSlot': { expected: 'refused', call: (tx, p) => tx.reserveChronicleJudgeSlot(5, { sourceId: 'default', pageId: p.id, contentHash: 'h' } as never) },
  'pauseManagedPersistence': { expected: 'refused', call: tx => tx.pauseManagedPersistence() },
  'restoreManagedPersistence': { expected: 'refused', call: tx => tx.restoreManagedPersistence({ enabled: true, mode_epoch: '0', brain_topology_changes: '0' } as never) },
  'searchVector': { expected: 'refused', call: tx => tx.searchVector(basisEmbedding(0)) },
  'linkEntityIdentityRow (on a live page)': { expected: 'refused', call: tx => tx.linkEntityIdentityRow({ entityId: 'ent-example', slug: SEED, sourceId: 'default', confidence: 1, establishedBy: 'test', canonical: null } as never) },
  'flipBodyGeneration': { expected: 'refused', call: (tx, p) => tx.flipBodyGeneration({ pageId: p.id, expectedGeneration: 0, newGeneration: 1 } as never) },
  'setPageAliases (already refused)': { expected: 'refused', call: tx => tx.setPageAliases(SEED, 'default', [] as never) },
  // Members that open one only for some arguments: the refused arm, and the arm that reaches none.
  'insertFact with supersedeId': { expected: 'refused', call: tx => tx.insertFact({ source: 'mcp:remember', fact: 'successor' } as never, { source_id: 'default', supersedeId: 999999 } as never) },
  'insertFacts with a row': { expected: 'refused', call: tx => tx.insertFacts([{ source: 'fence', fact: 'row fact', row_num: 1, source_markdown_slug: SEED, entity_slug: null, kind: 'fact', visibility: 'world' }] as never, { source_id: 'default' } as never) },
  'insertFacts with no rows': { expected: 'ran', call: tx => tx.insertFacts([], { source_id: 'default' } as never) },
  'purgeDeletedPages (not a dry run)': { expected: 'refused', call: tx => tx.purgeDeletedPages(24) },
  'purgeDeletedPages (dry run)': { expected: 'ran', call: tx => tx.purgeDeletedPages(24, { dryRun: true } as never) },
  'stageSegmentChunks with a chunk': { expected: 'refused', call: (tx, p) => tx.stageSegmentChunks(p.id, 1, [{ occurrenceId: 1, chunk_index: 0, chunk_text: 'a chunk', chunk_source: 'compiled_truth' }] as never) },
  'stageSegmentChunks with no chunks': { expected: 'ran', call: (tx, p) => tx.stageSegmentChunks(p.id, 1, []) },
  'listFactsForRelevance keyword arm': { expected: 'refused', call: tx => tx.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'alpha', limit: 5 } as never) },
  'listFactsForRelevance entity arm': { expected: 'ran', call: tx => tx.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity: { sourceId: 'default', slug: 'people/alice-example' }, limit: 5 } as never) },
  'listNearestFacts with an iterative scan': { expected: 'refused', call: tx => tx.listNearestFacts({ scope, vector, declared: true, limit: 5, hnswIterativeScan: 'relaxed_order' } as never) },
  'listNearestFacts without one': { expected: 'ran', call: tx => tx.listNearestFacts({ scope, vector, declared: true, limit: 5 } as never) },
  'addLinksBatch with a temporal link type': { expected: 'refused', call: tx => tx.addLinksBatch([{ from_slug: SEED, to_slug: OTHER, link_type: 'works_at' }]) },
  'addLinksBatch with a plain link type': { expected: 'ran', call: tx => tx.addLinksBatch([{ from_slug: SEED, to_slug: OTHER, link_type: 'mentions' }]) },
  'recordRenameAlias for a rename': { expected: 'refused', call: tx => tx.recordRenameAlias('default', 'notes/old-name', 'notes/new-name' as never) },
  'recordRenameAlias to the same slug': { expected: 'ran', call: tx => tx.recordRenameAlias('default', 'notes/same-name', 'notes/same-name' as never) },
  // Empty input: SQL answers it before it opens anything.
  'removeLinksByPagesAndSource (one statement)': { expected: 'ran', call: tx => tx.removeLinksByPagesAndSource([{ slug: SEED, source_id: 'default' }], { linkSource: 'markdown' }) },
  'deletePages of no slugs': { expected: 'ran', call: tx => tx.deletePages([], { sourceId: 'default' }) },
  'replaceDerivedLinksBatch of no origins': { expected: 'ran', call: tx => tx.replaceDerivedLinksBatch([]) },
};

/** One case's body: seed two pages, then call the member through the enclosing handle from inside a nested callback. */
function nestedCase(name: string): (engine: BrainEngine) => Promise<{ seen: string }> {
  const c = CASES[name];
  if (!c) throw new Error(`no nested-opening case named ${name}`);
  used.add(name);
  return async (engine) => {
    await engine.putPage(SEED, note('Seed'));
    await engine.putPage(OTHER, note('Other'));
    const page = (await engine.getPage(SEED))!;
    let seen = 'not run' as 'refused' | 'ran' | 'not run';
    await engine.transaction(async (tx) => {
      await tx.transaction(async () => { seen = await reach(() => c.call(tx, { id: page.id })); });
    });
    expect(seen).toBe(c.expected);
    return { seen };
  };
}
const used = new Set<string>();

// One parityTest per case, each with its literal methods list (coverage.ts reads them from the source).
describe('engine parity: which members a nested callback refuses through the enclosing handle', () => {
  parityTest('countUncomparableFacts: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'countUncomparableFacts'],
  }, nestedCase('countUncomparableFacts'));
  parityTest('supersedeTake: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'supersedeTake'],
  }, nestedCase('supersedeTake'));
  parityTest('insertAccessMember: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'insertAccessMember'],
  }, nestedCase('insertAccessMember'));
  parityTest('tombstoneAccessMember: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'tombstoneAccessMember'],
  }, nestedCase('tombstoneAccessMember'));
  parityTest('addAccessGroupMembers: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'addAccessGroupMembers'],
  }, nestedCase('addAccessGroupMembers'));
  parityTest('reservePageEmbedding: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'reservePageEmbedding'],
  }, nestedCase('reservePageEmbedding'));
  parityTest('reserveChronicleJudgeSlot: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'reserveChronicleJudgeSlot'],
  }, nestedCase('reserveChronicleJudgeSlot'));
  parityTest('pauseManagedPersistence: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'pauseManagedPersistence'],
  }, nestedCase('pauseManagedPersistence'));
  parityTest('restoreManagedPersistence: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'restoreManagedPersistence'],
  }, nestedCase('restoreManagedPersistence'));
  parityTest('searchVector: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'searchVector'],
  }, nestedCase('searchVector'));
  parityTest('linkEntityIdentityRow (on a live page): refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'linkEntityIdentityRow'],
  }, nestedCase('linkEntityIdentityRow (on a live page)'));
  parityTest('flipBodyGeneration: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'flipBodyGeneration'],
  }, nestedCase('flipBodyGeneration'));
  parityTest('setPageAliases (already refused): refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'setPageAliases'],
  }, nestedCase('setPageAliases (already refused)'));
  parityTest('insertFact with supersedeId: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'insertFact'],
  }, nestedCase('insertFact with supersedeId'));
  parityTest('insertFacts with a row: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'insertFacts'],
  }, nestedCase('insertFacts with a row'));
  parityTest('insertFacts with no rows: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'insertFacts'],
  }, nestedCase('insertFacts with no rows'));
  parityTest('purgeDeletedPages (not a dry run): refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'purgeDeletedPages'],
  }, nestedCase('purgeDeletedPages (not a dry run)'));
  parityTest('purgeDeletedPages (dry run): answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'purgeDeletedPages'],
  }, nestedCase('purgeDeletedPages (dry run)'));
  parityTest('stageSegmentChunks with a chunk: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'stageSegmentChunks'],
  }, nestedCase('stageSegmentChunks with a chunk'));
  parityTest('stageSegmentChunks with no chunks: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'stageSegmentChunks'],
  }, nestedCase('stageSegmentChunks with no chunks'));
  parityTest('listFactsForRelevance keyword arm: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'listFactsForRelevance'],
  }, nestedCase('listFactsForRelevance keyword arm'));
  parityTest('listFactsForRelevance entity arm: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'listFactsForRelevance'],
  }, nestedCase('listFactsForRelevance entity arm'));
  parityTest('listNearestFacts with an iterative scan: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'listNearestFacts'],
  }, nestedCase('listNearestFacts with an iterative scan'));
  parityTest('listNearestFacts without one: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'listNearestFacts'],
  }, nestedCase('listNearestFacts without one'));
  parityTest('addLinksBatch with a temporal link type: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'addLinksBatch'],
  }, nestedCase('addLinksBatch with a temporal link type'));
  parityTest('addLinksBatch with a plain link type: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'addLinksBatch'],
  }, nestedCase('addLinksBatch with a plain link type'));
  parityTest('recordRenameAlias for a rename: refused through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'recordRenameAlias'],
  }, nestedCase('recordRenameAlias for a rename'));
  parityTest('recordRenameAlias to the same slug: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'recordRenameAlias'],
  }, nestedCase('recordRenameAlias to the same slug'));
  parityTest('removeLinksByPagesAndSource (one statement): answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'removeLinksByPagesAndSource'],
  }, nestedCase('removeLinksByPagesAndSource (one statement)'));
  parityTest('deletePages of no slugs: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'deletePages'],
  }, nestedCase('deletePages of no slugs'));
  parityTest('replaceDerivedLinksBatch of no origins: answered through the enclosing handle from inside a nested callback', {
    methods: ['transaction', 'putPage', 'getPage', 'replaceDerivedLinksBatch'],
  }, nestedCase('replaceDerivedLinksBatch of no origins'));
  const missing = Object.keys(CASES).filter((name) => !used.has(name));
  if (missing.length > 0) throw new Error(`nested-opening cases with no parityTest: ${missing.join(', ')}`);
});
