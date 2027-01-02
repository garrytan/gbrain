/**
 * v0.32.2: pure mapper from parsed-fence rows → NewFact rows ready for
 * batch insert.
 *
 * The fence parser (`src/core/facts-fence.ts`) is markdown-shaped: rows
 * carry strings, optional flags, and the strikethrough-context semantic
 * distinction. The engine layer (`engine.insertFact` / new
 * `engine.insertFacts`) is Date-shaped and DB-shaped. This module is the
 * boundary.
 *
 * It is intentionally pure: no engine call, no I/O. Inputs are the parsed
 * facts plus the page-level binding (entity slug + source_id). Output is
 * a `FenceExtractedFact[]` — structural superset of `NewFact` that
 * carries the v51 fence columns (`row_num`, `source_markdown_slug`) and,
 * for struck rows, the v0.46 (#3014) supersession-transport fields:
 *   - `expired_at` stamped on every inactive row (superseded / forgotten
 *     / inactive-unrecognized) so the row exits active views — there is
 *     no DB derivation from `valid_until`, so the mapper sets it here.
 *   - `superseded_by_row` carrying the page-local `superseded by #N`
 *     reference for the engine's insert-time resolution to a fact id
 *     (resolver: `src/core/facts/supersede-resolve.ts`).
 *
 * Codex Q7 resolution: engines stay markdown-unaware. The cycle phase
 * (commit 7) and the backstop rewrite (commit 5) call this function to
 * convert parsed fences into engine-shaped rows, then hand them to the
 * batch insert.
 *
 * Strikethrough → date derivation:
 *   - `forgotten` rows get `valid_until = today` (and `expired_at`) so the
 *     row is inactive after reconcile.
 *   - `supersededBy` rows preserve their existing `validUntil` if set;
 *     otherwise leave `valid_until = null`. `expired_at` is set to
 *     `valid_until ?? today` regardless, so the struck row exits active
 *     views and satisfies `listSupersessions`.
 *   - Inactive rows with neither flag (parser-tolerated hand-edits) are
 *     treated like `forgotten` for DB-derivation purposes — the user's
 *     strikethrough intent is honored; the lost reason is a JSONL
 *     warning surfaced by extract-facts, not a parse failure.
 */

import { attributionCompatible } from './attribution.ts';
import type { NewFact, FactKind, FactVisibility } from '../engine.ts';
import type { ParsedFact } from '../facts-fence.ts';
import { computeEffectiveDate, parseDateLoose } from '../effective-date.ts';

/** #7247: the page dates that say when its content happened. A page's creation or import time is not one. */
/**
 * The page a fact saved without an entity is a row of (GBRA-190 G4, D3). A row with no `entity` cell belongs to no
 * entity: it projects with `entity_slug` NULL, so its withdrawal is source-wide ('*'), as a subjectless fact's always
 * was. A held row (GST-2492: its entity has no page yet, on a strict source) projects the entity its cell names.
 */
export { UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { folderHoldingSlug, isHoldingSlug, UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { facetOfMetric } from '../profile/facets.ts';
import { normalizeMetricLabel } from './typed-claim.ts';
import { ReadingSeries } from './figure-series.ts';
import { saysAllOf } from './restatement.ts';
import { isExtractedSource } from './audit-sources.ts';
export { METRIC_NORMALIZATION_MAP, normalizeMetricLabel } from './typed-claim.ts';
import { MEMBER_PAGE_PREFIX, RESERVED_OWNER_SLUG } from '../access/principals.ts';
import type { ClaimOrigin } from './claim-origin.ts';

export const FACT_DATE_SOURCES: ReadonlySet<string> = new Set(['event_date', 'date', 'published', 'filename']);

/** #7247: the fallback valid_from for a page's fence rows without a cell, or null when the page states no such date. */
export function pageFactDate(page: { slug: string; frontmatter?: Record<string, unknown> | null; timeZone?: string | null }): Date | null {
  const invalid = new Date(Number.NaN);
  const { date, source } = computeEffectiveDate({ slug: page.slug, frontmatter: page.frontmatter ?? {}, filename: page.slug.split('/').pop() ?? null,
    timeZone: page.timeZone ?? undefined, createdAt: invalid, updatedAt: invalid });
  return date && source && FACT_DATE_SOURCES.has(source) ? date : null;
}

/**
 * Fence-extracted fact row. Structural superset of `NewFact` with the
 * v51 fence-only columns. Commit 4 widens the engine surface
 * (`insertFacts(rows, opts)`) to accept this shape directly. Until then,
 * the type lives here so commit 3 ships without an engine touch.
 */
export type FenceExtractedFact = NewFact & {
  row_num: number;
  source_markdown_slug: string;
  /**
   * v0.46 (#3014) — page-local row reference parsed from `~~claim~~` +
   * `superseded by #N` (the `#N`). NOT a fact id: `facts.superseded_by`
   * is a FK to `facts.id`, so `insertFacts` resolves this row number to
   * the target row's id in a second pass. undefined when the row is not
   * a supersession.
   */
  superseded_by_row?: number;
  /** Who made the claim, as its cell says (claim-origin.ts): a row new to the database is trusted no more than that. */
  claim_origin?: ClaimOrigin;
};

/**
 * Default `source` value when a fence row doesn't carry one. The string
 * is the explicit provenance tag downstream consumers (recall, doctor)
 * use to distinguish backfilled / reconciled rows from rows originally
 * inserted via `mcp:extract_facts` or `cli:think`.
 *
 * Exported so the migration orchestrator (commit 6) can reuse it when
 * fencing pre-v51 DB facts that have no `source` recorded.
 */
export const FENCE_SOURCE_DEFAULT = 'fence:reconcile';

/**
 * #1781: duplicate ACTIVE fence rows (same claim and source) index once.
 * Rows two different known speakers asserted are not duplicates (attribution.ts),
 * nor are memory/unattributed rows held for two different entities (GST-2492),
 * nor is a row that states a date or a typed claim the earlier one does not
 * (restatement.ts: `remember` saved each month's figure). Rows gbrain extracted
 * itself carry the date they were extracted for, so there the text decides,
 * except for a figure that held another value in between (figure-series.ts).
 * A row for everyone is no copy of a private one: they would read neither.
 * Returns the row numbers of the later copies, which extract_facts leaves
 * out of the index. A struck history row never collapses with an active row
 * that carries the same text, so a claim that reverts to an earlier value
 * stays active.
 */
export function duplicateActiveFenceRows(facts: ParsedFact[]): Set<number> {
  return new Set(repeatedFenceRows(facts).keys());
}

/** The same rows, each with the number of the row it repeats. */
export function repeatedFenceRows(facts: ParsedFact[]): Map<number, number> {
  const seen = new Map<string, ParsedFact[]>();
  const duplicates = new Map<number, number>();
  const table = new TableReadings(facts);
  for (const f of facts) {
    if (!f.active) continue;
    const key = `${f.claim}\u0000${f.source ?? FENCE_SOURCE_DEFAULT}\u0000${f.entity ?? ''}`;
    const kept = seen.get(key) ?? [];
    const repeats = kept.find(k => attributionCompatible(k.attributedTo, f.attributedTo) && (k.visibility === f.visibility || k.visibility === 'world')
      && (isExtractedSource(f.source) || saysAllOf(table.cell(k), table.cell(f))) && !table.moved(k, f));
    if (repeats) duplicates.set(f.rowNum, repeats.rowNum);
    else if (kept.push(f) === 1) seen.set(key, kept);
  }
  return duplicates;
}

/** A facts table's readings, each row's cells read once: whether the table states another value of a figure between its rows `k` and `f`, whoever may read it. */
export class TableReadings {
  private readonly cells = new Map<ParsedFact, ReturnType<typeof cellDetails>>();
  private readonly entities = new Map<string, ReadingSeries>();
  constructor(facts: readonly ParsedFact[]) { for (const f of facts) this.add(f); }
  cell(f: ParsedFact) {
    const cell = this.cells.get(f) ?? cellDetails(f);
    this.cells.set(f, cell);
    return cell;
  }
  private series(entity = '') {
    const series = this.entities.get(entity) ?? new ReadingSeries([]);
    this.entities.set(entity, series);
    return series;
  }
  add(f: ParsedFact): void { if (f.active) this.series(f.entity).add(this.cell(f)); }
  moved(k: ParsedFact, f: ParsedFact): boolean { return this.series(f.entity).movedBetween(this.cell(k), this.cell(f)); }
}

/** What a fence row says beside its text; an undated claim has no save time there, so two undated ones are as of the same day. */
export const cellDetails = (f: ParsedFact) => ({ fact: f.claim, valid_from: parseValidDate(f.validFrom) ?? null, valid_until: parseValidUntil(f.validUntil) ?? null, created_at: new Date(0), row_num: f.rowNum,
  claim_metric: f.claimMetric ?? null, claim_value: f.claimValue ?? null, claim_unit: f.claimUnit ?? null, claim_period: f.claimPeriod ?? null });

/** The date a fence cell names, read like a page date; undefined when it names none (caller decides whether to default or skip). */
export function parseValidDate(s: string | undefined): Date | undefined {
  return parseDateLoose(s) ?? undefined;
}

/**
 * An end written with only a year or a month and a year (`end of 2027`, `June 2027`) is that period's last day, so a
 * fact that still holds is never closed at its start (#13158). A month this reader does not know ends with the year.
 */
export function parseValidUntil(s: string | undefined): Date | undefined {
  const date = parseValidDate(s);
  if (!date || !/^\D*\d{4}\D*$/.test(s!) || !/\p{L}/u.test(s!)) return date;
  const month = date.getUTCMonth() > 0 || /\bjan(?:uary)?\b/i.test(s!) ? date.getUTCMonth() : 11;
  return new Date(Date.UTC(date.getUTCFullYear(), month + 1, 0));
}

/**
 * Format today's date as 'YYYY-MM-DD' UTC. Stable across timezones — used
 * by the forgotten-row derivation so re-running the mapping on the same
 * fence in different zones produces an identical `valid_until` (matters
 * for the bisect E2E that asserts byte-identical DB state after re-extract).
 */
function todayUtcDate(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export interface ExtractFromFenceOpts {
  /**
   * Override for "today" — only used by tests to make the forgotten-row
   * derivation deterministic. Production callers leave this unset and
   * the mapper uses real UTC midnight today.
   */
  nowOverride?: Date;
  /**
   * v0.35.4 (D-ENG-1 + D-CDX-5) — optional fallback for `valid_from` when
   * the fence row lacks an explicit `validFrom:`. Threaded by the
   * `extract-facts` cycle phase from `engine.getPage(slug).effective_date`
   * so a meeting page dated 2026-04-28 stamps its facts as claimed-on
   * that date instead of "the import timestamp".
   *
   * Precedence chain:
   *   1. Explicit `validFrom:` in the fence row (today's behavior, preserved).
   *   2. `pageEffectiveDate` when set.
   *   3. Otherwise null: the event date is unknown (#10288), stored NULL.
   *
   * Optional because `facts/fence-write.ts` calls this from a context
   * with no `Page` object available (Codex F6). Null and undefined are
   * treated identically: fall through to behavior (3).
   */
  pageEffectiveDate?: Date | null;
}

const NOT_A_RAISE = /valuation|price|cap|share|equity|stake|ownership|dilution|acquisition|revenue|pct|percent|count|number|date|multiple|investor|runway|month|interest|loan|target|need|trip|rate|burn/;
const RAISE_STEM = /^(?:(?:pre_)?seed|series_[a-z]|bridge|fundraise|fundraising|funding|raise|round|deal)(?:_|$)|_(?:round|raise|fundraise|funding)(?:_|$)/;

/**
 * GST-3170: the extractor model's metric label (normalizeMetricLabel), with its round and deal-amount variants
 * (fundraise_seed, seed_round, series_a, round_size, deal_amount_usd) folded into `fundraise` so one deal's amounts
 * share one tag. A valuation, price, cap, share, count, runway, loan, interest or target label never folds. A fence row's label is kept as written.
 */
export function normalizeExtractedMetricLabel(raw: string | undefined | null): string | undefined {
  if (facetOfMetric(raw)) return undefined; // only remember's facet creates a profile row
  const label = normalizeMetricLabel(raw);
  if (!label || label === 'fundraise' || NOT_A_RAISE.test(label)) return label;
  return RAISE_STEM.test(label) ? 'fundraise' : label;
}

/**
 * Map an array of parsed fence rows into engine-ready batch insert rows.
 *
 * @param facts        ParsedFact[] from parseFactsFence()
 * @param slug         The entity page slug (also becomes source_markdown_slug)
 * @param sourceId     The source binding (resolved from sources.local_path
 *                     by the caller; multi-source brains thread this through)
 * @param opts         Optional overrides (test nowOverride; v0.35.4 page-date fallback)
 */
export function extractFactsFromFenceText(
  facts: ParsedFact[],
  slug: string,
  sourceId: string,
  opts: ExtractFromFenceOpts = {},
): FenceExtractedFact[] {
  const today = opts.nowOverride ?? todayUtcDate();
  const pageDateFallback = opts.pageEffectiveDate ?? undefined;

  return facts.map(f => {
    // v0.35.4 (D-ENG-1) valid_from precedence: fence > pageEffectiveDate > unknown (NULL, #10288).
    const fenceDate = parseValidDate(f.validFrom);
    const validFrom = fenceDate ?? pageDateFallback ?? null;

    // valid_until derivation. Three branches:
    //   1. Explicit validUntil in the fence → honor as-is.
    //   2. Inactive (forgotten OR strikethrough-unrecognized) → today.
    //   3. Otherwise → null.
    // supersededBy without an explicit validUntil leaves null; the
    // consolidator phase populates it later from the newer row's
    // valid_from.
    let validUntil: Date | null;
    const explicitUntil = parseValidUntil(f.validUntil);
    if (explicitUntil) {
      validUntil = explicitUntil;
    } else if (!f.active && (f.forgotten || f.supersededBy === undefined)) {
      // forgotten or unrecognized-inactive: stamp today.
      // (supersededBy with NO explicit validUntil falls through to null
      // intentionally — the consolidator owns that derivation.)
      validUntil = today;
    } else {
      validUntil = null;
    }

    // v0.46 (#3014) — struck rows carry their expiry + supersession
    // reference into the DB. `expired_at` has no DB derivation from
    // `valid_until` (no trigger, sweep, or read-time coalesce), so the
    // mapper stamps it explicitly for EVERY inactive row (superseded,
    // forgotten, or inactive-unrecognized) — that is how a struck row
    // exits active views. `valid_until ?? today` keeps it deterministic
    // under nowOverride. Active rows leave it null.
    const expiredAt: Date | null = !f.active ? (validUntil ?? today) : null;

    const entitySlug = isHoldingSlug(slug) ? f.entity ?? null : slug;
    const metric = normalizeMetricLabel(f.claimMetric) ?? null;
    // Lane 3 P1: a profile metric counts only on the profile's own page or, for the owner's or a member's page, the holding
    // page remember would put it on.
    const heldProfile = entitySlug !== null && (entitySlug === RESERVED_OWNER_SLUG || entitySlug.startsWith(MEMBER_PAGE_PREFIX));
    const profileHome = entitySlug !== null && (entitySlug === slug || heldProfile && (slug === UNATTRIBUTED_MEMORY_SLUG || folderHoldingSlug(entitySlug) === slug));

    const row: FenceExtractedFact = {
      fact: f.claim,
      kind: f.kind as FactKind,
      entity_slug: entitySlug,
      visibility: f.visibility as FactVisibility,
      notability: f.notability,
      context: f.context ?? null,
      valid_from: validFrom,
      valid_until: validUntil,
      expired_at: expiredAt,
      source: f.source ?? FENCE_SOURCE_DEFAULT,
      confidence: f.confidence,
      row_num: f.rowNum,
      source_markdown_slug: slug,
      // v0.46 (#3014) — carry the page-local `superseded by #N` reference
      // for insertFacts to resolve to a fact id. undefined for non-struck
      // rows and for struck rows with no supersession context.
      superseded_by_row: f.supersededBy,
      // v0.35.4 (D-CDX-5) — typed-claim threading. Metric label normalized
      // here so the DB-side index hits use the canonical name; value /
      // unit / period stored verbatim.
      claim_metric: facetOfMetric(metric) && !profileHome ? null : metric,
      claim_value:  f.claimValue ?? null,
      claim_unit:   f.claimUnit ?? null,
      claim_period: f.claimPeriod ?? null,
      attributed_to: f.attributedTo ?? null,
      ...(f.origin ? { claim_origin: f.origin } : {}),
    };
    return row;
  });
}
