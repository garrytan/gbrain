/** A2 retrieval mutation and snapshot setup: populated typed observations, not IPC fake parity. */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const page = { type: 'note', title: 'A2 retrieval', compiled_truth: 'preserved', timeline: '' };
describe('engine parity: A2 retrieval and snapshot contracts', () => {
  parityTest('bumpPageRetrievals updates requested ids only and throttles a second bump', {
    methods: ['bumpPageRetrievals'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'a2-retrieval-other');
    await engine.putPage('notes/retrieval', page, { sourceId: 'default' });
    await engine.putPage('notes/retrieval', page, { sourceId: 'a2-retrieval-other' });
    const id = (await engine.getPage('notes/retrieval', { sourceId: 'default' }))!.id;
    const rows = () => engine.listCorpusSample({ n: 10, sourceIds: ['default', 'a2-retrieval-other'], seed: 1 });
    expect((await rows()).every(r => r.last_retrieved_at === null)).toBe(true);
    await engine.bumpPageRetrievals([id, id + 100_000]);
    const first = await rows(), local = first.find(r => r.source_id === 'default')!, other = first.find(r => r.source_id === 'a2-retrieval-other')!;
    expect(local.last_retrieved_at).toBeInstanceOf(Date);
    expect(other.last_retrieved_at).toBeNull();
    await engine.bumpPageRetrievals([id, id]);
    await engine.bumpPageRetrievals([]);
    expect((await rows()).find(r => r.source_id === 'default')!.last_retrieved_at).toEqual(local.last_retrieved_at);
    expect((await engine.getPage('notes/retrieval', { sourceId: 'default' }))!.compiled_truth).toBe('preserved');
    return { requested: local.last_retrieved_at !== null, other: other.last_retrieved_at, unchanged: true };
  });
  parityTest('beginSnapshotRead readOnly refuses writes and leaves a populated page unchanged', {
    methods: ['beginSnapshotRead'],
  }, async engine => {
    await engine.putPage('notes/snapshot', page, { sourceId: 'default' });
    await engine.beginSnapshotRead(); // Outside a transaction: no write restriction leaks into the next one.
    await engine.transaction(async tx => {
      await tx.beginSnapshotRead();
      await tx.putPage('notes/snapshot-write', page, { sourceId: 'default' });
    });
    const error = await engine.transaction(async tx => {
      await tx.beginSnapshotRead({ readOnly: true });
      expect((await tx.getPage('notes/snapshot', { sourceId: 'default' }))!.compiled_truth).toBe('preserved');
      await tx.putPage('notes/snapshot', { ...page, compiled_truth: 'must not write' }, { sourceId: 'default' });
    }).then(() => null, e => e);
    expect(error).not.toBeNull();
    expect(error.code).toBe('25006');
    expect((await engine.getPage('notes/snapshot', { sourceId: 'default' }))!.compiled_truth).toBe('preserved');
    expect(await engine.getPage('notes/snapshot-write', { sourceId: 'default' })).not.toBeNull();
    return { code: error.code, body: 'preserved', writable: true };
  });
});
