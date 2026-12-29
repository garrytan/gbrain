export interface AccessPolicyExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export const ACCESS_STORE_SQL = `SELECT config->>'access_store' AS store FROM sources WHERE id = $1`;

export async function readAccessStoreConfig(exec: AccessPolicyExec, sourceId: string): Promise<{ store: string | null } | null> {
  const [row] = await exec.executeRaw<{ store: string | null }>(ACCESS_STORE_SQL, [sourceId]);
  return row ? { store: row.store ?? null } : null;
}

export const PREFIX_SLUGS_SQL = 'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND starts_with(slug, $2) ORDER BY slug COLLATE "C"';

export const PREFIXES_SLUGS_SQL = 'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS pfx WHERE starts_with(slug, pfx)) ORDER BY slug COLLATE "C"';

export async function listAccessPrefixSlugs(exec: AccessPolicyExec, sourceId: string, prefixes: string | readonly string[]): Promise<string[]> {
  const rows = typeof prefixes === 'string'
    ? await exec.executeRaw<{ slug: string }>(PREFIX_SLUGS_SQL, [sourceId, prefixes])
    : await exec.executeRaw<{ slug: string }>(PREFIXES_SLUGS_SQL, [sourceId, [...prefixes]]);
  return rows.map(r => r.slug);
}

export interface AccessRuleRow { rule_id: string; prefix: string; readable_by: string[]; covers_derived: boolean }

export type AccessRevisionQuery =
  | { by: 'latest'; sourceId: string }
  | { by: 'revision'; sourceId: string; revision: number }
  | { by: 'recent'; sourceId: string; limit: number }
  | { by: 'operation'; operationId: string };

export type AccessRevisionRow = Record<string, unknown>;

export interface AccessCoverageRow { prefix: string; reason: string; revision: number | string | null; detail: unknown }

export interface AccessPolicyMarks {
  applied: number | null;
  approved: number | null;
  operation?: { revision: number; applied_at: unknown; approved_at: unknown } | null;
}

export const APPLIED_RULES_SQL = 'SELECT rule_id, prefix, readable_by, covers_derived FROM access_rules WHERE source_id = $1 ORDER BY rule_id COLLATE "C"';

export const RECENT_REVISIONS_SQL = 'SELECT * FROM access_policy_revisions WHERE source_id = $1 ORDER BY revision DESC LIMIT $2';

export const LATEST_REVISION_SQL = 'SELECT * FROM access_policy_revisions WHERE source_id = $1 ORDER BY revision DESC LIMIT 1';

export const REVISION_SQL = 'SELECT * FROM access_policy_revisions WHERE source_id = $1 AND revision = $2';

export const OPERATION_REVISION_SQL = 'SELECT * FROM access_policy_revisions WHERE operation_id = $1';

/** Without the rows a restore made (closed-sources.ts): the rule commands neither list nor clear those. */
export const COVERAGE_ROWS_SQL = `SELECT prefix, reason, revision, CASE WHEN detail -> 'purge_replay' IS NULL THEN detail ELSE detail - 'purge_replay' END AS detail FROM access_pending_coverage
  WHERE source_id = $1 AND (detail -> 'purge_replay' IS NULL OR detail - 'purge_replay' <> '{}'::jsonb) ORDER BY reason COLLATE "C", prefix COLLATE "C"`;

export const STATE_UNREADABLE_SQL = 'SELECT gbrain_access_state_unreadable() AS unreadable';

export const POLICY_STATE_COUNT_SQL = 'SELECT count(*)::int AS n FROM access_policy_state WHERE source_id = $1';

export const POLICY_MARKS_SQL = 'SELECT max(revision) FILTER (WHERE applied_at IS NOT NULL) AS applied, max(revision) FILTER (WHERE approved_at IS NOT NULL) AS approved FROM access_policy_revisions WHERE source_id = $1';

export const OPERATION_MARKS_SQL = 'SELECT revision, applied_at, approved_at FROM access_policy_revisions WHERE source_id = $1 AND operation_id = $2';

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function listAccessRules(exec: AccessPolicyExec, sourceId: string): Promise<AccessRuleRow[]> {
  const rows = await exec.executeRaw<{ rule_id: string; prefix: string; readable_by: string[] | null; covers_derived: boolean }>(APPLIED_RULES_SQL, [sourceId]);
  return rows.map(r => ({ rule_id: r.rule_id, prefix: r.prefix, readable_by: [...(r.readable_by ?? [])], covers_derived: r.covers_derived !== false }));
}

export async function readAccessPolicyRevisions(exec: AccessPolicyExec, query: AccessRevisionQuery): Promise<AccessRevisionRow[]> {
  switch (query.by) {
    case 'latest': return exec.executeRaw(LATEST_REVISION_SQL, [query.sourceId]);
    case 'revision': return exec.executeRaw(REVISION_SQL, [query.sourceId, query.revision]);
    case 'recent': return exec.executeRaw(RECENT_REVISIONS_SQL, [query.sourceId, query.limit]);
    case 'operation': return exec.executeRaw(OPERATION_REVISION_SQL, [query.operationId]);
  }
}

export async function listAccessCoverage(exec: AccessPolicyExec, sourceId: string): Promise<AccessCoverageRow[]> {
  return exec.executeRaw<AccessCoverageRow>(COVERAGE_ROWS_SQL, [sourceId]);
}

export async function readAccessStateUnreadable(exec: AccessPolicyExec): Promise<boolean> {
  const [row] = await exec.executeRaw<{ unreadable: boolean }>(STATE_UNREADABLE_SQL);
  return row?.unreadable === true;
}

export async function hasAccessPolicyState(exec: AccessPolicyExec, sourceId: string): Promise<boolean> {
  const [row] = await exec.executeRaw<{ n: number }>(POLICY_STATE_COUNT_SQL, [sourceId]);
  return Number(row?.n ?? 0) > 0;
}

export async function readAccessPolicyMarks(exec: AccessPolicyExec, sourceId: string, operationId?: string): Promise<AccessPolicyMarks> {
  const [marks] = await exec.executeRaw<{ applied: number | string | null; approved: number | string | null }>(POLICY_MARKS_SQL, [sourceId]);
  const out: AccessPolicyMarks = { applied: num(marks?.applied), approved: num(marks?.approved) };
  if (operationId !== undefined) {
    const [row] = await exec.executeRaw<{ revision: number | string; applied_at: unknown; approved_at: unknown }>(OPERATION_MARKS_SQL, [sourceId, operationId]);
    out.operation = row ? { revision: Number(row.revision), applied_at: row.applied_at ?? null, approved_at: row.approved_at ?? null } : null;
  }
  return out;
}

export const WRITE_ACCESS_STORE_SQL = `UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{access_store}', to_jsonb($2::text)) WHERE id = $1`;

export const ENSURE_POLICY_STATE_SQL = 'INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING';

export const LOCK_SOURCE_SQL = 'SELECT 1 FROM sources WHERE id = $1 FOR NO KEY UPDATE';

export const LOCK_POLICY_STATE_SQL = 'SELECT 1 FROM access_policy_state WHERE source_id = $1 FOR UPDATE';

export async function writeAccessStoreConfig(exec: AccessPolicyExec, sourceId: string, store: string): Promise<void> {
  await exec.executeRaw(WRITE_ACCESS_STORE_SQL, [sourceId, store]);
}

export async function ensureAccessPolicyState(exec: AccessPolicyExec, sourceId: string): Promise<void> {
  await exec.executeRaw(ENSURE_POLICY_STATE_SQL, [sourceId]);
}

export async function lockAccessPolicy(exec: AccessPolicyExec, sourceId: string): Promise<void> {
  await exec.executeRaw(LOCK_SOURCE_SQL, [sourceId]);
  await exec.executeRaw(LOCK_POLICY_STATE_SQL, [sourceId]);
}

export const LATEST_SWITCHED_ACCESS_MIGRATION_SQL = `SELECT direction, receipts FROM access_policy_migrations
  WHERE source_id = $1 AND phase = 'switched' ORDER BY updated_at DESC, created_at DESC LIMIT 1`;

export async function readLatestSwitchedAccessMigration(
  exec: AccessPolicyExec,
  sourceId: string,
): Promise<{ direction: string; receipts: Record<string, unknown> } | null> {
  const [row] = await exec.executeRaw<{ direction: string; receipts: unknown }>(LATEST_SWITCHED_ACCESS_MIGRATION_SQL, [sourceId]);
  if (!row) return null;
  const receipts = typeof row.receipts === 'string' ? JSON.parse(row.receipts) : row.receipts;
  return { direction: row.direction, receipts: (receipts && typeof receipts === 'object' ? receipts : {}) as Record<string, unknown> };
}

export interface AccessRevisionInsert {
  source_id: string;
  revision: number;
  rules: unknown;
  digest: string;
  change_kind: string;
  origin: string;
  operation_id: string | null;
  proposed_by: string | null;
  approved_by: string | null;
  approved: boolean;
}

export const MARK_APPLIED_SQL = 'UPDATE access_policy_revisions SET applied_at = now() WHERE source_id = $1 AND applied_at IS NULL';

export const MARK_APPLIED_UP_TO_SQL = 'UPDATE access_policy_revisions SET applied_at = now() WHERE source_id = $1 AND applied_at IS NULL AND revision <= $2';

export const INSERT_REVISION_SQL = `INSERT INTO access_policy_revisions (source_id, revision, rules, digest, change_kind, origin, operation_id, proposed_by, approved_by, approved_at)
      VALUES ($1, $2, $3::text::jsonb, $4, $5, $6, $7, $8, $9, CASE WHEN $10::boolean THEN now() END)`;

export const APPROVE_REVISION_SQL = 'UPDATE access_policy_revisions SET approved_by = $3, approved_at = now() WHERE source_id = $1 AND revision = $2';

export async function insertAccessPolicyRevision(exec: AccessPolicyExec, row: AccessRevisionInsert): Promise<void> {
  await exec.executeRaw(INSERT_REVISION_SQL, [row.source_id, row.revision, JSON.stringify(row.rules), row.digest, row.change_kind, row.origin,
    row.operation_id, row.proposed_by, row.approved_by, row.approved]);
}

export async function markAccessRevisionsApplied(exec: AccessPolicyExec, sourceId: string, upTo?: number): Promise<void> {
  if (upTo === undefined) await exec.executeRaw(MARK_APPLIED_SQL, [sourceId]);
  else await exec.executeRaw(MARK_APPLIED_UP_TO_SQL, [sourceId, upTo]);
}

export async function approveAccessPolicyRevision(exec: AccessPolicyExec, sourceId: string, revision: number, actor: string): Promise<void> {
  await exec.executeRaw(APPROVE_REVISION_SQL, [sourceId, revision, actor]);
}

export type AccessRuleInsert = AccessRuleRow;

export interface AccessRuleChanges { remove: string[]; insert: AccessRuleInsert[]; pending: string[]; revision: number; actor: string }

export interface AccessRestampWindow { last: number | null; scanned: number; changed: number }

export const DELETE_RULE_SQL = 'DELETE FROM access_rules WHERE source_id = $1 AND rule_id = $2';

export const INSERT_RULE_SQL = 'INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, created_by, covers_derived) VALUES ($1, $2, $3, $4::text[], $5, $6, $7)';

export const UPSERT_PENDING_SQL = `INSERT INTO access_pending_coverage (source_id, prefix, reason, revision) VALUES ($1, $2, 'pending', $3)
      ON CONFLICT (source_id, prefix, reason) DO UPDATE SET revision = EXCLUDED.revision`;

export const RESTAMP_WINDOW_SQL = `WITH w AS (SELECT id FROM pages WHERE source_id = $1 AND id > $2 ORDER BY id LIMIT $3),
        u AS (UPDATE pages p SET folder_rule_ids = gbrain_access_folder_rules(p.source_id, p.slug) FROM w
              WHERE p.id = w.id AND p.deleted_at IS NULL AND p.folder_rule_ids IS DISTINCT FROM gbrain_access_folder_rules(p.source_id, p.slug) RETURNING p.id)
      SELECT (SELECT max(id) FROM w) AS last, (SELECT count(*) FROM w)::int AS scanned, (SELECT count(*) FROM u)::int AS changed`;

/**
 * A deleted page that loses a rule becomes private as it loses it, so it comes back closed (`gbrain restore`, and the copy
 * the cleanup keeps). Runs before RESTAMP_ALL_SQL; the labels are those of putKeptPageBack.
 */
export const CLOSE_DELETED_SQL = `UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug),
          frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility": "private", "readable_by": []}'::jsonb
        WHERE source_id = $1 AND deleted_at IS NOT NULL AND NOT folder_rule_ids <@ COALESCE(gbrain_access_folder_rules(source_id, slug), '{}') RETURNING slug`;

export const RESTAMP_ALL_SQL = `UPDATE pages SET folder_rule_ids = gbrain_access_folder_rules(source_id, slug)
        WHERE source_id = $1 AND folder_rule_ids IS DISTINCT FROM gbrain_access_folder_rules(source_id, slug) RETURNING id`;

export const DELETE_PENDING_SQL = `DELETE FROM access_pending_coverage WHERE source_id = $1 AND reason = 'pending'`;

/** A source a restore closed (closed-sources.ts) has a row whose detail is only its marks; one row can stand for both. */
export const DELETE_INVALID_SQL = `WITH both_reasons AS (UPDATE access_pending_coverage SET detail = jsonb_build_object('purge_replay', detail -> 'purge_replay')
    WHERE source_id = $1 AND reason = 'invalid' AND detail -> 'purge_replay' IS NOT NULL)
  DELETE FROM access_pending_coverage WHERE source_id = $1 AND reason = 'invalid' AND detail -> 'purge_replay' IS NULL`;

export const INSERT_INVALID_SQL = `WITH both_reasons AS (UPDATE access_pending_coverage SET detail = $3::text::jsonb || jsonb_build_object('purge_replay', detail -> 'purge_replay')
    WHERE source_id = $1 AND prefix = $2 AND reason = 'invalid' AND detail -> 'purge_replay' IS NOT NULL RETURNING 1)
  INSERT INTO access_pending_coverage (source_id, prefix, reason, detail) SELECT $1, $2, 'invalid', $3::text::jsonb WHERE NOT EXISTS (SELECT 1 FROM both_reasons)`;

export async function applyAccessRuleChanges(exec: AccessPolicyExec, sourceId: string, changes: AccessRuleChanges): Promise<void> {
  for (const id of changes.remove) await exec.executeRaw(DELETE_RULE_SQL, [sourceId, id]);
  for (const r of changes.insert) {
    await exec.executeRaw(INSERT_RULE_SQL, [sourceId, r.rule_id, r.prefix, r.readable_by, changes.revision, changes.actor, r.covers_derived]);
  }
  for (const prefix of changes.pending) await exec.executeRaw(UPSERT_PENDING_SQL, [sourceId, prefix, changes.revision]);
}

export async function restampAccessWindow(exec: AccessPolicyExec, sourceId: string, after: number, batch: number): Promise<AccessRestampWindow> {
  const [row] = await exec.executeRaw<{ last: number | string | null; scanned: number; changed: number }>(RESTAMP_WINDOW_SQL, [sourceId, after, batch]);
  return { last: num(row?.last), scanned: Number(row?.scanned ?? 0), changed: Number(row?.changed ?? 0) };
}

export async function finishAccessRestamp(exec: AccessPolicyExec, sourceId: string): Promise<number> {
  await exec.executeRaw(CLOSE_DELETED_SQL, [sourceId]);
  const changed = await exec.executeRaw<{ id: number }>(RESTAMP_ALL_SQL, [sourceId]);
  await exec.executeRaw(DELETE_PENDING_SQL, [sourceId]);
  await exec.executeRaw(MARK_APPLIED_SQL, [sourceId]);
  return changed.length;
}

export async function replaceAccessInvalidCoverage(exec: AccessPolicyExec, sourceId: string, prefixes: readonly string[], detail: unknown): Promise<void> {
  await exec.executeRaw(DELETE_INVALID_SQL, [sourceId]);
  for (const prefix of prefixes) await exec.executeRaw(INSERT_INVALID_SQL, [sourceId, prefix, JSON.stringify(detail)]);
}
