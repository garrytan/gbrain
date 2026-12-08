import type { LegacyUnscopedRead } from './brands.ts';
import { joinFragments } from './fragment.ts';
import { sqlFragment } from './fragment.ts';
import { trustedSql } from './fragment.ts';
import type { SqlFragment } from './fragment.ts';
import { rows } from './search-reads.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';



/**
 * The list filters. They compose (AND). `allowedSources` restricts member visibility and the seed page; `slug` seeds
 * the groups from a live page with that slug (`slugSourceId` names its source); `excludePrivate` hides private member
 * and seed pages under the caller's page policy.
 */
export interface EntityIdentityFilter {
  entityId?: string;
  slug?: string;
  slugSourceId?: string;
  allowedSources?: readonly string[];
  excludePrivate?: boolean;
}


/** One identity member with its page (times are Dates on the SQL engines). */
export interface EntityIdentityRow {
  entity_id: string;
  source_id: string;
  slug: string;
  title: string | null;
  confidence: number;
  established_by: string;
  established_at: Date | string;
  canonical: boolean;
}


/** The members the filter keeps, live pages only, by entity, canonical first, source, then slug. */
export async function listEntityIdentityRows(exec: LegacyUnscopedRead, filter: EntityIdentityFilter): Promise<EntityIdentityRow[]> {
  const where: SqlFragment[] = [];
  const allowed = filter.allowedSources?.length ? [...filter.allowedSources] : undefined;
  if (filter.excludePrivate) where.push(sqlFragment`${trustedSql(privatePagesFilterForCaller('p'))}`);
  if (filter.entityId) where.push(sqlFragment`ei.entity_id = ${filter.entityId}`);
  if (filter.slug) {
    const seed: SqlFragment[] = [];
    if (filter.slugSourceId) seed.push(sqlFragment` AND ei2.source_id = ${filter.slugSourceId}`);
    if (allowed) seed.push(sqlFragment` AND ei2.source_id = ANY(${allowed}::text[])`);
    if (filter.excludePrivate) seed.push(sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('p2'))}`);
    where.push(sqlFragment`ei.entity_id IN (
      SELECT ei2.entity_id FROM entity_identities ei2
      JOIN pages p2 ON p2.id = ei2.page_id AND p2.source_id = ei2.source_id
      WHERE p2.slug = ${filter.slug} AND p2.deleted_at IS NULL${joinFragments(seed, '')}
    )`);
  }
  if (allowed) where.push(sqlFragment`ei.source_id = ANY(${allowed}::text[])`);
  const clause = where.length > 0 ? sqlFragment`WHERE ${joinFragments(where, ' AND ')}` : sqlFragment``;
  const found = await rows<EntityIdentityRow>(exec, sqlFragment`SELECT ei.entity_id, ei.source_id, p.slug, p.title, ei.confidence,
              ei.established_by, ei.established_at, ei.canonical
       FROM entity_identities ei
       JOIN pages p ON p.id = ei.page_id AND p.source_id = ei.source_id AND p.deleted_at IS NULL
       ${clause}
       ORDER BY ei.entity_id COLLATE "C", ei.canonical DESC, ei.source_id COLLATE "C", p.slug COLLATE "C"`);
  return found.map(r => ({ ...r, confidence: Number(r.confidence), canonical: r.canonical === true }));
}
