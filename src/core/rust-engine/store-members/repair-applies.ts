import type { BrainEngine } from '../../engine.ts';
import { privacyAliasSql, privateSnapshotFilterFragment } from '../../search/private-visibility.ts';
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
