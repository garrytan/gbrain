import type {AccessRevisionInsert} from '../../engine-sql/access-policy.ts';
import {storeCall,type StoreMember} from './common.ts';
export const insertAccessPolicyRevision: StoreMember<[row: AccessRevisionInsert], void> = async (brain, row) => {
  const sent = { ...row, rules: row.rules === undefined ? null : JSON.parse(JSON.stringify(row.rules)) };
  await storeCall({ member: 'insertAccessPolicyRevision', sourceId: row.source_id }, () => brain.insertAccessPolicyRevision(sent));
};

export const markAccessRevisionsApplied: StoreMember<[sourceId: string, upTo?: number], void> = async (brain, sourceId, upTo) => {
  await storeCall({ member: 'markAccessRevisionsApplied', sourceId }, () => brain.markAccessRevisionsApplied(sourceId, upTo));
};

export const approveAccessPolicyRevision: StoreMember<[sourceId: string, revision: number, actor: string], void> = async (brain, sourceId, revision, actor) => {
  await storeCall({ member: 'approveAccessPolicyRevision', sourceId }, () => brain.approveAccessPolicyRevision(sourceId, revision, actor));
};
