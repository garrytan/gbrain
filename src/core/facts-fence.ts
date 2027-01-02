/**
 * v0.32.2: parser/renderer for fenced facts tables.
 *
 * The `## Facts` fence on an entity page is the system-of-record for facts
 * about that entity. The `facts` DB table is a derived index reconciled by
 * the new `extract_facts` cycle phase. This module is the boundary between
 * the markdown and the DB.
 *
 * Structural mirror of `src/core/takes-fence.ts`. Same fence-shape
 * primitives, same strict-canonical-lenient-hand-edit posture, same
 * append-only row_num contract. Different column set:
 *
 *   ## Facts
 *
 *   <!--- gbrain:facts:begin -->
 *   | # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
 *   |---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
 *   | 1 | Founded Acme in 2017             | fact       | 1.0  | world   | high   | 2017-01-01 |            | linkedin       |                                    |
 *   | 2 | Prefers async over meetings      | preference | 0.85 | private | medium | 2026-04-29 |            | OH 2026-04-29  |                                    |
 *   | 3 | ~~Will hit $10M ARR by Q4~~      | commitment | 0.55 | world   | medium | 2026-06-01 | 2026-12-31 | bo call        | superseded by #4                   |
 *   | 4 | ~~Used to live in Tokyo~~        | fact       | 0.9  | private | low    | 2018-01-01 | 2026-05-10 | inferred       | forgotten: user asked to remove    |
 *   <!--- gbrain:facts:end -->
 *
 * 10 data columns + the leading `#` row-number column = 11 cells per row
 * including the leading and trailing pipes.
 *
 * Strikethrough parse contract (resolves Codex R2-#3 forget-as-fence):
 *   - `~~claim~~` + `context: superseded by #N` → active=false, supersededBy=N
 *   - `~~claim~~` + `context: forgotten: <reason>` → active=false, forgotten=true
 *   - `~~claim~~` + anything else in context → active=false, both flags null
 *
 * The semantic layer (commit 3's `extract-from-fence.ts`) maps `forgotten`
 * to `valid_until = today` so the DB's `expired_at` derives correctly via
 * the existing `expired_at = valid_until + now()` rule.
 *
 * Both fences share row-level helpers via `./fence-shared.ts` — see that
 * module for `parseRowCells`, `isSeparatorRow`, `stripStrikethrough`, and
 * `escapeFenceCell`. Domain-specific parsing (column ordering, kind/
 * visibility/notability enums, the strikethrough-context distinction)
 * lives in this file.
 */

import {
  parseRowCells,
  isSeparatorRow,
  stripStrikethrough,
  parseStringCell,
  parsePlainNumberCell,
  plainDecimal,
  escapeFenceCell,
  assertFenceRewritable,
  fenceRewriteWarnings,
  FenceRewriteRefusal,
} from './fence-shared.ts';
import { findLineOutsideFencedCode, indexOfOutsideCode, locateOutsideCode, protectedRegions, repeatsOutsideCode, scanMarkdownCode, unclosedCodeFenceStart } from './fence-scan.ts';
import { isOpPageSlug } from './page-slug-grammar.ts';
import { joinClaimOrigin, splitClaimOrigin, type ClaimOrigin } from './facts/claim-origin.ts';

/**
 * The page a fact saved without an entity is a row of (GBRA-190 G4, D3). On a strict source it also holds a fact whose
 * entity has no page yet (GST-2492): such a row names the entity in its `entity` cell, a column no other page accepts.
 */
export const UNATTRIBUTED_MEMORY_SLUG = 'memory/unattributed';

/**
 * GST-2492: the holding pages, `memory/unattributed` and each folder's `<folder>/memory/unattributed`. An entity under a
 * folder access rule holds its fact on the page of its own folder (`partners/alice-example/deal-notes` on
 * `partners/alice-example/memory/unattributed`), so every prefix rule that covers the entity covers its holding page.
 */
export const isHoldingSlug = (slug: string | null | undefined): boolean =>
  slug === UNATTRIBUTED_MEMORY_SLUG || typeof slug === 'string' && slug.endsWith(`/${UNATTRIBUTED_MEMORY_SLUG}`);

/** SQL twin of isHoldingSlug over a text expression. */
export const holdingSlugSql = (column: string): string => `(${column} = '${UNATTRIBUTED_MEMORY_SLUG}' OR ${column} LIKE '%/${UNATTRIBUTED_MEMORY_SLUG}')`;

/** The holding page of `entity`'s own folder (memory/unattributed for an entity with no folder). */
export const folderHoldingSlug = (entity: string): string =>
  entity.includes('/') ? `${entity.slice(0, entity.lastIndexOf('/'))}/${UNATTRIBUTED_MEMORY_SLUG}` : UNATTRIBUTED_MEMORY_SLUG;

/**
 * Which page a fence is parsed for: only a holding page (isHoldingSlug) reads the `entity` column, so on every other page
 * an `entity` header stays an unsupported column. `reader` is for a body-only reader that decides nothing about what a page
 * may hold (the withdrawal overlay, the remote-read strip): every write and import is parsed for its page, so only a
 * holding page can carry the column, and such a reader reads it wherever it finds it.
 */
export interface FactsFenceParseOpts { slug?: string | null; reader?: boolean }
const readsEntity = (opts?: FactsFenceParseOpts): boolean => opts?.reader === true || isHoldingSlug(opts?.slug);

// HTML-comment fence markers — verbatim per spec. Same shape as the takes
// fence markers so anyone who's seen one immediately recognizes the other.
export const FACTS_FENCE_BEGIN = '<!--- gbrain:facts:begin -->';
export const FACTS_FENCE_END   = '<!--- gbrain:facts:end -->';

export function hasRepeatedFactsFenceMarker(body: string): boolean {
  if (!body.includes(FACTS_FENCE_BEGIN) && !body.includes(FACTS_FENCE_END)) return false;
  const code = scanMarkdownCode(body);
  return repeatsOutsideCode(body, FACTS_FENCE_BEGIN, code) || repeatsOutsideCode(body, FACTS_FENCE_END, code);
}

export function hasRepeatedSectionFactsFence(body: string): boolean {
  if (!hasRepeatedFactsFenceMarker(body)) return false;
  const split = timelineSentinelOffset(body);
  if (split === -1) return true;
  return hasRepeatedFactsFenceMarker(body.slice(0, split)) || hasRepeatedFactsFenceMarker(body.slice(split));
}

function assertSingleFactsFence(body: string, wholePage = false): void {
  if (wholePage ? !hasRepeatedSectionFactsFence(body) : !hasRepeatedFactsFenceMarker(body)) return;
  throw new FenceRewriteRefusal('facts', ['FACTS_FENCE_REPEATED_MARKER: multiple facts fence markers in one section']);
}

// Mirror src/core/engine.ts FactKind. Re-declared (not imported) because
// the fence parser has zero engine dependencies — it must run in pure-
// markdown contexts (the chunker strip, the CI invariant check) where
// importing engine.ts pulls a large DB-shaped transitive graph.
export type FactKind = 'event' | 'preference' | 'commitment' | 'belief' | 'fact' | 'idea';
export type FactAttribution = 'user' | 'assistant' | 'other';
const ATTRIBUTION_VALUES: ReadonlySet<string> = new Set(['user', 'assistant', 'other']);

// Mirror src/core/engine.ts FactVisibility ('private' | 'world'). Binary
// gate per the existing takes D21 contract — drives the chunker strip
// (Layer A) and the get_page response strip (Layer B).
export type FactVisibility = 'private' | 'world';

export type FactNotability = 'high' | 'medium' | 'low';

export const KIND_VALUES: ReadonlySet<string> = new Set([
  'event', 'preference', 'commitment', 'belief', 'fact', 'idea',
]);
const VISIBILITY_VALUES: ReadonlySet<string> = new Set(['private', 'world']);
const NOTABILITY_VALUES: ReadonlySet<string> = new Set(['high', 'medium', 'low']);

/** Parsed shape of a single fence row. */
export interface ParsedFact {
  rowNum: number;
  claim: string;          // strikethrough markers stripped on parse
  kind: FactKind;
  confidence: number;     // 0..1; out-of-range cells are FACTS_TABLE_MALFORMED
  visibility: FactVisibility;
  notability: FactNotability;
  validFrom?: string;     // ISO date 'YYYY-MM-DD' (or empty)
  validUntil?: string;
  source?: string;
  context?: string;
  /** Who made the claim, from the note that ends the `context` cell (facts/claim-origin.ts); `context` is the text before it. */
  origin?: ClaimOrigin;
  active: boolean;        // false when claim was wrapped in `~~ ~~`
  /**
   * v0.32.2 strikethrough semantics. Both are mutually exclusive with `active=true`.
   *   - `supersededBy` set: the row was superseded by another fence row;
   *     `context` matches `/superseded by #(\d+)/i`.
   *   - `forgotten` true: the user invoked `gbrain forget` on this row;
   *     `context` matches `/^forgotten:/i`.
   * When neither is set but `active=false`, the row is "inactive for
   * unrecognized reason" — the parser preserves it (markdown source-of-
   * truth contract) but downstream `extract-from-fence` treats it like
   * `forgotten` for DB-derivation purposes.
   */
  supersededBy?: number;
  forgotten?: boolean;
  /**
   * v0.35.4 typed-claim fields (D-CDX-5). Optional. When present, drives
   * `gbrain eval trajectory` + the `find_trajectory` MCP op chronological
   * regression detection. The fence layout widens from 10 to 14 columns
   * when any row in the table has a non-undefined typed field; otherwise
   * stays 10-cell for backward compat with existing fences.
   *
   *   - `claimMetric`: lowercase snake_case after normalization
   *     (`mrr`, `arr`, `team_size`, …). Free-text labels accepted; the
   *     parser does not enforce the seed-map allow-list.
   *   - `claimValue`: numeric, finite. Empty cell → undefined; `2.5M` /
   *     `900k` / `$1.2B` scale; an unparseable cell is a malformed row.
   *   - `claimUnit`: free-form unit string (`USD`, `people`, `pct`, …).
   *   - `claimPeriod`: free-form period string (`monthly`, `annual`, …)
   *     or undefined for non-periodic metrics.
   */
  claimMetric?: string;
  claimValue?: number;
  claimUnit?: string;
  claimPeriod?: string;
  /**
   * Speaker attribution (15th column): who asserted the claim. A row carrying
   * it is written 15 cells wide with the typed-claim cells padded empty;
   * every other row keeps its width. Parsers that predate the column read
   * the first 14 cells and ignore the 15th; writers that predate it drop
   * the cell on rewrite.
   */
  attributedTo?: FactAttribution;
  /** #13567: the confidence cell as it was written, where two decimals would change it. */
  writtenConfidence?: string;
  /** #13567: the claim_value cell as it was written, where it is not the plain number: `€1,200`, `1.2M`. */
  writtenClaimValue?: string;
  /** GST-2492: on `memory/unattributed` only, the entity a held row is about (its page does not exist yet). */
  entity?: string;
}

export interface FactsFenceParseResult {
  facts: ParsedFact[];
  warnings: string[];
  /**
   * Location-only warnings for content the parser tolerated on read/import but
   * `renderFactsTable` cannot round-trip without loss (such as non-table lines
   * inside the fence). Omitted when empty; whole-fence rewriters refuse when non-empty.
   */
  rewriteWarnings?: string[];
}


/**
 * Strict numeric cell for typed-claim values: a plain or scientific number,
 * comma thousands separators only in the `1,234,567` shape, an optional
 * leading currency symbol, and an optional k / M / B magnitude suffix
 * (`2.5M` is 2,500,000). Empty → undefined; any other shape → null, which
 * the parser reports as FACTS_TABLE_MALFORMED rather than storing a wrong
 * numeric prefix (`1,5` → 15, `0.9abc` → 0.9).
 */
const NUMERIC_CELL_RE = /^([+-]?)[$€£]?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)((?:[eE][+-]?\d+)?)\s*([kmb]?)$/i;
const MAGNITUDE: Record<string, number> = { '': 1, k: 1e3, m: 1e6, b: 1e9 };

export function parseNumericCell(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = NUMERIC_CELL_RE.exec(trimmed);
  if (!m) return null;
  const [, sign, digits, exponent, suffix] = m;
  const n = Number(`${sign}${digits.replace(/,/g, '')}${exponent}`) * MAGNITUDE[suffix.toLowerCase()];
  return Number.isFinite(n) ? n : null;
}

/** #6385: the facts columns in canonical order (`#` is the row number), as the header names them. */
export const FACTS_FENCE_COLUMNS = [
  '#', 'claim', 'kind', 'confidence', 'visibility', 'notability', 'valid_from', 'valid_until', 'source', 'context',
  'claim_metric', 'claim_value', 'claim_unit', 'claim_period', 'attributed_to',
] as const;
/** GST-2492: `memory/unattributed`'s columns, the canonical ones then `entity`; every other page keeps FACTS_FENCE_COLUMNS. */
export const HOLDING_FACTS_COLUMNS = [...FACTS_FENCE_COLUMNS, 'entity'] as const;
export type FactsFenceColumn = typeof HOLDING_FACTS_COLUMNS[number];
/** Columns a header may leave out, and a row may omit at its end. */
export const FACTS_OPTIONAL_COLUMNS: ReadonlySet<string> = new Set(['context', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period', 'attributed_to', 'entity']);

/**
 * #6385: the column each cell of a row is read as, from the header cells, or
 * why the header cannot be read. Every header cell must name a facts column
 * once, and every required column must be named. A header in canonical order
 * is a prefix of the canonical layout, so cells past it keep their canonical
 * meaning (a 14-cell typed row under the 10-column header); any other header
 * is the whole layout.
 */
export function factsHeaderLayout(headerCells: readonly string[], columns: readonly FactsFenceColumn[] = FACTS_FENCE_COLUMNS):
  { layout: FactsFenceColumn[]; named: number } | { problem: string } {
  const names = headerCells.map(cell => cell.trim().toLowerCase());
  const seen = new Set<string>();
  for (const name of names) {
    if (!(columns as readonly string[]).includes(name)) return { problem: `unsupported header column "${name}"` };
    if (seen.has(name)) return { problem: `duplicate header column "${name}"` };
    seen.add(name);
  }
  const missing = columns.find(column => !FACTS_OPTIONAL_COLUMNS.has(column) && !seen.has(column));
  if (missing) return { problem: `header has no "${missing}" column` };
  const canonical = names.every((name, i) => name === columns[i]);
  return { layout: canonical ? [...columns] : names as FactsFenceColumn[], named: names.length };
}

/**
 * #6385: why a row cannot be read under a header layout, or null. A row may
 * omit only trailing optional columns the header names; cells past the
 * layout must be empty, since a value there has no column to mean.
 */
export function factsRowProblem(layout: readonly FactsFenceColumn[], named: number, cells: readonly string[]): 'short' | 'extra' | null {
  if (cells.slice(layout.length).some(cell => cell.trim())) return 'extra';
  return layout.slice(cells.length, named).some(column => !FACTS_OPTIONAL_COLUMNS.has(column)) ? 'short' : null;
}

const SUPERSEDED_BY_CONTEXT_RE = /(superseded by #)(\d+)/i;

function parseSupersededByFromContext(context: string | undefined): number | undefined {
  if (!context) return undefined;
  const m = SUPERSEDED_BY_CONTEXT_RE.exec(context);
  if (!m) return undefined;
  const n = parseInt(m[2], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function effectiveSupersededBy(fact: ParsedFact): number | undefined {
  if (fact.active) return undefined;
  return parseSupersededByFromContext(fact.context) ?? fact.supersededBy;
}

function rewriteSupersededByContext(context: string | undefined, from: number, to: number): string | undefined {
  if (!context) return context;
  return context.replace(SUPERSEDED_BY_CONTEXT_RE, (match, prefix: string, digits: string) =>
    parseInt(digits, 10) === from ? `${prefix}${to}` : match,
  );
}

function parseForgottenFromContext(context: string | undefined): boolean {
  if (!context) return false;
  return /^forgotten\s*:/i.test(context.trim());
}

/**
 * Slice the body between the fence markers and parse the table.
 * Returns empty facts + empty warnings when no fence is present.
 *
 * Strict on canonical shape, lenient on hand-edits — malformed rows are
 * skipped with a warning, the rest of the table still parses. Callers
 * (extract-facts cycle phase, doctor) surface warnings as
 * `FACTS_TABLE_MALFORMED` sync-failures entries.
 */
export function parseFactsFence(body: string): FactsFenceParseResult {
  return parseFactsFenceFor(body);
}

/**
 * GST-2497: one write reads the same table many times (the withdrawal overlay, the chunker, the remote-read strip, the
 * refusal scan). A table's parse depends only on its text, whether the `entity` column is read and which folder's
 * entities a folder holding page may hold, so the newest few parses are kept under that key (at most 8, and 16M
 * characters of table text) and every caller gets its own copy.
 */
const PARSE_CACHE_LIMIT = 8;
const PARSE_CACHE_MAX_CHARS = 16 * 1024 * 1024;
const parseCache = new Map<string, FactsFenceParseResult>();
let cachedChars = 0;
let tableParses = 0;
/** Test seam: how many fence tables parseFactsFenceFor has parsed in this process, cached reads excluded. */
export const factsFenceTableParses = (): number => tableParses;

/** parseFactsFence for a known page: `memory/unattributed` also reads its `entity` column (GST-2492). */
export function parseFactsFenceFor(body: string, opts?: FactsFenceParseOpts): FactsFenceParseResult {
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const warnings: string[] = [];

  if (beginIdx === -1 && endIdx === -1) return { facts: [], warnings };
  if (beginIdx === -1 || endIdx === -1) {
    warnings.push('FACTS_FENCE_UNBALANCED: missing begin or end marker');
    return { facts: [], warnings };
  }
  if (endIdx < beginIdx) {
    warnings.push('FACTS_FENCE_UNBALANCED: end marker before begin');
    return { facts: [], warnings };
  }
  const inner = body.slice(beginIdx + FACTS_FENCE_BEGIN.length, endIdx);
  const folder = isHoldingSlug(opts?.slug) && opts?.slug !== UNATTRIBUTED_MEMORY_SLUG ? opts!.slug : '';
  const key = `${readsEntity(opts) ? 1 : 0}\0${folder}\0${inner}`;
  const hit = parseCache.get(key);
  const parsed = hit ?? parseFactsTable(inner, opts);
  if (hit) parseCache.delete(key);
  else cachedChars += key.length;
  parseCache.set(key, parsed);
  for (const old of parseCache.keys()) {
    if (parseCache.size <= PARSE_CACHE_LIMIT && cachedChars <= PARSE_CACHE_MAX_CHARS) break;
    parseCache.delete(old);
    cachedChars -= old.length;
  }
  return {
    facts: parsed.facts.map(fact => ({ ...fact })),
    warnings: [...parsed.warnings],
    ...(parsed.rewriteWarnings?.length ? { rewriteWarnings: [...parsed.rewriteWarnings] } : {}),
  };
}

/** All stored blocks, for restoring hidden rows only. A repeated section is never a canonical projection. */
export function parseAllFactsFencesFor(body: string, opts?: FactsFenceParseOpts): FactsFenceParseResult {
  if (!hasRepeatedFactsFenceMarker(body)) return parseFactsFenceFor(body, opts);
  const code = scanMarkdownCode(body);
  const result: FactsFenceParseResult = { facts: [], warnings: [] };
  const rewriteWarnings: string[] = [];
  let begin = indexOfOutsideCode(body, FACTS_FENCE_BEGIN, 0, code);
  let end = indexOfOutsideCode(body, FACTS_FENCE_END, 0, code);
  while (begin !== -1 || end !== -1) {
    if (end !== -1 && (begin === -1 || end < begin)) {
      result.warnings.push('FACTS_FENCE_UNBALANCED: missing begin or end marker');
      end = indexOfOutsideCode(body, FACTS_FENCE_END, end + FACTS_FENCE_END.length, code);
      continue;
    }
    const start = begin + FACTS_FENCE_BEGIN.length;
    const next = indexOfOutsideCode(body, FACTS_FENCE_BEGIN, start, code);
    if (end === -1 || (next !== -1 && next < end)) {
      result.warnings.push('FACTS_FENCE_UNBALANCED: missing begin or end marker');
    } else {
      const parsed = parseFactsTable(body.slice(start, end), opts);
      for (const fact of parsed.facts) result.facts.push(fact);
      for (const warning of parsed.warnings) result.warnings.push(warning);
      if (parsed.rewriteWarnings) for (const rw of parsed.rewriteWarnings) rewriteWarnings.push(rw);
      end = indexOfOutsideCode(body, FACTS_FENCE_END, end + FACTS_FENCE_END.length, code);
    }
    begin = next;
  }
  return rewriteWarnings.length ? { ...result, rewriteWarnings } : result;
}

function parseFactsTable(inner: string, opts?: FactsFenceParseOpts): FactsFenceParseResult {
  tableParses++;
  const warnings: string[] = [];
  const rewriteWarnings: string[] = [];
  const lines = inner.split('\n');
  const facts: ParsedFact[] = [];
  let sawHeader = false;
  let layout: FactsFenceColumn[] = [];
  let named = 0;
  const seenRowNums = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = parseRowCells(line);
    if (!cells) {
      rewriteWarnings.push(`FACTS_FENCE_NON_TABLE_LINE: non-table line inside facts fence (line ${i + 1})`);
      continue;
    }

    // Header row: cells include 'claim' and 'kind' (case-insensitive). #6385:
    // cells are then read by the column the header names, so a header this
    // parser cannot map reads no rows (a rewrite refuses; the repair lane
    // maps aliases and order).
    if (!sawHeader) {
      const lower = cells.map(c => c.toLowerCase());
      if (lower.includes('claim') && lower.includes('kind')) {
        sawHeader = true;
        const header = factsHeaderLayout(cells, readsEntity(opts) ? HOLDING_FACTS_COLUMNS : FACTS_FENCE_COLUMNS);
        if ('problem' in header) {
          warnings.push(`FACTS_TABLE_MALFORMED: ${header.problem}`);
          return { facts: [], warnings, ...(rewriteWarnings.length ? { rewriteWarnings } : {}) };
        }
        ({ layout, named } = header);
        continue;
      }
      warnings.push(`FACTS_TABLE_MALFORMED: row before header: "${line.trim()}"`);
      continue;
    }

    // Separator row (just dashes/colons) — skip.
    if (isSeparatorRow(cells)) continue;

    // A row may drop trailing optional cells (markdown editors often drop an
    // empty trailing context); a required cell or a value past the layout is
    // a malformed row.
    const shape = factsRowProblem(layout, named, cells);
    if (shape === 'short') {
      warnings.push(`FACTS_TABLE_MALFORMED: only ${cells.length} cells in row "${line.trim()}"`);
      continue;
    }
    if (shape === 'extra') {
      warnings.push(`FACTS_TABLE_MALFORMED: ${cells.length} cells in row "${line.trim()}", more than its ${layout.length} columns`);
      continue;
    }

    const cell = (column: FactsFenceColumn): string => cells[layout.indexOf(column)] ?? '';
    const rowNumStr = cell('#'), claimRaw = cell('claim'), kindRaw = cell('kind'), confidenceRaw = cell('confidence');
    const visibilityRaw = cell('visibility'), notabilityRaw = cell('notability');
    const validFromRaw = cell('valid_from'), validUntilRaw = cell('valid_until'), sourceRaw = cell('source'), contextRaw = cell('context');
    const claimMetricRaw = cell('claim_metric'), claimValueRaw = cell('claim_value'), claimUnitRaw = cell('claim_unit');
    const claimPeriodRaw = cell('claim_period'), attributedToRaw = cell('attributed_to'), entityRaw = cell('entity');

    const rowNum = parseInt(rowNumStr, 10);
    if (!Number.isFinite(rowNum) || rowNum <= 0) {
      warnings.push(`FACTS_TABLE_MALFORMED: invalid row_num "${rowNumStr}"`);
      continue;
    }
    if (seenRowNums.has(rowNum)) {
      warnings.push(`FACTS_ROW_NUM_COLLISION: duplicate row_num ${rowNum}`);
      continue;
    }
    seenRowNums.add(rowNum);

    const kind = kindRaw.trim().toLowerCase();
    if (!KIND_VALUES.has(kind)) {
      warnings.push(`FACTS_TABLE_MALFORMED: unknown kind "${kindRaw}" (expected event|preference|commitment|belief|fact|idea)`);
      continue;
    }

    const visibility = visibilityRaw.trim().toLowerCase();
    if (!VISIBILITY_VALUES.has(visibility)) {
      warnings.push(`FACTS_TABLE_MALFORMED: unknown visibility "${visibilityRaw}" (expected private|world)`);
      continue;
    }

    const notability = notabilityRaw.trim().toLowerCase();
    if (!NOTABILITY_VALUES.has(notability)) {
      warnings.push(`FACTS_TABLE_MALFORMED: unknown notability "${notabilityRaw}" (expected high|medium|low)`);
      continue;
    }

    const confidence = parsePlainNumberCell(confidenceRaw);
    if (confidence === undefined) {
      warnings.push(`FACTS_TABLE_MALFORMED: non-numeric confidence "${confidenceRaw}" in row ${rowNumStr}`);
      continue;
    }
    if (confidence < 0 || confidence > 1) {
      warnings.push(`FACTS_TABLE_MALFORMED: confidence "${confidenceRaw}" in row ${rowNumStr} is outside 0..1`);
      continue;
    }

    const claimValue = parseNumericCell(claimValueRaw);
    if (claimValue === null) {
      warnings.push(`FACTS_TABLE_MALFORMED: non-numeric claim_value "${claimValueRaw.trim()}" in row ${rowNumStr} (expected a number, optionally 1,234 separators or a k/M/B suffix)`);
      continue;
    }

    const attributedTo = attributedToRaw.trim().toLowerCase();
    if (attributedTo && !ATTRIBUTION_VALUES.has(attributedTo)) {
      warnings.push(`FACTS_TABLE_MALFORMED: unknown attributed_to "${attributedToRaw.trim()}" in row ${rowNumStr} (expected user|assistant|other)`);
      continue;
    }

    // GST-2492: a held row's entity is a page slug; any other cell is a fence problem, so the page is held, never misfiled.
    // A folder's holding page holds only entities of that folder.
    const entity = entityRaw.trim();
    if (entity && (!isOpPageSlug(entity) || isHoldingSlug(entity)
      || isHoldingSlug(opts?.slug) && opts?.slug !== UNATTRIBUTED_MEMORY_SLUG && folderHoldingSlug(entity) !== opts?.slug)) {
      warnings.push(`FACTS_TABLE_MALFORMED: invalid entity "${entity}" in row ${rowNumStr} (expected a page slug such as people/alice-example)`);
      continue;
    }

    const { text: claimText, struck } = stripStrikethrough(claimRaw);
    const { context, origin } = splitClaimOrigin(parseStringCell(contextRaw));
    const supersededBy = struck ? parseSupersededByFromContext(context) : undefined;
    const forgotten    = struck && parseForgottenFromContext(context);

    facts.push({
      rowNum,
      claim: claimText,
      kind: kind as FactKind,
      confidence,
      visibility: visibility as FactVisibility,
      notability: notability as FactNotability,
      validFrom:  parseStringCell(validFromRaw),
      validUntil: parseStringCell(validUntilRaw),
      source:     parseStringCell(sourceRaw),
      context,
      ...(origin ? { origin } : {}),
      active: !struck,
      supersededBy,
      forgotten,
      // v0.35.4 — typed-claim fields, all optional.
      claimMetric: parseStringCell(claimMetricRaw),
      claimValue,
      claimUnit:   parseStringCell(claimUnitRaw),
      claimPeriod: parseStringCell(claimPeriodRaw),
      ...(attributedTo ? { attributedTo: attributedTo as FactAttribution } : {}),
      ...(entity ? { entity } : {}),
      ...(plainDecimal(formatConfidence(confidence)) === plainDecimal(confidenceRaw) ? {} : { writtenConfidence: confidenceRaw.trim() }),
      ...(claimValue === undefined || String(claimValue) === claimValueRaw.trim() ? {} : { writtenClaimValue: claimValueRaw.trim() }),
    });
  }

  if (!sawHeader && facts.length === 0 && lines.some(l => l.trim().startsWith('|'))) {
    warnings.push('FACTS_TABLE_MALFORMED: pipe-rows present but no recognizable header');
  }

  return { facts, warnings, ...(rewriteWarnings.length ? { rewriteWarnings } : {}) };
}

/**
 * The whitespace the codec changes about a claim, and nothing else: cells are
 * trimmed (JavaScript `trim`, Unicode whitespace including NBSP) and CRLF/CR
 * come back as LF. Two claims equal under this normalization render and parse
 * to the same fence row text; the fact adoption (#6278) accepts exactly this
 * difference between a stored legacy claim and its parsed fence cell.
 */
export function normalizeClaimWhitespace(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

/**
 * #13216, #13167: whether two claims are the same statement. An embedding puts "leaves before breakfast" and "leaves
 * after breakfast" as close together as two rewordings, in every language, and a merge drops one of the two for good, so
 * only equal text counts, apart from extra spaces and the capital of a first word of four letters or more ("Said hello",
 * "said  hello"; "Mg" is not "mg"). No other difference is safe: "No, more tests are needed" is not "No more tests are needed",
 * `x²` is not `x2`, and "is in the red" is not "is in red".
 */
export function sameStatementText(a: string, b: string): boolean {
  const written = (text: string) => normalizeClaimWhitespace(text).replace(/[^\S\n]+/g, ' ').replace(/^\p{Lu}(?=\p{Ll}{3})/u, first => first.toLowerCase());
  return written(a) === written(b);
}

/**
 * `<`, `>`, `!=`, `$`, `%`, a minus or `~` before a number or an amount, `-`, `/`, `:`, `*`, `^` or `,` between two digits,
 * the plus or minus of a grade or blood group ("BBB-", "O-"), an amount in parentheses ("(12%)", a loss in accounting),
 * and foot and inch marks. It reads text whose whitespace is single spaces, and no part of it can match a long run.
 */
const CLAIM_MARKS = /[<>]=?|!=|[$%]|(?<=\d ?)[-\u2013/:*^](?= ?\d)|(?<=\d),(?=\d)|(?<![\p{L}\p{N}])[-\u2013~](?= ?(?:\p{Sc}|[A-Z]{3}(?![\p{L}\p{N}]))? ?\.?\d)|(?<=(?<![\p{L}\p{N}])\p{Lu}{1,3})[-\u2013](?![\p{L}\p{N}])|\((?= ?(?:\p{Sc} ?[\d.,]{1,30} ?\p{L}{0,3}|[\d.,]{1,30} ?%) ?\))|(?<=\d)['"\u2019\u201d]/gu;
const MARK_ALIAS: Readonly<Record<string, string>> = { '\u2013': '-', '\u2019': "'", '\u201d': '"' };

/**
 * The marks in a claim that change a number or a comparison, each with its place among the letters, digits and symbols.
 * `gbrain_fact_fingerprint` turns them into spaces, so "is -5" and "is 5", or "< 5%" and "> 5%", share a fingerprint and
 * are still two facts (#13216). Text that differs only in other punctuation, capitals or spacing has the same marks.
 */
export function claimMarks(claim: string): string {
  const text = claim.replace(/\s+/g, ' ');
  let marks = '', place = 0, read = 0;
  for (const { 0: mark, index } of text.matchAll(CLAIM_MARKS)) {
    place += text.slice(read, index).replace(/[\s\p{P}\p{S}]/gu, '').length;
    read = index;
    marks += `${place}${MARK_ALIAS[mark] ?? mark} `;
  }
  return marks;
}

/**
 * #6650: why a parsed fence cell does not read back as the legacy fact the
 * fact-fence adoption assigns to it, or null when it does. The planner runs it
 * on the whole fence it renders and the publisher re-checks it before
 * adopting, so the two can never disagree.
 */
export function fenceCellReadBackProblem(cell: ParsedFact | undefined, fact: { fact: string; visibility: string }):
  'row_missing' | 'struck' | 'empty' | 'visibility' | 'text' | null {
  if (!cell) return 'row_missing';
  if (!cell.active) return 'struck';
  if (cell.claim === '') return 'empty';
  if (cell.visibility !== fact.visibility) return 'visibility';
  if (normalizeClaimWhitespace(cell.claim) !== normalizeClaimWhitespace(fact.fact)) return 'text';
  return null;
}

/**
 * Render an instant for a `valid_from` / `valid_until` cell. A UTC-midnight
 * value keeps the `YYYY-MM-DD` shape (date-only cells never churn); any other
 * instant is written as a UTC timestamp to the second, so a TTL or a default
 * "now" valid_from survives a re-read of the fence instead of being truncated
 * to the UTC date (which expired same-day TTLs and stamped evening writes west
 * of UTC with tomorrow's date). The parser already accepts both shapes.
 */
export function formatFenceDate(d: Date): string {
  const iso = d.toISOString();
  if (iso.endsWith('T00:00:00.000Z')) return iso.slice(0, 10);
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

function formatConfidence(c: number): string {
  if (Number.isInteger(c)) return c.toFixed(1);
  return String(parseFloat(c.toFixed(2)));
}

/**
 * Render a facts array back to a fenced markdown table. Round-trip safe
 * with parseFactsFence. Same tight-column-padding posture as takes-fence
 * (one space per side, readable but not pretty-printed).
 *
 * Round-trip preservation is the safety net for the system-of-record
 * invariant: every CLI that re-renders a fence (forgetFactInFence,
 * upsertFactRow, the v0_32_2 migration backfill) must read existing rows
 * via parseFactsFence and pass them through renderFactsTable so existing
 * fence state survives unrelated edits to other rows. `plainNumbers` drops the numbers' own text (#13567), for a comparison
 * with a table that a version before it, or the database alone, rendered.
 */
export function renderFactsTable(facts: ParsedFact[], opts: { plainNumbers?: boolean } = {}): string {
  // v0.35.4 (D-CDX-5): widen to 14 cells when ANY row has a non-undefined
  // typed-claim field. Otherwise stay at the 10-cell legacy shape so
  // existing fences don't get widened on unrelated rewrites (no churn diff
  // noise).
  const anyTyped = facts.some(f =>
    f.claimMetric !== undefined ||
    f.claimValue  !== undefined ||
    f.claimUnit   !== undefined ||
    f.claimPeriod !== undefined,
  );
  // Speaker attribution widens the header to 15; only rows that carry it
  // are written 15 cells wide (typed cells padded), others keep their width.
  // GST-2492: a held row (memory/unattributed) names its entity in a 16th column, after attributed_to.
  const anyEntity = facts.some(f => f.entity !== undefined);
  const anyAttributed = anyEntity || facts.some(f => f.attributedTo !== undefined);
  const wide = anyTyped || anyAttributed;
  const header = wide
    ? `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period |${anyAttributed ? ' attributed_to |' : ''}${anyEntity ? ' entity |' : ''}`
    : `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |`;
  const separator = wide
    ? `|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|--------------|-------------|------------|--------------|${anyAttributed ? '---------------|' : ''}${anyEntity ? '--------|' : ''}`
    : `|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|`;
  const rows = facts.map(f => {
    const claimCell = f.active ? f.claim : `~~${f.claim}~~`;
    const confidenceCell = !opts.plainNumbers && f.writtenConfidence && parsePlainNumberCell(f.writtenConfidence) === f.confidence ? escapeFenceCell(f.writtenConfidence) : formatConfidence(f.confidence);
    const base = `| ${f.rowNum} | ${escapeFenceCell(claimCell)} | ${f.kind} | ${confidenceCell} | ${f.visibility} | ${f.notability} | ${escapeFenceCell(f.validFrom ?? '')} | ${escapeFenceCell(f.validUntil ?? '')} | ${escapeFenceCell(f.source ?? '')} | ${escapeFenceCell(joinClaimOrigin(f.context, f.origin))} |`;
    if (!wide) return base;
    const valueCell = f.claimValue === undefined ? '' : !opts.plainNumbers && f.writtenClaimValue && parseNumericCell(f.writtenClaimValue) === f.claimValue ? f.writtenClaimValue : String(f.claimValue);
    const typed = `${base} ${escapeFenceCell(f.claimMetric ?? '')} | ${escapeFenceCell(valueCell)} | ${escapeFenceCell(f.claimUnit ?? '')} | ${escapeFenceCell(f.claimPeriod ?? '')} |`;
    if (f.entity) return `${typed} ${f.attributedTo ?? ''} | ${escapeFenceCell(f.entity)} |`;
    return f.attributedTo ? `${typed} ${f.attributedTo} |` : typed;
  });
  // #4615: the leading double-'' emits a BLANK LINE between the begin marker
  // and the header. The marker is an HTML block; with only one newline after
  // it, GFM parsers (Obsidian 1.3.2+, GitHub, VS Code) treat the pipe rows as
  // a paragraph continuation and show raw pipes instead of a table. The
  // parser skips blank lines, so this is round-trip safe.
  const inner = ['', '', header, separator, ...rows, ''].join('\n');
  return `${FACTS_FENCE_BEGIN}${inner}${FACTS_FENCE_END}`;
}

/**
 * #2044 / #4548 row-level, visibility-aware restoration merge for the
 * remote write-back boundary (import-file.ts), replacing the original
 * whole-block swap (which only fired when the incoming fence went to
 * exactly zero facts).
 *
 * `get_page`/`fetch` strip non-'world' rows before an untrusted
 * (`ctx.remote !== false`) caller ever sees them, so a documented
 * get_page -> edit -> put_page round-trip arrives MISSING rows the caller
 * structurally could not have seen — their absence is not an intentional
 * delete. Conversely, 'world'-visible rows WERE fully visible, so an
 * edit/deletion of one is the caller's and must be honored (#4554).
 *
 * Rules:
 *   - Only non-'world' rows of the existing fence are restoration
 *     candidates. World rows are NEVER restored — a legitimate deletion
 *     stays deleted.
 *   - A hidden row whose rowNum is absent from the incoming fence is
 *     restored at its stable rowNum (cross-page `#F<N>` refs survive).
 *   - A hidden row whose rowNum APPEARS in the incoming fence with a
 *     DIFFERENT claim is a rowNum collision: the caller never saw that
 *     number, so the incoming row is a caller-authored addition that
 *     landed on a hidden number. The hidden row keeps its stable number;
 *     the caller's row is renumbered onto fresh appended numbers
 *     (max rowNum across both sets + 1), matching upsertFactRow's
 *     append-only contract. Incoming `superseded by #N` links targeting a
 *     renumbered row are rewritten to the new number (matching
 *     `parseSupersededByFromContext`) unless the same `(rowNum, claim)`
 *     identity already carried that `supersededBy` link in `existing`.
 *   - Same rowNum + same claim: the caller already carries the row (e.g.
 *     a full-content write-through) — the incoming version wins, nothing
 *     restored, so the merge is idempotent.
 *   - GST-2891: `held` names world rows of the existing fence held from the
 *     writer (a world cell whose fact is stored narrower, which a world-only
 *     reader never saw). Each is restored like a hidden row, as stored. A
 *     same-claim incoming row at its number cannot reword it: the stored
 *     cells win and only the writer's visibility is kept (a held row is a
 *     world cell, so that can only narrow it: the GST-2511 withdrawal).
 *   - `apart` names existing rows the writer cannot have read and somebody
 *     else added (facts/page-save-facts.ts). A row at such a number is
 *     always a collision, so stating the hidden claim looks like any other.
 *   - Either side parsing with warnings returns null: re-rendering a
 *     fence we could not fully parse would drop its unparsed rows. The
 *     remote write-back (import-hidden-rows.ts) then refuses the write
 *     unless it keeps the rows anyway.
 *
 * Returns null when there is nothing to restore (pure-world fence, no
 * hidden rows missing, or a non-authoritative parse) — the caller writes
 * the incoming fence as-is. Pure and side-effect-free.
 */
export function restoreHiddenFactRows(
  incoming: { facts: ParsedFact[]; warnings: string[]; rewriteWarnings?: string[] },
  existing: { facts: ParsedFact[]; warnings: string[]; rewriteWarnings?: string[] },
  held: ReadonlySet<number> = new Set(),
  minNextRowNum = 0,
  apart: ReadonlySet<number> = new Set(),
): { merged: ParsedFact[]; restored: ParsedFact[]; renumbered: Array<{ from: number; to: number }> } | null {
  if (fenceRewriteWarnings(incoming).length > 0 || fenceRewriteWarnings(existing).length > 0) return null;
  const hidden = existing.facts.filter((f) => f.visibility !== 'world' || held.has(f.rowNum));
  if (hidden.length === 0) return null;

  const incomingByRowNum = new Map(incoming.facts.map((f) => [f.rowNum, f]));
  const restored: ParsedFact[] = [];
  const collidingRowNums = new Set<number>();
  const heldAsStored = new Map<number, ParsedFact>();
  for (const h of hidden) {
    const inc = incomingByRowNum.get(h.rowNum);
    if (!inc) {
      restored.push(h);
    } else if (inc.claim !== h.claim || apart.has(h.rowNum)) {
      collidingRowNums.add(h.rowNum);
      restored.push(h);
    } else if (h.visibility === 'world') {
      heldAsStored.set(h.rowNum, { ...h, visibility: inc.visibility });
    }
    // claim-equal hidden row: incoming already carries the row; keep the incoming version.
  }
  if (restored.length === 0 && heldAsStored.size === 0) return null;

  let next = Math.max(
    0,
    minNextRowNum,
    ...incoming.facts.map((f) => f.rowNum),
    ...existing.facts.map((f) => f.rowNum),
  ) + 1;
  const renumbered: Array<{ from: number; to: number }> = [];
  const renumberedByFrom = new Map<number, number>();
  for (const f of incoming.facts) {
    if (heldAsStored.has(f.rowNum) || !collidingRowNums.has(f.rowNum)) continue;
    const to = next++;
    renumbered.push({ from: f.rowNum, to });
    renumberedByFrom.set(f.rowNum, to);
  }
  const storedSupersededBy = new Set<string>();
  if (renumberedByFrom.size > 0) {
    for (const f of existing.facts) {
      const target = effectiveSupersededBy(f);
      if (target !== undefined && renumberedByFrom.has(target)) {
        storedSupersededBy.add(`${f.rowNum}\u0000${target}\u0000${f.claim}`);
      }
    }
  }
  const kept = incoming.facts.map((f) => {
    const asStored = heldAsStored.get(f.rowNum);
    if (asStored) return asStored;
    const toRowNum = renumberedByFrom.get(f.rowNum);
    let updated = toRowNum !== undefined ? { ...f, rowNum: toRowNum } : f;
    if (renumberedByFrom.size > 0) {
      const target = effectiveSupersededBy(f);
      const rewrittenTarget = target !== undefined ? renumberedByFrom.get(target) : undefined;
      if (
        rewrittenTarget !== undefined
        && (toRowNum !== undefined || !storedSupersededBy.has(`${f.rowNum}\u0000${target}\u0000${f.claim}`))
      ) {
        const nextContext = rewriteSupersededByContext(f.context, target!, rewrittenTarget);
        updated = {
          ...updated,
          supersededBy: rewrittenTarget,
          ...(nextContext !== f.context ? { context: nextContext } : {}),
        };
      }
    }
    return updated;
  });
  const merged = [...kept, ...restored].sort((a, b) => a.rowNum - b.rowNum);
  return { merged, restored, renumbered };
}

/**
 * #11003: the stored rows of a section that repeats its facts fence (a legacy page), settled so restoreHiddenFactRows
 * can merge them like one fence. Blocks of such a section can hold different rows under one row number, so each
 * distinct stored hidden row (non-world, or a world row in `held`) gets one fate:
 *   - kept at its number when the incoming fence carries it there (same number and cells; with `edits`, the remote
 *     write-back, also same number and claim, which restoreHiddenFactRows resolves to the incoming version, so an edit
 *     or strike of the row never leaves the old copy beside it) or when no other stored row shares its number;
 *   - dropped when its number is shared and the incoming fence carries its exact cells under another number (the
 *     writer already consolidated the blocks);
 *   - otherwise moved to a fresh number above every row of both fences and `minNextRowNum`.
 * Incoming rows are matched one to one: two stored rows with the same cells need two incoming rows to both count as
 * carried. Refused instead: an incoming world row at the number and claim of a stored non-world row (`downgrade`: a
 * second private copy would not unpublish it); a row to move whose number a stored `superseded by #N` cell points at
 * (`referenced`: the cell would name another claim) or is in `held` (`held`: a held row is known by its number).
 * `moved` counts the rows given a fresh number, the highest being `max`.
 */
export function settleRepeatedHiddenRows(
  incoming: readonly ParsedFact[],
  stored: readonly ParsedFact[],
  opts: { held?: ReadonlySet<number>; minNextRowNum?: number; edits?: boolean; extraReferenced?: ReadonlySet<number> } = {},
): { facts: ParsedFact[]; max: number; moved: number } | { refused: 'downgrade' | 'referenced' | 'held'; rowNum: number } {
  const cells = ({ rowNum: _rowNum, ...rest }: ParsedFact) => JSON.stringify(rest);
  const all = [...new Map(stored.map(f => [JSON.stringify(f), f])).values()];
  const plainCopies = new Set(all.filter(f => f.writtenConfidence || f.writtenClaimValue).map(f => JSON.stringify(factValues(f))));
  const distinct = all.filter(f => !plainCopies.has(JSON.stringify(f)));
  const sharing = new Map<number, number>();
  for (const f of distinct) sharing.set(f.rowNum, (sharing.get(f.rowNum) ?? 0) + 1);
  const referenced = new Set<number>([
    ...stored.flatMap(f => (f.supersededBy != null ? [f.supersededBy] : [])),
    ...incoming.flatMap(f => (f.supersededBy != null ? [f.supersededBy] : [])),
    ...(opts.extraReferenced ?? []),
  ]);
  const pool = new Map<number, ParsedFact[]>();
  for (const f of incoming) pool.set(f.rowNum, [...(pool.get(f.rowNum) ?? []), f]);
  const takeAt = (rowNum: number, match: (f: ParsedFact) => boolean): boolean => {
    const at = pool.get(rowNum) ?? [];
    const i = at.findIndex(match);
    if (i !== -1) at.splice(i, 1);
    return i !== -1;
  };
  const takeElsewhere = (skipRowNum: number, match: (f: ParsedFact) => boolean): boolean => {
    for (const [rowNum, at] of pool) {
      if (rowNum === skipRowNum) continue;
      const i = at.findIndex(match);
      if (i !== -1) { at.splice(i, 1); return true; }
    }
    return false;
  };
  const hidden = distinct.filter(f => f.visibility !== 'world' || opts.held?.has(f.rowNum) === true);
  for (const f of hidden) {
    if (f.visibility !== 'world' && pool.get(f.rowNum)?.some(c => c.claim === f.claim && c.visibility === 'world')) return { refused: 'downgrade', rowNum: f.rowNum };
  }
  const inPlace = new Set<ParsedFact>();
  for (const f of hidden) if (takeAt(f.rowNum, c => cells(c) === cells(f))) inPlace.add(f);
  const carried = new Set<ParsedFact>();
  for (const f of hidden) {
    if (inPlace.has(f) || f.visibility === 'world' || (sharing.get(f.rowNum) ?? 0) < 2) continue;
    if (takeElsewhere(f.rowNum, c => c.visibility !== 'world' && cells(c) === cells(f))) carried.add(f);
  }
  if (opts.edits) for (const f of hidden) if (!inPlace.has(f) && !carried.has(f) && takeAt(f.rowNum, c => c.claim === f.claim)) inPlace.add(f);
  let max = opts.minNextRowNum ?? 0;
  for (const f of incoming) max = Math.max(max, f.rowNum);
  for (const f of stored) max = Math.max(max, f.rowNum);
  let moved = 0;
  const hiddenRows = new Set(hidden);
  const facts = distinct.filter(f => !hiddenRows.has(f));
  for (const f of hidden) {
    if (carried.has(f)) continue;
    if (inPlace.has(f) || (sharing.get(f.rowNum) ?? 0) < 2) { facts.push(f); continue; }
    if (referenced.has(f.rowNum)) return { refused: 'referenced', rowNum: f.rowNum };
    if (opts.held?.has(f.rowNum)) return { refused: 'held', rowNum: f.rowNum };
    facts.push({ ...f, rowNum: ++max });
    moved++;
  }
  if (carried.size > 0) {
    const origClaims = new Map<number, Set<string>>();
    for (const s of distinct) {
      let set = origClaims.get(s.rowNum);
      if (!set) { set = new Set(); origClaims.set(s.rowNum, set); }
      set.add(s.claim);
    }
    const survivedAt = new Set<number>();
    for (const row of [...incoming, ...facts.filter(r => r.visibility !== 'world' || opts.held?.has(r.rowNum) === true)]) {
      if (origClaims.get(row.rowNum)?.has(row.claim)) survivedAt.add(row.rowNum);
    }
    for (const f of carried) {
      if (referenced.has(f.rowNum) && !survivedAt.has(f.rowNum)) return { refused: 'referenced', rowNum: f.rowNum };
    }
  }
  return { facts, max, moved };
}

export type NewFactRow = Omit<ParsedFact, 'rowNum' | 'active' | 'supersededBy' | 'forgotten'> & {
  rowNum?: number;
  active?: boolean;
};

/**
 * Append a new fact row to the body. If a fenced facts table exists, the
 * row is added to the end of it. If not, a new `## Facts` section + fence
 * is created at the end of the body.
 *
 * Append-only — row_num is set to (max existing rowNum in the fence) + 1.
 * Stable forever, so cross-page refs like `<slug>#F<N>` keep pointing at
 * the same row. Throws `FenceRewriteRefusal` when the existing fence does
 * not parse cleanly: re-rendering it would drop the rows the parser skipped.
 */
export function upsertFactRow(body: string, newRow: NewFactRow, opts?: FactsFenceParseOpts): { body: string; rowNum: number } {
  assertSingleFactsFence(body, true);
  const parsed = parseFactsFenceFor(body, opts);
  assertFenceRewritable('facts', parsed);
  const { facts } = parsed;
  const nextRowNum = newRow.rowNum
    ?? (facts.length > 0 ? Math.max(...facts.map(f => f.rowNum)) + 1 : 1);
  return { body: replaceOrInsertFactsFence(body, renderFactsTable([...facts, factRow(newRow, nextRowNum)])), rowNum: nextRowNum };
}

function factRow(newRow: NewFactRow, rowNum: number): ParsedFact {
  return {
    rowNum,
    claim: newRow.claim,
    kind: newRow.kind,
    confidence: newRow.confidence,
    visibility: newRow.visibility,
    notability: newRow.notability,
    validFrom: newRow.validFrom,
    validUntil: newRow.validUntil,
    source: newRow.source,
    context: newRow.context,
    ...(newRow.origin ? { origin: newRow.origin } : {}),
    active: newRow.active ?? true,
    // v0.35.4 — typed-claim pass-through. When undefined the renderer
    // stays at the 10-cell shape so unrelated edits don't widen the
    // fence.
    claimMetric: newRow.claimMetric,
    claimValue:  newRow.claimValue,
    claimUnit:   newRow.claimUnit,
    claimPeriod: newRow.claimPeriod,
    ...(newRow.attributedTo ? { attributedTo: newRow.attributedTo } : {}),
    ...(newRow.entity ? { entity: newRow.entity } : {}),
  };
}

/** A row as a version before #13567 rendered it: without the text its numbers were written in. */
export function factValues({ writtenConfidence: _confidence, writtenClaimValue: _value, ...values }: ParsedFact): ParsedFact {
  return values;
}

/** #10055: SQL for whether context cell `cell` is only what `replacedFact` wrote over the saved `context`: the reference, and that context after it. */
export const onlySupersededMarkerSql = (cell: string, context: string): string =>
  `(${cell} ~* '^superseded by #[0-9]+$' OR regexp_replace(${cell},'^superseded by #[0-9]+ [|] ','','i') IS DISTINCT FROM ${cell} AND regexp_replace(${cell},'^superseded by #[0-9]+ [|] ','','i')=btrim(${context}))`;

/** The note a withdrawal writes into the cell (`withdrawnFact`, `forget-prepare.ts`), whatever reason it was given. */
export const WITHDRAWN_MARKER = 'forgotten: memory withdrawn';

/** SQL for whether context cell `cell` is only that note over the saved `context`, to which `forget` may have added its reason. */
export const onlyWithdrawnMarkerSql = (cell: string, context: string): string => {
  const rest = `substr(${cell},${WITHDRAWN_MARKER.length + 4})`;
  return `(${cell}='${WITHDRAWN_MARKER}' OR starts_with(${cell},'${WITHDRAWN_MARKER} | ') AND (${rest}=btrim(${context}) OR starts_with(btrim(${context}),${rest} || ' | forgotten: ')))`;
};

/** A row replaced by row `by` (null when the replacing fact has no row on this page): struck, keeping what its context said beside the reference (#13567). */
export function replacedFact(fact: ParsedFact, by: number | null, validUntil?: string): ParsedFact {
  const marker = by === null ? 'superseded' : `superseded by #${by}`;
  return { ...fact, active: false, ...(by === null ? {} : { supersededBy: by }), context: [marker, fact.context?.trim()].filter(Boolean).join(' | '), ...(validUntil ? { validUntil } : {}) };
}

/**
 * #6898 follow-up: upsertFactRow and strikeFactRowInPage for a whole batch of
 * rows, with the section's fence parsed once (at the first append, which
 * throws FenceRewriteRefusal exactly where upsertFactRow would) and rendered
 * once by `page()`. A publication of N facts on a fence of M rows costs
 * O(N + M) instead of re-parsing and re-rendering the whole fence per row
 * (O(N × M): minutes on a fence of thousands of rows). The page it returns is
 * the page the one-row-at-a-time calls leave.
 */
export function factsFenceEditor<T extends { compiled_truth: string; timeline: string; slug?: string }>(page: T, section: 'compiled_truth' | 'timeline') {
  const opts = { slug: page.slug };
  let current = page;
  let rows: ParsedFact[] | null = null;
  const readSection = (key: 'compiled_truth' | 'timeline') => {
    assertSingleFactsFence(current[key]);
    return parseFactsFenceFor(current[key], opts);
  };
  return {
    append(newRow: NewFactRow & { rowNum: number }): void {
      if (!rows) {
        const parsed = readSection(section);
        assertFenceRewritable('facts', parsed);
        rows = parsed.facts;
      }
      rows.push(factRow(newRow, newRow.rowNum));
    },
    /** `by` null: the replacing fact has no row on this page. */
    strike(rowNum: number, by: number | null, validUntil?: string): void {
      const struck = (f: ParsedFact): ParsedFact => f.rowNum === rowNum ? replacedFact(f, by, validUntil) : f;
      for (const key of ['compiled_truth', 'timeline'] as const) {
        if (key === section && rows) {
          if (!rows.some(f => f.rowNum === rowNum)) continue;
          rows = rows.map(struck);
          return;
        }
        const parsed = readSection(key);
        const found = parsed.facts;
        if (!found.some(f => f.rowNum === rowNum)) continue;
        assertFenceRewritable('facts', parsed);
        current = { ...current, [key]: replaceOrInsertFactsFence(current[key], renderFactsTable(found.map(struck))) };
        return;
      }
    },
    page(): T {
      return rows ? { ...current, [section]: replaceOrInsertFactsFence(current[section], renderFactsTable(rows)) } : current;
    },
  };
}

/**
 * #3625 (adversarial review, 2 rounds): whether `timeline` contains a
 * GENUINE Facts fence marker, as opposed to the marker text merely being
 * mentioned inside a fenced code example or quoted prose. A naive
 * `.includes(FACTS_FENCE_BEGIN)` false-positives on both — e.g. a page
 * whose real fence WAS removed, but whose timeline documents the fence
 * syntax in a ```markdown code block or a `> ...` blockquote, would wrongly
 * be treated as "misplaced" and block a genuine deletion, leaving stale
 * facts indexed indefinitely.
 *
 * Round 1 tried reusing fence-scan.ts's scanFencedBlocks() + string removal
 * of its extracted fence bodies. Round-2 adversarial review broke that:
 * scanFencedBlocks normalizes line endings (splits on `\r\n|\r|\n`, joins
 * fence bodies with plain `\n`) and strips opener indentation before
 * returning fence text — so `stripped.split(fenceText).join('')` on the
 * ORIGINAL (un-normalized) string silently fails to match a CRLF or
 * indented code block, leaving the marker inside it undetected and still
 * false-positive. Reconstructed-text removal can't safely undo a lossy
 * normalization.
 *
 * Fix: a self-contained single-pass line scanner (mirroring fence-scan.ts's
 * own CommonMark-subset opener/closer grammar, applied directly against
 * `timeline.split(/\r\n|\r|\n/)` — ONE split, no re-normalization, no
 * text-based removal) that skips lines between a real ``` /~~~ opener and
 * its closer, then checks whether any remaining line, trimmed, exactly
 * equals the marker. A real fence marker is always written as its own line
 * (see FENCE_BODY-shaped output from fence-write.ts / upsertFactRow), so
 * exact-line-match — on lines outside any code fence — rules out both
 * hazards without needing a full markdown AST (mirrors
 * findTimelineSplitIndex's own `trimmed === sentinel` pattern for the same
 * class of problem on the timeline sentinel itself). An unclosed opener
 * runs to EOF (matches fence-scan.ts's documented behavior) — a marker
 * appearing after it is inside an ambiguous, unclosed block and is not
 * trusted as genuine.
 */
export function timelineHasGenuineFactsFenceMarker(timeline: string): boolean {
  if (!timeline.includes(FACTS_FENCE_BEGIN)) return false;
  const lines = timeline.split(/\r\n|\r|\n/);
  const OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const open = OPEN_RE.exec(line);
    if (open) {
      const marker = open[1]!;
      const fenceChar = marker[0]!;
      const info = open[2]!.trim();
      // Mirrors fence-scan.ts: a backtick opener whose info string contains
      // a backtick is inline code, not a fence opener.
      if (!(fenceChar === '`' && info.includes('`'))) {
        let j = i + 1;
        for (; j < lines.length; j++) {
          const close = CLOSE_RE.exec(lines[j]!);
          if (close && close[1]![0] === fenceChar && close[1]!.length >= marker.length) {
            j++;
            break;
          }
        }
        i = j; // unclosed fence: j reaches lines.length, ending the scan
        continue;
      }
    }
    if (line.trim() === FACTS_FENCE_BEGIN) return true;
    const inlineIdx = !/^\s*>/.test(line) && line.includes(FACTS_FENCE_BEGIN) ? indexOfOutsideCode(line, FACTS_FENCE_BEGIN) : -1;
    if (inlineIdx !== -1) {
      const isFactsHeader = (candidate: string) => {
        if (!candidate.startsWith('|')) return false;
        const cells = candidate.split('|').map(c => c.trim().toLowerCase());
        return cells.includes('claim') && cells.includes('kind');
      };
      const after = line.slice(inlineIdx + FACTS_FENCE_BEGIN.length).trim();
      if (isFactsHeader(after)) return true;
      let checked = 0;
      for (let next = i + 1; next < lines.length && checked < 16; next++) {
        const candidate = lines[next]!.trim();
        if (!candidate) continue;
        if (candidate === FACTS_FENCE_END) break;
        checked++;
        if (candidate.startsWith('|')) {
          if (isFactsHeader(candidate)) return true;
          break;
        }
        if (!candidate.startsWith('<!--') && !candidate.startsWith('#')) break;
      }
    }
    i++;
  }
  return false;
}

/**
 * What the fence reconcile reads from a page body: each section's parsed fence, which sections hold a fence outside
 * code (factsFenceSections) and whether the timeline holds a genuine begin marker line
 * (timelineHasGenuineFactsFenceMarker). Built from the strings here; a segmented body builds it segment by segment
 * (page-body/segment-facts.ts).
 */
export interface FactsFenceView {
  body: FactsFenceParseResult;
  timeline: FactsFenceParseResult;
  sections: { body: boolean; timeline: boolean };
  repeated: { body: boolean; timeline: boolean };
  unreadable?: { body: boolean; timeline: boolean };
  timelineMarker: boolean;
}

export function factsFenceView(page: { compiled_truth: string | null; timeline?: string | null; slug?: string }): FactsFenceView {
  const opts = { slug: page.slug };
  const body = parseFactsFenceFor(page.compiled_truth ?? '', opts);
  const timeline = parseFactsFenceFor(page.timeline ?? '', opts);
  return { body, timeline, sections: factsFenceSections(page),
    repeated: { body: hasRepeatedFactsFenceMarker(page.compiled_truth ?? ''), timeline: hasRepeatedFactsFenceMarker(page.timeline ?? '') },
    unreadable: { body: fenceRewriteWarnings(body).length > 0, timeline: fenceRewriteWarnings(timeline).length > 0 },
    timelineMarker: timelineHasGenuineFactsFenceMarker(page.timeline ?? '') };
}

/**
 * The ONE fence-placement rule, shared by every writer that materializes a
 * fence into a page body (upsertFactRow, the phantom-redirect canonical
 * append, the importer's hidden-row merge). Replaces an existing fence in
 * place; otherwise inserts a fresh `## Facts` section carrying `fenceBlock`.
 *
 * #4756: the FIRST fence must land in compiled_truth — ABOVE the timeline
 * sentinel. splitBody() files everything below the sentinel into
 * page.timeline, where extract_facts refuses to reconcile it
 * (FACTS_FENCE_BELOW_SENTINEL) — a blind EOF append on any page that already
 * had a timeline froze the fence permanently. No sentinel → EOF append.
 * An unclosed code block before that point would swallow the fence (it would
 * render as code), so the fence goes above the block's opener instead.
 */
/** #6686: which sections of a page hold a facts fence outside markdown code (the reader `replaceOrInsertFactsFence` uses). */
export function factsFenceSections(page: { compiled_truth: string | null; timeline?: string | null }): { body: boolean; timeline: boolean } {
  const holds = (text: string | null | undefined) => locateOutsideCode(text ?? '', FACTS_FENCE_BEGIN, FACTS_FENCE_END).beginIdx !== -1;
  return { body: holds(page.compiled_truth), timeline: holds(page.timeline) };
}

/**
 * #6686: the section a writer edits a page's facts fence in. A fence that lives
 * below the timeline sentinel (in `timeline`) is edited there when the body has
 * none, so the writer neither adds a second fence above the sentinel nor
 * rewrites the page's layout; every other page (no fence, a body fence, or
 * fences in both sections) is edited in the body, as before.
 */
export function factsFenceSection(page: { compiled_truth: string | null; timeline?: string | null }): 'compiled_truth' | 'timeline' {
  const held = factsFenceSections(page);
  return !held.body && held.timeline ? 'timeline' : 'compiled_truth';
}

/**
 * #6686: strike fence row `rowNum` as superseded by row `by` in whichever section's fence holds it (a split page can
 * hold the old row in the other section than the one the new row went to); a page without the row is returned as is.
 */
export function strikeFactRowInPage<T extends { compiled_truth: string; timeline: string; slug?: string }>(page: T, rowNum: number, by: number, validUntil?: string): T {
  for (const key of ['compiled_truth', 'timeline'] as const) {
    assertSingleFactsFence(page[key]);
    const parsed = parseFactsFenceFor(page[key], { slug: page.slug });
    const rows = parsed.facts;
    if (!rows.some(f => f.rowNum === rowNum)) continue;
    assertFenceRewritable('facts', parsed);
    return { ...page, [key]: replaceOrInsertFactsFence(page[key], renderFactsTable(rows.map(f => f.rowNum === rowNum ? replacedFact(f, by, validUntil) : f))) };
  }
  return page;
}

export function replaceOrInsertFactsFence(body: string, fenceBlock: string): string {
  const { beginIdx, endIdx } = locateOutsideCode(body, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  if (beginIdx !== -1 && endIdx !== -1) {
    return body.slice(0, beginIdx) + fenceBlock + body.slice(endIdx + FACTS_FENCE_END.length);
  }
  const section = `## Facts\n\n${fenceBlock}\n`;
  const sentinelAt = timelineSentinelOffset(body);
  const codeAt = unclosedCodeFenceStart(sentinelAt === -1 ? body : body.slice(0, sentinelAt));
  const insertAt = codeAt !== -1 ? codeAt : sentinelAt;
  if (insertAt !== -1) {
    const head = body.slice(0, insertAt);
    const sep = head === '' ? '' : head.endsWith('\n\n') ? '' : head.endsWith('\n') ? '\n' : '\n\n';
    return `${head}${sep}${section}\n${body.slice(insertAt)}`;
  }
  const sep = body.endsWith('\n') ? '\n' : '\n\n';
  return `${body}${sep}${section}`;
}

/**
 * Char offset of the line start of the first timeline sentinel in `body`,
 * or -1 when none is present. Mirrors every sentinel form
 * `markdown.ts:findTimelineSplitIndex` honours (#4756): `<!-- timeline -->` /
 * `<!--timeline-->` (what serializeMarkdown emits), the decorated
 * `--- timeline ---`, and the legacy bare `---` whose next non-empty line is
 * `## Timeline` / `## History` — the shape the recommended page templates
 * emit. upsertFactRow receives RAW on-disk text, so a leading YAML
 * frontmatter block is skipped first (same skip as
 * timeline-write-through.ts) and its `---` delimiters can't false-positive
 * the bare-`---` rule. Local rather than imported because this module must
 * stay free of markdown.ts's transitive dependency graph (see the FactKind
 * comment at the top of the file).
 */
function timelineSentinelOffset(body: string): number {
  const lines = body.split('\n');
  let start = 0;
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { start = i + 1; break; }
    }
  }
  const bodyLines = lines.slice(start);
  // Same code rule as findTimelineSplitIndex: a sentinel quoted inside a
  // closed fenced code block is not the page's sentinel.
  const at = findLineOutsideFencedCode(bodyLines, (i) => {
    const trimmed = bodyLines[i].trim();
    if (
      trimmed === '<!-- timeline -->' ||
      trimmed === '<!--timeline-->' ||
      /^---\s+timeline\s+---$/i.test(trimmed)
    ) {
      return true;
    }
    if (trimmed === '---' && bodyLines.slice(0, i).join('\n').trim().length > 0) {
      for (let j = i + 1; j < bodyLines.length; j++) {
        const next = bodyLines[j].trim();
        if (next.length === 0) continue;
        return /^##\s+(timeline|history)\s*$/i.test(next);
      }
    }
    return false;
  });
  if (at === -1) return -1;
  let offset = 0;
  for (let i = 0; i < start + at; i++) offset += lines[i].length + 1;
  return offset;
}

export interface StripFactsFenceOpts {
  /**
   * Visibility values to KEEP in the rendered output. When omitted (the
   * default), the entire fence block is removed wholesale — matches
   * `stripTakesFence`'s contract and is what the chunker uses to keep
   * private text out of `content_chunks.chunk_text` (Codex R2-#1 P0 fix
   * + simpler than per-row filtering).
   *
   * When set to e.g. `['world']`, the function preserves the fence
   * structure but removes rows whose visibility is not in the allow-list.
   * Used by `get_page` for remote MCP callers to ship a useful response
   * (world facts visible) while keeping private rows on the boundary's
   * inside.
   */
  keepVisibility?: FactVisibility[];
}

/**
 * Strip facts content from the body for downstream consumers that must
 * not see (some or all of) it. Two modes:
 *
 *   1. No `keepVisibility` (or empty array): drop the entire fence
 *      block — same posture as `stripTakesFence`. Useful when a caller
 *      wants the body without ANY fence content (rare in practice; the
 *      privacy-boundary callers all want partial retention).
 *
 *   2. `keepVisibility: ['world']`: retain only world-visibility rows.
 *      The fence shape stays in the body so a re-importer can still
 *      round-trip the response; private rows are dropped at the row
 *      level. This is the mode BOTH the chunker (Codex R2-#1 — keeps
 *      world rows searchable, drops private text from
 *      `content_chunks.chunk_text` + embeddings + search) AND `get_page`
 *      over remote MCP (Codex Q5 — restricted callers see world rows
 *      only) use.
 *
 * The default whole-fence strip is the "deny-by-default" branch for any
 * caller that forgets to specify allowed visibility — a safer failure
 * mode at a privacy boundary than accidentally leaking.
 *
 * Returns the body unchanged when no fence is present.
 */
export function stripFactsFence(body: string, opts: StripFactsFenceOpts = {}): string {
  // Pages without a compiled body have nothing to strip. Guard so the privacy
  // strip is a safe no-op rather than crashing on `undefined.indexOf`.
  if (typeof body !== 'string') return body;
  // Privacy boundary: the same regions sanitizeRemoteBody hides, including a
  // fence quoted in a code block and an ambiguous tail (see protectedRegions).
  const { regions, truncatedAt } = protectedRegions(body, FACTS_PAIR);
  if (regions.length === 0 && truncatedAt === -1) return body;
  const keep = opts.keepVisibility && opts.keepVisibility.length > 0 ? new Set(opts.keepVisibility) : null;
  let out = '';
  let cursor = 0;
  for (const region of regions) {
    out += body.slice(cursor, region.start);
    cursor = region.end;
    // Whole-fence strip mode (chunker case) drops the block. Selective
    // row-level mode (get_page case) parses, filters and renders it; the
    // parser's lenient posture means malformed rows are silently dropped,
    // which is the safe direction at a privacy boundary — when in doubt,
    // strip rather than leak.
    if (keep) {
      const { facts } = parseFactsFenceFor(body.slice(region.start, region.end), { reader: true });
      out += renderFactsTable(facts.filter(f => keep.has(f.visibility)));
    }
  }
  return out + (truncatedAt === -1 ? body.slice(cursor) : body.slice(cursor, truncatedAt));
}

const FACTS_PAIR = [{ begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END }];
