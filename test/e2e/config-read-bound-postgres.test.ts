/**
 * `getConfig(key, { timeoutMs })` keeps its bound in the database (Postgres).
 *
 * A client-side race would give up on a stalled read without cancelling it, leaving a backend waiting and a pool slot
 * held after the caller returned. With the read bounded on the server (statement timeout), it ends in about the bound
 * and no backend is left waiting on the lock.
 *
 * Protects: a bounded read behind a locked `config` table ends within the bound, leaves no backend waiting on the lock,
 * and leaves no checkout held in the pool's own gauge. The same holds inside a request config snapshot that was never
 * seeded: the snapshot's own bulk read has no bound, so a bounded read does not start it.
 * Fails when the read is only abandoned by the client (a backend still waits) or has no bound at all.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../../src/core/config-snapshot.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const LOCK_MS = 4_000;
const boundedRead = (engine: BrainEngine) => engine.getConfig('sync.repo_path', { timeoutMs: 1_000 }).then(() => 'answered', () => 'ended');

(process.env.DATABASE_URL ? describe : describe.skip)('bounded config read', () => {
  let engine: BrainEngine;
  let databaseUrl = '';
  let close: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine; databaseUrl = pg.databaseUrl; close = pg.close;
    await engine.executeRaw(`DELETE FROM config WHERE key = 'sync.repo_path'`);
  }, 120_000);
  afterAll(async () => { await close(); });

  test('a stalled config read ends on the server within the bound and leaves no backend waiting', async () => {
    const locker = postgres(databaseUrl, { max: 1, prepare: false });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const held = locker.begin(async (sql) => {
      await sql.unsafe('LOCK TABLE config IN ACCESS EXCLUSIVE MODE');
      locked();
      await new Promise((r) => setTimeout(r, LOCK_MS));
    });
    await isLocked;
    try {
      const started = Date.now();
      const answer = await boundedRead(engine);
      const took = Date.now() - started;
      // Read it straight after the read returns: a client-side race would leave its query waiting here.
      const [{ n }] = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM config%'");
      // The pool's own counter: no checkout (raw, direct, reserved or transaction) is still held once the read has returned.
      const held = (engine as unknown as { checkoutGauge: { snapshot(): Record<string, number> } }).checkoutGauge.snapshot();
      expect({ answer, quick: took < 2_500, waiting: n, held }).toEqual({ answer: 'ended', quick: true, waiting: 0, held: { raw: 0, direct: 0, reserved: 0, tx: 0 } });
    } finally {
      await held.catch(() => undefined);
      await locker.end();
    }
  }, 30_000);

  test('the same bound holds inside an unseeded request config snapshot', async () => {
    const locker = postgres(databaseUrl, { max: 1, prepare: false });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const held = locker.begin(async (sql) => {
      await sql.unsafe('LOCK TABLE config IN ACCESS EXCLUSIVE MODE');
      locked();
      await new Promise((r) => setTimeout(r, LOCK_MS));
    });
    await isLocked;
    try {
      const started = Date.now();
      const answer = await withRequestConfigSnapshot(engine as never, () => boundedRead(engine));
      const took = Date.now() - started;
      const [{ n }] = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM config%'");
      expect({ answer, quick: took < 2_500, waiting: n }).toEqual({ answer: 'ended', quick: true, waiting: 0 });
    } finally {
      await held.catch(() => undefined);
      await locker.end();
    }
  }, 30_000);
});
