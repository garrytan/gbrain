/** Contract: vectorless scans select only the requested page's current chunks in the supported embedding column. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('vectorless scans return current unembedded chunk indexes for one page',{methods:['listVectorlessChunkIndexes']},async engine=>{
 const page=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.upsertChunks('notes/a',[{chunk_index:0,chunk_source:'compiled_truth',chunk_text:'body'},{chunk_index:1,chunk_source:'compiled_truth',chunk_text:'more'}]);
 const rows=await engine.listVectorlessChunkIndexes(page.id,'embedding');expect([...rows].sort((a,b)=>a-b)).toEqual([0,1]);return [...rows].sort((a,b)=>a-b);
});
parityTest('vectorless scans do not invent chunks for empty or missing pages',{methods:['listVectorlessChunkIndexes']},async engine=>{
 const page=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});
 expect(await engine.listVectorlessChunkIndexes(page.id,'embedding')).toEqual([]);
 expect(await engine.listVectorlessChunkIndexes(999999,'embedding')).toEqual([]);return [];
});
