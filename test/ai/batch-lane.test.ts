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
import { BudgetTracker } from '../../src/core/budget/budget-tracker.ts';
import { ANTHROPIC_BATCH_MULT, canonicalLookup, pricingForRoute } from '../../src/core/model-pricing.ts';
import { AnthropicBatches, BatchProviderError, type BatchRequest, type ProviderBatch, type ProviderResult, type ProviderResultLine } from '../../src/core/ai/batch/anthropic-batches.ts';
import { openBatchLane, pickupBatches, worstCaseBatchUsd, settledBatchUsd, type BatchLane } from '../../src/core/ai/batch/lane.ts';
import * as ledger from '../../src/core/ai/batch/ledger.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
let engine: PGLiteEngine;

class FakeBatches extends AnthropicBatches {
  calls: string[] = [];
  created: BatchRequest[][] = [];
  status = new Map<string, ProviderBatch>();
  resultsFor = new Map<string, ProviderResultLine[]>();
  createError: Error | null = null;
  countError = false;
  deleted: string[] = [];
  constructor() { super('sk-test'); }
  override async create(requests: readonly BatchRequest[]): Promise<ProviderBatch> {
    this.calls.push('create');
    const id = `msgbatch_${this.created.length}`;
    this.created.push([...requests]);
    const batch: ProviderBatch = { id, processing_status: 'in_progress', created_at: new Date().toISOString(),
      request_counts: { processing: requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 } };
    this.status.set(id, batch);
    if (this.createError) throw this.createError;
    return batch;
  }
  override async retrieve(id: string): Promise<ProviderBatch> { this.calls.push('retrieve'); return this.status.get(id)!; }
  override async list(): Promise<ProviderBatch[]> { this.calls.push('list'); return [...this.status.values()].reverse(); }
  override async results(id: string): Promise<ProviderResultLine[]> { this.calls.push('results'); return this.resultsFor.get(id) ?? []; }
  override async cancel(id: string): Promise<ProviderBatch> { this.calls.push('cancel'); return this.status.get(id)!; }
  override async delete(id: string): Promise<void> { this.calls.push('delete'); this.deleted.push(id); }
  override async countTokens(): Promise<number> { this.calls.push('count'); if (this.countError) throw new BatchProviderError(500, 'api_error'); return 50; }
  end(id: string, answer: (r: BatchRequest) => ProviderResult): void {
    const reqs = this.created[Number(id.split('_')[1])]!;
    this.status.set(id, { ...this.status.get(id)!, processing_status: 'ended', ended_at: new Date().toISOString(),
      request_counts: { processing: 0, succeeded: reqs.length, errored: 0, canceled: 0, expired: 0 } });
    this.resultsFor.set(id, reqs.map(r => ({ custom_id: r.custom_id, result: answer(r) })).reverse());
  }
}

const message = (text: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text }],
  stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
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
