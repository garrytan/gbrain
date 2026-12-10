/**
 * p7 outside-voice #1 reproduction (not committed to the PR). Copy into test/engine-parity/ to run on all arms.
 * (a) root: the signal fires right after the call is made (after the Rust adapter's pre-dispatch check).
 * (b) the backfill shape: the same call inside engine.transaction, with embed-facts' post-call signal check.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
async function seed(e: BrainEngine, text: string) {
  await e.setConfig('embedding_model', 'ov1-model'); await e.setConfig('embedding_dimensions', '1536');
  const source = await e.readSourceIncarnation('default');
  await e.insertFact({ fact: text, entity_slug: 'people/ov1', source: 'ov1', kind: 'fact', visibility: 'world', attributed_to: 'user' }, { source_id: 'default' });
  const census = () => e.readStaleFactEmbeddingCensus({ sourceId: 'default', model: 'ov1-model', dims: 1536, afterId: '0', lastId: '0', limit: 0 });
  const before = await census();
  const [row] = await e.listStaleFactEmbeddingBatch({ sourceId: 'default', model: 'ov1-model', dims: 1536, afterId: '0', lastId: before.lastId, limit: 1 });
  const controller = new AbortController();
  const query = { sourceId: 'default', incarnation: source!.incarnation, model: 'ov1-model', dims: 1536, columnType: 'halfvec' as const,
    expect: { model: 'ov1-model', dims: '1536' }, signal: controller.signal, rows: [{ id: row!.id, version: row!.version, embedding: `[${Array(1536).fill(0.25).join(',')}]` }] };
  return { controller, query, census, before };
}
parityTest('OV1a root: a signal that fires after the call is made', { methods: ['installFactEmbeddings'] }, async e => {
  const { controller, query, census, before } = await seed(e, 'ov1 root');
  const pending = e.installFactEmbeddings(query);
  controller.abort();
  const outcome = await pending.then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  console.log(`[${e.kind}] OV1a`, JSON.stringify({ outcome, staleBefore: before.count, staleAfter: after.count }));
  return { outcome, staleAfter: after.count };
});
// (c) the signal fires as the native call reads its arguments: a getter on the shared `expect` object.
parityTest('OV1c root: a signal that fires as the store call is dispatched', { methods: ['installFactEmbeddings'] }, async e => {
  const { controller, query, census, before } = await seed(e, 'ov1 dispatch');
  let reads = 0;
  const expectAt = { get model() { reads++; controller.abort(); return 'ov1-model'; }, dims: '1536' };
  const outcome = await e.installFactEmbeddings({ ...query, expect: expectAt }).then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  console.log(`[${e.kind}] OV1c`, JSON.stringify({ outcome, reads, staleBefore: before.count, staleAfter: after.count }));
  return { outcome, staleAfter: after.count };
});
parityTest('OV1d backfill shape with the dispatch-time signal', { methods: ['installFactEmbeddings', 'transaction'] }, async e => {
  const { controller, query, census, before } = await seed(e, 'ov1 dispatch tx');
  let reads = 0;
  const expectAt = { get model() { reads++; controller.abort(); return 'ov1-model'; }, dims: '1536' };
  const outcome = await e.transaction(async tx => {
    const result = await tx.installFactEmbeddings({ ...query, expect: expectAt });
    query.signal.throwIfAborted();
    return result;
  }).then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  console.log(`[${e.kind}] OV1d`, JSON.stringify({ outcome, reads, staleBefore: before.count, staleAfter: after.count }));
  expect({ outcome, staleAfter: after.count }).toEqual({ outcome: { error: 'AbortError' }, staleAfter: 1 });
  return { outcome, staleAfter: after.count };
});
parityTest('OV1b backfill shape: the same call inside a transaction with a post-call check', { methods: ['installFactEmbeddings', 'transaction'] }, async e => {
  const { controller, query, census, before } = await seed(e, 'ov1 tx');
  const outcome = await e.transaction(async tx => {
    const pending = tx.installFactEmbeddings(query);
    controller.abort();
    const result = await pending;
    query.signal.throwIfAborted();
    return result;
  }).then(value => ({ value }), (error: unknown) => ({ error: (error as Error).name }));
  const after = await census();
  console.log(`[${e.kind}] OV1b`, JSON.stringify({ outcome, staleBefore: before.count, staleAfter: after.count }));
  expect({ outcome, staleAfter: after.count }).toEqual({ outcome: { error: 'AbortError' }, staleAfter: 1 });
  return { outcome, staleAfter: after.count };
});
