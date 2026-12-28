/** Contract: retrieval events keep page references and rating updates apply only once per event and signal. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('retrieval events retain live page references and ignore duplicate event inserts', {methods:['insertRetrievalEvents','readRetrievalEvent']}, async engine => {
  await engine.putPage('notes/page',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  const event = {id:'fixture-event',client_id:'fixture-client',op:'query',pages:[{source_id:'default',slug:'notes/page',content_hash:'fixture-hash',rank:1,cited:true}],links:[]};
  await engine.insertRetrievalEvents([event]);
  await engine.insertRetrievalEvents([event]);
  const row = await engine.readRetrievalEvent(event.id);
  expect(row?.id).toBe(event.id);
  expect(row?.client_id).toBe(event.client_id);
  expect(row?.pages).toEqual(event.pages);
  expect(row?.links).toEqual([]);
  expect(row?.created_at).toBeInstanceOf(Date);
  expect(Number.isFinite(Date.parse(String(row?.created_at)))).toBe(true);
  expect(await engine.readRetrievalEvent('fixture-missing')).toBeNull();
  return {id:row!.id,pages:row!.pages,links:row!.links};
});
parityTest('retrieval ratings update once and return stored weights on retry', {methods:['insertRetrievalEvents','applyRetrievalRatings']}, async engine => {
  await engine.putPage('notes/page',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.insertRetrievalEvents([{id:'fixture-rating',client_id:'fixture-client',op:'query',pages:[],links:[]}]);
  const args = {eventId:'fixture-rating',clientId:'fixture-client',signal:'explicit',alpha:0.5,targets:[{kind:'page',source_id:'default',key:'notes/page',rating:5,content_hash:'fixture-hash'}]};
  const first = await engine.applyRetrievalRatings(args);
  expect(first).toHaveLength(1);
  expect(first[0]?.newly_applied).toBe(true);
  expect(first[0]?.weight_before).toBeCloseTo(0.5);
  expect(first[0]?.weight_after).toBeCloseTo(0.75);
  const retry = await engine.applyRetrievalRatings(args);
  expect(retry[0]?.newly_applied).toBe(false);
  expect(retry[0]?.weight_after).toBeCloseTo(0.75);
  expect(await engine.applyRetrievalRatings({...args,targets:[]})).toEqual([]);
  return {first,retry};
});
