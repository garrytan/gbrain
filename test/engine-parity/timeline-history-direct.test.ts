/** Contract: timeline repair scans use live inline source pages and cursor or exact-ID selection. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('timeline history cursor scans require timeline rows and obey source and limit',{methods:['listTimelineHistoryPages']},async(engine,backend)=>{
 await createSource(engine,backend,'work');
 for(const slug of ['notes/a','notes/b','notes/plain'])await engine.putPage(slug,{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'work'});
 for(const slug of ['notes/a','notes/b'])await engine.addTimelineEntry(slug,{date:'2025-01-01',summary:'fixture'},{sourceId:'work'});
 const first=await engine.listTimelineHistoryPages(['work'],{afterId:0,limit:1});expect(first.map(r=>r.slug)).toEqual(['notes/a']);
 const next=await engine.listTimelineHistoryPages(['work'],{afterId:first[0]!.id,limit:5});expect(next.map(r=>r.slug)).toEqual(['notes/b']);
 expect(await engine.listTimelineHistoryPages(['default'],{afterId:0,limit:5})).toEqual([]);
 return [...first,...next].map(({id,...row})=>row);
});
parityTest('timeline history exact IDs include pages without rows but exclude deleted and wrong-source pages',{methods:['listTimelineHistoryPages']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});
 const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.softDeletePage('notes/b');
 const rows=await engine.listTimelineHistoryPages(['default'],{ids:[a.id,b.id]});expect(rows.map(r=>r.slug)).toEqual(['notes/a']);
 expect(await engine.listTimelineHistoryPages(['missing'],{ids:[a.id]})).toEqual([]);expect(await engine.listTimelineHistoryPages(['default'],{ids:[]})).toEqual([]);
 return rows.map(({id,...row})=>row);
});
