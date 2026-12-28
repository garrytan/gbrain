/** Contract: shared-source reads preserve configuration and omit archived sources. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('shared source reads return live sources in byte order with guest config',{methods:['readSharedSourceRows']},async (engine,backend)=>{
  await createSource(engine,backend,'z-work',{guest:true});
  await createSource(engine,backend,'a-work',{federated:true});
  const rows=await engine.readSharedSourceRows();
  expect(rows.map(r=>r.id)).toEqual(['a-work','default','z-work']);
  expect(rows.find(r=>r.id==='z-work')).toMatchObject({guest:true,owners:[],owner_member:null,config:{guest:true}});
  return rows;
});
parityTest('shared source reads omit archived sources',{methods:['readSharedSourceRows']},async (engine,backend)=>{
  await createSource(engine,backend,'work');
  await engine.archiveSource('work',24);
  const rows=await engine.readSharedSourceRows();
  expect(rows.map(r=>r.id)).toEqual(['default']);
  return rows;
});
