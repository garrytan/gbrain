/** Contract: inline and missing pages do not appear in untiled segmented scans. Populated broken tilings are not covered in this slice. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const empty of [false,true])parityTest(`untiled scan excludes inline pages with ${empty?'empty':'exact'} selectors`,{methods:['listUntiledSegmentedPages']},async engine=>{
 await engine.putPage('notes/inline',{type:'note',title:'Fixture',compiled_truth:'body'});expect(await engine.listUntiledSegmentedPages({sourceIds:empty?[]:['default'],slugs:empty?[]:['notes/inline'],limit:10})).toEqual([]);expect(await engine.listUntiledSegmentedPages({limit:0})).toEqual([]);return [];
});
