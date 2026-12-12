/**
 * BrainEngine parity — a write made through a store a transaction returned keeps its order with the transaction's nested
 * transactions (round 23, mu-160).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a write made through a store an outer transaction returned (`chronicleStore`, `writerAdminStore`,
 *    `manualLinkStore`), from the outer flow while a nested transaction is open, runs after that nested transaction ends: it
 *    belongs to the outer transaction, so it is kept when the nested transaction rolls back.
 *  - Regression: the Rust engine ran each method of a returned store at once on the transaction's store handle, so the
 *    write landed inside the open nested transaction's savepoint and was lost when that rolled back (the call that
 *    returned the store was ordered, its methods were not).
 *  - Why existing coverage misses it: the store tests (chronicle-executor, writer-admin) call a store only outside any
 *    nested transaction.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../../src/core/chronicle/contract.ts';
import { WRITER_ADMIN_LOCK_KEY } from '../../src/core/persistence/admin-contract.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const pause = (ms = 40) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes a store from the outer transaction's handle with `acquire`, then makes `write` through it from the outer flow while a
 * nested transaction on a gate is open, lets that nested transaction throw (roll back) and commits the outer one. The write
 * is the outer transaction's own, so the engines hold it until the nested transaction ends.
 */
async function writeWhileNestedOpen<S>(engine: BrainEngine, acquire: (tx: BrainEngine) => Promise<S>, write: (store: S) => Promise<unknown>): Promise<string> {
  let outcome = 'not run';
  await engine.transaction(async (tx) => {
    const store = await acquire(tx);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nested = tx.transaction(async () => { await gate; throw new Error('drop the nested transaction'); }).catch(() => undefined);
    await pause();
    const written = write(store).then(() => 'ok', (error: unknown) => (error instanceof Error ? error.name : String(error)));
    await pause();
    release();
    await nested;
    outcome = await written;
  });
  return outcome;
}

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

describe('engine parity: a store a transaction returned, used while a nested transaction is open', () => {
  parityTest('chronicleStore: an attempt added from the outer flow is kept when the nested transaction rolls back', {
    methods: ['transaction', 'putPage', 'getPage', 'upsertChronicleRow', 'readChronicleRow', 'chronicleStore'],
  }, async (engine) => {
    await engine.putPage('meetings/store-order', { type: 'meeting', title: 'Store order', compiled_truth: 'Alice and Bob met to plan the launch. '.repeat(4), frontmatter: {} } as never);
    const page = (await engine.getPage('meetings/store-order', { sourceId: 'default' }))!;
    const w = { sourceId: 'default', pageId: Number(page.id), contentHash: String(page.content_hash), slug: 'meetings/store-order' };
    await engine.upsertChronicleRow({ ...w, extractorVersion: CHRONICLE_EXTRACTOR_VERSION, state: 'pending', reason: null, trigger: 'auto',
      principalKind: null, principalId: null, requestId: null, noExtract: false, nextAttemptAt: null });
    const key: [string, number, string, number] = [w.sourceId, w.pageId, w.contentHash, CHRONICLE_EXTRACTOR_VERSION];
    const outcome = await writeWhileNestedOpen(engine, (tx) => tx.chronicleStore(), (store) => store.addAttempt(key));
    const row = await engine.readChronicleRow({ ...w, extractorVersion: CHRONICLE_EXTRACTOR_VERSION });
    return { outcome, attempts: row?.attempts ?? null };
  });

  parityTest('writerAdminStore: the operator lock set from the outer flow is kept when the nested transaction rolls back', {
    methods: ['transaction', 'getConfig', 'writerAdminStore'],
  }, async (engine) => {
    const outcome = await writeWhileNestedOpen(engine, (tx) => tx.writerAdminStore(), (store) => store.setAdminLockValue('locked by the outer flow'));
    return { outcome, lock: await engine.getConfig(WRITER_ADMIN_LOCK_KEY) };
  });

  parityTest('manualLinkStore: a links fence row inserted from the outer flow is kept when the nested transaction rolls back', {
    methods: ['transaction', 'putPage', 'getPage', 'manualLinkStore'],
  }, async (engine) => {
    await engine.putPage('notes/store-order-from', note('From'));
    await engine.putPage('notes/store-order-to', note('To'));
    const from = Number((await engine.getPage('notes/store-order-from', { sourceId: 'default' }))!.id);
    const to = Number((await engine.getPage('notes/store-order-to', { sourceId: 'default' }))!.id);
    const outcome = await writeWhileNestedOpen(engine, (tx) => tx.manualLinkStore(),
      (store) => store.insertFenceLinks(from, 'links_fence', [{ to_page_id: to, link_type: 'mentions', context: 'outer', link_source: 'manual' }]));
    const edges = await (await engine.manualLinkStore()).fencedEdges(from, 'links_fence');
    return { outcome, edges: edges.map((edge) => ({ to: edge.to, type: edge.type, source: edge.source, context: edge.context })) };
  });
});
