/**
 * Clean-room re-keying of Life Chronicle and derived-generation state when a
 * page is renamed (`moveSlugBindings` / `movePageIdReferences`):
 *
 * - `chronicle_page_state.slug` follows the renamed page (and `page_id` follows
 *   fallback rename identity carry, preserving `extracted` rows over `pending`
 *   and merging `event_slugs`/`event_hashes` when both sides are extracted).
 * - Life Chronicle event `pages` rows (`life/events/*`) are intentionally left
 *   untouched during rename, matching atom lineage (#7462 / #8920): mutating
 *   unrelated `pages` rows inside `updateSlug` would violate sorted
 *   `lockPageKeys` ordering, trigger belief-ledger drift outside `withBeliefBatch`,
 *   clear `text_projection_revision` on classic brains, and break generation
 *   restore preimages. Chronicle and visibility readers resolve renamed
 *   `event.depth` through `derived_generations`, `chronicle_page_state`,
 *   `slug_aliases` (`notes = 'rename'`), and `slug_rename_history`.
 * - `derived_generations` (`chronicle_event` `depth:<slug>`, `fact_fence` /
 *   `take_fence` `page:<slug>` including `held_context.slug`, and
 *   `extracted_facts` `page:<slug>:<writer>`), plus `derived_generation_attempts`
 *   and `derived_generation_activations`, re-key safely across the partial
 *   unique indexes `derived_generations_one_live` and `derived_generations_one_hold`.
 *   Stale destination `state = 'held'` rows on non-fallback renames are cleared
 *   unconditionally, and stale `chronicle_event` `state = 'held'` rows are
 *   dropped because `updateSlug` invalidates `depthInputPin` and their serialized
 *   proposal / `hold_id` are bound to the old slug.
 *   `atom` generations (`source_slug:<slug>`) stay on their original slug by
 *   design (#7462 / GST-4061).
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';

export type RenameSavepoint = Pick<BrainEngine, 'executeRaw'>;
export type RenameSavepointRunner = <T>(fn: (savepoint: RenameSavepoint) => Promise<T>) => Promise<T | undefined>;

const CHRONICLE_EVENT_KIND = 'chronicle_event';

/** Derived-state tables that older schemas (pre-v199 / pre-v265 / pre-v266) may lack during a rename. */
export const DERIVED_RENAME_MISSING_TABLES: readonly string[] = [
  'chronicle_page_state',
  'derived_generations',
  'derived_generation_attempts',
  'derived_generation_activations',
];

interface GenerationKeyMapping {
  kind: string;
  oldKey: string;
  newKey: string;
  preferExistingOnFallbackCarry: boolean;
  updateHeldContextSlug: boolean;
  dropMovingHeld: boolean;
}

function generationKeyMappings(oldSlug: string, newSlug: string): GenerationKeyMapping[] {
  return [
    {
      kind: CHRONICLE_EVENT_KIND,
      oldKey: `depth:${oldSlug}`,
      newKey: `depth:${newSlug}`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
      dropMovingHeld: true,
    },
    {
      kind: 'fact_fence',
      oldKey: `page:${oldSlug}`,
      newKey: `page:${newSlug}`,
      preferExistingOnFallbackCarry: true,
      updateHeldContextSlug: true,
      dropMovingHeld: false,
    },
    {
      kind: 'take_fence',
      oldKey: `page:${oldSlug}`,
      newKey: `page:${newSlug}`,
      preferExistingOnFallbackCarry: true,
      updateHeldContextSlug: true,
      dropMovingHeld: false,
    },
    {
      kind: 'extracted_facts',
      oldKey: `page:${oldSlug}:conversation`,
      newKey: `page:${newSlug}:conversation`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
      dropMovingHeld: false,
    },
    {
      kind: 'extracted_facts',
      oldKey: `page:${oldSlug}:backstop`,
      newKey: `page:${newSlug}:backstop`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
      dropMovingHeld: false,
    },
  ];
}

const REKEY_CHRONICLE_STATE_SLUG_SQL = `UPDATE chronicle_page_state
   SET slug = $3, updated_at = now()
 WHERE source_id = $1
   AND slug <> $3
   AND (
     (slug = $2 AND page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)))
     OR page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug = $3)
   )`;

const SELECT_MOVING_GENERATIONS_SQL = `SELECT g.id, g.kind, g.owner_key, g.state
  FROM derived_generations g
  JOIN unnest($2::text[], $3::text[]) AS m(kind, old_key)
    ON g.kind = m.kind AND g.owner_key = m.old_key
 WHERE g.source_id = $1`;

const SELECT_DEST_HELD_GENERATIONS_SQL = `SELECT g.kind, g.owner_key
  FROM derived_generations g
  JOIN unnest($2::text[], $3::text[]) AS m(kind, new_key)
    ON g.kind = m.kind AND g.owner_key = m.new_key
 WHERE g.source_id = $1
   AND g.state = 'held'`;

const SELECT_FALLBACK_SLUGS_SQL = `SELECT slug FROM pages WHERE source_id = $1 AND slug IN ($2, $3)`;

const EXISTS_GENERATION_STATE_SQL = `SELECT 1 FROM derived_generations
 WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = $4 LIMIT 1`;

const SUPERSEDE_LIVE_GENERATION_SQL = `UPDATE derived_generations
   SET state = 'superseded', updated_at = now()
 WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = 'live'`;

const DELETE_HELD_GENERATION_SQL = `DELETE FROM derived_generations
 WHERE source_id = $1 AND kind = $2 AND owner_key = $3 AND state = 'held'`;

const REKEY_GENERATIONS_SQL = `UPDATE derived_generations
   SET owner_key = $4, updated_at = now()
 WHERE source_id = $1 AND kind = $2 AND owner_key = $3`;

const REKEY_FENCE_GENERATIONS_SQL = `UPDATE derived_generations
   SET owner_key = $4,
       held_context = CASE
         WHEN held_context IS NOT NULL AND held_context ? 'slug'
         THEN jsonb_set(held_context, '{slug}', to_jsonb($5::text), false)
         ELSE held_context
       END,
       updated_at = now()
 WHERE source_id = $1 AND kind = $2 AND owner_key = $3`;

const REKEY_GENERATION_ATTEMPTS_SQL = `UPDATE derived_generation_attempts a
   SET owner_key = m.new_key, updated_at = now()
  FROM unnest($2::text[], $3::text[], $4::text[]) AS m(kind, old_key, new_key)
 WHERE a.source_id = $1 AND a.kind = m.kind AND a.owner_key = m.old_key`;

const REKEY_GENERATION_ACTIVATIONS_SQL = `UPDATE derived_generation_activations a
   SET owner_key = m.new_key, updated_at = now()
  FROM unnest($2::text[], $3::text[], $4::text[]) AS m(kind, old_key, new_key)
 WHERE a.source_id = $1 AND a.kind = m.kind AND a.owner_key = m.old_key`;

const DELETE_NON_EXTRACTED_DEST_LEDGER_SQL = `DELETE FROM chronicle_page_state o
 WHERE o.page_id = $2
   AND o.state <> 'extracted'
   AND EXISTS (
     SELECT 1 FROM chronicle_page_state s
      WHERE s.page_id = $1
        AND s.source_id = o.source_id
        AND s.content_hash = o.content_hash
        AND s.extractor_version = o.extractor_version
        AND s.state = 'extracted'
   )`;

const MERGE_EXTRACTED_LEDGER_EVENTS_SQL = `UPDATE chronicle_page_state o
   SET event_slugs = o.event_slugs || COALESCE(
         (SELECT array_agg(es.slug ORDER BY es.ord)
            FROM unnest(s.event_slugs) WITH ORDINALITY AS es(slug, ord)
           WHERE NOT (es.slug = ANY(o.event_slugs))),
         '{}'::text[]),
       event_hashes = CASE
         WHEN cardinality(s.event_slugs) = cardinality(s.event_hashes) THEN
           o.event_hashes || COALESCE(
             (SELECT array_agg(eh.hash ORDER BY es.ord)
                FROM unnest(s.event_slugs) WITH ORDINALITY AS es(slug, ord)
                JOIN unnest(s.event_hashes) WITH ORDINALITY AS eh(hash, ord) ON eh.ord = es.ord
               WHERE NOT (es.slug = ANY(o.event_slugs))),
             '{}'::text[])
         ELSE o.event_hashes || COALESCE(
           (SELECT array_agg(eh.hash ORDER BY eh.ord)
              FROM unnest(s.event_hashes) WITH ORDINALITY AS eh(hash, ord)
             WHERE NOT (eh.hash = ANY(o.event_hashes))),
           '{}'::text[])
       END,
       updated_at = now()
  FROM chronicle_page_state s
 WHERE o.page_id = $2
   AND s.page_id = $1
   AND o.source_id = s.source_id
   AND o.content_hash = s.content_hash
   AND o.extractor_version = s.extractor_version
   AND o.state = 'extracted'
   AND s.state = 'extracted'
   AND (cardinality(s.event_slugs) > 0 OR cardinality(s.event_hashes) > 0)`;

const DELETE_DUPLICATE_SOURCE_LEDGER_SQL = `DELETE FROM chronicle_page_state s
 WHERE s.page_id = $1
   AND EXISTS (
     SELECT 1 FROM chronicle_page_state o
      WHERE o.page_id = $2
        AND o.source_id = s.source_id
        AND o.content_hash = s.content_hash
        AND o.extractor_version = s.extractor_version
   )`;

const MOVE_REMAINING_LEDGER_PAGE_ID_SQL = `UPDATE chronicle_page_state
   SET page_id = $2,
       slug = COALESCE((SELECT slug FROM pages WHERE id = $2), slug),
       updated_at = now()
 WHERE page_id = $1`;

async function rekeyDerivedGenerations(
  runSavepoint: RenameSavepointRunner,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  const mappings = generationKeyMappings(oldSlug, newSlug);
  const kinds = mappings.map(m => m.kind);
  const oldKeys = mappings.map(m => m.oldKey);
  const newKeys = mappings.map(m => m.newKey);

  await runSavepoint(async sp => {
    const movingRows = await sp.executeRaw<{ id: number | string; kind: string; owner_key: string; state: string }>(
      SELECT_MOVING_GENERATIONS_SQL,
      [sourceId, kinds, oldKeys],
    );
    const destHeldRows = await sp.executeRaw<{ kind: string; owner_key: string }>(
      SELECT_DEST_HELD_GENERATIONS_SQL,
      [sourceId, kinds, newKeys],
    );
    if (movingRows.length === 0 && destHeldRows.length === 0) return;

    let fallbackCarry: boolean | null = null;
    const isFallbackCarry = async (): Promise<boolean> => {
      if (fallbackCarry !== null) return fallbackCarry;
      const pageSlugs = new Set(
        (await sp.executeRaw<{ slug: string }>(SELECT_FALLBACK_SLUGS_SQL, [sourceId, oldSlug, newSlug])).map(r => r.slug),
      );
      fallbackCarry = pageSlugs.has(oldSlug) && pageSlugs.has(newSlug);
      return fallbackCarry;
    };

    for (const mapping of mappings) {
      const matching = movingRows.filter(r => r.kind === mapping.kind && r.owner_key === mapping.oldKey);
      const hasDestHeld = destHeldRows.some(r => r.kind === mapping.kind && r.owner_key === mapping.newKey);
      if (matching.length === 0 && !hasDestHeld) continue;

      const fallback = await isFallbackCarry();
      const preferExisting = mapping.preferExistingOnFallbackCarry && fallback;
      const hasMovingLive = matching.some(r => r.state === 'live');
      const hasMovingHeld = matching.some(r => r.state === 'held');

      if (hasDestHeld && !preferExisting && (!fallback || hasMovingLive || hasMovingHeld)) {
        await sp.executeRaw(DELETE_HELD_GENERATION_SQL, [sourceId, mapping.kind, mapping.newKey]);
      }

      if (matching.length === 0) continue;

      if (hasMovingLive) {
        if (preferExisting) {
          const existing = await sp.executeRaw(EXISTS_GENERATION_STATE_SQL, [sourceId, mapping.kind, mapping.newKey, 'live']);
          if (existing.length > 0) {
            await sp.executeRaw(SUPERSEDE_LIVE_GENERATION_SQL, [sourceId, mapping.kind, mapping.oldKey]);
          }
        } else {
          await sp.executeRaw(SUPERSEDE_LIVE_GENERATION_SQL, [sourceId, mapping.kind, mapping.newKey]);
        }
      }

      if (hasMovingHeld && (mapping.dropMovingHeld || (preferExisting && hasDestHeld))) {
        await sp.executeRaw(DELETE_HELD_GENERATION_SQL, [sourceId, mapping.kind, mapping.oldKey]);
        if (matching.every(r => r.state === 'held')) continue;
      }

      if (mapping.updateHeldContextSlug) {
        await sp.executeRaw(REKEY_FENCE_GENERATIONS_SQL, [sourceId, mapping.kind, mapping.oldKey, mapping.newKey, newSlug]);
      } else {
        await sp.executeRaw(REKEY_GENERATIONS_SQL, [sourceId, mapping.kind, mapping.oldKey, mapping.newKey]);
      }
    }
  });

  await runSavepoint(sp => sp.executeRaw(REKEY_GENERATION_ATTEMPTS_SQL, [sourceId, kinds, oldKeys, newKeys]));
  await runSavepoint(sp => sp.executeRaw(REKEY_GENERATION_ACTIVATIONS_SQL, [sourceId, kinds, oldKeys, newKeys]));
}

/**
 * Re-key Life Chronicle and sibling derived-generation bindings inside the
 * caller's `moveSlugBindings` transaction. Runs each table group inside its
 * own savepoint so older schemas skip only the tables they predate.
 */
export async function moveDerivedSlugBindings(
  runSavepoint: RenameSavepointRunner,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  if (oldSlug === newSlug) return;
  await runSavepoint(sp => sp.executeRaw(REKEY_CHRONICLE_STATE_SLUG_SQL, [sourceId, oldSlug, newSlug]));
  await rekeyDerivedGenerations(runSavepoint, sourceId, oldSlug, newSlug);
}

/**
 * Carry `chronicle_page_state` rows from `fromPageId` to `toPageId` during
 * fallback rename identity carry or `repair rename-identity`, preserving
 * `extracted` state over non-extracted rows and merging `event_slugs` /
 * `event_hashes` when both sides hold extracted rows for the same revision.
 */
export async function moveChroniclePageIdReferences(
  tx: RenameSavepoint & Partial<Pick<BrainEngine, 'transaction'>>,
  fromPageId: number,
  toPageId: number,
): Promise<void> {
  if (fromPageId === toPageId) return;
  const apply = async (exec: RenameSavepoint): Promise<void> => {
    await exec.executeRaw(DELETE_NON_EXTRACTED_DEST_LEDGER_SQL, [fromPageId, toPageId]);
    await exec.executeRaw(MERGE_EXTRACTED_LEDGER_EVENTS_SQL, [fromPageId, toPageId]);
    await exec.executeRaw(DELETE_DUPLICATE_SOURCE_LEDGER_SQL, [fromPageId, toPageId]);
    await exec.executeRaw(MOVE_REMAINING_LEDGER_PAGE_ID_SQL, [fromPageId, toPageId]);
  };
  if (typeof tx.transaction !== 'function') {
    await apply(tx);
    return;
  }
  try {
    await tx.transaction(savepoint => apply(savepoint));
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (!isMissingSchemaObject(error, 'table', 'chronicle_page_state')) throw error;
  }
}
