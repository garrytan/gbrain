/**
 * The opt-in Anthropic batch lane (#9820): capture, submit, pickup and replay.
 *
 * Protects: capture and replay never reach the network, the budget tracker or
 * usage records; a replayed answer equals the normal route's ChatResult; the
 * submit order is recheck, bound, hold, POST (an item dropped by the recheck
 * causes zero network calls); holds are at the batch rate; custom ids carry
 * the batch's full 128-bit id; an unconfirmed submission is never resent and
 * is adopted only on an exact id match; results are mapped by id, a stray or
 * missing id quarantines the batch; a discarded item never takes its text;
 * private input needs a grant bound to the source incarnation; capture never
 * changes the transport of an interactive call.
 * Fails when: any of those contracts regresses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { chat, configureGateway, resetGateway, type ChatOpts } from '../../src/core/ai/gateway.ts';
import { BudgetTracker, parsePricingOverrides } from '../../src/core/budget/budget-tracker.ts';
import { ANTHROPIC_BATCH_MULT, canonicalLookup, pricingForRoute } from '../../src/core/model-pricing.ts';
import { FakeBatches, anthropicMessage } from '../helpers/fake-anthropic-batches.ts';
import { MAX_BATCH_ATTEMPTS, openBatchLane, pickupBatches, releaseBatch, worstCaseBatchUsd, settledBatchUsd, type BatchLane } from '../../src/core/ai/batch/lane.ts';
import { BatchProviderError, BatchScopeRefused } from '../../src/core/ai/batch/anthropic-batches.ts';
import * as ledger from '../../src/core/ai/batch/ledger.ts';
import { registerChatUsageSink, type ChatUsageRecord } from '../../src/core/ai/chat-usage.ts';
import { withAIInvocationGuard, type AIInvocationGuard } from '../../src/core/ai/invocation-guard.ts';
import { reserve, settle as settleSpendHold } from '../../src/core/minions/budget-meter.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
let engine: PGLiteEngine;

const message = anthropicMessage;
const opts = (text: string): ChatOpts => ({ model: MODEL, system: 'Extract atoms.', messages: [{ role: 'user', content: text }], maxTokens: 200 });
const page = (key: string) => ({ kind: 'page' as const, key });
const tracker = (cap = 1) => new BudgetTracker({ maxCostUsd: cap, label: 'test.batch', auditPath: join(mkdtempSync(join(tmpdir(), 'batch-')), 'a.jsonl') });

let fake: FakeBatches;
async function lane(t: BudgetTracker | null = tracker(), extra: Record<string, unknown> = {}): Promise<BatchLane> {
  const opened = await openBatchLane(engine, { phase: 'extract_atoms', sourceId: 'default', model: MODEL, tracker: t, deps: { transport: () => fake }, ...extra });
  if ('unavailable' in opened) throw new Error(opened.unavailable);
  return opened;
}
const allow = async () => true;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60000);
afterAll(async () => { await engine.disconnect(); resetGateway(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  resetGateway();
  configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
  fake = new FakeBatches();
});

describe('batch pricing', () => {
  test('the batch route halves every rate, long-prompt tier included', () => {
    const row = canonicalLookup(MODEL)!;
    const half = pricingForRoute(row, 'batch');
    expect(half.input).toBeCloseTo(row.input * ANTHROPIC_BATCH_MULT);
    expect(half.output).toBeCloseTo(row.output * ANTHROPIC_BATCH_MULT);
    expect(half.cache_read).toBeCloseTo(row.cache_read! * ANTHROPIC_BATCH_MULT);
    if (row.long_prompt) expect(half.long_prompt!.input).toBeCloseTo(row.long_prompt.input * ANTHROPIC_BATCH_MULT);
    expect(pricingForRoute(row, 'sync')).toBe(row);
  });

  test('the worst case prices the whole bound at the cache-write rate when the request caches, plus the full output cap', () => {
    const row = pricingForRoute(canonicalLookup(MODEL)!, 'batch');
    const plain = worstCaseBatchUsd(MODEL, { max_tokens: 100 }, 1000)!;
    expect(plain).toBeCloseTo((1000 * row.input + 100 * row.output) / 1e6);
    const cached = worstCaseBatchUsd(MODEL, { max_tokens: 100, system: [{ cache_control: { type: 'ephemeral', ttl: '1h' } }] }, 1000)!;
    expect(cached).toBeCloseTo((1000 * row.input * 2 + 100 * row.output) / 1e6);
    expect(settledBatchUsd(MODEL, { input_tokens: 1000, output_tokens: 100 })).toBeCloseTo((1000 * row.input + 100 * row.output) / 1e6);
  });
});

describe('capture, submit, pickup, replay', () => {
  test('a whole round trip: capture spends nothing, submit holds at the batch rate, pickup settles and deletes, replay equals the normal route', async () => {
    const t = tracker();
    const first = await lane(t);
    expect(await first.chat(page('1'), opts('page one'), { private: false })).toEqual({ kind: 'pending' });
    expect(fake.calls).toEqual([]);
    expect(t.totalSpent).toBe(0);

    const report = await first.submit(allow);
    expect(report.submitted).toBe(1);
    expect(fake.calls).toEqual(['count', 'create']);
    const [req] = fake.created[0]!;
    expect(req!.custom_id).toMatch(/^gb-[0-9a-f]{32}-0$/);
    expect(req!.params).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 200 });
    expect(report.reserved_usd).toBeCloseTo(worstCaseBatchUsd(MODEL, req!.params, 50)!);
    const [batch] = await ledger.listBatches(engine);
    expect(batch).toMatchObject({ state: 'in_progress', provider_batch_id: 'msgbatch_0', request_count: 1 });

    // A second run before the batch ends: the same request is pending again, nothing new is sent.
    const second = await lane();
    expect(await second.chat(page('1'), opts('page one'), { private: false })).toEqual({ kind: 'pending' });
    expect((await second.submit(allow)).submitted).toBe(0);

    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    const picked = await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    expect(picked).toMatchObject({ collected: 1, deleted: 1, answers_stored: 1, quarantined: 0 });
    expect(fake.deleted).toEqual(['msgbatch_0']);
    expect((await ledger.listBatches(engine))[0]!.settled_usd).toBeCloseTo(settledBatchUsd(MODEL, message('[]').usage));

    // Replay under a $0 cap: the stored answer applies and adds zero spend.
    const zero = tracker(0);
    const third = await lane(zero);
    const before = fake.calls.length;
    const replay = await third.chat(page('1'), opts('page one'), { private: false });
    expect(replay.kind).toBe('answer');
    if (replay.kind !== 'answer') return;
    expect(fake.calls.length).toBe(before);
    expect(zero.totalSpent).toBe(0);
    expect(replay.result).toMatchObject({ text: '[]', stopReason: 'end', model: MODEL, usage: { input_tokens: 50, output_tokens: 5 } });
    await third.applied(replay.itemId, null);
    const [item] = await ledger.itemsInState(engine, 'extract_atoms', 'default', ['applied']);
    expect(item!.result_body).toBeNull();
  });

  test('an edited input is a new request, never answered with the old text', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('version one'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    const next = await lane();
    expect(await next.chat(page('1'), opts('version two'), { private: false })).toEqual({ kind: 'pending' });
  });

  test('the recheck runs before any network call: a dropped item is never counted or sent', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('opted out'), { private: false });
    const report = await l.submit(async () => false);
    expect(report).toMatchObject({ dropped_recheck: 1, submitted: 0 });
    expect(fake.calls).toEqual([]);
  });

  test('counting unavailable reserves the model\'s enforced input ceiling', async () => {
    fake.countError = true;
    const l = await lane(tracker(1000));
    await l.chat(page('1'), opts('dense'), { private: false });
    const report = await l.submit(allow);
    const { resolveChatContextTokens } = await import('../../src/core/ai/model-resolver.ts');
    expect(report.reserved_usd).toBeCloseTo(worstCaseBatchUsd(MODEL, fake.created[0]![0]!.params, resolveChatContextTokens(MODEL)!)!);
  });

  test('holds stop at the cap: what does not fit stays unsent', async () => {
    const one = worstCaseBatchUsd(MODEL, { max_tokens: 200 }, 50)!;
    const l = await lane(tracker(one * 1.5));
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    const report = await l.submit(allow);
    expect(report).toMatchObject({ submitted: 1, budget_stopped: 1 });
  });
});

describe('unconfirmed submissions and results', () => {
  test('a send that never confirms is held, never resent, and adopted only on an exact id match', async () => {
    fake.createError = new Error('socket hang up');
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    const report = await l.submit(allow);
    expect(report.unknown_submission).toBe(1);
    expect((await ledger.listBatches(engine))[0]!.state).toBe('unknown_submission');
    fake.createError = null;
    const again = await lane();
    expect(await again.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'pending' });
    expect((await again.submit(allow)).submitted).toBe(0);

    // Another ended batch with the same request count but different ids is never adopted.
    fake.created.push([{ custom_id: 'gb-ffffffffffffffffffffffffffffffff-0', params: {} }]);
    fake.status.set('msgbatch_1', { id: 'msgbatch_1', processing_status: 'in_progress', created_at: new Date().toISOString(), request_counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 } });
    fake.end('msgbatch_1', () => ({ type: 'succeeded', message: message('[]') }));
    let picked = await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    expect(picked.unknown_adopted).toBe(0);
    expect((await ledger.listBatches(engine))[0]!.state).toBe('unknown_submission');

    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    picked = await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    expect(picked).toMatchObject({ unknown_adopted: 1, answers_stored: 1, deleted: 1 });
    expect(fake.deleted).toEqual(['msgbatch_0']);
  });

  test('a result for an unknown id, or a missing id, quarantines the batch: nothing applied or deleted', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    fake.resultsFor.set('msgbatch_0', fake.resultsFor.get('msgbatch_0')!.slice(0, 1));
    const picked = await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    expect(picked).toMatchObject({ quarantined: 1, answers_stored: 0, deleted: 0 });
    expect((await ledger.listBatches(engine))[0]!.state).toBe('quarantined');
  });

  test('a member discarded after the send never takes its text; the other member applies and billing settles', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    await l.submit(allow);
    expect(await ledger.discardOrigin(engine, 'default', page('1'))).toBe(1);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    const picked = await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    expect(picked).toMatchObject({ answers_stored: 1, discarded: 1, deleted: 1 });
    expect(picked.settled_usd).toBeCloseTo(2 * settledBatchUsd(MODEL, message('[]').usage));
    const discarded = await ledger.itemsInState(engine, 'extract_atoms', 'default', ['discarded']);
    expect(discarded.map(i => [i.origin_key, i.result_body])).toEqual([['1', null]]);
  });

  test('a configuration error sends the item to the normal route; a retryable error twice does too', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', r => r.params.messages && JSON.stringify(r.params).includes('"a"')
      ? { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error' } } }
      : { type: 'errored', error: { type: 'error', error: { type: 'overloaded_error' } } });
    await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    const next = await lane();
    expect(await next.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'sync', reason: 'item_returns_to_normal_route' });
    expect(await next.chat(page('2'), opts('b'), { private: false })).toEqual({ kind: 'pending' });
    await next.submit(allow);
    fake.end('msgbatch_1', () => ({ type: 'errored', error: { type: 'error', error: { type: 'api_error' } } }));
    await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
    const third = await lane();
    expect(await third.chat(page('2'), opts('b'), { private: false })).toEqual({ kind: 'sync', reason: 'item_returns_to_normal_route' });
  });
});

describe('exits for batches that cannot finish', () => {
  const deps = () => ({ transport: () => fake });
  const pickup = () => pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: deps() });

  test('a send Anthropic never received is released once the provider window has passed: its request is asked again and its hold is freed', async () => {
    fake.createError = new Error('connect ECONNREFUSED');
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.submit(allow);
    fake.status.clear();
    fake.createError = null;
    expect((await pickup()).unknown_released).toBe(0);
    expect((await ledger.listBatches(engine))[0]!.state).toBe('unknown_submission');
    await engine.executeRaw(`UPDATE model_batches SET created_at = now() - interval '26 hours'`);
    expect((await pickup()).unknown_released).toBe(1);
    expect((await ledger.listBatches(engine))[0]!.state).toBe('failed');
    expect(await ledger.heldUsd(engine, 'default')).toBe(0);
    const again = await lane();
    expect(await again.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'pending' });
    expect(again.capturedCount).toBe(1);
  });

  test('reconciliation pages back past newer batches to the one it sent', async () => {
    fake.createError = new Error('socket hang up');
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.submit(allow);
    fake.createError = null;
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    for (const n of [1, 2, 3]) {
      fake.status.set(`msgbatch_x${n}`, { id: `msgbatch_x${n}`, processing_status: 'in_progress', created_at: new Date().toISOString(), request_counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 } });
    }
    fake.pageSize = 2;
    expect(await pickup()).toMatchObject({ unknown_adopted: 1, answers_stored: 1, deleted: 1 });
  });

  test('gbrain batch release previews, then frees a quarantined batch: deleted at Anthropic, its request asked again, its hold freed', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    fake.resultsFor.set('msgbatch_0', []);
    await pickup();
    const [b] = await ledger.listBatches(engine);
    expect(b!.state).toBe('quarantined');
    expect(await releaseBatch(engine, b!.id, { apply: false, deps: deps() })).toMatchObject({ ok: true, applied: false, requests: 1 });
    expect((await ledger.listBatches(engine))[0]!.state).toBe('quarantined');
    expect(fake.deleted).toEqual([]);
    expect(await releaseBatch(engine, b!.id, { apply: true, deps: deps() })).toMatchObject({ ok: true, applied: true });
    expect(fake.deleted).toEqual(['msgbatch_0']);
    expect((await ledger.listBatches(engine))[0]!.state).toBe('failed');
    expect(await ledger.heldUsd(engine, 'default')).toBe(0);
    expect((await ledger.itemsInState(engine, 'extract_atoms', 'default', ['queued'])).length).toBe(1);
    expect((await releaseBatch(engine, b!.id, { apply: true, deps: deps() })).ok).toBe(false);
  });

  test('a send Anthropic refuses outright counts as an attempt, so the request reaches the normal route instead of being asked forever', async () => {
    fake.createError = new BatchProviderError(400, 'invalid_request_error');
    for (let n = 0; n < MAX_BATCH_ATTEMPTS; n++) {
      const l = await lane();
      expect(await l.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'pending' });
      expect((await l.submit(allow)).refused).toContain('400');
    }
    const last = await lane();
    expect(await last.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'sync', reason: 'item_returns_to_normal_route' });
  });

  test('a key refused at token counting is handled like a refused send: counted, so the request reaches the normal route', async () => {
    fake.countRefused = true;
    fake.createError = new BatchScopeRefused(403);
    for (let n = 0; n < MAX_BATCH_ATTEMPTS; n++) {
      const l = await lane();
      expect(await l.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'pending' });
      expect((await l.submit(allow)).refused).toContain('403');
    }
    const last = await lane();
    expect(await last.chat(page('1'), opts('a'), { private: false })).toEqual({ kind: 'sync', reason: 'item_returns_to_normal_route' });
  });

  test('a key refused while deleting keeps the batch collected', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    fake.deleteError = new BatchScopeRefused(403);
    expect(await pickup()).toMatchObject({ collected: 1, held_scope: 1, deleted: 0 });
    expect((await ledger.listBatches(engine))[0]!.state).toBe('collected');
  });
});

describe('privacy and eligibility', () => {
  test('private input batches only with a grant bound to the current source incarnation', async () => {
    let l = await lane();
    expect(await l.chat(page('1'), opts('private'), { private: true })).toEqual({ kind: 'sync', reason: 'private_source_without_grant' });
    const incarnation = (await ledger.sourceIncarnation(engine, 'default'))!;
    await ledger.setSourceGrant(engine, 'default', incarnation, 1);
    l = await lane();
    expect(await l.chat(page('1'), opts('private'), { private: true })).toEqual({ kind: 'pending' });
    // The source is recreated under the same id: the old grant no longer counts.
    await engine.executeRaw(`UPDATE sources SET incarnation = gen_random_uuid() WHERE id = 'default'`);
    expect(await ledger.hasSourceGrant(engine, 'default')).toBe(false);
    l = await lane();
    expect(await l.chat(page('1'), opts('private'), { private: true })).toEqual({ kind: 'sync', reason: 'private_source_without_grant' });
  });

  test('a proxy base URL, another provider or a missing key keeps the normal route', async () => {
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://proxy.example' } } as never);
    expect(await openBatchLane(engine, { phase: 'extract_atoms', sourceId: 'default', model: MODEL, tracker: null })).toMatchObject({ unavailable: expect.stringContaining('base URL') });
    configureGateway({ chat_model: MODEL, env: {} } as never);
    expect(await openBatchLane(engine, { phase: 'extract_atoms', sourceId: 'default', model: MODEL, tracker: null })).toMatchObject({ unavailable: expect.stringContaining('API key') });
    configureGateway({ chat_model: 'openai:gpt-5.4-mini', env: { OPENAI_API_KEY: 'x' } } as never);
    expect(await openBatchLane(engine, { phase: 'extract_atoms', sourceId: 'default', model: 'openai:gpt-5.4-mini', tracker: null })).toMatchObject({ unavailable: expect.stringContaining('no batch route') });
  });
});

describe('the normal route is untouched', () => {
  test('a replayed answer equals the normal route\'s ChatResult, and capture does not change an interactive call\'s transport', async () => {
    const realFetch = globalThis.fetch;
    let live = 0;
    globalThis.fetch = (async () => { live++; return Response.json(message('[{"title":"t"}]')); }) as unknown as typeof fetch;
    try {
      const sync = await chat(opts('golden'));
      const l = await lane();
      expect(await l.chat(page('1'), opts('golden'), { private: false })).toEqual({ kind: 'pending' });
      const interactive = await chat(opts('interactive'));
      expect(interactive.text).toBe('[{"title":"t"}]');
      expect(live).toBe(2);
      globalThis.fetch = realFetch;
      await l.submit(allow);
      fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[{"title":"t"}]') }));
      await pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: { transport: () => fake } });
      const replay = await (await lane()).chat(page('1'), opts('golden'), { private: false });
      expect(replay.kind).toBe('answer');
      if (replay.kind === 'answer') expect(replay.result).toEqual(sync);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('second-model review fixes (round 3)', () => {
  const deps = () => ({ transport: () => fake });
  const pickup = () => pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: deps() });
  const sendTwo = async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    await l.submit(allow);
  };

  test('a pickup that overlaps another settles nothing twice: the spend stays the sum of the attempts and the batch is deleted once', async () => {
    await sendTwo();
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    const results = fake.results.bind(fake);
    let overlapped = false;
    fake.results = async (id: string) => { if (!overlapped) { overlapped = true; await pickup(); } return results(id); };
    await pickup();
    const [b] = await ledger.listBatches(engine);
    expect(b!.state).toBe('deleted');
    expect(b!.settled_usd).toBeCloseTo(2 * settledBatchUsd(MODEL, message('[]').usage), 10);
    expect(fake.deleted).toEqual(['msgbatch_0']);
  });

  test('a batch Anthropic no longer holds (404) is released: its requests are asked again and it counts as spent at its hold', async () => {
    await sendTwo();
    fake.retrieveError = new BatchScopeRefused(404);
    expect(await pickup()).toMatchObject({ gone_released: 1, held_scope: 0 });
    const [b] = await ledger.listBatches(engine);
    expect(b!.state).toBe('failed');
    expect(b!.settled_usd).toBeCloseTo(b!.reserved_usd, 10);
    expect(await ledger.heldUsd(engine, 'default')).toBe(0);
    expect((await ledger.itemsInState(engine, 'extract_atoms', 'default', ['queued'])).length).toBe(2);
  });

  test('a delete Anthropic answers with 404 (already gone) marks the collected batch deleted', async () => {
    await sendTwo();
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    fake.deleteError = new BatchScopeRefused(404);
    expect(await pickup()).toMatchObject({ collected: 1, deleted: 1, held_scope: 0 });
    expect((await ledger.listBatches(engine))[0]!.state).toBe('deleted');
  });

  test('an open batch outlives its source: a later pickup collects it, applies nothing and deletes it at Anthropic', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('source-a', 'source-a')`);
    const opened = await openBatchLane(engine, { phase: 'extract_atoms', sourceId: 'source-a', model: MODEL, tracker: tracker(), deps: deps() });
    if ('unavailable' in opened) throw new Error(opened.unavailable);
    await opened.chat(page('1'), opts('a'), { private: false });
    await opened.submit(allow);
    await engine.executeRaw(`DELETE FROM sources WHERE id = 'source-a'`);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    expect(await pickup()).toMatchObject({ collected: 1, deleted: 1, answers_stored: 0, discarded: 1 });
    expect(fake.deleted).toEqual(['msgbatch_0']);
  });

  test('an item the recheck drops as it joins a batch is never sent', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    let checks = 0;
    const report = await l.submit(async () => ++checks === 1);
    expect(report).toMatchObject({ submitted: 0, dropped_recheck: 1 });
    expect(fake.calls).toEqual(['count']);
  });

  test('settlement writes one usage row per answered request at the batch price', async () => {
    const rows: ChatUsageRecord[] = [];
    const off = registerChatUsageSink(record => { rows.push(record); });
    try {
      await sendTwo();
      expect(rows).toEqual([]);
      fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
      await pickup();
    } finally { off(); }
    expect(rows.length).toBe(2);
    expect(rows[0]).toMatchObject({ model: MODEL, phase: 'extract_atoms', input_tokens: 50, output_tokens: 5 });
    expect(rows[0]!.cost_usd).toBeCloseTo(settledBatchUsd(MODEL, message('[]').usage), 10);
  });

  test('a spend-meter hold taken for the send is settled at the batch\'s actual cost when it is collected, not at its worst case', async () => {
    const guard: AIInvocationGuard = async call => {
      const hold = await reserve(engine, { clientId: 'client-a', capCents: null, estimatedCents: 500, estimateKnown: true, model: call.model, provider: 'anthropic' });
      return { reservationIds: [hold.reservationId], settle: usage => settleSpendHold(engine, hold.reservationId, usage ? 500 : 0, call.operation), async defer() {} };
    };
    await withAIInvocationGuard(guard, sendTwo);
    const holds = () => engine.executeRaw<{ status: string; actual_cents: number | null }>(`SELECT status, actual_cents FROM mcp_spend_reservations`);
    expect((await holds()).map(h => h.status)).toEqual(['pending']);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    await pickup();
    const [h] = await holds();
    expect(h!.status).toBe('settled');
    expect(Number(h!.actual_cents)).toBeCloseTo(Math.round(2 * settledBatchUsd(MODEL, message('[]').usage) * 1_000_000) / 10_000, 10);
  });
});

describe('read-only review fixes (round 4)', () => {
  const deps = () => ({ transport: () => fake });
  const pickup = () => pickupBatches(engine, { phase: 'extract_atoms', sourceId: 'default', deps: deps() });
  const guard: AIInvocationGuard = async call => {
    const hold = await reserve(engine, { clientId: 'client-a', capCents: null, estimatedCents: 500, estimateKnown: true, model: call.model, provider: 'anthropic' });
    return { reservationIds: [hold.reservationId], settle: usage => settleSpendHold(engine, hold.reservationId, usage ? 500 : 0, call.operation), async defer() {} };
  };
  const holds = () => engine.executeRaw<{ reservation_id: string; status: string }>(`SELECT reservation_id, status FROM mcp_spend_reservations`);

  test('each item is rechecked right before its token count: a grant revoked while counting sends nothing more', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.chat(page('2'), opts('b'), { private: false });
    const report = await l.submit(async () => !fake.calls.includes('count'));
    expect(fake.calls.filter(c => c === 'count').length).toBe(1);
    expect(fake.calls).not.toContain('create');
    expect(report).toMatchObject({ submitted: 0, dropped_recheck: 2 });
  });

  test('pickup settles at the brain\'s pricing overrides, as the send held', async () => {
    await engine.setConfig('pricing.overrides', JSON.stringify({ [MODEL]: 10 }));
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await l.submit(allow);
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    await pickup();
    const overrides = parsePricingOverrides(JSON.stringify({ [MODEL]: 10 }));
    expect((await ledger.listBatches(engine))[0]!.settled_usd).toBeCloseTo(settledBatchUsd(MODEL, message('[]').usage, overrides), 10);
  });

  test('the spend-meter holds are on the batch row before the send leaves', async () => {
    let atSend: string | null = null;
    const create = fake.create.bind(fake);
    fake.create = async requests => { atSend = (await engine.executeRaw<{ s: string | null }>(`SELECT spend_reservations AS s FROM model_batches`))[0]?.s ?? null; return create(requests); };
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await withAIInvocationGuard(guard, () => l.submit(allow));
    const [h] = await holds();
    expect(JSON.parse(atSend ?? '[]')).toEqual([h!.reservation_id]);
  });

  test('a hold left open by a stop after the batch closed settles on the next pickup', async () => {
    const l = await lane();
    await l.chat(page('1'), opts('a'), { private: false });
    await withAIInvocationGuard(guard, () => l.submit(allow));
    fake.end('msgbatch_0', () => ({ type: 'succeeded', message: message('[]') }));
    await pickup();
    const [h] = await holds();
    expect(h!.status).toBe('settled');
    await engine.executeRaw(`UPDATE mcp_spend_reservations SET status = 'pending', actual_cents = NULL`);
    await engine.executeRaw(`UPDATE model_batches SET spend_reservations = $1`, [JSON.stringify([h!.reservation_id])]);
    await pickup();
    expect((await holds())[0]!.status).toBe('settled');
    expect((await ledger.listBatches(engine))[0]!.spend_reservations).toBe('[]');
  });
});
