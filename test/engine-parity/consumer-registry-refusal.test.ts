/** Contract: Rust refuses consumer-registry operations rather than reporting an invented empty registry or successful no-op renewal. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const hostId = 'c3000000-0000-4000-8000-000000000001';
const key = { hostId, pid: 31, nonce: 'consumer-registry-refusal' };
const renewal = { ...key, pidNs: null, kind: 'serve', mode: 'full', restartRequired: false, rootBarrierAgeMs: null, pool: null,
  hostJsonPath: '/parity/host.json', persistenceHome: '/parity', mintedUnder: null, version: 'parity', bootId: null, processStart: null, purgeMs: 60_000 };

async function refusal(run: () => Promise<unknown>, member: string): Promise<never> {
  try { await run(); } catch (error) {
    const shown = error as { code?: unknown; reason?: unknown; detail?: unknown; envelope?: { code?: unknown; detail?: { reason?: unknown; detail?: unknown } } };
    expect({ code: shown.code ?? shown.envelope?.code, reason: shown.reason ?? shown.envelope?.detail?.reason })
      .toEqual({ code: 'engine_capability_missing', reason: 'persistence_journal' });
    expect(String(shown.detail ?? shown.envelope?.detail?.detail)).toContain(`member=${member}`);
    throw error;
  }
  throw new Error(`expected ${member} to refuse`);
}

parityTest('consumer probe refuses on Rust rather than claiming the registry is empty', {
  methods: ['probeLiveConsumerRows'],
  timeout: 60000,
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.probeLiveConsumerRows({ ...key, kinds: ['serve'], liveMs: 60_000 }), 'probeLiveConsumerRows');
  const rows = await engine.probeLiveConsumerRows({ ...key, kinds: ['serve'], liveMs: 60_000 });
  expect(rows).toEqual([]);
  return rows;
});

parityTest('consumer renewal refuses on Rust rather than reporting an unrecorded success', {
  methods: ['renewConsumerRow'],
  timeout: 60000,
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.renewConsumerRow(renewal), 'renewConsumerRow');
  await engine.renewConsumerRow(renewal);
  return 'renewed';
});

parityTest('consumer deletion refuses on Rust rather than reporting an unrecorded success', {
  methods: ['deleteConsumerRow'],
  timeout: 60000,
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.deleteConsumerRow(key), 'deleteConsumerRow');
  await engine.deleteConsumerRow(key);
  return 'deleted';
});
