/**
 * #13838: whether anything a call asked of its database was ever sent, and whether an error is the database's own. During an
 * outage the driver refuses statements it has no connection for, so a call that sent none can say that nothing was saved; any
 * other call that lost the database can't. A call that lost something else (a model, a local service) didn't lose the database,
 * whatever that error says.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const reach = new AsyncLocalStorage<{ sent: boolean }>();
/** The Postgres driver's `onquery` hook, set in db.ts, and called for each PGLite statement by its statement cache: this module stays free of the driver, which light CLI calls never load. */
export function noteQuery(): (() => void) | null {
  const call = reach.getStore();
  return call && !call.sent ? () => { call.sent = true; } : null;
}

/** Runs one call; a call inside it is part of it. */
export function withCallReach<T>(run: () => Promise<T>): Promise<T> {
  return reach.getStore() ? run() : reach.run({ sent: false }, run);
}

/** True only inside `withCallReach`, when no statement of the call went out. */
export function nothingSent(): boolean {
  return reach.getStore()?.sent === false;
}

/** The driver puts the same mark on what its connections raise (vendor/postgres/src/errors.js). */
const OF_DATABASE = Symbol.for('gbrain.ofDatabase');
/** Marks an error GBrain itself raises about its database, or got while opening it. */
export function ofDatabase<T>(error: T): T {
  if (error && typeof error === 'object' && Object.isExtensible(error)) Object.defineProperty(error, OF_DATABASE, { value: true });
  return error;
}

/** Whether the database raised this error or one it wraps: marked where it was thrown, or carrying a SQLSTATE, which only a database gives (PGLite's errors have no other sign). */
export function isOfDatabase(error: unknown): boolean {
  for (let e = error as { code?: unknown; cause?: unknown } | null | undefined, depth = 0; e && typeof e === 'object' && depth < 8; e = e.cause as typeof e, depth++) {
    if (OF_DATABASE in e || (typeof e.code === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(e.code))) return true;
  }
  return false;
}
