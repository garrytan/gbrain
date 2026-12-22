/**
 * #12473: concurrent `log_action` retries with the same `request_id` replay or return
 * `write_pending` instead of journal `idempotency_conflict` (which told callers to
 * drop `request_id` and logged duplicate actions). Strict `request_hash` mismatch
 * still refuses with `idempotency_conflict`.
 *
 * Dual-engine: runs on PGLite and PostgreSQL 16 via `testBackends()`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import * as pageMutations from '../src/core/persistence/page-mutations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { opError } from '../src/core/ops/contract.ts';
import { logAction, policyReserve } from '../src/core/ledger/store.ts';
import { caught } from './helpers/agent-envelope.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const REMOTE = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const ctxFor = (engine: BrainEngine, remote: boolean) => ({
  engine,
  config: { engine: engine.kind },
  remote,
  dryRun: false,
  sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}) as unknown as OperationContext;

const body = (out: { content: Array<{ text?: unknown }> }) => JSON.parse(out.content[0]!.text as string);

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

for (const kind of testBackends()) describe(`log_action concurrent idempotency (#12473, ${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 60_000);

  afterAll(async () => {
    if (close) await close();
    else if (engine) await engine.disconnect();
  }, 60_000);

  test('overlapping identical fresh log_action calls replay the first action instead of returning idempotency_conflict', async () => {
    const ctx = ctxFor(engine, false);
    const request_id = randomUUID();
    const input = { verb: 'cancel' as const, summary: 'Cancelled overlapping trial', counterparty: 'acme-example', estimated: true, request_id };

    const realSubmit = pageMutations.submitPageMutation;
    const call1Entered = deferred();
    const call2Entered = deferred();
    const releaseCall1 = deferred();
    const releaseCall2 = deferred();
    let seen = 0;

    const spy = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seen;
      if (idx === 1) {
        call1Entered.resolve();
        await releaseCall1.promise;
        return realSubmit(c, req);
      }
      if (idx === 2) {
        call2Entered.resolve();
        await releaseCall2.promise;
        return realSubmit(c, req);
      }
      return realSubmit(c, req);
    });

    try {
      const p1 = logAction(ctx, input, new Date('2026-06-18T12:00:00.000Z'));
      await call1Entered.promise;
      const p2 = logAction(ctx, input, new Date('2026-06-18T12:00:00.050Z'));
      await call2Entered.promise;

      releaseCall1.resolve();
      const r1 = await p1;
      releaseCall2.resolve();
      const r2 = await p2;

      expect(r1.replayed).toBe(false);
      expect(r2.replayed).toBe(true);
      expect(r2.action_id).toBe(r1.action_id);

      const rows = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE type = 'agent_action' AND frontmatter->>'request_id' = $1`,
        [request_id],
      );
      expect(rows.map(r => r.slug)).toEqual([r1.action_id]);
    } finally {
      spy.mockRestore();
    }
  });

  test('overlapping retry with same request_id while first write is still publishing returns write_pending', async () => {
    const ctx = ctxFor(engine, false);
    const request_id = randomUUID();
    const input = { verb: 'send' as const, summary: 'Sent concurrent notice', counterparty: 'acme-example', estimated: true, request_id };

    const realSubmit = pageMutations.submitPageMutation;
    const call1Entered = deferred();
    const call2Entered = deferred();
    const releaseCall1 = deferred();
    const releaseCall2 = deferred();
    let seen = 0;

    const spy = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seen;
      if (idx === 1) {
        call1Entered.resolve();
        await releaseCall1.promise;
        return realSubmit(c, req);
      }
      if (idx === 2) {
        call2Entered.resolve();
        await releaseCall2.promise;
        return realSubmit(c, req);
      }
      return realSubmit(c, req);
    });

    let firstSlug = '';
    try {
      const p1 = logAction(ctx, input, new Date('2026-06-18T12:01:00.000Z'));
      await call1Entered.promise;
      const p2 = logAction(ctx, input, new Date('2026-06-18T12:01:00.050Z'));
      await call2Entered.promise;

      releaseCall1.resolve();
      const r1 = await p1;
      firstSlug = r1.action_id;

      // Simulate Call 1 still publishing in persistence_requests when Call 2 hits admission & re-checks priorWrite.
      await engine.executeRaw(`UPDATE persistence_requests SET state = 'running' WHERE slug = $1`, [firstSlug]);
      releaseCall2.resolve();
      const err = await caught(() => p2) as { code: string; detail?: string };
      expect(err.code).toBe('write_pending');
      expect(err.detail).toBe(`request_id=${request_id}`);
    } finally {
      spy.mockRestore();
      if (firstSlug) {
        await engine.executeRaw(`UPDATE persistence_requests SET state = 'committed' WHERE slug = $1`, [firstSlug]);
      }
    }
  });

  test('overlapping calls with same request_id but different payload still refuse with ledger idempotency_conflict', async () => {
    const ctx = ctxFor(engine, false);
    const request_id = randomUUID();
    const input1 = { verb: 'spend' as const, summary: 'Bought cables', counterparty: 'acme-example', spent: 15, currency: 'USD', estimated: true, request_id };
    const input2 = { verb: 'spend' as const, summary: 'Bought cables', counterparty: 'acme-example', spent: 95, currency: 'USD', estimated: true, request_id };

    const realSubmit = pageMutations.submitPageMutation;
    const call1Entered = deferred();
    const call2Entered = deferred();
    const releaseCall1 = deferred();
    const releaseCall2 = deferred();
    let seen = 0;

    const spy = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seen;
      if (idx === 1) {
        call1Entered.resolve();
        await releaseCall1.promise;
        return realSubmit(c, req);
      }
      if (idx === 2) {
        call2Entered.resolve();
        await releaseCall2.promise;
        return realSubmit(c, req);
      }
      return realSubmit(c, req);
    });

    try {
      const p1 = logAction(ctx, input1, new Date('2026-06-18T12:02:00.000Z'));
      await call1Entered.promise;
      const p2 = logAction(ctx, input2, new Date('2026-06-18T12:02:00.050Z'));
      await call2Entered.promise;

      releaseCall1.resolve();
      const r1 = await p1;
      releaseCall2.resolve();
      const err = await caught(() => p2) as { code: string; message: string; suggestion?: string };
      expect(err.code).toBe('idempotency_conflict');
      expect(err.message).toContain(request_id);
      expect(err.message).toContain(r1.action_id);
      expect(err.suggestion).not.toContain('without one');

      const page = await engine.getPage(r1.action_id, { sourceId: 'default' });
      expect((page!.frontmatter.money as Record<string, unknown>).spent).toBe(15);
    } finally {
      spy.mockRestore();
    }
  });

  test('overlapping policy_reserve settle retries replay cleanly across both write-race and read-after-commit windows, while conflicting settle payload refuses', async () => {
    const ctx = ctxFor(engine, false);

    // Window A: both settle calls read the reservation while proposed, then race on writeAction with different timestamps.
    const resA = await policyReserve(ctx, { verb: 'spend', amount: { amount: 25, currency: 'USD' }, merchant: 'acme-example', summary: 'Cloud tools' });
    const settleRidA = randomUUID();
    const settleInputA = { verb: 'spend' as const, action_id: resA.reservation!.action_id, status: 'done' as const, spent: 25, currency: 'USD', estimated: true, request_id: settleRidA };

    const realSubmit = pageMutations.submitPageMutation;
    const c1 = deferred();
    const c2 = deferred();
    const r1Gate = deferred();
    const r2Gate = deferred();
    let seen = 0;

    const spy = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seen;
      if (idx === 1) { c1.resolve(); await r1Gate.promise; return realSubmit(c, req); }
      if (idx === 2) { c2.resolve(); await r2Gate.promise; return realSubmit(c, req); }
      return realSubmit(c, req);
    });

    try {
      const p1 = logAction(ctx, settleInputA, new Date('2026-06-18T12:03:00.000Z'));
      await c1.promise;
      const p2 = logAction(ctx, settleInputA, new Date('2026-06-18T12:03:00.050Z'));
      await c2.promise;

      r1Gate.resolve();
      const s1 = await p1;
      r2Gate.resolve();
      const s2 = await p2;

      expect(s1.replayed).toBe(false);
      expect(s1.settled_hold).toBe(true);
      expect(s2.replayed).toBe(true);
      expect(s2.action_id).toBe(resA.reservation!.action_id);
      expect(s2.status).toBe('done');
    } finally {
      spy.mockRestore();
    }

    // Window B: Call 1 settles and commits AFTER Call 2 passes initial priorWrite but BEFORE Call 2 reads existing page.
    const resB = await policyReserve(ctx, { verb: 'spend', amount: { amount: 18, currency: 'USD' }, merchant: 'acme-example', summary: 'Domain renewal' });
    const settleRidB = randomUUID();
    const settleInputB = { verb: 'spend' as const, action_id: resB.reservation!.action_id, status: 'done' as const, spent: 18, currency: 'USD', estimated: true, request_id: settleRidB };

    const origGetPage = engine.getPage.bind(engine);
    const call2AboutToRead = deferred();
    const releaseCall2Read = deferred();
    let intercepted = false;
    const getPageSpy = spyOn(engine, 'getPage').mockImplementation(async (slug, opts) => {
      if (!intercepted && slug === resB.reservation!.action_id) {
        intercepted = true;
        call2AboutToRead.resolve();
        await releaseCall2Read.promise;
      }
      return origGetPage(slug, opts);
    });

    try {
      const p2 = logAction(ctx, settleInputB, new Date('2026-06-18T12:04:00.050Z'));
      await call2AboutToRead.promise;
      const s1 = await logAction(ctx, settleInputB, new Date('2026-06-18T12:04:00.000Z'));
      releaseCall2Read.resolve();
      const s2 = await p2;

      expect(s1.replayed).toBe(false);
      expect(s1.settled_hold).toBe(true);
      expect(s2.replayed).toBe(true);
      expect(s2.action_id).toBe(resB.reservation!.action_id);
      expect(s2.status).toBe('done');
    } finally {
      getPageSpy.mockRestore();
    }

    // Conflicting settle payload with the same request_id still refuses with idempotency_conflict.
    const conflict = await caught(() => logAction(ctx, { ...settleInputB, spent: 99 })) as { code: string };
    expect(conflict.code).toBe('idempotency_conflict');
  });

  test('Call-1-failed-before-commit window: replays Call 1 terminal failure when admitted-then-failed, and commits Call 2 cleanly when Call 1 failed before admission', async () => {
    const ctx = ctxFor(engine, false);
    const realSubmit = pageMutations.submitPageMutation;

    // Subcase A: Call 1 admitted its write request then failed before commit (state='failed', error_code='storage_error').
    const ridFailed = randomUUID();
    const inputFailed = { verb: 'book' as const, summary: 'Flight hold failed before commit', counterparty: 'acme-example', estimated: true, request_id: ridFailed };
    const c1 = deferred();
    const c2 = deferred();
    const r1Gate = deferred();
    const r2Gate = deferred();
    let seen = 0;
    const spyA = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seen;
      if (idx === 1) { c1.resolve(); await r1Gate.promise; return realSubmit(c, req); }
      if (idx === 2) { c2.resolve(); await r2Gate.promise; return realSubmit(c, req); }
      return realSubmit(c, req);
    });

    try {
      const p1 = logAction(ctx, inputFailed, new Date('2026-06-18T12:05:00.000Z'));
      await c1.promise;
      const p2 = logAction(ctx, inputFailed, new Date('2026-06-18T12:05:00.050Z'));
      await c2.promise;

      r1Gate.resolve();
      const r1 = await p1;
      // Simulate Call 1 having failed before commit: persistence_requests row is terminal failed and no committed page exists.
      await engine.executeRaw(`UPDATE persistence_requests SET state = 'failed', error_code = 'storage_error', error_message = 'disk full' WHERE slug = $1`, [r1.action_id]);
      await engine.executeRaw(`DELETE FROM pages WHERE slug = $1`, [r1.action_id]);

      r2Gate.resolve();
      const err = await caught(() => p2) as { code: string; message: string };
      expect(err.code).toBe('storage_error');
      expect(err.message).toContain('disk full');

      const pagesAfter = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE type = 'agent_action' AND frontmatter->>'request_id' = $1`,
        [ridFailed],
      );
      expect(pagesAfter).toEqual([]);
    } finally {
      spyA.mockRestore();
    }

    // Subcase B: Call 1 fails BEFORE admission (no persistence_requests row committed); Call 2 writes cleanly.
    const ridPreAdmit = randomUUID();
    const inputPreAdmit = { verb: 'book' as const, summary: 'Hotel retry after pre-admit failure', counterparty: 'acme-example', estimated: true, request_id: ridPreAdmit };
    const b1 = deferred();
    const b2 = deferred();
    const br1 = deferred();
    const br2 = deferred();
    let seenB = 0;
    const spyB = spyOn(pageMutations, 'submitPageMutation').mockImplementation(async (c, req) => {
      const idx = ++seenB;
      if (idx === 1) {
        b1.resolve();
        await br1.promise;
        throw opError('storage_error', 'transient pre-admission failure', 'Retry.');
      }
      if (idx === 2) {
        b2.resolve();
        await br2.promise;
        return realSubmit(c, req);
      }
      return realSubmit(c, req);
    });

    try {
      const p1 = logAction(ctx, inputPreAdmit, new Date('2026-06-18T12:06:00.000Z'));
      await b1.promise;
      const p2 = logAction(ctx, inputPreAdmit, new Date('2026-06-18T12:06:00.050Z'));
      await b2.promise;

      br1.resolve();
      const err1 = await caught(() => p1) as { code: string };
      expect(err1.code).toBe('storage_error');

      br2.resolve();
      const r2 = await p2;
      expect(r2.replayed).toBe(false);

      const pagesAfter = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE type = 'agent_action' AND frontmatter->>'request_id' = $1`,
        [ridPreAdmit],
      );
      expect(pagesAfter.map(r => r.slug)).toEqual([r2.action_id]);
    } finally {
      spyB.mockRestore();
    }
  });

  test('parallel MCP log_action burst with identical request_id produces zero idempotency_conflict and exactly one stored action', async () => {
    const request_id = randomUUID();
    const args = { verb: 'cancel', summary: 'Parallel burst cancel', counterparty: 'acme-example', estimated: true, request_id };
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        new Promise<Awaited<ReturnType<typeof dispatchToolCall>>>((resolve) =>
          setTimeout(() => resolve(dispatchToolCall(engine, 'log_action', args, REMOTE)), i * 2),
        ),
      ),
    );

    const actionIds = new Set<string>();
    for (const out of results) {
      const parsed = body(out);
      if (out.isError) {
        expect(parsed.code).toBe('write_pending');
      } else {
        expect(typeof parsed.action_id).toBe('string');
        actionIds.add(parsed.action_id);
      }
    }
    expect(actionIds.size).toBe(1);

    const rows = await engine.executeRaw<{ slug: string }>(
      `SELECT slug FROM pages WHERE type = 'agent_action' AND frontmatter->>'request_id' = $1`,
      [request_id],
    );
    expect(rows.length).toBe(1);
    expect(actionIds.has(rows[0]!.slug)).toBe(true);
  });
});
