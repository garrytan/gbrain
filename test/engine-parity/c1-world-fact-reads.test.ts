/**
 * C1 recall and search: the remote world floor reads relevance facts, uncomparable counts and an entity's newest facts
 * without opening private facts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under a world-only scope (an anonymous remote caller), listFactsForRelevance (the keyword and entity arms,
 *    called at fact-relevance.ts:316 and :348), countUncomparableFacts and readEntityNewestFacts return the same world
 *    rows on every arm and never a private or other-source row. On journal the engine members countUncomparableFacts
 *    and readEntityNewestFacts have no production caller yet: fact-relevance.ts:379 and question-recall.ts:254 count
 *    uncomparable facts with their own raw SQL, and search/entity-facts.ts is not on this branch.
 *  - Contract: an explicit empty source list names no source, so listFactsForRelevance reads no rows on every arm
 *    (engine-sql/facts-trust.ts poolWhere renders FALSE), for a local scope and for a world-only one.
 *    A pin, not a regression: Rust already answered no rows before step B (the member's early return, and the store
 *    reads nothing for an empty list). It fails if the member falls back to the default source for an empty list.
 *  - Regression: listFactsForRelevance and countUncomparableFacts refused every world-only scope, and
 *    readEntityNewestFacts refused every remote caller, so MCP recall failed on Rust at the first relevance read.
 *  - Fail closed: a caller whose private-facts grant widens fact visibility still refuses on Rust by name (the pool reads:
 *    'visibility widened by member pages or grants'; readEntityNewestFacts: 'visibility widened by a private-facts
 *    grant', as trunk), while SQL serves the widened rows. The full trunk storeVisibility port is deferred (named limit).
 *  - Seam: the widened callers are built at engine level through withCallerAccess, because `gbrain access member add`
 *    stops on Rust at access/members.ts:124 getMember (raw SQL; `access member` is not a C1 verb, a named owner
 *    multi-user gap). `gbrain remember` stops on Rust before these reads (facts/withdrawal.ts:222, carry), and MCP
 *    recall and search stop later at readPageTrustRows (carry): the end-to-end proof comes in the merged-tree run after
 *    carry lands those reads. A parity case counts a refusal as a pass, so the served reads go through `strict`.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { parityArms, createSource, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const ACME = 'companies/acme-example';
const WORLD = { sourceId: 'default', worldOnly: true, excludePrivate: true };
const SOURCE = 'cli:extract-conversation-facts:test';

const strict = async <T>(read: () => Promise<T>): Promise<T> => read().catch(error => {
  throw new Error(`world fact read must complete: ${error.message}`, { cause: error });
});

/** World and private facts on three entities, plus a world fact in another source. No fact carries an embedding. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'other');
  const at = (day: number) => new Date(Date.UTC(2025, 0, day));
  const rows = [
    ['default', ALICE, 'world', 'Alice Example joined Widget Co as head of research.', 2],
    ['default', ALICE, 'private', 'Alice Example moved to a private role; the meeting was cancelled.', 3],
    ['default', BOB, 'private', 'Bob Example joined Fund A; the deal was called off.', 4],
    ['default', ACME, 'world', 'Acme Example moved its office; the launch was cancelled.', 5],
    ['other', ALICE, 'world', 'Alice Example started at Other Example.', 6],
  ] as const;
  for (const [source_id, entity_slug, visibility, fact, day] of rows) {
    await engine.insertFacts([{
      fact, entity_slug, visibility, source: SOURCE, valid_from: at(day), row_num: day, source_markdown_slug: 'meetings/example',
    }], { source_id });
  }
}

const facts = (list: ReadonlyArray<{ fact: string }>) => list.map(r => r.fact).sort();
const relevance = (engine: BrainEngine, arm: 'keyword' | 'entity') => engine.listFactsForRelevance({
  arm, scope: WORLD, vector: null, limit: 10,
  ...(arm === 'keyword' ? { terms: 'cancelled' } : { entity: { sourceId: 'default', slug: ALICE } }),
});
const uncomparable = (engine: BrainEngine) => engine.countUncomparableFacts({ scope: WORLD, dims: 3, model: 'fixture-model', declared: true });
const newest = (engine: BrainEngine) => engine.readEntityNewestFacts({ sourceId: 'default', slugs: [ALICE, BOB, ACME], remote: true, worldOnly: true });

const WORLD_VIEW = {
  keyword: ['Acme Example moved its office; the launch was cancelled.'],
  entity: ['Alice Example joined Widget Co as head of research.'],
  uncomparable: [{ source_id: 'default', n: 2 }],
  newest: ['Acme Example moved its office; the launch was cancelled.', 'Alice Example joined Widget Co as head of research.'],
};

parityTest('world fact reads serve an anonymous remote caller and keep private and other-source facts hidden', {
  methods: ['insertFacts', 'listFactsForRelevance', 'countUncomparableFacts', 'readEntityNewestFacts'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const seen = await withCallerAccess(record, async () => ({
    keyword: facts(await strict(() => relevance(engine, 'keyword'))),
    entity: facts(await strict(() => relevance(engine, 'entity'))),
    uncomparable: await strict(() => uncomparable(engine)),
    newest: facts(await strict(() => newest(engine))),
  }));
  // Asserted on every arm: Rust shows exactly the SQL world rows, never one more.
  expect(seen).toEqual(WORLD_VIEW);
  const local = await strict(() => engine.readEntityNewestFacts({ sourceId: 'default', slugs: [ALICE, BOB, ACME], remote: false, worldOnly: false }));
  expect(local.length).toBe(4);
  if (backend === 'rust') {
    expect(await engine.countUncomparableFacts({ scope: { ...WORLD, sourceIds: [] }, dims: 3, model: 'fixture-model', declared: true })).toEqual([]);
  }
  return seen;
});

parityTest('an empty source list reads no relevance facts on every arm', {
  methods: ['insertFacts', 'listFactsForRelevance'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const LOCAL = { sourceId: 'default', worldOnly: false, excludePrivate: false };
  const none = (scope: typeof WORLD) => ({
    keyword: () => engine.listFactsForRelevance({ arm: 'keyword', scope: { ...scope, sourceIds: [] }, vector: null, limit: 10, terms: 'cancelled' }),
    entity: () => engine.listFactsForRelevance({ arm: 'entity', scope: { ...scope, sourceIds: [] }, vector: null, limit: 10, entity: { sourceId: 'default', slug: ALICE } }),
  });
  const local = none(LOCAL);
  const world = none(WORLD);
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const seen = {
    local: { keyword: facts(await strict(local.keyword)), entity: facts(await strict(local.entity)) },
    world: await withCallerAccess(record, async () => ({ keyword: facts(await strict(world.keyword)), entity: facts(await strict(world.entity)) })),
  };
  // Not vacuous: the same local scope with the default source named reads rows on every arm.
  expect(facts(await strict(() => engine.listFactsForRelevance({ arm: 'keyword', scope: LOCAL, vector: null, limit: 10, terms: 'cancelled' }))).length).toBeGreaterThan(0);
  expect(seen).toEqual({ local: { keyword: [], entity: [] }, world: { keyword: [], entity: [] } });
  return seen;
});

parityTest('world fact reads keep a named refusal on Rust for a caller widened by a private-facts grant', {
  methods: ['listFactsForRelevance', 'countUncomparableFacts', 'readEntityNewestFacts'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const under = <T>(read: () => Promise<T>) => withCallerAccess({ privateFactSources: ['default'] } as never, read);
  const reads = {
    listFactsForRelevance: () => under(() => relevance(engine, 'keyword')),
    countUncomparableFacts: () => under(() => uncomparable(engine)),
    readEntityNewestFacts: () => under(() => newest(engine)),
  };
  if (backend !== 'rust') {
    // SQL serves the widened rows: never fewer than the world floor, and never another source's.
    const keyword = facts(await reads.listFactsForRelevance());
    for (const row of WORLD_VIEW.keyword) expect(keyword).toContain(row);
    expect((await reads.countUncomparableFacts()).map(r => r.source_id)).toEqual(['default']);
    const rows = facts(await reads.readEntityNewestFacts());
    for (const row of WORLD_VIEW.newest) expect(rows).toContain(row);
    expect(rows).not.toContain('Alice Example started at Other Example.');
    return [];
  }
  const messages = {
    listFactsForRelevance: 'visibility widened by member pages or grants',
    countUncomparableFacts: 'visibility widened by member pages or grants',
    readEntityNewestFacts: 'visibility widened by a private-facts grant',
  };
  for (const [name, read] of Object.entries(reads)) {
    const refused = await read().then(() => undefined, (e: unknown) => e);
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'facts' });
    expect((refused as Error).message).toContain(messages[name as keyof typeof messages]);
  }
  throw await reads.readEntityNewestFacts().then(() => new Error('Rust must refuse'), (e: unknown) => e);
});
