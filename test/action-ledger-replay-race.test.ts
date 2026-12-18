/**
 * log_action: two identical calls with one request_id that race (a client retry sent while the first call is still
 * running, or a relay that delivers a call twice) record one action, and the later call answers the first one's result
 * as a replay. Both calls can pass the replay check before either action page is admitted; the later page differs from
 * the first only in its time, so admission refused it as idempotency_conflict, whose advice (send it again with a new
 * request_id or without one) logs the action a second time. Holding the first page write until the second call reaches
 * its own makes the race deterministic. PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a retry with the same request_id is safe (log_action's description; AGENT_OPERATOR_v1 "Safe recovery").
 *  - Regression: the replay check reads the write journal once, before the action page is written.
 *  - Why existing coverage misses it: test/action-ledger.test.ts replays only after the first write is admitted.
 *  - Seam: none; spyOn wraps the page-mutation export the store already calls.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as pageMutations from '../src/core/persistence/page-mutations.ts';
import { logAction } from '../src/core/ledger/store.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ctxFor = (engine: BrainEngine) => ({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;

/** Holds the first action-page write until the second call reaches its own; the second write goes once the first is done. */
function raceActionWrites(): () => void {
  const original = pageMutations.submitPageMutation;
  let reached!: () => void;
  const secondReached = new Promise<void>(resolve => { reached = resolve; });
  let done!: () => void;
  const firstDone = new Promise<void>(resolve => { done = resolve; });
  let writes = 0;
  const spy = spyOn(pageMutations, 'submitPageMutation').mockImplementation((async (...args: Parameters<typeof original>) => {
    const slug = (args[1] as { params?: { slug?: unknown } }).params?.slug;
    if (typeof slug !== 'string' || !slug.startsWith('actions/')) return original(...args);
    if (writes++ === 0) {
      await secondReached;
      try { return await original(...args); } finally { done(); }
    }
    reached();
    await firstDone;
    return original(...args);
  }) as typeof original);
  return () => spy.mockRestore();
}

async function race<T>(calls: Array<() => Promise<T>>): Promise<PromiseSettledResult<T>[]> {
  const restore = raceActionWrites();
  try { return await Promise.allSettled(calls.map(call => call())); } finally { restore(); }
}

for (const kind of testBackends()) describe(`log_action replay race (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 60_000);
  afterAll(async () => { if (close) await close(); else if (engine) await engine.disconnect(); }, 60_000);

  const actionsFor = async (requestId: string) => (await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE slug LIKE 'actions/%' AND frontmatter->>'request_id' = $1 ORDER BY slug", [requestId])).map(r => r.slug);

  test('two identical calls racing with one request_id record one action; the later answers it as a replay', async () => {
    const ctx = ctxFor(engine);
    const input = { verb: 'cancel' as const, summary: 'Cancelled the acme-example trial', counterparty: 'acme-example', request_id: randomUUID() };
    const t0 = Date.now();
    const settled = await race([() => logAction(ctx, input, new Date(t0)), () => logAction(ctx, input, new Date(t0 + 1_500))]);
    expect(settled.map(s => s.status === 'rejected' ? (s.reason as { code?: string }).code : 'fulfilled')).toEqual(['fulfilled', 'fulfilled']);
    const [a, b] = settled.map(s => (s as PromiseFulfilledResult<Awaited<ReturnType<typeof logAction>>>).value);
    expect(b!.action_id).toBe(a!.action_id);
    expect([a!.replayed, b!.replayed].sort()).toEqual([false, true]);
    expect(await actionsFor(input.request_id)).toEqual([a!.action_id]);
  }, 60_000);

  test('a different call racing with the same request_id is still refused as idempotency_conflict, and only one action is recorded', async () => {
    const ctx = ctxFor(engine);
    const request_id = randomUUID();
    const t0 = Date.now();
    const settled = await race([
      () => logAction(ctx, { verb: 'cancel', summary: 'Cancelled the acme-example trial', request_id }, new Date(t0)),
      () => logAction(ctx, { verb: 'cancel', summary: 'Cancelled the widget-example trial', request_id }, new Date(t0 + 1_500)),
    ]);
    expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(1);
    const refused = settled.find(s => s.status === 'rejected') as PromiseRejectedResult;
    expect((refused.reason as { code?: string }).code).toBe('idempotency_conflict');
    expect(await actionsFor(request_id)).toHaveLength(1);
  }, 60_000);
});
