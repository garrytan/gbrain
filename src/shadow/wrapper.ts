/**
 * The transaction-aware shadow wrapper over the primary engine (plan PR S1; docs/designs/RUST_ENGINE.md, "What shadow
 * mode does").
 *
 * A Proxy over the primary BrainEngine. Every member reads through to the primary, bound to it, so the primary's own
 * code runs unchanged. For an allowlisted read (reads.ts) the wrapper calls the primary, returns the primary's promise
 * outcome to the caller unchanged, and, after the primary resolves and before the caller sees the result, offers the
 * sink a capture of `{ op, args, result, primary_ms }`. A sampled read encodes its arguments (codec.ts `encodeValue`)
 * before the primary call and its result inside that capture, so neither the primary nor the caller can change what
 * the shadow compares; unsampled reads encode nothing. Nothing awaits the sink and a sink or encode error never
 * reaches the caller. Writes are not mirrored as reads.
 *
 * `transaction` and `transactionDirect` hand the callback a wrapped transaction engine whose reads are counted as
 * `skipped_in_transaction` and not mirrored: a read inside an open transaction may see uncommitted state the shadow
 * cannot have. Reads with a function argument are counted `shed_unmirrorable` (a callback cannot cross the pipe).
 *
 * With the `follow` option the wrapper also watches writes (follow.ts): every committed write is published as an
 * invalidation batch after the outermost commit. Without it, writes pass through bound and untouched.
 */
import type { BrainEngine } from '../core/engine.ts';
import { registerEngineView } from '../core/persistence/switches.ts';
import { query as renderPgliteTemplate } from '@electric-sql/pglite/template';
import { callerAccessRecord, scopedSchemaVersion } from '../core/search/private-visibility.ts';
import { CAPTURE_BUDGET_BYTES, CaptureTooLargeError, encodeArgs, encodeValue } from './codec.ts';
import { followRaw, followReservedTransaction, followScope, followWrite, type FollowContext, type FollowOptions, type Frame } from './follow.ts';
import type { CapturedRead, MirrorCounters, UsageField } from './mirror.ts';
import { isShadowReadMember, SHADOW_TRANSACTION_MEMBERS } from './reads.ts';
import { sqlWrites } from './sql-writes.ts';
import { registerShadowSibling } from './state.ts';
import { transactionWritesSampledForTests, type TxScope, type WriteSampler } from './write-capture.ts';
import { holdFacade, holdIdle, rootHoldOf, whenIdle } from './statement-hold.ts';
import { types } from 'node:util';
import { IGNORED_WRITE_MEMBERS, memberKind } from './write-map.ts';
import { QUALIFYING_WRITE_OPS } from './write-bar.ts';

export interface ShadowSink {
  readonly counters: MirrorCounters;
  /** Takes a capture function; the sink calls it synchronously when it accepts the read (mirror.ts). */
  offer(capture: () => CapturedRead, op?: string): void;
  /** Notes one call of an operation class on the per-operation meter (mirror.ts `UsageMeter`); a sink without one skips it. */
  use?(op: string, field: UsageField): void;
  /** The generation and freshness token known BEFORE a read starts (mirror.ts `MirrorQueue.token`); a sink without one leaves the sample unproven. */
  token?(): { gen?: number; lsn?: string; behind?: boolean };
  /** False once mirroring stopped in this process (state off, restart budget spent, privacy pause). */
  active(): boolean;
  /** Notes one call of a qualifying write member (write-bar.ts): criterion 5's bar counts every call, compared or not. */
  noteWrite?(op: string, inTransaction?: boolean): void;
  /** Whether `noteWrite` counts now; a sink without it counts while `active()`. A quiet sink (the warm lane's) turns its reads off but keeps counting writes. */
  writesActive?(): boolean;
}

export interface ShadowWrapperOptions {
  /** Share of eligible reads mirrored, 0..1. */
  sampleRate: number;
  /** Seam for tests; default Math.random. */
  random?: () => number;
  /** Seam for tests; default performance.now. */
  now?: () => number;
  /**
   * Shadow follow (follow.ts): when set, committed primary writes are published to this sink as invalidation batches.
   * Active only while the shadow sink is active; when off, writes cost nothing extra.
   */
  follow?: FollowOptions;
  /**
   * Swap eligibility (writer-observations.ts): called after each committed write, outside any transaction or when the
   * outermost transaction that wrote resolves. Independent of `follow` and of the sink's health.
   */
  onCommittedWrite?: () => void;
  /** Write comparisons (write-capture.ts): sampled writes are copied, counted and replayed on a scratch store. Left out when the brain was never seeded. */
  writes?: WriteSampler;
}

/** Whether the outermost transaction saw a write, and (with write comparisons on) the sampler's scope of it; shared by the transaction engine proxies it hands out. `nested`: inside a savepoint. */
interface TxWrites { wrote: boolean; scope?: TxScope; nested: boolean; /** Ids of the nested transactions (savepoints) this proxy runs in, outermost first: the writes it notes are dropped if one of them rolls back. */ path: number[] }

const TX_MEMBERS: ReadonlySet<PropertyKey> = new Set(SHADOW_TRANSACTION_MEMBERS);
/** How long a transaction's end waits for calls its callback started and did not await (`drained`). */
const DRAIN_MS = 2_000;
/** The members that return a value, not a promise: `registerBeforeDisconnect` is the only one BrainEngine declares (read off its type), `holdsDatastoreLock` the only one an engine class adds that callers reach. */
const SYNC_MEMBERS: ReadonlySet<PropertyKey> = new Set(['registerBeforeDisconnect', 'holdsDatastoreLock']);

/** True when an argument is a function or an object with a function-valued property (a callback). Reads own data properties only: a getter is never run, and a Proxy counts as a callback (its traps are caller code). */
function hasFunctionArg(args: unknown[]): boolean {
  try {
    for (const arg of args) {
      if (typeof arg === 'function') return true;
      if (arg && typeof arg === 'object' && !Array.isArray(arg) && !ArrayBuffer.isView(arg)) {
        if (types.isProxy(arg)) return true;
        for (const key of Object.keys(arg)) {
          if (key === 'signal') continue;
          const d = Object.getOwnPropertyDescriptor(arg, key);
          if (d && 'value' in d && typeof d.value === 'function') return true;
        }
      }
    }
  } catch { return true; }
  return false;
}

function isThenable(value: unknown): value is Promise<unknown> {
  return !!value && typeof (value as { then?: unknown }).then === 'function';
}

/** How long a worker engine's disconnect waits for its sampled writes' read-backs (the primary's own disconnect waits as long; attach.ts). */
export const SIBLING_SETTLE_MS = 2_000;

/**
 * Wraps `engine` for shadow mode. The result is registered as a view of `engine` (persistence/switches.ts), and as a primary whose worker
 * engines (a bulk import's, state.ts `wrapShadowSibling`) are wrapped the same way: the same sink, follower and writer observer, and a fork
 * of the write sampler whose read-backs settle before that worker disconnects (a read-back on a closed pool would only fail).
 */
export function wrapShadowEngine<E extends BrainEngine>(engine: E, sink: ShadowSink, opts: ShadowWrapperOptions): E {
  const proxy = buildProxy(engine, sink, opts, false, null, null);
  registerShadowSibling(proxy, <W extends object>(worker: W): W => {
    if (!sameDatabase(engine, worker)) return worker; // a worker of another database (a config that changed while this brain was open) never reaches this brain's shadow
    const writes = opts.writes?.fork();
    if (writes) (worker as unknown as BrainEngine).registerBeforeDisconnect(async () => { try { await writes.settle(SIBLING_SETTLE_MS); } catch { /* the shadow never fails a disconnect */ } });
    return wrapShadowEngine(worker as unknown as BrainEngine, sink, { ...opts, writes }) as unknown as W;
  });
  return proxy;
}

/** True when both engines say they are connected to the same database URL; an engine that names none (PGLite opens no worker) is never the same. */
function sameDatabase(primary: object, worker: object): boolean {
  const url = (e: object): unknown => { try { return (e as { connectedDatabaseUrl?: unknown }).connectedDatabaseUrl; } catch { return undefined; } };
  const a = url(primary);
  return typeof a === 'string' && a.length > 0 && a === url(worker);
}

/** Whether a member call may write: a mapped or unmapped member, schema work, a reserved connection, raw SQL with a write statement, or an ignored member that writes the database (locks, logs, caches). A false yes only notes a process that writes anyway. */
function mayWrite(name: string, args: unknown[]): boolean {
  const kind = memberKind(name);
  if (kind === 'ignored') return IGNORED_WRITE_MEMBERS.has(name);
  if (kind === 'read_name') return false;
  if (kind === 'raw') {
    try { return typeof args[0] !== 'string' || sqlWrites(args[0]).length > 0; } catch { return true; }
  }
  return true;
}

/** The driver handles an engine exposes: `get sql()` (Postgres) and `get db()` (PGLite). */
const DRIVER_HANDLES: ReadonlySet<PropertyKey> = new Set(['sql', 'db']);
/** Driver handle members that send a statement from its text: postgres.js `unsafe`, PGLite `query` and `exec` (and PGLite's `sql` template, wrapped beside them). */
const DRIVER_STATEMENT_MEMBERS: ReadonlySet<PropertyKey> = new Set(['unsafe', 'query', 'exec']);

/** A postgres.js query not sent yet: it sends itself through its `handle` when first awaited or started (`execute`, `forEach`, a cursor). */
function isUnsentQuery(value: unknown): boolean {
  return value instanceof Promise && (value as { executed?: unknown }).executed === false && typeof (value as { handle?: unknown }).handle === 'function';
}

/** A real method, not an accessor: `get sql()` hands out the driver client, a function with its own properties that a bound copy would lose. */
function isMethod(target: object, prop: PropertyKey): boolean {
  for (let o: object | null = target; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, prop);
    if (d) return !d.get && !d.set;
  }
  return true;
}

/** What a described statement (`.describe()`, which plans it and runs nothing) passes the hold point as: a read. */
const DESCRIBED_SQL = 'SELECT 1';

/** A promise that settles the first time the connection settles `query`: its own resolve or reject, or the pair a cursor read with `for await` assigns before each batch. */
function settledOf(query: Record<string, any>): Promise<unknown> {
  const done = new Promise<unknown>((ok, fail) => {
    for (const [name, end] of [['resolve', ok], ['reject', fail]] as const) {
      const wrap = (fn: unknown): unknown => (typeof fn === 'function' ? (x: unknown) => { end(x); return (fn as (x: unknown) => unknown)(x); } : fn);
      let current = wrap(query[name]);
      Object.defineProperty(query, name, { configurable: true, enumerable: true, get: () => current, set: (fn: unknown) => { current = wrap(fn); } });
    }
  });
  done.catch(() => undefined); // the caller sees the outcome on the query itself
  return done;
}

/** Leads a statement that holds a structural value this file cannot render, so the follower reads it as unparsable (an invalidation), never as a read. */
const UNREADABLE_DRIVER_SQL = 'UNREADABLE_DRIVER_FRAGMENT';

/**
 * The text postgres.js sends for a tagged template, as the follower and sampler must see it: an identifier (`sql('pages')`) is its quoted name, a
 * query fragment is its own text in place, a column builder (`sql({...})`) is what it builds, and only a plain value becomes `$n`. Mirrors
 * postgres.js `stringify` (vendor/postgres/src/types.js); a value it cannot render puts UNREADABLE_DRIVER_SQL first.
 */
function taggedText(strings: readonly string[], args: readonly unknown[], options: unknown): { text: string; params: unknown[] } {
  const state = { params: [] as unknown[], unreadable: false };
  const text = renderTagged(strings, args, state, options);
  return { text: state.unreadable ? `${UNREADABLE_DRIVER_SQL} ${text}` : text, params: state.params };
}
type RenderState = { params: unknown[]; unreadable: boolean };
/** What `dataOf` returns for a property only an accessor (a getter the caller wrote) or a Proxy could give: the shadow never runs either. */
const ACCESSOR = Symbol('accessor');
/** A data property of `o`, own or inherited, read from its descriptor: a getter or a Proxy trap never runs (ACCESSOR instead); absent is undefined. */
function dataOf(o: object, key: PropertyKey): unknown {
  for (let p: object | null = o; p; p = Object.getPrototypeOf(p)) {
    if (types.isProxy(p)) return ACCESSOR;
    const d = Object.getOwnPropertyDescriptor(p, key);
    if (d) return 'value' in d ? d.value : ACCESSOR;
  }
  return undefined;
}
const isObjectLike = (v: unknown): v is object => v !== null && (typeof v === 'object' || typeof v === 'function');
/** A postgres.js query used as a fragment: its `strings` and `args` read as data, never through a getter. */
function fragmentOf(v: unknown): { strings: string[]; args: unknown[] } | undefined {
  if (!isObjectLike(v) || types.isProxy(v) || !types.isPromise(v)) return undefined;
  const strings = dataOf(v, 'strings'); const args = dataOf(v, 'args');
  return Array.isArray(strings) && Array.isArray(args) ? { strings, args } : undefined;
}
function renderTagged(strings: readonly string[], args: readonly unknown[], state: RenderState, options: unknown): string {
  let text = strings[0] ?? '';
  for (let i = 1; i < strings.length; i++) text += renderValue(text, args[i - 1], state, options) + strings[i];
  return text;
}
/**
 * One value of a tagged template, read as postgres.js reads it but without running caller code: every property comes from its descriptor (`dataOf`), and a
 * value the shadow could read only through a getter or a Proxy makes the statement unreadable (UNREADABLE_DRIVER_SQL) while the driver still gets the value itself.
 */
function renderValue(before: string, value: unknown, state: RenderState, options: unknown): string {
  if (isObjectLike(value) && types.isProxy(value)) { state.unreadable = true; return ''; }
  const fragment = fragmentOf(value);
  if (fragment) return renderTagged(fragment.strings, fragment.args, state, options);
  if (Array.isArray(value) && fragmentOf(dataOf(value, 0))) {
    let text = '';
    for (let i = 0; i < value.length; i++) { const q = fragmentOf(dataOf(value, i)); if (q) text += ' ' + renderTagged(q.strings, q.args, state, options); else state.unreadable = true; }
    return text;
  }
  if (isObjectLike(value) && typeof value === 'object') {
    const ctor = dataOf(value, 'constructor');
    const kind = isObjectLike(ctor) && !types.isProxy(ctor) ? dataOf(ctor, 'name') : undefined;
    const inner = dataOf(value, 'value');
    if (kind === 'Identifier' && typeof inner === 'string') return inner;
    if (kind === 'Parameter' && inner !== ACCESSOR) { state.params.push(inner); return `$${state.params.length}`; }
    // A column builder (`sql({...})`, `sql(rows)`) is never built here: building runs it, and postgres.js builds it again when it sends the statement. The follower
    // and the sampler read the statement as unparsable (an invalidation, a write), never as a read. So is any value whose `build` only a getter could say.
    const build = dataOf(value, 'build');
    if (kind === 'Builder' || kind === ACCESSOR || ctor === ACCESSOR || inner === ACCESSOR || build === ACCESSOR || typeof build === 'function') {
      state.unreadable = true;
      return '';
    }
  }
  state.params.push(value);
  return `$${state.params.length}`;
}

/**
 * The driver handle a transaction engine exposes (`sql` on Postgres, `db` on PGLite), seen through the same wrapping as `executeRaw`, so a statement sent on it is
 * followed, sampled and ordered like one sent through the engine. A postgres.js query (a tagged template or `unsafe`) is sent when it is first awaited or started, so
 * it is wrapped then (`lazy`): one built as a fragment of another query is never sent on its own, and its text is what postgres.js sends (taggedText). Every other member is
 * the driver's own, called on the driver and keeping its own properties.
 */
function viewOfDriver(handle: object, asRaw: (text: string, params: unknown[], send: (params: unknown) => unknown) => unknown): object {
  const raw = handle as Record<PropertyKey, any> & ((...args: unknown[]) => unknown);
  /**
   * Routes a postgres.js query through the wrapping when it is sent. Every way to send one (`await`, `.then`, `.catch`, `.finally`, `.execute()`,
   * `.forEach()`, a cursor) calls its `handle`, so the wrapping takes `handle` and the query stays the driver's own promise: a cancelled or failed
   * query rejects to its own caller, a cursor ends as it does without the shadow, and the statement is handed to the driver one microtask after it is
   * sent, as postgres.js does. A described statement (`.describe()`) runs nothing, so it passes the hold point as a read. A value that is not one
   * unsent query (a helper, a fragment builder) is returned as it is.
   */
  const lazy = (out: unknown, text: string, params: unknown[]): unknown => {
    if (!isUnsentQuery(out)) return out;
    const query = out as Promise<unknown> & Record<string, any>;
    query.handle = function shadowHandle(): Promise<void> {
      if (query.executed) return Promise.resolve();
      query.executed = true;
      const done = settledOf(query);
      let sent = false;
      const send = (): Promise<unknown> => {
        if (!sent) { sent = true; void Promise.resolve().then(() => query.handler(query)); }
        return done;
      };
      try {
        const routed = query.onlyDescribe ? asRaw(DESCRIBED_SQL, [], send) : asRaw(text, params, send);
        // The wrapping's own outcome is the query's, which its caller holds; a wrapping that failed before the statement went out still sends it.
        if (isThenable(routed)) routed.then(undefined, () => { send(); }); else send();
      } catch { send(); }
      return Promise.resolve();
    };
    return query;
  };
  const members = new Map<PropertyKey, { original: unknown; wrapped: unknown }>();
  const statement = (prop: PropertyKey, fn: Function): Function => {
    if (prop === 'sql') return function driverTemplate(strings: TemplateStringsArray, ...values: unknown[]) { // PGLite's tagged template
      let rendered: { query: string; params: unknown[] };
      try { rendered = renderPgliteTemplate(strings, ...values); } catch { rendered = { query: UNREADABLE_DRIVER_SQL, params: [] }; }
      return asRaw(rendered.query, rendered.params, () => fn.call(raw, strings, ...values));
    };
    if (prop === 'unsafe') return function driverUnsafe(text: unknown, params?: unknown, ...rest: unknown[]) { const out = fn.call(raw, text, params, ...rest); return typeof text === 'string' ? lazy(out, text, Array.isArray(params) ? params : []) : out; };
    // PGLite sends at the call: the statement goes through the wrapping before it is made, with the caller's own values array. A statement a sampled write holds
    // (statement-hold.ts) is serialized when it is sent: a caller that changes the array while it waits changes what is sent (the named residual).
    return function driverStatement(text: unknown, ...rest: unknown[]) {
      if (typeof text !== 'string') return fn.call(raw, text, ...rest);
      const given = Array.isArray(rest[0]) ? rest[0] : undefined;
      return asRaw(text, given ?? [], (params) => fn.call(raw, text, ...(given && Array.isArray(params) ? [params, ...rest.slice(1)] : rest)));
    };
  };
  const view = new Proxy(raw, {
    apply(fn, _this, args) { // a postgres.js tagged template: sql`UPDATE ... ${value}`
      const out = Reflect.apply(fn, raw, args);
      const strings = args[0] as { raw?: unknown } | undefined;
      if (!Array.isArray(strings) || !Array.isArray(strings.raw)) return out;
      let rendered: { text: string; params: unknown[] };
      try { rendered = taggedText(strings as string[], args.slice(1), raw.options); } catch { rendered = { text: UNREADABLE_DRIVER_SQL, params: [] }; } // the shadow never fails a statement
      return lazy(out, rendered.text, rendered.params);
    },
    get(handleTarget, prop) {
      const value = Reflect.get(handleTarget, prop, handleTarget);
      if (typeof value !== 'function') return value;
      const memo = members.get(prop);
      if (memo && memo.original === value) return memo.wrapped;
      const wrapped = DRIVER_STATEMENT_MEMBERS.has(prop) || (prop === 'sql' && typeof raw !== 'function') ? statement(prop, value)
        // Called with the driver as `this`, and keeps its own properties (postgres.js `sql.typed.bigint`, `sql.types`).
        : new Proxy(value, { apply: (fn, _this, args) => Reflect.apply(fn, raw, args) });
      members.set(prop, { original: value, wrapped });
      return wrapped;
    },
  });
  return view;
}

/** Whether the sink's write meter counts now (`ShadowSink.writesActive`, else `active`). */
const writesOn = (sink: ShadowSink): boolean => (sink.writesActive ? sink.writesActive() : sink.active());

function buildProxy<E extends BrainEngine>(engine: E, sink: ShadowSink, opts: ShadowWrapperOptions, inTransaction: boolean, frame: Frame | null, txWrites: TxWrites | null): E {
  const random = opts.random ?? Math.random;
  const now = opts.now ?? (() => performance.now());
  const sampleRate = Math.min(1, Math.max(0, opts.sampleRate));
  // Bound functions cached per member, re-bound when the primary replaces a member (the factory wraps disconnect).
  const cache = new Map<PropertyKey, { original: Function; wrapped: Function }>();
  /**
   * The engine every member runs on. With write sampling on, outside a transaction, a facade of `engine` whose driver handle is held (statement-hold.ts) by the
   * hold of the sampled write whose call this is. The sampler's own reads (preimage, read-back) use `engine` itself, which nothing holds. Inside a transaction,
   * and with sampling off, `engine` itself: write sampling is off inside transactions, so nothing there is held.
   */
  const self: E = opts.writes?.holds(engine as unknown as BrainEngine) && !inTransaction ? holdFacade(engine, rootHoldOf(engine), true) : engine;

  const use = (op: string, field: UsageField): void => { try { sink.use?.(op, field); } catch { /* fail open */ } };

  const wrapRead = (op: string, fn: Function): Function => function shadowRead(this: unknown, ...args: unknown[]) {
    if (!sink.active()) return fn.apply(self, args);
    use(op, 'offered');
    if (inTransaction) {
      sink.counters.skipped_in_transaction++;
      use(op, 'skipped_in_transaction');
      return fn.apply(self, args);
    }
    if (sampleRate < 1 && random() >= sampleRate) {
      sink.counters.sampled_out++;
      use(op, 'sampled_out');
      return fn.apply(self, args);
    }
    if (hasFunctionArg(args)) {
      sink.counters.shed_unmirrorable++;
      use(op, 'unmirrorable');
      return fn.apply(self, args);
    }
    let encodedArgs: unknown;
    try {
      encodedArgs = encodeArgs(args, { left: CAPTURE_BUDGET_BYTES });
    } catch (error) {
      const tooLarge = error instanceof CaptureTooLargeError;
      try { sink.counters[tooLarge ? 'shed_too_large' : 'encode_error']++; } catch { /* fail open */ }
      use(op, tooLarge ? 'shed' : 'unmirrorable');
      return fn.apply(self, args);
    }
    const access = callerAccessRecord() ?? undefined; // frozen; none outside a caller's record, and then Rust runs under none (a record changes the page policy text Rust serves)
    // With no remote policy (no record, or a local `--as` record), the engine scope's schema version picks the owner-only form the page policy renders; the child and the serving process's checks have no scope, so they get the version.
    let schemaVersion: number | undefined;
    try { schemaVersion = access?.remotePolicy ? undefined : scopedSchemaVersion(); } catch { /* fail open: the child renders the closed form and refuses or differs */ }
    let token: { gen?: number; lsn?: string; behind?: boolean } = {};
    try { token = sink.token?.() ?? {}; } catch { /* no token: the sample is never proven unchanged */ } // taken BEFORE the call: never newer than the snapshot the answer is read from
    const started = now();
    const out = fn.apply(self, args);
    if (!isThenable(out)) return out;
    return out.then((result: unknown) => {
      const primaryMs = now() - started;
      try {
        sink.offer(() => ({ op, args: encodedArgs, result: encodeValue(result, undefined, { left: CAPTURE_BUDGET_BYTES }), primary_ms: primaryMs, at: Date.now(), access, ...(schemaVersion !== undefined ? { schema_version: schemaVersion } : {}), gen: token.gen, lsn: token.lsn, ...(token.behind ? { behind: true } : {}) }), op);
      } catch { /* the shadow never fails a call */ }
      return result;
    }, (error: unknown) => {
      try { sink.counters.primary_error++; } catch { /* fail open */ }
      throw error;
    });
  };

  const follow = opts.follow;
  const followCtx = (target: unknown, at: Frame | null, inTx: boolean): FollowContext =>
    ({ follow: follow!, shadowActive: () => (follow!.active ? follow!.active() : sink.active()), engine: target, frame: at, inTransaction: inTx });

  const wrapTransaction = (fn: Function): Function => function shadowTransaction(this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== 'function') return fn.apply(self, [callback, ...rest]);
    // A nested transaction (a savepoint) keeps its own mark and hands it to the enclosing one only when it succeeds, so a write
    // that a caught inner rollback undid does not make the outer transaction look like it wrote.
    const outer = txWrites;
    // On Postgres the outermost transaction gets a capture scope (write-capture.ts captureScope): it notes the writes and keeps the samples, and adds nothing to the
    // transaction (no statement, no wait, no hold). On PGLite write sampling is off inside transactions: a pilot write made in one is counted uncomparable (`in_transaction`).
    // On PGLite a sampler scope opens only after the tests-only switch (write-capture.ts transactionWritesSampledForTests); nothing in src/ turns it on.
    const scope = outer ? outer.scope : opts.writes?.captureScope?.(engine as unknown as BrainEngine, { followed: !!follow }) ?? (transactionWritesSampledForTests() ? opts.writes?.scope(engine) : undefined);
    const writes: TxWrites = { wrote: false, scope, nested: !!outer, path: outer && scope ? [...outer.path, scope.open()] : [] };
    const quiet = !scope || scope.capture === true; // a capture scope's transaction is never drained or given a last look: the callback's own outcome ends it
    const call = (frame: Frame | null) => fn.apply(self, [
      (tx: BrainEngine) => {
        const body = (): unknown => (callback as (tx: BrainEngine) => unknown)(tx && typeof tx === 'object' ? buildProxy(tx, sink, opts, true, frame, writes) : tx);
        return quiet ? body() : beforeCommit(drained(body, writes.scope, !outer), tx, outer ? undefined : writes.scope);
      },
      ...rest,
    ]);
    const out = follow ? followScope(followCtx(self, frame, inTransaction), false, call) : call(null);
    if (!outer) return committed(afterCommit(out, () => writes.wrote), writes.scope);
    const merge = (value: unknown): unknown => { if (writes.wrote) outer.wrote = true; return value; };
    const dropped = (error: unknown): never => { try { if (scope) scope.drop(writes.path.at(-1)!); } catch { /* the shadow never fails a call */ } throw error; }; // a rolled-back savepoint's writes are not in the final state
    return isThenable(out) ? out.then(merge, dropped) : merge(out);
  };

  /** Calls onCommittedWrite once `out` resolves (a thenable) or now (a plain value), when `wrote()` says so. */
  const afterCommit = (out: unknown, wrote: () => boolean): unknown => {
    const observe = opts.onCommittedWrite;
    if (!observe) return out;
    const notify = (): void => { try { if (wrote()) observe(); } catch { /* the shadow never fails a call */ } };
    if (!isThenable(out)) { notify(); return out; }
    return out.then((value: unknown) => { notify(); return value; });
  };

  /**
   * Runs a transaction callback and holds its outcome, resolved, rejected or thrown at once, until the transaction's statement hold is idle (statement-hold.ts:
   * every held statement sent; not bounded, since every hold is bounded by the preimage timeout) and, in the outermost transaction, every call the callback
   * started and did not await has been sent: a call that takes no callback is waited for until it settles (at most DRAIN_MS). So a held statement reaches the
   * connection before the transaction's COMMIT or ROLLBACK (or its savepoint's), as it would without the shadow, never after it. A followed write sends its statement
   * in the same tick (follow.ts), so the follower never makes a call wait. Without a sampler scope there
   * is nothing to hold: the callback runs as it would without the shadow.
   */
  const drained = (callback: () => unknown, scope: TxScope | undefined, outermost: boolean): unknown => {
    if (!scope) return callback();
    // A callback that throws at once is drained too: its statements may already be held, and the ROLLBACK must not go first.
    let out: unknown;
    try { out = callback(); } catch (error) { out = Promise.reject(error); }
    // Only the outermost transaction waits for unawaited calls: a nested one's enclosing transaction may have calls that wait for it.
    const sampled = (): Array<{ done: Promise<void> }> => (outermost ? [...scope.running].filter((c) => !c.callback) : []);
    const drain = async (): Promise<void> => {
      const until = Date.now() + DRAIN_MS;
      for (;;) {
        if (!holdIdle(scope.hold)) { await whenIdle(scope.hold); continue; } // the held statements go out before the COMMIT or ROLLBACK
        const open = sampled();
        if (!open.length) return;
        if (Date.now() >= until) { try { scope.unsettled('drain_timeout'); } catch { /* the shadow never fails a call */ } return; } // the transaction ends as it would without the shadow; its unfinished samples are uncomparable
        await Promise.race([Promise.all(open.map((c) => c.done)), new Promise((r) => { setTimeout(r, Math.max(0, until - Date.now())); })]);
      }
    };
    return Promise.resolve(out).then(async (value: unknown) => { await drain(); return value; }, async (error: unknown) => { await drain(); throw error; });
  };

  /** Gives the sampler its last look inside the outermost transaction, once its callback has finished and before the commit (TxScope.beforeCommit); a callback that rejected is rolled back and gets none. Never fails the write. */
  const beforeCommit = (out: unknown, tx: BrainEngine, scope: TxScope | undefined): unknown => {
    if (!scope || !tx || typeof tx !== 'object' || !isThenable(out)) return out;
    return out.then(async (value: unknown) => { try { await scope.beforeCommit(tx); } catch { /* the shadow never fails a call */ } return value; });
  };

  /** Hands the outermost transaction's sampled writes to the sampler once it has committed; a rejection hands over nothing, so a rolled-back write is never compared. */
  const committed = (out: unknown, scope: TxScope | undefined): unknown => {
    if (!scope) return out;
    const done = (): void => { try { scope.commit(); } catch { /* the shadow never fails a call */ } };
    const undone = (error: unknown): never => { try { scope.rollback?.(); scope.release?.(); } catch { /* the shadow never fails a call */ } throw error; };
    if (!isThenable(out)) { done(); return out; }
    return out.then((value: unknown) => { done(); return value; }, undone);
  };

  /** Tells the sampler's scope each write member the transaction makes (before it runs); an ignored member (locks, logs, caches) changes nothing the comparison reads. */
  const noted = (name: string, fn: Function, scope: TxScope, path: number[]): Function => function notedWrite(this: unknown, ...args: unknown[]) {
    try { if (memberKind(name) !== 'ignored' && mayWrite(name, args)) scope.note(name, args, path); } catch { /* the shadow never fails a call */ }
    return fn.apply(this, args);
  };

  /**
   * Every member call of a transaction the sampler scopes is counted: `scope.inflight` from the call to the settling of its promise, `scope.running` once it is
   * entered. A sampled write never holds a call: it holds statements (statement-hold.ts), and every call runs when it is made. A member that returns a plain value
   * (never a statement) is passed through: counted, it would return a promise.
   */
  const counted = (name: PropertyKey, fn: Function, scope: TxScope): Function => SYNC_MEMBERS.has(name) ? fn : function countedMember(this: unknown, ...args: unknown[]) {
    const callback = hasFunctionArg(args);
    scope.inflight++; // counted from the call to the settling of its promise (beforeCommit pins nothing while one is open)
    let sent: unknown;
    try { sent = fn.apply(this, args); } catch (error) { scope.inflight--; throw error; }
    if (!isThenable(sent)) { scope.inflight--; return sent; }
    // In the sampler's set only after the member is entered: a sampled write's own check (made as it is entered) never counts itself.
    const call = { name: String(name), callback, done: Promise.resolve() }; const leave = (): void => { scope.running.delete(call); }; call.done = sent.then(leave, leave); scope.running.add(call);
    sent.then(() => { scope.inflight--; }, () => { scope.inflight--; });
    return sent;
  };

  /** A member that may write: inside a transaction it marks the transaction, outside it notes after it resolves. */
  const wrapObserved = (name: string, fn: Function): Function => function shadowObserved(this: unknown, ...args: unknown[]) {
    if (!mayWrite(name, args)) return fn.apply(this, args);
    if (txWrites) { txWrites.wrote = true; return fn.apply(this, args); }
    return afterCommit(fn.apply(this, args), () => true);
  };

  /**
   * `withReservedConnection`: the callback's connection gets a raw-SQL wrapper whose writes publish when the callback ends, and its transactions are watched for
   * renames (`followReservedTransaction`) so a page ref read beside one is not trusted.
   */
  const wrapReserved = (fn: Function): Function => function shadowReserved(this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== 'function') return fn.apply(self, [callback, ...rest]);
    return followScope(followCtx(self, frame, inTransaction), true, (scope) => fn.apply(self, [
      (conn: any) => (callback as (conn: unknown) => unknown)(
        scope && conn && typeof conn.executeRaw === 'function'
          ? new Proxy(conn, { get: (target, prop) => (prop === 'executeRaw' ? followRaw(followCtx(target, scope, false), target.executeRaw)
            : (prop === 'transaction' || prop === 'transactionDirect') && typeof target[prop] === 'function' ? followReservedTransaction(followCtx(target, scope, false), target[prop])
              : Reflect.get(target, prop, target)) })
          : conn),
      ...rest,
    ]));
  };

  /**
   * The warm single-write lane (`withReservedConnection`'s connection, whose `transaction` the persistence consumer lends to its writers): the transaction it
   * opens gets no sampler scope, exactly like `transaction` (write sampling is off inside transactions), so a pilot write in it is counted uncomparable and nothing in it is held. Reads, follow and the writer
   * observer stay as they were for it (the quiet sink passes reads through); the write meter still counts each qualifying write (`countWrite`), with or without a
   * sampler, so criterion 5's bar sees every call. The caller's options, `pipelineFirst` included, go through untouched and nothing is sent before the first statement,
   * so the preimage reads can only follow it.
   */
  const laneConnection = (conn: any): unknown => {
    if (!conn || typeof conn.transaction !== 'function') return conn;
    const quiet = { ...opts, follow: undefined, onCommittedWrite: undefined };
    // Every other member reads through to the sink itself, its own receiver kept (a class sink's `noteWrite` counts on the sink, not on a copy).
    // The proxy's target is an empty object, never the sink: a frozen sink's own methods could not be replaced by bound copies (a proxy invariant).
    const quietSink = new Proxy({} as ShadowSink, { get: (_, prop) => {
      if (prop === 'active') return () => false;
      if (prop === 'writesActive') return () => writesOn(sink);
      const value = Reflect.get(sink, prop, sink);
      return typeof value === 'function' ? value.bind(sink) : value;
    } });
    return new Proxy(conn, { get: (target, prop) => (prop !== 'transaction' ? Reflect.get(target, prop, target) : function laneTransaction(callback: unknown, ...rest: unknown[]) {
      if (typeof callback !== 'function') return target.transaction(callback, ...rest);
      // A capture scope on Postgres, as for `transaction` (nothing is added to the transaction); none on PGLite, where its pilot writes are counted uncomparable (`in_transaction`).
      const scope = opts.writes?.captureScope?.(engine as unknown as BrainEngine, { followed: false }); // none before the brain is seeded (no write sampler)
      const writes: TxWrites = { wrote: false, scope, nested: false, path: [] };
      return committed(target.transaction((tx: BrainEngine) => (callback as (tx: BrainEngine) => unknown)(tx && typeof tx === 'object' ? buildProxy(tx, quietSink, quiet, true, null, writes) : tx), ...rest), scope);
    }) });
  };

  /** A member outside the mirrored reads: ignored and read-named ones stay bound; raw SQL and writes publish invalidations. */
  const wrapFollowed = (name: string, fn: Function, target: E): Function => {
    const kind = memberKind(name);
    if (kind === 'ignored' || kind === 'read_name') return fn.bind(target);
    if (kind === 'reserved') return wrapReserved(fn);
    const ctx = followCtx(target, frame, inTransaction);
    return kind === 'raw' ? followRaw(ctx, fn) : followWrite(ctx, name, fn);
  };

  /** Counts each call of a qualifying write (outside or inside a transaction) on the write meter; never fails the call. */
  const countWrite = (name: string, fn: Function): Function => function shadowCountedWrite(this: unknown, ...args: unknown[]) {
    try { if (writesOn(sink)) sink.noteWrite?.(name, inTransaction); } catch { /* the shadow never fails a call */ }
    return fn.apply(this, args);
  };

  /** The full wrapping of one engine member: the shadow read or transaction wrapper or the follower's, then the sampler's notes and wrap, the writer observer, the sampler's call count and the write meter's count of a qualifying write. */
  const compose = (prop: PropertyKey, value: Function, target: E): Function => {
    let wrapped: Function;
    if (isShadowReadMember(prop)) wrapped = wrapRead(prop, value);
    else if (TX_MEMBERS.has(prop)) wrapped = wrapTransaction(value);
    else if (follow && typeof prop === 'string') wrapped = wrapFollowed(prop, value, target);
    else wrapped = value.bind(target);
    const scope = txWrites?.scope;
    if (scope && typeof prop === 'string' && !isShadowReadMember(prop) && !TX_MEMBERS.has(prop)) wrapped = noted(prop, wrapped, scope, txWrites!.path);
    if (opts.writes && typeof prop === 'string' && !isShadowReadMember(prop) && !TX_MEMBERS.has(prop)) wrapped = opts.writes.wrap(prop, wrapped, { engine, inTransaction, mayWrite, scope, nested: txWrites?.nested, path: txWrites?.path });
    if (opts.onCommittedWrite && typeof prop === 'string' && !isShadowReadMember(prop) && !TX_MEMBERS.has(prop)) wrapped = wrapObserved(prop, wrapped);
    if (scope && !scope.capture) wrapped = counted(prop, wrapped, scope);
    if (prop === 'withReservedConnection' && (opts.writes || sink.noteWrite) && !inTransaction) { const reserved = wrapped; wrapped = function laneReserved(this: unknown, callback: unknown, ...rest: unknown[]) { return reserved.call(this, typeof callback === 'function' ? (conn: unknown) => (callback as (conn: unknown) => unknown)(laneConnection(conn)) : callback, ...rest); }; }
    if (sink.noteWrite && typeof prop === 'string' && QUALIFYING_WRITE_OPS.has(prop)) wrapped = countWrite(prop, wrapped);
    return wrapped;
  };

  /**
   * Sends one driver statement (`send`) as if it were `executeRaw(text, params)`: the follower publishes its raw-SQL items, the sampler notes it, the writer observer
   * marks the transaction, and the sampler counts it. `send` gets the caller's own values.
   */
  const asRaw = (target: E, text: string, params: unknown[], send: (params: unknown) => unknown): unknown =>
    compose('executeRaw', function driverStatement(_text: unknown, passed: unknown) { return send(passed); }, target).call(target, text, params);

  const driverViews = new WeakMap<object, object>();
  const driverView = (handle: object, target: E): object => {
    let view = driverViews.get(handle);
    if (!view) { view = viewOfDriver(handle, (text, params, send) => asRaw(target, text, params, send)); driverViews.set(handle, view); }
    return view;
  };

  const proxy = new Proxy(engine, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (inTransaction && txWrites && DRIVER_HANDLES.has(prop) && value && (typeof value === 'object' || typeof value === 'function') && !isMethod(target, prop)) return driverView(self === target ? value : Reflect.get(self, prop) as object, self);
      // Outside a transaction with write sampling on, the driver handle is the facade's held view: a statement sent on it overtakes a closed root hold (statement-hold.ts).
      if (!inTransaction && self !== target && DRIVER_HANDLES.has(prop) && value && (typeof value === 'object' || typeof value === 'function') && !isMethod(target, prop)) return Reflect.get(self, prop);
      if (typeof value !== 'function' || !isMethod(target, prop)) return value;
      const hit = cache.get(prop);
      if (hit && hit.original === value) return hit.wrapped;
      const wrapped = compose(prop, value, self);
      cache.set(prop, { original: value, wrapped });
      return wrapped;
    },
  });
  return registerEngineView(proxy, engine);
}
