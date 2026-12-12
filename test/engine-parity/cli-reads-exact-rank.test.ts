/**
 * Exact search names a sealed segmented page whose body is not chunked, and entity ranking combines the members of a
 * confirmed or automatic identity group.
 *
 * Protects: (1) `scanExactBatch` (search_exact) reports `unchunked` for a sealed, nonempty segmented page that has no
 * visible chunk, as the SQL `hasBody` does (compiled_truth, timeline, or `body_storage = 'segmented' AND body_bytes > 0`),
 * instead of the Rust engine reading the NULL segmented columns as an empty body and reporting the scan complete;
 * (2) `rankEntities` maps each endpoint of an edge through the readable `dedupe:confirm` / `dedupe:auto` identity of its
 * group to the group's canonical page before the edges are counted distinct (engine-sql/graph-rank.ts `ident`), so the
 * members of one entity are one ranked entity, not several.
 * Regression it catches: `has_body` in gbrain-store cli_reads/reads.rs reading only compiled_truth/timeline; `rank_entities`
 * there folding retirement redirects only.
 * Not covered elsewhere: cli-reads-ops.test.ts ranks with retirement redirects and no identity group, and scans inline pages.
 */
import { describe, expect } from 'bun:test';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { segmentText, publishSegmentedPage } from '../helpers/page-body-fixtures.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ExactScanOpts } from '../../src/core/search/exact-scan.ts';
import type { RankEntitiesStatementOpts } from '../../src/core/engine-sql/graph-rank.ts';

const { parityTest } = parityArms(testBackends());

function scan(extra: Partial<ExactScanOpts> = {}): ExactScanOpts {
  return { phrase: 'needle', excludeSlugPrefixes: [], excludePrivate: false, remote: false, limit: 10, deadlineMs: Date.now() + 60_000, sourceId: 'default', ...extra };
}

describe('engine parity: exact search coverage of a segmented page', () => {
  parityTest('scanExactBatch reports a sealed nonempty segmented page with no chunks as unchunked', {
    methods: ['scanExactBatch', 'sealSegmentedPage', 'createSegmentedPageShell', 'putPage'],
  }, async (engine) => {
    const { pageId } = await publishSegmentedPage(engine, 'notes/big-unchunked', [segmentText('# Intro\nfirst segment of the page\n'), segmentText('## Two\nsecond segment\n')]);
    await engine.sealSegmentedPage(pageId);
    // An empty inline page is no gap: there is nothing to chunk.
    await engine.putPage('notes/empty', { type: 'note', title: 'Empty', compiled_truth: '', timeline: '' } as never);
    const rows = await engine.scanExactBatch(scan(), 0, 100, 30_000);
    const view = (rows ?? []).map(({ page_id: _id, ...row }) => row);
    expect(view.find(row => row.slug === 'notes/big-unchunked')?.gap).toBe('unchunked');
    return view;
  });
});

describe('engine parity: entity ranking over identity groups', () => {
  const person = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'person' as const, title, compiled_truth: `${title} body`, frontmatter });
  const rank = (engine: BrainEngine, extra: Partial<RankEntitiesStatementOpts> = {}) => engine.rankEntities({
    direction: 'in', types: { types: ['person'], per_source: [] }, sourceIds: ['default', 'other'], includeMentions: true, limit: 20, foldedCap: 5, ...extra,
  }, 30_000);
  const view = (rows: Awaited<ReturnType<typeof rank>>) => rows.map(r => `${r.source_id}:${r.slug} in=${r.inbound} out=${r.outbound} n=${r.neighbors}`);

  parityTest('rankEntities counts the members of a confirmed or automatic identity group as the canonical page', {
    methods: ['rankEntities', 'linkEntityIdentityRow', 'putPage', 'addLink'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('people/alice', person('Alice'));
    await engine.putPage('people/alice-b', person('Alice B'));
    await engine.putPage('people/alice-c', person('Alice C'), { sourceId: 'other' });
    await engine.putPage('people/bob', person('Bob'));
    await engine.putPage('people/bob-b', person('Bob B'));
    await engine.putPage('people/carol', person('Carol'));
    await engine.putPage('people/carol-b', person('Carol B'));
    for (const fan of ['x', 'y', 'z']) await engine.putPage(`people/fan-${fan}`, person(`Fan ${fan}`));
    const link = (entityId: string, slug: string, sourceId: string, establishedBy: string, canonical: boolean | null) =>
      engine.linkEntityIdentityRow({ entityId, slug, sourceId, confidence: 1, establishedBy, canonical });
    // Alice: a confirmed member in the same source and an automatic one in another source.
    await link('e-alice', 'people/alice', 'default', 'dedupe:confirm', true);
    await link('e-alice', 'people/alice-b', 'default', 'dedupe:confirm', false);
    await link('e-alice', 'people/alice-c', 'other', 'dedupe:auto', false);
    // Bob: a manual membership is no dedupe decision, so the two stay two entities.
    await link('e-bob', 'people/bob', 'default', 'manual', true);
    await link('e-bob', 'people/bob-b', 'default', 'manual', false);
    // Carol: a group with no canonical member maps nothing.
    await link('e-carol', 'people/carol', 'default', 'dedupe:confirm', false);
    await link('e-carol', 'people/carol-b', 'default', 'dedupe:confirm', false);
    await engine.addLink('people/fan-x', 'people/alice', '', 'knows');
    await engine.addLink('people/fan-y', 'people/alice-b', '', 'knows');
    await engine.addLink('people/fan-z', 'people/alice-b', '', 'knows');
    await engine.addLink('people/fan-x', 'people/alice-b', '', 'works_with');
    await engine.addLink('people/fan-x', 'people/bob', '', 'knows');
    await engine.addLink('people/fan-y', 'people/bob-b', '', 'knows');
    await engine.addLink('people/fan-x', 'people/carol', '', 'knows');
    await engine.addLink('people/fan-y', 'people/carol-b', '', 'knows');
    // An edge between two members of one group is a self edge once they map to the canonical page.
    await engine.addLink('people/alice', 'people/alice-b', '', 'knows');
    await engine.addLink('people/alice-b', 'people/fan-z', '', 'knows');
    const out = {
      inbound: view(await rank(engine)),
      outbound: view(await rank(engine, { direction: 'out' })),
      both: view(await rank(engine, { direction: 'both' })),
      defaultOnly: view(await rank(engine, { sourceIds: ['default'] })),
      knowsOnly: view(await rank(engine, { linkType: 'knows' })),
    };
    // Alice and her members are one entity: 4 inbound edges (3 sources, 2 link types from fan-x), 3 neighbours.
    expect(out.inbound.filter(r => r.includes('alice'))).toEqual(['default:people/alice in=4 out=1 n=3']);
    return out;
  });
});
