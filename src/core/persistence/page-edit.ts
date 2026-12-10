/**
 * #5616 edit_page: ordered exact-string replacements applied server-side to
 * the caller's authorized view of a page (the `content` get_page returns to
 * that caller with include_content:true), mapped back onto the canonical body
 * without moving or exposing protected takes/facts fences.
 *
 * The canonical serialization is split into editable text and protected
 * segments. A protected segment renders as itself for trusted local callers;
 * for remote callers a takes fence renders as nothing and a facts fence as
 * its world-visible rows, exactly as get_page sanitizes them. An edit must
 * match exactly once inside editable text; a match that touches or crosses a
 * protected segment is refused, so canonical bytes outside the edited spans
 * are preserved byte for byte.
 */
import type { Page } from '../types.ts';
import { OperationError } from '../ops/contract.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { sanitizeText } from '../batch-rows.ts';
import { findTimelineSplitIndex, isBareTimelineHeading, isTimelineHeadingAfterDash, needsEmptyTimelineSentinel, serializePageToMarkdown, timelineSentinelKind } from '../markdown.ts';
import { insertNoNewlineMarkers, splitLines, unifiedDiff } from '../skillpack/diff-text.ts';
import { redactRetrievalOutput } from '../search/output-redaction.ts';
import { scanCanonicalFences, targetFenceRefusal } from '../fence-repair/refusal.ts';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ManifestRow } from '../page-body/types.ts';
import type { StoredRegion } from '../page-body/segmenter.ts';
import type { BodyReplacement, SplicePage } from '../page-body/splice.ts';
import { spliceWork } from '../page-body/splice.ts';
import { isSegmentedPage, withoutBody } from '../page-body/page-shape.ts';
import { stageBatchBytes } from '../page-body/limits.ts';
import { readEntryState } from '../page-body/entry-state.ts';
import { hiddenBefore, openSegmentedBody, projectedLayout, trustedSegments, type SegmentedBody } from '../page-body/read-range.ts';
import { storedOwnerSpeaksForItself, storedWriterReadsHeld, writerReadPolicyForReads } from './page-visibility.ts';
import { cutOracle, TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN } from '../timeline-citations.ts';
import { extractBodyLinks, findTimelineSourceDelimiter, unwrapWikilink, type SlugResolver } from '../link-extraction.ts';
import { normalizeSlug } from '../utils.ts';
import { admitsTrust, isTrustTier, type TrustTier } from '../trust/tier.ts';
import { FILTER_POLICY_FLOOR, loadTrustReadConfig, strictestFloor } from '../eligibility/policy.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { ledgerApplies, type BodyLedger } from '../page-body/segment-ledger.ts';
import { TIMELINE_SEPARATOR } from '../page-window/document.ts';
import { HEADING, HEADING_MAX_CHARS, clip } from '../page-window/window.ts';
import {
  SectionScanner,
  normalizeSectionHeading,
  scanMarkdownSectionsSync,
  stripLeadingHeadingHashes,
  type MarkdownSectionSpan,
  type ScanSectionsResult,
} from '../markdown-sections.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import type { WriteAuthority, WriteRequest } from './model.ts';
import type { PreparedMutation } from './coordinator.ts';

export const EDIT_PAGE_MAX_EDITS = 50;
/** Highest non-overlapping match count one edit item's expect_matches may require. */
export const EDIT_PAGE_MAX_EXPECT_MATCHES = 100;
/** Explicit per-call net byte growth guard across all edits/occurrences/section content (never unbounded). */
export const EDIT_PAGE_MAX_GROWTH_BYTES = 4 * 1024 * 1024;
/** Explicit per-call scan work guard across streaming segment scans (counters in spliceWork are telemetry only). */
export const EDIT_PAGE_MAX_SCAN_BYTES = 64 * 1024 * 1024;
export const EDIT_PAGE_DIFF_MAX_BYTES = 8 * 1024;
/**
 * Most LCS table cells (old lines + 1) x (new lines + 1) an edit_page diff
 * fills, about 32 MB of numbers. Past it only the changed region is diffed.
 */
export const EDIT_PAGE_DIFF_CELL_BUDGET = 4_000_000;
const EDIT_PAGE_DIFF_CONTEXT = 3;
export const EDIT_PAGE_DOCS = 'docs/protocol/MEMORY_VERBS_v1.md#partial-page-edits-edit_page';

export interface PageEdit { old_text: string; new_text: string; expect_matches?: number; }
export type SectionEditMode = 'replace' | 'append' | 'prepend';
export interface PageSectionEdit {
  heading: string;
  mode: SectionEditMode;
  content: string;
  occurrence?: number;
  create_if_missing?: boolean;
}
export type ParsedEditTarget =
  | { kind: 'edits'; edits: PageEdit[]; within?: EditWithin }
  | { kind: 'section'; section: PageSectionEdit };
/** Optional test/caller overrides for explicit edit work & growth guards. */
export interface EditWorkLimits { maxScanBytes?: number; maxGrowthBytes?: number; }
/** A stored-body byte range (truth bytes then timeline bytes, as get_page window reads return it in `edit_target`) that every match must lie in. */
export interface EditWithin { byte_start: number; byte_end: number; }
/** `hiddenSource`: a citation block whose cited page the writer cannot read. It renders as nothing and no edit reaches into or across it. */
interface Segment { canonical: string; view: string; editable: boolean; hiddenSource?: boolean; guardedPrefix?: number; }

const MARKERS = [FACTS_FENCE_BEGIN, FACTS_FENCE_END, TAKES_FENCE_BEGIN, TAKES_FENCE_END];
const MARKER_PATTERN = new RegExp(MARKERS.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
const REMOTE_VIEW = { includeWithdrawn: true, keepMaterializedMarkers: true } as const;
/** A segmented page's remote edit view, spliced or whole-body: as in its remote windows (read-range.ts), a withdrawn fact row is not shown. */
const SEGMENTED_REMOTE_VIEW = { keepMaterializedMarkers: true } as const;

const EDIT_REFUSAL_CODES = new Set(['edit_no_match', 'edit_ambiguous_match', 'edit_protected_span', 'edit_invalid', 'protected_fence_in_section']);

function editError(code: string, message: string, suggestion: string, detail?: string): OperationError {
  const error = new OperationError(code, message, suggestion, EDIT_PAGE_DOCS);
  if (detail !== undefined) error.detail = detail;
  return error;
}

/** Bounded structured failure detail carried across persistence preparation -> receipt for segmented edit_page refusals. */
export function editFailureDetail(error: OperationError): { origin: 'edit_refusal'; edit_detail?: string; edit_suggestion?: string } | undefined {
  if (!EDIT_REFUSAL_CODES.has(error.code) || (typeof error.detail !== 'string' && typeof error.suggestion !== 'string')) return undefined;
  return {
    origin: 'edit_refusal',
    ...(typeof error.detail === 'string' && error.detail ? { edit_detail: error.detail.slice(0, 256) } : {}),
    ...(typeof error.suggestion === 'string' && error.suggestion ? { edit_suggestion: error.suggestion.slice(0, 512) } : {}),
  };
}

/** Restore detail, suggestion, and docs from a stored segmented edit_page refusal receipt. */
export function storedEditRefusal(detail: unknown): { detail?: string; suggestion?: string; docs: string } | undefined {
  if (!detail || typeof detail !== 'object' || (detail as { origin?: unknown }).origin !== 'edit_refusal') return undefined;
  const d = detail as { edit_detail?: unknown; edit_suggestion?: unknown };
  return {
    ...(typeof d.edit_detail === 'string' ? { detail: d.edit_detail } : {}),
    ...(typeof d.edit_suggestion === 'string' ? { suggestion: d.edit_suggestion } : {}),
    docs: EDIT_PAGE_DOCS,
  };
}

/** GST-3170: an old_text holding U+0000 matches no stored page text; refused as written, before anything is journaled. */
export function nulSelectorError(index: number): OperationError {
  return editError('edit_no_match', `Edit ${index}'s old_text was not found in the page: it holds U+0000, which stored page text never contains.`,
    'Read get_page with include_content:true and copy old_text exactly, without U+0000 characters.', `edit_index=${index} match_count=0`);
}

const SECTION_MODES = new Set<SectionEditMode>(['replace', 'append', 'prepend']);
const MAX_SECTION_HEADING_INPUT_CHARS = 500;

/** Validates the wire shape: 1-50 `{ old_text, new_text, expect_matches? }` objects, `old_text` non-empty. */
export function parsePageEdits(value: unknown): PageEdit[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > EDIT_PAGE_MAX_EDITS) {
    throw editError('edit_invalid', `edits must be an array of 1 to ${EDIT_PAGE_MAX_EDITS} replacements.`,
      'Pass edits: [{ "old_text": "…", "new_text": "…" }] in the order to apply them.');
  }
  return value.map((edit, index) => {
    const record = edit as Record<string, unknown> | null;
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || Object.keys(record).some(k => k !== 'old_text' && k !== 'new_text' && k !== 'expect_matches')
      || typeof record.old_text !== 'string' || typeof record.new_text !== 'string') {
      throw editError('edit_invalid', `Edit ${index} must be an object with string old_text and new_text (and optional integer expect_matches).`,
        'Each edit is { "old_text": "…", "new_text": "…", "expect_matches"?: 1..100 }.', `edit_index=${index}`);
    }
    if (record.old_text.length === 0) {
      throw editError('edit_invalid', `Edit ${index} has an empty old_text.`,
        'Quote enough existing text to match exactly once; use put_page to write a new page.', `edit_index=${index}`);
    }
    let expect_matches: number | undefined;
    if (record.expect_matches !== undefined) {
      if (typeof record.expect_matches !== 'number' || !Number.isSafeInteger(record.expect_matches)
        || record.expect_matches < 1 || record.expect_matches > EDIT_PAGE_MAX_EXPECT_MATCHES) {
        throw editError('edit_invalid', `Edit ${index}'s expect_matches must be an integer between 1 and ${EDIT_PAGE_MAX_EXPECT_MATCHES}.`,
          `Pass expect_matches as an integer from 1 to ${EDIT_PAGE_MAX_EXPECT_MATCHES}, or omit it for an exact single match.`, `edit_index=${index}`);
      }
      expect_matches = record.expect_matches;
    }
    if (MARKERS.some(marker => (record.new_text as string).includes(marker))) {
      throw editError('edit_protected_span', `Edit ${index} would write a protected fence marker.`,
        'Use the takes_* operations or remember/forget for takes and facts.', `edit_index=${index}`);
    }
    return expect_matches !== undefined
      ? { old_text: record.old_text, new_text: record.new_text, expect_matches }
      : { old_text: record.old_text, new_text: record.new_text };
  });
}

const timelineDelimiterError = () => editError(
  'edit_invalid',
  'section edit contains a timeline delimiter that would split compiled_truth.',
  'Edit compiled_truth sections without timeline delimiters; use append_page with region: \'timeline\' to add timeline entries.',
);

function firstNonBlankTrimmedLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.length > 0) return t;
  }
  return '';
}

function lastNonBlankTrimmedLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (t.length > 0) return t;
  }
  return '';
}

function assertSectionTextNoTimelineDelimiter(heading: string, content: string): void {
  const headingLines = heading.split(/\r?\n/);
  const contentLines = content.split(/\r?\n/);
  if (headingLines.some(l => timelineSentinelKind(l.trim()) === 'marker')
    || contentLines.some(l => timelineSentinelKind(l.trim()) === 'marker')) {
    throw timelineDelimiterError();
  }
  if (findTimelineSplitIndex(['prior', ...contentLines]) !== -1) {
    throw timelineDelimiterError();
  }
  if (needsEmptyTimelineSentinel(`prior\n\n${content}`)) {
    throw timelineDelimiterError();
  }
}

/** Validates `section`: `{ heading, mode: 'replace'|'append'|'prepend', content, occurrence?, create_if_missing? }`. */
export function parseEditSection(value: unknown): PageSectionEdit {
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).some(k => k !== 'heading' && k !== 'mode' && k !== 'content' && k !== 'occurrence' && k !== 'create_if_missing')) {
    throw editError('edit_invalid', 'section must be { heading, mode, content, occurrence?, create_if_missing? }.',
      'Pass section: { "heading": "Goals", "mode": "replace", "content": "…" }.');
  }
  if (typeof record.heading !== 'string' || record.heading.length > MAX_SECTION_HEADING_INPUT_CHARS
    || /[\r\n\0]/.test(record.heading) || !normalizeSectionHeading(record.heading)) {
    throw editError('edit_invalid', 'section.heading must be a non-empty single-line heading string without U+0000.',
      'Pass the heading text (for example "Goals" or "## Goals") on one line.');
  }
  if (typeof record.mode !== 'string' || !SECTION_MODES.has(record.mode as SectionEditMode)) {
    throw editError('edit_invalid', 'section.mode must be "replace", "append", or "prepend".',
      'Pass section.mode as "replace", "append", or "prepend".');
  }
  if (typeof record.content !== 'string') {
    throw editError('edit_invalid', 'section.content must be a string.',
      'Pass section.content as a markdown string (empty string clears the section body on replace).');
  }
  let occurrence: number | undefined;
  if (record.occurrence !== undefined) {
    if (typeof record.occurrence !== 'number' || !Number.isSafeInteger(record.occurrence) || record.occurrence < 1) {
      throw editError('edit_invalid', 'section.occurrence must be a 1-based positive integer.',
        'Pass section.occurrence as 1, 2, … or omit it when the heading is unique.');
    }
    occurrence = record.occurrence;
  }
  let create_if_missing: boolean | undefined;
  if (record.create_if_missing !== undefined) {
    if (typeof record.create_if_missing !== 'boolean') {
      throw editError('edit_invalid', 'section.create_if_missing must be a boolean.',
        'Pass section.create_if_missing as true or false.');
    }
    create_if_missing = record.create_if_missing;
  }
  if (MARKERS.some(marker => (record.content as string).includes(marker) || (record.heading as string).includes(marker))) {
    throw editError('edit_protected_span', 'section edit would write a protected fence marker.',
      'Use the takes_* operations or remember/forget for takes and facts.');
  }
  assertSectionTextNoTimelineDelimiter(record.heading as string, record.content as string);
  return {
    heading: record.heading,
    mode: record.mode as SectionEditMode,
    content: record.content,
    ...(occurrence !== undefined ? { occurrence } : {}),
    ...(create_if_missing !== undefined ? { create_if_missing } : {}),
  };
}

/** Validates that an edit_page call supplies exactly one of `edits` or `section` (and `within` only with `edits`). */
export function parseEditTarget(params: Record<string, unknown> | undefined | null): ParsedEditTarget {
  const hasEdits = params?.edits !== undefined && params?.edits !== null;
  const hasSection = params?.section !== undefined && params?.section !== null;
  if (hasEdits && hasSection) {
    throw editError('edit_invalid', 'Pass either edits or section, not both.',
      'Use edits for exact-string replacements or section for a heading-scoped edit, in separate calls.');
  }
  if (!hasEdits && !hasSection) {
    throw editError('edit_invalid', 'Pass either edits or section.',
      'Pass edits: [{ "old_text": "…", "new_text": "…" }] or section: { "heading": "…", "mode": "replace|append|prepend", "content": "…" }.');
  }
  if (hasSection) {
    if (params?.within !== undefined && params?.within !== null) {
      throw editError('edit_invalid', 'within cannot be combined with section; section already scopes the edit by heading.',
        'Remove within when using section, or switch to edits with within.');
    }
    return { kind: 'section', section: parseEditSection(params!.section) };
  }
  return { kind: 'edits', edits: parsePageEdits(params!.edits), within: parseEditWithin(params!.within) };
}

/** Validates `within`: integer stored-body offsets with byte_start < byte_end. */
export function parseEditWithin(value: unknown): EditWithin | undefined {
  if (value === undefined || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(record).some(k => k !== 'byte_start' && k !== 'byte_end')
    || !Number.isSafeInteger(record.byte_start) || !Number.isSafeInteger(record.byte_end)
    || (record.byte_start as number) < 0 || (record.byte_end as number) <= (record.byte_start as number)) {
    throw editError('edit_invalid', 'within must be { byte_start, byte_end } with 0 <= byte_start < byte_end.',
      "Pass edit_target's byte_start and byte_end from a get_page window read unchanged, or omit within.");
  }
  return { byte_start: record.byte_start as number, byte_end: record.byte_end as number };
}

/**
 * A remote caller's `within` that reaches past text its view hides would measure that text (get_page withholds
 * edit_target for such a range): one refusal for every such range and every edit, before anything is matched.
 */
function hiddenWithinError(): OperationError {
  // The refusal reads exactly like a malformed range, so a caller cannot probe where hidden text starts.
  return editError('edit_invalid', 'within must be { byte_start, byte_end } with 0 <= byte_start < byte_end.',
    "Pass edit_target's byte_start and byte_end from a get_page window read unchanged, or omit within.");
}

/** The remote `within` check of a segmented page: the read projection's hidden text, as get_page's editTarget tests it. */
async function assertSegmentedWithinVisible(engine: BrainEngine, page: { pageId: number; generation?: number; ledger?: BodyLedger }, within: EditWithin | undefined, remote: boolean): Promise<void> {
  if (!remote || !within) return;
  if (await hiddenBefore(engine, await openSegmentedBody(engine, page), within.byte_end, 'stored')) throw hiddenWithinError();
}

/**
 * The body's lines grouped as the read path groups citations: a dated `|` bullet names its source (the text before
 * the `Source — Summary` dash, '' when none) and indented lines after a sourced bullet belong to it.
 */
export function citationBlocks(body: string): Array<{ source: string; text: string }> {
  const blocks: Array<{ source: string; text: string }> = [];
  for (const line of body.split('\n')) {
    const en = TIMELINE_LINE_RE.exec(line), cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
    const rest = en ? (en[2]!.includes('|') ? en[3]! : '') : cn ? (cn[4]!.includes('|') ? cn[5]! : '') : '';
    const at = findTimelineSourceDelimiter(rest);
    const prior = blocks.at(-1);
    if (!en && !cn && prior?.source && /^\s+\S/.test(line)) prior.text += `\n${line}`;
    else blocks.push({ source: at > 0 ? rest.slice(0, at).trim() : '', text: line });
  }
  return blocks;
}

/**
 * The page a citation block's `source` names, resolved exactly as the link extractor resolves a link on the citing
 * page: a wholly-wrapped `[[wikilink]]` unwraps to its bare target, the slug takes its one normal form
 * (lowercase, NFC), and a markdown link's href resolves page-relative first (`[x](notes/a.md)` against the page's
 * directory, then each ancestor — the first candidate that is a page wins) with the root-relative slug as
 * fallback, as extractPageLinks resolves it. A caller then resolves the returned slug through
 * resolveSlugWithAlias, whose own missing-page rule answers a name that names no page.
 */
export async function resolveCitationTarget(engine: BrainEngine, sourceId: string, pageSlug: string | undefined, source: string): Promise<string> {
  // MUST 4 (carbon r2): the link extractor's own resolution — extractBodyLinks over the citation line, its five
  // entityRef passes plus the markdown-ref block's page-relative and root-relative resolution — so a citation
  // resolves exactly as the same link on the page does, every shape the extractor admits (mixed-case and .MD
  // targets, angle brackets, ?query tails, .md and display-pipe and source-qualified wikilinks). No second grammar
  // here: only the extractor and its resolvers. A candidate that is not a live page falls to the missing-page rule
  // downstream, exactly as a dangling citation always has.
  if (pageSlug) {
    // MUST 4 (carbon r3): the extractor's own basename resolution, not a narrower probe. The real resolver keys
    // every live slug's raw, lowercased and slugified tail (link-extraction.ts buildBasenameIndex), so a name the
    // href did not lowercase still matches — slugs are stored in normalizeSlug form, so the one normal form of the
    // name is compared — and no LIMIT: a cap lets public pages crowd a private target out of the probe, and the
    // extractor's own consumers only test set membership, never the cap. ORDER BY keeps the first match stable.
    const matches = async (name: string): Promise<string[]> =>
      (await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND (slug=$2 OR slug LIKE '%/' || $2) ORDER BY slug`,
        [sourceId, normalizeSlug(name)])).map(r => String(r.slug));
    const resolver: SlugResolver = {
      resolve: async name => (await matches(name))[0] ?? null,
      resolveBasenameMatches: matches,
    };
    const { links } = await extractBodyLinks(pageSlug, source, 'note', resolver);
    for (const { candidate } of links) {
      if (candidate.targetSourceId !== undefined && candidate.targetSourceId !== sourceId) continue;
      const [live] = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL LIMIT 1`,
        [sourceId, candidate.targetSlug]);
      if (live) return candidate.targetSlug;
    }
    const first = links.find(l => l.candidate.targetSourceId === undefined || l.candidate.targetSourceId === sourceId);
    if (first) return first.candidate.targetSlug;
  }
  const bare = normalizeSlug(unwrapWikilink(source));
  // Carbon r10 (full-CI MUSTs 3 and 4): a bare word with no link syntax — a timeline row's provenance label
  // (`**DATE** | manual — summary`, add_timeline_entry's own rendering) — names a citation only when a live page
  // answers it; with none it is a label, not a citation, and never reaches the missing-page rule, which would
  // otherwise refuse every ordinary timeline edit over it (missing and unreadable answer alike for every caller
  // but the stored owner). Slash-shaped and link-shaped sources keep that rule: a prober's guessed slug stays
  // indistinguishable from an unreadable one.
  // Capy 01M9G10Y20CPJ7P8C9703J1GZS: an alias row is not a pages row, so the live-page test alone missed a
  // rename: a bare name slug_aliases points at resolves to its canonical page and stays a citation of it, hidden
  // or not — a bare word is a label only when neither a live page nor an alias resolves it.
  if (bare && !/[/[]/.test(source)) {
    const aliased = await engine.resolveSlugWithAlias(bare, sourceId);
    if (aliased !== bare) return aliased;
    const [live] = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL LIMIT 1`, [sourceId, bare]);
    if (!live) return '';
  }
  return bare;
}

/** The citation sources in `body` whose cited page (resolved in `sourceId`, aliases included) `hidden` reports hidden.
 * A failure of `hidden` is thrown, never read as visible. `opts.pageSlug` resolves markdown-linked citations (`[x](/a/b.md)`)
 * to the page they point at, as extractPageLinks does; `opts.only` resolves just those sources (the append tail window). */
export async function hiddenCitations(engine: BrainEngine, sourceId: string, body: string, hidden: (slug: string) => Promise<boolean>,
  opts: { pageSlug?: string; only?: ReadonlySet<string> } = {}): Promise<ReadonlySet<string> | undefined> {
  if (!body.includes('|')) return undefined;
  const distinct = new Set(citationBlocks(body).map(block => block.source).filter(Boolean));
  const sources = opts.only ? [...distinct].filter(source => opts.only!.has(source)) : [...distinct];
  const out = new Set<string>();
  for (const source of sources) {
    // A citation hides (or not) the page its link or wikilink points at, not the literal link text. An empty
    // resolution is a label, not a citation (resolveCitationTarget): nothing to hide.
    const target = await resolveCitationTarget(engine, sourceId, opts.pageSlug, source);
    if (!target) continue;
    if (await hidden(await engine.resolveSlugWithAlias(target, sourceId))) out.add(source);
  }
  return out.size ? out : undefined;
}

/** Publication re-checks an edit's citations on the locked snapshot: a page the edit quotes that was revoked while the
 * request waited refuses the publication (GIT_CANONICAL_MEMORY.md: live authorization inside the publication transaction). */
export async function assertEditCitationsStillReadable(tx: BrainEngine, row: WriteRequest, preparedHidden: ReadonlySet<string> | undefined): Promise<void> {
  if (row.operation !== 'edit_page' || !row.authority.remote) return;
  const locked = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  if (!locked || locked.page.deleted_at) return;
  // A segmented page that declined the splice (an always-loaded page, for example) was prepared whole but is still
  // stored in segments: its publication recheck re-runs the segmented citation scan and refuses only a citation that
  // became unreadable since preparation (the ones preparation masked are the fallback's own view, as the inline
  // recheck's preparedHidden is).
  if (isSegmentedPage(locked.page)) {
    const { splicePage } = await import('../page-body/splice.ts');
    const spliced = await splicePage(tx, locked.page.id!);
    if (spliced) {
      const sources = await segmentedCitationSources(tx, row.authority, spliced);
      const cannotRead = writerCannotRead(tx, row.authority);
      for (const source of sources) {
        if (preparedHidden?.has(source)) continue;
        const target = await resolveCitationTarget(tx, row.source_id, row.slug, source);
        if (!target) continue; // a label, not a citation (resolveCitationTarget): nothing to re-check
        if (await cannotRead(await tx.resolveSlugWithAlias(target, row.source_id))) {
          throw new OperationError('permission_denied', 'A page this edit quotes is no longer readable by this connection, so it was not published.',
            'Read the page again, then submit the edit with a new request_id.');
        }
      }
    }
    return;
  }
  const nowHidden = await hiddenCitationSources(tx, row.authority, `${locked.page.compiled_truth ?? ''}\n${locked.page.timeline ?? ''}`, row.slug);
  for (const source of nowHidden ?? []) if (!preparedHidden?.has(source)) {
    throw new OperationError('permission_denied', 'A page this edit quotes is no longer readable by this connection, so it was not published.',
      'Read the page again, then submit the edit with a new request_id.');
  }
}

/** One remote edit checks at most this many distinct citation sources; a page citing more is refused whole. */
export const MAX_CITED_SOURCES_CHECKED = 512;

/** Whether a stored remote writer cannot read a page, by every rule its own reads answer under: the read policy a
 * get_page of its credential applies (member access, then the privacy part when the read side has not relaxed it —
 * writerReadPolicySql, re-resolved live for the stored authority), the re-derivation hold, and the effective trust
 * floor (the stricter of the admission floor, the credential's current floor and the filter policy). The write-side
 * visibility rules (owner-only sources, the owner's own-write carve-outs) answer writes, not reads, so they have no
 * vote here: a reader the read policy admits must grade as reading. A name no live page row answers as visible, as
 * the caller's own reads treat a dangling citation; a check that fails throws. */
export function writerCannotRead(engine: BrainEngine, authority: WriteAuthority): (slug: string) => Promise<boolean> {
  let floorOnce: Promise<TrustTier | undefined> | undefined;
  let policyOnce: Promise<(pageAlias: string) => string> | undefined;
  const effectiveFloor = () => floorOnce ??= (async () => {
    const config = await loadTrustReadConfig(engine);
    const live = await liveCredentialFloor(engine, authority.principal);
    return strictestFloor(isTrustTier(authority.minTrust) ? authority.minTrust : undefined, live,
      config.mode === 'filter' ? FILTER_POLICY_FLOOR : undefined);
  })();
  // MUST 5 (carbon r2): the writer's own READ policy, with every widening a get_page of its credential gets
  // (writerReadPolicyForReads) — the owner's privacy relaxation, lineage and owner_reads_restricted opt-in, the
  // credential's private-pages grant — recomputed ALS-free so a background publication judges by its writer's reads.
  const readPolicy = () => policyOnce ??= writerReadPolicyForReads(engine, authority);
  // Capy: a name no live page row answers and a page the caller cannot read answer the SAME way — a remote
  // writer can cite a guessed slug on its own page and watch whether the citation block vanishes from its edit
  // view, so a visible dangling citation would leak that an inaccessible slug exists, exactly what direct reads
  // hide. Only the member who speaks for itself (the stored owner, no on_behalf_of audience) keeps a dangling
  // citation as its own reads treat it — visible, editable, master's result.
  let ownerOnce: Promise<boolean> | undefined;
  const ownerSpeaks = () => ownerOnce ??= storedOwnerSpeaksForItself(engine, authority);
  const missing = (error: unknown): boolean => {
    if (error instanceof OperationError && error.code === 'page_not_found') return true;
    throw error;
  };
  return slug => (async () => {
    const [row] = await engine.executeRaw<{ trust_tier: string | null; readable: boolean | null }>(
      `SELECT trust_tier, ${rederiveHiddenSql('pages', 'p')} AS readable FROM pages p WHERE p.source_id=$1 AND p.slug=$2`,
      [authority.sourceId, slug]);
    if (!row) return !(await ownerSpeaks()); // missing and unreadable answer alike, except for the stored owner
    const [hidden] = await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND NOT (${(await readPolicy())('pages')}) LIMIT 1`,
      [authority.sourceId, slug]);
    if (hidden) return true;
    if (row.readable === false) return true;
    const floor = await effectiveFloor();
    return floor !== undefined && !admitsTrust(isTrustTier(row.trust_tier) ? row.trust_tier : 'unknown', floor);
  })().catch(missing);
}

/** The current per-credential read floor of a legacy token or OAuth client (none for any other principal). */
async function liveCredentialFloor(engine: BrainEngine, principal: WriteAuthority['principal']): Promise<TrustTier | undefined> {
  const sql = principal.kind === 'legacy_token'
    ? 'SELECT min_trust FROM access_tokens WHERE id=$1::uuid'
    : principal.kind === 'oauth_client' ? 'SELECT min_trust FROM oauth_clients WHERE client_id=$1' : null;
  if (!sql) return undefined;
  const [row] = await engine.executeRaw<{ min_trust: string | null }>(sql, [principal.id]);
  return isTrustTier(row?.min_trust) ? row.min_trust : undefined;
}

/** The citation sources in a page body the stored remote writer cannot read (none for a trusted local writer). The
 * guard judges every remote caller — the owner included — by its own read policy, so a cited page its get_page
 * refuses hides the citation; only the 512-source bound is skipped for the owner speaking for itself (master's
 * path: no bound), so its per-citation check stays complete. */
export async function hiddenCitationSources(engine: BrainEngine, authority: WriteAuthority, body: string, pageSlug?: string): Promise<ReadonlySet<string> | undefined> {
  if (!authority.remote) return undefined;
  const distinct = new Set(citationBlocks(body).map(block => block.source).filter(Boolean));
  if (distinct.size > MAX_CITED_SOURCES_CHECKED && !(await storedOwnerSpeaksForItself(engine, authority))) {
    throw editError('edit_citation_limit', `This page cites ${distinct.size} distinct pages, over the ${MAX_CITED_SOURCES_CHECKED} one edit of this connection can check.`,
      'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');
  }
  return hiddenCitations(engine, authority.sourceId, body, writerCannotRead(engine, authority), { pageSlug, only: distinct });
}

function bodySegments(body: string, remote: boolean, segmented: boolean, omitRows?: ReadonlySet<number>, hiddenSources?: ReadonlySet<string>): Segment[] {
  if (remote && sanitizeText(body) !== body) {
    throw editError('edit_invalid', 'This page contains bytes the remote view cannot reproduce.',
      'Edit it from the brain host with put_page or the local CLI.');
  }
  const segments: Segment[] = [];
  let cursor = 0;
  let open: { start: number; end: string } | undefined;
  for (const token of body.matchAll(MARKER_PATTERN)) {
    const marker = token[0];
    if (!open) {
      if (marker !== FACTS_FENCE_BEGIN && marker !== TAKES_FENCE_BEGIN) continue;
      if (token.index > cursor) segments.push(text(body.slice(cursor, token.index)));
      open = { start: token.index, end: marker === FACTS_FENCE_BEGIN ? FACTS_FENCE_END : TAKES_FENCE_END };
      continue;
    }
    if (marker !== open.end) throw unrepairedFence();
    cursor = token.index + marker.length;
    const fence = body.slice(open.start, cursor);
    segments.push({ canonical: fence, view: remote ? sanitizeRemoteBody(fence, { ...(segmented ? SEGMENTED_REMOTE_VIEW : REMOTE_VIEW), omitRows }) : fence, editable: false });
    open = undefined;
  }
  if (open) throw unrepairedFence();
  if (cursor < body.length) segments.push(text(body.slice(cursor)));
  return hiddenSources?.size ? segments.flatMap(segment => segment.editable ? hideCitations(segment.canonical, hiddenSources) : [segment]) : segments;
}

/**
 * Splits editable text at its hidden citation blocks. A block's joining newline rides on the block after it, so a
 * hidden block takes its leading newline with it and the view equals the visible blocks joined by newlines. When
 * hidden blocks open the text, the first visible block's newline becomes a zero-view piece so the view starts at it.
 */
function hideCitations(body: string, hiddenSources: ReadonlySet<string>): Segment[] {
  const pieces: Segment[] = [];
  let sawVisible = false;
  let previousHidden = false;
  citationBlocks(body).forEach((block, index) => {
    const lead = index > 0 ? '\n' : '';
    if (hiddenSources.has(block.source)) {
      pieces.push({ canonical: lead + block.text, view: '', editable: false, hiddenSource: true });
      previousHidden = true;
      return;
    }
    if (lead && !sawVisible) pieces.push({ canonical: lead, view: '', editable: false, hiddenSource: true });
    const visible = text((sawVisible ? lead : '') + block.text);
    // Keep the canonical/view layout byte-identical while disallowing an edit
    // from consuming the separator after a hidden citation.
    if (previousHidden && lead && sawVisible) visible.guardedPrefix = lead.length;
    pieces.push(visible);
    sawVisible = true;
    previousHidden = false;
  });
  return pieces;
}

function text(value: string, guardedPrefix?: number): Segment { return { canonical: value, view: value, editable: true, guardedPrefix }; }
function unrepairedFence(): OperationError {
  return editError('edit_invalid', 'A takes or facts fence on this page is malformed.',
    'Read the page, then fix the fence (or write the whole page with put_page, which normalizes what it can) before editing it.');
}

/**
 * Mirrors serializeMarkdown's layout so the view is byte-equal to get_page's
 * `content`; adjacent editable pieces coalesce so a match may span the
 * frontmatter, body and timeline sentinel like any ordinary text.
 */
function pageSegments(page: Page, tags: string[], remote: boolean, omitRows?: ReadonlySet<number>, hiddenSources?: ReadonlySet<string>): Segment[] {
  const head = serializePageToMarkdown({ ...page, compiled_truth: '', timeline: '' }, tags).slice(0, -1);
  const segmented = isSegmentedPage(page);
  const timeline = bodySegments(page.timeline ?? '', remote, segmented, omitRows, hiddenSources);
  const sentinel = '\n\n<!-- timeline -->\n\n';
  // A remote view whose whole timeline is protected has no sentinel either.
  const sentinelSegment = timeline.some(segment => segment.view.length > 0) ? text(sentinel) : { canonical: sentinel, view: '', editable: false };
  const pieces = [text(head), ...bodySegments(page.compiled_truth ?? '', remote, segmented, omitRows, hiddenSources),
    ...(page.timeline ? [sentinelSegment, ...timeline] : needsEmptyTimelineSentinel(page.compiled_truth ?? '') ? [text('\n\n<!-- timeline -->')] : []), text('\n')];
  return pieces.reduce<Segment[]>((out, piece) => {
    const last = out[out.length - 1];
    if (last?.editable && piece.editable) out[out.length - 1] = text(last.canonical + piece.canonical,
      last.guardedPrefix ?? (piece.guardedPrefix === undefined ? undefined : last.view.length + piece.guardedPrefix));
    else out.push(piece);
    return out;
  }, []);
}

const join = (segments: Segment[], key: 'canonical' | 'view') => segments.map(segment => segment[key]).join('');

/**
 * The text a caller matches against: get_page `content` for that caller. A remote caller bound to the brain owner
 * (GST-3058) reads its fences as stored in get_page but still matches against the remote fence view here; fences are
 * never editable, so only text inside a fence differs.
 */
export function editableView(page: Page, tags: string[], remote: boolean): string {
  return join(pageSegments(page, tags, remote), 'view');
}

function growthCeilingError(growthBytes: number, maxGrowthBytes: number): OperationError {
  return editError('edit_invalid',
    `edit_page net byte growth (${growthBytes} bytes) exceeds the per-call limit (${maxGrowthBytes} bytes); nothing was written.`,
    'Split the change into smaller edit_page calls or write the page with put_page.');
}

function scanCeilingError(scannedBytes: number, maxScanBytes: number): OperationError {
  return editError('edit_invalid',
    `edit_page scan work (${scannedBytes} bytes) exceeds the per-call limit (${maxScanBytes} bytes); nothing was written.`,
    'Narrow the edit with within (edit_target from a get_page window read) or split into smaller edit_page calls.');
}

/**
 * Applies the edits in order, each to the text produced by the previous one,
 * all or nothing. Returns the canonical content to publish and the caller's
 * view before and after (the only text a diff or receipt may show). `omitRows` are the fence rows held from a
 * world-only caller (GST-2891), left out of its view as get_page leaves them out.
 */
export function applyPageEdits(page: Page, tags: string[], remote: boolean, edits: PageEdit[], within?: EditWithin, omitRows?: ReadonlySet<number>, limits?: EditWorkLimits,
  hiddenSources?: ReadonlySet<string>): { content: string; before: string; after: string } {
  // #6188 (D19): edit_page never rewrites a fence; a stored fence that does not compile refuses typed, location only.
  const [defect] = scanCanonicalFences(page).defects;
  if (defect) throw targetFenceRefusal(defect, page.slug, page.source_id);
  const maxGrowthBytes = limits?.maxGrowthBytes ?? EDIT_PAGE_MAX_GROWTH_BYTES;
  let segments = pageSegments(page, tags, remote, omitRows, hiddenSources);
  const before = join(segments, 'view');
  // `within` is in stored-body bytes of the page as read: canonical positions map back through the edits applied so far.
  const head = serializePageToMarkdown({ ...page, compiled_truth: '', timeline: '' }, tags).slice(0, -1).length;
  const truth = page.compiled_truth ?? '', timeline = page.timeline ?? '';
  const timelineAt = head + truth.length + TIMELINE_SEPARATOR.length;
  const applied: Array<{ start: number; oldLen: number; newLen: number }> = [];
  const original = (pos: number, side: 'start' | 'end') => {
    for (let k = applied.length - 1; k >= 0; k--) {
      const a = applied[k]!;
      if (pos <= a.start) continue;
      pos = pos >= a.start + a.newLen ? pos - (a.newLen - a.oldLen) : side === 'start' ? a.start : a.start + a.oldLen;
    }
    return pos;
  };
  const storedByte = (pos: number) => pos >= head && pos <= head + truth.length ? Buffer.byteLength(truth.slice(0, pos - head), 'utf8')
    : page.timeline && pos >= timelineAt && pos <= timelineAt + timeline.length ? Buffer.byteLength(truth, 'utf8') + Buffer.byteLength(timeline.slice(0, pos - timelineAt), 'utf8') : -1;
  if (remote && within) {
    let at = 0;
    for (const segment of segments) {
      if (segment.view !== segment.canonical && Math.max(0, storedByte(at)) < within.byte_end) throw hiddenWithinError();
      at += segment.canonical.length;
    }
  }
  const inRange = (start: number, end: number) => {
    if (!within) return true;
    const s = storedByte(original(start, 'start')), e = storedByte(original(end, 'end'));
    return s >= 0 && e >= 0 && s >= within.byte_start && e <= within.byte_end;
  };
  let netGrowth = 0;
  edits.forEach((edit, index) => {
    const view = join(segments, 'view');
    const ranges: Array<{ start: number; end: number; index: number; canonical: number }> = [];
    let offset = 0, canonicalOffset = 0;
    segments.forEach((segment, i) => {
      ranges.push({ start: offset, end: offset + segment.view.length, index: i, canonical: canonicalOffset });
      offset += segment.view.length; canonicalOffset += segment.canonical.length;
    });
    const inside = (at: number) => ranges.find(r => {
      const segment = segments[r.index];
      return segment.editable && at >= r.start + (segment.guardedPrefix ?? 0) && at + edit.old_text.length <= r.end;
    });
    const expected = edit.expect_matches ?? 1;
    // Explicit expect_matches (1..100) uses non-overlapping counting; omitting expect_matches retains legacy uniqueness semantics.
    const nonOverlapping = edit.expect_matches !== undefined;
    const cap = edit.expect_matches !== undefined ? expected + 1 : Number.POSITIVE_INFINITY;
    const allowed: Array<{ at: number; range: { start: number; end: number; index: number; canonical: number } }> = [];
    let protectedHit = false, hiddenHit = false;
    for (let at = view.indexOf(edit.old_text); at !== -1 && allowed.length < cap; ) {
      const hitRange = inside(at);
      if (hitRange) {
        const cStart = hitRange.canonical + at - hitRange.start;
        if (!within || inRange(cStart, cStart + edit.old_text.length)) {
          allowed.push({ at, range: hitRange });
          at = view.indexOf(edit.old_text, at + (nonOverlapping ? edit.old_text.length : 1));
          continue;
        }
        at = view.indexOf(edit.old_text, at + 1);
        continue;
      }
      // A match that falls in no single editable piece spans several: a hidden citation among them answers like
      // absent text (no_match), so a caller cannot probe where hidden text sits; fences keep their own refusal.
      const last = at + edit.old_text.length;
      const spanned = ranges.filter(r => r.end > at && r.start < last);
      if (spanned.some(r => (segments[r.index] as Segment).hiddenSource)) hiddenHit = true; else protectedHit = true;
      at = view.indexOf(edit.old_text, at + 1);
    }
    if (allowed.length === 0 && hiddenHit) {
      throw editError('edit_no_match', `Edit ${index}'s old_text was not found in the page.`,
        'Read get_page with include_content:true and copy old_text exactly, including whitespace; earlier edits in the same call have already been applied to the text it matches.',
        edit.expect_matches !== undefined ? `edit_index=${index} match_count=0 expect_matches=${expected}` : `edit_index=${index} match_count=0`);
    }
    if (allowed.length === 0 && protectedHit) {
      throw editError('edit_protected_span', `Edit ${index}'s old_text touches a protected takes or facts section.`,
        'Use the takes_* operations or remember/forget for takes and facts, and quote only ordinary page text.', `edit_index=${index}`);
    }
    if (allowed.length === 0) {
      throw editError('edit_no_match', `Edit ${index}'s old_text was not found in the page.`,
        'Read get_page with include_content:true and copy old_text exactly, including whitespace; earlier edits in the same call have already been applied to the text it matches.',
        edit.expect_matches !== undefined ? `edit_index=${index} match_count=0 expect_matches=${expected}` : `edit_index=${index} match_count=0`);
    }
    if (allowed.length !== expected) {
      if (edit.expect_matches === undefined) {
        throw editError('edit_ambiguous_match', `Edit ${index}'s old_text matches ${allowed.length} places.`,
          `Include surrounding text in old_text so it matches exactly once, or pass expect_matches: ${allowed.length} if replacing every match is intended.`,
          `edit_index=${index} match_count=${allowed.length}`);
      }
      const atLeast = allowed.length > expected;
      throw editError('edit_ambiguous_match',
        `Edit ${index}'s old_text matched ${atLeast ? `at least ${allowed.length}` : allowed.length} place${allowed.length === 1 ? '' : 's'}, expected ${expected}.`,
        atLeast
          ? `Include surrounding text in old_text (or pass within) to narrow matches, or verify the page and raise expect_matches.`
          : `Read get_page again and update expect_matches to ${allowed.length} or adjust old_text.`,
        `edit_index=${index} ${atLeast ? `match_count={"at_least":${allowed.length}}` : `match_count=${allowed.length}`} expect_matches=${expected}`);
    }
    const perMatchDelta = Buffer.byteLength(edit.new_text, 'utf8') - Buffer.byteLength(edit.old_text, 'utf8');
    netGrowth += allowed.length * perMatchDelta;
    if (netGrowth > maxGrowthBytes) throw growthCeilingError(netGrowth, maxGrowthBytes);
    // Apply right-to-left so earlier matches keep exact canonical/segment offsets and original() maps cleanly.
    const nextSegments = segments.slice();
    for (let k = allowed.length - 1; k >= 0; k--) {
      const { at, range } = allowed[k]!;
      const seg = nextSegments[range.index]!;
      const local = at - range.start;
      const replaced = seg.canonical.slice(0, local) + edit.new_text + seg.canonical.slice(local + edit.old_text.length);
      applied.push({ start: range.canonical + local, oldLen: edit.old_text.length, newLen: edit.new_text.length });
      nextSegments[range.index] = text(replaced, seg.guardedPrefix);
    }
    segments = nextSegments;
  });
  return { content: assertHiddenBlocksIntact(page, join(segments, 'canonical'), hiddenSources), before, after: join(segments, 'view') };
}

/**
 * A hidden citation block's bytes are protected, but an edit of the text just before it can destroy the line start
 * its bullet needs (merge it into the previous line, declassifying it). After the edits apply, every hidden block must
 * still open its own line and parse as the same citation; otherwise the edit is refused.
 */
function assertHiddenBlocksIntact(page: Page, content: string, hiddenSources?: ReadonlySet<string>): string {
  if (!hiddenSources?.size) return content;
  const body = `${page.compiled_truth ?? ''}\n${page.timeline ?? ''}`;
  for (const block of citationBlocks(body)) {
    if (!hiddenSources.has(block.source)) continue;
    // Every copy of an identical block must survive: the first occurrence alone can satisfy the check while a second
    // copy (the timeline's, say) was merged into the line before it.
    const openings = countBlockCopies(body, block);
    let intact = 0;
    for (let at = content.indexOf(block.text); at >= 0; at = content.indexOf(block.text, at + block.text.length)) {
      if (at > 0 && content[at - 1] !== '\n') continue;
      if (citationBlocks(block.text.split('\n')[0]!)[0]?.source !== block.source) continue;
      intact++;
    }
    if (intact < openings) {
      throw editError('edit_protected_span', 'An edit would merge a protected citation into the line before it, which would expose it.',
        'Edit the text without joining the line that follows it, or write the page whole with put_page.');
    }
  }
  return content;
}

/** How many copies of `block` the body holds: every line-started occurrence that still parses as the same citation. */
function countBlockCopies(body: string, block: { source: string; text: string }): number {
  let copies = 0;
  for (let at = body.indexOf(block.text); at >= 0; at = body.indexOf(block.text, at + block.text.length)) {
    if (at > 0 && body[at - 1] !== '\n') continue;
    if (citationBlocks(block.text.split('\n')[0]!)[0]?.source !== block.source) continue;
    copies++;
  }
  return copies;
}

/** The hidden citation bytes as the section scan must see them: every byte inside a hidden range becomes a space, in
 * one forward pass over the sorted, non-overlapping ranges (hiddenRanges are built in byte order), never a per-byte
 * scan of every range. The section scan visits bytes in order, so the saved cursor keeps the walk linear. */
function maskHiddenBytes(hiddenRanges: ReadonlyArray<{ start: number; end: number }>): (byte: number, index: number) => number {
  let at = 0;
  return (byte: number, index: number): number => {
    while (at < hiddenRanges.length && index >= hiddenRanges[at]!.end) at++;
    const range = hiddenRanges[at]!;
    if (range && index >= range.start && index < range.end && byte !== 0x0a && byte !== 0x0d) return 0x20;
    return byte;
  };
}

/** Shared section resolution & byte-replacement builder used identically by inline and segmented edit_page section:. */
function resolveSectionReplacement(
  slug: string,
  scan: ScanSectionsResult,
  section: PageSectionEdit,
  protectedRanges: ReadonlyArray<{ start: number; end: number }>,
  maxGrowthBytes: number,
  hiddenRanges: ReadonlyArray<{ start: number; end: number }> = [],
): BodyReplacement {
  const bodyText = section.content.replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, '');
  const { matches, listedHeadings, totalHeadings, truthEndByte, truthTailBytes, sawTimeline } = scan;
  const notFound = (): never => {
    if (section.occurrence !== undefined && section.occurrence > 1) {
      throw editError('edit_no_match',
        `Heading ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} has 0 sections on page ${slug}, so occurrence ${section.occurrence} does not exist.`,
        'Omit section.occurrence and set create_if_missing: true to append a new section, or pass an existing heading.',
        `occurrence=${section.occurrence} match_count=0`);
    }
    // Redact stored heading text before embedding in error message/detail persisted on failed write receipts.
    const safeHeadings = listedHeadings.length
      ? redactRetrievalOutput(listedHeadings.map(text => ({ text })), {}).results.map(r => r.text)
      : [];
    const more = totalHeadings > safeHeadings.length ? ` (first ${safeHeadings.length} of ${totalHeadings})` : '';
    throw editError('edit_no_match',
      `Section ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} was not found on page ${slug}. ${totalHeadings ? `Headings${more}: ${safeHeadings.map(t => JSON.stringify(t)).join(', ')}.` : 'The page has no headings.'}`,
      'Pass section.heading as one of the listed headings (case-insensitive), or set create_if_missing: true to append a new section.',
      JSON.stringify({ headings: safeHeadings, total_headings: totalHeadings }));
  };

  if (matches.length === 0) {
    if ((section.occurrence !== undefined && section.occurrence > 1) || section.create_if_missing !== true) notFound();
    const explicitHash = /^\s*(#{1,6})[ \t]+(.+)$/.exec(section.heading.trim());
    const headingLine = explicitHash ? `${explicitHash[1]} ${explicitHash[2]!.trim()}` : `## ${stripLeadingHeadingHashes(section.heading)}`;
    if (scan.truthEndsWithDash && isTimelineHeadingAfterDash(headingLine)) {
      throw timelineDelimiterError();
    }
    if (truthEndByte > 0 && needsEmptyTimelineSentinel(`prior\n\n${headingLine}\n\n${bodyText}`)) {
      throw timelineDelimiterError();
    }
    const sep = truthEndByte === 0 ? ''
      : truthTailBytes.length >= 2 && truthTailBytes[0] === 0x0a && truthTailBytes[1] === 0x0a ? ''
        : truthTailBytes.length >= 1 && truthTailBytes[truthTailBytes.length - 1] === 0x0a ? '\n'
          : '\n\n';
    const textOut = `${sep}${headingLine}${bodyText.length > 0 ? `\n\n${bodyText}` : ''}${sawTimeline ? '\n\n' : ''}`;
    const bytes = Buffer.from(textOut, 'utf8');
    if (bytes.length > maxGrowthBytes) throw growthCeilingError(bytes.length, maxGrowthBytes);
    return { start: truthEndByte, end: truthEndByte, bytes };
  }

  let span: MarkdownSectionSpan;
  if (matches.length > 1 && section.occurrence === undefined) {
    throw editError('edit_ambiguous_match',
      `Heading ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} matches ${matches.length} sections on page ${slug}.`,
      `Pass section.occurrence (1 to ${matches.length}) to choose which section to edit, or read get_page body: 'outline' to inspect heading lines.`,
      `heading=${JSON.stringify(normalizeSectionHeading(section.heading))} match_count=${matches.length}`);
  }
  const idx = (section.occurrence ?? 1) - 1;
  if (idx >= matches.length) {
    throw editError('edit_no_match',
      `Heading ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} has ${matches.length} section${matches.length === 1 ? '' : 's'} on page ${slug}, so occurrence ${section.occurrence} does not exist.`,
      `Pass section.occurrence between 1 and ${matches.length}.`,
      `occurrence=${section.occurrence} match_count=${matches.length}`);
  }
  span = matches[idx]!;

  if (protectedRanges.some(g => g.start < span.byteEnd && span.byteStart < g.end)) {
    throw editError('protected_fence_in_section',
      `Section ${JSON.stringify(clip(span.heading, HEADING_MAX_CHARS))} contains a protected takes or facts fence, so section editing was refused and nothing was written.`,
      'Use edit_page with edits (quoting ordinary prose outside the fence), or use remember/forget/takes_* to change facts and takes.',
      `heading=${JSON.stringify(span.heading)}`);
  }
  // A section holding a citation the writer cannot read is refused exactly as a section that does not exist.
  if (hiddenRanges.some(g => g.start < span.byteEnd && span.byteStart < g.end)) notFound();

  // On replace, if the caller echoed the section's own heading line (as get_page section: returns it), strip that
  // redundant leading heading so the page never ends up with duplicate consecutive headings.
  let effectiveBody = bodyText;
  if (section.mode === 'replace' && effectiveBody.length > 0) {
    const nlIdx = effectiveBody.indexOf('\n');
    const firstLine = (nlIdx === -1 ? effectiveBody : effectiveBody.slice(0, nlIdx)).replace(/\r$/, '');
    const leadingHeading = HEADING.exec(firstLine);
    if (leadingHeading && normalizeSectionHeading(leadingHeading[2]!) === normalizeSectionHeading(span.heading)) {
      effectiveBody = nlIdx === -1 ? '' : effectiveBody.slice(nlIdx + 1).replace(/^(?:\r?\n)+/, '');
    }
  }
  const placedTail = section.mode === 'replace' ? effectiveBody
    : (section.mode === 'append' || !span.hasBody) ? bodyText : '';
  if (placedTail.length > 0 && lastNonBlankTrimmedLine(placedTail) === '---'
    && span.nextHeadingLine !== null && isTimelineHeadingAfterDash(span.nextHeadingLine.trim())) {
    throw timelineDelimiterError();
  }
  if (section.mode === 'append' && span.hasBody && span.endsWithDash
    && bodyText.length > 0 && isTimelineHeadingAfterDash(firstNonBlankTrimmedLine(bodyText))) {
    throw timelineDelimiterError();
  }
  if (section.mode === 'prepend' && span.hasBody && span.firstNonBlankLine !== null
    && bodyText.length > 0 && lastNonBlankTrimmedLine(bodyText) === '---'
    && isTimelineHeadingAfterDash(span.firstNonBlankLine)) {
    throw timelineDelimiterError();
  }
  if (span.level === 2 && span.byteStart > 0 && isBareTimelineHeading(`## ${span.heading}`)
    && (section.mode === 'replace' || !span.hasBody)
    && needsEmptyTimelineSentinel(`prior\n\n## ${span.heading}\n\n${effectiveBody}`)) {
    throw timelineDelimiterError();
  }
  const hasNextAfterSpan = span.byteEnd < truthEndByte || span.endedAtTimeline;
  const prefixNl = span.headingHasNewline ? '' : '\n';
  let rep: BodyReplacement;
  if (section.mode === 'replace') {
    if (effectiveBody.length === 0) {
      if (hasNextAfterSpan) {
        rep = { start: span.headingLineEnd, end: span.byteEnd, bytes: Buffer.from(`${prefixNl}\n`, 'utf8') };
      } else {
        const trimFrom = span.headingHasNewline ? span.headingLineEnd - 1 : span.headingLineEnd;
        rep = { start: trimFrom, end: span.byteEnd, bytes: new Uint8Array(0) };
      }
    } else {
      const replacement = hasNextAfterSpan ? `${prefixNl}\n${effectiveBody}\n\n` : `${prefixNl}\n${effectiveBody}`;
      rep = { start: span.headingLineEnd, end: span.byteEnd, bytes: Buffer.from(replacement, 'utf8') };
    }
  } else if (bodyText.length === 0) {
    // append / prepend with empty content is a validated no-op.
    rep = { start: span.byteStart, end: span.byteStart, bytes: new Uint8Array(0) };
  } else if (!span.hasBody) {
    const replacement = hasNextAfterSpan ? `${prefixNl}\n${bodyText}\n\n` : `${prefixNl}\n${bodyText}`;
    rep = { start: span.headingLineEnd, end: span.byteEnd, bytes: Buffer.from(replacement, 'utf8') };
  } else if (section.mode === 'append') {
    const inserted = span.contentHasNewline ? `${bodyText}\n` : `\n${bodyText}`;
    rep = { start: span.contentEnd, end: span.contentEnd, bytes: Buffer.from(inserted, 'utf8') };
  } else {
    // prepend
    const startAt = span.firstContentStart >= 0 ? span.firstContentStart : span.headingLineEnd;
    rep = { start: span.headingLineEnd, end: startAt, bytes: Buffer.from(`${prefixNl}\n${bodyText}\n\n`, 'utf8') };
  }

  const netGrowth = rep.bytes.length - (rep.end - rep.start);
  if (netGrowth > maxGrowthBytes) throw growthCeilingError(netGrowth, maxGrowthBytes);
  return rep;
}

/**
 * Applies a heading-scoped `section` edit to an inline page, checking canonical fences, protected-fence overlap,
 * duplicate heading ambiguity, and work/growth ceilings identically to the segmented path.
 */
export function applyPageSectionEdit(
  page: Page,
  tags: string[],
  remote: boolean,
  section: PageSectionEdit,
  omitRows?: ReadonlySet<number>,
  limits?: EditWorkLimits,
  hiddenSources?: ReadonlySet<string>,
): { content: string; before: string; after: string } {
  const [defect] = scanCanonicalFences(page).defects;
  if (defect) throw targetFenceRefusal(defect, page.slug, page.source_id);
  const maxGrowthBytes = limits?.maxGrowthBytes ?? EDIT_PAGE_MAX_GROWTH_BYTES;
  const maxScanBytes = limits?.maxScanBytes ?? EDIT_PAGE_MAX_SCAN_BYTES;
  const beforeSegments = pageSegments(page, tags, remote, omitRows, hiddenSources);
  const before = join(beforeSegments, 'view');

  const truth = page.compiled_truth ?? '';
  const truthBuf = Buffer.from(truth, 'utf8');
  const scan = scanMarkdownSectionsSync(truthBuf, {
    targetHeading: section.heading,
    skipProtectedFences: true,
    maxScanBytes,
    onScanLimitExceeded: (scanned, cap) => scanCeilingError(scanned, cap),
  });

  // Compute canonical protected byte ranges inside compiled_truth (takes/facts fences), and the hidden citation blocks.
  const truthSegs = bodySegments(truth, false, false, undefined, remote ? hiddenSources : undefined);
  const protectedRanges: Array<{ start: number; end: number }> = [], hiddenRanges: Array<{ start: number; end: number }> = [];
  let bytePos = 0;
  for (const seg of truthSegs) {
    const len = Buffer.byteLength(seg.canonical, 'utf8');
    if (!seg.editable) (seg.hiddenSource ? hiddenRanges : protectedRanges).push({ start: bytePos, end: bytePos + len });
    bytePos += len;
  }
  // Scan a byte-for-byte shaped view when citations are hidden. This keeps the
  // canonical offsets for a permitted replacement while ensuring headings in
  // a hidden citation never enter a refusal's list or match counts.
  const visibleScan = hiddenRanges.length
    ? scanMarkdownSectionsSync(Buffer.from(truthBuf).map(maskHiddenBytes(hiddenRanges)), {
      targetHeading: section.heading,
      skipProtectedFences: true,
      maxScanBytes,
      onScanLimitExceeded: (scanned, cap) => scanCeilingError(scanned, cap),
    })
    : scan;
  const rep = resolveSectionReplacement(page.slug, visibleScan, section, protectedRanges, maxGrowthBytes, hiddenRanges);  const newTruthBuf = Buffer.concat([truthBuf.subarray(0, rep.start), rep.bytes, truthBuf.subarray(rep.end)]);
  const newTruth = newTruthBuf.toString('utf8');
  const afterSegments = pageSegments({ ...page, compiled_truth: newTruth }, tags, remote, omitRows, hiddenSources);
  return { content: assertHiddenBlocksIntact(page, join(afterSegments, 'canonical'), hiddenSources), before, after: join(afterSegments, 'view') };
}

const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

/**
 * unifiedDiff when its LCS table fits `cellBudget`. Otherwise the common
 * leading lines and (when both sides agree on the trailing newline) common
 * trailing lines are trimmed down to the diff context, the remaining window
 * is diffed, and its hunk headers are shifted back to page line numbers. A
 * window still over budget becomes one coarse hunk (context, every old line
 * removed, every new line added) with `coarse: true`. Every result applies
 * cleanly to `before` and yields the lines of `after`, and its no-newline
 * markers sit only at end-of-file (unifiedDiff can place them mid-file; a
 * change of the final newline alone is no line change to either). Before
 * this bound a one-line edit on a 50k-line page filled a 2.5-billion-cell
 * table.
 *
 * @internal exported for the differential test.
 */
export function boundedUnifiedDiff(
  before: string,
  after: string,
  oldPath: string,
  newPath: string,
  cellBudget = EDIT_PAGE_DIFF_CELL_BUDGET,
): { diff: string; coarse: boolean } {
  const a = splitLines(before);
  const b = splitLines(after);
  const n = a.lines.length;
  const m = b.lines.length;
  const opts = { oldPath, newPath, context: EDIT_PAGE_DIFF_CONTEXT };
  if ((n + 1) * (m + 1) <= cellBudget) return { diff: unifiedDiff(before, after, opts), coarse: false };

  let prefix = 0;
  while (prefix < n && prefix < m && a.lines[prefix] === b.lines[prefix]) prefix++;
  if (prefix === n && prefix === m) return { diff: '', coarse: false };
  let suffix = 0;
  if (a.trailingNewline === b.trailingNewline) {
    while (suffix < n - prefix && suffix < m - prefix && a.lines[n - 1 - suffix] === b.lines[m - 1 - suffix]) suffix++;
  }
  const from = Math.max(0, prefix - EDIT_PAGE_DIFF_CONTEXT);
  const tail = Math.max(0, suffix - EDIT_PAGE_DIFF_CONTEXT);
  const aWindow = a.lines.slice(from, n - tail);
  const bWindow = b.lines.slice(from, m - tail);
  const header = [`--- ${oldPath}`, `+++ ${newPath}`];

  if ((aWindow.length + 1) * (bWindow.length + 1) > cellBudget) {
    const lead = prefix - from;
    const trail = suffix - tail;
    const out = [...header, `@@ -${from + 1},${aWindow.length} +${from + 1},${bWindow.length} @@`];
    for (const line of aWindow.slice(0, lead)) out.push(' ' + line);
    for (const line of aWindow.slice(lead, aWindow.length - trail)) out.push('-' + line);
    for (const line of bWindow.slice(lead, bWindow.length - trail)) out.push('+' + line);
    for (const line of aWindow.slice(aWindow.length - trail)) out.push(' ' + line);
    insertNoNewlineMarkers(out, tail > 0 || a.trailingNewline, tail > 0 || b.trailingNewline);
    return { diff: out.join('\n') + '\n', coarse: true };
  }

  // The window is diffed as if both sides ended in a newline; the markers
  // go in afterwards, only on a side whose last hunk reaches end-of-file.
  const windowText = (lines: string[]) => (lines.length === 0 ? '' : lines.join('\n') + '\n');
  const out = [...header];
  let aEnd = 0;
  let bEnd = 0;
  for (const line of unifiedDiff(windowText(aWindow), windowText(bWindow), opts).split('\n').slice(2, -1)) {
    const hunk = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
    if (!hunk) {
      out.push(line);
      continue;
    }
    const [aStart, aCount, bStart, bCount] = hunk.slice(1).map(Number) as [number, number, number, number];
    aEnd = aStart + from + aCount - 1;
    bEnd = bStart + from + bCount - 1;
    out.push(`@@ -${aStart + from},${aCount} +${bStart + from},${bCount} @@`);
  }
  insertNoNewlineMarkers(out, aEnd < n || a.trailingNewline, bEnd < m || b.trailingNewline);
  return { diff: out.join('\n') + '\n', coarse: false };
}

/**
 * The caller-view unified diff, secret-redacted like retrieval output (it is
 * retained in the receipt), cut on a line boundary so its JSON encoding fits
 * 8 KB: the receipt reserves exactly that much (EDIT_PAGE_RECEIPT_RESERVE).
 * `diff_coarse` marks a changed region too large to line-diff
 * (boundedUnifiedDiff).
 */
export function editDiff(slug: string, before: string, after: string, lineOffset = 0): { diff: string; diff_truncated?: true; diff_coarse?: true } {
  const bounded = boundedUnifiedDiff(before, after, `a/${slug}.md`, `b/${slug}.md`);
  const { coarse } = bounded;
  const diff = lineOffset === 0 ? bounded.diff : bounded.diff.replace(/^@@ -(\d+)((?:,\d+)?) \+(\d+)((?:,\d+)?) @@/gm,
    (_, a: string, b: string, c: string, d: string) => `@@ -${Number(a) + lineOffset}${b} +${Number(c) + lineOffset}${d} @@`);
  const [{ diff: full }] = redactRetrievalOutput([{ diff }], {}).results;
  const marked = coarse ? { diff_coarse: true as const } : {};
  if (encodedBytes(full) <= EDIT_PAGE_DIFF_MAX_BYTES) return { diff: full, ...marked };
  const lines = full.split('\n');
  let kept = '';
  for (const line of lines) {
    if (encodedBytes(`${kept}${line}\n`) > EDIT_PAGE_DIFF_MAX_BYTES) break;
    kept += `${line}\n`;
  }
  return { diff: kept, diff_truncated: true, ...marked };
}

/** Extra terminal-receipt bytes an edit_page admission reserves for its diff. */
export const EDIT_PAGE_RECEIPT_RESERVE = EDIT_PAGE_DIFF_MAX_BYTES + 512;

/** Submission preflight and publication share one check of the stated revision. */
export function assertEditRevision(current: string | null, expected: unknown): void {
  if (current !== null && expected === current) return;
  throw editError('revision_conflict', current === null ? 'The page does not exist.' : 'The page changed since expected_revision was read.',
    'Read get_page with include_content:true again, rebuild the edits against that content, and resend with its revision.',
    current === null ? undefined : `current_revision=${current}`);
}


/** Stored region kinds an edit never matches into: fence bodies and markers (a PEM block is ordinary text to edit_page). */
const PROTECTED_KINDS = new Set(['facts', 'takes', 'tail', 'marker']);
/** Virtual bytes a segmented scan searches per window before it carries |old_text| - 1 bytes on. */
const SCAN_WINDOW_BYTES = 1024 * 1024;
/** Context a segmented edit's receipt diff shows around its touched range, each side, before line rounding. */
const DIFF_CONTEXT_BYTES = 2048;
/** A touched range longer than this is diffed at its first replacement only (diff_truncated). */
const DIFF_SCOPE_MAX_BYTES = 256 * 1024;

const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/**
 * A run of the edited body: original stored bytes [origStart, origEnd), or a replacement's bytes standing for that span. A
 * block the page's withdrawal overlay rewrote is one piece: `bytes` is the overlaid text, `withdrawn` the stored bytes.
 */
interface Piece { origStart: number; origEnd: number; bytes: Uint8Array; replaced: boolean; rep?: BodyReplacement; withdrawn?: Uint8Array }
/** Where a segmented edit reads stored text: with `body` (opened with a ledger that applies) through the withdrawal overlay. */
interface TextSource { sourceId: string; body?: SegmentedBody }

/** Live rows' texts, read in batches of at most STAGE_BATCH_BYTES. */
async function* rowTexts(engine: BrainEngine, sourceId: string, rows: readonly ManifestRow[]): AsyncIterable<[ManifestRow, Uint8Array]> {
  for (let i = 0; i < rows.length;) {
    let j = i, bytes = 0;
    while (j < rows.length && (j === i || bytes + rows[j]!.byteLen <= stageBatchBytes(engine.kind))) bytes += rows[j++]!.byteLen;
    const batch = rows.slice(i, j);
    const texts = await engine.readSegmentTexts(sourceId, batch.map(row => row.sha256));
    for (const row of batch) {
      const text = texts.get(hexOf(row.sha256));
      if (!text) throw new Error(`Segment text ${hexOf(row.sha256)} of page ${row.pageId} is missing.`);
      spliceWork.read += text.length;
      yield [row, text];
    }
    i = j;
  }
}

/**
 * One region's text over original [from, to), as the caller's reader sees it: the stored bytes, or with a ledger that
 * applies the trusted body after the withdrawal overlay (read-range.ts trustedSegments), whose rows are widened to whole
 * fence blocks so the overlay sees each block whole; a block it rewrote is emitted whole when it touches the range.
 */
async function* storedPieces(engine: BrainEngine, src: TextSource, rows: readonly ManifestRow[], from: number, to: number): AsyncIterable<Piece> {
  let i = rows.findIndex(row => Number(row.byteStart) + row.byteLen > from);
  let j = rows.findIndex(row => Number(row.byteStart) >= to);
  if (j === -1) j = rows.length;
  if (i === -1 || i >= j) return;
  if (!src.body) {
    for await (const [row, text] of rowTexts(engine, src.sourceId, rows.slice(i, j))) {
      const start = Number(row.byteStart), cur = Math.max(from, start), end = Math.min(to, start + row.byteLen);
      yield { origStart: cur, origEnd: end, bytes: text.subarray(cur - start, end - start), replaced: false };
    }
    return;
  }
  const open = (row: ManifestRow) => readEntryState(row.entryState)?.withdrawal.open === true;
  while (i > 0 && open(rows[i]!)) i--;
  while (j < rows.length && open(rows[j]!)) j++;
  const starts = new Set(rows.slice(i, j).map(row => Number(row.byteStart)));
  for await (const seg of trustedSegments(engine, src.body, src.body.rows.filter(row => starts.has(row.byteStart)))) {
    for (const piece of seg.pieces) {
      const s = seg.row.byteStart + piece.rawStart, e = seg.row.byteStart + piece.rawEnd;
      const bytes = Buffer.from(piece.text, 'utf8');
      if (piece.linear) {
        if (e > from && s < to) yield { origStart: Math.max(from, s), origEnd: Math.min(to, e), bytes: bytes.subarray(Math.max(from, s) - s, Math.min(to, e) - s), replaced: false };
      } else if ((e > from && s < to) || (s === e && s >= from && s < to)) {
        yield { origStart: s, origEnd: e, bytes, replaced: false, withdrawn: seg.raw.subarray(piece.rawStart, piece.rawEnd) };
      }
    }
  }
}

/** The body's bytes over original [from, to) of one region with `reps` applied, as pieces in order. */
async function* virtualPieces(engine: BrainEngine, src: TextSource, rows: readonly ManifestRow[], reps: readonly BodyReplacement[], from: number, to: number): AsyncIterable<Piece> {
  const emitted = new Set<BodyReplacement>();
  for await (const piece of storedPieces(engine, src, rows, from, to)) {
    if (piece.withdrawn) { yield piece; continue; }
    const { origStart: start, origEnd: end, bytes: text } = piece;
    let cur = start;
    for (const r of reps) {
      if (r.end <= cur || r.start >= end) continue;
      if (r.start > cur) yield { origStart: cur, origEnd: r.start, bytes: text.subarray(cur - start, r.start - start), replaced: false };
      if (!emitted.has(r)) { emitted.add(r); yield { origStart: r.start, origEnd: r.end, bytes: r.bytes, replaced: true, rep: r }; }
      cur = Math.min(r.end, end);
    }
    if (cur < end) yield { origStart: cur, origEnd: end, bytes: text.subarray(cur - start, end - start), replaced: false };
  }
}

interface Match {
  start: number;
  end: number;
  prefix: Uint8Array;
  suffix: Uint8Array;
  startRep?: BodyReplacement;
  endRep?: BodyReplacement;
  endOffsetInRep: number;
  touchedReps: Set<BodyReplacement>;
}

/**
 * Every match of `needle` in one region's edited bytes over original [from, to), mapped back to original stored
 * coordinates: a match end inside a replacement takes that replacement's whole span, and the replacement's bytes
 * before (`prefix`) and after (`suffix`) the match. Memory is one scan window plus |needle| - 1 bytes.
 */
async function regionMatches(engine: BrainEngine, src: TextSource, rows: readonly ManifestRow[], reps: readonly BodyReplacement[], from: number, to: number,
  needle: Buffer, accept: (m: Match) => boolean, limit: number, nonOverlapping: boolean, scanBudget: { scanned: number; maxScanBytes: number }): Promise<Match[]> {
  const found: Match[] = [];
  let buf = Buffer.alloc(0);
  let map: Array<Piece & { v: number }> = [];
  const locate = (v: number, side: 'start' | 'end') => {
    const p = side === 'start' ? map.find(m => v >= m.v && v < m.v + m.bytes.length)! : map.find(m => v > m.v && v <= m.v + m.bytes.length)!;
    if (!p.replaced && !p.withdrawn) return { orig: p.origStart + (v - p.v), rest: new Uint8Array(), rep: undefined as BodyReplacement | undefined, offsetInRep: 0 };
    return side === 'start'
      ? { orig: p.origStart, rest: p.bytes.subarray(0, v - p.v), rep: p.rep, offsetInRep: v - p.v }
      : { orig: p.origEnd, rest: p.bytes.subarray(v - p.v), rep: p.rep, offsetInRep: v - p.v };
  };
  const search = (final: boolean) => {
    const end = final ? buf.length : buf.length - (needle.length - 1);
    let resumeAt = 0;
    for (let at = buf.indexOf(needle); at !== -1 && at < end && found.length < limit; ) {
      const s = locate(at, 'start'), e = locate(at + needle.length, 'end');
      const touchedReps = new Set<BodyReplacement>();
      let touchesWithdrawn = false;
      for (const m of map) {
        if (m.v < at + needle.length && m.v + m.bytes.length > at) {
          if (m.withdrawn) touchesWithdrawn = true;
          if (m.rep) touchedReps.add(m.rep);
        }
      }
      const match: Match = {
        start: s.orig, end: e.orig, prefix: s.rest, suffix: e.rest,
        startRep: s.rep, endRep: e.rep, endOffsetInRep: e.offsetInRep, touchedReps,
      };
      // A match into a block the withdrawal overlay rewrote is never kept: accept still sees its whole stored span.
      if (!accept(match) || touchesWithdrawn) {
        at = buf.indexOf(needle, at + 1);
        continue;
      }
      spliceWork.matches++;
      found.push(match);
      const next = at + (nonOverlapping ? needle.length : 1);
      if (nonOverlapping) resumeAt = Math.max(resumeAt, next);
      at = buf.indexOf(needle, next);
    }
    if (final) return;
    const keep = Math.max(resumeAt, Math.max(0, buf.length - (needle.length - 1)));
    map = map.filter(m => m.v + m.bytes.length > keep).map(m => ({ ...m, v: m.v - keep }));
    buf = buf.subarray(keep);
  };
  for await (const piece of virtualPieces(engine, src, rows, reps, from, to)) {
    if (!piece.bytes.length) continue;
    scanBudget.scanned += piece.bytes.length;
    if (scanBudget.scanned > scanBudget.maxScanBytes) throw scanCeilingError(scanBudget.scanned, scanBudget.maxScanBytes);
    map.push({ ...piece, v: buf.length });
    buf = Buffer.concat([buf, piece.bytes]);
    if (buf.length >= SCAN_WINDOW_BYTES) search(false);
    if (found.length >= limit) return found;
  }
  search(true);
  return found;
}

/** Stored spans (absolute) an edit never matches into. */
/** Facts, takes and tail text as whole stored runs: the pieces of one region that segment cuts split are joined. */
function hiddenRuns(rows: readonly ManifestRow[]): Array<{ start: number; end: number }> {
  const runs: Array<{ start: number; end: number }> = [];
  for (const span of protectedSpans(rows, false).sort((x, y) => x.start - y.start)) {
    const last = runs[runs.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else runs.push({ ...span });
  }
  return runs;
}

/**
 * Newlines of the caller's view before stored byte `at` (a line start in `timeline` or truth): the head, the rows'
 * line counts, the separator before the timeline and the containing row's prefix. A remote view renders each hidden
 * run before `at` as sanitizeRemoteBody does, so only those runs are read, never the ordinary text before `at`.
 */
async function viewNewlinesBefore(engine: BrainEngine, input: TextSource & { remote: boolean; head: string; omitRows?: ReadonlySet<number> }, rows: readonly ManifestRow[],
  timeline: boolean, at: number): Promise<number> {
  const count = (b: Uint8Array) => { let n = 0; for (let i = b.indexOf(0x0a); i !== -1; i = b.indexOf(0x0a, i + 1)) n++; return n; };
  const before = rows.filter(row => Number(row.byteStart) < at && (timeline || row.region === 'truth'));
  let lines = count(Buffer.from(input.head + (timeline ? TIMELINE_SEPARATOR : ''), 'utf8'));
  for (const row of before) if (Number(row.byteStart) + row.byteLen <= at) lines += row.lineCount;
  const containing = before.filter(row => Number(row.byteStart) + row.byteLen > at);
  for await (const [row, text] of rowTexts(engine, input.sourceId, containing)) lines += count(text.subarray(0, at - Number(row.byteStart)));
  if (!input.remote) return lines;
  for (const run of hiddenRuns(rows).filter(r => r.end <= at)) {
    const text: Buffer[] = [];
    let stored = 0;
    for await (const piece of virtualPieces(engine, input, rows, [], run.start, run.end)) { text.push(Buffer.from(piece.bytes)); stored += count(piece.withdrawn ?? piece.bytes); }
    lines += count(Buffer.from(sanitizeRemoteBody(Buffer.concat(text).toString('utf8'), { ...SEGMENTED_REMOTE_VIEW, omitRows: input.omitRows }), 'utf8')) - stored;
  }
  return lines;
}

/**
 * #6188 (D19) on a segmented page: scanCanonicalFences over the stored fence text (facts, takes, an unclosed tail's
 * first piece, stray markers), each piece at its own line of its section, so the refusal is the whole-body scan's,
 * location included. Only segments holding fence text are read. With `within`, only the fences in the segments it
 * touches and those crossing into them are checked.
 */
async function assertSegmentedFencesCompile(engine: BrainEngine, input: { sourceId: string; slug: string }, rows: readonly ManifestRow[], within?: EditWithin): Promise<void> {
  let pieces = rows.flatMap(row => (row.protectedRegions as StoredRegion[]).filter(r => PROTECTED_KINDS.has(r.kind))
    .map(r => ({ row, kind: r.kind, start: Number(row.byteStart) + r.start, end: Number(row.byteStart) + r.end }))).sort((x, y) => x.start - y.start);
  const firstTail = pieces.findIndex(p => p.kind === 'tail');
  if (firstTail !== -1) pieces = pieces.filter((p, i) => p.kind !== 'tail' || i === firstTail);
  if (within) {
    const touched = rows.filter(row => Number(row.byteStart) < within.byte_end && Number(row.byteStart) + row.byteLen > within.byte_start);
    if (!touched.length) return;
    const lo = Math.min(...touched.map(row => Number(row.byteStart))), hi = Math.max(...touched.map(row => Number(row.byteStart) + row.byteLen));
    const runs: Array<typeof pieces> = [];
    for (const piece of pieces) {
      const run = runs[runs.length - 1];
      if (run && piece.start <= run[run.length - 1]!.end) run.push(piece); else runs.push([piece]);
    }
    pieces = runs.filter(run => run[0]!.start < hi && run[run.length - 1]!.end > lo).flat();
  }
  if (!pieces.length) return;
  const count = (b: Uint8Array) => { let n = 0; for (let i = b.indexOf(0x0a); i !== -1; i = b.indexOf(0x0a, i + 1)) n++; return n; };
  const texts = new Map<number, Uint8Array>();
  for await (const [row, text] of rowTexts(engine, input.sourceId, [...new Set(pieces.map(p => p.row))])) texts.set(Number(row.byteStart), text);
  const sections = { truth: { text: [] as Buffer[], lines: 0, first: 0 }, timeline: { text: [] as Buffer[], lines: 0, first: 0 } };
  for (const region of ['truth', 'timeline'] as const) sections[region].first = rows.find(row => row.region === region)?.lineStart ?? 0;
  for (const piece of pieces) {
    const section = sections[piece.row.region === 'timeline' ? 'timeline' : 'truth'];
    const text = texts.get(Number(piece.row.byteStart))!, at = piece.start - Number(piece.row.byteStart);
    const line = piece.row.lineStart - section.first + count(text.subarray(0, at));
    if (line > section.lines) { section.text.push(Buffer.from('\n'.repeat(line - section.lines))); section.lines = line; }
    const bytes = Buffer.from(text.subarray(at, piece.end - Number(piece.row.byteStart)));
    section.text.push(bytes);
    section.lines += count(bytes);
  }
  const [defect] = scanCanonicalFences({ compiled_truth: Buffer.concat(sections.truth.text).toString('utf8'), timeline: Buffer.concat(sections.timeline.text).toString('utf8') }).defects;
  if (defect) throw targetFenceRefusal(defect, input.slug, input.sourceId);
}

/** Submission's fence check of a segmented page's live body, as applyPageEdits refuses an inline one before admission; preparation repeats it. */
export async function assertSegmentedEditFences(engine: BrainEngine, page: { id?: number | null; slug: string; source_id: string }, within: EditWithin | undefined, remote: boolean): Promise<void> {
  await assertSegmentedWithinVisible(engine, { pageId: Number(page.id) }, within, remote);
  await assertSegmentedFencesCompile(engine, { sourceId: page.source_id, slug: page.slug }, await engine.readManifest(Number(page.id)), within);
}

function protectedSpans(rows: readonly ManifestRow[], markers = true): Array<{ start: number; end: number }> {
  return rows.flatMap(row => (row.protectedRegions as StoredRegion[]).filter(r => PROTECTED_KINDS.has(r.kind) && (markers || r.kind !== 'marker'))
    .map(r => ({ start: Number(row.byteStart) + r.start, end: Number(row.byteStart) + r.end })));
}

export interface LocatedSegmentedEdits {
  replacements: BodyReplacement[];
  /** The receipt diff fields (editDiff over the touched range). */
  diff: Record<string, unknown>;
}

/**
 * edit_page's matching on a segmented page (spec 6.3), without materializing it: each old_text is found by a
 * streaming scan of the stored body (the edits before it applied), across segment boundaries, in `within` when given
 * (O(range)) or the whole body. The rules are applyPageEdits': exactly one match outside protected takes and facts
 * text, all or none; a remote caller never matches into text its view hides (such a match counts as absent). Null
 * declines to the whole-body path: an old_text that names the timeline sentinel or also occurs in the frontmatter
 * head, or (without `within`, within the whole-body limit) one the body does not hold, which that path settles exactly.
 */
export async function locateSegmentedEdits(engine: BrainEngine, input: { sourceId: string; slug: string; page: SplicePage; edits: PageEdit[]; within?: EditWithin;
  remote: boolean; head: string; ledger: BodyLedger; omitRows?: ReadonlySet<number>; limits?: EditWorkLimits }): Promise<LocatedSegmentedEdits | null> {
  const { page, within } = input;
  const maxScanBytes = input.limits?.maxScanBytes ?? EDIT_PAGE_MAX_SCAN_BYTES;
  const maxGrowthBytes = input.limits?.maxGrowthBytes ?? EDIT_PAGE_MAX_GROWTH_BYTES;
  const rows = await engine.readManifest(page.id, { generation: page.generation });
  spliceWork.rows += rows.length;
  await assertSegmentedWithinVisible(engine, { pageId: page.id, generation: page.generation, ledger: input.ledger }, within, input.remote);
  await assertSegmentedFencesCompile(engine, input, rows, within);
  const src: TextSource = { sourceId: input.sourceId, ...(ledgerApplies(input.ledger) ? { body: await openSegmentedBody(engine, { pageId: page.id, generation: page.generation, ledger: input.ledger }) } : {}) };
  const guarded = protectedSpans(rows);
  const regions = [{ lo: 0, hi: page.truthBytes, rows: rows.filter(r => r.region === 'truth') },
    { lo: page.truthBytes, hi: page.bodyBytes, rows: rows.filter(r => r.region === 'timeline') }];
  const explicitScanLimit = input.limits?.maxScanBytes;
  const sharedScanBudget = explicitScanLimit !== undefined ? { scanned: 0, maxScanBytes: explicitScanLimit } : null;
  let reps: BodyReplacement[] = [];
  let cumulativeNetGrowth = 0;
  for (const [index, edit] of input.edits.entries()) {
    if (edit.old_text.includes('<!-- timeline -->') || (!within && input.head.includes(edit.old_text))) return null;
    const needle = Buffer.from(edit.old_text, 'utf8');
    const expected = edit.expect_matches ?? 1;
    const limit = expected + 1;
    const nonOverlapping = edit.expect_matches !== undefined;
    // Enforce default scan ceiling per expect_matches edit (or across the call when an explicit limit is supplied)
    // so legacy multi-edit batches without expect_matches on multi-MiB segmented pages never regress.
    const editScanBudget = sharedScanBudget ?? { scanned: 0, maxScanBytes: edit.expect_matches !== undefined ? maxScanBytes : Number.POSITIVE_INFINITY };
    // A match into protected text is never kept (a remote caller's view hides it: absent); expected + 1 kept matches settle mismatch, so the scan stops there.
    let protectedHit = false;
    const keep = (m: Match) => {
      if (!guarded.some(g => m.start < g.end && g.start < m.end)) return true;
      if (!input.remote) protectedHit = true;
      return false;
    };
    const allowed: Match[] = [];
    for (const region of regions) {
      const from = within ? Math.max(region.lo, within.byte_start) : region.lo;
      const to = within ? Math.min(region.hi, within.byte_end) : region.hi;
      if (from >= to || allowed.length >= limit) continue;
      for (const m of await regionMatches(engine, src, region.rows, reps, from, to, needle, keep, limit - allowed.length, nonOverlapping, editScanBudget)) allowed.push(m);
    }
    if (allowed.length === 0 && protectedHit) {
      throw editError('edit_protected_span', `Edit ${index}'s old_text touches a protected takes or facts section.`,
        'Use the takes_* operations or remember/forget for takes and facts, and quote only ordinary page text.', `edit_index=${index}`);
    }
    if (allowed.length === 0) {
      if (!within && page.bodyBytes <= PAGE_MAX_BYTES) return null;
      throw editError('edit_no_match', `Edit ${index}'s old_text was not found in the page${within ? ' range' : ''}.`,
        `${within ? 'Read the range again (get_page body: \'window\' returns edit_target), or omit within to search the whole page. ' : ''}Copy old_text exactly, including whitespace; earlier edits in the same call have already been applied to the text it matches.`,
        edit.expect_matches !== undefined ? `edit_index=${index} match_count=0 expect_matches=${expected}` : `edit_index=${index} match_count=0`);
    }
    if (allowed.length !== expected) {
      if (edit.expect_matches === undefined) {
        throw editError('edit_ambiguous_match', `Edit ${index}'s old_text matches more than one place.`,
          `Include surrounding text in old_text so it matches exactly once${within ? '' : ', or pass within (edit_target from a get_page window read) to search one range'}, or pass expect_matches if replacing every match is intended.`,
          `edit_index=${index} match_count_at_least=2`);
      }
      const atLeast = allowed.length > expected;
      throw editError('edit_ambiguous_match',
        `Edit ${index}'s old_text matched ${atLeast ? `at least ${allowed.length}` : allowed.length} place${allowed.length === 1 ? '' : 's'}, expected ${expected}.`,
        atLeast
          ? `Include surrounding text in old_text${within ? '' : ', or pass within (edit_target from a get_page window read)'} to narrow matches, or raise expect_matches.`
          : `Read the page again and update expect_matches to ${allowed.length} or adjust old_text.`,
        `edit_index=${index} ${atLeast ? `match_count={"at_least":${allowed.length}}` : `match_count=${allowed.length}`} expect_matches=${expected}`);
    }
    const projectedGrowth = cumulativeNetGrowth + allowed.length * (Buffer.byteLength(edit.new_text, 'utf8') - needle.length);
    if (projectedGrowth > maxGrowthBytes) throw growthCeilingError(projectedGrowth, maxGrowthBytes);
    cumulativeNetGrowth = projectedGrowth;
    const newBytes = Buffer.from(edit.new_text, 'utf8');
    // Fuse consecutive matches that share a prior BodyReplacement, preserving untouched interior bytes.
    const nextReps: BodyReplacement[] = [];
    const absorbed = new Set<BodyReplacement>();
    let gStart = 0, gEnd = 0;
    let gParts: Uint8Array[] = [];
    let gEndRep: BodyReplacement | undefined;
    let gEndOffset = 0;
    let gSuffix: Uint8Array = new Uint8Array();
    let hasGroup = false;
    const flushGroup = () => {
      if (!hasGroup) return;
      gParts.push(gSuffix);
      nextReps.push({ start: gStart, end: gEnd, bytes: Buffer.concat(gParts) });
      hasGroup = false;
    };
    for (const m of allowed) {
      for (const r of m.touchedReps) absorbed.add(r);
      if (hasGroup && gEndRep !== undefined && m.startRep === gEndRep) {
        gParts.push(m.prefix.subarray(gEndOffset), newBytes);
        gEnd = Math.max(gEnd, m.end);
        gEndRep = m.endRep;
        gEndOffset = m.endOffsetInRep;
        gSuffix = m.suffix;
      } else {
        flushGroup();
        gStart = m.start;
        gEnd = m.end;
        gParts = [m.prefix, newBytes];
        gEndRep = m.endRep;
        gEndOffset = m.endOffsetInRep;
        gSuffix = m.suffix;
        hasGroup = true;
      }
    }
    flushGroup();
    // Also absorb prior zero-length deletions (skipped by regionMatches) enclosed by any new replacement.
    const enclosedByNext = (r: BodyReplacement) => nextReps.some(n =>
      r.start >= n.start && r.end <= n.end && (r.start < r.end || (r.start > n.start && r.end < n.end)),
    );
    reps = [...reps.filter(r => !absorbed.has(r) && !enclosedByNext(r)), ...nextReps].sort((a, b) => a.start - b.start || a.end - b.end);
  }
  return { replacements: reps, diff: await segmentedEditDiff(engine, { ...input, ...src }, rows, regions, reps) };
}

/**
 * Heading-scoped `section` edit on a segmented page: streams only the stored `truth` region through the shared
 * SectionScanner (never materializing the page and never reading `timeline` segments), enforces protected-fence
 * refusal and scan/growth ceilings, and produces one UTF-8 BodyReplacement for spliceSegmentedBody.
 */
export async function locateSegmentedSectionEdit(engine: BrainEngine, input: {
  sourceId: string; slug: string; page: SplicePage; section: PageSectionEdit;
  remote: boolean; head: string; ledger: BodyLedger; omitRows?: ReadonlySet<number>; limits?: EditWorkLimits;
}): Promise<LocatedSegmentedEdits | null> {
  const { page, section } = input;
  const maxScanBytes = input.limits?.maxScanBytes ?? EDIT_PAGE_MAX_SCAN_BYTES;
  const maxGrowthBytes = input.limits?.maxGrowthBytes ?? EDIT_PAGE_MAX_GROWTH_BYTES;
  const rows = await engine.readManifest(page.id, { generation: page.generation });
  spliceWork.rows += rows.length;
  await assertSegmentedFencesCompile(engine, input, rows);
  const truthRows = rows.filter(r => r.region === 'truth');
  const scanner = new SectionScanner({
    targetHeading: section.heading,
    skipProtectedFences: true,
    maxScanBytes,
    onScanLimitExceeded: (scanned, cap) => scanCeilingError(scanned, cap),
  });
  for await (const [, text] of rowTexts(engine, input.sourceId, truthRows)) {
    scanner.push(text);
    if (scanner.done) break;
  }
  const scan = scanner.finish();
  const guarded = protectedSpans(truthRows);
  const rep = resolveSectionReplacement(input.slug, scan, section, guarded, maxGrowthBytes);
  if (page.truthBytes === 0) return null; // Creating truth on an empty-truth segmented page declines to whole-body path.
  const src: TextSource = { sourceId: input.sourceId, ...(ledgerApplies(input.ledger) ? { body: await openSegmentedBody(engine, { pageId: page.id, generation: page.generation, ledger: input.ledger }) } : {}) };
  const regions = [{ lo: 0, hi: page.truthBytes, rows: truthRows },
    { lo: page.truthBytes, hi: page.bodyBytes, rows: rows.filter(r => r.region === 'timeline') }];
  return { replacements: [rep], diff: await segmentedEditDiff(engine, { ...input, ...src }, rows, regions, [rep]) };
}

/**
 * editDiff over the touched range (line-rounded, with context), in the caller's view: the text after the withdrawal
 * overlay, and for a remote caller sanitized as its windows show it.
 */
async function segmentedEditDiff(engine: BrainEngine, input: TextSource & { slug: string; remote: boolean; head: string; omitRows?: ReadonlySet<number> }, rows: readonly ManifestRow[],
  regions: ReadonlyArray<{ lo: number; hi: number; rows: ManifestRow[] }>, reps: readonly BodyReplacement[]): Promise<Record<string, unknown>> {
  let scoped = reps;
  const totalInserted = reps.reduce((sum, r) => sum + r.bytes.length, 0);
  if (reps[reps.length - 1]!.end - reps[0]!.start > DIFF_SCOPE_MAX_BYTES || totalInserted > DIFF_SCOPE_MAX_BYTES || regions.some(r => reps[0]!.start < r.hi && reps[reps.length - 1]!.end > r.hi)) scoped = reps.slice(0, 1);
  const first = scoped[0]!;
  const isTruth = first.start === first.end ? first.start <= regions[0]!.hi : first.start < regions[0]!.hi;
  const region = isTruth ? regions[0]! : (regions[1] ?? regions[0]!);
  // Cap single oversized replacement (either removed span or inserted bytes > DIFF_SCOPE_MAX_BYTES) so the 8 KiB diff preview never materializes or passes oversized payloads to editDiff.
  let previewClipped = false;
  if (scoped.length === 1 && (first.end - first.start > DIFF_SCOPE_MAX_BYTES || first.bytes.length > DIFF_SCOPE_MAX_BYTES)) {
    previewClipped = true;
    const clippedBytes = first.bytes.length > DIFF_SCOPE_MAX_BYTES
      ? (() => {
        let cut = DIFF_SCOPE_MAX_BYTES;
        while (cut > 0 && (first.bytes[cut - 1]! & 0xc0) === 0x80) cut--;
        if (cut > 0 && first.bytes[cut - 1]! >= 0xc0) cut--;
        return first.bytes.subarray(0, cut);
      })()
      : first.bytes;
    scoped = [{ start: first.start, end: Math.min(first.end, first.start + DIFF_SCOPE_MAX_BYTES), bytes: clippedBytes }];
  }
  let from = Math.max(region.lo, scoped[0]!.start - DIFF_CONTEXT_BYTES), to = Math.min(region.hi, scoped[scoped.length - 1]!.end + DIFF_CONTEXT_BYTES);
  // Context never starts at or inside hidden text, nor ends inside it: line rounding would cut a fence's marker off, and a slice of a fence is not sanitized as the fence is.
  for (const run of hiddenRuns(rows)) {
    if (run.start <= from && from < run.end) from = run.end;
    if (run.start < to && to <= run.end) to = run.start;
  }
  const pieces: Array<Piece & { v: number }> = [];
  let size = 0;
  for await (const piece of virtualPieces(engine, input, region.rows, [], from, to)) { pieces.push({ ...piece, v: size }); size += piece.bytes.length; }
  let raw = Buffer.concat(pieces.map(p => p.bytes));
  /** A stored byte of the context (in ordinary text or at a piece's edge) as a byte of `raw`. */
  const viewAt = (stored: number) => {
    const p = pieces.find(q => stored >= q.origStart && stored <= q.origEnd);
    if (!p) return stored < from ? 0 : raw.length;
    return p.withdrawn ? (stored === p.origStart ? p.v : p.v + p.bytes.length) : p.v + stored - p.origStart;
  };
  /** A byte of `raw` as a stored byte (a block the overlay rewrote maps to its edges). */
  const storedAt = (v: number) => {
    const p = pieces.find(q => v >= q.v && v <= q.v + q.bytes.length);
    if (!p) return v <= 0 ? from : to;
    return p.withdrawn ? (v === p.v ? p.origStart : p.origEnd) : p.origStart + v - p.v;
  };
  const lo = viewAt(scoped[0]!.start), hi = viewAt(scoped[scoped.length - 1]!.end);
  const head = from === region.lo ? 0 : raw.indexOf(0x0a) + 1;
  const tailNl = to === region.hi ? raw.length : raw.lastIndexOf(0x0a) + 1;
  const start = head > 0 && head <= lo ? head : (from === region.lo ? 0 : lo), end = tailNl >= hi && tailNl > 0 ? tailNl : hi;
  const slice = (buf: Buffer, a: number, b: number) => { while (a > 0 && (buf[a]! & 0xc0) === 0x80) a--; while (b < buf.length && (buf[b]! & 0xc0) === 0x80) b++; return [a, b] as const; };
  const [a, b] = slice(raw, start, end);
  const after: Buffer[] = [];
  let cur = a;
  for (const r of scoped) { after.push(raw.subarray(cur, viewAt(r.start)), Buffer.from(r.bytes)); cur = viewAt(r.end); }
  after.push(raw.subarray(cur, b));
  raw = raw.subarray(a, b);
  const view = (bytes: Buffer) => { const text = bytes.toString('utf8'); return input.remote ? sanitizeRemoteBody(text, { ...SEGMENTED_REMOTE_VIEW, omitRows: input.omitRows }) : text; };
  const lineOffset = await viewNewlinesBefore(engine, input, rows, region !== regions[0], storedAt(a));
  return { ...editDiff(input.slug, view(raw), view(Buffer.concat(after)), lineOffset), ...(scoped.length < reps.length || previewClipped ? { diff_truncated: true as const } : {}),
    ...(input.remote ? {} : { diff_scope: { byte_start: storedAt(a), byte_end: storedAt(b) } }) };
}

/**
 * The segmented branch of edit_page's preparation (spec 6.3): locate the edits by streaming the segments, then splice
 * the touched range through the generation flip (persistence/page-append.ts prepareSegmentedSpliceMutation). Null
 * declines to the whole-body path (locateSegmentedEdits, or a splice that does not apply).
 */
/**
 * A segmented page is edited in segments, where a hidden citation block cannot be carried as a zero-view piece, so a
 * remote writer who cannot read a page it cites is refused the edit whole (as get_page refuses its partial reads).
 */
export async function assertSegmentedCitationsReadable(engine: BrainEngine, authority: WriteAuthority, page: Pick<SplicePage, 'id' | 'generation'>, pageSlug?: string): Promise<void> {
  const sources = await segmentedCitationSources(engine, authority, page);
  const cannotRead = writerCannotRead(engine, authority);
  for (const source of sources) {
    // A citation resolves to the page its link or wikilink points at, exactly as hiddenCitations resolves it for the
    // whole-body scan; an unresolvable name answers through cannotRead's own missing-page rule. An empty resolution
    // is a label, not a citation (resolveCitationTarget): nothing to check.
    const target = await resolveCitationTarget(engine, authority.sourceId, pageSlug, source);
    if (!target) continue;
    if (await cannotRead(await engine.resolveSlugWithAlias(target, authority.sourceId))) {
      throw editError('edit_protected_span', 'This page cites a page this connection cannot read, so it cannot be edited here.',
        'Ask the owner to share the cited page, or edit it from a connection that can read every page it cites.');
    }
  }
}

/** The distinct citation sources a segmented page's body names, streaming its segments. A finished line is scanned
 * once, whole. An unfinished line past `CARRY_MAX_CHARS` stops being re-scanned per row: its citation source (a page
 * name, bounded — a long bracketed link's source can sit past the line's head) is resolved incrementally instead, so
 * no page-sized line is ever held or re-read, and the scan's transient line state stays bounded. More than
 * MAX_CITED_SOURCES_CHECKED distinct sources refuses the edit whole, as the whole-body scan refuses it. */
async function segmentedCitationSources(engine: BrainEngine, authority: WriteAuthority, page: Pick<SplicePage, 'id' | 'generation'>): Promise<Set<string>> {
  const ownerCapExempt = await storedOwnerSpeaksForItself(engine, authority); // master's path: the per-citation check still runs
  // Capy: the classification refusal — a line whose source the scan cannot classify — must not reach the member
  // who speaks for itself with no effective read floor (no admission floor, no live credential floor, no filter
  // policy): ordinary long prose that merely names a year must not refuse that caller's edit. Sources the scan
  // does classify are still collected and still refused per-citation below, so a page that caller's own reads
  // refuse stays guarded; every other caller keeps the fail-closed refusal.
  const classificationGuarded = !ownerCapExempt || (async () => {
    const config = await loadTrustReadConfig(engine);
    const live = await liveCredentialFloor(engine, authority.principal);
    return strictestFloor(isTrustTier(authority.minTrust) ? authority.minTrust : undefined, live,
      config.mode === 'filter' ? FILTER_POLICY_FLOOR : undefined) !== undefined;
  })();
  const sources = new Set<string>();
  let decoder = new TextDecoder('utf-8');
  let carry = '';
  const CARRY_MAX_CHARS = 4096;
  const SOURCE_MAX_CHARS = 8192;
  const tooLong = () => editError('edit_protected_span', 'This page holds a citation line too long for this connection to classify, so it cannot be edited here.',
    'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');
  const scan = (text: string) => { for (const block of citationBlocks(text)) if (block.source) sources.add(block.source); };
  // The separator bytes that can sit between the pipe and the source — the full-line grammar's `([|\-–—]+)`
  // plus the spaces around it — never begin a source. Both seeding paths strip them: carryStep's window below,
  // and extendCut's later-row pipe arrival, where a multi-character separator (`||`, `|—`, `|-`) arrives in one
  // piece or split across a row boundary while the source is still empty (carbon r8 MUST 1: the unstripped
  // `| top-secret` blob resolved to nothing and the floorless owner's per-citation check missed the real page).
  const stripSourceSeparators = (text: string): string => text.replace(/^[|\-–—\s]+/, '');
  // The unfinished cut line's source: opened by a dated bullet whose rest carries no ` — ` delimiter in its head.
  // `source` is the rest so far (capped), `scanned`/`depth` the delimiter walk's progress through it, and
  // `awaitPipe`/`held` the MUST 1 (carbon r7) hold: a cut whose head has no pipe yet seeds nothing until the pipe
  // arrives, counting the bytes it holds instead of walking them.
  type Cut = { source: string; scanned: number; depth: number; awaitPipe?: boolean; held?: number };
  let cut: Cut | null = null;
  const delimiterAt = (text: string, from: number, depth: number): { at: number; depth: number } => {
    // A delimiter dash that ended the previously scanned piece sits at from − 1: its following char lay past that
    // piece, so the walk that stopped there could not test it. The walk resumes AT that dash with the depth it
    // stopped at — a dash carries no bracket depth of its own, so nothing between the frontier and the dash is
    // re-counted — and the char the next piece brought decides it. Without the resume, a separator at the
    // 4096-char head boundary or on a segment row boundary was never matched and its cited page went unguarded.
    const resume = from > 1 && (text[from - 1] === '—' || text[from - 1] === '–' || text[from - 1] === '-') && /\s/.test(text[from - 2]!) ? from - 1 : from;
    for (let i = resume; i < text.length; i++) {
      const c = text[i]!;
      if (c === '[' || c === '(') depth++;
      else if (c === ']' || c === ')') { if (depth > 0) depth--; }
      else if (depth === 0 && (c === '—' || c === '–' || c === '-') && i > 0 && /\s/.test(text[i - 1]!) && i + 1 < text.length && /\s/.test(text[i + 1]!)) return { at: i, depth };
    }
    return { at: -1, depth };
  };
  const carryStep = async () => {
    if (cut !== null || carry.length <= CARRY_MAX_CHARS) return;
    const head = carry.slice(0, CARRY_MAX_CHARS);
    scan(head); // the head's finished lines, and the cut line too when its source ends inside the head
    const lines = head.split('\n');
    const line = lines[lines.length - 1]!;
    const en = TIMELINE_LINE_RE.exec(line), cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
    const rest = en ? (en[2]!.includes('|') ? en[3]! : '') : cn ? (cn[4]!.includes('|') ? cn[5]! : '') : '';
    const remainder = carry.slice(CARRY_MAX_CHARS);
    carry = '';
    // A dated bullet whose header the head cut inside — the TIMELINE_LINE_CUT_RE shape: the dash optional and the
    // date possibly cut mid-way, exactly as the matching TIMELINE_LINE_RE admits the finished line, and the bullet
    // at a line start as that regex anchors it — still opens a cut line. Without this the remainder would start
    // mid-header, no line would match the bullet, and its source would be dropped unscanned. MUST 3 (carbon
    // r3/r4): both answers come from `cutOracle` — the head's collapsed text, one pass on any indent, before or
    // after the dash, where an uncollapsed refusing head split the runs superlinearly.
    const { cutOpen, atSeparator } = cutOracle(line);
    if (cutOpen) {
      // MUST 3 (carbon r2): the head cut inside a bullet header — every prefix of the TIMELINE_LINE_RE shape,
      // including before the year's first digit and inside a date hyphen, opens the cut. The source begins at the
      // remainder's start when the header is complete through its closing bold (EN) or day unit (CN) — a trailing
      // hyphen before the closing bold is a date hyphen, never a separator — else past the remainder's next pipe.
      // MUST 1 (carbon r7): a head with no pipe past it — the head or the row cut inside the bullet header, so the
      // pipe has not arrived yet, or a line that has no pipe at all — must never seed a source from its header
      // bytes. `from = pipe + 1 = 0` glued them onto the source: the floorless owner's per-citation check then
      // judged a header-prefixed blob that resolves to nothing while the real citation past the pipe went
      // unguarded, and a guarded caller was refused up front although pipe-free prose is no citation in the
      // whole-body grammar (citationBlocks names a source only behind a `|`). Hold the bytes and wait for the pipe
      // instead: it seeds the source past itself when it arrives, and a line that ends with none names no page for
      // any caller — exactly the whole-body scan's answer for the same line.
      const pipe = atSeparator ? -1 : remainder.indexOf('|');
      if (!atSeparator && pipe < 0) {
        if (remainder.length > SOURCE_MAX_CHARS && await classificationGuarded) throw tooLong();
        cut = { source: '', scanned: 0, depth: 0, awaitPipe: true, held: remainder.length };
        return;
      }
      const from = atSeparator ? 0 : pipe + 1;
      const seeded = stripSourceSeparators(remainder.slice(from, from + SOURCE_MAX_CHARS));
      const walked = delimiterAt(seeded, 0, 0);
      if (walked.at >= 0) { const source = seeded.slice(0, walked.at).trim(); if (source) sources.add(source); }
      else if (remainder.length - from > SOURCE_MAX_CHARS) {
        if (await classificationGuarded) throw tooLong();
        // Capy (PR 11321): ungated, the bytes past the window still flow to extendCut below — never dropped.
        carry = remainder.slice(from + SOURCE_MAX_CHARS);
        cut = { source: seeded, scanned: seeded.length, depth: walked.depth };
      }
      else cut = { source: seeded, scanned: seeded.length, depth: walked.depth };
      return;
    }
    if (rest === '' && !cutOpen) return; // no bullet, or the source is already named in the head
    if (findTimelineSourceDelimiter(rest) >= 0) return; // the source is already named
    // The line's bytes past the head belong to its rest: seed the source with them (capped), so a delimiter between
    // the head and the row's end is still found and no window of the line is ever skipped.
    let depth = 0;
    for (let i = 0; i < rest.length; i++) { const c = rest[i]!; if (c === '[' || c === '(') depth++; else if (c === ']' || c === ')') { if (depth > 0) depth--; } }
    const room = SOURCE_MAX_CHARS + 1 - rest.length;
    cut = { source: rest + remainder.slice(0, room), scanned: rest.length, depth };
    const walked = delimiterAt(cut.source, rest.length, depth);
    if (walked.at >= 0) { const source = cut.source.slice(0, walked.at).trim(); if (source) sources.add(source); cut = null; return; }
    cut.scanned = cut.source.length;
    cut.depth = walked.depth;
    if (remainder.length > room) {
      if (await classificationGuarded) {
        throw editError('edit_protected_span', 'This page holds a citation line too long for this connection to classify, so it cannot be edited here.',
          'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');
      }
      // Capy (PR 11321): ungated, the bytes past the window still flow to extendCut below — never dropped.
      carry = remainder.slice(room);
    }
  };
  /** The cut line's next piece; a piece ending without a newline extends it, the newline closes it. */
  const extendCut = async (piece: string, closed: boolean): Promise<void> => {
    const state = cut!;
    if (state.awaitPipe === true) {
      // MUST 1 (carbon r7): the pipe this line's source seeds from has not arrived yet. Header bytes are never
      // source bytes, so a piece with no pipe is counted, never walked — a dash inside it is not any citation's
      // `Source — Summary` delimiter — and a guarded caller still refuses once the hold itself outgrows the source
      // window. The pipe seeds the source past itself and the walk resumes from there; a line that closes with no
      // pipe names no page.
      const pipeAt = piece.indexOf('|');
      if (pipeAt < 0) {
        state.held = (state.held ?? 0) + piece.length;
        if (state.held > SOURCE_MAX_CHARS && await classificationGuarded) throw tooLong();
        if (closed) cut = null;
        return;
      }
      state.awaitPipe = false;
      state.held = undefined;
      piece = stripSourceSeparators(piece.slice(pipeAt + 1));
      state.source = '';
      state.scanned = 0;
      state.depth = 0;
    }
    if (state.source === '') piece = stripSourceSeparators(piece);
    state.source += piece;
    if (state.source.length > SOURCE_MAX_CHARS && await classificationGuarded) {
      throw tooLong();
    }
    const { at, depth } = delimiterAt(state.source, state.scanned, state.depth);
    state.scanned = state.source.length;
    state.depth = depth;
    if (at >= 0) { const source = state.source.slice(0, at).trim(); if (source) sources.add(source); cut = null; return; }
    if (closed) cut = null; // the line ends without a source delimiter: it names no page
  };
  let region: 'truth' | 'timeline' | undefined;
  for await (const [row, bytes] of rowTexts(engine, authority.sourceId, await engine.readManifest(page.id, { generation: page.generation }))) {
    // Truth and timeline are separate physical regions; joining them can hide
    // a timeline citation behind truth's final unterminated line.
    if (region !== undefined && row.region !== region) {
      if (cut !== null) await extendCut(carry + decoder.decode(), true); // the cut line ends at the region boundary: its held bytes resolve here, never dropped
      else scan(carry + decoder.decode());
      cut = null; // the cut line ends here; its source was resolved piece by piece above
      carry = '';
      decoder = new TextDecoder('utf-8');
    }
    region = row.region;
    let text = carry + decoder.decode(bytes, { stream: true });
    if (cut !== null) {
      const nl = text.indexOf('\n');
      await extendCut(nl === -1 ? text : text.slice(0, nl), nl !== -1);
      if (nl === -1) { carry = ''; continue; }
      cut = null;
      text = text.slice(nl + 1);
    }
    const lines = text.split('\n');
    carry = lines.pop() ?? '';
    await carryStep();
    scan(lines.join('\n'));
    if (sources.size > MAX_CITED_SOURCES_CHECKED && !ownerCapExempt) {
      throw editError('edit_citation_limit', `This page cites more than ${MAX_CITED_SOURCES_CHECKED} distinct pages, over the limit one edit of this connection can check.`,
        'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');
    }
  }
  if (cut !== null) await extendCut(carry + decoder.decode(), true); // the cut line ends with the page: its held bytes resolve here, never dropped (Capy, PR 11321)
  else scan(carry + decoder.decode());
  if (sources.size > MAX_CITED_SOURCES_CHECKED && !ownerCapExempt) {
    throw editError('edit_citation_limit', `This page cites more than ${MAX_CITED_SOURCES_CHECKED} distinct pages, over the limit one edit of this connection can check.`,
      'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');
  }
  return sources;
}

/** The line texts of the citation blocks whose cited page `hidden` (called with the block's raw source) reports
 * unreadable: the lines a retained receipt diff must blank, matched by text so no line numbering can drift. */
export async function hiddenCitationLineTexts(body: string, hidden: (source: string) => Promise<boolean>): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  for (const block of citationBlocks(body)) {
    if (block.source && await hidden(block.source)) for (const line of block.text.split('\n')) out.add(line);
  }
  return out;
}

/**
 * The same line texts for a segmented page, whose segments are streamed. Truth and timeline are separate physical
 * regions: a region whose bytes do not end on a newline is separated with one, or its last line would merge with
 * the next region's first bullet and the block would never be recognized.
 */
export async function segmentedHiddenCitationLineTexts(engine: BrainEngine, sourceId: string,
  page: Pick<SplicePage, 'id' | 'generation'>, hidden: (source: string) => Promise<boolean>): Promise<ReadonlySet<string>> {
  const parts: string[] = [];
  let region: 'truth' | 'timeline' | undefined;
  for await (const [row, bytes] of rowTexts(engine, sourceId, await engine.readManifest(page.id, { generation: page.generation }))) {
    if (region !== undefined && row.region !== region && !(parts.length && parts[parts.length - 1]!.endsWith('\n'))) parts.push('\n');
    region = row.region;
    parts.push(Buffer.from(bytes).toString('utf8'));
  }
  return hiddenCitationLineTexts(parts.join(''), hidden);
}

export async function prepareSegmentedEditMutation(engine: BrainEngine, row: WriteRequest, stored: PageSnapshot): Promise<PreparedMutation | null> {
  assertEditRevision(stored.revision, row.intent?.expected_revision);
  const target = parseEditTarget(row.intent);
  const [{ prepareSegmentedSpliceMutation }, { snapshotLedger }] = await Promise.all([import('./page-append.ts'), import('./page-prepare.ts')]);
  const head = serializePageToMarkdown({ ...withoutBody(stored.page), compiled_truth: '', timeline: '' } as Page, stored.tags).slice(0, -1);
  const readsHeld = await storedWriterReadsHeld(engine, row.authority);
  return prepareSegmentedSpliceMutation(engine, row, stored, { replacements: async page => {
    if (row.authority.remote) await assertSegmentedCitationsReadable(engine, row.authority, page, row.slug);
    const ledger = snapshotLedger(stored);
    const omitRows = readsHeld ? undefined
      : (await projectedLayout(engine, await openSegmentedBody(engine, { pageId: page.id, generation: page.generation, ledger, hideHeld: true }))).overlay?.held;
    const located = target.kind === 'edits'
      ? await locateSegmentedEdits(engine, { sourceId: row.source_id, slug: row.slug, page, edits: target.edits, within: target.within, remote: row.authority.remote, head, ledger, omitRows })
      : await locateSegmentedSectionEdit(engine, { sourceId: row.source_id, slug: row.slug, page, section: target.section, remote: row.authority.remote, head, ledger, omitRows });
    return located && { replacements: located.replacements, outcome: located.diff };
  } });
}
