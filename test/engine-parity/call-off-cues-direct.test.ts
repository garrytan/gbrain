/** Contract: call-off cue reads require a dated cue and exact source/entity pairs. Ranking depth and world-only policy are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const matching of [false,true])parityTest(`call-off cue reads ${matching?'select exact':'exclude other'} entity pairs`,{methods:['listCallOffCueFacts']},async engine=>{
 await engine.insertFact({fact:'Fixture meeting was cancelled',entity_slug:'notes/a',source:'fixture',valid_from:new Date('2020-01-01')},{source_id:'default'});await engine.insertFact({fact:'Fixture regular meeting',entity_slug:'notes/a',source:'fixture',valid_from:new Date('2020-01-02')},{source_id:'default'});const rows=await engine.listCallOffCueFacts({sourceId:'default',worldOnly:false,excludePrivate:false},[{source_id:'default',entity_slug:matching?'notes/a':'notes/b'}]);expect(rows.map(r=>r.fact)).toEqual(matching?['Fixture meeting was cancelled']:[]);return rows.map(r=>({fact:r.fact,entity:r.entity_slug}));
});
