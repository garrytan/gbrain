/**
 * Whole-page resumable segment progress and incremental checkpointing for
 * `extract-conversation-facts` (#12034).
 *
 * Mirrors `conversation-incremental.ts`'s deletion and window-anchoring invariants
 * for pages processed by `processPage` (inline-body, managed persistence, and
 * raw-sidecar pages):
 *   - Whole-page windows are anchored in `facts.source_window` with
 *     `occurrence_id = WHOLE_PAGE_OCCURRENCE_ID (0)` (disjoint from manifest
 *     occurrence IDs >= 1 on segmented pages).
 *   - Resumable progress lives in `page_segment_derivations` at
 *     `(page_id, pipeline='conversation_facts', occurrence_id=0)` with
 *     `state='partial'`, `receipt=null` (never trips doctor's truncated-input
 *     or unpriced-model checks), `segment_sha256 = sha256(versionToken)`, and
 *     strictly text-free JSON `output` (ordinals, window SHAs, fact counts,
 *     flags, and ISO timestamps; never user prose, claims, or speaker names).
 *   - On normal completion (or non-extractable outcome), the `occurrence_id = 0`
 *     row is cleared atomically inside the same DB transaction as the outcome
 *     row, preserving any manifest occurrence rows (>= 1).
 *   - Deletion invariant (#7013): partial checkpoints pass `live: null` so prior
 *     facts are never retired mid-page. Only a fully completed, non-declined,
 *     non-all-noise, non-gate-blocked `full` run with > 0 total extracted facts
 *     collects stale facts outside the current version's window keys.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { deriveDateContext } from '../conversation-parser/parse.ts';
import { CONVERSATION_EXTRACTOR_VERSION } from './audit-sources.ts';
import {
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
import { resolveFactsExtractionModel } from './extract.ts';
import type { FactVisibility } from './visibility.ts';

/** Sentinel occurrence_id for whole-page progress; manifest occurrences start at 1. */
export const WHOLE_PAGE_OCCURRENCE_ID = 0;
/** Sentinel occurrence_id for in-flight whole-page replacement facts staged over standing prior facts (#7013, #12034). */
export const WHOLE_PAGE_STAGING_OCCURRENCE_ID = -1;
export const WHOLE_PAGE_PROGRESS_KIND = 'conversation_facts' as const;
export const WHOLE_PAGE_PROGRESS_VERSION = CONVERSATION_EXTRACTOR_VERSION;

const HEX_64_RE = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const STAGING_KEY_RE = /^-1:\d+:[0-9a-f]{64}$/;
const DECLINED_REASONS = new Set(['refusal', 'content_filter']);
const OUTPUT_KEYS = new Set(['v', 'segment_count', 'completed', 'gate_blocked', 'had_prior_facts', 'newest_end']);
const WINDOW_KEYS = new Set(['ordinal', 'sha', 'facts', 'read', 'noise_skipped', 'noise_scrubbed', 'declined']);
const DECLINED_KEYS = new Set(['start', 'end', 'reason']);
const PROGRESS_UPSERT_KEYS = new Set(['action', 'segment_sha256_hex', 'context_hash_hex', 'output']);
const PROGRESS_CLEAR_KEYS = new Set(['action']);
const SEGMENTS_KEYS = new Set(['windows', 'moves', 'replace', 'live', 'relink_carry_all', 'prior_gate_blocked', 'dedup_same_page', 'preserve_standing', 'rollback', 'rollback_on_gate_block', 'promote_after_live']);
const SOURCE_WINDOW_KEYS = new Set(['occurrence_id', 'window_ordinal', 'window_text_sha']);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function wholePageStagingWindow(window: SourceWindow): SourceWindow {
  return { ...window, occurrence_id: WHOLE_PAGE_STAGING_OCCURRENCE_ID };
}

export function wholePageStagingKey(window: SourceWindow): string {
  return sourceWindowKey(wholePageStagingWindow(window));
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256Bytes(text));
}

/** One page whose extraction stopped mid-page due to a budget or abort cap (#12034). */
export interface BudgetCutPage {
  source_id?: string;
  slug: string;
  segments_completed: number;
  segments_total: number;
  segments_this_run: number;
  progress_saved: boolean;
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
  newest_end: string | null;
}

/** Whole-page progress mutation carried inside a managed batch entry. */
export interface ManagedWholePageProgress {
  action: 'upsert' | 'clear';
  segment_sha256_hex?: string;
  context_hash_hex?: string;
  output?: WholePageProgressOutput;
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

/** Strict deterministic validator for WholePageProgressOutput (shared by DB read and managed entry validation). */
export function isValidWholePageProgressOutput(value: unknown): value is WholePageProgressOutput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, OUTPUT_KEYS)) return false;
  if (value.v !== 1) return false;
  const segCount = value.segment_count;
  if (typeof segCount !== 'number' || !Number.isSafeInteger(segCount) || segCount < 1) return false;
  if (value.newest_end !== null && !isIsoTimestamp(value.newest_end)) return false;
  if (value.gate_blocked !== undefined && typeof value.gate_blocked !== 'boolean') return false;
  if (value.had_prior_facts !== undefined && typeof value.had_prior_facts !== 'boolean') return false;
  if (!Array.isArray(value.completed) || value.completed.length > segCount) return false;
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

/** Deterministic validator for `ConversationPageEntry.progress` inside managed `entryProblem`. */
export function validateManagedWholePageProgress(value: unknown, complete: boolean, versionToken?: string): string | null {
  if (!isPlainObject(value)) return 'it carries malformed whole-page progress metadata';
  if (value.action !== 'upsert' && value.action !== 'clear') return 'it names an unknown whole-page progress action';
  if (value.action === 'clear') return hasOnlyKeys(value, PROGRESS_CLEAR_KEYS) ? null : 'it carries unexpected whole-page progress fields';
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
      parseSourceWindow(w);
    } catch {
      return 'it carries a malformed fact source_window anchor';
    }
  }
  if (!Array.isArray(value.replace) || value.replace.some((k) => typeof k !== 'string')) {
    return 'it carries malformed segment replacement keys';
  }
  if (value.live !== null) {
    if (opts.allowLive === false) return 'it carries live segment collection on an ineligible page';
    if (!Array.isArray(value.live) || value.live.length === 0 || value.live.some((k) => typeof k !== 'string')) {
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
  if (value.preserve_standing !== undefined && typeof value.preserve_standing !== 'boolean') {
    return 'it carries malformed segment preserve standing flag';
  }
  if (value.promote_after_live !== undefined && typeof value.promote_after_live !== 'boolean') {
    return 'it carries malformed segment promote flag';
  }
  if (value.rollback !== undefined && (!Array.isArray(value.rollback) || value.rollback.some((k) => typeof k !== 'string' || !STAGING_KEY_RE.test(k)))) {
    return 'it carries malformed segment rollback keys';
  }
  if (value.rollback_on_gate_block !== undefined && (!Array.isArray(value.rollback_on_gate_block) || value.rollback_on_gate_block.some((k) => typeof k !== 'string' || !STAGING_KEY_RE.test(k)))) {
    return 'it carries malformed segment gate rollback keys';
  }
  if (!Array.isArray(value.moves)) return 'it carries malformed segment move entries';
  for (const m of value.moves) {
    if (!isPlainObject(m) || typeof m.from !== 'string') return 'it carries a malformed segment move entry';
    if (!isPlainObject(m.to) || !hasOnlyKeys(m.to, SOURCE_WINDOW_KEYS)) return 'it carries unexpected fields on a segment move destination';
    try {
      if (parseSourceWindow(m.to) === null) return 'it carries a malformed segment move destination';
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
  const contextHash = segmentDerivationContextHash(WHOLE_PAGE_PROGRESS_KIND, {
    entryState: { mode: 'whole_page' },
    page: {
      since_iso: opts.sinceIso ?? null,
      visibility: opts.visibility,
      scrubber_mode: opts.scrubberMode,
      scrubber_version: AGENT_NOISE_SCRUBBER_RULES_VERSION,
      model,
      gap_minutes: opts.gapMinutes ?? null,
      date: dates.fallbackDate,
      timezone: dates.timezone ?? null,
      pattern: opts.pattern,
      segment_count: segments.length,
    },
  });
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

/** Load matching whole-page progress for `ctx`, or null if absent, stale, or mismatched. */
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
  for (const item of output.completed) {
    if (ctx.windows[item.ordinal]?.window_text_sha !== item.sha) return null;
  }
  return output;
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

/**
 * Clear ONLY the whole-page progress row (`occurrence_id = 0`) for `pageId`,
 * preserving any manifest occurrence rows (`occurrence_id >= 1`) on segmented pages.
 */
export async function clearWholePageProgress(db: BrainEngine, pageId: number): Promise<void> {
  const existing = await db.readSegmentDerivations(pageId, { kind: WHOLE_PAGE_PROGRESS_KIND });
  if (!existing.some((r) => r.occurrenceId === WHOLE_PAGE_OCCURRENCE_ID)) return;
  const keep = existing.map((r) => r.occurrenceId).filter((id) => id !== WHOLE_PAGE_OCCURRENCE_ID);
  await db.retireSegmentDerivations(pageId, keep, { kind: WHOLE_PAGE_PROGRESS_KIND });
}

/** Assemble a canonical sorted `WholePageProgressOutput`. */
export function mergeWholePageProgressOutput(
  segmentCount: number,
  completedByOrdinal: ReadonlyMap<number, WholePageCompletedWindow>,
  gateBlocked: boolean,
  newestEnd: string | null,
  hadPriorFacts?: boolean,
): WholePageProgressOutput {
  const completed = [...completedByOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
  return {
    v: 1,
    segment_count: segmentCount,
    completed,
    ...(gateBlocked ? { gate_blocked: true } : {}),
    ...(hadPriorFacts !== undefined ? { had_prior_facts: hadPriorFacts } : {}),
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
    !isValidWholePageProgressOutput(row.output)
  ) {
    return total;
  }
  const occId = row.output.had_prior_facts === true ? WHOLE_PAGE_STAGING_OCCURRENCE_ID : WHOLE_PAGE_OCCURRENCE_ID;
  const inFlightKeys = row.output.completed.map((c) => `${occId}:${c.ordinal}:${c.sha}`);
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

/** Format human-readable CLI summary lines for pages cut mid-page by a budget cap. */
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
    const status = cut.progress_saved
      ? `+${cut.segments_this_run} saved; re-run to resume`
      : cut.segments_this_run === 0
        ? '0 completed this run; raise --max-cost-usd to make progress'
        : `+${cut.segments_this_run} not saved`;
    lines.push(`  Budget cut: ${label} (${cut.segments_completed}/${cut.segments_total} segments completed; ${status})`);
  }
  return lines;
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

/** Re-export sourceWindowKey for whole-page orchestration callers. */
export { sourceWindowKey };
