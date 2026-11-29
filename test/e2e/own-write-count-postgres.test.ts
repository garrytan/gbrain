/**
 * The own-write count on a Postgres primary (src/core/postgres-engine/own-writes.ts, docs/designs/SHADOW_OWN_WRITE_CREDIT.md):
 * an outermost pool transaction that asks (`OWN_WRITE_COUNT`, as the shadow wrapper does for a followed transaction) gets
 * exactly the row changes its commit adds to the database's write counters, read in savepoints of its own inside the
 * caller's transaction; nothing else is counted, and the count never changes what the caller's transaction does.
 *
 * 1. Protects: the seal's rule that the counters may move by exactly this process's own followed writes. A count above
 *    the movement would let another client's write hide behind ours; a count that changes the caller's transaction
 *    (commits it early, rolls back its write, turns its error into another, slows its cancel) breaks the brain.
 * 2. Regressions it catches: the count sending BEGIN or COMMIT of its own, a failed count read rolling back a caller
 *    write (42501 under SET LOCAL ROLE), a savepoint name that collides with the caller's, a count read sent into an
 *    aborted transaction, top-level, reserved or `conn.transaction` writes counted, a write sent when BEGIN failed, and
 *    a cancel that waits for the count.
 * 3. Existing coverage: none; the count is new. The seal arithmetic over a count is in shadow-seal-token.test.ts.
 * 4. Seams: the driver's `debug` hook (a postgres.js option) to see the statements sent; no production seam.
 *
 * Needs DATABASE_URL (Postgres 15+); skips without it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { OWN_WRITE_COUNT, type OwnWriteLedger, type OwnWriteRequest } from '../../src/core/postgres-engine/own-writes.ts';
import type { TransactionOptions } from '../../src/core/engine.ts';
import type { ReservedTransactions } from '../../src/core/postgres-engine/reserved-transactions.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';

const d = hasDatabase() ? describe : describe.skip;
const NAMES = ['own_parent', 'own_child', 'own_log'];

type Template = Awaited<ReturnType<typeof persistencePostgresTemplate>>;
type Row = Record<string, [string, string, string]>;
let template: Template;
let engine: PostgresEngine;
let close: () => Promise<void>;
let ledger: OwnWriteLedger;
let observer: ReturnType<typeof postgres>;
const sockets: Array<ReturnType<typeof postgres>> = [];
const engines: PostgresEngine[] = [];
/** Every statement the engine's pool sent, in order (the driver's `debug` hook). */
let sent: string[] = [];

const url = (): string => (engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;

function plain(app: string): ReturnType<typeof postgres> {
  const sql = postgres(url(), { max: 1, connection: { application_name: app }, onnotice: () => undefined });
  sockets.push(sql);
  return sql;
}

function listen(e: PostgresEngine): void {
  (e.sql.options as unknown as { debug: unknown }).debug = (_id: number, text: string) => { sent.push(text); };
}

/** The global counters of the test relations, as another connection sees them now. */
async function counters(): Promise<Row> {
  return observer.begin(async (tx) => {
    await tx`SELECT pg_catalog.pg_stat_clear_snapshot()`;
    const rows = await tx`SELECT relname::text AS name, n_tup_ins::text AS ins, n_tup_upd::text AS upd, n_tup_del::text AS del
      FROM pg_stat_user_tables WHERE relname = ANY(${NAMES}::text[])`;
    const out: Row = {};
    for (const r of rows) out[r.name as string] = [r.ins as string, r.upd as string, r.del as string];
    return out;
  });
}

function moved(a: Row, b: Row): Row {
  const out: Row = {};
  for (const n of NAMES) out[n] = [0, 1, 2].map(i => String(BigInt(b[n]![i]!) - BigInt(a[n]![i]!))) as [string, string, string];
  return out;
}

function asRow(req: OwnWriteRequest): Row {
  const out: Row = {};
  for (const n of NAMES) out[n] = (req.counts!.get(n) ?? [0n, 0n, 0n]).map(String) as [string, string, string];
  return out;
}

/** `engine.transaction` asking for the count, as the shadow wrapper asks for a followed transaction. */
function counted<T>(fn: Parameters<PostgresEngine['transaction']>[0], req: OwnWriteRequest, opts: TransactionOptions = {}, on: PostgresEngine = engine): Promise<T> {
  return on.transaction(fn, { ...opts, [OWN_WRITE_COUNT]: req } as TransactionOptions) as Promise<T>;
}

const ours = (texts: readonly string[]): string[] => texts.filter(t => /gbrain_owc_/.test(t));
const control = (texts: readonly string[]): string[] => texts.filter(t => /^\s*(BEGIN|COMMIT|ROLLBACK|END|START TRANSACTION)\b/i.test(t));
const ids = async (where: string): Promise<number[]> => (await observer.unsafe(`SELECT id FROM own_parent WHERE ${where} ORDER BY id`)).map(r => Number(r.id));
const stats = (e: PostgresEngine = engine) => {
  const c = (e as unknown as { _ownWrites: { counted: number; dropped: number } })._ownWrites;
  return { counted: c.counted, dropped: c.dropped };
};

d('the own-write count on Postgres', () => {
  beforeAll(async () => { assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => {
    ({ engine, close } = await template.clone());
    await engine.executeRaw(`CREATE TABLE own_parent (id int PRIMARY KEY, v text)`);
    await engine.executeRaw(`CREATE TABLE own_child (id int PRIMARY KEY, parent int REFERENCES own_parent(id) ON DELETE CASCADE)`);
    await engine.executeRaw(`CREATE TABLE own_log (id bigserial PRIMARY KEY, what text)`);
    await engine.executeRaw(`CREATE FUNCTION own_log_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO own_log (what) VALUES (TG_OP); RETURN NULL; END $$`);
    await engine.executeRaw(`CREATE TRIGGER own_log_t AFTER INSERT OR UPDATE OR DELETE ON own_parent FOR EACH ROW EXECUTE FUNCTION own_log_it()`);
    const l = await engine.countOwnWrites([...NAMES, 'not_a_relation']);
    expect(l).not.toBeNull();
    ledger = l!;
    observer = plain('own-write-observer');
    sent = [];
    listen(engine);
  }, 60_000);
  afterEach(async () => {
    for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
    for (const e of engines.splice(0)) await e.disconnect().catch(() => undefined);
    await close();
  }, 60_000);

  test('savepoints that roll back, ON CONFLICT, cascades and triggers: the count equals the counter movement, and the engine books nothing itself', async () => {
    // The row before goes in on a backend that flushes its counters before it answers, so `before` holds it.
    await engine.withReservedConnection(async (conn) => {
      await conn.executeRaw(`INSERT INTO own_parent (id, v) VALUES (100, 'before')`);
      await conn.executeRaw(`SELECT pg_catalog.pg_stat_force_next_flush()`);
    });
    const before = await counters();
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => {
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'a'), (2, 'b'), (3, 'c')`);
      await tx.executeRaw(`INSERT INTO own_child (id, parent) VALUES (10, 1), (11, 2)`);
      await tx.transaction(async (inner) => {
        await inner.executeRaw(`INSERT INTO own_parent (id, v) VALUES (4, 'gone')`);
        throw new Error('roll the savepoint back');
      }).catch(() => undefined);
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (5, 'n') ON CONFLICT (id) DO NOTHING`);
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'n') ON CONFLICT (id) DO UPDATE SET v = 'u'`);
      await tx.executeRaw(`DELETE FROM own_parent WHERE id = 2`);
    }, req);
    expect(req.counts).not.toBeNull();
    expect(moved(before, await counters())).toEqual(asRow(req)); // END forced the flush before COMMIT answered
    expect(asRow(req).own_parent).toEqual(['5', '1', '1']); // the rolled-back savepoint's row is counted, as the server counts it
    expect(asRow(req).own_child).toEqual(['2', '0', '1']); // the cascade
    expect(asRow(req).own_log).toEqual(['7', '0', '0']); // the trigger: one row per own_parent insert, update and delete, the rolled-back one included
    expect(ledger.since(0).size).toBe(0); // only the wrapper books, once the frame is published
    expect(stats()).toEqual({ counted: 1, dropped: 0 });
  });

  test('the count sends no BEGIN or COMMIT of its own: one BEGIN and one COMMIT, and every count statement inside them (finding 1)', async () => {
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => { await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'a')`); }, req);
    expect(control(sent).map(t => t.trim().split(/\s+/)[0]!.toUpperCase())).toEqual(['BEGIN', 'COMMIT']);
    const begin = sent.findIndex(t => /^\s*BEGIN/i.test(t)), commit = sent.findIndex(t => /^\s*COMMIT/i.test(t));
    const mine = sent.flatMap((t, i) => /gbrain_owc_|pg_stat_get_xact_tuples/.test(t) ? [i] : []);
    expect(mine.length).toBe(6); // START and END: SAVEPOINT, read, RELEASE each
    expect(mine.every(i => i > begin && i < commit)).toBe(true);
    expect(ours(sent).every(t => /^(SAVEPOINT|RELEASE SAVEPOINT) gbrain_owc_\d+$/.test(t))).toBe(true);
  });

  test('an explicit BEGIN on a pool of one, and raw text that hides BEGIN behind a quoted --, run exactly as written (findings 1 and 2)', async () => {
    const one = new PostgresEngine();
    engines.push(one);
    await one.connect({ database_url: url(), poolSize: 1 } as never);
    expect(await one.countOwnWrites(NAMES)).not.toBeNull();
    sent = [];
    listen(one);
    // Top-level statements on a pool of one share its one backend, so a raw BEGIN holds the INSERT until ROLLBACK.
    // (withReservedConnection refuses a pool of one: it keeps a connection for reads and control work.)
    await one.executeRaw('BEGIN');
    await one.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'rolled back')`);
    await one.executeRaw('ROLLBACK');
    await one.executeRaw(`SELECT '--' AS x; BEGIN; INSERT INTO own_parent (id, v) VALUES (2, 'rolled back'); ROLLBACK`);
    // A counted transaction on the same single connection afterwards: its own writes only.
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => { await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (3, 'kept')`); }, req, {}, one);
    expect(await ids('true')).toEqual([3]);
    expect(asRow(req).own_parent).toEqual(['1', '0', '0']);
    expect(ours(sent).length).toBe(4); // only the counted transaction's START and END
    expect(stats(one)).toEqual({ counted: 1, dropped: 0 });
  });

  test('top-level, reserved autocommit and reserved conn.transaction writes are never counted, even when conn.transaction asks (findings 4 and 6, Fix 3)', async () => {
    await engine.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'executeRaw')`);
    await engine.sql`INSERT INTO own_parent (id, v) VALUES (${2}, 'tagged')`;
    await engine.sql.unsafe(`INSERT INTO own_parent (id, v) VALUES (3, 'unsafe')`);
    const req: OwnWriteRequest = { counts: null };
    await engine.withReservedConnection(async (conn) => {
      await conn.executeRaw(`INSERT INTO own_parent (id, v) VALUES (4, 'reserved autocommit')`);
      await (conn as typeof conn & ReservedTransactions).transaction(async (tx) => {
        await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (5, 'reserved transaction')`);
      }, { [OWN_WRITE_COUNT]: req } as TransactionOptions);
    });
    expect(await ids('true')).toEqual([1, 2, 3, 4, 5]);
    expect(req.counts).toBeNull();
    expect(ours(sent)).toEqual([]);
    expect(stats()).toEqual({ counted: 0, dropped: 0 });
  });

  test('a rolled-back transaction: the caller gets its own error, END is not sent, no count', async () => {
    const req: OwnWriteRequest = { counts: null };
    const boom = new Error('roll it back');
    const err = await counted(async (tx) => { await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'a')`); throw boom; }, req).catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(req.counts).toBeNull();
    expect(ours(sent).length).toBe(2); // START only
    expect(await ids('true')).toEqual([]);
    expect(stats()).toEqual({ counted: 0, dropped: 1 });
  });

  test('D1: an aborted transaction gets its original error, no SAVEPOINT is sent after the failure, no count', async () => {
    await engine.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'a')`);
    sent = [];
    const req: OwnWriteRequest = { counts: null };
    const err = await counted(async (tx) => {
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (2, 'b')`);
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'dup')`).catch(() => undefined); // swallowed: the transaction is aborted
      return 'returned normally';
    }, req).catch((e: { code?: string }) => e.code);
    expect(err).toBe('23505');
    const failedAt = sent.findIndex(t => t.includes(`'dup'`));
    expect(failedAt).toBeGreaterThan(-1);
    expect(ours(sent.slice(failedAt))).toEqual([]);
    expect(ours(sent).length).toBe(2); // START only
    expect(req.counts).toBeNull();
    expect(await ids('true')).toEqual([1]);
  });

  test('D2: a write under SET LOCAL ROLE to a role that may not force a stats flush commits, with no count (finding 3, C-b)', async () => {
    const role = `own_write_role_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await engine.executeRaw(`CREATE ROLE ${role} BYPASSRLS`); // the brain turns row security on for new tables
    try {
      const [{ schema }] = await engine.executeRaw<{ schema: string }>(`SELECT current_schema()::text AS schema`);
      await engine.executeRaw(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await engine.executeRaw(`GRANT SELECT, INSERT ON own_parent, own_log TO ${role}`);
      await engine.executeRaw(`GRANT USAGE ON SEQUENCE own_log_id_seq TO ${role}`);
      // This clone database only: the role may write the table but not call pg_stat_force_next_flush().
      await engine.executeRaw(`REVOKE EXECUTE ON FUNCTION pg_catalog.pg_stat_force_next_flush() FROM PUBLIC`);
      const req: OwnWriteRequest = { counts: null };
      const out = await counted(async (tx) => {
        await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (69, 'as the owner')`);
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (70, 'as the role')`);
        return 'committed';
      }, req).catch((e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);
      expect(out).toBe('committed');
      expect(await ids('id IN (69, 70)')).toEqual([69, 70]);
      expect(req.counts).toBeNull(); // the END read failed (42501) inside its savepoint: no count, the seal refuses
      expect(sent.some(t => /^ROLLBACK TO SAVEPOINT gbrain_owc_\d+$/.test(t))).toBe(true);
      expect(stats().dropped).toBe(1);
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined);
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
  }, 60_000);

  test('D3: the caller holds savepoints s0, s1 and one named like the count\'s next, and every caller write stays as the caller decided', async () => {
    const before = await counters();
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => {
      const start = ours(sent).map(t => /^SAVEPOINT gbrain_owc_(\d+)$/.exec(t)).filter(Boolean).at(-1)!;
      const clash = `gbrain_owc_${Number(start[1]) + 1}`; // the name END will use
      await tx.executeRaw('SAVEPOINT s0');
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'under s0, kept')`);
      await tx.executeRaw('SAVEPOINT s1');
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (2, 'under s1, rolled back by the caller')`);
      await tx.executeRaw('ROLLBACK TO SAVEPOINT s1');
      await tx.executeRaw(`SAVEPOINT ${clash}`);
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (3, 'under the clash, kept')`);
      // Left open: END's SAVEPOINT and RELEASE of the same name must touch only END's own savepoint.
    }, req);
    expect(await ids('true')).toEqual([1, 3]);
    expect(req.counts).not.toBeNull();
    expect(moved(before, await counters())).toEqual(asRow(req));
    expect(asRow(req).own_parent).toEqual(['3', '0', '0']); // the rolled-back row 2 is counted, as the server counts it
  });

  test('D3: a nested transaction (the driver\'s s<n> savepoints) that rolls back, around a counted outer one, keeps its own outcome', async () => {
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => {
      await tx.transaction(async (a) => { await a.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'kept')`); });
      await tx.transaction(async (b) => { await b.executeRaw(`INSERT INTO own_parent (id, v) VALUES (2, 'gone')`); throw new Error('no'); }).catch(() => undefined);
      await tx.transaction(async (c) => { await c.executeRaw(`INSERT INTO own_parent (id, v) VALUES (3, 'kept')`); });
    }, req);
    expect(await ids('true')).toEqual([1, 3]);
    expect(sent.some(t => /^savepoint "s\d+"$/.test(t))).toBe(true);
    expect(ours(sent).every(t => !/ s\d+$/.test(t))).toBe(true);
    expect(req.counts).not.toBeNull();
  });

  test('D4: a failed count read after a caller write and before the caller\'s next write commits both writes', async () => {
    const role = `own_write_d4_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await engine.executeRaw(`CREATE ROLE ${role} BYPASSRLS`);
    try {
      const [{ schema }] = await engine.executeRaw<{ schema: string }>(`SELECT current_schema()::text AS schema`);
      await engine.executeRaw(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await engine.executeRaw(`GRANT SELECT, INSERT ON own_parent, own_log TO ${role}`);
      await engine.executeRaw(`GRANT USAGE ON SEQUENCE own_log_id_seq TO ${role}`);
      await engine.executeRaw(`REVOKE EXECUTE ON FUNCTION pg_catalog.pg_stat_force_next_flush() FROM PUBLIC`);
      // Two counted transactions in a row on the pool: the first's END fails (42501) between its write and the second
      // transaction's write; the caller left a savepoint of its own open across the failure in the first.
      const first: OwnWriteRequest = { counts: null }, second: OwnWriteRequest = { counts: null };
      await counted(async (tx) => {
        await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (1, 'first write')`);
        await tx.executeRaw('SAVEPOINT caller_open');
        await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (2, 'under the caller savepoint')`);
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      }, first);
      await counted(async (tx) => { await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (3, 'next write')`); }, second);
      expect(await ids('true')).toEqual([1, 2, 3]);
      expect(first.counts).toBeNull();
      expect(second.counts).not.toBeNull();
      expect(asRow(second).own_parent).toEqual(['1', '0', '0']);
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined);
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
  }, 60_000);

  test('a failed BEGIN: the write is never sent, the caller gets BEGIN\'s error, no count, whether or not START is pipelined behind BEGIN (Fix 4)', async () => {
    const real = (engine as unknown as { _sql: ReturnType<typeof postgres> })._sql;
    const refusing = new Proxy(real, {
      get(target, key) {
        if (key === 'begin') return (options: unknown, fn: unknown) => (target.begin as unknown as (o: unknown, f: unknown) => Promise<unknown>)(
          typeof options === 'string' || typeof options === 'function' ? 'isolation level bogus' : { ...(options as object), mode: 'isolation level bogus' },
          typeof options === 'function' ? options : fn);
        return Reflect.get(target, key, target);
      },
    });
    (engine as unknown as { _sql: unknown })._sql = refusing;
    try {
      for (const [id, opts] of [[90, {}], [91, { pipelineEarly: () => false }]] as const) {
        const req: OwnWriteRequest = { counts: null };
        let ran = false;
        const outcome = await counted(async (tx) => { ran = true; await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (${id}, 'begin refused')`); }, req, opts)
          .then(() => 'ran', (e: { code?: string }) => e.code);
        // Without pipelining fn never runs. With START pipelined behind BEGIN, fn runs once START settles, and the
        // driver rejects every statement it holds with BEGIN's error: the INSERT is never sent.
        expect({ id, outcome, ran: id === 91 ? undefined : ran, counts: req.counts }).toEqual({ id, outcome: '42601', ran: id === 91 ? undefined : false, counts: null });
        expect(sent.some(t => t.includes(`VALUES (${id},`))).toBe(false);
      }
    } finally { (engine as unknown as { _sql: unknown })._sql = real; }
    expect(await ids('true')).toEqual([]);
  });

  test('cancelling a counted write takes as long as with counting off, and the pool still serves afterwards (finding 7)', async () => {
    const cancel = async (id: number, countIt: boolean): Promise<{ outcome: string; ms: number }> => {
      const ac = new AbortController();
      const t0 = performance.now();
      setTimeout(() => ac.abort(), 300);
      const opts = { signal: ac.signal, ...(countIt ? { [OWN_WRITE_COUNT]: { counts: null } } : {}) } as TransactionOptions;
      const outcome = await engine.transaction(async (tx) => {
        await tx.executeRaw(`INSERT INTO own_parent (id, v) SELECT ${id}, 'slow' FROM pg_sleep(5)`);
      }, opts).then(() => 'ran', () => 'refused');
      return { outcome, ms: performance.now() - t0 };
    };
    const off = await cancel(1, false);
    const on = await cancel(2, true);
    expect([off.outcome, on.outcome]).toEqual(['refused', 'refused']);
    expect(on.ms).toBeLessThan(off.ms + 500); // was about 2302 ms against 303 ms when the count wrapped the statement
    expect(on.ms).toBeLessThan(1_500);
    const t0 = performance.now();
    expect((await engine.executeRaw<{ n: number }>(`SELECT 1 AS n`))[0]!.n).toBe(1);
    const req: OwnWriteRequest = { counts: null };
    await counted(async (tx) => { await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES (3, 'after')`); }, req);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(await ids('true')).toEqual([3]);
    expect(asRow(req).own_parent).toEqual(['1', '0', '0']);
  }, 30_000);

  test('a transaction whose first statement changes its isolation: refused as a counted read-write one (the documented limit), runs as readOnly', async () => {
    const req: OwnWriteRequest = { counts: null };
    const refused = await counted(async (tx) => { await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); }, req).then(() => 'ran', (e: { code?: string }) => e.code);
    expect(refused).toBe('25001'); // START took the snapshot first (docs/designs/SHADOW_OWN_WRITE_CREDIT.md, Known limits)
    sent = [];
    const ro: OwnWriteRequest = { counts: null };
    const level = await counted<string>(async (tx) => {
      await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return (await tx.executeRaw<{ l: string }>(`SELECT current_setting('transaction_isolation') AS l`))[0]!.l;
    }, ro, { readOnly: true });
    expect(level).toBe('repeatable read');
    expect(ours(sent)).toEqual([]);
    expect(ro.counts).toBeNull();
  });

  test('many concurrent counted transactions: the sum of their counts equals the counter movement', async () => {
    const before = await counters();
    const reqs = Array.from({ length: 20 }, () => ({ counts: null }) as OwnWriteRequest);
    await Promise.all(reqs.map((req, i) => counted(async (tx) => {
      await tx.executeRaw(`INSERT INTO own_parent (id, v) VALUES ($1, 't')`, [i]);
      await tx.executeRaw(`UPDATE own_parent SET v = 'u' WHERE id = $1`, [i]);
    }, req)));
    const sum: Row = {};
    for (const n of NAMES) sum[n] = [0, 1, 2].map(i => String(reqs.reduce((a, r) => a + (r.counts!.get(n)?.[i] ?? 0n), 0n))) as [string, string, string];
    expect(moved(before, await counters())).toEqual(sum);
    expect(sum.own_parent).toEqual(['20', '20', '0']);
  });
});
