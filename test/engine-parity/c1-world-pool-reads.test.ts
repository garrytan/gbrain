/**
 * C1 recall and search: the remote world floor reads the fact pool without opening private facts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under a world-only scope (an anonymous remote caller), listPoolUnbackedKeys and readUnslottedTransitionRows
 *    (the production readers, fact-relevance.ts poolUnbackedKeys and the slot-end transition read) and the three pool
 *    members with no production caller on journal (listPoolEntityPairs, listPooledFactRows, listCallOffCueFacts) return
 *    the same world rows on every arm and never a private or other-source row.
 *  - Regression: poolArgs refused every world-only pool read except listSlotRows ('world-only policy not yet ported in
 *    this slice'), so MCP recall and search failed on Rust at the first unbacked-key read.
 *  - Fail closed: a caller whose member page or private-facts grant widens fact visibility still refuses on Rust by name
 *    ('visibility widened by member pages or grants'), while SQL serves the widened rows. The full trunk storeVisibility
 *    port is deferred (named limit).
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
  throw new Error(`world pool read must complete: ${error.message}`, { cause: error });
});

/** World and private facts on three entities (ACME has a live page), plus a world fact in another source. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<Map<number, string>> {
  await createSource(engine, backend, 'other');
  await engine.putPage(ACME, { type: 'company', title: 'Acme Example', compiled_truth: 'Acme.', timeline: '' } as never);
  const at = (day: number) => new Date(Date.UTC(2025, 0, day));
  const rows = [
    ['default', ALICE, 'world', 'Alice Example joined Widget Co as head of research.', 2],
    ['default', ALICE, 'private', 'Alice Example moved to a private role; the meeting was cancelled.', 3],
    ['default', BOB, 'private', 'Bob Example joined Fund A; the deal was called off.', 4],
    ['default', ACME, 'world', 'Acme Example moved its office; the launch was cancelled.', 5],
    ['other', ALICE, 'world', 'Alice Example started at Other Example.', 6],
  ] as const;
  const names = new Map<number, string>();
  for (const [source_id, entity_slug, visibility, fact, day] of rows) {
    const { ids } = await engine.insertFacts([{
      fact, entity_slug, visibility, source: SOURCE, valid_from: at(day), row_num: day, source_markdown_slug: 'meetings/example',
    }], { source_id });
    names.set(Number(ids[0]), `${source_id}:${fact}`);
  }
  return names;
}

const pairs = (list: ReadonlyArray<{ source_id: string; entity_slug: string }>) => list.map(p => `${p.source_id}:${p.entity_slug}`);
const facts = (list: ReadonlyArray<{ source_id: string; fact: string }>) => list.map(r => `${r.source_id}:${r.fact}`).sort();

async function views(engine: BrainEngine, ids: number[], scope: typeof WORLD) {
  const entities = [ALICE, BOB, ACME].map(entity_slug => ({ source_id: 'default', entity_slug }));
  return {
    listPoolUnbackedKeys: pairs(await strict(() => engine.listPoolUnbackedKeys(scope, [ALICE, BOB, ACME], 10))),
    listPoolEntityPairs: pairs(await strict(() => engine.listPoolEntityPairs(scope, {}))),
    listPooledFactRows: facts(await strict(() => engine.listPooledFactRows(scope, undefined, ids))),
    listCallOffCueFacts: facts(await strict(() => engine.listCallOffCueFacts(scope, entities))),
    readUnslottedTransitionRows: facts(await strict(() => engine.readUnslottedTransitionRows({ scope, entities }))),
  };
}

const WORLD_VIEW = {
  listPoolUnbackedKeys: [`default:${ALICE}`],
  listPoolEntityPairs: [`default:${ACME}`, `default:${ALICE}`],
  listPooledFactRows: ['default:Acme Example moved its office; the launch was cancelled.', 'default:Alice Example joined Widget Co as head of research.'],
  listCallOffCueFacts: ['default:Acme Example moved its office; the launch was cancelled.'],
  readUnslottedTransitionRows: ['default:Acme Example moved its office; the launch was cancelled.', 'default:Alice Example joined Widget Co as head of research.'],
};

parityTest('world pool reads serve an anonymous remote caller and keep private and other-source facts hidden', {
  methods: ['insertFacts', 'listPoolUnbackedKeys', 'listPoolEntityPairs', 'listPooledFactRows', 'listCallOffCueFacts', 'readUnslottedTransitionRows'],
}, async (engine, backend) => {
  const names = await seed(engine, backend);
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
  const seen = await withCallerAccess(record, () => views(engine, [...names.keys()], WORLD));
  // Asserted on every arm: Rust shows exactly the SQL world rows, never one more.
  expect(seen).toEqual(WORLD_VIEW);
  const local = await strict(() => engine.listPooledFactRows({ ...WORLD, worldOnly: false, excludePrivate: false }, undefined, [...names.keys()]));
  expect(local.length).toBe(4);
  if (backend === 'rust') expect(await engine.listPoolUnbackedKeys({ ...WORLD, sourceIds: [] } as never, [ALICE], 10)).toEqual([]);
  return seen;
});

for (const [name, access] of [
  ['a member page', { identity: ['member:alice-example'] }],
  ['a private-facts grant', { privateFactSources: ['default'] }],
] as const) parityTest(`world pool reads keep a named refusal on Rust for a caller widened by ${name}`, {
  methods: ['listPoolUnbackedKeys', 'listPooledFactRows', 'readUnslottedTransitionRows'],
}, async (engine, backend) => {
  const names = await seed(engine, backend);
  const ids = [...names.keys()];
  const under = <T>(read: () => Promise<T>) => withCallerAccess(access as never, read);
  const reads = {
    listPoolUnbackedKeys: () => under(() => engine.listPoolUnbackedKeys(WORLD, [ALICE, BOB, ACME], 10)),
    listPooledFactRows: () => under(() => engine.listPooledFactRows(WORLD, undefined, ids)),
    readUnslottedTransitionRows: () => under(() => engine.readUnslottedTransitionRows({ scope: WORLD, entities: [{ source_id: 'default', entity_slug: ALICE }] })),
  };
  if (backend !== 'rust') {
    await reads.listPoolUnbackedKeys();
    await reads.readUnslottedTransitionRows();
    // SQL serves the widened rows: never fewer than the world floor, and never another source's.
    const rows = facts(await reads.listPooledFactRows());
    for (const row of WORLD_VIEW.listPooledFactRows) expect(rows).toContain(row);
    expect(rows.some(r => r.startsWith('other:'))).toBe(false);
    return [];
  }
  for (const read of Object.values(reads)) {
    const refused = await read().then(() => undefined, (e: unknown) => e);
    expect(refused).toMatchObject({ code: 'engine_capability_missing', reason: 'facts' });
    expect((refused as Error).message).toContain('visibility widened by member pages or grants');
  }
  throw await reads.listPooledFactRows().then(() => new Error('Rust must refuse'), (e: unknown) => e);
});
