import type { NameVariantCandidateQuery, NameVariantCandidateRow, VariantPageRow } from '../engine-sql/c1-name-variants.ts';
import type { NameVariantCardCandidateRow } from '../engine-sql/c1-entity-card-rows.ts';

/** C1 carry (EMBER-c1-158 row 2c-3): the name-variant reads, as rust-engine/main 31dafce26a read-statements.ts:235-240. */
export interface C1NameVariantsMembers {
  listNameVariantCandidates(sourceId: string, q: NameVariantCandidateQuery): Promise<NameVariantCandidateRow[]>;
  /** Name-variant reads under the caller's page policy (`excludePrivate`): the candidates, and the live pages at a slug list in list order. */
  listVisibleNameVariantCandidates(sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }): Promise<NameVariantCandidateRow[]>;
  readVisibleVariantPages(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }): Promise<VariantPageRow[]>;
  /** listVisibleNameVariantCandidates as entity-card rows with their probe hits (the entity card's name-variant arm). */
  listNameVariantCardCandidates(sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }): Promise<NameVariantCardCandidateRow[]>;
}
