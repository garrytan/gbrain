import {normalizeOauthClientRow,type OauthClientRow} from '../../engine-sql/oauth-clients.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listOauthClients: StoreMember<[], OauthClientRow[]> = async (brain) => {
  const raw = await storeCall({ member: 'listOauthClients' }, () => brain.listOauthClients()) as Record<string, unknown>[];
  return raw.map(normalizeOauthClientRow);
};

export const readOauthClientForUpdate:StoreMember<[clientId:string],OauthClientRow|null>=async(brain,clientId)=>{const row=await storeCall({member:'readOauthClientForUpdate'},()=>brain.readOauthClient(clientId)) as Record<string,unknown>|null;return row?normalizeOauthClientRow(row):null;};
