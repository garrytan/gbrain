/**
 * C1 A1 (EMBER-journal-4-26): a write that a capability refusal ended answers its caller with that refusal, label included,
 * when the same process prepared it and recorded the failure.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a write whose preparation is refused with `engine_capability_missing` ends `failed` with that code and
 *    message, as before (no stored byte changes: no error_detail, no receipt change). `writeResponse` on that terminal row
 *    (through pendingAwareResponse, the page-mutation caller) rethrows the original refusal object when this process
 *    recorded the failure on the same engine, so the caller keeps its reason
 *    (capability) and detail (`member=... capability=...`). A row another process failed has no original in this process:
 *    it still answers with the rebuilt, unlabelled error (named limit).
 *  - Regression: completeWrite stores only `{ code, message }`; writeResponse rebuilt the error from the row, so the
 *    caller of a refused write on Rust saw "refused unlabelled" (no member, no capability) instead of the refusal.
 *  - Why existing coverage misses it: take-proposals.test.ts (part 8) pins the stop at admission, which journal serves;
 *    no journal case read the answer of a write that a preparation refusal ended.
 *  - Seams: the consumer's preparer throws a fixed `capabilityMissing` refusal (PGLite and Postgres never raise one; the
 *    Rust arm raises the same object). The cross-process case claims the admitted row and completes it in its own
 *    transaction, as another process's owner would. Everything else is real engines.
 */
import { expect, test } from 'bun:test';
import { parityArms } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { waitFor } from '../helpers/wait-for.ts';
import { admitWrite, claimNextWrite, completeWrite } from '../../src/core/persistence/journal.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { pendingAwareResponse, preparePageAdmission } from '../../src/core/persistence/page-mutations.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { arms, resetArm } = parityArms(testBackends());
const HOST = 'c1c1c1c1-0000-4000-8000-00000000c1a2';
const contextFor = (engine: BrainEngine) => ({ engine, remote: false, sourceId: 'default', config: { engine: engine.kind, embedding_disabled: true },
  dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;

function thrownBy(fn: () => unknown): unknown {
  try { fn(); } catch (error) { return error; }
  return undefined;
}
const label = (error: unknown) => {
  const e = error as { code?: unknown; reason?: unknown; detail?: unknown; message?: unknown } | undefined;
  return { code: e?.code ?? null, reason: e?.reason ?? null, detail: e?.detail ?? null, message: e?.message ?? null };
};

test('a write refused in preparation answers with the original refusal and its label; nothing stored changes', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const ctx = contextFor(engine);
    const { admission } = await preparePageAdmission(ctx, { operation: 'put_page', params: { slug: 'notes/refused-preparation', source_id: 'default',
      content: '---\ntype: note\ntitle: Refused preparation\n---\nA page whose preparation the engine refuses.\n' } });
    const admitted = await admitWrite(engine, admission!);
    const refusal = capabilityMissing('raw_sql', 'executeRaw');
    const errors: unknown[] = [];
    const consumer = new PersistenceConsumer(engine, ctx.config, async () => { throw refusal; },
      { hostId: HOST, pollMs: 20, renewalIntervalMs: 1_000, phaseMs: 2_000, requestsOnly: true, onError: error => errors.push(error) });
    let row: WriteRequest | null = null;
    try {
      consumer.start();
      await waitFor(async () => ['committed', 'failed', 'conflict'].includes(String((await engine.readWriteRequestById(admitted.id))?.state)),
        { timeoutMs: 20_000, label: 'the refused put settles' }).catch(error => errors.push(error));
      row = await engine.readWriteRequestById(admitted.id);
    } finally {
      await consumer.stop();
    }
    ran.push(arm.backend);
    const thrown = row ? thrownBy(() => pendingAwareResponse(ctx, row!)) : undefined;
    outcomes.push({ backend: arm.backend, outcome: {
      state: row?.state ?? null, errorCode: row?.error_code ?? null, storedMessage: row?.error_message ?? null, storedDetail: row?.error_detail ?? null,
      sameObject: thrown === refusal, answer: label(thrown), others: errors.map(String),
    } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(ran.includes('rust')).toBe(rustArmRequested());
  const message = 'This brain\'s engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.';
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: {
    state: 'failed', errorCode: 'engine_capability_missing', storedMessage: message, storedDetail: null, sameObject: true,
    answer: { code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing', message },
    others: [],
  } })));
}, 120_000);

test('a capability refusal another process recorded still answers unlabelled (named limit: the label lives in its process)', async () => {
  const ran: string[] = [];
  const outcomes: Array<{ backend: string; outcome: unknown }> = [];
  const message = 'This brain\'s engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.';
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const { admission } = await preparePageAdmission(contextFor(engine), { operation: 'put_page', params: { slug: 'notes/refused-elsewhere', source_id: 'default',
      content: '---\ntype: note\ntitle: Refused elsewhere\n---\nA page another process failed.\n' } });
    const admitted = await admitWrite(engine, admission!);
    const claimed = (await claimNextWrite(engine, HOST))!;
    expect(claimed.id).toBe(admitted.id);
    const done = await engine.transaction(tx => completeWrite(tx as never, claimed, 'failed', {}, { code: 'engine_capability_missing', message }));
    ran.push(arm.backend);
    outcomes.push({ backend: arm.backend, outcome: { state: done.state, answer: label(thrownBy(() => pendingAwareResponse(contextFor(engine), done))) } });
  }
  expect(ran).toEqual(arms().map(arm => arm.backend));
  expect(outcomes).toEqual(ran.map(backend => ({ backend, outcome: {
    state: 'failed', answer: { code: 'engine_capability_missing', reason: null, detail: null, message },
  } })));
}, 60_000);
