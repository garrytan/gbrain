/**
 * #13838: whether anything a call asked of Postgres was ever sent. During an outage the driver refuses statements it has no
 * connection for, so a call that sent none can say that nothing was saved; any other call that lost the database can't.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const reach = new AsyncLocalStorage<{ sent: boolean }>();
/** The driver's `onquery` hook, set in db.ts: this module stays free of the driver, which light CLI calls never load. */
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
