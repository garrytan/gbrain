import { createHash } from 'node:crypto';
import type { Action } from '../agent-output.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { isRelativeDateDuration, resolveDateBoundary, resolveOpDateBounds, type DateBounds } from './date-bounds.ts';
import { attachKeywordPageRebinder, getKeywordPageRebinder, parseSearchPaging, type KeywordPage, type SearchPaging } from './keyword-paging.ts';

const DATE_CURSOR_PREFIX = 'd1.';

export interface CursorRawDates {
  rawSince?: string;
  rawUntil?: string;
}

export interface ResolvedDateSearchPaging {
  paging: SearchPaging;
  params: Record<string, unknown>;
  dateBounds: DateBounds;
  cutoff: { beforeDate?: string; beforeDateInclusive?: boolean };
  cursorRawDates?: CursorRawDates;
}

interface UnwrappedDateCursor {
  c: string;
  d: string;
  s: string | null;
  u: string | null;
  rs: string | null;
  ru: string | null;
}

function canonicalDateParam(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

function normalizeRelativeDateParam(raw: unknown): string | null {
  if (!isRelativeDateDuration(raw)) return null;
  return String(raw).trim().replace(/\s+/g, '').toLowerCase();
}

function dateFingerprint(since: string | null, until: string | null): string {
  return createHash('sha256').update(JSON.stringify([1, since, until])).digest('base64url').slice(0, 16);
}

function wrapDateCursor(inner: string, since: string | null, until: string | null, rawDates?: CursorRawDates): string {
  const payload: Record<string, string> = {
    c: inner,
    d: dateFingerprint(since, until),
    ...(since !== null ? { s: since } : {}),
    ...(until !== null ? { u: until } : {}),
    ...(since !== null && rawDates?.rawSince ? { rs: rawDates.rawSince } : {}),
    ...(until !== null && rawDates?.rawUntil ? { ru: rawDates.rawUntil } : {}),
  };
  return DATE_CURSOR_PREFIX + Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function parseOptionalBound(raw: unknown, boundary: 'since' | 'until'): string | null | undefined {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || isRelativeDateDuration(trimmed)) return undefined;
  try {
    if (!resolveDateBoundary(trimmed, boundary)) return undefined;
  } catch (err) { // silent-read-ok: invalid embedded cursor date fails closed as malformed cursor (returns undefined -> unwrapDateCursor returns null)
    if (!(err instanceof OperationError)) throw err;
    return undefined;
  }
  return trimmed;
}

function parseOptionalRelative(raw: unknown, bound: string | null): string | null | undefined {
  if (raw === undefined) return null;
  if (bound === null) return undefined;
  const norm = normalizeRelativeDateParam(raw);
  return norm ?? undefined;
}

function unwrapDateCursor(raw: string): UnwrappedDateCursor | null {
  if (!raw.startsWith(DATE_CURSOR_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw.slice(DATE_CURSOR_PREFIX.length), 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as { c?: unknown; d?: unknown; s?: unknown; u?: unknown; rs?: unknown; ru?: unknown };
    if (typeof obj.c !== 'string' || obj.c.length === 0 || typeof obj.d !== 'string' || obj.d.length === 0) return null;
    const s = parseOptionalBound(obj.s, 'since');
    const u = parseOptionalBound(obj.u, 'until');
    if (s === undefined || u === undefined) return null;
    const rs = parseOptionalRelative(obj.rs, s);
    const ru = parseOptionalRelative(obj.ru, u);
    if (rs === undefined || ru === undefined) return null;
    if ((s !== null || u !== null) && dateFingerprint(s, u) !== obj.d) return null;
    return { c: obj.c, d: obj.d, s, u, rs, ru };
  } catch {
    return null;
  }
}

function resolveSingleBound(
  callerRaw: string | null,
  pinnedBound: string | null,
  pinnedRawRel: string | null,
): { ok: true; effective: string | null; rawRel: string | null } | { ok: false } {
  if (callerRaw === null) {
    return { ok: true, effective: pinnedBound, rawRel: pinnedRawRel };
  }
  if (pinnedBound !== null && callerRaw === pinnedBound) {
    return { ok: true, effective: pinnedBound, rawRel: pinnedRawRel };
  }
  if (pinnedBound !== null && pinnedRawRel !== null && normalizeRelativeDateParam(callerRaw) === pinnedRawRel) {
    return { ok: true, effective: pinnedBound, rawRel: pinnedRawRel };
  }
  return { ok: false };
}

function enrichRestartFix(fix: Action | undefined, since: string | null, until: string | null): Action | undefined {
  if (!fix || (since === null && until === null)) return fix;
  const mcpArgs = fix.mcp?.arguments ? { ...fix.mcp.arguments } : undefined;
  if (mcpArgs) {
    if (since !== null) mcpArgs.since = since;
    if (until !== null) mcpArgs.until = until;
  }
  let argv = fix.argv ? [...fix.argv] : undefined;
  if (argv) {
    const sep = argv.indexOf('--');
    const flagSlice = sep >= 0 ? argv.slice(0, sep) : argv;
    const extra: string[] = [];
    if (since !== null && !flagSlice.includes('--since')) extra.push('--since', since);
    if (until !== null && !flagSlice.includes('--until')) extra.push('--until', until);
    if (sep >= 0) argv.splice(sep, 0, ...extra);
    else argv.push(...extra);
  }
  return {
    ...fix,
    ...(fix.mcp && mcpArgs ? { mcp: { ...fix.mcp, arguments: mcpArgs } } : {}),
    ...(argv ? { argv } : {}),
  };
}

function buildDateMismatchFix(ctx: OperationContext, p: Record<string, unknown>, since: string | null, until: string | null): Action | undefined {
  const { mode: _mode, offset: _offset, ...clean } = p;
  try {
    parseSearchPaging(ctx, { ...clean, match: 'keyword', cursor: 'invalid-placeholder' });
  } catch (err) {
    if (err instanceof OperationError && err.fix && !('cursor' in (err.fix.mcp?.arguments ?? {}))) {
      return enrichRestartFix(err.fix, since, until);
    }
  }
  return undefined;
}

/**
 * Date-aware wrapper around `parseSearchPaging` that validates date params,
 * inherits pinned `since`/`until` bounds from a valid `d1.` cursor when omitted,
 * accepts repeating an unchanged relative duration against the cursor's pinned ISO
 * bound (zero Date.now() drift), and fails closed on conflicting bounds or tampering.
 */
export function resolveSearchPagingWithDates(ctx: OperationContext, p: Record<string, unknown>): ResolvedDateSearchPaging {
  const initialBounds = resolveOpDateBounds(p);
  const since = canonicalDateParam(p.since);
  const until = canonicalDateParam(p.until);
  const hasDates = since !== null || until !== null;
  const invalidMatch = p.match !== undefined && p.match !== 'hybrid' && p.match !== 'keyword';
  const remoteMode = ctx.remote !== false && typeof p.mode === 'string' && p.mode !== '';
  const offset = typeof p.offset === 'number' && Number.isFinite(p.offset) ? Math.max(0, Math.floor(p.offset)) : 0;
  if (invalidMatch || remoteMode || p.cursor === undefined || p.match !== 'keyword' || offset > 0 || typeof p.cursor !== 'string') {
    const embedded = typeof p.cursor === 'string' && p.cursor.startsWith(DATE_CURSOR_PREFIX) ? unwrapDateCursor(p.cursor) : null;
    const fixSince = since ?? embedded?.s ?? null;
    const fixUntil = until ?? embedded?.u ?? null;
    try {
      const paging = parseSearchPaging(ctx, p);
      return { paging, params: p, ...initialBounds };
    } catch (err) {
      if (err instanceof OperationError && err.fix && (fixSince !== null || fixUntil !== null)) {
        err.fix = enrichRestartFix(err.fix, fixSince, fixUntil);
      }
      throw err;
    }
  }

  if (p.cursor.startsWith(DATE_CURSOR_PREFIX)) {
    const unwrapped = unwrapDateCursor(p.cursor);
    if (!unwrapped) {
      const fix = buildDateMismatchFix(ctx, p, since, until);
      throw opError(
        'invalid_params',
        'search: cursor is not one this tool returned.',
        "Restart from your original filtered page-1 search call (match: \"keyword\", without cursor or offset), then pass each response's next object unchanged.",
        fix ? { fix } : undefined,
      );
    }

    let effectiveSince: string | null;
    let effectiveUntil: string | null;
    let cursorRawDates: CursorRawDates | undefined;

    if (unwrapped.s !== null || unwrapped.u !== null) {
      const sinceRes = resolveSingleBound(since, unwrapped.s, unwrapped.rs);
      const untilRes = resolveSingleBound(until, unwrapped.u, unwrapped.ru);
      if (!sinceRes.ok || !untilRes.ok || dateFingerprint(sinceRes.effective, untilRes.effective) !== unwrapped.d) {
        const fix = buildDateMismatchFix(ctx, p, since, until);
        throw opError(
          'invalid_params',
          'search: this cursor belongs to a different query or filter set.',
          "Pass the previous response's next object unchanged to keep paging, or restart from your original filtered page-1 search call (match: \"keyword\", without cursor or offset) to search with the new filters.",
          fix ? { fix } : undefined,
        );
      }
      effectiveSince = sinceRes.effective;
      effectiveUntil = untilRes.effective;
      if (sinceRes.rawRel || untilRes.rawRel) {
        cursorRawDates = {
          ...(sinceRes.rawRel ? { rawSince: sinceRes.rawRel } : {}),
          ...(untilRes.rawRel ? { rawUntil: untilRes.rawRel } : {}),
        };
      }
    } else {
      if (!hasDates || unwrapped.d !== dateFingerprint(since, until)) {
        const fix = buildDateMismatchFix(ctx, p, since, until);
        throw opError(
          'invalid_params',
          'search: this cursor belongs to a different query or filter set.',
          "Pass the previous response's next object unchanged to keep paging, or restart from your original filtered page-1 search call (match: \"keyword\", without cursor or offset) to search with the new filters.",
          fix ? { fix } : undefined,
        );
      }
      effectiveSince = since;
      effectiveUntil = until;
    }

    const effectiveParams: Record<string, unknown> = {
      ...p,
      ...(effectiveSince !== null ? { since: effectiveSince } : {}),
      ...(effectiveUntil !== null ? { until: effectiveUntil } : {}),
    };
    const resolvedBounds = (effectiveSince !== since || effectiveUntil !== until)
      ? resolveOpDateBounds(effectiveParams)
      : initialBounds;

    try {
      const paging = parseSearchPaging(ctx, { ...effectiveParams, cursor: unwrapped.c });
      return { paging, params: effectiveParams, ...resolvedBounds, ...(cursorRawDates ? { cursorRawDates } : {}) };
    } catch (err) {
      if (err instanceof OperationError && err.fix) {
        if (err.fix.mcp?.arguments && err.fix.mcp.arguments.cursor === unwrapped.c) {
          err.fix = {
            ...err.fix,
            mcp: { ...err.fix.mcp, arguments: { ...err.fix.mcp.arguments, cursor: p.cursor } },
          };
        }
        err.fix = enrichRestartFix(err.fix, effectiveSince, effectiveUntil);
      }
      throw err;
    }
  }

  if (hasDates) {
    try {
      parseSearchPaging(ctx, p);
    } catch (err) {
      if (err instanceof OperationError && err.fix) {
        err.fix = enrichRestartFix(err.fix, since, until);
      }
      throw err;
    }
    const fix = buildDateMismatchFix(ctx, p, since, until);
    throw opError(
      'invalid_params',
      'search: this cursor belongs to a different query or filter set.',
      "Pass the previous response's next object unchanged to keep paging, or restart from your original filtered page-1 search call (match: \"keyword\", without cursor or offset) to search with the new filters.",
      fix ? { fix } : undefined,
    );
  }

  const paging = parseSearchPaging(ctx, p);
  return { paging, params: p, ...initialBounds };
}

/**
 * Pin relative `since`/`until` bounds onto `page.meta.next` and wrap `next.cursor` with their fingerprint
 * and verified pinned bounds so subsequent keyword pages stay locked to the exact requested temporal window.
 */
export function bindKeywordNextDateBounds(
  page: KeywordPage | null,
  p: Record<string, unknown>,
  dateBounds: DateBounds,
  inheritedRawDates?: CursorRawDates,
): void {
  if (!page) return;
  const relSince = normalizeRelativeDateParam(p.since);
  const relUntil = normalizeRelativeDateParam(p.until);
  const pinnedSince = relSince && dateBounds.afterDate
    ? dateBounds.afterDate
    : canonicalDateParam(p.since);
  const pinnedUntil = relUntil && dateBounds.beforeDate
    ? dateBounds.beforeDate
    : canonicalDateParam(p.until);
  if (pinnedSince === null && pinnedUntil === null) return;
  const rawSince = relSince ?? inheritedRawDates?.rawSince;
  const rawUntil = relUntil ?? inheritedRawDates?.rawUntil;
  const applyToNext = (next: unknown): void => {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    const nextObj = next as Record<string, unknown>;
    if (pinnedSince !== null) nextObj.since = pinnedSince;
    if (pinnedUntil !== null) nextObj.until = pinnedUntil;
    if (typeof nextObj.cursor === 'string' && nextObj.cursor.length > 0) {
      nextObj.cursor = wrapDateCursor(nextObj.cursor, pinnedSince, pinnedUntil, {
        ...(rawSince ? { rawSince } : {}),
        ...(rawUntil ? { rawUntil } : {}),
      });
    }
  };
  applyToNext(page.meta.next);
  const innerRebind = getKeywordPageRebinder(page.meta);
  if (innerRebind) {
    attachKeywordPageRebinder(page.meta, (targetMeta, keptRows) => {
      const ok = innerRebind(targetMeta, keptRows);
      if (ok) applyToNext(targetMeta.next);
      return ok;
    });
  }
}
