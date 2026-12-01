/**
 * Whether the current served call reads a store that a shadow seed filled (`gbrain engine shadow seed`). The seed leaves
 * some primary tables behind (rust/docs/store/seed.md): the folder rules and their page stamps (`access_rules` and the
 * other access-policy tables), the write-gate receipts and the timeline rows' owner-only lineage marks among them. A store
 * that holds its brain as the primary writes all of those itself, so its members judge them. On a seeded store the
 * members that would read them refuse by name instead (private-provenance.ts, timeline.ts), as an answer there could show
 * a row the primary hides.
 *
 * The flag is the engine's (`openRustEngine({ seeded: true })`): the shadow child and the shadow replay open the seeded
 * store with it, and RustEngine runs each served member inside this scope. A store opened as the brain itself never sets it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const seededStoreScope = new AsyncLocalStorage<true>();

/** Runs `fn` as a read of a seeded store. */
export function withSeededStore<T>(fn: () => T): T {
  return seededStoreScope.run(true, fn);
}

/** True inside {@link withSeededStore}. */
export function onSeededStore(): boolean {
  return seededStoreScope.getStore() === true;
}
