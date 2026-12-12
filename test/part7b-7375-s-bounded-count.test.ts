/**
 * Addendum B for group s: doctor's managed_sync_convergence reaches scanLegacyTwins' live-page count (countLiveFileBackedPages)
 * under the doctor's statement deadline (deadlineBoundEngine). On master that count was `engine.executeRaw`, which the deadline
 * bounds; the typed member must run through the same bounded executeRaw. The count statement is read off the engine's own
 * executeRaw: on Postgres it arrives with the scope's deadline, on PGLite (which takes no per-statement bound) it arrives at all,
 * and a scope already past its deadline refuses the member before any statement.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { deadlineBoundEngine, StatementDeadlineError, withStatementDeadline, type StatementDeadline } from '../src/core/statement-deadline.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
  }, 120_000);
  afterAll(async () => { await close?.(); if (kind === 'pglite') await engine.disconnect(); });

  const spied = async <T>(run: () => Promise<T>) => {
    const calls: Array<{ sql: string; opts: { timeoutMs?: number; deadlineAt?: number } | undefined }> = [];
    const original = engine.executeRaw.bind(engine);
    (engine as { executeRaw: unknown }).executeRaw = (sql: string, params?: unknown[], opts?: { timeoutMs?: number; deadlineAt?: number }) => { calls.push({ sql, opts }); return original(sql, params, opts as never); };
    try { return { result: await run(), calls }; } finally { delete (engine as { executeRaw?: unknown }).executeRaw; }
  };

  test(`countLiveFileBackedPages runs through the doctor's bounded executeRaw (${kind})`, async () => {
    await engine.putPage('notes/file-backed', { type: 'note', title: 'File backed', compiled_truth: 'body' });
    const scope: StatementDeadline = { startedAt: Date.now(), deadlineAt: Date.now() + 60_000, expired: false };
    const { result, calls } = await spied(() => withStatementDeadline(scope, () => deadlineBoundEngine(engine).countLiveFileBackedPages('default', { nonBlank: true })));
    expect(result).toBe(0);
    const count = calls.filter(call => call.sql.includes('FROM pages WHERE source_id=$1 AND deleted_at IS NULL'));
    expect(count).toHaveLength(1);
    if (kind === 'postgres') {
      expect(count[0]!.opts?.deadlineAt).toBe(scope.deadlineAt as number);
      expect(count[0]!.opts?.timeoutMs).toBeLessThanOrEqual(60_000);
    }
  });

  test(`a scope past its deadline refuses countLiveFileBackedPages before any statement (${kind})`, async () => {
    const scope: StatementDeadline = { startedAt: Date.now() - 10, deadlineAt: Date.now() - 1, expired: false };
    const { calls } = await spied(async () => {
      await expect((async () => withStatementDeadline(scope, () => deadlineBoundEngine(engine).countLiveFileBackedPages('default')))()).rejects.toBeInstanceOf(StatementDeadlineError);
    });
    expect(calls).toHaveLength(0);
  });
}
