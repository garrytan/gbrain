/** Contract: a serving epoch is stable for one brain and follows UUID syntax. Cross-brain epoch equality is not claimed. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const populated of [false,true])parityTest(`shared skill epoch remains stable ${populated?'after page insertion':'on repeated reads'}`,{methods:['readSharedSkillServingEpoch']},async(engine,backend)=>{
 if(backend!=='rust')await engine.executeRaw("INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING");
 const first=await engine.readSharedSkillServingEpoch();expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);if(populated)await engine.putPage('notes/epoch',{type:'note',title:'Fixture',compiled_truth:'body'});expect(await engine.readSharedSkillServingEpoch()).toBe(first);return {stable:true};
});
