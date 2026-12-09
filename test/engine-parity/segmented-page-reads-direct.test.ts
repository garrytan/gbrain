/** Contract: page-ID metadata reads preserve identity and missing rows return empty projections. Populated segmented generations and vector rows are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import { createSource } from './harness.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
const {parityTest}=parityArms(testBackends());
parityTest('segment region offsets serve only live segmented chunks', { methods: ['readSegmentRegions'] }, async engine => {
 const texts = [segmentText('first region\n'), segmentText('second region\n')];
 const { pageId } = await publishSegmentedPage(engine, 'notes/segment-regions', texts, { chunkTexts: true });
 await engine.sealSegmentedPage(pageId, { timelineLead: '' });
 const chunks = await engine.getChunks('notes/segment-regions');
 const rows = await engine.readSegmentRegions(chunks.map(chunk => ({ page_id: pageId, chunk_id: Number(chunk.id) })));
 expect(rows).toEqual(chunks.map((chunk, index) => ({ chunk_id: Number(chunk.id), byte_start: index === 0 ? 0 : texts[0]!.body.byteLength })));
 expect(await engine.readSegmentRegions([{ page_id: pageId, chunk_id: 999999 }])).toEqual([]);
 return rows;
});
for (const metadata of ['zero', 'missing', 'mismatched'] as const) parityTest(`segment region offsets ignore ${metadata} hit page metadata`, { methods: ['readSegmentRegions'] }, async engine => {
 const { pageId } = await publishSegmentedPage(engine, 'notes/region-owner', [segmentText('A stored occurrence.\n')], { chunkTexts: true });
 await engine.sealSegmentedPage(pageId, { timelineLead: '' });
 const [chunk] = await engine.getChunks('notes/region-owner');
 let hitPageId = 0;
 if (metadata === 'mismatched') {
  const other = await publishSegmentedPage(engine, 'notes/other-region-owner', [segmentText('A different stored occurrence.\n')], { chunkTexts: true });
  await engine.sealSegmentedPage(other.pageId, { timelineLead: '' });
  hitPageId = other.pageId;
  expect(hitPageId).not.toBe(pageId);
 }
 const hit = { chunk_id: Number(chunk!.id), ...(metadata === 'missing' ? {} : { page_id: hitPageId }) };
 const rows = await engine.readSegmentRegions([hit]);
 expect(rows).toEqual([{ chunk_id: Number(chunk!.id), byte_start: 0 }]);
 return rows.map(row => ({ byte_start: row.byte_start }));
});
parityTest('segmented projections retain deleted timestamps and populated occurrence rows', {
 methods: ['readSegmentedRechunkPage', 'readSegmentedRewritePage', 'readSegmentedLivePage', 'hasLiveSegmentedPage',
  'countSegmentedEmbedRows', 'listSegmentedStaleRows', 'readSegmentChunkInputHashes', 'listLiveEmbedSegments', 'listSegmentChunkRows'],
}, async (engine, backend) => {
 await createSource(engine, backend, 'other');
 const texts = [segmentText('A populated segment.\n')];
 const { pageId, occurrences } = await publishSegmentedPage(engine, 'notes/populated', texts, { chunkTexts: true });
 await publishSegmentedPage(engine, 'notes/populated', texts, { sourceId: 'other', chunkTexts: true });
 await engine.sealSegmentedPage(pageId, { timelineLead: '' });
 expect((await engine.readSegmentedLivePage(pageId))?.body_storage).toBe('segmented');
 expect(await engine.hasLiveSegmentedPage('default', 'notes/populated')).toBe(true);
 expect(await engine.hasLiveSegmentedPage('missing', 'notes/populated')).toBe(false);
 expect(await engine.countSegmentedEmbedRows(pageId, 'embedding')).toEqual({ total: 1, stale: 1 });
 const stale = await engine.listSegmentedStaleRows(pageId, 'embedding', { beforeChunkIndex: null, limit: 10 });
 expect(stale).toHaveLength(1);
 expect(await engine.readSegmentChunkInputHashes(pageId, [stale[0]!.chunk_index])).toHaveLength(1);
 expect(await engine.listLiveEmbedSegments(pageId)).toHaveLength(1);
 expect(await engine.listSegmentChunkRows(pageId, occurrences[0]!)).toHaveLength(1);
 expect(await engine.listSegmentChunkRows(pageId, 999999)).toEqual([]);
 await engine.restorePageDeletedAt(pageId, '2020-01-01T00:00:00.000Z');
 const rechunk = (await engine.readSegmentedRechunkPage(pageId))!;
 const rewrite = (await engine.readSegmentedRewritePage(pageId))!;
 expect(rechunk.deleted_at).toBeInstanceOf(Date);
 expect(rewrite.deleted_at).toBeInstanceOf(Date);
 return { rechunkDeleted: new Date(rechunk.deleted_at!).toISOString(), rewriteDeleted: new Date(rewrite.deleted_at!).toISOString() };
});
for(const present of [false,true])parityTest(`segmented read cohort inspects ${present?'inline':'missing'} page`,{methods:['readSegmentedLivePage','readSegmentedRechunkPage','readSegmentedRewritePage','hasLiveSegmentedPage','countSegmentedEmbedRows','listSegmentedStaleRows','readSegmentChunkInputHashes','listLiveEmbedSegments','listSegmentChunkRows']},async engine=>{
 const p=await engine.putPage('notes/fixture',{type:'note',title:'Fixture',compiled_truth:'body'});const id=present?Number(p.id):999999;
 const live=await engine.readSegmentedLivePage(id);const rewrite=await engine.readSegmentedRewritePage(id);expect(live?.title??null).toBe(present?'Fixture':null);expect(rewrite?.slug??null).toBe(present?'notes/fixture':null);expect(await engine.readSegmentedRechunkPage(id)).toBeNull();expect(await engine.hasLiveSegmentedPage('default','notes/fixture')).toBe(false);expect(await engine.hasLiveSegmentedPage('other','notes/fixture')).toBe(false);
 expect(await engine.countSegmentedEmbedRows(999999,'embedding')).toEqual({total:0,stale:0});expect(await engine.listSegmentedStaleRows(999999,'embedding',{beforeChunkIndex:null,limit:10})).toEqual([]);expect(await engine.readSegmentChunkInputHashes(999999,[])).toEqual([]);expect(await engine.listLiveEmbedSegments(id)).toEqual([]);expect(await engine.listSegmentChunkRows(999999,1)).toEqual([]);return {title:live?.title??null,slug:rewrite?.slug??null};
});
