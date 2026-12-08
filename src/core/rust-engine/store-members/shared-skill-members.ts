/**
 * The shared-skill membership members (engine-sql/shared-skill-members.ts) on the Rust store
 * (rust/docs/store/shared-skill-members.md): the catalog identity, the members join_brain enrolls and leave_brain
 * marks inactive, and the delivery batches sync_brain_skills issues and acknowledges.
 *
 * Each write is one store write: an issue (prune, reuse or insert, member update, retention trim, last-seen mark)
 * and an acknowledge (batch evidence, member advance) commit together or not at all. A store refusal names the
 * Postgres constraint, so it leaves here as the Postgres error would: `code` 23505 (unique) or 23503 (foreign key, and
 * the delivery-lease `revision_unavailable` refusal) with `constraint_name`. An id that is not a UUID leaves as
 * Postgres' 22P02.
 *
 * The store keeps publication policies (set_skill_policy writes one, with its audit row, in one store write), heads and
 * revisions, so a join binds a source whose policy allows following, and a new batch leases the revisions it names as
 * the Postgres delivery-lease trigger does. writeSharedSkillRevision writes a revision and its head only after shared
 * publication was activated (shared-skills/rust-publication.ts); before that it refuses as the SQL engines'
 * publication guard does: `code` 42501, `writer_not_quiesced`. The token secret is the
 * one the store seeded at brain creation (minted once for an older brain); the serving epoch is
 * readSharedSkillServingEpoch's (access-grants.ts). The store runs one write transaction at a time, so the FOR UPDATE
 * locks the SQL engines take change nothing here.
 */
import type { SharedSkillCatalogIdentity, SharedSkillPolicyWrite, SharedSkillRevisionKey, SharedSkillRevisionWrite } from '../../engine-sql/shared-skill-members.ts';
import type { StoredSkillRevision } from '../../shared-skills/model.ts';
import type { SharedSkillPackRow } from '../../engine-sql/shared-skill-members.ts';
import { storeErrorCode } from '../store-errors.ts';
import { readSharedSkillServingEpoch } from './access-grants.ts';
import { storeCall, type StoreMember } from './common.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';

const PG_CODE: ReadonlyArray<[RegExp, string]> = [[/_(pkey|key)$/, '23505'], [/_fkey$/, '23503'], [/^shared_skill_delivery_lease$/, '23503']];

/** A store refusal as the Postgres error the SQL engines throw; any other error unchanged. */
function asPostgresError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = storeErrorCode(error);
  if (code === 'invalid_argument' && /invalid input syntax for type uuid/.test(error.message)) {
    return Object.assign(new Error(error.message), { code: '22P02' });
  }
  if (code !== 'constraint_violation') return error;
  const constraint = /\(constraint ([a-z0-9_]+)\)$/.exec(error.message)?.[1];
  const pgCode = constraint ? PG_CODE.find(([re]) => re.test(constraint))?.[1] : undefined;
  if (!constraint || !pgCode) return error;
  return Object.assign(new Error(error.message.replace(/ \(constraint [a-z0-9_]+\)$/, '')), { code: pgCode, constraint_name: constraint });
}

async function call<T>(member: string, run: () => Promise<T>): Promise<T> {
  try {
    return await storeCall({ member }, run);
  } catch (error) {
    throw asPostgresError(error);
  }
}

export const readSharedSkillCatalogIdentity: StoreMember<[], SharedSkillCatalogIdentity | undefined> = async (brain) => {
  const brainId = await readPersistenceBrainId(brain);
  if (brainId === null) return undefined;
  const tokenSecret = await call('readSharedSkillCatalogIdentity', () => brain.sharedSkillTokenSecret()) as string;
  const servingEpoch = await readSharedSkillServingEpoch(brain);
  return servingEpoch === null ? undefined : { brain_id: brainId, token_secret: tokenSecret, serving_epoch: servingEpoch };
};

/** The sealed pack row the store keeps for the source incarnation (readSharedSkillPack), or undefined. */
export const readSharedSkillPackRow: StoreMember<[sourceId: string, incarnation: string], SharedSkillPackRow | undefined> =
  async (brain, sourceId, incarnation) => {
    const row = await call('readSharedSkillPackRow', () => brain.readSharedSkillPack({ sourceId, incarnation })) as SharedSkillPackRow | null;
    // The SQL statement selects these four columns; the store row also names its key, so it is narrowed the same way.
    return row ? { pack_id: row.pack_id, revision: row.revision, manifest: row.manifest, manifest_hash: row.manifest_hash } : undefined;
  };

/** The store runs one write at a time, so `lock` takes no row lock. */
export const readSharedSkillPolicyRow: StoreMember<[sourceId: string, incarnation: string, lock: boolean], { epoch: string; policy: unknown } | undefined> =
  async (brain, sourceId, incarnation) =>
    (await call('readSharedSkillPolicyRow', () => brain.readSharedSkillPolicyRow(sourceId, incarnation)) as { epoch: string; policy: unknown } | null) ?? undefined;

export const writeSharedSkillPolicy: StoreMember<[write: SharedSkillPolicyWrite], void> = async (brain, write) => {
  await call('writeSharedSkillPolicy', () => brain.writeSharedSkillPolicy({ ...write, policy: write.policy ?? null }));
};

/** Refused with the publication guard's 42501 until shared publication is activated; then one store write. */
export const writeSharedSkillRevision: StoreMember<[write: SharedSkillRevisionWrite], void> = async (brain, write) => {
  const flag = await call('writeSharedSkillRevision', () => brain.readSharedSkillPublication()) as { skill_bundles_enabled: boolean; writer_protocol_floor: number };
  if (!flag.skill_bundles_enabled || flag.writer_protocol_floor !== 2) {
    throw Object.assign(new Error('writer_not_quiesced: shared publication is disabled'), { code: '42501' });
  }
  await call('writeSharedSkillRevision', () => brain.writeSharedSkillRevision(write));
};

export const readSharedSkillRevision: StoreMember<[key: SharedSkillRevisionKey], StoredSkillRevision | undefined> = async (brain, key) =>
  (await call('readSharedSkillRevision', () => brain.readSharedSkillRevision(key)) as StoredSkillRevision | null) ?? undefined;
