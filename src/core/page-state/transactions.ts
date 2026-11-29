import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import type postgres from '#postgres'

/**
 * One transaction or nested transaction (a savepoint) on a connection. The scopes of one top-level transaction form a
 * tree that is passed down the handle chain explicitly; every top-level transaction starts a fresh tree. A connection
 * runs each statement in its innermost open savepoint, so a scope may send only while it has no open child: anything it
 * sends meanwhile is held in its queue, in order, and sent when the child ends. A scope opens one child at a time (a
 * second waits in the same queue). When a scope ends, it ends its whole subtree, and every statement or nested
 * transaction still held for any of them is rejected, never sent.
 */
class Scope {
  ended = false;
  /** Its callback failed, so its savepoint rolls back. */
  failed = false;
  openChild: Scope | null = null;
  /** PGLite savepoint names, counted per top-level transaction. */
  names = 0;
  readonly root: Scope;
  private readonly held: Held[] = [];
  /** `caller`: the scope whose callback this one was opened from, possibly on another connection (the async chain). */
  constructor(readonly parent: Scope | null, readonly caller: Scope | undefined) { this.root = parent?.root ?? this; }

  /** Runs `entry` now when nothing is open or held in this scope; otherwise holds it until then. */
  submit(entry: Held): void {
    if (this.ended) return entry.reject(endedError());
    if (!this.openChild && this.held.length === 0) return entry.start();
    entry.slow = setTimeout(warnHeldStatement, heldWarnMs);
    (entry.slow as { unref?: () => void }).unref?.();
    this.held.push(entry);
  }

  get idle(): boolean { return !this.ended && !this.openChild && this.held.length === 0; }

  /** `child` was released or rolled back: send what was held for it, in order, up to the next nested transaction. */
  childEnded(child: Scope): void {
    if (this.openChild === child) this.openChild = null;
    while (!this.ended && !this.openChild && this.held.length > 0) {
      const entry = this.held.shift()!;
      clearTimeout(entry.slow);
      entry.start();
    }
  }

  /** This scope's work is over (before its RELEASE, ROLLBACK or COMMIT): it and its open descendants send nothing more. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const entry of this.held.splice(0)) { clearTimeout(entry.slow); entry.reject(endedError()); }
    this.openChild?.close();
  }

  /** True when `ancestor` is this scope or encloses it. */
  within(ancestor: Scope): boolean {
    for (let s: Scope | null = this; s; s = s.parent) if (s === ancestor) return true;
    return false;
  }
}

/** A statement or nested transaction waiting in a scope. `start` sends it; `reject` refuses it. */
interface Held { start(): void; reject(error: Error): void; slow?: ReturnType<typeof setTimeout> }

const endedError = () => new Error('The transaction ended before this statement was sent.');

/** The scope whose callback is running now. Only used to find the scope a call made through an enclosing handle belongs to. */
const callerScope = new AsyncLocalStorage<Scope>();

/**
 * The scope a call made now on a handle of `handle` belongs to. A call from inside a nested transaction's own callback
 * (even through an enclosing transaction's handle) belongs to that nested transaction; any other call belongs to the
 * handle's own scope. A call from a callback that already ended belongs to the nearest enclosing scope still open, unless
 * one it passes rolled back: that work is refused. A handle whose own scope ended refuses every call.
 */
function ownerOf(handle: Scope): Scope {
  if (handle.ended) throw endedError();
  let caller = callerScope.getStore();
  while (caller && caller.root !== handle.root) caller = caller.caller;
  if (!caller || !caller.within(handle)) return handle;
  for (let s: Scope = caller; s !== handle; s = s.parent!) {
    if (!s.ended) return s;
    if (s.failed) throw new Error('The nested transaction this statement was sent from rolled back.');
  }
  return handle;
}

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
 * Opens a nested transaction in the scope a call on `handle` belongs to, once that scope has nothing open or held before
 * it. `open` sends the SAVEPOINT and runs the callback; the child scope is open from this tick, so a statement made after
 * this call waits for it. The promise settles after what the child held back is sent.
 */
function openNested<T>(handle: Scope, open: (child: Scope) => Promise<T>): Promise<T> {
  const caller = callerScope.getStore();
  return new Promise<T>((resolve, reject) => {
    let owner: Scope;
    try { owner = ownerOf(handle); } catch (error) { reject(error); return; }
    owner.submit({
      reject,
      start: () => {
        const child = new Scope(owner, caller);
        owner.openChild = child;
        let done: Promise<T>;
        try { done = open(child); } catch (error) { done = Promise.reject(error); }
        const settle = () => { child.close(); owner.childEnded(child); };
        done.then(value => { settle(); resolve(value); }, error => { child.failed = true; settle(); reject(error); });
      },
    });
  });
}

/** Runs a nested transaction's callback as `child`'s work; the scope ends when the callback settles. */
async function runAs<T>(child: Scope, fn: () => T | Promise<T>): Promise<Awaited<T>> {
  try {
    return await callerScope.run(child, async () => {
      const result = fn();
      // A callback may return an array of queries; postgres.js resolves it with Promise.all.
      return (Array.isArray(result) ? Promise.all(result) : result) as Awaited<T>;
    });
  } catch (error) { child.failed = true; throw error; }
  finally { child.close(); }
}

type PendingQuery = Promise<unknown> & { executed: boolean; strings: unknown; handle: () => Promise<void>; handler: (q: unknown) => unknown; reject: (e: unknown) => void };
const isPendingQuery = (v: unknown): v is PendingQuery =>
  v instanceof Promise && typeof (v as PendingQuery).handle === 'function' && typeof (v as PendingQuery).handler === 'function';

/**
 * Holds a postgres.js query's send for its scope; the query object (and its API) is unchanged. The hold sits on
 * `handler`, which every way of sending reaches (also the shadow wrapper's, which replaces `handle`), and the scope check
 * and the send run in one tick. A query that `handle` finds its scope idle for is admitted at once and keeps its place
 * on the connection. `read`, for a file query, runs first and the check comes after it.
 */
function gated<T>(scope: Scope, result: T, read?: (query: PendingQuery) => Promise<void>): T {
  if (!isPendingQuery(result)) return result;
  const handle = result.handle;
  const send = result.handler;
  let admitted = false;
  const submit = (query: PendingQuery) => {
    try {
      ownerOf(scope).submit({ start: () => { admitted = true; send.call(query, query); }, reject: error => query.reject(error) });
    } catch (error) { query.reject(error); }
  };
  result.handler = function (this: PendingQuery, query: unknown) {
    if (admitted) return send.call(this, query);
    if (read) { read(this).then(() => submit(this), error => this.reject(error)); return; }
    submit(this);
  };
  result.handle = function (this: PendingQuery) {
    if (this.executed) return Promise.resolve();
    if (!read) {
      let owner: Scope | null = null;
      try { owner = ownerOf(scope); } catch { /* refused below, through the handler */ }
      if (owner?.idle) { admitted = true; return handle.call(this); }
    }
    this.executed = true;
    this.catch(() => undefined); // as the driver does once it sends: a held query cancelled before then is not an unhandled rejection
    this.handler(this);
    return Promise.resolve();
  };
  return result;
}

const SCOPE = Symbol('transactionScope');
/** Call when a transaction handle's own work is over (settled, before its COMMIT or ROLLBACK): a statement still held for a nested transaction is rejected, not sent after it. */
export function endTransaction(handle: object): void { (handle as { [SCOPE]?: Scope })[SCOPE]?.close(); }
const scopeOf = (handle: unknown): Scope | undefined => (handle as { [SCOPE]?: Scope } | null)?.[SCOPE];

/**
 * Restore the root handle's transaction API on a scoped postgres.js handle. A handle that already is one (the engine
 * wrapping the handle a nested transaction gives it) is returned as it is; any other starts a new top-level scope.
 */
export function composablePostgresTransaction(handle: unknown, scope = scopeOf(handle) ? undefined : new Scope(null, undefined)): ReturnType<typeof postgres> {
  if (!scope) return handle as ReturnType<typeof postgres>;
  const tx = handle as ReturnType<typeof postgres> & { savepoint: (...args: unknown[]) => Promise<unknown> };
  const proxy = new Proxy(tx, {
    apply(target, self, args) {
      return gated(scope, Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args));
    },
    get(target, key, receiver) {
      if (key === SCOPE) return scope;
      if (key === 'begin' || key === 'savepoint') return (...args: unknown[]) => {
        let fn = args[args.length - 1] as (child: ReturnType<typeof postgres>) => unknown; // `savepoint(name, fn)` or `begin(fn)`
        let name = key === 'savepoint' ? args.slice(0, -1) : [];
        if (typeof fn !== 'function') {
          // The tagged-template form, savepoint`...`: as the driver does, a savepoint whose callback runs the statement.
          if (key !== 'savepoint' || !Array.isArray((args[0] as { raw?: unknown } | undefined)?.raw)) return (Reflect.get(target, key, receiver) as (...a: unknown[]) => unknown).apply(target, args);
          const [strings, ...values] = args;
          fn = (child) => (child as unknown as (...a: unknown[]) => unknown)(strings, ...values);
          name = [];
        }
        // The driver's savepoint takes an optional name; a reserved connection's takes only the callback.
        if (tx.savepoint.length < 2) name = [];
        return openNested(scope, child => tx.savepoint(...name, (driverChild: unknown) =>
          runAs(child, () => fn(composablePostgresTransaction(driverChild, child)))));
      };
      const value = Reflect.get(target, key, receiver);
      if (key === 'unsafe' && typeof value === 'function') return (...args: unknown[]) => gated(scope, value.apply(target, args));
      // The driver's file() reads the file inside its send and then sends past any hold: make it an unsafe() query
      // with the same arguments whose text is read first, then held like any other.
      if (key === 'file' && typeof value === 'function') return (path: string, params: unknown = [], options: Record<string, unknown> = {}) => {
        const [args, opts] = Array.isArray(params) ? [params, options] : [[], params as Record<string, unknown>];
        const unsafe = target.unsafe as (...a: unknown[]) => unknown;
        return gated(scope, unsafe('', args, { ...opts, simple: 'simple' in opts ? opts.simple : args.length === 0 }),
          query => readFile(path, 'utf8').then(text => { query.strings = [text]; }));
      };
      return value;
    },
  });
  return proxy;
}

const PGLITE_STATEMENTS = new Set<PropertyKey>(['query', 'exec', 'sql', 'listen']);

/**
 * PGLite's Transaction omits transaction(); emulate it with real savepoints. A handle that already is one (the engine
 * wrapping the handle a nested transaction gives it) is returned as it is; any other starts a new top-level scope.
 */
export function composablePgliteTransaction(handle: Transaction, scope = scopeOf(handle) ? undefined : new Scope(null, undefined)): PGlite {
  if (!scope) return handle as unknown as PGlite;
  const proxy = new Proxy(handle, {
    get(target, key) {
      if (key === SCOPE) return scope;
      if (key === 'transaction') return (fn: (child: PGlite) => Promise<unknown>) => openNested(scope, async child => {
        const name = `gbrain_nested_${++scope.root.names}`;
        await target.exec(`SAVEPOINT ${name}`);
        try {
          const result = await runAs(child, () => fn(composablePgliteTransaction(target, child)));
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (error) {
          await target.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          throw error;
        }
      });
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!PGLITE_STATEMENTS.has(key)) return value.bind(target);
      return (...args: unknown[]) => {
        let owner: Scope;
        try { owner = ownerOf(scope); } catch (error) { return Promise.reject(error); }
        if (owner.idle) return value.apply(target, args);
        return new Promise((resolve, reject) => owner.submit({ reject, start: () => { try { resolve(value.apply(target, args)); } catch (error) { reject(error); } } }));
      };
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
