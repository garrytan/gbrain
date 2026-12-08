import {normalizeOauthClientRow,type OauthClientRow} from './oauth-clients.ts';
import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const CLIENT_GRANT_SQL={client_for_update:'SELECT * FROM oauth_clients WHERE client_id = $1 FOR UPDATE',source_archived_for_share:'SELECT archived FROM sources WHERE id = $1 FOR SHARE'};
export async function readSourceArchivedForShare(tx: Raw, id: string): Promise<boolean | null> {
  const [row] = await tx.executeRaw<{ archived: boolean }>(CLIENT_GRANT_SQL.source_archived_for_share, [id]);
  return row ? row.archived === true : null;
}

export async function readOauthClientForUpdate(tx: Raw, clientId: string): Promise<OauthClientRow | null> {
  const rows = await tx.executeRaw<Record<string, unknown>>(CLIENT_GRANT_SQL.client_for_update, [clientId]);
  return rows[0] ? normalizeOauthClientRow(rows[0]) : null;
}
