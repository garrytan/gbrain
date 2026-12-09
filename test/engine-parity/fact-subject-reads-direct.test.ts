/** Contract: entity grounding reads retain source, activity and confidence order; subject reads retain fact identity. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('entity grounding reads select active facts by confidence then id with source and limit fences', {
  methods: ['listActiveFactsForEntity', 'insertFact', 'expireFactAtDate'],
}, async engine => {
  const entity = 'notes/fixture';
  await engine.insertFact({ fact: 'Lower confidence', source: 'fixture', entity_slug: entity, confidence: 0.5 }, { source_id: 'default' });
  await engine.insertFact({ fact: 'Higher confidence', source: 'fixture', entity_slug: entity, confidence: 0.9, context: 'fixture' }, { source_id: 'default' });
  const expired = await engine.insertFact({ fact: 'Expired fixture', source: 'fixture', entity_slug: entity, confidence: 1 }, { source_id: 'default' });
  await engine.expireFactAtDate(expired.id, '2026-01-01');
  const rows = await engine.listActiveFactsForEntity('default', entity, 10);
  expect(rows).toEqual([{ fact: 'Higher confidence', context: 'fixture' }, { fact: 'Lower confidence', context: null }]);
  expect(await engine.listActiveFactsForEntity('default', entity, 1)).toEqual(rows.slice(0,1));
  expect(await engine.listActiveFactsForEntity('missing', entity, 10)).toEqual([]);
  return rows;
});
parityTest('fact subject reads retain entity and source coordinates and absent ids stay null', {
  methods: ['readFactSubject', 'insertFact'],
}, async engine => {
  const { id } = await engine.insertFact({ fact: 'Subject fixture', source: 'fixture', entity_slug: 'notes/fixture' }, { source_id: 'default' });
  expect(await engine.readFactSubject(999999)).toBeNull();
  const row = await engine.readFactSubject(id);
  expect(row!.slug).toBe('notes/fixture');
  expect(row!.source_id).toBe('default');
  return row;
});
