import type {AccessRuleRow,AccessRevisionQuery,AccessRevisionRow,AccessCoverageRow,AccessPolicyMarks} from '../../engine-sql/access-policy.ts';
import {withDates} from '../store-codec.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listAccessRules: StoreMember<[sourceId: string], AccessRuleRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listAccessRules', sourceId }, () => brain.listAccessRules(sourceId));

export const readAccessPolicyRevisions: StoreMember<[query: AccessRevisionQuery], AccessRevisionRow[]> = async (brain, query) =>
  (await storeCall({ member: 'readAccessPolicyRevisions', sourceId: 'sourceId' in query ? query.sourceId : undefined }, () => brain.readAccessPolicyRevisions(query)) as AccessRevisionRow[]).map(row => withDates(row, ['created_at', 'applied_at', 'approved_at']));

export const listAccessCoverage: StoreMember<[sourceId: string], AccessCoverageRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listAccessCoverage', sourceId }, () => brain.listAccessCoverage(sourceId));

export const readAccessStateUnreadable: StoreMember<[], boolean> = (brain) =>
  storeCall({ member: 'readAccessStateUnreadable' }, () => brain.readAccessStateUnreadable());

export const listAppliedPolicyRevisions: StoreMember<[], Array<{ source_id: string; rev: number | null }>> = (brain) =>
  storeCall({ member: 'listAppliedPolicyRevisions' }, () => brain.listAppliedPolicyRevisions());

export const hasAccessPolicyState: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasAccessPolicyState', sourceId }, () => brain.hasAccessPolicyState(sourceId));

export const readAccessPolicyMarks: StoreMember<[sourceId: string, operationId?: string], AccessPolicyMarks> = async (brain, sourceId, operationId) => {
  const marks = await storeCall({ member: 'readAccessPolicyMarks', sourceId }, () => brain.readAccessPolicyMarks(sourceId, operationId)) as AccessPolicyMarks;
  return marks.operation ? { ...marks, operation: withDates(marks.operation, ['applied_at', 'approved_at']) } : marks;
};
