/**
 * Part 8 (8.7 shared skills and group publish): the Rust store adapters for the members in engine-members/part8-87.ts
 * (rust/docs/store/shared-skill-members.md). Export only BrainEngine members from this file (index.ts spreads the whole module).
 *
 * Each write is one store write: an issue (prune, reuse or insert, member update, retention trim, last-seen mark) and an
 * acknowledge (batch evidence, member advance) commit together or not at all. A store refusal names the Postgres
 * constraint, so it leaves here as the Postgres error would: `code` 23505 (unique) or 23503 (foreign key, and the
 * delivery-lease `revision_unavailable` refusal) with `constraint_name`. An id that is not a UUID leaves as Postgres'
 * 22P02. The store runs one write transaction at a time, so the FOR UPDATE locks the SQL engines take change nothing.
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
import { sharedSkillCall as call } from './shared-skill-call.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const MEMBER_DATES = ['joined_at', 'last_seen_at', 'join_window'];
const BATCH_DATES = ['issued_at', 'acknowledged_at'];
const HEAD_DATES = ['updated_at'];

export const listSharedSkillCatalogHeads: Member<'listSharedSkillCatalogHeads'> = async (brain, q) => {
  const rows = await call('listSharedSkillCatalogHeads', () => brain.listSharedSkillCatalogHeads(q)) as Array<Record<string, unknown>>;
  return rows.map(row => withDates(row, HEAD_DATES)) as Awaited<ReturnType<BrainEngine['listSharedSkillCatalogHeads']>>;
};

export const listSharedSkillEnrollableSources: Member<'listSharedSkillEnrollableSources'> = async (brain, allowed, sourceIds) =>
  await call('listSharedSkillEnrollableSources', () => brain.listSharedSkillEnrollableSources(allowed, sourceIds)) as Array<{ id: string; incarnation: string }>;

/** The brain id; the store runs one write at a time, so there is no row lock to take. */
export const lockSharedSkillBrainId: Member<'lockSharedSkillBrainId'> = async (brain) => (await readPersistenceBrainId(brain)) ?? undefined;

export const readSharedSkillMember: Member<'readSharedSkillMember'> = async (brain, by) => {
  const row = await call('readSharedSkillMember', () => brain.readSharedSkillMember(by)) as Awaited<ReturnType<BrainEngine['readSharedSkillMember']>> | null;
  return row ? withDates(row, MEMBER_DATES) : undefined;
};

export const countSharedSkillMembers: Member<'countSharedSkillMembers'> = async (brain) =>
  Number(await call('countSharedSkillMembers', () => brain.countSharedSkillMembers()));

export const enrollSharedSkillMember: Member<'enrollSharedSkillMember'> = async (brain, spec) => {
  await call('enrollSharedSkillMember', () => brain.enrollSharedSkillMember(spec));
};

export const rebindSharedSkillMember: Member<'rebindSharedSkillMember'> = async (brain, installationId, followPolicy, epoch) => {
  // The addon takes the epoch as a number that saturates at the int8 bounds; the column refuses a value beyond them.
  if (Math.abs(epoch) >= 2 ** 63) throw Object.assign(new Error(`value "${epoch}" is out of range for type bigint`), { code: '22003' });
  await call('rebindSharedSkillMember', () => brain.rebindSharedSkillMember(installationId, followPolicy ?? null, epoch));
};

export const leaveSharedSkillMember: Member<'leaveSharedSkillMember'> = async (brain, installationId) => {
  await call('leaveSharedSkillMember', () => brain.leaveSharedSkillMember(installationId));
};

export const issueSharedSkillDeliveryBatch: Member<'issueSharedSkillDeliveryBatch'> = async (brain, spec) => {
  const out = await call('issueSharedSkillDeliveryBatch', () => brain.issueSharedSkillDeliveryBatch(spec)) as Awaited<ReturnType<BrainEngine['issueSharedSkillDeliveryBatch']>>;
  return { ...out, batch: withDates(out.batch, BATCH_DATES) };
};

export const readSharedSkillDeliveryBatch: Member<'readSharedSkillDeliveryBatch'> = async (brain, token, installationId, epoch) => {
  const row = await call('readSharedSkillDeliveryBatch', () => brain.readSharedSkillDeliveryBatch(token, installationId, epoch)) as Awaited<ReturnType<BrainEngine['readSharedSkillDeliveryBatch']>> | null;
  return row ? withDates(row, BATCH_DATES) : undefined;
};

export const acknowledgeSharedSkillDeliveryBatch: Member<'acknowledgeSharedSkillDeliveryBatch'> = async (brain, spec) => {
  await call('acknowledgeSharedSkillDeliveryBatch', () => brain.acknowledgeSharedSkillDeliveryBatch({ ...spec, evidence: spec.evidence ?? null }));
};

/** The members following the source, by adapter, then installation id, with the stage of the acknowledged batch. */
export const listSharedMemberMigrationRows: Member<'listSharedMemberMigrationRows'> = async (brain, sourceId) =>
  await storeCall({ member: 'listSharedMemberMigrationRows' }, () => brain.listSharedMemberMigrationRows(sourceId)) as Awaited<ReturnType<BrainEngine['listSharedMemberMigrationRows']>>;
