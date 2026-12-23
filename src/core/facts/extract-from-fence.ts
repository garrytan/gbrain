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
import { computeEffectiveDate } from '../effective-date.ts';

/** #7247: the page dates that say when its content happened. A page's creation or import time is not one. */
/**
 * The page a fact saved without an entity is a row of (GBRA-190 G4, D3). A row with no `entity` cell belongs to no
 * entity: it projects with `entity_slug` NULL, so its withdrawal is source-wide ('*'), as a subjectless fact's always
 * was. A held row (GST-2492: its entity has no page yet, on a strict source) projects the entity its cell names.
 */
export { UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { folderHoldingSlug, isHoldingSlug, normalizeClaimWhitespace, UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { readLineBreaks, stripStrikethrough } from '../fence-shared.ts';
import { facetOfMetric, PROFILE_METRIC_PREFIX } from '../profile/facets.ts';
import { MEMBER_PAGE_PREFIX, RESERVED_OWNER_SLUG } from '../access/principals.ts';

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
 * nor are memory/unattributed rows held for two different entities (GST-2492).
 * Returns the row numbers of the later copies, which extract_facts leaves
 * out of the index. A struck history row never collapses with an active row
 * that carries the same text, so a claim that reverts to an earlier value
 * stays active.
 */
export function duplicateActiveFenceRows(facts: ParsedFact[]): Set<number> {
  const seen = new Map<string, Array<ParsedFact['attributedTo']>>();
  const duplicates = new Set<number>();
  for (const f of facts) {
    if (!f.active) continue;
    const key = `${f.claim}\u0000${f.source ?? FENCE_SOURCE_DEFAULT}\u0000${f.entity ?? ''}`;
    const speakers = seen.get(key) ?? [];
    if (speakers.some(s => attributionCompatible(s, f.attributedTo))) duplicates.add(f.rowNum);
    else seen.set(key, [...speakers, f.attributedTo]);
  }
  return duplicates;
}

function parseValidDate(s: string | undefined): Date | undefined {
  if (!s) return undefined;
  // Be lenient on date shape — accept 'YYYY-MM-DD' or full ISO.
  // Invalid → undefined (caller decides whether to default or skip).
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : undefined;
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

/**
 * v0.35.4 (D-ENG-4) — normalized metric vocabulary.
 *
 * Seed map for common founder/company metrics. Free-text labels normalize
 * to lowercase snake_case so trajectory queries don't fragment across
 * capitalization variants. Unknown labels still pass through (lowercased
 * + spaces → underscores) so the user can author arbitrary metrics
 * without a code change. Exported so tests can pin the map.
 */
export const METRIC_NORMALIZATION_MAP: ReadonlyMap<string, string> = new Map([
  // Revenue / financial
  ['mrr', 'mrr'],
  ['monthly recurring revenue', 'mrr'],
  ['arr', 'arr'],
  ['annual recurring revenue', 'arr'],
  ['revenue', 'revenue'],
  ['burn', 'burn_rate'],
  ['burn rate', 'burn_rate'],
  ['runway', 'runway'],
  ['cash', 'cash'],
  ['gross margin', 'gross_margin'],
  // Funding
  ['fundraise', 'fundraise'],
  ['raise', 'fundraise'],
  // People
  ['headcount', 'headcount'],
  ['team size', 'team_size'],
  ['team', 'team_size'],
  // Users / engagement
  ['users', 'users'],
  ['mau', 'mau'],
  ['monthly active users', 'mau'],
  ['dau', 'dau'],
  ['daily active users', 'dau'],
  ['churn', 'churn_rate'],
  ['churn rate', 'churn_rate'],
  // Unit economics
  ['cac', 'cac'],
  ['ltv', 'ltv'],
]);

/**
 * Normalize a free-text metric label to lowercase snake_case. Known
 * labels (seed map above) map to canonical names; unknown labels are
 * lowercased + whitespace-collapsed → underscores. Returns undefined for
 * empty / whitespace-only input so the caller can treat it as "no
 * metric set" without an extra null check.
 */
export function normalizeMetricLabel(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  // Lane 3 P1: a profile.<facet> metric with a valid facet (profile/facets.ts) is kept as written; any other profile.* label normalizes as before.
  const facet = facetOfMetric(trimmed);
  if (facet) return PROFILE_METRIC_PREFIX + facet;
  const seed = METRIC_NORMALIZATION_MAP.get(trimmed);
  if (seed) return seed;
  // Collapse runs of whitespace to single underscore, strip non-alphanumeric
  // edges. Allows users to write "Net Promoter Score" → `net_promoter_score`
  // without registering it.
  return trimmed.replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');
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
    const explicitUntil = parseValidDate(f.validUntil);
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
    };
    return row;
  });
}

/**
 * #13047: a fact that holds its own `<br>`, or `~~` around all of it, was once written into its row as it stands, and
 * the row reads back with a line break, or struck. Such a row is that fact, so it is given the saved text again.
 */
export function rowsAsSaved(rows: readonly ParsedFact[], existing: ReadonlyArray<{ row_num: number | string | null; fact: string; expired_at: unknown }>): ParsedFact[] {
  const saved = new Map(existing.filter(fact => fact.row_num != null).map(fact => [Number(fact.row_num), fact]));
  return rows.map(row => {
    const fact = saved.get(row.rowNum);
    if (!fact || fact.fact === row.claim) return row;
    const written = readLineBreaks(normalizeClaimWhitespace(fact.fact));
    if (row.claim === written) return { ...row, claim: fact.fact };
    const unstruck = !row.active && !row.forgotten && row.supersededBy === undefined && fact.expired_at == null;
    const wrapped = stripStrikethrough(written);
    return unstruck && wrapped.struck && wrapped.text === row.claim ? { ...row, claim: fact.fact, active: true } : row;
  });
}
