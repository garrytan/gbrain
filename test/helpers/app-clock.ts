/**
 * Runs `fn` with this process's clock (`Date.now()`, `new Date()`) shifted by `offsetMs` while the database clock stays
 * real, which is what a host with a skewed clock sees against a shared Postgres. PGLite's `now()` reads the process
 * clock, so its calls run unshifted.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine } from '../../src/core/engine.ts';

const offset = new AsyncLocalStorage<number>();
const RealDate = Date;
const realNow = Date.now.bind(Date);
const shiftedNow = () => realNow() + (offset.getStore() ?? 0);
const ShiftedDate = new Proxy(RealDate, {
  construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [shiftedNow()], newTarget); },
  get(target, key, receiver) { return key === 'now' ? shiftedNow : Reflect.get(target, key, receiver); },
});

type Callable = (...args: unknown[]) => unknown;
type Handle = Record<string, Callable>;

function unshifted(handle: Handle, offsetMs: number): () => void {
  const saved: Record<string, Callable> = {};
  for (const key of ['query', 'exec']) {
    const original = saved[key] = handle[key]!;
    handle[key] = (...args) => offset.run(0, () => original.apply(handle, args));
  }
  const transaction = handle.transaction;
  if (transaction) {
    saved.transaction = transaction;
    handle.transaction = (body, ...rest) => offset.run(0, () => transaction.call(handle, (tx: Handle) => {
      unshifted(tx, offsetMs);
      return offset.run(offsetMs, () => (body as Callable)(tx));
    }, ...rest));
  }
  return () => { Object.assign(handle, saved); };
}

export async function withAppClock<T>(engine: BrainEngine, offsetMs: number, fn: () => Promise<T>): Promise<T> {
  const restore = engine.kind === 'pglite' ? unshifted((engine as unknown as { db: Handle }).db, offsetMs) : () => {};
  globalThis.Date = ShiftedDate as DateConstructor;
  try {
    return await offset.run(offsetMs, fn);
  } finally {
    globalThis.Date = RealDate;
    restore();
  }
}
