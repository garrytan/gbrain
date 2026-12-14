/**
 * Part 7b (7.4, group a1): the Rust store adapters for the members in engine-members/part7b-74-a1.ts, served from the
 * facts store (facts/repair.rs, facts/captured.rs, facts/session_takes.rs). An id list binds as `bigint[]` on PGLite,
 * so each id is checked as that cast checks it (pg-integer.ts) and fails with the SQL engines' own error. `readRepairBrainId` answers what
 * `readPersistenceBrainId` does: the id the store minted, null when it has none.
 */
import type { Part7b74A1Members } from '../../engine-members/part7b-74-a1.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { storeCall, type StoreMember } from './common.ts';
import { pgBigintList } from './pg-integer.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';

type Member<K extends keyof Part7b74A1Members> = Part7b74A1Members[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** An id list binds as `bigint[]`: each id reads as Postgres reads its digits, so a valid id past 2^53 passes and any other fails as the cast does. */
function wholeIds(ids: readonly number[] | null): bigint[] | null {
  return ids === null ? null : pgBigintList(ids);
}

/** The statements that name facts of one source by id: the store reads the ids as whole numbers, as `bigint[]` binds. */
function named(sourceId: string, ids: readonly number[]): { sourceId: string; ids: readonly bigint[] } {
  return { sourceId, ids: pgBigintList(ids) };
}

export const listSessionFactsForClassification: Member<'listSessionFactsForClassification'> = (brain, sourceIds, lanes, ids) => {
  throwIfRequestAborted();
  const wire = wholeIds(ids);
  return storeCall({ member: 'listSessionFactsForClassification' }, () => brain.listSessionFactsForClassification({ sourceIds, lanes, ids: wire }));
};

export const listSessionFactTwins: Member<'listSessionFactTwins'> = (brain, ids, lanes) => {
  throwIfRequestAborted();
  const wire = pgBigintList(ids);
  return storeCall({ member: 'listSessionFactTwins' }, () => brain.listSessionFactTwins({ ids: wire, lanes }));
};

export const listAgentSessionTakeCandidates: Member<'listAgentSessionTakeCandidates'> = async (brain, sourceIds, ids, noteMark) => {
  throwIfRequestAborted();
  const wire = wholeIds(ids);
  if (!sourceIds.length) return [];
  return storeCall({ member: 'listAgentSessionTakeCandidates' }, () =>
    brain.listAgentSessionTakeCandidates({ sourceIds: [...sourceIds], ids: wire, noteMark }));
};

export const listSettledSessionFacts: Member<'listSettledSessionFacts'> = async (brain, sourceId, ids) => {
  throwIfRequestAborted();
  const args = named(sourceId, ids);
  if (!ids.length) return [];
  return storeCall({ member: 'listSettledSessionFacts' }, () => brain.listSettledSessionFacts(args));
};

export const listFenceRewriteRows: Member<'listFenceRewriteRows'> = (brain, sourceId, ids) => {
  throwIfRequestAborted();
  const args = named(sourceId, ids);
  return storeCall({ member: 'listFenceRewriteRows' }, () => brain.listFenceRewriteRows(args));
};

export const listOtherAttributedFactIds: Member<'listOtherAttributedFactIds'> = async (brain, sourceId, ids) => {
  throwIfRequestAborted();
  const args = named(sourceId, ids);
  if (!ids.length) return [];
  return storeCall({ member: 'listOtherAttributedFactIds' }, () => brain.listOtherAttributedFactIds(args));
};

export const listInactiveTakeIds: Member<'listInactiveTakeIds'> = async (brain, ids) => {
  throwIfRequestAborted();
  const wire = pgBigintList(ids);
  if (!ids.length) return [];
  return storeCall({ member: 'listInactiveTakeIds' }, () => brain.listInactiveTakeIds({ ids: wire }));
};

export const listExpiredFactIds: Member<'listExpiredFactIds'> = (brain, sourceId, ids) => {
  throwIfRequestAborted();
  const args = named(sourceId, ids);
  return storeCall({ member: 'listExpiredFactIds' }, () => brain.listExpiredFactIds(args));
};

export const listCapturedFactsForClassification: Member<'listCapturedFactsForClassification'> = (brain, sourceIds, lanes, ids) => {
  throwIfRequestAborted();
  const wire = wholeIds(ids);
  return storeCall({ member: 'listCapturedFactsForClassification' }, () => brain.listCapturedFactsForClassification({ sourceIds, lanes, ids: wire }));
};

export const listPagelessEntityFacts: Member<'listPagelessEntityFacts'> = (brain, sourceIds) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listPagelessEntityFacts' }, () => brain.listPagelessEntityFacts({ sourceIds }));
};

export const readEntityRehomeState: Member<'readEntityRehomeState'> = (brain, sourceId, from, to) => {
  throwIfRequestAborted();
  return storeCall({ member: 'readEntityRehomeState' }, () => brain.readEntityRehomeState({ sourceId, from, to }));
};

export const readRepairBrainId: Member<'readRepairBrainId'> = (brain) => {
  throwIfRequestAborted();
  return readPersistenceBrainId(brain);
};
