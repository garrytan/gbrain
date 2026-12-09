/**
 * Access member and group writes: one SQL implementation for both engines (rust/docs/store/access-members.md).
 *
 * The member commands (access/members.ts) write members, groups and credential bindings through these. The
 * statements are the text the callers sent through `executeRaw` before, in the same order and the same transactions.
 * The callers keep every input check and every refusal; these only write.
 */
import type { SqlExecutor } from './executor.ts';

/** An enabled member linked to a person of a trusted system, with its groups in `group_id` order. */
export interface LinkedMemberRow { id: string; groups: string[] | null }

/**
 * The enabled member (not disabled, not tombstoned) the link (system, externalId) names, with its groups, or null. The
 * attested-actor check (access/actor.ts linkedMember) reads it; a schema before the link tables fails, and the caller
 * reads that as unlinked.
 */
export async function readLinkedMember(exec: Pick<SqlExecutor, 'executeRaw'>, system: string, externalId: string): Promise<LinkedMemberRow | null> {
  const [row] = await exec.executeRaw<LinkedMemberRow>(
      `SELECT m.id, COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
       FROM access_member_links l JOIN access_members m ON m.id = l.member_id LEFT JOIN access_group_members g ON g.member_id = m.id
       WHERE l.system = $1 AND l.external_id = $2 AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL GROUP BY m.id`, [system, externalId]);
  return row ?? null;
}

export type AccessMemberKind = 'person' | 'audience';

export interface AccessMemberInsert { id: string; displayName: string | null; email: string | null; kind: AccessMemberKind; groups: readonly string[]; bindTokenId: string | null }

async function ensureGroups(exec: SqlExecutor, groups: readonly string[]): Promise<string[]> {
  const created: string[] = [];
  for (const g of groups) {
    const rows = await exec.executeRaw<{ id: string }>('INSERT INTO access_groups (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id', [g]);
    if (rows.length) created.push(g);
  }
  return created;
}

export async function insertAccessMember(exec: SqlExecutor, spec: AccessMemberInsert): Promise<{ groupsCreated: string[] }> {
  return exec.transaction(async tx => {
    await tx.executeRaw('INSERT INTO access_members (id, display_name, email, kind) VALUES ($1, $2, $3, $4)', [spec.id, spec.displayName, spec.email, spec.kind]);
    const groupsCreated = await ensureGroups(tx, spec.groups);
    for (const g of spec.groups) await tx.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [g, spec.id]);
    if (spec.bindTokenId !== null) await tx.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id::text = $1', [spec.bindTokenId, spec.id]);
    return { groupsCreated };
  });
}

export async function setAccessMemberDisabled(exec: SqlExecutor, id: string, disabled: boolean): Promise<void> {
  await exec.executeRaw(disabled
    ? 'UPDATE access_members SET disabled_at = COALESCE(disabled_at, now()), updated_at = now() WHERE id = $1'
    : 'UPDATE access_members SET disabled_at = NULL, updated_at = now() WHERE id = $1', [id]);
}

export async function setAccessMemberEmail(exec: SqlExecutor, id: string, email: string | null): Promise<boolean> {
  const updated = await exec.executeRaw<{ id: string }>('UPDATE access_members SET email = $2, updated_at = now() WHERE id = $1 AND tombstoned_at IS NULL RETURNING id', [id, email]);
  return updated.length > 0;
}

export async function setAccessMemberKind(exec: SqlExecutor, id: string, kind: AccessMemberKind): Promise<void> {
  await exec.executeRaw('UPDATE access_members SET kind = $2, updated_at = now() WHERE id = $1 AND tombstoned_at IS NULL', [id, kind]);
}

export async function tombstoneAccessMember(exec: SqlExecutor, id: string): Promise<void> {
  await exec.transaction(async tx => {
    await tx.executeRaw('UPDATE access_members SET tombstoned_at = now(), disabled_at = COALESCE(disabled_at, now()), email = NULL, updated_at = now() WHERE id = $1', [id]);
    await tx.executeRaw('DELETE FROM access_group_members WHERE member_id = $1', [id]);
  });
}

export async function addAccessGroupMembers(exec: SqlExecutor, groupId: string, memberIds: readonly string[]): Promise<boolean> {
  return exec.transaction(async tx => {
    const created = (await ensureGroups(tx, [groupId])).length > 0;
    for (const m of memberIds) await tx.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, m]);
    return created;
  });
}

export async function removeAccessGroupMembers(exec: SqlExecutor, groupId: string, memberIds: readonly string[]): Promise<void> {
  for (const m of memberIds) await exec.executeRaw('DELETE FROM access_group_members WHERE group_id = $1 AND member_id = $2', [groupId, m]);
}

export async function deleteAccessGroup(exec: SqlExecutor, id: string): Promise<void> {
  await exec.executeRaw('DELETE FROM access_groups WHERE id = $1', [id]);
}

export interface CredentialTarget { kind: 'token' | 'client'; id: string }

export interface CredentialBindingRow {
  member_id: string | null; may_act_for: string[] | null; attest_actor: string | null; attest_ops: string[] | null; attest_sources: string[] | null;
  attest_read: 'person' | 'scope' | null; grant_types?: string[] | null; confidential?: boolean; reads_unscoped?: unknown;
}

export interface CredentialBinding { member: string | null; mayActFor: string[] | null; attestActor: string | null; attestOps: string[] | null; attestSources: string[] | null; attestRead: 'person' | 'scope' | null }

export interface AccessMemberLinkRow { system: string; external_id: string; member_id: string; created_at: Date }

export async function listAccessMemberLinks(exec: SqlExecutor, memberId: string | null): Promise<AccessMemberLinkRow[]> {
  return memberId === null
    ? exec.executeRaw<AccessMemberLinkRow>('SELECT system, external_id, member_id, created_at FROM access_member_links ORDER BY member_id COLLATE "C", system COLLATE "C", external_id COLLATE "C"')
    : exec.executeRaw<AccessMemberLinkRow>('SELECT system, external_id, member_id, created_at FROM access_member_links WHERE member_id = $1 ORDER BY member_id COLLATE "C", system COLLATE "C", external_id COLLATE "C"', [memberId]);
}

export async function readCredentialBindingForUpdate(exec: SqlExecutor, target: CredentialTarget, opts: { readsUnscoped: boolean }): Promise<CredentialBindingRow | undefined> {
  const sql = target.kind === 'token'
    ? (opts.readsUnscoped
      ? 'SELECT member_id, may_act_for, attest_actor, attest_ops, attest_sources, attest_read, reads_unscoped FROM access_tokens WHERE id::text = $1 FOR UPDATE'
      : 'SELECT member_id, may_act_for, attest_actor, attest_ops, attest_sources, attest_read FROM access_tokens WHERE id::text = $1 FOR UPDATE')
    : (opts.readsUnscoped
      ? 'SELECT member_id, may_act_for, attest_actor, attest_ops, attest_sources, attest_read, grant_types, client_secret_hash IS NOT NULL AS confidential, reads_unscoped FROM oauth_clients WHERE client_id = $1 FOR UPDATE'
      : 'SELECT member_id, may_act_for, attest_actor, attest_ops, attest_sources, attest_read, grant_types, client_secret_hash IS NOT NULL AS confidential FROM oauth_clients WHERE client_id = $1 FOR UPDATE');
  const [row] = await exec.executeRaw<CredentialBindingRow>(sql, [target.id]);
  return row;
}

export async function writeCredentialBinding(exec: SqlExecutor, target: CredentialTarget, binding: CredentialBinding): Promise<void> {
  await exec.executeRaw(target.kind === 'token'
    ? 'UPDATE access_tokens SET member_id = $2, may_act_for = $3::text[], attest_actor = $4, attest_ops = $5::text[], attest_sources = $6::text[], attest_read = $7 WHERE id::text = $1'
    : 'UPDATE oauth_clients SET member_id = $2, may_act_for = $3::text[], attest_actor = $4, attest_ops = $5::text[], attest_sources = $6::text[], attest_read = $7 WHERE client_id = $1',
    [target.id, binding.member, binding.mayActFor, binding.attestActor, binding.attestOps, binding.attestSources, binding.attestRead]);
}

export async function writeCredentialReadsUnscoped(exec: SqlExecutor, target: CredentialTarget, readsUnscoped: boolean): Promise<void> {
  await exec.executeRaw(target.kind === 'token'
    ? 'UPDATE access_tokens SET reads_unscoped = CASE WHEN $2::boolean THEN now() ELSE NULL END WHERE id::text = $1'
    : 'UPDATE oauth_clients SET reads_unscoped = CASE WHEN $2::boolean THEN now() ELSE NULL END WHERE client_id = $1', [target.id, readsUnscoped]);
}
