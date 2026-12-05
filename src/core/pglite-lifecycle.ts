import { ENGINE_ROOT } from './engine-root.ts';

const PRE_OPEN_LOCKS_SYM: unique symbol = Symbol.for('gbrain.pglite-pre-open-locks');
const openedDatastores = new WeakMap<object, string | undefined>();
const reopenListeners = new WeakMap<object, Set<(sameDatastore: boolean) => void>>();

/** Resident owners resume only after a successful open, never when close merely times out. */
export function registerPgliteReopen(engine: object, listener: (sameDatastore: boolean) => void): () => void {
  let listeners = reopenListeners.get(engine);
  if (!listeners) { listeners = new Set(); reopenListeners.set(engine, listeners); }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The datastore path `engine` last opened (undefined: never opened, in-memory, or not a PGLite engine). */
export function openedPgliteDatastore(engine: object): string | undefined {
  return openedDatastores.get(engine);
}

export function notifyPgliteOpened(engine: object, databasePath: string | undefined): void {
  const sameDatastore = !!databasePath && openedDatastores.get(engine) === databasePath;
  openedDatastores.set(engine, databasePath);
  // A listener may unregister itself and register its replacement while resuming.
  for (const listener of [...reopenListeners.get(engine) ?? []]) listener(sameDatastore);
}

/** Track datastore work so close never overlaps an admitted statement/transaction. */
export function trackPgliteDatabase<T extends object>(database: T): {
  database: T;
  stopAndDrain(): Promise<void>;
  checkpoint(): Promise<void>;
  admit<R>(run: (database: T) => Promise<R>): Promise<R>;
} {
  const pending = new Set<Promise<unknown>>();
  const tracked = new Set(['query', 'exec', 'transaction', 'runExclusive']);
  const originals = new WeakMap<Function, Function>();
  let accepting = true;
  const proxy = new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!tracked.has(String(property))) return value.bind(target);
      const invoke = (...args: unknown[]) => {
        if (!accepting) return Promise.reject(new Error('PGLite not connected: datastore is closing'));
        let result: Promise<unknown>;
        try { result = Promise.resolve(Reflect.apply(value, target, args)); }
        catch (error) { return Promise.reject(error); }
        pending.add(result);
        void result.then(() => pending.delete(result), () => pending.delete(result));
        return result;
      };
      originals.set(invoke, value);
      return invoke;
    },
    set(target, property, value) {
      // Restoring an instrumented method must restore the raw receiver,
      // otherwise the driver's own shutdown query would re-enter admission.
      return Reflect.set(target, property, typeof value === 'function' ? originals.get(value) ?? value : value, target);
    },
  });
  return {
    database: proxy,
    async stopAndDrain() {
      accepting = false;
      await Promise.allSettled([...pending]);
    },
    /** Admit a multi-step operation once; it runs on the raw database and shutdown drains it. */
    admit<R>(run: (raw: T) => Promise<R>): Promise<R> {
      if (!accepting) return Promise.reject(new Error('PGLite not connected: datastore is closing'));
      const result = Promise.resolve().then(() => run(database));
      pending.add(result);
      void result.then(() => pending.delete(result), () => pending.delete(result));
      return result;
    },
    async checkpoint() {
      const query = Reflect.get(database, 'query', database);
      if (typeof query !== 'function') throw new TypeError('PGLite query method is unavailable');
      await Reflect.apply(query, database, ['CHECKPOINT']);
    },
  };
}

export class PgliteClosingError extends Error {
  readonly code = 'pglite_closing';
  readonly retryable = true;
  constructor(message = 'PGLite datastore is still closing; its kernel lock remains held until close completes or the process exits.') {
    super(message); this.name = 'PgliteClosingError';
  }
}

interface PreOpenLockHost {
  [ENGINE_ROOT]?: PreOpenLockHost;
  [PRE_OPEN_LOCKS_SYM]?: Map<string, string | null>;
  holdsDatastoreLock?: () => boolean;
  readCycleLocks?: (filter: { by: 'all' }) => Promise<Array<{ id: string; acquisition_token: string | null }>>;
}

const reconnectStates = new WeakMap<object, { disconnectSeq: number; reconnectWork: Promise<void> | null }>();
export function pgliteReconnectState(engine: object): { disconnectSeq: number; reconnectWork: Promise<void> | null } {
  let state = reconnectStates.get(engine);
  if (!state) { state = { disconnectSeq: 0, reconnectWork: null }; reconnectStates.set(engine, state); }
  return state;
}

const activeProcessLockTokens = new Set<string>();
export function trackActiveDbLockToken(token: string): void { activeProcessLockTokens.add(token); }
export function untrackActiveDbLockToken(token: string): void { activeProcessLockTokens.delete(token); }
export function isActiveProcessDbLockToken(token: string | null | undefined): boolean {
  return typeof token === 'string' && activeProcessLockTokens.has(token);
}

/**
 * Snapshot any `gbrain_cycle_locks` rows already present when a persistent PGLite
 * datastore opens under its exclusive OS kernel lock. Because no other OS process
 * can open the datastore concurrently, pre-existing rows not held by an active lease
 * in this process belong to exited prior processes (e.g. SIGKILL / exit 137) and
 * can be reclaimed safely.
 */
export async function snapshotPglitePreOpenLocks(engine: object, databasePath: string | undefined): Promise<void> {
  const host = ((engine as PreOpenLockHost)[ENGINE_ROOT] ?? engine) as PreOpenLockHost;
  if (!databasePath || host.holdsDatastoreLock?.() !== true || typeof host.readCycleLocks !== 'function') {
    delete host[PRE_OPEN_LOCKS_SYM];
    return;
  }
  try {
    const rows = (await host.readCycleLocks({ by: 'all' })).filter(row => !isActiveProcessDbLockToken(row.acquisition_token));
    if (rows.length === 0) delete host[PRE_OPEN_LOCKS_SYM];
    else host[PRE_OPEN_LOCKS_SYM] = new Map(rows.map(row => [row.id, row.acquisition_token ?? null]));
  } catch { // silent-read-ok: a brand-new datastore before initSchema has no gbrain_cycle_locks table yet
    delete host[PRE_OPEN_LOCKS_SYM];
  }
}

export function isAbandonedPgliteLock(engine: object, lockId: string, acquisitionToken: string | null): boolean {
  if (isActiveProcessDbLockToken(acquisitionToken)) return false;
  const root = (engine as PreOpenLockHost)[ENGINE_ROOT];
  if (!root || root.holdsDatastoreLock?.() !== true) return false;
  const preOpen = root[PRE_OPEN_LOCKS_SYM];
  if (!preOpen || !preOpen.has(lockId)) return false;
  const recorded = preOpen.get(lockId);
  return recorded === null || recorded === acquisitionToken;
}

export function consumeAbandonedPgliteLock(engine: object, lockId: string): void {
  const root = (engine as PreOpenLockHost)[ENGINE_ROOT];
  const preOpen = root?.[PRE_OPEN_LOCKS_SYM];
  if (!preOpen) return;
  preOpen.delete(lockId);
  if (preOpen.size === 0) delete root![PRE_OPEN_LOCKS_SYM];
}
