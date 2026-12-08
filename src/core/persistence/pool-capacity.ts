import type { BrainEngine } from '../engine.ts';
import { physicalPool, poolLongHoldCapacity, tryAcquirePoolLongHold, type BudgetPool } from '../pool-budget.ts';

const embedded = new WeakSet<BrainEngine>();
const publishing = new WeakMap<object, number>();
function ordinaryPool(engine: BrainEngine): BudgetPool {
  return (engine as BrainEngine & { sql: BudgetPool }).sql;
}
/** One publisher on an embedded store with one writer (PGLite, the Rust store); Postgres sizes from its pool. */
export function publicationConcurrency(engine: BrainEngine): number {
  return engine.kind === 'pglite' || engine.kind === 'rust' ? 1 : Math.min(2, poolLongHoldCapacity(ordinaryPool(engine)));
}
/**
 * Acquire before checking out a connection; there is no asynchronous wait here. #5984 lanes pass a higher
 * `limit` (their lane count), still bounded by the pool's long-hold capacity.
 */
export function tryAcquirePublicationCapacity(engine: BrainEngine, limit?: number): (() => void) | null {
  if (engine.kind === 'postgres') {
    const pool = ordinaryPool(engine);
    const key = physicalPool(pool); // a held view of the pool (shadow write sampling) counts against the pool itself
    const count = publishing.get(key) ?? 0;
    if (count >= (limit === undefined ? publicationConcurrency(engine) : Math.min(limit, poolLongHoldCapacity(pool)))) return null;
    const release = tryAcquirePoolLongHold(pool);
    if (!release) return null;
    publishing.set(key, count + 1);
    let released = false;
    return () => { if (!released) { released = true; publishing.set(key, (publishing.get(key) ?? 1) - 1); release(); } };
  }
  if (embedded.has(engine)) return null;
  embedded.add(engine);
  let released = false;
  return () => { if (!released) { released = true; embedded.delete(engine); } };
}
