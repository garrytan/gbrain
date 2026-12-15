/**
 * C1 carry parity: graph walks (traverseGraph, traversePathsDetailed and the traverse_graph operation) under the
 * temporal edge policy and a remote caller's page policy, on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a walk keeps an edge only while its relationship matches the temporal policy (engine-sql/links.ts
 *    temporalWalkFilter: live today by default, `status: 'all'` keeps every edge, `as_of` reads another day), and a
 *    walk with `excludePrivate` neither visits nor ends on a private page (privatePagesFilterForCaller). The
 *    traverse_graph operation passes both: a local call walks traverseGraph, a remote call walks
 *    traversePathsDetailed in both directions as a caller that never sees private pages. Each arm returns the same
 *    rows in the same order with the same key order (the raw JSON text is compared).
 *  - Regression: the Rust store members took only the source options of a walk and refused `temporal` and
 *    `excludePrivate`; graph.edge_validity is on by default, so every traverse_graph call refused on a Rust brain.
 *  - Why existing coverage misses it: test/traverse-*.test.ts run on PGLite only, and the parity cases of
 *    c1-carry-link-reads.test.ts read getLinks / getBacklinks, not walks.
 *  - Fixture: an ended relationship is written as its relationship state rows (writeLinkRelationshipState, as
 *    part6-links-proof.test.ts writes a live one): a dated add_link writes its transitions through `executeRaw`.
 *  - Boundaries: a second step is filtered like the first; a walk with a page policy reads the world scope of a
 *    relationship and one without reads the `all` scope; a private seed starts no walk for such a caller. A private link
 *    origin (privateLinkOriginFilterForCaller) is not covered here.
 *  - Seam: none. Real engines and the operation handler with a CLI-shaped context.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import type { RelationshipStateRow } from '../../src/core/link-relationships.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
const SEED = 'people/wren-example';
const LIVE = 'companies/larch-example';
const ENDED = 'companies/tamsin-example';
const HIDDEN = 'people/quill-example';

const page = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: `${title} notes.`, timeline: '', frontmatter });

/** One relationship's state rows (both scopes), as the relationship refresh writes them. */
function state(from: number, to: number, ranges: string, status: 'live' | 'ended', lastEnd: string | null): RelationshipStateRow[] {
  return (['all', 'world'] as const).map(scope => ({
    from_page_id: from, to_page_id: to, link_type: 'works_at', scope, source_id: 'default', semantics: 'state',
    valid_ranges: ranges, status_now: status, first_start: ranges.slice(2, 12), last_start: ranges.slice(2, 12), last_end: lastEnd,
    undated_present: 0, undated_past: 0, disputed: false, recorded_at: '2026-01-01T00:00:00.000Z', retired_at: null,
    evidence_hash: (scope === 'all' ? 'c' : 'd').repeat(64),
  }) as RelationshipStateRow);
}

/** One relationship whose two scopes disagree: live for a caller who sees every page (`all`), ended for the world scope. */
function splitState(from: number, to: number): RelationshipStateRow[] {
  const [all] = state(from, to, '{[2024-01-01,)}', 'live', null);
  const [, world] = state(from, to, '{[2023-01-01,2024-06-01)}', 'ended', '2024-06-01');
  return [all!, world!];
}

/** The seed works at LIVE now, worked at ENDED until mid-2024, and links a private page. */
async function fixture(engine: BrainEngine): Promise<void> {
  const seed = await engine.putPage(SEED, page('Wren'));
  const live = await engine.putPage(LIVE, page('Larch'));
  const ended = await engine.putPage(ENDED, page('Tamsin'));
  await engine.putPage(HIDDEN, page('Quill', { visibility: 'private' }));
  const edge = (to: string, linkType: string): LinkBatchInput => ({ from_slug: SEED, to_slug: to, link_type: linkType, context: `Wren and ${to}`,
    link_source: 'manual', from_source_id: 'default', to_source_id: 'default' });
  expect(await engine.addLinksBatch([edge(LIVE, 'works_at'), edge(ENDED, 'works_at'), edge(HIDDEN, 'mentions')])).toBe(3);
  const rows = [...state(seed.id, live.id, '{[2024-01-01,)}', 'live', null), ...state(seed.id, ended.id, '{[2023-01-01,2024-06-01)}', 'ended', '2024-06-01')];
  expect(await engine.writeLinkRelationshipState({ upserts: rows, removals: [], changed: rows.length })).toBe(4);
}

const ctx = (engine: BrainEngine, remote: boolean) => ({
  engine, remote, config: {}, dryRun: false, sourceId: 'default',
  logger: { info() {}, warn() {}, error() {}, debug() {} }, emitResponseMeta: () => {}, emitNotice: () => {},
}) as unknown as OperationContext;

const slugs = (rows: unknown): string[] => JSON.stringify(rows).match(/"(?:slug|to_slug)":"[^"]+"/g)?.map(s => s.split(':"')[1]!.slice(0, -1)) ?? [];

parityTest('graph walks keep live edges by default, every edge with status all, and an ended one on a day it was live', {
  methods: ['putPage', 'addLinksBatch', 'writeLinkRelationshipState', 'traverseGraph', 'traversePathsDetailed'],
}, async (engine) => {
  await fixture(engine);
  const live = { status: 'live' as const, asOf: '2026-12-01' };
  const out = {
    engineLive: JSON.stringify(await engine.traverseGraph(SEED, 1, { temporal: live })),
    engineAll: JSON.stringify(await engine.traverseGraph(SEED, 1, { temporal: { status: 'all' } })),
    engineAsOf: JSON.stringify(await engine.traverseGraph(SEED, 1, { temporal: { status: 'live', asOf: '2024-03-01' } })),
    pathsLive: JSON.stringify(await engine.traversePathsDetailed(SEED, { depth: 1, temporal: live })),
    pathsWorld: JSON.stringify(await engine.traversePathsDetailed(SEED, { depth: 1, direction: 'both', excludePrivate: true, temporal: { ...live, excludePrivate: true } })),
  };
  expect(slugs(JSON.parse(out.engineLive))).not.toContain(ENDED);
  expect(slugs(JSON.parse(out.engineAll))).toContain(ENDED);
  expect(slugs(JSON.parse(out.engineAsOf))).toContain(ENDED);
  expect(slugs(JSON.parse(out.pathsLive))).toEqual(expect.arrayContaining([LIVE, HIDDEN]));
  expect(slugs(JSON.parse(out.pathsWorld))).toEqual([LIVE]);
  return out;
});

parityTest('traverse_graph answers local, local status all and remote calls the same, and a remote caller never sees a private page', {
  methods: ['putPage', 'addLinksBatch', 'writeLinkRelationshipState', 'traverseGraph', 'traversePathsDetailed'],
}, async (engine) => {
  await fixture(engine);
  const op = operationsByName.traverse_graph!;
  const out = {
    local: JSON.stringify(await op.handler(ctx(engine, false), { slug: SEED, depth: 1 })),
    localAll: JSON.stringify(await op.handler(ctx(engine, false), { slug: SEED, depth: 1, status: 'all' })),
    remote: JSON.stringify(await op.handler(ctx(engine, true), { slug: SEED, depth: 1 })),
    remoteAll: JSON.stringify(await op.handler(ctx(engine, true), { slug: SEED, depth: 1, status: 'all' })),
  };
  expect(slugs(JSON.parse(out.local))).not.toContain(ENDED);
  expect(slugs(JSON.parse(out.local))).toContain(HIDDEN);
  expect(slugs(JSON.parse(out.localAll))).toContain(ENDED);
  expect(slugs(JSON.parse(out.remote))).toEqual([LIVE]);
  expect(slugs(JSON.parse(out.remoteAll)).sort()).toEqual([ENDED, LIVE].sort());
  return out;
});

const ROWAN = 'companies/rowan-example';

parityTest('a walk filters every step, reads the scope its page policy names, and starts nowhere from a private seed', {
  methods: ['putPage', 'addLinksBatch', 'writeLinkRelationshipState', 'traverseGraph', 'traversePathsDetailed'],
}, async (engine) => {
  await fixture(engine);
  // A second step: LIVE works with ROWAN, live in the `all` scope and ended in the `world` scope.
  const live = (await engine.getPage(LIVE))!;
  const rowan = await engine.putPage(ROWAN, page('Rowan'));
  expect(await engine.addLinksBatch([{ from_slug: LIVE, to_slug: ROWAN, link_type: 'works_at', context: 'Larch and Rowan',
    link_source: 'manual', from_source_id: 'default', to_source_id: 'default' }])).toBe(1);
  const rows = splitState(live.id, rowan.id);
  expect(await engine.writeLinkRelationshipState({ upserts: rows, removals: [], changed: rows.length })).toBe(2);
  const today = { status: 'live' as const, asOf: '2026-12-01' };
  const world = { ...today, excludePrivate: true as const };
  const out = {
    depth2All: JSON.stringify(await engine.traverseGraph(SEED, 2, { temporal: today })),
    depth2World: JSON.stringify(await engine.traverseGraph(SEED, 2, { excludePrivate: true, temporal: world })),
    paths2All: JSON.stringify(await engine.traversePathsDetailed(SEED, { depth: 2, temporal: today })),
    paths2World: JSON.stringify(await engine.traversePathsDetailed(SEED, { depth: 2, direction: 'both', excludePrivate: true, temporal: world })),
    privateSeedGraph: JSON.stringify(await engine.traverseGraph(HIDDEN, 2, { excludePrivate: true, temporal: world })),
    privateSeedPaths: JSON.stringify(await engine.traversePathsDetailed(HIDDEN, { depth: 2, direction: 'both', excludePrivate: true, temporal: world })),
  };
  expect(slugs(JSON.parse(out.depth2All))).toContain(ROWAN);
  expect(slugs(JSON.parse(out.depth2World))).not.toContain(ROWAN);
  expect(slugs(JSON.parse(out.paths2All))).toContain(ROWAN);
  expect(slugs(JSON.parse(out.paths2World))).not.toContain(ROWAN);
  expect(slugs(JSON.parse(out.paths2World))).toContain(LIVE);
  expect(slugs(JSON.parse(out.privateSeedGraph))).toEqual([]);
  expect(slugs(JSON.parse(out.privateSeedPaths))).toEqual([]);
  return out;
});

test('the Rust arm compares every graph walk case and refuses none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-graph-temporal.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
