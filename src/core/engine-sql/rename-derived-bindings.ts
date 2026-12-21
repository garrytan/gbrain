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
import { extractedFactIdentity, extractedFactItemKey } from '../generations/adapters/extracted-facts.ts';
import { itemSetHash } from '../generations/publish.ts';
import { isMissingSchemaObject } from '../utils.ts';

export type RenameSavepoint = Pick<BrainEngine, 'executeRaw'>;
export type RenameSavepointRunner = <T>(fn: (savepoint: RenameSavepoint) => Promise<T>) => Promise<T | undefined>;

const CHRONICLE_EVENT_KIND = 'chronicle_event';

/** Derived-state tables that older schemas (pre-v199 / pre-v265 / pre-v266) may lack during a rename. */
export const DERIVED_RENAME_MISSING_TABLES: readonly string[] = [
  'chronicle_page_state',
  'derived_generations',
  'derived_generation_items',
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
      dropMovingHeld: true,
    },
    {
      kind: 'extracted_facts',
      oldKey: `page:${oldSlug}:backstop`,
      newKey: `page:${newSlug}:backstop`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
      dropMovingHeld: true,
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

const SELECT_MOVING_OR_DEST_HELD_GENERATIONS_SQL = `SELECT g.id, g.kind, g.owner_key, g.state, (g.owner_key = m.old_key) AS is_moving
  FROM derived_generations g
  JOIN unnest($2::text[], $3::text[], $4::text[]) AS m(kind, old_key, new_key)
    ON g.kind = m.kind AND (g.owner_key = m.old_key OR (g.owner_key = m.new_key AND g.state = 'held'))
 WHERE g.source_id = $1`;

const HAS_EXTRACTED_FACT_GENERATIONS_SQL = `SELECT 1 FROM derived_generations
 WHERE source_id = $1 AND kind = 'extracted_facts' LIMIT 1`;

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

const FOLD_DEST_INTO_HIGHER_SOURCE_LEDGER_SQL = `UPDATE chronicle_page_state s
   SET cost_usd = CASE WHEN s.cost_usd IS NULL AND o.cost_usd IS NULL THEN NULL ELSE COALESCE(s.cost_usd, 0) + COALESCE(o.cost_usd, 0) END,
       unpriced = (s.unpriced OR o.unpriced),
       attempts = s.attempts + o.attempts,
       judge_input_failures = s.judge_input_failures + o.judge_input_failures,
       campaign_id = COALESCE(s.campaign_id, o.campaign_id),
       attempt_cap_usd = COALESCE(s.attempt_cap_usd, o.attempt_cap_usd),
       max_attempts = COALESCE(s.max_attempts, o.max_attempts),
       pricing_policy = COALESCE(s.pricing_policy, o.pricing_policy),
       campaign_max_usd = COALESCE(s.campaign_max_usd, o.campaign_max_usd),
       cost_attempts = s.cost_attempts || COALESCE(
         (SELECT array_agg(ca.n ORDER BY ca.ord) FROM unnest(o.cost_attempts) WITH ORDINALITY AS ca(n, ord) WHERE NOT (ca.n = ANY(s.cost_attempts))),
         '{}'::integer[]),
       updated_at = now()
  FROM chronicle_page_state o
 WHERE s.page_id = $1
   AND o.page_id = $2
   AND s.source_id = o.source_id
   AND s.content_hash = o.content_hash
   AND s.extractor_version = o.extractor_version
   AND (CASE WHEN s.state = 'extracted' THEN 4 WHEN s.state = 'failed' OR (s.state = 'skipped' AND s.reason = 'judge_refused') THEN 3 WHEN s.state = 'skipped' THEN 2 ELSE 1 END)
     > (CASE WHEN o.state = 'extracted' THEN 4 WHEN o.state = 'failed' OR (o.state = 'skipped' AND o.reason = 'judge_refused') THEN 3 WHEN o.state = 'skipped' THEN 2 ELSE 1 END)`;

const DELETE_LOWER_DEST_LEDGER_SQL = `DELETE FROM chronicle_page_state o
 WHERE o.page_id = $2
   AND EXISTS (
     SELECT 1 FROM chronicle_page_state s
      WHERE s.page_id = $1
        AND s.source_id = o.source_id
        AND s.content_hash = o.content_hash
        AND s.extractor_version = o.extractor_version
        AND (CASE WHEN s.state = 'extracted' THEN 4 WHEN s.state = 'failed' OR (s.state = 'skipped' AND s.reason = 'judge_refused') THEN 3 WHEN s.state = 'skipped' THEN 2 ELSE 1 END)
          > (CASE WHEN o.state = 'extracted' THEN 4 WHEN o.state = 'failed' OR (o.state = 'skipped' AND o.reason = 'judge_refused') THEN 3 WHEN o.state = 'skipped' THEN 2 ELSE 1 END)
   )`;

const FOLD_SOURCE_INTO_DEST_LEDGER_SQL = `UPDATE chronicle_page_state o
   SET cost_usd = CASE WHEN o.cost_usd IS NULL AND s.cost_usd IS NULL THEN NULL ELSE COALESCE(o.cost_usd, 0) + COALESCE(s.cost_usd, 0) END,
       unpriced = (o.unpriced OR s.unpriced),
       attempts = o.attempts + s.attempts,
       judge_input_failures = o.judge_input_failures + s.judge_input_failures,
       campaign_id = COALESCE(o.campaign_id, s.campaign_id),
       attempt_cap_usd = COALESCE(o.attempt_cap_usd, s.attempt_cap_usd),
       max_attempts = COALESCE(o.max_attempts, s.max_attempts),
       pricing_policy = COALESCE(o.pricing_policy, s.pricing_policy),
       campaign_max_usd = COALESCE(o.campaign_max_usd, s.campaign_max_usd),
       cost_attempts = o.cost_attempts || COALESCE(
         (SELECT array_agg(ca.n ORDER BY ca.ord) FROM unnest(s.cost_attempts) WITH ORDINALITY AS ca(n, ord) WHERE NOT (ca.n = ANY(o.cost_attempts))),
         '{}'::integer[]),
       event_slugs = CASE WHEN o.state = 'extracted' AND s.state = 'extracted' THEN
         o.event_slugs || COALESCE(
           (SELECT array_agg(es.slug ORDER BY es.ord)
              FROM unnest(s.event_slugs) WITH ORDINALITY AS es(slug, ord)
             WHERE NOT (es.slug = ANY(o.event_slugs))),
           '{}'::text[])
       ELSE o.event_slugs END,
       event_hashes = CASE WHEN o.state = 'extracted' AND s.state = 'extracted' THEN
         CASE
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
         END
       ELSE o.event_hashes END,
       updated_at = now()
  FROM chronicle_page_state s
 WHERE o.page_id = $2
   AND s.page_id = $1
   AND o.source_id = s.source_id
   AND o.content_hash = s.content_hash
   AND o.extractor_version = s.extractor_version`;

const DELETE_DUPLICATE_SOURCE_LEDGER_SQL = `DELETE FROM chronicle_page_state s
 WHERE s.page_id = $1
   AND EXISTS (
     SELECT 1 FROM chronicle_page_state o
      WHERE o.page_id = $2
        AND o.source_id = s.source_id
        AND o.content_hash = s.content_hash
        AND o.extractor_version = s.extractor_version
   )`;

const SELECT_RENAMED_ENTITY_FACTS_SQL = `SELECT DISTINCT fact, visibility, attributed_to
  FROM facts
 WHERE source_id = $1
   AND entity_slug = $2`;

const SELECT_EXTRACTED_FACT_ITEMS_BY_KEY_OR_PREIMAGE_SQL = `SELECT i.generation_id, i.item_key, i.preimage
  FROM derived_generation_items i
  JOIN derived_generations g ON g.id = i.generation_id
 WHERE g.source_id = $1
   AND g.kind = 'extracted_facts'
   AND (i.item_key = ANY($2::text[]) OR i.preimage->>'entity_slug' = $3)`;

const DELETE_COLLIDING_EXTRACTED_FACT_ITEM_SQL = `DELETE FROM derived_generation_items
 WHERE generation_id = $1 AND item_key = $2`;

const UPDATE_EXTRACTED_FACT_ITEM_KEY_SQL = `UPDATE derived_generation_items
   SET item_key = $2, identity_hash = $3
 WHERE generation_id = $1 AND item_key = $4`;

const UPDATE_EXTRACTED_FACT_ITEM_WITH_PREIMAGE_SQL = `UPDATE derived_generation_items
   SET item_key = $2, identity_hash = $3, preimage = $4::text::jsonb, preimage_bytes = $5
 WHERE generation_id = $1 AND item_key = $6`;

const SELECT_OWNED_GENERATION_ITEMS_SQL = `SELECT item_key, identity_hash
  FROM derived_generation_items
 WHERE generation_id = $1
   AND action IN ('published', 'kept', 'adopted', 'revived')`;

const UPDATE_GENERATION_ITEM_SET_HASH_SQL = `UPDATE derived_generations
   SET item_set_hash = $2, updated_at = now()
 WHERE id = $1`;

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
    const scopedRows = await sp.executeRaw<{ id: number | string; kind: string; owner_key: string; state: string; is_moving: boolean }>(
      SELECT_MOVING_OR_DEST_HELD_GENERATIONS_SQL,
      [sourceId, kinds, oldKeys, newKeys],
    );
    const movingRows = scopedRows.filter(r => r.is_moving);
    const destHeldRows = scopedRows.filter(r => !r.is_moving && r.state === 'held');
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

      if (hasDestHeld && !preferExisting && (!fallback || hasMovingLive || (hasMovingHeld && !mapping.dropMovingHeld))) {
        await sp.executeRaw(DELETE_HELD_GENERATION_SQL, [sourceId, mapping.kind, mapping.newKey]);
      }

      if (matching.length === 0) continue;

      const hasDestLive = preferExisting && (hasMovingLive || hasMovingHeld)
        ? (await sp.executeRaw(EXISTS_GENERATION_STATE_SQL, [sourceId, mapping.kind, mapping.newKey, 'live'])).length > 0
        : false;

      if (hasMovingLive) {
        if (preferExisting) {
          if (hasDestLive) {
            await sp.executeRaw(SUPERSEDE_LIVE_GENERATION_SQL, [sourceId, mapping.kind, mapping.oldKey]);
          }
        } else {
          await sp.executeRaw(SUPERSEDE_LIVE_GENERATION_SQL, [sourceId, mapping.kind, mapping.newKey]);
        }
      }

      if (hasMovingHeld && (mapping.dropMovingHeld || (preferExisting && (hasDestHeld || hasDestLive)))) {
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

  await runSavepoint(async sp => {
    const hasExtractedFacts = await sp.executeRaw(HAS_EXTRACTED_FACT_GENERATIONS_SQL, [sourceId]);
    if (hasExtractedFacts.length === 0) return;
    const movedFacts = await sp.executeRaw<{ fact: string; visibility: string | null; attributed_to: string | null }>(
      SELECT_RENAMED_ENTITY_FACTS_SQL,
      [sourceId, newSlug],
    );
    const keyMap = new Map<string, { nextKey: string; identity: string }>();
    for (const f of movedFacts) {
      const oldKey = extractedFactItemKey({ fact: f.fact, visibility: f.visibility, entity_slug: oldSlug, attributed_to: f.attributed_to });
      const identity = extractedFactIdentity({ fact: f.fact, visibility: f.visibility, entity_slug: newSlug, attributed_to: f.attributed_to });
      keyMap.set(oldKey, { nextKey: `fact:${identity}`, identity });
    }
    const oldItemKeys = [...keyMap.keys()];
    const items = await sp.executeRaw<{ generation_id: number | string; item_key: string; preimage: Record<string, unknown> | null }>(
      SELECT_EXTRACTED_FACT_ITEMS_BY_KEY_OR_PREIMAGE_SQL,
      [sourceId, oldItemKeys, oldSlug],
    );
    const touchedGenerations = new Set<number>();
    for (const row of items) {
      const genId = Number(row.generation_id);
      let mapped = keyMap.get(row.item_key);
      let updatedPreimage: Record<string, unknown> | null = null;
      if (row.preimage && row.preimage.entity_slug === oldSlug && typeof row.preimage.fact === 'string') {
        updatedPreimage = { ...row.preimage, entity_slug: newSlug };
        const identity = extractedFactIdentity({
          fact: row.preimage.fact,
          visibility: typeof updatedPreimage.visibility === 'string' ? updatedPreimage.visibility : null,
          entity_slug: newSlug,
          attributed_to: typeof updatedPreimage.attributed_to === 'string' ? updatedPreimage.attributed_to : null,
        });
        mapped = { nextKey: `fact:${identity}`, identity };
      }
      if (!mapped) continue;
      if (mapped.nextKey !== row.item_key) {
        await sp.executeRaw(DELETE_COLLIDING_EXTRACTED_FACT_ITEM_SQL, [genId, mapped.nextKey]);
      }
      if (updatedPreimage) {
        const jsonText = JSON.stringify(updatedPreimage);
        const bytes = Buffer.byteLength(jsonText, 'utf8');
        await sp.executeRaw(UPDATE_EXTRACTED_FACT_ITEM_WITH_PREIMAGE_SQL, [genId, mapped.nextKey, mapped.identity, jsonText, bytes, row.item_key]);
      } else {
        await sp.executeRaw(UPDATE_EXTRACTED_FACT_ITEM_KEY_SQL, [genId, mapped.nextKey, mapped.identity, row.item_key]);
      }
      touchedGenerations.add(genId);
    }
    for (const genId of touchedGenerations) {
      const owned = await sp.executeRaw<{ item_key: string; identity_hash: string }>(
        SELECT_OWNED_GENERATION_ITEMS_SQL,
        [genId],
      );
      const nextSetHash = itemSetHash(owned.map(r => ({ key: r.item_key, identityHash: r.identity_hash })));
      await sp.executeRaw(UPDATE_GENERATION_ITEM_SET_HASH_SQL, [genId, nextSetHash]);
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
    await exec.executeRaw(FOLD_DEST_INTO_HIGHER_SOURCE_LEDGER_SQL, [fromPageId, toPageId]);
    await exec.executeRaw(DELETE_LOWER_DEST_LEDGER_SQL, [fromPageId, toPageId]);
    await exec.executeRaw(FOLD_SOURCE_INTO_DEST_LEDGER_SQL, [fromPageId, toPageId]);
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
