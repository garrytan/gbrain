/**
 * Whole-page segment extraction loop with incremental per-segment checkpointing
 * and mid-page budget/abort flush (#12034).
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
import { writeDerivedFacts } from '../persistence/derived-facts.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import {
  enqueueManagedPage,
  notePurgedSkips,
  publishConversationFacts,
  type ConversationFactRow,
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
import {
  mergeWholePageProgressOutput,
  recordBudgetCutPage,
  sourceWindowKey,
  wholePageProgressDerivationInput,
  type BudgetCutPage,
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

export async function runWholePageSegmentLoop(opts: {
  state: WholePageRunState;
  snapshot: { page: Page; versionToken: string };
  segments: readonly ConversationSegment[];
  progressCtx: WholePageProgressContext;
  prior: WholePageProgressOutput | null;
  managedStart: ManagedPageStart | null;
  relinkCarryAll: boolean;
  entityHints: ExtractInput['entityHints'];
  checkCurrent: (db: BrainEngine) => Promise<boolean>;
}): Promise<WholePageLoopOutcome> {
  const { state, snapshot, segments, progressCtx, prior, managedStart, relinkCarryAll, entityHints, checkCurrent } = opts;
  const { page } = snapshot;

  const completedByOrdinal = new Map<number, WholePageCompletedWindow>();
  let anyRead = false;
  let noiseSkippedWindows = 0;
  let noiseScrubbedWindows = 0;
  let priorDeclinedCount = 0;
  let totalExtractedFacts = 0;
  for (const item of prior?.completed ?? []) {
    completedByOrdinal.set(item.ordinal, item);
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
  const pageResolution = emptySaveTimeResolutionCounts();
  const declinedThisRun: DeclinedWindow[] = [];

  const flushPartialUnmanaged = async (): Promise<{ saved: boolean; changed: boolean }> => {
    const flushedCount = pendingSegmentsCount;
    if (flushedCount === 0) return { saved: false, changed: false };
    const txResult = await writeDerivedFacts(state.engine, state.sourceId, page.slug, async (db) => {
      if (!(await checkCurrent(db))) return { saved: false as const, changed: true as const };
      const windowOnly = !relinkCarryAll || gateBlocked;
      const published = pendingRows.length > 0
        ? await publishConversationFacts(db, state.sourceId, page.slug, pendingRows, {
            scope: relinkCarryAll ? 'partial' : 'window',
            segments: {
              windows: pendingWindows,
              moves: [],
              replace: windowOnly ? [] : pendingReplace,
              live: null,
              ...(relinkCarryAll && !gateBlocked ? { relink_carry_all: true } : {}),
              ...(gateBlocked ? { prior_gate_blocked: true } : {}),
              ...(windowOnly ? { dedup_same_page: true } : {}),
            },
          })
        : null;
      const nextGateBlocked = gateBlocked || published?.gate_blocked === true;
      const output = mergeWholePageProgressOutput(segments.length, completedByOrdinal, nextGateBlocked, newestEnd);
      await db.upsertSegmentDerivations([
        wholePageProgressDerivationInput(page.id, progressCtx.segmentSha256, progressCtx.contextHash, output),
      ]);
      return { saved: true as const, changed: false as const, published, nextGateBlocked };
    });
    if (!txResult.saved) return { saved: false, changed: txResult.changed };
    gateBlocked = txResult.nextGateBlocked;
    if (txResult.published) {
      state.result.facts_inserted += txResult.published.facts_inserted;
      state.result.orphan_facts_cleaned += txResult.published.deleted;
      if (txResult.published.duplicates_skipped) {
        process.stderr.write(
          `[extract-conversation-facts] ${page.slug}: skipped ${txResult.published.duplicates_skipped} fact(s) an active fact of the source already states (#7043)\n`,
        );
      }
      notePurgedSkips(state.result, page.slug, txResult.published.purged_skipped);
    }
    persistedSegmentsThisRun += flushedCount;
    persistedTotalCompleted = completedByOrdinal.size;
    hasFlushedInRun = true;
    pendingRows.length = 0;
    pendingWindows.length = 0;
    pendingReplace.length = 0;
    pendingSegmentsCount = 0;
    return { saved: true, changed: false };
  };

  try {
    for (let ordinal = 0; ordinal < segments.length; ordinal++) {
      if (completedByOrdinal.has(ordinal)) continue;
      if (state.segmentLimit > 0 && segmentsThisRun >= state.segmentLimit) break;
      if (state.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });

      const seg = segments[ordinal]!;
      const window = await extractConversationWindowOrHalves(state, page, seg, rowNum, entityHints);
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
      if (survivingCount > 0 && window.declined.length === 0 && !window.noiseSkipped) {
        pendingReplace.push(winKey);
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

      if (!state.managed && state.segmentLimit === 0 && pendingSegmentsCount >= WHOLE_PAGE_CHECKPOINT_WINDOWS) {
        const flushed = await flushPartialUnmanaged();
        if (flushed.changed) {
          process.stderr.write(
            `[extract-conversation-facts] ${page.slug} changed during extraction; leaving it unfinished for replay\n`,
          );
          state.result.pages_failed++;
          recordFailedPage(state.result, page.slug, 'the page changed during extraction; left unfinished for replay');
          return {
            abortedChanged: true,
            segmentsThisRun,
            completedByOrdinal,
            windowedMode: prior !== null || hasFlushedInRun,
            gateBlocked,
            pendingRows,
            pendingWindows,
            pendingReplace,
            rowNum,
            newestEnd,
            declinedThisRun,
            totalDeclinedCount: priorDeclinedCount + declinedThisRun.length,
            anyRead,
            noiseSkippedWindows,
            noiseScrubbedWindows,
            totalExtractedFacts,
            pageResolution,
          };
        }
      }

      if (!window.noiseSkipped && state.sleepMs > 0) await sleep(state.sleepMs);
    }
  } catch (err) {
    const isBudget = err instanceof BudgetExhausted;
    const isCallerAbort = state.signal?.aborted === true;
    if (!isBudget && !isCallerAbort) throw err;

    let enqueuedManaged = false;
    let managedCutEntry: BudgetCutPage | null = null;
    if (managedStart) {
      managedCutEntry = {
        slug: page.slug,
        segments_completed: completedByOrdinal.size,
        segments_total: segments.length,
        segments_this_run: segmentsThisRun,
        progress_saved: false,
      };
      // Register BEFORE enqueueManagedPage so an immediate batchCaps flush inside enqueueEntry -> bookPage flips progress_saved=true.
      if (isBudget || segmentsThisRun > 0) recordBudgetCutPage(state.result, managedCutEntry);
    }
    if (pendingSegmentsCount > 0) {
      if (managedStart) {
        const output = mergeWholePageProgressOutput(segments.length, completedByOrdinal, gateBlocked, newestEnd);
        const windowOnly = !relinkCarryAll || gateBlocked;
        try {
          await enqueueManagedPage(state, snapshot, managedStart, pendingRows, null, relinkCarryAll ? 'partial' : 'window', {
            segments: {
              windows: pendingWindows,
              moves: [],
              replace: windowOnly ? [] : pendingReplace,
              live: null,
              ...(relinkCarryAll && !gateBlocked ? { relink_carry_all: true } : {}),
              ...(gateBlocked ? { prior_gate_blocked: true } : {}),
              ...(windowOnly ? { dedup_same_page: true } : {}),
            },
            progress: {
              action: 'upsert',
              segment_sha256_hex: progressCtx.segmentSha256Hex,
              context_hash_hex: progressCtx.contextHashHex,
              output,
            },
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
    };
    if (!managedCutEntry && (isBudget || segmentsThisRun > 0)) {
      recordBudgetCutPage(state.result, cutEntry);
    }

    const reasonLabel = isBudget ? 'budget cap reached' : 'aborted';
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
    abortedChanged: false,
    segmentsThisRun,
    completedByOrdinal,
    windowedMode: prior !== null || hasFlushedInRun,
    gateBlocked,
    pendingRows,
    pendingWindows,
    pendingReplace,
    rowNum,
    newestEnd,
    declinedThisRun,
    totalDeclinedCount: priorDeclinedCount + declinedThisRun.length,
    anyRead,
    noiseSkippedWindows,
    noiseScrubbedWindows,
    totalExtractedFacts,
    pageResolution,
  };
}
