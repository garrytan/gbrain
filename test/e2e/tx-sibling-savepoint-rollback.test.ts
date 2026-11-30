/**
 * Postgres twin of test/tx-sibling-savepoint-rollback.test.ts: a write sent beside an open nested transaction (a
 * savepoint on the transaction's one connection) was undone when that nested transaction rolled back; it pins the fix
 * (page-state/transactions.ts Scope). Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { NestedTransactionUnsafeError, composablePostgresTransaction } from '../../src/core/page-state/transactions.ts';
import type { ReservedTransactions } from '../../src/core/postgres-engine/reserved-transactions.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { capturedOuterHandleInsideChildSkipsOuterWaiter, deleteAfterSiblingFinishedIsKept, heldStatementsKeepTheirOrderBelowTheTop, heldDeleteSurvivesQueuedSecondSibling, heldStatementsKeepTheirOrder, heldWriteDoesNotOutliveItsTransaction, outerHandleInsideChildWaitsForGrandchild, nestedDeleteSurvivesGrandchildRollback, outerHandleInsideNestedRunsInIt, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback, cachedNestedDeleteSurvivesGrandchildRollback, failedChildLateWriteThroughOuterIsRefused, unfinishedGrandchildDoesNotUndoOuterWrite, transactionReturningWithNestedOpenCommitsAllItsWork, queuedNestedCallbackKeepsItsCallersContext, writeStartedBeforeNestedIsVisibleInIt, endedNestedHandleIsRefused, nestedThroughOuterInsideNestedIsRefused, pageLockThroughOuterInsideNestedIsRefused, abortedHeldStatementIsNotSent, handleMethodWriteBackKeepsRouting } from '../helpers/tx-sibling-savepoint.ts';

const d = hasDatabase() ? describe : describe.skip;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
type Query = Promise<unknown> & { state: unknown; execute(): Query };
let close: () => Promise<void>;
d('a delete beside a nested transaction that rolls back (Postgres)', () => {
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); // the pipelining test connects to it directly
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { await close(); });
  test('an acknowledged config delete stays deleted', async () => { await outerConfigDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('an acknowledged page delete stays deleted', async () => { await outerPageDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('control: a delete after the nested transaction finished is kept', async () => { await deleteAfterSiblingFinishedIsKept(engine); }, 60_000);
  test('a statement through the outer handle inside the nested transaction runs in it, with no wait', async () => { await outerHandleInsideNestedRunsInIt(engine); }, 60_000);
  test('a delete held by one nested transaction stays deleted when the next queued one rolls back', async () => { await heldDeleteSurvivesQueuedSecondSibling(engine); }, 60_000);
  test('a write held for a nested transaction is dropped when its own transaction fails first', async () => { await heldWriteDoesNotOutliveItsTransaction(engine); }, 60_000);
  test('held statements are sent in the order they were made', async () => { await heldStatementsKeepTheirOrder(engine); }, 60_000);
  test('the outer handle used inside a nested transaction waits for its open child', async () => { await outerHandleInsideChildWaitsForGrandchild(engine); }, 60_000);
  test('one level down: a nested delete beside a rolling-back grandchild stays deleted', async () => { await nestedDeleteSurvivesGrandchildRollback(engine); }, 60_000);
  test('held statements keep their order below the top-level transaction', async () => { await heldStatementsKeepTheirOrderBelowTheTop(engine); }, 60_000);
  test('a statement a nested transaction sends through the outer handle does not wait behind an outer statement waiting for it', async () => { await capturedOuterHandleInsideChildSkipsOuterWaiter(engine); }, 60_000);
  test('round 4: a cached statement in a nested transaction waits for its open grandchild (statement cache)', async () => { await cachedNestedDeleteSurvivesGrandchildRollback(engine); }, 60_000);
  test('round 4: a write a rolled-back nested transaction starts after it returned is refused, not committed', async () => { await failedChildLateWriteThroughOuterIsRefused(engine); }, 60_000);
  test('round 4: a grandchild left open by its returning parent cannot undo a later outer write', async () => { await unfinishedGrandchildDoesNotUndoOuterWrite(engine); }, 60_000);
  test('round 4: a transaction that returns with a nested transaction open commits all its work', async () => { await transactionReturningWithNestedOpenCommitsAllItsWork(engine); }, 60_000);
  test("round 4: a queued nested transaction runs its callback in its own caller's async context", async () => { await queuedNestedCallbackKeepsItsCallersContext(engine); }, 60_000);
  test('round 4: a write started before a nested transaction opens is visible inside it', async () => { await writeStartedBeforeNestedIsVisibleInIt(engine); }, 60_000);
  test('round 5: a nested transaction\'s handle used after it ended is refused with NestedTransactionUnsafeError', async () => { await endedNestedHandleIsRefused(engine); }, 60_000);
  test('round 5: a nested transaction opened through the captured outer engine inside a nested callback is refused', async () => { await nestedThroughOuterInsideNestedIsRefused(engine); }, 60_000);
  test('round 5: a page lock taken through the captured outer engine inside a nested callback is refused', async () => { await pageLockThroughOuterInsideNestedIsRefused(engine); }, 60_000);
  test('round 5 control: a statement aborted while it is held for a nested transaction is never sent (the driver drops a cancelled unsent query and fails its transaction)', async () => {
    expect((await abortedHeldStatementIsNotSent(engine) as { code?: string } | null)?.code).toBe('57014');
  }, 60_000);
  const sqlOf = (tx: BrainEngine) => (tx as unknown as { sql: Record<string, unknown> }).sql;
  const onReserved = (fn: (tx: BrainEngine) => Promise<void>) => engine.withReservedConnection(conn => (conn as unknown as ReservedTransactions).transaction(fn));
  // controls: the pool's own transaction gives each savepoint a new driver object, so a write there never reached a nested handle
  test('round 7 control: unsafe written back on a pool transaction keeps later savepoint statements on the right transaction', async () => {
    await handleMethodWriteBackKeepsRouting(engine, fn => engine.transaction(fn), sqlOf, 'unsafe', 'round-trip');
  }, 60_000);
  test("round 7 control: unsafe replaced by a caller's own wrapper on a pool transaction keeps later savepoint statements on the right transaction", async () => {
    expect(await handleMethodWriteBackKeepsRouting(engine, fn => engine.transaction(fn), sqlOf, 'unsafe', 'override')).toBeGreaterThan(0);
  }, 60_000);
  // without the fix: the write lands on the connection object the nested handles share (the reserved connection), and a
  // later savepoint statement goes through a wrapper made for another transaction scope and is refused or held for good
  test('round 7: unsafe read and written back on a reserved connection transaction (the persistence lane path) keeps later savepoint statements on the right transaction', async () => {
    await handleMethodWriteBackKeepsRouting(engine, onReserved, sqlOf, 'unsafe', 'round-trip');
  }, 60_000);
  test("round 7: unsafe replaced by a caller's own wrapper on a reserved connection transaction (the persistence lane path) keeps later savepoint statements on the right transaction", async () => {
    expect(await handleMethodWriteBackKeepsRouting(engine, onReserved, sqlOf, 'unsafe', 'override')).toBeGreaterThan(0);
  }, 60_000);
  test('round 5: a write made right after a nested transaction is opened waits for it', async () => {
    await engine.setConfig('race.k', 'start');
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: postgres.TransactionSql }).sql;
      const nested = sql.savepoint(async (n) => { await n`UPDATE config SET value = 'nested' WHERE key = 'race.k'`; });
      const outer = (sql`UPDATE config SET value = 'outer' WHERE key = 'race.k'` as unknown as Query).execute();
      await Promise.all([nested, outer]);
    });
    expect(await engine.getConfig('race.k')).toBe('outer'); // without the fix: the outer write is sent first and the nested one overwrites it
  }, 60_000);
  test('round 8: a statement sent after a nested transaction is asked for stays ahead of a query made earlier but sent later (the order the driver sends them in)', async () => {
    await engine.setConfig('order.k', '');
    const append = "UPDATE config SET value = value || $1 WHERE key = 'order.k'";
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: postgres.TransactionSql }).sql;
      const madeFirst = sql.unsafe(append, ['L']); // made now, sent when Promise.all awaits it
      const nested = tx.transaction(async (n) => { await n.executeRaw(append, ['N']); });
      const sentFirst = tx.executeRaw(append, ['S']); // sent by this call
      await Promise.all([madeFirst, nested, sentFirst]);
    });
    expect(await engine.getConfig('order.k')).toBe('NSL'); // before the fix: 'NLS', the later-sent query overtook the held one
  }, 60_000);
  /**
   * Two top-level transactions, A and B, each on its own connection. In one tick: A asks for a nested transaction
   * (`withOtherOpen`), B asks for a nested transaction of its own (`withSiblingFirst`), B sends a write, then B opens a
   * nested transaction that reads the written key. `awaitWrite`: B's reading callback first awaits that write. Returns what
   * B's nested read saw, or 'hung' when they did not settle in 8 s.
   */
  async function nestedReadBesideOtherConnectionsOpen(withOtherOpen: boolean, awaitWrite: boolean, withSiblingFirst = false): Promise<unknown> {
    await engine.setConfig('cross.k', 'old');
    let ha!: BrainEngine, hb!: BrainEngine;
    let release!: () => void;
    const latch = new Promise<void>(r => { release = r; });
    let readyA!: () => void, readyB!: () => void;
    const both = Promise.all([new Promise<void>(r => { readyA = r; }), new Promise<void>(r => { readyB = r; })]);
    const A = engine.transaction(async (a) => { ha = a; readyA(); await latch; });
    const B = engine.transaction(async (b) => { hb = b; readyB(); await latch; });
    await both;
    let seen: unknown;
    const nestedA = withOtherOpen ? ha.transaction(async () => {}) : Promise.resolve();
    const sibling = withSiblingFirst ? hb.transaction(async () => {}) : Promise.resolve();
    const write = hb.setConfig('cross.k', 'new');
    const nestedB = hb.transaction(async (n) => { if (awaitWrite) await write; seen = await n.getConfig('cross.k'); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      Promise.all([nestedA, sibling, write, nestedB]).then(() => 'settled'),
      new Promise<string>(r => { timer = setTimeout(() => r('hung'), 8_000); }),
    ]);
    clearTimeout(timer);
    release();
    if (outcome === 'hung') return 'hung'; // B never ends; the clone's close drops its connection
    await Promise.allSettled([A, B]);
    return seen;
  }
  test('round 8 targeted (past the review depth) control: with no other connection opening a nested transaction, a nested read sees the write sent before it', async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(false, false)).toBe('new');
  }, 60_000);
  test("round 8 targeted (past the review depth): another connection's nested transaction being opened does not let this connection's nested read overtake its own earlier write", async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(true, false)).toBe('new'); // before the fix: 'old', with no error
  }, 60_000);
  test("round 8 targeted (past the review depth): a nested callback that awaits its connection's earlier write does not hang while another connection's nested transaction is being opened", async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(true, true)).toBe('new'); // before the fix: 'hung'
  }, 60_000);
  test('round 9 targeted (past the review depth): a write sent between two nested transactions of one transaction is visible in the second one', async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(false, false, true)).toBe('new'); // before the fix: 'old', with no error
  }, 60_000);
  test('round 9 targeted (past the review depth): the second of two nested transactions of one transaction can await the write sent between them', async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(false, true, true)).toBe('new'); // before the fix: 'hung'
  }, 60_000);
  test("round 9 targeted (past the review depth): with another connection's nested transaction also being opened, a write sent between two nested transactions of one transaction is visible in the second one", async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(true, false, true)).toBe('new'); // before the fix: 'old', with no error
  }, 60_000);
  test("round 9 targeted (past the review depth): with another connection's nested transaction also being opened, the second nested transaction can await the write sent before it", async () => {
    expect(await nestedReadBesideOtherConnectionsOpen(true, true, true)).toBe('new'); // before the fix: 'hung'
  }, 60_000);
  test('round 5: a SQL file query started on a nested transaction that ends before the file is read is refused with NestedTransactionUnsafeError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tx-file-'));
    try {
      const path = join(dir, 'late.sql');
      await writeFile(path, "INSERT INTO config (key, value) VALUES ('file.k', 'x')");
      let outcome: unknown;
      await engine.transaction(async (tx) => {
        let started: Promise<unknown> = Promise.resolve();
        await tx.transaction(async (n) => {
          started = ((n as unknown as { sql: ReturnType<typeof postgres> }).sql.file(path) as unknown as Query).execute();
        });
        outcome = await started.then(() => 'sent', (error: unknown) => error);
      });
      expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
      expect(await engine.getConfig('file.k')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
  test('with no nested transaction open, statements are sent at once and pipeline on the connection', async () => {
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 }); // the driver's default pipelining
    try {
      await sql.begin(async (raw) => {
        const tx = composablePostgresTransaction(raw) as unknown as (s: TemplateStringsArray) => Query;
        const slow = tx`SELECT pg_sleep(0.3)`.execute();
        const fast = tx`SELECT 1 AS one`.execute();
        await new Promise((r) => setTimeout(r, 100));
        expect(fast.state).not.toBeNull(); // written behind the running statement, not held back
        await Promise.all([slow, fast]);
      });
    } finally { await sql.end(); }
  }, 60_000);
  test('with no nested transaction open, a statement is handed to the driver at once', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      const query = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 20));
      expect(query.state).not.toBeNull(); // sent, not held
      await query;
    });
  }, 60_000);
  test('a statement from another async context is not sent while a nested transaction is open', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
      let finish!: () => void;
      const nested = tx.transaction(async () => { entered(); await new Promise<void>((r) => { finish = r; }); });
      await inside;
      const outer = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 50));
      expect(outer.state).toBeNull(); // held until the nested transaction ends
      finish();
      await nested;
      expect(await outer).toEqual([{ one: 1 }]);
    });
  }, 60_000);
  (process.platform === 'win32' ? test.skip : test)('a file statement whose file is still being read when a nested transaction opens is not sent into it', async () => {
    await engine.setConfig('outer.k', 'before');
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-tx-file-'));
    const path = join(dir, 'unset.sql');
    execFileSync('mkfifo', [path]); // the read finishes only when the test writes the pipe, after the nested transaction opened
    try {
      await engine.transaction(async (tx) => {
        const sql = (tx as unknown as { sql: { file(p: string): Promise<unknown> } }).sql;
        const write = Promise.resolve(sql.file(path)); // starts the read now
        let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
        await new Promise((r) => setTimeout(r, 20));
        const nested = tx.transaction(async (child) => {
          await child.getConfig('outer.k'); entered();
          await new Promise((r) => setTimeout(r, 150));
          throw new Error('nested rolls back');
        }).catch(() => 'rolled back');
        await inside;
        await writeFile(path, "DELETE FROM config WHERE key = 'outer.k'");
        await Promise.all([write, nested]);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(await engine.getConfig('outer.k')).toBeNull();
  }, 60_000);
  test('a native savepoint keeps the driver\'s name and array-return forms', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: { savepoint(...args: unknown[]): Promise<unknown>; unsafe(q: string): Promise<unknown> } }).sql;
      const rows = await sql.savepoint('named', (s: { unsafe(q: string): Promise<unknown> }) => [
        s.unsafe("INSERT INTO config (key, value) VALUES ('array.a', '1')"),
        s.unsafe("INSERT INTO config (key, value) VALUES ('array.b', '2')"),
      ]);
      expect(rows).toHaveLength(2);
    });
    expect(await engine.getConfig('array.a')).toBe('1');
    expect(await engine.getConfig('array.b')).toBe('2');
  }, 60_000);
  test('a native savepoint opened on the driver handle holds outer statements too', async () => {
    await engine.setConfig('outer.k', 'before');
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: { savepoint(fn: (s: (t: TemplateStringsArray) => Promise<unknown>) => Promise<unknown>): Promise<unknown> } }).sql;
      const savepoint = sql.savepoint(async (s) => { await s`SELECT 1`; await new Promise((r) => setTimeout(r, 150)); throw new Error('rolls back'); }).catch(() => 'rolled back');
      await new Promise((r) => setTimeout(r, 20));
      await tx.unsetConfig('outer.k');
      await savepoint;
    });
    expect(await engine.getConfig('outer.k')).toBeNull();
  }, 60_000);
  test('a failed top-level transaction refuses a write its nested transaction holds, and rolls back only after its open nested transactions end, on a kept reservation', async () => {
    await engine.setConfig('outer.k', 'before');
    let held: Promise<string> = Promise.resolve('unset');
    let finish!: () => void;
    let waiting!: () => void; const grandchildWaiting = new Promise<void>((r) => { waiting = r; });
    await engine.withReservedConnection(async (conn) => {
      let child: Promise<unknown> = Promise.resolve();
      let settled = false;
      const outcome = (conn as unknown as { transaction(fn: (tx: BrainEngine) => Promise<unknown>): Promise<unknown> }).transaction(async (tx) => {
        child = tx.transaction(async (c) => {
          const grandchild = c.transaction(async (g) => { await g.getConfig('grandchild.k'); await new Promise<void>((r) => { finish = r; waiting(); }); });
          await new Promise((r) => setTimeout(r, 20));
          held = c.unsetConfig('outer.k').then(() => 'sent', () => 'rejected'); // held for `grandchild`
          await held;
          await grandchild;
        }).catch(() => 'child failed');
        await new Promise((r) => setTimeout(r, 50));
        throw new Error('the top-level transaction fails');
      }).catch((error: Error) => error.message).finally(() => { settled = true; });
      await grandchildWaiting; // `finish` is set however slow the database is
      await new Promise((r) => setTimeout(r, 120));
      expect(settled).toBe(false); // its ROLLBACK waits for the open nested transactions
      finish();
      expect(await outcome).toBe('the top-level transaction fails');
      await child;
    });
    expect(await held).toBe('rejected');
    expect(await engine.getConfig('outer.k')).toBe('before');
  }, 60_000);
  test('another connection\'s top-level transaction opened inside a nested callback does not hold this connection\'s statements', async () => {
    let outcome: unknown;
    await engine.transaction(async (tx) => {
      await tx.transaction(async (child) => {
        let finish!: () => void;
        let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
        const other = engine.transaction(async (b) => { // an independent transaction on another connection
          await b.transaction(async (nested) => { await nested.getConfig('b.k'); entered(); await new Promise<void>((r) => { finish = r; }); });
        });
        await inside;
        outcome = await Promise.race([child.getConfig('a.k').then(() => 'sent'), new Promise((r) => setTimeout(r, 1_000)).then(() => 'stuck')]);
        finish();
        await other;
      });
    });
    expect(outcome).toBe('sent');
  }, 60_000);
  test('a write a nested transaction sends through the outer handle is dropped when that nested transaction rolls back first', async () => {
    let held: Promise<string> = Promise.resolve('unset');
    await engine.transaction(async (tx) => {
      await tx.transaction(async (child) => {
        void child.transaction(async (g) => { await g.getConfig('grandchild.k'); await new Promise((r) => setTimeout(r, 150)); }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 20));
        held = tx.setConfig('leak.k', 'x').then(() => 'sent', () => 'rejected'); // the captured outer handle, held for the grandchild
        throw new Error('the nested transaction rolls back');
      }).catch(() => 'rolled back');
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await held).toBe('rejected');
    expect(await engine.getConfig('leak.k')).toBeNull(); // sent after the rollback: it commits with the outer transaction
  }, 60_000);
  test('a nested transaction queued in a nested transaction that rolled back never starts', async () => {
    let second: Promise<string> = Promise.resolve('unset');
    await engine.transaction(async (tx) => {
      await tx.transaction(async (child) => {
        void child.transaction(async (g) => { await g.getConfig('grandchild.k'); await new Promise((r) => setTimeout(r, 150)); }).catch(() => undefined);
        second = child.transaction(async (s) => { await s.setConfig('second.k', 'x'); }).then(() => 'ran', () => 'rejected');
        await new Promise((r) => setTimeout(r, 20));
        throw new Error('the nested transaction fails while its first child is open');
      }).catch(() => 'rolled back');
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await second).toBe('rejected');
    expect(await engine.getConfig('second.k')).toBeNull(); // it starts at the outer level and commits
  }, 60_000);
  (process.platform === 'win32' ? test.skip : test)('a file statement whose savepoint rolled back while the file was read is never sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-tx-file-'));
    const path = join(dir, 'insert.sql');
    try { execFileSync('mkfifo', [path]); } catch { rmSync(dir, { recursive: true, force: true }); return; } // no mkfifo here
    let write: Promise<string> = Promise.resolve('unset');
    let api: unknown;
    try {
      await engine.transaction(async (tx) => {
        await tx.transaction(async (child) => {
          const sql = (child as unknown as { sql: { file(p: string): Query } }).sql;
          const query = sql.file(path);
          api = typeof query.execute;
          write = Promise.resolve(query).then(() => 'sent', () => 'rejected'); // starts the read now
          throw new Error('the nested transaction rolls back before the file is read');
        }).catch(() => 'rolled back');
        await writeFile(path, "INSERT INTO config (key, value) VALUES ('file.k', 'x')");
        await write;
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(await write).toBe('rejected');
    expect(await engine.getConfig('file.k')).toBeNull(); // sent after the rollback: it commits with the outer transaction
    expect(api).toBe('function'); // still the driver's query, with its API
  }, 60_000);
  test('a native savepoint opened through the outer handle inside its own callback is refused at once (no self-wait, no misplaced savepoint)', async () => {
    await engine.transaction(async (tx) => {
      type Sp = { savepoint(fn: (s: unknown) => unknown): Promise<unknown> };
      const sql = (tx as unknown as { sql: Sp & ((t: TemplateStringsArray) => Query) }).sql;
      const outcome = await Promise.race([
        sql.savepoint(() => sql.savepoint(() => sql`SELECT 1 AS one`)).then(() => 'done', (error: unknown) => error),
        new Promise((r) => setTimeout(r, 2_000)).then(() => 'stuck'),
      ]);
      expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
    });
  }, 60_000);
  test('a tagged-template savepoint runs its statement in a savepoint', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: { savepoint(s: TemplateStringsArray): Promise<unknown> } }).sql;
      expect(await sql.savepoint`SELECT 1 AS one`).toEqual([{ one: 1 }]);
    });
  }, 60_000);
});
