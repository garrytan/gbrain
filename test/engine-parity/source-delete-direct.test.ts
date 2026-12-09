/** Contract: source deletion preserves other sources and honors an unexpired archive-only window. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('source record deletion removes an empty source once and leaves default intact',{methods:['deleteSourceRecord']},async(engine,backend)=>{
 await createSource(engine,backend,'work');expect(await engine.deleteSourceRecord('work')).toEqual({deleted:true,stranded:0});expect(await engine.deleteSourceRecord('work')).toEqual({deleted:false,stranded:0});
 expect((await engine.listAllSources({includeArchived:true})).map(r=>r.id)).toEqual(['default']);return {deleted:true};
});
parityTest('source record deletion refuses a live or unexpired archive-only source',{methods:['deleteSourceRecord']},async(engine,backend)=>{
 await createSource(engine,backend,'work');expect(await engine.deleteSourceRecord('work',{expiredArchiveOnly:true})).toEqual({deleted:false,stranded:0});await engine.archiveSource('work',24);
 expect(await engine.deleteSourceRecord('work',{expiredArchiveOnly:true})).toEqual({deleted:false,stranded:0});expect(await engine.deleteSourceRecord('missing')).toEqual({deleted:false,stranded:0});return {kept:true};
});
