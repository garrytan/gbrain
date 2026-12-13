/**
 * Held-fact moves read a page's file location with a preparation budget (`readHeldPageLocation(sourceId, slug, { timeoutMs })`,
 * from facts/held-fact-move.ts). On master that read went through the engine's bounded `executeRaw`, so a lock on pages ended
 * it on the server at the budget. The typed member must keep that bound.
 *
 * Protects:
 * - without a timeout the read answers with the live page's location;
 * - with `timeoutMs`, while another session holds pages ACCESS EXCLUSIVE, the read fails near the budget (statement timeout)
 *   instead of waiting for the lock, and its statement is no longer active on the server.
 * Fails when the budget is dropped on the way to the SQL executor.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

let engine: PostgresEngine | undefined;
let databaseUrl = '';
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  if (!hasDatabase()) return;
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4);
  engine = pg.engine; databaseUrl = pg.databaseUrl; close = pg.close;
  await engine.putPage('notes/location-probe', { type: 'note', title: 'Location probe', compiled_truth: 'A note.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
}, 120_000);
afterAll(async () => { await close?.(); });

describe.skipIf(!hasDatabase())('readHeldPageLocation keeps the caller\'s timeout (Postgres)', () => {
  test('without a timeout the read answers, with one it answers too', async () => {
    expect(await engine!.readHeldPageLocation('default', 'notes/location-probe')).toEqual({ source_path: null, source_uri: null });
    expect(await engine!.readHeldPageLocation('default', 'notes/location-probe', { timeoutMs: 5_000 })).toEqual({ source_path: null, source_uri: null });
    expect(await engine!.readHeldPageLocation('default', 'notes/missing', { timeoutMs: 5_000 })).toBeNull();
  });

  test('a read blocked by a pages lock ends at the budget and leaves nothing on the server', async () => {
    const holder = postgres(databaseUrl, { max: 2, prepare: false, onnotice: () => {} });
    const dropped = Promise.withResolvers<void>();
    const acquired = Promise.withResolvers<void>();
    const tx = holder.begin(async sql => { await sql.unsafe('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE'); acquired.resolve(); await dropped.promise; })
      .catch(error => { acquired.reject(error); });
    try {
      await acquired.promise;
      const budgetMs = 500;
      const started = Date.now();
      // The lock is dropped well after the bound: an unbounded read would wait for it and then answer.
      const release = setTimeout(() => dropped.resolve(), 6_000);
      const error = await engine!.readHeldPageLocation('default', 'notes/location-probe', { timeoutMs: budgetMs }).then(() => null, (e: unknown) => e);
      clearTimeout(release);
      expect(error).not.toBeNull();
      expect((error as { code?: string }).code).toBe('57014');
      expect(Date.now() - started).toBeLessThan(budgetMs + 3_000);
      const active = await holder.unsafe(
        `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active' AND query LIKE $1`,
        ['SELECT source_path, source_uri FROM pages%']);
      expect(Array.from(active)).toEqual([]);
    } finally {
      dropped.resolve();
      await tx;
      await holder.end();
    }
  }, 30_000);
});
