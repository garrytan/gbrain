import type {BrainEngine} from '../../engine.ts';
import type {SharedSkillCatalogIdentity} from '../../engine-sql/shared-catalog-identity.ts';
import {readPersistenceBrainId,readSharedSkillServingEpoch} from './persistence-identity.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A)=>Promise<infer R>?StoreMember<A,R>:never;
const call=<T>(member:string,fn:()=>Promise<T>)=>storeCall({member},fn);
const byId=(a:string,b:string)=>a.length-b.length||(a<b?-1:a>b?1:0);
export const readSharedSkillCatalogIdentity: StoreMember<[], SharedSkillCatalogIdentity | undefined> = async (brain) => {
  const brainId = await readPersistenceBrainId(brain);
  if (brainId === null) return undefined;
  const tokenSecret = await call('readSharedSkillCatalogIdentity', () => brain.sharedSkillTokenSecret()) as string;
  const servingEpoch = await readSharedSkillServingEpoch(brain);
  return servingEpoch === null ? undefined : { brain_id: brainId, token_secret: tokenSecret, serving_epoch: servingEpoch };
};
export const deleteOriginHoldRows: Member<'deleteOriginHoldRows'> = async (brain, op, pageIds) =>
  Number(await storeCall({ member: 'deleteOriginHoldRows' }, () => brain.deleteOriginHoldRows(op, [...pageIds])));
export const deletePurgedPageHolds: Member<'deletePurgedPageHolds'> = async (brain, sourceId, slug, pageId) => {
  if(pageId!=null)refuseMember('deletePurgedPageHolds','page-ID-bound purge semantics not yet ported in this slice');
  return ((await storeCall({ member: 'deletePurgedPageHolds', sourceId }, () => brain.deletePurgedPageHolds(sourceId, slug))) as string[]).sort(byId);
};
