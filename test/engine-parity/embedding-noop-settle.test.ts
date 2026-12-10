/** Contract: a queued embedding effect whose page already carries current vectors is found by the no-op probe, matched only under the right signature and model, and settled exactly once. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { basisEmbedding, parityArms, type ParityBackend } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = 'c2000000-0000-4000-8000-000000000001';
const requestId = 'a2000000-0000-4000-8000-000000000011';

/** One request with an admitted write group; returns its journal id and the source incarnation. */
async function admit(engine: BrainEngine, backend: ParityBackend): Promise<{ request: string; incarnation: string }> {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-noop-settle']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-noop-settle']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: requestId, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-noop-settle'], items: [{
      requestId, pageId: null, slug: 'notes/settle', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  return { request: row.id, incarnation };
}

parityTest('the no-op embedding settle finds a queued effect whose page already carries current vectors and settles it once', {
  methods: ['probeNoopEmbeddingSettle', 'lockNoopEmbeddingWindow', 'readNoopEmbeddingCandidates', 'settleNoopEmbeddingRows', 'putPage', 'sealChunks',
    'setPageEmbeddingSignature', 'getPage', 'insertWriteRequestGroup'],
  timeout: 60000,
}, async (engine, backend) => {
  await engine.putPage('notes/settle', { type: 'note', title: 'Settle', compiled_truth: 'settle body', timeline: '' });
  await installChunks(engine, 'notes/settle', [chunk(0, 'settle body', { embedding: basisEmbedding(3), model: 'model-a' })]);
  await engine.setPageEmbeddingSignature('notes/settle', { signature: 'sig-a' });
  const page = (await engine.getPage('notes/settle'))!;
  const empty = await engine.probeNoopEmbeddingSettle('0');
  const { request, incarnation } = await admit(engine, backend);
  const publication = { requestId: request, revision: page.knowledge_revision!, sourceId: 'default', sourceIncarnation: incarnation, worktreeId: null,
    effects: [{ kind: 'embedding', data: { page_id: page.id } }] };
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('probeNoopEmbeddingSettle').brain.insertPublicationEffects(publication);
  else await engine.insertPublicationEffects(publication);
  const due = await engine.probeNoopEmbeddingSettle('0');
  const candidates = async (spec: { signature?: string; expectedModel?: string | null } = {}) => {
    const { newest, rows } = await engine.lockNoopEmbeddingWindow({ from: '0', limit: 50 });
    const found = await engine.readNoopEmbeddingCandidates({ hostId: host, signature: spec.signature ?? 'sig-a',
      expectedModel: spec.expectedModel === undefined ? 'model-a' : spec.expectedModel, column: 'embedding', window: rows.map(row => row.id),
      pageIds: rows.flatMap(row => row.page_id === null ? [] : [row.page_id]) });
    return { newestIsLast: newest === rows[rows.length - 1]?.id, pages: rows.map(row => row.page_id === page.id), found: found.map(c => ({ kind: c.kind, source_id: c.source_id, worktree_id: c.worktree_id, effect: c.id === rows[0]?.id })) };
  };
  const wrongSignature = await candidates({ signature: 'sig-b' });
  const wrongModel = await candidates({ expectedModel: 'model-b' });
  const noModel = await candidates({ expectedModel: null });
  const window = await candidates();
  const settle = async () => {
    const { rows } = await engine.lockNoopEmbeddingWindow({ from: '0', limit: 50 });
    return (await engine.settleNoopEmbeddingRows(rows.map(row => row.id))).map(row => row.request_id);
  };
  const settled = await settle();
  const again = await settle();
  const after = await engine.probeNoopEmbeddingSettle('0');
  const answers = { empty, due, wrongSignature, wrongModel, noModel, window, settled: settled.map(r => r === request), again, after };
  const none = { newestIsLast: true, pages: [true], found: [] };
  expect(answers).toEqual({ empty: false, due: true, wrongSignature: none, wrongModel: none, noModel: none,
    window: { newestIsLast: true, pages: [true], found: [{ kind: 'embedding', source_id: 'default', worktree_id: null, effect: true }] },
    settled: [true], again: [], after: false });
  return answers;
});

parityTest('with no embedding effect queued the no-op settle finds nothing, reads no candidates and settles nothing', {
  methods: ['probeNoopEmbeddingSettle', 'lockNoopEmbeddingWindow', 'readNoopEmbeddingCandidates', 'settleNoopEmbeddingRows'],
  timeout: 60000,
}, async (engine) => {
  const probe = await engine.probeNoopEmbeddingSettle('0');
  const { newest, rows } = await engine.lockNoopEmbeddingWindow({ from: '0', limit: 50 });
  const found = await engine.readNoopEmbeddingCandidates({ hostId: host, signature: 'sig-a', expectedModel: 'model-a', column: 'embedding', window: [], pageIds: [] });
  const settled = await engine.settleNoopEmbeddingRows([]);
  const answers = { probe, newest, rows, found, settled };
  expect(answers).toEqual({ probe: false, newest: expect.anything(), rows: [], found: [], settled: [] });
  return answers;
});
