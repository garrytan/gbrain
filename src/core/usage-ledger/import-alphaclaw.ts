/**
 * Idempotent WAL-snapshot importer for AlphaClaw's local SQLite usage.db.
 *
 * Adapted for AlphaClaw's usage_events / tool_events SQLite table layout
 * (MIT License, Copyright (c) chrysb and contributors).
 *
 * Guarantees:
 *   1. Consistent online snapshot via SQLite VACUUM INTO into a 0700 temp dir
 *      (cleaned up in finally), falling back only to a single-transaction
 *      read-only SQLite snapshot read (never independent file copies).
 *   2. Stable (source_db_id, source_row_id) deduplication against live spool
 *      ingestion AND high-water mark fast skip via import_watermarks.
 *   3. Legacy cache detection: rows before --legacy-cache-before-ms with zero
 *      cache counters (or rows missing/nulling cache columns) import with
 *      cache_read_tokens: null, cache_write_tokens: null,
 *      cache_status: "unknown-legacy".
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveClient, ensureSecureFileMode, parseAgentAndSource } from './paths.ts';
import { ingestRecordsIntoDb, mapSqliteError, withUsageLedger } from './store.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_PRICING_VERSION,
  UsageLedgerError,
  type CacheStatus,
  type ToolEventRecord,
  type UsageEventRecord,
  type UsageLedgerPathOptions,
} from './types.ts';

export interface ImportAlphaClawOptions extends UsageLedgerPathOptions {
  sourceDbId: string;
  legacyCacheBeforeMs?: number;
  nowMs?: number;
}

export interface ImportAlphaClawResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  import: {
    source_db_id: string;
    usage_events: {
      inserted: number;
      deduplicated: number;
      skipped_by_watermark: number;
      unknown_legacy_marked: number;
      high_water_mark: number;
    };
    tool_events: {
      inserted: number;
      deduplicated: number;
      skipped_by_watermark: number;
      high_water_mark: number;
    };
    inserted: number;
    deduplicated: number;
  };
}

const SAFE_SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

interface ConsistentSourceHandle {
  db: Database;
  inReadTx: boolean;
}

function openConsistentSourceSnapshot(sourceDbPath: string, tempDir: string): ConsistentSourceHandle {
  const snapPath = join(tempDir, 'snapshot.sqlite');
  let src: Database | null = null;
  try {
    src = new Database(sourceDbPath, { readonly: true });
    src.exec('PRAGMA busy_timeout = 5000;');
    const escaped = snapPath.replace(/'/g, "''");
    src.exec(`VACUUM INTO '${escaped}';`);
    src.close();
    src = null;
    ensureSecureFileMode(snapPath);
    return { db: new Database(snapPath, { readonly: true }), inReadTx: false };
  } catch (err) {
    if (src) {
      try { src.close(); } catch { /* closing failed handle */ }
      src = null;
    }
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    if (msg.includes('sqlite_busy') || msg.includes('locked')) {
      throw mapSqliteError(err, 'import-alphaclaw snapshot');
    }
    // Fallback: open source read-only in ONE SQLite read transaction (WAL MVCC
    // snapshot consistency). Never copy live main/-wal/-shm files independently.
    try {
      const ro = new Database(sourceDbPath, { readonly: true });
      ro.exec('PRAGMA busy_timeout = 5000;');
      ro.exec('BEGIN DEFERRED;');
      return { db: ro, inReadTx: true };
    } catch (txErr) {
      throw mapSqliteError(txErr, 'import-alphaclaw snapshot');
    }
  }
}

function tableColumns(db: Database, tableName: string): Set<string> | null {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = $name")
    .get({ $name: tableName }) as { name: string } | null;
  if (!exists) return null;
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function getWatermark(db: Database, sourceDbId: string, tableName: string): number {
  const row = db
    .prepare('SELECT last_row_id FROM import_watermarks WHERE source_db_id = $sid AND table_name = $tbl')
    .get({ $sid: sourceDbId, $tbl: tableName }) as { last_row_id: number } | null;
  return row ? Number(row.last_row_id) : 0;
}

function setWatermark(db: Database, sourceDbId: string, tableName: string, rowId: number, tsMs: number | null, nowMs: number): void {
  db.prepare(`
    INSERT INTO import_watermarks (source_db_id, table_name, last_row_id, last_timestamp_ms, updated_at_ms)
    VALUES ($sid, $tbl, $row_id, $ts_ms, $now_ms)
    ON CONFLICT(source_db_id, table_name) DO UPDATE SET
      last_row_id = MAX(import_watermarks.last_row_id, excluded.last_row_id),
      last_timestamp_ms = COALESCE(excluded.last_timestamp_ms, import_watermarks.last_timestamp_ms),
      updated_at_ms = excluded.updated_at_ms
  `).run({
    $sid: sourceDbId,
    $tbl: tableName,
    $row_id: rowId,
    $ts_ms: tsMs,
    $now_ms: nowMs,
  });
}

function resolveLegacyCache(
  row: Record<string, unknown>,
  hasCacheCols: boolean,
  legacyCacheBeforeMs: number | undefined,
  tsMs: number,
): { cacheRead: number | null; cacheWrite: number | null; cacheStatus: CacheStatus; markedLegacy: boolean } {
  const explicitStatus = typeof row.cache_status === 'string' ? row.cache_status : null;
  if (!hasCacheCols || explicitStatus === 'unknown-legacy' || row.cache_read_tokens === null || row.cache_write_tokens === null) {
    return { cacheRead: null, cacheWrite: null, cacheStatus: 'unknown-legacy', markedLegacy: true };
  }
  const cr = Number(row.cache_read_tokens ?? 0);
  const cw = Number(row.cache_write_tokens ?? 0);
  if (
    legacyCacheBeforeMs !== undefined &&
    tsMs < legacyCacheBeforeMs &&
    cr === 0 &&
    cw === 0 &&
    explicitStatus !== 'measured'
  ) {
    return { cacheRead: null, cacheWrite: null, cacheStatus: 'unknown-legacy', markedLegacy: true };
  }
  return {
    cacheRead: Number.isFinite(cr) && cr >= 0 ? Math.trunc(cr) : 0,
    cacheWrite: Number.isFinite(cw) && cw >= 0 ? Math.trunc(cw) : 0,
    cacheStatus: explicitStatus === 'unavailable' ? 'unavailable' : 'measured',
    markedLegacy: false,
  };
}

export function importAlphaClawUsageDb(
  sourceDbPath: string,
  opts: ImportAlphaClawOptions,
): ImportAlphaClawResponse {
  const sourceDbId = String(opts.sourceDbId ?? '').trim();
  if (!SAFE_SOURCE_ID_RE.test(sourceDbId)) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      'import-alphaclaw requires a valid --source-db-id identifier.',
      false,
    );
  }
  if (!sourceDbPath || !existsSync(sourceDbPath)) {
    throw new UsageLedgerError(
      'usage_ledger_unavailable',
      'Source AlphaClaw usage database file does not exist.',
      false,
    );
  }

  const nowMs = opts.nowMs ?? Date.now();
  const tempDir = mkdtempSync(join(tmpdir(), 'gbrain-alphaclaw-snap-'));
  let snapHandle: ConsistentSourceHandle | null = null;
  let snapDb: Database | null = null;
  try {
    snapHandle = openConsistentSourceSnapshot(sourceDbPath, tempDir);
    snapDb = snapHandle.db;

    const usageCols = tableColumns(snapDb, 'usage_events');
    if (!usageCols) {
      throw new UsageLedgerError(
        'usage_ledger_unavailable',
        'Source database does not contain a usage_events table.',
        false,
      );
    }
    const toolCols = tableColumns(snapDb, 'tool_events');
    const hasCacheCols = usageCols.has('cache_read_tokens') && usageCols.has('cache_write_tokens');

    return withUsageLedger(opts, (destDb) => {
      const usageWatermark = getWatermark(destDb, sourceDbId, 'usage_events');
      const toolWatermark = getWatermark(destDb, sourceDbId, 'tool_events');

      const usageSkipped = Number(
        (snapDb!.prepare('SELECT COUNT(*) AS c FROM usage_events WHERE id <= $wm').get({ $wm: usageWatermark }) as { c: number }).c,
      );
      const rawUsageRows = snapDb!
        .prepare('SELECT * FROM usage_events WHERE id > $wm ORDER BY id ASC')
        .all({ $wm: usageWatermark }) as Array<Record<string, unknown>>;

      let unknownLegacyMarked = 0;
      let maxUsageId = usageWatermark;
      let maxUsageTs: number | null = null;

      const usageRecords: UsageEventRecord[] = rawUsageRows.map((row) => {
        const rowId = Number(row.id);
        const tsMs = Number(row.timestamp ?? row.timestamp_ms ?? nowMs);
        if (rowId > maxUsageId) maxUsageId = rowId;
        if (maxUsageTs === null || tsMs > maxUsageTs) maxUsageTs = tsMs;
        const sessionKey = String(row.session_key ?? '').trim();
        const sessionId = String(row.session_id ?? '').trim();
        const runId = row.run_id ? String(row.run_id) : null;
        const cache = resolveLegacyCache(row, hasCacheCols, opts.legacyCacheBeforeMs, tsMs);
        if (cache.markedLegacy) unknownLegacyMarked += 1;
        const explicitClient = typeof row.client === 'string' ? row.client : null;
        const explicitAgent = typeof row.agent_id === 'string' ? row.agent_id : null;
        return {
          contract_version: 'v1',
          record_type: 'usage_event',
          event_id: `import:${sourceDbId}:usage_events:${rowId}`,
          source_db_id: sourceDbId,
          source_row_id: rowId,
          timestamp_ms: tsMs,
          harness: 'openclaw',
          client: deriveClient(sessionKey, explicitClient, 'openclaw'),
          agent_id: parseAgentAndSource(sessionKey, explicitAgent).agent,
          session_id: sessionId,
          session_key: sessionKey,
          run_id: runId,
          run_key: runId ? `openclaw:${runId}` : null,
          provider: String(row.provider ?? '').trim(),
          model: String(row.model ?? 'unknown').trim(),
          resolved_ref: typeof row.resolved_ref === 'string' ? row.resolved_ref : null,
          harness_id: typeof row.harness_id === 'string' ? row.harness_id : 'openclaw',
          input_tokens: Number(row.input_tokens ?? 0),
          output_tokens: Number(row.output_tokens ?? 0),
          cache_read_tokens: cache.cacheRead,
          cache_write_tokens: cache.cacheWrite,
          total_tokens: Number(row.total_tokens ?? 0),
          cache_status: cache.cacheStatus,
          prompt_prefix_hash: typeof row.prompt_prefix_hash === 'string' ? row.prompt_prefix_hash : null,
        };
      });

      let toolSkipped = 0;
      let maxToolId = toolWatermark;
      let maxToolTs: number | null = null;
      let toolRecords: ToolEventRecord[] = [];

      if (toolCols) {
        toolSkipped = Number(
          (snapDb!.prepare('SELECT COUNT(*) AS c FROM tool_events WHERE id <= $wm').get({ $wm: toolWatermark }) as { c: number }).c,
        );
        const rawToolRows = snapDb!
          .prepare('SELECT * FROM tool_events WHERE id > $wm ORDER BY id ASC')
          .all({ $wm: toolWatermark }) as Array<Record<string, unknown>>;

        toolRecords = rawToolRows.map((row) => {
          const rowId = Number(row.id);
          const tsMs = Number(row.timestamp ?? row.timestamp_ms ?? nowMs);
          if (rowId > maxToolId) maxToolId = rowId;
          if (maxToolTs === null || tsMs > maxToolTs) maxToolTs = tsMs;
          const sessionKey = String(row.session_key ?? '').trim();
          const sessionId = String(row.session_id ?? '').trim();
          const runId = row.run_id ? String(row.run_id) : null;
          return {
            contract_version: 'v1',
            record_type: 'tool_event',
            event_id: `import:${sourceDbId}:tool_events:${rowId}`,
            source_db_id: sourceDbId,
            source_row_id: rowId,
            timestamp_ms: tsMs,
            harness: 'openclaw',
            client: deriveClient(sessionKey, typeof row.client === 'string' ? row.client : null, 'openclaw'),
            agent_id: parseAgentAndSource(sessionKey, typeof row.agent_id === 'string' ? row.agent_id : null).agent,
            session_id: sessionId,
            session_key: sessionKey,
            run_id: runId,
            run_key: runId ? `openclaw:${runId}` : null,
            tool_name: String(row.tool_name ?? 'unknown').trim(),
            success: Boolean(row.success === undefined ? true : Number(row.success) !== 0),
            duration_ms: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
          };
        });
      }

      const counts = ingestRecordsIntoDb(destDb, [...usageRecords, ...toolRecords], { defaultHarness: 'openclaw', nowMs });
      if (maxUsageId > usageWatermark) {
        setWatermark(destDb, sourceDbId, 'usage_events', maxUsageId, maxUsageTs, nowMs);
      }
      if (maxToolId > toolWatermark) {
        setWatermark(destDb, sourceDbId, 'tool_events', maxToolId, maxToolTs, nowMs);
      }

      const usageDedupTotal = counts.usage_events.deduplicated + usageSkipped;
      const toolDedupTotal = counts.tool_events.deduplicated + toolSkipped;

      return {
        ok: true,
        contract_version: USAGE_CONTRACT_VERSION,
        pricing_version: USAGE_PRICING_VERSION,
        import: {
          source_db_id: sourceDbId,
          usage_events: {
            inserted: counts.usage_events.inserted,
            deduplicated: usageDedupTotal,
            skipped_by_watermark: usageSkipped,
            unknown_legacy_marked: unknownLegacyMarked,
            high_water_mark: maxUsageId,
          },
          tool_events: {
            inserted: counts.tool_events.inserted,
            deduplicated: toolDedupTotal,
            skipped_by_watermark: toolSkipped,
            high_water_mark: maxToolId,
          },
          inserted: counts.inserted,
          deduplicated: usageDedupTotal + toolDedupTotal,
        },
      };
    });
  } catch (err) {
    throw mapSqliteError(err, 'import-alphaclaw');
  } finally {
    if (snapDb) {
      if (snapHandle?.inReadTx) {
        try { snapDb.exec('COMMIT;'); } catch {
          try { snapDb.exec('ROLLBACK;'); } catch { /* ignore */ }
        }
      }
      try { snapDb.close(); } catch { /* closing temp snapshot */ }
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}
