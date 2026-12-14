/**
 * `gbrain embed --stale --images`: rebuild image pages whose index is
 * incomplete (no visual vector, missing OCR text while OCR is enabled, or an
 * unsealed/stale projection) from their source files, without `sync --full`.
 *
 * An unchanged image is only re-read by a full sync, so an image first
 * imported under --no-embed, an OCR budget skip or a provider error stayed
 * filename-only until its bytes changed or someone ran `sync --full`. The
 * sweep selects the same incompleteness `importImageFile`'s hash-skip checks
 * and hands each file back to it, so the rebuild, the OCR budget and the
 * protected-OCR refusal all stay in one place.
 *
 * #6529: on a managed brain the file goes through the source's canonical owner
 * (`importManagedFile`, the same coordinated path `gbrain import` takes) instead
 * of the legacy writer, which a managed brain refuses. A page whose
 * `source_path` was never recorded is looked up by its slug (an image slug is
 * its repo-relative path) and the import records `source_path`. #6543 D3: the
 * recorded path resolves through the shared case-insensitive resolver
 * (`image-asset-resolver.ts`), so a lower-cased slug finds `IMG_1453.PNG` and the
 * import records the real-case path; two case-fold matches refuse.
 *
 * GST-6900: plain `embed --stale` runs text embedding FIRST and hands the
 * remaining shared cycle deadline (`GBRAIN_EMBED_TIME_BUDGET_MS`) to this sweep
 * (`runAndFoldStaleImageSweep`), so images never starve text chunks or overrun
 * the cycle deadline. Confirmed content-specific invalid/corrupt image
 * rejections enter a persistent per-content-hash hold in `op_checkpoints` so
 * unchanged bad bytes make 0 provider calls on later cycles and auto-retry once
 * the bytes on disk change. Generic HTTP 400s never enter the hold.
 */

import { basename } from 'node:path';
import { execFileSync } from './spawn.ts';
import type { BrainEngine } from './engine.ts';
import { importImageFile } from './import-file.ts';
import { hashImageFileBytes, resolveRecordedImageFile, type DirectoryListings, type RecordedImageFile } from './image-asset-resolver.ts';
import { importManagedFile } from './persistence/import-mutations.ts';
import { readManagedMode } from './persistence/managed-mode.ts';
import { OCR_REQUIRED_ERROR, safeChunksFilter } from './search/safe-chunks.ts';
import { projectionClassSql } from './page-state/projection-class.ts';
import { serr } from './console-prefix.ts';
import { gitChildEnv } from './git-env.ts';
import { isMultimodalEnabled } from './sync.ts';
import { embedCostStopVerdict, noteEmbedCostStop, type EmbedCostCap, type EmbedCostStopFields } from './embed-cost-cap.ts';
import { buildEmbedResumeCommand, embedBudgetStopVerdict } from './embed-budget-stop.ts';
import { shellQuote } from './shell-quote.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { invalidImageReasonFromError, type ImageHoldReason } from './ai/errors.ts';
import {
  clearImageBadBytesHold,
  formatHoldReasonsSummary,
  formatSafeImageFailureSample,
  imageHoldFingerprint,
  readImageBadBytesHolds,
  recordImageBadBytesHold,
  shouldTouchHold,
  touchImageBadBytesHolds,
  type ImageBadBytesHoldRecord,
} from './embed-image-holds.ts';

export interface StaleImageSweepResult extends EmbedCostStopFields {
  candidates: number;
  rebuilt: number;
  /** Candidates the importer left unchanged (complete by its own check, or refused for another reason). */
  skipped: number;
  /** Candidates skipped with 0 provider calls because unchanged bytes match a confirmed invalid-image hold. */
  skipped_held: number;
  /** Candidates newly placed into a per-content-hash hold in this sweep. */
  held_new: number;
  /** Total candidates in scope currently held by content hash (skipped_held + held_new). */
  held: number;
  /** Unheld candidates not processed because the shared time deadline or spend cap stopped the sweep. */
  deferred_by_budget: number;
  /** Unheld candidates still remaining after this sweep (deferred_by_budget + non-held failures). */
  remaining: number;
  /** Bounded counts by confirmed hold reason code (zero paths, filenames, slugs, or payloads). */
  hold_reasons?: Partial<Record<ImageHoldReason, number>>;
  /**
   * #6803: the classes of the image pages in scope (page-state/projection-class.ts).
   * `reimport`: unsealed images only the importer can seal (doctor's `reimport`);
   * `incomplete_sealed`: sealed images missing their visual vector or OCR text;
   * `ocr_required`: reimport pages of distrusted provenance the importer seals
   * only after a successful fresh OCR pass (with OCR off, the dry run's
   * expectation; after a run, the pages it refused); `sealable`, `protected` and
   * `archived` are never candidates (`gbrain projections drain` seals the first,
   * the others stay unsealed by design).
   */
  reimport: number;
  incomplete_sealed: number;
  ocr_required: number;
  sealable: number;
  protected: number;
  archived: number;
  missingFile: number;
  /** Candidates whose `pages.source_path` was NULL; the sweep located them by slug and the import recorded the path. */
  missingSourcePath: number;
  failures: number;
  failure_samples: string[];
  /** Up to 5 `source:slug: no file at <path tried>` lines for the candidates without a source file. */
  missing_samples: string[];
  /** #7193: the explicit `--images` sweep rebuilt none of its candidates (exit 1); `reason` says why, by cause. */
  status?: 'nothing_rebuilt';
  reason?: string;
}

const SAMPLE_CAP = 5;

export async function planStaleImageWork(engine: BrainEngine, opts: { sourceId?: string } = {}) {
  const ocrWanted = process.env.GBRAIN_EMBEDDING_IMAGE_OCR === 'true';
  const params: unknown[] = [ocrWanted];
  if (opts.sourceId) params.push(opts.sourceId);
  // #6803: an unsealed image is a candidate only in the reimport class; a sealed one keeps its two incompleteness arms.
  const scope = `FROM pages p JOIN sources s ON s.id = p.source_id CROSS JOIN LATERAL (SELECT ${projectionClassSql('p', 's')} AS cls) k
      WHERE p.page_kind = 'image' AND p.deleted_at IS NULL${opts.sourceId ? ' AND p.source_id = $2' : ''}`;
  const unsealed = 'p.text_projection_revision IS DISTINCT FROM p.knowledge_revision';
  const incompleteSealed = `(NOT (${safeChunksFilter('p')})
          OR NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id AND c.embedding_image IS NOT NULL)
          OR ($1 AND COALESCE(p.frontmatter->>'ocr_status', '') <> 'done' AND btrim(p.compiled_truth) = ''))`;
  const rows = await engine.executeRaw<{ slug: string; source_id: string; source_path: string | null; local_path: string | null }>(
    `SELECT p.slug, p.source_id, p.source_path, s.local_path ${scope}
        AND CASE WHEN ${unsealed} THEN k.cls = 'reimport' ELSE ${incompleteSealed} END
      ORDER BY p.id`, params);
  const [counts] = await engine.executeRaw<Record<'reimport' | 'incomplete_sealed' | 'ocr_required' | 'sealable' | 'protected' | 'archived', number>>(
    `SELECT COUNT(*) FILTER (WHERE ${unsealed} AND k.cls = 'reimport')::int AS reimport,
        COUNT(*) FILTER (WHERE NOT (${unsealed}) AND ${incompleteSealed})::int AS incomplete_sealed,
        COUNT(*) FILTER (WHERE NOT $1 AND ${unsealed} AND k.cls = 'reimport' AND p.chunker_version < 0)::int AS ocr_required,
        COUNT(*) FILTER (WHERE ${unsealed} AND k.cls = 'sealable')::int AS sealable,
        COUNT(*) FILTER (WHERE ${unsealed} AND k.cls = 'protected')::int AS protected,
        COUNT(*) FILTER (WHERE ${unsealed} AND k.cls = 'archived')::int AS archived ${scope}`, params);
  const candidates = rows.map(row => ({ ...row, needsVector: true, needsOcr: ocrWanted }));
  const holds = candidates.length ? await readImageBadBytesHolds(engine, candidates) : new Map<string, ImageBadBytesHoldRecord>();
  let heldCount = 0;
  if (holds.size > 0) {
    // silent-read-ok: optional default-source repo_path fallback when sources.local_path is absent
    const repoPath = await engine.getConfig('sync.repo_path').catch((err) => {
      rethrowCapabilityRefusal(err);
      return null;
    });
    const gitRoots = new Map<string, string | null>();
    const listings: DirectoryListings = new Map();
    for (const row of candidates) {
      const hold = holds.get(imageHoldFingerprint(row.source_id, row.slug));
      if (!hold) continue;
      const root = row.local_path ?? (row.source_id === 'default' ? repoPath : null);
      const located = root ? locateSourceFile(root, [row.source_path, row.slug], gitRoots, listings) : null;
      if (located?.status === 'found') {
        try {
          if (hashImageFileBytes(located.abs) === hold.content_hash) heldCount++;
        } catch { /* unreadable file stays actionable so sweep reports it */ }
      }
    }
  }
  const actionable = Math.max(0, candidates.length - heldCount);
  return { rows: candidates, candidates: candidates.length, heldCount, imageEmbedCount: actionable,
    ocrCount: ocrWanted ? actionable : 0, counts };
}

export type StaleImagePlan = Awaited<ReturnType<typeof planStaleImageWork>>;

export interface SweepOptions {
  sourceId?: string;
  dryRun: boolean;
  costCap?: EmbedCostCap | null;
  frozenPlan?: StaleImagePlan;
  /** Shared wall-clock deadline (epoch ms); stops before starting work once reached. */
  deadline?: number;
  /** External abort signal (e.g. spend cap or caller cancellation). */
  signal?: AbortSignal;
  /** True when --catch-up disables wall-clock deadlines. */
  catchUp?: boolean;
  /** Forwarded to resume_command when folded into a text --stale run. */
  includeNullSignature?: boolean;
  /** Invoked when each image item completes or is skipped as held (feeds stall watchdog). */
  onProgress?: () => void;
}

function buildImageCallSignal(opts: { deadline?: number; signal?: AbortSignal; costCap?: EmbedCostCap | null }): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (opts.signal) signals.push(opts.signal);
  if (opts.costCap?.signal && opts.costCap.signal !== opts.signal) signals.push(opts.costCap.signal);
  if (opts.deadline !== undefined) {
    const remainingMs = opts.deadline - Date.now();
    signals.push(remainingMs <= 0
      ? AbortSignal.abort(new DOMException('Time budget exceeded', 'TimeoutError'))
      : AbortSignal.timeout(remainingMs));
  }
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export async function embedStaleImages(engine: BrainEngine, opts: SweepOptions): Promise<StaleImageSweepResult> {
  const { rows, counts } = opts.frozenPlan ?? await planStaleImageWork(engine, opts);
  const result: StaleImageSweepResult = {
    candidates: rows.length,
    rebuilt: 0,
    skipped: 0,
    skipped_held: 0,
    held_new: 0,
    held: 0,
    deferred_by_budget: 0,
    remaining: 0,
    missingFile: 0,
    missingSourcePath: rows.filter(row => row.source_path === null).length,
    failures: 0,
    failure_samples: [],
    missing_samples: [],
    reimport: Number(counts?.reimport ?? 0),
    incomplete_sealed: Number(counts?.incomplete_sealed ?? 0),
    ocr_required: Number(counts?.ocr_required ?? 0),
    sealable: Number(counts?.sealable ?? 0),
    protected: Number(counts?.protected ?? 0),
    archived: Number(counts?.archived ?? 0),
  };
  const holdReasons: Partial<Record<ImageHoldReason, number>> = {};
  const bumpHoldReason = (reason: ImageHoldReason) => {
    holdReasons[reason] = (holdReasons[reason] ?? 0) + 1;
  };
  const failRaw = (row: { source_id: string; slug: string }, error: string) => {
    result.failures++;
    if (result.failure_samples.length < SAMPLE_CAP) result.failure_samples.push(`${row.source_id}:${row.slug}: ${error}`);
  };

  const holds = await readImageBadBytesHolds(engine, rows);
  const repoPath = rows.length ? await engine.getConfig('sync.repo_path').catch(() => null) : null;
  const gitRoots = new Map<string, string | null>();
  const listings: DirectoryListings = new Map();

  if (opts.dryRun) {
    for (const row of rows) {
      const hold = holds.get(imageHoldFingerprint(row.source_id, row.slug));
      if (!hold) continue;
      const root = row.local_path ?? (row.source_id === 'default' ? repoPath : null);
      const located = root ? locateSourceFile(root, [row.source_path, row.slug], gitRoots, listings) : null;
      if (located?.status === 'found') {
        try {
          if (hashImageFileBytes(located.abs) === hold.content_hash) {
            result.skipped_held++;
            result.held++;
            bumpHoldReason(hold.reason);
          }
        } catch { /* ignore unreadable file in dry-run preview */ }
      }
    }
    result.remaining = Math.max(0, result.candidates - result.held);
    if (Object.keys(holdReasons).length > 0) result.hold_reasons = holdReasons;
    return result;
  }

  result.ocr_required = 0;
  const managed = await readManagedMode(engine);
  const cap = opts.costCap;
  const toTouch: ImageBadBytesHoldRecord[] = [];
  let budgetStopped = false;
  let nonHeldFailures = 0;

  const safeClearHold = async (sourceId: string, slug: string): Promise<void> => {
    try {
      await clearImageBadBytesHold(engine, sourceId, slug);
    } catch (err) {
      rethrowCapabilityRefusal(err);
      serr('[embed] images: warning — could not clear stale content-hash hold row.');
    }
  };

  const countRemainingAfterStop = (startIndex: number, isBudgetStop: boolean) => {
    if (isBudgetStop) budgetStopped = true;
    for (let j = startIndex; j < rows.length; j++) {
      const rem = rows[j]!;
      const hold = holds.get(imageHoldFingerprint(rem.source_id, rem.slug));
      let unchangedHeld = false;
      if (hold) {
        const remRoot = rem.local_path ?? (rem.source_id === 'default' ? repoPath : null);
        const remLocated = remRoot ? locateSourceFile(remRoot, [rem.source_path, rem.slug], gitRoots, listings) : null;
        if (remLocated?.status === 'found') {
          try { unchangedHeld = hashImageFileBytes(remLocated.abs) === hold.content_hash; } catch { unchangedHeld = false; }
        }
      }
      if (unchangedHeld && hold) {
        result.skipped_held++;
        result.held++;
        bumpHoldReason(hold.reason);
      } else {
        result.deferred_by_budget++;
      }
    }
  };

  const handleImageFailure = async (
    row: { source_id: string; slug: string },
    root: string | null,
    file: string,
    sourcePath: string,
    contentHash: string,
    existingHold: ImageBadBytesHoldRecord | undefined,
    holdReason: ImageHoldReason | null,
    status: number | undefined,
    rawError: string,
  ) => {
    result.failures++;
    let recordedHold = false;
    if (holdReason) {
      try {
        await recordImageBadBytesHold(engine, {
          source_id: row.source_id,
          slug: row.slug,
          content_hash: contentHash,
          reason: holdReason,
          ...(status !== undefined ? { status } : {}),
        });
        recordedHold = true;
        result.held_new++;
        result.held++;
        bumpHoldReason(holdReason);
      } catch (err) {
        rethrowCapabilityRefusal(err);
        nonHeldFailures++;
        serr('[embed] images: warning — could not persist content-hash hold; image remains unheld.');
      }
    } else {
      nonHeldFailures++;
      if (existingHold) await safeClearHold(row.source_id, row.slug);
    }
    if (result.failure_samples.length < SAMPLE_CAP) {
      result.failure_samples.push(formatSafeImageFailureSample({
        holdReason: recordedHold ? holdReason : null,
        status,
        rawError,
        redactTokens: [root ?? '', file, sourcePath, row.slug, row.source_id, basename(sourcePath)],
      }));
    }
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    // Fix wave 13 P1.18: the approved cap or caller abort stops before the next image.
    if (cap?.hit() || opts.signal?.aborted) {
      countRemainingAfterStop(i, false);
      break;
    }
    // GST-6900: obey shared cycle deadline with zero provider calls after expiry.
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      countRemainingAfterStop(i, true);
      break;
    }

    const root = row.local_path ?? (row.source_id === 'default' ? repoPath : null);
    // An image slug is the lower-cased repo-relative path, so it names the file when the importer never recorded source_path.
    const located = root ? locateSourceFile(root, [row.source_path, row.slug], gitRoots, listings) : null;
    if (located?.status === 'ambiguous') { nonHeldFailures++; failRaw(row, `ambiguous case-insensitive match for ${located.tried}: ${located.matches.join(', ')}; rename one, then rerun (nothing was imported)`); continue; }
    if (located?.status === 'outside_root') { nonHeldFailures++; failRaw(row, `${located.tried} resolves outside source ${row.source_id}'s root ${root}; not imported`); continue; }
    if (located?.status !== 'found') {
      result.missingFile++;
      if (result.missing_samples.length < SAMPLE_CAP) result.missing_samples.push(`${row.source_id}:${row.slug}: no file at ${located ? located.tried : `<source ${row.source_id} has no local path>`}`);
      continue;
    }
    // The real-case path the file has on disk: the import and the recorded source_path use it.
    const { abs: file, relative: sourcePath } = located;
    // A managed brain imports through the source's owner (the coordinated importer, as `gbrain import` does); the legacy writer refuses it.
    // The owner reads only files inside the source root: a subpath-scoped page found under the git root is reported, not copied in.
    if (managed && located.viaGitRoot) { nonHeldFailures++; failRaw(row, `${file} is outside source ${row.source_id}'s root ${root}; a managed brain imports only files inside the source root`); continue; }

    let contentHash: string;
    try {
      contentHash = hashImageFileBytes(file);
    } catch (e) {
      nonHeldFailures++;
      if (result.failure_samples.length < SAMPLE_CAP) {
        result.failure_samples.push(formatSafeImageFailureSample({
          holdReason: null,
          rawError: e instanceof Error ? e.message : String(e),
          redactTokens: [root ?? '', file, sourcePath, row.slug, row.source_id, basename(sourcePath)],
        }));
      }
      result.failures++;
      continue;
    }

    const fp = imageHoldFingerprint(row.source_id, row.slug);
    const existingHold = holds.get(fp);
    if (existingHold && existingHold.content_hash === contentHash) {
      result.skipped_held++;
      result.held++;
      bumpHoldReason(existingHold.reason);
      if (shouldTouchHold(existingHold)) toTouch.push(existingHold);
      opts.onProgress?.();
      continue;
    }

    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      countRemainingAfterStop(i, true);
      break;
    }
    const callSignal = buildImageCallSignal(opts);
    let imported: Awaited<ReturnType<typeof importImageFile>> | undefined;
    let importErr: unknown = null;
    let failed = false;
    try {
      const run = () => managed
        ? importManagedFile(engine, file, sourcePath, { sourceId: row.source_id, ...(callSignal ? { signal: callSignal } : {}) })
        : importImageFile(engine, file, sourcePath, { sourceId: row.source_id, ...(callSignal ? { signal: callSignal } : {}) });
      imported = cap ? await cap.metered(run) : await run();
    } catch (e) {
      rethrowCapabilityRefusal(e);
      importErr = e;
      failed = true;
    }
    if (failed) {
      if (cap?.hit() || opts.signal?.aborted) {
        countRemainingAfterStop(i, false);
        break;
      }
      if (callSignal?.aborted) {
        countRemainingAfterStop(i, true);
        break;
      }
      const holdReason = invalidImageReasonFromError(importErr);
      const status = typeof (importErr as { status?: unknown })?.status === 'number'
        ? (importErr as { status: number }).status
        : undefined;
      await handleImageFailure(
        row,
        root,
        file,
        sourcePath,
        contentHash,
        existingHold,
        holdReason,
        status,
        importErr instanceof Error ? importErr.message : String(importErr),
      );
      continue;
    }
    if (imported!.status === 'imported') {
      result.rebuilt++;
      opts.onProgress?.();
      if (existingHold) await safeClearHold(row.source_id, row.slug);
    } else if (!imported!.invalidImageReason && (cap?.hit() || opts.signal?.aborted)) {
      countRemainingAfterStop(i, false);
      break;
    } else if (!imported!.invalidImageReason && callSignal?.aborted) {
      countRemainingAfterStop(i, true);
      break;
    } else if (imported!.status === 'error' || imported!.invalidImageReason) {
      await handleImageFailure(
        row,
        root,
        file,
        sourcePath,
        imported!.contentHash ?? contentHash,
        existingHold,
        imported!.invalidImageReason ?? null,
        imported!.httpStatus,
        imported!.error ?? 'import failed',
      );
      if (cap?.hit() || opts.signal?.aborted) { countRemainingAfterStop(i + 1, false); break; }
      if (callSignal?.aborted) { countRemainingAfterStop(i + 1, true); break; }
    } else if (imported!.error === OCR_REQUIRED_ERROR) {
      result.ocr_required++;
    } else {
      result.skipped++;
      opts.onProgress?.();
      if (existingHold) await safeClearHold(row.source_id, row.slug);
    }
  }

  if (toTouch.length > 0) {
    try { await touchImageBadBytesHolds(engine, toTouch); }
    catch (err) { rethrowCapabilityRefusal(err); serr('[embed] images: warning — could not refresh content-hash hold timestamps.'); }
  }
  result.remaining = result.deferred_by_budget + nonHeldFailures;
  if (Object.keys(holdReasons).length > 0) result.hold_reasons = holdReasons;
  if (budgetStopped && result.deferred_by_budget > 0 && !cap?.hit()) {
    result.reason = 'time_budget';
  }
  return result;
}

/**
 * Candidates and nothing rebuilt: the explicit `--images` sweep did no work, so it must not read as success (#7193: not
 * only when every file is missing; files the importer left unchanged or refused for want of OCR count too). Every
 * unrebuilt candidate becomes a failure, so the exit is 1 (agent operator protocol: failed), and `reason` names the causes.
 * Stops due to time_budget, cost_cap, or candidates already held unchanged by content hash are not synthetic failures.
 */
function markNothingRebuilt(result: StaleImageSweepResult): void {
  if (result.candidates === 0 || result.rebuilt > 0) return;
  if (result.reason === 'time_budget' || result.reason === 'cost_cap') return;
  if (result.skipped_held === result.candidates && result.held_new === 0 && result.failures === 0) return;
  result.status = 'nothing_rebuilt';
  result.reason = `rebuilt 0 of ${result.candidates} candidate image page(s): ${result.missingFile} missing source file, ${result.skipped} left unchanged by the importer, `
    + `${result.skipped_held} held unchanged, ${result.ocr_required} need a fresh OCR pass (GBRAIN_EMBEDDING_IMAGE_OCR=true), ${result.failures} failed`;
  const missingOnly = result.missingFile === result.candidates;
  result.failures = result.candidates;
  result.failure_samples.push(...result.missing_samples.slice(0, SAMPLE_CAP - result.failure_samples.length));
  if (!missingOnly) result.failure_samples.push(result.reason);
}

/**
 * Backwards-compatible wrapper for direct callers. Plain `embed --stale` now
 * runs text first and calls `runAndFoldStaleImageSweep` with the shared cycle
 * deadline so images never starve text chunks.
 */
export async function runStaleImageSweepFirst(engine: BrainEngine, opts: SweepOptions): Promise<StaleImageSweepResult | null> {
  if (!isMultimodalEnabled()) return null;
  return embedStaleImages(engine, opts);
}

export type FoldableEmbedResult = {
  embedded?: number;
  failures: number;
  failure_samples: string[];
  lock_skipped?: boolean;
  lock_lost?: boolean;
  reason?: 'stall_timeout' | 'time_budget' | 'cost_cap';
  remaining_stale?: number;
  remaining_images?: number;
  held_images?: number;
  resume_command?: string;
  images?: StaleImageSweepResult;
};

/**
 * Run the stale image sweep AFTER the text drain under the SAME shared cycle
 * deadline and spend cap, then fold its bounded counts and failures into the
 * text result.
 */
export async function runAndFoldStaleImageSweep<T extends FoldableEmbedResult>(
  engine: BrainEngine,
  textResult: T,
  opts: SweepOptions,
): Promise<T> {
  if (!isMultimodalEnabled()) return textResult;
  if (textResult.lock_skipped || textResult.lock_lost || textResult.reason === 'stall_timeout' || opts.costCap?.hit()) return textResult;
  const sweep = await embedStaleImages(engine, opts);
  return foldImageSweep(textResult, sweep, opts);
}

/**
 * Folds the image sweep into the text run's result: image pages count as failures only when the sweep failed on them.
 * Pages whose file is gone from the checkout are reported (`images.missingFile`), never failed: the text run's exit
 * code is the text run's, so a routine `embed --stale` stays green while an out-of-scope backlog of fileless image
 * pages remains (#6529). Stderr summaries emit bounded counts and reason codes only (no raw paths, filenames, slugs,
 * or payloads).
 */
export function foldImageSweep<T extends FoldableEmbedResult>(
  result: T,
  sweep: StaleImageSweepResult | null,
  opts?: { sourceId?: string; includeNullSignature?: boolean },
): T {
  if (!sweep) return result;
  result.images = sweep;
  if (sweep.deferred_by_budget > 0) result.remaining_images = sweep.deferred_by_budget;
  if (sweep.held > 0) result.held_images = sweep.held;
  if (!result.reason && sweep.reason === 'time_budget') {
    result.reason = 'time_budget';
    result.remaining_stale = result.remaining_stale ?? 0;
    result.resume_command = buildEmbedResumeCommand({
      sourceId: opts?.sourceId,
      includeNullSignature: opts?.includeNullSignature,
    });
  }
  if (sweep.missingFile > 0) {
    serr(`[embed] images: ${sweep.missingFile} image page(s) have no source file in the checkout and were not rebuilt; delete those pages or restore the files.`);
  }
  if (sweep.held > 0) {
    serr(`[embed] images: ${sweep.held} invalid image(s) held by content hash (${sweep.skipped_held} skipped unchanged, ${sweep.held_new} newly held${formatHoldReasonsSummary(sweep.hold_reasons)}); replace the source file bytes to retry automatically.`);
  }
  if (sweep.deferred_by_budget > 0) {
    serr(`[embed] images: ${sweep.deferred_by_budget} image(s) deferred by budget (${sweep.rebuilt} rebuilt, ${sweep.held} held).`);
  }
  if (sweep.failures > 0) {
    result.failures += sweep.failures;
    result.failure_samples.push(`${sweep.failures} image page(s) could not be rebuilt by the image sweep (${sweep.failure_samples.slice(0, 3).join('; ')}); every other stale image was rebuilt first.`);
  }
  return result;
}

/** The `gbrain embed --stale --images` CLI surface (dispatched from commands/embed.ts). */
export async function runEmbedStaleImagesCli(engine: BrainEngine, args: string[], costCap: EmbedCostCap | null = null, frozenPlan?: StaleImagePlan, deadline?: number): Promise<StaleImageSweepResult> {
  if (!args.includes('--stale') || !isMultimodalEnabled()) {
    serr('Usage: gbrain embed --stale --images [--source <id>] [--dry-run] [--json] (requires GBRAIN_EMBEDDING_MULTIMODAL=true)');
    process.exit(1);
  }
  const srcI = args.indexOf('--source');
  const sourceId = srcI >= 0 ? args[srcI + 1] : undefined;
  const dryRun = args.includes('--dry-run');
  const catchUp = args.includes('--catch-up');
  const result = await embedStaleImages(engine, {
    sourceId,
    dryRun,
    costCap,
    frozenPlan,
    deadline,
    signal: costCap?.signal,
    catchUp,
  });
  const capped = costCap?.hit();
  if (!dryRun && !capped) markNothingRebuilt(result);
  if (capped) noteEmbedCostStop(result, capped, args);
  const resumeCmd = ['gbrain embed --stale --images --catch-up', sourceId && `--source ${shellQuote(sourceId)}`].filter(Boolean).join(' ');
  if (result.reason === 'time_budget' && !capped) (result as StaleImageSweepResult & { resume_command?: string }).resume_command = resumeCmd;
  if (args.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log(`[embed] images: ${result.candidates} incomplete (${result.reimport} to reimport, ${result.incomplete_sealed} sealed but incomplete)${result.missingSourcePath ? ` (${result.missingSourcePath} with no recorded source_path, located by slug)` : ''}, ${dryRun ? '(dry run) nothing rebuilt'
      : `${result.rebuilt} rebuilt, ${result.skipped} unchanged, ${result.skipped_held} held unchanged, ${result.held_new} newly held, ${result.deferred_by_budget} deferred by budget, ${result.ocr_required} need OCR, ${result.missingFile} missing source file, ${result.failures} failed`}`);
    console.log(`[embed] images: ${result.ocr_required} ${dryRun ? 'would be refused until OCR is enabled' : 'refused for lack of a successful fresh OCR pass'} (ocr_required; GBRAIN_EMBEDDING_IMAGE_OCR=true), `
      + `${result.sealable} sealable (not candidates: gbrain projections drain seals them keyless), ${result.protected} protected and ${result.archived} archived (not candidates, by design)`);
  }
  if (result.missingFile > 0) serr(`[embed] images: ${result.missingFile} candidate image(s) have no source file in the checkout.`);
  if (result.held > 0) serr(`[embed] images: ${result.held} invalid image(s) held by content hash (${result.skipped_held} skipped unchanged, ${result.held_new} newly held${formatHoldReasonsSummary(result.hold_reasons)}).`);
  if (result.deferred_by_budget > 0) serr(`[embed] images: ${result.deferred_by_budget} image(s) deferred by ${capped ? 'cost cap' : 'time budget'}.`);
  if (result.failures > 0) serr(`[embed] images: ${result.failures} image failure(s) recorded.`);
  if (result.status === 'nothing_rebuilt' && result.reason) serr(`[embed] images: nothing rebuilt; ${result.reason}.`);
  if (result.reason === 'time_budget' && !capped) {
    (args.includes('--json') ? serr : console.log)(embedBudgetStopVerdict({
      embedded: result.rebuilt,
      reason: 'time_budget',
      remaining_stale: 0,
      remaining_images: result.deferred_by_budget,
      held_images: result.held,
      resume_command: resumeCmd,
    }));
  }
  if (capped) (args.includes('--json') ? serr : console.log)(embedCostStopVerdict(result, capped));
  return result;
}

/**
 * A page's recorded path is relative to its source checkout, or to the git root for subpath-scoped syncs; the shared
 * resolver (#6543 D3) tries the checkout first, then the git root. A miss reports the path tried under the checkout.
 */
function locateSourceFile(root: string, candidates: Array<string | null>, gitRoots: Map<string, string | null>, listings: DirectoryListings): RecordedImageFile & { viaGitRoot?: boolean } {
  const direct = resolveRecordedImageFile(root, candidates, listings);
  if (direct.status !== 'missing') return direct;
  if (!gitRoots.has(root)) {
    try {
      gitRoots.set(root, execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { env: gitChildEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    } catch { gitRoots.set(root, null); }
  }
  const gitRoot = gitRoots.get(root);
  if (!gitRoot || gitRoot === root) return direct;
  const viaGit = resolveRecordedImageFile(gitRoot, candidates, listings);
  return viaGit.status === 'missing' ? direct : { ...viaGit, viaGitRoot: true };
}
