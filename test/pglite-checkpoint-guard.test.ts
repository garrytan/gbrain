/**
 * #5449: the outermost PGLite write transaction checkpoints before BEGIN; savepoints never do.
 * An autocommit write statement (executeRaw outside engine.transaction()) takes the same guard:
 * the PGLite 20k scale tier wedged in its raw vector UPDATEs once WAL crossed the trigger.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CHECKPOINT_GUARD_MAX_BYTES, CHECKPOINT_PROBE_REUSE_MS, PGLITE_WAL_BYTES_PER_SECOND_BOUND, PgliteCheckpointGuard, checkpointGuardThreshold, writesWal } from '../src/core/pglite-engine/checkpoint-guard.ts';
import { GBrainError } from '../src/core/types.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';

const MB = 1024 * 1024;
type Guarded = { _checkpointGuard: PgliteCheckpointGuard | undefined; db: { query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }> } };

function install(engine: PGLiteEngine, opts: { threshold?: number; fail?: RegExp; warnings?: string[] } = {}) {
  const calls: string[] = [];
  const inner = engine as unknown as Guarded;
  const guard = new PgliteCheckpointGuard(async (sql, next) => {
    calls.push(sql);
    if (opts.fail?.test(sql)) throw new Error('synthetic failure');
    return next(sql);
  }, message => opts.warnings?.push(message));
  if (opts.threshold !== undefined) (guard as unknown as { threshold: number }).threshold = opts.threshold;
  inner._checkpointGuard = guard;
  return { checkpoints: () => calls.filter(sql => sql === 'CHECKPOINT').length, calls, guard };
}

describe('checkpoint guard threshold', () => {
  test('default max_wal_size keeps the plan threshold of 256 MB', () => {
    expect(checkpointGuardThreshold(1024 * MB, 16 * MB, 0.9)).toBe(CHECKPOINT_GUARD_MAX_BYTES);
  });
  test('small max_wal_size stays below the automatic trigger distance', () => {
    // floor(160 / (16 * 1.9)) = 5 segments: the trigger fires >= 48 MB after redo.
    expect(checkpointGuardThreshold(160 * MB, 16 * MB, 0.9)).toBe(32 * MB);
    expect(checkpointGuardThreshold(32 * MB, 16 * MB, 0.9)).toBe(8 * MB);
  });
});

describe('PGLite outermost transaction guard', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.executeRaw('CREATE TABLE guard_probe (id int PRIMARY KEY, v text)');
  });
  afterAll(async () => { await engine.disconnect(); });

  test('a nested transaction composes as a savepoint and never checkpoints', async () => {
    const spy = install(engine, { threshold: 0 });
    await engine.transaction(async tx => {
      await tx.executeRaw("INSERT INTO guard_probe VALUES (1, 'outer')");
      await tx.transaction(async inner => { await inner.executeRaw("INSERT INTO guard_probe VALUES (2, 'inner')"); });
    });
    expect(spy.checkpoints()).toBe(1);
    expect((await engine.executeRaw('SELECT count(*)::int AS n FROM guard_probe'))[0]).toEqual({ n: 2 });
  });

  test('a rolled-back transaction leaves no rows and the next transaction still runs', async () => {
    install(engine, { threshold: 0 });
    await expect(engine.transaction(async tx => {
      await tx.executeRaw("INSERT INTO guard_probe VALUES (3, 'rolled back')");
      throw new Error('abort');
    })).rejects.toThrow('abort');
    await engine.transaction(async tx => { await tx.executeRaw("INSERT INTO guard_probe VALUES (4, 'after')"); });
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM guard_probe ORDER BY id')).map(row => row.id)).toEqual([1, 2, 4]);
  });

  test('concurrent outermost transactions each probe the WAL their predecessors wrote', async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS guard_bulk (id int, v text)');
    await engine.executeRaw('CHECKPOINT');
    const spy = install(engine, { threshold: 64 * 1024 });
    await Promise.all([0, 1, 2].map(n => engine.transaction(async tx => {
      await tx.executeRaw("INSERT INTO guard_bulk SELECT g, repeat('x', 200) FROM generate_series(1, 2000) g");
      return n;
    })));
    // A shared stale probe would let all three pass unguarded after the manual checkpoint.
    expect(spy.checkpoints()).toBeGreaterThanOrEqual(2);
  });

  test('below the threshold no checkpoint runs', async () => {
    const spy = install(engine, { threshold: Number.MAX_SAFE_INTEGER });
    await engine.transaction(async tx => { await tx.executeRaw("UPDATE guard_probe SET v='x' WHERE id=4"); });
    expect(spy.checkpoints()).toBe(0);
  });

  test('a WAL probe failure warns once and proceeds unguarded', async () => {
    const warnings: string[] = [];
    const spy = install(engine, { fail: /pg_control_checkpoint|current_setting/, warnings });
    await engine.transaction(async tx => { await tx.executeRaw("INSERT INTO guard_probe VALUES (5, 'probe failed')"); });
    await engine.transaction(async tx => { await tx.executeRaw("INSERT INTO guard_probe VALUES (6, 'probe failed')"); });
    expect(warnings.length).toBe(1);
    expect(spy.checkpoints()).toBe(0);
    expect((await engine.executeRaw('SELECT count(*)::int AS n FROM guard_probe WHERE id IN (5,6)'))[0]).toEqual({ n: 2 });
  });

  test('a CHECKPOINT failure refuses before BEGIN with a typed error', async () => {
    install(engine, { threshold: 0, fail: /^CHECKPOINT$/ });
    let entered = false;
    const refused = await engine.transaction(async tx => {
      entered = true;
      await tx.executeRaw("INSERT INTO guard_probe VALUES (7, 'never')");
    }).catch(error => error);
    expect(refused).toBeInstanceOf(GBrainError);
    expect(String(refused.message)).toContain('gbrain pglite-repair');
    expect(entered).toBe(false);
    expect(await engine.executeRaw('SELECT id FROM guard_probe WHERE id=7')).toEqual([]);
  });
});

describe('probe reuse window', () => {
  let engine: PGLiteEngine;
  const probes = (calls: string[]) => calls.filter(sql => sql.includes('pg_control_checkpoint')).length;
  const reuseBudget = PGLITE_WAL_BYTES_PER_SECOND_BOUND * CHECKPOINT_PROBE_REUSE_MS / 1000;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.executeRaw('CREATE TABLE guard_reuse (id int PRIMARY KEY, v text)');
  });
  afterAll(async () => { await engine.disconnect(); });

  test('a run of small writes inside the window reads the WAL position once', async () => {
    await engine.executeRaw('CHECKPOINT');
    const spy = install(engine, { threshold: CHECKPOINT_GUARD_MAX_BYTES });
    const start = Date.now();
    for (let i = 0; i < 5; i++) await engine.transaction(async tx => { await tx.executeRaw('INSERT INTO guard_reuse VALUES ($1, $2)', [i, 'x']); });
    if (Date.now() - start < CHECKPOINT_PROBE_REUSE_MS) expect(probes(spy.calls)).toBe(1);
    expect(spy.checkpoints()).toBe(0);
  });

  test('a reading within one window of the threshold is never reused', async () => {
    await engine.executeRaw('CHECKPOINT');
    // Any reading is within a full window's budget of this threshold, so every write probes.
    const spy = install(engine, { threshold: reuseBudget });
    for (let i = 10; i < 13; i++) await engine.transaction(async tx => { await tx.executeRaw('INSERT INTO guard_reuse VALUES ($1, $2)', [i, 'x']); });
    expect(probes(spy.calls)).toBe(3);
  });

  test('WAL that crosses the threshold inside a reused window checkpoints on the first probe after it', async () => {
    await engine.executeRaw('CHECKPOINT');
    const spy = install(engine, { threshold: CHECKPOINT_GUARD_MAX_BYTES });
    await engine.transaction(async tx => { await tx.executeRaw("INSERT INTO guard_reuse VALUES (20, 'first')"); });
    expect(probes(spy.calls)).toBe(1);
    // Forced: the WAL now sits past the threshold (as if a window's writes crossed it); the reused probe still says it is far.
    (spy.guard as unknown as { threshold: number }).threshold = 1;
    await Bun.sleep(CHECKPOINT_PROBE_REUSE_MS + 10);
    await engine.transaction(async tx => { await tx.executeRaw("INSERT INTO guard_reuse VALUES (21, 'after the window')"); });
    expect(probes(spy.calls)).toBe(2);
    expect(spy.checkpoints()).toBe(1);
  });
});

describe('guard checkpoint durability', () => {
  let dir: string;
  let reopened: PGLiteEngine;
  let checkpoints = 0;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-checkpoint-guard-'));
    const path = join(dir, 'brain.pglite');
    const first = new PGLiteEngine();
    await first.connect({ engine: 'pglite', database_path: path } as never);
    await first.executeRaw('CREATE TABLE guard_durable (id int PRIMARY KEY)');
    const spy = install(first, { threshold: 0 });
    for (let i = 0; i < 3; i++) await first.transaction(async tx => { await tx.executeRaw('INSERT INTO guard_durable VALUES ($1)', [i]); });
    checkpoints = spy.checkpoints();
    await first.disconnect();
    reopened = new PGLiteEngine();
    await reopened.connect({ engine: 'pglite', database_path: path } as never);
  }, 60_000);
  afterAll(async () => {
    await reopened.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('writes committed after a guard checkpoint survive a reopen', async () => {
    expect(checkpoints).toBe(3);
    expect((await reopened.executeRaw('SELECT count(*)::int AS n FROM guard_durable'))[0]).toEqual({ n: 3 });
  });
});

describe('guarded transactions and shutdown', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.executeRaw('CREATE TABLE guard_drain (id int PRIMARY KEY)');
  });
  afterAll(async () => { await engine.disconnect(); });

  test('a transaction queued behind another still completes when disconnect starts', async () => {
    install(engine, { threshold: 0 });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const first = engine.transaction(async tx => {
      await tx.executeRaw('INSERT INTO guard_drain VALUES (1)');
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const second = engine.transaction(async tx => { await tx.executeRaw('INSERT INTO guard_drain VALUES (2)'); return 'second'; });
    const closing = engine.disconnect();
    release.resolve();
    await first;
    expect(await second).toBe('second');
    await closing;
    await engine.connect({});
  });

  test('disconnect waits for the checkpoint the guard runs after an autocommit write, so the write settles and close never overlaps it', async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS guard_close (id int)');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holding = false;
    let closedWhileHeld = false;
    // The CHECKPOINT runs in the write's own turn on the connection (statementThen); hold it there.
    const guard = new PgliteCheckpointGuard(async (sql, next) => {
      if (sql === 'CHECKPOINT') { holding = true; entered.resolve(); await release.promise; holding = false; }
      return next(sql);
    }, () => undefined);
    (guard as unknown as { threshold: number }).threshold = 0;
    (engine as unknown as Guarded)._checkpointGuard = guard;
    const raw = (engine as unknown as { _statements: { db: { close(): Promise<void> } } })._statements.db;
    const close = raw.close.bind(raw);
    raw.close = async () => { closedWhileHeld ||= holding; await close(); };
    const settle = (work: Promise<unknown>, ms = 2_000) => Promise.race([work.then(() => 'resolved', (error: { code?: string; message?: string }) => error?.code ?? error?.message ?? String(error)), Bun.sleep(ms).then(() => 'hang')]);
    const write = settle(engine.executeRaw('INSERT INTO guard_close VALUES (1)'));
    await entered.promise;
    const closing = settle(engine.disconnect(), 5_000);
    await Bun.sleep(50);
    const closedEarly = closedWhileHeld;
    release.resolve();
    const outcome = { closedEarly, write: await write, closing: await closing, closedWhileHeld };
    if (!engine.holdsDatastoreLock()) await engine.connect({}).catch(() => {});
    expect(outcome).toEqual({ closedEarly: false, write: 'resolved', closing: 'resolved', closedWhileHeld: false });
  });

  test('a reattached database gets a fresh guard that rereads WAL settings', async () => {
    const guarded = engine as unknown as Guarded;
    delete (guarded as { _checkpointGuard?: unknown })._checkpointGuard;
    await engine.transaction(async tx => { await tx.executeRaw('SELECT 1'); });
    const before = guarded._checkpointGuard;
    expect(before).toBeInstanceOf(PgliteCheckpointGuard);
    await engine.disconnect();
    await engine.connect({});
    expect(guarded._checkpointGuard).toBeUndefined();
    await engine.transaction(async tx => { await tx.executeRaw('SELECT 1'); });
    expect(guarded._checkpointGuard).not.toBe(before);
  });
});

describe('autocommit write statements take the guard', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.executeRaw('CREATE TABLE autocommit_probe (id int PRIMARY KEY, v text)');
  });
  afterAll(async () => { await engine.disconnect(); });

  test('writes, DML in a WITH and DDL are guarded; reads and transaction control are not', () => {
    for (const sql of ['INSERT INTO t VALUES (1)', ' update t set v = 1', 'DELETE FROM t', 'WITH x AS (UPDATE t SET v = 1 RETURNING id) SELECT * FROM x',
      'CREATE INDEX i ON t (v)', 'ANALYZE t', 'VACUUM t']) expect(writesWal(sql)).toBe(true);
    for (const sql of ['SELECT 1', '  select * from t', 'WITH x AS (SELECT 1) SELECT * FROM x', 'EXPLAIN SELECT 1', 'SHOW max_wal_size',
      'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT s', 'SET search_path = public', 'CHECKPOINT']) expect(writesWal(sql)).toBe(false);
  });

  test('a leading comment does not hide what a statement is, and statements that take no snapshot are not writes', () => {
    for (const sql of ['/* c */ INSERT INTO t VALUES (1)', '-- note\nUPDATE t SET v = 1', '; /* a /* nested */ b */ DELETE FROM t',
      '/* staging */ SELECT * INTO t2 FROM t', 'SELECT 1 AS id INTO t3', 'WITH x AS (SELECT 1 AS id) SELECT * INTO t4 FROM x', 'FETCH 1 FROM c', 'MOVE 1 IN c']) expect(writesWal(sql)).toBe(true);
    for (const sql of ['/* c */ COMMIT AND CHAIN', '-- note\n END AND CHAIN', 'ABORT AND CHAIN', 'abort', '/* c */ SELECT 1',
      'LOCK TABLE t', 'LISTEN ch', 'NOTIFY ch', 'UNLISTEN *']) expect(writesWal(sql)).toBe(false);
  });

  test('a statement of only comments or semicolons is no write, and EXPLAIN is a write only when ANALYZE runs its statement', () => {
    for (const sql of ['/* c */', '-- c', ';', ' ; /* a */ ; ', 'EXPLAIN SELECT 1', '/* c */ EXPLAIN INSERT INTO t VALUES (1)'])
      expect(writesWal(sql)).toBe(false);
    for (const sql of ['EXPLAIN ANALYZE INSERT INTO t VALUES (1)', 'EXPLAIN (ANALYZE) INSERT INTO t VALUES (1)',
      '/* c */ EXPLAIN (ANALYZE, BUFFERS) INSERT INTO t VALUES (1)', '/* batch */ EXPLAIN ANALYSE INSERT INTO t VALUES (1)',
      'EXPLAIN (ANALYSE) INSERT INTO t VALUES (1)']) expect(writesWal(sql)).toBe(true);
  });

  test('a query that locks rows writes WAL, so it is a write; a query that only reads is not', () => {
    for (const sql of ['/* batch */ SELECT * FROM t FOR UPDATE', 'SELECT * FROM t WHERE id = 1 FOR NO KEY UPDATE', 'select * from t for share',
      'SELECT * FROM t FOR KEY SHARE SKIP LOCKED', 'WITH x AS (SELECT id FROM t FOR UPDATE) SELECT * FROM x',
      '/* batch */ SELECT id FROM t FOR /* lock */ UPDATE', 'SELECT id FROM t FOR -- lock\n NO KEY UPDATE'])
      expect(writesWal(sql)).toBe(true);
    for (const sql of ['SELECT * FROM t', '/* batch */ SELECT id, forecast FROM t', 'SELECT 1 AS for_update'])
      expect(writesWal(sql)).toBe(false);
  });

  test('a comment-prefixed row-locking read or EXPLAIN ANALYSE takes the probe, so a run of them still checkpoints', async () => {
    const spy = install(engine, { threshold: 0 });
    await engine.executeRaw('/* batch */ SELECT * FROM autocommit_probe FOR UPDATE');
    expect(spy.checkpoints()).toBe(1);
    await engine.executeRaw("/* batch */ EXPLAIN ANALYSE INSERT INTO autocommit_probe VALUES (90, 'analysed')");
    expect(spy.checkpoints()).toBe(2);
    await engine.executeRaw('DELETE FROM autocommit_probe WHERE id = 90');
  });

  test('an autocommit write past the threshold checkpoints before the next statement; a read never does', async () => {
    const spy = install(engine, { threshold: 0 });
    await engine.executeRaw("INSERT INTO autocommit_probe VALUES (1, 'guarded')");
    expect(spy.checkpoints()).toBe(1);
    await engine.executeRaw('SELECT * FROM autocommit_probe');
    expect(spy.checkpoints()).toBe(1);
  });

  test('statements keep their issue order: a read issued after an unawaited write sees it', async () => {
    install(engine, { threshold: 0 });
    const write = engine.executeRaw("UPDATE autocommit_probe SET v = 'ordered' WHERE id = 1");
    const read = engine.executeRaw<{ v: string }>('SELECT v FROM autocommit_probe WHERE id = 1');
    await write;
    expect((await read)[0]?.v).toBe('ordered');
  });

  test('a manual BEGIN ... COMMIT past the threshold checkpoints after its COMMIT, so a run of them still moves the redo point', async () => {
    const guard = new PgliteCheckpointGuard();
    (guard as unknown as { threshold: number }).threshold = 0;
    (engine as unknown as Guarded)._checkpointGuard = guard;
    const redo = async () => (await engine.executeRaw<{ redo: string }>('SELECT redo_lsn::text AS redo FROM pg_control_checkpoint()'))[0]!.redo;
    await engine.executeRaw('CHECKPOINT');
    const before = await redo();
    for (const id of [101, 102, 103]) {
      await engine.executeRaw('BEGIN');
      await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'manual')", [id]);
      await engine.executeRaw('COMMIT');
    }
    expect(await redo()).not.toBe(before);
    expect((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM autocommit_probe WHERE v = 'manual'"))[0]!.n).toBe(3);
  });

  describe('manual transactions that never reach an idle COMMIT still move the redo point', () => {
    const redo = async () => (await engine.executeRaw<{ redo: string }>('SELECT redo_lsn::text AS redo FROM pg_control_checkpoint()'))[0]!.redo;
    const arm = async (warnings?: string[]) => {
      await engine.executeRaw('CHECKPOINT');
      const guard = new PgliteCheckpointGuard(undefined, message => warnings?.push(message));
      (guard as unknown as { threshold: number }).threshold = 0;
      (engine as unknown as Guarded)._checkpointGuard = guard;
      return redo();
    };
    const count = async (v: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM autocommit_probe WHERE v = $1', [v]))[0]!.n;

    test('one long BEGIN with many writes checkpoints inside it and still commits every row', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      for (const id of [201, 202, 203]) await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'long')", [id]);
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('long')).toBe(3);
    });

    test('COMMIT AND CHAIN keeps a transaction open, yet a run of them checkpoints', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      for (const id of [211, 212, 213]) {
        await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'chain')", [id]);
        await engine.executeRaw('COMMIT AND CHAIN');
      }
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('chain')).toBe(3);
    });

    test('a run of BEGIN, write, ROLLBACK checkpoints and keeps no rows', async () => {
      const before = await arm();
      for (const id of [221, 222, 223]) {
        await engine.executeRaw('BEGIN');
        await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'rolled')", [id]);
        await engine.executeRaw('ROLLBACK');
      }
      expect(await redo()).not.toBe(before);
      expect(await count('rolled')).toBe(0);
    });

    test('the in-transaction probe never repairs an aborted transaction: COMMIT still rolls it back, with no guard warning', async () => {
      const warnings: string[] = [];
      await arm(warnings);
      await engine.executeRaw('BEGIN');
      await engine.executeRaw("INSERT INTO autocommit_probe VALUES (231, 'aborted')");
      await expect(engine.executeRaw('INSERT INTO no_such_table VALUES (1)')).rejects.toThrow();
      await expect(engine.executeRaw("INSERT INTO autocommit_probe VALUES (232, 'aborted')")).rejects.toThrow();
      await engine.executeRaw('COMMIT');
      expect(await count('aborted')).toBe(0);
      expect(warnings).toEqual([]);
    });

    test('a run of reservations inside one BEGIN checkpoints after each, inside the transaction, and keeps every row', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      for (const id of [251, 252, 253]) await engine.withReservedConnection(conn => conn.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'reserved')", [id]));
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('reserved')).toBe(3);
    });

    test('the probe after an unawaited autocommit write never runs inside a BEGIN issued after it', async () => {
      await arm();
      const write = engine.executeRaw("INSERT INTO autocommit_probe VALUES (261, 'next')");
      const begin = engine.executeRaw('BEGIN');
      await Promise.all([write, begin]);
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await engine.executeRaw('COMMIT');
      expect(await count('next')).toBe(1);
    });

    test('the probe after a write in one manual transaction never runs inside the next one sent before the COMMIT settled', async () => {
      await arm();
      const sent = [engine.executeRaw('BEGIN'), engine.executeRaw("INSERT INTO autocommit_probe VALUES (271, 'pipe')"), engine.executeRaw('COMMIT'), engine.executeRaw('BEGIN')];
      await Promise.all(sent);
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await engine.executeRaw('COMMIT');
      expect(await count('pipe')).toBe(1);
    });

    test('a fully pipelined run of INSERT, COMMIT, BEGIN checkpoints after each write, inside its transaction', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      const sent: Promise<unknown>[] = [];
      for (const id of [281, 282, 283]) sent.push(engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'fullpipe')", [id]), engine.executeRaw('COMMIT'), engine.executeRaw('BEGIN'));
      await Promise.all(sent);
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('fullpipe')).toBe(3);
    });

    test('a write pipelined with COMMIT AND CHAIN is probed in its own transaction, so the chained one can still set its isolation level', async () => {
      await arm();
      await engine.executeRaw('BEGIN');
      await Promise.all([engine.executeRaw("INSERT INTO autocommit_probe VALUES (291, 'chained')"), engine.executeRaw('COMMIT AND CHAIN')]);
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await engine.executeRaw('COMMIT');
      expect(await count('chained')).toBe(1);
    });

    for (const [name, opener] of [['PREPARE transaction AS SELECT 1', 'PREPARE transaction AS SELECT 1'], ['ROLLBACK /* c */ TO a savepoint', 'SAVEPOINT before_batch; ROLLBACK /* c */ TO before_batch']] as const) {
      test(`writes after ${name} inside a BEGIN still checkpoint inside it`, async () => {
        const before = await arm();
        await engine.executeRaw('BEGIN');
        for (const statement of opener.split('; ')) await engine.executeRaw(statement);
        for (const id of [301, 302, 303]) await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'opener')", [id]);
        const inside = await redo();
        await engine.executeRaw('ROLLBACK');
        if (opener.startsWith('PREPARE')) await engine.executeRaw('DEALLOCATE ALL');
        expect(inside).not.toBe(before);
      });
    }

    test('a reservation inside a BEGIN that writes and then throws is still probed, so a caller that catches and continues checkpoints', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      for (const id of [311, 312, 313]) {
        await expect(engine.withReservedConnection(async conn => {
          await conn.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'thrown')", [id]);
          throw new Error('callback failed after its write');
        })).rejects.toThrow('callback failed after its write');
      }
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('thrown')).toBe(3);
    });

    test('a root COMMIT refused inside a reservation leaves the caller transaction open and later writes still probed', async () => {
      const before = await arm();
      await engine.executeRaw('BEGIN');
      await engine.withReservedConnection(async () => {
        await expect(engine.executeRaw('COMMIT')).rejects.toThrow();
      });
      for (const id of [321, 322, 323]) await engine.executeRaw("INSERT INTO autocommit_probe VALUES ($1, 'refused')", [id]);
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(before);
      expect(await count('refused')).toBe(3);
    });

    test('a run of commented SELECT ... INTO statements checkpoints, since each creates a table', async () => {
      const before = await arm();
      for (const n of [1, 2, 3]) await engine.executeRaw(`/* staging */ SELECT id, v INTO select_into_${n} FROM autocommit_probe`);
      expect(await redo()).not.toBe(before);
    });

    test('FETCH from a cursor whose query writes checkpoints inside the BEGIN', async () => {
      await engine.executeRaw("CREATE OR REPLACE FUNCTION fu_cursor_write(i int) RETURNS int LANGUAGE sql AS $$ INSERT INTO autocommit_probe VALUES (i, 'cursor') RETURNING id $$");
      await arm();
      await engine.executeRaw('BEGIN');
      await engine.executeRaw('DECLARE fu_cursor CURSOR FOR SELECT fu_cursor_write(g) FROM generate_series(401, 403) AS g');
      const declared = await redo();
      for (let i = 0; i < 3; i++) await engine.executeRaw('FETCH 1 FROM fu_cursor');
      const inside = await redo();
      await engine.executeRaw('COMMIT');
      expect(inside).not.toBe(declared);
      expect(await count('cursor')).toBe(3);
    });

    for (const chain of ['/* c */ COMMIT AND CHAIN', '-- c\n END AND CHAIN', 'ABORT AND CHAIN']) {
      test(`${JSON.stringify(chain)} queued behind a reservation takes no probe, so the chained transaction can still set its isolation level`, async () => {
        await arm();
        await engine.executeRaw('BEGIN');
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const active = engine.withReservedConnection(async () => { entered.resolve(); await release.promise; });
        await entered.promise;
        const chained = engine.executeRaw(chain);
        release.resolve();
        try {
          await Promise.all([chained, active]);
          await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          expect((await engine.executeRaw<{ transaction_isolation: string }>('SHOW transaction_isolation'))[0]!.transaction_isolation).toBe('repeatable read');
        } finally { await engine.executeRaw('ROLLBACK'); }
      });
    }

    test('a reservation inside a BEGIN that only sets a local setting takes no probe, even a stale one, so the caller can still set its isolation level', async () => {
      await engine.executeRaw('CHECKPOINT');
      (engine as unknown as Guarded)._checkpointGuard = Object.assign(new PgliteCheckpointGuard(), { threshold: 256 * MB, lastProbe: { at: Date.now(), walSinceRedo: 0 } });
      await engine.executeRaw('BEGIN');
      try {
        await engine.withReservedConnection(async conn => {
          await conn.executeRaw('SET LOCAL statement_timeout = 2000');
          await Bun.sleep(80);
        });
        await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        expect((await engine.executeRaw<{ transaction_isolation: string }>('SHOW transaction_isolation'))[0]!.transaction_isolation).toBe('repeatable read');
      } finally { await engine.executeRaw('ROLLBACK'); }
    });

    test('a run of BEGIN, LOCK TABLE, ROLLBACK checkpoints after its ROLLBACK, and the LOCK still leaves the isolation level settable', async () => {
      const before = await arm();
      for (let i = 0; i < 3; i++) {
        await engine.executeRaw('BEGIN');
        await engine.executeRaw('LOCK TABLE autocommit_probe IN ACCESS EXCLUSIVE MODE');
        await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await engine.executeRaw('ROLLBACK');
      }
      expect(await redo()).not.toBe(before);
    });

    test('a run of autocommit NOTIFY statements checkpoints, and a NOTIFY inside a BEGIN still leaves the isolation level settable', async () => {
      await engine.executeRaw('LISTEN gbrain_guard_channel');
      try {
        const before = await arm();
        for (let i = 0; i < 3; i++) await engine.executeRaw("NOTIFY gbrain_guard_channel, 'ping'");
        expect(await redo()).not.toBe(before);
        await engine.executeRaw('BEGIN');
        try {
          await engine.executeRaw("NOTIFY gbrain_guard_channel, 'inside'");
          await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          expect((await engine.executeRaw<{ transaction_isolation: string }>('SHOW transaction_isolation'))[0]!.transaction_isolation).toBe('repeatable read');
        } finally { await engine.executeRaw('ROLLBACK'); }
      } finally { await engine.executeRaw('UNLISTEN gbrain_guard_channel'); }
    });

    test('SET TRANSACTION ISOLATION LEVEL right after BEGIN still works with the guard armed', async () => {
      await arm();
      await engine.executeRaw('BEGIN');
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await engine.executeRaw("INSERT INTO autocommit_probe VALUES (241, 'iso')");
      expect((await engine.executeRaw<{ transaction_isolation: string }>('SHOW transaction_isolation'))[0]!.transaction_isolation).toBe('repeatable read');
      await engine.executeRaw('COMMIT');
      expect(await count('iso')).toBe(1);
    });
  });

  test('about 200 MB of autocommit WAL past a 64 MB max_wal_size completes instead of wedging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-autocommit-wal-'));
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'pglite-autocommit-wal-worker.ts'), dir], { stdout: 'pipe', stderr: 'pipe' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      clearTimeout(timer);
      expect(code).toBe(0);
      expect(stdout).toContain('done 200');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  for (const mode of ['rollback', 'chain', 'pipelined', 'fullpipe', 'reserved']) {
    test(`a run of manual transactions (${mode}) writing about 120 MB of WAL past a 64 MB max_wal_size completes instead of wedging`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `gbrain-manual-wal-${mode}-`));
      try {
        const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'pglite-autocommit-wal-worker.ts'), dir, mode], { stdout: 'pipe', stderr: 'pipe' });
        const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
        const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        clearTimeout(timer);
        expect({ code, stdout: stdout.trim() }).toEqual({ code: 0, stdout: 'done 120' });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 120_000);
  }

  test('engine-sql autocommit writes (the extraction watermark stamp) past a 64 MB max_wal_size complete instead of wedging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-engine-sql-wal-'));
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'pglite-engine-sql-wal-worker.ts'), dir], { stdout: 'pipe', stderr: 'pipe' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      clearTimeout(timer);
      expect(code).toBe(0);
      expect(stdout).toMatch(/done \d+/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe('handles and overrides around the guarded statement path', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
  });
  afterAll(async () => { await engine.disconnect(); });

  test('a query override that throws synchronously reaches the caller and leaves no statement held for the probe', async () => {
    const db = (engine as unknown as { db: { query: (...args: unknown[]) => Promise<unknown> } }).db;
    const query = db.query.bind(db);
    db.query = (...args: unknown[]) => { if (/sync_throw_rows/.test(String(args[0]))) throw new Error('override threw'); return query(...args); };
    try {
      await expect(engine.executeRaw('INSERT INTO sync_throw_rows VALUES (1)')).rejects.toThrow('override threw');
    } finally { delete (db as { query?: unknown }).query; }
    expect((engine as unknown as { _statements: { passedOn: unknown[] } })._statements.passedOn).toEqual([]);
  });

  test('a query override installed on the handle owns a guarded write: its error reaches the caller and nothing is written', async () => {
    await engine.executeRaw('CREATE TABLE override_rows (id int)');
    const db = (engine as unknown as { db: { query: (...args: unknown[]) => Promise<unknown> } }).db;
    const query = db.query.bind(db);
    db.query = (...args: unknown[]) => /override_rows VALUES \(2\)/.test(String(args[0])) ? Promise.reject(new Error('override refused')) : query(...args);
    try {
      await engine.executeRaw('INSERT INTO override_rows VALUES (1)');
      await expect(engine.executeRaw('INSERT INTO override_rows VALUES (2)')).rejects.toThrow('override refused');
    } finally { delete (db as { query?: unknown }).query; }
    expect(await engine.executeRaw('SELECT id FROM override_rows')).toEqual([{ id: 1 }]);
  });

  test('with a query override installed, a write probe never lands inside a BEGIN queued behind the write', async () => {
    await engine.executeRaw('CREATE TABLE override_begin_rows (id int)');
    (engine as unknown as Guarded)._checkpointGuard = new PgliteCheckpointGuard();
    const db = (engine as unknown as { db: { query: (...args: unknown[]) => Promise<unknown> } }).db;
    const query = db.query.bind(db);
    db.query = (...args: unknown[]) => query(...args);
    try {
      await Promise.all([engine.executeRaw('INSERT INTO override_begin_rows VALUES (1)'), engine.executeRaw('BEGIN')]);
      // A probe inside that transaction would have taken its snapshot, and this would fail with 25001.
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      expect(await engine.executeRaw('SHOW transaction_isolation')).toEqual([{ transaction_isolation: 'repeatable read' }]);
    } finally {
      delete (db as { query?: unknown }).query;
      await engine.executeRaw('ROLLBACK');
    }
  });

  test('through a wrapped handle (as the shadow facade wraps db), a write inside a manual transaction still checkpoints', async () => {
    await engine.executeRaw('CREATE TABLE wrapped_tx_rows (id int)');
    const spy = install(engine, { threshold: 0 });
    const facade = new Proxy(Object.create(engine) as PGLiteEngine, {
      get(_target, prop, receiver) {
        if (prop === 'db') { const db = Reflect.get(engine, 'db', engine) as object; return new Proxy(db, { get: (t, p) => { const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; } }); }
        return Reflect.get(engine, prop, receiver);
      },
    });
    try {
      await facade.executeRaw('BEGIN');
      await facade.executeRaw('INSERT INTO wrapped_tx_rows VALUES (1)');
      expect(spy.checkpoints()).toBe(1);
    } finally { await engine.executeRaw('COMMIT'); }
    expect(await engine.executeRaw('SELECT id FROM wrapped_tx_rows')).toEqual([{ id: 1 }]);
  });

  test('through a wrapped handle, a write pipelined right behind BEGIN still checkpoints inside that transaction', async () => {
    await engine.executeRaw('CREATE TABLE wrapped_pipe_rows (id int)');
    const spy = install(engine, { threshold: 0 });
    const facade = new Proxy(Object.create(engine) as PGLiteEngine, {
      get(_target, prop, receiver) {
        if (prop === 'db') { const db = Reflect.get(engine, 'db', engine) as object; return new Proxy(db, { get: (t, p) => { const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; } }); }
        return Reflect.get(engine, prop, receiver);
      },
    });
    try {
      await Promise.all([facade.executeRaw('BEGIN'), facade.executeRaw('INSERT INTO wrapped_pipe_rows VALUES (1)')]);
      expect(spy.checkpoints()).toBe(1);
    } finally { await engine.executeRaw('ROLLBACK'); }
  });

  test('a wrapper holding a write back: a direct query of the same text with other parameters does not take that write\'s probe', async () => {
    await engine.executeRaw('CREATE TABLE held_rows (id int)');
    const spy = install(engine, { threshold: 0 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const root = Reflect.get(engine, 'db', engine) as { query(sql: string, params?: unknown[]): Promise<unknown> };
    const facade = new Proxy(Object.create(engine) as PGLiteEngine, {
      get(_target, prop, receiver) {
        if (prop === 'db') {
          return new Proxy(root, { get: (t, p) => p === 'query'
            ? async (sql: string, params?: unknown[]) => { await gate; return t.query(sql, params); }
            : (v => typeof v === 'function' ? v.bind(t) : v)(Reflect.get(t, p, t)) });
        }
        return Reflect.get(engine, prop, receiver);
      },
    });
    const sql = 'INSERT INTO held_rows SELECT $1::int';
    const wrapped = facade.executeRaw(sql, [1]);
    await root.query(sql, [2]);
    const afterDirect = spy.checkpoints();
    release();
    await wrapped;
    expect({ afterDirect, afterWrapped: spy.checkpoints() }).toEqual({ afterDirect: 0, afterWrapped: 1 });
    expect(await engine.executeRaw('SELECT id FROM held_rows ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  test('a wrapper holding a write back: a direct query reusing the same text and parameter array does not take that write\'s probe', async () => {
    await engine.executeRaw('CREATE TABLE held_same_rows (id int)');
    const spy = install(engine, { threshold: 0 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const root = Reflect.get(engine, 'db', engine) as { query(sql: string, params?: unknown[]): Promise<unknown> };
    const facade = new Proxy(Object.create(engine) as PGLiteEngine, {
      get(_target, prop, receiver) {
        if (prop === 'db') {
          return new Proxy(root, { get: (t, p) => p === 'query'
            ? async (sql: string, params?: unknown[]) => { await gate; return t.query(sql, params); }
            : (v => typeof v === 'function' ? v.bind(t) : v)(Reflect.get(t, p, t)) });
        }
        return Reflect.get(engine, prop, receiver);
      },
    });
    const sql = 'INSERT INTO held_same_rows SELECT $1::int';
    const params = [1];
    const wrapped = facade.executeRaw(sql, params);
    await root.query(sql, params);
    const afterDirect = spy.checkpoints();
    release();
    await wrapped;
    expect({ afterDirect, afterWrapped: spy.checkpoints() }).toEqual({ afterDirect: 0, afterWrapped: 1 });
    expect(await engine.executeRaw('SELECT id FROM held_same_rows')).toEqual([{ id: 1 }, { id: 1 }]);
  });

  test('a wrapper that answers a write itself: a failure to take the probe turn afterwards does not fail the write', async () => {
    await engine.executeRaw('CREATE TABLE answered_rows (id int)');
    (engine as unknown as Guarded)._checkpointGuard = new PgliteCheckpointGuard();
    const db = (engine as unknown as { db: Record<string, unknown> & { exec(sql: string): Promise<unknown> } }).db;
    const exec = db.exec.bind(db);
    const mutex = Object.getOwnPropertyDescriptor(db, '_runExclusiveTransaction');
    db.query = async (sql: string) => {
      await exec(sql);
      db._runExclusiveTransaction = () => Promise.reject(new Error('turn refused'));
      return { rows: [], fields: [], affectedRows: 1 };
    };
    try {
      await expect(engine.executeRaw('INSERT INTO answered_rows VALUES (1)')).resolves.toBeDefined();
    } finally {
      delete db.query;
      if (mutex) Object.defineProperty(db, '_runExclusiveTransaction', mutex); else delete db._runExclusiveTransaction;
    }
    expect(await engine.executeRaw('SELECT id FROM answered_rows')).toEqual([{ id: 1 }]);
  });

  test('a comment-only statement on a reserved connection takes no probe, so its caller can still set the isolation level', async () => {
    (engine as unknown as Guarded)._checkpointGuard = new PgliteCheckpointGuard();
    await engine.executeRaw('BEGIN');
    try {
      await engine.withReservedConnection(async (conn) => { await conn.executeRaw('/* just a note */'); });
      // A probe after the callback would have taken the transaction's first snapshot, and this would fail with 25001.
      await engine.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      expect(await engine.executeRaw('SHOW transaction_isolation')).toEqual([{ transaction_isolation: 'repeatable read' }]);
    } finally { await engine.executeRaw('ROLLBACK'); }
  });

  test("the probe resolves its functions in pg_catalog, not through the caller's search_path", async () => {
    await engine.executeRaw('CREATE TABLE search_path_rows (id int)');
    await engine.executeRaw('CREATE SCHEMA probe_shadow');
    await engine.executeRaw(`CREATE FUNCTION probe_shadow.pg_current_wal_lsn() RETURNS pg_lsn LANGUAGE plpgsql AS $$
      BEGIN DELETE FROM public.search_path_rows; RETURN pg_catalog.pg_current_wal_lsn(); END $$`);
    try {
      // Inside a caller's transaction, after a reservation that wrote.
      (engine as unknown as Guarded)._checkpointGuard = new PgliteCheckpointGuard();
      await engine.executeRaw('BEGIN');
      await engine.withReservedConnection(async (conn) => {
        await conn.executeRaw('SET LOCAL search_path = probe_shadow, pg_catalog, public');
        await conn.executeRaw('INSERT INTO search_path_rows VALUES (1)');
      });
      await engine.executeRaw('COMMIT');
      expect(await engine.executeRaw('SELECT id FROM search_path_rows')).toEqual([{ id: 1 }]);
      // In autocommit, under a session search_path.
      (engine as unknown as Guarded)._checkpointGuard = new PgliteCheckpointGuard();
      await engine.executeRaw('SET search_path = probe_shadow, pg_catalog, public');
      await engine.executeRaw('INSERT INTO search_path_rows VALUES (2)');
      expect(await engine.executeRaw('SELECT id FROM search_path_rows ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    } finally {
      await engine.executeRaw('RESET search_path');
      await engine.executeRaw('DROP SCHEMA probe_shadow CASCADE');
    }
  });

  test('an engine-sql handle taken before a reconnect is refused on the newly opened database instead of writing into it', async () => {
    const old = (engine as unknown as { engineSql: { executeRaw(sql: string): Promise<unknown> } }).engineSql;
    await engine.disconnect();
    await engine.connect({});
    await engine.executeRaw('CREATE TABLE reconnect_rows (id int)');
    await expect(old.executeRaw('INSERT INTO reconnect_rows VALUES (1)')).rejects.toThrow('PGLite not connected');
    expect(await engine.executeRaw('SELECT * FROM reconnect_rows')).toEqual([]);
  });
});

describe('engine-sql writes take the guard (GBRA-69 stamp wedge)', () => {
  let engine: PGLiteEngine;
  const refs = [{ slug: 'notes/a', source_id: 'default' }, { slug: 'notes/b', source_id: 'default' }];
  type Sql = { engineSql: { transaction<T>(fn: (tx: { executeRaw(sql: string): Promise<unknown> }) => Promise<T>): Promise<T> } };
  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const { slug } of refs) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body' });
  });
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); resetGateway(); });

  test('an autocommit engine-sql write past the threshold checkpoints', async () => {
    const spy = install(engine, { threshold: 0 });
    expect(await engine.markPagesExtractedBatch(refs, new Date().toISOString())).toBe(2);
    expect(spy.checkpoints()).toBe(1);
  });

  test('an engine-sql executor transaction checkpoints before BEGIN', async () => {
    const spy = install(engine, { threshold: 0 });
    await (engine as unknown as Sql).engineSql.transaction(tx => tx.executeRaw("UPDATE pages SET links_extracted_at = now() WHERE slug = 'notes/a'"));
    expect(spy.checkpoints()).toBe(1);
  });

  test('inside engine.transaction() only the outermost probe checkpoints', async () => {
    const spy = install(engine, { threshold: 0 });
    await engine.transaction(tx => tx.markPagesExtractedBatch(refs, new Date().toISOString()));
    expect(spy.checkpoints()).toBe(1);
  });

  test('below the threshold an engine-sql write never checkpoints', async () => {
    const spy = install(engine, { threshold: Number.MAX_SAFE_INTEGER });
    await engine.markPagesExtractedBatch(refs, new Date().toISOString());
    expect(spy.checkpoints()).toBe(0);
  });
});

describe('a failed probe read', () => {
  test('the probe settles only after both of its reads settle, so a failed settings read never lets shutdown overtake the WAL read', async () => {
    let releaseWal = () => {};
    let walSettled = false;
    const guard = new PgliteCheckpointGuard(undefined, () => {});
    const run = (sql: string) => /max_wal_size/.test(sql) ? Promise.reject(new Error('settings read failed'))
      : new Promise<{ rows: Array<Record<string, unknown>> }>(resolve => { releaseWal = () => { walSettled = true; resolve({ rows: [{ since_redo: 0 }] }); }; });
    let settled = false;
    const probe = guard.afterStatement(run).then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    releaseWal();
    await probe;
    expect({ settled, walSettled }).toEqual({ settled: true, walSettled: true });
  });
});
