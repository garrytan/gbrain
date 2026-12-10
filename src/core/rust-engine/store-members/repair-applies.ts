import type { BrainEngine } from '../../engine.ts';
import { privacyAliasSql, privateSnapshotFilterFragment } from '../../search/private-visibility.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function wholeIds(member: string, ids: readonly number[]): number[] {
  for (const id of ids) if (!Number.isSafeInteger(id)) refuseMember(member, 'a fact id that is not an integer');
  return [...ids];
}

/**
 * `listPageAccessKeys`: `world` is the snapshot filter's answer, so `honorAliases` is read off the rendered filter, the one
 * process-wide setting the SQL engines render (as listWorldFactsFromPrivateSources does).
 */
export const listPageAccessKeys: Member<'listPageAccessKeys'> = (brain, pageIds) => {
  const honorAliases = privateSnapshotFilterFragment('p').includes(privacyAliasSql('p'));
  return storeCall({ member: 'listPageAccessKeys' }, () => brain.listPageAccessKeys({ ids: wholeIds('listPageAccessKeys', pageIds), honorAliases }));
};

// Exact-21 7.4 repair members (the napi layer decodes the camelCase arg structs of
// rust/crates/gbrain-store/src/facts/repair_applies.rs; the claim-date rows keep the
// donor's snake_case `valid_from` field, which carries no rename). Each write refuses a
// cancelled request right before the native call, as the SQL arms' executor refuses
// each statement: a repair cancelled while it waited for the writer changes no fact.

export const supersedeDuplicateFacts: Member<'supersedeDuplicateFacts'> = (brain, sourceId, factIds, keptId, visibility, fingerprint) => {
  wholeIds('supersedeDuplicateFacts', factIds);
  if (!Number.isSafeInteger(keptId)) refuseMember('supersedeDuplicateFacts', 'a kept fact id that is not an integer');
  throwIfRequestAborted();
  return storeCall<number[]>({ member: 'supersedeDuplicateFacts', sourceId }, async () =>
    (await brain.supersedeDuplicateFacts({ sourceId, ids: [...factIds], keptId, visibility, fingerprint })).map(Number));
};

export const linkStruckDuplicateFacts: Member<'linkStruckDuplicateFacts'> = (brain, sourceId, factIds, keptId) => {
  wholeIds('linkStruckDuplicateFacts', factIds);
  if (!Number.isSafeInteger(keptId)) refuseMember('linkStruckDuplicateFacts', 'a kept fact id that is not an integer');
  throwIfRequestAborted();
  return storeCall<number[]>({ member: 'linkStruckDuplicateFacts', sourceId }, async () =>
    (await brain.linkStruckDuplicateFacts({ sourceId, ids: [...factIds], keptId })).map(Number));
};

export const restoreExtractorFact: Member<'restoreExtractorFact'> = (brain, sourceId, id, rowNum, expiredAt) => {
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(rowNum)) refuseMember('restoreExtractorFact', 'an id or row number that is not an integer');
  throwIfRequestAborted();
  return storeCall<boolean>({ member: 'restoreExtractorFact', sourceId }, async () =>
    (await brain.restoreExtractorFact({ sourceId, id, rowNum, expiredAt })) === true);
};

export const moveFactClaimDates: Member<'moveFactClaimDates'> = (brain, sourceId, rows) => {
  for (const row of rows) if (!Number.isSafeInteger(row.id)) refuseMember('moveFactClaimDates', 'a fact id that is not an integer');
  throwIfRequestAborted();
  return storeCall<number[]>({ member: 'moveFactClaimDates', sourceId }, async () =>
    (await brain.moveFactClaimDates({ sourceId, rows: rows.map(({ id, valid_from, date }) => ({ id, valid_from, date })) })).map(Number));
};

export const detachFenceRowFacts: Member<'detachFenceRowFacts'> = (brain, sourceId, slug, rowNum) => {
  if (!Number.isSafeInteger(rowNum)) refuseMember('detachFenceRowFacts', 'a row number that is not an integer');
  throwIfRequestAborted();
  return storeCall<number[]>({ member: 'detachFenceRowFacts', sourceId }, async () =>
    (await brain.detachFenceRowFacts({ sourceId, slug, rowNum })).map(Number));
};
