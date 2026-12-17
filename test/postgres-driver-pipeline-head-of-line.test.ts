/**
 * With every connection of a pool busy, the driver pipelines a new statement behind one of them. The stock router took
 * them in turn, so a connection running one slow statement was handed its full share of the traffic, and each of those
 * statements waited for it: with one agent calling `entity` on a well-linked page (a 2 s statement), a fifth of 40 other
 * agents' cheap reads took over a second while the rest of the pool was answering in milliseconds.
 *
 * Every case is decided by ordering: statements blocked on advisory locks keep connections busy, and the assertion is
 * which statements are answered while a given lock is still held. The one wait on a clock only makes a statement old
 * enough to count as stalled.
 *
 * Regression that fails it on the base branch: the statements under test are sent behind the blocked statement.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import postgres from '#postgres';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

type Pool = ReturnType<typeof postgres>;
const copies: Array<[string, typeof postgres]> = [
  ['esm', postgres],
  ['cjs', createRequire(import.meta.url)('../vendor/postgres/cjs/src/index.js') as typeof postgres],
];

test('all three shipped copies pick the pipelining connection by backlog and head statement age (offline)', () => {
  for (const path of ['src', 'cjs/src', 'cf/src']) {
    const index = readFileSync(new URL(`../vendor/postgres/${path}/index.js`, import.meta.url), 'utf8');
    expect(index).toContain('if (!c.draining && !stalled(c, now) && (!best || c.behind() < best.behind()))');
    expect(index).toContain('pipeline_stall  : 250,');
    const connection = readFileSync(new URL(`../vendor/postgres/${path}/connection.js`, import.meta.url), 'utf8');
    expect(connection).toContain('behind: () => sent.length,');
  }
  expect(readFileSync(new URL('../vendor/postgres/types/index.d.ts', import.meta.url), 'utf8')).toContain('pipeline_stall: number;');
});

describe.skipIf(!process.env.DATABASE_URL).each(copies)('pipelining on a saturated pool (%s, Postgres)', (_name, driver) => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });

  /** Lets every statement issued so far reach the pool's router, which runs a microtask after `.then`. */
  const routed = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  async function setup(max: number, pipeline_stall: number) {
    const url = requirePostgresTestDatabase();
    const holder: Pool = driver(url, { max: 1, onnotice: () => {} });
    const sql: Pool = driver(url, { max, max_pipeline: 100, pipeline_stall, onnotice: () => {} } as Parameters<typeof postgres>[1]);
    cleanup.push(() => holder.end({ timeout: 1 }), () => sql.end({ timeout: 1 }));
    await Promise.all(Array.from({ length: max }, () => sql`select pg_sleep(0.05)`));
    const base = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
    let next = 0;
    /** A statement that occupies one connection until its `release`. */
    const block = async () => {
      const key = base + next++;
      await holder.unsafe(`select pg_advisory_lock(${key})`);
      // No bind parameters: a statement the driver has to describe first closes its connection to pipelining by itself.
      const answered = sql.unsafe(`select pg_advisory_xact_lock_shared(${key})`).execute();
      for (;;) {
        const [row] = await holder.unsafe(`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = ${key} and not granted`);
        if (row!.n > 0) return { answered, release: () => holder.unsafe(`select pg_advisory_unlock(${key})`) };
      }
    };
    const statements = (n: number) => Array.from({ length: n }, () => sql`select 1`.then(() => 'answered'));
    /** 'answered' once every statement is, or 'waiting' if they are still out after a generous wait. */
    const outcome = (pending: Array<Promise<string>>) =>
      Promise.race([Promise.all(pending).then(() => 'answered'), Bun.sleep(5000).then(() => 'waiting')]);
    return { sql, block, statements, outcome };
  }

  test('new statements go behind the connection with the fewest already waiting', async () => {
    const { block, statements, outcome } = await setup(3, 0);
    const a = await block(), b = await block(), c = await block();
    const spread = statements(6);
    await routed();
    await c.release();
    await c.answered;
    await Bun.sleep(100);
    const again = await block();
    const later = statements(2);
    await routed();
    await again.release();
    expect(await outcome(later)).toBe('answered');
    await Promise.all([a.release(), b.release()]);
    await Promise.all([a.answered, b.answered, again.answered, ...spread]);
  }, 30_000);

  test('nothing is sent behind a statement that has run past pipeline_stall', async () => {
    const { block, statements, outcome } = await setup(2, 1500);
    const slow = await block();
    await Bun.sleep(1700);
    const fresh = await block();
    const later = statements(2);
    await routed();
    await fresh.release();
    expect(await outcome(later)).toBe('answered');
    await slow.release();
    await Promise.all([slow.answered, fresh.answered]);
  }, 30_000);

  test('with every connection stalled, a statement waits for the first one to free up', async () => {
    const { sql, block, statements, outcome } = await setup(1, 200);
    const slow = await block();
    await Bun.sleep(400);
    const later = statements(1);
    await routed();
    expect((sql as unknown as { pool: { queued: number } }).pool.queued).toBe(1);
    await slow.release();
    expect(await outcome(later)).toBe('answered');
    await slow.answered;
  }, 30_000);
});
