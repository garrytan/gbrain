/**
 * PGLite has one connection. `withReservedConnection` callers such as the
 * backfill batch writer (src/core/backfill-base.ts `writeBatch`) send their own
 * BEGIN / UPDATE / COMMIT on it. Another caller's statements must never run
 * inside that open batch: a reader that sets its isolation level would abort
 * the batch (and the batch's COMMIT would then report success after a silent
 * rollback), and another caller's transaction or write would commit, or be
 * rolled back with, the batch.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: a reserved batch on PGLite is atomic and isolated; COMMIT never
 *    reports success after a rollback, ROLLBACK undoes only the batch.
 * 2. Fails when the reserved callback stops holding PGLite's single connection
 *    (statements from other callers interleave between BEGIN and COMMIT), when
 *    a callback that calls the engine instead of `conn` hangs or succeeds
 *    instead of getting PgliteReservedReentryError (also when another engine's
 *    reservation is nested inside it), when a `conn` used after its callback
 *    returned still runs (inside another caller's transaction, also inside a
 *    page transaction), when a callback returns with a transaction still open
 *    on `conn` (it reports success and the next caller runs inside it), when a
 *    statement sent as the callback settles runs after the caller moved on,
 *    when a reservation started from a finished one (or a timer left by one)
 *    keeps it reachable, when a reservation rolls back a transaction its caller
 *    opened before it (an engine-level BEGIN), when a callback error leaves its
 *    own transaction open, when a failed cleanup ROLLBACK lets the next caller
 *    run inside the open writes (also a statement queued before the ROLLBACK
 *    failed: it would commit the failed callback's rows, or be acknowledged
 *    and then lost), when a callback inside its caller's engine-level BEGIN
 *    can COMMIT or ROLLBACK that transaction (the caller's ROLLBACK then reports
 *    success with the callback's write saved, or the caller's COMMIT reports
 *    success with its own write undone; also a reservation inside
 *    engine.transaction()), when a PGlite upgrade drops or renames
 *    the private mutex the reservation relies on, when a stale cached plan fails an autocommit
 *    read instead of being prepared again, when two engines reserved in opposite
 *    orders wait for each other, when a query method saved before a reservation
 *    queues behind it, when a checkpoint requested during a batch runs inside
 *    it, deadlocks, or loses its writes, when a write queued behind a batch
 *    skips the WAL probe a write outside one gets, or when disconnect() from
 *    inside a callback waits out the close deadline instead of being refused,
 *    or when a snapshot transaction opened after an engine-level BEGIN fails
 *    with 25001 because the WAL probe ran inside the open transaction first,
 *    when a write queued behind a reservation inside an engine-level BEGIN is
 *    followed by a WAL probe that aborts the caller's transaction while its
 *    COMMIT reports success, when a reservation requested behind an unawaited
 *    COMMIT skips its probe (the open-transaction check ran before the
 *    connection was held), or when disconnect() from a reservation inside
 *    engine.transaction() waits out the close deadline.
 * 3. Existing coverage (engine-parity lifecycle, backfill-base) runs one caller
 *    at a time, so it never interleaves a second caller into an open batch.
 * 4. No production seam: plain PGLiteEngine on a file-backed brain; the
 *    retention cases use PgliteStatementCache on a stub database, and the
 *    failed-cleanup cases inject the ROLLBACK failure into the cache's private
 *    statement runner on a separate engine (in memory, or file-backed in a temp
 *    directory when the test reopens it).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PgliteCheckpointGuard } from '../src/core/pglite-engine/checkpoint-guard.ts';
import { PGLITE_PRIVATE_MEMBERS, PgliteStatementCache } from '../src/core/pglite-statements.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-pglite-reserved-lane-'));
let engine: PGLiteEngine;
/** A second, in-memory engine for nesting one engine's reservation inside another's. */
let other: PGLiteEngine;
/** A third in-memory engine whose ROLLBACK is made to fail, so it is broken on purpose and used by one test only. */
let lone: PGLiteEngine;
/** A file-backed engine whose ROLLBACK is made to fail and that is reopened to read what was saved; used by one test only. */
const queuedDir = mkdtempSync(join(tmpdir(), 'gbrain-pglite-reserved-queued-'));
let queued: PGLiteEngine;
/** In-memory engines that one test each disconnects or restricts, so the shared engines stay usable. */
let disconnecting: PGLiteEngine;
let disconnectingInTransaction: PGLiteEngine;
let walBarred: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_path: dataDir });
  await engine.initSchema();
  other = new PGLiteEngine();
  await other.connect({});
  lone = new PGLiteEngine();
  await lone.connect({});
  queued = new PGLiteEngine();
  await queued.connect({ database_path: queuedDir });
  disconnecting = new PGLiteEngine();
  await disconnecting.connect({});
  disconnectingInTransaction = new PGLiteEngine();
  await disconnectingInTransaction.connect({});
  walBarred = new PGLiteEngine();
  await walBarred.connect({});
});

afterAll(async () => {
  // Each cleanup runs even when setup stopped part way or an earlier cleanup failed.
  for (const single of [disconnecting, disconnectingInTransaction, walBarred]) await single?.disconnect().catch(() => {});
  await lone?.disconnect().catch(() => {});
  await queued?.disconnect().catch(() => {});
  rmSync(queuedDir, { recursive: true, force: true });
  await other?.disconnect().catch(() => {});
  await engine?.disconnect().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
});

const title = async (slug: string) =>
  (await engine.executeRaw<{ title: string }>('SELECT title FROM pages WHERE slug = $1', [slug]))[0]?.title;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Makes the engine's cleanup ROLLBACK fail, through the cache's private statement runner. */
function failRollback(target: PGLiteEngine) {
  const statements = (target as unknown as { _statements: { executeUnnamed(sql: string, params: unknown[]): Promise<unknown> } })._statements;
  const original = statements.executeUnnamed.bind(statements);
  statements.executeUnnamed = async (sql, params) => {
    if (sql === 'ROLLBACK') throw new Error('injected ROLLBACK failure');
    return original(sql, params);
  };
}

/** Lets a concurrent caller run as far as it can (it settles, or it is still queued after the bound). */
const settleOrWait = (work: Promise<unknown>) =>
  Promise.race([work.then(() => undefined, () => undefined), sleep(250)]);

/** A call's outcome within a bound: 'resolved', its error code (or message), or 'deadlock' when it never settles. */
const bounded = (work: Promise<unknown>, ms = 2_000) => Promise.race([
  work.then(() => 'resolved', (error: { code?: string }) => error?.code ?? String(error)),
  sleep(ms).then(() => 'deadlock'),
]);

/**
 * Opens a batch the way backfill-base writeBatch does (BEGIN, UPDATE on the
 * reserved conn) and holds it open until `end` sends COMMIT or ROLLBACK.
 * Concurrent callers start outside the callback, as another request would.
 */
async function openBatch(onEnd: () => void = () => {}) {
  const opened = Promise.withResolvers<void>();
  const ending = Promise.withResolvers<'COMMIT' | 'ROLLBACK'>();
  const done = engine.withReservedConnection(async conn => {
    await conn.executeRaw('BEGIN');
    await conn.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-batch', 'New Title']);
    opened.resolve();
    await conn.executeRaw(await ending.promise);
    onEnd();
  });
  await Promise.race([opened.promise, done]);
  return { end: (sql: 'COMMIT' | 'ROLLBACK') => { ending.resolve(sql); return done; } };
}

beforeEach(async () => {
  for (const slug of ['lane-batch', 'lane-other']) {
    await engine.putPage(slug, { type: 'note', title: 'Old Title', compiled_truth: `body of ${slug}` });
  }
});

describe('PGLite withReservedConnection holds the single connection for the whole callback', () => {
  test('a snapshot reader during an open batch neither aborts the batch nor turns its COMMIT into a silent rollback', async () => {
    const batch = await openBatch();
    // The reader shape of src/core/ops/pages.ts (get_page fuzzy fallback) and ops/valid-time-read.ts.
    const reader = engine.transaction(async tx => {
      await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return tx.executeRaw<{ title: string }>('SELECT title FROM pages WHERE slug = $1', ['lane-batch']);
    });
    await settleOrWait(reader);
    let batchError: unknown;
    try { await batch.end('COMMIT'); } catch (error) { batchError = error; }
    const readerOutcome = await reader.then(rows => ({ rows }), (error: unknown) => ({ error: String(error) }));
    // The batch either committed its write, or failed loudly. Never: success with the write gone.
    if (batchError === undefined) expect(await title('lane-batch')).toBe('New Title');
    else expect(await title('lane-batch')).toBe('Old Title');
    expect(batchError).toBeUndefined();
    // The reader ran after the batch, as a transaction of its own.
    expect(readerOutcome).toEqual({ rows: [{ title: 'New Title' }] });
  });

  test('a ROLLBACK after a mid-batch reader undoes the batch write (the reader does not commit it)', async () => {
    const batch = await openBatch();
    const reader = engine.transaction(tx => tx.executeRaw('SELECT title FROM pages WHERE slug = $1', ['lane-batch']));
    await settleOrWait(reader);
    await batch.end('ROLLBACK');
    const seen = await reader;
    expect(await title('lane-batch')).toBe('Old Title');
    // The reader never saw the batch's uncommitted write.
    expect(seen).toEqual([{ title: 'Old Title' }]);
  });

  test("a batch ROLLBACK does not undo another caller's write made while the batch was open", async () => {
    const batch = await openBatch();
    const other = engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Other Title']);
    await settleOrWait(other);
    await batch.end('ROLLBACK');
    await other;
    expect(await title('lane-batch')).toBe('Old Title');
    expect(await title('lane-other')).toBe('Other Title');
  });

  test('a callback error releases the connection and leaves the engine usable', async () => {
    await expect(engine.withReservedConnection(async conn => {
      await conn.executeRaw('SELECT 1');
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await title('lane-batch')).toBe('Old Title');
  });

  test('a callback that calls the engine instead of conn gets PgliteReservedReentryError, never a hang', async () => {
    const executor = (engine as unknown as { engineSql: { transaction(fn: (tx: unknown) => Promise<unknown>): Promise<unknown> } }).engineSql;
    const outcomes: Record<string, string> = {};
    const reservation = engine.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-batch', 'New Title']);
      outcomes.read = await bounded(engine.executeRaw('SELECT 1'));
      outcomes.write = await bounded(engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Reentrant']));
      outcomes.getPage = await bounded(engine.getPage('lane-other'));
      outcomes.transaction = await bounded(engine.transaction(tx => tx.executeRaw('SELECT 1')));
      outcomes.executorTransaction = await bounded(executor.transaction(async () => undefined));
      outcomes.reserve = await bounded(engine.withReservedConnection(inner => inner.executeRaw('SELECT 1')));
      // The reservation still works after the refusals, and its COMMIT keeps its write.
      await conn.executeRaw('COMMIT');
    });
    expect(await bounded(reservation, 10_000)).toBe('resolved');
    const refused = 'pglite_reserved_reentry';
    expect(outcomes).toEqual({ read: refused, write: refused, getPage: refused, transaction: refused, executorTransaction: refused, reserve: refused });
    expect(await title('lane-batch')).toBe('New Title');
    expect(await title('lane-other')).toBe('Old Title');
    // After the callback, the same calls run normally.
    expect(await bounded(engine.transaction(tx => tx.executeRaw('SELECT 1')))).toBe('resolved');
  });

  test("a reservation held around another engine's reservation still refuses its own engine's calls", async () => {
    let outcome = '';
    const outer = engine.withReservedConnection(() =>
      other.withReservedConnection(async () => { outcome = await bounded(engine.executeRaw('SELECT 1')); }));
    expect(await bounded(outer, 10_000)).toBe('resolved');
    expect(outcome).toBe('pglite_reserved_reentry');
  });

  test("a conn used after its callback returned is refused, so it cannot end another caller's transaction", async () => {
    let escaped: { executeRaw(sql: string): Promise<unknown> } | undefined;
    await engine.withReservedConnection(async conn => { escaped = conn; });
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writer = engine.transaction(async tx => {
      await tx.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Other Title']);
      opened.resolve();
      await release.promise;
    });
    await opened.promise;
    const late = await bounded(escaped!.executeRaw('ROLLBACK'));
    release.resolve();
    expect(await bounded(writer, 10_000)).toBe('resolved');
    expect(late).toBe('pglite_reservation_closed');
    expect(await title('lane-other')).toBe('Other Title');
  });

  test('a conn kept from a reservation inside a page transaction is refused after its callback, so it cannot roll back the transaction', async () => {
    let escaped: { executeRaw(sql: string): Promise<unknown> } | undefined;
    let late = '';
    const writer = engine.transaction(async tx => {
      await tx.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Tx Title']);
      await tx.withReservedConnection(async conn => { escaped = conn; });
      late = await bounded(escaped!.executeRaw('ROLLBACK'));
    });
    expect(await bounded(writer, 10_000)).toBe('resolved');
    expect(late).toBe('pglite_reservation_closed');
    expect(await title('lane-other')).toBe('Tx Title');
  });

  test('a callback that returns with a transaction open on conn fails loudly, and the open transaction is rolled back', async () => {
    const outcome = await bounded(engine.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-batch', 'Open Title']);
    }), 10_000);
    expect(outcome).toBe('pglite_reservation_open_transaction');
    expect(await title('lane-batch')).toBe('Old Title');
    // The next caller runs in a transaction of its own, not inside the one the callback left.
    await engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Other Title']);
    await expect(engine.executeRaw('ROLLBACK')).resolves.toBeDefined();
    expect(await title('lane-other')).toBe('Other Title');
  });

  test('a statement sent as the callback settles never runs after the caller moved on', async () => {
    for (let hops = 0; hops < 12; hops++) {
      let late: Promise<unknown> | undefined;
      const outcome = await bounded(engine.withReservedConnection(async conn => {
        let chain: Promise<unknown> = Promise.resolve();
        for (let i = 0; i < hops; i++) chain = chain.then(() => undefined);
        late = chain.then(() => conn.executeRaw('BEGIN READ ONLY'));
      }), 10_000);
      const lateOutcome = await bounded(late!);
      // Refused once the callback settled, or run inside the reservation and rolled back with a loud error.
      expect([
        ['resolved', 'pglite_reservation_closed'],
        ['pglite_reservation_open_transaction', 'resolved'],
      ]).toContainEqual([outcome, lateOutcome]);
      const [mode] = await engine.executeRaw<{ transaction_read_only: string }>('SHOW transaction_read_only');
      expect({ hops, readOnly: mode?.transaction_read_only }).toEqual({ hops, readOnly: 'off' });
    }
  });

  test('a reservation started from a timer inside a finished reservation does not keep the finished one reachable', async () => {
    const stub = {
      _checkReady: async () => {},
      _runExclusiveTransaction: <T,>(fn: () => Promise<T>) => fn(),
      _runExclusiveQuery: <T,>(fn: () => Promise<T>) => fn(),
      syncToFs: async () => {},
      isInTransaction: () => false,
    };
    const caches: WeakRef<PgliteStatementCache>[] = [];
    // A recurring worker: each run starts the next from a timer, so the next run inherits the async context of the one before.
    const reachable = await new Promise<number>((resolve, reject) => {
      const step = (left: number) => {
        if (left === 0) {
          Bun.gc(true);
          resolve(caches.filter(ref => ref.deref() !== undefined).length);
          return;
        }
        const cache = new PgliteStatementCache(stub as never);
        caches.push(new WeakRef(cache));
        cache.reserve(async () => { setTimeout(() => step(left - 1), 0); }).catch(reject);
      };
      step(40);
    });
    // Measured from inside the still-running worker: only runs that have not finished may stay reachable.
    expect(reachable).toBeLessThan(5);
  });

  test('a callback error rolls back the transaction it opened, and the next transaction commits normally', async () => {
    await expect(engine.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-batch', 'Changed']);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await title('lane-batch')).toBe('Old Title');
    await engine.transaction(tx => tx.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Independent']));
    expect(await title('lane-other')).toBe('Independent');
  });

  test("inside its caller's engine-level BEGIN, a callback's COMMIT is refused, so the caller's ROLLBACK still undoes the callback's write", async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS lane_caller_tx (id int)');
    await engine.executeRaw('DELETE FROM lane_caller_tx');
    let inner = '';
    await engine.executeRaw('BEGIN');
    try {
      await engine.executeRaw('INSERT INTO lane_caller_tx VALUES (1)');
      await engine.withReservedConnection(async conn => {
        await conn.executeRaw('INSERT INTO lane_caller_tx VALUES (2)');
        inner = await bounded(conn.executeRaw('COMMIT'));
      });
    } finally {
      await engine.executeRaw('ROLLBACK');
    }
    expect(inner).toBe('pglite_reservation_caller_transaction');
    expect(await engine.executeRaw('SELECT id FROM lane_caller_tx')).toEqual([]);
  });

  test("inside its caller's engine-level BEGIN, transaction control on conn is refused, and the caller's COMMIT keeps both writes", async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS lane_caller_tx (id int)');
    await engine.executeRaw('DELETE FROM lane_caller_tx');
    const refused: string[] = [];
    const prepared: unknown[] = [];
    await engine.executeRaw('BEGIN');
    try {
      await engine.executeRaw('INSERT INTO lane_caller_tx VALUES (1)');
      await engine.withReservedConnection(async conn => {
        await conn.executeRaw('INSERT INTO lane_caller_tx VALUES (2)');
        // A name that only starts with a transaction keyword is not transaction control. PostgreSQL
        // continues a name with any non-ASCII character, such as a combining accent or a currency sign,
        // and matches keywords after folding ASCII letters only (a long s is not an s).
        for (const name of ['transaction1', 'transaction\u0301', 'transaction\u20ac', 'tran\u017faction']) {
          await conn.executeRaw(`PREPARE ${name} AS SELECT 1 AS n`);
          prepared.push(await conn.executeRaw(`EXECUTE ${name}`));
          await conn.executeRaw(`DEALLOCATE ${name}`);
        }
        // TRANSACTION is an unreserved keyword, so it is also a valid name when AS or a parameter list follows it.
        await conn.executeRaw('PREPARE transaction AS SELECT 1 AS n');
        prepared.push(await conn.executeRaw('EXECUTE transaction'));
        await conn.executeRaw('DEALLOCATE transaction');
        await conn.executeRaw('PREPARE /* x */ transaction /* y */ (int) AS SELECT $1::int AS n');
        prepared.push(await conn.executeRaw('EXECUTE transaction (1)'));
        await conn.executeRaw('DEALLOCATE transaction');
        for (const sql of ['ROLLBACK', '  -- note\n/* c */ commit', '/* outer /* inner */ tail */ COMMIT', '; COMMIT', '-- note\rCOMMIT', 'END', 'ABORT', 'BEGIN',
          'START /* x */ TRANSACTION', "PREPARE /* x */ TRANSACTION 'lane_p1'", 'PREPARE TRANSACTION $$lane_p2$$', 'SAVEPOINT s1', 'RELEASE SAVEPOINT s1', 'ROLLBACK TO SAVEPOINT s1']) {
          refused.push(await bounded(conn.executeRaw(sql)));
        }
      });
    } finally {
      await engine.executeRaw('COMMIT');
    }
    expect(refused).toEqual(Array(14).fill('pglite_reservation_caller_transaction'));
    expect(prepared).toEqual(Array(6).fill([{ n: 1 }]));
    expect(await engine.executeRaw('SELECT id FROM lane_caller_tx ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  test("inside engine.transaction(), a reservation's COMMIT on conn is refused, so the transaction's failure still rolls back both writes", async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS lane_caller_tx (id int)');
    await engine.executeRaw('DELETE FROM lane_caller_tx');
    let inner = '';
    let nested = '';
    const outcome = await bounded(engine.transaction(async tx => {
      await tx.executeRaw('INSERT INTO lane_caller_tx VALUES (1)');
      await tx.withReservedConnection(async conn => {
        await conn.executeRaw('INSERT INTO lane_caller_tx VALUES (2)');
        inner = await bounded(conn.executeRaw('COMMIT'));
        nested = await bounded(conn.executeRaw('/* outer /* inner */ tail */ COMMIT'));
      });
      throw new Error('caller fails');
    }));
    expect({ inner, nested, outcome }).toEqual({ inner: 'pglite_reservation_caller_transaction', nested: 'pglite_reservation_caller_transaction', outcome: 'Error: caller fails' });
    expect(await engine.executeRaw('SELECT id FROM lane_caller_tx')).toEqual([]);
  });

  test('outside a caller transaction, a callback still runs its own BEGIN and COMMIT on conn', async () => {
    await engine.executeRaw('CREATE TABLE IF NOT EXISTS lane_caller_tx (id int)');
    await engine.executeRaw('DELETE FROM lane_caller_tx');
    await engine.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('INSERT INTO lane_caller_tx VALUES (3)');
      await conn.executeRaw('COMMIT');
    });
    expect(await engine.executeRaw('SELECT id FROM lane_caller_tx')).toEqual([{ id: 3 }]);
  });

  test('the installed PGlite still has the private mutex members a reservation relies on, and every query path takes that mutex', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    for (const member of PGLITE_PRIVATE_MEMBERS) expect(typeof (PGlite.prototype as unknown as Record<string, unknown>)[member]).toBe('function');
    const db = await PGlite.create();
    try {
      const raw = db as unknown as { _runExclusiveTransaction<T>(fn: () => Promise<T>): Promise<T> };
      const original = raw._runExclusiveTransaction;
      const entered: string[] = [];
      let path = '';
      raw._runExclusiveTransaction = function <T>(this: unknown, fn: () => Promise<T>) { entered.push(path); return original.call(this, fn) as Promise<T>; };
      path = 'query'; await db.query('SELECT 1');
      path = 'exec'; await db.exec('SELECT 1');
      path = 'sql'; await db.sql`SELECT 1`;
      path = 'transaction'; await db.transaction(tx => tx.query('SELECT 1'));
      expect([...new Set(entered)]).toEqual(['query', 'exec', 'sql', 'transaction']);
      // A build without the mutex is refused when the cache attaches, not run without the guarantees.
      const missing = { ...Object.fromEntries(PGLITE_PRIVATE_MEMBERS.map(member => [member, async () => {}])), _runExclusiveTransaction: undefined };
      expect(() => new PgliteStatementCache(missing as never)).toThrow('_runExclusiveTransaction');
    } finally {
      await db.close();
    }
  });

  test("a reservation inside a transaction its caller opened with an engine-level BEGIN leaves that transaction alone, so the caller's COMMIT keeps its write", async () => {
    await engine.executeRaw('BEGIN');
    let outcome = '';
    try {
      await engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Raw Tx Title']);
      outcome = await bounded(engine.withReservedConnection(conn => conn.executeRaw('SELECT 1')));
    } finally {
      await engine.executeRaw('COMMIT');
    }
    expect(outcome).toBe('resolved');
    expect(await title('lane-other')).toBe('Raw Tx Title');
  });

  test('a cached read on conn is prepared again after DDL that starts with a comment, unless its own transaction is open', async () => {
    await engine.executeRaw('DROP TABLE IF EXISTS lane_stale');
    await engine.executeRaw('CREATE TABLE lane_stale (a int)');
    await engine.executeRaw('INSERT INTO lane_stale VALUES (1)');
    const sql = 'SELECT * FROM lane_stale';
    const read = () => engine.withReservedConnection(conn => conn.executeRaw(sql));
    await read(); await read();
    // A leading comment hides the DDL from the cache, so the cached plan goes stale.
    await engine.executeRaw('-- a migration comment\nALTER TABLE lane_stale ADD COLUMN b int');
    expect(await read()).toEqual([{ a: 1, b: null }]);
    await read();
    await engine.executeRaw('-- a migration comment\nALTER TABLE lane_stale ADD COLUMN c int');
    // Inside the callback's own transaction the stale plan has already aborted it: the error is reported, not retried.
    expect(await bounded(engine.withReservedConnection(async conn => { await conn.executeRaw('BEGIN'); await conn.executeRaw(sql); }))).toBe('0A000');
    expect(await read()).toEqual([{ a: 1, b: null, c: null }]);
  });

  test('a batch COMMIT that fails is reported, not sent again, so a rolled-back batch never reads as saved (also behind a comment)', async () => {
    await engine.executeRaw('CREATE TABLE lane_commit (id int)');
    await engine.executeRaw(`CREATE FUNCTION lane_commit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id % 100 = 99 THEN RAISE EXCEPTION 'cached plan must not change result type' USING ERRCODE = '0A000'; END IF; RETURN NEW; END $$`);
    await engine.executeRaw('CREATE CONSTRAINT TRIGGER lane_commit_fail AFTER INSERT ON lane_commit DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lane_commit_fail()');
    const outcomes: string[] = [];
    for (const [i, commit] of ['COMMIT', '/*note*/ COMMIT', '-- note\nEND'].entries()) {
      const batch = (id: number) => engine.withReservedConnection(async conn => {
        await conn.executeRaw('BEGIN');
        await conn.executeRaw('INSERT INTO lane_commit VALUES ($1)', [id]);
        await conn.executeRaw(commit);
      });
      // The commit text is cached after it is seen twice; the third batch's commit fails at commit time and rolls the batch back.
      await batch(i * 100 + 1); await batch(i * 100 + 2);
      outcomes.push(await bounded(batch(i * 100 + 99)));
    }
    expect(outcomes).toEqual(['0A000', '0A000', '0A000']);
    expect((await engine.executeRaw<{ id: number }>('SELECT id FROM lane_commit ORDER BY id')).map(r => r.id)).toEqual([1, 2, 101, 102, 201, 202]);
  });

  test('control: a stale cached SELECT on conn with no transaction open is still prepared again', async () => {
    await engine.executeRaw('CREATE TABLE lane_control (a int)');
    await engine.executeRaw('INSERT INTO lane_control VALUES (1)');
    const read = () => engine.withReservedConnection(conn => conn.executeRaw('SELECT * FROM lane_control'));
    await read(); await read();
    await engine.executeRaw('-- a migration comment\nALTER TABLE lane_control ADD COLUMN b int');
    expect(await bounded(read())).toBe('resolved');
    expect(await read()).toEqual([{ a: 1, b: null }]);
  });

  test('a ROLLBACK that fails after a callback error is reported, and the engine refuses the next caller instead of running it inside the open writes', async () => {
    await lone.executeRaw('CREATE TABLE lane_cleanup (id int)');
    failRollback(lone);
    const error = await lone.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('INSERT INTO lane_cleanup VALUES (1)');
      throw new Error('boom');
    }).then(() => undefined, (failure: { code?: string; cause?: unknown; callbackError?: unknown }) => failure);
    expect(error?.code).toBe('pglite_reservation_cleanup_failed');
    expect(String(error?.cause)).toContain('injected ROLLBACK failure');
    expect(String(error?.callbackError)).toContain('boom');
    const broken = 'pglite_reservation_cleanup_failed';
    expect(await bounded(lone.executeRaw('COMMIT'))).toBe(broken);
    expect(await bounded(lone.executeRaw('SELECT 1'))).toBe(broken);
    expect(await bounded(lone.transaction(tx => tx.executeRaw('SELECT 1')))).toBe(broken);
    expect(await bounded(lone.withReservedConnection(conn => conn.executeRaw('SELECT 1')))).toBe(broken);
  });

  test('statements queued while a callback holds the connection are refused when its cleanup ROLLBACK fails, so none commits or is acknowledged and lost', async () => {
    await queued.executeRaw('CREATE TABLE lane_queued (id int)');
    failRollback(queued);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reservation = queued.withReservedConnection(async conn => {
      await conn.executeRaw('BEGIN');
      await conn.executeRaw('INSERT INTO lane_queued VALUES (1)');
      entered.resolve();
      await release.promise;
      throw new Error('boom');
    });
    await entered.promise;
    // Each is queued behind the held connection before its cleanup ROLLBACK fails.
    const waiting = [
      queued.executeRaw('COMMIT'),
      queued.executeRaw('INSERT INTO lane_queued VALUES (2)'),
      queued.db.exec('INSERT INTO lane_queued VALUES (3)'),
      queued.transaction(tx => tx.executeRaw('INSERT INTO lane_queued VALUES (4)')),
      queued.withReservedConnection(conn => conn.executeRaw('INSERT INTO lane_queued VALUES (5)')),
    ].map(work => bounded(work));
    release.resolve();
    expect(await bounded(reservation)).toBe('pglite_reservation_cleanup_failed');
    expect(await Promise.all(waiting)).toEqual(Array(5).fill('pglite_reservation_cleanup_failed'));
    // Reconnecting clears the broken state; nothing the failed callback wrote, and nothing queued behind it, was saved.
    await queued.disconnect();
    await queued.connect({ database_path: queuedDir });
    expect(await queued.executeRaw('SELECT id FROM lane_queued')).toEqual([]);
  });

  test('two engines reserved in opposite orders never wait for each other: nesting against creation order is refused', async () => {
    // engine was created before other. Each outer callback waits until both outer reservations are held, then nests.
    const bothHeld = Promise.withResolvers<void>();
    let held = 0;
    const holdThenNest = (outer: PGLiteEngine, inner: PGLiteEngine) => outer.withReservedConnection(async () => {
      if (++held === 2) bothHeld.resolve();
      await bothHeld.promise;
      await inner.withReservedConnection(conn => conn.executeRaw('SELECT 1'));
    });
    const [forward, backward] = await Promise.all([bounded(holdThenNest(engine, other), 5_000), bounded(holdThenNest(other, engine), 5_000)]);
    expect([forward, backward]).toEqual(['resolved', 'pglite_reservation_order']);
    // A transaction on the earlier engine can hold it while waiting too, so it is refused there as well.
    let transaction = '';
    await other.withReservedConnection(async () => { transaction = await bounded(engine.transaction(tx => tx.executeRaw('SELECT 1'))); });
    expect(transaction).toBe('pglite_reservation_order');
    expect(await bounded(engine.executeRaw('SELECT 1'))).toBe('resolved');
    expect(await bounded(other.executeRaw('SELECT 1'))).toBe('resolved');
  });

  test('a query method saved before a reservation is refused when its callback calls it, never queued behind it', async () => {
    const saved = (engine as unknown as { db: { query(sql: string): Promise<unknown> } }).db.query;
    let outcome = '';
    expect(await bounded(engine.withReservedConnection(async () => { outcome = await bounded(saved('SELECT 1'), 1_000); }), 5_000)).toBe('resolved');
    expect(outcome).toBe('pglite_reserved_reentry');
  });

  test('a timer left running by a finished reservation does not keep its database reachable', async () => {
    const stub = {
      _checkReady: async () => {},
      _runExclusiveTransaction: <T,>(fn: () => Promise<T>) => fn(),
      _runExclusiveQuery: <T,>(fn: () => Promise<T>) => fn(),
      syncToFs: async () => {},
      isInTransaction: () => false,
    };
    const caches: WeakRef<PgliteStatementCache>[] = [];
    const timers: ReturnType<typeof setInterval>[] = [];
    const reserveOnce = async () => {
      const cache = new PgliteStatementCache(stub as never);
      caches.push(new WeakRef(cache));
      await cache.reserve(async () => { timers.push(setInterval(() => {}, 60_000)); });
    };
    for (let i = 0; i < 10; i++) await reserveOnce();
    // Bun's collector scans the stack conservatively, so the newest caches can still look live on one pass:
    // collect in up to five rounds. A cache the timers really keep reachable stays live in every round.
    const live = () => caches.filter(ref => ref.deref() !== undefined).length;
    for (let round = 0; round < 5 && (round === 0 || live() > 1); round++) {
      await new Promise(resolve => setTimeout(resolve, 0));
      Bun.gc(true);
    }
    const reachable = live();
    for (const timer of timers) clearInterval(timer);
    expect(reachable).toBeLessThanOrEqual(1);
  });

  test('a checkpoint requested while a batch holds the reservation waits for it, both finish, and the batch writes survive a reopen', async () => {
    const inner = engine as unknown as { _checkpointGuard: PgliteCheckpointGuard | undefined; db: { query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }> } };
    const events: string[] = [];
    // Threshold 0: every outermost transaction's WAL probe requests a CHECKPOINT first.
    const guard = new PgliteCheckpointGuard(async sql => {
      if (sql === 'CHECKPOINT') events.push('guard-checkpoint');
      return inner.db.query(sql);
    }, () => undefined);
    (guard as unknown as { threshold: number }).threshold = 0;
    inner._checkpointGuard = guard;
    try {
      const batch = await openBatch(() => events.push('commit'));
      const requested = engine.executeRaw('CHECKPOINT').then(() => events.push('explicit-checkpoint'));
      const queued = engine.transaction(tx => tx.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Other Title']))
        .then(() => events.push('queued-transaction'));
      await settleOrWait(Promise.all([requested, queued]));
      expect(await bounded(batch.end('COMMIT'), 10_000)).toBe('resolved');
      expect(await bounded(Promise.all([requested, queued]), 10_000)).toBe('resolved');
      const afterCommit = events.slice(events.indexOf('commit') + 1);
      expect(events).toContain('commit');
      expect(afterCommit).toContain('explicit-checkpoint');
      expect(afterCommit).toContain('guard-checkpoint');
      expect(afterCommit).toContain('queued-transaction');
    } finally {
      inner._checkpointGuard = undefined;
    }
    await engine.disconnect();
    await engine.connect({ database_path: dataDir });
    expect(await title('lane-batch')).toBe('New Title');
    expect(await title('lane-other')).toBe('Other Title');
  });

  test('a write queued behind a reservation takes the same WAL probe as the write outside one', async () => {
    const inner = engine as unknown as { _checkpointGuard: PgliteCheckpointGuard | undefined; db: { query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }> } };
    let probes = 0;
    const guard = new PgliteCheckpointGuard(async sql => {
      if (sql.includes('pg_wal_lsn_diff')) probes++;
      return inner.db.query(sql);
    }, () => undefined);
    const forgetProbe = () => { (guard as unknown as { lastProbe: undefined }).lastProbe = undefined; };
    const write = () => engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Probed Title']);
    inner._checkpointGuard = guard;
    try {
      forgetProbe();
      await write();
      const outside = probes;
      const batch = await openBatch();
      forgetProbe();
      const before = probes;
      const queued = write();
      await settleOrWait(queued);
      expect(await bounded(batch.end('COMMIT'), 10_000)).toBe('resolved');
      expect(await bounded(queued, 10_000)).toBe('resolved');
      expect({ outside, queued: probes - before }).toEqual({ outside: 1, queued: 1 });
    } finally {
      inner._checkpointGuard = undefined;
    }
  });

  test('disconnect() called from inside a reservation is refused at once with the reentry error, not after the 5 s close deadline', async () => {
    // Its own engine: without the refusal the close starts and waits for the callback that asked for it.
    const lonely = disconnecting;
    try {
      let outcome = '';
      let elapsed = Infinity;
      expect(await bounded(lonely.withReservedConnection(async conn => {
        const started = performance.now();
        outcome = await bounded(lonely.disconnect(), 9_000);
        elapsed = performance.now() - started;
        await conn.executeRaw('SELECT 1');
      }), 15_000)).toBe('resolved');
      expect(outcome).toBe('pglite_reserved_reentry');
      expect(elapsed).toBeLessThan(1_000);
      // The refused call closed nothing: the engine still answers, and disconnects once the callback is over.
      expect(await bounded(lonely.executeRaw('SELECT 1'))).toBe('resolved');
    } finally {
      await lonely.disconnect().catch(() => {});
    }
  });

  test('a snapshot transaction opened after an engine-level BEGIN can still set its isolation level when no WAL probe is fresh', async () => {
    const inner = engine as unknown as { _checkpointGuard: PgliteCheckpointGuard | undefined };
    // A guard that has never probed: its probe would run inside the caller's open transaction, before the SET.
    inner._checkpointGuard = new PgliteCheckpointGuard(undefined, () => undefined);
    await engine.executeRaw('BEGIN');
    let outcome = '';
    try {
      outcome = await bounded(engine.transaction(async tx => {
        await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        return tx.executeRaw('SELECT 1 AS one');
      }));
    } finally {
      await engine.executeRaw('ROLLBACK').catch(() => {});
      inner._checkpointGuard = undefined;
    }
    expect(outcome).toBe('resolved');
  });

  test("a write queued behind a reservation inside the caller's BEGIN is never followed by a WAL probe that can abort the caller's transaction", async () => {
    // Its own engine: the role below is barred from the WAL position and from CHECKPOINT.
    const barred = walBarred;
    try {
      await barred.executeRaw('CREATE ROLE lane_no_wal NOLOGIN');
      await barred.executeRaw('CREATE TABLE lane_probe_rows (id int)');
      await barred.executeRaw('GRANT INSERT ON lane_probe_rows TO lane_no_wal');
      await barred.executeRaw('REVOKE ALL ON FUNCTION pg_control_checkpoint() FROM PUBLIC');
      // A guard that has never probed, so the queued write cannot reuse an earlier reading.
      (barred as unknown as { _checkpointGuard: PgliteCheckpointGuard })._checkpointGuard = new PgliteCheckpointGuard(undefined, () => undefined);
      await barred.executeRaw('BEGIN');
      await barred.executeRaw('SET LOCAL ROLE lane_no_wal');
      const held = Promise.withResolvers<void>();
      const inReservation = Promise.withResolvers<void>();
      const reservation = barred.withReservedConnection(async conn => {
        await conn.executeRaw('INSERT INTO lane_probe_rows VALUES (1)');
        inReservation.resolve();
        await held.promise;
      });
      await inReservation.promise;
      const queuedWrite = barred.executeRaw('INSERT INTO lane_probe_rows VALUES (2)');
      await settleOrWait(queuedWrite);
      held.resolve();
      const outcomes = await Promise.all([bounded(reservation, 10_000), bounded(queuedWrite, 10_000)]);
      const commit = await bounded(barred.executeRaw('COMMIT'), 10_000);
      expect({ outcomes, commit }).toEqual({ outcomes: ['resolved', 'resolved'], commit: 'resolved' });
      // Success must mean saved: both rows survive the COMMIT.
      expect(await barred.executeRaw('SELECT id FROM lane_probe_rows ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    } finally {
      await barred.executeRaw('ROLLBACK').catch(() => {});
      await barred.disconnect().catch(() => {});
    }
  });

  test('a reservation requested right behind an unawaited COMMIT gets its WAL probe, because the connection is checked once it is held', async () => {
    const inner = engine as unknown as { _checkpointGuard: PgliteCheckpointGuard | undefined };
    // Threshold 0: every probe that runs requests a CHECKPOINT, which moves the redo position.
    const guard = new PgliteCheckpointGuard(undefined, () => undefined);
    (guard as unknown as { threshold: number }).threshold = 0;
    const redo = async () => (await engine.executeRaw<{ redo: string }>('SELECT redo_lsn::text AS redo FROM pg_control_checkpoint()'))[0]?.redo;
    inner._checkpointGuard = guard;
    try {
      await engine.executeRaw('BEGIN');
      await engine.executeRaw('UPDATE pages SET title = $2 WHERE slug = $1', ['lane-other', 'Commit First']);
      const before = await redo();
      // The manual transaction is still open when the reservation is requested; it is closed by the time the reservation runs.
      const commit = engine.executeRaw('COMMIT');
      const reservation = engine.withReservedConnection(conn => conn.executeRaw('SELECT 1'));
      expect(await bounded(Promise.all([commit, reservation]), 10_000)).toBe('resolved');
      expect(await redo()).not.toBe(before);
    } finally {
      inner._checkpointGuard = undefined;
      await engine.executeRaw('ROLLBACK').catch(() => {});
    }
  });

  test('disconnect() called from a reservation inside engine.transaction() is refused at once with the reentry error', async () => {
    const lonely = disconnectingInTransaction;
    try {
      let outcome = '';
      let elapsed = Infinity;
      expect(await bounded(lonely.transaction(tx => tx.withReservedConnection(async conn => {
        const started = performance.now();
        outcome = await bounded(lonely.disconnect(), 9_000);
        elapsed = performance.now() - started;
        await conn.executeRaw('SELECT 1');
      })), 15_000)).toBe('resolved');
      expect(outcome).toBe('pglite_reserved_reentry');
      expect(elapsed).toBeLessThan(1_000);
      expect(await bounded(lonely.executeRaw('SELECT 1'))).toBe('resolved');
    } finally {
      await lonely.disconnect().catch(() => {});
    }
  });
});
