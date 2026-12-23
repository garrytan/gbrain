/**
 * The reads and writes behind the person line (access/person-line.ts): the owner's words about a member or a
 * connection, and who first saved each page of a result.
 */
import type { MemberLookupRead } from './access-control.ts';

/** Where a connection's own line is stored: its token row or its OAuth client row. */
export type ConnectionRef = { kind: 'legacy_token' | 'oauth_client'; id: string };

const MEMBER_ABOUT_SQL = 'SELECT kind, about FROM access_members WHERE id = $1 AND disabled_at IS NULL AND tombstoned_at IS NULL';
const CONNECTION_ABOUT_SQL: Record<ConnectionRef['kind'], string> = {
  legacy_token: 'SELECT about FROM access_tokens WHERE id::text = $1 AND revoked_at IS NULL',
  oauth_client: 'SELECT about FROM oauth_clients WHERE client_id = $1 AND deleted_at IS NULL',
};

/** An enabled member's line, and whether the member stands for a group chat or shared assistant (`audience`); null for any other member. */
export async function readMemberAbout(exec: MemberLookupRead, member: string): Promise<{ about: string | null; audience: boolean } | null> {
  const [row] = await exec.executeRaw<{ kind: string; about: string | null }>(MEMBER_ABOUT_SQL, [member]);
  return row ? { about: row.about ?? null, audience: row.kind === 'audience' } : null;
}

export async function readConnectionAbout(exec: MemberLookupRead, connection: ConnectionRef): Promise<string | null> {
  const [row] = await exec.executeRaw<{ about: string | null }>(CONNECTION_ABOUT_SQL[connection.kind], [connection.id]);
  return row?.about ?? null;
}

const CLIENT_MEMBER_SQL = 'SELECT member_id FROM oauth_clients WHERE client_id = $1 AND member_id IS NOT NULL';
const TOKEN_MEMBER_SQL = 'SELECT member_id FROM access_tokens WHERE id::text = $1 AND member_id IS NOT NULL AND revoked_at IS NULL';
const NAMED_TOKEN_MEMBER_SQL = 'SELECT member_id FROM access_tokens WHERE name = $1 AND member_id IS NOT NULL AND revoked_at IS NULL LIMIT 1';

/** The member a token (by name or id) or an OAuth client is bound to. */
export async function readBoundMember(exec: MemberLookupRead, target: { name: string } | { id: string } | { clientId: string }): Promise<string | null> {
  const [sql, value] = 'clientId' in target ? [CLIENT_MEMBER_SQL, target.clientId] : 'id' in target ? [TOKEN_MEMBER_SQL, target.id] : [NAMED_TOKEN_MEMBER_SQL, target.name];
  const [row] = await exec.executeRaw<{ member_id: string }>(sql, [value]);
  return row?.member_id ?? null;
}

/** Whether the owner wrote any line on this brain, so a brain without one says nothing about it. */
export async function anyAboutWritten(exec: MemberLookupRead): Promise<boolean> {
  const [row] = await exec.executeRaw<{ found: boolean }>('SELECT EXISTS (SELECT 1 FROM access_members WHERE about IS NOT NULL) OR EXISTS (SELECT 1 FROM access_tokens WHERE about IS NOT NULL) OR EXISTS (SELECT 1 FROM oauth_clients WHERE about IS NOT NULL) AS found');
  return row?.found === true;
}

export async function writeMemberAbout(exec: MemberLookupRead, member: string, about: string | null): Promise<void> {
  await exec.executeRaw('UPDATE access_members SET about = $2, updated_at = now() WHERE id = $1', [member, about]);
}

export async function writeConnectionAbout(exec: MemberLookupRead, target: { kind: 'token' | 'client'; id: string }, about: string | null): Promise<void> {
  await exec.executeRaw(target.kind === 'token' ? 'UPDATE access_tokens SET about = $2 WHERE id::text = $1' : 'UPDATE oauth_clients SET about = $2 WHERE client_id = $1', [target.id, about]);
}

export interface PageWriterRow { id: number; source_id: string; slug: string; guest: boolean; member: string | null; display_name: string | null }

/**
 * Who first saved each page: the member behind the journaled write whose publication created the page row. The person a
 * shared agent acted for wins over the agent's own member; an audience of several, the local CLI, an import and an
 * unbound connection name nobody. Only a page's first 50 journaled writes are read, so a page with a long history
 * costs no more than a new one.
 */
const PAGE_WRITERS_SQL = `SELECT w.id, w.source_id, w.slug, w.guest, w.member, m.display_name FROM (
  SELECT p.id, p.source_id, p.slug, EXISTS (SELECT 1 FROM guest_sources g WHERE g.source_id = p.source_id) AS guest,
    CASE WHEN jsonb_typeof(q.acting_for) = 'object' THEN q.acting_for->>'member'
      WHEN jsonb_typeof(q.acting_for) = 'array' THEN CASE WHEN jsonb_array_length(q.acting_for) = 1 AND q.acting_for->>0 LIKE 'member:%' THEN substr(q.acting_for->>0, 8) END
      WHEN q.principal_kind = 'legacy_token' THEN (SELECT t.member_id FROM access_tokens t WHERE t.id::text = q.principal_id)
      WHEN q.principal_kind = 'oauth_client' THEN (SELECT c.member_id FROM oauth_clients c WHERE c.client_id = q.principal_id)
      WHEN q.principal_kind = 'local_stdio' THEN q.stdio_member END AS member
  FROM pages p LEFT JOIN LATERAL (
    SELECT r.principal_kind, r.principal_id, r.authority->'actingFor' AS acting_for, r.authority->>'stdioMember' AS stdio_member FROM (
      SELECT * FROM persistence_requests j WHERE j.source_id = p.source_id AND j.slug = p.slug ORDER BY j.sequence LIMIT 50) r
    WHERE r.state = 'committed' AND r.created_at <= p.created_at AND COALESCE(r.published_at, r.completed_at) >= p.created_at
    ORDER BY r.sequence LIMIT 1) q ON true
  WHERE p.id = ANY($1::int[])) w LEFT JOIN access_members m ON m.id = w.member`;

export async function readPageWriters(exec: MemberLookupRead, pageIds: readonly number[]): Promise<PageWriterRow[]> {
  return pageIds.length ? exec.executeRaw<PageWriterRow>(PAGE_WRITERS_SQL, [[...pageIds]]) : [];
}
