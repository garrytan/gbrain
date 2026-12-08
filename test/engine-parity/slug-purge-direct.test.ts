/** Contract: slug-store scrubbing remains source-scoped and empty hold/secret reads do not invent rows. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('slug store scrub removes rename aliases only in the selected source',{methods:['deletePurgedSlugStoreRows']},async(engine,backend)=>{
 await createSource(engine,backend,'work');
 await engine.recordRenameAlias('default','notes/old','notes/new');await engine.recordRenameAlias('work','notes/old','notes/new');
 const result=await engine.deletePurgedSlugStoreRows('work',['notes/new']);expect(result.removed.slug_aliases).toBe(1);expect(result.removed.slug_rename_history).toBe(1);
 expect(await engine.resolveSlugWithAlias('notes/old','work')).toBe('notes/old');expect(await engine.resolveSlugWithAlias('notes/old','default')).toBe('notes/new');
 const again=await engine.deletePurgedSlugStoreRows('work',['notes/new']);expect(Object.values(again.removed).every(n=>n===0)).toBe(true);return result.removed;
});
parityTest('slug purge hold and secret members return empty results without fixture rows',{methods:['deletePurgedSlugHolds','listPageSecretOccurrences']},async engine=>{
 expect(await engine.listPageSecretOccurrences([])).toEqual([]);expect(await engine.listPageSecretOccurrences([999999])).toEqual([]);
 expect(await engine.deletePurgedSlugHolds('default',[])).toEqual({write_gate_holds:0,write_gate_receipts:0});
 const result=await engine.deletePurgedSlugHolds('default',[{slug:'notes/missing'}]);expect(result).toEqual({write_gate_holds:0,write_gate_receipts:0});return result;
});
