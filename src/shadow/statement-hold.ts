/**
 * The statement hold of write comparisons (write-capture.ts): a sampled write runs when its caller makes the call and reads its arguments then, as with
 * sampling off; only the database statements it and the calls after it send wait, in the order they are sent, until its preimage read ends. The engine a
 * member runs on is a facade of the primary engine whose driver handle (`sql` on Postgres, `db` on PGLite) is a held view: a statement sent through it goes
 * to the driver at once when no hold is closed, else it is queued and sent when the hold opens. Nothing is reordered, dropped, sent twice, copied or read by
 * the shadow: a held statement is the driver's own, and its values are serialized by the driver when it is sent.
 */
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { types } from 'node:util';
import { PHYSICAL_POOL, physicalPool } from '../core/pool-budget.ts';

export interface StatementHold {
  /** Closed holds not yet opened: while any is, statements queue. */
  closed: number;
  /** Held sends in the order they were made. `pause`: a nested transaction's begin; the drain waits one turn of the event loop after it, so its savepoint statement goes out before the next held statement, as without the hold. */
  queue: Array<{ send: () => void; pause: boolean }>;
  draining: boolean;
  /** Nested transactions (savepoints) begun through a held view that have not settled, deferred ones included. A sampled write never closes the hold while one is open. */
  nested: number;
  idle: Array<() => void>;
}

export const newHold = (): StatementHold => ({ closed: 0, queue: [], draining: false, nested: 0, idle: [] });
/** No hold closed and nothing queued or being sent. */
export const holdIdle = (h: StatementHold): boolean => h.closed === 0 && h.queue.length === 0 && !h.draining;
/** Resolves once the hold is idle. */
export const whenIdle = (h: StatementHold): Promise<void> => (holdIdle(h) ? Promise.resolve() : new Promise<void>((resolve) => { h.idle.push(resolve); }));

function drain(h: StatementHold): void {
  if (h.draining) return;
  h.draining = true;
  const step = (): void => {
    while (h.closed === 0 && h.queue.length) {
      const item = h.queue.shift()!;
      try { item.send(); } catch { /* the send reports to its own caller */ }
      if (item.pause) { setImmediate(step); return; }
    }
    h.draining = false;
    if (holdIdle(h)) for (const resolve of h.idle.splice(0)) resolve();
  };
  step();
}

/** Closes `h`: statements queue until the returned function runs (once; later calls do nothing). */
export function closeHold(h: StatementHold): () => void {
  h.closed++;
  let opened = false;
  return () => {
    if (opened) return;
    opened = true;
    h.closed--;
    if (h.closed === 0) drain(h);
  };
}

/**
 * Closes `h` in order: at once when it is idle, else when every statement queued before this call has been sent (the hold closes again there, so the statements
 * queued after it wait). Resolves with the function that opens it. A sampled write that comes while another one's preimage read holds the transaction reads its
 * own preimage at its place in the order: after what was sent before its call, before what was sent after it.
 */
export function closeHoldInOrder(h: StatementHold): Promise<() => void> {
  if (holdIdle(h)) return Promise.resolve(closeHold(h));
  return new Promise<() => void>((resolve) => { h.queue.push({ send: () => { resolve(closeHold(h)); }, pause: false }); });
}

/** Sends now when nothing is held or queued ahead of it, else queues the send (in its caller's async context). */
export function sendOrQueue(h: StatementHold, send: () => void): void {
  if (holdIdle(h)) { send(); return; }
  h.queue.push({ send: AsyncResource.bind(send), pause: false });
}

/** A member that sends statements of its own (a nested transaction, a reserved connection): called now when nothing is held or queued, else called when the hold opens, in order. */
export function deferOrRun<T>(h: StatementHold, run: () => T, pause = false): T | Promise<Awaited<T>> {
  if (holdIdle(h)) return run();
  return new Promise<Awaited<T>>((resolve, reject) => {
    h.queue.push({ send: AsyncResource.bind(() => { try { resolve(run() as Awaited<T>); } catch (error) { reject(error); } }), pause });
  });
}

/** A nested transaction begun through a held view: counted in `nested` from the call until it settles. */
function nestedBegin(h: StatementHold, run: () => unknown): unknown {
  h.nested++;
  let out: unknown;
  try { out = deferOrRun(h, run, true); } catch (error) { h.nested--; throw error; }
  if (out && typeof (out as { then?: unknown }).then === 'function') {
    const done = (): void => { h.nested--; };
    (out as Promise<unknown>).then(done, done);
  } else h.nested--;
  return out;
}

/**
 * Root holds of sampled writes outside a transaction, per physical connection pool of the primary engine, in the order they closed (write-capture.ts
 * `atRoot`). A statement another caller sends to the same pool while one is closed overtakes it (ruling EMBER-lane12:0108-PST): `overtakeRoot` opens every
 * closed one at once, so its held statements go first, in order, and the caller's statement is queued behind them; the sample is then not compared
 * (`hold_overtaken`). The key is the pool, not the engine object: two engine objects on one pool share its holds, and a statement of one sent while the
 * other's hold is closed would otherwise reach the pool first and save the older value last (outside-voice p15 finding 2). A statement that reaches the pool
 * without a wrapped engine (an engine or caller the shadow does not wrap on the same pool, a connection manager's handle) overtakes it too: the pool gate
 * below sees every statement sent to a gated postgres.js pool (outside-voice p16 finding 1, p17 finding 1, ruling EMBER-lane12:0511-PST).
 */
interface RootEntry { hold: StatementHold; opened: boolean; overtake: () => void }
const rootHolds = new WeakMap<object, Set<RootEntry>>();
/** Root holds that have opened (by their owner or by an overtake): `rootHoldOf` never hands one to a later statement of its call (outside-voice p15 finding 3). */
const openedRoots = new WeakSet<StatementHold>();

/** The physical pool `engine` sends its statements to (its driver handle, `sql` or `db`, as pool-budget.ts names it), or the engine itself when it has none. */
function rootKey(engine: object): object {
  for (const prop of ['sql', 'db']) {
    try {
      const handle = Reflect.get(engine, prop, engine) as unknown;
      if (handle && (typeof handle === 'object' || typeof handle === 'function')) return physicalPool(handle as object);
    } catch { /* not connected, or no such handle */ }
  }
  return engine;
}

/** Registers a closed root hold of `engine`; `onOvertaken` opens it. Returns the function its owner calls when it opens the hold itself. */
export function registerRootHold(engine: object, hold: StatementHold, onOvertaken: () => void): () => void {
  const key = rootKey(engine);
  let set = rootHolds.get(key);
  if (!set) { set = new Set(); rootHolds.set(key, set); }
  const entry: RootEntry = { hold, opened: false, overtake: onOvertaken };
  set.add(entry);
  return () => {
    entry.opened = true;
    openedRoots.add(hold);
    void whenIdle(hold).then(() => { rootHolds.get(key)?.delete(entry); });
  };
}

/**
 * Opens every closed root hold on `engine`'s pool (another caller's statement overtakes it) and returns the last hold that still has statements to send, so the
 * caller's statement is queued behind them; none when nothing is held. Never throws.
 */
export function overtakeRoot(engine: object): StatementHold | undefined {
  return overtakeKey(rootKey(engine));
}

function overtakeKey(key: object): StatementHold | undefined {
  const set = rootHolds.get(key);
  if (!set || set.size === 0) return undefined;
  let behind: StatementHold | undefined;
  for (const entry of [...set]) {
    if (!entry.opened) { entry.opened = true; openedRoots.add(entry.hold); try { entry.overtake(); } catch { /* the shadow never fails a call */ } }
    if (holdIdle(entry.hold)) set.delete(entry); else behind = entry.hold;
  }
  return behind;
}

/**
 * True while a root hold on `engine`'s pool is closed or still has statements to send. A sampled write called then is not held (write-capture.ts `wrap`): it runs as
 * another caller does, so its first statement overtakes the closed hold and is queued behind what that hold queued. A hold of its own would send its
 * statements when its own preimage read ends, which can be before the older hold opens, so the older write would be saved last.
 */
export function rootHoldBusy(engine: object): boolean {
  return busyKey(rootKey(engine));
}

function busyKey(key: object): boolean {
  const set = rootHolds.get(key);
  if (!set) return false;
  for (const entry of set) if (!entry.opened || !holdIdle(entry.hold)) return true;
  return false;
}

/**
 * The pool gate (ruling EMBER-lane12:0511-PST, design guard EMBER-lane12:0523-PST). A root hold sits in front of a wrapped engine's driver handle, but other
 * code reaches the same postgres.js pool without it: an engine the shadow does not wrap (every engine connected without a pool of its own shares db.ts's
 * module pool), a caller of db.ts `getConnection`, a connection manager's `read()` handle. A statement sent that way while a root hold is closed used to reach
 * the pool first, so the older value was saved last (outside-voice p16 finding 1, p17 finding 1). The gate sees every statement sent to a gated pool, whoever
 * sends it: postgres.js sends each query through `Query.prototype.handle` (first await, `execute`, `forEach`, `cursor`), and a query of the pool, of a
 * transaction or savepoint begun on it and of a connection reserved from it all carry the pool's one `canceller`. A statement sent while a root hold of the
 * pool is closed or still sending overtakes it as a wrapped caller's does (`overtakeRoot`); one sent by the sampled write's own call through the pool's own
 * handler (a path that skips the wrapped engine's handle) waits in the write's hold instead, in order. A statement sent while no root hold of the pool is
 * closed or sending is not touched (guard 2), nor is a statement the shadow's own reads send (`shadowRead`), a statement already routed through a hold, or a
 * statement of a pool the gate was never given (the shadow's own read pool, a connection's internal type and setup queries, which carry no canceller).
 * The hook is installed when a sampler first gates a pool and removed when the last sampler that gated one stops (guard 1); it is written against the
 * postgres.js release in vendor/postgres (POSTGRES_JS_PINNED, pinned by test/shadow-pool-gate.test.ts), and a pool whose queries do not have the shape it
 * relies on is not gated: a sampled write on it is then not held and not compared (write-capture.ts `pool_ungated`).
 */
export const POSTGRES_JS_PINNED = '3.4.9';
/** Set while the shadow's own reads run (a preimage read, a read-back): what they send is never gated. */
export const shadowRead = new AsyncLocalStorage<true>();
interface PoolGate { key: object; send: Function }
let gates = new WeakMap<Function, PoolGate>(); // by the pool's canceller
const ownSends = new WeakSet<Function>(); // handlers holdQuery set: the query is already routed through a hold
const hooks: Array<{ proto: object; original: Function; installed: Function }> = [];
let gateRefs = 0;
const PROBE = Object.assign(['select 1'], { raw: ['select 1'] });
type QueryShape = Promise<unknown> & { executed?: unknown; handler?: unknown; canceller?: unknown };

/** The pool's handle and canceller, from a query that is built and never sent (nothing reaches the database), when it has the shape the gate relies on. */
function probePool(pool: Function): { proto: object; gate: { canceller: Function; send: Function } } | null {
  let q: QueryShape;
  try { q = Reflect.apply(pool, undefined, [PROBE]) as QueryShape; } catch { return null; } // silent-read-ok: a pool that cannot build a query is not gated, and its sampled writes are not compared (pool_ungated)
  if (!(q instanceof Promise) || q.executed !== false || typeof q.handler !== 'function' || typeof q.canceller !== 'function') return null;
  const proto = Object.getPrototypeOf(q) as object | null;
  const handle = proto && Object.getOwnPropertyDescriptor(proto, 'handle')?.value;
  const original = typeof handle === 'function' ? (hooks.find((h) => h.proto === proto)?.original ?? handle) : null;
  if (!proto || !original || !/this\.executed/.test(String(original)) || !/this\.handler\(this\)/.test(String(original))) return null;
  return { proto, gate: { canceller: q.canceller, send: q.handler } };
}

function hookQueries(proto: object): void {
  if (hooks.some((h) => h.proto === proto)) return;
  const original = Object.getOwnPropertyDescriptor(proto, 'handle')!.value as Function;
  const installed = function gatedHandle(this: QueryShape, ...args: unknown[]): unknown { gateQuery(this); return Reflect.apply(original, this, args); };
  Object.defineProperty(proto, 'handle', { value: installed, writable: true, configurable: true, enumerable: false });
  hooks.push({ proto, original, installed });
}

function gateQuery(q: QueryShape): void {
  try {
    if (q.executed !== false || typeof q.handler !== 'function' || ownSends.has(q.handler) || typeof q.canceller !== 'function') return;
    const gate = gates.get(q.canceller);
    if (!gate || shadowRead.getStore()) return;
    const store = rootHold.getStore();
    const own = store && !openedRoots.has(store.hold) && q.handler === gate.send && rootKey(store.engine) === gate.key ? store.hold : undefined;
    if (!own && !busyKey(gate.key)) return; // guard 2: nothing held on this pool, so the statement goes as it does with sampling off
    holdQuery(q, () => (own && !openedRoots.has(own) ? own : undefined), () => overtakeKey(gate.key));
  } catch { /* silent-read-ok: not a read; the shadow never fails a call, so the statement goes as it does with sampling off */ }
}

/**
 * Gates the postgres.js pools `engine` sends its statements to (its driver handle and its connection manager's open read and direct pools), keyed by the
 * engine's root key. True when every one is gated or `engine` has no postgres.js handle (PGLite: one connection the shadow reaches only through the wrapped
 * engine); false when a pool cannot be gated (not connected, not the shape the gate relies on, or no sampler holds a reference: `acquirePoolGate`).
 */
export function gatePool(engine: object): boolean {
  let handle: unknown;
  try { handle = Reflect.get(engine, 'sql', engine); } catch { return false; } // silent-read-ok: an engine with no connected pool is not gated, and its sampled write is not compared (pool_ungated)
  if (typeof handle !== 'function') return true; // no postgres.js pool (PGLite's one connection is reached only through the wrapped engine)
  if (gateRefs === 0) return false; // guard 1: installed only while a sampler holds a reference
  const key = physicalPool(handle as object);
  const pools: unknown[] = [key];
  try {
    const manager = Reflect.get(engine, 'connectionManager', engine) as { peekReadPool?: () => unknown; peekDirectPool?: () => unknown } | null | undefined;
    for (const peek of ['peekReadPool', 'peekDirectPool'] as const) {
      const pool = typeof manager?.[peek] === 'function' ? manager[peek]!() : null;
      if (typeof pool === 'function' && !pools.includes(pool)) pools.push(pool);
    }
  } catch { return false; } // silent-read-ok: a connection manager that cannot be read leaves its pools ungated, and the sampled write is not compared (pool_ungated)
  for (const pool of pools) {
    if (typeof pool !== 'function') return false;
    const probed = probePool(pool);
    if (!probed) return false;
    const known = gates.get(probed.gate.canceller);
    if (known && known.key !== key) return false; // one pool under two keys: its statements could not overtake both
    hookQueries(probed.proto);
    if (!known) gates.set(probed.gate.canceller, { key, send: probed.gate.send });
  }
  return true;
}

/** A sampler's reference to the gate (taken when it first gates a pool); the hook is removed when the last one is released. Returns the release function (once). */
export function acquirePoolGate(): () => void {
  gateRefs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--gateRefs > 0) return;
    for (const h of hooks.splice(0)) {
      const now = Object.getOwnPropertyDescriptor(h.proto, 'handle')?.value;
      if (now === h.installed) Object.defineProperty(h.proto, 'handle', { value: h.original, writable: true, configurable: true, enumerable: false });
    }
    gates = new WeakMap();
  };
}

/** True while the pool gate is installed on at least one postgres.js query prototype (tests). */
export const poolGateInstalled = (): boolean => hooks.length > 0;
/** How many sampler references the pool gate holds (tests). */
export const poolGateRefs = (): number => gateRefs;

/** A postgres.js query not sent yet: it sends itself through `handler` one microtask after it is first awaited or started. */
function isUnsentQuery(value: unknown): value is Promise<unknown> & { handler: Function & { debug?: unknown } } {
  return value instanceof Promise && (value as { executed?: unknown }).executed === false && typeof (value as { handler?: unknown }).handler === 'function';
}

/** Routes the query's send through the hold. A fragment of another query is never sent itself, so its patched handler never runs. */
function holdQuery(q: unknown, holdOf: () => StatementHold | undefined, overtake?: () => StatementHold | undefined): unknown {
  if (!isUnsentQuery(q)) return q;
  const original = q.handler;
  const held = Object.assign(function heldSend(this: unknown, query: unknown): void {
    const h = holdOf() ?? overtake?.();
    if (!h) { original.call(this, query); return; }
    sendOrQueue(h, () => { original.call(this, query); });
  }, { debug: original.debug });
  ownSends.add(held);
  q.handler = held;
  return q;
}

/** postgres.js members that open a nested transaction (`begin` on a transaction handle is the composable savepoint) or a reserved connection: deferred whole. */
const PG_NESTED: ReadonlySet<PropertyKey> = new Set(['begin', 'savepoint']);
const PG_DEFERRED: ReadonlySet<PropertyKey> = new Set(['reserve']);
/** PGLite members that send statements: deferred whole (PGLite sends at the call). */
const PGLITE_STATEMENTS: ReadonlySet<PropertyKey> = new Set(['query', 'exec', 'sql', 'describeQuery']);

const views = new WeakMap<object, WeakMap<Function, object>>();

/**
 * The held view of a driver handle: a postgres.js `sql` (a function) or a PGLite handle (an object). Every member keeps the driver as `this` and its own
 * properties; only the sends go through the hold `holdOf` names (none: sent at once).
 */
export function heldDriver(handle: object, holdOf: () => StatementHold | undefined, overtake?: () => StatementHold | undefined): object {
  let byHold = views.get(handle);
  if (!byHold) { byHold = new WeakMap(); views.set(handle, byHold); }
  const memo = byHold.get(holdOf);
  if (memo) return memo;
  const raw = handle as Record<PropertyKey, any>;
  const postgres = typeof handle === 'function';
  const members = new Map<PropertyKey, { original: unknown; wrapped: unknown }>();
  /**
   * A root view (`overtake` given): a statement sent outside the sampled write whose hold is closed overtakes that hold (`overtakeRoot`) and waits only for the
   * statements it held. A transaction or reserved connection opened through the view hands its callback (or resolves to) a root view of its own handle, so a
   * statement it sends later overtakes a hold closed since.
   */
  const sub = (h: unknown): unknown => (overtake && h && (typeof h === 'object' || typeof h === 'function') ? heldDriver(h as object, holdOf, overtake) : h);
  const subArgs = (args: unknown[]): unknown[] => (overtake ? args.map((a) => (typeof a === 'function' ? (tx: unknown, ...more: unknown[]) => (a as Function)(sub(tx), ...more) : a)) : args);
  const subOut = (out: unknown): unknown => (overtake && out && typeof (out as { then?: unknown }).then === 'function' ? (out as Promise<unknown>).then(sub) : out);
  const ahead = (): { h: StatementHold; own: boolean } | undefined => { const own = holdOf(); if (own) return { h: own, own: true }; const behind = overtake?.(); return behind ? { h: behind, own: false } : undefined; };
  const wrap = (prop: PropertyKey, fn: Function): Function => {
    if (postgres && PG_NESTED.has(prop)) return function heldNested(...args: unknown[]) { const a = ahead(); const run = () => Reflect.apply(fn, raw, subArgs(args)); return !a ? run() : a.own ? nestedBegin(a.h, run) : deferOrRun(a.h, run, true); };
    if (postgres && PG_DEFERRED.has(prop)) return function heldDeferred(...args: unknown[]) { const a = ahead(); const run = () => subOut(Reflect.apply(fn, raw, args)); return a ? deferOrRun(a.h, run) : run(); };
    if (!postgres && prop === 'transaction') return function heldTransaction(...args: unknown[]) { const a = ahead(); const run = () => Reflect.apply(fn, raw, subArgs(args)); return !a ? run() : a.own ? nestedBegin(a.h, run) : deferOrRun(a.h, run, true); };
    if (!postgres && PGLITE_STATEMENTS.has(prop)) return function heldStatement(...args: unknown[]) { const a = ahead(); const run = () => Reflect.apply(fn, raw, args); return a ? deferOrRun(a.h, run) : run(); };
    // Any other member keeps its own properties (postgres.js `sql.typed.bigint`); an unsent query it returns (`unsafe`, `file`) is held when sent.
    return new Proxy(fn, { apply: (target, _this, args) => { const out = Reflect.apply(target, raw, args); return postgres ? holdQuery(out, holdOf, overtake) : out; } });
  };
  const view = new Proxy(handle, {
    apply(fn, _this, args) { return holdQuery(Reflect.apply(fn as Function, raw, args), holdOf, overtake); }, // a tagged template: sql`...`
    get(target, prop) {
      if (prop === PHYSICAL_POOL) return (raw as { [PHYSICAL_POOL]?: object })[PHYSICAL_POOL] ?? handle; // the pool budget follows the physical pool (pool-budget.ts)
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const hit = members.get(prop);
      if (hit && hit.original === value) return hit.wrapped;
      const wrapped = wrap(prop, value);
      members.set(prop, { original: value, wrapped });
      return wrapped;
    },
  });
  byHold.set(holdOf, view);
  return view;
}

/** The hold of a sampled write outside a transaction, for the primary engine it runs on: set while its member runs (write-capture.ts). */
export const rootHold = new AsyncLocalStorage<{ engine: object; hold: StatementHold }>();

/** Members of a root engine that reach the database without its driver handle: deferred whole while a root hold applies. */
// `initSchema` and `holdSchemaMigrationLock` use the DDL pool when the engine has two pools (PGLite's `initSchema` uses its handle directly).
const ROOT_DEFERRED: ReadonlySet<PropertyKey> = new Set(['transactionDirect', 'executeRawDirect', 'withReservedConnection', 'initSchema', 'holdSchemaMigrationLock']);

/**
 * A facade of `raw` whose driver handle (`sql`, `db`) is held by `holdOf` (a transaction's hold, or for a root engine the hold of the sampled write whose call
 * this is). Every other read and write goes to `raw`; an engine built on the facade (`Object.create`, a transaction's engine) keeps its own properties.
 */
export function holdFacade<E extends object>(raw: E, holdOf: () => StatementHold | undefined, root: boolean): E {
  const deferred = new Map<PropertyKey, { original: unknown; wrapped: Function }>();
  /** A root facade: a statement another caller sends overtakes a closed root hold of `raw` and waits only for what that hold queued. */
  const overtake = root ? () => overtakeRoot(raw) : undefined;
  const ahead = (): StatementHold | undefined => holdOf() ?? overtake?.();
  const works = new WeakMap<object, object>();
  let facade!: E;
  facade = new Proxy(Object.create(raw) as E, {
    get(_target, prop, receiver) {
      if (receiver !== facade) return Reflect.get(raw, prop, receiver);
      if (prop === 'sql' || prop === 'db') {
        const handle = Reflect.get(raw, prop, raw);
        if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) return handle;
        return heldDriver(handle as object, holdOf, overtake);
      }
      const value = Reflect.get(raw, prop, facade);
      if (!root) return value;
      if (prop === '_dbWork' && value && typeof value === 'object') {
        const work = value as { admit?: Function };
        if (typeof work.admit !== 'function') return value;
        let view = works.get(work);
        if (!view) { view = new Proxy(work, { get: (t, p) => (p === 'admit' ? (...args: unknown[]) => { const h = ahead(); const run = () => Reflect.apply(work.admit!, t, args); return h ? deferOrRun(h, run) : run(); } : Reflect.get(t, p, t)) }); works.set(work, view); }
        return view;
      }
      if (typeof value === 'function' && ROOT_DEFERRED.has(prop)) {
        const hit = deferred.get(prop);
        if (hit && hit.original === value) return hit.wrapped;
        const fn = value as Function;
        const wrapped = function heldRoot(this: unknown, ...args: unknown[]) { const h = ahead(); return h ? deferOrRun(h, () => Reflect.apply(fn, this, args)) : Reflect.apply(fn, this, args); };
        deferred.set(prop, { original: value, wrapped });
        return wrapped;
      }
      return value;
    },
    set: (_target, prop, value, receiver) => Reflect.set(raw, prop, value, receiver === facade ? raw : receiver),
    has: (_target, prop) => Reflect.has(raw, prop),
    deleteProperty: (_target, prop) => Reflect.deleteProperty(raw, prop),
    defineProperty: (target, prop, desc) => {
      if (!Reflect.defineProperty(raw, prop, desc)) return false;
      if (desc.configurable === false) Reflect.defineProperty(target, prop, desc); // a proxy may report a non-configurable property only when its target has it
      return true;
    },
    // The engine's own properties, reported configurable: a proxy may report a non-configurable property only when its target has it.
    getOwnPropertyDescriptor: (target, prop) => { const own = Reflect.getOwnPropertyDescriptor(target, prop); if (own) return own; const d = Reflect.getOwnPropertyDescriptor(raw, prop); return d && { ...d, configurable: true }; },
    ownKeys: (target) => [...new Set([...Reflect.ownKeys(raw), ...Reflect.ownKeys(target)])],
  });
  return facade;
}

/**
 * The hold `rootHold` names for `raw`, when the current call is a sampled write on it and that hold has not opened. A statement its call sends after the hold
 * opened (an async continuation still carrying it) is sent as any other caller's: it overtakes a newer closed hold instead of going out ahead of it.
 */
export const rootHoldOf = (raw: object) => (): StatementHold | undefined => { const store = rootHold.getStore(); return store && store.engine === raw && !openedRoots.has(store.hold) ? store.hold : undefined; };

// Only the classes the codec encodes exactly (codec.ts `TYPED_ARRAYS`, `$date`): it drops a Buffer, a Uint8ClampedArray or a BigInt64/BigUint64 array and
// reads an ArrayBuffer as an empty object, so a write given one would read as a difference; such an argument is refused (`unreadable_args`).
const EXACT_LEAVES: ReadonlySet<object> = new Set([Date.prototype,
  ...[Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array].map((t) => t.prototype)]);
const OWN_VIEW_KEYS: readonly PropertyKey[] = ['constructor', 'length', Symbol.iterator];

/**
 * True when the shadow can read every argument as plain data without running caller code: primitives (no function or symbol), arrays and plain objects whose
 * own properties are all values under string keys, Maps and Sets of the built-in classes, Dates, the typed arrays the codec encodes exactly, and abort
 * signals (which the codec drops). A getter, a Proxy, a class instance (a query builder) or a callable value is false: that sample is not compared, and the
 * shadow never reads it.
 */
export function plainArgs(args: readonly unknown[]): boolean {
  const seen = new Set<object>();
  const plain = (v: unknown): boolean => {
    if (v === null || v === undefined) return true;
    const t = typeof v;
    if (t === 'function' || t === 'symbol') return false;
    if (t !== 'object') return true;
    const o = v as object;
    if (types.isProxy(o)) return false;
    if (seen.has(o)) return true;
    seen.add(o);
    const proto = Object.getPrototypeOf(o);
    // A view is encoded from its class name, length and elements (codec.ts): an own property the codec would read instead (one it could run) refuses it.
    if (ArrayBuffer.isView(o) && EXACT_LEAVES.has(proto)) return !OWN_VIEW_KEYS.some((k) => Object.hasOwn(o, k));
    if (EXACT_LEAVES.has(proto) || proto === Map.prototype || proto === Set.prototype) {
      if (Reflect.ownKeys(o).length > 0) return false; // a Date, buffer, Map or Set with a property of its own: the codec could run it
      if (proto === Map.prototype) { for (const [k, x] of o as Map<unknown, unknown>) if (!plain(k) || !plain(x)) return false; }
      if (proto === Set.prototype) { for (const x of o as Set<unknown>) if (!plain(x)) return false; }
      return true;
    }
    if (typeof AbortSignal !== 'undefined' && proto === AbortSignal.prototype) return true; // dropped by the codec, never read
    if (Array.isArray(o) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    for (const key of Reflect.ownKeys(o)) {
      if (typeof key === 'symbol') return false;
      const d = Object.getOwnPropertyDescriptor(o, key);
      if (!d || !('value' in d)) return false;
      if (!plain(d.value)) return false;
    }
    return true;
  };
  try { return args.every(plain); } catch { return false; }
}
