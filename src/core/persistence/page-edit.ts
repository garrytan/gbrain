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
import { findTimelineSplitIndex, isBareTimelineHeading, isTimelineHeadingAfterDash, parseMarkdownHead, splitBody, needsEmptyTimelineSentinel, serializePageToMarkdown, timelineSentinelKind } from '../markdown.ts';
import { insertNoNewlineMarkers, splitLines, unifiedDiff } from '../skillpack/diff-text.ts';
import { redactRetrievalOutput } from '../search/output-redaction.ts';
import { scanCanonicalFences, targetFenceRefusal } from '../fence-repair/refusal.ts';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ManifestRow } from '../page-body/types.ts';
import type { StoredRegion } from '../page-body/segmenter.ts';
import type { BodyReplacement, SplicePage } from '../page-body/splice.ts';
import { spliceWork } from '../page-body/splice.ts';
import { isSegmentedPage, fenceBody, withoutBody } from '../page-body/page-shape.ts';
import { stageBatchBytes } from '../page-body/limits.ts';
import { readEntryState } from '../page-body/entry-state.ts';
import { hiddenBefore, openSegmentedBody, projectedLayout, trustedSegments, type SegmentedBody } from '../page-body/read-range.ts';
import { writtenSourceHidden } from './citation-source.ts';
import { storedWriterCallerAccess, storedWriterReadsHeld } from './page-visibility.ts';
import { pageFix, pageRefusal } from './page-refusal.ts';
import { ledgerApplies, type BodyLedger } from '../page-body/segment-ledger.ts';
import { TIMELINE_SEPARATOR } from '../page-window/document.ts';
import { HEADING, HEADING_MAX_CHARS, clip } from '../page-window/window.ts';
import { hiddenLineSpans, scanCitations, unitSources } from '../timeline-source-blocks.ts';
import {
  SectionScanner,
  normalizeSectionHeading,
  scanMarkdownSectionsSync,
  stripLeadingHeadingHashes,
  type MarkdownSectionSpan,
  type ScanSectionsResult,
} from '../markdown-sections.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import type { WriteRequest } from './model.ts';
import { withCallerAccess } from '../search/private-visibility.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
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
/** `hiddenCite` marks a citation unit this caller cannot read (editTextSegments): never editable, and checked in place after an edit. */
interface Segment { canonical: string; view: string; editable: boolean; hiddenCite?: true }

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
  return editError('edit_invalid', 'within reaches past text this caller cannot see, so it cannot be used here.',
    'Omit within and quote text that occurs once, or pass the edit_target of a get_page window read unchanged (it is given only for a range with nothing hidden before it).');
}

/** The remote `within` check of a segmented page: the read projection's hidden text, as get_page's editTarget tests it. */
async function assertSegmentedWithinVisible(engine: BrainEngine, page: { pageId: number; generation?: number; ledger?: BodyLedger }, within: EditWithin | undefined, remote: boolean): Promise<void> {
  if (!remote || !within) return;
  if (await hiddenBefore(engine, await openSegmentedBody(engine, page), within.byte_end, 'stored')) throw hiddenWithinError();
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
      if (token.index > cursor) segments.push(...editTextSegments(body.slice(cursor, token.index), remote, hiddenSources));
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
  if (cursor < body.length) segments.push(...editTextSegments(body.slice(cursor), remote, hiddenSources));
  return segments;
}

function text(value: string): Segment { return { canonical: value, view: value, editable: true }; }

/**
 * Ordinary page text as a caller matches it when the body cites pages the caller cannot read. Each hidden citation
 * unit (timeline-source-blocks' scanCitations: a dated bullet with its indented detail and the materialized marker
 * right above it, or an inline `[Source: …]` paragraph) is protected, non-editable text that renders as nothing,
 * exactly where get_page's read view drops it; its stored bytes stay whole for publication, and no view byte maps
 * into them, so old_text never matches or even measures them. Every line's separator rides on the line before it,
 * so each visible segment's view is position-aligned with its canonical text. A caller who can read every cited
 * page (or any local caller) gets the text whole, byte for byte as before.
 */
function editTextSegments(run: string, remote: boolean, hiddenSources?: ReadonlySet<string>): Segment[] {
  if (!remote || !hiddenSources?.size || (!run.includes('|') && !run.includes('[Source:'))) return [text(run)];
  const { lines, units } = scanCitations(run);
  const spans = hiddenLineSpans(units, hiddenSources);
  if (!spans.length) return [text(run)];
  const out: Segment[] = [];
  let visible = '';
  const flush = () => { if (visible.length > 0) { out.push(text(visible)); visible = ''; } };
  // An empty interval (two hidden spans that touch, or one at the run's start) is no text, not a separator.
  const piece = (from: number, to: number) => from >= to ? '' : lines.slice(from, to).join('\n') + (to < lines.length ? '\n' : '');
  let cursor = 0;
  for (const [from, to] of spans) {
    visible += piece(cursor, from);
    flush();
    out.push({ canonical: piece(from, to), view: '', editable: false, hiddenCite: true });
    cursor = to;
  }
  visible += piece(cursor, lines.length);
  flush();
  return out;
}

/**
 * The citation sources of a stored page body that this caller cannot read, keyed as the body writes them: the same
 * units get_page's read drops (withoutHiddenSourceBullets). Free, and empty, when the body cites nothing.
 */
export async function hiddenEditSources(engine: BrainEngine, sourceId: string, page: { compiled_truth?: string | null; timeline?: string | null }): Promise<Set<string>> {
  const sources = new Set<string>();
  for (const body of [page.compiled_truth ?? '', page.timeline ?? '']) for (const source of unitSources(scanCitations(body).units)) sources.add(source);
  if (sources.size === 0) return sources;
  const hidden = new Set<string>();
  for (const source of sources) {
    if (await writtenSourceHidden(engine, sourceId, source)) hidden.add(source);
  }
  return hidden;
}

/** Stored compiled_truth byte ranges of the citation units the caller cannot read (each ends before its last line's newline). */
function hiddenCitationRanges(truth: string, hidden: ReadonlySet<string>): Array<{ start: number; end: number }> {
  if (hidden.size === 0) return [];
  const { lines, units } = scanCitations(truth);
  const spans = hiddenLineSpans(units, hidden);
  if (!spans.length) return [];
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1]! + Buffer.byteLength(line, 'utf8') + 1);
  return spans.map(([from, to]) => ({ start: starts[from]!, end: starts[to]! - 1 }));
}
/** A hidden citation unit's place in the page content: its offset and its text, both with surrounding whitespace trimmed. */
interface HiddenAnchor { at: number; text: string }
const anchor = (at: number, text: string): HiddenAnchor => ({ at: at + text.length - text.trimStart().length, text: text.trim() });

/** Where each hidden citation unit of these segments sits in their joined canonical text. */
function hiddenAnchors(segments: readonly Segment[]): HiddenAnchor[] {
  const out: HiddenAnchor[] = [];
  let at = 0;
  for (const segment of segments) {
    if (segment.hiddenCite) out.push(anchor(at, segment.canonical));
    at += segment.canonical.length;
  }
  return out;
}

/**
 * The hidden units a later get_page reads in `content`, each placed in it: the stored split of truth and timeline
 * (parseMarkdown's), each trimmed as it is stored, under the read grammar. Null when the body is not a plain suffix of
 * the content or its timeline is a bare section spliced out of the truth, so no unit can be placed.
 */
function hiddenUnitsIn(content: string, hidden: ReadonlySet<string>): HiddenAnchor[] | null {
  const body = parseMarkdownHead(content).body;
  if (!content.endsWith(body)) return null;
  const lines = body.split('\n');
  const split = findTimelineSplitIndex(lines);
  if (split === -1 && splitBody(body).timeline !== '') return null;
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1]! + line.length + 1);
  const base = content.length - body.length;
  const regions: Array<[number, number]> = split === -1 ? [[0, lines.length]] : [[0, split], [split + 1, lines.length]];
  return regions.flatMap(([from, to]) => {
    const raw = lines.slice(from, to).join('\n');
    const offset = base + starts[from]! + raw.length - raw.trimStart().length;
    const scanned = scanCitations(raw.trim());
    const at = [0];
    for (const line of scanned.lines) at.push(at[at.length - 1]! + line.length + 1);
    return hiddenLineSpans(scanned.units, hidden).map(([a, b]) => anchor(offset + at[a]!, scanned.lines.slice(a, b).join('\n')));
  });
}

/**
 * A hidden unit's bytes are protected, but what makes them a unit is editable context: the newline above a bullet, a
 * blank line, a facts or takes fence opened above it. So the finished content is read again, exactly as a later
 * get_page reads it: every hidden unit the page held must still be read there as the same unit, at the place its
 * protected bytes now sit, or the edit is refused before anything is published. A unit found anywhere else does not
 * count, so a copy the caller writes (a guess at the hidden text) can never stand in for the original: a right guess
 * and a wrong one get the same refusal. Units the caller's own new text adds are not checked: the caller already holds
 * that text. The refusal names no text and no source.
 */
function assertHiddenUnitsInPlace(content: string, kept: readonly HiddenAnchor[], hidden: ReadonlySet<string>): void {
  if (kept.length === 0) return;
  const found = new Set((hiddenUnitsIn(content, hidden) ?? []).map(unit => `${unit.at}\u0000${unit.text}`));
  if (kept.every(unit => found.has(`${unit.at}\u0000${unit.text}`))) return;
  throw editError('edit_protected_span', 'These edits would change how protected page text around them is read, so nothing was written.',
    'Keep each edit inside ordinary text: do not delete the blank line between paragraphs, join paragraphs, or open a code fence or comment without closing it in the same edit.');
}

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
    if (last?.editable && piece.editable) out[out.length - 1] = text(last.canonical + piece.canonical);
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
export function editableView(page: Page, tags: string[], remote: boolean, hiddenSources?: ReadonlySet<string>): string {
  return join(pageSegments(page, tags, remote, undefined, hiddenSources), 'view');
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
export function applyPageEdits(page: Page, tags: string[], remote: boolean, edits: PageEdit[], within?: EditWithin, omitRows?: ReadonlySet<number>, limits?: EditWorkLimits, hiddenSources?: ReadonlySet<string>): { content: string; before: string; after: string } {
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
    const inside = (at: number) => ranges.find(r => segments[r.index].editable && at >= r.start && at + edit.old_text.length <= r.end);
    const expected = edit.expect_matches ?? 1;
    // Explicit expect_matches (1..100) uses non-overlapping counting; omitting expect_matches retains legacy uniqueness semantics.
    const nonOverlapping = edit.expect_matches !== undefined;
    const cap = edit.expect_matches !== undefined ? expected + 1 : Number.POSITIVE_INFINITY;
    const allowed: Array<{ at: number; range: { start: number; end: number; index: number; canonical: number } }> = [];
    let protectedHit = false;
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
      protectedHit = true;
      at = view.indexOf(edit.old_text, at + 1);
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
      nextSegments[range.index] = text(replaced);
    }
    segments = nextSegments;
  });
  const content = join(segments, 'canonical');
  if (remote && hiddenSources?.size) assertHiddenUnitsInPlace(content, hiddenAnchors(segments), hiddenSources);
  return { content, before, after: join(segments, 'view') };
}

/** Shared section resolution & byte-replacement builder used identically by inline and segmented edit_page section:. */
function resolveSectionReplacement(
  slug: string,
  scan: ScanSectionsResult,
  section: PageSectionEdit,
  protectedRanges: ReadonlyArray<{ start: number; end: number }>,
  maxGrowthBytes: number,
): BodyReplacement {
  const bodyText = section.content.replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, '');
  const { matches, listedHeadings, totalHeadings, truthEndByte, truthTailBytes, sawTimeline } = scan;

  if (matches.length === 0) {
    if (section.occurrence !== undefined && section.occurrence > 1) {
      throw editError('edit_no_match',
        `Heading ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} has 0 sections on page ${slug}, so occurrence ${section.occurrence} does not exist.`,
        'Omit section.occurrence and set create_if_missing: true to append a new section, or pass an existing heading.',
        `occurrence=${section.occurrence} match_count=0`);
    }
    if (section.create_if_missing !== true) {
      // Redact stored heading text before embedding in error message/detail persisted on failed write receipts.
      const safeHeadings = listedHeadings.length
        ? redactRetrievalOutput(listedHeadings.map(text => ({ text })), {}).results.map(r => r.text)
        : [];
      const more = totalHeadings > safeHeadings.length ? ` (first ${safeHeadings.length} of ${totalHeadings})` : '';
      throw editError('edit_no_match',
        `Section ${JSON.stringify(clip(section.heading, HEADING_MAX_CHARS))} was not found on page ${slug}. ${totalHeadings ? `Headings${more}: ${safeHeadings.map(t => JSON.stringify(t)).join(', ')}.` : 'The page has no headings.'}`,
        'Pass section.heading as one of the listed headings (case-insensitive), or set create_if_missing: true to append a new section.',
        JSON.stringify({ headings: safeHeadings, total_headings: totalHeadings }));
    }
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
      `Section ${JSON.stringify(clip(span.heading, HEADING_MAX_CHARS))} contains a protected takes or facts fence, or a citation whose source page this caller cannot read, so section editing was refused and nothing was written.`,
      'Use edit_page with edits (quoting ordinary prose outside the fence), or use remember/forget/takes_* to change facts and takes.',
      `heading=${JSON.stringify(span.heading)}`);
  }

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

  // Compute canonical protected byte ranges inside compiled_truth (takes/facts fences).
  const truthSegs = bodySegments(truth, false, false);
  const protectedRanges: Array<{ start: number; end: number }> = [];
  let bytePos = 0;
  for (const seg of truthSegs) {
    const len = Buffer.byteLength(seg.canonical, 'utf8');
    if (!seg.editable) protectedRanges.push({ start: bytePos, end: bytePos + len });
    bytePos += len;
  }

  // A citation block the caller cannot read is protected like a fence: a section edit over it would rewrite stored
  // text the caller's view never held (a replace wipes it; the shared check refuses every mode, as for fences).
  if (remote && hiddenSources?.size) protectedRanges.push(...hiddenCitationRanges(truth, hiddenSources));

  const rep = resolveSectionReplacement(page.slug, scan, section, protectedRanges, maxGrowthBytes);
  const newTruthBuf = Buffer.concat([truthBuf.subarray(0, rep.start), rep.bytes, truthBuf.subarray(rep.end)]);
  const newTruth = newTruthBuf.toString('utf8');
  const afterSegments = pageSegments({ ...page, compiled_truth: newTruth }, tags, remote, omitRows, hiddenSources);
  const content = join(afterSegments, 'canonical');
  if (remote && hiddenSources?.size) {
    // The page's own hidden units, moved by the section's change in length when they sit after it.
    const truthAt = serializePageToMarkdown({ ...page, compiled_truth: '', timeline: '' }, tags).length - 1;
    const after = truthAt + truthBuf.subarray(0, rep.end).toString('utf8').length;
    const shift = newTruth.length - truth.length;
    assertHiddenUnitsInPlace(content, hiddenAnchors(beforeSegments).map(unit => unit.at >= after ? { ...unit, at: unit.at + shift } : unit), hiddenSources);
  }
  return { content, before, after: join(afterSegments, 'view') };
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
 * A remote (or hidden-row-keeping) edit of a segmented page that cites a page its stored writer cannot read is refused
 * before any match, diff or write: citation state is not carried across segment cuts, so a hidden citation block cannot
 * be cut out of the edit view (the same rule refuses the page's partial reads, body_hidden_citation). The answer never
 * depends on the edit, so an old_text naming hidden text and one naming nothing are refused alike.
 */
export async function assertSegmentedEditSeesHidden(engine: BrainEngine, authority: WriteRequest['authority'], sourceId: string, slug: string,
  page: { id: number; generation?: number }): Promise<void> {
  const hidden = await withCallerAccess(await storedWriterCallerAccess(engine, authority), async () => {
    const [{ segmentedReadDocument }, { segmentedDocHidden }] = await Promise.all([import('../page-window/segmented.ts'), import('../ops/timeline-quote.ts')]);
    const body = await openSegmentedBody(engine, { pageId: page.id, ...(page.generation !== undefined ? { generation: page.generation } : {}) });
    return segmentedDocHidden({ engine }, sourceId, await segmentedReadDocument(engine, body));
  });
  if (hidden) throw editError('edit_protected_span', `edit_page cannot change ${slug} through this connection: the page cites a page this connection cannot read. Nothing was written.`,
    'Ask the owner to share the cited page, or ask a writer who can read it to make the edit.');
}

/**
 * The segmented branch of edit_page's preparation (spec 6.3): locate the edits by streaming the segments, then splice
 * the touched range through the generation flip (persistence/page-append.ts prepareSegmentedSpliceMutation). Null
 * declines to the whole-body path (locateSegmentedEdits, or a splice that does not apply).
 */
export async function prepareSegmentedEditMutation(engine: BrainEngine, row: WriteRequest, stored: PageSnapshot): Promise<PreparedMutation | null> {
  assertEditRevision(stored.revision, row.intent?.expected_revision);
  const target = parseEditTarget(row.intent);
  const [{ prepareSegmentedSpliceMutation }, { snapshotLedger }] = await Promise.all([import('./page-append.ts'), import('./page-prepare.ts')]);
  const head = serializePageToMarkdown({ ...withoutBody(stored.page), compiled_truth: '', timeline: '' } as Page, stored.tags).slice(0, -1);
  const readsHeld = await storedWriterReadsHeld(engine, row.authority);
  return prepareSegmentedSpliceMutation(engine, row, stored, { replacements: async page => {
    if (row.authority.remote || row.intent?.keep_hidden_rows === true) await assertSegmentedEditSeesHidden(engine, row.authority, row.source_id, row.slug, page);
    const ledger = snapshotLedger(stored);
    const omitRows = readsHeld ? undefined
      : (await projectedLayout(engine, await openSegmentedBody(engine, { pageId: page.id, generation: page.generation, ledger, hideHeld: true }))).overlay?.held;
    const located = target.kind === 'edits'
      ? await locateSegmentedEdits(engine, { sourceId: row.source_id, slug: row.slug, page, edits: target.edits, within: target.within, remote: row.authority.remote, head, ledger, omitRows })
      : await locateSegmentedSectionEdit(engine, { sourceId: row.source_id, slug: row.slug, page, section: target.section, remote: row.authority.remote, head, ledger, omitRows });
    return located && { replacements: located.replacements, outcome: located.diff };
  } });
}

/**
 * edit_page's whole-body preparation over the locked snapshot (#5616: the revision was checked above). Moved out of
 * persistence/page-prepare.ts (module-size ratchet; same code, exported here).
 */
export async function editLockedPage(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot | null) {
  if (!snapshot || snapshot.page.deleted_at) throw pageRefusal('page_not_found', 'Page not found.', row,
    `Page ${row.slug} does not exist in source ${row.source_id} or is deleted, so the edit changed nothing. If it is soft-deleted, restore it with restore_page; otherwise write it whole with put_page.`,
    pageFix(row.source_id, row.slug));
  // GST-2891: an enforced member's edit (keep_hidden_rows) read the page as a remote caller does, so its diff shows that view.
  const remoteView = row.authority.remote || row.intent?.keep_hidden_rows === true;
  const omitRows = row.intent?.keep_hidden_rows !== true && await storedWriterReadsHeld(engine, row.authority) ? undefined
    : (await loadFenceChunkOverlay(engine, { sourceId: row.source_id, slug: row.slug, ...fenceBody(snapshot.page) }, { hideHeld: true }))?.held;
  const target = parseEditTarget(row.intent);
  // The caller's edit view hides the citation blocks its read hides, so the diff and receipt never hold them and no
  // match or section edit reaches them; their stored bytes publish untouched. Preparation runs outside the request's
  // access record (page-append.ts), so the decision is made under the stored writer's own caller access.
  const hiddenSources = remoteView
    ? await withCallerAccess(await storedWriterCallerAccess(engine, row.authority), () => hiddenEditSources(engine, row.source_id, snapshot.page))
    : undefined;
  return target.kind === 'edits'
    ? applyPageEdits(snapshot.page, snapshot.tags, remoteView, target.edits, target.within, omitRows, undefined, hiddenSources)
    : applyPageSectionEdit(snapshot.page, snapshot.tags, remoteView, target.section, omitRows, undefined, hiddenSources);
}

/**
 * A remote whole-page put_page replaces every byte, so it cannot carry the citation blocks its writer's read dropped
 * (get_page hides them); writing a partial view back would delete them. It is refused while the page holds a block
 * the stored writer cannot read, whatever the content holds, so a guessed copy confirms nothing. edit_page keeps them.
 */
export async function assertWholeReplaceSeesHidden(engine: BrainEngine, row: WriteRequest, page: { compiled_truth?: string | null; timeline?: string | null }) {
  if (!row.authority.remote) return;
  const hidden = await withCallerAccess(await storedWriterCallerAccess(engine, row.authority), () => hiddenEditSources(engine, row.source_id, page));
  if (hidden.size === 0) return;
  throw wholeReplaceHiddenError(row);
}

/** The refusal of a whole-page replace over citations its writer cannot read (put_page's string path and a streamed upload's commit). */
export function wholeReplaceHiddenError(row: Pick<WriteRequest, 'slug'>): OperationError {
  return new OperationError('invalid_params', `put_page: ${row.slug} cites pages this caller cannot read, and a whole-page replace would delete those citations. Nothing was written.`,
    'Change the page with edit_page, which keeps the citations you cannot read in place.');
}
