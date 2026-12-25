/**
 * Whole-page resumable segment progress and incremental checkpointing for
 * `extract-conversation-facts` (#12034).
 *
 * Mirrors `conversation-incremental.ts`'s deletion and window-anchoring invariants
 * for pages processed by `processPage` (inline-body, managed persistence, and
 * raw-sidecar pages):
 *   - Brand-new and windowed whole-page runs anchor facts in `facts.source_window`
 *     with `occurrence_id = WHOLE_PAGE_OCCURRENCE_ID (0)` (disjoint from manifest
 *     occurrence IDs >= 1 on segmented pages).
 *   - Full re-extractions over pre-existing standing prior facts (`staged: true`)
 *     stage uncommitted per-segment facts exclusively in `page_segment_derivations`
 *     at negative `occurrence_id = -(ordinal + 1)`, keeping them invisible to live
 *     reads, cross-page capture dedup, and `idx_facts_ontology_stint_dedup` until
 *     the final atomic replacement transaction commits (or clears on rollback).
 *   - Resumable progress metadata lives in `page_segment_derivations` at
 *     `(page_id, pipeline='conversation_facts', occurrence_id=0)` with
 *     `state='partial'`, `receipt=null` (never trips doctor's truncated-input or
 *     unpriced-model checks), `segment_sha256 = sha256(versionToken)`, and
 *     strictly text-free JSON `output` (ordinals, window SHAs, fact counts,
 *     flags, and ISO timestamps; never user prose, claims, or speaker names).
 *   - On normal completion, blocked outcome, non-extractable outcome, or rollback,
 *     all `occurrence_id <= 0` rows are cleared atomically inside the same DB
 *     transaction while preserving any manifest occurrence rows (>= 1).
 */
import { createHash } from 'node:crypto';
import { ALL_FACT_KINDS, type BrainEngine, type FactAttribution, type NewFact } from '../engine.ts';
import type { Page } from '../types.ts';
import { deriveDateContext } from '../conversation-parser/parse.ts';
import {
  CONVERSATION_EXTRACTOR_VERSION,
  CONVERSATION_FACTS_SOURCE_PREFIX,
  NON_EXTRACTABLE_AUDIT_SOURCE,
  TERMINAL_AUDIT_SOURCE,
} from './audit-sources.ts';
import {
  DerivationWriteRefused,
  parseSourceWindow,
  segmentDerivationContextHash,
  sourceWindowFor,
  sourceWindowKey,
  type SegmentDerivationInput,
  type SourceWindow,
} from '../page-body/derivations.ts';
import { AGENT_NOISE_SCRUBBER_RULES_VERSION } from '../transcripts/agent-noise-scrubber.ts';
import type { ConversationSegment } from './conversation-types.ts';
import { renderSegmentForExtraction } from './conversation-windows.ts';
import { listRunPage } from './conversation-run-status.ts';
import type { DeclinedWindow } from './conversation-window-extract.ts';
import { UNFINISHED_SECTIONS_SQL, type UnfinishedSectionsRow } from '../engine-sql/doctor-derived.ts';
import { resolveFactsExtractionModel } from './extract.ts';
import { contextsOfEarlierModels } from './model-change.ts';
import { loadPricingOverrides } from '../budget/budget-tracker.ts';
import type { FactVisibility } from './visibility.ts';

/** Sentinel occurrence_id for whole-page progress; manifest occurrences start at 1. */
export const WHOLE_PAGE_OCCURRENCE_ID = 0;
export const WHOLE_PAGE_PROGRESS_KIND = 'conversation_facts' as const;
export const WHOLE_PAGE_PROGRESS_VERSION = CONVERSATION_EXTRACTOR_VERSION;

const HEX_64_RE = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const WINDOW_KEY_RE = /^(?:0|[1-9]\d*):\d+:[0-9a-f]{64}$/;
const DECLINED_REASONS = new Set(['refusal', 'content_filter']);
const OUTCOME_SOURCES = new Set([TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE]);
const NOTABILITIES = new Set(['low', 'medium', 'high']);
const ATTRIBUTIONS = new Set<FactAttribution>(['user', 'assistant', 'other']);
const OUTPUT_KEYS = new Set(['v', 'segment_count', 'completed', 'gate_blocked', 'had_prior_facts', 'staged', 'newest_end']);
const WINDOW_KEYS = new Set(['ordinal', 'sha', 'facts', 'read', 'noise_skipped', 'noise_scrubbed', 'declined']);
const DECLINED_KEYS = new Set(['start', 'end', 'reason']);
const PROGRESS_UPSERT_KEYS = new Set(['action', 'segment_sha256_hex', 'context_hash_hex', 'output', 'staged_segments', 'clear_existing_staged']);
const PROGRESS_CLEAR_KEYS = new Set(['action', 'prior_gate_blocked']);
const SEGMENTS_KEYS = new Set(['windows', 'moves', 'replace', 'live', 'relink_carry_all', 'prior_gate_blocked', 'dedup_same_page']);
const SOURCE_WINDOW_KEYS = new Set(['occurrence_id', 'window_ordinal', 'window_text_sha']);
const MOVE_ENTRY_KEYS = new Set(['from', 'to']);
const STAGED_SEGMENT_KEYS = new Set(['ordinal', 'sha', 'rows']);
const STAGED_OUTPUT_KEYS = new Set(['v', 'ordinal', 'sha', 'rows']);
const STAGED_FACT_KEYS = new Set([
  'visibility', 'fact', 'kind', 'entity_slug', 'context', 'valid_from', 'valid_until',
  'source', 'source_session', 'confidence', 'notability',
  'claim_metric', 'claim_value', 'claim_unit', 'claim_period',
  'event_type', 'attributed_to', 'dimension', 'value',
]);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

export function stagedOccurrenceIdForOrdinal(ordinal: number): number {
  return -(ordinal + 1);
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256Bytes(text));
}

/** One page whose extraction stopped mid-page: a budget or abort cap (#12034), or a failed section (#11579). */
export interface BudgetCutPage {
  source_id?: string;
  slug: string;
  segments_completed: number;
  segments_total: number;
  segments_this_run: number;
  progress_saved: boolean;
  /** The section (1-based) whose model call failed; absent on a budget or abort cut. */
  failed_section?: number;
}

/** One completed whole-page segment recorded in `page_segment_derivations.output`. Strictly text-free. */
export interface WholePageCompletedWindow {
  ordinal: number;
  sha: string;
  facts: number;
  read: boolean;
  noise_skipped?: boolean;
  noise_scrubbed?: boolean;
  declined?: DeclinedWindow[];
}

/** Strictly text-free whole-page progress stored in `page_segment_derivations.output` at occurrence_id = 0. */
export interface WholePageProgressOutput {
  v: 1;
  segment_count: number;
  completed: WholePageCompletedWindow[];
  gate_blocked?: boolean;
  had_prior_facts?: boolean;
  staged?: boolean;
  newest_end: string | null;
}

/** One JSON-serialized staged replacement fact stored at `occurrence_id = -(ordinal + 1)` until atomic completion. */
export interface StagedFactRow {
  visibility?: FactVisibility;
  fact: string;
  kind: string;
  entity_slug: string | null;
  context: string | null;
  valid_from: string | null;
  valid_until: string | null;
  source: string;
  source_session: string | null;
  confidence: number;
  notability: 'low' | 'medium' | 'high';
  claim_metric: string | null;
  claim_value: number | null;
  claim_unit: string | null;
  claim_period: string | null;
  event_type: string | null;
  attributed_to: FactAttribution | null;
  dimension?: string;
  value?: string | null;
}

/** Staged replacement facts for a single completed segment ordinal. */
export interface StagedSegmentEntry {
  ordinal: number;
  sha: string;
  rows: StagedFactRow[];
}

interface StagedSegmentOutput extends StagedSegmentEntry {
  v: 1;
}

/** Whole-page progress mutation carried inside a managed batch entry. */
export interface ManagedWholePageProgress {
  action: 'upsert' | 'clear';
  segment_sha256_hex?: string;
  context_hash_hex?: string;
  output?: WholePageProgressOutput;
  staged_segments?: StagedSegmentEntry[];
  clear_existing_staged?: boolean;
  prior_gate_blocked?: boolean;
}

/** Precomputed version, context, and window anchors for one whole-page extraction pass. */
export interface WholePageProgressContext {
  pageId: number;
  versionToken: string;
  segmentSha256: Uint8Array;
  segmentSha256Hex: string;
  contextHash: Uint8Array;
  contextHashHex: string;
  windows: SourceWindow[];
}

export function sha256Bytes(text: string): Uint8Array {
  const digest = createHash('sha256').update(text).digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

export function hexToBytes(hex: string): Uint8Array {
  const buf = Buffer.from(hex, 'hex');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Serialize an extracted fact row for off-table staging in `page_segment_derivations`. */
export function serializeStagedFactRow(row: NewFact): StagedFactRow {
  return {
    ...(row.visibility ? { visibility: row.visibility } : {}),
    fact: row.fact,
    kind: row.kind ?? 'fact',
    entity_slug: row.entity_slug ?? null,
    context: row.context ?? null,
    valid_from: row.valid_from ? new Date(row.valid_from).toISOString() : null,
    valid_until: row.valid_until ? new Date(row.valid_until).toISOString() : null,
    source: row.source,
    source_session: row.source_session ?? null,
    confidence: row.confidence ?? 1.0,
    notability: (row.notability ?? 'medium') as 'low' | 'medium' | 'high',
    claim_metric: row.claim_metric ?? null,
    claim_value: row.claim_value ?? null,
    claim_unit: row.claim_unit ?? null,
    claim_period: row.claim_period ?? null,
    event_type: row.event_type ?? null,
    attributed_to: row.attributed_to ?? null,
    ...(row.dimension ? { dimension: row.dimension, value: row.value ?? null } : {}),
  };
}

/** Re-hydrate a staged fact row back into a live `NewFact` for atomic publication. */
export function hydrateStagedFactRow(
  row: StagedFactRow,
  slug: string,
  rowNum: number,
  visibilityOverride?: FactVisibility,
): NewFact & { row_num: number; source_markdown_slug: string } {
  const visibility: FactVisibility =
    row.visibility === 'private' || visibilityOverride === 'private'
      ? 'private'
      : (row.visibility ?? visibilityOverride ?? 'private');
  return {
    fact: row.fact,
    kind: row.kind as NewFact['kind'],
    entity_slug: row.entity_slug,
    context: row.context ?? undefined,
    valid_from: row.valid_from ? new Date(row.valid_from) : null,
    valid_until: row.valid_until ? new Date(row.valid_until) : null,
    source: row.source,
    source_session: row.source_session ?? undefined,
    confidence: row.confidence,
    notability: row.notability,
    visibility,
    claim_metric: row.claim_metric,
    claim_value: row.claim_value,
    claim_unit: row.claim_unit,
    claim_period: row.claim_period,
    event_type: row.event_type,
    attributed_to: row.attributed_to,
    ...(row.dimension ? { dimension: row.dimension, value: row.value ?? null } : {}),
    row_num: rowNum,
    source_markdown_slug: slug,
  };
}

/** Strict validator for one staged replacement fact row. */
export function isValidStagedFactRow(value: unknown): value is StagedFactRow {
  if (!isPlainObject(value) || !hasOnlyKeys(value, STAGED_FACT_KEYS)) return false;
  if (typeof value.fact !== 'string' || !value.fact.trim()) return false;
  if (typeof value.source !== 'string' || !value.source.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX) || OUTCOME_SOURCES.has(value.source)) return false;
  if (typeof value.kind !== 'string' || !ALL_FACT_KINDS.includes(value.kind as never)) return false;
  if (value.visibility !== undefined && value.visibility !== 'private' && value.visibility !== 'world') return false;
  if (value.source_session != null && (typeof value.source_session !== 'string' || !value.source_session.startsWith(CONVERSATION_FACTS_SOURCE_PREFIX))) return false;
  if (value.valid_from !== null && !isIsoTimestamp(value.valid_from)) return false;
  if (value.valid_until !== null && !isIsoTimestamp(value.valid_until)) return false;
  if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)) return false;
  if (typeof value.notability !== 'string' || !NOTABILITIES.has(value.notability)) return false;
  if (!isNullableString(value.entity_slug) || !isNullableString(value.context)
    || !isNullableString(value.claim_metric) || !isNullableString(value.claim_unit)
    || !isNullableString(value.claim_period) || !isNullableString(value.event_type)
    || (value.attributed_to !== null && (typeof value.attributed_to !== 'string' || !ATTRIBUTIONS.has(value.attributed_to as FactAttribution)))
    || !isNullableString(value.dimension)
    || !isNullableString(value.value)) return false;
  if (value.claim_value !== null && (typeof value.claim_value !== 'number' || !Number.isFinite(value.claim_value))) return false;
  return true;
}

export function isValidStagedSegmentOutput(value: unknown): value is StagedSegmentOutput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, STAGED_OUTPUT_KEYS)) return false;
  if (value.v !== 1) return false;
  if (typeof value.ordinal !== 'number' || !Number.isSafeInteger(value.ordinal) || value.ordinal < 0) return false;
  if (typeof value.sha !== 'string' || !HEX_64_RE.test(value.sha)) return false;
  if (!Array.isArray(value.rows) || value.rows.some((r) => !isValidStagedFactRow(r))) return false;
  return true;
}

/** Strict deterministic validator for WholePageProgressOutput (shared by DB read and managed entry validation). */
export function isValidWholePageProgressOutput(value: unknown): value is WholePageProgressOutput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, OUTPUT_KEYS)) return false;
  if (value.v !== 1) return false;
  const segCount = value.segment_count;
  if (typeof segCount !== 'number' || !Number.isSafeInteger(segCount) || segCount < 1) return false;
  if (value.newest_end !== null && !isIsoTimestamp(value.newest_end)) return false;
  if (value.gate_blocked !== undefined && typeof value.gate_blocked !== 'boolean') return false;
  if (value.had_prior_facts !== undefined && typeof value.had_prior_facts !== 'boolean') return false;
  if (value.staged !== undefined && typeof value.staged !== 'boolean') return false;
  if (!Array.isArray(value.completed) || value.completed.length >= segCount) return false;
  if (value.completed.length > 0 && value.newest_end === null) return false;
  const seen = new Set<number>();
  for (const item of value.completed) {
    if (!isPlainObject(item) || !hasOnlyKeys(item, WINDOW_KEYS)) return false;
    const ord = item.ordinal;
    if (typeof ord !== 'number' || !Number.isSafeInteger(ord) || ord < 0 || ord >= segCount || seen.has(ord)) return false;
    seen.add(ord);
    if (typeof item.sha !== 'string' || !HEX_64_RE.test(item.sha)) return false;
    if (typeof item.facts !== 'number' || !Number.isSafeInteger(item.facts) || item.facts < 0) return false;
    if (typeof item.read !== 'boolean') return false;
    if (item.noise_skipped !== undefined && typeof item.noise_skipped !== 'boolean') return false;
    if (item.noise_scrubbed !== undefined && typeof item.noise_scrubbed !== 'boolean') return false;
    if (item.declined !== undefined) {
      if (!Array.isArray(item.declined)) return false;
      for (const d of item.declined) {
        if (!isPlainObject(d) || !hasOnlyKeys(d, DECLINED_KEYS)
          || !isIsoTimestamp(d.start) || !isIsoTimestamp(d.end)
          || typeof d.reason !== 'string' || !DECLINED_REASONS.has(d.reason)) {
          return false;
        }
      }
    }
  }
  return true;
}

function validateStagedSegmentsList(staged: unknown, output: WholePageProgressOutput): string | null {
  if (!Array.isArray(staged)) return 'it carries malformed staged segment facts';
  if (staged.length > 0 && output.staged !== true) return 'it carries staged segment facts on an unstaged progress entry';
  const byOrdinal = new Map(output.completed.map((c) => [c.ordinal, c]));
  const seen = new Set<number>();
  for (const seg of staged) {
    if (!isPlainObject(seg) || !hasOnlyKeys(seg, STAGED_SEGMENT_KEYS)) return 'it carries unexpected fields on a staged segment';
    if (typeof seg.ordinal !== 'number' || !Number.isSafeInteger(seg.ordinal) || seen.has(seg.ordinal)) return 'it carries duplicate or invalid staged segment ordinals';
    seen.add(seg.ordinal);
    const completed = byOrdinal.get(seg.ordinal);
    if (!completed || seg.sha !== completed.sha) return 'it carries a staged segment outside its progress summary';
    if (!Array.isArray(seg.rows) || seg.rows.length !== completed.facts) return 'its staged segment row count does not match its progress summary';
    if (seg.rows.some((r) => !isValidStagedFactRow(r))) return 'a staged segment carries a row outside conversation fact provenance';
  }
  return null;
}

/** Deterministic validator for `ConversationPageEntry.progress` inside managed `entryProblem`. */
export function validateManagedWholePageProgress(
  value: unknown,
  complete: boolean,
  versionToken?: string,
  opts: { rowCount?: number; hasSegments?: boolean } = {},
): string | null {
  if (!isPlainObject(value)) return 'it carries malformed whole-page progress metadata';
  if (value.action !== 'upsert' && value.action !== 'clear') return 'it names an unknown whole-page progress action';
  if (value.action === 'clear') {
    if (!hasOnlyKeys(value, PROGRESS_CLEAR_KEYS)) return 'it carries unexpected whole-page progress fields';
    if (value.prior_gate_blocked !== undefined && typeof value.prior_gate_blocked !== 'boolean') return 'it carries malformed prior gate flag';
    return null;
  }
  if (!hasOnlyKeys(value, PROGRESS_UPSERT_KEYS)) return 'it carries unexpected whole-page progress fields';
  if (complete) return 'it carries a partial progress upsert on a completed page';
  if (typeof value.segment_sha256_hex !== 'string' || !HEX_64_RE.test(value.segment_sha256_hex)
    || typeof value.context_hash_hex !== 'string' || !HEX_64_RE.test(value.context_hash_hex)) {
    return 'it carries invalid whole-page progress hashes';
  }
  if (versionToken !== undefined && value.segment_sha256_hex !== bytesToHex(sha256Bytes(versionToken))) {
    return 'it carries whole-page progress for another page version';
  }
  if (!isValidWholePageProgressOutput(value.output)) return 'it carries malformed whole-page progress output';
  if (value.clear_existing_staged !== undefined && typeof value.clear_existing_staged !== 'boolean') {
    return 'it carries malformed staged clear flag';
  }
  if (value.output.staged === true && ((opts.rowCount ?? 0) > 0 || opts.hasSegments === true)) {
    return 'a staged partial progress entry may not publish live fact rows';
  }
  if (value.staged_segments !== undefined) {
    const stagedErr = validateStagedSegmentsList(value.staged_segments, value.output);
    if (stagedErr) return stagedErr;
  }
  return null;
}

/** Deterministic validator for `ConversationPageEntry.segments` inside managed `entryProblem`. */
export function validateManagedSegmentsPublication(
  value: unknown,
  rowCount: number,
  opts: { allowLive?: boolean; outcomeRowIndexes?: ReadonlySet<number> } = {},
): string | null {
  if (!isPlainObject(value) || !hasOnlyKeys(value, SEGMENTS_KEYS)) return 'it carries malformed segment window metadata';
  if (!Array.isArray(value.windows) || value.windows.length !== rowCount) return 'its segment window anchors do not match its rows';
  for (let i = 0; i < value.windows.length; i++) {
    const w = value.windows[i];
    if (w === null) continue;
    if (opts.outcomeRowIndexes?.has(i)) return 'it carries a source_window anchor on an outcome row';
    if (!isPlainObject(w) || !hasOnlyKeys(w, SOURCE_WINDOW_KEYS)) return 'it carries unexpected fields on a fact source_window anchor';
    try {
      const parsed = parseSourceWindow(w);
      if (parsed === null || parsed.occurrence_id < 0 || parsed.window_ordinal < 0) return 'it carries a malformed fact source_window anchor';
    } catch {
      return 'it carries a malformed fact source_window anchor';
    }
  }
  if (!Array.isArray(value.replace) || value.replace.some((k) => typeof k !== 'string' || !WINDOW_KEY_RE.test(k))) {
    return 'it carries malformed segment replacement keys';
  }
  if (value.live !== null) {
    if (opts.allowLive === false) return 'it carries live segment collection on an ineligible page';
    if (!Array.isArray(value.live) || value.live.length === 0 || value.live.some((k) => typeof k !== 'string' || !WINDOW_KEY_RE.test(k))) {
      return 'it carries malformed or empty segment live keys';
    }
  }
  if (value.relink_carry_all !== undefined && typeof value.relink_carry_all !== 'boolean') {
    return 'it carries malformed segment relink carry flag';
  }
  if (value.prior_gate_blocked !== undefined && typeof value.prior_gate_blocked !== 'boolean') {
    return 'it carries malformed segment prior gate flag';
  }
  if (value.dedup_same_page !== undefined && typeof value.dedup_same_page !== 'boolean') {
    return 'it carries malformed segment dedup flag';
  }
  if (!Array.isArray(value.moves)) return 'it carries malformed segment move entries';
  for (const m of value.moves) {
    if (!isPlainObject(m) || !hasOnlyKeys(m, MOVE_ENTRY_KEYS) || typeof m.from !== 'string' || !WINDOW_KEY_RE.test(m.from)) {
      return 'it carries a malformed segment move entry';
    }
    if (!isPlainObject(m.to) || !hasOnlyKeys(m.to, SOURCE_WINDOW_KEYS)) return 'it carries unexpected fields on a segment move destination';
    try {
      const parsed = parseSourceWindow(m.to);
      if (parsed === null || parsed.occurrence_id < 0 || parsed.window_ordinal < 0) return 'it carries a malformed segment move destination';
    } catch {
      return 'it carries a malformed segment move destination';
    }
  }
  return null;
}

/** Build the version/context/window descriptors for one whole-page extraction pass. */
export async function buildWholePageProgressContext(
  engine: BrainEngine,
  page: Page,
  versionToken: string,
  segments: readonly ConversationSegment[],
  opts: {
    sinceIso?: string;
    visibility: FactVisibility;
    scrubberMode: string;
    gapMinutes?: number;
    pattern: string;
    fallbackDate?: string;
  },
): Promise<WholePageProgressContext> {
  const dates = deriveDateContext({ page, ...(opts.fallbackDate ? { fallbackDate: opts.fallbackDate } : {}) });
  const model = (await resolveFactsExtractionModel(engine)).model;
  const segmentSha256 = sha256Bytes(versionToken);
  const contextOf = (extractionModel: string) => segmentDerivationContextHash(WHOLE_PAGE_PROGRESS_KIND, {
    entryState: { mode: 'whole_page' },
    page: {
      since_iso: opts.sinceIso ?? null,
      visibility: opts.visibility,
      scrubber_mode: opts.scrubberMode,
      scrubber_version: AGENT_NOISE_SCRUBBER_RULES_VERSION,
      model: extractionModel,
      gap_minutes: opts.gapMinutes ?? null,
      date: dates.fallbackDate,
      timezone: dates.timezone ?? null,
      pattern: opts.pattern,
      segment_count: segments.length,
    },
  });
  // A half-read page keeps the context it was started under, so a new facts model reads only the rest (model-change.ts).
  const started = (await engine.readSegmentDerivations(page.id, { kind: WHOLE_PAGE_PROGRESS_KIND, occurrenceIds: [WHOLE_PAGE_OCCURRENCE_ID] }))
    .filter(row => sameBytes(row.segmentSha256, segmentSha256));
  const earlier = started.length ? contextsOfEarlierModels(model, started, await loadPricingOverrides(engine), m => [contextOf(m)]) : null;
  const contextHash = started.find(row => earlier?.has(bytesToHex(row.contextHash)))?.contextHash ?? contextOf(model);
  const title = page.title || page.slug;
  const windows = segments.map((seg, ordinal) =>
    sourceWindowFor(WHOLE_PAGE_OCCURRENCE_ID, ordinal, renderSegmentForExtraction(title, seg)),
  );
  return {
    pageId: page.id,
    versionToken,
    segmentSha256,
    segmentSha256Hex: bytesToHex(segmentSha256),
    contextHash,
    contextHashHex: bytesToHex(contextHash),
    windows,
  };
}

/**
 * Load matching whole-page progress for `ctx`, or null if absent, stale, or mismatched.
 * When `output.staged === true`, also verifies every completed segment with `facts > 0`
 * has its matching off-table staged derivation row at `occurrence_id = -(ordinal + 1)`
 * (fail-closed if a fact purge or cleanup removed a staged segment).
 */
export async function readWholePageProgress(
  engine: BrainEngine,
  ctx: WholePageProgressContext,
): Promise<WholePageProgressOutput | null> {
  const rows = await engine.readSegmentDerivations(ctx.pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
  const row = rows.find((r) => r.occurrenceId === WHOLE_PAGE_OCCURRENCE_ID);
  if (!row) return null;
  if (
    row.version !== WHOLE_PAGE_PROGRESS_VERSION ||
    row.state !== 'partial' ||
    !sameBytes(row.segmentSha256, ctx.segmentSha256) ||
    !sameBytes(row.contextHash, ctx.contextHash) ||
    !isValidWholePageProgressOutput(row.output)
  ) {
    return null;
  }
  const output = row.output;
  if (output.segment_count !== ctx.windows.length) return null;
  const byOcc = new Map(rows.map((r) => [r.occurrenceId, r]));
  for (const item of output.completed) {
    if (ctx.windows[item.ordinal]?.window_text_sha !== item.sha) return null;
    if (output.staged === true && item.facts > 0) {
      const staged = byOcc.get(stagedOccurrenceIdForOrdinal(item.ordinal));
      if (
        !staged ||
        staged.version !== WHOLE_PAGE_PROGRESS_VERSION ||
        staged.state !== 'partial' ||
        !sameBytes(staged.segmentSha256, ctx.segmentSha256) ||
        !sameBytes(staged.contextHash, ctx.contextHash) ||
        !isValidStagedSegmentOutput(staged.output) ||
        staged.output.ordinal !== item.ordinal ||
        staged.output.sha !== item.sha ||
        staged.output.rows.length !== item.facts
      ) {
        return null;
      }
    }
  }
  return output;
}

/** Load all persisted off-table staged facts for `ordinals` in canonical ordinal order. */
export async function readWholePageStagedRows(
  engine: BrainEngine,
  ctx: WholePageProgressContext,
  completedByOrdinal: ReadonlyMap<number, WholePageCompletedWindow>,
  persistedOrdinals: ReadonlySet<number>,
): Promise<StagedFactRow[]> {
  if (persistedOrdinals.size === 0) return [];
  const occIds = [...persistedOrdinals].map(stagedOccurrenceIdForOrdinal);
  const rows = await engine.readSegmentDerivations(ctx.pageId, {
    kind: WHOLE_PAGE_PROGRESS_KIND,
    occurrenceIds: occIds,
  });
  const byOcc = new Map(rows.map((r) => [r.occurrenceId, r]));
  const ordered = [...persistedOrdinals].sort((a, b) => a - b);
  const out: StagedFactRow[] = [];
  for (const ord of ordered) {
    const item = completedByOrdinal.get(ord);
    if (!item || item.facts === 0) continue;
    const staged = byOcc.get(stagedOccurrenceIdForOrdinal(ord));
    if (
      !staged ||
      staged.version !== WHOLE_PAGE_PROGRESS_VERSION ||
      staged.state !== 'partial' ||
      !sameBytes(staged.segmentSha256, ctx.segmentSha256) ||
      !sameBytes(staged.contextHash, ctx.contextHash) ||
      !isValidStagedSegmentOutput(staged.output) ||
      staged.output.ordinal !== ord ||
      staged.output.sha !== item.sha ||
      staged.output.rows.length !== item.facts
    ) {
      throw new Error(`missing or mismatched staged segment ${ord} for page ${ctx.pageId}`);
    }
    out.push(...staged.output.rows);
  }
  return out;
}

/** Build the `page_segment_derivations` row for whole-page progress (`receipt: null`). */
export function wholePageProgressDerivationInput(
  pageId: number,
  segmentSha256: Uint8Array,
  contextHash: Uint8Array,
  output: WholePageProgressOutput,
): SegmentDerivationInput {
  return {
    pageId,
    kind: WHOLE_PAGE_PROGRESS_KIND,
    occurrenceId: WHOLE_PAGE_OCCURRENCE_ID,
    version: WHOLE_PAGE_PROGRESS_VERSION,
    segmentSha256,
    contextHash,
    state: 'partial',
    output,
    receipt: null,
  };
}

/** Build the `page_segment_derivations` row for one staged replacement segment (`occurrence_id = -(ordinal + 1)`). */
export function wholePageStagedDerivationInput(
  pageId: number,
  segmentSha256: Uint8Array,
  contextHash: Uint8Array,
  entry: StagedSegmentEntry,
): SegmentDerivationInput {
  return {
    pageId,
    kind: WHOLE_PAGE_PROGRESS_KIND,
    occurrenceId: stagedOccurrenceIdForOrdinal(entry.ordinal),
    version: WHOLE_PAGE_PROGRESS_VERSION,
    segmentSha256,
    contextHash,
    state: 'partial',
    output: { v: 1, ordinal: entry.ordinal, sha: entry.sha, rows: entry.rows } satisfies StagedSegmentOutput,
    receipt: null,
  };
}

/**
 * Clear whole-page progress (`occurrence_id = 0`) and any staged replacement segment rows
 * (`occurrence_id < 0`) for `pageId`, preserving all manifest occurrence rows (`occurrence_id >= 1`).
 */
export async function clearWholePageProgress(db: BrainEngine, pageId: number): Promise<void> {
  if (typeof db.readSegmentDerivations !== 'function') return;
  const existing = await db.readSegmentDerivations(pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
  if (!existing.some((r) => r.occurrenceId <= WHOLE_PAGE_OCCURRENCE_ID)) return;
  const keep = existing.map((r) => r.occurrenceId).filter((id) => id > WHOLE_PAGE_OCCURRENCE_ID);
  await db.retireSegmentDerivations(pageId, keep, { kind: WHOLE_PAGE_PROGRESS_KIND });
}

/** Assemble a canonical sorted `WholePageProgressOutput`. */
export function mergeWholePageProgressOutput(
  segmentCount: number,
  completedByOrdinal: ReadonlyMap<number, WholePageCompletedWindow>,
  gateBlocked: boolean,
  newestEnd: string | null,
  hadPriorFacts?: boolean,
  staged?: boolean,
): WholePageProgressOutput {
  const completed = [...completedByOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
  return {
    v: 1,
    segment_count: segmentCount,
    completed,
    ...(gateBlocked ? { gate_blocked: true } : {}),
    ...(hadPriorFacts !== undefined ? { had_prior_facts: hadPriorFacts } : {}),
    ...(staged ? { staged: true } : {}),
    newest_end: newestEnd,
  };
}

/**
 * Count active prior conversation facts on `page` for the >24 MiB segmented
 * window guard, excluding anchored rows belonging to a matching in-flight
 * whole-page progress row so a large managed segmented page cut mid-page by
 * `--max-cost-usd` can resume cleanly without hitting `skipped_too_large`.
 */
export async function countPriorFactsForWholePageSnapshot(
  engine: BrainEngine,
  page: Page,
  expectedVersionToken: string,
  countAll: () => Promise<number>,
  countOutside: (inFlightKeys: readonly string[]) => Promise<number>,
): Promise<number> {
  const total = await countAll();
  if (total === 0) return 0;
  const rows = await engine.readSegmentDerivations(page.id, {
    kind: WHOLE_PAGE_PROGRESS_KIND,
    occurrenceIds: [WHOLE_PAGE_OCCURRENCE_ID],
  });
  const row = rows.find((r) => r.occurrenceId === WHOLE_PAGE_OCCURRENCE_ID);
  if (
    !row ||
    row.version !== WHOLE_PAGE_PROGRESS_VERSION ||
    row.state !== 'partial' ||
    !sameBytes(row.segmentSha256, sha256Bytes(expectedVersionToken)) ||
    !isValidWholePageProgressOutput(row.output) ||
    row.output.staged === true
  ) {
    return total;
  }
  const inFlightKeys = row.output.completed.map((c) => `${WHOLE_PAGE_OCCURRENCE_ID}:${c.ordinal}:${c.sha}`);
  if (inFlightKeys.length === 0) return total;
  return countOutside(inFlightKeys);
}

/** Record or update one budget-cut page entry (bounded at 50 entries, matching failed_pages). */
export function recordBudgetCutPage(
  result: { budget_cut_pages?: BudgetCutPage[] },
  entry: BudgetCutPage,
): void {
  const list = (result.budget_cut_pages ??= []);
  const keySource = entry.source_id ?? '';
  const existing = list.find((p) => (p.source_id ?? '') === keySource && p.slug === entry.slug);
  if (existing) {
    Object.assign(existing, entry);
    return;
  }
  listRunPage(list, entry);
}

/** Merge optional partial-progress counters from a per-source result into an aggregate. */
export function mergeBudgetCutResultCounts(
  target: { pages_partial?: number; budget_cut_pages?: BudgetCutPage[] },
  source: { pages_partial?: number; budget_cut_pages?: BudgetCutPage[] },
  sourceId?: string,
): void {
  if (source.pages_partial) target.pages_partial = (target.pages_partial ?? 0) + source.pages_partial;
  for (const cut of source.budget_cut_pages ?? []) {
    recordBudgetCutPage(target, { ...cut, ...(sourceId && !cut.source_id ? { source_id: sourceId } : {}) });
  }
}

/** Format human-readable CLI summary lines for pages that stopped mid-page. */
export function formatBudgetCutSummaryLines(
  aggregate: { pages_partial?: number; budget_cut_pages?: BudgetCutPage[] },
): string[] {
  const lines: string[] = [];
  if (aggregate.pages_partial) {
    lines.push(
      `  Saved partial segment progress for ${aggregate.pages_partial} page(s); re-run to resume without re-extracting saved segments.`,
    );
  }
  const cuts = aggregate.budget_cut_pages ?? [];
  const multiSource = new Set(cuts.map((c) => c.source_id).filter(Boolean)).size > 1;
  for (const cut of cuts) {
    const label = multiSource && cut.source_id ? `${cut.source_id}:${cut.slug}` : cut.slug;
    if (cut.failed_section !== undefined) {
      const lost = !cut.progress_saved && cut.segments_this_run > 0;
      lines.push(`  Unfinished: ${label}: section ${cut.failed_section} failed; ` + (lost
        ? `the ${cut.segments_this_run} section(s) finished in this run were not saved`
        : `${cut.segments_completed} of ${cut.segments_total} section(s) saved, ${cut.segments_total - cut.segments_completed} left`));
      continue;
    }
    const status = cut.progress_saved
      ? `+${cut.segments_this_run} saved; re-run to resume`
      : cut.segments_this_run === 0
        ? '0 completed this run; raise --max-cost-usd to make progress'
        : `+${cut.segments_this_run} not saved`;
    lines.push(`  Budget cut: ${label} (${cut.segments_completed}/${cut.segments_total} segments completed; ${status})`);
  }
  return lines;
}

/** Unfinished pages with saved sections, newest first, with totals over all of them; `pages` limits it to `source:slug` names. */
export function unfinishedSections(engine: Pick<BrainEngine, 'executeRaw'>, limit: number, pages: string[] | null = null) {
  return engine.executeRaw<UnfinishedSectionsRow>(UNFINISHED_SECTIONS_SQL, [pages, limit]);
}

/** True when any run saved progress for this version of the page, whatever its settings or --since. */
export async function hasWholePageProgress(engine: BrainEngine, pageId: number, versionToken: string): Promise<boolean> {
  const rows = await engine.readSegmentDerivations(pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
  return rows.some((r) => r.occurrenceId === WHOLE_PAGE_OCCURRENCE_ID && sameBytes(r.segmentSha256, sha256Bytes(versionToken)));
}

/** Return the uncompleted segments of a page for --dry-run estimation without mutating any state. */
export async function filterDryRunRemainingSegments(
  engine: BrainEngine,
  ctx: WholePageProgressContext,
  segments: readonly ConversationSegment[],
  force: boolean,
): Promise<readonly ConversationSegment[]> {
  if (force) return segments;
  const prior = await readWholePageProgress(engine, ctx);
  if (!prior || prior.completed.length === 0) return segments;
  const done = new Set(prior.completed.map((c) => c.ordinal));
  return segments.filter((_, ordinal) => !done.has(ordinal));
}

/**
 * Upsert whole-page progress/staged derivation rows, treating an active derivation
 * purge sweep refusal (`DerivationWriteRefused`) as a clean skip after clearing any
 * partial `occurrence_id <= 0` rows so sibling pages in a batch never roll back.
 */
function derivationRowMatchesInput(stored: { segmentSha256: Uint8Array; contextHash: Uint8Array; output: unknown }, input: SegmentDerivationInput): boolean {
  if (!sameBytes(stored.segmentSha256, input.segmentSha256) || !sameBytes(stored.contextHash, input.contextHash)) return false;
  if (input.occurrenceId === WHOLE_PAGE_OCCURRENCE_ID) {
    const a = stored.output as WholePageProgressOutput | null;
    const b = input.output as WholePageProgressOutput | null;
    return !!a && !!b
      && Array.isArray(a.completed) && Array.isArray(b.completed)
      && a.completed.length === b.completed.length
      && a.newest_end === b.newest_end
      && Boolean(a.gate_blocked) === Boolean(b.gate_blocked)
      && Boolean(a.staged) === Boolean(b.staged);
  }
  const a = stored.output as StagedSegmentOutput | null;
  const b = input.output as StagedSegmentOutput | null;
  return !!a && !!b
    && a.ordinal === b.ordinal && a.sha === b.sha
    && Array.isArray(a.rows) && Array.isArray(b.rows) && a.rows.length === b.rows.length;
}

export async function upsertWholePageDerivationsSafe(
  tx: BrainEngine,
  pageId: number,
  inputs: readonly SegmentDerivationInput[],
): Promise<boolean> {
  try {
    await tx.upsertSegmentDerivations([...inputs]);
    const stored = await tx.readSegmentDerivations(pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
    const byOcc = new Map(stored.map((r) => [r.occurrenceId, r]));
    if (inputs.some((input) => {
      const row = byOcc.get(input.occurrenceId);
      return !row || !derivationRowMatchesInput(row, input);
    })) {
      await clearWholePageProgress(tx, pageId);
      return false;
    }
    return true;
  } catch (err) {
    if (err instanceof DerivationWriteRefused) {
      await clearWholePageProgress(tx, pageId);
      return false;
    }
    throw err;
  }
}

/** Re-export sourceWindowKey for whole-page orchestration callers. */
export { sourceWindowKey };
