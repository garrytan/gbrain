/** Contract: expiry stamps affect only active rows, preserve explicit dates, and ignore absent ids. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const entity = 'notes/fixture-entity';
parityTest('fact date expiry preserves the first expiry date and removes the active row', {
  methods: ['expireFactAtDate', 'insertFact', 'listFactsByEntity'],
}, async engine => {
  const { id } = await engine.insertFact({ fact: 'Fixture claim', source: 'fixture', entity_slug: entity }, { source_id: 'default' });
  await engine.expireFactAtDate(id, '2026-01-02');
  await engine.expireFactAtDate(id, '2026-02-03');
  await engine.expireFactAtDate(999999, '2026-01-02');
  expect(await engine.listFactsByEntity('default', entity)).toEqual([]);
  const [row] = await engine.listFactsByEntity('default', entity, { activeOnly: false });
  expect(row.valid_until!.toISOString()).toBe('2026-01-02T00:00:00.000Z');
  expect(row.expired_at).toBeInstanceOf(Date);
  return { until: row.valid_until!.toISOString(), expired: row.expired_at instanceof Date };
});
parityTest('fact supersession expiry retains an explicit instant and ignores repeated expiry', {
  methods: ['expireFactSuperseded', 'insertFact', 'listFactsByEntity'],
}, async engine => {
  const { id } = await engine.insertFact({ fact: 'Fixture superseded claim', source: 'fixture', entity_slug: entity }, { source_id: 'default' });
  await engine.expireFactSuperseded(id, '2026-01-02T03:04:05Z');
  await engine.expireFactSuperseded(id, null);
  await engine.expireFactSuperseded(999999, null);
  const [row] = await engine.listFactsByEntity('default', entity, { activeOnly: false });
  expect(row.valid_until!.toISOString()).toBe('2026-01-02T03:04:05.000Z');
  expect(row.expired_at).toBeInstanceOf(Date);
  return { until: row.valid_until!.toISOString(), expired: row.expired_at instanceof Date };
});
