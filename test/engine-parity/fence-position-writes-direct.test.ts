/** Contract: fact ID position writes preserve fact identity and unselected rows. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('guarded position writes move exact IDs and preserve fact text',{methods:['moveGuardedFenceRows']},async engine=>{
 await engine.insertFacts([{fact:'Fixture',row_num:1,source:'fence',source_markdown_slug:'notes/a',entity_slug:'notes/a',visibility:'private'}],{source_id:'default'});const {id}=(await engine.readLiveFenceFactAt('default','notes/a',1))!;await engine.moveGuardedFenceRows([{id:Number(id),row_num:3,visibility:'world'}]);expect(await engine.listPageFenceFactCells('default','notes/a')).toEqual([{row_num:3,fact:'Fixture',visibility:'world'}]);await engine.moveGuardedFenceRows([]);return true;
});
parityTest('detaching selected fact rows clears positions without deleting facts',{methods:['detachFenceFactRows']},async engine=>{
 await engine.insertFacts([{fact:'Fixture',row_num:1,source:'fence',source_markdown_slug:'notes/a',entity_slug:'notes/a'}],{source_id:'default'});const {id}=(await engine.readLiveFenceFactAt('default','notes/a',1))!;await engine.detachFenceFactRows([id]);expect(await engine.listPageFenceFactCells('default','notes/a')).toEqual([]);expect((await engine.listFactsByEntity('default','notes/a')).map(f=>f.fact)).toEqual(['Fixture']);await engine.detachFenceFactRows([]);return true;
});
