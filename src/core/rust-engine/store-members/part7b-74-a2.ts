/**
 * Part 7b (7.4, group a2): the Rust store adapters for the members in engine-members/part7b-74-a2.ts, over the native reads
 * in facts/{repair_previews,extractor_classify,generations,repair_applies}.rs and write_guards.rs. Each refuses a cancelled
 * request before the native call, as the SQL arms' executor refuses each statement. An id list binds as `bigint[]` on the SQL
 * arms, so an id that is not an integer refuses rather than guess at its cast error.
 */
import type { Part7b74A2Members } from '../../engine-members/part7b-74-a2.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { dateOutOfRange, refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof Part7b74A2Members> = Part7b74A2Members[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const guarded = <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };

export const listDuplicateFactRows: Member<'listDuplicateFactRows'> = (brain, sourceIds, excludedSources) =>
  guarded(() => storeCall({ member: 'listDuplicateFactRows' }, () => brain.listDuplicateFactRows({ sourceIds: [...sourceIds], excludedSources: [...excludedSources] })));

export const listExtractorFactsForClassification: Member<'listExtractorFactsForClassification'> = (brain, sourceIds, slug) =>
  guarded(() => storeCall({ member: 'listExtractorFactsForClassification' }, () => brain.listExtractorFactsForClassification({ sourceIds: [...sourceIds], slug })));

/**
 * A day that is not a `YYYY-MM-DD` spelling refuses (the SQL's `$2::date` would read other spellings, which a caller never sends).
 * A day of that shape that is not a real calendar day fails as Postgres fails the `$2::date` cast (22008), never as a `RangeError`.
 */
export const listFactsOnValidDay: Member<'listFactsOnValidDay'> = (brain, sourceId, day) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) refuseMember('listFactsOnValidDay', 'a day that is not a real YYYY-MM-DD date');
  const outOfRange = dateOutOfRange(day);
  if (outOfRange) return Promise.reject(outOfRange);
  return guarded(() => storeCall({ member: 'listFactsOnValidDay', sourceId }, () => brain.listFactsOnValidDay({ sourceId, day })));
};

export const listUnwithdrawnFacts: Member<'listUnwithdrawnFacts'> = (brain, sourceIds, slug, fenceKind) =>
  guarded(() => storeCall({ member: 'listUnwithdrawnFacts' }, () => brain.listUnwithdrawnFacts({ sourceIds: [...sourceIds], slug, fenceKind })));

export const listOntologyFactCandidates: Member<'listOntologyFactCandidates'> = (brain, sourceIds) =>
  guarded(() => storeCall({ member: 'listOntologyFactCandidates' }, () => brain.listOntologyFactCandidates({ sourceIds: [...sourceIds] })));

export const readLivePageByPath: Member<'readLivePageByPath'> = (brain, sourceId, path) =>
  guarded(() => storeCall({ member: 'readLivePageByPath', sourceId }, () => brain.readLivePageByPath({ sourceId, path })));

export const hasDatabaseOnlyClaim: Member<'hasDatabaseOnlyClaim'> = (brain, sourceId, entitySlug, fact) =>
  guarded(() => storeCall({ member: 'hasDatabaseOnlyClaim', sourceId }, async () => (await brain.hasDatabaseOnlyClaim({ sourceId, entitySlug, fact })) === true));

export const readSourceCloneRow: Member<'readSourceCloneRow'> = (brain, sourceId) =>
  guarded(() => storeCall({ member: 'readSourceCloneRow', sourceId }, () => brain.readSourceCloneRow(sourceId)));

export const listLiveDuplicateRows: Member<'listLiveDuplicateRows'> = (brain, sourceId, factIds, visibility, fingerprint) => {
  for (const id of factIds) if (!Number.isSafeInteger(id)) refuseMember('listLiveDuplicateRows', 'a fact id that is not an integer');
  return guarded(() => storeCall({ member: 'listLiveDuplicateRows', sourceId }, () => brain.listLiveDuplicateRows({ sourceId, ids: [...factIds], visibility, fingerprint })));
};

export const listCommittedRestorePages: Member<'listCommittedRestorePages'> = (brain, sourceIds, slugs, hash, requestIds) =>
  guarded(() => storeCall({ member: 'listCommittedRestorePages' }, () => brain.listCommittedRestorePages({ sourceIds: [...sourceIds], slugs: [...slugs], hash, requestIds: [...requestIds] })));

export const readFactRestorePage: Member<'readFactRestorePage'> = (brain, sourceId, slug) =>
  guarded(() => storeCall({ member: 'readFactRestorePage', sourceId }, () => brain.readFactRestorePage(sourceId, slug)));
