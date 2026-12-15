import type { EntityFactCountOpts, EntityInboundEdgeRow } from '../engine-sql/c1-entity-card-reads.ts';

/** C1 carry (EMBER-c1-156 row 2c-1): the entity card's counts and incoming edges, as rust-engine/main 31dafce26a engine.ts:2250-2251 and engine-members/facts-statements.ts:117. */
export interface C1EntityCardReadsMembers {
  countInboundLinks(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }): Promise<number>;
  readEntityInboundEdges(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }): Promise<EntityInboundEdgeRow[]>;
  countWorldFacts(opts: EntityFactCountOpts): Promise<number>;
}
