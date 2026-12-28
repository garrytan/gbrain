/**
 * BrainEngine parity — `needs_rederive` page hiding across search, listing,
 * lookup, chunks, links, tags, versions, and child projections (#10924).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a live page (`deleted_at IS NULL`) marked in `needs_rederive`
 *    via `markNeedsRederive` reports `pageAwaitsRederive === true` and is
 *    hidden identically across PGLite and Postgres on `searchKeyword`,
 *    `searchKeywordChunks`, `searchTitles`, `searchVector`, `listPages`,
 *    `findPages`, `countPagesBy`, `resolveSlugs`, `getChunkPage`,
 *    `getChunkWindows`, `getLinks`, `getBacklinks`, `traverseGraph`,
 *    `getVersions`, `getTags({ liveOnly: true })`, `listTakes`, `getTimeline`,
 *    `listFactsByEntity`, and `getRawData` (which still reads the page for a
 *    copy under `includeDeleted`), while unmarked sibling pages remain visible;
 *    a directly marked take on an unmarked page adds nothing to
 *    `getSalienceScores` or `getRecentSalience`.
 *  - Regression: page/chunk/graph/projection reads omitted `rederiveHiddenSql`,
 *    returning cross-source purge-marked pages whose `deleted_at` stayed NULL.
 *  - Why existing coverage misses it: existing parity tests never marked a
 *    live page in `needs_rederive` before calling search, list, find, chunk,
 *    graph, tag, or projection reads.
 *  - Seam: none (typed BrainEngine methods only; Rust arm checks its declared
 *    refusal on held `markNeedsRederive`, while native Rust store unit tests
 *    in `rust/crates/gbrain-store/src/generations/needs_rederive.rs` exercise
 *    the same surfaces directly).
 */
import { expect } from 'bun:test';
import { parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const basisEmbedding = (index: number, dim = 1536): Float32Array => {
  const vec = new Float32Array(dim);
  vec[index] = 1;
  return vec;
};
import { parseFindPattern } from '../../src/core/page-find.ts';

const { parityTest } = parityArms(testBackends());

parityTest(
  'needs_rederive hides a live marked page and its children across search, listing, chunks, links, tags, and projections (#10924)',
  {
    methods: [
      'markNeedsRederive',
      'pageAwaitsRederive',
      'searchKeyword',
      'searchKeywordChunks',
      'searchTitles',
      'searchVector',
      'listPages',
      'findPages',
      'countPagesBy',
      'resolveSlugs',
      'getChunkPage',
      'getChunkWindows',
      'getLinks',
      'getBacklinks',
      'traverseGraph',
      'getVersions',
      'getTags',
      'listTakes',
      'getTimeline',
      'listFactsByEntity',
      'putRawData',
      'getRawData',
      'getSalienceScores',
      'getRecentSalience',
    ],
  },
  async (engine) => {
    const markedSlug = 'synthesis/amber-ledger-example';
    const visibleSlug = 'notes/amber-schedule-example';
    const anchorSlug = 'notes/amber-anchor-example';
    const vec = basisEmbedding(11);

    await seedPage(engine, {
      slug: markedSlug,
      input: {
        type: 'concept',
        title: 'Amber Ledger Synthesis',
        compiled_truth: 'amber cedar vault ledger details',
        timeline: '',
        tags: ['amber-tag'],
      },
      chunks: [chunk(0, 'amber cedar vault ledger details', { embedding: vec, token_count: 8 })],
    });
    await seedPage(engine, {
      slug: visibleSlug,
      input: {
        type: 'note',
        title: 'Amber Schedule',
        compiled_truth: 'amber cedar public schedule',
        timeline: '',
        tags: ['amber-tag'],
      },
      chunks: [chunk(0, 'amber cedar public schedule', { embedding: vec, token_count: 8 })],
    });
    await seedPage(engine, {
      slug: anchorSlug,
      input: {
        type: 'note',
        title: 'Amber Anchor',
        compiled_truth: 'anchor note for amber',
        timeline: '',
      },
      chunks: [chunk(0, 'anchor note for amber', { token_count: 6 })],
    });

    const markedPage = (await engine.getPage(markedSlug, { sourceId: 'default' }))!;
    await engine.addLink(markedSlug, anchorSlug, 'derived reference', 'references', 'manual');
    await engine.createVersion(markedSlug, { sourceId: 'default' });
    await engine.addTakesBatch([{
      page_id: markedPage.id,
      row_num: 1,
      claim: 'amber cedar vault take',
      kind: 'take',
      holder: 'world',
      weight: 0.6,
      since_date: '2023-01',
      source: 'fixture',
    }]);
    await engine.addTimelineEntry(markedSlug, {
      date: '2025-01-10',
      summary: 'amber cedar timeline entry',
      detail: 'derived detail',
      source: 'fixture',
    });
    await engine.insertFact(
      {
        fact: 'amber cedar vault fact',
        entity_slug: markedSlug,
        visibility: 'world',
        source: 'extract',
      },
      { source_id: 'default' },
    );

    await engine.putRawData(markedSlug, 'provider-example', { ledger: 'amber cedar vault payload' }, { sourceId: 'default' });
    const visiblePage = (await engine.getPage(visibleSlug, { sourceId: 'default' }))!;
    await engine.addTakesBatch([{
      page_id: visiblePage.id,
      row_num: 1,
      claim: 'amber schedule take',
      kind: 'take',
      holder: 'world',
      weight: 0.4,
      since_date: '2023-01',
      source: 'fixture',
    }]);
    const [directTake] = await engine.listTakes({ page_slug: visibleSlug, active: true });

    await engine.markNeedsRederive('pages', [String(markedPage.id)], 'default', null, 'input_purged', []);
    await engine.markNeedsRederive('takes', [String(directTake!.id)], 'default', null, 'input_purged', []);

    const awaits = await engine.pageAwaitsRederive(markedPage.id);
    expect(awaits).toBe(true);

    const kw = (await engine.searchKeyword('amber cedar', { limit: 10 })).map(r => r.slug);
    const kwChunks = (await engine.searchKeywordChunks('amber cedar', { limit: 10 })).map(r => r.slug);
    const titles = (await engine.searchTitles('Amber', { limit: 10 })).map(r => r.slug);
    const vector = (await engine.searchVector(vec, { limit: 10 })).map(r => r.slug);
    const listed = sorted((await engine.listPages({ limit: 20 })).map(p => p.slug));
    const listedDeleted = sorted((await engine.listPages({ includeDeleted: true, limit: 20 })).map(p => p.slug));
    const found = await engine.findPages({
      pattern: parseFindPattern('Amber'),
      excludeSlugPrefixes: [],
      limit: 20,
    });
    const counts = await engine.countPagesBy({ sourceId: 'default' });
    const resolved = await engine.resolveSlugs(markedSlug, { sourceId: 'default' });
    const chunkPage = await engine.getChunkPage(markedSlug, { fromIndex: 0, limit: 10, sourceId: 'default' });
    const chunkWindows = await engine.getChunkWindows(
      [{ page_id: markedPage.id, from_index: 0, to_index: 2, priority: 0 }],
      { sourceId: 'default', chunkSources: ['compiled_truth', 'timeline'], maxRows: 10 },
    );
    const links = await engine.getLinks(markedSlug, { sourceId: 'default' });
    const backlinks = await engine.getBacklinks(anchorSlug, { sourceId: 'default' });
    const graph = await engine.traverseGraph(anchorSlug, 2, { sourceId: 'default' });
    const versions = await engine.getVersions(markedSlug, { sourceId: 'default', includeBody: true });
    const liveTags = await engine.getTags(markedSlug, { sourceId: 'default', liveOnly: true });
    const takes = await engine.listTakes({ page_slug: markedSlug, active: true });
    const timeline = await engine.getTimeline(markedSlug, { sourceId: 'default' });
    const facts = await engine.listFactsByEntity('default', markedSlug, { activeOnly: false });
    const rawHidden = await engine.getRawData(markedSlug, undefined, { sourceId: 'default' });
    const rawForCopy = await engine.getRawData(markedSlug, undefined, { sourceId: 'default', includeDeleted: true });
    const salienceScore = (await engine.getSalienceScores([{ slug: visibleSlug, source_id: 'default' }])).get(`default::${visibleSlug}`);
    const recentSalience = (await engine.getRecentSalience({ days: 30, limit: 10, slugPrefix: visibleSlug }))
      .map(r => ({ slug: r.slug, take_count: r.take_count, take_avg_weight: r.take_avg_weight }));

    expect(kw).toEqual([visibleSlug]);
    expect(kwChunks).toEqual([visibleSlug]);
    expect(titles).not.toContain(markedSlug);
    expect(vector).toEqual([visibleSlug]);
    expect(listed).toEqual([anchorSlug, visibleSlug]);
    expect(listedDeleted).toEqual([anchorSlug, visibleSlug]);
    expect(found.rows.map(r => r.slug)).not.toContain(markedSlug);
    expect(counts.total.pages).toBe(2);
    expect(resolved).toEqual([]);
    expect(chunkPage.chunks).toEqual([]);
    expect(chunkPage.total_chunks).toBe(0);
    expect(chunkWindows).toEqual([]);
    expect(links).toEqual([]);
    expect(backlinks).toEqual([]);
    expect(graph.map(g => g.slug)).not.toContain(markedSlug);
    expect(versions).toEqual([]);
    expect(liveTags).toEqual([]);
    expect(takes).toEqual([]);
    expect(timeline).toEqual([]);
    expect(facts).toEqual([]);
    expect(rawHidden).toEqual([]);
    expect(rawForCopy.map(r => r.source)).toEqual(['provider-example']);
    expect(salienceScore).toBe(0);
    expect(recentSalience).toEqual([{ slug: visibleSlug, take_count: 0, take_avg_weight: 0 }]);

    return {
      awaits,
      kw,
      kwChunks,
      titles: sorted(titles),
      vector,
      listed,
      listedDeleted,
      foundSlugs: found.rows.map(r => r.slug),
      foundTotal: found.total,
      totalPages: counts.total.pages,
      resolved,
      chunkCount: chunkPage.total_chunks,
      windowCount: chunkWindows.length,
      links: links.length,
      backlinks: backlinks.length,
      graphSlugs: sorted(graph.map(g => g.slug)),
      versions: versions.length,
      liveTags,
      takes: takes.length,
      timeline: timeline.length,
      facts: facts.length,
      rawHidden: rawHidden.length,
      rawForCopy: rawForCopy.map(r => r.source),
      salienceScore,
      recentSalience,
    };
  },
);
