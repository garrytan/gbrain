import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import type postgres from '#postgres'

/**
 * One transaction or nested transaction (a savepoint) on a connection. The scopes of one top-level transaction form a
 * tree that is passed down the handle chain explicitly; every top-level transaction starts a fresh tree. A connection
 * runs each statement in its innermost open savepoint, so a scope may send only while it has no open child: anything it
 * sends meanwhile is held in its queue, in order, and sent when the child ends, in the async context it was sent from. A
 * scope opens one child at a time (a second waits in the same queue). A scope ends only once its callback has settled
 * and its open child has ended, so a nested transaction's late RELEASE or ROLLBACK TO never lands after its parent's later
 * work. A scope whose callback failed, or that is inside one, sends nothing more: what it still holds is refused.
 */
class Scope {
  ended = false;
  /** Its callback failed, or its savepoint rolled back. */
  failed = false;
  openChild: Scope | null = null;
  /** PGLite savepoint names, counted per top-level transaction. */
  names = 0;
  /** On a top-level scope: nested transactions asked for on its postgres.js connection, and how many of them were admitted, in the order asked (see `gated`). */
  opensAsked = 0;
  opensAdmitted = 0;
  readonly root: Scope;
  pgliteOwner: object | null = null;
  pgliteHandle: PGlite | null = null;
  private readonly held: Held[] = [];
  private readonly quietWaiters: Array<() => void> = [];
  private readonly onClose: Array<() => void> = [];
  /** `caller`: the scope whose callback this one was opened from, possibly on another connection (the async chain). */
  constructor(readonly parent: Scope | null, readonly caller: Scope | undefined) { this.root = parent?.root ?? this; }

  /** Why this scope refuses work now, or null. `via`: the ended scope below this one that the work was sent from. */
  refusal(via?: Scope): Error | null {
    if (this.ended) return endedError();
    for (let s: Scope | null = this; s; s = s.parent) if (s.failed) return rolledBackError();
    for (let s: Scope | null | undefined = via; s && s !== this; s = s.parent) if (s.failed) return rolledBackError();
    return null;
  }

  /** Runs `entry` now when nothing is open or held in this scope; otherwise holds it until then. */
  submit(entry: Held): void {
    const refused = this.refusal(entry.via);
    if (refused) return entry.reject(refused);
    if (!this.openChild && this.held.length === 0) return entry.start();
    entry.start = AsyncResource.bind(entry.start); // sent later from whichever call ends the child: keep its own caller's context
    entry.slow = setTimeout(warnHeldStatement, heldWarnMs);
    (entry.slow as { unref?: () => void }).unref?.();
    this.held.push(entry);
  }

  /** Nothing is open or held in this scope (an ended scope is quiet). */
  get quiet(): boolean { return this.ended || (!this.openChild && this.held.length === 0); }
  get idle(): boolean { return !this.ended && !this.openChild && this.held.length === 0; }

  /** Resolves once the scope is quiet. */
  whenQuiet(): Promise<void> {
    if (this.quiet) return Promise.resolve();
    return new Promise((resolve) => {
      const slow = setTimeout(warnHeldStatement, heldWarnMs);
      (slow as { unref?: () => void }).unref?.();
      this.quietWaiters.push(() => { clearTimeout(slow); resolve(); });
    });
  }

  /** `child` was released or rolled back: send what was held for it, in order, up to the next nested transaction. */
  childEnded(child: Scope): void {
    if (this.openChild === child) this.openChild = null;
    while (!this.ended && !this.openChild && this.held.length > 0) {
      const entry = this.held.shift()!;
      clearTimeout(entry.slow);
      const refused = this.refusal(entry.via) ?? (entry.signal?.aborted ? abortedHeldError() : null);
      if (refused) entry.reject(refused); else entry.start();
    }
    this.notifyIfQuiet();
  }

  /** Its callback failed, so its savepoint rolls back: what it holds is refused, and it accepts nothing more. Its open child still ends first. */
  fail(): void {
    this.failed = true;
    const error = rolledBackError();
    for (const entry of this.held.splice(0)) { clearTimeout(entry.slow); entry.reject(error); }
    this.notifyIfQuiet();
  }

  /** Registers cleanup that runs once when this scope closes (e.g., releasing the driver handle). */
  registerClose(fn: () => void): void {
    if (this.ended) fn();
    else this.onClose.push(fn);
  }

  /** This scope's work is over (before its RELEASE, ROLLBACK or COMMIT): it and its open descendants send nothing more. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const entry of this.held.splice(0)) { clearTimeout(entry.slow); entry.reject(endedError()); }
    this.openChild?.close();
    this.notifyIfQuiet();
    for (const fn of this.onClose.splice(0)) fn();
  }

  private notifyIfQuiet(): void {
    if (this.quiet) for (const wake of this.quietWaiters.splice(0)) wake();
  }

  /** True when `ancestor` is this scope or encloses it. */
  within(ancestor: Scope): boolean {
    for (let s: Scope | null = this; s; s = s.parent) if (s === ancestor) return true;
    return false;
  }
}

/** A statement or nested transaction waiting in a scope. `start` sends it; `reject` refuses it. `via`: the ended scope it was sent from, when it was sent from one. */
interface Held { start(): void; reject(error: Error): void; via?: Scope; signal?: AbortSignal; slow?: ReturnType<typeof setTimeout> }

const endedError = () => new Error('The transaction ended before this statement was sent.');

/**
 * A use of a transaction handle that would lose or misplace work without an error, so it is refused instead: a nested
 * transaction's handle used after that nested transaction ended (`rollback()` included), a statement whose caller gave up
 * on it while it waited for a nested transaction, and work that would be recorded on an enclosing transaction but run inside a
 * nested transaction (a nested transaction opened, or a page lock taken, through the enclosing transaction's handle from
 * inside a nested transaction's callback).
 */
export class NestedTransactionUnsafeError extends Error {
  readonly code = 'nested_transaction_unsafe';
  constructor(message: string) { super(message); this.name = 'NestedTransactionUnsafeError'; }
}
const endedNestedHandleError = () => new NestedTransactionUnsafeError('This nested transaction has ended, so its handle sends nothing more. Send the statement through the enclosing transaction\'s handle.');
const nestedRollbackError = () => new NestedTransactionUnsafeError('rollback() on a nested transaction\'s handle would roll back its whole top-level transaction. Throw from the nested transaction\'s callback to roll back only that nested transaction.');
const rollbackWithOpenWorkError = () => new NestedTransactionUnsafeError('rollback() while a nested transaction is open, or a statement is held for one, would send that held work after the rollback. Let the nested transaction end first, or throw from the transaction\'s callback to roll back.');
const abortedHeldError = () => new NestedTransactionUnsafeError('The statement was aborted while it waited for a nested transaction to end, so it was not sent.');
const throughEnclosingError = (what: string) => new NestedTransactionUnsafeError(`${what} through an enclosing transaction's handle from inside a nested transaction's callback would run inside that nested transaction but count for the enclosing one. Use the nested transaction's own handle.`);
const rolledBackError = () => new Error('The nested transaction this statement was sent from rolled back.');

/** The scope whose callback is running now. Only used to find the scope a call made through an enclosing handle belongs to. */
const callerScope = new AsyncLocalStorage<Scope>();

/**
 * The scope a call made now on a handle of `handle` belongs to. A call from inside a nested transaction's own callback
 * (even through an enclosing transaction's handle) belongs to that nested transaction; any other call belongs to the
 * handle's own scope. A call from a callback that already ended belongs to the nearest enclosing scope still open, and
 * carries the ended scope as `via`: if that one turns out to have rolled back, the work is refused, also once held. A
 * handle whose own scope ended, or a scope inside a failed one, refuses every call.
 */
function routeOf(handle: Scope): { owner: Scope; via: Scope | undefined } {
  if (handle.ended) throw handle.parent ? endedNestedHandleError() : endedError();
  let caller = callerScope.getStore();
  while (caller && caller.root !== handle.root) caller = caller.caller;
  let owner = handle;
  let via: Scope | undefined;
  if (caller && caller.within(handle)) {
    owner = caller;
    while (owner !== handle && owner.ended) owner = owner.parent!;
    if (owner !== caller) via = caller;
  }
  const refused = owner.refusal(via);
  if (refused) throw refused;
  return { owner, via };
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
 * it. `open` sends the SAVEPOINT and runs the callback; the child scope is open from the tick it is admitted, so a
 * statement made after that waits for it. `deferred` (postgres.js): admitted one microtask later, as the driver hands a
 * query made and awaited before this call to the connection one microtask after it is awaited. The promise settles after
 * what the child held back is sent.
 */
function openNested<T>(handle: Scope, open: (child: Scope) => Promise<T>, deferred = false): Promise<T> {
  const caller = callerScope.getStore();
  return new Promise<T>((resolve, reject) => {
    const admit = () => {
      if (deferred) handle.root.opensAdmitted++;
      let route: { owner: Scope; via: Scope | undefined };
      try { route = routeOf(handle); } catch (error) { reject(error); return; }
      const { owner, via } = route;
      if (owner !== handle) { reject(throughEnclosingError('Opening a nested transaction')); return; }
      owner.submit({
        via,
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
    };
    if (deferred) { handle.root.opensAsked++; void Promise.resolve().then(admit); } else admit();
  });
}

/**
 * Runs a scope's work and ends the scope once the work settled and the scope is quiet: a nested transaction the work
 * left open ends first (its RELEASE or ROLLBACK TO before the parent's), and what the work left held is sent, not dropped.
 * Work that failed fails the scope first, so what it holds is refused.
 */
async function endWhenDone<T>(scope: Scope, work: Promise<T>): Promise<T> {
  try { return await work; }
  catch (error) { scope.fail(); throw error; }
  finally {
    while (!scope.quiet) await scope.whenQuiet();
    scope.close(); // in the same tick as the last check: nothing can open in between
  }
}

/** Runs a nested transaction's callback as `child`'s work. */
function runAs<T>(child: Scope, fn: () => T | Promise<T>): Promise<Awaited<T>> {
  return endWhenDone(child, callerScope.run(child, async (): Promise<Awaited<T>> => {
    const result = fn();
    // A callback may return an array of queries; postgres.js resolves it with Promise.all.
    return (Array.isArray(result) ? Promise.all(result) : result) as Awaited<T>;
  }));
}

type PendingQuery = Promise<unknown> & { executed: boolean; strings: unknown; handle: () => Promise<void>; handler: (q: unknown) => unknown; reject: (e: unknown) => void };
const isPendingQuery = (v: unknown): v is PendingQuery =>
  v instanceof Promise && typeof (v as PendingQuery).handle === 'function' && typeof (v as PendingQuery).handler === 'function';

/**
 * Holds a postgres.js query's send for its scope; the query object (and its API) is unchanged. The hold sits on
 * `handler`, which every way of sending reaches (also the shadow wrapper's, which replaces `handle`), and the scope check
 * and the send run in one tick. A query that `handle` finds its scope idle for is admitted at once and keeps its place
 * on the connection, unless it was made after a nested transaction was asked for and before that one was admitted: its
 * scope is checked once that one is in. `read`, for a file query, runs first and the check comes after it.
 */
function gated<T>(scope: Scope, result: T, read?: (query: PendingQuery) => Promise<void>): T {
  if (!isPendingQuery(result)) return result;
  const handle = result.handle;
  const send = result.handler;
  const root = scope.root; // one top-level transaction, one connection: another connection's opens do not delay this one's sends
  const asked = root.opensAsked; // the nested transactions asked for before this query was made
  let admitted = false;
  const submit = (query: PendingQuery) => {
    try {
      const { owner, via } = routeOf(scope);
      owner.submit({ via, start: () => { admitted = true; send.call(query, query); }, reject: error => query.reject(error) });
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
      // A query made after a nested transaction was asked for, sent before that one is admitted, goes through the driver's own
      // handle: it reaches the handler one microtask later, after the admission, and the scope is checked there. Sent once no
      // open waits, it is checked now, as any other: queries sent after it on a busy scope must not get ahead of it.
      if (root.opensAdmitted < asked) { const sent = handle.call(this); this.catch(() => undefined); return sent; }
      let owner: Scope | null = null;
      try { owner = routeOf(scope).owner; } catch { /* refused below, through the handler */ }
      if (owner?.idle) { admitted = true; return handle.call(this); }
    }
    this.executed = true;
    this.catch(() => undefined); // as the driver does once it sends: a held query cancelled before then is not an unhandled rejection
    this.handler(this);
    return Promise.resolve();
  };
  return result;
}

/**
 * The abort signal of the statement being made now (PGLite), read in the same synchronous call that makes it: a statement
 * held for a nested transaction is not sent once it is aborted.
 */
let statementSignal: AbortSignal | undefined;
/** Makes a statement on a PGLite transaction handle with its caller's abort signal; without a signal it just makes it. */
export function withStatementSignal<T>(signal: AbortSignal | undefined, make: () => T): T {
  if (!signal) return make();
  const outer = statementSignal;
  statementSignal = signal;
  try { return make(); } finally { statementSignal = outer; }
}

/**
 * Refuses work that would be recorded on `handle`'s transaction but, called now, run inside a nested transaction: a call
 * through an enclosing transaction's handle from inside a nested transaction's callback. `what` names the work.
 */
export function refuseThroughEnclosing(handle: unknown, what: string): void {
  const scope = scopeOf(handle);
  if (scope && routeOf(scope).owner !== scope) throw throughEnclosingError(what);
}

const SCOPE = Symbol('transactionScope');
const scopeOf = (handle: unknown): Scope | undefined => (handle as { [SCOPE]?: Scope } | null)?.[SCOPE];
/** A handle this module made returns itself for SELF; a different wrapper around one returns the handle it wraps. */
const SELF = Symbol('composableTransaction');
const isComposable = (handle: unknown): boolean => handle != null && (handle as { [SELF]?: unknown })[SELF] === handle;
const wrappedHandleError = () => new Error('This transaction handle wraps a nested transaction\'s handle; pass the nested transaction\'s own handle.');

/**
 * Runs a top-level transaction's callback on its composable handle and ends the transaction's scope before its COMMIT or
 * ROLLBACK: once the callback settled and every nested transaction it left open has ended, so none ends after the COMMIT
 * and none of the work they held back is dropped from a transaction that reports success.
 */
export function runTransaction<T>(handle: object, run: () => Promise<T>, pgliteOwner?: object): Promise<T> {
  const scope = scopeOf(handle);
  if (!scope || scope.parent) return run();
  const invoke = () => {
    try { return run(); } catch (error) { return Promise.reject(error); }
  };
  if (pgliteOwner) {
    scope.pgliteOwner = pgliteOwner;
    return endWhenDone(scope, callerScope.run(scope, invoke));
  }
  return endWhenDone(scope, invoke());
}

/** Active composable PGLite transaction handle for owner in the current async context, or undefined once ended. */
export function activePgliteTransaction(owner: object): PGlite | undefined {
  for (let s = callerScope.getStore(); s; s = s.parent ?? s.caller) {
    if (!s.ended && s.root.pgliteOwner === owner && s.pgliteHandle) return s.pgliteHandle;
  }
  return undefined;
}

/**
 * Restore the root handle's transaction API on a scoped postgres.js handle. A handle this module made (the handle a
 * nested transaction gives its callback) is returned as it is; any other starts a new top-level scope. A different
 * wrapper around one of those handles is refused: its statements would pass the gate.
 */
export function composablePostgresTransaction(handle: unknown): ReturnType<typeof postgres> {
  if (isComposable(handle)) return handle as ReturnType<typeof postgres>;
  if (scopeOf(handle)) throw wrappedHandleError();
  return scopedPostgres(handle, new Scope(null, undefined));
}

/**
 * A function a caller sets on one of this module's handles (`h.unsafe = h.unsafe`, or a caller's own wrapper around it)
 * stays on that handle, and that handle's get returns it as it was set. Written through, it would land on the driver's
 * connection object, which the handles of the nested transactions share, so they would call a method made for another
 * scope, maybe one that has ended. A caller's function reaches the connection only through what it captured: a method of
 * a handle, which is gated, or a raw connection it already held. Other values are written through, as before.
 */
function ownFunctions<T extends object>(): { values: Map<PropertyKey, unknown>; traps: Pick<ProxyHandler<T>, 'set' | 'deleteProperty' | 'has'> } {
  const values = new Map<PropertyKey, unknown>();
  return { values, traps: {
    set(target, key, value) {
      if (typeof value === 'function') { values.set(key, value); return true; }
      values.delete(key);
      return Reflect.set(target, key, value);
    },
    deleteProperty(target, key) { return values.delete(key) || Reflect.deleteProperty(target, key); },
    has(target, key) { return values.has(key) || Reflect.has(target, key); },
  } };
}

function scopedPostgres(handle: unknown, scope: Scope): ReturnType<typeof postgres> {
  const tx = handle as ReturnType<typeof postgres> & { savepoint: (...args: unknown[]) => Promise<unknown> };
  const own = ownFunctions<typeof tx>();
  const proxy = new Proxy(tx, {
    ...own.traps,
    apply(target, self, args) {
      return gated(scope, Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args));
    },
    get(target, key, receiver) {
      if (key === SCOPE) return scope;
      if (key === SELF) return proxy;
      if (own.values.has(key)) return own.values.get(key);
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
          runAs(child, () => fn(scopedPostgres(driverChild, child)))), true);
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
 * PGLite's Transaction omits transaction(); emulate it with real savepoints. A handle this module made (the handle a
 * nested transaction gives its callback) is returned as it is: its statements already pass the gate and then whatever
 * `prepare` put below it (the statement cache). Any other handle is prepared and starts a new top-level scope. A different
 * wrapper around one of this module's handles is refused: its statements would pass the gate.
 */
export function composablePgliteTransaction(handle: Transaction, prepare?: (handle: Transaction) => Transaction): PGlite {
  if (isComposable(handle)) return handle as unknown as PGlite;
  if (scopeOf(handle)) throw wrappedHandleError();
  let caller = callerScope.getStore();
  while (caller && caller.ended && !caller.parent) caller = caller.caller;
  const root = new Scope(null, caller);
  const box: { handle: Transaction | null } = { handle: prepare ? prepare(handle) : handle };
  const proxy = scopedPglite(box, root);
  root.pgliteHandle = proxy;
  root.registerClose(() => { box.handle = null; root.pgliteOwner = null; root.pgliteHandle = null; });
  return proxy;
}

function scopedPglite(box: { handle: Transaction | null }, scope: Scope): PGlite {
  const own = new Map<PropertyKey, unknown>();
  const proxy = new Proxy({} as Transaction, {
    set(target, key, value) {
      if (typeof value === 'function') { own.set(key, value); return true; }
      own.delete(key);
      return box.handle ? Reflect.set(box.handle, key, value) : Reflect.set(target, key, value);
    },
    deleteProperty(target, key) {
      return own.delete(key) || (box.handle ? Reflect.deleteProperty(box.handle, key) : Reflect.deleteProperty(target, key));
    },
    has(target, key) {
      return own.has(key) || (box.handle ? Reflect.has(box.handle, key) : Reflect.has(target, key));
    },
    get(_target, key) {
      if (key === SCOPE) return scope;
      if (key === SELF) return proxy;
      if (own.has(key)) return own.get(key);
      if (key === 'transaction') return (fn: (child: PGlite) => Promise<unknown>) => openNested(scope, async child => {
        const target = box.handle;
        if (!target) throw endedError();
        const name = `gbrain_nested_${++scope.root.names}`;
        await target.exec(`SAVEPOINT ${name}`);
        try {
          const childHandle = scopedPglite(box, child);
          child.pgliteHandle = childHandle;
          child.registerClose(() => { child.pgliteHandle = null; });
          const result = await runAs(child, () => fn(childHandle));
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (error) {
          await target.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          await target.exec(`RELEASE SAVEPOINT ${name}`);
          throw error;
        }
      });
      // Checked when called, not when read: a rollback captured while nothing was open may be called later, with work held.
      // Once the rollback starts the transaction has ended: a statement made after it is refused, not sent after the ROLLBACK and committed.
      if (key === 'rollback') return () => {
        if (scope.parent || !scope.quiet) return Promise.reject(scope.parent ? nestedRollbackError() : rollbackWithOpenWorkError());
        const target = box.handle;
        if (scope.ended || !target) return Promise.reject(endedError());
        scope.close();
        return target.rollback();
      };
      if (PGLITE_STATEMENTS.has(key)) {
        return (...args: unknown[]) => {
          let route: { owner: Scope; via: Scope | undefined };
          try { route = routeOf(scope); } catch (error) { return Promise.reject(error); }
          const target = box.handle;
          if (!target) return Promise.reject(endedError());
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return Promise.reject(endedError());
          const { owner, via } = route;
          if (owner.idle) return value.apply(target, args);
          const signal = statementSignal;
          return new Promise((resolve, reject) => owner.submit({ via, signal, reject, start: () => {
            const live = box.handle;
            if (!live) { reject(endedError()); return; }
            const fn = Reflect.get(live, key, live);
            try { resolve((fn as (...a: unknown[]) => unknown).apply(live, args)); } catch (error) { reject(error); }
          } }));
        };
      }
      const target = box.handle;
      if (!target) return key === 'closed' ? true : undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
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
