import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { ownerOnlySourceSql } from '../core/access/owner-only.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../core/migrate-pending.ts';
import {
  privacyAliasSql,
  privateSnapshotFilterFragment,
  readHonorAliases,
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

function hasFullAccessPageColumns(pageCols: readonly string[]): boolean {
  return (
    pageCols.includes('page_readers')
    && pageCols.includes('folder_rule_ids')
    && pageCols.includes('frontmatter')
    && pageCols.includes('type')
    && pageCols.includes('source_id')
  );
}

async function resolveEngineHonorAliases(engine: BrainEngine, failClosedValue: boolean): Promise<boolean> {
  if (!('getConfig' in engine) || typeof engine.getConfig !== 'function') return failClosedValue;
  try {
    return await readHonorAliases(engine, { onError: 'throw' });
  } catch (error) { // silent-read-ok: fail-closed visibility.honor_aliases probe (true on source, false on target)
    rethrowCapabilityRefusal(error);
    return failClosedValue;
  }
}

async function resolveSchemaVersion(engine: BrainEngine): Promise<number | undefined> {
  if (schemaVersionSeen(engine) === undefined && 'getConfig' in engine && typeof engine.getConfig === 'function') {
    await recordSchemaVersionIfKnown(engine);
  }
  return schemaVersionSeen(engine);
}

function renderStrictRemoteReadFloor(schemaVer: number, alias: string): string {
  return withoutCallerAccess(() =>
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
      () => withSchemaVersion(schemaVer, () => remoteReadFloorSql(alias)),
    ),
  );
}

/**
 * Shared live-page filter for copyMigrationFiles and countMigrationFiles so
 * source and target counts stay aligned and ONLY attachments owned by confirmed
 * soft-deleted pages in the attachment's own source (falling back to 'default'
 * on pre-v23 files tables without source_id) are excluded. Orphaned files.page_id
 * rows remain eligible so copyMigrationFiles surfaces them via missing_target_page
 * instead of silently dropping them.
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
      eligiblePredicate: 'TRUE',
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
  let softDeletedPredicate = 'FALSE';
  if (hasPageId && hasPageSlug) {
    softDeletedPredicate = '((f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NOT NULL) OR (f.page_id IS NULL AND own_sp.slug IS NOT NULL))';
  } else if (hasPageSlug) {
    softDeletedPredicate = '(own_sp.slug IS NOT NULL)';
  } else if (hasPageId) {
    softDeletedPredicate = '(f.page_id IS NOT NULL AND p.id IS NOT NULL AND p.deleted_at IS NOT NULL)';
  }
  return {
    fromClause,
    eligiblePredicate: softDeletedPredicate === 'FALSE' ? 'TRUE' : `NOT ${softDeletedPredicate}`,
    softDeletedPredicate,
  };
}

/**
 * Fail-closed source predicate: returns TRUE for any page row `sp` that an
 * unprivileged remote caller may not read under fileReadableSql. Fails closed
 * to TRUE when schema version is unknown or < 285 on a v283+ schema, or when
 * SQL evaluates to NULL, so no hidden source attachment can ever slip past the
 * target read-guard parity check.
 */
async function buildSourcePageHiddenPredicate(
  source: BrainEngine,
  sourcePageCols: readonly string[],
  sourceHonor: boolean,
): Promise<string> {
  if (hasFullAccessPageColumns(sourcePageCols)) {
    const schemaVer = await resolveSchemaVersion(source);
    if (schemaVer === undefined || schemaVer < FULL_ACCESS_PREDICATE_MIN_SCHEMA) return 'TRUE';
    const worldReadableSql = renderStrictRemoteReadFloor(schemaVer, 'sp');
    return sourceHonor
      ? `(((${worldReadableSql}) IS NOT TRUE) OR (sp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('sp')}))`
      : `((${worldReadableSql}) IS NOT TRUE)`;
  }
  if (!sourcePageCols.includes('frontmatter')) return 'TRUE';
  const parts: string[] = [
    sourcePageCols.includes('type')
      ? `NOT (${privateSnapshotFilterFragment('sp')})`
      : "(COALESCE(sp.frontmatter->>'visibility', 'world') = 'private' OR COALESCE(sp.frontmatter ? 'pinned_question', false))",
    "COALESCE(sp.frontmatter ? 'readable_by', false)",
    "COALESCE(sp.frontmatter ? 'derived_from', false)",
  ];
  if (sourceHonor) parts.push(`(sp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('sp')})`);
  if (sourcePageCols.includes('type')) parts.push("sp.type IN ('atom', 'question', 'concept', 'event')");
  if (sourcePageCols.includes('page_readers')) parts.push('sp.page_readers IS NOT NULL');
  if (sourcePageCols.includes('folder_rule_ids')) parts.push('sp.folder_rule_ids IS NOT NULL');
  if (sourcePageCols.includes('source_id')) {
    const sourceSourcesCols = await tableColumns(source, 'sources');
    if (sourceSourcesCols.includes('id') && sourceSourcesCols.includes('config')) {
      parts.push(ownerOnlySourceSql('sp.source_id'));
    }
  }
  return `COALESCE((${parts.join(' OR ')}), TRUE)`;
}

/**
 * Fail-closed target predicate: returns TRUE ONLY when target is proven to hide
 * page row `tp` from unprivileged remote callers under fileReadableSql. Fails
 * closed to FALSE when schema version is unknown or < 285 on a v283+ target,
 * when target lacks source's alias enforcement, or when SQL evaluates to NULL.
 */
async function buildTargetPageHiddenPredicate(
  target: BrainEngine,
  targetPageCols: readonly string[],
  sourceHonor: boolean,
  targetHonor: boolean,
): Promise<string> {
  if (targetPageCols.length === 0) return 'FALSE';
  if (sourceHonor && !targetHonor) return 'FALSE';
  // copyMigrationConfig copies source's visibility.honor_aliases onto target afterwards, so target can rely on aliases only when both engines honor them.
  const effectiveTargetHonor = sourceHonor && targetHonor;
  if (hasFullAccessPageColumns(targetPageCols)) {
    const schemaVer = await resolveSchemaVersion(target);
    if (schemaVer === undefined || schemaVer < FULL_ACCESS_PREDICATE_MIN_SCHEMA) return 'FALSE';
    const worldReadableSql = renderStrictRemoteReadFloor(schemaVer, 'tp');
    return effectiveTargetHonor
      ? `(((${worldReadableSql}) IS FALSE) OR (tp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('tp')}))`
      : `((${worldReadableSql}) IS FALSE AND NOT (tp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('tp')}))`;
  }
  if (!targetPageCols.includes('frontmatter')) return 'FALSE';
  const parts: string[] = [
    "COALESCE(tp.frontmatter->>'visibility', 'world') = 'private'",
    "COALESCE(tp.frontmatter ? 'pinned_question', false)",
    "COALESCE(tp.frontmatter ? 'readable_by', false)",
  ];
  if (effectiveTargetHonor) parts.push(`(tp.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql('tp')})`);
  return `COALESCE((${parts.join(' OR ')}), FALSE)`;
}

async function buildSourceFilesQuery(opts: {
  source: BrainEngine;
  cols: readonly string[];
  sourceCols: readonly string[];
  sourcePageCols: readonly string[];
  sourceHonor: boolean;
  canRemapPageId: boolean;
  canCheckSlugPages: boolean;
}): Promise<string> {
  const { source, cols, sourceCols, sourcePageCols, sourceHonor, canRemapPageId, canCheckSlugPages } = opts;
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

  const canHideById = sourceCols.includes('page_id') && sourcePageCols.includes('id');
  const canHideBySlug = sourceCols.includes('page_slug') && sourcePageCols.includes('slug');
  let ctePrefix = '';
  if (sourcePageCols.length > 0 && (canHideById || canHideBySlug)) {
    const sourceHiddenPred = await buildSourcePageHiddenPredicate(source, sourcePageCols, sourceHonor);
    const cteCols = [canHideById ? 'sp.id' : null, canHideBySlug ? 'sp.slug' : null].filter(Boolean).join(', ');
    ctePrefix = `WITH hidden_pages AS (SELECT ${cteCols} FROM pages sp WHERE ${sourceHiddenPred}) `;
    const hiddenTerms: string[] = [];
    if (canHideById) {
      extraJoins.push(' LEFT JOIN (SELECT DISTINCT id FROM hidden_pages) hid_id ON f.page_id IS NOT NULL AND hid_id.id = f.page_id');
      hiddenTerms.push('hid_id.id IS NOT NULL');
    }
    if (canHideBySlug) {
      extraJoins.push(' LEFT JOIN (SELECT DISTINCT slug FROM hidden_pages) hid_slug ON f.page_slug IS NOT NULL AND hid_slug.slug = f.page_slug');
      hiddenTerms.push('hid_slug.slug IS NOT NULL');
    }
    selectParts.push(`(${hiddenTerms.join(' OR ')}) AS __source_hidden`);
  } else {
    selectParts.push('FALSE AS __source_hidden');
  }

  const orderClause = cols.includes('id') ? ' ORDER BY f."id"' : '';
  return `${ctePrefix}SELECT ${selectParts.join(', ')} ${fromClause}${extraJoins.join('')}${orderClause}`;
}

async function deleteAllTargetFiles(target: BrainEngine): Promise<void> {
  await target.executeRaw('DELETE FROM files');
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

/** Count eligible live/unattached/orphaned files rows (excluding confirmed soft-deleted owning pages); fails closed on missing table or non-numeric result. */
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
 * - Attachments owned by confirmed soft-deleted source pages (scoped to the
 *   file's own source, defaulting to 'default' on pre-v23 schemas) are skipped
 *   and reported in `result.skipped`.
 * - `page_id` is remapped by the live page's `(source_id, slug)` on target;
 *   missing target pages and orphaned `files.page_id` rows fail closed
 *   (`missing_target_page`) instead of being dropped or copied unbound.
 * - End-to-end read-guard parity: any file hidden from remote callers on source
 *   must remain hidden on target under the fail-closed read-floor predicate,
 *   refusing with `target_read_guard_missing` otherwise (covering unmigrated
 *   access_rules, access_pending_coverage, owner_only lineage/marks,
 *   slug_rename_history, soft-deleted origins, and cross-source collisions).
 * - `metadata` travels through `COALESCE($N::text::jsonb, '{}'::jsonb)`,
 *   `size_bytes` through `::bigint`, and `created_at` as UTC microseconds via
 *   `to_char(... AT TIME ZONE 'UTC', ...)`.
 * - Delete-and-recopy + sequence `setval` makes retries and `--force` runs
 *   idempotent and prevents PK collisions on subsequent uploads.
 */
export async function copyMigrationFiles(
  source: BrainEngine,
  target: BrainEngine,
  onRow?: () => void,
): Promise<MigrateSimpleTableResult> {
  const sourceCols = await tableColumns(source, 'files');
  const targetColSet = new Set(await tableColumns(target, 'files'));
  if (sourceCols.length === 0) {
    if (targetColSet.size > 0) await deleteAllTargetFiles(target);
    return { copied: 0, failed: [], table_missing: true };
  }
  if (targetColSet.size === 0) {
    throw new Error('Target database is missing the files table; refusing to drop source file rows.');
  }
  const cols = sourceCols.filter((c) => targetColSet.has(c));
  if (cols.length === 0) {
    throw new Error('Target files table shares no columns with source files table; refusing to drop source file rows.');
  }

  const sourcePageCols = await tableColumns(source, 'pages');
  const targetPageCols = await tableColumns(target, 'pages');
  const sourceHonor = await resolveEngineHonorAliases(source, true);
  const targetHonor = await resolveEngineHonorAliases(target, false);
  const hasPageId = cols.includes('page_id');
  const hasSourcePageIdentity = sourcePageCols.includes('source_id') && sourcePageCols.includes('slug');
  const canRemapPageId = hasPageId && hasSourcePageIdentity;
  const canCheckSlugPages = sourceCols.includes('page_slug') && hasSourcePageIdentity;

  const sourceSql = await buildSourceFilesQuery({
    source,
    cols,
    sourceCols,
    sourcePageCols,
    sourceHonor,
    canRemapPageId,
    canCheckSlugPages,
  });
  const rows = await source.executeRaw<Record<string, unknown>>(sourceSql);
  const targetHiddenPred = await buildTargetPageHiddenPredicate(target, targetPageCols, sourceHonor, targetHonor);

  await deleteAllTargetFiles(target);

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
  const targetHiddenCache = new Map<string, boolean>();
  const isTargetFileHidden = async (pageId: number | null, pageSlug: string | null): Promise<boolean> => {
    if (targetHiddenPred === 'FALSE' || (pageId === null && pageSlug === null)) return false;
    const cacheKey = `${pageId ?? ''}\0${pageSlug ?? ''}`;
    let cached = targetHiddenCache.get(cacheKey);
    if (cached === undefined) {
      const conds: string[] = [];
      const params: unknown[] = [];
      if (pageId !== null && targetPageCols.includes('id')) {
        params.push(pageId);
        conds.push(`tp.id = $${params.length}::integer`);
      }
      if (pageSlug !== null && targetPageCols.includes('slug')) {
        params.push(pageSlug);
        conds.push(`tp.slug = $${params.length}`);
      }
      if (conds.length === 0) {
        cached = false;
      } else {
        const [hit] = await target.executeRaw<{ hidden: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pages tp WHERE (${conds.join(' OR ')}) AND (${targetHiddenPred})) AS hidden`,
          params,
        );
        cached = hit?.hidden === true;
      }
      targetHiddenCache.set(cacheKey, cached);
    }
    return cached;
  };

  for (const raw of rows) {
    const row = nullifyUndefinedColumns(raw);
    if (!row.__eligible) {
      if (row.__soft_deleted) result.skipped = (result.skipped ?? 0) + 1;
      continue;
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
    if (row.__source_hidden === true) {
      const targetPageId = canRemapPageId ? resolvedPageId : (row.page_id == null ? null : Number(row.page_id));
      const targetSlug = row.page_slug == null ? null : String(row.page_slug);
      if (!(await isTargetFileHidden(targetPageId, targetSlug))) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'target_read_guard_missing',
          reason: `attachment is hidden from remote callers on source${targetSlug ? ` (slug ${targetSlug})` : ''} but target would not hide it; refusing to copy without its read guard`,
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
