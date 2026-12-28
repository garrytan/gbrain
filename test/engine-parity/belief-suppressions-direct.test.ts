/** Contract: suppression registration is idempotent; source/field/hash fences control release. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const request = '70000000-0000-4000-8000-000000000001';
const release = '70000000-0000-4000-8000-000000000002';
parityTest('belief suppression registration and reads retain source and hash fences', {
  methods: ['registerPurgeRedaction', 'readBeliefRedactions'],
}, async engine => {
  const row = { sourceId: 'default', subjectKey: 'fact:fixture', field: 'context', purgeRequest: request, fieldHash: 'old-hash' };
  await engine.registerPurgeRedaction(row);
  await engine.registerPurgeRedaction(row);
  const found = await engine.readBeliefRedactions('default', ['fact:fixture'], []);
  expect(found.length).toBe(1);
  expect(await engine.readBeliefRedactions('missing', ['fact:fixture'], ['old-hash'])).toEqual([]);
  expect(await engine.readBeliefRedactions('default', [], [])).toEqual([]);
  const hashed = await engine.readBeliefRedactions('default', [], ['old-hash']);
  expect(hashed.length).toBe(1);
  return found.map(({ id, ...rest }) => rest);
});
parityTest('belief suppression release changes only the selected source subject and field', {
  methods: ['registerPurgeRedaction', 'releasePurgeRedactionsForField', 'readBeliefRedactions'],
}, async engine => {
  await engine.registerPurgeRedaction({ sourceId: 'default', subjectKey: 'fact:fixture', field: 'context', purgeRequest: request, fieldHash: 'old-hash' });
  const row = { sourceId: 'default', subjectKey: 'fact:fixture', field: 'context', releasedBy: release, releasedHash: 'new-hash' };
  expect(await engine.releasePurgeRedactionsForField({ ...row, sourceId: 'missing' })).toEqual([]);
  expect(await engine.releasePurgeRedactionsForField({ ...row, field: 'other' })).toEqual([]);
  expect(await engine.releasePurgeRedactionsForField({ ...row, releasedHash: 'old-hash' })).toEqual([]);
  expect(await engine.releasePurgeRedactionsForField(row)).toEqual([request]);
  expect(await engine.releasePurgeRedactionsForField(row)).toEqual([]);
  const found = await engine.readBeliefRedactions('default', ['fact:fixture'], []);
  expect(found[0].released_hash).toBe('new-hash');
  return found.map(({ id, ...rest }) => rest);
});
