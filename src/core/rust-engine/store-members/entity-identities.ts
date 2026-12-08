/**
 * Entity identity members (BrainEngine linkEntityIdentityRow, unlinkEntityIdentityRow, listEntityIdentityRows,
 * readEntityIdentityIdsForPages, readCanonicalTwin; SQL in engine-sql/entity-identities.ts). The store keeps one
 * membership per page under key tag `i` (rust/docs/store/entity_identities.md).
 *
 * Read policy: `excludePrivate` on the list applies the page policy (private-provenance.ts `storePagePolicy`), the
 * caller's reader identity and private-readable grant included; any other caller whose policy differs (folder rules,
 * lineage, an owner read) refuses. The store applies the policy's owner-only rule (owner-only flags and imessage-kind
 * sources) through the same page test readIdentitySiblingCandidates uses (privacy.rs `page_hidden`).
 *
 * Identity decisions (listEntityKeyRows, listIdentityDecisions, listRestrictedIdentityMembers, applyIdentityDecisions;
 * SQL in engine-sql/entity-keys.ts and engine-sql/identity-decisions.ts) live in gbrain-store `identity_reviews`.
 * The store keeps no decision evidence and no automatic company groups yet, and its key rows carry no page id,
 * generation, creation time or group: listEntityKeyRows refuses, listIdentityDecisions reads every decision's evidence
 * as null (none kept), and applyIdentityDecisions refuses an upsert that carries evidence or a company sweep's plan.
 */
import { identityPageNotFound } from '../../engine-sql/entity-identities.ts';
import type { EntityIdentityFilter, EntityIdentityLinkInput, EntityIdentityPageRow, EntityIdentityRow, EntityIdentityUnlinkInput } from '../../engine-sql/entity-identities.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import { storePagePolicy } from './private-provenance.ts';

/**
 * `confidence` is DOUBLE PRECISION on the SQL engines, which keep NaN and ±Infinity and read them back as numbers.
 * JSON has no number for those three, so they cross the store boundary as the text Postgres prints for them.
 */
const toStoreFloat = (value: number): number | string => Number.isFinite(value) ? value : String(value);
const fromStoreFloat = (value: number | string): number => typeof value === 'string' ? Number(value) : value;

/** Links the live page into the group; the identity page-not-found error with no live page. */
export const linkEntityIdentityRow: StoreMember<[input: EntityIdentityLinkInput], void> = async (brain, input) => {
  const linked = await storeCall({ member: 'linkEntityIdentityRow', slug: input.slug, sourceId: input.sourceId }, () => brain.linkEntityIdentity({
    entity_id: input.entityId, slug: input.slug, source_id: input.sourceId, confidence: toStoreFloat(input.confidence),
    established_by: input.establishedBy, canonical: input.canonical,
  }));
  if (linked !== true) throw identityPageNotFound(input.slug, input.sourceId);
};

/** Removes the page, live or soft-deleted, from the group. True when a membership was removed. */
export const unlinkEntityIdentityRow: StoreMember<[input: EntityIdentityUnlinkInput], boolean> = (brain, input) =>
  storeCall({ member: 'unlinkEntityIdentityRow', slug: input.slug, sourceId: input.sourceId },
    () => brain.unlinkEntityIdentity(input.entityId, input.slug, input.sourceId)) as Promise<boolean>;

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

/** The group of each live member of the cross product of the pages' sources and slugs, by source then slug. */
export const readEntityIdentityIdsForPages: StoreMember<[pages: ReadonlyArray<{ sourceId: string; slug: string }>], EntityIdentityPageRow[]> =
  async (brain, pages) => {
    if (pages.length === 0) return [];
    const sourceIds = [...new Set(pages.map((p) => p.sourceId))];
    const slugs = [...new Set(pages.map((p) => p.slug))];
    return storeCall({ member: 'readEntityIdentityIdsForPages' }, () => brain.readEntityIdentityIdsForPages(sourceIds, slugs)) as Promise<EntityIdentityPageRow[]>;
  };
