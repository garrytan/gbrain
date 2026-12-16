/**
 * `gbrain repair chunk-fts [--batch-size <n>] [--apply | --dry-run] [--json]`
 *
 * Operator-facing preview and online resumable builder/reconciler for the
 * Postgres `chunk_fts` projection (OREGON-281393 PR D1 / GST-7032 + GST-2558).
 * Dry-run by default: prints status, storage accounting, index mode/validity,
 * privileges, and sampled parity drift without mutating the database.
 */
import type { BrainEngine } from '../core/engine.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { isPostgresChunkFtsEngine } from '../core/search/chunk-fts-config.ts';
import {
  CHUNK_FTS_DEFAULT_BATCH_SIZE,
  CHUNK_FTS_MAX_BATCH_SIZE,
  buildChunkFtsProjection,
  inspectChunkFtsStatus,
} from '../core/postgres-engine/chunk-fts-builder.ts';

export interface RepairChunkFtsOpts {
  apply: boolean;
  json: boolean;
  batchSize?: number;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export async function runRepairChunkFtsCommand(engine: BrainEngine, opts: RepairChunkFtsOpts): Promise<void> {
  if (!isPostgresChunkFtsEngine(engine)) {
    const out = {
      kind: 'chunk-fts',
      mode: opts.apply ? 'apply' : 'preview',
      status: 'skipped',
      reason: 'not_postgres',
      message: 'chunk_fts is a Postgres-only projection; PGLite uses content_chunks.search_vector directly.',
    };
    if (opts.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.message);
    return;
  }

  const batchSize = opts.batchSize ?? CHUNK_FTS_DEFAULT_BATCH_SIZE;
  if (!opts.apply) {
    const status = await inspectChunkFtsStatus(engine);
    const driftUnverified = status.tableExists && status.state === 'ready' && status.sampledDrift === null;
    const needsWork = !status.tableExists
      || status.state !== 'ready'
      || !status.indexValid
      || (status.sampledDrift !== null && status.sampledDrift.total > 0)
      || (status.indexMode === 'gin_only' && status.btreeGinInstalled);
    const out = {
      kind: 'chunk-fts',
      mode: 'preview',
      needs_apply: needsWork,
      batch_size: batchSize,
      max_batch_size: CHUNK_FTS_MAX_BATCH_SIZE,
      status,
      ...(needsWork ? { next: ['gbrain', 'repair', 'chunk-fts', '--apply'] } : {}),
    };
    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`chunk-fts preview (Postgres): state=${status.state} use_chunk_fts=${status.useChunkFts} index=${status.indexMode ?? 'none'} valid=${status.indexValid} btree_gin=${status.btreeGinInstalled}`);
    console.log(`  rows: source_indexed=${status.sourceChunksCount} projection=${status.projectionRowsCount ?? 'unreadable'} cursor=${status.backfillCursor}`);
    if (status.storageBytes) {
      const s = status.storageBytes;
      console.log(`  storage: total=${fmtBytes(s.totalBytes)} (heap=${fmtBytes(s.heapBytes)}, toast=${fmtBytes(s.toastBytes)}, index=${fmtBytes(s.indexBytes)})`);
    }
    if (status.sampledDrift) {
      const d = status.sampledDrift;
      console.log(`  sampled_drift: total=${d.total} (missing=${d.missing}, drifted=${d.drifted}, null_vector=${d.nullVector})`);
    }
    if (!status.selectable || (status.rlsActive && !status.rlsReadable)) {
      // chunk-visibility-ok: diagnostic CLI message, not a SQL statement
      console.log('  warning: current database role cannot SELECT from chunk_fts (missing GRANT or RLS policy); keyword search falls back to content_chunks.');
    }
    if (needsWork) {
      console.log('Run `gbrain repair chunk-fts --apply` to backfill, reconcile, build idx_chunk_fts_l8b online, and activate chunk_fts.');
    } else if (driftUnverified) {
      console.log('chunk_fts projection is ready, but drift sampling did not complete (role permissions or timeout); inspect privileges or retry.');
    } else {
      console.log('chunk_fts projection is ready with zero sampled drift.');
    }
    return;
  }

  const result = await buildChunkFtsProjection(engine, {
    batchSize,
    onProgress: opts.json ? undefined : (msg) => console.error(`[chunk-fts] ${msg}`),
  });
  const after = await inspectChunkFtsStatus(engine);
  if (result.status !== 'ready') setCliExitVerdict(1);

  const out = {
    kind: 'chunk-fts',
    mode: 'apply',
    result,
    after,
  };
  if (opts.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`chunk-fts apply: status=${result.status} index_mode=${result.indexMode ?? 'none'} index=${result.indexOutcome} direct_conn=${result.directConnectionUsed} duration_ms=${result.durationMs}`);
  console.log(`  backfill: batches=${result.backfillBatches} inserted=${result.backfillInserted} cursor=${result.backfillCursor}`);
  console.log(`  reconcile: passes=${result.reconcilePasses} inserted=${result.reconcileInserted} updated=${result.reconcileUpdated} deleted=${result.reconcileDeleted} remaining_drift=${result.remainingDrift}`);
  if (after.storageBytes) {
    const s = after.storageBytes;
    console.log(`  storage: total=${fmtBytes(s.totalBytes)} (heap=${fmtBytes(s.heapBytes)}, toast=${fmtBytes(s.toastBytes)}, index=${fmtBytes(s.indexBytes)})`);
  }
  for (const w of result.warnings) console.log(`  warning: ${w}`);
}
