/**
 * A `sql.begin` or `sql.reserve` that finds no idle connection waits in the pool's queue for a connection with nothing
 * in flight. The stock router pipelined every later statement behind the busy connections, so under steady traffic no
 * connection ever got there: one serve answering 50 agents' reads over a 20 ms link could not open a write transaction
 * for seconds, and a pool kept busy by plain statements alone never opened one at all.
 *
 * Every case is decided by ordering. A statement blocked on an advisory lock keeps the connection busy, the statements
 * under test are issued while it is blocked, and only then is the lock released; nothing depends on elapsed time.
 *
 * Regression that fails it on the base branch: the BEGIN and reserve() cases see every later statement answered first.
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

test('all three shipped copies route statements around a queued BEGIN or reserve() (offline)', () => {
  for (const path of ['src', 'cjs/src', 'cf/src']) {
    const index = readFileSync(new URL(`../vendor/postgres/${path}/index.js`, import.meta.url), 'utf8');
    expect(index).toContain('const queries = waitQueue()');
    expect(index).toContain('const c = !claimsConnection(query) && pipelineTarget()');
    expect(index).toContain('const claims = Math.min(overdue, Math.ceil(busy.length / 2), busy.length - (reserved.length ? 1 : 0))');
  }
});

describe.skipIf(!process.env.DATABASE_URL).each(copies)('a queued claim on a busy pool (%s, Postgres)', (_name, driver) => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });

  /** Lets every statement issued so far reach the pool's router, which runs a microtask after `.then`. */
  const routed = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  async function setup(max: number, claim_patience = 0) {
    const url = requirePostgresTestDatabase();
    const holder: Pool = driver(url, { max: 1, onnotice: () => {} });
    const sql: Pool = driver(url, { max, max_pipeline: 100, claim_patience, pipeline_stall: 0, onnotice: () => {} } as Parameters<typeof postgres>[1]);
    cleanup.push(() => holder.end({ timeout: 1 }), () => sql.end({ timeout: 1 }));
    await Promise.all(Array.from({ length: max }, () => sql`select pg_sleep(0.05)`));
    const key = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
    await holder`select pg_advisory_lock(${key}::bigint)`;
    const order: string[] = [];
    const note = (label: string) => () => { order.push(label); };
    /** A statement that occupies one connection until `release`. */
    const block = async () => {
      // No bind parameters: a statement the driver has to describe first closes its connection to pipelining by itself.
      const answered = sql.unsafe(`select pg_advisory_xact_lock_shared(${key})`).then(note('blocked statement'));
      for (;;) {
        const [row] = await holder`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = ${key} and not granted`;
        if (row!.n > 0) return { answered };
      }
    };
    const release = () => holder`select pg_advisory_unlock(${key}::bigint)`;
    const statements = (n: number) => Array.from({ length: n }, () => sql`select 1`.then(note('later statement')));
    return { sql, order, note, block, release, statements };
  }

  test('BEGIN runs before the statements issued after it', async () => {
    const { sql, order, note, block, release, statements } = await setup(1);
    const { answered } = await block();
    const transaction = sql.begin(async tx => { note('begin')(); await tx`select 1`; });
    await routed();
    const later = statements(5);
    await routed();
    await release();
    await Promise.all([answered, transaction, ...later]);
    expect(order).toEqual(['blocked statement', 'begin', ...Array(5).fill('later statement')]);
  });

  test('reserve() is granted before the statements issued after it', async () => {
    const { sql, order, note, block, release, statements } = await setup(1);
    const { answered } = await block();
    const reservation = sql.reserve().then(async connection => { note('reserve')(); connection.release(); });
    await routed();
    const later = statements(5);
    await routed();
    await release();
    await Promise.all([answered, reservation, ...later]);
    expect(order).toEqual(['blocked statement', 'reserve', ...Array(5).fill('later statement')]);
  });

  test('one waiting claim holds back one connection, not the pool', async () => {
    const { sql, block, release, statements } = await setup(2);
    const { answered } = await block();
    const second = sql`select pg_sleep(0.2)`.execute();
    await routed();
    const transaction = sql.begin(async tx => { await tx`select 1`; });
    await routed();
    const later = statements(5);
    await routed();
    expect((sql as unknown as { pool: { queued: number } }).pool.queued).toBe(1);
    await release();
    await Promise.all([answered, second, transaction, ...later]);
  });

  test('while a connection is held, the last busy one keeps taking statements, so the holder can finish', async () => {
    const { sql, order, note, block, release, statements } = await setup(2);
    const held = await sql.reserve();
    const { answered } = await block();
    const transaction = sql.begin(async tx => { note('begin')(); await tx`select 1`; });
    await routed();
    const [pooled] = statements(1);
    await routed();
    expect((sql as unknown as { pool: { queued: number } }).pool.queued).toBe(1);
    await release();
    await Promise.all([answered, pooled]);
    held.release();
    await transaction;
    expect(order.slice(0, 2)).toEqual(['blocked statement', 'later statement']);
  });

  test('until a claim has waited claim_patience, statements are still pipelined', async () => {
    const { sql, block, release, statements } = await setup(1, 600_000);
    const { answered } = await block();
    const transaction = sql.begin(async tx => { await tx`select 1`; });
    await routed();
    const later = statements(5);
    await routed();
    expect((sql as unknown as { pool: { queued: number } }).pool.queued).toBe(1);
    await release();
    await Promise.all([answered, transaction, ...later]);
  });

  test('a reserve() that is aborted while it waits stops holding statements back', async () => {
    const { sql, block, release, statements } = await setup(1);
    const { answered } = await block();
    const abort = new AbortController();
    const reservation = (sql.reserve as (o: { signal: AbortSignal }) => Promise<unknown>)({ signal: abort.signal }).catch(() => 'aborted');
    await routed();
    abort.abort();
    expect(await reservation).toBe('aborted');
    const later = statements(3);
    await routed();
    expect((sql as unknown as { pool: { queued: number } }).pool.queued).toBe(0);
    await release();
    await Promise.all([answered, ...later]);
  });
});
