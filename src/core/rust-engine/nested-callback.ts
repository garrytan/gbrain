/**
 * Which nested transaction's callback the running code is inside, so a call made through an enclosing handle from
 * there can be told from the enclosing flow's own call. PGLite and Postgres route the first into the nested
 * transaction (its statement runs inside the savepoint) and hold the second until the nested transaction ends
 * (page-state/transactions.ts); the Rust engine and its served client do the same, and refuse a page lock taken the
 * first way (`refuseThroughEnclosing`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** `parent` is the enclosing transaction's clone (in process) or ref (served); `child` the nested one's ref, when known. */
interface Entry { readonly parent: unknown; readonly child?: unknown }
const insideNested = new AsyncLocalStorage<readonly Entry[]>();

/** Runs `fn`, the callback of a nested transaction opened on `parent`, so that calls it makes through `parent` are known as its own. */
export function runInNestedCallback<T>(parent: unknown, fn: () => Promise<T>, child?: unknown): Promise<T> {
  return insideNested.run([{ parent, child }, ...(insideNested.getStore() ?? [])], fn);
}

/** True while the running code is inside the callback of a nested transaction opened on `parent`. */
export function insideNestedCallback(parent: unknown): boolean {
  return insideNested.getStore()?.some((entry) => entry.parent === parent) ?? false;
}

/**
 * The innermost nested transaction the running code is inside the callback of on `parent`'s own chain (parent, its nested
 * child, that child's nested child ...), walked outermost first; another engine's or transaction's entries do not count.
 */
export function innermostNestedChild(parent: unknown): unknown {
  let cur = parent;
  for (const entry of [...(insideNested.getStore() ?? [])].reverse()) if (entry.parent === cur && entry.child !== undefined) cur = entry.child;
  return cur === parent ? undefined : cur;
}
