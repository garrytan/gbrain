/**
 * Canonical-DB chunker-upgrade re-chunk pass (#13056).
 *
 * When a classic (unmanaged) `gbrain sync` runs with `lastCommit === headCommit`
 * and `sources.chunker_version` lags `chunkerStamp()` (or is unset), this module
 * re-chunks and re-seals eligible live pages directly from canonical DB state
 * instead of falling through to `performFullSync`.
 *
 * Guarantees:
 * - Zero disk reads, zero file imports, zero soft-deletes: DB-only body and
 *   frontmatter edits survive intact with zero spurious `page_versions` rows.
 * - Committed pages absent from the working tree (uncommitted delete / sparse
 *   checkout) and uncommitted `git mv` state are untouched.
 * - Held pages whose canonical DB rows are stale or unsealed are re-chunked
 *   and re-sealed from canonical DB without clearing their holds.
 * - Sealed segmented pages stay opt-in (`gbrain reindex --segmented`); only
 *   unsealed segmented pages are sealed here.
 * - Vectors on unchanged chunks are preserved (`preserveEmbeddings: true`),
 *   and inline re-chunk embedding enforces `sync.cost_gate_min_usd`.
 * - `sources.chunker_version` advances only when every eligible page succeeds
 *   and the run is neither a dry run nor aborted.
 */
import { detectCodeLanguage } from '../../core/chunkers/code.ts';
import { serr, slog } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { embeddingSendBlocked } from '../../core/embedding-disabled.ts';
import { currentEmbeddingPricePerMTok, shouldBlockSync } from '../../core/embedding.ts';
import { estimateCostFromChars } from '../../core/embedding-pricing.ts';
import { noteCommittedProgress } from '../../core/forward-progress.ts';
import { classifyItemFailure } from '../../core/item-failure.ts';
import { buildSegmentedProjection } from '../../core/page-body/projection.ts';
import {
  embeddingWriteTarget,
  installPageProjection,
  preparePageProjection,
  readProjectionSnapshot,
  retryProjectionConflict,
} from '../../core/page-state/projections.ts';
import { PageRevisionConflictError } from '../../core/page-state/types.ts';
import {
  chunkGenerationFilter,
  SAFE_FENCE_CHUNKER_VERSION,
} from '../../core/search/safe-chunks.ts';
import { parseUsdLimit, resolveSpendPosture } from '../../core/spend-posture.ts';
import { writeChunkerVersion } from '../../core/sync-anchor.ts';
import { grammarOnlyDrift } from '../../core/sync-cost-gate.ts';
import { buildPartialResult } from '../../core/sync-lock.ts';
import { formatCodeBreakdown, formatFailedFileList, summarizeFailuresByCode } from '../../core/sync.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { sweepOrphanedRenameSentinels } from './rename-reconcile.ts';
import type { SyncFailedFile } from './sync-run.ts';
import type { UncheckablePath } from './uncheckable.ts';

const CANDIDATE_BATCH_SIZE = 100;
const AUTO_EMBED_PAGE_LIMIT = 100;

interface CandidatePageRow {
  id: number;
  slug: string;
  page_kind: string;
  body_storage: string;
  source_path: string | null;
  fm_file: string | null;
  fm_lang: string | null;
  chunker_version: number | null;
  unsealed: boolean;
  knowledge_revision: string;
  source_incarnation: string;
}

export interface ChunkerUpgradeRechunkSummary {
  readonly pagesAffected: readonly string[];
  readonly chunksCreated: number;
  readonly pendingChars: number;
  readonly dryRunCandidates?: number;
}

export type ChunkerUpgradeRechunkOutcome =
  | { readonly kind: 'done'; readonly result: SyncResult }
  | { readonly kind: 'handoff'; readonly summary: ChunkerUpgradeRechunkSummary };

export interface ChunkerUpgradeRechunkInput {
  sourceId: string;
  storedVersion: string | null;
  currentVersion: string;
  lastCommit: string;
  headCommit: string;
  opts: SyncOpts;
  uncommittedDrift: { added: number; modified: number; deleted: number } | undefined;
  pullFailed: boolean;
  importWorkingTree: boolean;
  workingTreeUncheckable: ReadonlyArray<UncheckablePath>;
  hasIncrementalWork: boolean;
  touchLastSyncAt: () => Promise<void>;
}

const CANDIDATE_SQL = `
  SELECT p.id::int AS id,
         p.slug,
         p.page_kind,
         p.body_storage,
         p.source_path,
         p.frontmatter->>'file' AS fm_file,
         p.frontmatter->>'language' AS fm_lang,
         p.chunker_version::int AS chunker_version,
         (p.text_projection_revision IS DISTINCT FROM p.knowledge_revision) AS unsealed,
         p.knowledge_revision::text AS knowledge_revision,
         s.incarnation::text AS source_incarnation
    FROM pages p
    JOIN sources s ON s.id = p.source_id
   WHERE p.source_id = $1
     AND s.archived IS NOT TRUE
     AND p.deleted_at IS NULL
     AND p.id > $2
     AND (
       (p.page_kind = 'code' AND COALESCE(NULLIF(p.frontmatter->>'file', ''), p.source_path) IS NOT NULL)
       OR (p.body_storage = 'segmented' AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision)
       OR (p.page_kind = 'markdown' AND p.body_storage <> 'segmented' AND (
         p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
         OR COALESCE(p.chunker_version, 0) < ${SAFE_FENCE_CHUNKER_VERSION}
         OR EXISTS (
           SELECT 1
             FROM content_chunks c
            WHERE c.page_id = p.id
              AND (
                c.chunk_source = 'fenced_code'
                OR c.chunk_text LIKE '%\`\`\`%'
                OR c.chunk_text LIKE '%~~~%'
              )
              AND ${chunkGenerationFilter('p', 'c', false)}
         )
       ))
     )
   ORDER BY p.id ASC
   LIMIT $3
`;

function matchesUpgradeScope(row: CandidatePageRow, driftLangs: ReadonlySet<string> | null): boolean {
  if (driftLangs === null) return true;
  if (row.unsealed) return true;
  if (row.body_storage !== 'segmented' && (row.chunker_version ?? 0) < SAFE_FENCE_CHUNKER_VERSION) return true;
  if (row.page_kind !== 'code') return false;
  const codePath = (row.fm_file && row.fm_file.length > 0 ? row.fm_file : row.source_path) ?? '';
  const lang = row.fm_lang && row.fm_lang.length > 0
    ? row.fm_lang
    : (codePath ? detectCodeLanguage(codePath) : null);
  return lang !== null && driftLangs.has(lang);
}

async function listCandidateBatch(
  engine: BrainEngine,
  sourceId: string,
  afterId: number,
  driftLangs: ReadonlySet<string> | null,
): Promise<{ rows: CandidatePageRow[]; nextAfterId: number; done: boolean }> {
  const raw = await engine.executeRaw<CandidatePageRow>(CANDIDATE_SQL, [
    sourceId,
    afterId,
    CANDIDATE_BATCH_SIZE,
  ]);
  const lastId = raw.length > 0 ? Number(raw[raw.length - 1]!.id) : afterId;
  return {
    rows: raw.filter(row => matchesUpgradeScope(row, driftLangs)),
    nextAfterId: lastId,
    done: raw.length < CANDIDATE_BATCH_SIZE,
  };
}

async function countCandidates(
  engine: BrainEngine,
  sourceId: string,
  driftLangs: ReadonlySet<string> | null,
  signal?: AbortSignal,
): Promise<{ count: number; aborted: boolean }> {
  let afterId = 0;
  let total = 0;
  for (;;) {
    if (signal?.aborted) return { count: total, aborted: true };
    const batch = await listCandidateBatch(engine, sourceId, afterId, driftLangs);
    total += batch.rows.length;
    if (batch.done) return { count: total, aborted: false };
    afterId = batch.nextAfterId;
  }
}

async function rechunkInlinePage(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
): Promise<{ chunks: number; rebuilt: boolean; pendingChars: number }> {
  for (let revAttempt = 0; revAttempt < 2; revAttempt++) {
    try {
      return await retryProjectionConflict(async () => {
        const prepared = await readProjectionSnapshot(engine, slug, sourceId, {
          allowUnsealed: true,
          requireLiveSource: true,
        });
        if (!prepared || prepared.snapshot.page.deleted_at) return { chunks: 0, rebuilt: false, pendingChars: 0 };
        if (prepared.pageKind !== 'markdown' && prepared.pageKind !== 'code') {
          return { chunks: 0, rebuilt: false, pendingChars: 0 };
        }
        const projection = await preparePageProjection(prepared);
        await installPageProjection(engine, prepared, projection.chunks, {
          seal: true,
          preserveEmbeddings: true,
          code: projection.code,
        });
        const pending = await engine.countPendingTextChunks(prepared.snapshot.page.id, prepared.embeddingColumn);
        return { chunks: projection.chunks.length, rebuilt: true, pendingChars: pending.chars };
      });
    } catch (error) {
      if (error instanceof PageRevisionConflictError && revAttempt === 0) continue;
      throw error;
    }
  }
  return { chunks: 0, rebuilt: false, pendingChars: 0 };
}

async function sealUnsealedSegmentedPage(
  engine: BrainEngine,
  sourceId: string,
  row: CandidatePageRow,
): Promise<{ chunks: number; rebuilt: boolean; pendingChars: number }> {
  const built = await buildSegmentedProjection(engine, { sourceId, slug: row.slug });
  if (!built.sealed) {
    const current = await engine.readPageSnapshot(row.slug, { sourceId });
    if (!current || current.page.deleted_at) return { chunks: 0, rebuilt: false, pendingChars: 0 };
    if (current.page.text_projection_revision !== current.revision) {
      throw new Error(`Segmented projection for ${row.slug} did not seal`);
    }
    return { chunks: 0, rebuilt: false, pendingChars: 0 };
  }
  await engine.deleteProjectionJob({
    sourceIncarnation: row.source_incarnation,
    slug: row.slug,
    revision: row.knowledge_revision,
  });
  const target = await embeddingWriteTarget(engine);
  const pending = await engine.countPendingTextChunks(row.id, target.column);
  return { chunks: built.chunks, rebuilt: true, pendingChars: pending.chars };
}

export async function shouldDeferRechunkEmbedForCost(
  engine: BrainEngine,
  pendingChars: number,
): Promise<boolean> {
  if (pendingChars <= 0) return false;
  let floorUsd = 0.5;
  try {
    const raw = await engine.getConfig('sync.cost_gate_min_usd');
    floorUsd = parseUsdLimit(raw, 0.5, { allowZero: true });
  } catch {
    floorUsd = 0.5;
  }
  const posture = await resolveSpendPosture(engine);
  const pendingCostUsd = estimateCostFromChars(pendingChars, currentEmbeddingPricePerMTok());
  return shouldBlockSync(pendingCostUsd, floorUsd, 'inline', posture);
}

export async function embedRechunkedPages(
  engine: BrainEngine,
  sourceId: string,
  pagesAffected: readonly string[],
  pendingChars: number,
  opts: Pick<SyncOpts, 'noEmbed' | 'embedDeferred' | 'costApproved' | 'signal'>,
): Promise<{ embedded: number; embedDeferralReason?: SyncResult['embedDeferralReason'] }> {
  if (pagesAffected.length === 0) return { embedded: 0 };
  if (opts.noEmbed || opts.embedDeferred || opts.signal?.aborted) return { embedded: 0 };
  if (await embeddingSendBlocked(engine)) {
    return { embedded: 0 };
  }
  if (pagesAffected.length > AUTO_EMBED_PAGE_LIMIT) {
    slog(`Re-chunked ${pagesAffected.length} page(s). Run 'gbrain embed --stale --source ${sourceId}' to generate embeddings.`);
    return { embedded: 0, embedDeferralReason: 'large_sync' };
  }
  if (pendingChars <= 0) {
    return { embedded: 0 };
  }
  if (!opts.costApproved && await shouldDeferRechunkEmbedForCost(engine, pendingChars)) {
    slog(
      `Re-chunked ${pagesAffected.length} page(s) (~${pendingChars.toLocaleString()} pending chars exceeds sync.cost_gate_min_usd). ` +
      `Run 'gbrain embed --stale --source ${sourceId}' to generate embeddings.`,
    );
    return { embedded: 0, embedDeferralReason: 'large_sync' };
  }
  if (opts.signal?.aborted) return { embedded: 0 };
  try {
    const { runEmbedCore } = await import('../embed.ts');
    await runEmbedCore(engine, {
      slugs: [...pagesAffected],
      sourceId,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (opts.signal?.aborted) return { embedded: 0 };
    return { embedded: pagesAffected.length };
  } catch (e: unknown) {
    const { EmbeddingDimMismatchError } = await import('../embed.ts');
    if (e instanceof EmbeddingDimMismatchError) {
      serr('\n' + e.recipeMessage + '\n');
      serr(`Tip: pass --no-embed to sync without embedding, then`);
      serr(`run 'gbrain embed --stale' after fixing the schema.\n`);
    }
    return { embedded: 0 };
  }
}

/**
 * Re-chunk eligible canonical DB pages when `sources.chunker_version` lags
 * `chunkerStamp()` and `lastCommit === headCommit`. Returns `{ kind: 'done' }`
 * when this pass completes the sync, or `{ kind: 'handoff', summary }` when
 * preflight should continue into the incremental delta for pending working-tree,
 * hold, or metafile work while carrying the canonical re-chunk accounting.
 */
export async function performChunkerUpgradeRechunk(
  engine: BrainEngine,
  input: ChunkerUpgradeRechunkInput,
): Promise<ChunkerUpgradeRechunkOutcome> {
  const {
    sourceId, storedVersion, currentVersion, lastCommit, headCommit, opts,
    uncommittedDrift, pullFailed, importWorkingTree, workingTreeUncheckable,
    hasIncrementalWork, touchLastSyncAt,
  } = input;
  const driftLangs = grammarOnlyDrift(storedVersion, currentVersion);
  const pagesAffected: string[] = [];
  const failures: SyncFailedFile[] = [];
  let chunksCreated = 0;
  let pendingChars = 0;

  const abortedPartial = (): SyncResult => buildPartialResult({
    fromCommit: lastCommit,
    toCommit: lastCommit,
    filesImported: pagesAffected.length,
    pagesAffected,
    chunksCreated,
    added: 0,
    modified: pagesAffected.length,
    deleted: 0,
    renamed: 0,
    reason: 'timeout',
  });

  if (opts.dryRun) {
    const { count: candidateCount, aborted } = await countCandidates(engine, sourceId, driftLangs, opts.signal);
    if (aborted) return { kind: 'done', result: abortedPartial() };
    slog(
      `[sync] chunker_version gate (dry run): stored=${storedVersion ?? 'unset'}, current=${currentVersion}. ` +
      `${candidateCount} canonical page(s) in source '${sourceId}' would be re-chunked without touching disk or page versions.`,
    );
    if (hasIncrementalWork) {
      return {
        kind: 'handoff',
        summary: { pagesAffected: [], chunksCreated: 0, pendingChars: 0, dryRunCandidates: candidateCount },
      };
    }
    return {
      kind: 'done',
      result: {
        status: 'dry_run',
        fromCommit: lastCommit,
        toCommit: headCommit,
        added: 0,
        modified: candidateCount,
        deleted: 0,
        renamed: 0,
        chunksCreated: 0,
        embedded: 0,
        pagesAffected: [],
        ...(uncommittedDrift ? { uncommitted: uncommittedDrift } : {}),
      },
    };
  }

  slog(
    `[sync] chunker_version gate: stored=${storedVersion ?? 'unset'}, current=${currentVersion}. ` +
    `Re-chunking eligible pages from canonical DB (git HEAD unchanged).`,
  );

  let afterId = 0;

  for (;;) {
    if (opts.signal?.aborted) return { kind: 'done', result: abortedPartial() };
    const batch = await listCandidateBatch(engine, sourceId, afterId, driftLangs);
    for (const row of batch.rows) {
      if (opts.signal?.aborted) return { kind: 'done', result: abortedPartial() };
      try {
        const outcome = row.body_storage === 'segmented'
          ? await sealUnsealedSegmentedPage(engine, sourceId, row)
          : await rechunkInlinePage(engine, sourceId, row.slug);
        if (outcome.rebuilt) {
          pagesAffected.push(row.slug);
          chunksCreated += outcome.chunks;
          pendingChars += outcome.pendingChars;
          noteCommittedProgress();
        }
      } catch (error) {
        const classified = classifyItemFailure(error);
        if (classified.scope !== 'item') throw error;
        failures.push({
          path: row.source_path ?? row.slug,
          error: classified.message,
          code: classified.code,
        });
      }
    }
    if (batch.done) break;
    afterId = batch.nextAfterId;
  }

  if (opts.signal?.aborted) return { kind: 'done', result: abortedPartial() };

  if (failures.length > 0) {
    const failureCodes = summarizeFailuresByCode(failures);
    serr(
      `[sync] chunker_version re-chunk blocked: ${failures.length} page(s) failed (${formatCodeBreakdown(failureCodes)}); ` +
      `chunker_version stays at ${storedVersion ?? 'unset'} so the next sync retries.`,
    );
    serr(formatFailedFileList(failures));
    return {
      kind: 'done',
      result: {
        status: 'blocked_by_failures',
        fromCommit: lastCommit,
        toCommit: headCommit,
        added: 0,
        modified: pagesAffected.length,
        deleted: 0,
        renamed: 0,
        chunksCreated,
        embedded: 0,
        pagesAffected,
        failedFiles: failures.length,
        failureCodes,
        ...(uncommittedDrift ? { uncommitted: uncommittedDrift } : {}),
      },
    };
  }

  if (hasIncrementalWork) {
    if (opts.signal?.aborted) return { kind: 'done', result: abortedPartial() };
    await writeChunkerVersion(engine, opts.sourceId, currentVersion);
    return {
      kind: 'handoff',
      summary: { pagesAffected, chunksCreated, pendingChars },
    };
  }

  const embedOutcome = await embedRechunkedPages(engine, sourceId, pagesAffected, pendingChars, opts);
  if (opts.signal?.aborted) return { kind: 'done', result: abortedPartial() };

  await writeChunkerVersion(engine, opts.sourceId, currentVersion);
  await engine.setConfig('sync.last_run', new Date().toISOString());
  await sweepOrphanedRenameSentinels(engine, sourceId);

  if (pullFailed) {
    serr(
      `[sync] git pull failed after canonical re-chunk — reporting partial; ` +
      `sync anchor unchanged at ${lastCommit.slice(0, 8)}.`,
    );
    return {
      kind: 'done',
      result: buildPartialResult({
        fromCommit: lastCommit,
        toCommit: lastCommit,
        filesImported: pagesAffected.length,
        pagesAffected,
        chunksCreated,
        added: 0,
        modified: pagesAffected.length,
        deleted: 0,
        renamed: 0,
        reason: 'pull_failed',
      }),
    };
  }

  if (importWorkingTree && workingTreeUncheckable.length > 0) {
    serr(
      `[sync] ${workingTreeUncheckable.length} working-tree path(s) could not be checked after canonical re-chunk — ` +
      `reporting partial; sync state unchanged at ${lastCommit.slice(0, 8)}.`,
    );
    return {
      kind: 'done',
      result: buildPartialResult({
        fromCommit: lastCommit,
        toCommit: lastCommit,
        filesImported: pagesAffected.length,
        pagesAffected,
        chunksCreated,
        added: 0,
        modified: pagesAffected.length,
        deleted: 0,
        renamed: 0,
        reason: 'unreadable_paths',
      }),
    };
  }

  await touchLastSyncAt();

  return {
    kind: 'done',
    result: {
      status: 'synced',
      fromCommit: lastCommit,
      toCommit: headCommit,
      added: 0,
      modified: pagesAffected.length,
      deleted: 0,
      renamed: 0,
      chunksCreated,
      embedded: embedOutcome.embedded,
      pagesAffected,
      ...(uncommittedDrift ? { uncommitted: uncommittedDrift } : {}),
      ...(embedOutcome.embedDeferralReason ? { embedDeferralReason: embedOutcome.embedDeferralReason } : {}),
    },
  };
}
