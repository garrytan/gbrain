/** Contract: receipt diagnostics retain counters and retention values; empty journals have no compaction candidates. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('receipt budget reports configured retention and no invented compaction candidates', {
  methods: ['readReceiptBudget', 'listCompactableReceipts', 'setConfig'],
}, async engine => {
  const before = Date.now();
  const unset = await engine.readReceiptBudget('fixture.retention', 0);
  expect(unset.retention).toBeNull();
  expect(Math.abs(Date.parse(unset.cutoff) - before)).toBeLessThan(10000);
  await engine.setConfig('fixture.retention', '45');
  const set = await engine.readReceiptBudget('fixture.retention', 0);
  expect(set.retention).toBe('45');
  expect(await engine.listCompactableReceipts(30)).toEqual([]);
  return { retention: set.retention, used: set.used };
});
parityTest('capacity diagnostics include only brain and principal counter keys', {
  methods: ['listCapacityCounters'],
}, async (engine, backend) => {
  const keys = ['brain', 'principal:local_cli:fixture', 'fixture-other'];
  if (backend === 'rust') await (engine as RustEngine).openStore('listCapacityCounters').brain.lockPersistenceCounters(keys);
  else await engine.lockPersistenceCounters(keys);
  const rows = await engine.listCapacityCounters();
  expect(rows.map(r => r.key)).toEqual(['brain', 'principal:local_cli:fixture']);
  expect(rows.every(r => Number(r.outstanding_count) === 0 && Number(r.terminal_bytes) === 0)).toBe(true);
  return rows;
});
