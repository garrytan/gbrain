/**
 * Folder access reads: one SQL implementation for both engines. The access functions
 * (`gbrain_access_*`) are created by the schema migrations; a caller that wants a failed read
 * to count as restricted catches the error itself (`search/private-visibility.ts`).
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { TimedRawRead } from './entity-reads.ts';
import { edgeTrimSql } from '../edge-whitespace.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
const ACCESS_TABLES_READABLE_SQL = "((NOT pg_catalog.row_security_active('access_rules') OR (EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_arpol WHERE elig_arpol.polrelid = 'access_rules'::pg_catalog.regclass AND elig_arpol.polpermissive AND elig_arpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_arpol.polroles) AS elig_arr(id) WHERE CASE WHEN elig_arr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_arr.id, 'USAGE') END)) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_arrpol WHERE elig_arrpol.polrelid = 'access_rules'::pg_catalog.regclass AND NOT elig_arrpol.polpermissive AND elig_arrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_arrpol.polroles) AS elig_arrr(id) WHERE CASE WHEN elig_arrr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_arrr.id, 'USAGE') END)))) AND (NOT pg_catalog.row_security_active('access_pending_coverage') OR (EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_apcpol WHERE elig_apcpol.polrelid = 'access_pending_coverage'::pg_catalog.regclass AND elig_apcpol.polpermissive AND elig_apcpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_apcpol.polroles) AS elig_apcr(id) WHERE CASE WHEN elig_apcr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_apcr.id, 'USAGE') END)) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_apcrpol WHERE elig_apcrpol.polrelid = 'access_pending_coverage'::pg_catalog.regclass AND NOT elig_apcrpol.polpermissive AND elig_apcrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_apcrpol.polroles) AS elig_apcrr(id) WHERE CASE WHEN elig_apcrr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_apcrr.id, 'USAGE') END)))) AND (NOT pg_catalog.row_security_active('access_policy_state') OR (EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_apspol WHERE elig_apspol.polrelid = 'access_policy_state'::pg_catalog.regclass AND elig_apspol.polpermissive AND elig_apspol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_apspol.polroles) AS elig_apsr(id) WHERE CASE WHEN elig_apsr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_apsr.id, 'USAGE') END)) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_apsrpol WHERE elig_apsrpol.polrelid = 'access_policy_state'::pg_catalog.regclass AND NOT elig_apsrpol.polpermissive AND elig_apsrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_apsrpol.polroles) AS elig_apsrr(id) WHERE CASE WHEN elig_apsrr.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(elig_apsrr.id, 'USAGE') END)))))";

/**
 * Whether a page known by its slug sits under an applied folder rule, under a pending or invalid folder prefix, or
 * this database role cannot read the folder access tables. Judged against the applied rules, not a page row's stamp.
 */
const folderRestrictedStatement = (sourceId: string, slug: string) =>
  renderFragment(sqlFragment`SELECT (gbrain_access_folder_rules(${sourceId}, ${slug}) IS NOT NULL OR gbrain_access_pending_covers(${sourceId}, ${slug}) OR gbrain_access_state_unreadable() OR NOT ${trustedSql(ACCESS_TABLES_READABLE_SQL)}) AS restricted`);

export async function isFolderRestricted(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<boolean> {
  const { text, params } = folderRestrictedStatement(sourceId, slug);
  const [row] = await exec.executeRaw<{ restricted: boolean }>(text, params);
  return row?.restricted === true;
}

export async function isFolderRestrictedTimed(exec: TimedRawRead, sourceId: string, slug: string, timeoutMs: number): Promise<boolean> {
  const { text, params } = folderRestrictedStatement(sourceId, slug);
  const [row] = await exec.executeRaw<{ restricted: boolean }>(text, params, { timeoutMs });
  return row?.restricted === true;
}

/**
 * Where a member lookup reads the member id (access/caller.ts memberIdentityFor): the id itself, the trimmed config
 * value of the key, a live legacy token's member, or a live OAuth client's member.
 */
export type MemberBindingVia = 'member' | 'stdio_config' | 'legacy_token' | 'oauth_client';
/** The engine's own executeRaw, so a statement fault a test injects on the engine reaches the access read. */
export interface MemberLookupRead {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

/**
 * Where a caller's may_act_for list is stored: a live legacy token row (id), a live OAuth client row (client id), or the
 * config value a stdio server reads (config key, mcp.stdio_may_act_for).
 */
export type MayActForVia = 'legacy_token' | 'oauth_client' | 'stdio_config';

/** The statements access/caller.ts mayActForOf ran through executeRaw, by where the list is stored. */
export const MAY_ACT_FOR_SQL: Record<MayActForVia, string> = {
  legacy_token: 'SELECT may_act_for FROM access_tokens WHERE id::text = $1 AND revoked_at IS NULL',
  oauth_client: 'SELECT may_act_for FROM oauth_clients WHERE client_id = $1 AND deleted_at IS NULL',
  stdio_config: 'SELECT value FROM config WHERE key = $1',
};

/**
 * The stored may_act_for of one caller: a live token's or client's list (null when the row is revoked, deleted, absent
 * or holds no list), or the stdio config text as stored (null when the key is unset). The caller parses the text.
 */
export async function readMayActFor(exec: MemberLookupRead, via: MayActForVia, key: string): Promise<string[] | string | null> {
  if (via === 'stdio_config') {
    const [row] = await exec.executeRaw<{ value: string | null }>(MAY_ACT_FOR_SQL.stdio_config, [key]);
    return row?.value ?? null;
  }
  const [row] = await exec.executeRaw<{ may_act_for: unknown }>(MAY_ACT_FOR_SQL[via], [key]);
  return Array.isArray(row?.may_act_for) ? row!.may_act_for as string[] : null;
}

/** A live (enabled, not tombstoned) access member and its groups, by group id. */
export interface LiveMemberRow {
  id: string;
  groups: string[];
}

/**
 * The statement access/caller.ts liveIdentity ran through executeRaw for `via`, with `key` bound as its one parameter
 * ($1); the text is pinned byte for byte by test/engine-sql-caller-raw-sql-pins.test.ts.
 */
export function liveMemberStatement(via: MemberBindingVia, key: string): { text: string; params: unknown[] } {
  const member = via === 'member' ? sqlFragment`${key}`
    : via === 'stdio_config' ? sqlFragment`SELECT ${trustedSql(edgeTrimSql('value'))} FROM config WHERE key = ${key}`
    : via === 'legacy_token' ? sqlFragment`SELECT member_id FROM access_tokens WHERE id::text = ${key} AND revoked_at IS NULL`
    : sqlFragment`SELECT member_id FROM oauth_clients WHERE client_id = ${key} AND deleted_at IS NULL`;
  return renderFragment(sqlFragment`SELECT m.id, COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id
  WHERE m.id = (${member}) AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
  GROUP BY m.id`);
}

/**
 * The live member `key` names through `via`, or null when there is none (unknown, disabled, tombstoned, unbound). A
 * failure is thrown unchanged: the caller tells a schema older than the member tables from a transient failure.
 */
export async function readLiveMember(exec: MemberLookupRead, via: MemberBindingVia, key: string): Promise<LiveMemberRow | null> {
  const { text, params } = liveMemberStatement(via, key);
  const [row] = await exec.executeRaw<LiveMemberRow>(text, params);
  return row ?? null;
}

/** An applied folder rule and the readers it names. */
export interface FolderRuleRow {
  source_id: string;
  rule_id: string;
  readable_by: string[];
}

/** A folder prefix that reads as nobody: a narrowing being stamped, an invalid policy file, or `!unreadable`. */
export interface FolderCoverageRow {
  source_id: string;
  prefix: string;
}

/** The applied folder rules whose readers meet `readers`, and every prefix that reads as nobody. */
export interface FolderAccessRows {
  rules: FolderRuleRow[];
  coverage: FolderCoverageRow[];
}

/** The statement access/caller.ts folderAccessForAll ran for the rules any of `readers` ($1) meets; pinned byte for byte. */
export const FOLDER_RULES_READABLE_BY_SQL = 'SELECT source_id, rule_id, readable_by FROM access_rules WHERE readable_by && $1::text[]';

/**
 * The statement access/caller.ts folderAccessForAll ran for the folder coverage; a database role that cannot read the
 * folder access tables adds `!unreadable` (covers everything). Pinned byte for byte.
 */
export const FOLDER_COVERAGE_SQL = renderFragment(sqlFragment`SELECT * FROM (SELECT DISTINCT source_id, prefix FROM access_pending_coverage
      UNION ALL SELECT '!unreadable', '' WHERE gbrain_access_state_unreadable() OR NOT ${trustedSql(ACCESS_TABLES_READABLE_SQL)}) c ORDER BY source_id COLLATE "C", prefix COLLATE "C"`).text;

/**
 * The folder access rows a caller's record is built from (access/caller.ts folderAccessForAll): the applied rules any
 * of `readers` meets (none read when `readers` is empty) and the folder coverage. A failure is thrown unchanged: the
 * caller counts it as nothing satisfied and everything covered.
 */
export async function readFolderAccess(exec: MemberLookupRead, readers: readonly string[]): Promise<FolderAccessRows> {
  const rules = readers.length ? await exec.executeRaw<FolderRuleRow>(FOLDER_RULES_READABLE_BY_SQL, [[...readers]]) : [];
  const coverage = await exec.executeRaw<FolderCoverageRow>(FOLDER_COVERAGE_SQL);
  return { rules, coverage };
}

/** The enabled members and the existing groups an asserted audience names. */
export interface AudiencePrincipalRows {
  members: LiveMemberRow[];
  groups: string[];
}

/** The statements access/caller.ts resolveAudienceIdentities ran through executeRaw: the members, then the groups. */
export const AUDIENCE_MEMBERS_SQL = `SELECT m.id, COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id
  WHERE m.id = ANY($1::text[]) AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
  GROUP BY m.id`;
export const AUDIENCE_GROUPS_SQL = 'SELECT id FROM access_groups WHERE id = ANY($1::text[])';

/**
 * Which of `memberIds` are enabled, untombstoned members (each with its groups) and which of `groupIds` are existing
 * groups. An empty list reads nothing. A failure is thrown unchanged; the caller reads every entry as unknown.
 */
export async function readAudiencePrincipals(exec: MemberLookupRead, memberIds: readonly string[], groupIds: readonly string[]): Promise<AudiencePrincipalRows> {
  const members = memberIds.length ? await exec.executeRaw<LiveMemberRow>(AUDIENCE_MEMBERS_SQL, [memberIds]) : [];
  const groups = groupIds.length ? (await exec.executeRaw<{ id: string }>(AUDIENCE_GROUPS_SQL, [groupIds])).map(r => r.id) : [];
  return { members: members.map(r => ({ id: r.id, groups: r.groups ?? [] })), groups };
}

/** One access_members row with its groups (sorted group ids), as access/members.ts turns it into a MemberRecord. */
export interface AccessMemberRow {
  id: string;
  display_name: string | null;
  email: string | null;
  kind: string | null;
  labelled_only: boolean | null;
  disabled_at: unknown;
  tombstoned_at: unknown;
  created_at: unknown;
  groups: string[];
}

/**
 * Which members to read: the one member with this id (any status), the members declaring this email (any status), or
 * every member (removed ones only when asked).
 */
export type AccessMemberLookup = { id: string } | { email: string } | { includeRemoved: boolean };

/**
 * The statements access/members.ts getMember, memberByEmail and listMembers ran through executeRaw, each spelled out
 * as one literal (the engine-sql dynamic-SQL guard): the member columns and groups, then the filter.
 */
export const ACCESS_MEMBER_SQL = {
  by_id: `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id WHERE m.id = $1 GROUP BY m.id`,
  by_email: `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id WHERE m.email = $1 GROUP BY m.id ORDER BY m.id COLLATE "C"`,
  live: `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id WHERE m.tombstoned_at IS NULL GROUP BY m.id ORDER BY m.id COLLATE "C"`,
  all: `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id GROUP BY m.id ORDER BY m.id COLLATE "C"`,
} as const;

/**
 * The member rows `by` names, by id: one member by exact id (none when absent), the members whose declared email is
 * exactly `email` (the caller case-folds it), or every member, where a removed
 * (tombstoned) member is filtered out in the statement unless `includeRemoved`. A failure is thrown unchanged.
 */
export async function readAccessMembers(exec: MemberLookupRead, by: AccessMemberLookup): Promise<AccessMemberRow[]> {
  if ('id' in by) return exec.executeRaw<AccessMemberRow>(ACCESS_MEMBER_SQL.by_id, [by.id]);
  if ('email' in by) return exec.executeRaw<AccessMemberRow>(ACCESS_MEMBER_SQL.by_email, [by.email]);
  return exec.executeRaw<AccessMemberRow>(by.includeRemoved ? ACCESS_MEMBER_SQL.all : ACCESS_MEMBER_SQL.live);
}

export interface AccessGroupRow { id: string; members: string[] }

export const ACCESS_GROUP_SQL = {
  all: `SELECT g.id, COALESCE(array_agg(gm.member_id ORDER BY gm.member_id COLLATE "C") FILTER (WHERE gm.member_id IS NOT NULL), '{}') AS members
     FROM access_groups g LEFT JOIN access_group_members gm ON gm.group_id = g.id
      GROUP BY g.id ORDER BY g.id COLLATE "C"`,
  by_id: `SELECT g.id, COALESCE(array_agg(gm.member_id ORDER BY gm.member_id COLLATE "C") FILTER (WHERE gm.member_id IS NOT NULL), '{}') AS members
     FROM access_groups g LEFT JOIN access_group_members gm ON gm.group_id = g.id
     WHERE g.id = $1 GROUP BY g.id ORDER BY g.id COLLATE "C"`,
} as const;

export async function readAccessGroups(exec: MemberLookupRead, id: string | null): Promise<AccessGroupRow[]> {
  const rows = id === null ? await exec.executeRaw<AccessGroupRow>(ACCESS_GROUP_SQL.all) : await exec.executeRaw<AccessGroupRow>(ACCESS_GROUP_SQL.by_id, [id]);
  return rows.map(r => ({ id: r.id, members: r.members ?? [] }));
}

export interface MemberLookupRead {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export const AUDIENCE_KIND_MEMBERS_SQL = `SELECT id FROM access_members WHERE kind = 'audience' AND disabled_at IS NULL AND tombstoned_at IS NULL ORDER BY id COLLATE "C"`;

export async function listAudienceAccessMembers(exec: MemberLookupRead): Promise<string[]> {
  return (await exec.executeRaw<{ id: string }>(AUDIENCE_KIND_MEMBERS_SQL)).map(r => r.id);
}
