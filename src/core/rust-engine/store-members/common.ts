/**
 * What every store-backed member shares: reaching the open store, refusing options the store cannot answer exactly,
 * and mapping the store's rejections (store-errors.ts).
 */
import type { Capability } from '../../engine-capabilities.ts';
import { RetryAbortError } from '../../retry.ts';
import { capabilityMissing, nameRefusal, type NamedRefusal } from '../errors.ts';
import { RUST_ENGINE_MEMBERS } from '../members.ts';
import { mapStoreError, type StoreErrorContext } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import { getFtsLanguage } from '../../fts-language.ts';
import { normalizeSlug } from '../../utils.ts';

/** A member implemented on the store: `brain` first, then the arguments of the BrainEngine member it serves. */
export type StoreMember<Args extends unknown[], R> = (brain: StoreBrain, ...args: Args) => Promise<R>;

/** The capability a member belongs to in the Rust member table. */
function memberCapability(member: string): Capability {
  const cls = (RUST_ENGINE_MEMBERS as Record<string, string>)[member];
  return cls as Capability;
}

/**
 * The options of `member` the store reads. An option the member declares but the store cannot honour exactly (a
 * privacy filter, a temporal policy, a keyset page) refuses with `engine_capability_missing` instead of being ignored,
 * so a caller never gets rows a different engine would have filtered. Options in `ignored` change nothing on this
 * engine (a cancellation signal, an audit label). Any other key refuses too: a new option must be handled on purpose.
 */
export function takeOptions(member: string, opts: object | undefined, supported: readonly string[], ignored: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (opts === undefined || opts === null) return out;
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined) continue;
    if (supported.includes(key)) out[key] = value;
    else if (ignored.includes(key) || value === false) continue;
    else throw capabilityMissing(memberCapability(member), `${member} (option ${key})`);
  }
  return out;
}

/** The text search configurations the store ports (keyword/stem.rs, keyword/stem_german.rs). */
const STORE_FTS_CONFIGS = ['english', 'german'] as const;

/**
 * The configuration `GBRAIN_FTS_LANGUAGE` names, for a member that parses text at query time: `english` or `german`.
 * Any other configuration refuses, because the store has no Snowball port for it.
 */
export function storeFtsConfig(member: string, what = 'the text search configuration'): 'english' | 'german' {
  const config = getFtsLanguage();
  if ((STORE_FTS_CONFIGS as readonly string[]).includes(config)) return config as 'english' | 'german';
  return refuseMember(member, `no Snowball port for ${what} ${config}`);
}

/** Refuses a member whose arguments need something the store does not have; `refusal` names the case for the swap report. */
export function refuseMember(member: string, what: string, refusal?: NamedRefusal): never {
  const error = capabilityMissing(memberCapability(member), `${member} (${what})`);
  throw refusal ? nameRefusal(error, refusal) : error;
}

/**
 * Refuses a page write by a slug spelling the store would turn into another page's key. The store keys a page by its
 * normal slug (lowercase, then NFC) and every write member looks the slug up that way, so a write by the spelling of a
 * page stored under an older one (decomposed accents, or capitals) lands on a composed twin, creates one, or misses the
 * page; the TypeScript engines write the row held under the exact spelling (`withStoredSlug`). One exact-key read
 * finds out whether such a row is held; if so the write is refused by name and nothing is written. A slug already in
 * normal form costs no read, and a spelling no row holds goes on as before (the store writes the normal slug).
 */
export async function refuseLegacySpelling(brain: StoreBrain, member: string, slug: string, sourceId: string | undefined): Promise<void> {
  if (slug === normalizeSlug(slug)) return;
  const held = await storeCall({ member, slug, sourceId }, () =>
    brain.readPageSnapshot(slug, { sourceId: sourceId ?? 'default', includeDeleted: true, exactSlug: true }));
  if (held !== null) refuseMember(member, 'a page stored under an older decomposed or capitalised spelling of its slug');
}

/** Runs one store call and maps a rejection. `ctx` names the page and source for the errors that need them. */
/**
 * Refuses a member when the brain's config makes PGLite read another vector column than `embedding`, the one vector
 * column the store keeps. The embedding members and getStats/getHealth call it. `search_embedding_column =
 * embedding_image` is not refused: PGLite's active column is then `embedding` whatever `embedding_columns` holds
 * (resolveWriteColumnFromConfigRows in search/embedding-column.ts).
 */
export async function requireTextColumn(brain: StoreBrain, member: string): Promise<void> {
  if (await brain.getConfig('search_embedding_column') === 'embedding_image') return;
  for (const key of ['search_embedding_column', 'embedding_columns']) {
    if (await brain.getConfig(key)) refuseMember(member, `config ${key} selects another embedding column`);
  }
}

export async function storeCall<T>(ctx: StoreErrorContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapStoreError(error, ctx);
  }
}

/** The engine a member runs on, as far as the transaction check reads it. */
export interface TransactionHost { readonly _txScope?: unknown }

/**
 * Refuses a statement made on a transaction a panic left rollback-only, with the store's aborted error (PGLite and
 * Postgres fail the same statement with 25P02). Outside a transaction it asks the store nothing. A member that sends
 * its own store call needs no check: the store refuses that call itself.
 */
export async function refuseIfRollbackOnly(host: TransactionHost, brain: StoreBrain, member: string): Promise<void> {
  if (!host._txScope) return;
  await storeCall({ member }, () => brain.checkTransaction());
}

/**
 * A member that has no store statement to send (a lock the one writer already holds, a delete of rows the store never
 * keeps, a setting with nothing to set) and resolves with `result`. The SQL engines run a statement for it, so inside a
 * transaction it still refuses what a statement refuses: its arguments first (`validate` throws), then a
 * rollback-only transaction.
 */
export function transactionStatement<Args extends unknown[], R>(member: string, result: R | ((...args: Args) => R), validate?: (...args: Args) => void): StoreMember<Args, R> {
  return async function (this: TransactionHost, brain: StoreBrain, ...args: Args): Promise<R> {
    validate?.(...args);
    await refuseIfRollbackOnly(this, brain, member);
    return typeof result === 'function' ? (result as (...args: Args) => R)(...args) : result;
  } as StoreMember<Args, R>;
}

/**
 * A batch write that was cancelled before it started does nothing and throws `RetryAbortError`, as PGLite's retry
 * wrapper does (it checks the signal before every attempt). A call already inside the store is not interrupted:
 * PGLite does not interrupt one either, and the store commits or rolls back as a whole.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RetryAbortError();
}

/**
 * The source ids of a scope that can name a source: a non-empty string. The store reads an empty `sourceId` as "no
 * scope" and widens the read to every source, while PGLite's `source_id = ''` matches nothing, so an adapter that
 * forwards a scope for PGLite's `?? 'default'` reads must drop these first. An id that is dropped names no source, so a
 * scope that had ids and lost them all answers as an empty scope would (nothing), never as an unscoped one.
 */
export function namedSourceIds(ids: readonly unknown[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
}
