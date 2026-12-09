/** Contract: generation reads fail closed for absent keys and validate repair instants before scanning. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('generation reads and tie cleanup do not invent ledger rows', {
  methods: ['readLiveGenerationRow', 'readGenerationRestored', 'clearTieHeldGenerationRows', 'listHeldGenerationRows'],
}, async engine => {
  const key = { sourceId: 'default', kind: 'fixture', ownerKey: 'fixture-owner' };
  expect(await engine.readLiveGenerationRow(key)).toBeNull();
  expect(await engine.readGenerationRestored(key)).toBe(false);
  expect(await engine.listHeldGenerationRows(['default'], 'fixture', {})).toEqual([]);
  await engine.clearTieHeldGenerationRows('default', 'fixture', 'fixture-');
  expect(await engine.listHeldGenerationRows([], 'fixture', {})).toEqual([]);
  return { live: await engine.readLiveGenerationRow(key), restored: await engine.readGenerationRestored(key) };
});
parityTest('generation held filters validate zoned instants on every engine', {
  methods: ['listHeldGenerationRows'],
}, async engine => {
  await expect(engine.listHeldGenerationRows(['default'], 'fixture', { since: 'yesterday' })).rejects.toThrow('since must be an ISO 8601 instant');
  await expect(engine.listHeldGenerationRows(['default'], 'fixture', { since: '2026-02-30T00:00:00Z' })).rejects.toThrow('since must be an ISO 8601 instant');
  const rows = await engine.listHeldGenerationRows(['default'], 'fixture', { since: '2026-03-01T00:00:00-08:00', ownerKey: 'fixture', id: 1 });
  expect(rows).toEqual([]);
  return rows;
});
