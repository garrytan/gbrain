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

const ISO_DATE_BOUND = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?)?\s*$/;

/** Parse an ISO date/date-time bound into the store's UTC microsecond DateBound wire shape, refusing other spellings. */
export function dateBoundForStore(member: string, raw: unknown, inclusive?: boolean): { micros: string; inclusive: boolean } {
  const m = typeof raw === 'string' ? ISO_DATE_BOUND.exec(raw) : null;
  if (!m) refuseMember(member, 'a date bound that is not an ISO date or date-time');
  const [year, month, day, hour = 0, minute = 0, second = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(v => (v === undefined ? undefined : Number(v))) as number[];
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  const midnight = hour === 24 && minute === 0 && second === 0 && !Number(m[7] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > monthDays || (hour > 23 && !midnight) || minute > 59 || second > 59) {
    refuseMember(member, 'a date bound outside the calendar');
  }
  let offsetMinutes = 0;
  const zone = m[8];
  if (zone && zone !== 'Z' && zone !== 'z') {
    const digits = zone.slice(1).replace(':', '');
    const hh = Number(digits.slice(0, 2));
    const mm = digits.length > 2 ? Number(digits.slice(2)) : 0;
    if (hh > 15 || mm > 59) refuseMember(member, 'a date bound with an offset outside ±15:59');
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (hh * 60 + mm);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute - offsetMinutes, second, 0);
  const fraction = BigInt((m[7] ?? '').padEnd(6, '0') || '0');
  return { micros: (BigInt(date.getTime()) * 1000n + fraction).toString(), inclusive: Boolean(inclusive) };
}

export async function storeCall<T>(ctx: StoreErrorContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapStoreError(error, ctx);
  }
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

// `$n::text::timestamptz` with TimeZone UTC, for the ISO shapes: a date, or a date and time with an optional
// fraction (up to 9 digits, rounded half-away-from-zero to microseconds like Postgres) and zone.
const ISO_DATE = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?)?\s*$/;

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** A date bound as UTC microseconds (decimal text), or a refusal for a shape the store does not parse. */
export function dateMicros(member: string, raw: unknown): string {
  const m = typeof raw === 'string' ? ISO_DATE.exec(raw) : null;
  if (!m) refuseMember(member, 'a date bound that is not an ISO date or date-time');
  const [year, month, day, hour = 0, minute = 0, second = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(v => (v === undefined ? undefined : Number(v))) as number[];
  const monthDays = [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  const fracStr = m[7] ?? '';
  const midnight = hour === 24 && minute === 0 && second === 0 && !/[1-9]/.test(fracStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > monthDays || (hour > 23 && !midnight) || minute > 59 || second > 59) {
    refuseMember(member, 'a date bound outside the calendar');
  }
  let offsetMinutes = 0;
  const zone = m[8];
  if (zone && zone !== 'Z' && zone !== 'z') {
    const digits = zone.slice(1).replace(':', '');
    const hh = Number(digits.slice(0, 2));
    const mm = digits.length > 2 ? Number(digits.slice(2)) : 0;
    if (hh > 15 || mm > 59) refuseMember(member, 'a date bound with an offset outside ±15:59');
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (hh * 60 + mm);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute - offsetMinutes, second, 0);
  let fracMicros = BigInt(fracStr.slice(0, 6).padEnd(6, '0') || '0');
  if (fracStr.length > 6) {
    const seventh = Number(fracStr[6]);
    const hasTrailingNonZero = /[1-9]/.test(fracStr.slice(7));
    if (seventh > 5 || (seventh === 5 && (hasTrailingNonZero || (fracMicros & 1n) === 1n))) {
      fracMicros += 1n;
    }
  }
  return (BigInt(date.getTime()) * 1000n + fracMicros).toString();
}
