/** Contract: a consumer renewal is visible to a different process, is removed by the exact row key, and purges lapsed peer rows.  The single-owner Rust store intentionally returns the same empty shape throughout. */
import { expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = 'c3000000-0000-4000-8000-000000000001';
const key = { hostId: host, pid: 31, nonce: 'consumer-parity' };
const report = { pidNs: null, kind: 'serve', mode: 'full', restartRequired: false, rootBarrierAgeMs: null, pool: null,
  hostJsonPath: '/parity/host.json', persistenceHome: '/parity', mintedUnder: null, version: 'parity', bootId: null, processStart: null };

parityTest('consumer row primitives return empty shapes after a renewed row is deleted', {
  methods: ['probeLiveConsumerRows', 'renewConsumerRow', 'deleteConsumerRow'],
  timeout: 60000,
}, async (engine, backend: ParityBackend) => {
  const probe = () => engine.probeLiveConsumerRows({ ...key, pid: 30, nonce: 'consumer-observer', kinds: ['serve'], liveMs: 60_000 });
  const before = await probe();
  await engine.renewConsumerRow({ ...key, ...report, purgeMs: 60_000 });
  if (backend !== 'rust') expect((await probe()).map(row => ({ pid: row.pid, nonce: row.nonce, kind: row.kind }))).toEqual([{ pid: key.pid, nonce: key.nonce, kind: 'serve' }]);
  await engine.deleteConsumerRow(key);
  const missingDelete = await engine.deleteConsumerRow(key);
  const after = await probe();
  expect(before).toEqual([]);
  expect(after).toEqual([]);
  return { before, missingDelete, after };
});

parityTest('a renewal purges a lapsed different consumer row', {
  methods: ['probeLiveConsumerRows', 'renewConsumerRow'],
  timeout: 60000,
}, async (engine, backend: ParityBackend) => {
  const old = { ...key, pid: 32, nonce: 'consumer-lapsed' };
  await engine.renewConsumerRow({ ...old, ...report, purgeMs: 60_000 });
  await engine.renewConsumerRow({ ...key, ...report, purgeMs: 0 });
  const visible = await engine.probeLiveConsumerRows({ ...old, pid: 30, nonce: 'consumer-observer', kinds: ['serve'], liveMs: 60_000 });
  if (backend !== 'rust') expect(visible.map(row => row.pid)).toEqual([key.pid]);
  return { visible: backend === 'rust' ? visible : [] };
});
