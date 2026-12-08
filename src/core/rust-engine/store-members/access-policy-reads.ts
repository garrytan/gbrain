import type {AccessRuleRow,AccessRevisionQuery,AccessRevisionRow,AccessCoverageRow,AccessPolicyMarks} from '../../engine-sql/access-policy.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listAccessRules: StoreMember<[sourceId: string], AccessRuleRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listAccessRules', sourceId }, () => brain.listAccessRules(sourceId));

export const readAccessPolicyRevisions: StoreMember<[query: AccessRevisionQuery], AccessRevisionRow[]> = (brain, query) =>
  storeCall({ member: 'readAccessPolicyRevisions', sourceId: 'sourceId' in query ? query.sourceId : undefined }, () => brain.readAccessPolicyRevisions(query));

export const listAccessCoverage: StoreMember<[sourceId: string], AccessCoverageRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listAccessCoverage', sourceId }, () => brain.listAccessCoverage(sourceId));

export const readAccessStateUnreadable: StoreMember<[], boolean> = (brain) =>
  storeCall({ member: 'readAccessStateUnreadable' }, () => brain.readAccessStateUnreadable());

export const hasAccessPolicyState: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasAccessPolicyState', sourceId }, () => brain.hasAccessPolicyState(sourceId));

export const readAccessPolicyMarks: StoreMember<[sourceId: string, operationId?: string], AccessPolicyMarks> = (brain, sourceId, operationId) =>
  storeCall({ member: 'readAccessPolicyMarks', sourceId }, () => brain.readAccessPolicyMarks(sourceId, operationId));
