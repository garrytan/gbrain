/**
 * put_pages stops on an engine capability refusal instead of reporting it as one page's error.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: when a typed engine member a page's preparation calls refuses with `engine_capability_missing`, the batch
 *    throws that refusal (naming the member) and admits nothing; no receipt carries it as a per-page result.
 *  - Regression: persistence/page-batch.ts `preparePages` stored every OperationError a page's preparation threw as that
 *    page's refusal, so on a Rust brain the next unserved member came back as a page result (a "page failed" receipt
 *    with `next: fix_pages`) rather than the stop it is.
 *  - Why existing coverage misses it: PGLite and Postgres serve every member, so no batch test ever saw the refusal.
 *  - Seam: one typed member of a real PGLite engine refuses, through `spyOn` (restored in `finally`); everything else is
 *    the real operation.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitPageMutations } from '../src/core/persistence/page-batch.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const putPages = operations.find(op => op.name === 'put_pages')!;
let engine: PGLiteEngine;

const ctx = (): OperationContext => ({
  engine, config: { engine: 'pglite', embedding_disabled: true } as any,
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
} as OperationContext);
const page = (slug: string) => ({ slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\nBody text.\n` });
const requestCount = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests'))[0]!.n);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
beforeEach(async () => { await disposePersistenceConsumer(engine); await resetPgliteState(engine); });

describe('put_pages on an engine that refuses a typed member', () => {
  test('throws the capability refusal, names the member, and admits no page', async () => {
    let refused = 0;
    const spy = spyOn(engine, 'readAdmissionSource').mockImplementation(async () => {
      refused++;
      throw capabilityMissing('persistence_journal', 'readAdmissionSource');
    });
    let outcome: unknown;
    try {
      outcome = await putPages.handler(ctx(), { request_id: randomUUID(), pages: [page('notes/refused-a'), page('notes/refused-b')] })
        .then(receipt => ({ receipt }), (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));
    } finally {
      spy.mockRestore();
    }
    expect(refused).toBeGreaterThan(0);
    expect(outcome).toEqual({ code: 'engine_capability_missing', message: expect.stringContaining('readAdmissionSource') });
    expect(await requestCount()).toBe(0);
  });

  // The batched page mutations (enrichment's writes) settle each entry on its own; a refusal is still not one entry's fault.
  test('submitPageMutations throws the capability refusal from a preparation, names the member, and admits no page', async () => {
    let refused = 0;
    const spy = spyOn(engine, 'readAdmissionSource').mockImplementation(async () => {
      refused++;
      throw capabilityMissing('persistence_journal', 'readAdmissionSource');
    });
    let outcome: unknown;
    try {
      outcome = await submitPageMutations(ctx(), [
        { operation: 'put_page', params: page('notes/mutation-a') },
        { operation: 'put_page', params: page('notes/mutation-b') },
      ]).then(entries => ({ entries }), (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));
    } finally {
      spy.mockRestore();
    }
    expect(refused).toBeGreaterThan(0);
    expect(outcome).toEqual({ code: 'engine_capability_missing', message: expect.stringContaining('readAdmissionSource') });
    expect(await requestCount()).toBe(0);
  });

  test('submitPageMutations still settles an ordinary refusal as that entry\'s error and admits the other entry', async () => {
    const entries = await submitPageMutations({ ...ctx(), remote: false } as OperationContext, [
      { operation: 'put_page', params: page('notes/mutation-ok') },
      { operation: 'add_timeline_entry', params: { slug: 'notes/mutation-missing', date: '2026-01-01', summary: 'Nothing to attach to.' } },
    ]);
    expect(entries.map(entry => 'error' in entry ? 'error' : 'response')).toEqual(['response', 'error']);
    expect(await requestCount()).toBe(1);
  });
});
