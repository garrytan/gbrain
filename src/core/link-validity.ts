/**
 * Temporal typed edges: relation semantics, relationship state and the one
 * liveness predicate every semantic graph reader uses.
 *
 * Model (docs/guides/temporal-edges.md):
 * - A relationship is (from_page_id, to_page_id, link_type). Its evidence is
 *   every `links` row for it (assertions, each with a tense) plus every
 *   `link_transitions` row (dated start/end statements).
 * - `buildRelationshipState` turns that evidence into stints. It reads only the
 *   evidence, never arrival order, so any ingestion order yields the same state.
 * - `link_relationships` stores the state per read scope; readers filter with
 *   `relationshipFilterSql`, a primary-key probe. A relationship with no state
 *   row reads as live, so a lagging projection never hides an edge.
 * - `closeContradiction` is the date arithmetic applied after something (an LLM
 *   verdict, a declared single-value relation) says two relationships cannot
 *   both hold. It never invents dates.
 *
 * Pure module except the SQL fragment builders; no engine imports.
 */
import type { PageReadScope } from './types.ts';
import { currentCallerAccess, privatePagesFilterForCaller, remoteReadFloorSql, withoutCallerAccess } from './search/private-visibility.ts';

export type RelationSemantics = 'state' | 'event' | 'reference';
export type TransitionKind = 'start' | 'end';
export type TransitionProducer = 'timeline' | 'explicit' | 'frontmatter' | 'manual' | 'inline' | 'dream';
export type DatePrecision = 'day' | 'month' | 'year';
export type AssertionTense = 'present' | 'past';
export type RelationshipStatus = 'live' | 'ended' | 'ended_unknown_date' | 'not_started' | 'disputed' | 'event';
export type EdgeStatusFilter = 'live' | 'ended' | 'all';
export type RelationshipScope = 'all' | 'world';

/**
 * State relations can end; event relations happened on a date and stay true
 * afterwards; everything else is a plain reference with no temporal state.
 * Open-loop edges (owes_to, awaiting_reply_from) keep their own lifecycle in
 * open_loops, so they are references here.
 */
export const RELATION_SEMANTICS: Readonly<Record<string, RelationSemantics>> = {
  works_at: 'state',
  advises: 'state',
  yc_partner: 'state',
  founded: 'event',
  invested_in: 'event',
  led_round: 'event',
  attended: 'event',
  discussed_in: 'event',
  cited: 'event',
};

/**
 * Pack-declared semantics (`link_types[].temporal`) layered over the built-in
 * table; a pack declaration wins for its type. Set by
 * `primeRelationSemantics` (link-semantics-pack.ts) at write entry points.
 */
let packSemantics: ReadonlyMap<string, 'state' | 'event'> = new Map();

export function setPackRelationSemantics(semantics: ReadonlyMap<string, 'state' | 'event'>): void {
  packSemantics = semantics;
}

/**
 * Relation types that record when something takes effect rather than a
 * relationship that starts and ends: their edges are never hidden for not
 * having started (or for falling outside a `during` window). Status reads
 * still report `not_started` and the stints; only filtering treats them like
 * reference edges (never part of an `ended` read). docs/guides/temporal-edges.md.
 */
export const LIVENESS_EXEMPT_LINK_TYPES: readonly string[] = Object.freeze(['amends']);

const livenessExemptSql = `lr.link_type <> ALL(ARRAY[${LIVENESS_EXEMPT_LINK_TYPES.map(t => `'${t}'`).join(', ')}]::text[])`;

export function relationSemantics(linkType: string | null | undefined): RelationSemantics {
  if (!linkType) return 'reference';
  return packSemantics.get(linkType) ?? RELATION_SEMANTICS[linkType] ?? 'reference';
}

export function isTemporalLinkType(linkType: string | null | undefined): boolean {
  return relationSemantics(linkType) !== 'reference';
}

/** Every relation type with temporal state: the built-in table plus pack declarations. */
export function temporalLinkTypes(): string[] {
  return [...new Set([...Object.keys(RELATION_SEMANTICS), ...packSemantics.keys()])].filter(isTemporalLinkType).sort();
}

// ─── Dates ───────────────────────────────────────────────────────────────

const DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/**
 * Normalize a full or partial calendar date. `2021` → 2021-01-01 (year),
 * `2021-04` → 2021-04-01 (month), `2021-04-09` → itself (day). Rejects
 * impossible dates (2021-02-30) and anything else.
 */
export function normalizePartialDate(raw: string | null | undefined): { date: string; precision: DatePrecision } | null {
  if (typeof raw !== 'string') return null;
  const m = DATE_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = m[2] === undefined ? 1 : Number(m[2]);
  const day = m[3] === undefined ? 1 : Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  const date = `${m[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { date, precision: m[3] !== undefined ? 'day' : m[2] !== undefined ? 'month' : 'year' };
}

/** Strict YYYY-MM-DD (op params). */
export function isCalendarDate(raw: unknown): raw is string {
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) && normalizePartialDate(raw)?.date === raw;
}

/** Today's date in UTC, the reference "now" for liveness. */
export function utcToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Date column values arrive as Date (PGLite) or string (postgres.js); normalize to YYYY-MM-DD. */
export function dateKey(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

// ─── Relationship state ──────────────────────────────────────────────────

/** A half-open stint [from, until). NULL bound = unbounded. */
export interface Stint { from: string | null; until: string | null }

export interface AssertionEvidence {
  tense: AssertionTense;
  /** Page that asserts it (origin_page_id, else from_page_id). */
  originPageId: number | null;
}

export interface TransitionEvidence {
  kind: TransitionKind;
  occurredOn: string;
  producer: TransitionProducer;
  originPageId: number | null;
}

export interface RelationshipState {
  semantics: Exclude<RelationSemantics, 'reference'>;
  stints: Stint[];
  firstStart: string | null;
  lastStart: string | null;
  lastEnd: string | null;
  undatedPresent: number;
  undatedPast: number;
  disputed: boolean;
  /** Present-tense assertions that a later dated end overrides. */
  staleAssertions: number;
  /**
   * The last end is an upper bound: only an inferred closure (producer `dream`, the nightly check's date arithmetic)
   * dates it, so the relationship ended on or before `lastEnd`, not on it.
   */
  lastEndUpperBound: boolean;
}

/**
 * Turn a relationship's evidence into stints.
 *
 * State relations:
 * 1. Dated transitions collapse to one event per (kind, date), sorted by date
 *    with an end before a start on the same day.
 * 2. A start opens a stint when none is open (a second start, e.g. a promotion,
 *    is absorbed). An end closes the open stint; an end with no open stint
 *    closes an implicit stint (-inf, end) only when no stint exists yet, so
 *    repeated unmatched ends collapse to the first.
 * 3. Undated present assertions: with no dated events they form (-inf, inf);
 *    if the last event is a start its stint stays open; if the last event is an
 *    end they do not reopen it (dated evidence beats undated) and count as
 *    stale assertions.
 * 4. Undated past assertions with no dated events: no undated present →
 *    ended at an unknown date (no stints); undated present from another origin
 *    → disputed (kept live, flagged). With a dated start and no dated end, past
 *    assertions never close the stint: only a dated end does.
 * 5. An inferred end (producer `dream`: the nightly check closed the stint on the date a conflicting
 *    relationship started) is an upper bound. An explicit end of the same stint replaces it, earlier or later.
 * Event relations: [earliest dated occurrence, inf), or (-inf, inf) undated.
 */
export function buildRelationshipState(
  semantics: Exclude<RelationSemantics, 'reference'>,
  assertions: readonly AssertionEvidence[],
  transitions: readonly TransitionEvidence[],
): RelationshipState {
  const undatedPresent = assertions.filter(a => a.tense === 'present').length;
  const undatedPast = assertions.filter(a => a.tense === 'past').length;
  const events = semantics === 'state' ? withoutOverriddenInferredEnds(dedupeEvents(transitions)) : dedupeEvents(transitions);
  const starts = events.filter(e => e.kind === 'start').map(e => e.date);
  const ends = events.filter(e => e.kind === 'end');
  const lastEnd = ends.at(-1) ?? null;
  const base = {
    semantics,
    firstStart: starts[0] ?? null,
    lastStart: starts.length ? starts[starts.length - 1] : null,
    lastEnd: lastEnd?.date ?? null,
    lastEndUpperBound: lastEnd?.inferred === true,
    undatedPresent,
    undatedPast,
  };

  if (semantics === 'event') {
    const first = events.length ? events[0].date : null;
    return { ...base, lastEndUpperBound: false, stints: [{ from: first, until: null }], disputed: false, staleAssertions: 0 };
  }

  if (events.length === 0) {
    if (undatedPresent > 0) {
      return { ...base, stints: [{ from: null, until: null }], disputed: pastFromOtherOrigin(assertions), staleAssertions: 0 };
    }
    // Only past-tense assertions (or no evidence at all): ended, date unknown.
    return { ...base, stints: [], disputed: false, staleAssertions: 0 };
  }

  const stints: Stint[] = [];
  let open: Stint | null = null;
  for (const e of events) {
    if (e.kind === 'start') {
      if (!open) { open = { from: e.date, until: null }; stints.push(open); }
    } else if (open) {
      open.until = e.date;
      open = null;
    } else if (stints.length === 0) {
      stints.push({ from: null, until: e.date });
    }
  }
  const lastEvent = events[events.length - 1];
  const staleAssertions = lastEvent.kind === 'end' ? undatedPresent : 0;
  let disputed = false;
  // A dated start stays open until a dated end: past-tense prose alone never
  // closes it (a promotion or "has worked at" reads as past). Present and past
  // assertions from different pages flag the relationship as disputed.
  if (open && undatedPast > 0 && undatedPresent > 0) disputed = pastFromOtherOrigin(assertions);
  return { ...base, stints: mergeStints(stints), disputed, staleAssertions };
}

function pastFromOtherOrigin(assertions: readonly AssertionEvidence[]): boolean {
  const presentOrigins = new Set(assertions.filter(a => a.tense === 'present').map(a => a.originPageId));
  return assertions.some(a => a.tense === 'past' && !presentOrigins.has(a.originPageId));
}

interface StateEvent { kind: TransitionKind; date: string; inferred: boolean }

/** One event per (kind, date); an end is inferred only when every transition behind it is a `dream` closure. */
function dedupeEvents(transitions: readonly TransitionEvidence[]): StateEvent[] {
  const byKey = new Map<string, StateEvent>();
  for (const t of transitions) {
    const date = dateKey(t.occurredOn);
    if (!date) continue;
    const key = `${t.kind}:${date}`;
    const inferred = t.kind === 'end' && t.producer === 'dream';
    const seen = byKey.get(key);
    if (seen) seen.inferred &&= inferred;
    else byKey.set(key, { kind: t.kind, date, inferred });
  }
  return [...byKey.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind === b.kind ? 0 : a.kind === 'end' ? -1 : 1);
}

/**
 * Drops an inferred end when an explicit end closes the same stint: the explicit date is when it ended, the inferred
 * one only bounds it. Stints are assigned in replay order (an end sorts before a start on the same day, so a same-day
 * end and rejoin end the old stint): an end belongs to the stint the last start before it opened, or to the implicit
 * stint before the first start.
 */
function withoutOverriddenInferredEnds(events: StateEvent[]): StateEvent[] {
  const stintOf = new Map<StateEvent, number>();
  let stint = 0;
  for (const e of events) {
    if (e.kind === 'start') stint++;
    else stintOf.set(e, stint);
  }
  const explicit = new Set([...stintOf].filter(([e]) => !e.inferred).map(([, s]) => s));
  return events.filter(e => !(e.kind === 'end' && e.inferred && explicit.has(stintOf.get(e)!)));
}

/** Merge touching/overlapping stints and drop empty ones (until <= from). */
function mergeStints(stints: Stint[]): Stint[] {
  const valid = stints.filter(s => !(s.from && s.until && s.until <= s.from));
  const sorted = [...valid].sort((a, b) => (a.from ?? '') < (b.from ?? '') ? -1 : (a.from ?? '') > (b.from ?? '') ? 1 : 0);
  const out: Stint[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev && (prev.until === null || (s.from !== null && prev.until >= s.from))) {
      if (prev.until !== null && (s.until === null || s.until > prev.until)) prev.until = s.until;
      continue;
    }
    out.push({ ...s });
  }
  return out;
}

export function stintCovers(s: Stint, date: string): boolean {
  return (s.from === null || s.from <= date) && (s.until === null || date < s.until);
}

/** Status of a relationship at `date` (default today, UTC). */
export function statusAt(state: Pick<RelationshipState, 'semantics' | 'stints' | 'disputed' | 'undatedPast'>, date: string = utcToday()): RelationshipStatus {
  if (state.stints.some(s => stintCovers(s, date))) {
    if (state.semantics === 'event') return 'event';
    return state.disputed ? 'disputed' : 'live';
  }
  if (state.stints.length === 0) return state.semantics === 'event' ? 'not_started' : 'ended_unknown_date';
  if (state.stints.every(s => s.from !== null && s.from > date)) return 'not_started';
  return 'ended';
}

// ─── Multirange text form ────────────────────────────────────────────────

/** Postgres datemultirange literal: '{[2021-04-01,2025-03-01),[2026-01-01,)}', '{}' when empty. */
export function stintsToMultirange(stints: readonly Stint[]): string {
  return `{${stints.map(s => `${s.from === null ? '(' : '['}${s.from ?? ''},${s.until ?? ''})`).join(',')}}`;
}

/** Parse a datemultirange text value back into stints (both engines return the canonical text form). */
export function parseMultirange(text: unknown): Stint[] {
  if (typeof text !== 'string') return [];
  const out: Stint[] = [];
  for (const m of text.matchAll(/([[(])([^,\])]*),([^,\])]*)([\])])/g)) {
    let from: string | null = m[2] ? m[2].replace(/"/g, '') : null;
    let until: string | null = m[3] ? m[3].replace(/"/g, '') : null;
    if (from === '-infinity') from = null;
    if (until === 'infinity') until = null;
    out.push({ from, until });
  }
  return out;
}

// ─── Contradiction closing (pure date arithmetic) ────────────────────────

export interface ContradictionSide {
  /** Relationship-specific dated start (latest), or null when unknown. */
  lastStart: string | null;
  stints: readonly Stint[];
  /** When the brain first recorded this relationship. */
  recordedAt: string | Date | null;
}

export type ContradictionOutcome =
  | { action: 'close'; side: 'a' | 'b'; closeDate: string; bornClosed: boolean }
  | { action: 'none'; reason: 'undated_unresolved' | 'ambiguous_same_date' | 'already_disjoint' };

/**
 * Given two state relationships that cannot both hold, end the one that
 * started earlier at the date the other started. Dates come only from each
 * relationship's own dated start; page dates and ingestion time never count.
 * The arithmetic is symmetric in valid time, so arrival order cannot change
 * the result; `bornClosed` labels the case where the relationship being ended
 * is the one recorded later (out-of-order arrival).
 */
export function closeContradiction(a: ContradictionSide, b: ContradictionSide): ContradictionOutcome {
  const da = dateKey(a.lastStart);
  const db = dateKey(b.lastStart);
  if (!da || !db) return { action: 'none', reason: 'undated_unresolved' };
  if (da === db) return { action: 'none', reason: 'ambiguous_same_date' };
  const [older, newer, olderSide] = da < db ? [a, db, 'a' as const] : [b, da, 'b' as const];
  const olderCurrent = older.stints[older.stints.length - 1];
  if (!olderCurrent || (olderCurrent.until !== null && olderCurrent.until <= newer)) {
    return { action: 'none', reason: 'already_disjoint' };
  }
  const recordedOlder = recordedMs(older.recordedAt);
  const recordedNewer = recordedMs((olderSide === 'a' ? b : a).recordedAt);
  return { action: 'close', side: olderSide, closeDate: newer, bornClosed: recordedOlder > recordedNewer };
}

function recordedMs(v: string | Date | null): number {
  if (v == null) return 0;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

// ─── SQL ─────────────────────────────────────────────────────────────────

/** Link reads that may apply a temporal edge policy. `temporal` absent = every edge, unannotated (reference consumers). */
export interface LinkReadScope extends PageReadScope {
  temporal?: EdgeTemporalOpts;
  /** Opt-in keyset page (get_links / get_backlinks ops); unset reads every row, as internal callers need. */
  page?: LinkReadPage;
}

/**
 * A keyset page of `getLinks` / `getBacklinks` rows in `links.id` order. Each
 * row then carries `link_id` (the keyset). Every filter runs in SQL so a LIMIT
 * counts only rows the caller can be shown.
 */
export interface LinkReadPage {
  /** Only rows with links.id above this. */
  afterId?: number;
  /** Only rows with links.id at or below this. */
  throughId?: number;
  limit?: number;
  linkType?: string;
  /** Only rows whose from page has `type` (stored, `untyped` for none, or a stored alias `aliases[i]` that source `aliasSources[i]` maps to it). */
  fromType?: { type: string; aliasSources: string[]; aliases: string[] };
  /** Keep the rows that match the temporal policy, or only the rows it hides. */
  relationship?: { policy: EdgeTemporalOpts; keep: 'match' | 'hidden' };
  /** Context longer than this is cut, ending in an ellipsis. */
  contextChars?: number;
  /** Count the rows in SQL instead of returning them: the read returns one row whose `link_total` is the count. */
  count?: boolean;
}

export interface EdgeTemporalOpts {
  /** live (default), ended, or all. */
  status?: EdgeStatusFilter;
  /** Valid-time reference day, YYYY-MM-DD; default today (UTC). */
  asOf?: string;
  /** Overlap window [from, until) — "during 2022" is ['2022-01-01','2023-01-01']. */
  during?: { from: string; until: string };
  /** Exclude evidence from private origins (remote callers). */
  excludePrivate?: boolean;
  /** Read policy off (graph.edge_validity=off): no filtering. */
  disabled?: boolean;
}

const MAX_EXCLUSIVE_END = '10000-01-01';

function compareIsoDate(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SQL literal for a validated YYYY-MM-DD date (or exclusive 10000-01-01 upper bound; never user free text). */
function dateLiteral(date: string): string {
  if (date !== MAX_EXCLUSIVE_END && !isCalendarDate(date)) throw new TypeError(`temporal edge filter: invalid date ${JSON.stringify(date)}`);
  return `DATE '${date}'`;
}

/**
 * The join of a `link_relationships` alias to a `links` alias on the edge's pages and type, a primary-key probe.
 *
 * `to_page_id` is compared as a one-value range on purpose. As a plain equality the probe also matches
 * `link_relationships_to_idx` (to_page_id, link_type, scope), which the planner prefers as the smaller index and which
 * cannot seek on `from_page_id`: every edge into a page then re-reads all of that page's relationships of the type
 * (3,220 backlinks: 406k of the read's 429k buffers). The range keeps `to_page_id` a bound on the primary key and makes
 * the reverse index look as wide as it is.
 */
export function relationshipKeySql(relAlias: string, linkAlias: string): string {
  return `${relAlias}.from_page_id = ${linkAlias}.from_page_id
      AND ${relAlias}.to_page_id BETWEEN ${linkAlias}.to_page_id AND ${linkAlias}.to_page_id
      AND ${relAlias}.link_type = ${linkAlias}.link_type`;
}

/**
 * WHERE-clause fragment for a `links` row alias. Returns `TRUE` when no
 * filtering applies. Dates are validated and inlined as literals so the
 * fragment composes into statements with any parameter numbering.
 *
 * A row passes when its relationship has no state row (reference type, or not
 * yet refreshed), its type is liveness-exempt (outside `ended` reads), or its
 * state row matches the requested status.
 *
 * With `excludePrivate` each EXISTS ends in OFFSET 0, so it stays a per-row subquery with its own plan. Pulled up into
 * the join tree, its index is chosen against the whole statement's cost, and next to a remote read's privacy terms the
 * reverse index is inside the planner's 1% cost tie. Other reads keep the pull-up, which can read a page's state rows
 * once for all of its links.
 */
export function relationshipFilterSql(linkAlias: string, opts: EdgeTemporalOpts = {}): string {
  const status = opts.status ?? 'live';
  if (opts.disabled || (status === 'all' && !opts.during)) return 'TRUE';
  const scope = opts.excludePrivate ? 'world' : 'all';
  const day = opts.asOf ? dateLiteral(opts.asOf) : `(now() AT TIME ZONE 'UTC')::date`;
  const probe = `${relationshipKeySql('lr', linkAlias)} AND lr.scope = '${scope}'`;
  const fence = opts.excludePrivate ? ' OFFSET 0' : '';
  if (opts.during) {
    const range = `daterange(${dateLiteral(opts.during.from)}, ${dateLiteral(opts.during.until)})`;
    return `NOT EXISTS (SELECT 1 FROM link_relationships lr WHERE ${probe} AND ${livenessExemptSql} AND NOT (lr.valid_ranges && ${range})${fence})`;
  }
  if (status === 'ended') {
    return `EXISTS (SELECT 1 FROM link_relationships lr WHERE ${probe} AND lr.semantics = 'state'
      AND NOT (lr.valid_ranges @> ${day}) AND (lr.first_start IS NULL OR lr.first_start <= ${day})${fence})`;
  }
  const disputedClause = opts.asOf ? ' OR lr.disputed' : '';
  return `NOT EXISTS (SELECT 1 FROM link_relationships lr WHERE ${probe} AND ${livenessExemptSql} AND (NOT (lr.valid_ranges @> ${day})${disputedClause})${fence})`;
}

export interface CutoffRelationshipFilterOpts extends EdgeTemporalOpts {
  beforeDate?: string;
  beforeDateInclusive?: boolean;
  /** Visibility SQL predicate for origin pages when `excludePrivate` is true (defaults to world floor matching `link_relationships.scope = 'world'`). */
  originPublicFilter?: (alias: string) => string;
}

function worldOriginFilterSql(alias: string): string {
  return withoutCallerAccess(() => remoteReadFloorSql(alias));
}

/**
 * Cutoff-aware counterpart to `relationshipFilterSql`.
 * Uses the cached `link_relationships` row only when the caller visibility predicate matches the cached
 * `scope` (`'all'` or `'world'`) AND no post-cutoff assertion or transition touches the relationship.
 * Otherwise evaluates pre-cutoff `links` + `link_transitions` evidence directly with 1-to-1 parity to
 * `buildRelationshipState` + `statusAt` + `edgeMatchesTemporal`.
 */
export function temporalRelationshipFilterSql(
  linkAlias: string,
  opts: CutoffRelationshipFilterOpts,
  params: unknown[],
): string {
  const status = opts.status ?? 'live';
  const normalizedBeforeDate = opts.beforeDate !== undefined
    ? normalizeStrictUtcTimestamp(opts.beforeDate, 'beforeDate')
    : undefined;
  const hasCutoff = normalizedBeforeDate !== undefined;
  const originPublic = opts.originPublicFilter ?? worldOriginFilterSql;
  const isWorldEquivalent = (fn: ((alias: string) => string) | undefined): boolean => {
    if (fn === undefined || fn === worldOriginFilterSql) return true;
    if (fn === privatePagesFilterForCaller) {
      const access = currentCallerAccess();
      return !access.owner && !access.lineage && !access.labelledOnly
        && !access.ownerReadsRestricted && !access.ownerReads
        && access.hidePrivate
        && access.identity.length === 0
        && access.audienceIdentities.length === 0
        && access.privateReadableSources.length === 0
        && access.folderCoverage.length === 0;
    }
    return fn('o') === worldOriginFilterSql('o');
  };
  const customOriginPolicy = Boolean(opts.excludePrivate && !isWorldEquivalent(opts.originPublicFilter));
  const priv = (a: string) => opts.excludePrivate ? ` AND ${originPublic(a)}` : '';

  let cutoffParam = '';
  let op = '<';
  if (hasCutoff) {
    params.push(normalizedBeforeDate);
    cutoffParam = `$${params.length}::text::timestamptz`;
    op = opts.beforeDateInclusive ? '<=' : '<';
  }
  const preOriginTime = (a: string) => hasCutoff
    ? `COALESCE(${a}.effective_date, ${a}.updated_at, ${a}.created_at) ${op} ${cutoffParam}`
    : 'TRUE';
  const outerOriginVisible = `EXISTS (
    SELECT 1 FROM pages l_from
    JOIN pages l_orig ON l_orig.id = COALESCE(${linkAlias}.origin_page_id, ${linkAlias}.from_page_id)
    WHERE l_from.id = ${linkAlias}.from_page_id
      AND l_from.deleted_at IS NULL
      AND l_orig.deleted_at IS NULL${priv('l_orig')}
      AND ${preOriginTime('l_orig')}
  )`;

  if (opts.disabled || (status === 'all' && !opts.during)) {
    return hasCutoff || customOriginPolicy ? outerOriginVisible : 'TRUE';
  }
  if (!hasCutoff && !customOriginPolicy) {
    return relationshipFilterSql(linkAlias, opts);
  }

  const day = opts.asOf
    ? dateLiteral(opts.asOf)
    : hasCutoff
      ? `((${cutoffParam}${opts.beforeDateInclusive ? '' : " - interval '1 microsecond'"}) AT TIME ZONE 'UTC')::date`
      : `(now() AT TIME ZONE 'UTC')::date`;
  const scope = opts.excludePrivate ? 'world' : 'all';
  const canUseCachedScope = hasCutoff && !customOriginPolicy;
  const probe = `lr.from_page_id = ${linkAlias}.from_page_id AND lr.to_page_id = ${linkAlias}.to_page_id AND lr.link_type = ${linkAlias}.link_type AND lr.scope = '${scope}'`;
  const fastSql = (opts.asOf || opts.during)
    ? relationshipFilterSql(linkAlias, opts)
    : status === 'ended'
      ? `EXISTS (SELECT 1 FROM link_relationships lr WHERE ${probe} AND lr.semantics = 'state' AND NOT (lr.valid_ranges @> ${day}) AND (lr.first_start IS NULL OR lr.first_start <= ${day}))`
      : `NOT EXISTS (SELECT 1 FROM link_relationships lr WHERE ${probe} AND ${livenessExemptSql} AND (NOT (lr.valid_ranges @> ${day}) OR lr.disputed))`;

  const relMatch = (t: string) => `${t}.from_page_id = ${linkAlias}.from_page_id AND ${t}.to_page_id = ${linkAlias}.to_page_id AND ${t}.link_type = ${linkAlias}.link_type`;
  const allTemporalTypes = temporalLinkTypes();
  let exemptParam = '';
  if (opts.during || status !== 'ended') {
    params.push([...LIVENESS_EXEMPT_LINK_TYPES]);
    exemptParam = `$${params.length}::text[]`;
  }
  params.push(allTemporalTypes.filter(t => relationSemantics(t) === 'state'));
  const stateParam = `$${params.length}::text[]`;
  params.push(allTemporalTypes.filter(t => relationSemantics(t) === 'event'));
  const eventParam = `$${params.length}::text[]`;

  const preTransTime = hasCutoff
    ? `CASE WHEN ct.origin_page_id IS NULL THEN (ct.created_at ${op} ${cutoffParam}) ELSE (${preOriginTime('cto')}) END`
    : 'TRUE';

  const effectiveSemanticsSql = `COALESCE(
    (SELECT lr_sem.semantics FROM link_relationships lr_sem
      WHERE lr_sem.from_page_id = ${linkAlias}.from_page_id
        AND lr_sem.to_page_id = ${linkAlias}.to_page_id
        AND lr_sem.link_type = ${linkAlias}.link_type
        AND lr_sem.scope = '${scope}'
      LIMIT 1),
    (SELECT lr_sem2.semantics FROM link_relationships lr_sem2
      WHERE lr_sem2.from_page_id = ${linkAlias}.from_page_id
        AND lr_sem2.to_page_id = ${linkAlias}.to_page_id
        AND lr_sem2.link_type = ${linkAlias}.link_type
      LIMIT 1),
    CASE
      WHEN ${linkAlias}.link_type = ANY(${stateParam}) THEN 'state'
      WHEN ${linkAlias}.link_type = ANY(${eventParam}) THEN 'event'
      ELSE 'reference'
    END
  )`;

  const hasPreAssertion = `EXISTS (SELECT 1 FROM all_a WHERE is_pre)`;
  const hasPrePresentAssertion = `EXISTS (SELECT 1 FROM all_a WHERE is_pre AND tense = 'present')`;
  const pastFromOtherOriginSql = `EXISTS (
    SELECT 1 FROM all_a p
    WHERE p.is_pre AND p.tense = 'past'
      AND NOT EXISTS (SELECT 1 FROM all_a q WHERE q.is_pre AND q.tense = 'present' AND q.orig_id = p.orig_id)
  )`;
  const hasAnyEvent = `EXISTS (SELECT 1 FROM vis_t)`;
  const hasAnyStart = `EXISTS (SELECT 1 FROM vis_t WHERE kind = 'start')`;
  const hasStartLe = (d: string) => `EXISTS (SELECT 1 FROM vis_t WHERE kind = 'start' AND occurred_on <= ${d})`;
  const hasEffectiveEventLe = (d: string) => `EXISTS (SELECT 1 FROM vis_t WHERE occurred_on <= ${d})`;
  const lastEffectiveKindLe = (d: string) => `(SELECT kind FROM vis_t WHERE occurred_on <= ${d} ORDER BY occurred_on DESC, CASE WHEN kind = 'start' THEN 1 ELSE 0 END DESC LIMIT 1)`;
  const firstEffectiveKindAll = `(SELECT kind FROM vis_t ORDER BY occurred_on ASC, CASE WHEN kind = 'end' THEN 0 ELSE 1 END ASC LIMIT 1)`;
  const lastEffectiveKindAll = `(SELECT kind FROM vis_t ORDER BY occurred_on DESC, CASE WHEN kind = 'start' THEN 1 ELSE 0 END DESC LIMIT 1)`;
  const stateCovers = (d: string) => `(CASE WHEN ${hasAnyEvent}
    THEN CASE WHEN ${hasEffectiveEventLe(d)} THEN ${lastEffectiveKindLe(d)} = 'start' ELSE ${firstEffectiveKindAll} = 'end' END
    ELSE (NOT ${hasPreAssertion} OR ${hasPrePresentAssertion})
  END)`;
  const stateDisputed = `(${hasPrePresentAssertion} AND ${pastFromOtherOriginSql} AND (NOT ${hasAnyEvent} OR ${lastEffectiveKindAll} = 'start'))`;
  const hideDisputed = Boolean(opts.asOf || hasCutoff);

  let preSql: string;
  if (opts.during) {
    const fromDay = dateLiteral(opts.during.from);
    const untilDay = dateLiteral(opts.during.until);
    const stateStartsInWindow = `EXISTS (SELECT 1 FROM vis_t WHERE kind = 'start' AND occurred_on >= ${fromDay} AND occurred_on < ${untilDay})`;
    const eventOverlapsWindow = `(NOT ${hasAnyEvent} OR EXISTS (SELECT 1 FROM vis_t WHERE occurred_on < ${untilDay}))`;
    preSql = `(${linkAlias}.link_type = ANY(${exemptParam})
      OR sem.kind = 'reference'
      OR (sem.kind = 'event' AND ${eventOverlapsWindow})
      OR (sem.kind = 'state' AND (${stateCovers(fromDay)} OR ${stateStartsInWindow})))`;
  } else if (status === 'ended') {
    preSql = `(sem.kind = 'state'
      AND (${hasAnyEvent} OR ${hasPreAssertion})
      AND NOT ${stateCovers(day)}
      AND (NOT ${hasAnyStart} OR ${hasStartLe(day)}))`;
  } else {
    const eventCoversDay = `(NOT ${hasAnyEvent} OR EXISTS (SELECT 1 FROM vis_t WHERE occurred_on <= ${day}))`;
    preSql = `(${linkAlias}.link_type = ANY(${exemptParam})
      OR sem.kind = 'reference'
      OR (sem.kind = 'event' AND ${eventCoversDay})
      OR (sem.kind = 'state' AND ${stateCovers(day)}${hideDisputed ? ` AND NOT ${stateDisputed}` : ''}))`;
  }

  const evalPred = canUseCachedScope
    ? `(CASE WHEN (EXISTS (SELECT 1 FROM all_a WHERE NOT is_pre) OR EXISTS (SELECT 1 FROM all_t WHERE NOT is_pre)) THEN (${preSql}) ELSE (${fastSql}) END)`
    : `(${preSql})`;

  return `(${outerOriginVisible} AND EXISTS (
    WITH all_a AS MATERIALIZED (
      SELECT COALESCE(ca.assertion_tense, 'present') AS tense, cao.id AS orig_id,
             COALESCE(${preOriginTime('cao')}, false) AS is_pre
      FROM links ca
      JOIN pages caf ON caf.id = ca.from_page_id AND caf.deleted_at IS NULL
      JOIN pages cao ON cao.id = COALESCE(ca.origin_page_id, ca.from_page_id)
      WHERE ${relMatch('ca')} AND cao.deleted_at IS NULL AND cao.source_id = caf.source_id${priv('cao')}
    ),
    sem AS MATERIALIZED (SELECT ${effectiveSemanticsSql} AS kind),
    all_t AS MATERIALIZED (
      SELECT ct.kind, ct.producer, ct.occurred_on,
             COALESCE(${preTransTime}, false) AS is_pre
      FROM link_transitions ct
      JOIN pages ctf ON ctf.id = ct.from_page_id AND ctf.deleted_at IS NULL
      LEFT JOIN pages cto ON cto.id = ct.origin_page_id
      WHERE ${relMatch('ct')}
        AND (ct.origin_page_id IS NULL OR (cto.deleted_at IS NULL AND cto.source_id = ctf.source_id${priv('cto')}))
    ),
    vis_t AS MATERIALIZED (
      SELECT t.kind, t.occurred_on
      FROM all_t t
      WHERE t.is_pre
        AND NOT (
          (SELECT kind FROM sem) = 'state'
          AND t.kind = 'end' AND COALESCE(t.producer, '') = 'dream'
          AND EXISTS (
            SELECT 1 FROM all_t ex
            WHERE ex.is_pre AND ex.kind = 'end' AND COALESCE(ex.producer, '') <> 'dream'
              AND NOT EXISTS (
                SELECT 1 FROM all_t st
                WHERE st.is_pre AND st.kind = 'start'
                  AND st.occurred_on >= LEAST(t.occurred_on, ex.occurred_on)
                  AND st.occurred_on < GREATEST(t.occurred_on, ex.occurred_on)
              )
          )
        )
    )
    SELECT 1 FROM sem WHERE ${evalPred}
  ))`;
}

/** Validate op-level temporal params; returns normalized opts or an error message. */
export function parseTemporalParams(p: { status?: unknown; as_of?: unknown; during?: unknown }):
  { ok: true; opts: EdgeTemporalOpts } | { ok: false; param: string; message: string } {
  const opts: EdgeTemporalOpts = {};
  if (p.status !== undefined) {
    if (p.status !== 'live' && p.status !== 'ended' && p.status !== 'all') {
      return { ok: false, param: 'status', message: `status must be one of live, ended, all (got ${JSON.stringify(p.status)})` };
    }
    opts.status = p.status;
  }
  if (p.as_of !== undefined) {
    if (!isCalendarDate(p.as_of)) return { ok: false, param: 'as_of', message: `as_of must be a calendar date YYYY-MM-DD (got ${JSON.stringify(p.as_of)})` };
    opts.asOf = p.as_of;
  }
  if (p.during !== undefined) {
    const during = parseDuring(p.during);
    if (!during) return { ok: false, param: 'during', message: `during must be YYYY, YYYY-MM, YYYY-MM-DD or FROM..UNTIL of those (got ${JSON.stringify(p.during)})` };
    opts.during = during;
  }
  return { ok: true, opts };
}

/**
 * "2022" → [2022-01-01, 2023-01-01); "2022-03" → that month; "2022-03-04" →
 * that day; "2021..2023-06" → [2021-01-01, 2023-07-01) (the end is inclusive
 * of its own period).
 */
export function parseDuring(raw: unknown): { from: string; until: string } | null {
  if (typeof raw !== 'string') return null;
  const [a, b] = raw.split('..');
  const start = normalizePartialDate(a);
  const endBase = normalizePartialDate(b ?? a);
  if (!start || !endBase) return null;
  const until = periodEnd(endBase.date, endBase.precision);
  return compareIsoDate(until, start.date) > 0 ? { from: start.date, until } : null;
}

function periodEnd(date: string, precision: DatePrecision): string {
  const [y, m, d] = date.split('-').map(Number);
  if (precision === 'year') return y >= 9999 ? MAX_EXCLUSIVE_END : `${String(y + 1).padStart(4, '0')}-01-01`;
  if (precision === 'month') {
    if (m === 12) return y >= 9999 ? MAX_EXCLUSIVE_END : `${String(y + 1).padStart(4, '0')}-01-01`;
    return `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-01`;
  }
  const next = new Date(0);
  next.setUTCFullYear(y, m - 1, d + 1);
  const ny = next.getUTCFullYear();
  if (ny >= 10000) return MAX_EXCLUSIVE_END;
  return `${String(ny).padStart(4, '0')}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

// ─── Row annotation (bounded per-page reads: get_links / get_backlinks / entity cards) ──

export type EdgeRowStatus = RelationshipStatus | 'reference';

/** Annotation fields added to link rows when a temporal read is requested. */
export interface TemporalAnnotation {
  status: EdgeRowStatus;
  /** Stints [from, until) when the relationship has temporal state. */
  stints?: Stint[];
  /** When the brain first recorded evidence for the relationship. */
  recorded_at?: string | null;
  /** When the brain recorded that the relationship ended. */
  retired_at?: string | null;
}

/** LEFT JOIN of a links alias onto its relationship state row for the read scope. */
export function temporalLinkJoinSql(linkAlias: string, excludePrivate?: boolean): string {
  return `LEFT JOIN link_relationships lr_t ON ${relationshipKeySql('lr_t', linkAlias)}
      AND lr_t.scope = '${excludePrivate ? 'world' : 'all'}'`;
}

export const TEMPORAL_LINK_SELECT_SQL = `, lr_t.valid_ranges::text AS temporal_ranges, lr_t.semantics AS temporal_semantics,
      lr_t.disputed AS temporal_disputed, lr_t.undated_past AS temporal_undated_past, lr_t.first_start::text AS temporal_first_start,
      lr_t.recorded_at AS temporal_recorded_at, lr_t.retired_at AS temporal_retired_at`;

const TEMPORAL_COLUMNS = ['temporal_ranges', 'temporal_semantics', 'temporal_disputed', 'temporal_undated_past',
  'temporal_first_start', 'temporal_recorded_at', 'temporal_retired_at'] as const;

const iso = (v: unknown): string | null => v == null ? null : v instanceof Date ? v.toISOString() : String(v);

/** Replace the temporal_* columns of a row with its annotation (status at `asOf`, default today UTC). */
export function annotateTemporalRow<T extends { link_type: string }>(row: T, asOf?: string): T & TemporalAnnotation & { first_start?: string | null } {
  const r = row as unknown as Record<string, unknown>;
  const ranges = r.temporal_ranges;
  const semantics = r.temporal_semantics as 'state' | 'event' | null | undefined;
  const out = { ...row } as T & TemporalAnnotation & { first_start?: string | null };
  for (const c of TEMPORAL_COLUMNS) delete (out as unknown as Record<string, unknown>)[c];
  if (ranges == null || !semantics) {
    return Object.assign(out, { status: relationSemantics(row.link_type) === 'reference' ? 'reference' as const : 'live' as const });
  }
  const stints = parseMultirange(ranges);
  const status = statusAt({ semantics, stints, disputed: r.temporal_disputed === true, undatedPast: Number(r.temporal_undated_past ?? 0) }, asOf);
  return Object.assign(out, {
    status, stints,
    recorded_at: iso(r.temporal_recorded_at), retired_at: iso(r.temporal_retired_at),
    first_start: r.temporal_first_start == null ? null : String(r.temporal_first_start).slice(0, 10),
  });
}

/**
 * Same semantics as `relationshipFilterSql`, applied to an annotated row.
 * Used where the read is bounded (one page's edges) so callers can also count
 * what they hid.
 */
export function edgeMatchesTemporal(row: TemporalAnnotation & { first_start?: string | null; link_type?: string }, opts: EdgeTemporalOpts = {}): boolean {
  const status = opts.status ?? 'live';
  if (opts.disabled) return true;
  if (row.status === 'reference') return status !== 'ended';
  if (row.link_type && LIVENESS_EXEMPT_LINK_TYPES.includes(row.link_type) && status !== 'ended') return true;
  if (opts.during) {
    if (!row.stints) return true;
    return row.stints.some(s => (s.from === null || compareIsoDate(s.from, opts.during!.until) < 0) && (s.until === null || compareIsoDate(s.until, opts.during!.from) > 0));
  }
  if (status === 'all') return true;
  if (status === 'ended') {
    const day = opts.asOf ?? utcToday();
    return (row.status === 'ended' || row.status === 'ended_unknown_date') && (row.first_start == null || row.first_start <= day);
  }
  if (row.status === 'disputed') return !opts.asOf;
  return row.status === 'live' || row.status === 'event';
}

const OFF_VALUES = new Set(['off', 'false', '0', 'no', 'disabled']);

/** `graph.edge_validity` read policy: on unless explicitly turned off; fail-open to on. */
export async function edgeValidityEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    const value = await engine.getConfig('graph.edge_validity');
    return !(typeof value === 'string' && OFF_VALUES.has(value.trim().toLowerCase()));
  } catch {
    return true;
  }
}

/**
 * Status a relational question asks about: "former employees of X" → ended;
 * "who worked at X" / "used to" → all (history); present tense → live.
 */
export function relationQueryStatus(query: string): EdgeStatusFilter {
  if (/\b(?:former|ex-|previous(?:ly)?|past|old)\b/i.test(query) && !/\b(?:current(?:ly)?|now)\b/i.test(query)) return 'ended';
  if (/\b(?:worked|used\s+to|did\s+\S+\s+work|was\s+(?:an?\s+)?(?:employee|advisor|partner)|have\s+(?:ever\s+)?worked|ever)\b/i.test(query)) return 'all';
  return 'live';
}

const STRICT_UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?)?$/i;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function formatUtcFromMicros(totalUs: bigint, field: string, raw: string): { iso: string; day: string; ms: number } {
  const msBig = totalUs >= 0n ? totalUs / 1000n : (totalUs - 999n) / 1000n;
  const subMsUs = Number(totalUs - msBig * 1000n);
  const ms = Number(msBig);
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  if (!Number.isFinite(ms) || y < 1 || y > 9999) {
    throw new TypeError(`${field} year out of range: ${JSON.stringify(raw)}`);
  }
  const day = `${String(y).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const hms = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
  const frac = `${String(d.getUTCMilliseconds()).padStart(3, '0')}${String(subMsUs).padStart(3, '0')}`.replace(/0+$/, '');
  return { iso: frac ? `${day}T${hms}.${frac}Z` : `${day}T${hms}Z`, day, ms };
}

/**
 * Strictly validate an ISO-8601 date or timestamp (real calendar date in years 0001..9999,
 * valid clock time and offset) and convert to canonical UTC microseconds + ISO string.
 * Bare YYYY-MM-DD and timezone-naive ISO timestamps normalize to UTC so JS and Postgres
 * never disagree across process or session timezones.
 */
export function parseStrictUtcMicros(raw: string, field = 'timestamp'): { iso: string; day: string; micros: bigint; ms: number } {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const m = STRICT_UTC_ISO_RE.exec(s);
  if (!m) throw new TypeError(`invalid ${field} timestamp: ${JSON.stringify(raw)}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] ? Number(m[4]) : 0;
  const minute = m[5] ? Number(m[5]) : 0;
  const second = m[6] ? Number(m[6]) : 0;
  const fracRaw = m[7] ?? '';
  const offSign = m[9];
  const offHour = m[10] ? Number(m[10]) : 0;
  const offMin = m[11] ? Number(m[11]) : 0;
  const midnight = hour === 24 && minute === 0 && second === 0 && !/[1-9]/.test(fracRaw);
  if (
    year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInCalendarMonth(year, month)
    || (hour > 23 && !midnight) || minute > 59 || second > 59 || offHour > 23 || offMin > 59
  ) {
    throw new TypeError(`invalid ${field} timestamp: ${JSON.stringify(raw)}`);
  }
  const microsPart = fracRaw ? Number(fracRaw.padEnd(6, '0').slice(0, 6)) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  const offsetMinutes = offSign ? (offSign === '+' ? 1 : -1) * (offHour * 60 + offMin) : 0;
  const totalUs = BigInt(d.getTime() - offsetMinutes * 60_000) * 1000n + BigInt(microsPart);
  const formatted = formatUtcFromMicros(totalUs, field, raw);
  return { ...formatted, micros: totalUs };
}

/** Strict ISO-8601 UTC normalizer shared across temporal cutoff readers. */
export function normalizeStrictUtcTimestamp(raw: string, field = 'timestamp'): string {
  return parseStrictUtcMicros(raw, field).iso;
}

/** Exact UTC calendar day (YYYY-MM-DD) for a temporal cutoff, matching Postgres 1-microsecond exclusive semantics. */
export function strictUtcCutoffDay(raw: string, inclusive?: boolean, field = 'beforeDate'): string {
  const { micros } = parseStrictUtcMicros(raw, field);
  const adj = inclusive ? micros : micros - 1n;
  return formatUtcFromMicros(adj, field, raw).day;
}

export interface UtcDateBound {
  iso: string;
  inclusive: boolean;
}

/** Resolve partial UTC calendar bounds (YYYY, YYYY-MM) and 9999-12-31 with exact microsecond semantics; returns null for other shapes. */
export function resolvePartialUtcBound(raw: string, boundary: 'since' | 'until'): UtcDateBound | null {
  const s = raw.trim();
  if (boundary === 'until' && s === '9999-12-31') {
    return { iso: '9999-12-31T23:59:59.999999Z', inclusive: true };
  }
  const yMatch = /^(\d{4})$/.exec(s);
  if (yMatch) {
    const year = Number(yMatch[1]);
    if (year < 1 || year > 9999) throw new TypeError(`invalid ${boundary} value: ${JSON.stringify(raw)}`);
    if (boundary === 'since') return { iso: `${yMatch[1]}-01-01T00:00:00Z`, inclusive: true };
    return year < 9999
      ? { iso: `${String(year + 1).padStart(4, '0')}-01-01T00:00:00Z`, inclusive: false }
      : { iso: '9999-12-31T23:59:59.999999Z', inclusive: true };
  }
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(s);
  if (ymMatch) {
    const year = Number(ymMatch[1]);
    const month = Number(ymMatch[2]);
    if (year < 1 || year > 9999 || month < 1 || month > 12) {
      throw new TypeError(`invalid ${boundary} value: ${JSON.stringify(raw)}`);
    }
    if (boundary === 'since') return { iso: `${ymMatch[1]}-${ymMatch[2]}-01T00:00:00Z`, inclusive: true };
    if (month < 12) {
      return { iso: `${ymMatch[1]}-${String(month + 1).padStart(2, '0')}-01T00:00:00Z`, inclusive: false };
    }
    return year < 9999
      ? { iso: `${String(year + 1).padStart(4, '0')}-01-01T00:00:00Z`, inclusive: false }
      : { iso: '9999-12-31T23:59:59.999999Z', inclusive: true };
  }
  return null;
}

/** Return the tighter (earlier, or strict over inclusive at ties) of two UTC upper bounds. */
export function resolveTighterUpperBound(a: UtcDateBound, b: UtcDateBound): UtcDateBound {
  const aUs = parseStrictUtcMicros(a.iso, 'beforeDate').micros;
  const bUs = parseStrictUtcMicros(b.iso, 'until').micros;
  if (aUs < bUs) return a;
  if (bUs < aUs) return b;
  return { iso: a.iso, inclusive: a.inclusive && b.inclusive };
}

/** Return the tighter (later, or strict over inclusive at ties) of two UTC lower bounds. */
export function resolveTighterLowerBound(a: UtcDateBound, b: UtcDateBound): UtcDateBound {
  const aUs = parseStrictUtcMicros(a.iso, 'afterDate').micros;
  const bUs = parseStrictUtcMicros(b.iso, 'since').micros;
  if (aUs > bUs) return a;
  if (bUs > aUs) return b;
  return { iso: a.iso, inclusive: a.inclusive && b.inclusive };
}
