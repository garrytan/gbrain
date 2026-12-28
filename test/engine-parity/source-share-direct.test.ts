/** Contract: source share checks distinguish missing, live and archived sources. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('source share checks distinguish missing and live sources',{methods:['readSourceArchivedForShare']},async(engine,backend)=>{
 await createSource(engine,backend,'work');
 expect(await engine.readSourceArchivedForShare('work')).toBe(false);
 expect(await engine.readSourceArchivedForShare('missing')).toBeNull();
 return await engine.readSourceArchivedForShare('default');
});
parityTest('source share checks reflect an archive without changing other sources',{methods:['readSourceArchivedForShare']},async(engine,backend)=>{
 await createSource(engine,backend,'work');await engine.archiveSource('work',24);
 expect(await engine.readSourceArchivedForShare('work')).toBe(true);
 expect(await engine.readSourceArchivedForShare('default')).toBe(false);
 return await engine.readSourceArchivedForShare('work');
});
