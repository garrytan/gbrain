import { AsyncLocalStorage } from 'node:async_hooks';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import type postgres from '#postgres'

/** Sibling savepoints must finish in order; children receive a separate queue. */
function serial<T>() {
  let tail: Promise<unknown> = Promise.resolve();
  return (run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };
}

/** One open nested transaction; `parent` is the nested transaction whose callback opened it, if any. */
interface Nested { readonly parent: Nested | undefined }
const nestedScope = new AsyncLocalStorage<Nested>();
const within = (chain: Nested | undefined, target: Nested) => {
  for (let n = chain; n; n = n.parent) if (n === target) return true;
  return false;
};

/** A statement held this long probably waits on a nested transaction that itself waits for the held statement. Warned once per process. */
let heldWarnMs = 30_000;
let heldWarned = false;
function warnHeldStatement(): void {
  if (heldWarned) return;
  heldWarned = true;
  process.stderr.write(`[gbrain] A statement on a transaction has waited ${Math.round(heldWarnMs / 1000)}s for a nested transaction to end. A nested transaction that waits for a later call on its enclosing transaction never ends; end it first.\n`);
}
/** Tests only: shorten the warning delay and re-arm the once-per-process warning. */
export function setHeldStatementWarningForTest(ms: number): void { heldWarnMs = ms; heldWarned = false; }

/**
 * A transaction handle shares one connection with its nested transactions, so a statement it sends while one of them is
 * open runs inside that savepoint, and a rollback of the savepoint silently undoes it. The gate holds such a statement
 * until the nested transaction has released or rolled back. Statements from inside the nested transaction's own callback
 * (even through the outer handle) pass, and with no nested transaction open nothing waits.
 */
function nestingGate() {
  let open: { node: Nested; done: Promise<unknown> } | null = null;
  return {
    /** Runs `fn` as the open nested transaction of this handle. */
    nest<T>(fn: () => Promise<T>): Promise<T> {
      const node: Nested = { parent: nestedScope.getStore() };
      const done = nestedScope.run(node, fn);
      open = { node, done };
      const clear = () => { if (open?.node === node) open = null; };
      done.then(clear, clear);
      return done;
    },
    /** null when a statement may go now; otherwise a promise that settles when it may. */
    wait(): Promise<void> | null {
      if (!open) return null;
      const chain = nestedScope.getStore();
      if (within(chain, open.node)) return null;
      const slow = setTimeout(warnHeldStatement, heldWarnMs);
      slow.unref?.();
      return (async () => {
        while (open && !within(chain, open.node)) await open.done.catch(() => undefined);
      })().finally(() => clearTimeout(slow));
    },
  };
}

type PendingQuery = Promise<unknown> & { executed: boolean; handle: () => Promise<void>; handler: (q: unknown) => unknown; reject: (e: unknown) => void };
const isPendingQuery = (v: unknown): v is PendingQuery =>
  v instanceof Promise && typeof (v as PendingQuery).handle === 'function' && typeof (v as PendingQuery).handler === 'function';

/** Delays a postgres.js query's send (it sends on first then/execute) past the gate; the query object is unchanged. */
function gated<T>(gate: ReturnType<typeof nestingGate>, result: T): T {
  if (!isPendingQuery(result)) return result;
  const send = result.handle;
  result.handle = function (this: PendingQuery) {
    if (this.executed) return Promise.resolve();
    const wait = gate.wait();
    if (!wait) return send.call(this);
    this.executed = true;
    return wait.then(() => { this.handler(this); }).catch(error => this.reject(error));
  };
  return result;
}

/** Restore the root handle's transaction API on a scoped postgres.js handle. */
export function composablePostgresTransaction(handle: unknown): ReturnType<typeof postgres> {
  const tx = handle as ReturnType<typeof postgres> & { savepoint: (fn: (child: unknown) => Promise<unknown>) => Promise<unknown> };
  const run = serial<unknown>();
  const gate = nestingGate();
  return new Proxy(tx, {
    apply(target, self, args) {
      return gated(gate, Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args));
    },
    get(target, key, receiver) {
      if (key === 'begin') return (fn: (child: ReturnType<typeof postgres>) => Promise<unknown>) =>
        run(() => gate.nest(() => tx.savepoint(child => fn(composablePostgresTransaction(child)))));
      const value = Reflect.get(target, key, receiver);
      if ((key === 'unsafe' || key === 'file') && typeof value === 'function') return (...args: unknown[]) => gated(gate, value.apply(target, args));
      return value;
    },
  });
}

const PGLITE_STATEMENTS = new Set<PropertyKey>(['query', 'exec', 'sql']);

/** PGLite's Transaction omits transaction(); emulate it with real savepoints. */
export function composablePgliteTransaction(handle: Transaction, state = { next: 0 }): PGlite {
  const run = serial<unknown>();
  const gate = nestingGate();
  return new Proxy(handle, {
    get(target, key) {
      if (key === 'transaction') return (fn: (child: PGlite) => Promise<unknown>) => run(() => gate.nest(async () => {
        const name = `gbrain_nested_${++state.next}`;
        await target.exec(`SAVEPOINT ${name}`);
        try {
          const result = await fn(composablePgliteTransaction(target, state));
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (error) {
          await target.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          throw error;
        }
      }));
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!PGLITE_STATEMENTS.has(key)) return value.bind(target);
      return (...args: unknown[]) => {
        const wait = gate.wait();
        return wait ? wait.then(() => value.apply(target, args)) : value.apply(target, args);
      };
    },
  }) as unknown as PGlite;
}

const memos = new WeakMap<object, Map<string, Promise<unknown>>>();
/**
 * #5984: a read every statement of one page transaction may share (the
 * embedding config rows, the local writer, source membership). The first key
 * stores the read; later keys are entries that also satisfy it (a `FOR SHARE`
 * read satisfies a plain one). Outside a page transaction the read runs every
 * time. A rejected read is not kept.
 */
export function transactionMemo<T>(tx: object, keys: string | readonly string[], read: () => Promise<T>): Promise<T> {
  if ((tx as { _pageTransaction?: boolean })._pageTransaction !== true) return read();
  const [key, ...alternatives] = typeof keys === 'string' ? [keys] : keys;
  let byKey = memos.get(tx);
  if (!byKey) { byKey = new Map(); memos.set(tx, byKey); }
  const hit = [key!, ...alternatives].map(k => byKey!.get(k)).find(Boolean);
  if (hit) return hit as Promise<T>;
  const stored = read();
  byKey.set(key!, stored);
  stored.catch(() => byKey!.delete(key!));
  return stored;
}

/**
 * #5984: issues one transaction's statements back to back without awaiting
 * between them, so postgres.js pipelines those already prepared on the
 * transaction's connection (docs/eval/managed-sync-catchup.md, "Pipelining
 * spike": order kept, later statements of a failed pipeline fail with 25P02).
 * A call that awaits between statements sends its later ones after the other
 * calls' first. The first failure in call order that is not a 25P02 abort is
 * thrown (the 25P02 itself when that is all there is). PGLite runs the calls one at a time.
 */
export async function pipelined(engine: object, calls: ReadonlyArray<() => Promise<unknown>>): Promise<unknown[]> {
  if ((engine as { kind?: unknown }).kind !== 'postgres') {
    const results: unknown[] = [];
    for (const call of calls) results.push(await call());
    return results;
  }
  const settled = await Promise.allSettled(calls.map(call => { try { return call(); } catch (error) { return Promise.reject(error); } }));
  const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
  // A statement sent after the one that failed reports 25P02 (transaction aborted); the cause is the other one.
  const failed = rejected.find(s => (s.reason as { code?: unknown } | null)?.code !== '25P02') ?? rejected[0];
  if (failed) throw failed.reason;
  return settled.map(s => (s as PromiseFulfilledResult<unknown>).value);
}

/**
 * GBRA-133 (PR 2b): statements a Postgres transaction sends without waiting for before its COMMIT (a coordinated write's
 * settings restore), so they share COMMIT's round trip. Each is ordered ahead of COMMIT on the transaction's connection,
 * and the driver never sends a statement behind COMMIT, so #6543's boundary holds. One that failed aborted the
 * transaction, so its COMMIT rolled back: the transaction then rejects with that statement's error.
 */
export async function withCommitChecks<T>(run: (checks: Array<Promise<unknown>>) => Promise<T>): Promise<T> {
  const checks: Array<Promise<unknown>> = [];
  const result = await run(checks);
  await Promise.all(checks);
  return result;
}

/** A statement already sent: left to the enclosing Postgres transaction's COMMIT (undefined), or returned to await. */
export function settleAtCommit(engine: object, sent: Promise<unknown>): Promise<unknown> | undefined {
  const checks = (engine as { _commitChecks?: Array<Promise<unknown>> })._commitChecks;
  if (!checks) return sent;
  sent.catch(() => undefined);
  checks.push(sent);
  return undefined;
}
