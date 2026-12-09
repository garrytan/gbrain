/** Contract: exact scan batches preserve empty phrase handling and source-scoped page gaps when text has no chunks. */
import { expect } from 'bun:test';
import type { ExactScanOpts } from '../../src/core/search/exact-scan.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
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
