import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';

export interface MigrateTableFailure {
  id: string;
  code: string;
  reason: string;
}

export interface MigrateSimpleTableResult {
  copied: number;
  /** Rows the target refused, with the classified code and the database's reason; any of them blocks the engine switch. */
  failed: MigrateTableFailure[];
  table_missing: boolean;
}

export interface MigrateRetryTargetOpts {
  targetEngine: 'postgres' | 'pglite';
  targetUrl?: string;
  targetPath?: string;
}

/** A table's columns; none when the table is absent. A failed probe throws: read as "absent" it would skip every row of the table. */
export async function tableColumns(engine: BrainEngine, table: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

/**
 * postgres.js's UNDEFINED_VALUE guard rejects any bound parameter that is JS
 * `undefined` — unlike PGLite, it will not silently treat it as SQL NULL.
 * Normalize driver-side `undefined` columns to explicit SQL NULL at the
 * migration boundary (#3194).
 */
export function nullifyUndefinedColumns<T extends Record<string, unknown>>(row: T): T {
  const normalized = { ...row };
  for (const key of Object.keys(normalized) as (keyof T)[]) {
    if (normalized[key] === undefined) normalized[key] = null as T[typeof key];
  }
  return normalized;
}

function serializeMetadataText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** Bounded probe for the non-empty-target guard so a files-only foreign target is not wiped without --force. */
export async function targetHasFileRows(target: BrainEngine): Promise<boolean> {
  try {
    const rows = await target.executeRaw<{ one: number }>('SELECT 1 AS one FROM files LIMIT 1');
    return rows.length > 0;
  } catch (error) { // silent-read-ok: older pre-files target schema has no files table to protect
    rethrowCapabilityRefusal(error);
    if (isMissingSchemaObject(error, 'table', 'files')) return false;
    throw error;
  }
}

export const COPIED_FILES_COUNT_SQL = 'SELECT count(*)::text AS count FROM files';

export async function countMigrationFiles(engine: BrainEngine): Promise<number | undefined> {
  const rows = await engine.executeRaw<{ count: string }>(COPIED_FILES_COUNT_SQL);
  const count = Number(rows[0]?.count ?? NaN);
  return Number.isFinite(count) ? count : undefined;
}

/**
 * #13091: copy the `files` attachment-metadata table across PGLite <-> Postgres.
 *
 * - Column list is the source∩target intersection from information_schema so
 *   older schemas still copy cleanly.
 * - `page_id` is remapped by the live page's `(source_id, slug)` on the target
 *   because legacy engine migration reassigns `pages.id`; unbound rows and rows
 *   pointing at soft-deleted source pages keep `page_id = NULL`.
 * - `metadata` travels as text through `COALESCE($N::text::jsonb, '{}'::jsonb)`
 *   to avoid postgres.js JSONB double-encoding while satisfying `NOT NULL`.
 * - `size_bytes` and `created_at` travel as text (`::bigint` / `::timestamptz`)
 *   to preserve >32-bit sizes and microsecond timestamps across both drivers.
 * - Delete-and-recopy + sequence `setval` makes retries and `--force` runs
 *   idempotent and prevents PK collisions on subsequent uploads.
 */
export async function copyMigrationFiles(
  source: BrainEngine,
  target: BrainEngine,
  onRow?: () => void,
): Promise<MigrateSimpleTableResult> {
  const sourceCols = await tableColumns(source, 'files');
  if (sourceCols.length === 0) return { copied: 0, failed: [], table_missing: true };
  const targetColSet = new Set(await tableColumns(target, 'files'));
  if (targetColSet.size === 0) return { copied: 0, failed: [], table_missing: true };
  const cols = sourceCols.filter((c) => targetColSet.has(c));
  if (cols.length === 0) return { copied: 0, failed: [], table_missing: true };

  const hasPageId = cols.includes('page_id');
  const selectParts = cols.map((c) => {
    if (c === 'page_id') return 'p.source_id AS __linked_page_source_id, p.slug AS __linked_page_slug';
    if (c === 'metadata') return 'f."metadata"::text AS "metadata"';
    if (c === 'size_bytes') return 'f."size_bytes"::text AS "size_bytes"';
    if (c === 'created_at') return 'f."created_at"::text AS "created_at"';
    return `f."${c}"`;
  });
  const fromClause = hasPageId
    ? 'FROM files f LEFT JOIN pages p ON p.id = f.page_id AND p.deleted_at IS NULL'
    : 'FROM files f';
  const orderClause = cols.includes('id') ? ' ORDER BY f."id"' : '';
  const rows = await source.executeRaw<Record<string, unknown>>(
    `SELECT ${selectParts.join(', ')} ${fromClause}${orderClause}`,
  );

  await target.executeRaw('DELETE FROM files');

  let paramIdx = 1;
  const valueExprs = cols.map((c) => {
    if (c === 'page_id') {
      const srcParam = `$${paramIdx++}`;
      const slugParam = `$${paramIdx++}`;
      return `CASE WHEN ${srcParam}::text IS NULL OR ${slugParam}::text IS NULL THEN NULL ELSE (SELECT p.id FROM pages p WHERE p.source_id = ${srcParam} AND p.slug = ${slugParam} AND p.deleted_at IS NULL) END`;
    }
    if (c === 'metadata') return `COALESCE($${paramIdx++}::text::jsonb, '{}'::jsonb)`;
    if (c === 'size_bytes') return `$${paramIdx++}::bigint`;
    if (c === 'created_at') return `COALESCE($${paramIdx++}::timestamptz, now())`;
    return `$${paramIdx++}`;
  });
  const insertSql = `INSERT INTO files (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${valueExprs.join(', ')})`;

  const result: MigrateSimpleTableResult = { copied: 0, failed: [], table_missing: false };
  for (const raw of rows) {
    const row = nullifyUndefinedColumns(raw);
    const params: unknown[] = [];
    for (const c of cols) {
      if (c === 'page_id') {
        params.push(row.__linked_page_source_id ?? null, row.__linked_page_slug ?? null);
      } else if (c === 'metadata') {
        params.push(serializeMetadataText(row.metadata));
      } else if (c === 'size_bytes') {
        params.push(row.size_bytes == null ? null : String(row.size_bytes));
      } else if (c === 'created_at') {
        params.push(row.created_at == null ? null : row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at));
      } else {
        params.push(row[c]);
      }
    }
    try {
      await target.executeRaw(insertSql, params);
      result.copied++;
    } catch (error) {
      rethrowCapabilityRefusal(error);
      const classified = classifyItemFailure(error);
      if (classified.scope === 'run') throw error;
      result.failed.push({
        id: String(row.id ?? row.storage_path ?? '?'),
        code: classified.code,
        reason: classified.message.slice(0, 500),
      });
    }
    onRow?.();
  }

  if (cols.includes('id')) {
    await target.executeRaw(
      `SELECT CASE
         WHEN pg_get_serial_sequence('files', 'id') IS NOT NULL
         THEN setval(pg_get_serial_sequence('files', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM files), false)
       END`,
    );
  }
  return result;
}

/** #13091: dedicated error report for refused `files` rows (separate from open-loop rows). */
export function reportFileRowFailures(result: MigrateSimpleTableResult, opts: MigrateRetryTargetOpts): number {
  if (result.failed.length === 0) return 0;
  console.error(`\n${result.failed.length} file row(s) FAILED to copy:`);
  for (const f of result.failed.slice(0, 20)) console.error(`  - files id ${f.id} (${f.code}): ${f.reason}`);
  if (result.failed.length > 20) console.error(`  ... and ${result.failed.length - 20} more`);
  const retry = [
    'gbrain', 'migrate', '--to', opts.targetEngine,
    ...(opts.targetPath ? ['--path', opts.targetPath] : []),
    ...(opts.targetUrl ? ['--url', '<the same connection string>'] : []),
  ];
  console.error(`The active engine was NOT switched. Fix the cause each reason names on the target, then re-run: ${retry.join(' ')}`);
  setCliExitVerdict(1);
  return result.failed.length;
}

export function formatFilesSummaryDetail(result: MigrateSimpleTableResult): string {
  if (result.table_missing) return '0 (source schema predates the files table)';
  return result.failed.length > 0 ? `${result.copied} (${result.failed.length} FAILED)` : String(result.copied);
}

/** #13091: row-level parity check for the `files` table inside `verifyTarget()`. */
export async function verifyFilesParity(engine: BrainEngine, expectedFiles: number): Promise<boolean> {
  try {
    const targetFiles = (await countMigrationFiles(engine)) ?? NaN;
    if (targetFiles === expectedFiles) {
      console.log(`  ok  files: ${targetFiles} (matches source)`);
      return true;
    }
    console.warn(`  WARN files: ${targetFiles} (source had ${expectedFiles})`);
    return false;
  } catch (e) {
    rethrowCapabilityRefusal(e);
    console.warn(`  WARN files: could not count (${e instanceof Error ? e.message : String(e)})`);
    return false;
  }
}
