/** Contract: untiled scans refuse because malformed segmented generations cannot be published through the engine boundary. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('untiled scan refuses without a malformed-generation fixture boundary',{methods:['listUntiledSegmentedPages']},async(engine)=>{
 expect(await engine.listUntiledSegmentedPages({limit:10})).toEqual([]);return [];
});
