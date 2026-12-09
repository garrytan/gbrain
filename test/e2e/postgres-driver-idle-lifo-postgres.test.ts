/**
 * A lightly used Postgres pool drains to one backend. The vendored driver hands idle connections
 * out newest first (test/postgres-driver-idle-lifo.test.ts), so low-rate traffic keeps reusing
 * one warm connection while the rest close through idle_timeout. On stock FIFO postgres.js the
 * same traffic rotates through all 4 connections and pg_stat_activity stays at 4 instead of 1.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const url = process.env.DATABASE_URL;
const opened: Array<{ end: (o?: { timeout?: number }) => Promise<void> }> = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.end({ timeout: 1 }).catch(() => {});
});

describe.skipIf(!url)('vendored driver: idle connections drain under light traffic', () => {
  test('a pool that opened 4 connections keeps 1 while one statement runs every 200 ms', async () => {
    assertSafeE2eDatabaseUrl(url!);
    const name = `gbrain-idle-lifo-${randomUUID().slice(0, 8)}`;
    const sql = postgres(url!, {
      max: 4,
      idle_timeout: 1,
      onnotice: () => {},
      connection: { application_name: name },
    });
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    opened.push(sql, admin);

    const backends = async () => Number((await admin.unsafe(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND backend_type = 'client backend'",
      [name],
    ))[0]!.n);

    await Promise.all(Array.from({ length: 4 }, () => sql.unsafe('SELECT pg_sleep(0.2)')));
    expect(await backends()).toBe(4);

    // Every connection would be touched within its 1 s idle_timeout if the pool rotated FIFO.
    const until = performance.now() + 3_000;
    while (performance.now() < until) {
      await sql.unsafe('SELECT 1');
      // gstack-timing-ok: idle_timeout=1s drain contract requires pacing statements across the idle window
      await Bun.sleep(200);
    }
    expect(await backends()).toBe(1);
  }, 30_000);
});
