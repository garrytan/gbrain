import type { BrainEngine } from '../engine.ts';
import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError } from '../ops/contract.ts';
import type { SearchOpts } from '../types.ts';
import { isDatetimeInputError } from '../utils.ts';

const RELATIVE_DURATION_RE = /^(\d+)\s*([dwmy])$/i;
const ISO_TS_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;
const MIN_POSTGRES_ISO_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_POSTGRES_ISO_MS = Date.parse('9999-12-31T23:59:59.999Z');

function normalizeTzOffset(tz?: string): string {
  if (!tz || tz.toUpperCase() === 'Z') return 'Z';
  if (tz.includes(':')) return tz;
  if (tz.length === 3) return `${tz}:00`;
  return `${tz.slice(0, 3)}:${tz.slice(3)}`;
}

function isValidPostgresTzOffset(tz?: string): boolean {
  if (!tz || tz.toUpperCase() === 'Z') return true;
  const norm = normalizeTzOffset(tz);
  const m = /^[+-](\d{2}):(\d{2})$/.exec(norm);
  if (!m) return false;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return hh <= 15 && mm <= 59;
}

/** True when `value` is an ISO-8601 date or timestamp without an explicit timezone suffix (DB session TimeZone applies). */
export function isTimezoneLessIso(value: string): boolean {
  const m = ISO_TS_RE.exec(value.trim());
  return m !== null && !m[4];
}

export function isRelativeDateDuration(raw: unknown): boolean {
  return typeof raw === 'string' && RELATIVE_DURATION_RE.test(raw.trim());
}

export function resolveDateBoundary(raw: string | undefined, boundary: 'since' | 'until'): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} value ${JSON.stringify(raw)} — expected ISO-8601 (YYYY-MM-DD or timestamp) or a relative duration like '7d', '2w', '1y'.`,
      `Pass ${boundary} as a string like '2026-01-01' or '7d'.`,
    );
  }
  const s = raw.trim();
  if (!s) return undefined;
  const rel = RELATIVE_DURATION_RE.exec(s);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = rel[2].toLowerCase();
    const days = unit === 'd' ? n : unit === 'w' ? n * 7 : unit === 'm' ? n * 30 : n * 365;
    const ts = Date.now() - days * 86400000;
    if (!Number.isFinite(ts) || ts < MIN_POSTGRES_ISO_MS || ts > MAX_POSTGRES_ISO_MS) {
      throw opError(
        'invalid_params',
        `Invalid ${boundary} value "${s}" — relative duration is out of range.`,
        `Pass a shorter relative duration for ${boundary} like '7d', '2w', or '1y'.`,
      );
    }
    return new Date(ts).toISOString();
  }
  // Only ISO-8601 is accepted: Date.parse also reads strings such as "May 5"
  // (Bun: 2001-05-05) that the database cast then rejects.
  const iso = ISO_TS_RE.exec(s);
  if (!iso) {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} value "${s}" — expected ISO-8601 (YYYY-MM-DD or timestamp) or a relative duration like '7d', '2w', '1y'.`,
      `Pass ${boundary} as an ISO-8601 date/timestamp or relative duration like '7d'.`,
    );
  }
  const date = iso[1];
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date || date.startsWith('0000-')) {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} date: expected a real calendar date.`,
      `Pass a real calendar date for ${boundary} (YYYY-MM-DD).`,
    );
  }
  if (s === date) return boundary === 'until' ? `${date}T23:59:59.999Z` : date;
  if (!isValidPostgresTzOffset(iso[4])) {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} timezone offset in "${s}" — expected Z or +/-HH:MM within +/-15:59.`,
      `Pass ${boundary} with a valid timezone offset (e.g. 'Z', '+00:00', '-05:00').`,
    );
  }
  if (iso[2] && iso[2].startsWith('24:') && ((iso[2] !== '24:00' && iso[2] !== '24:00:00') || /[1-9]/.test(iso[3] ?? ''))) {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} value "${s}" — expected ISO-8601 (YYYY-MM-DD or timestamp) or a relative duration like '7d', '2w', '1y'.`,
      `Pass ${boundary} as an ISO-8601 date/timestamp or relative duration like '7d'.`,
    );
  }
  const normTz = iso[4] ? normalizeTzOffset(iso[4]) : '';
  const normalized = `${date}T${iso[2]}${iso[3] ? `.${iso[3].slice(0, 3)}` : ''}${normTz || 'Z'}`;
  const parsedMs = Date.parse(normalized);
  if (!Number.isFinite(parsedMs) || parsedMs < MIN_POSTGRES_ISO_MS || parsedMs > MAX_POSTGRES_ISO_MS) {
    throw opError(
      'invalid_params',
      `Invalid ${boundary} value "${s}" — expected ISO-8601 (YYYY-MM-DD or timestamp) within 0001-01-01..9999-12-31 or a relative duration like '7d', '2w', '1y'.`,
      `Pass ${boundary} as an in-range ISO-8601 date/timestamp or relative duration like '7d'.`,
    );
  }
  return s;
}

export function resolveSearchDateBounds(opts?: SearchOpts): Pick<SearchOpts, 'afterDate' | 'beforeDate' | 'afterDateInclusive' | 'beforeDateInclusive'> {
  const rawSince = typeof opts?.since === 'string' && opts.since.trim() !== '' ? opts.since : undefined;
  const sinceInput = opts?.since !== undefined && typeof opts.since !== 'string' ? opts.since : (rawSince ?? opts?.afterDate);
  let afterDate = resolveDateBoundary(sinceInput, 'since');
  const sinceDay = rawSince?.trim();
  if (sinceDay && /^\d{4}-\d{2}-\d{2}$/.test(sinceDay)) {
    // Match the UTC calendar-day upper bound. A bare date is cast in the
    // database session's timezone, excluding early events or adding prior-day
    // events on non-UTC hosts. Direct legacy afterDate keeps its old behavior.
    afterDate = `${sinceDay}T00:00:00.000Z`;
  }
  const afterDateInclusive = afterDate !== undefined
    ? (rawSince !== undefined ? true : opts?.afterDateInclusive)
    : undefined;

  const rawUntil = typeof opts?.until === 'string' && opts.until.trim() !== '' ? opts.until : undefined;
  const untilInput = opts?.until !== undefined && typeof opts.until !== 'string' ? opts.until : (rawUntil ?? opts?.beforeDate);
  let beforeDate = resolveDateBoundary(untilInput, 'until');
  let beforeDateInclusive = beforeDate !== undefined
    ? (rawUntil !== undefined ? true : opts?.beforeDateInclusive)
    : undefined;
  const untilDay = rawUntil?.trim();
  if (untilDay && /^\d{4}-\d{2}-\d{2}$/.test(untilDay)) {
    const nextDay = new Date(`${untilDay}T00:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    if (nextDay.getUTCFullYear() > 9999) {
      beforeDate = `${untilDay}T23:59:59.999999Z`;
      beforeDateInclusive = true;
    } else {
      beforeDate = nextDay.toISOString();
      beforeDateInclusive = false;
    }
  }
  return {
    afterDate,
    beforeDate,
    afterDateInclusive,
    beforeDateInclusive,
  };
}

export interface DateBounds {
  afterDate?: string;
  afterDateInclusive?: boolean;
  beforeDate?: string;
  beforeDateInclusive?: boolean;
}

/** The date a page counts under for `since` and `until`. */
export const pageDateSql = (alias: string) => `COALESCE(${alias}.effective_date, ${alias}.updated_at, ${alias}.created_at)`;

/** SQL condition that `dateExpr` lies inside the bounds, appending its values to `params`; TRUE without bounds. */
export function dateBoundsSql(dateExpr: string, bounds: DateBounds, params: unknown[]): string {
  const clauses: string[] = [];
  if (bounds.afterDate) clauses.push(`${dateExpr} ${bounds.afterDateInclusive ? '>=' : '>'} $${params.push(bounds.afterDate)}::text::timestamptz`);
  if (bounds.beforeDate) clauses.push(`${dateExpr} ${bounds.beforeDateInclusive ? '<=' : '<'} $${params.push(bounds.beforeDate)}::text::timestamptz`);
  return clauses.length ? `(${clauses.join(' AND ')})` : 'TRUE';
}

/** Parse a Date or ISO-8601 timestamp into UTC epoch microseconds (preserving sub-millisecond fractional digits on strings). */
export function toEpochMicros(value: Date | string): bigint | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) * 1000n : null;
  }
  const s = String(value).trim();
  if (!s) return null;
  const iso = ISO_TS_RE.exec(s);
  if (iso) {
    if (Number(iso[1].slice(0, 4)) < 1) return null;
    const base = iso[2]
      ? `${iso[1]}T${iso[2]}${normalizeTzOffset(iso[4])}`
      : `${iso[1]}T00:00:00Z`;
    const baseMs = Date.parse(base);
    if (!Number.isFinite(baseMs)) return null;
    const fracStr = iso[3] ?? '';
    let fracMicros = BigInt(fracStr.slice(0, 6).padEnd(6, '0') || '0');
    if (fracStr.length > 6) {
      const seventh = Number(fracStr[6]);
      const hasTrailingNonZero = /[1-9]/.test(fracStr.slice(7));
      // Match PostgreSQL/PGLite rint() round-half-to-even on fractional microseconds.
      if (seventh > 5 || (seventh === 5 && (hasTrailingNonZero || (fracMicros & 1n) === 1n))) {
        fracMicros += 1n;
      }
    }
    return BigInt(Math.trunc(baseMs)) * 1000n + fracMicros;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) * 1000n : null;
}

/**
 * Exact SQL microsecond-parity date bound check for hydrated pages (whose JS Date fields truncate microseconds).
 * Uses JS microsecond fast-path outside the +/-1 ms ambiguity window and queries engine.getEffectiveDates inside it.
 */
export async function pageSatisfiesDateBoundsExact(
  engine: Pick<BrainEngine, 'getEffectiveDates'>,
  page: { slug: string; source_id?: string; effective_date?: Date | string | null; updated_at?: Date | string | null; created_at?: Date | string | null },
  bounds?: DateBounds & { excludePrivate?: boolean },
): Promise<boolean> {
  if (!bounds?.afterDate && !bounds?.beforeDate) return true;
  const raw = page.effective_date ?? page.updated_at ?? page.created_at;
  if (raw == null) return false;
  const pageUs = toEpochMicros(raw);
  if (pageUs === null) return false;
  const isTruncatedDate = raw instanceof Date;
  const hasSubMicro = (v: unknown): boolean => typeof v === 'string' && /\.\d{7,}/.test(v);
  const sourceId = page.source_id ?? 'default';
  const ref = [{ slug: page.slug, source_id: sourceId }];
  const key = `${sourceId}::${page.slug}`;

  if (bounds.beforeDate) {
    const tzLess = isTimezoneLessIso(bounds.beforeDate);
    const beforeUs = toEpochMicros(bounds.beforeDate);
    if (beforeUs === null) return false;
    const needsSql = tzLess || ((isTruncatedDate || hasSubMicro(raw) || hasSubMicro(bounds.beforeDate)) && pageUs - beforeUs <= 1000n && beforeUs - pageUs <= 1000n);
    if (needsSql) {
      if (typeof engine.getEffectiveDates !== 'function') return false;
      try {
        const dates = await engine.getEffectiveDates(ref, {
          sourceId,
          excludePrivate: bounds.excludePrivate,
          beforeDate: bounds.beforeDate,
          beforeDateInclusive: bounds.beforeDateInclusive,
        });
        if (!dates.has(key)) return false;
      } catch (err) { // silent-read-ok: fail closed on sub-ms/session-tz boundary lookup error so an unreadable boundary never leaks a post-cutoff page
        rethrowCapabilityRefusal(err);
        return false;
      }
    } else if (bounds.beforeDateInclusive ? pageUs > beforeUs : pageUs >= beforeUs) {
      return false;
    }
  }

  if (bounds.afterDate) {
    const tzLess = isTimezoneLessIso(bounds.afterDate);
    const afterUs = toEpochMicros(bounds.afterDate);
    if (afterUs === null) return false;
    const needsSql = tzLess || ((isTruncatedDate || hasSubMicro(raw) || hasSubMicro(bounds.afterDate)) && pageUs - afterUs <= 1000n && afterUs - pageUs <= 1000n);
    if (needsSql) {
      if (typeof engine.getEffectiveDates !== 'function') return false;
      try {
        const dates = await engine.getEffectiveDates(ref, {
          sourceId,
          excludePrivate: bounds.excludePrivate,
          afterDate: bounds.afterDate,
          afterDateInclusive: bounds.afterDateInclusive,
        });
        const d = dates.get(key);
        if (!d) return false;
        if (!tzLess) {
          const dUs = toEpochMicros(d);
          if (dUs === null || dUs + 1000n < afterUs) return false;
        }
      } catch (err) { // silent-read-ok: fail closed on sub-ms/session-tz boundary lookup error so an unreadable boundary never leaks a post-cutoff page
        rethrowCapabilityRefusal(err);
        return false;
      }
    } else if (bounds.afterDateInclusive ? pageUs < afterUs : pageUs <= afterUs) {
      return false;
    }
  }

  return true;
}

/** Filter search result rows to pages whose effective date satisfies caller date bounds (exact SQL parity). */
export async function filterRowsByDateBounds<T extends { slug: string; source_id?: string }>(
  engine: Pick<BrainEngine, 'getEffectiveDates'>,
  rows: T[],
  bounds: DateBounds & { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean },
): Promise<T[]> {
  if (rows.length === 0 || (!bounds.beforeDate && !bounds.afterDate)) return rows;
  const refs = Array.from(
    new Map(rows.map(r => [`${r.source_id ?? 'default'}::${r.slug}`, { slug: r.slug, source_id: r.source_id ?? 'default' }])).values(),
  );
  const dates = await engine.getEffectiveDates(refs, {
    sourceId: bounds.sourceId,
    sourceIds: bounds.sourceIds,
    excludePrivate: bounds.excludePrivate,
    ...(bounds.beforeDate ? { beforeDate: bounds.beforeDate, beforeDateInclusive: bounds.beforeDateInclusive } : {}),
    ...(bounds.afterDate ? { afterDate: bounds.afterDate, afterDateInclusive: bounds.afterDateInclusive } : {}),
  });
  const beforeUs = bounds.beforeDate && !isTimezoneLessIso(bounds.beforeDate) ? toEpochMicros(bounds.beforeDate) : null;
  const afterUs = bounds.afterDate && !isTimezoneLessIso(bounds.afterDate) ? toEpochMicros(bounds.afterDate) : null;
  return rows.filter(r => {
    const key = `${r.source_id ?? 'default'}::${r.slug}`;
    const d = dates.get(key);
    if (!d) return false;
    const dUs = toEpochMicros(d);
    if (dUs === null) return false;
    if (beforeUs !== null && dUs - 1000n > beforeUs) return false;
    if (afterUs !== null && dUs + 1000n < afterUs) return false;
    return true;
  });
}

/**
 * Guard searchVector calls when date bounds are active so capability refusals or SQLSTATE datetime errors
 * caught by fail-open vector arms (unifiedRouting, image/both, salvage fan-out) are never silently swallowed.
 */
export const VECTOR_CUTOFF_GUARD_TARGET = Symbol.for('gbrain.vectorCutoffGuardTarget');

export function withVectorCutoffGuard<E extends Pick<BrainEngine, 'searchVector'>>(
  engine: E,
  enabled: boolean,
): { engine: E; rethrowFatal: () => void } {
  if (!enabled) return { engine, rethrowFatal: () => {} };
  let fatalErr: unknown;
  const guarded = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === VECTOR_CUTOFF_GUARD_TARGET) return target;
      if (prop === 'searchVector') {
        return async (...args: Parameters<BrainEngine['searchVector']>) => {
          try {
            return await target.searchVector(...args);
          } catch (err) {
            if (fatalErr === undefined && (isEngineCapabilityRefusal(err) || isDatetimeInputError(err))) fatalErr = err;
            throw err;
          }
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return { engine: guarded, rethrowFatal: () => { if (fatalErr !== undefined) throw fatalErr; } };
}

/** Whether a page's effective timestamp (effective_date ?? updated_at ?? created_at) satisfies the caller's date bounds. */
export function pageSatisfiesDateBounds(
  page: { effective_date?: Date | string | null; updated_at?: Date | string | null; created_at?: Date | string | null },
  bounds?: DateBounds,
): boolean {
  if (!bounds?.afterDate && !bounds?.beforeDate) return true;
  const raw = page.effective_date ?? page.updated_at ?? page.created_at;
  if (raw == null) return false;
  const pageUs = toEpochMicros(raw);
  if (pageUs === null) return false;
  if (bounds.afterDate) {
    const afterUs = toEpochMicros(bounds.afterDate);
    if (afterUs === null) return false;
    if (bounds.afterDateInclusive ? pageUs < afterUs : pageUs <= afterUs) return false;
  }
  if (bounds.beforeDate) {
    const beforeUs = toEpochMicros(bounds.beforeDate);
    if (beforeUs === null) return false;
    if (bounds.beforeDateInclusive ? pageUs > beforeUs : pageUs >= beforeUs) return false;
  }
  return true;
}

/** Effective reference timestamp (ms) for temporal cutoff computations; floor-divides (us - 1) for exclusive boundaries. */
export function cutoffTimestampMs(bounds?: Pick<DateBounds, 'beforeDate' | 'beforeDateInclusive'>): number | undefined {
  if (!bounds?.beforeDate) return undefined;
  const us = toEpochMicros(bounds.beforeDate);
  if (us === null) return undefined;
  const adjustedUs = bounds.beforeDateInclusive ? us : us - 1n;
  const msBig = adjustedUs >= 0n ? adjustedUs / 1000n : -((-adjustedUs + 999n) / 1000n);
  const ms = Number(msBig);
  return Number.isFinite(ms) ? ms : undefined;
}

/** UTC YYYY-MM-DD calendar day corresponding to a temporal cutoff (for EdgeTemporalOpts.asOf). */
export function cutoffAsOfDay(bounds?: Pick<DateBounds, 'beforeDate' | 'beforeDateInclusive'>): string | undefined {
  const ms = cutoffTimestampMs(bounds);
  return ms === undefined ? undefined : new Date(ms).toISOString().slice(0, 10);
}

/** Extract and validate `since`/`until` op params into resolved SQL bounds and optional cutoff policy. */
export function resolveOpDateBounds(p: Record<string, unknown>): {
  since?: string;
  until?: string;
  dateBounds: DateBounds;
  cutoff: Pick<DateBounds, 'beforeDate' | 'beforeDateInclusive'>;
} {
  for (const key of ['since', 'until'] as const) {
    const raw = p[key];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      throw opError(
        'invalid_params',
        `Invalid ${key} value ${JSON.stringify(raw)} — expected ISO-8601 (YYYY-MM-DD or timestamp) or a relative duration like '7d', '2w', '1y'.`,
        `Pass ${key} as a string like '2026-01-01' or '7d'.`,
      );
    }
  }
  const since = typeof p.since === 'string' ? p.since : undefined;
  const until = typeof p.until === 'string' ? p.until : undefined;
  const dateBounds = resolveSearchDateBounds({ since, until });
  const cutoff = dateBounds.beforeDate
    ? { beforeDate: dateBounds.beforeDate, beforeDateInclusive: dateBounds.beforeDateInclusive }
    : {};
  return { since, until, dateBounds, cutoff };
}
