import type { VersionAttributionRow } from '../../engine-sql/write-attribution.ts';
import type { VersionRef } from '../../engine-sql/write-attribution.ts';
import type { WriteAttributionNameIds } from '../../engine-sql/write-attribution.ts';
import type { WriteAttributionNames } from '../../engine-sql/write-attribution.ts';
import type { WriteRequestAttributionRow } from '../../engine-sql/write-attribution.ts';
import { withDates } from '../store-codec.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';



/** Names requests, OAuth clients, legacy tokens (revoked ones included) and local writers; an unknown id has no name. */
export const readWriteAttributionNames: StoreMember<[ids: WriteAttributionNameIds], WriteAttributionNames> = async (brain, ids) => {
  const member = 'readWriteAttributionNames';
  type Name = { id: string; name: string };
  const [requests, clients, tokens, writers] = await Promise.all([
    ids.requestIds.length
      ? storeCall({ member }, () => brain.readWriteRequestAttributions([...ids.requestIds])) as Promise<WriteRequestAttributionRow[]> : [],
    ids.oauthClientIds.length
      ? storeCall({ member }, () => brain.readOauthClientNames([...ids.oauthClientIds])) as Promise<Name[]> : [],
    ids.legacyTokenIds.length
      ? storeCall({ member }, () => brain.readAccessTokenNames([...ids.legacyTokenIds])) as Promise<Name[]> : [],
    ids.localWriterIds.length
      ? storeCall({ member }, () => brain.readLocalWriterLanes([...ids.localWriterIds])) as Promise<Array<{ id: string; lane: string }>> : [],
  ]);
  return { requests: requests.map(r => withDates(r, ['completed_at'])), clients, tokens, writers };
};


/** Each version is looked up under its page: the store keys versions by page. */
export const readVersionAttributions: StoreMember<[versions: VersionRef[]], VersionAttributionRow[]> = async (brain, versions) => {
  if (!versions.length) return [];
  return storeCall({ member: 'readVersionAttributions' }, () =>
    brain.readVersionAttributions(versions.map(v => [Number(v.page_id), Number(v.id)])));
};
