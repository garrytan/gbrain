/**
 * Honest counts and exhaustive paging for `search` (Cat 40 Hard F2).
 *
 * Hybrid rows are a ranked top-K; agents read a full page of them as "this is
 * everything" and re-search instead of paging. So:
 *   - every `search` reports `keyword_total` / `keyword_truncated`: distinct
 *     pages matching the strict keyword query under the call's filters and
 *     visibility (engine.countKeywordPages, never the OR-of-terms retry or a
 *     capped pool), counted in parallel with the search under a deadline (a
 *     CJK count once the search settles, #10613) and
 *     capped at 10,000 ("10000+"); a count that misses its deadline is the
 *     `keyword_count_unavailable` degraded stage, never a number;
 *   - `match: "keyword"` enumerates exactly that set at page grain in
 *     (score DESC, page_id ASC) order with `total`, `truncated` and `next`
 *     (a ready-to-send argument object holding a keyset cursor), the words
 *     get_backlinks uses. Every enumerated page keeps a row, so `next` never
 *     skips a page the caller did not receive;
 *   - one model-visible line after the rows says which set the count covers
 *     (dispatch renders `searchCountLine` from `_meta.retrieval`).
 *
 * Hybrid `offset` keeps its meaning (rows to skip in the ranked list). Any
 * offset is capped at 10,000; a `cursor` outside keyword mode and a remote
 * `mode` are refused with a fix that names `match: "keyword"`.
 */
import { createHash } from 'node:crypto';
import { withoutHiddenCitationHits } from './evidence.ts';
import type { Action } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import type { DegradedStageEntry, SearchOpts, SearchResult } from '../types.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { invalidParam } from '../ops/op-fix.ts';
import { expandEngineTypeFilters } from '../schema-pack/query-types.ts';
import { KEYWORD_COUNT_CAP, type KeywordPageAfter } from './keyword-statement.ts';
import { countUnavailableReason, countWords } from './keyword-count-text.ts';
import { parseFrontmatterWhere, type FrontmatterValue } from './frontmatter-where.ts';
import { ALL_SOURCES, isValidSourceId } from '../source-id.ts';
import { isTrustTier, type TrustTier } from '../trust/tier.ts';
import { hasCJK } from '../cjk.ts';
import { parseQueryOperators } from './query-operators.ts';
import { rescoreReadable } from './keyword-rescore.ts';
import { loadConfigWithEngine } from '../config.ts';
import { resolveCjkKeywordDeadlineMs } from './cjk-keyword-deadline.ts';
import { resolveSearchDateBounds } from './date-bounds.ts';
import { requestSignal, withRequestSignal } from '../request-signal.ts';
import { readsAsRemote } from '../access/read-audience.ts';
import { countVisibleFrom, firstVisibleBatch, readVisiblePrefix, type VisibleBatch, type VisiblePrefix } from './visible-keyword-prefix.ts';

export type SearchMatch = 'hybrid' | 'keyword';

export const SEARCH_OFFSET_CAP = 10_000;
/**
 * The count's deadline floor. The count runs beside the search and is given
 * up at whichever is later: this floor, or the search finishing plus
 * KEYWORD_COUNT_GRACE_MS (#6632), so a slow search no longer drops a count
 * that would have landed before the response. The statement itself runs
 * under the operator bound `search.keyword_statement_timeout_ms`.
 */
export const KEYWORD_COUNT_TIMEOUT_MS = 2_000;
/** How long the response waits for the count after the search is done (when that is past the floor). */
export const KEYWORD_COUNT_GRACE_MS = 250;

/** Params a keyword `next` carries over unchanged (active values only). */
const CARRIED_PARAMS = ['limit', 'types', 'source_id', 'source_ids', 'where', 'min_trust', 'snippet_chars', 'return_unit', 'return_window', 'token_budget', 'fields', 'include_meta'] as const;
type CarriedParam = typeof CARRIED_PARAMS[number];

/** `names`: the entity names a first page ORed into the query, so later pages still mark rows found only under another name. */
interface KeywordCursor extends KeywordPageAfter { shown: number; names?: string[] }

export interface SearchPaging { match: SearchMatch; offset: number; cursor: KeywordCursor | null }

const INVALID_FILTER = Symbol('invalid_filter');
type TaggedFrontmatterValue = ['b', boolean] | ['n', number] | ['s', string];
type CanonicalWhere = Array<[string, TaggedFrontmatterValue[]]>;

interface CanonicalSearchFilters {
  valid: boolean;
  hasExtended: boolean;
  types: string[] | null;
  sourceId: string | null;
  sourceIds: string[] | null;
  where: CanonicalWhere | null;
  minTrust: TrustTier | null;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isBlankEmpty(raw: unknown): boolean {
  return (Array.isArray(raw) && raw.length === 0) || (typeof raw === 'string' && raw.trim() === '');
}

function isEmptyPlainObject(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0;
}

function carriedParamValue(key: CarriedParam, raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (key === 'types' && isBlankEmpty(raw)) return undefined;
  if (key === 'source_ids') {
    const ids = canonicalSourceIds(raw);
    return ids !== null && ids !== INVALID_FILTER ? ids : undefined;
  }
  if (key === 'where' && isEmptyPlainObject(raw)) return undefined;
  if (key === 'min_trust' && raw === '') return undefined;
  return raw;
}

function canonicalTypes(raw: unknown): string[] | null | typeof INVALID_FILTER {
  if (raw === undefined || raw === null || isBlankEmpty(raw)) return null;
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (arr === null || arr.some(t => typeof t !== 'string')) return INVALID_FILTER;
  const out = [...new Set((arr as string[]).map(t => t.trim()).filter(Boolean))].sort(compareCodeUnits);
  return out.length > 0 ? out : INVALID_FILTER;
}

function canonicalSourceId(raw: unknown): string | null | typeof INVALID_FILTER {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && (raw === ALL_SOURCES || isValidSourceId(raw))) return raw;
  return INVALID_FILTER;
}

function canonicalSourceIds(raw: unknown): string[] | null | typeof INVALID_FILTER {
  if (raw === undefined || raw === null || isBlankEmpty(raw)) return null;
  if (!Array.isArray(raw)) return INVALID_FILTER;
  const ids = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') return INVALID_FILTER;
    const id = entry.trim();
    if (id === ALL_SOURCES || !isValidSourceId(id)) return INVALID_FILTER;
    ids.add(id);
  }
  return [...ids].sort(compareCodeUnits);
}

function tagFrontmatterValue(v: FrontmatterValue): TaggedFrontmatterValue {
  if (typeof v === 'boolean') return ['b', v];
  if (typeof v === 'number') return ['n', Object.is(v, -0) ? 0 : v];
  return ['s', v];
}

function compareTaggedValue(a: TaggedFrontmatterValue, b: TaggedFrontmatterValue): number {
  if (a[0] !== b[0]) return compareCodeUnits(a[0], b[0]);
  if (a[0] === 'b') return Number(a[1]) - Number(b[1] as boolean);
  if (a[0] === 'n') return a[1] - (b[1] as number);
  return compareCodeUnits(a[1], b[1] as string);
}

function canonicalWhere(raw: unknown): CanonicalWhere | null | typeof INVALID_FILTER {
  if (raw === undefined || raw === null) return null;
  try {
    const parsed = parseFrontmatterWhere(raw);
    if (!parsed) return null;
    return Object.keys(parsed)
      .sort(compareCodeUnits)
      .map(key => [key, parsed[key]!.map(tagFrontmatterValue).sort(compareTaggedValue)] as [string, TaggedFrontmatterValue[]]);
  } catch {
    return INVALID_FILTER;
  }
}

function canonicalMinTrust(raw: unknown): TrustTier | null | typeof INVALID_FILTER {
  if (raw === undefined || raw === null || raw === '') return null;
  return isTrustTier(raw) ? raw : INVALID_FILTER;
}

function canonicalSearchFilters(p: Record<string, unknown>): CanonicalSearchFilters {
  const types = canonicalTypes(p.types);
  const sourceId = canonicalSourceId(p.source_id);
  const sourceIds = canonicalSourceIds(p.source_ids);
  const where = canonicalWhere(p.where);
  const minTrust = canonicalMinTrust(p.min_trust);
  const valid = types !== INVALID_FILTER && sourceId !== INVALID_FILTER && sourceIds !== INVALID_FILTER && where !== INVALID_FILTER && minTrust !== INVALID_FILTER;
  return {
    valid,
    hasExtended: (sourceIds !== null && sourceIds !== INVALID_FILTER) || (where !== null && where !== INVALID_FILTER) || (minTrust !== null && minTrust !== INVALID_FILTER),
    types: types === INVALID_FILTER ? null : types,
    sourceId: sourceId === INVALID_FILTER ? null : sourceId,
    sourceIds: sourceIds === INVALID_FILTER ? null : sourceIds,
    where: where === INVALID_FILTER ? null : where,
    minTrust: minTrust === INVALID_FILTER ? null : minTrust,
  };
}

function hasRawExtendedFilter(p: Record<string, unknown>): boolean {
  return carriedParamValue('source_ids', p.source_ids) !== undefined
    || carriedParamValue('where', p.where) !== undefined
    || carriedParamValue('min_trust', p.min_trust) !== undefined;
}

/** Exact legacy v1 fingerprint, including raw empty `types` (`[]` / `""`) carried by older servers. */
function rawLegacyFingerprint(p: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([p.query, p.types ?? null, p.source_id ?? null])).digest('base64url').slice(0, 12);
}

/** Zero-filter v1 fingerprint: matches rawLegacyFingerprint unless `types` is blank-empty, which `next` omits. */
function legacyFingerprint(p: Record<string, unknown>): string {
  const types = isBlankEmpty(p.types) ? null : (p.types ?? null);
  return createHash('sha256').update(JSON.stringify([p.query, types, p.source_id ?? null])).digest('base64url').slice(0, 12);
}

/** v2 canonical fingerprint: binds query, types, source_id, source_ids, where, and min_trust. */
function extendedFingerprint(query: unknown, canon: CanonicalSearchFilters): string {
  return createHash('sha256')
    .update(JSON.stringify([2, query, canon.types, canon.sourceId, canon.sourceIds, canon.where, canon.minTrust]))
    .digest('base64url')
    .slice(0, 16);
}

function encodeCursor(after: KeywordPageAfter, shown: number, p: Record<string, unknown>, names: string[] | null): string {
  const canon = canonicalSearchFilters(p);
  if (!canon.valid) {
    throw opError('invalid_params', 'search: cannot build a keyword paging cursor for invalid filter parameters.',
      'Fix the invalid filter parameters and retry from page 1.');
  }
  const extra = names ? { m: names } : {};
  const payload = canon.hasExtended
    ? { v: 2, s: after.score, p: after.page_id, n: shown, f: extendedFingerprint(p.query, canon), ...extra }
    : { v: 1, s: after.score, p: after.page_id, n: shown, f: legacyFingerprint(p), b: 1, ...extra };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

type DecodedCursor = KeywordCursor | 'stale' | 'mismatch' | 'invalid';

function decodeCursor(raw: string, p: Record<string, unknown>): DecodedCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
    const c = parsed as { v?: unknown; s?: unknown; p?: unknown; n?: unknown; f?: unknown; b?: unknown; m?: unknown };
    if (typeof c.s !== 'number' || !Number.isFinite(c.s) || typeof c.p !== 'number' || !Number.isInteger(c.p) || typeof c.n !== 'number' || !Number.isInteger(c.n) || c.n < 0) return 'invalid';
    if (c.v !== 1 && c.v !== 2) return typeof c.v === 'number' && Number.isInteger(c.v) && c.v >= 1 ? 'stale' : 'invalid';
    if (typeof c.f !== 'string' || c.f.length === 0) return 'stale';
    const canon = canonicalSearchFilters(p);
    if (c.v === 1) {
      if (c.b !== undefined && c.b !== 1) return 'stale';
      if (c.b === undefined) {
        if (canon.hasExtended || hasRawExtendedFilter(p)) return 'stale';
        if (!canon.valid || (c.f !== legacyFingerprint(p) && c.f !== rawLegacyFingerprint(p))) return 'mismatch';
      } else {
        if (!canon.valid || canon.hasExtended || c.f !== legacyFingerprint(p)) return 'mismatch';
      }
    } else {
      if (!canon.valid || !canon.hasExtended || c.f !== extendedFingerprint(p.query, canon)) return 'mismatch';
    }
    const names = Array.isArray(c.m) && c.m.length > 1 && c.m.length <= 16 && c.m.every(n => typeof n === 'string') ? c.m as string[] : undefined;
    return { score: c.s, page_id: c.p, shown: c.n, ...(names ? { names } : {}) };
  } catch {
    return 'invalid';
  }
}

/** Keys and patterns `redactForTransport(..., 'http')` strips or rewrites (src/core/agent-output.ts). */
const HTTP_DROP_KEYS = new Set(['pid', 'lock_owner', 'path', 'data_dir', 'database_path', 'asset']);
const HTTP_REDACT_PATTERNS = [
  /(?:^|(?<=[\s'"`(=]))(?:\/(?:home|Users|root|tmp|var|private|opt|srv|mnt|etc)\/[^\s'"`)]*|[A-Za-z]:\\[^\s'"`)]*|~\/[^\s'"`)]*)/,
  /(?<![A-Za-z0-9])(PID|pid)\s*[:=]?\s*\d+/,
  /\b[A-Z][A-Z0-9]*_(?:API_KEY|TOKEN|SECRET)\b/,
];

function wouldMutateUnderHttpRedaction(value: unknown): boolean {
  if (typeof value === 'string') return HTTP_REDACT_PATTERNS.some(re => re.test(value));
  if (Array.isArray(value)) return value.some(wouldMutateUnderHttpRedaction);
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => HTTP_DROP_KEYS.has(k) || wouldMutateUnderHttpRedaction(v));
  }
  return false;
}

/** True only for a local `--as <member>` preview whose CLI flag `pinRouting` cannot preserve (src/cli/as-preview.ts). */
function isLocalMemberPreview(ctx: OperationContext): boolean {
  return ctx.remote === false && ctx.applyRemoteReadPolicy === true && Boolean(ctx.accessIdentity?.length);
}

function buildRestartSearchFix(ctx: OperationContext, p: Record<string, unknown>): Action | undefined {
  if (isLocalMemberPreview(ctx)) return undefined;
  if (typeof p.query !== 'string' || p.query === '') return undefined;
  const canon = canonicalSearchFilters(p);
  if (!canon.valid) return undefined;
  const mcpArgs: Record<string, unknown> = { query: p.query, match: 'keyword' };
  const argv: string[] = ['gbrain', 'search', '--match', 'keyword'];
  if (canon.types !== null) {
    mcpArgs.types = Array.isArray(p.types) ? p.types : canon.types;
    const rawTypes = mcpArgs.types as string[];
    const cliTypes = rawTypes.some(t => t.includes(',') || t.trimStart().startsWith('[')) ? JSON.stringify(rawTypes) : rawTypes.join(',');
    argv.push('--types', cliTypes);
  }
  const localFederated = ctx.remote === false && canon.sourceId === null && canon.sourceIds === null
    ? canonicalSourceIds(ctx.localFederatedSourceIds)
    : null;
  const localFederatedIds = localFederated !== null && localFederated !== INVALID_FILTER && localFederated.length > 1
    ? localFederated
    : null;
  if (canon.sourceId !== null) {
    mcpArgs.source_id = canon.sourceId;
    argv.push('--source-id', canon.sourceId);
  } else if (canon.sourceIds !== null || localFederatedIds !== null || ctx.remote !== false) {
    argv.push('--source-id', ALL_SOURCES);
  }
  if (canon.sourceIds !== null) {
    mcpArgs.source_ids = canon.sourceIds;
    argv.push('--source-ids', canon.sourceIds.join(','));
  } else if (localFederatedIds !== null) {
    argv.push('--source-ids', localFederatedIds.join(','));
  }
  if (canon.where !== null) {
    mcpArgs.where = p.where;
    argv.push('--where', JSON.stringify(p.where));
  }
  if (canon.minTrust !== null) {
    mcpArgs.min_trust = canon.minTrust;
    argv.push('--min-trust', canon.minTrust);
  }
  for (const key of ['limit', 'snippet_chars', 'return_window', 'token_budget'] as const) {
    const v = p[key];
    const min = key === 'limit' ? 1 : 0;
    if (typeof v === 'number' && Number.isFinite(v) && v >= min) {
      mcpArgs[key] = v;
      argv.push(`--${key.replace(/_/g, '-')}`, String(v));
    }
  }
  for (const key of ['return_unit', 'fields'] as const) {
    const v = p[key];
    if (typeof v === 'string' && v !== '' && !v.startsWith('--')) {
      mcpArgs[key] = v;
      argv.push(`--${key.replace(/_/g, '-')}`, v);
    }
  }
  if (typeof p.include_meta === 'boolean') {
    mcpArgs.include_meta = p.include_meta;
    argv.push(p.include_meta ? '--include-meta' : '--no-include-meta');
  }
  argv.push('--', p.query);
  if (ctx.remote !== false && (wouldMutateUnderHttpRedaction(mcpArgs) || wouldMutateUnderHttpRedaction(argv) || wouldMutateUnderHttpRedaction(argv.join(' ')))) {
    return undefined;
  }
  return {
    mcp: { tool: 'search', arguments: mcpArgs },
    argv,
    consent: [],
    actor: 'agent',
    requires_exclusive: false,
    why: 'Restarts the keyword listing from page 1 with the current query and filters.',
  };
}

function cursorError(ctx: OperationContext, p: Record<string, unknown>, reason: 'stale' | 'mismatch' | 'invalid'): never {
  const memberPreview = isLocalMemberPreview(ctx);
  const fix = buildRestartSearchFix(ctx, p);
  const opts = fix ? { fix } : undefined;
  const memberClause = memberPreview ? ' with the same --as member and filters' : '';
  if (reason === 'stale') {
    throw opError('invalid_params',
      'search: cursor uses an older or unsupported format that does not bind the current filters.',
      `Restart once from your original filtered page-1 search call${memberClause} (match: "keyword", without cursor or offset), then follow the new next object instead of reusing an older next that dropped filters.`,
      opts);
  }
  if (reason === 'mismatch') {
    throw opError('invalid_params',
      'search: this cursor belongs to a different query or filter set.',
      `Pass the previous response's next object unchanged${memberPreview ? ' with the same --as member' : ''} to keep paging, or restart from your original filtered page-1 search call${memberClause} (match: "keyword", without cursor or offset) to search with the new filters.`,
      opts);
  }
  throw opError('invalid_params',
    'search: cursor is not one this tool returned.',
    `Restart from your original filtered page-1 search call${memberClause} (match: "keyword", without cursor or offset), then pass each response's next object unchanged.`,
    opts);
}

/** Validates `match`, `cursor`, `offset` and a remote `mode` before any search runs. */
export function parseSearchPaging(ctx: OperationContext, p: Record<string, unknown>): SearchPaging {
  if (p.match !== undefined && p.match !== 'hybrid' && p.match !== 'keyword') {
    throw invalidParam(ctx, 'search', 'match', `\`match\` must be "hybrid" or "keyword" (got ${JSON.stringify(p.match)}).`, { choices: ['hybrid', 'keyword'], example: 'keyword' });
  }
  const match: SearchMatch = p.match === 'keyword' ? 'keyword' : 'hybrid';
  if (ctx.remote !== false && typeof p.mode === 'string' && p.mode !== '') {
    const { mode: _mode, ...rest } = p;
    throw opError('search_mode_local_only', 'search: mode is set by the brain\'s operator and cannot be chosen per call.',
      'Omit mode. For keyword-only matching with a total and a next page, pass match: "keyword".',
      { fix: { mcp: { tool: 'search', arguments: { ...rest, ...(/keyword|lexical|exact|fts|text/i.test(p.mode) ? { match: 'keyword' } : {}) } },
        consent: [], actor: 'agent', requires_exclusive: false, why: 'The same search without mode.' } });
  }
  const offset = typeof p.offset === 'number' && Number.isFinite(p.offset) ? Math.max(0, Math.floor(p.offset)) : 0;
  if (offset > SEARCH_OFFSET_CAP) {
    throw opError('search_offset_over_cap', `search: offset ${offset} is over the ${SEARCH_OFFSET_CAP.toLocaleString('en-US')} limit.`,
      'Page with match: "keyword" and send the next object each response returns; a cursor has no depth limit.');
  }
  if (p.cursor === undefined) return { match, offset, cursor: null };
  if (match !== 'keyword') {
    throw opError('search_cursor_requires_keyword', 'search: cursor continues a match: "keyword" listing; this call is hybrid.',
      'Send the next object from the previous response unchanged (it carries match: "keyword"). Hybrid rows are a ranked top-K with no next page.',
      { fix: { mcp: { tool: 'search', arguments: { ...p, match: 'keyword' } }, consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Continues the keyword listing from the cursor.' } });
  }
  if (offset > 0) throw invalidParam(ctx, 'search', 'offset', 'search: pass cursor or offset, not both.', { example: 0 });
  const cursor = typeof p.cursor === 'string' ? decodeCursor(p.cursor, p) : 'invalid';
  if (cursor === 'stale' || cursor === 'mismatch' || cursor === 'invalid') cursorError(ctx, p, cursor);
  return { match, offset, cursor };
}

export type KeywordCount = { total: number; capped: boolean } | { unavailable: 'timeout' | 'error' };

const isTimeout = (e: unknown) => /statement timeout|canceling statement/i.test(e instanceof Error ? e.message : String(e))
  || (e as { code?: unknown } | null)?.code === '57014';

/** A non-timeout count failure is a bug, not load: its SQLSTATE is logged once per process. */
let countErrorLogged = false;

/**
 * The strict keyword count under a deadline; a late or failed count is
 * unavailable, never a number. The deadline is `floorMs`, or `searchDone`
 * settling plus KEYWORD_COUNT_GRACE_MS when that is later.
 */
export async function countKeywordMatches(engine: BrainEngine, query: string, opts: SearchOpts & { timeoutMs?: number }, floorMs = KEYWORD_COUNT_TIMEOUT_MS, searchDone?: Promise<unknown>, countVisible?: () => Promise<number>): Promise<KeywordCount> {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let settled = false;
  const sleep = (ms: number) => new Promise<void>(resolve => {
    if (settled) return;
    timers.push(setTimeout(resolve, ms));
  });
  const cancel = new AbortController();
  const parentSignal = requestSignal();
  const countSignal = parentSignal ? AbortSignal.any([parentSignal, cancel.signal]) : cancel.signal;
  const searchGrace = searchDone ? searchDone.then(() => {}, () => {}).then(() => sleep(KEYWORD_COUNT_GRACE_MS)) : undefined;
  const deadline = Promise.all([sleep(floorMs), searchGrace]).then((): KeywordCount => {
    if (!settled) cancel.abort(new Error('keyword count deadline'));
    return { unavailable: 'timeout' };
  });
  const count = withRequestSignal(countSignal, () => countVisible ? countVisible() : engine.countKeywordPages(query, opts))
    .then((n): KeywordCount => ({ total: Math.min(n, KEYWORD_COUNT_CAP), capped: n > KEYWORD_COUNT_CAP }))
    .catch((e): KeywordCount => {
      if (countSignal.aborted || isTimeout(e)) return { unavailable: 'timeout' };
      if (!countErrorLogged) {
        countErrorLogged = true;
        const code = (e as { code?: unknown } | null)?.code;
        console.warn(`[search] Keyword match count failed (SQLSTATE ${typeof code === 'string' ? code : 'unknown'}); search reports keyword_count_unavailable instead of a total. This is a bug: report it with the SQLSTATE.`);
      }
      return { unavailable: 'error' };
    });
  try {
    return await Promise.race([count, deadline]);
  } finally {
    settled = true;
    for (const t of timers) clearTimeout(t);
  }
}

/**
 * The hybrid path's count, started before the search so both run at once.
 * Types expand the way hybridSearch expands them; a filter that expands to
 * nothing matches nothing.
 *
 * #10613: a CJK count is the same unindexed LIKE scan as the bounded CJK
 * keyword arm, so beside the search it made the arm miss its deadline. It
 * starts once the search settles instead, under the same deadline, and its
 * statement is bounded by the wait left, so it never outlives the response.
 */
export function startKeywordCount(engine: BrainEngine, query: string, types: string[] | undefined, opts: SearchOpts, searchDone?: Promise<unknown>): Promise<KeywordCount> {
  const started = performance.now();
  return (async (): Promise<KeywordCount> => {
    const expanded = types ? (await expandEngineTypeFilters(engine, { types, ...opts })).types : undefined;
    if (expanded?.length === 0) return { total: 0, capped: false };
    const countOpts = { ...opts, ...(expanded ? { types: expanded } : {}) };
    if (!searchDone || !hasCJK(query)) return countKeywordMatches(engine, query, countOpts, KEYWORD_COUNT_TIMEOUT_MS, searchDone);
    await searchDone.then(() => {}, () => {});
    const waitMs = Math.max(KEYWORD_COUNT_TIMEOUT_MS - (performance.now() - started), KEYWORD_COUNT_GRACE_MS);
    return countKeywordMatches(engine, query, { ...countOpts, timeoutMs: waitMs }, waitMs);
  })().catch((): KeywordCount => ({ unavailable: 'error' }));
}

/** #9412: the `query` op's filters the count shares with its hybrid search (language, symbol kind, dates, frontmatter). */
export function queryKeywordCountFilters(p: Record<string, unknown>, where: SearchOpts['where']): SearchOpts {
  return {
    ...(where ? { where } : {}),
    language: (p.lang as string) || undefined,
    symbolKind: (p.symbol_kind as string) || undefined,
    ...resolveSearchDateBounds({ since: typeof p.since === 'string' ? p.since : undefined, until: typeof p.until === 'string' ? p.until : undefined }),
  };
}

/** The `query` filters the count applied that search's keyword listing cannot take, so that listing holds more pages than the count. */
export function queryUnlistedCountFilters(p: Record<string, unknown>): string[] {
  return (['since', 'until', 'lang', 'symbol_kind'] as const).filter(k => typeof p[k] === 'string' && p[k] !== '');
}

/** Adds count fields (and the unavailable stage) to a built retrieval meta. */
export function withCountMeta(meta: Record<string, unknown>, extra: { meta: Record<string, unknown>; degraded?: DegradedStageEntry }): Record<string, unknown> {
  if (!extra.degraded) return { ...meta, ...extra.meta };
  return { ...meta, ...extra.meta, degraded: [...((meta.degraded as unknown[] | undefined) ?? []), extra.degraded] };
}

/** Response meta for the hybrid path: `keyword_total` / `keyword_truncated`, or the unavailable stage. `entityResolved`: the query names an entity or fanned out to another name. */
export function keywordCountMeta(count: KeywordCount, shownThrough: number, entityResolved = false, unlisted: string[] = []): { meta: Record<string, unknown>; degraded?: DegradedStageEntry } {
  if ('unavailable' in count) {
    return { meta: { keyword_total: null }, degraded: { stage: 'keyword_count_unavailable', ...(count.unavailable === 'timeout' ? { reason: 'timeout' as const } : {}) } };
  }
  return { meta: { keyword_total: count.total, keyword_truncated: count.capped || count.total > shownThrough, ...(count.capped ? { keyword_total_capped: true } : {}), ...(entityResolved ? { query_entity_resolved: true } : {}), ...(unlisted.length ? { keyword_unlisted_filters: unlisted } : {}) } };
}

export interface KeywordPage {
  rows: SearchResult[];
  meta: Record<string, unknown>;
  degraded?: DegradedStageEntry;
  /** #9936: the CJK rows read hit its statement timeout, so the page holds no rows (keyword_candidates_incomplete). */
  bound?: DegradedStageEntry;
}

/**
 * One `match: "keyword"` page: limit + 1 rows probe `truncated` (so `next`
 * never depends on the count), the count runs beside them.
 */
export async function readKeywordPage(engine: BrainEngine, p: Record<string, unknown>, opts: SearchOpts, paging: SearchPaging, limit: number, names: string[] | null = null, visible?: (rows: SearchResult[]) => Promise<SearchResult[]>): Promise<KeywordPage> {
  if (visible) return readVisibleKeywordPage(engine, p, opts, paging, limit, names, visible);
  const queryText = String(p.query);
  let bound: DegradedStageEntry | undefined;
  const rowsRead = engine.searchKeywordPages(queryText, opts, { limit: limit + 1, ...(paging.cursor ? { after: paging.cursor } : { offset: paging.offset }) })
    .catch((e: unknown): SearchResult[] => {
      if (!hasCJK(queryText) || !isTimeout(e)) throw e;
      bound = { stage: 'keyword_candidates_incomplete', reason: 'timeout' };
      return [];
    });
  const [probe, count] = await Promise.all([rowsRead, countKeywordMatches(engine, queryText, opts, KEYWORD_COUNT_TIMEOUT_MS, rowsRead)]);
  const rows = probe.slice(0, limit);
  const start = paging.cursor ? paging.cursor.shown : paging.offset;
  const truncated = probe.length > limit;
  const last = rows[rows.length - 1];
  let next: Record<string, unknown> | undefined;
  if (truncated && last) {
    next = { query: queryText, match: 'keyword' };
    for (const key of CARRIED_PARAMS) {
      const value = carriedParamValue(key, p[key]);
      if (value !== undefined) next[key] = value;
    }
    next.cursor = encodeCursor({ score: last.score, page_id: last.page_id }, start + rows.length, p, names);
  }
  const counted = 'unavailable' in count ? null : count;
  const degraded = counted ? undefined : keywordCountMeta(count, 0).degraded;
  return {
    rows,
    meta: {
      match: 'keyword',
      total: counted ? counted.total : null,
      ...(counted?.capped ? { total_capped: true } : {}),
      truncated,
      shown_from: start + 1,
      shown_to: start + rows.length,
      ...(next ? { next } : {}),
    },
    ...(degraded ? { degraded } : {}),
    ...(bound ? { bound } : {}),
  };
}

/** The visible count's cap (KEYWORD_COUNT_CAP); tests lower it to see a capped count without 10,000 matches. */
let visibleCountCap = KEYWORD_COUNT_CAP;
export function __setVisibleKeywordCountCapForTests(cap?: number): void { visibleCountCap = cap ?? KEYWORD_COUNT_CAP; }

/** One raw batch of the strict statement and the rows the caller can see of it, scored over their readable text. */
function visibleBatch(engine: BrainEngine, query: string, opts: SearchOpts, visible: (rows: SearchResult[]) => Promise<SearchResult[]>): VisibleBatch {
  return async (after, size) => {
    const raw = await engine.searchKeywordPages(query, opts, { limit: size, ...(after ? { after } : {}) });
    return { raw, shown: await rescoreReadable(engine, query, opts, raw, await visible(raw), false, true) };
  };
}

/**
 * The caller's visible keyword rows, read only as deep as `enough` needs (search/visible-keyword-prefix.ts). An
 * exclusion query (its recovery pass reads a second statement) or a batch the settled rule cannot take reads the
 * whole population instead.
 */
export async function visibleKeywordPrefix(engine: BrainEngine, query: string, opts: SearchOpts,
  visible: (rows: SearchResult[], candidateSuperset?: boolean) => Promise<SearchResult[]>, enough: (settled: SearchResult[]) => boolean, need: number): Promise<VisiblePrefix> {
  if (!parseQueryOperators(query).hasExclusions) {
    const prefix = await readVisiblePrefix(visibleBatch(engine, query, opts, rows => visible(rows)), enough, firstVisibleBatch(need));
    if (prefix) return prefix;
  }
  const rows = await visibleKeywordRows(engine, query, opts, visible);
  return { rows, complete: true, seen: rows.length };
}

/** Page the visible population; hidden witnesses never consume a position, and the read stops once the page is settled. */
async function readVisibleKeywordPage(engine: BrainEngine, p: Record<string, unknown>, opts: SearchOpts, paging: SearchPaging, limit: number,
  names: string[] | null, visible: (rows: SearchResult[]) => Promise<SearchResult[]>): Promise<KeywordPage> {
  const start = paging.cursor ? paging.cursor.shown : paging.offset;
  const query = String(p.query);
  let bound: DegradedStageEntry | undefined;
  const see = (rows: SearchResult[], candidateSuperset?: boolean) => candidateSuperset
    ? visible(rows.map(row => ({ ...row, __keywordCandidateSuperset: true })))
    : visible(rows);
  const remainingOf = (rows: SearchResult[]) => paging.cursor
    ? rows.filter(r => r.score < paging.cursor!.score || (r.score === paging.cursor!.score && r.page_id > paging.cursor!.page_id))
    : rows.slice(paging.offset);
  const read = visibleKeywordPrefix(engine, query, opts, see, settled => remainingOf(settled).length > limit, start + limit + 1)
    .catch((e: unknown): VisiblePrefix => {
      // #9936: a CJK candidate statement timeout is a degraded, empty page here as on the local path, never an error.
      if (!hasCJK(query) || !isTimeout(e)) throw e;
      bound = { stage: 'keyword_candidates_incomplete', reason: 'timeout' };
      return { rows: [], complete: true, seen: 0 };
    });
  // The strict count still bounds the reply: a count past its deadline reports unavailable, never the enumerated number.
  const [prefix, counted] = await Promise.all([read, countKeywordMatches(engine, query, opts, KEYWORD_COUNT_TIMEOUT_MS, read)]);
  // A strict count includes pages this caller cannot read, so a cut enumeration reports no count rather than that one. A read
  // that stopped at the page counts the visible rows past it, kept nowhere, to the cap and under the count deadline.
  let total: KeywordCount = bound ? { unavailable: 'timeout' } : 'unavailable' in counted ? counted : { total: prefix.rows.length, capped: false };
  if (!bound && !prefix.complete) {
    total = await countKeywordMatches(engine, query, opts, KEYWORD_COUNT_TIMEOUT_MS, undefined, () => countVisibleFrom(visibleBatch(engine, query, opts, visible), prefix, visibleCountCap));
  }
  if (!('unavailable' in total)) total = { total: Math.min(total.total, visibleCountCap), capped: total.capped || total.total > visibleCountCap };
  const remaining = remainingOf(prefix.rows);
  const rows = remaining.slice(0, limit);
  const truncated = remaining.length > limit;
  const last = rows.at(-1);
  let next: Record<string, unknown> | undefined;
  if (truncated && last) {
    next = { query, match: 'keyword' };
    for (const key of CARRIED_PARAMS) {
      const value = carriedParamValue(key, p[key]);
      if (value !== undefined) next[key] = value;
    }
    next.cursor = encodeCursor({ score: last.score, page_id: last.page_id }, start + rows.length, p, names);
  }
  const degraded = 'unavailable' in total ? keywordCountMeta(total, 0).degraded : undefined;
  return { rows, meta: { match: 'keyword', total: 'unavailable' in total ? null : total.total, ...(!('unavailable' in total) && total.capped ? { total_capped: true } : {}),
    truncated, shown_from: start + 1, shown_to: start + rows.length, ...(next ? { next } : {}) }, ...(degraded ? { degraded } : {}), ...(bound ? { bound } : {}) };
}

/** Bounded statements, exhaustive population: neither a top-K nor a post-filter subtraction can give an exact visible count. */
export async function visibleKeywordRows(engine: BrainEngine, query: string, opts: SearchOpts,
  visible: (rows: SearchResult[], candidateSuperset?: boolean) => Promise<SearchResult[]>): Promise<SearchResult[]> {
  const readVisible = async (searchQuery: string, candidateSuperset = false) => {
    const shown: SearchResult[] = [];
    let after: KeywordPageAfter | undefined;
    for (;;) {
      requestSignal()?.throwIfAborted();
      const batch = await engine.searchKeywordPages(searchQuery, opts, { limit: 256, ...(after ? { after } : {}) });
      // A page's score is re-read over the text this caller can read; a recovered page is scored by the original statement.
      shown.push(...await rescoreReadable(engine, query, opts, batch, await visible(batch, candidateSuperset), candidateSuperset, true));
      if (batch.length < 256) return shown;
      const last = batch.at(-1)!;
      after = { score: last.score, page_id: last.page_id };
    }
  };

  // First retain the original statement's rows. This is the only population
  // an all-readable caller observes, so its raw row bytes, scores and cursor
  // stay identical to the engine result. A second positive-only pass merely
  // recovers redacted pages that an excluded hidden word suppressed.
  const byScore = (rows: SearchResult[]) => rows.sort((a, b) => b.score - a.score || a.page_id - b.page_id);
  const original = byScore(await readVisible(query));
  const parsed = parseQueryOperators(query);
  if (!parsed.hasExclusions) return original;
  // `cleanQuery` keeps AST phrase/OR structure, but it is presentation text;
  // compile it again so candidate FTS has the same quoted phrase semantics as
  // the strict keyword statement.
  const positiveQuery = compilePositiveKeywordQuery(parsed);
  if (!positiveQuery || positiveQuery === query) return original;
  const seen = new Set(original.map(row => row.page_id));
  const recovered = await readVisible(positiveQuery, true);
  const additions = recovered.filter(row => !seen.has(row.page_id));
  if (!additions.length) return original;
  return byScore([...original, ...additions]);
}

/** Recompile AST positives without the original negative operator suffix. */
function compilePositiveKeywordQuery(parsed: ReturnType<typeof parseQueryOperators>): string {
  const positiveRaw = parsed.alternatives.map(branch => branch.map(node => node.kind === 'phrase' ? `"${node.text}"` : node.text).join(' ')).join(' OR ');
  return parseQueryOperators(positiveRaw).compiledWebsearchQuery || positiveRaw;
}

/** Bounded statements, exhaustive population: neither a top-K nor a post-filter subtraction can give an exact visible count. */
export async function visibleKeywordCount(ctx: OperationContext, query: string, types: string[] | undefined, opts: SearchOpts,
  searchDone?: Promise<unknown>): Promise<KeywordCount> {
  if (!readsAsRemote(ctx)) return startKeywordCount(ctx.engine, query, types, opts, searchDone);
  try {
    const expanded = types ? (await expandEngineTypeFilters(ctx.engine, { types, ...opts })).types : undefined;
    if (expanded?.length === 0) return { total: 0, capped: false };
    const countOpts = { ...opts, ...(expanded ? { types: expanded } : {}) };
    const started = performance.now();
    if (searchDone && hasCJK(query)) await searchDone.then(() => {}, () => {});
    const waitMs = Math.max(KEYWORD_COUNT_TIMEOUT_MS - (performance.now() - started), KEYWORD_COUNT_GRACE_MS);
    return await countKeywordMatches(ctx.engine, query, countOpts, waitMs, searchDone, async () => {
      // The strict count runs beside the visible enumeration, so its deadline reports as it does locally. Without
      // an exclusion, no strict match means no visible match; an exclusion can hide a match the strict count dropped.
      const see = (rows: SearchResult[], candidateSuperset?: boolean) =>
        withoutHiddenCitationHits(ctx, { query, match: 'keyword', __keywordOpts: countOpts, ...(candidateSuperset ? { __keywordCandidateSuperset: true } : {}) }, rows);
      // Counted, not kept, and only until the count passes its cap; an exclusion's recovery pass still reads the whole population.
      const visibleTotal = parseQueryOperators(query).hasExclusions
        ? visibleKeywordRows(ctx.engine, query, countOpts, see).then(rows => rows.length)
        : countVisibleFrom(visibleBatch(ctx.engine, query, countOpts, rows => see(rows)), { seen: 0 }, visibleCountCap);
      const [strict, rows] = await Promise.allSettled([Promise.resolve().then(() => ctx.engine.countKeywordPages(query, countOpts)), visibleTotal]);
      if (strict.status === 'fulfilled' && strict.value === 0 && !parseQueryOperators(query).hasExclusions) return 0;
      const failures = [strict, rows].flatMap(r => r.status === 'rejected' ? [r.reason] : []);
      if (failures.length) throw failures.find(isTimeout) ?? failures[0];
      return (rows as PromiseFulfilledResult<number>).value;
    });
  } catch (error) {
    return { unavailable: requestSignal()?.aborted || isTimeout(error) ? 'timeout' : 'error' };
  }
}

/**
 * Keyword-only search's read bounds. Either cut (the Postgres rank bound, or
 * #9936's CJK read running under the hybrid arm's deadline, #5989) reports
 * keyword_candidates_incomplete through onBound instead of an error.
 */
export async function keywordOnlyBounds(engine: BrainEngine, query: string, onBound: (bound: DegradedStageEntry) => void, load: <T>(work: () => Promise<T>) => Promise<T> = work => work()): Promise<Pick<SearchOpts, 'cjkKeyword' | 'onKeywordIncomplete'>> {
  const onKeywordIncomplete: SearchOpts['onKeywordIncomplete'] = reason => onBound({ stage: 'keyword_candidates_incomplete', reason });
  if (!hasCJK(query)) return { onKeywordIncomplete };
  const deadlineMs = resolveCjkKeywordDeadlineMs(await load(() => loadConfigWithEngine(engine).catch(() => null)));
  return { onKeywordIncomplete, cjkKeyword: { deadlineMs, onMeta: m => { if (m.incomplete) onBound({ stage: 'keyword_candidates_incomplete', reason: m.reason }); } } };
}

/**
 * Enumeration is separate from evidence: every enumerated page keeps its row
 * in order. A page whose text did not fit the evidence budget (or could not
 * be read for it) comes back without text and with `evidence_omitted: true`.
 */
export function keepEnumeratedRows<T extends SearchResult>(enumerated: SearchResult[], delivered: T[]): Array<T | SearchResult> {
  const byPage = new Map(delivered.map(r => [r.page_id, r]));
  return enumerated.map(r => byPage.get(r.page_id) ?? { ...r, chunk_text: '', evidence_omitted: true });
}

/**
 * The model-visible line after the rows (null when the call carries no
 * count): which set the rows are, which set the count covers, and the next
 * call. Reads only `_meta.retrieval` keys this module writes.
 */
export function searchCountLine(rows: unknown, retrieval: unknown, tool = 'search'): string | null {
  if (retrieval === null || typeof retrieval !== 'object') return null;
  const r = retrieval as Record<string, unknown>;
  const reason = countUnavailableReason(r) === 'timeout' ? 'timed out' : 'failed';
  if (r.match === 'keyword') {
    const names = Array.isArray(r.match_names) && r.match_names.length > 1
      ? ` for any of this entity's names (${(r.match_names as string[]).map(n => `"${n}"`).join(', ')})` : '';
    const total = typeof r.total === 'number'
      ? `Keyword matches${names}: ${countWords(r.total, r.total_capped === true)}`
      : `Keyword match count unavailable (${reason}; not a count of zero)`;
    const omitted = Array.isArray(rows) ? rows.filter(x => (x as { evidence_omitted?: unknown })?.evidence_omitted === true).length : 0;
    const shown = Number(r.shown_to) < Number(r.shown_from) ? 'none on this page' : `showing ${r.shown_from}-${r.shown_to}, keyword-score order`;
    return `[gbrain search] ${total}; ${shown}.`
      + (omitted ? ` ${omitted} row(s) have evidence_omitted: true (text did not fit token_budget; read with get_page).` : '')
      + (r.next ? ` More: call search with next = ${JSON.stringify(r.next)}` : ' No more keyword matches.');
  }
  if (!('keyword_total' in r)) return null;
  const count = typeof r.keyword_total === 'number'
    ? `Keyword matches: ${countWords(r.keyword_total, r.keyword_total_capped === true)} (pages matching the query's keywords, not a count of these rows)`
    : `Keyword match count unavailable (${reason}; not a count of zero)`;
  const unlisted = Array.isArray(r.keyword_unlisted_filters) && r.keyword_unlisted_filters.length
    ? ` That listing ignores ${(r.keyword_unlisted_filters as string[]).join(', ')}, so it also holds pages this count left out.` : '';
  return `[gbrain search] Rows are a ranked top-K, not proof of coverage. ${count}. List every keyword match with ${tool === 'search' ? '' : 'the search tool and '}match: "keyword".${unlisted}`;
}
