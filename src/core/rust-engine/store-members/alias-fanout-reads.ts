import type { EntityAliasRow } from '../../engine-sql/alias-fanout-reads.ts';
import type { PageAliasRow } from '../../engine-sql/alias-fanout-reads.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';



/**
 * The entity card's alias rows: the store's alias rows of the listed slugs (by slug, alias, then origin), stably
 * re-sorted by alias in byte order, so equal aliases keep slug then origin order (Postgres leaves that tie to the plan).
 */
export const readEntityAliasRows: StoreMember<[sourceId: string, slugs: readonly string[]], EntityAliasRow[]> =
  async (brain, sourceId, slugs) => {
    if (!slugs.length) return [];
    const found = await storeCall({ member: 'readEntityAliasRows', sourceId },
      () => brain.readPageAliasRows([sourceId], [...slugs])) as PageAliasRow[];
    return found
      .map(r => ({ slug: r.slug, alias_norm: r.alias_norm, origin: r.origin, alias_text: r.alias_text }))
      .sort((a, b) => Buffer.compare(Buffer.from(a.alias_norm), Buffer.from(b.alias_norm)));
  };
