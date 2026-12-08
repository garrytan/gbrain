/**
 * Whether the current served call reads a store that a shadow seed filled (`gbrain engine shadow seed`). The seed leaves
 * some primary tables behind (rust/docs/store/seed.md): the folder rules and their page stamps (`access_rules` and the
 * other access-policy tables), the write-gate receipts and the timeline rows' owner-only lineage marks among them. A store
 * that holds its brain as the primary writes all of those itself, so its members judge them. On a seeded store the
 * members that would read them refuse by name instead (private-provenance.ts, timeline.ts), as an answer there could show
 * a row the primary hides.
 *
 * The flag is the engine's (`openRustEngine({ seeded })`): the shadow child and the shadow replay open the seeded
 * store with it, and RustEngine runs each served member inside this scope. A store opened as the brain itself never sets it.
 *
 * The scope also says whether the brain holds folder rules the store lacks (`folderRules`: the seed's gap counts on
 * `access_rules` and `access_pending_coverage`, true while unknown, and true for good once the primary gains one). A read
 * with no caller record is refused only then: its text tests the page's rule stamps and the pending prefixes, which the
 * store cannot answer while the brain holds any.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** What a seeded store's served call knows about the brain it was copied from. `folderRules` is asked at each call, so it can move. */
export interface SeededStore { folderRules: () => boolean }

const seededStoreScope = new AsyncLocalStorage<SeededStore>();

/** Runs `fn` as a read of a seeded store. The folder rules are taken to be there (fail closed) unless `store` says otherwise. */
export function withSeededStore<T>(fn: () => T, store: SeededStore = { folderRules: () => true }): T {
  return seededStoreScope.run(store, fn);
}

/** True inside {@link withSeededStore}. */
export function onSeededStore(): boolean {
  return seededStoreScope.getStore() !== undefined;
}

/** True on a seeded store whose brain holds folder rules the store does not: a read that never saw them cannot be judged (a failed question counts as yes). */
export function seededFolderRules(): boolean {
  const store = seededStoreScope.getStore();
  if (!store) return false;
  try { return store.folderRules() !== false; } catch { return true; }
}
