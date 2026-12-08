/** Contract: populated watermarks expose SQL timestamp columns as Dates; consumer lease rows refuse when absent from the store. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const REQUEST = 'd0000000-0000-4000-8000-000000000001';

async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}

async function seedPendingWrite(engine: BrainEngine, backend: string): Promise<void> {
  const source = backend === 'rust'
    ? await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState('default')
    : await engine.readSourceMembership('default');
  if (backend === 'rust') await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters(['watermark-fixture']);
  else await engine.lockPersistenceCounters(['watermark-fixture']);
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: 'watermark-fixture', operation: 'put', sourceId: 'default',
    sourceIncarnation: source.incarnation, worktreeId: null, topologyGeneration: null, authority: { fixture: true }, admitterVersion: 'fixture',
    admitterHostId: null, counterKeys: ['watermark-fixture'], items: [{ requestId: REQUEST, pageId: null, slug: 'notes/watermark', digest: 'd'.repeat(64),
      intent: { fixture: 'watermark' }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }] };
  await engine.insertWriteRequestGroup(group);
}

parityTest('populated write watermarks return pending and source timestamps as Dates', {
  methods: ['readWriteWatermarkRow', 'insertWriteRequestGroup'],
}, async (engine, backend) => {
  await seedPendingWrite(engine, backend);
  const row = await engine.readWriteWatermarkRow('default');
  expect(row.pending_since).toBeInstanceOf(Date);
  expect(Number(row.pending_count)).toBe(1);
  return { pending: Number(row.pending_count), pendingSinceIsDate: row.pending_since instanceof Date };
});

parityTest('host consumer lease reads refuse rather than claim no running consumer', {
  methods: ['listHostConsumerRows'],
}, async (engine, backend) => {
  if (backend !== 'rust') return await engine.listHostConsumerRows('00000000-0000-4000-8000-000000000001');
  return refusal(() => engine.listHostConsumerRows('00000000-0000-4000-8000-000000000001'));
});
