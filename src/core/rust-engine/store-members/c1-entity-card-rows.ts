/**
 * C1 carry (EMBER-c1-152 row 2): the entity card's candidate read served from the store. A copy of rust-engine/main
 * 31dafce26a store-members/cli-entities.ts readEntityCardRows, with this branch's async page policy and its lineage
 * refusal (as readSiblingGroupRows in cli-entities.ts). Export only BrainEngine members from this file.
 */
import type { EntityCardMatch, EntityCardRow } from '../../engine-sql/c1-entity-card-rows.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

/** The store reads the page policy as readIdentitySiblingCandidates does; a widening caller refuses typed. */
export const readEntityCardRows: StoreMember<[sourceId: string, match: EntityCardMatch, opts?: { excludePrivate?: boolean }], EntityCardRow[]> =
  async (brain, sourceId, match, opts) => {
    const taken = takeOptions('readEntityCardRows', opts, ['excludePrivate']);
    const policy = await storePagePolicy(brain, 'readEntityCardRows', taken.excludePrivate, { callerReaders: true });
    await refuseUnmodelledLineage(brain, 'readEntityCardRows', policy ?? undefined);
    const wire = 'titleLc' in match ? { titleLc: match.titleLc, slugs: [...match.slugs], slugLike: match.slugLike } : { slugs: [...match.slugs] };
    return storeCall({ member: 'readEntityCardRows', sourceId }, () => brain.readEntityCardRows(sourceId, wire, policy ?? null)) as Promise<EntityCardRow[]>;
  };
