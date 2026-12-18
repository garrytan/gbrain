/**
 * A page embedding lease is released by the cleanup pass that SIGTERM, SIGHUP and a crash run before the process exits.
 *
 * 1. Protects: `acquirePageEmbeddingLease` registers its lease with process-cleanup.ts and takes none once the exit
 *    path's cleanup pass has started, so an `embed --stale` stopped by SIGTERM (a harness timeout, a supervisor stop)
 *    deletes its `embed-page:` rows on the way out, and the next embed of those pages starts at once instead of waiting
 *    out the 2-minute TTL. Leaving the lease's scope deregisters it.
 * 2. Fails when: the lease is released only when its `await using` scope is left, which the cleanup pass's
 *    process.exit never reaches, or a page loop keeps taking leases during the pass, so rows outlive the process and
 *    the next path waits until they expire.
 * 3. PGLite always; PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt). process.exit is swallowed, as in
 *    test/process-cleanup.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { acquirePageEmbeddingLease, pageEmbeddingLeaseId, pageEmbeddingLeaseProbe } from '../src/core/page-embedding-lease.ts';
import { _registeredCleanupCountForTests, _resetForTests, triggerCleanupAndExit } from '../src/core/process-cleanup.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGE = 4242;

/** Runs the cleanup pass the SIGTERM handler runs, without exiting the test process. */
async function cleanupPassAsOnSigterm(): Promise<void> {
  const exit = process.exit;
  (process as { exit: unknown }).exit = () => {};
  try { await triggerCleanupAndExit(143); } finally { (process as { exit: unknown }).exit = exit; }
}

for (const kind of testBackends()) {
  describe(`page embedding lease and the cleanup pass (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const leaseRows = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM gbrain_cycle_locks WHERE id=$1', [pageEmbeddingLeaseId(PAGE)]))[0]!.n;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    }, 120_000);
    afterAll(async () => { await close(); });
    beforeEach(() => { _resetForTests(); });
    afterEach(async () => { _resetForTests(); pageEmbeddingLeaseProbe.waitBoundMs = undefined; await engine.executeRaw("DELETE FROM gbrain_cycle_locks WHERE id LIKE 'embed-page:%'"); });

    test('the cleanup pass deletes a held lease, so the next path takes the page without waiting', async () => {
      const held = await acquirePageEmbeddingLease(engine, PAGE);
      expect(held.busy).toBe(false);
      expect(await leaseRows()).toBe(1);
      await cleanupPassAsOnSigterm();
      expect(await leaseRows()).toBe(0);
      // The next process: a path that found the lease held would give up at once here instead of waiting the TTL.
      _resetForTests();
      pageEmbeddingLeaseProbe.waitBoundMs = 0;
      await using next = await acquirePageEmbeddingLease(engine, PAGE);
      expect(next.busy).toBe(false);
    });

    test('once the cleanup pass has started, no new lease is taken', async () => {
      await cleanupPassAsOnSigterm();
      const late = await acquirePageEmbeddingLease(engine, PAGE);
      expect(late.busy).toBe(true);
      expect(await leaseRows()).toBe(0);
    });

    test('leaving the lease scope releases it and deregisters it from the cleanup pass', async () => {
      {
        await using lease = await acquirePageEmbeddingLease(engine, PAGE);
        expect(lease.busy).toBe(false);
        expect(_registeredCleanupCountForTests()).toBe(1);
      }
      expect(_registeredCleanupCountForTests()).toBe(0);
      expect(await leaseRows()).toBe(0);
    });

    test('a busy lease registers nothing', async () => {
      await using held = await acquirePageEmbeddingLease(engine, PAGE);
      expect(held.busy).toBe(false);
      pageEmbeddingLeaseProbe.waitBoundMs = 0;
      const busy = await acquirePageEmbeddingLease(engine, PAGE);
      expect(busy.busy).toBe(true);
      expect(_registeredCleanupCountForTests()).toBe(1);
    });
  });
}
