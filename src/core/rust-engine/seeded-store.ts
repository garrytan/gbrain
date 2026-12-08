import { AsyncLocalStorage } from 'node:async_hooks';



/** The served member a seeded read runs for. */
const seededStoreScope = new AsyncLocalStorage<string>();


/** True inside {@link withSeededStore}. */
export function onSeededStore(): boolean {
  return seededStoreScope.getStore() !== undefined;
}
