/**
 * The relational recall arm's and the evidence date header's page reads (engine-sql/relational-reads.ts) and the
 * attendance page match (engine-sql/attendance-pages.ts) over the store's page_ops and meeting_pages families.
 *
 * Served: readAdmittedPageRefs, readAdmittedPageDateFields, readPageDateFieldsByIds, readPageSynopses,
 * readSeedTitleSlugs, listAttendanceMatches. A read policy serves its source scope and `excludePrivate` (the caller's
 * page policy, private-provenance.ts `storePagePolicy`); `minTrust` and `suppressFlagged` refuse, as the store's other
 * page reads do. `requireSafeChunks` and `takesHoldersAllowList` change nothing on these reads (`pageReadFilter`
 * reads neither).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served.
 */
import type { PageReadPolicy } from '../../types.ts';
import type { PageDateFieldsByIdRow, PageDateFieldsRow, PageRefRow, RelationalPageRow } from '../../engine-sql/relational-reads.ts';
import type { AttendanceLookup, AttendanceMatchRow } from '../../engine-sql/attendance-pages.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

/** The largest id an `int[]` cast takes: Postgres refuses a larger one, so the store refuses it too. */
const INT4_MAX = 2147483647;

async function policyScope(brain: StoreBrain, member: string, policy: PageReadPolicy | undefined): Promise<Record<string, unknown>> {
  for (const key of ['minTrust', 'suppressFlagged'] as const) if (policy?.[key]) refuseMember(member, `option ${key}`);
  const taken = takeOptions(member, policy, ['sourceId', 'sourceIds'], ['excludePrivate', 'requireSafeChunks', 'minTrust', 'suppressFlagged', 'takesHoldersAllowList']);
  const excludePrivate = storePagePolicy(member, policy?.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, excludePrivate);
  return { ...taken, live: true, ...(excludePrivate ? { excludePrivate } : {}) };
}

const refList = (refs: readonly PageRefRow[]) => refs.map(r => ({ source_id: r.source_id, slug: r.slug }));

export const readAdmittedPageRefs: StoreMember<[refs: readonly PageRefRow[], policy: PageReadPolicy], PageRefRow[]> = async (brain, refs, policy) => {
  if (!refs.length) return [];
  const scope = await policyScope(brain, 'readAdmittedPageRefs', policy);
  return storeCall({ member: 'readAdmittedPageRefs' }, () => brain.readAdmittedPageRefs(refList(refs), scope));
};

export const readAdmittedPageDateFields: StoreMember<[refs: readonly PageRefRow[], policy: PageReadPolicy], PageDateFieldsRow[]> = async (brain, refs, policy) => {
  if (!refs.length) return [];
  const scope = await policyScope(brain, 'readAdmittedPageDateFields', policy);
  return storeCall({ member: 'readAdmittedPageDateFields' }, () => brain.readAdmittedPageDateFields(refList(refs), scope));
};

export const readPageDateFieldsByIds: StoreMember<[ids: readonly number[]], PageDateFieldsByIdRow[]> = async (brain, ids) => {
  if (!ids.length) return [];
  if (!ids.every(id => Number.isSafeInteger(id) && Math.abs(id) <= INT4_MAX)) refuseMember('readPageDateFieldsByIds', 'a page id that is not a 32-bit integer');
  const rows: PageDateFieldsByIdRow[] = await storeCall({ member: 'readPageDateFieldsByIds' }, () => brain.readPageDateFieldsByIds([...ids]));
  return rows.map(r => ({ ...r, id: Number(r.id) }));
};

export const readPageSynopses: StoreMember<[refs: readonly PageRefRow[], policy?: PageReadPolicy], RelationalPageRow[]> = async (brain, refs, policy) => {
  if (!refs.length) return [];
  const scope = await policyScope(brain, 'readPageSynopses', policy);
  const rows: RelationalPageRow[] = await storeCall({ member: 'readPageSynopses' }, () => brain.readPageSynopses(refList(refs), scope));
  return rows.map(r => ({ ...r, page_id: Number(r.page_id) }));
};

export const readSeedTitleSlugs: StoreMember<[sourceId: string, types: readonly string[], title: string], string[]> = (brain, sourceId, types, title) =>
  storeCall({ member: 'readSeedTitleSlugs' }, () => brain.readSeedTitleSlugs(sourceId, [...types], title));

export const listAttendanceMatches: StoreMember<[sourceId: string, lookup: AttendanceLookup], AttendanceMatchRow[]> = (brain, sourceId, lookup) =>
  storeCall({ member: 'listAttendanceMatches' }, () => brain.listAttendanceMatches(sourceId, {
    slugs: [...lookup.slugs], lookupName: lookup.lookupName, email: lookup.email, firstPrefix: lookup.firstPrefix, foldedName: lookup.foldedName,
  }));
