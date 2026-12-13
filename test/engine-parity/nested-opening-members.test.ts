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
import type { EngineMethod } from './harness.ts';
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

interface Case { name: string; methods: EngineMethod[]; expected: 'refused' | 'ran'; call: (tx: BrainEngine, page: { id: number }) => Promise<unknown> }

const CASES: Case[] = [
  // Members whose body always opens a nested transaction.
  { name: 'countUncomparableFacts', methods: ['countUncomparableFacts'], expected: 'refused', call: tx => tx.countUncomparableFacts({ scope, dims: 1536, model: 'm1', declared: true } as never) },
  { name: 'supersedeTake', methods: ['supersedeTake'], expected: 'refused', call: (tx, p) => tx.supersedeTake(p.id, 1, { claim: 'successor', kind: 'take', holder: 'carol-example', weight: 0.5 } as never) },
  { name: 'insertAccessMember', methods: ['insertAccessMember'], expected: 'refused', call: tx => tx.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null } as never) },
  { name: 'tombstoneAccessMember', methods: ['tombstoneAccessMember'], expected: 'refused', call: tx => tx.tombstoneAccessMember('bob-example' as never) },
  { name: 'addAccessGroupMembers', methods: ['addAccessGroupMembers'], expected: 'refused', call: tx => tx.addAccessGroupMembers('acme-example' as never, [] as never) },
  { name: 'reservePageEmbedding', methods: ['reservePageEmbedding'], expected: 'refused', call: (tx, p) => tx.reservePageEmbedding(p.id, { approved: true, approvedCapUsd: null, configuredCapUsd: 1, signature: null, chunks: [], junk: null } as never) },
  { name: 'reserveChronicleJudgeSlot', methods: ['reserveChronicleJudgeSlot'], expected: 'refused', call: (tx, p) => tx.reserveChronicleJudgeSlot(5, { sourceId: 'default', pageId: p.id, contentHash: 'h' } as never) },
  { name: 'pauseManagedPersistence', methods: ['pauseManagedPersistence'], expected: 'refused', call: tx => tx.pauseManagedPersistence() },
  { name: 'restoreManagedPersistence', methods: ['restoreManagedPersistence'], expected: 'refused', call: tx => tx.restoreManagedPersistence({ enabled: true, mode_epoch: '0', brain_topology_changes: '0' } as never) },
  { name: 'searchVector', methods: ['searchVector'], expected: 'refused', call: tx => tx.searchVector(basisEmbedding(0)) },
  { name: 'linkEntityIdentityRow (on a live page)', methods: ['linkEntityIdentityRow'], expected: 'refused', call: tx => tx.linkEntityIdentityRow({ entityId: 'ent-example', slug: SEED, sourceId: 'default', confidence: 1, establishedBy: 'test', canonical: null } as never) },
  { name: 'flipBodyGeneration', methods: ['flipBodyGeneration'], expected: 'refused', call: (tx, p) => tx.flipBodyGeneration({ pageId: p.id, expectedGeneration: 0, newGeneration: 1 } as never) },
  { name: 'setPageAliases (already refused)', methods: ['setPageAliases'], expected: 'refused', call: tx => tx.setPageAliases(SEED, 'default', [] as never) },
  // Members that open one only for some arguments: the refused arm, and the arm that reaches none.
  { name: 'insertFact with supersedeId', methods: ['insertFact'], expected: 'refused', call: tx => tx.insertFact({ source: 'mcp:remember', fact: 'successor' } as never, { source_id: 'default', supersedeId: 999999 } as never) },
  { name: 'insertFacts with a row', methods: ['insertFacts'], expected: 'refused', call: tx => tx.insertFacts([{ source: 'fence', fact: 'row fact', row_num: 1, source_markdown_slug: SEED, entity_slug: null, kind: 'fact', visibility: 'world' }] as never, { source_id: 'default' } as never) },
  { name: 'insertFacts with no rows', methods: ['insertFacts'], expected: 'ran', call: tx => tx.insertFacts([], { source_id: 'default' } as never) },
  { name: 'purgeDeletedPages (not a dry run)', methods: ['purgeDeletedPages'], expected: 'refused', call: tx => tx.purgeDeletedPages(24) },
  { name: 'purgeDeletedPages (dry run)', methods: ['purgeDeletedPages'], expected: 'ran', call: tx => tx.purgeDeletedPages(24, { dryRun: true } as never) },
  { name: 'stageSegmentChunks with a chunk', methods: ['stageSegmentChunks'], expected: 'refused', call: (tx, p) => tx.stageSegmentChunks(p.id, 1, [{ occurrenceId: 1, chunk_index: 0, chunk_text: 'a chunk', chunk_source: 'compiled_truth' }] as never) },
  { name: 'stageSegmentChunks with no chunks', methods: ['stageSegmentChunks'], expected: 'ran', call: (tx, p) => tx.stageSegmentChunks(p.id, 1, []) },
  { name: 'listFactsForRelevance keyword arm', methods: ['listFactsForRelevance'], expected: 'refused', call: tx => tx.listFactsForRelevance({ arm: 'keyword', scope, vector: null, terms: 'alpha', limit: 5 } as never) },
  { name: 'listFactsForRelevance entity arm', methods: ['listFactsForRelevance'], expected: 'ran', call: tx => tx.listFactsForRelevance({ arm: 'entity', scope, vector: null, entity: { sourceId: 'default', slug: 'people/alice-example' }, limit: 5 } as never) },
  { name: 'listNearestFacts with an iterative scan', methods: ['listNearestFacts'], expected: 'refused', call: tx => tx.listNearestFacts({ scope, vector, declared: true, limit: 5, hnswIterativeScan: 'relaxed_order' } as never) },
  { name: 'listNearestFacts without one', methods: ['listNearestFacts'], expected: 'ran', call: tx => tx.listNearestFacts({ scope, vector, declared: true, limit: 5 } as never) },
  { name: 'addLinksBatch with a temporal link type', methods: ['addLinksBatch'], expected: 'refused', call: tx => tx.addLinksBatch([{ from_slug: SEED, to_slug: OTHER, link_type: 'works_at' }]) },
  { name: 'addLinksBatch with a plain link type', methods: ['addLinksBatch'], expected: 'ran', call: tx => tx.addLinksBatch([{ from_slug: SEED, to_slug: OTHER, link_type: 'mentions' }]) },
  { name: 'recordRenameAlias for a rename', methods: ['recordRenameAlias'], expected: 'refused', call: tx => tx.recordRenameAlias('default', 'notes/old-name', 'notes/new-name' as never) },
  { name: 'recordRenameAlias to the same slug', methods: ['recordRenameAlias'], expected: 'ran', call: tx => tx.recordRenameAlias('default', 'notes/same-name', 'notes/same-name' as never) },
  // Empty input: SQL answers it before it opens anything.
  { name: 'removeLinksByPagesAndSource (one statement)', methods: ['removeLinksByPagesAndSource'], expected: 'ran', call: tx => tx.removeLinksByPagesAndSource([{ slug: SEED, source_id: 'default' }], { linkSource: 'markdown' }) },
  { name: 'deletePages of no slugs', methods: ['deletePages'], expected: 'ran', call: tx => tx.deletePages([], { sourceId: 'default' }) },
  { name: 'replaceDerivedLinksBatch of no origins', methods: ['replaceDerivedLinksBatch'], expected: 'ran', call: tx => tx.replaceDerivedLinksBatch([]) },
];

describe('engine parity: which members a nested callback refuses through the enclosing handle', () => {
  for (const c of CASES) {
    parityTest(`${c.name}: ${c.expected === 'refused' ? 'refused' : 'answered'} through the enclosing handle from inside a nested callback`, {
      methods: ['transaction', 'putPage', 'getPage', ...c.methods],
    }, async (engine) => {
      await engine.putPage(SEED, note('Seed'));
      await engine.putPage(OTHER, note('Other'));
      const page = (await engine.getPage(SEED))!;
      let seen = 'not run' as 'refused' | 'ran' | 'not run';
      await engine.transaction(async (tx) => {
        await tx.transaction(async () => { seen = await reach(() => c.call(tx, { id: page.id })); });
      });
      expect(seen).toBe(c.expected);
      return { seen };
    });
  }
});
