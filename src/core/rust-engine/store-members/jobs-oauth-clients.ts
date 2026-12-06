/**
 * The `oauth_clients` table (engine-sql/oauth-clients.ts), served by the store (rust/docs/store/oauth-clients.md).
 * A time crosses the binding as ISO text. The store refuses a write that breaks a constraint of the table with
 * `constraint_violation`; the PGLite and Postgres engines raise SQLSTATE 23514 / 23505 / 23503 with the constraint name,
 * so constraint-errors.ts gives the Rust refusal the same code and constraint, and a caller branches on one error shape.
 * The delete, the liveness check, the column probes, the scoped-client insert and its lifetime write are the credential
 * members of engine-sql/access-credentials.ts. The store keeps the grant audit (oauth_grant_audit, jobs-client-grants.ts):
 * the scoped-client insert writes its register row. No client reads as lifetime-clamped: the upgrade migrations that
 * clamp a lifetime do not run on a Rust brain.
 */
import { normalizeOauthClientRow } from '../../engine-sql/oauth-clients.ts';
import type { OauthClientRow } from '../../engine-sql/oauth-clients.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readOauthClient: StoreMember<[clientId: string], OauthClientRow | null> = async (brain, clientId) => {
  const raw = await storeCall({ member: 'readOauthClient' }, () => brain.readOauthClient(clientId)) as Record<string, unknown> | null;
  return raw ? normalizeOauthClientRow(raw) : null;
};
