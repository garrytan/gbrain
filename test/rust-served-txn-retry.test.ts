/**
 * A transaction over the wire that loses its commit to another writer (multi-user Rust, interface I-1; found by the
 * served arm against optimistic explicit transactions, access-policy.test.ts "two concurrent rule changes").
 *
 * With optimistic explicit transactions the server engine runs a transaction's callback again after a lost commit. Over
 * the wire that callback only waits for the client, so a second run committed nothing and reported success: the
 * client's writes were lost and both of two competing writers "won".
 *
 * 1. Protects: a lost commit is never answered as a success; the client runs its own callback again from a fresh
 *    transaction (as the in-process engine does), at most OPTIMISTIC_TRANSACTION_RETRIES more times, then ends
 *    `revision_conflict` reason `transaction_contention`.
 * 2. Fails on: a commit reply of success after the server's transaction committed nothing of the client's writes; a
 *    client callback that does not run again (after a lost commit, or after a call inside it the store refused
 *    `write_conflict`, as the in-process engine reruns it); endless reruns.
 * 3. Existing coverage: rust-served-wire.test.ts and rust-served-review.test.ts cover commit, rollback and deadlines
 *    against a fake that never conflicts.
 * 4. Seam: a fake engine whose `transaction` behaves as the optimistic engine does on a lost commit (it runs the
 *    callback again and commits only the last run's writes), on a real owner server and loopback listener.
 * 6. Also protects: a rollback the server answers with a lost commit (the doomed transaction kept nothing, so its
 *    outcome is known) is not a rollback failure: a doomed call still runs the client callback again (found by the
 *    served set, repair-history-kinds under wait-die, after the rollback-failure fix below).
 * 7. Also protects (neon round 7 N4): only the lost commit the brain server answers (revision_conflict, reason
 *    transaction_conflict) is a known rollback; a rollback answered `write_conflict` is a rollback failure, top level or
 *    nested, and the client callback is not run again. The server never answers a rollback `write_conflict`
 *    (session-calls.ts: a doomed run's rollback reruns its callback, which ends servedTransactionConflict).
 * 5. Also protects: a rollback the server's store cannot finish ends the client's transaction call (top level or nested)
 *    with that failure, the callback's own error as its `cause`, as in process (rust-transaction-rollback-failure.test.ts);
 *    the client dropped it (`.catch(() => undefined)`), so its caller read the store as rolled back.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine, TransactionOptions } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServedEngine } from '../src/core/rust-engine/served/engine.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';
import { connectServed } from '../src/core/rust-engine/served/client.ts';
import { OPTIMISTIC_TRANSACTION_RETRIES, transactionRerunOf } from '../src/core/rust-engine/optimistic-transaction.ts';

const TOKEN = 'gbrain_txn_retry_owner_token';
const ownerInfo = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };

let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;
/** Commits the fake loses before it lets one through. */
let losses = 0;
/** Calls inside a transaction the fake fails with the store's write_conflict (a transaction it doomed) before one goes through. */
let doomed = 0;
const committed: string[] = [];
/** The same committed writes with the fake transaction that took each: the Nth `transaction` call the server made (1-based, in call order). */
const committedBy: Array<{ slug: string; txn: number }> = [];
let txnSeq = 0;
/** Per server transaction: the age and lost keys it started from (the rerun state the brain server carried in). */
const started: Array<{ age: number; keys: string[] }> = [];
let nextAge = 0;
/** True: a rollback the fake runs after its callback failed fails too (the store could not write its ids forward). */
let rollbackFails = false;
/** True: after a failed callback the fake's transaction ends as a lost commit (nothing kept), as the brain server answers a doomed one. */
let rollbackLostCommit = false;
/** True: after a failed callback the fake's rollback fails `write_conflict`, which the brain server never answers for a kept-nothing end. */
let rollbackWriteConflict = false;
/** Writes the fake took outside any transaction (a call on the engine itself, not on the transaction handle). */
const outside: string[] = [];

const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal', 'transactions', 'multi_writer']),
  getConfig: async (key: string) => key === OWNER_TOKEN_IDS_CONFIG_KEY ? JSON.stringify(['tok-1']) : null,
  getPage: async (slug: unknown) => ({ slug }),
  logIngest: async (entry: { source_ref?: unknown }) => { outside.push(String(entry?.source_ref)); },
  // The optimistic engine on a lost commit: nothing of the run is kept, and the callback runs again (at most 8 more).
  transaction: async (fn: (tx: unknown) => Promise<unknown>, opts?: TransactionOptions) => {
    // As the optimistic engine does: start from the rerun state the server carries in, keep the first run's age.
    const txn = ++txnSeq;
    const rerun = transactionRerunOf(opts);
    started.push({ age: rerun.age.value ?? nextAge + 1, keys: [...rerun.keys].sort() });
    rerun.age.value ??= ++nextAge;
    for (let attempt = 1; ; attempt++) {
      const writes: string[] = [];
      const tx = { ...fake, putPage: async (slug: unknown) => {
        if (doomed > 0) { doomed--; throw Object.assign(new Error('write conflict on key 6d2a'), { code: 'write_conflict' }); }
        writes.push(String(slug)); return { slug };
      }, setConfig: async (key: unknown) => { writes.push(String(key)); } };
      const value = await fn(tx).catch((error: unknown) => {
        if (rollbackFails) throw Object.assign(new Error('the ids could not be written forward'), { code: 'store_io' });
        if (rollbackWriteConflict) throw Object.assign(new Error('write conflict on key 6d2a'), { code: 'write_conflict' });
        if (rollbackLostCommit) throw Object.assign(new Error('The transaction lost its commit to another writer, so nothing it wrote was kept.'), { code: 'revision_conflict', reason: 'transaction_conflict' });
        throw error;
      });
      if (losses > 0) { losses--; rerun.keys.add(`6d2a${String(started.length).padStart(2, '0')}`); if (attempt > 8) throw Object.assign(new Error('contention'), { code: 'revision_conflict' }); continue; }
      committed.push(...writes);
      committedBy.push(...writes.map(slug => ({ slug, txn })));
      return value;
    }
  },
} as unknown as BrainEngine;

const servedOpts: ServedServerOptions = {
  verify: { verify: async (_engine, token) => { if (token === TOKEN) return { ...ownerInfo }; throw new Error('Invalid token'); } },
  transactions: () => true,
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-served-txn-retry-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const undo: Array<() => void> = [];
afterEach(() => { for (const u of undo.splice(0)) u(); rollbackFails = false; rollbackLostCommit = false; rollbackWriteConflict = false; losses = 0; doomed = 0; committed.length = 0; committedBy.length = 0; txnSeq = 0; outside.length = 0; started.length = 0; });

async function servedEngine(): Promise<BrainEngine> {
  const engine = { kind: 'rust', capabilities: new Set<string>() };
  undo.push(await connectServedEngine(engine, { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN }));
  return engine as unknown as BrainEngine;
}

describe('a transaction over the wire that loses its commit', () => {
  test('runs the client callback again and commits that run, never reporting a lost commit as success', async () => {
    const engine = await servedEngine();
    losses = 1;
    let runs = 0;
    const value = await engine.transaction(async tx => { runs++; await tx.putPage(`notes/run-${runs}`, {} as never); return runs; });
    expect({ runs, value, committed }).toEqual({ runs: 2, value: 2, committed: ['notes/run-2'] });
  });

  test('a call inside it that the store refuses write_conflict (a doomed transaction) runs the client callback again, as in process', async () => {
    const engine = await servedEngine();
    doomed = 1;
    let runs = 0;
    const value = await engine.transaction(async tx => { runs++; await tx.putPage(`notes/doomed-${runs}`, {} as never); return runs; });
    expect({ runs, value, committed }).toEqual({ runs: 2, value: 2, committed: ['notes/doomed-2'] });
  });

  test('a rerun after a doomed call repeats only the callback, exactly as in process: one outside write per run, one commit', async () => {
    // The in-process optimistic engine reruns the whole callback after a doomed call (optimistic-transaction.ts), so a
    // non-transactional call inside the callback runs once per run there too. Over the wire it must be no more than that.
    const engine = await servedEngine();
    doomed = 1;
    let runs = 0;
    await engine.transaction(async tx => {
      runs++;
      await engine.logIngest({ source_type: 'test', source_ref: `outside-${runs}`, pages_updated: [], summary: 'x' } as never);
      await tx.putPage(`notes/inside-${runs}`, {} as never);
    });
    expect({ runs, outside, committed }).toEqual({ runs: 2, outside: ['outside-1', 'outside-2'], committed: ['notes/inside-2'] });
  });

  test('past the retry limit it ends revision_conflict transaction_contention and nothing is kept', async () => {
    const engine = await servedEngine();
    losses = 100;
    let runs = 0;
    const error = await engine.transaction(async tx => { runs++; await tx.putPage('notes/never', {} as never); })
      .then(() => null, (e: unknown) => e as { code?: string; reason?: string });
    expect({ code: error?.code, reason: error?.reason }).toEqual({ code: 'revision_conflict', reason: 'transaction_contention' });
    expect(runs).toBe(9);
    expect(committed).toEqual([]);
  });
});

describe('a rerun over the wire keeps its place in line (known red 6: C11 served env starved one writer)', () => {
  test('each rerun starts from the first run\'s age and every key the runs before it lost on', async () => {
    const engine = await servedEngine();
    losses = 2;
    let runs = 0;
    await engine.transaction(async tx => { runs++; await tx.putPage(`notes/kept-${runs}`, {} as never); });
    expect(runs).toBe(3);
    expect(new Set(started.map(s => s.age)).size, 'a rerun started with a fresh age').toBe(1);
    expect(started.map(s => s.keys)).toEqual([[], ['6d2a01'], ['6d2a01', '6d2a02']]);
  });

  test('a fresh transaction, or one on another connection, never takes a lost run\'s place', async () => {
    const a = await servedEngine();
    const b = await servedEngine();
    losses = 1;
    await a.transaction(async tx => { await tx.putPage('notes/a', {} as never); });
    await b.transaction(async tx => { await tx.putPage('notes/b', {} as never); });
    await a.transaction(async tx => { await tx.putPage('notes/a2', {} as never); });
    expect(started.map(s => s.keys)).toEqual([[], ['6d2a01'], [], []]);
    expect(new Set(started.map(s => s.age)).size).toBe(3);
  });

  test('a client that keeps naming its lost run past the rerun bound starts fresh: no client stays the oldest writer forever', async () => {
    const connection = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: TOKEN });
    try {
      let lost: string | undefined;
      for (let run = 1; run <= OPTIMISTIC_TRANSACTION_RETRIES + 2; run++) {
        losses = 1;
        const ref = String(await connection.txn('begin', lost ? { rerunOf: lost } : {}));
        const outcome = await connection.txn('commit', { txn: ref }).then(() => 'committed', (e: { reason?: string }) => e.reason);
        expect(outcome).toBe('transaction_conflict');
        lost = ref;
      }
      const ages = started.map(s => s.age);
      // Runs 1..9 share the first age (the first run and its 8 reruns); the 10th starts fresh.
      expect(new Set(ages.slice(0, OPTIMISTIC_TRANSACTION_RETRIES + 1)).size).toBe(1);
      expect(ages[OPTIMISTIC_TRANSACTION_RETRIES + 1]).not.toBe(ages[0]);
      expect(started[OPTIMISTIC_TRANSACTION_RETRIES + 1]!.keys).toEqual([]);
    } finally { connection.close(); }
  });
});

describe('a rollback the server cannot finish', () => {
  const callbackError = () => Object.assign(new Error('the callback failed'), { code: 'invalid_argument' });
  async function failure(run: () => Promise<unknown>): Promise<Error & { code?: string; cause?: unknown }> {
    try { await run(); } catch (error) { return error as Error & { code?: string; cause?: unknown }; }
    throw new Error('the call resolved');
  }

  test('ends the top-level transaction call with the rollback failure, the callback error as its cause, and runs it once', async () => {
    const engine = await servedEngine();
    rollbackFails = true;
    const thrown = callbackError();
    let runs = 0;
    const error = await failure(() => engine.transaction(async tx => { runs++; await tx.putPage('notes/rolled', {} as never); throw thrown; }));
    expect({ code: error.code, cause: error.cause === thrown, runs, committed }).toEqual({ code: 'rust_store_unreadable', cause: true, runs: 1, committed: [] });
  });

  test('ends a nested transaction call with the rollback failure, the callback error as its cause', async () => {
    const engine = await servedEngine();
    const thrown = callbackError();
    const outcome = await engine.transaction(async tx => {
      rollbackFails = true;
      const error = await failure(() => tx.transaction(async () => { throw thrown; }));
      rollbackFails = false;
      return { code: error.code, cause: error.cause === thrown };
    });
    expect(outcome).toEqual({ code: 'rust_store_unreadable', cause: true });
  });

  test('a rollback that succeeds still ends the call with the callback error itself', async () => {
    const engine = await servedEngine();
    const thrown = callbackError();
    const error = await failure(() => engine.transaction(async () => { throw thrown; }));
    expect(error.message).toBe('the callback failed');
    expect(error.code).toBe('invalid_argument');
  });
});

describe('a rollback the server answers with a lost commit', () => {
  test('is not a rollback failure: a doomed call still runs the client callback again and commits once', async () => {
    const engine = await servedEngine();
    doomed = 1;
    rollbackLostCommit = true;
    let runs = 0;
    const value = await engine.transaction(async tx => { runs++; await tx.putPage(`notes/lost-${runs}`, {} as never); return runs; });
    expect({ runs, value, committed }).toEqual({ runs: 2, value: 2, committed: ['notes/lost-2'] });
  });
});

describe('a rollback the server answers write_conflict (neon round 7 N4)', () => {
  const callbackError = () => Object.assign(new Error('the callback failed'), { code: 'invalid_argument' });
  async function failure(run: () => Promise<unknown>): Promise<Error & { code?: string; cause?: unknown }> {
    try { await run(); } catch (error) { return error as Error & { code?: string; cause?: unknown }; }
    throw new Error('the call resolved');
  }

  test('ends the top-level transaction call with that rollback failure, the callback error as its cause, and runs it once', async () => {
    const engine = await servedEngine();
    rollbackWriteConflict = true;
    const thrown = callbackError();
    let runs = 0;
    const error = await failure(() => engine.transaction(async tx => { runs++; await tx.putPage('notes/rolled-wc', {} as never); throw thrown; }));
    expect({ code: error.code, cause: error.cause === thrown, runs, committed }).toEqual({ code: 'write_conflict', cause: true, runs: 1, committed: [] });
  });

  test('ends a nested transaction call with that rollback failure, the callback error as its cause', async () => {
    const engine = await servedEngine();
    const thrown = callbackError();
    const outcome = await engine.transaction(async tx => {
      rollbackWriteConflict = true;
      const error = await failure(() => tx.transaction(async () => { throw thrown; }));
      rollbackWriteConflict = false;
      return { code: error.code, cause: error.cause === thrown };
    });
    expect(outcome).toEqual({ code: 'write_conflict', cause: true });
  });
});

describe('two served engines with nested callbacks inside each other (carbon round 7 K4)', () => {
  test('a call through engine B\'s enclosing handle from inside engine A\'s nested callback goes to B\'s nested transaction', async () => {
    const [a, b] = [await servedEngine(), await servedEngine()];
    const outcome = await b.transaction(async btx => btx.transaction(async () =>
      a.transaction(async atx => atx.transaction(async () => { await btx.setConfig('notes/two-engines', 'yes'); return 'written'; }))))
      .then(value => value, (error: { code?: unknown; message?: unknown }) => ({ code: error.code, message: error.message }));
    expect({ outcome, committed: committed.includes('notes/two-engines') }).toEqual({ outcome: 'written', committed: true });
    // The server opened four transactions, in order: B's outer (1), B's nested (2), A's outer (3), A's nested (4). The write went to
    // B's nested transaction, not to B's enclosing one (which a slug-membership check on `committed` cannot tell apart).
    expect({ opened: txnSeq, writes: committedBy.filter(w => w.slug === 'notes/two-engines') }).toEqual({ opened: 4, writes: [{ slug: 'notes/two-engines', txn: 2 }] });
  });
});

describe('a callback that wraps the error of a doomed call (round 23, mu-157)', () => {
  test('a confirmed lost commit still runs the client callback again, as in process, whatever error the callback ended with', async () => {
    const engine = await servedEngine();
    doomed = 1;
    rollbackLostCommit = true;
    let runs = 0;
    const value = await engine.transaction(async tx => {
      runs++;
      try { await tx.putPage(`notes/wrapped-${runs}`, {} as never); } catch (cause) { throw new Error('save failed', { cause }); }
      return runs;
    });
    expect({ runs, value, committed }).toEqual({ runs: 2, value: 2, committed: ['notes/wrapped-2'] });
  });

  test('a callback error with no lost commit behind it is still its own answer and runs once', async () => {
    const engine = await servedEngine();
    let runs = 0;
    const error = await engine.transaction(async () => { runs++; throw new Error('save failed'); }).then(() => null, (e: Error) => e);
    expect({ message: error?.message, runs }).toEqual({ message: 'save failed', runs: 1 });
  });
});

/**
 * Round 24 B5. Protects: whether a failed run is run again is decided per attempt (the server answered that attempt's
 * rollback as a lost commit), never by what the callback threw: an Error object a callback throws in every attempt is
 * run again exactly as often as a fresh one each time (so one lost attempt does not make every later attempt look lost),
 * and a thrown value that is not an object (`throw 'stop'`) after a doomed call is run again as in process
 * (optimistic-transaction.ts asks the store whether the transaction was doomed, whatever was thrown).
 * Fails on: the lost mark kept on the thrown Error object (a WeakSet), which sticks to a reused object and cannot be
 * kept on a string. Embedded arm: the in-process engine decides by the store's doomed probe, not the error's shape
 * (rust-engine-multiuser-transactions.serial.test.ts pins both thrown shapes); PGLite and Postgres never run a callback again.
 */
describe('which failed runs are run again (round 24, B5)', () => {
  test('an Error object the callback throws in every attempt is not run again once an attempt that was not doomed throws it', async () => {
    const engine = await servedEngine();
    const reused = new Error('save failed');
    let runs = 0;
    doomed = 1;
    const error = await engine.transaction(async tx => {
      runs++;
      // Only the first attempt is doomed (its rollback comes back as a lost commit); the second throws the same object undoomed.
      rollbackLostCommit = runs === 1;
      try { await tx.putPage(`notes/reused-${runs}`, {} as never); } catch { throw reused; }
      throw reused;
    }).then(() => null, (e: unknown) => e);
    expect({ runs, same: error === reused, committed }).toEqual({ runs: 2, same: true, committed: [] });
  });

  test('an Error object thrown in every attempt, each one doomed, is run again as often as a fresh one: nine runs, then transaction_contention', async () => {
    const engine = await servedEngine();
    const reused = new Error('save failed');
    let runs = 0;
    doomed = 100;
    rollbackLostCommit = true;
    const error = await engine.transaction(async tx => {
      runs++;
      try { await tx.putPage(`notes/reused-doomed-${runs}`, {} as never); } catch { throw reused; }
    }).then(() => null, (e: unknown) => e as { code?: string; reason?: string });
    expect({ runs, code: (error as { code?: string }).code, reason: (error as { reason?: string }).reason }).toEqual({ runs: OPTIMISTIC_TRANSACTION_RETRIES + 1, code: 'revision_conflict', reason: 'transaction_contention' });
  });

  test('a string thrown after a doomed call is run again, as in process', async () => {
    const engine = await servedEngine();
    doomed = 1;
    rollbackLostCommit = true;
    let runs = 0;
    const value = await engine.transaction(async tx => {
      runs++;
      try { await tx.putPage(`notes/stop-${runs}`, {} as never); } catch { throw 'stop'; }
      return runs;
    });
    expect({ runs, value, committed }).toEqual({ runs: 2, value: 2, committed: ['notes/stop-2'] });
  });

  test('a string thrown with no doomed call behind it is its own answer and runs once', async () => {
    const engine = await servedEngine();
    let runs = 0;
    const error = await engine.transaction(async () => { runs++; throw 'stop'; }).then(() => null, (e: unknown) => e);
    expect({ error, runs }).toEqual({ error: 'stop', runs: 1 });
  });

  test('a rollback the server could not finish is never run again, a reused Error object included', async () => {
    const engine = await servedEngine();
    const reused = Object.assign(new Error('save failed'), { code: 'write_conflict' });
    let runs = 0;
    rollbackFails = true;
    const error = await engine.transaction(async () => { runs++; throw reused; }).then(() => null, (e: { code?: string; cause?: unknown }) => e);
    expect({ runs, code: error?.code, cause: error?.cause === reused }).toEqual({ runs: 1, code: 'rust_store_unreadable', cause: true });
  });
});
