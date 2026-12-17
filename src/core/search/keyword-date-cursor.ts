import { createHash } from 'node:crypto';
import type { Action } from '../agent-output.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { isRelativeDateDuration, type DateBounds } from './date-bounds.ts';
import { parseSearchPaging, type KeywordPage, type SearchPaging } from './keyword-paging.ts';

const DATE_CURSOR_PREFIX = 'd1.';

function canonicalDateParam(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

function dateFingerprint(since: string | null, until: string | null): string {
  return createHash('sha256').update(JSON.stringify([1, since, until])).digest('base64url').slice(0, 16);
}

function wrapDateCursor(inner: string, since: string | null, until: string | null): string {
  const payload = { c: inner, d: dateFingerprint(since, until) };
  return DATE_CURSOR_PREFIX + Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function unwrapDateCursor(raw: string): { c: string; d: string } | null {
  if (!raw.startsWith(DATE_CURSOR_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw.slice(DATE_CURSOR_PREFIX.length), 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as { c?: unknown; d?: unknown };
    if (typeof obj.c !== 'string' || obj.c.length === 0 || typeof obj.d !== 'string' || obj.d.length === 0) return null;
    return { c: obj.c, d: obj.d };
  } catch {
    return null;
  }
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
 * Date-aware wrapper around `parseSearchPaging`: binds `since` / `until` into keyword cursors
 * without modifying `keyword-paging.ts`. Date-less cursors pass through unchanged.
 */
export function parseSearchPagingWithDates(ctx: OperationContext, p: Record<string, unknown>): SearchPaging {
  const since = canonicalDateParam(p.since);
  const until = canonicalDateParam(p.until);
  const hasDates = since !== null || until !== null;
  const invalidMatch = p.match !== undefined && p.match !== 'hybrid' && p.match !== 'keyword';
  const remoteMode = ctx.remote !== false && typeof p.mode === 'string' && p.mode !== '';
  const offset = typeof p.offset === 'number' && Number.isFinite(p.offset) ? Math.max(0, Math.floor(p.offset)) : 0;
  if (invalidMatch || remoteMode || p.cursor === undefined || p.match !== 'keyword' || offset > 0 || typeof p.cursor !== 'string') {
    try {
      return parseSearchPaging(ctx, p);
    } catch (err) {
      if (err instanceof OperationError && err.fix && hasDates) {
        err.fix = enrichRestartFix(err.fix, since, until);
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
    if (!hasDates || unwrapped.d !== dateFingerprint(since, until)) {
      const fix = buildDateMismatchFix(ctx, p, since, until);
      throw opError(
        'invalid_params',
        'search: this cursor belongs to a different query or filter set.',
        "Pass the previous response's next object unchanged to keep paging, or restart from your original filtered page-1 search call (match: \"keyword\", without cursor or offset) to search with the new filters.",
        fix ? { fix } : undefined,
      );
    }
    try {
      return parseSearchPaging(ctx, { ...p, cursor: unwrapped.c });
    } catch (err) {
      if (err instanceof OperationError && err.fix) {
        if (err.fix.mcp?.arguments && err.fix.mcp.arguments.cursor === unwrapped.c) {
          err.fix = {
            ...err.fix,
            mcp: { ...err.fix.mcp, arguments: { ...err.fix.mcp.arguments, cursor: p.cursor } },
          };
        }
        err.fix = enrichRestartFix(err.fix, since, until);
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

  return parseSearchPaging(ctx, p);
}

/**
 * Pin relative `since`/`until` bounds onto `page.meta.next` and wrap `next.cursor` with their fingerprint
 * so subsequent keyword pages stay locked to the exact requested temporal window.
 */
export function bindKeywordNextDateBounds(page: KeywordPage | null, p: Record<string, unknown>, dateBounds: DateBounds): void {
  const next = page?.meta.next;
  if (!next || typeof next !== 'object' || Array.isArray(next)) return;
  const nextObj = next as Record<string, unknown>;
  const pinnedSince = isRelativeDateDuration(p.since) && dateBounds.afterDate
    ? dateBounds.afterDate
    : canonicalDateParam(p.since);
  const pinnedUntil = isRelativeDateDuration(p.until) && dateBounds.beforeDate
    ? dateBounds.beforeDate
    : canonicalDateParam(p.until);
  if (pinnedSince === null && pinnedUntil === null) return;
  if (pinnedSince !== null) nextObj.since = pinnedSince;
  if (pinnedUntil !== null) nextObj.until = pinnedUntil;
  if (typeof nextObj.cursor === 'string' && nextObj.cursor.length > 0) {
    nextObj.cursor = wrapDateCursor(nextObj.cursor, pinnedSince, pinnedUntil);
  }
}
