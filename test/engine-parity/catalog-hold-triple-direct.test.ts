/** Contract: catalog identity is stable within one brain; origin hold deletion selects exact operation and page IDs. Populated gate holds and page-ID-bound native deletion are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const matching of [false,true])parityTest(`catalog and hold triple ${matching?'deletes exact':'preserves other'} origin checkpoint`,{methods:['readSharedSkillCatalogIdentity','deleteOriginHoldRows','deletePurgedPageHolds']},async(engine,backend)=>{
 if(backend!=='rust'){await engine.executeRaw('INSERT INTO persistence_brain(singleton) VALUES(1) ON CONFLICT DO NOTHING');await engine.executeRaw('INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING');}
 const first=await engine.readSharedSkillCatalogIdentity();expect(first).toBeDefined();expect(typeof first!.token_secret).toBe('string');expect(first!.token_secret.length).toBeGreaterThan(0);expect(await engine.readSharedSkillCatalogIdentity()).toEqual(first);
 await engine.writeOpCheckpointRecords('derived-origin-park',[{fingerprint:'41',record:{keep:true}}]);await engine.writeOpCheckpointRecords('owed-page-purge',[{fingerprint:'41',record:{keep:true}}]);
 const count=await engine.deleteOriginHoldRows('derived-origin-park',matching?[41]:[42]);expect(count).toBe(matching?1:0);expect(await engine.readOpCheckpointDoc('owed-page-purge','41')).toEqual({keep:true});expect(await engine.deletePurgedPageHolds('default','notes/missing')).toEqual([]);expect(await engine.deletePurgedPageHolds('other','notes/missing')).toEqual([]);return {stable:true,count};
});
