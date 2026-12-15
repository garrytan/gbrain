/** Contract: source write admission reads stored source identity and text config fields without inventing absent rows. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('source write rows expose incarnation, checkout and stored kind and role', {
  methods: ['readSourceWriteRow'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'fixture-source', { kind:'git', role:'owner' }, '/var/tmp/fixture-checkout');
  const row = await engine.readSourceWriteRow('fixture-source');
  expect(typeof row?.incarnation).toBe('string');
  expect(row!.incarnation.length).toBeGreaterThan(0);
  expect({ ...row, incarnation:'present' }).toEqual({ incarnation:'present', archived:false, local_path:'/var/tmp/fixture-checkout', kind:'git', role:'owner' });
  return { ...row, incarnation:'present' };
});
parityTest('source write rows return null fields for empty config and null for absent source', {
  methods: ['readSourceWriteRow'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'empty-source');
  const row = await engine.readSourceWriteRow('empty-source');
  expect(row?.kind).toBeNull();
  expect(row?.role).toBeNull();
  expect(row?.local_path).toBeNull();
  expect(await engine.readSourceWriteRow('absent-source')).toBeNull();
  return { kind:row!.kind, role:row!.role, local_path:row!.local_path };
});
parityTest('source write rows read a JSON-null kind as null and a non-string kind as its JSON text', {
  methods: ['readSourceWriteRow'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'null-kind', { kind:null });
  await createSource(engine, backend, 'number-kind', { kind:1 });
  await createSource(engine, backend, 'object-kind', { kind:{ a:1 } });
  const kinds = {
    null: (await engine.readSourceWriteRow('null-kind'))?.kind,
    number: (await engine.readSourceWriteRow('number-kind'))?.kind,
    object: (await engine.readSourceWriteRow('object-kind'))?.kind,
  };
  expect(kinds).toEqual({ null:null, number:'1', object:'{"a": 1}' });
  return kinds;
});
