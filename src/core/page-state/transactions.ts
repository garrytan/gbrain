import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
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
interface Nested { readonly parent: Nested | undefined; readonly open: Set<OpenNested> }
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

/** A nested transaction that is open on the connection. */
interface OpenNested { readonly node: Nested; readonly done: Promise<unknown> }

/**
 * A transaction handle shares one connection with its nested transactions, so a statement it sends while one of them is
 * open runs inside that savepoint, and a rollback of the savepoint silently undoes it. The gate holds such a statement
 * until every nested transaction it was not sent from has released or rolled back, and drops it if its own transaction
 * ends first (it would run after the ROLLBACK, outside any transaction). Statements from inside a nested transaction's own
 * callback (even through the outer handle) pass, and with no nested transaction open nothing waits. Held statements of
 * one handle are sent in the order they were made.
 */
function nestingGate() {
  // The nested transactions open anywhere under one top-level transaction share its connection, so every handle's gate sees all of them:
  // a gate made inside a nested transaction's callback (a child handle, the engine's own wrapper of it) joins that transaction's set.
  const shared = nestedScope.getStore()?.open ?? new Set<OpenNested>();
  let ended = false;
  let end!: () => void;
  const endedSignal = new Promise<void>(resolve => { end = resolve; });
  let tail: Promise<void> | null = null;
  let queued = 0;
  const blocker = (chain: Nested | undefined) => { for (const o of shared) if (!within(chain, o.node)) return o; return null; };
  const mustWait = (chain: Nested | undefined) => blocker(chain) !== null || (queued > 0 && shared.size === 0);
  return {
    /** Runs `fn` as an open nested transaction of this connection. */
    nest<T>(fn: () => Promise<T>): Promise<T> {
      const node: Nested = { parent: nestedScope.getStore(), open: shared };
      const done = nestedScope.run(node, fn);
      const entry: OpenNested = { node, done };
      shared.add(entry);
      const clear = () => { shared.delete(entry); };
      done.then(clear, clear);
      return done;
    },
    /** The transaction this gate belongs to is over: a statement still held is rejected, never sent. */
    close(): void { ended = true; end(); },
    /** True when a statement sent now would be held. */
    blocked: () => mustWait(nestedScope.getStore()),
    /**
     * Runs `send` now when nothing holds this statement; otherwise as soon as nothing does. The last check and `send` run
     * in one tick, so a nested transaction queued behind the one that just ended cannot open in between and take the
     * statement into its savepoint.
     */
    dispatch<T>(send: () => T): T | Promise<T> {
      const chain = nestedScope.getStore();
      if (!mustWait(chain)) return send();
      queued++;
      const before = tail;
      let release!: () => void;
      tail = new Promise<void>(resolve => { release = resolve; });
      const slow = setTimeout(warnHeldStatement, heldWarnMs);
      slow.unref?.();
      return (async () => {
        let sent: T;
        try {
          if (before) await before;
          for (let b = blocker(chain); b && !ended; b = blocker(chain)) await Promise.race([b.done.catch(() => undefined), endedSignal]);
          if (ended) throw new Error('The transaction ended before this statement was sent.');
          sent = send();
        } finally { queued--; release(); clearTimeout(slow); }
        return sent;
      })();
    },
  };
}

type PendingQuery = Promise<unknown> & { executed: boolean; handle: () => Promise<void>; handler: (q: unknown) => unknown; reject: (e: unknown) => void };
const isPendingQuery = (v: unknown): v is PendingQuery =>
  v instanceof Promise && typeof (v as PendingQuery).handle === 'function' && typeof (v as PendingQuery).handler === 'function';

/**
 * Delays a postgres.js query's send past the gate; the query object is unchanged. The hold sits on `handler`, which every
 * way of sending reaches (also the shadow wrapper's, which replaces `handle`), and the gate's last check and the send run
 * in one tick. A query that `handle` finds unblocked is admitted at once and keeps its place on the connection.
 */
function gated<T>(gate: ReturnType<typeof nestingGate>, result: T): T {
  if (!isPendingQuery(result)) return result;
  const handle = result.handle;
  const send = result.handler;
  let admitted = false;
  result.handler = function (this: PendingQuery, query: unknown) {
    if (admitted) return send.call(this, query);
    return Promise.resolve(gate.dispatch(() => send.call(this, query))).catch(error => this.reject(error));
  };
  result.handle = function (this: PendingQuery) {
    if (this.executed) return Promise.resolve();
    if (!gate.blocked()) { admitted = true; return handle.call(this); }
    this.executed = true;
    this.catch(() => undefined); // as the driver does once it sends: a held query cancelled before then is not an unhandled rejection
    return Promise.resolve(this.handler(this)).then(() => undefined);
  };
  return result;
}

const GATE = Symbol('nestingGate');
/** Call when a transaction handle's own work is over (settled, before its COMMIT or ROLLBACK): a statement still held for a nested transaction is rejected, not sent after it. */
export function endTransaction(handle: object): void { (handle as { [GATE]?: ReturnType<typeof nestingGate> })[GATE]?.close(); }

/** Restore the root handle's transaction API on a scoped postgres.js handle. */
export function composablePostgresTransaction(handle: unknown): ReturnType<typeof postgres> {
  const tx = handle as ReturnType<typeof postgres> & { savepoint: (...args: unknown[]) => Promise<unknown> };
  const run = serial<unknown>();
  const gate = nestingGate();
  const proxy = new Proxy(tx, {
    apply(target, self, args) {
      return gated(gate, Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args));
    },
    get(target, key, receiver) {
      if (key === GATE) return gate;
      if (key === 'begin' || key === 'savepoint') return (...args: unknown[]) => {
        const fn = args[args.length - 1] as (child: ReturnType<typeof postgres>) => unknown; // `savepoint(name, fn)` or `begin(fn)`
        // Not a callback (the tagged-template form of savepoint): the driver's own handling, as before.
        if (typeof fn !== 'function') return (Reflect.get(target, key, receiver) as (...a: unknown[]) => unknown).apply(target, args);
        const name = key === 'savepoint' ? args.slice(0, -1) : [];
        return run(() => gate.nest(() => tx.savepoint(...name, async (child: unknown) => {
          const scoped = composablePostgresTransaction(child);
          try {
            // A callback may return an array of queries; the driver resolves it with Promise.all, which an async wrapper would hide.
            const result = fn(scoped);
            return await (Array.isArray(result) ? Promise.all(result) : result);
          } finally { endTransaction(scoped); }
        })));
      };
      const value = Reflect.get(target, key, receiver);
      if (key === 'unsafe' && typeof value === 'function') return (...args: unknown[]) => gated(gate, value.apply(target, args));
      // The driver's file() decides the send before it reads the file and then sends past any hold, so read the file
      // here and send its text through the gate as unsafe(). The result is a promise of the rows, not a driver query.
      if (key === 'file' && typeof value === 'function') return (path: string, params: unknown = [], options: Record<string, unknown> = {}) => {
        const [args, opts] = Array.isArray(params) ? [params, options] : [[], params as Record<string, unknown>];
        const unsafe = target.unsafe as (...a: unknown[]) => unknown;
        return readFile(path, 'utf8').then(text => gated(gate, unsafe(text, args, { ...opts, simple: 'simple' in opts ? opts.simple : args.length === 0 })));
      };
      return value;
    },
  });
  return proxy;
}

const PGLITE_STATEMENTS = new Set<PropertyKey>(['query', 'exec', 'sql', 'listen']);

/** PGLite's Transaction omits transaction(); emulate it with real savepoints. */
export function composablePgliteTransaction(handle: Transaction, state = { next: 0 }): PGlite {
  const run = serial<unknown>();
  const gate = nestingGate();
  const proxy = new Proxy(handle, {
    get(target, key) {
      if (key === GATE) return gate;
      if (key === 'transaction') return (fn: (child: PGlite) => Promise<unknown>) => run(() => gate.nest(async () => {
        const name = `gbrain_nested_${++state.next}`;
        await target.exec(`SAVEPOINT ${name}`);
        try {
          const scoped = composablePgliteTransaction(target, state);
          let result: unknown;
          try { result = await fn(scoped); } finally { endTransaction(scoped); }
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
      return (...args: unknown[]) => gate.dispatch(() => value.apply(target, args));
    },
  }) as unknown as PGlite;
  return proxy;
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
