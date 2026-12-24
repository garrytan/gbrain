import { ENGINE_ROOT } from './engine-root.ts';

const PRE_OPEN_LOCKS_SYM: unique symbol = Symbol.for('gbrain.pglite-pre-open-locks');
const ACTIVE_LOCKS_SYM: unique symbol = Symbol.for('gbrain.pglite-active-lock-tokens');
const RECONNECT_STATE_SYM: unique symbol = Symbol.for('gbrain.pglite-reconnect-state');
const MARK_CLOSING_SYM: unique symbol = Symbol.for('gbrain.pglite-mark-closing');
const CLOSING_WAIT_CAP_SYM: unique symbol = Symbol.for('gbrain.pglite-closing-wait-cap-ms');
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

/** Attach a best-effort closing-hint writer to a lock handle or PGLite engine. */
export function registerPgliteClosingMarker(target: object, mark: () => void): void {
  (target as Record<symbol, unknown>)[MARK_CLOSING_SYM] = mark;
}

/** Notify waiting contenders that this process's PGLite owner is actively tearing down. */
export function markPgliteClosing(target: object | null | undefined): void {
  if (!target || typeof target !== 'object') return;
  const host = (target as { [ENGINE_ROOT]?: object })[ENGINE_ROOT] ?? target;
  const mark = (host as Record<symbol, unknown>)[MARK_CLOSING_SYM];
  if (typeof mark === 'function') {
    try { (mark as () => void)(); }
    catch { // silent-read-ok: diagnostic closing hint; OS kernel lock remains authoritative
    }
  }
}

/** Attach an explicit cap (ms) on closing-serve lock waits to an engine or lock-options object. */
export function withPgliteClosingWaitCap<T extends object>(target: T, capMs: number | undefined): T {
  const host = (target as { [ENGINE_ROOT]?: object })[ENGINE_ROOT] ?? target;
  if (capMs === undefined) delete (host as Record<symbol, unknown>)[CLOSING_WAIT_CAP_SYM];
  else (host as Record<symbol, unknown>)[CLOSING_WAIT_CAP_SYM] = capMs;
  return target;
}

/** Read an explicit closing-serve lock-wait cap (ms) attached via withPgliteClosingWaitCap. */
export function getPgliteClosingWaitCapMs(target: unknown): number | undefined {
  if (!target || typeof target !== 'object') return undefined;
  const host = (target as { [ENGINE_ROOT]?: object })[ENGINE_ROOT] ?? target;
  const val = (host as Record<symbol, unknown>)[CLOSING_WAIT_CAP_SYM];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined;
}

export function notifyPgliteOpened(engine: object, databasePath: string | undefined): void {
  const sameDatastore = !!databasePath && openedDatastores.get(engine) === databasePath;
  openedDatastores.set(engine, databasePath);
  // A listener may unregister itself and register its replacement while resuming.
  for (const listener of [...reopenListeners.get(engine) ?? []]) listener(sameDatastore);
}

/**
 * Track datastore work so close never overlaps an admitted statement/transaction.
 * With `folder`, no call runs on, or reports success from, a brain folder that is no longer the one that was opened.
 */
export function trackPgliteDatabase<T extends object>(database: T, folder: { check(): void } | null = null): {
  database: T;
  stopAndDrain(): Promise<void>;
  checkpoint(): Promise<void>;
  admit<R>(run: (database: T) => Promise<R>): Promise<R>;
} {
  const pending = new Set<Promise<unknown>>();
  const tracked = new Set(['query', 'exec', 'transaction', 'runExclusive']);
  const originals = new WeakMap<Function, Function>();
  let accepting = true;
  const inFolder = !folder ? <R>(run: () => R) => run() : async <R>(run: () => R): Promise<Awaited<R>> => {
    folder.check();
    try { return await run(); } finally { folder.check(); }
  };
  const proxy = new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!tracked.has(String(property))) return value.bind(target);
      const invoke = (...args: unknown[]) => {
        if (!accepting) return Promise.reject(new Error('PGLite not connected: datastore is closing'));
        let result: Promise<unknown>;
        try { result = Promise.resolve(inFolder(() => Reflect.apply(value, target, args))); }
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
      const result = Promise.resolve().then(() => inFolder(() => run(database)));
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

/** Final for the engine that raised it (src/core/pglite-folder-guard.ts): it writes nothing more and cannot be reopened. */
export class BrainFolderReplacedError extends Error {
  readonly code = 'brain_folder_replaced';
  readonly retryable = false;
  constructor(folder: string, seen: string) {
    super(`The brain folder ${folder} was replaced while this gbrain process had it open (${seen}). This process has stopped using it and writes nothing more to it, so the brain that is there now stays as it is. Nothing asked for here was saved. Start a new session, or run the command again, to use the brain that is there now.`);
    this.name = 'BrainFolderReplacedError';
  }
}

const FOLDER_SYM: unique symbol = Symbol.for('gbrain.pglite-folder');

/** Give `engine` the check of its brain folder that `brainFolderReplaced` asks. */
export function watchBrainFolder(engine: object, folder: { check(): void }): void {
  (engine as Record<symbol, unknown>)[FOLDER_SYM] = folder;
}

/** The final error once the brain folder `engine` opened is no longer in its place; null while it is, and for a brain in Postgres or memory. */
export function brainFolderReplaced(engine: object): BrainFolderReplacedError | null {
  const host = (engine as { [ENGINE_ROOT]?: object })[ENGINE_ROOT] ?? engine;
  try { ((host as Record<symbol, unknown>)[FOLDER_SYM] as { check(): void } | undefined)?.check(); return null; }
  catch (error) { if (error instanceof BrainFolderReplacedError) return error; throw error; }
}

interface PreOpenLockHost {
  [ENGINE_ROOT]?: PreOpenLockHost;
  [PRE_OPEN_LOCKS_SYM]?: Map<string, string | null>;
  [ACTIVE_LOCKS_SYM]?: Set<string>;
  [RECONNECT_STATE_SYM]?: PgliteReconnectState;
  holdsDatastoreLock?: () => boolean;
  readCycleLocks?: (filter: { by: 'all' }) => Promise<Array<{ id: string; acquisition_token: string | null }>>;
}

export interface PgliteReconnectState {
  disconnectSeq: number;
  reconnectWork: Promise<void> | null;
  pendingRelease: Promise<void> | null;
}

export function pgliteReconnectState(engine: object): PgliteReconnectState {
  const host = engine as PreOpenLockHost;
  let state = host[RECONNECT_STATE_SYM];
  if (!state) { state = { disconnectSeq: 0, reconnectWork: null, pendingRelease: null }; host[RECONNECT_STATE_SYM] = state; }
  return state;
}

export async function runPgliteReconnectRetainingLock<TLock>(
  engine: object,
  ops: {
    closeRetainingLock: () => Promise<TLock>;
    connectWithHeldLock: (lock: TLock) => Promise<void>;
    releaseLock: (lock: TLock) => Promise<void>;
    isPoisoned: () => boolean;
    timeoutMs: number;
    onTimeout: () => void;
  },
): Promise<void> {
  const state = pgliteReconnectState(engine);
  if (state.reconnectWork) return state.reconnectWork;
  const seq = state.disconnectSeq;
  const work = (async () => {
    const closePromise = ops.closeRetainingLock();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let lock: TLock;
    try {
      lock = await Promise.race([
        closePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            ops.onTimeout();
            reject(new PgliteClosingError());
          }, ops.timeoutMs);
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        const cleanup = closePromise.then(
          async (settledLock) => { if (!ops.isPoisoned()) await ops.releaseLock(settledLock); },
          () => { /* failed close already poisoned the engine and retained ownership */ },
        ).finally(() => { if (state.pendingRelease === cleanup) state.pendingRelease = null; });
        state.pendingRelease = cleanup;
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (state.disconnectSeq !== seq || ops.isPoisoned()) {
      if (!ops.isPoisoned()) await ops.releaseLock(lock);
      return;
    }
    try {
      await ops.connectWithHeldLock(lock);
    } catch (error) {
      if (!ops.isPoisoned()) await ops.releaseLock(lock);
      throw error;
    }
  })();
  state.reconnectWork = work;
  try { await work; }
  finally { if (state.reconnectWork === work) state.reconnectWork = null; }
}

function activeTokensFor(engine: object): Set<string> | undefined {
  const host = ((engine as PreOpenLockHost)[ENGINE_ROOT] ?? engine) as PreOpenLockHost;
  return host[ACTIVE_LOCKS_SYM];
}
export function trackActiveDbLockToken(engine: object, token: string): void {
  const host = ((engine as PreOpenLockHost)[ENGINE_ROOT] ?? engine) as PreOpenLockHost;
  let tokens = host[ACTIVE_LOCKS_SYM];
  if (!tokens) { tokens = new Set(); host[ACTIVE_LOCKS_SYM] = tokens; }
  tokens.add(token);
}
export function untrackActiveDbLockToken(engine: object, token: string): void {
  const host = ((engine as PreOpenLockHost)[ENGINE_ROOT] ?? engine) as PreOpenLockHost;
  const tokens = host[ACTIVE_LOCKS_SYM];
  if (!tokens) return;
  tokens.delete(token);
  if (tokens.size === 0) delete host[ACTIVE_LOCKS_SYM];
}
export function isActiveProcessDbLockToken(engine: object, token: string | null | undefined): boolean {
  return typeof token === 'string' && activeTokensFor(engine)?.has(token) === true;
}

/**
 * Sync, filesystem, and cycle lock namespaces eligible for immediate pre-open
 * reclamation on persistent PGLite datastores. Matches `reapDeadHolderLocks`'s
 * blast-radius boundary plus `gbrain-fs:*` (taken by `performSync` around the
 * source worktree) and legacy bare `gbrain-sync`. Other lock families (such as
 * `company-brain:*` and `gbrain-embedding-migration`) keep their explicit
 * grace/TTL/manual-recovery contracts.
 */
function isPgliteReclaimableLockId(lockId: string): boolean {
  return (
    lockId === 'gbrain-sync' ||
    lockId.startsWith('gbrain-sync:') ||
    lockId.startsWith('gbrain-fs:') ||
    lockId === 'gbrain-cycle' ||
    lockId.startsWith('gbrain-cycle:')
  );
}

/**
 * Snapshot reclaimable `gbrain_cycle_locks` rows already present when a
 * persistent PGLite datastore opens under its exclusive OS kernel lock. Because
 * no other OS process can open the datastore concurrently, pre-existing sync,
 * filesystem, and cycle rows not held by an active lease on this engine belong
 * to exited prior processes (e.g. SIGKILL / exit 137) and can be reclaimed safely.
 */
export async function snapshotPglitePreOpenLocks(
  engine: object,
  databasePath: string | undefined,
  hasTable?: () => Promise<boolean>,
): Promise<void> {
  const host = ((engine as PreOpenLockHost)[ENGINE_ROOT] ?? engine) as PreOpenLockHost;
  if (!databasePath || host.holdsDatastoreLock?.() !== true || typeof host.readCycleLocks !== 'function') {
    delete host[PRE_OPEN_LOCKS_SYM];
    return;
  }
  try {
    if (hasTable && !(await hasTable())) {
      delete host[PRE_OPEN_LOCKS_SYM];
      return;
    }
    const rows = (await host.readCycleLocks({ by: 'all' }))
      .filter(row => isPgliteReclaimableLockId(row.id) && !isActiveProcessDbLockToken(host, row.acquisition_token));
    if (rows.length === 0) delete host[PRE_OPEN_LOCKS_SYM];
    else host[PRE_OPEN_LOCKS_SYM] = new Map(rows.map(row => [row.id, row.acquisition_token ?? null]));
  } catch { // silent-read-ok: a brand-new or pre-v98 datastore may lack gbrain_cycle_locks or its newer columns
    delete host[PRE_OPEN_LOCKS_SYM];
  }
}

export function isAbandonedPgliteLock(engine: object, lockId: string, acquisitionToken: string | null): boolean {
  if (!isPgliteReclaimableLockId(lockId)) return false;
  const root = (engine as PreOpenLockHost)[ENGINE_ROOT];
  if (!root || root.holdsDatastoreLock?.() !== true) return false;
  if (isActiveProcessDbLockToken(root, acquisitionToken)) return false;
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
