/** Contract: unattributed facts are active entity-free rows, newest first, with exact source and world visibility filters. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const opts = { sourceIds:['default'], worldOnly:false, excludePrivateProvenance:false, limit:10, offset:0 };
parityTest('unattributed fact reads filter entities, expiry and visibility and retain paging order', {
  methods: ['listUnattributedFacts','insertFact','expireFactAtDate'],
}, async engine => {
  await engine.insertFact({ fact:'First unassigned', source:'fixture', visibility:'world' }, { source_id:'default' });
  await engine.insertFact({ fact:'Assigned fact', source:'fixture', entity_slug:'notes/entity', visibility:'world' }, { source_id:'default' });
  const expired = await engine.insertFact({ fact:'Expired unassigned', source:'fixture' }, { source_id:'default' });
  await engine.expireFactAtDate(expired.id,'2026-01-02');
  await engine.insertFact({ fact:'Last unassigned', source:'fixture', visibility:'private' }, { source_id:'default' });
  const rows = await engine.listUnattributedFacts(opts);
  expect(rows.map(r => r.fact)).toEqual(['Last unassigned','First unassigned']);
  expect((await engine.listUnattributedFacts({ ...opts, worldOnly:true })).map(r => r.fact)).toEqual(['First unassigned']);
  expect((await engine.listUnattributedFacts({ ...opts, limit:1, offset:1 })).map(r => r.fact)).toEqual(['First unassigned']);
  return rows.map(r => ({ fact:r.fact, source_id:r.source_id, visibility:r.visibility }));
});
parityTest('unattributed fact reads honor absent source and private provenance filters', {
  methods: ['listUnattributedFacts','insertFact'],
}, async engine => {
  await engine.insertFact({ fact:'Fixture without provenance', source:'fixture' }, { source_id:'default' });
  expect(await engine.listUnattributedFacts({ ...opts, sourceIds:['other'] })).toEqual([]);
  expect(await engine.listUnattributedFacts({ ...opts, sourceIds:[] })).toEqual([]);
  const rows = await engine.listUnattributedFacts({ ...opts, excludePrivateProvenance:true });
  expect(rows.map(r => r.fact)).toEqual(['Fixture without provenance']);
  return rows.map(r => r.fact);
});
