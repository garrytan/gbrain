/** Contract: repair writes are bounded by fact IDs and do not remove unrelated plain facts. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('ontology repair preserves plain facts and accepts empty repair sets', {methods:['clearOntologySlots','repointSupersededToKept','deleteRekeyLosers']}, async engine => {
  const {id} = await engine.insertFact({fact:'Plain fixture claim',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  await engine.clearOntologySlots([id]);
  await engine.deleteRekeyLosers([id]);
  await engine.repointSupersededToKept([],[]);
  expect((await engine.listFactsByEntity('default','notes/entity')).map(r => r.id)).toEqual([id]);
  return true;
});
parityTest('ontology repair repoints supersession without retaining a self-loop', {methods:['clearOntologySlots','repointSupersededToKept','deleteRekeyLosers']}, async engine => {
  const first = await engine.insertFact({fact:'First fixture',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  const second = await engine.insertFact({fact:'Second fixture',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  await engine.expireFact(first.id,{supersededBy:second.id});
  await engine.repointSupersededToKept([second.id],[first.id]);
  const rows = await engine.listFactsByEntity('default','notes/entity',{activeOnly:false});
  expect(rows.find(r => r.id === first.id)?.superseded_by).toBeNull();
  await engine.clearOntologySlots([]);
  await engine.deleteRekeyLosers([]);
  return true;
});
