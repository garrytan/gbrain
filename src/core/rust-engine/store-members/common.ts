/**
 * What every store-backed member shares: reaching the open store, refusing options the store cannot answer exactly,
 * and mapping the store's rejections (store-errors.ts).
 */
import type { Capability } from '../../engine-capabilities.ts';
import { markStoreOrigin } from '../../engine-capability-refusal.ts';
import { RetryAbortError } from '../../retry.ts';
import { capabilityMissing, nameRefusal, type NamedRefusal } from '../errors.ts';
import { RUST_ENGINE_MEMBERS } from '../members.ts';
import { mapStoreError, type StoreErrorContext } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import type { EffectClaimRef } from '../../engine-sql/persistence-effect-worker.ts';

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

/** Refuses a member whose arguments need something the store does not have; `refusal` names the case for the swap report. */
export function refuseMember(member: string, what: string, refusal?: NamedRefusal): never {
  const error = capabilityMissing(memberCapability(member), `${member} (${what})`);
  throw refusal ? nameRefusal(error, refusal) : error;
}

/** Runs one store call and maps a rejection. `ctx` names the page and source for the errors that need them. */
/**
 * Refuses a member when the brain's config makes PGLite read another vector column than `embedding`, the one vector
 * column the store keeps. The embedding members and getStats/getHealth call it.
 */
export async function requireTextColumn(brain: StoreBrain, member: string): Promise<void> {
  for (const key of ['search_embedding_column', 'embedding_columns']) {
    if (await brain.getConfig(key)) refuseMember(member, `config ${key} selects another embedding column`);
  }
}

/** The handles `initSchema` has run on: a brain is fresh (readFreshContentDatabase) until then, as a SQL database is until its schema exists. */
const SCHEMA_INITIALISED = Symbol('gbrain.schemaInitialised');
export function markSchemaInitialised(brain: StoreBrain): void { (brain as unknown as Record<symbol, boolean>)[SCHEMA_INITIALISED] = true; }
export function schemaInitialised(brain: StoreBrain): boolean { return (brain as unknown as Record<symbol, boolean>)[SCHEMA_INITIALISED] === true; }

export async function storeCall<T>(ctx: StoreErrorContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw markStoreOrigin(mapStoreError(error, ctx));
  }
}

/**
 * The read-only check of a SQL locking read (SELECT ... FOR SHARE / FOR UPDATE): one round trip on the write path, so a
 * read-only transaction refuses it with Postgres' 25006 and statement name, present row or not. Writes nothing; `texts`
 * are the read's bound text parameters, refused on a NUL byte first as Postgres binds them before it runs the statement.
 */
export async function lockingReadCheck(brain: StoreBrain, member: string, texts: string[], statement: 'SELECT FOR SHARE' | 'SELECT FOR UPDATE'): Promise<void> {
  await storeCall({ member }, () => brain.pingStoreWith(texts, true)).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === '25006') throw Object.assign(new Error(`cannot execute ${statement} in a read-only transaction`), { code: '25006' });
    throw error;
  });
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

/** One effect settle statement (`advanceEffectRow`, `retryEffectRow`, ...): the claim as the store reads it, its id as text (the store casts it as Postgres casts `$1`); true when it matched the claim. */
export function settleEffect(brain: StoreBrain, member: string, claim: EffectClaimRef): Promise<boolean> {
  return storeCall({ member }, () => brain.settleEffect(member, { ...claim, id: String(claim.id) })) as Promise<boolean>;
}

/**
 * The error Postgres raises for the cast of a `YYYY-MM-DD` text that is not a real calendar day, year 0001 to 9999
 * (`date/time field value out of range`, SQLSTATE 22008), or null for a real day or a text of another shape. The check reads the
 * parts, never a `Date`: an invalid one throws a `RangeError` on formatting.
 */
export function dateOutOfRange(day: string): Error | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [year, month, date] = [Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10))];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const real = year >= 1 && month >= 1 && month <= 12 && date >= 1 && date <= (month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31);
  return real ? null : Object.assign(new Error(`date/time field value out of range: "${day}"`), { code: '22008' });
}

/** The fields of EdgeTemporalOpts (link-validity.ts) the store reads on a link read or a graph walk (links.ts, graph.ts). */
export const TEMPORAL_FIELDS: readonly string[] = ['status', 'asOf', 'during', 'excludePrivate', 'disabled'];
