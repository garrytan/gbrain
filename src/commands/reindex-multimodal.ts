/**
 * v0.36 Phase 3 — `gbrain reindex --multimodal` sweep.
 *
 * Walks `content_chunks` where `embedding_multimodal IS NULL`, batches
 * through `embedMultimodalSafe` (partial-failure-aware from Commit 0), and
 * persists the new vectors.
 *
 * Wired patterns:
 *   - D7: acquires `gbrain-reindex-multimodal` writer lock via
 *     `tryAcquireDbLock` so a concurrent autopilot embed phase can't
 *     double-spend Voyage budget on the same chunks.
 *   - D20 phase 2: builds the HNSW partial index AFTER bulk load completes
 *     (pgvector best practice — per-row index maintenance during bulk
 *     ingest is 2-3x slower than post-load build).
 *   - D23-#2: prompts at completion to flip search.unified_multimodal=true
 *     when full coverage is reached (TTY-only; non-TTY prints hint and
 *     does NOT auto-flip).
 *   - Cost prompt: 10-second Ctrl-C grace window via the v0.32.7
 *     post-upgrade-reembed primitive shape.
 *
 * Not extracted as shared reindex-core in this commit (D10): the existing
 * `gbrain reindex --markdown` walks markdown pages and re-imports via
 * importFromFile; this walks content_chunks and re-embeds via the gateway.
 * The patterns rhyme but the cores diverge enough that extraction would
 * balloon the diff. D10 is filed as a follow-up TODO.
 */

import type { BrainEngine } from '../core/engine.ts';
import { tryAcquireDbLock } from '../core/db-lock.ts';
import type { DbLockHandle } from '../core/db-lock.ts';
import { sqlQueryForEngine } from '../core/sql-query.ts';
import { embedMultimodalSafe } from '../core/ai/gateway.ts';
import { createProgress } from '../core/progress.ts';
import { isInteractive } from '../core/interaction.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import { EmbedSkipMarkedError, sendUnmarkedPages } from '../core/embed-skip-guard.ts';
import { gbrainPath } from '../core/config.ts';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
// v0.41.15.0 (T9, D9): per-chunk UPDATE workers within each batch.
import { runSlidingPool } from '../core/worker-pool.ts';
import { resolveWorkersWithClamp } from '../core/sync-concurrency.ts';

const LOCK_ID = 'gbrain-reindex-multimodal';
const BATCH_SIZE = 32; // Voyage cap
const CHECKPOINT_FILE = 'reindex-multimodal-checkpoint.json';

export interface ReindexMultimodalOpts {
  limit?: number;
  dryRun?: boolean;
  costEstimate?: boolean;
  noEmbed?: boolean;
  json?: boolean;
  /** Skip the 10s cost-grace window (CI / cron). */
  yes?: boolean;
  /**
   * v0.41.15.0 (T9, D9): in-process parallel UPDATE workers for the
   * per-chunk write loop inside each batch. The outer batch loop stays
   * serial (each batch is one Voyage round-trip); the inner write loop
   * benefits from concurrent UPDATEs on Postgres. PGLite clamps to 1.
   * Default 1 (back-compat). Recommended 4-8.
   */
  workers?: number;
}

export interface ReindexMultimodalResult {
  pending_before: number;
  pending_after: number;
  reembedded: number;
  failed: number;
  dry_run: boolean;
  cost_usd_estimate: number;
  unified_flag_prompted: boolean;
}

/**
 * Entry point for `gbrain reindex --multimodal`.
 */
export async function runReindexMultimodal(
  engine: BrainEngine,
  opts: ReindexMultimodalOpts,
): Promise<ReindexMultimodalResult> {
  const { assertBrainEmbeddingEnabled } = await import('../core/embedding-dim-check.ts');
  if (!opts.noEmbed && !opts.costEstimate) await assertBrainEmbeddingEnabled(engine);
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('reindex_multimodal', 0);

  // T11 (D12): preflight the multimodal model+dim before any DB work.
  // Mirrors T6's text-side preflight contract: if the configured multimodal
  // model can't produce a dim that matches the schema column, fail loud
  // here with a paste-ready hint rather than mid-reindex with a vector(N)
  // INSERT error.
  try {
    const { loadConfig } = await import('../core/config.ts');
    const cfg = loadConfig();
    const multimodalModel = cfg?.embedding_multimodal_model;
    if (multimodalModel) {
      const { resolveSchemaMultimodalDim } = await import('../core/embedding-dim-check.ts');
      const pre = resolveSchemaMultimodalDim({
        embedding_multimodal_model: multimodalModel,
      });
      if (!pre.ok) {
        progress.finish();
        throw new Error(
          `Refusing to reindex: ${pre.error}\n` +
          `Fix with \`gbrain config set embedding_multimodal_model <provider>:<model>\`.`,
        );
      }
    }
  } catch (e) {
    // Re-throw if it's the preflight refusal; suppress only when loadConfig fails.
    if (e instanceof Error && /Refusing to reindex/.test(e.message)) throw e;
  }

  const sql = sqlQueryForEngine(engine);

  // Count pending chunks: no multimodal vector yet, on a live page without `embed_skip` (#13533).
  const pendingRows = await sql`
    SELECT COUNT(*)::text AS count, COALESCE(SUM(LENGTH(cc.chunk_text)), 0)::text AS chars
    FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
    WHERE cc.embedding_multimodal IS NULL AND p.deleted_at IS NULL AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')
  `;
  const pendingBefore = parseInt(String(pendingRows[0]?.count ?? '0'), 10);

  // Cost estimate (Voyage multimodal-3 is $0.18 / 1M tokens; ~3.5 chars/token).
  // We estimate based on chunk_text length per row.
  const totalChars = parseInt(String(pendingRows[0]?.chars ?? '0'), 10);
  const estimatedTokens = totalChars / 3.5;
  const costUsdEstimate = (estimatedTokens / 1_000_000) * 0.18;

  if (opts.costEstimate) {
    progress.finish();
    return {
      pending_before: pendingBefore,
      pending_after: pendingBefore,
      reembedded: 0,
      failed: 0,
      dry_run: true,
      cost_usd_estimate: costUsdEstimate,
      unified_flag_prompted: false,
    };
  }

  if (opts.dryRun) {
    progress.finish();
    return {
      pending_before: pendingBefore,
      pending_after: pendingBefore,
      reembedded: 0,
      failed: 0,
      dry_run: true,
      cost_usd_estimate: costUsdEstimate,
      unified_flag_prompted: false,
    };
  }

  if (pendingBefore === 0) {
    progress.finish();
    return {
      pending_before: 0,
      pending_after: 0,
      reembedded: 0,
      failed: 0,
      dry_run: false,
      cost_usd_estimate: 0,
      unified_flag_prompted: false,
    };
  }

  // GBRAIN_NO_REEMBED bypass (CI / cron / opt-out).
  if (process.env.GBRAIN_NO_REEMBED === '1') {
    process.stderr.write(
      `[reindex-multimodal] skipping: GBRAIN_NO_REEMBED=1. ` +
      `Pending: ${pendingBefore} chunks (~$${costUsdEstimate.toFixed(2)}).\n`,
    );
    progress.finish();
    return {
      pending_before: pendingBefore,
      pending_after: pendingBefore,
      reembedded: 0,
      failed: 0,
      dry_run: true,
      cost_usd_estimate: costUsdEstimate,
      unified_flag_prompted: false,
    };
  }

  // Cost grace window for a human at a terminal. Unattended runs keep
  // proceeding (A4 "no silent flip": CI / cron sweeps ran non-interactively
  // before the consent wave) and say what they spend on stderr.
  if (!opts.yes && !isInteractive()) {
    process.stderr.write(
      `[reindex-multimodal] unattended run: re-embedding ~${pendingBefore} chunks via voyage:voyage-multimodal-3, est. ~$${costUsdEstimate.toFixed(2)}. `
      + 'Set GBRAIN_NO_REEMBED=1 to skip, or --cost-estimate to preview only.\n',
    );
  }
  if (!opts.yes && isInteractive()) {
    const minutes = Math.ceil((pendingBefore / BATCH_SIZE) * 0.5 / 60); // ~0.5s per batch
    process.stderr.write(
      `Will re-embed ~${pendingBefore} chunks via voyage:voyage-multimodal-3, ` +
      `est. ~$${costUsdEstimate.toFixed(2)}, ~${minutes}min. ` +
      `Press Ctrl-C within 10s to abort.\n`,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 10_000));
  }

  // D7 lock acquisition. TTL of 6 hours covers a 100K-chunk reindex even
  // at slow Voyage cadence; supervisor renewal is a follow-up.
  const lockHandle: DbLockHandle | null = await tryAcquireDbLock(engine, LOCK_ID, 360);
  if (!lockHandle) {
    progress.finish();
    throw new Error(
      `LOCK_HELD: another gbrain-reindex-multimodal process is already running. ` +
      `If the prior run crashed, the lock auto-releases after its TTL (6h).`,
    );
  }

  let reembedded = 0;
  let failed = 0;
  // Resume from checkpoint if one exists.
  const checkpointPath = gbrainPath(CHECKPOINT_FILE);
  const completedIds = loadCheckpoint(checkpointPath);

  try {
    let lastId = 0;
    let processed = 0;
    while (true) {
      if (opts.limit && processed >= opts.limit) break;

      // Fetch next batch of pending chunks.
      const batchSize = opts.limit
        ? Math.min(BATCH_SIZE, opts.limit - processed)
        : BATCH_SIZE;
      const rows = await sql`
        SELECT cc.id::text AS id, p.source_id, p.slug, cc.chunk_text
        FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
        WHERE cc.embedding_multimodal IS NULL AND p.deleted_at IS NULL AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')
          AND cc.id > ${lastId}
        ORDER BY cc.id
        LIMIT ${batchSize}
      `;
      if (rows.length === 0) break;

      const items = rows.map(r => ({
        id: parseInt(String(r.id), 10),
        source_id: String(r.source_id),
        slug: String(r.slug),
        text: String(r.chunk_text ?? ''),
      })).filter(r => !completedIds.has(r.id));

      if (items.length === 0) {
        lastId = parseInt(String(rows[rows.length - 1].id), 10);
        continue;
      }

      // D23-#7 batched: embedMultimodalSafe returns parallel arrays with
      // failed_indices surfaced. We persist what succeeded and log what
      // failed for the next run to retry.
      if (!opts.noEmbed) {
        await assertBrainEmbeddingEnabled(engine);
        const result = await sendUnmarkedPages(engine, items, () => embedMultimodalSafe(
          items.map(it => ({ kind: 'text' as const, text: it.text })),
          { inputType: 'document' },
        )).catch(error => {
          if (error instanceof EmbedSkipMarkedError) return null;
          throw error;
        });
        // A page of this batch was marked since the read; read the batch again without it.
        if (!result) continue;
        // v0.41.15.0 (T9): per-chunk UPDATE loop wrapped in the sliding
        // pool. JS single-threaded event loop makes reembedded++ /
        // failed++ / completedIds.add atomic; the workers race only on
        // the DB UPDATE round-trip, which is exactly the parallelism
        // win on Postgres.
        const writersResolved = resolveWorkersWithClamp(
          engine,
          opts.workers,
          'reindex-multimodal',
          items.length,
        );
        await runSlidingPool({
          items,
          workers: writersResolved.workers,
          failureLabel: (it) => String(it.id),
          onItem: async (item, i) => {
            const vec = result.embeddings[i];
            if (vec) {
              const vecLiteral = `[${Array.from(vec).join(',')}]`;
              await sql`
                UPDATE content_chunks
                SET embedding_multimodal = ${vecLiteral}::vector
                WHERE id = ${item.id}
              `;
              reembedded++;
              completedIds.add(item.id);
            } else {
              failed++;
            }
          },
        });
      }

      processed += items.length;
      lastId = items[items.length - 1].id;
      saveCheckpoint(checkpointPath, completedIds);
      progress.tick();
    }
  } finally {
    await lockHandle.release().catch(() => {});
    progress.finish();
  }

  // D23-#2 auto-flip prompt at completion.
  const pendingAfterRows = await sql`
    SELECT COUNT(*)::text AS count
    FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
    WHERE cc.embedding_multimodal IS NULL AND p.deleted_at IS NULL AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')
  `;
  const pendingAfter = parseInt(String(pendingAfterRows[0]?.count ?? '0'), 10);
  let unifiedFlagPrompted = false;

  if (pendingAfter === 0 && reembedded > 0) {
    const currentFlag = await engine.getConfig('search.unified_multimodal').catch(() => null);
    if (currentFlag !== 'true' && currentFlag !== '1') {
      if (process.stdout.isTTY) {
        process.stderr.write(
          `\n[reindex-multimodal] Coverage now 100%. ` +
          `Run \`gbrain config set search.unified_multimodal true\` to route all queries ` +
          `through the unified column.\n`,
        );
        unifiedFlagPrompted = true;
      } else {
        process.stderr.write(
          `[reindex-multimodal] Coverage now 100%. ` +
          `gbrain config set search.unified_multimodal true\n`,
        );
        unifiedFlagPrompted = true;
      }
    }
  }

  // Clear checkpoint on full completion.
  if (pendingAfter === 0) {
    try { writeFileSync(checkpointPath, '{}\n'); } catch { /* ignore */ }
  }

  return {
    pending_before: pendingBefore,
    pending_after: pendingAfter,
    reembedded,
    failed,
    dry_run: false,
    cost_usd_estimate: costUsdEstimate,
    unified_flag_prompted: unifiedFlagPrompted,
  };
}

function loadCheckpoint(path: string): Set<number> {
  try {
    if (!existsSync(path)) return new Set();
    const raw = readFileSync(path, 'utf-8');
    const data = JSON.parse(raw) as { completedIds?: number[] };
    return new Set((data.completedIds ?? []).filter(n => Number.isFinite(n)));
  } catch {
    return new Set();
  }
}

function saveCheckpoint(path: string, completedIds: Set<number>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const payload = JSON.stringify({ completedIds: Array.from(completedIds) }, null, 2);
    writeFileSync(path, payload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[reindex-multimodal] checkpoint save failed: ${msg}\n`);
  }
}
