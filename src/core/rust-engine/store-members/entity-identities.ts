import type { EntityIdentityFilter } from '../../engine-sql/entity-identities.ts';
import type { EntityIdentityRow } from '../../engine-sql/entity-identities.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import { storePagePolicy } from './private-provenance.ts';


const fromStoreFloat = (value: number | string): number => typeof value === 'string' ? Number(value) : value;


/** The live members the filter keeps, by entity, canonical first, source, then slug (byte order). */
export const listEntityIdentityRows: StoreMember<[filter: EntityIdentityFilter], EntityIdentityRow[]> = async (brain, filter) => {
  const member = 'listEntityIdentityRows';
  const policy = storePagePolicy(member, filter.excludePrivate, { callerReaders: true });
  const found = (await storeCall({ member }, () => brain.listEntityIdentities({
    entity_id: filter.entityId || null,
    slug: filter.slug || null,
    slug_source_id: (filter.slug && filter.slugSourceId) || null,
    allowed_sources: filter.allowedSources?.length ? [...filter.allowedSources] : null,
    exclude_private: policy ?? null,
  }))) as Array<Omit<EntityIdentityRow, 'established_at' | 'confidence'> & { established_at: string; confidence: number | string }>;
  return found.map((r) => ({ ...r, confidence: fromStoreFloat(r.confidence), established_at: new Date(r.established_at) }));
};
