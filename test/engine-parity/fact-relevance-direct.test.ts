/** Contract: relevance entity candidates obey source, entity and grep filters without invented similarity scores. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('entity relevance reads match the source entity and grep filter', {methods:['listFactsForRelevance']}, async engine => {
  await engine.insertFact({fact:'Fixture alpha claim',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  await engine.insertFact({fact:'Fixture beta claim',source:'fixture',entity_slug:'notes/other'},{source_id:'default'});
  const rows = await engine.listFactsForRelevance({arm:'entity',scope:{sourceId:'default',worldOnly:false,excludePrivate:false},filters:{grep:'alpha'},vector:null,entity:{sourceId:'default',slug:'notes/entity'},limit:10});
  expect(rows.map(r => r.fact)).toEqual(['Fixture alpha claim']);
  expect(rows[0]?.similarity).toBeNull();
  expect(await engine.listFactsForRelevance({arm:'entity',scope:{sourceId:'default',sourceIds:[],worldOnly:false,excludePrivate:false},filters:{grep:'alpha'},vector:null,entity:{sourceId:'default',slug:'notes/entity'},limit:10})).toEqual([]);
  return rows.map(r => ({fact:r.fact,source_id:r.source_id,entity_slug:r.entity_slug,similarity:r.similarity}));
});
parityTest('entity relevance reads exclude expired rows and absent entities', {methods:['listFactsForRelevance']}, async engine => {
  const {id} = await engine.insertFact({fact:'Fixture old claim',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  await engine.expireFactAtDate(id,'2026-01-02');
  const q = {arm:'entity' as const,scope:{sourceId:'default',worldOnly:false,excludePrivate:false},vector:null,entity:{sourceId:'default',slug:'notes/entity'},limit:10};
  expect(await engine.listFactsForRelevance(q)).toEqual([]);
  expect(await engine.listFactsForRelevance({...q,entity:{sourceId:'other',slug:'notes/entity'}})).toEqual([]);
  return [];
});
