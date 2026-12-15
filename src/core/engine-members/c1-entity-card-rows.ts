import type { EntityCardMatch, EntityCardRow } from '../engine-sql/c1-entity-card-rows.ts';

/** C1 carry (EMBER-c1-152 row 2): the entity card's candidate read, as rust-engine/main 31dafce26a read-statements.ts:227-232. */
export interface C1EntityCardRowsMembers {
  /**
   * The entity card's candidate rows among the live pages of a source: the name arm (exact lower-cased title, a slug in
   * the list, or a slug matching the LIKE pattern) or the hydrate arm (a slug in the list), with the bounded body
   * prefix. `excludePrivate` applies the caller's page policy. No order.
   */
  readEntityCardRows(sourceId: string, match: EntityCardMatch, opts?: { excludePrivate?: boolean }): Promise<EntityCardRow[]>;
}
