/** Contract: exact scan batches preserve empty phrase handling and source-scoped page gaps when text has no chunks. */
import { expect } from 'bun:test';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { ExactScanOpts } from '../../src/core/search/exact-scan.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const opts: ExactScanOpts = { phrase:'fixture phrase', excludeSlugPrefixes:[], excludePrivate:false, remote:false, limit:10, deadlineMs:Date.now()+60000 };
parityTest('exact scan returns null for a phrase with no words and no rows for an empty store', {
  methods: ['scanExactBatch'],
}, async engine => {
  expect(await engine.scanExactBatch({ ...opts, phrase:' \t\n ' },0,10,10000)).toBeNull();
  expect(await engine.scanExactBatch(opts,0,10,10000)).toEqual([]);
  return null;
});
parityTest('exact scan source and cursor filters exclude pages without silently returning them', {
  methods: ['scanExactBatch','putPage','sealChunks'],
}, async engine => {
  await seedPage(engine, { slug:'notes/scan', input:{ type:'note', title:'Fixture', compiled_truth:'fixture phrase', frontmatter:{} }, chunks:[chunk(0,'fixture phrase')] });
  const rows = await engine.scanExactBatch(opts,0,10,10000);
  expect(rows?.map(r => ({ slug:r.slug, gap:r.gap, matches:Number(r.matching_chunks) }))).toEqual([{ slug:'notes/scan', gap:null, matches:1 }]);
  expect(await engine.scanExactBatch({ ...opts, sourceId:'other' },0,10,10000)).toEqual([]);
  expect(await engine.scanExactBatch({ ...opts, slugPrefix:'absent/' },0,10,10000)).toEqual([]);
  expect(await engine.scanExactBatch(opts,2147483647,10,10000)).toEqual([]);
  return [];
});
parityTest('exact scan reports an unchunked populated segmented body as a gap', {
  methods: ['scanExactBatch', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'sealSegmentedPage'],
}, async engine => {
  const text = segmentText('A body awaiting exact-scan chunks.\n');
  const { id: pageId } = await engine.createSegmentedPageShell('notes/scan-segmented', pageMeta('Exact scan segmented'), { sourceId: 'default' });
  const [occurrenceId] = await engine.allocateBodyOccurrenceIds(1);
  const staging = stagingInput({ slug: 'notes/scan-segmented', pageId, mode: 'create' });
  await engine.openBodyStaging(staging);
  await engine.stageSegmentTexts('default', [text], { stagingId: staging.id });
  await engine.stageManifestRows([manifestRow({ pageId, occurrenceId: occurrenceId!, genFrom: 1, seq: 0, text, byteStart: 0, stagingId: staging.id })]);
  await engine.flipBodyGeneration(flipInput(pageId, 0, staging.id, [text]));
  await engine.setBodyStagingState(staging.id, 'committed');
  await engine.sealSegmentedPage(pageId);
  const rows = await engine.scanExactBatch({ ...opts, phrase: 'awaiting' }, 0, 10, 10_000);
  expect(rows?.map(row => ({ slug: row.slug, gap: row.gap, matching_chunks: row.matching_chunks, snippets: row.snippets })))
    .toEqual([{ slug: 'notes/scan-segmented', gap: 'unchunked', matching_chunks: null, snippets: null }]);
  return rows?.map(({ page_id: _pageId, ...row }) => row) ?? null;
});

parityTest('exact held-snippet reads preserve key positions and rescan chunks in page and chunk order', {
  methods: ['putPage', 'sealChunks', 'scanExactBatch', 'readExactSnippetChunks', 'listExactRescanChunks'],
}, async engine => {
  await seedPage(engine, { slug: 'notes/exact-a', input: { type: 'note', title: 'Exact A', compiled_truth: 'needle text', frontmatter: {} }, chunks: [chunk(0, 'needle one'), chunk(1, 'ordinary')] });
  await seedPage(engine, { slug: 'notes/exact-b', input: { type: 'note', title: 'Exact B', compiled_truth: 'needle text', frontmatter: {} }, chunks: [chunk(0, 'needle two')] });
  const scanned = await engine.scanExactBatch({ ...opts, phrase: 'needle' }, 0, 10, 10_000);
  const pageIds = new Map(scanned!.map(row => [row.slug, Number(row.page_id)]));
  const a = pageIds.get('notes/exact-a')!;
  const b = pageIds.get('notes/exact-b')!;
  const snippets = await engine.readExactSnippetChunks([
    { pageId: b, chunkIndex: 0, snippet: 'needle' },
    { pageId: a, chunkIndex: 0, snippet: 'one' },
    { pageId: a, chunkIndex: 1, snippet: 'needle' },
    { pageId: a, chunkIndex: 0, snippet: 'absent' },
  ], { excludePrivate: false });
  const rescanned = await engine.listExactRescanChunks([b, a, b], { excludePrivate: false });
  expect(snippets).toEqual([{ i: 1, chunk_text: 'needle two' }, { i: 2, chunk_text: 'needle one' }]);
  expect(rescanned).toEqual([
    { page_id: a, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'needle one' },
    { page_id: a, chunk_index: 1, chunk_source: 'compiled_truth', chunk_text: 'ordinary' },
    { page_id: b, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'needle two' },
  ]);
  return { snippets, rescanned: rescanned.map(({ page_id: _pageId, ...row }) => row) };
});

parityTest('exact held-snippet reads apply the caller page policy under excludePrivate', {
  methods: ['putPage', 'sealChunks', 'scanExactBatch', 'readExactSnippetChunks', 'listExactRescanChunks'],
}, async engine => {
  await seedPage(engine, { slug: 'notes/exact-private', input: { type: 'note', title: 'Private', compiled_truth: 'private needle', frontmatter: { visibility: 'private' } }, chunks: [chunk(0, 'private needle')] });
  await seedPage(engine, { slug: 'notes/exact-reader', input: { type: 'note', title: 'Reader', compiled_truth: 'reader needle', frontmatter: { readable_by: ['alice-example'] } }, chunks: [chunk(0, 'reader needle')] });
  const scanned = await engine.scanExactBatch({ ...opts, phrase: 'needle' }, 0, 10, 10_000);
  const ids = scanned!.map(row => Number(row.page_id));
  const keys = ids.map(pageId => ({ pageId, chunkIndex: 0, snippet: 'needle' }));
  const hidden = await engine.readExactSnippetChunks(keys, { excludePrivate: true });
  const hiddenRescan = await engine.listExactRescanChunks(ids, { excludePrivate: true });
  const granted = await withCallerAccess<Promise<{ snippets: Awaited<ReturnType<typeof engine.readExactSnippetChunks>>; rescanned: Awaited<ReturnType<typeof engine.listExactRescanChunks>> }>>({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true }, async () => ({
    snippets: await engine.readExactSnippetChunks(keys, { excludePrivate: true }),
    rescanned: await engine.listExactRescanChunks(ids, { excludePrivate: true }),
  }));
  expect({ hidden, hiddenRescan }).toEqual({ hidden: [], hiddenRescan: [] });
  expect(granted).toEqual({
    snippets: [{ i: 1, chunk_text: 'private needle' }, { i: 2, chunk_text: 'reader needle' }],
    rescanned: [
      { page_id: ids[0], chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'private needle' },
      { page_id: ids[1], chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'reader needle' },
    ],
  });
  return { hidden, hiddenRescan, granted: { ...granted, rescanned: granted.rescanned.map(({ page_id: _pageId, ...row }) => row) } };
});
