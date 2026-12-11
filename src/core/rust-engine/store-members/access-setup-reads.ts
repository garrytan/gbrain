import type {LiveAccessTokenRow,MemberKeyReadingRow,PeopleFolderCount} from '../../engine-sql/access-setup.ts';
import type {StoreBrain} from '../store.ts';
import {storeCall,type StoreMember} from './common.ts';
async function sourceRows(brain: StoreBrain, member: string, includeArchived: boolean): Promise<Array<{ id: string }>> {
  return storeCall<Array<{ id: string }>>({ member }, () => brain.listAllSources(includeArchived ? { includeArchived: true } : {}));
}

async function liveSlugs(brain: StoreBrain, member: string, sourceId: string, prefix: string): Promise<string[]> {
  return storeCall({ member, sourceId }, () => brain.listAccessPrefixSlugs(sourceId, [prefix]));
}

export const listUnboundClientIds: StoreMember<[], string[]> = (brain) =>
  storeCall({ member: 'listUnboundClientIds' }, () => brain.listUnboundClientIds()) as Promise<string[]>;

export const readLiveAccessToken: StoreMember<[name: string], LiveAccessTokenRow | null> = (brain, name) =>
  storeCall({ member: 'readLiveAccessToken' }, () => brain.readLiveAccessToken(name)) as Promise<LiveAccessTokenRow | null>;

export const recordTokenSetupReads: StoreMember<[name: string, reads: readonly string[]], void> = async (brain, name, reads) => {
  await storeCall({ member: 'recordTokenSetupReads' }, () => brain.recordTokenSetupReads(name, [...reads]));
};

export const listKeysReadingSource: StoreMember<[sourceId: string], MemberKeyReadingRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listKeysReadingSource', sourceId }, () => brain.listKeysReadingSource(sourceId)) as Promise<MemberKeyReadingRow[]>;

/** The store's revoke of one live token by id (`revokeAccessToken`); the name it answers is not needed here. */
export const revokeAccessTokenById: StoreMember<[id: string], void> = async (brain, id) => {
  await storeCall({ member: 'revokeAccessTokenById' }, () => brain.revokeAccessToken(id));
};

/** `LIKE 'company/calls/%'` has no `_`, so it is a starts-with test. */
export const countCompanyPages: StoreMember<[sourceId: string], { pages: number; calls: number }> = async (brain, sourceId) => {
  const slugs = await liveSlugs(brain, 'countCompanyPages', sourceId, '');
  return { pages: slugs.length, calls: slugs.filter(s => s.startsWith('company/calls/')).length };
};

export const filterUnarchivedSourceIds: StoreMember<[ids: readonly string[]], string[]> = async (brain, ids) => {
  const wanted = new Set(ids);
  return (await sourceRows(brain, 'filterUnarchivedSourceIds', false)).map(s => s.id).filter(id => wanted.has(id));
};

export const countPeopleFolderPages: StoreMember<[], PeopleFolderCount[]> = async (brain) => {
  const out: PeopleFolderCount[] = [];
  for (const s of await sourceRows(brain, 'countPeopleFolderPages', true)) {
    const counts = new Map<string, number>();
    for (const slug of await liveSlugs(brain, 'countPeopleFolderPages', s.id, 'people/')) {
      const rest = slug.slice('people/'.length);
      const cut = rest.indexOf('/');
      if (cut >= 0) counts.set(rest.slice(0, cut), (counts.get(rest.slice(0, cut)) ?? 0) + 1);
    }
    for (const [folder, pages] of counts) out.push({ source_id: s.id, folder, pages });
  }
  return out.sort((a, b) => byCodeUnit(a.source_id, b.source_id) || byCodeUnit(a.folder, b.folder));
};

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
