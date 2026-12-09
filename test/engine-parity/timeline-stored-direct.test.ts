/** Contract: canonical timeline insertion retains ordered rows and exact body fields for the selected page. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('canonical timeline insert preserves stored date and detail fields',{methods:['insertCanonicalTimelineRows','listStoredTimelineRows']},async engine=>{
 const p=await engine.putPage('notes/timeline',{type:'note',title:'Fixture',compiled_truth:'body'});const rows=[{date:'2020-01-01',source:'fixture',summary:'First',detail:'Detail'},{date:'2020-01-02',source:'fixture',summary:'Second',detail:''}];await engine.insertCanonicalTimelineRows(p.id,rows);const stored=await engine.listStoredTimelineRows('default','notes/timeline');expect(stored.map(({id,...r})=>r)).toEqual(rows);expect(await engine.listStoredTimelineRows('missing','notes/timeline')).toEqual([]);return stored.map(({id,...r})=>r);
});
parityTest('empty canonical timeline insert leaves the page with no stored rows',{methods:['insertCanonicalTimelineRows','listStoredTimelineRows']},async engine=>{
 const p=await engine.putPage('notes/empty',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.insertCanonicalTimelineRows(p.id,[]);expect(await engine.listStoredTimelineRows('default','notes/empty')).toEqual([]);return [];
});
