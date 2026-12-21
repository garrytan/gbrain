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
 * - Vectors on unchanged chunks are preserved (`preserveEmbeddings: true`).
 * - `sources.chunker_version` advances only when every eligible page succeeds
 *   and the run is neither a dry run nor aborted.
 */
import { detectCodeLanguage } from '../../core/chunkers/code.ts';
import { serr, slog } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { embeddingSendBlocked } from '../../core/embedding-disabled.ts';
import { noteCommittedProgress } from '../../core/forward-progress.ts';
import { classifyItemFailure } from '../../core/item-failure.ts';
import { buildSegmentedProjection } from '../../core/page-body/projection.ts';
import { runSegmentedRechunk } from '../../core/page-body/rechunk.ts';
import {
  installPageProjection,
  preparePageProjection,
  readProjectionSnapshot,
  retryProjectionConflict,
} from '../../core/page-state/projections.ts';
import { PageRevisionConflictError } from '../../core/page-state/types.ts';
import {
  chunkGenerationFilter,
  SAFE_FENCE_CHUNKER_VERSION,
  SEGMENTED_CHUNKER_VERSION,
} from '../../core/search/safe-chunks.ts';
import { writeChunkerVersion } from '../../core/sync-anchor.ts';
import { grammarOnlyDrift } from '../../core/sync-cost-gate.ts';
import { buildPartialResult } from '../../core/sync-lock.ts';
import { formatCodeBreakdown, summarizeFailuresByCode } from '../../core/sync.ts';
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
       p.page_kind = 'code'
       OR (p.body_storage = 'segmented' AND (
         p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
         OR COALESCE(p.chunker_version, 0) < ${SEGMENTED_CHUNKER_VERSION}
       ))
       OR (p.page_kind = 'markdown' AND p.body_storage <> 'segmented' AND (
         p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
         OR COALESCE(p.chunker_version, 0) < ${SAFE_FENCE_CHUNKER_VERSION}
         OR COALESCE(p.compiled_truth, '') LIKE '%\`\`\`%'
         OR COALESCE(p.compiled_truth, '') LIKE '%~~~%'
         OR COALESCE(p.timeline, '') LIKE '%\`\`\`%'
         OR COALESCE(p.timeline, '') LIKE '%~~~%'
         OR EXISTS (
           SELECT 1
             FROM content_chunks c
            WHERE c.page_id = p.id
              AND c.chunk_source = 'fenced_code'
              AND ${chunkGenerationFilter('p', 'c')}
         )
       ))
     )
   ORDER BY p.id ASC
   LIMIT $3
`;

function matchesUpgradeScope(row: CandidatePageRow, driftLangs: ReadonlySet<string> | null): boolean {
  if (row.page_kind !== 'code' || driftLangs === null) return true;
  if (row.unsealed || (row.chunker_version ?? 0) < SAFE_FENCE_CHUNKER_VERSION) return true;
  const codePath = row.fm_file ?? row.source_path ?? '';
  const lang = row.fm_lang && row.fm_lang.length > 0
    ? row.fm_lang
    : (codePath ? detectCodeLanguage(codePath) : null);
  return lang === null || driftLangs.has(lang);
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
): Promise<number> {
  let afterId = 0;
  let total = 0;
  for (;;) {
    const batch = await listCandidateBatch(engine, sourceId, afterId, driftLangs);
    total += batch.rows.length;
    if (batch.done) return total;
    afterId = batch.nextAfterId;
  }
}

async function rechunkInlinePage(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
): Promise<{ chunks: number; rebuilt: boolean }> {
  for (let revAttempt = 0; revAttempt < 2; revAttempt++) {
    try {
      return await retryProjectionConflict(async () => {
        const prepared = await readProjectionSnapshot(engine, slug, sourceId, {
          allowUnsealed: true,
          requireLiveSource: true,
        });
        if (!prepared || prepared.snapshot.page.deleted_at) return { chunks: 0, rebuilt: false };
        if (prepared.pageKind !== 'markdown' && prepared.pageKind !== 'code') {
          return { chunks: 0, rebuilt: false };
        }
        const projection = await preparePageProjection(prepared);
        await installPageProjection(engine, prepared, projection.chunks, {
          seal: true,
          preserveEmbeddings: true,
          code: projection.code,
        });
        return { chunks: projection.chunks.length, rebuilt: true };
      });
    } catch (error) {
      if (error instanceof PageRevisionConflictError && revAttempt === 0) continue;
      throw error;
    }
  }
  return { chunks: 0, rebuilt: false };
}

async function rechunkSegmentedPage(
  engine: BrainEngine,
  sourceId: string,
  row: CandidatePageRow,
): Promise<{ chunks: number; rebuilt: boolean }> {
  let chunks = 0;
  let rebuilt = false;
  if (row.unsealed) {
    const built = await buildSegmentedProjection(engine, { sourceId, slug: row.slug });
    if (!built.sealed) {
      const current = await engine.readPageSnapshot(row.slug, { sourceId });
      if (!current || current.page.deleted_at) return { chunks: 0, rebuilt: false };
      if (current.page.text_projection_revision !== current.revision) {
        throw new Error(`Segmented projection for ${row.slug} did not seal`);
      }
    } else {
      await engine.deleteProjectionJob({
        sourceIncarnation: row.source_incarnation,
        slug: row.slug,
        revision: row.knowledge_revision,
      });
      chunks += built.chunks;
      rebuilt = true;
    }
  }
  if ((row.chunker_version ?? 0) < SEGMENTED_CHUNKER_VERSION) {
    const receipt = await runSegmentedRechunk(engine, { sourceId, slug: row.slug, apply: true });
    for (const page of receipt.pages) {
      if (page.state === 'failed' || page.state === 'moved') {
        throw new Error(page.reason ?? `Segmented rechunk ${page.state} for ${row.slug}`);
      }
      if (page.state === 'rechunked') {
        chunks += page.chunks_after;
        rebuilt = true;
      }
    }
  }
  return { chunks, rebuilt };
}

async function embedRechunkedPages(
  engine: BrainEngine,
  sourceId: string,
  pagesAffected: readonly string[],
  noEmbed: boolean,
): Promise<{ embedded: number; embedDeferralReason?: SyncResult['embedDeferralReason'] }> {
  if (pagesAffected.length === 0) return { embedded: 0 };
  if (noEmbed) return { embedded: 0 };
  if (await embeddingSendBlocked(engine)) {
    return { embedded: 0, embedDeferralReason: 'no_embedding' };
  }
  if (pagesAffected.length > AUTO_EMBED_PAGE_LIMIT) {
    slog(`Re-chunked ${pagesAffected.length} page(s). Run 'gbrain embed --stale --source ${sourceId}' to generate embeddings.`);
    return { embedded: 0, embedDeferralReason: 'large_sync' };
  }
  try {
    const { runEmbedCore } = await import('../embed.ts');
    await runEmbedCore(engine, { slugs: [...pagesAffected], sourceId });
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
 * `chunkerStamp()` and `lastCommit === headCommit`. Returns a finished
 * `SyncResult` when this pass completes the sync, or `null` when preflight
 * should continue into the incremental delta for pending working-tree, hold,
 * or metafile work.
 */
export async function performChunkerUpgradeRechunk(
  engine: BrainEngine,
  input: ChunkerUpgradeRechunkInput,
): Promise<SyncResult | null> {
  const {
    sourceId, storedVersion, currentVersion, lastCommit, headCommit, opts,
    uncommittedDrift, pullFailed, importWorkingTree, workingTreeUncheckable,
    hasIncrementalWork, touchLastSyncAt,
  } = input;
  const driftLangs = grammarOnlyDrift(storedVersion, currentVersion);

  if (opts.dryRun) {
    const candidateCount = await countCandidates(engine, sourceId, driftLangs);
    slog(
      `[sync] chunker_version gate (dry run): stored=${storedVersion ?? 'unset'}, current=${currentVersion}. ` +
      `${candidateCount} canonical page(s) in source '${sourceId}' would be re-chunked without touching disk or page versions.`,
    );
    if (hasIncrementalWork) return null;
    return {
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
    };
  }

  slog(
    `[sync] chunker_version gate: stored=${storedVersion ?? 'unset'}, current=${currentVersion}. ` +
    `Re-chunking eligible pages from canonical DB (git HEAD unchanged).`,
  );

  const pagesAffected: string[] = [];
  const failures: SyncFailedFile[] = [];
  let chunksCreated = 0;
  let afterId = 0;

  for (;;) {
    const batch = await listCandidateBatch(engine, sourceId, afterId, driftLangs);
    for (const row of batch.rows) {
      if (opts.signal?.aborted) {
        return buildPartialResult({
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
      }
      try {
        const outcome = row.body_storage === 'segmented'
          ? await rechunkSegmentedPage(engine, sourceId, row)
          : await rechunkInlinePage(engine, sourceId, row.slug);
        if (outcome.rebuilt) {
          pagesAffected.push(row.slug);
          chunksCreated += outcome.chunks;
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

  if (failures.length > 0) {
    const failureCodes = summarizeFailuresByCode(failures);
    serr(
      `[sync] chunker_version re-chunk blocked: ${failures.length} page(s) failed (${formatCodeBreakdown(failureCodes)}); ` +
      `chunker_version stays at ${storedVersion ?? 'unset'} so the next sync retries.`,
    );
    return {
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
    };
  }

  const embedOutcome = await embedRechunkedPages(engine, sourceId, pagesAffected, opts.noEmbed === true);

  if (hasIncrementalWork) return null;

  await writeChunkerVersion(engine, opts.sourceId, currentVersion);
  await engine.setConfig('sync.last_run', new Date().toISOString());
  await sweepOrphanedRenameSentinels(engine, sourceId);

  if (pullFailed) {
    serr(
      `[sync] git pull failed after canonical re-chunk — reporting partial; ` +
      `sync anchor unchanged at ${lastCommit.slice(0, 8)}.`,
    );
    return buildPartialResult({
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
    });
  }

  if (importWorkingTree && workingTreeUncheckable.length > 0) {
    serr(
      `[sync] ${workingTreeUncheckable.length} working-tree path(s) could not be checked after canonical re-chunk — ` +
      `reporting partial; sync state unchanged at ${lastCommit.slice(0, 8)}.`,
    );
    return buildPartialResult({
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
    });
  }

  await touchLastSyncAt();

  return {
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
  };
}
