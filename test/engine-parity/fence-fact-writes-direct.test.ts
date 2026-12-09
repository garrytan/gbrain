/** Contract: fence expiry preserves exact incoming facts; field refresh updates selected source/page rows only. Opened proposal behavior is not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('fence expiry preserves unchanged incoming facts and expires removed selected rows',{methods:['expireFenceFacts']},async engine=>{
 await engine.insertFacts([{fact:'Fixture',row_num:1,source:'fence',source_markdown_slug:'notes/a',entity_slug:'notes/a',visibility:'world'}],{source_id:'default'});
 const {id}=(await engine.readLiveFenceFactAt('default','notes/a',1))!;
 await engine.expireFenceFacts('default','notes/a',JSON.stringify([{row_num:1,fact:'Fixture',visibility:'world'}]),[id]);expect(await engine.hasPositionedPageFacts('default','notes/a')).toBe(true);await engine.expireFenceFacts('default','notes/a','[]',[id]);expect(await engine.hasPositionedPageFacts('default','notes/a')).toBe(false);expect(await engine.readLiveFenceFactAt('default','notes/a',1)).toBeNull();return true;
});
parityTest('field refresh changes exact projected fact context and source',{methods:['refreshFenceFactFields']},async engine=>{
 await engine.insertFacts([{fact:'Fixture',row_num:1,source:'fence',source_markdown_slug:'notes/a',entity_slug:'notes/a',visibility:'world'}],{source_id:'default'});
 const rows=JSON.stringify([{row_num:1,kind:'fact',notability:'medium',context:'updated',valid_from:null,valid_until:null,until_cell:false,expired_at:null,source:'fixture-updated',confidence:0.75,claim_metric:null,claim_value:null,claim_unit:null,claim_period:null,attributed_to:null}]);await engine.refreshFenceFactFields('default','notes/a',rows);const facts=await engine.listFactsByEntity('default','notes/a',{activeOnly:false});expect(facts[0]!.context).toBe('updated');expect(facts[0]!.source).toBe('fixture-updated');return {context:facts[0]!.context,source:facts[0]!.source};
});
