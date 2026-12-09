/** Contract: source IDs include archived sources; checkpoint documents return the first stored record only. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('source ID listing includes archived sources in byte order',{methods:['listSourceIds']},async(engine,backend)=>{
 await createSource(engine,backend,'work');await createSource(engine,backend,'archived');await engine.archiveSource('archived',24);expect(await engine.listSourceIds()).toEqual(['archived','default','work']);return await engine.listSourceIds();
});
parityTest('checkpoint document reads return the stored first record and exact missing-key null',{methods:['readOpCheckpointDoc']},async engine=>{
 await engine.writeOpCheckpointRecords('fixture-op',[{fingerprint:'fixture-key',record:{hello:'world',count:2}}]);const doc=await engine.readOpCheckpointDoc('fixture-op','fixture-key');expect(doc).toEqual({hello:'world',count:2});expect(await engine.readOpCheckpointDoc('fixture-op','missing')).toBeNull();expect(await engine.readOpCheckpointDoc('missing','fixture-key')).toBeNull();return doc;
});
