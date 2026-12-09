/** Contract: populated watermarks expose SQL timestamp columns as Dates; consumer lease rows refuse when absent from the store. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());
const REQUEST = 'd0000000-0000-4000-8000-000000000001';

async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}

async function seedPendingWrite(engine: BrainEngine, backend: string, sourceId = 'default'): Promise<WriteRequest[]> {
  const source = backend === 'rust'
    ? await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState(sourceId)
    : await engine.readSourceMembership(sourceId);
  if (backend === 'rust') await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters(['watermark-fixture']);
  else await engine.lockPersistenceCounters(['watermark-fixture']);
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: 'watermark-fixture', operation: 'put', sourceId,
    sourceIncarnation: source.incarnation, worktreeId: null, topologyGeneration: null, authority: { fixture: true }, admitterVersion: 'fixture',
    admitterHostId: null, counterKeys: ['watermark-fixture'], items: [{ requestId: REQUEST, pageId: null, slug: 'notes/watermark', digest: 'd'.repeat(64),
      intent: { fixture: 'watermark' }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }] };
  return engine.insertWriteRequestGroup(group);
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

/** Native calls remain real: only their reply boundary is held to schedule a concurrent source write. */
for (const recreate of [false, true]) {
  test.skipIf(!rustArmRequested())(`native watermark snapshot excludes a queued request after source ${recreate ? 'recreation' : 'creation'} between reads`, async () => {
    const opened = await openRustBrain();
    const engine = opened.engine;
    const root = engine.openStore('readWriteWatermarkRow').brain;
    const sourceId = 'watermark-race';
    const method = recreate ? 'readSourceState' : 'getSource';
    const prototype = Object.getPrototypeOf(root);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)!;
    let trigger!: () => void;
    const ready = new Promise<void>(resolve => { trigger = resolve; });
    let attempted!: () => void;
    const started = new Promise<void>(resolve => { attempted = resolve; });
    let injected = false;
    // This continuation is registered outside the watermark's transaction context.
    const mutation = ready.then(async () => {
      const first = recreate ? root.deleteSourceRecord(sourceId, false) : root.upsertSource({ id: sourceId, name: sourceId });
      attempted();
      await first;
      if (recreate) await root.upsertSource({ id: sourceId, name: sourceId });
      return seedPendingWrite(engine as unknown as BrainEngine, 'rust', sourceId);
    });
    mutation.catch(() => undefined);
    try {
      if (recreate) await root.upsertSource({ id: sourceId, name: sourceId });
      const before = await root.readSourceState(sourceId);
      Object.defineProperty(prototype, method, { ...descriptor, value: async function (this: typeof root, ...args: unknown[]) {
        const row = await descriptor.value.apply(this, args);
        if (!injected && args[0] === sourceId) {
          injected = true;
          trigger();
          // An unbound read permits the writer to finish here. A bound snapshot holds the writer, so
          // wait only for its submission; awaiting its completion would deadlock the test itself.
          await (this === root ? mutation : started);
        }
        return row;
      } });
      const row = await engine.readWriteWatermarkRow(sourceId);
      Object.defineProperty(prototype, method, descriptor);
      const [request] = await mutation;
      const through = row.pending_min !== null ? Number(row.pending_min) - 1 : Number(row.newest_sequence ?? 0);
      // The old split read returned pending_count=0 and newest_sequence=request.sequence: false settled.
      expect(through).toBeLessThan(Number(request!.sequence));
      expect(injected).toBe(true);
      expect(row).toMatchObject({ pending_count: 0, pending_min: null, newest_sequence: null });
      expect(request!.state).toBe('queued');
      const after = await engine.readWriteWatermarkRow(sourceId);
      expect(after).toMatchObject({ pending_count: 1, pending_min: request!.sequence, newest_sequence: null });
      const current = await root.readSourceState(sourceId);
      if (recreate) expect(current.incarnation).not.toBe(before.incarnation);
    } finally {
      Object.defineProperty(prototype, method, descriptor);
      trigger();
      await mutation.catch(() => undefined);
      await engine.disconnect();
      removeBrainDir(opened.dir);
    }
  });
}

test.skipIf(!rustArmRequested())('native watermark keeps transaction-local and nested writes and missing-source global maximum', async () => {
  const opened = await openRustBrain();
  const engine = opened.engine;
  try {
    await engine.transaction(async tx => {
      await seedPendingWrite(tx, 'rust');
      const inside = await tx.readWriteWatermarkRow('default');
      expect(Number(inside.pending_count)).toBe(1);
      expect(inside.newest_sequence).toBeNull();
      await tx.transaction(async nested => {
        expect(await nested.readWriteWatermarkRow('default')).toEqual(inside);
      });
      const missing = await tx.readWriteWatermarkRow('missing');
      expect(missing).toMatchObject({ pending_count: 0, pending_min: null, newest_sequence: inside.pending_min });
    });
    const pending = await engine.readWriteWatermarkRow('default');
    const missing = await engine.readWriteWatermarkRow('missing');
    expect(Number(pending.pending_count)).toBe(1);
    expect(missing).toMatchObject({ pending_count: 0, pending_min: null, newest_sequence: pending.pending_min });
  } finally {
    await engine.disconnect();
    removeBrainDir(opened.dir);
  }
});
