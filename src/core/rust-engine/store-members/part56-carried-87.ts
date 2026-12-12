/**
 * Part 5/6 members the 8.7 callers call (engine-members/part56-carried-87.ts), carried from the part 5/6 donor: the Rust
 * store adapters. Export only BrainEngine members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { normalizeOauthClientRow } from '../../engine-sql/oauth-clients.ts';
import { uuidText, withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
import { sharedSkillCall } from './shared-skill-call.ts';
import { readLocalWriterRow } from './persistence.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** Every OAuth token and code expires (`expires_at = 0`), in one write. */
export const expireAllOauthCredentials: Member<'expireAllOauthCredentials'> = async (brain) => {
  await storeCall({ member: 'expireAllOauthCredentials' }, () => brain.expireAllOauthCredentials());
};

/** The local writer's grant ceiling and revoked_at, revoked or not (the caller refuses a revoked writer). */
export const readLocalWriterMemberGrant: Member<'readLocalWriterMemberGrant'> = async (brain, id) => {
  // The SQL engines cast the id to uuid, so a malformed one fails with 22P02 there; uuidText fails the same way.
  const row = await readLocalWriterRow(brain, uuidText(id));
  return row ? { grant_ceiling: row.grant_ceiling, revoked_at: row.revoked_at } : undefined;
};

/** A live OAuth client's membership grant; `lock` changes nothing (one write transaction at a time). Undefined for a missing or deleted client. */
export const readOAuthClientMemberGrant: Member<'readOAuthClientMemberGrant'> = async (brain, clientId) => {
  const raw = await storeCall({ member: 'readOAuthClientMemberGrant' }, () => brain.readOauthClient(clientId)) as Record<string, unknown> | null;
  if (!raw) return undefined;
  const row = normalizeOauthClientRow(raw);
  if (row.deleted_at != null) return undefined;
  return { scope: row.scope as string, source_id: row.source_id as string, federated_read: row.federated_read, allowed_operations: row.allowed_operations, grant_revision: row.grant_revision as number };
};

/** One stored shared-skill revision that is not deleted, or undefined: the whole row, `created_at` as the Date the SQL engines return. */
export const readSharedSkillRevision: Member<'readSharedSkillRevision'> = async (brain, key) => {
  const row = await sharedSkillCall('readSharedSkillRevision', () => brain.readSharedSkillRevision(key)) as Awaited<ReturnType<BrainEngine['readSharedSkillRevision']>> | null;
  return row ? withDates(row, ['created_at']) : undefined;
};
