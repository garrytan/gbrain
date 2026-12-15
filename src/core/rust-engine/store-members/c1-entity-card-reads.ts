/**
 * C1 carry (EMBER-c1-156 row 2c-1): the entity card's backlink count, incoming edges, active-fact count and alias rows
 * served from the store. Copies of rust-engine/main 31dafce26a store-members/link-queries.ts countInboundLinks and
 * readEntityInboundEdges, facts-cycle.ts countWorldFacts and alias-fanout-reads.ts readEntityAliasRows, with this
 * branch's async policies and their lineage refusal (as readEntityCardRows). Export only BrainEngine members from
 * this file.
 */
import type { EntityAliasRow, PageAliasRow } from '../../engine-sql/alias-fanout-reads.ts';
import type { EntityFactCountOpts, EntityInboundEdgeRow } from '../../engine-sql/c1-entity-card-reads.ts';
import { privateFactFilterForReader } from '../../search/private-visibility.ts';
import { storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy, storePrivacyPolicy } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';

type InboundOpts = { excludePrivate: boolean; originSameSource: boolean };

/** The store input of both inbound reads: the page policy as readEntityCardRows reads it; a widening caller refuses typed. */
async function inboundInput(brain: StoreBrain, member: string, slug: string, sourceId: string, opts: InboundOpts) {
  const policy = await storePagePolicy(brain, member, opts.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, policy);
  return { slug, sourceId, excludePrivate: policy ?? null, originSameSource: !!opts.originSameSource };
}

/** The entity card's backlink count. */
export const countInboundLinks: StoreMember<[slug: string, sourceId: string, opts: InboundOpts], number> =
  async (brain, slug, sourceId, opts) => {
    const input = await inboundInput(brain, 'countInboundLinks', slug, sourceId, opts);
    return Number(await storeCall({ member: 'countInboundLinks' }, () => brain.countInboundLinks(input)));
  };

/** The entity card's incoming edges: the links countInboundLinks counts, by link id, with raw temporal columns. */
export const readEntityInboundEdges: StoreMember<[slug: string, sourceId: string, opts: InboundOpts], EntityInboundEdgeRow[]> =
  async (brain, slug, sourceId, opts) => {
    const input = await inboundInput(brain, 'readEntityInboundEdges', slug, sourceId, opts);
    const rows = await storeCall({ member: 'readEntityInboundEdges' }, () => brain.readEntityInboundEdges(input)) as EntityInboundEdgeRow[];
    // The store prints timestamps as ISO text; Postgres returns them as Date (timestamptz).
    const at = (v: Date | string | null) => v == null ? null : new Date(v);
    return rows.map(r => ({ ...r, temporal_recorded_at: at(r.temporal_recorded_at), temporal_retired_at: at(r.temporal_retired_at) }));
  };

/** The entity card's exact active-fact count; a caller with a reader identity and a private-readable grant is served. */
export const countWorldFacts: StoreMember<[opts: EntityFactCountOpts], number> = async (brain, opts) => {
  const member = 'countWorldFacts';
  const excludePrivate = await storePrivacyPolicy(brain, member, opts.excludePrivate, () => privateFactFilterForReader('facts'), { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, excludePrivate);
  return Number(await storeCall({ member }, () => brain.countWorldFacts({
    sourceId: opts.sourceId, entitySlugs: opts.entitySlugs, worldOnly: opts.worldOnly, excludePrivate: excludePrivate ?? null,
    minTrust: opts.eligibility?.floor || null, suppressFlagged: opts.eligibility?.suppressFlagged === true,
  })));
};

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
