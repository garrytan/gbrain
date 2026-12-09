/** Contract: tier reads use exact IDs and include stored deleted pages; frontmatter tests top-level key presence. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('page tier reads return exact stored identity including deleted pages',{methods:['readPageTierRef','readPageTierRows']},async engine=>{
 const p=await engine.putPage('notes/tier',{type:'note',title:'Fixture',compiled_truth:'body'});const ref=await engine.readPageTierRef(p.id);expect(ref).toEqual({source_id:'default',slug:'notes/tier',trust_tier:'unknown'});
 await engine.softDeletePage('notes/tier');expect(await engine.readPageTierRef(p.id)).toEqual(ref);const rows=await engine.readPageTierRows([p.id,p.id,999999]);expect(rows).toEqual([{id:p.id,...ref!}]);expect(await engine.readPageTierRows([])).toEqual([]);expect(await engine.readPageTierRef(999999)).toBeNull();return rows.map(({id,...r})=>r);
});
parityTest('frontmatter reads distinguish exact top-level keys and missing pages',{methods:['pageHasFrontmatterKey']},async engine=>{
 const p=await engine.putPage('notes/keys',{type:'note',title:'Fixture',compiled_truth:'body',frontmatter:{present:false,nested:{child:true}}});expect(await engine.pageHasFrontmatterKey(p.id,'present')).toBe(true);expect(await engine.pageHasFrontmatterKey(p.id,'child')).toBe(false);expect(await engine.pageHasFrontmatterKey(p.id,'Present')).toBe(false);expect(await engine.pageHasFrontmatterKey(999999,'present')).toBe(false);return true;
});
