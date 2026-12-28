/** Contract: stored version reads match page/source identity and preserve body digests. */
import {expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('timeline version witnesses lead to the prior body and exact digests',{methods:['listTimelineVersionWitnesses','readTimelineVersionBody']},async engine=>{
 const page=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'old body',timeline:'old timeline'});await engine.createVersion('notes/a');await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'new body',timeline:'new timeline'});
 const versions=await engine.listTimelineVersionWitnesses('default','notes/a');expect(versions.length).toBeGreaterThan(0);expect(versions[0]!.page_id).toBe(page.id);
 const body=await engine.readTimelineVersionBody(page.id,versions[0]!.id);expect(body).not.toBeNull();expect(body!.head).toBe(createHash('md5').update(body!.compiled_truth).digest('hex'));expect(body!.tail).toBe(createHash('md5').update(body!.timeline??'').digest('hex'));
 return body;
});
parityTest('timeline version reads respect page and source identifiers',{methods:['listTimelineVersionWitnesses','readTimelineVersionBody']},async engine=>{
 expect(await engine.listTimelineVersionWitnesses('missing','notes/a')).toEqual([]);expect(await engine.readTimelineVersionBody(999998,999999)).toBeNull();return [];
});
