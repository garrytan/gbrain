/** Contract: withdrawal claims retain source, visibility, exact subject and expiry information. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('withdrawal claim reads retain claim fields and source fences', {methods:['readFactWithdrawalClaim']}, async engine => {
  const {id} = await engine.insertFact({fact:'Fixture claim',source:'fixture',entity_slug:'notes/entity',visibility:'world'},{source_id:'default'});
  const spec = {id,sourceId:'default',worldOnly:false,memberPage:null,remoteFloor:false};
  const row = await engine.readFactWithdrawalClaim(spec);
  expect(row?.fact).toBe('Fixture claim');
  expect(row?.visibility).toBe('world');
  expect(row?.expired).toBe(false);
  expect(row?.fact_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(await engine.readFactWithdrawalClaim({...spec,sourceId:'other'})).toBeNull();
  await engine.expireFactAtDate(id,'2026-01-02');
  expect((await engine.readFactWithdrawalClaim({...spec,lock:true}))?.expired).toBe(true);
  return {...row,fact_hash:'checked'};
});
parityTest('withdrawal claim reads reject private facts in world-only mode and missing IDs', {methods:['readFactWithdrawalClaim']}, async engine => {
  const {id} = await engine.insertFact({fact:'Private fixture claim',source:'fixture',entity_slug:'notes/entity',visibility:'private'},{source_id:'default'});
  const spec = {id,sourceId:'default',worldOnly:true,memberPage:null,remoteFloor:false};
  expect(await engine.readFactWithdrawalClaim(spec)).toBeNull();
  expect(await engine.readFactWithdrawalClaim({...spec,id:999999})).toBeNull();
  return null;
});
