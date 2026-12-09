import type { LegacyUnscopedRead } from './brands.ts';



/** The ids `readWriteAttributionNames` resolves, one list per joined table; an empty list runs no statement. */
export interface WriteAttributionNameIds {
  requestIds: string[]; oauthClientIds: string[]; legacyTokenIds: string[]; localWriterIds: string[];
}


/** One write request as an attribution names it; `agent_label` is the text of `authority.agentLabel`. */
export interface WriteRequestAttributionRow { id: string; operation: string; completed_at: Date | string | null; agent_label: string | null }


/** The rows behind each name list: requests, OAuth clients, legacy tokens and local writers (revoked ones included). */
export interface WriteAttributionNames {
  requests: WriteRequestAttributionRow[];
  clients: Array<{ id: string; name: string }>;
  tokens: Array<{ id: string; name: string }>;
  writers: Array<{ id: string; lane: string }>;
}


/** One version snapshot's writer (`w_*`), archiving writer (`a_*`) and trust tier. */
export interface VersionAttributionRow {
  id: number; w_req: string | null; w_kind: string | null; w_id: string | null;
  a_req: string | null; a_kind: string | null; a_id: string | null; trust_tier: string | null;
}


/** A version to attribute: its id and the page it snapshots (the Rust store keys versions by page). */
export interface VersionRef { id: number; page_id: number }


/** The rows that name each attribution: one statement per joined table, whatever the input size. */
export async function readWriteAttributionNames(exec: LegacyUnscopedRead, ids: WriteAttributionNameIds): Promise<WriteAttributionNames> {
  const [requests, clients, tokens, writers] = await Promise.all([
    ids.requestIds.length ? exec.executeRaw<WriteRequestAttributionRow>(
      "SELECT id::text AS id, operation, completed_at, authority->>'agentLabel' AS agent_label FROM persistence_requests WHERE id = ANY($1::uuid[])", [ids.requestIds]) : [],
    ids.oauthClientIds.length ? exec.executeRaw<{ id: string; name: string }>(
      'SELECT client_id AS id, client_name AS name FROM oauth_clients WHERE client_id = ANY($1::text[])', [ids.oauthClientIds]) : [],
    ids.legacyTokenIds.length ? exec.executeRaw<{ id: string; name: string }>(
      'SELECT id::text AS id, name FROM access_tokens WHERE id::text = ANY($1::text[])', [ids.legacyTokenIds]) : [],
    ids.localWriterIds.length ? exec.executeRaw<{ id: string; lane: string }>(
      'SELECT id::text AS id, lane FROM persistence_local_writers WHERE id::text = ANY($1::text[])', [ids.localWriterIds]) : [],
  ]);
  return { requests, clients, tokens, writers };
}


/** The attribution of each listed version that exists; the SQL engines match on id alone. */
export function readVersionAttributions(exec: LegacyUnscopedRead, versions: VersionRef[]): Promise<VersionAttributionRow[]> {
  if (!versions.length) return Promise.resolve([]);
  return exec.executeRaw<VersionAttributionRow>(
    `SELECT id, write_request_id::text AS w_req, write_principal_kind AS w_kind, write_principal_id AS w_id,
            archived_write_request_id::text AS a_req, archived_principal_kind AS a_kind, archived_principal_id AS a_id, trust_tier
       FROM page_versions WHERE id = ANY($1::int[])`, [versions.map(v => v.id)]);
}
