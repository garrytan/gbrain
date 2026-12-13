/**
 * Which nested transaction's callback the running code is inside, so a call made through an enclosing handle from
 * there can be told from the enclosing flow's own call. PGLite and Postgres route the first into the nested
 * transaction (its statement runs inside the savepoint) and hold the second until the nested transaction ends
 * (page-state/transactions.ts); the Rust engine and its served client do the same, and refuse a page lock taken the
 * first way (`refuseThroughEnclosing`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { NestedTransactionUnsafeError } from '../page-state/transactions.ts';

/**
 * What a nested transaction's callback has come to: `ended` once the callback has settled (its handle sends nothing more, and
 * a call through an enclosing handle from a continuation of the callback is that enclosing transaction's again), and
 * `rolledBack` once it threw (such a continuation is refused).
 */
export interface NestedScope { ended: boolean; rolledBack: boolean }

/** `parent` is the enclosing transaction's clone (in process) or ref (served); `child` the nested one's ref, when known. */
interface Entry { readonly parent: unknown; readonly child?: unknown; readonly scope?: NestedScope }
const insideNested = new AsyncLocalStorage<readonly Entry[]>();

/** The entries of the callbacks still running (a continuation of one that ended is no longer inside it). */
const running = (): readonly Entry[] => (insideNested.getStore() ?? []).filter((entry) => !entry.scope?.ended);

/** Runs `fn`, the callback of a nested transaction opened on `parent`, so that calls it makes through `parent` are known as its own. */
export function runInNestedCallback<T>(parent: unknown, fn: () => Promise<T>, child?: unknown, scope?: NestedScope): Promise<T> {
  return insideNested.run([{ parent, child, scope }, ...(insideNested.getStore() ?? [])], fn);
}

/** True while the running code is inside the callback of a nested transaction opened on `parent`. */
export function insideNestedCallback(parent: unknown): boolean {
  return running().some((entry) => entry.parent === parent);
}

/** page-state/transactions.ts `endedNestedHandleError` and `rolledBackError`, which that module does not export: the same words. */
const endedHandleError = () => new NestedTransactionUnsafeError('This nested transaction has ended, so its handle sends nothing more. Send the statement through the enclosing transaction\'s handle.');
const rolledBackError = () => new Error('The nested transaction this statement was sent from rolled back.');

/**
 * Why a call made now through `handle` is refused, or undefined: `handle` is the handle of a nested transaction that has
 * ended (`own`, its scope), or the call is a continuation of a nested callback on `handle`'s chain that rolled back, which
 * would otherwise write into the enclosing transaction (as page-state/transactions.ts `routeOf` refuses both).
 */
export function refusedNestedCall(handle: unknown, own?: NestedScope): Error | undefined {
  if (own?.ended) return endedHandleError();
  let cur = handle;
  for (const entry of [...(insideNested.getStore() ?? [])].reverse()) {
    if (entry.parent !== cur) continue;
    if (entry.scope?.rolledBack) return rolledBackError();
    // A callback that ended and was kept is no longer the route: a call from its continuation belongs to the enclosing handle's own
    // chain, where a nested callback opened from that continuation (and rolled back) still refuses it (routeOf: `owner` steps past ended scopes).
    if (entry.child !== undefined && !entry.scope?.ended) cur = entry.child;
  }
  return undefined;
}

/**
 * The innermost nested transaction the running code is inside the callback of on `parent`'s own chain (parent, its nested
 * child, that child's nested child ...), walked outermost first; another engine's or transaction's entries do not count.
 */
export function innermostNestedChild(parent: unknown): unknown {
  let cur = parent;
  for (const entry of [...running()].reverse()) if (entry.parent === cur && entry.child !== undefined) cur = entry.child;
  return cur === parent ? undefined : cur;
}
