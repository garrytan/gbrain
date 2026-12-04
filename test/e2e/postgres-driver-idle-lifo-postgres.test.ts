/**
 * A lightly used pool drains to one connection. The vendored driver hands idle connections out newest first
 * (test/postgres-driver-idle-lifo.test.ts), so steady low-rate traffic keeps reusing one connection and the rest close
 * through idle_timeout. On stock postgres.js (oldest idle first) the same traffic touches every connection in turn and
 * the pool stays at its high-water mark: this test then counts 4 backends, not 1.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const url = process.env.DATABASE_URL;
const opened: Array<{ end: (o?: { timeout?: number }) => Promise<void> }> = [];
afterEach(async () => { while (opened.length) await opened.pop()!.end({ timeout: 1 }).catch(() => {}); });

describe.skipIf(!url)('vendored driver: idle connections drain under light traffic', () => {
  test('a pool that opened 4 connections keeps 1 while one statement runs every 200 ms', async () => {
    assertSafeE2eDatabaseUrl(url!);
    const name = `gbrain-idle-lifo-${randomUUID().slice(0, 8)}`;
    const sql = postgres(url!, { max: 4, idle_timeout: 1, onnotice: () => {}, connection: { application_name: name } });
    const admin = postgres(url!, { max: 1, onnotice: () => {} });
    opened.push(sql, admin);
    const backends = async () => Number((await admin.unsafe(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND backend_type = 'client backend'", [name]))[0]!.n);

    await Promise.all(Array.from({ length: 4 }, () => sql.unsafe('SELECT pg_sleep(0.2)')));
    expect(await backends()).toBe(4);

    // Every connection would be reused within its 1 s idle_timeout if the pool rotated through them.
    const until = performance.now() + 3_000;
    while (performance.now() < until) {
      await sql.unsafe('SELECT 1');
      await Bun.sleep(200);
    }
    expect(await backends()).toBe(1);
  }, 30_000);
});
