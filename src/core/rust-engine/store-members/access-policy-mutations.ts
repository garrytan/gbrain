import type {AccessRuleChanges,AccessRestampWindow} from '../../engine-sql/access-policy.ts';
import {storeCall,type StoreMember} from './common.ts';
export const applyAccessRuleChanges: StoreMember<[sourceId: string, changes: AccessRuleChanges], void> = async (brain, sourceId, changes) => {
  const sent = {
    remove: [...changes.remove], pending: [...changes.pending], revision: changes.revision, actor: changes.actor,
    insert: changes.insert.map(r => ({ rule_id: r.rule_id, prefix: r.prefix, readable_by: [...r.readable_by], covers_derived: r.covers_derived })),
  };
  await storeCall({ member: 'applyAccessRuleChanges', sourceId }, () => brain.applyAccessRuleChanges(sourceId, sent));
};

export const restampAccessWindow: StoreMember<[sourceId: string, after: number, batch: number], AccessRestampWindow> = (brain, sourceId, after, batch) =>
  storeCall({ member: 'restampAccessWindow', sourceId }, () => brain.restampAccessWindow(sourceId, after, batch));

export const finishAccessRestamp: StoreMember<[sourceId: string], number> = (brain, sourceId) =>
  storeCall({ member: 'finishAccessRestamp', sourceId }, () => brain.finishAccessRestamp(sourceId));

export const replaceAccessInvalidCoverage: StoreMember<[sourceId: string, prefixes: readonly string[], detail: unknown], void> = async (brain, sourceId, prefixes, detail) => {
  const sent = detail === undefined ? null : JSON.parse(JSON.stringify(detail));
  await storeCall({ member: 'replaceAccessInvalidCoverage', sourceId }, () => brain.replaceAccessInvalidCoverage(sourceId, [...prefixes], sent));
};
