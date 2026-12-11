/**
 * Entity identity statements (cross-source identity groups, migration v137): the canonical-twin lookup
 * `src/core/google/counterparty.ts` ran through `engine.executeRaw`, as the typed member `readCanonicalTwin`. The
 * Rust engine answers it from its store (rust/docs/store/entity_identities.md).
 */
import type { LegacyUnscopedRead } from './brands.ts';

/** The canonical member of a page's group in another source. */
export interface CanonicalTwinRow {
  slug: string;
  source_id: string;
}

/** The canonical members in another source of the live page's group, at most two (counterparty.ts canonicalTwin). */
export async function readCanonicalTwin(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<CanonicalTwinRow[]> {
  return exec.executeRaw<CanonicalTwinRow>(
    `SELECT c.slug, ei.source_id
         FROM entity_identities me
         JOIN pages p ON p.id = me.page_id AND p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
         JOIN entity_identities ei ON ei.entity_id = me.entity_id AND ei.canonical AND ei.source_id <> $1
         JOIN pages c ON c.id = ei.page_id AND c.deleted_at IS NULL
        LIMIT 2`,
    [sourceId, slug],
  );
}
