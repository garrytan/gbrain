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

/**
 * A table's live columns resolved across the active search_path via pg_catalog
 * (matching unqualified table resolution everywhere else in migrate-engine and
 * never silently hiding unprivileged tables as information_schema does).
 * Returns [] when the table is absent; a failed probe throws.
 */
export async function tableColumns(engine: BrainEngine, table: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ column_name: string }>(
    `SELECT a.attname AS column_name
       FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = pg_catalog.to_regclass($1)
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY a.attnum`,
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

/**
 * Shared live-page filter for copyMigrationFiles and countMigrationFiles so
 * source and target counts can never drift and attachments of soft-deleted
 * pages are excluded (legacy engine migration omits soft-deleted pages; copying
 * their files rows without their pages rows would turn fileReadableSql denials
 * into allows and clear upload-ownership protection).
 */
function buildLiveFilesClauses(
  fileCols: readonly string[],
  pageCols: readonly string[],
): { fromClause: string; whereClause: string } {
  const hasPageId = fileCols.includes('page_id');
  const hasPageSlug = fileCols.includes('page_slug');
  const hasPages = pageCols.length > 0;
  const hasDeletedAt = pageCols.includes('deleted_at');
  const fromClause = hasPageId && hasPages ? 'FROM files f LEFT JOIN pages p ON p.id = f.page_id' : 'FROM files f';
  if (!hasPages || !hasDeletedAt) {
    if (hasPageId && hasPages) return { fromClause, whereClause: ' WHERE (f.page_id IS NULL OR p.id IS NOT NULL)' };
    return { fromClause, whereClause: '' };
  }
  if (hasPageId && hasPageSlug) {
    return {
      fromClause,
      whereClause:
        ' WHERE ((f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NULL)'
        + ' OR (f.page_id IS NULL AND (f.page_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages sp WHERE sp.slug = f.page_slug AND sp.deleted_at IS NOT NULL))))',
    };
  }
  if (hasPageSlug) {
    return {
      fromClause,
      whereClause:
        ' WHERE (f.page_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages sp WHERE sp.slug = f.page_slug AND sp.deleted_at IS NOT NULL))',
    };
  }
  if (hasPageId) {
    return {
      fromClause,
      whereClause: ' WHERE (f.page_id IS NULL OR (p.id IS NOT NULL AND p.deleted_at IS NULL))',
    };
  }
  return { fromClause, whereClause: '' };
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

/** Count eligible live/unattached files rows; fails closed by throwing on missing table or non-numeric result. */
export async function countMigrationFiles(engine: BrainEngine): Promise<number> {
  const fileCols = await tableColumns(engine, 'files');
  if (fileCols.length === 0) throw new Error('files table is missing; cannot count files');
  const pageCols = await tableColumns(engine, 'pages');
  const { fromClause, whereClause } = buildLiveFilesClauses(fileCols, pageCols);
  const rows = await engine.executeRaw<{ count: string }>(
    `SELECT count(*)::text AS count ${fromClause}${whereClause}`,
  );
  const raw = String(rows[0]?.count ?? '').trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`unexpected files count result: ${JSON.stringify(rows[0]?.count ?? null)}`);
  }
  return Number(raw);
}

/**
 * #13091: copy the `files` attachment-metadata table across PGLite <-> Postgres.
 *
 * - Column list is the source∩target intersection via pg_catalog so older
 *   schemas copy cleanly, while a target missing the `files` table when the
 *   source has one fails closed instead of silently dropping every row.
 * - Attachments tied to soft-deleted source pages are excluded (matching live
 *   page migration so private / readable_by-restricted attachments cannot lose
 *   their page-level read guard on target).
 * - `page_id` is remapped by the live page's `(source_id, slug)` on the target;
 *   if a live bound page is absent on target (e.g. failed page copy), the file
 *   row is recorded as failed rather than inserted unbound (`page_id = NULL`).
 * - `metadata` travels as text through `COALESCE($N::text::jsonb, '{}'::jsonb)`
 *   to avoid postgres.js JSONB double-encoding while satisfying `NOT NULL`.
 * - `size_bytes` travels as `::bigint` and `created_at` travels as canonical
 *   UTC ISO-8601 microseconds via `to_char(... AT TIME ZONE 'UTC', ...)` so
 *   precision survives regardless of session DateStyle or TimeZone.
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
  if (targetColSet.size === 0) {
    throw new Error('Target database is missing the files table; refusing to drop source file rows.');
  }
  const cols = sourceCols.filter((c) => targetColSet.has(c));
  if (cols.length === 0) {
    throw new Error('Target files table shares no columns with source files table; refusing to drop source file rows.');
  }

  const sourcePageCols = await tableColumns(source, 'pages');
  const { fromClause, whereClause } = buildLiveFilesClauses(sourceCols, sourcePageCols);
  const hasPageId = cols.includes('page_id');
  const hasSourcePageIdentity = sourcePageCols.includes('source_id') && sourcePageCols.includes('slug');
  const canRemapPageId = hasPageId && hasSourcePageIdentity;
  const canCheckSlugPages = sourceCols.includes('page_slug') && hasSourcePageIdentity;

  const selectParts = cols.map((c) => {
    if (c === 'page_id') {
      return canRemapPageId
        ? 'f."page_id" AS __source_page_id, p.source_id AS __linked_page_source_id, p.slug AS __linked_page_slug'
        : 'f."page_id"';
    }
    if (c === 'metadata') return 'f."metadata"::text AS "metadata"';
    if (c === 'size_bytes') return 'f."size_bytes"::text AS "size_bytes"';
    if (c === 'created_at') return `to_char(f."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at"`;
    return `f."${c}"`;
  });
  if (canCheckSlugPages) {
    const liveCond = sourcePageCols.includes('deleted_at') ? ' AND sp.deleted_at IS NULL' : '';
    selectParts.push(
      `(SELECT COALESCE(json_agg(json_build_object('source_id', sp.source_id, 'slug', sp.slug) ORDER BY sp.source_id), '[]'::json) FROM pages sp WHERE sp.slug = f.page_slug${liveCond})::text AS __slug_live_pages`,
    );
  }
  const orderClause = cols.includes('id') ? ' ORDER BY f."id"' : '';
  const rows = await source.executeRaw<Record<string, unknown>>(
    `SELECT ${selectParts.join(', ')} ${fromClause}${whereClause}${orderClause}`,
  );

  await target.executeRaw('DELETE FROM files');

  let paramIdx = 1;
  const valueExprs = cols.map((c) => {
    if (c === 'page_id') return `$${paramIdx++}::integer`;
    if (c === 'metadata') return `COALESCE($${paramIdx++}::text::jsonb, '{}'::jsonb)`;
    if (c === 'size_bytes') return `$${paramIdx++}::text::bigint`;
    if (c === 'created_at') return `COALESCE($${paramIdx++}::text::timestamptz, now())`;
    return `$${paramIdx++}`;
  });
  const insertSql = `INSERT INTO files (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${valueExprs.join(', ')})`;

  const result: MigrateSimpleTableResult = { copied: 0, failed: [], table_missing: false };
  const targetPageCache = new Map<string, number | null>();
  const resolveTargetPageId = async (sourceId: string, slug: string): Promise<number | null> => {
    const pageKey = `${sourceId}\0${slug}`;
    let cached = targetPageCache.get(pageKey);
    if (cached === undefined) {
      const [tp] = await target.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL',
        [sourceId, slug],
      );
      cached = tp ? Number(tp.id) : null;
      targetPageCache.set(pageKey, cached);
    }
    return cached;
  };
  for (const raw of rows) {
    const row = nullifyUndefinedColumns(raw);
    let resolvedPageId: number | null = null;
    if (canRemapPageId && row.__source_page_id != null) {
      const linkedSource = row.__linked_page_source_id == null ? null : String(row.__linked_page_source_id);
      const linkedSlug = row.__linked_page_slug == null ? null : String(row.__linked_page_slug);
      if (linkedSource === null || linkedSlug === null) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'missing_target_page',
          reason: 'bound source page identity could not be resolved; refusing to copy attachment unbound',
        });
        onRow?.();
        continue;
      }
      const cached = await resolveTargetPageId(linkedSource, linkedSlug);
      if (cached === null) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'missing_target_page',
          reason: `linked live page ${linkedSource}/${linkedSlug} is absent on target; refusing to copy attachment unbound`,
        });
        onRow?.();
        continue;
      }
      resolvedPageId = cached;
    }
    if (canCheckSlugPages && row.__slug_live_pages != null) {
      const slugPages = (typeof row.__slug_live_pages === 'string'
        ? JSON.parse(row.__slug_live_pages)
        : row.__slug_live_pages) as Array<{ source_id: string; slug: string }>;
      let missingSlugPage: { source_id: string; slug: string } | null = null;
      for (const sp of slugPages) {
        if ((await resolveTargetPageId(sp.source_id, sp.slug)) === null) {
          missingSlugPage = sp;
          break;
        }
      }
      if (missingSlugPage) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'missing_target_page',
          reason: `slug-linked live page ${missingSlugPage.source_id}/${missingSlugPage.slug} is absent on target; refusing to copy attachment unguarded`,
        });
        onRow?.();
        continue;
      }
    }

    const params: unknown[] = [];
    for (const c of cols) {
      if (c === 'page_id') {
        params.push(canRemapPageId ? resolvedPageId : row.page_id);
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
    const targetFiles = await countMigrationFiles(engine);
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
