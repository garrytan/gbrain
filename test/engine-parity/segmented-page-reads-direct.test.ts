/** Contract: page-ID metadata reads preserve identity and missing rows return empty projections. Populated segmented generations and vector rows are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const present of [false,true])parityTest(`segmented read cohort inspects ${present?'inline':'missing'} page`,{methods:['readSegmentedLivePage','readSegmentedRechunkPage','readSegmentedRewritePage','hasLiveSegmentedPage','countSegmentedEmbedRows','listSegmentedStaleRows','readSegmentChunkInputHashes','listLiveEmbedSegments','listSegmentChunkRows']},async engine=>{
 const p=await engine.putPage('notes/fixture',{type:'note',title:'Fixture',compiled_truth:'body'});const id=present?Number(p.id):999999;
 const live=await engine.readSegmentedLivePage(id);const rewrite=await engine.readSegmentedRewritePage(id);expect(live?.title??null).toBe(present?'Fixture':null);expect(rewrite?.slug??null).toBe(present?'notes/fixture':null);expect(await engine.readSegmentedRechunkPage(id)).toBeNull();expect(await engine.hasLiveSegmentedPage('default','notes/fixture')).toBe(false);expect(await engine.hasLiveSegmentedPage('other','notes/fixture')).toBe(false);
 expect(await engine.countSegmentedEmbedRows(999999,'embedding')).toEqual({total:0,stale:0});expect(await engine.listSegmentedStaleRows(999999,'embedding',{beforeChunkIndex:null,limit:10})).toEqual([]);expect(await engine.readSegmentChunkInputHashes(999999,[])).toEqual([]);expect(await engine.listLiveEmbedSegments(id)).toEqual([]);expect(await engine.listSegmentChunkRows(999999,1)).toEqual([]);return {title:live?.title??null,slug:rewrite?.slug??null};
});
