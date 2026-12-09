/** Contract: exact scan batches preserve empty phrase handling and source-scoped page gaps when text has no chunks. */
import { expect } from 'bun:test';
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
