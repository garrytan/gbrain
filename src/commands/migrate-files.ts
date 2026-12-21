import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../core/migrate-pending.ts';
import {
  privacyAliasSql,
  privateSnapshotFilterFragment,
  remoteReadFloorSql,
  withCallerAccess,
  withoutCallerAccess,
  withSchemaVersion,
} from '../core/search/private-visibility.ts';

const FULL_ACCESS_PREDICATE_MIN_SCHEMA = 285;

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
  /** Rows excluded because their owning source page is soft-deleted (legacy engine migration omits soft-deleted pages). */
  skipped?: number;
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

function parseJsonArray<T>(value: unknown): T[] {
  if (value == null) return [];
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

/**
 * Shared live-page filter for copyMigrationFiles and countMigrationFiles so
 * source and target counts stay aligned and attachments owned by soft-deleted
 * pages in the attachment's own source (falling back to 'default' on pre-v23
 * files tables without source_id) are excluded. Cross-source soft-deleted slug
 * collisions are checked separately so public collisions preserve live rows and
 * restricted collisions fail closed instead of silently dropping data or
 * widening fileReadableSql.
 */
function buildLiveFilesClauses(
  fileCols: readonly string[],
  pageCols: readonly string[],
): { fromClause: string; eligiblePredicate: string; softDeletedPredicate: string } {
  const hasPageId = fileCols.includes('page_id');
  const hasPageSlug = fileCols.includes('page_slug');
  const hasPages = pageCols.length > 0;
  const hasDeletedAt = pageCols.includes('deleted_at');
  const pageJoin = hasPageId && hasPages ? ' LEFT JOIN pages p ON p.id = f.page_id' : '';
  if (!hasPages || !hasDeletedAt) {
    return {
      fromClause: `FROM files f${pageJoin}`,
      eligiblePredicate: hasPageId && hasPages ? '(f.page_id IS NULL OR p.id IS NOT NULL)' : 'TRUE',
      softDeletedPredicate: 'FALSE',
    };
  }
  let ownSoftDeletedJoin = '';
  if (hasPageSlug) {
    const unboundCond = hasPageId ? 'f.page_id IS NULL AND ' : '';
    if (pageCols.includes('source_id')) {
      const sourceExpr = fileCols.includes('source_id') ? "COALESCE(f.source_id, 'default')" : "'default'";
      ownSoftDeletedJoin =
        ' LEFT JOIN (SELECT DISTINCT source_id, slug FROM pages WHERE deleted_at IS NOT NULL) own_sp'
        + ` ON ${unboundCond}f.page_slug IS NOT NULL AND own_sp.source_id = ${sourceExpr} AND own_sp.slug = f.page_slug`;
    } else {
      ownSoftDeletedJoin =
        ' LEFT JOIN (SELECT DISTINCT slug FROM pages WHERE deleted_at IS NOT NULL) own_sp'
        + ` ON ${unboundCond}f.page_slug IS NOT NULL AND own_sp.slug = f.page_slug`;
    }
  }
  const fromClause = `FROM files f${pageJoin}${ownSoftDeletedJoin}`;
  if (hasPageId && hasPageSlug) {
    return {
      fromClause,
      eligiblePredicate: '((f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NULL) OR (f.page_id IS NULL AND own_sp.slug IS NULL))',
      softDeletedPredicate: '((f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NOT NULL) OR (f.page_id IS NULL AND own_sp.slug IS NOT NULL))',
    };
  }
  if (hasPageSlug) {
    return {
      fromClause,
      eligiblePredicate: '(own_sp.slug IS NULL)',
      softDeletedPredicate: '(own_sp.slug IS NOT NULL)',
    };
  }
  if (hasPageId) {
    return {
      fromClause,
      eligiblePredicate: '(f.page_id IS NULL OR (p.id IS NOT NULL AND p.deleted_at IS NULL))',
      softDeletedPredicate: '(f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NOT NULL)',
    };
  }
  return { fromClause, eligiblePredicate: 'TRUE', softDeletedPredicate: 'FALSE' };
}

/**
 * Predicate identifying soft-deleted pages in `sp` that an unprivileged remote
 * caller cannot read under fileReadableSql. Uses the canonical remoteReadFloorSql
 * on modern schemas (v285+) under a strict anonymous caller and falls back to a
 * conservative column-aware check on pre-v285 or minimal schemas.
 */
async function buildRestrictedSoftDeletedPredicate(
  source: BrainEngine,
  sourcePageCols: readonly string[],
): Promise<string> {
  const hasFullAccessCols =
    sourcePageCols.includes('page_readers')
    && sourcePageCols.includes('folder_rule_ids')
    && sourcePageCols.includes('frontmatter')
    && sourcePageCols.includes('type')
    && sourcePageCols.includes('source_id');
  if (hasFullAccessCols) {
    if (schemaVersionSeen(source) === undefined && 'getConfig' in source && typeof source.getConfig === 'function') {
      await recordSchemaVersionIfKnown(source);
    }
    const schemaVer = schemaVersionSeen(source);
    if (schemaVer !== undefined && schemaVer >= FULL_ACCESS_PREDICATE_MIN_SCHEMA) {
      const worldReadableSql = withoutCallerAccess(() =>
        withCallerAccess(
          {
            identity: [],
            hidePrivate: true,
            privateReadableSources: [],
            restricted: true,
            owner: false,
            labelledOnly: false,
            liveFolderCoverage: true,
          },
          () => withSchemaVersion(schemaVer, () => remoteReadFloorSql('sp')),
        ),
      );
      return `NOT (${worldReadableSql})`;
    }
  }
  if (!sourcePageCols.includes('frontmatter')) return 'TRUE';
  const parts: string[] = [
    sourcePageCols.includes('type')
      ? `NOT (${privateSnapshotFilterFragment('sp')})`
      : `(COALESCE(sp.frontmatter->>'visibility', 'world') = 'private' OR COALESCE(sp.frontmatter ? 'pinned_question', false) OR (sp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('sp')}))`,
    "COALESCE(sp.frontmatter ? 'readable_by', false)",
    "COALESCE(sp.frontmatter ? 'derived_from', false)",
  ];
  if (sourcePageCols.includes('page_readers')) parts.push('sp.page_readers IS NOT NULL');
  if (sourcePageCols.includes('folder_rule_ids')) parts.push('sp.folder_rule_ids IS NOT NULL');
  return `(${parts.join(' OR ')})`;
}

async function buildSourceFilesQuery(opts: {
  source: BrainEngine;
  cols: readonly string[];
  sourceCols: readonly string[];
  sourcePageCols: readonly string[];
  canRemapPageId: boolean;
  canCheckSlugPages: boolean;
  canCheckCrossSourceSoftDeleted: boolean;
}): Promise<string> {
  const { source, cols, sourceCols, sourcePageCols, canRemapPageId, canCheckSlugPages, canCheckCrossSourceSoftDeleted } = opts;
  const { fromClause, eligiblePredicate, softDeletedPredicate } = buildLiveFilesClauses(sourceCols, sourcePageCols);
  const extraJoins: string[] = [];
  const selectParts: string[] = [
    `(${eligiblePredicate}) AS __eligible`,
    `(${softDeletedPredicate}) AS __soft_deleted`,
  ];
  for (const c of cols) {
    if (c === 'page_id') {
      selectParts.push(
        canRemapPageId
          ? 'f."page_id" AS __source_page_id, p.source_id AS __linked_page_source_id, p.slug AS __linked_page_slug'
          : 'f."page_id"',
      );
    } else if (c === 'metadata') {
      selectParts.push(`CASE WHEN ${eligiblePredicate} THEN f."metadata"::text ELSE NULL END AS "metadata"`);
    } else if (c === 'size_bytes') {
      selectParts.push('f."size_bytes"::text AS "size_bytes"');
    } else if (c === 'created_at') {
      selectParts.push(`to_char(f."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at"`);
    } else {
      selectParts.push(`f."${c}"`);
    }
  }
  if (canCheckSlugPages) {
    const liveWhere = sourcePageCols.includes('deleted_at') ? ' WHERE deleted_at IS NULL' : '';
    extraJoins.push(
      ` LEFT JOIN (SELECT slug, json_agg(json_build_object('source_id', source_id, 'slug', slug) ORDER BY source_id)::text AS live_pages FROM pages${liveWhere} GROUP BY slug) slug_live ON slug_live.slug = f.page_slug`,
    );
    selectParts.push("COALESCE(slug_live.live_pages, '[]') AS __slug_live_pages");
  }
  if (canCheckCrossSourceSoftDeleted) {
    const restrictedPred = await buildRestrictedSoftDeletedPredicate(source, sourcePageCols);
    const srcExpr = sourcePageCols.includes('source_id') ? 'sp.source_id' : "'default'";
    extraJoins.push(
      ` LEFT JOIN (SELECT sp.slug, json_agg(${srcExpr} ORDER BY ${srcExpr})::text AS restricted_sources FROM pages sp WHERE sp.deleted_at IS NOT NULL AND ${restrictedPred} GROUP BY sp.slug) slug_del_restr ON slug_del_restr.slug = f.page_slug`,
    );
    selectParts.push("COALESCE(slug_del_restr.restricted_sources, '[]') AS __slug_deleted_restricted_sources");
  }
  const orderClause = cols.includes('id') ? ' ORDER BY f."id"' : '';
  return `SELECT ${selectParts.join(', ')} ${fromClause}${extraJoins.join('')}${orderClause}`;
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
  const { fromClause, eligiblePredicate } = buildLiveFilesClauses(fileCols, pageCols);
  const whereClause = eligiblePredicate === 'TRUE' ? '' : ` WHERE ${eligiblePredicate}`;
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
  const hasPageId = cols.includes('page_id');
  const hasSourcePageIdentity = sourcePageCols.includes('source_id') && sourcePageCols.includes('slug');
  const canRemapPageId = hasPageId && hasSourcePageIdentity;
  const canCheckSlugPages = sourceCols.includes('page_slug') && hasSourcePageIdentity;
  const canCheckCrossSourceSoftDeleted =
    sourceCols.includes('page_slug') && sourcePageCols.includes('slug') && sourcePageCols.includes('deleted_at');

  const sourceSql = await buildSourceFilesQuery({
    source,
    cols,
    sourceCols,
    sourcePageCols,
    canRemapPageId,
    canCheckSlugPages,
    canCheckCrossSourceSoftDeleted,
  });
  const rows = await source.executeRaw<Record<string, unknown>>(sourceSql);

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

  const result: MigrateSimpleTableResult = { copied: 0, failed: [], table_missing: false, skipped: 0 };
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
    if (!row.__eligible) {
      if (row.__soft_deleted) result.skipped = (result.skipped ?? 0) + 1;
      continue;
    }
    if (canCheckCrossSourceSoftDeleted && row.__slug_deleted_restricted_sources != null) {
      const restrictedSources = parseJsonArray<string>(row.__slug_deleted_restricted_sources);
      if (restrictedSources.length > 0) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'cross_source_soft_deleted_restricted_page',
          reason: `soft-deleted restricted page in source(s) ${restrictedSources.join(', ')} shares slug ${String(row.page_slug)}; refusing to copy attachment without its read guard`,
        });
        onRow?.();
        continue;
      }
    }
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
      const slugPages = parseJsonArray<{ source_id: string; slug: string }>(row.__slug_live_pages);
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
  const notes: string[] = [];
  if (result.failed.length > 0) notes.push(`${result.failed.length} FAILED`);
  if ((result.skipped ?? 0) > 0) notes.push(`${result.skipped} skipped: page soft-deleted`);
  return notes.length > 0 ? `${result.copied} (${notes.join(', ')})` : String(result.copied);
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
