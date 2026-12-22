import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { ownerOnlyForm, ownerOnlyPageSql, ownerOnlySourceSql } from '../core/access/owner-only.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../core/migrate-pending.ts';
import {
  ACCESS_RESTRICTIONS_KEY,
  ALIAS_OPT_OUT_VALUES,
  folderRestrictedSql,
  HONOR_ALIASES_KEY,
  originAllowedSql,
  privacyAliasSql,
  privacyPartSql,
  privateSnapshotFilterFragment,
  remoteReadFloorSql,
  REQUESTER_SCOPE_ENFORCE_KEY,
  SERVES_DERIVED_KEY,
  SERVES_KEY,
  SERVES_SINCE_KEY,
  servesPolicyFrom,
  withCallerAccess,
  withoutCallerAccess,
  withSchemaVersion,
} from '../core/search/private-visibility.ts';

const FULL_ACCESS_PREDICATE_MIN_SCHEMA = 285;
const MATCHED_PAGE_METADATA_COLS = ['id', 'slug', 'source_id', 'type', 'frontmatter', 'deleted_at', 'page_readers', 'folder_rule_ids'] as const;

function parseHonorAliasesConfig(raw: string | null | undefined): boolean {
  return !ALIAS_OPT_OUT_VALUES.includes(raw?.trim().toLowerCase() ?? '');
}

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

interface GuardedLivePageRef {
  source_id: string;
  slug: string;
  needs_readers_guard: boolean;
  page_readers: string[] | null;
  has_readable_by: boolean;
  readable_by_json: unknown;
  source_has_page_readers_col: boolean;
  needs_owner_only_source: boolean;
  needs_pinned_question: boolean;
  needs_privacy_guard: boolean;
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

function parseJsonObject<T>(value: unknown): T | null {
  if (value == null) return null;
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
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

/** Reads every row from `config` directly from the database without env-var or snapshot overrides. */
export async function readMigrationConfigRows(
  engine: BrainEngine,
): Promise<Array<{ key: string; value: string }>> {
  return engine.executeRaw<{ key: string; value: string }>(
    'SELECT key, value FROM config ORDER BY key',
  );
}

async function readConfigMapNoMutate(
  engine: BrainEngine,
): Promise<{ ok: boolean; map: Map<string, string> }> {
  try {
    const rows = await readMigrationConfigRows(engine);
    return { ok: true, map: new Map(rows.map((r) => [r.key, r.value])) };
  } catch (error) { // silent-read-ok: fail-closed config probe for read-guard parity
    rethrowCapabilityRefusal(error);
    if (isMissingSchemaObject(error, 'table', 'config')) return { ok: true, map: new Map() };
    return { ok: false, map: new Map() };
  }
}

const REMOTE_PRIVACY_EXACT_KEYS: readonly string[] = ['search.remote_private_pages'];
const READ_POLICY_EXACT_KEYS: readonly string[] = ['search.remote_private_pages', 'room_access'];
const SERVES_POLICY_KEYS: ReadonlySet<string> = new Set([
  SERVES_KEY,
  SERVES_DERIVED_KEY,
  SERVES_SINCE_KEY,
  REQUESTER_SCOPE_ENFORCE_KEY,
]);

function isReadPolicyConfigKey(key: string): boolean {
  return (
    key.startsWith('access.')
    || key.startsWith('visibility.')
    || key.startsWith('mcp.stdio_')
    || READ_POLICY_EXACT_KEYS.includes(key)
  );
}

/**
 * Semantic DB-to-DB read-policy parity check (never reading `process.env`):
 * - Fails closed if either `config` table is unreadable.
 * - Compares `servesPolicyFrom()` on current and post-`copyMigrationConfig` target (where
 *   0 migrated `access_members` makes `config_serves_refresh` rewrite `access.serves_derived`
 *   to `'one'`), allowing explicit `access.serves='several'` resume and sticky `access.serves_since`.
 * - Allows target `access.restrictions_present='1'` (tighter-only; stamped automatically when
 *   `copyMigrationPages` inserts `readable_by` pages).
 * - Rejects any other pre-existing target read-policy override that differs from source.
 */
function hasTargetPolicyMismatch(
  sourceCfg: { ok: boolean; map: Map<string, string> },
  targetCfg: { ok: boolean; map: Map<string, string> },
): boolean {
  if (!sourceCfg.ok || !targetCfg.ok) return true;
  const sourceObj = Object.fromEntries(sourceCfg.map);
  const targetObj = Object.fromEntries(targetCfg.map);
  const sourceServes = servesPolicyFrom(sourceObj);
  const targetNowServes = servesPolicyFrom(targetObj);
  const targetAfterServes = servesPolicyFrom({ ...targetObj, ...sourceObj, [SERVES_DERIVED_KEY]: 'one' });
  if (sourceServes.several && sourceServes.enforce) {
    if (!targetAfterServes.several || !targetAfterServes.enforce) return true;
    if (targetCfg.map.has(SERVES_KEY) && !targetNowServes.several) return true;
  }
  if (sourceServes.enforce && !targetNowServes.enforce) return true;

  let targetHasRemotePrivacyKey = false;
  for (const [key, targetVal] of targetCfg.map) {
    if (key === HONOR_ALIASES_KEY || SERVES_POLICY_KEYS.has(key) || !isReadPolicyConfigKey(key)) continue;
    if (key === ACCESS_RESTRICTIONS_KEY && targetVal === '1') continue;
    if (REMOTE_PRIVACY_EXACT_KEYS.includes(key)) targetHasRemotePrivacyKey = true;
    if (sourceCfg.map.get(key) !== targetVal) return true;
  }
  if (
    targetHasRemotePrivacyKey
    && sourceCfg.map.get(ACCESS_RESTRICTIONS_KEY) === '1'
    && targetCfg.map.get(ACCESS_RESTRICTIONS_KEY) !== '1'
  ) {
    return true;
  }
  return false;
}

async function resolveSchemaVersion(
  engine: BrainEngine,
  cfg: { ok: boolean; map: Map<string, string> },
): Promise<number | undefined> {
  if (schemaVersionSeen(engine) === undefined && 'getConfig' in engine && typeof engine.getConfig === 'function') {
    await recordSchemaVersionIfKnown(engine);
  }
  const seen = schemaVersionSeen(engine);
  if (seen === undefined || !cfg.ok) return undefined;
  const rawDbVer = cfg.map.get('version');
  if (rawDbVer === undefined) return seen;
  const dbVer = Number.parseInt(rawDbVer, 10);
  return Number.isFinite(dbVer) ? Math.min(seen, dbVer) : undefined;
}

function withStrictAnonymousAccess<T>(schemaVer: number, honorAliases: boolean, fn: () => T): T {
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
        honorAliases,
      },
      () => withSchemaVersion(schemaVer, fn),
    ),
  );
}

function renderSnapshotPrivacySql(honorAliases: boolean, alias: string, hasTypeCol: boolean): string {
  if (hasTypeCol) {
    return withoutCallerAccess(() => withCallerAccess({ honorAliases }, () => privateSnapshotFilterFragment(alias)));
  }
  const aliasPart = honorAliases ? ` AND NOT (${alias}.frontmatter->>'visibility' IS NULL AND ${privacyAliasSql(alias)})` : '';
  return `(COALESCE(${alias}.frontmatter->>'visibility', 'world') <> 'private' AND NOT COALESCE(${alias}.frontmatter ? 'pinned_question', false)${aliasPart})`;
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
  pagesTableAlias = 'pages',
): { eligiblePredicate: string; softDeletedPredicate: string } {
  const hasDeletedAt = pageCols.includes('deleted_at');
  if (!hasDeletedAt) return { eligiblePredicate: 'TRUE', softDeletedPredicate: 'FALSE' };
  const hasPageId = fileCols.includes('page_id');
  const hasPageSlug = fileCols.includes('page_slug');
  const fileSourceExpr = fileCols.includes('source_id') ? "COALESCE(f.source_id, 'default')" : "'default'";
  const pageSourceMatch = pageCols.includes('source_id') ? ` AND dp.source_id = ${fileSourceExpr}` : '';
  const softDeletedParts: string[] = [];
  if (hasPageId) {
    softDeletedParts.push(`(f.page_id IS NOT NULL AND EXISTS (SELECT 1 FROM ${pagesTableAlias} dp WHERE dp.id = f.page_id AND dp.deleted_at IS NOT NULL))`);
  }
  if (hasPageSlug) {
    const unboundCond = hasPageId ? 'f.page_id IS NULL AND ' : '';
    softDeletedParts.push(`(${unboundCond}f.page_slug IS NOT NULL AND EXISTS (SELECT 1 FROM ${pagesTableAlias} dp WHERE dp.slug = f.page_slug${pageSourceMatch} AND dp.deleted_at IS NOT NULL))`);
  }
  if (softDeletedParts.length === 0) return { eligiblePredicate: 'TRUE', softDeletedPredicate: 'FALSE' };
  const softDeletedPredicate = `(${softDeletedParts.join(' OR ')})`;
  return { eligiblePredicate: `NOT ${softDeletedPredicate}`, softDeletedPredicate };
}

/**
 * Builds the source `files` read query scoped strictly to pages referenced by `files`
 * (`O(|files|)` via `file_refs` / `matched_ids` / `matched_pages`) and computes per-page,
 * per-layer read-guard flags on `source` matching `fileReadableSql` / `privatePagesFilterForCaller`:
 *
 * - `__has_unmigrated_guard`: TRUE when ANY matching source page (`sp.id = f.page_id OR sp.slug = f.page_slug`)
 *   is (a) an uncopied soft-deleted page that is non-world-readable under any layer (or collides with a live
 *   labelled page), (b) a live page carrying unmigrated mandatory access (`folderRestrictedSql`,
 *   `NOT originAllowedSql`, or non-source `owner_only` lineage/marks/`closed` fallback), or (c) on a v283+
 *   source whose schema version is unknown or < 285. No surviving weaker guard on another layer or page can mask this.
 * - `__guarded_live_by_id` / `__guarded_live_by_slug`: exact per-page surviving guards (`readable_by` / `page_readers`,
 *   `owner_only` source, `pinned_question`, `privacyPartSql`) that target MUST preserve on each matching live page.
 */
function buildSourceFilesQuery(opts: {
  cols: readonly string[];
  sourceCols: readonly string[];
  sourcePageCols: readonly string[];
  sourceHasSources: boolean;
  sourceSchemaVer: number | undefined;
  sourceHonor: boolean;
}): string {
  const { cols, sourceCols, sourcePageCols, sourceHasSources, sourceSchemaVer, sourceHonor } = opts;
  const selectCols = cols.map((c) => {
    if (c === 'metadata') return 'f."metadata"::text AS "metadata"';
    if (c === 'size_bytes') return 'f."size_bytes"::text AS "size_bytes"';
    if (c === 'created_at') return `to_char(f."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at"`;
    return `f."${c}"`;
  });
  const fileHasPageId = sourceCols.includes('page_id');
  const fileHasPageSlug = sourceCols.includes('page_slug');
  const fileHasSourceId = sourceCols.includes('source_id');
  const pageHasId = sourcePageCols.includes('id');
  const pageHasSlug = sourcePageCols.includes('slug');
  const pageHasSourceId = sourcePageCols.includes('source_id');
  const pageHasDeletedAt = sourcePageCols.includes('deleted_at');
  const orderCol = cols.includes('id') ? 'f.id' : cols.includes('storage_path') ? 'f.storage_path' : `f.${cols[0]}`;

  if (sourcePageCols.length === 0 || !pageHasId) {
    const failClosedWithoutId = sourcePageCols.length > 0 && fileHasPageSlug ? '(f.page_slug IS NOT NULL)' : 'FALSE';
    return `SELECT ${selectCols.join(', ')},
              FALSE AS __is_soft_deleted,
              NULL::text AS __page_slug,
              NULL::text AS __page_source_id,
              '[]'::json AS __slug_live_pages,
              ${failClosedWithoutId} AS __has_unmigrated_guard,
              NULL::json AS __guarded_live_by_id,
              '[]'::json AS __guarded_live_by_slug
         FROM files f
        ORDER BY ${orderCol}`;
  }

  const { softDeletedPredicate } = buildLiveFilesClauses(sourceCols, sourcePageCols, 'matched_pages');
  const spSourceExpr = pageHasSourceId ? "COALESCE(sp.source_id, 'default')" : "'default'::text";
  const spDeletedExpr = pageHasDeletedAt ? '(sp.deleted_at IS NOT NULL)' : 'FALSE';
  const sourceHasFullAccess = hasFullAccessPageColumns(sourcePageCols);

  const g = {
    unmigrated: 'TRUE',
    needsReaders: 'FALSE',
    pageReaders: 'NULL::text[]',
    hasReadableBy: 'FALSE',
    readableByJson: 'NULL::jsonb',
    needsOwnerOnlySource: 'FALSE',
    needsPinned: 'FALSE',
    needsPrivacy: 'FALSE',
  };

  if (sourceHasFullAccess) {
    if (sourceSchemaVer !== undefined && sourceSchemaVer >= FULL_ACCESS_PREDICATE_MIN_SCHEMA) {
      const worldReadableSql = withStrictAnonymousAccess(sourceSchemaVer, sourceHonor, () => remoteReadFloorSql('sp'));
      const folderRestricted = withStrictAnonymousAccess(sourceSchemaVer, sourceHonor, () => folderRestrictedSql('sp'));
      const originAllowed = withStrictAnonymousAccess(sourceSchemaVer, sourceHonor, () => originAllowedSql('sp'));
      const ownerOnlyPage = ownerOnlyPageSql('sp', ownerOnlyForm(sourceSchemaVer));
      const ownerOnlySrc = sourceHasSources ? ownerOnlySourceSql('sp.source_id') : 'FALSE';
      const privacySql = withStrictAnonymousAccess(sourceSchemaVer, sourceHonor, () => privacyPartSql('sp'));
      g.unmigrated = `CASE WHEN ${spDeletedExpr} THEN ((${worldReadableSql}) IS NOT TRUE)
        ELSE (((${folderRestricted}) IS NOT FALSE) OR ((${originAllowed}) IS NOT TRUE)
          OR (((${ownerOnlyPage}) IS NOT FALSE) AND NOT COALESCE(${ownerOnlySrc}, FALSE))) END`;
      g.needsReaders = "COALESCE(sp.page_readers IS NOT NULL OR (sp.frontmatter ? 'readable_by'), FALSE)";
      g.pageReaders = 'sp.page_readers';
      g.hasReadableBy = "COALESCE(sp.frontmatter ? 'readable_by', FALSE)";
      g.readableByJson = "sp.frontmatter->'readable_by'";
      g.needsOwnerOnlySource = `COALESCE(${ownerOnlySrc}, FALSE)`;
      g.needsPinned = "COALESCE(sp.frontmatter ? 'pinned_question', FALSE)";
      g.needsPrivacy = `((${privacySql}) IS NOT TRUE)`;
    }
  } else if (
    !sourcePageCols.includes('page_readers')
    && !sourcePageCols.includes('folder_rule_ids')
    && (sourceSchemaVer === undefined || sourceSchemaVer < 282)
    && sourcePageCols.includes('frontmatter')
  ) {
    const hasTypeCol = sourcePageCols.includes('type');
    const hasReadableBy = "COALESCE(sp.frontmatter ? 'readable_by', FALSE)";
    const hasPinned = "COALESCE(sp.frontmatter ? 'pinned_question', FALSE)";
    const ownerOnlySrc = sourceHasSources && pageHasSourceId ? `COALESCE(${ownerOnlySourceSql('sp.source_id')}, FALSE)` : 'FALSE';
    const isLifeChronicle = hasTypeCol
      ? "COALESCE(sp.type = 'event' AND sp.frontmatter->>'captured_via' LIKE 'life-chronicle:%', FALSE)"
      : 'FALSE';
    const hasDerived = `COALESCE((sp.frontmatter ? 'derived_from')${hasTypeCol
      ? " OR sp.type IN ('atom', 'question') OR (sp.type = 'concept' AND sp.frontmatter->>'synthesized_by' IS NOT NULL) OR (sp.type = 'event' AND sp.frontmatter->>'captured_via' LIKE 'life-chronicle:%')"
      : ''}, FALSE)`;
    const sameSrc = (a: string) => (pageHasSourceId ? `${a}.source_id = sp.source_id AND ` : '');
    const declaredPrivOrigin = (delCond: string) => (pageHasSlug
      ? `(jsonb_typeof(sp.frontmatter->'derived_from') IN ('array', 'string') AND EXISTS (
          SELECT 1 FROM pages do_p
           WHERE ${sameSrc('do_p')}do_p.frontmatter->>'visibility' = 'private'${delCond}
             AND do_p.slug = ANY(ARRAY(
               SELECT regexp_replace(d.slug, '\\.md$', '') FROM jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(sp.frontmatter->'derived_from') = 'array' THEN sp.frontmatter->'derived_from'
                      ELSE jsonb_build_array(sp.frontmatter->'derived_from') END) AS d(slug)))))`
      : "(sp.frontmatter ? 'derived_from')");
    const atomPrivOrigin = (delCond: string) => (hasTypeCol && pageHasSlug
      ? `(sp.type = 'atom' AND EXISTS (
          SELECT 1 FROM pages ao_p
           WHERE ${sameSrc('ao_p')}ao_p.frontmatter->>'visibility' = 'private'${delCond}
             AND ao_p.slug = ANY(ARRAY[NULLIF(sp.frontmatter->>'source_slug', '')]
               || CASE WHEN jsonb_typeof(sp.frontmatter->'source_slugs') = 'array'
                       THEN ARRAY(SELECT jsonb_array_elements_text(sp.frontmatter->'source_slugs'))
                       ELSE ARRAY[]::text[] END)))`
      : 'FALSE');
    const softDelPrivOrigin = pageHasDeletedAt
      ? `(${declaredPrivOrigin(' AND do_p.deleted_at IS NOT NULL')} OR ${atomPrivOrigin(' AND ao_p.deleted_at IS NOT NULL')})`
      : 'FALSE';
    const livePrivOrigin = `(${declaredPrivOrigin(pageHasDeletedAt ? ' AND do_p.deleted_at IS NULL' : '')} OR ${atomPrivOrigin(pageHasDeletedAt ? ' AND ao_p.deleted_at IS NULL' : '')})`;
    const snapshotHidden = `((${renderSnapshotPrivacySql(sourceHonor, 'sp', hasTypeCol)}) IS NOT TRUE)`;
    g.unmigrated = `CASE WHEN ${spDeletedExpr} THEN (${hasReadableBy} OR ${hasPinned} OR ${ownerOnlySrc} OR ${hasDerived} OR ${snapshotHidden}) ELSE (${isLifeChronicle} OR ${softDelPrivOrigin}) END`;
    g.needsReaders = hasReadableBy;
    g.hasReadableBy = hasReadableBy;
    g.readableByJson = "sp.frontmatter->'readable_by'";
    g.needsOwnerOnlySource = ownerOnlySrc;
    g.needsPinned = hasPinned;
    g.needsPrivacy = `(${snapshotHidden} OR ${livePrivOrigin})`;
  }

  const guardObjSql = (alias: string) => `json_build_object(
    'source_id', ${alias}.sp_source_id, 'slug', ${alias}.slug,
    'needs_readers_guard', ${alias}.needs_readers_guard, 'page_readers', ${alias}.page_readers,
    'has_readable_by', ${alias}.has_readable_by, 'readable_by_json', ${alias}.readable_by_json,
    'source_has_page_readers_col', ${sourceHasFullAccess ? 'TRUE' : 'FALSE'},
    'needs_owner_only_source', ${alias}.needs_owner_only_source,
    'needs_pinned_question', ${alias}.needs_pinned_question,
    'needs_privacy_guard', ${alias}.needs_privacy_guard
  )`;

  const anyLiveGuard = (alias: string) =>
    `(NOT ${alias}.is_soft_deleted AND (${alias}.needs_readers_guard OR ${alias}.needs_owner_only_source OR ${alias}.needs_pinned_question OR ${alias}.needs_privacy_guard))`;

  const matchByIdSql = fileHasPageId && pageHasId
    ? 'SELECT sp.id FROM pages sp WHERE sp.id IN (SELECT page_id FROM file_refs WHERE page_id IS NOT NULL)'
    : 'SELECT NULL::integer AS id WHERE FALSE';
  const matchBySlugSql = fileHasPageSlug && pageHasSlug
    ? 'SELECT sp.id FROM pages sp WHERE sp.slug IN (SELECT page_slug FROM file_refs WHERE page_slug IS NOT NULL)'
    : 'SELECT NULL::integer AS id WHERE FALSE';

  const joinOwnSp = fileHasPageId && pageHasId ? 'LEFT JOIN matched_pages own_sp ON own_sp.id = f.page_id' : '';
  const joinSlugLive = fileHasPageSlug && pageHasSlug ? 'LEFT JOIN slug_live sl ON sl.slug = f.page_slug' : '';
  const joinGid = fileHasPageId && pageHasId ? 'LEFT JOIN page_guards gid ON gid.id = f.page_id' : '';
  const joinGslug = fileHasPageSlug && pageHasSlug ? 'LEFT JOIN guards_by_slug gslug ON gslug.slug = f.page_slug' : '';

  const pageSlugExpr = fileHasPageId && pageHasId && pageHasSlug ? 'own_sp.slug' : 'NULL::text';
  const pageSourceExpr = fileHasPageId && pageHasId
    ? (pageHasSourceId ? "COALESCE(own_sp.source_id, 'default')" : "'default'::text")
    : (fileHasSourceId ? "COALESCE(f.source_id, 'default')" : "'default'::text");
  const slugLivePagesExpr = fileHasPageSlug && pageHasSlug ? "COALESCE(sl.live_pages, '[]'::json)" : "'[]'::json";

  const hasSoftDeletedExpr = `(${fileHasPageId && pageHasId ? 'COALESCE(gid.is_soft_deleted, FALSE)' : 'FALSE'} OR ${fileHasPageSlug && pageHasSlug ? 'COALESCE(gslug.has_soft_deleted, FALSE)' : 'FALSE'})`;
  const hasLiveUnlabelledExpr = `(${fileHasPageId && pageHasId && cols.includes('page_id') ? 'COALESCE(NOT gid.is_soft_deleted AND NOT gid.needs_readers_guard, FALSE)' : 'FALSE'} OR ${fileHasPageSlug && pageHasSlug && cols.includes('page_slug') ? 'COALESCE(gslug.has_live_unlabelled, FALSE)' : 'FALSE'})`;
  const hasUnmigratedExpr = [
    fileHasPageId && pageHasId ? 'COALESCE(gid.unmigrated_guard, FALSE)' : 'FALSE',
    fileHasPageSlug && pageHasSlug ? 'COALESCE(gslug.has_unmigrated, FALSE)' : 'FALSE',
    // Any colliding soft-deleted page denied labelledOnly callers on source; omitting it weakens
    // target unless a live unlabelled page remains reachable for the copied file on target.
    `(${hasSoftDeletedExpr} AND NOT ${hasLiveUnlabelledExpr})`,
  ].join(' OR ');

  const guardedByIdExpr = fileHasPageId && pageHasId
    ? `CASE WHEN gid.id IS NOT NULL AND ${anyLiveGuard('gid')} THEN ${guardObjSql('gid')} ELSE NULL::json END`
    : 'NULL::json';
  const guardedBySlugExpr = fileHasPageSlug && pageHasSlug ? "COALESCE(gslug.guarded_live, '[]'::json)" : "'[]'::json";

  return `WITH file_refs AS (
      SELECT DISTINCT
        ${fileHasPageId ? 'f.page_id' : 'NULL::integer AS page_id'},
        ${fileHasPageSlug ? 'f.page_slug' : 'NULL::text AS page_slug'}
      FROM files f
    ),
    matched_ids AS (
      ${matchByIdSql}
      UNION
      ${matchBySlugSql}
    ),
    matched_pages AS (
      SELECT ${MATCHED_PAGE_METADATA_COLS.filter((c) => sourcePageCols.includes(c)).map((c) => `sp."${c}"`).join(', ')}
      FROM pages sp
      JOIN matched_ids mi ON mi.id = sp.id
    ),
    slug_live AS (
      ${pageHasSlug
        ? `SELECT sp.slug,
                  json_agg(json_build_object('source_id', ${spSourceExpr}, 'slug', sp.slug)) AS live_pages
             FROM matched_pages sp
            WHERE ${pageHasDeletedAt ? 'sp.deleted_at IS NULL' : 'TRUE'}
            GROUP BY sp.slug`
        : "SELECT NULL::text AS slug, '[]'::json AS live_pages WHERE FALSE"}
    ),
    page_guards AS (
      SELECT sp.id,
             ${pageHasSlug ? 'sp.slug' : 'NULL::text AS slug'},
             ${spSourceExpr} AS sp_source_id,
             ${spDeletedExpr} AS is_soft_deleted,
             (${g.unmigrated}) AS unmigrated_guard,
             (${g.needsReaders}) AS needs_readers_guard,
             (${g.pageReaders}) AS page_readers,
             (${g.hasReadableBy}) AS has_readable_by,
             (${g.readableByJson}) AS readable_by_json,
             (${g.needsOwnerOnlySource}) AS needs_owner_only_source,
             (${g.needsPinned}) AS needs_pinned_question,
             (${g.needsPrivacy}) AS needs_privacy_guard
        FROM matched_pages sp
    ),
    guards_by_slug AS (
      ${pageHasSlug
        ? `SELECT pg.slug,
                  BOOL_OR(pg.unmigrated_guard) AS has_unmigrated,
                  BOOL_OR(pg.is_soft_deleted) AS has_soft_deleted,
                  BOOL_OR(NOT pg.is_soft_deleted AND NOT pg.needs_readers_guard) AS has_live_unlabelled,
                  COALESCE(
                    json_agg(${guardObjSql('pg')} ORDER BY pg.sp_source_id, pg.slug)
                      FILTER (WHERE ${anyLiveGuard('pg')}),
                    '[]'::json
                  ) AS guarded_live
             FROM page_guards pg
            GROUP BY pg.slug`
        : "SELECT NULL::text AS slug, FALSE AS has_unmigrated, FALSE AS has_soft_deleted, FALSE AS has_live_unlabelled, '[]'::json AS guarded_live WHERE FALSE"}
    )
    SELECT ${selectCols.join(', ')},
           (${softDeletedPredicate}) AS __is_soft_deleted,
           ${pageSlugExpr} AS __page_slug,
           ${pageSourceExpr} AS __page_source_id,
           ${slugLivePagesExpr} AS __slug_live_pages,
           (${hasUnmigratedExpr}) AS __has_unmigrated_guard,
           ${guardedByIdExpr} AS __guarded_live_by_id,
           ${guardedBySlugExpr} AS __guarded_live_by_slug
      FROM files f
      ${joinOwnSp}
      ${joinSlugLive}
      ${joinGid}
      ${joinGslug}
     ORDER BY ${orderCol}`;
}

/**
 * True when the target database already has any rows in `files`.
 * Used by `runMigrateEngine`'s non-empty target guard so a target populated
 * only with `files` rows is never silently wiped without `--force`.
 * Missing table (42P01) returns false; permission/connection errors propagate.
 */
function createTargetGuardVerifier(opts: {
  target: BrainEngine;
  targetPageCols: readonly string[];
  sourceHasFullAccess: boolean;
  targetHasFullAccess: boolean;
  targetHasSources: boolean;
  targetSchemaVer: number | undefined;
  targetEffectiveHonor: boolean;
  targetPolicyMismatch: boolean;
}): (gp: GuardedLivePageRef, targetPageId: number | null, targetSlug: string | null) => Promise<boolean> {
  const {
    target, targetPageCols, sourceHasFullAccess, targetHasFullAccess, targetHasSources,
    targetSchemaVer, targetEffectiveHonor, targetPolicyMismatch,
  } = opts;
  const targetPrivacySql = targetHasFullAccess && targetSchemaVer !== undefined && targetSchemaVer >= FULL_ACCESS_PREDICATE_MIN_SCHEMA
    ? withStrictAnonymousAccess(targetSchemaVer, targetEffectiveHonor, () => privacyPartSql('tp'))
    : null;
  const targetSnapshotPrivacySql = targetPageCols.includes('frontmatter')
    ? renderSnapshotPrivacySql(targetEffectiveHonor, 'tp', targetPageCols.includes('type'))
    : null;
  const targetHasSourceIdCol = targetPageCols.includes('source_id');
  const targetHasDeletedAtCol = targetPageCols.includes('deleted_at');
  const targetOwnerOnlySrcSql = targetHasSources && targetHasSourceIdCol ? ownerOnlySourceSql('tp.source_id') : 'FALSE';
  const targetGuardCache = new Map<string, boolean>();

  return async (gp, targetPageId, targetSlug) => {
    if (targetPageCols.length === 0 || !targetPageCols.includes('slug')) return false;
    if (sourceHasFullAccess && !targetHasFullAccess) return false;
    if (targetHasFullAccess && (targetSchemaVer === undefined || targetSchemaVer < FULL_ACCESS_PREDICATE_MIN_SCHEMA)) return false;
    if (targetPolicyMismatch) return false;
    if (gp.needs_owner_only_source && (!targetHasSources || !targetHasSourceIdCol)) return false;
    if (gp.needs_readers_guard && !targetPageCols.includes('frontmatter')) return false;
    if (gp.needs_pinned_question && !targetPageCols.includes('frontmatter')) return false;
    if (gp.needs_privacy_guard && !targetHasFullAccess && !targetSnapshotPrivacySql) return false;

    const pageReadersJson = gp.page_readers == null ? null : JSON.stringify(gp.page_readers);
    const readableByJson = gp.readable_by_json === undefined ? null : JSON.stringify(gp.readable_by_json);
    const cacheKey = JSON.stringify([
      gp.source_id, gp.slug, gp.needs_readers_guard, pageReadersJson, gp.has_readable_by,
      gp.source_has_page_readers_col, readableByJson, gp.needs_owner_only_source,
      gp.needs_pinned_question, gp.needs_privacy_guard, targetPageId, targetSlug,
    ]);
    const cached = targetGuardCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const conds: string[] = ['tp.slug = $1'];
    const params: unknown[] = [gp.slug];
    if (targetHasSourceIdCol) {
      params.push(gp.source_id);
      conds.push(`COALESCE(tp.source_id, 'default') = $${params.length}`);
    }
    if (targetHasDeletedAtCol) conds.push('tp.deleted_at IS NULL');

    // Confirm fileReadableSql on target actually reaches tp for the inserted file row.
    const reachParts: string[] = [];
    if (targetPageId != null && targetPageCols.includes('id')) {
      params.push(targetPageId);
      reachParts.push(`tp.id = $${params.length}`);
    }
    if (targetSlug != null) {
      params.push(targetSlug);
      reachParts.push(`tp.slug = $${params.length}`);
    }
    if (reachParts.length === 0) {
      targetGuardCache.set(cacheKey, false);
      return false;
    }
    conds.push(`(${reachParts.join(' OR ')})`);

    if (gp.needs_readers_guard) {
      if (targetHasFullAccess && gp.source_has_page_readers_col) {
        params.push(pageReadersJson);
        const prIdx = params.length;
        params.push(gp.has_readable_by);
        const hrIdx = params.length;
        conds.push(
          `((($${prIdx}::text IS NULL AND tp.page_readers IS NULL) OR ($${prIdx}::text IS NOT NULL AND tp.page_readers IS NOT NULL AND tp.page_readers <@ ARRAY(SELECT jsonb_array_elements_text($${prIdx}::text::jsonb)) AND ARRAY(SELECT jsonb_array_elements_text($${prIdx}::text::jsonb)) <@ tp.page_readers)) AND COALESCE(tp.frontmatter ? 'readable_by', FALSE) = $${hrIdx}::boolean)`,
        );
      } else {
        params.push(readableByJson);
        const rbIdx = params.length;
        const readersMatch = targetHasFullAccess ? ' AND tp.page_readers IS NOT DISTINCT FROM gbrain_access_readers(tp.frontmatter)' : '';
        conds.push(`(COALESCE(tp.frontmatter ? 'readable_by', FALSE) = TRUE AND tp.frontmatter->'readable_by' IS NOT DISTINCT FROM $${rbIdx}::text::jsonb${readersMatch})`);
      }
    }
    if (gp.needs_owner_only_source) conds.push(`COALESCE(${targetOwnerOnlySrcSql}, FALSE) = TRUE`);
    if (gp.needs_pinned_question) conds.push("COALESCE(tp.frontmatter ? 'pinned_question', FALSE) = TRUE");
    if (gp.needs_privacy_guard) conds.push(`((${targetPrivacySql ?? targetSnapshotPrivacySql!}) IS FALSE)`);

    const [row] = await target.executeRaw<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pages tp WHERE ${conds.join(' AND ')}) AS ok`,
      params,
    );
    const ok = row?.ok === true;
    targetGuardCache.set(cacheKey, ok);
    return ok;
  };
}

async function deleteAllTargetFiles(target: BrainEngine): Promise<void> {
  await target.executeRaw('DELETE FROM files');
}

export async function targetHasFileRows(target: BrainEngine): Promise<boolean> {
  try {
    const rows = await target.executeRaw<{ one: number }>('SELECT 1 AS one FROM files LIMIT 1');
    return rows.length > 0;
  } catch (err) { // silent-read-ok: older pre-files target schema has no files table to protect
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'files')) return false;
    throw err;
  }
}

/**
 * Count `files` rows that `copyMigrationFiles` is expected to migrate (live-page
 * attachments + unsorted attachments where `page_id` and `page_slug` are NULL;
 * attachments whose owning source page is soft-deleted are excluded because legacy
 * engine migration omits soft-deleted pages). Orphaned `files.page_id` rows stay
 * counted so `verifyTarget` cannot report parity when they fail to copy.
 */
export async function countMigrationFiles(engine: BrainEngine): Promise<number> {
  const fileCols = await tableColumns(engine, 'files');
  if (fileCols.length === 0) throw new Error('files table is missing; cannot count files');
  const pageCols = await tableColumns(engine, 'pages');
  const { eligiblePredicate } = buildLiveFilesClauses(fileCols, pageCols);
  const whereClause = eligiblePredicate === 'TRUE' ? '' : ` WHERE ${eligiblePredicate}`;
  const rows = await engine.executeRaw<{ count: string }>(
    `SELECT count(*)::text AS count FROM files f${whereClause}`,
  );
  const raw = rows[0]?.count;
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`unexpected files count result: ${JSON.stringify(rows)}`);
  }
  return Number.parseInt(trimmed, 10);
}

/**
 * Copy the `files` table from source to target (#13091):
 * - Wipes target `files` before copying (idempotent across `--force` and retries),
 *   even when the source schema predates the `files` table.
 * - Remaps `page_id` via the source page's `(source_id, slug)` -> target `pages.id`
 *   lookup (fail-closed: an orphaned `page_id` or missing target page records a
 *   `missing_target_page` row failure and blocks the config flip).
 * - Excludes attachments whose owning source page is soft-deleted in the file's own
 *   source (falling back to `'default'` on pre-v23 schemas without `source_id`) and
 *   reports that count in `result.skipped`.
 * - Enforces per-page, per-layer read-guard parity matching `fileReadableSql` /
 *   `privatePagesFilterForCaller` without mutating global `honorAliasEngines`: refuses
 *   with `target_read_guard_missing` whenever any matching source page relies on
 *   unmigrated mandatory access, an uncopied soft-deleted restricted page, or a guard
 *   that target does not preserve on its matching live page.
 */
export async function copyMigrationFiles(
  source: BrainEngine,
  target: BrainEngine,
  onRow?: () => void,
): Promise<MigrateSimpleTableResult> {
  const result: MigrateSimpleTableResult = { copied: 0, failed: [], table_missing: false, skipped: 0 };
  const [sourceCols, targetCols, sourcePageCols, targetPageCols, sourceSourcesCols, targetSourcesCols] = await Promise.all([
    tableColumns(source, 'files'),
    tableColumns(target, 'files'),
    tableColumns(source, 'pages'),
    tableColumns(target, 'pages'),
    tableColumns(source, 'sources'),
    tableColumns(target, 'sources'),
  ]);
  if (sourceCols.length === 0) {
    if (targetCols.length > 0) await deleteAllTargetFiles(target);
    return { copied: 0, failed: [], table_missing: true };
  }
  if (targetCols.length === 0) {
    throw new Error('Target schema is missing the files table (run initSchema on target before migrating).');
  }
  const cols = sourceCols.filter((c) => targetCols.includes(c));
  if (cols.length === 0) {
    throw new Error('Target files table shares no columns with source files table.');
  }

  const [sourceCfg, targetCfg] = await Promise.all([
    readConfigMapNoMutate(source),
    readConfigMapNoMutate(target),
  ]);
  const [sourceSchemaVer, targetSchemaVer] = await Promise.all([
    resolveSchemaVersion(source, sourceCfg),
    resolveSchemaVersion(target, targetCfg),
  ]);

  const sourceHonor = sourceCfg.ok ? parseHonorAliasesConfig(sourceCfg.map.get(HONOR_ALIASES_KEY)) : true;
  const targetHonor = targetCfg.ok ? parseHonorAliasesConfig(targetCfg.map.get(HONOR_ALIASES_KEY)) : false;
  // copyMigrationConfig copies source's visibility.honor_aliases onto target afterwards,
  // so target can rely on privacy aliases only when BOTH source and target honor them.
  const targetEffectiveHonor = sourceHonor && targetHonor;
  const targetPolicyMismatch = hasTargetPolicyMismatch(sourceCfg, targetCfg);

  const sourceHasFullAccess = hasFullAccessPageColumns(sourcePageCols);
  const targetHasFullAccess = hasFullAccessPageColumns(targetPageCols);
  const sourceHasSources = sourceSourcesCols.length > 0;
  const targetHasSources = targetSourcesCols.length > 0;

  // Wipe before inserting so retries and --force runs never accumulate stale rows.
  await deleteAllTargetFiles(target);

  // Build (source_id, slug) -> target pages.id map for live target pages.
  const targetPageMap = new Map<string, number>();
  const canRemapPageId = cols.includes('page_id') && targetPageCols.includes('id') && targetPageCols.includes('slug');
  if (targetPageCols.includes('id') && targetPageCols.includes('slug')) {
    const targetHasSourceId = targetPageCols.includes('source_id');
    const targetDeletedFilter = targetPageCols.includes('deleted_at') ? 'WHERE deleted_at IS NULL' : '';
    const targetPages = await target.executeRaw<{ id: number; slug: string; source_id?: string }>(
      `SELECT id, slug${targetHasSourceId ? ", COALESCE(source_id, 'default') AS source_id" : ''} FROM pages ${targetDeletedFilter}`,
    );
    for (const p of targetPages) {
      targetPageMap.set(`${p.source_id ?? 'default'}\0${p.slug}`, Number(p.id));
    }
  }

  const sourceQuery = buildSourceFilesQuery({
    cols,
    sourceCols,
    sourcePageCols,
    sourceHasSources,
    sourceSchemaVer,
    sourceHonor,
  });
  const rawRows = await source.executeRaw<Record<string, unknown>>(sourceQuery, undefined, { jitOff: true });

  const verifyTargetPageGuardParity = createTargetGuardVerifier({
    target,
    targetPageCols,
    sourceHasFullAccess,
    targetHasFullAccess,
    targetHasSources,
    targetSchemaVer,
    targetEffectiveHonor,
    targetPolicyMismatch,
  });

  const placeholders = cols.map((c, i) => {
    const idx = `$${i + 1}`;
    if (c === 'page_id') return `${idx}::integer`;
    if (c === 'metadata') return `COALESCE(${idx}::text::jsonb, '{}'::jsonb)`;
    if (c === 'size_bytes') return `${idx}::text::bigint`;
    if (c === 'created_at') return `COALESCE(${idx}::text::timestamptz, now())`;
    return idx;
  });
  const insertSql = `INSERT INTO files (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders.join(', ')})`;

  for (const rawRow of rawRows) {
    const row = nullifyUndefinedColumns(rawRow);
    if (row.__is_soft_deleted === true) {
      result.skipped = (result.skipped ?? 0) + 1;
      continue;
    }

    let resolvedPageId: number | null = null;
    if (canRemapPageId && row.page_id != null) {
      const srcSlug = row.__page_slug == null ? null : String(row.__page_slug);
      const srcSource = row.__page_source_id == null ? 'default' : String(row.__page_source_id);
      const mapped = srcSlug == null ? undefined : targetPageMap.get(`${srcSource}\0${srcSlug}`);
      if (mapped === undefined) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'missing_target_page',
          reason: srcSlug == null
            ? `source page_id ${String(row.page_id)} has no matching source page row`
            : `target page (${srcSource}, ${srcSlug}) is missing; refusing to orphan file row`,
        });
        onRow?.();
        continue;
      }
      resolvedPageId = mapped;
    }
    const livePages = row.page_slug != null
      ? parseJsonArray<{ source_id?: string; slug?: string }>(row.__slug_live_pages)
      : [];
    if (row.page_slug != null) {
      const missingLive = livePages.filter(
        (lp) => lp.slug != null && !targetPageMap.has(`${lp.source_id ?? 'default'}\0${lp.slug}`),
      );
      if (missingLive.length > 0) {
        result.failed.push({
          id: String(row.id ?? row.storage_path ?? '?'),
          code: 'missing_target_page',
          reason: `live source page(s) for slug ${String(row.page_slug)} are missing on target (${missingLive.map((m) => `${m.source_id ?? 'default'}/${m.slug}`).join(', ')}); refusing to copy file without its live page(s)`,
        });
        onRow?.();
        continue;
      }
    }

    const targetPageId = canRemapPageId ? resolvedPageId : (row.page_id == null ? null : Number(row.page_id));
    const targetSlug = row.page_slug == null ? null : String(row.page_slug);

    if (row.__has_unmigrated_guard === true) {
      result.failed.push({
        id: String(row.id ?? row.storage_path ?? '?'),
        code: 'target_read_guard_missing',
        reason: `attachment relies on an unmigrated or uncopied read guard on source${targetSlug ? ` (slug ${targetSlug})` : ''}; refusing to copy without its read guard`,
      });
      onRow?.();
      continue;
    }

    if (targetPolicyMismatch && (row.page_id != null || livePages.length > 0)) {
      result.failed.push({
        id: String(row.id ?? row.storage_path ?? '?'),
        code: 'target_read_guard_missing',
        reason: `target config has pre-existing read-policy overrides differing from source${targetSlug ? ` (slug ${targetSlug})` : ''}; refusing to copy page-linked file`,
      });
      onRow?.();
      continue;
    }

    const guardedMap = new Map<string, GuardedLivePageRef>();
    const byIdGuard = parseJsonObject<GuardedLivePageRef>(row.__guarded_live_by_id);
    if (byIdGuard) guardedMap.set(`${byIdGuard.source_id}\0${byIdGuard.slug}`, byIdGuard);
    for (const gp of parseJsonArray<GuardedLivePageRef>(row.__guarded_live_by_slug)) {
      guardedMap.set(`${gp.source_id}\0${gp.slug}`, gp);
    }

    let missingTargetGuard = false;
    for (const gp of guardedMap.values()) {
      if (!(await verifyTargetPageGuardParity(gp, targetPageId, targetSlug))) {
        missingTargetGuard = true;
        break;
      }
    }
    if (missingTargetGuard) {
      result.failed.push({
        id: String(row.id ?? row.storage_path ?? '?'),
        code: 'target_read_guard_missing',
        reason: `attachment is protected by a read guard on source${targetSlug ? ` (slug ${targetSlug})` : ''} that target does not preserve; refusing to copy without its read guard`,
      });
      onRow?.();
      continue;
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
