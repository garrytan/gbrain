/**
 * GBRA-467: the one lock every path that runs schema migrations takes: initSchema() on each process start, and
 * `gbrain apply-migrations` (and --force-schema) through runMigrations(), which re-reads the schema version once the
 * lock is held, so a runner that waited finds nothing left to do. Postgres holds it across processes and connections
 * (`BrainEngine.holdSchemaMigrationLock`, key 42 in postgres-engine/init-schema-lock.ts). An engine without that
 * method (PGLite, whose datastore lock admits a single process) is serialized in this process.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine } from './engine.ts';
import { engineKey } from './engine-key.ts';

const IN_PROCESS_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const IN_PROCESS_LOCK_HEARTBEAT_MS = 30_000;

const schemaLockScope = new AsyncLocalStorage<{ key: object; assertHeld: () => Promise<void>; released: boolean }>();
const inProcessSchemaLocks = new WeakMap<object, Promise<void>>();

function schemaQueueKey(key: object): object {
  const cm = (key as { connectionManager?: unknown }).connectionManager;
  return cm && typeof cm === 'object' ? cm : key;
}

async function awaitQueueTurn(previous: Promise<void>, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        heartbeatTimer = setInterval(() => {
          const waited = Math.round((Date.now() - started) / 1000);
          process.stderr.write(`Waiting for in-process schema migration lock (${waited}s)...\n`);
        }, IN_PROCESS_LOCK_HEARTBEAT_MS);
        heartbeatTimer.unref?.();
        timeoutTimer = setTimeout(() => {
          reject(new Error(`Timed out waiting ${Math.round(timeoutMs / 1000)}s for in-process schema migration lock`));
        }, timeoutMs);
        timeoutTimer.unref?.();
      }),
    ]);
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

/** Run `fn` holding the schema migration lock; a nested call on the same engine (or wrapper) inside `fn` reuses it. */
export async function withSchemaMigrationLock<T>(engine: BrainEngine, fn: () => Promise<T>, opts?: { queueTimeoutMs?: number }): Promise<T> {
  const key = engineKey(engine);
  const held = schemaLockScope.getStore();
  if (held?.key === key && !held.released) return fn();
  const run = async (assertHeld: () => Promise<void>): Promise<T> => {
    const scope = { key, assertHeld, released: false };
    try { return await schemaLockScope.run(scope, fn); } finally { scope.released = true; }
  };
  // Serialize callers sharing the same engine or physical ConnectionManager
  // in-process BEFORE reserving a Postgres DDL backend for advisory lock 42
  // (GST-7031): otherwise >=directPoolSize concurrent initSchema() calls on
  // one capped pool (e.g. max=2..3) reserve DDL connections to poll lock 42
  // and starve the holder's own DDL work.
  const queueKey = schemaQueueKey(key);
  const previous = inProcessSchemaLocks.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => mine);
  inProcessSchemaLocks.set(queueKey, tail);
  void tail.then(() => {
    if (inProcessSchemaLocks.get(queueKey) === tail) inProcessSchemaLocks.delete(queueKey);
  });
  try {
    await awaitQueueTurn(previous, opts?.queueTimeoutMs ?? IN_PROCESS_LOCK_TIMEOUT_MS);
    return engine.holdSchemaMigrationLock ? await engine.holdSchemaMigrationLock(run) : await run(async () => {});
  } finally {
    release();
  }
}

/** Throws when the lock the current scope took has been lost; the runner calls it before each migration. */
export async function assertSchemaMigrationLockHeld(): Promise<void> {
  await schemaLockScope.getStore()?.assertHeld();
}
