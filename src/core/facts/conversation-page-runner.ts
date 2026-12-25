/**
 * Whole-page segment extraction loop with incremental per-segment checkpointing
 * and mid-page flush on a budget cap or abort (#12034) or a failed model call (#11579).
 *
 * Kept separate from `conversation-page-progress.ts` (leaf types/validators) so
 * the module graph remains strictly acyclic:
 *   conversation-page-progress.ts -> conversation-publication.ts -> conversation-page-runner.ts -> extract-conversation-facts.ts
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { BudgetExhausted } from '../budget/budget-tracker.ts';
import {
  emptySaveTimeResolutionCounts,
  mergeSaveTimeResolutionCounts,
  type SaveTimeResolutionCounts,
} from '../entities/resolve-on-save.ts';
import { fenceLockRow, LockStolenError, type DbLockHandle } from '../db-lock.ts';
import { writeDerivedFacts } from '../persistence/derived-facts.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import {
  checkStagedWriteGate,
  enqueueManagedPage,
  filterPurgedStagedSegments,
  narrowStagedPrivateFacts,
  holdConversationPage,
  notePurgedSkips,
  publishConversationFacts,
  type ConversationFactRow,
  type ConversationScope,
  type ConversationSegmentsPublication,
  type ManagedConversationPublisher,
  type ManagedPageStart,
  type ManagedRunCounters,
} from './conversation-publication.ts';
import { recordFailedPage } from './conversation-run-status.ts';
import type { ConversationSegment } from './conversation-types.ts';
import {
  extractConversationWindowOrHalves,
  type ConversationWindowRun,
  type DeclinedWindow,
} from './conversation-window-extract.ts';
import type { ExtractInput } from './extract.ts';
import type { FactVisibility } from './visibility.ts';
import {
  clearWholePageProgress,
  hydrateStagedFactRow,
  mergeWholePageProgressOutput,
  readWholePageStagedRows,
  recordBudgetCutPage,
  serializeStagedFactRow,
  sourceWindowKey,
  upsertWholePageDerivationsSafe,
  wholePageProgressDerivationInput,
  wholePageStagedDerivationInput,
  type BudgetCutPage,
  type ManagedWholePageProgress,
  type StagedSegmentEntry,
  type WholePageCompletedWindow,
  type WholePageProgressContext,
  type WholePageProgressOutput,
} from './conversation-page-progress.ts';

/** Unmanaged periodic checkpoint interval, matching CONVERSATION_FACTS_CHECKPOINT_WINDOWS. */
export const WHOLE_PAGE_CHECKPOINT_WINDOWS = 8;

export interface WholePageRunState extends ConversationWindowRun {
  managed: ManagedConversationPublisher | null;
  dryRun: boolean;
  force: boolean;
  sleepMs: number;
  segmentLimit: number;
  /** Aborts when the page lock is lost: another run may hold the page, so nothing more is saved. */
  lease?: AbortSignal;
  /** The run's page lock, confirmed again inside every unmanaged write. */
  lock?: Pick<DbLockHandle, 'id' | 'acquisitionToken'>;
  disableSidecarRead?: boolean;
  cpMap: Map<string, string>;
  result: ManagedRunCounters & {
    failed_pages: Array<{ slug: string; error: string }>;
    segments_processed: number;
    facts_extracted: number;
    fallback_slugify_count: number;
    unbacked_keys?: number;
    resolution_errors: number;
    windows_noise_skipped?: number;
    windows_would_noise_skip?: number;
    shadow_stripped_bytes?: number;
    slot_tagging_failed?: number;
    pages_partial?: number;
    budget_cut_pages?: BudgetCutPage[];
  };
}

export interface WholePageLoopOutcome {
  abortedChanged: boolean;
  segmentsThisRun: number;
  completedByOrdinal: Map<number, WholePageCompletedWindow>;
  windowedMode: boolean;
  startedFresh: boolean;
  hasFlushedInRun: boolean;
  hadPriorFacts: boolean;
  staging: boolean;
  persistedStagedOrdinals: Set<number>;
  pendingStagedSegments: StagedSegmentEntry[];
  gateBlocked: boolean;
  pendingRows: ConversationFactRow[];
  pendingWindows: Array<SourceWindow | null>;
  pendingReplace: string[];
  rowNum: number;
  newestEnd: string | null;
  declinedThisRun: DeclinedWindow[];
  totalDeclinedCount: number;
  anyRead: boolean;
  noiseSkippedWindows: number;
  noiseScrubbedWindows: number;
  totalExtractedFacts: number;
  pageResolution: SaveTimeResolutionCounts;
}

export interface AssembledWholePagePublication {
  rows: ConversationFactRow[];
  segments: ConversationSegmentsPublication | undefined;
  partialProgressOut: WholePageProgressOutput | null;
  managedProgress: ManagedWholePageProgress | undefined;
  priorGateBlocked: boolean;
  stagedSegmentsToUpsert: StagedSegmentEntry[];
  clearExistingStaged: boolean;
  stagedPurged: number;
}

function pickLaterIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const av = a ? Date.parse(a) : NaN;
  const bv = b ? Date.parse(b) : NaN;
  if (Number.isFinite(av) && Number.isFinite(bv)) return av >= bv ? a! : b!;
  if (Number.isFinite(av)) return a!;
  if (Number.isFinite(bv)) return b!;
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPartialWholePageSegments(opts: {
  relinkCarryAll: boolean;
  gateBlocked: boolean;
  pendingWindows: Array<SourceWindow | null>;
  pendingReplace: string[];
}): ConversationSegmentsPublication {
  const { relinkCarryAll, gateBlocked, pendingWindows, pendingReplace } = opts;
  return {
    windows: pendingWindows,
    moves: [],
    replace: relinkCarryAll ? pendingReplace : [],
    live: null,
    ...(relinkCarryAll ? { relink_carry_all: true } : { dedup_same_page: true }),
    ...(gateBlocked ? { prior_gate_blocked: true } : {}),
  };
}

/** Persist a partial unmanaged staged checkpoint exclusively into `page_segment_derivations` (zero live `facts` writes). */
async function flushStagedPartialUnmanaged(opts: {
  db: BrainEngine;
  sourceId: string;
  page: Page;
  progressCtx: WholePageProgressContext;
  segmentsLen: number;
  completedByOrdinal: Map<number, WholePageCompletedWindow>;
  gateBlocked: boolean;
  newestEnd: string | null;
  hadPriorFacts: boolean;
  pendingStagedSegments: readonly StagedSegmentEntry[];
  clearExistingStaged: boolean;
}): Promise<{ nextGateBlocked: boolean; persisted: boolean; keptOrdinals: number[]; purged: number }> {
  const {
    db, sourceId, page, progressCtx, segmentsLen, completedByOrdinal,
    gateBlocked, newestEnd, hadPriorFacts, pendingStagedSegments, clearExistingStaged,
  } = opts;
  const filtered = await filterPurgedStagedSegments(db, sourceId, page.slug, pendingStagedSegments);
  if (filtered.purged > 0) {
    for (const [ord, count] of filtered.countByOrdinal) {
      const item = completedByOrdinal.get(ord);
      if (item) completedByOrdinal.set(ord, { ...item, facts: count });
    }
  }
  const survivingHydrated = filtered.segments.flatMap((s) => s.rows.map((r, i) => hydrateStagedFactRow(r, page.slug, i)));
  const gate = await checkStagedWriteGate(db, sourceId, page.slug, survivingHydrated);
  const nextGateBlocked = gateBlocked || gate.blocked;
  if (nextGateBlocked) {
    await narrowStagedPrivateFacts(
      db,
      sourceId,
      page.slug,
      page.id,
      gate.keptPrivateFacts,
      !gateBlocked && !clearExistingStaged
        ? { segmentSha256Hex: progressCtx.segmentSha256Hex, contextHashHex: progressCtx.contextHashHex }
        : undefined,
    );
    await clearWholePageProgress(db, page.id);
    const output = mergeWholePageProgressOutput(segmentsLen, completedByOrdinal, true, newestEnd, hadPriorFacts, false);
    const persisted = await upsertWholePageDerivationsSafe(db, page.id, [
      wholePageProgressDerivationInput(page.id, progressCtx.segmentSha256, progressCtx.contextHash, output),
    ]);
    return { nextGateBlocked: true, persisted, keptOrdinals: [], purged: filtered.purged };
  }
  if (clearExistingStaged) await clearWholePageProgress(db, page.id);
  const output = mergeWholePageProgressOutput(segmentsLen, completedByOrdinal, false, newestEnd, hadPriorFacts, true);
  const persisted = await upsertWholePageDerivationsSafe(db, page.id, [
    wholePageProgressDerivationInput(page.id, progressCtx.segmentSha256, progressCtx.contextHash, output),
    ...filtered.segments.map((s) =>
      wholePageStagedDerivationInput(page.id, progressCtx.segmentSha256, progressCtx.contextHash, s),
    ),
  ]);
  return { nextGateBlocked: false, persisted, keptOrdinals: persisted ? filtered.segments.map((s) => s.ordinal) : [], purged: filtered.purged };
}

async function enqueueManagedPartialOnCut(opts: {
  state: WholePageRunState;
  snapshot: { page: Page; versionToken: string };
  managedStart: ManagedPageStart;
  progressCtx: WholePageProgressContext;
  segmentsLen: number;
  completedByOrdinal: Map<number, WholePageCompletedWindow>;
  gateBlocked: boolean;
  newestEnd: string | null;
  hadPriorFacts: boolean;
  staging: boolean;
  relinkCarryAll: boolean;
  clearExistingStaged: boolean;
  pendingRows: ConversationFactRow[];
  pendingWindows: Array<SourceWindow | null>;
  pendingReplace: string[];
  pendingStagedSegments: readonly StagedSegmentEntry[];
}): Promise<void> {
  const {
    state, snapshot, managedStart, progressCtx, segmentsLen, completedByOrdinal,
    gateBlocked, newestEnd, hadPriorFacts, staging, relinkCarryAll, clearExistingStaged,
    pendingRows, pendingWindows, pendingReplace, pendingStagedSegments,
  } = opts;
  if (staging) {
    const filtered = await filterPurgedStagedSegments(state.engine, state.sourceId, snapshot.page.slug, pendingStagedSegments, state.factVisibility);
    if (filtered.purged > 0) {
      for (const [ord, count] of filtered.countByOrdinal) {
        const item = completedByOrdinal.get(ord);
        if (item) completedByOrdinal.set(ord, { ...item, facts: count });
      }
      notePurgedSkips(state.result, snapshot.page.slug, filtered.purged);
    }
    const output = mergeWholePageProgressOutput(segmentsLen, completedByOrdinal, gateBlocked, newestEnd, hadPriorFacts, true);
    await enqueueManagedPage(state, snapshot, managedStart, [], null, 'partial', {
      progress: {
        action: 'upsert',
        segment_sha256_hex: progressCtx.segmentSha256Hex,
        context_hash_hex: progressCtx.contextHashHex,
        output,
        ...(filtered.segments.length ? { staged_segments: filtered.segments } : {}),
        ...(clearExistingStaged ? { clear_existing_staged: true } : {}),
      },
    });
    return;
  }
  const output = mergeWholePageProgressOutput(segmentsLen, completedByOrdinal, gateBlocked, newestEnd, hadPriorFacts);
  await enqueueManagedPage(state, snapshot, managedStart, [...pendingRows], null, relinkCarryAll ? 'partial' : 'window', {
    segments: buildPartialWholePageSegments({ relinkCarryAll, gateBlocked, pendingWindows, pendingReplace }),
    progress: {
      action: 'upsert',
      segment_sha256_hex: progressCtx.segmentSha256Hex,
      context_hash_hex: progressCtx.contextHashHex,
      output,
      ...(clearExistingStaged ? { clear_existing_staged: true } : {}),
    },
  });
}

/**
 * writeDerivedFacts with the page held for the whole write and this run's page lock confirmed inside it: a page edit or
 * access rule can't land between the checks and the rows, and a run that lost its lock can't overwrite its successor's work.
 */
export function writeHeldPage<T>(state: Pick<WholePageRunState, 'engine' | 'sourceId' | 'lock'>, page: Pick<Page, 'id' | 'slug'>, fn: (db: BrainEngine) => Promise<T>): Promise<T> {
  return writeDerivedFacts(state.engine, state.sourceId, page.slug, async (db) => {
    await holdConversationPage(db, state.sourceId, page);
    if (state.lock && !(await fenceLockRow(db, state.lock.id, state.lock.acquisitionToken)).length) throw new LockStolenError(state.lock.id);
    return fn(db);
  });
}

export async function runWholePageSegmentLoop(opts: {
  state: WholePageRunState;
  snapshot: { page: Page; versionToken: string };
  segments: readonly ConversationSegment[];
  progressCtx: WholePageProgressContext;
  prior: WholePageProgressOutput | null;
  managedStart: ManagedPageStart | null;
  relinkCarryAll: boolean;
  hadPriorFacts: boolean;
  entityHints: ExtractInput['entityHints'];
  checkCurrent: (db: BrainEngine) => Promise<boolean>;
  /** Told which segment (1-based) failed before its error is thrown. */
  onSegmentFailure?: (seg: ConversationSegment, ordinal: number) => void;
}): Promise<WholePageLoopOutcome> {
  const { state, snapshot, segments, progressCtx, prior, managedStart, relinkCarryAll, hadPriorFacts, entityHints, checkCurrent } = opts;
  const { page } = snapshot;
  const staging = hadPriorFacts && relinkCarryAll;

  const completedByOrdinal = new Map<number, WholePageCompletedWindow>();
  const persistedStagedOrdinals = new Set<number>();
  let anyRead = false;
  let noiseSkippedWindows = 0;
  let noiseScrubbedWindows = 0;
  let priorDeclinedCount = 0;
  let totalExtractedFacts = 0;
  for (const item of prior?.completed ?? []) {
    completedByOrdinal.set(item.ordinal, item);
    if (staging && prior?.staged === true && item.facts > 0) persistedStagedOrdinals.add(item.ordinal);
    if (item.read) anyRead = true;
    if (item.noise_skipped) noiseSkippedWindows++;
    if (item.noise_scrubbed) noiseScrubbedWindows++;
    if (item.declined?.length) priorDeclinedCount += item.declined.length;
    totalExtractedFacts += item.facts;
  }

  let gateBlocked = prior?.gate_blocked === true;
  let newestEnd: string | null = prior?.newest_end ?? null;
  let rowNum = 0;
  let segmentsThisRun = 0;
  let pendingSegmentsCount = 0;
  let persistedSegmentsThisRun = 0;
  let persistedTotalCompleted = prior?.completed.length ?? 0;
  let hasFlushedInRun = false;
  const pendingRows: ConversationFactRow[] = [];
  const pendingWindows: Array<SourceWindow | null> = [];
  const pendingReplace: string[] = [];
  const pendingStagedSegments: StagedSegmentEntry[] = [];
  const pageResolution = emptySaveTimeResolutionCounts();
  const declinedThisRun: DeclinedWindow[] = [];
  let periodicFlushDisabled = false;
  let failedSection: number | null = null;

  const flushPartialUnmanaged = async (): Promise<{ saved: boolean; changed: boolean; stagedWiped?: boolean }> => {
    const flushedCount = pendingSegmentsCount;
    if (flushedCount === 0) return { saved: false, changed: false };
    const txResult = await writeHeldPage(state, page, async (db) => {
      if (!(await checkCurrent(db))) return { saved: false as const, changed: true as const };
      if (staging) {
        const res = await flushStagedPartialUnmanaged({
          db, sourceId: state.sourceId, page, progressCtx, segmentsLen: segments.length,
          completedByOrdinal, gateBlocked, newestEnd, hadPriorFacts,
          pendingStagedSegments, clearExistingStaged: !prior && !hasFlushedInRun,
        });
        return { saved: res.persisted, changed: false as const, published: null, nextGateBlocked: res.nextGateBlocked, keptOrdinals: res.keptOrdinals, purged: res.purged };
      }
      const published = pendingRows.length > 0
        ? await publishConversationFacts(db, state.sourceId, page.slug, pendingRows, {
            scope: relinkCarryAll ? 'partial' : 'window',
            segments: buildPartialWholePageSegments({ relinkCarryAll, gateBlocked, pendingWindows, pendingReplace }),
          })
        : null;
      const nextGateBlocked = gateBlocked || published?.gate_blocked === true;
      if (!prior && !hasFlushedInRun) await clearWholePageProgress(db, page.id);
      const output = mergeWholePageProgressOutput(segments.length, completedByOrdinal, nextGateBlocked, newestEnd, hadPriorFacts);
      const persisted = await upsertWholePageDerivationsSafe(db, page.id, [
        wholePageProgressDerivationInput(page.id, progressCtx.segmentSha256, progressCtx.contextHash, output),
      ]);
      return { saved: persisted, changed: false as const, published, nextGateBlocked, keptOrdinals: [] as number[], purged: 0 };
    });
    if (txResult.changed) { persistedSegmentsThisRun = 0; persistedTotalCompleted = 0; return { saved: false, changed: true }; }
    gateBlocked = txResult.nextGateBlocked;
    if (txResult.purged) notePurgedSkips(state.result, page.slug, txResult.purged);
    if (txResult.published) {
      state.result.facts_inserted += txResult.published.facts_inserted;
      state.result.orphan_facts_cleaned += txResult.published.deleted;
      if (txResult.published.duplicates_skipped) {
        process.stderr.write(
          `[extract-conversation-facts] ${page.slug}: skipped ${txResult.published.duplicates_skipped} fact(s) an active fact of the source already states (#7043)\n`,
        );
      }
      notePurgedSkips(state.result, page.slug, txResult.published.purged_skipped, txResult.published.withdrawn_skipped);
    }
    if (!txResult.saved) {
      periodicFlushDisabled = true;
      persistedSegmentsThisRun = 0;
      persistedTotalCompleted = 0;
      if (staging) {
        const hadPersistedStaged = persistedStagedOrdinals.size > 0;
        persistedStagedOrdinals.clear();
        return { saved: false, changed: false, stagedWiped: hadPersistedStaged };
      }
      hasFlushedInRun = true;
      pendingRows.length = 0;
      pendingWindows.length = 0;
      pendingReplace.length = 0;
      pendingSegmentsCount = 0;
      return { saved: false, changed: false };
    }
    if (staging) {
      if (gateBlocked) persistedStagedOrdinals.clear();
      else for (const ord of txResult.keptOrdinals) persistedStagedOrdinals.add(ord);
    }
    persistedSegmentsThisRun += flushedCount;
    persistedTotalCompleted = completedByOrdinal.size;
    hasFlushedInRun = true;
    pendingRows.length = 0;
    pendingWindows.length = 0;
    pendingReplace.length = 0;
    pendingStagedSegments.length = 0;
    pendingSegmentsCount = 0;
    return { saved: true, changed: false };
  };

  try {
    for (let ordinal = 0; ordinal < segments.length; ordinal++) {
      if (completedByOrdinal.has(ordinal)) continue;
      if (state.segmentLimit > 0 && segmentsThisRun >= state.segmentLimit) break;
      if (state.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });

      const seg = segments[ordinal]!;
      const window = await extractConversationWindowOrHalves(state, page, seg, rowNum, entityHints).catch((error: unknown) => {
        failedSection = ordinal + 1;
        opts.onSegmentFailure?.(seg, failedSection);
        throw error;
      });
      const win = progressCtx.windows[ordinal]!;
      const winKey = sourceWindowKey(win);
      const survivingCount = window.rows.length;

      declinedThisRun.push(...window.declined);
      anyRead ||= window.read;
      if (window.noiseSkipped) {
        noiseSkippedWindows++;
        state.result.windows_noise_skipped = (state.result.windows_noise_skipped ?? 0) + 1;
      } else {
        if (window.noiseScrubbed) noiseScrubbedWindows++;
        state.result.segments_processed++;
      }
      segmentsThisRun++;
      pendingSegmentsCount++;
      state.result.facts_extracted += window.extracted;
      totalExtractedFacts += survivingCount;
      for (const row of window.rows) {
        pendingRows.push(row);
        pendingWindows.push(win);
      }
      if (survivingCount > 0) {
        if (staging) {
          pendingStagedSegments.push({ ordinal, sha: win.window_text_sha, rows: window.rows.map(serializeStagedFactRow) });
        } else if (window.declined.length === 0 && !window.noiseSkipped) {
          pendingReplace.push(winKey);
        }
      }
      rowNum += window.extracted;
      mergeSaveTimeResolutionCounts(pageResolution, window.resolution);
      state.result.fallback_slugify_count += window.resolution.fallback_slugify_count;
      if (window.resolution.unbacked_key_count) {
        state.result.unbacked_keys = (state.result.unbacked_keys ?? 0) + window.resolution.unbacked_key_count;
      }
      state.result.resolution_errors += window.resolution.resolution_errors;
      newestEnd = pickLaterIso(newestEnd, seg.endIso) ?? seg.endIso;

      completedByOrdinal.set(ordinal, {
        ordinal,
        sha: win.window_text_sha,
        facts: survivingCount,
        read: window.read,
        ...(window.noiseSkipped ? { noise_skipped: true } : {}),
        ...(window.noiseScrubbed ? { noise_scrubbed: true } : {}),
        ...(window.declined.length ? { declined: window.declined } : {}),
      });

      if (!state.managed && !periodicFlushDisabled && state.segmentLimit === 0 && pendingSegmentsCount >= WHOLE_PAGE_CHECKPOINT_WINDOWS && completedByOrdinal.size < segments.length) {
        const flushed = await flushPartialUnmanaged();
        if (flushed.changed || flushed.stagedWiped) {
          const reason = flushed.changed
            ? 'the page changed during extraction; left unfinished for replay'
            : 'staged checkpoint cleared by active derivation purge sweep; left unfinished for replay';
          process.stderr.write(`[extract-conversation-facts] ${page.slug}: ${reason}\n`);
          state.result.pages_failed++;
          recordFailedPage(state.result, page.slug, reason);
          return {
            abortedChanged: true, segmentsThisRun, completedByOrdinal,
            windowedMode: prior !== null || hasFlushedInRun, startedFresh: prior === null, hasFlushedInRun,
            hadPriorFacts, staging, persistedStagedOrdinals, pendingStagedSegments, gateBlocked,
            pendingRows, pendingWindows, pendingReplace, rowNum, newestEnd, declinedThisRun,
            totalDeclinedCount: priorDeclinedCount + declinedThisRun.length,
            anyRead, noiseSkippedWindows, noiseScrubbedWindows, totalExtractedFacts, pageResolution,
          };
        }
      }

      if (!window.noiseSkipped && state.sleepMs > 0) await sleep(state.sleepMs);
    }
  } catch (err) {
    const isBudget = err instanceof BudgetExhausted;
    const isCallerAbort = state.signal?.aborted === true;
    const failed = !isBudget && !isCallerAbort && failedSection !== null ? { failed_section: failedSection } : null;
    if (!isBudget && !isCallerAbort && (!failed || state.lease?.aborted)) throw err;

    let enqueuedManaged = false;
    let managedCutEntry: BudgetCutPage | null = null;
    if (managedStart) {
      managedCutEntry = {
        slug: page.slug,
        segments_completed: completedByOrdinal.size,
        segments_total: segments.length,
        segments_this_run: segmentsThisRun,
        progress_saved: false,
        ...failed,
      };
      // Register BEFORE enqueueManagedPage so an immediate batchCaps flush inside enqueueEntry -> bookPage flips progress_saved=true.
      if (isBudget || failed || segmentsThisRun > 0) recordBudgetCutPage(state.result, managedCutEntry);
    }
    if (pendingSegmentsCount > 0) {
      if (managedStart) {
        try {
          await enqueueManagedPartialOnCut({
            state, snapshot, managedStart, progressCtx, segmentsLen: segments.length, completedByOrdinal,
            gateBlocked, newestEnd, hadPriorFacts, staging, relinkCarryAll, clearExistingStaged: !prior && !hasFlushedInRun,
            pendingRows, pendingWindows, pendingReplace, pendingStagedSegments,
          });
          enqueuedManaged = true;
        } catch (flushErr) {
          process.stderr.write(
            `[extract-conversation-facts] ${page.slug}: could not enqueue partial progress batch: ${flushErr instanceof Error ? flushErr.message : String(flushErr)}\n`,
          );
        }
      } else {
        try {
          const flushed = await flushPartialUnmanaged();
          if (flushed.changed) {
            process.stderr.write(
              `[extract-conversation-facts] ${page.slug} changed before partial progress could be saved; left unfinished for replay\n`,
            );
          }
        } catch (flushErr) {
          process.stderr.write(
            `[extract-conversation-facts] ${page.slug}: could not persist partial progress: ${flushErr instanceof Error ? flushErr.message : String(flushErr)}\n`,
          );
        }
      }
    }

    const savedUnmanaged = !managedStart && persistedSegmentsThisRun > 0;
    if (savedUnmanaged) state.result.pages_partial = (state.result.pages_partial ?? 0) + 1;
    const cutEntry: BudgetCutPage = managedCutEntry ?? {
      slug: page.slug,
      segments_completed: persistedTotalCompleted,
      segments_total: segments.length,
      segments_this_run: savedUnmanaged ? persistedSegmentsThisRun : segmentsThisRun,
      progress_saved: savedUnmanaged,
      ...failed,
    };
    if (!managedCutEntry && (isBudget || failed || segmentsThisRun > 0)) {
      recordBudgetCutPage(state.result, cutEntry);
    }

    const reasonLabel = isBudget ? 'budget cap reached' : failed ? `section ${failed.failed_section} failed` : 'aborted';
    const progressLabel = cutEntry.progress_saved
      ? 'partial progress saved for resume'
      : enqueuedManaged
        ? 'flushing partial progress batch'
        : 'no new progress saved';
    process.stderr.write(
      `[extract-conversation-facts] ${page.slug}: ${reasonLabel} at ${cutEntry.segments_completed}/${segments.length} segment(s) (${cutEntry.segments_this_run} this run); ${progressLabel}\n`,
    );
    throw err;
  }

  return {
    abortedChanged: false, segmentsThisRun, completedByOrdinal,
    windowedMode: prior !== null || hasFlushedInRun, startedFresh: prior === null, hasFlushedInRun,
    hadPriorFacts, staging, persistedStagedOrdinals, pendingStagedSegments, gateBlocked,
    pendingRows, pendingWindows, pendingReplace, rowNum, newestEnd, declinedThisRun,
    totalDeclinedCount: priorDeclinedCount + declinedThisRun.length,
    anyRead, noiseSkippedWindows, noiseScrubbedWindows, totalExtractedFacts, pageResolution,
  };
}

/** Build the final `ConversationSegmentsPublication` (or undefined for single-shot / staged atomic replacement). */
export function buildFinalWholePageSegments(opts: {
  loop: WholePageLoopOutcome;
  progressCtx: WholePageProgressContext;
  scope: ConversationScope;
  relinkCarryAll: boolean;
  fullyProcessed: boolean;
}): ConversationSegmentsPublication | undefined {
  const { loop, progressCtx, scope, relinkCarryAll, fullyProcessed } = opts;
  if (!loop.windowedMode || loop.staging) return undefined;
  const canCollect = scope === 'full' && loop.totalExtractedFacts > 0 && !loop.gateBlocked;
  const liveKeys = fullyProcessed && canCollect
    ? progressCtx.windows.filter((_, i) => (loop.completedByOrdinal.get(i)?.facts ?? 0) > 0).map(sourceWindowKey)
    : null;
  const windowOnlyFinal = !relinkCarryAll || scope === 'window';
  return {
    windows: loop.pendingWindows,
    moves: [],
    replace: windowOnlyFinal ? [] : loop.pendingReplace,
    live: liveKeys,
    ...(relinkCarryAll && !windowOnlyFinal ? { relink_carry_all: true } : {}),
    ...(loop.gateBlocked ? { prior_gate_blocked: true } : {}),
    ...(windowOnlyFinal ? { dedup_same_page: true } : {}),
  };
}

/** Assemble final rows, segment metadata, and progress mutations (combining off-table staged rows atomically on completion). */
export async function assembleWholePagePublication(opts: {
  engine: BrainEngine;
  sourceId: string;
  slug: string;
  factVisibility: FactVisibility;
  segmentsLen: number;
  loop: WholePageLoopOutcome;
  progressCtx: WholePageProgressContext;
  scope: ConversationScope;
  relinkCarryAll: boolean;
  fullyProcessed: boolean;
}): Promise<AssembledWholePagePublication> {
  const { engine, sourceId, slug, factVisibility, segmentsLen, loop, progressCtx, scope, relinkCarryAll, fullyProcessed } = opts;
  if (loop.staging) {
    if (!fullyProcessed && loop.windowedMode) {
      const filtered = await filterPurgedStagedSegments(engine, sourceId, slug, loop.pendingStagedSegments, factVisibility);
      if (filtered.purged > 0) {
        for (const [ord, count] of filtered.countByOrdinal) {
          const item = loop.completedByOrdinal.get(ord);
          if (item) loop.completedByOrdinal.set(ord, { ...item, facts: count });
        }
      }
      const partialProgressOut = mergeWholePageProgressOutput(
        segmentsLen, loop.completedByOrdinal, loop.gateBlocked, loop.newestEnd, loop.hadPriorFacts, true,
      );
      const stagedSegmentsToUpsert = filtered.segments;
      const clearExistingStaged = loop.startedFresh && !loop.hasFlushedInRun;
      return {
        rows: [],
        segments: undefined,
        partialProgressOut,
        managedProgress: {
          action: 'upsert',
          segment_sha256_hex: progressCtx.segmentSha256Hex,
          context_hash_hex: progressCtx.contextHashHex,
          output: partialProgressOut,
          ...(stagedSegmentsToUpsert.length ? { staged_segments: stagedSegmentsToUpsert } : {}),
          ...(clearExistingStaged ? { clear_existing_staged: true } : {}),
        },
        priorGateBlocked: loop.gateBlocked,
        stagedSegmentsToUpsert,
        clearExistingStaged,
        stagedPurged: filtered.purged,
      };
    }
    const stagedRows = fullyProcessed && !loop.gateBlocked && loop.persistedStagedOrdinals.size > 0
      ? (await readWholePageStagedRows(engine, progressCtx, loop.completedByOrdinal, loop.persistedStagedOrdinals))
          .map((r, i) => hydrateStagedFactRow(r, slug, i, factVisibility))
      : [];
    const rows = [...stagedRows, ...loop.pendingRows].map((r, i) => ({ ...r, row_num: i }));
    const needsStagedClear = fullyProcessed && (loop.gateBlocked || !loop.startedFresh || loop.hasFlushedInRun || loop.persistedStagedOrdinals.size > 0);
    return {
      rows,
      segments: undefined,
      partialProgressOut: null,
      managedProgress: needsStagedClear
        ? { action: 'clear', ...(loop.gateBlocked ? { prior_gate_blocked: true } : {}) }
        : undefined,
      priorGateBlocked: loop.gateBlocked,
      stagedSegmentsToUpsert: [],
      clearExistingStaged: false,
      stagedPurged: 0,
    };
  }

  const segmentsPub = buildFinalWholePageSegments({ loop, progressCtx, scope, relinkCarryAll, fullyProcessed });
  const clearExistingStaged = loop.startedFresh && !loop.hasFlushedInRun;
  const partialProgressOut = !fullyProcessed && loop.windowedMode
    ? mergeWholePageProgressOutput(segmentsLen, loop.completedByOrdinal, loop.gateBlocked, loop.newestEnd, loop.hadPriorFacts)
    : null;
  const managedProgress: ManagedWholePageProgress | undefined = partialProgressOut
    ? { action: 'upsert', segment_sha256_hex: progressCtx.segmentSha256Hex, context_hash_hex: progressCtx.contextHashHex, output: partialProgressOut, ...(clearExistingStaged ? { clear_existing_staged: true } : {}) }
    : undefined;
  return {
    rows: loop.pendingRows,
    segments: segmentsPub,
    partialProgressOut,
    managedProgress,
    priorGateBlocked: loop.gateBlocked,
    stagedSegmentsToUpsert: [],
    clearExistingStaged,
    stagedPurged: 0,
  };
}

/** Persist an unmanaged staged partial checkpoint from `assembleWholePagePublication` (e.g. `--segment-limit`). */
export async function persistUnmanagedStagedPartial(opts: {
  state: Parameters<typeof writeHeldPage>[0];
  page: Page;
  progressCtx: WholePageProgressContext;
  segmentsLen: number;
  loop: WholePageLoopOutcome;
  assembled: AssembledWholePagePublication;
}): Promise<boolean> {
  const { state, page, progressCtx, segmentsLen, loop, assembled } = opts;
  return writeHeldPage(state, page, async (db) => {
    const res = await flushStagedPartialUnmanaged({
      db, sourceId: state.sourceId, page, progressCtx, segmentsLen,
      completedByOrdinal: loop.completedByOrdinal,
      gateBlocked: loop.gateBlocked,
      newestEnd: loop.newestEnd,
      hadPriorFacts: loop.hadPriorFacts,
      pendingStagedSegments: assembled.stagedSegmentsToUpsert,
      clearExistingStaged: assembled.clearExistingStaged,
    });
    return res.persisted;
  });
}
