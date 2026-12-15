/**
 * C1 carry (EMBER-c1-158 row 2c-3): the name-variant reads served from the store. Copies of rust-engine/main 31dafce26a
 * store-members/cli-entities.ts:210-243, with this branch's async page policy and its lineage refusal (as
 * readEntityCardRows). Export only BrainEngine members from this file.
 */
import type { NameVariantCandidateQuery, NameVariantCandidateRow, VariantPageRow } from '../../engine-sql/c1-name-variants.ts';
import type { NameVariantCardCandidateRow } from '../../engine-sql/c1-entity-card-rows.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';

const wireQuery = (member: string, q: NameVariantCandidateQuery) => {
  takeOptions(member, q, ['types', 'slugPatterns', 'probes', 'limit']);
  return { types: [...q.types], slugPatterns: [...q.slugPatterns], probes: [...q.probes], limit: Math.max(0, Math.floor(q.limit)) };
};

/** The page policy as readEntityCardRows reads it; a widening caller refuses typed. */
async function pagePolicy(brain: StoreBrain, member: string, opts?: { excludePrivate?: boolean }) {
  const taken = takeOptions(member, opts, ['excludePrivate']);
  const policy = await storePagePolicy(brain, member, taken.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, policy ?? undefined);
  return policy ?? null;
}

export const listNameVariantCandidates: StoreMember<[sourceId: string, q: NameVariantCandidateQuery], NameVariantCandidateRow[]> = (brain, sourceId, q) => {
  const query = wireQuery('listNameVariantCandidates', q);
  return storeCall({ member: 'listNameVariantCandidates', sourceId }, () => brain.listNameVariantCandidates(sourceId, query));
};

/** listNameVariantCandidates under the page policy. */
export const listVisibleNameVariantCandidates: StoreMember<[sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }],
  NameVariantCandidateRow[]> = async (brain, sourceId, q, opts) => {
  const query = wireQuery('listVisibleNameVariantCandidates', q);
  const policy = await pagePolicy(brain, 'listVisibleNameVariantCandidates', opts);
  return storeCall({ member: 'listVisibleNameVariantCandidates', sourceId }, () => brain.listVisibleNameVariantCandidates(sourceId, query, policy));
};

/** listVisibleNameVariantCandidates as entity-card rows (readEntityCardRows' columns) with their probe hits. */
export const listNameVariantCardCandidates: StoreMember<[sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }],
  NameVariantCardCandidateRow[]> = async (brain, sourceId, q, opts) => {
  const query = wireQuery('listNameVariantCardCandidates', q);
  const policy = await pagePolicy(brain, 'listNameVariantCardCandidates', opts);
  return storeCall({ member: 'listNameVariantCardCandidates', sourceId }, () => brain.listNameVariantCardCandidates(sourceId, query, policy)) as Promise<NameVariantCardCandidateRow[]>;
};

/** The live pages at `slugs` in list order under the page policy. */
export const readVisibleVariantPages: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }], VariantPageRow[]> =
  async (brain, sourceId, slugs, opts) => {
    const policy = await pagePolicy(brain, 'readVisibleVariantPages', opts);
    return storeCall({ member: 'readVisibleVariantPages', sourceId }, () => brain.readVisibleVariantPages(sourceId, [...slugs], policy));
  };
