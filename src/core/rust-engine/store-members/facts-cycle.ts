import { withDates } from '../store-codec.ts';
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listActiveFactsForEntity: Member<'listActiveFactsForEntity'> = (brain, sourceId, entitySlug, limit) =>
  storeCall({ member: 'listActiveFactsForEntity' }, () => brain.listActiveFactsForEntity({ sourceId, entitySlug, limit }));

export const readFactSubject: Member<'readFactSubject'> = (brain, id) =>
  storeCall({ member: 'readFactSubject' }, () => brain.readFactSubject(id));

export const readFactForForget: Member<'readFactForForget'> = async (brain, id) => {
  const row: Record<string, unknown> | null = await storeCall({ member: 'readFactForForget' }, () => brain.readFactForForget(id));
  return row === null ? null : withDates(row, ['expired_at']) as unknown as Awaited<ReturnType<BrainEngine['readFactForForget']>>;
};
export const readPageFileOrigin: Member<'readPageFileOrigin'> = async (brain, sourceId, slug, opts) =>
  (await storeCall({ member: 'readPageFileOrigin', sourceId, slug }, () => brain.readPageFileOrigin({ sourceId, slug, includeDeleted: opts?.includeDeleted ?? false }))) ?? null;

export const maxFenceRowNum: Member<'maxFenceRowNum'> = (brain, sourceId, slug) =>
  storeCall({ member: 'maxFenceRowNum' }, () => brain.maxFenceRowNum({ sourceId, slug }));
