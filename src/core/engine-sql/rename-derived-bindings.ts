/**
 * Clean-room re-keying of Life Chronicle and derived-generation state when a
 * page is renamed (`moveSlugBindings` / `movePageIdReferences`):
 *
 * - `chronicle_page_state.slug` follows the renamed page (and `page_id` follows
 *   fallback rename identity carry, preserving `extracted` rows over `pending`
 *   and merging `event_slugs`/`event_hashes` when both sides are extracted).
 * - Live, extractor-owned Life Chronicle event pages of the moving page have
 *   `frontmatter.event.depth` re-pointed to `newSlug` under `withTrustKeep`,
 *   with `pages.content_hash`, `chronicle_page_state.event_hashes`, and
 *   `derived_generation_items.identity_hash` updated in lockstep so
 *   `ownsEventPage`, `eventHashesAsWritten`, and `pageIdentityHash` remain
 *   consistent across future edits, normalizations, restores, and deletions.
 *   Retired historical events and operator-edited events are never touched.
 * - `derived_generations` (`chronicle_event` `depth:<slug>`, `fact_fence` /
 *   `take_fence` `page:<slug>` including `held_context.slug`, and
 *   `extracted_facts` `page:<slug>:<writer>`), plus `derived_generation_attempts`
 *   and `derived_generation_activations`, re-key safely across the partial
 *   unique indexes `derived_generations_one_live` and `derived_generations_one_hold`.
 *   `atom` generations (`source_slug:<slug>`) stay on their original slug by
 *   design (#7462 / GST-4061).
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  CHRONICLE_EVENT_KIND,
  eventHashesAsWritten,
  ownsEventPage,
  pageIdentityHash,
} from '../generations/adapters/event-identity.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { isMissingSchemaObject } from '../utils.ts';

export type RenameSavepoint = Pick<BrainEngine, 'executeRaw'>;
export type RenameSavepointRunner = <T>(fn: (savepoint: RenameSavepoint) => Promise<T>) => Promise<T | undefined>;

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
}

function generationKeyMappings(oldSlug: string, newSlug: string): GenerationKeyMapping[] {
  return [
    {
      kind: CHRONICLE_EVENT_KIND,
      oldKey: `depth:${oldSlug}`,
      newKey: `depth:${newSlug}`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
    },
    {
      kind: 'fact_fence',
      oldKey: `page:${oldSlug}`,
      newKey: `page:${newSlug}`,
      preferExistingOnFallbackCarry: true,
      updateHeldContextSlug: true,
    },
    {
      kind: 'take_fence',
      oldKey: `page:${oldSlug}`,
      newKey: `page:${newSlug}`,
      preferExistingOnFallbackCarry: true,
      updateHeldContextSlug: true,
    },
    {
      kind: 'extracted_facts',
      oldKey: `page:${oldSlug}:conversation`,
      newKey: `page:${newSlug}:conversation`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
    },
    {
      kind: 'extracted_facts',
      oldKey: `page:${oldSlug}:backstop`,
      newKey: `page:${newSlug}:backstop`,
      preferExistingOnFallbackCarry: false,
      updateHeldContextSlug: false,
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

const LIVE_CHRONICLE_EVENTS_FOR_DEPTH_SQL = `SELECT p.id, p.source_id, p.slug, p.type, p.title, p.compiled_truth, p.timeline, p.frontmatter,
       p.content_hash, p.body_storage, p.body_bytes,
       COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id = p.id), '[]'::jsonb) AS tags
  FROM pages p
 WHERE p.source_id = $1
   AND p.deleted_at IS NULL
   AND p.type = 'event'
   AND p.frontmatter->'event'->>'depth' = $2
   AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%'
 ORDER BY p.id`;

const MOVING_DEPTH_PAGE_IDS_SQL = `SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)`;

const LIVE_CHRONICLE_GENERATION_ITEMS_SQL = `SELECT g.id AS generation_id, i.item_key, i.identity_hash
  FROM derived_generations g
  JOIN derived_generation_items i ON i.generation_id = g.id
 WHERE g.source_id = $1
   AND g.kind = $2
   AND g.owner_key = $3
   AND g.state = 'live'
   AND i.action <> 'retired'`;

const CHRONICLE_OWNED_LEDGER_SQL = `SELECT event_slugs, event_hashes
  FROM chronicle_page_state
 WHERE source_id = $1
   AND page_id = ANY($2::int[])`;

const UPDATE_EVENT_DEPTH_SQL = `UPDATE pages
   SET frontmatter = jsonb_set(frontmatter, '{event,depth}', to_jsonb($1::text), false),
       content_hash = COALESCE($2::text, content_hash),
       updated_at = now()
 WHERE id = $3
   AND source_id = $4
   AND deleted_at IS NULL`;

const UPDATE_LIVE_GEN_ITEM_IDENTITY_SQL = `UPDATE derived_generation_items
   SET identity_hash = $1
 WHERE generation_id = $2
   AND item_key = $3
   AND action <> 'retired'`;

const UPDATE_CHRONICLE_EVENT_HASH_SQL = `UPDATE chronicle_page_state
   SET event_hashes = CASE
         WHEN $3 = ANY(event_slugs) AND cardinality(event_slugs) = cardinality(event_hashes) THEN (
           SELECT COALESCE(array_agg(CASE WHEN s.slug = $3 THEN $4 ELSE h.hash END ORDER BY s.ord), '{}'::text[])
             FROM unnest(event_slugs) WITH ORDINALITY AS s(slug, ord)
             JOIN unnest(event_hashes) WITH ORDINALITY AS h(hash, ord) ON h.ord = s.ord
         )
         WHEN $5::text IS NOT NULL AND $5::text = ANY(event_hashes) THEN array_replace(event_hashes, $5::text, $4)
         WHEN NOT ($4 = ANY(event_hashes)) THEN array_append(event_hashes, $4)
         ELSE event_hashes
       END,
       updated_at = now()
 WHERE source_id = $1
   AND page_id = ANY($2::int[])
   AND ($3 = ANY(event_slugs) OR ($5::text IS NOT NULL AND $5::text = ANY(event_hashes)))`;

const SELECT_MOVING_GENERATIONS_SQL = `SELECT g.id, g.kind, g.owner_key, g.state
  FROM derived_generations g
  JOIN unnest($2::text[], $3::text[]) AS m(kind, old_key)
    ON g.kind = m.kind AND g.owner_key = m.old_key
 WHERE g.source_id = $1`;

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

interface CandidateEventRow {
  id: number | string;
  source_id: string;
  slug: string;
  type: string;
  title: string;
  compiled_truth: string | null;
  timeline: string | null;
  frontmatter: Record<string, unknown> | null;
  content_hash: string | null;
  body_storage: BodyStorage | null;
  body_bytes: number | string | null;
  tags: string[] | null;
}

interface UpdatedOwnedEvent {
  id: number;
  slug: string;
  oldContentHash: string | null;
  newContentHash: string | null;
  newIdentityHash: string;
  segmented: boolean;
}

async function rekeyOwnedChronicleEvents(
  runSavepoint: RenameSavepointRunner,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  const candidates = await runSavepoint(sp =>
    sp.executeRaw<CandidateEventRow>(LIVE_CHRONICLE_EVENTS_FOR_DEPTH_SQL, [sourceId, oldSlug]),
  );
  if (!candidates || candidates.length === 0) return;

  const depthPageIds = (await runSavepoint(sp =>
    sp.executeRaw<{ id: number | string }>(MOVING_DEPTH_PAGE_IDS_SQL, [sourceId, oldSlug, newSlug]),
  ))?.map(row => Number(row.id)) ?? [];

  const liveGenRows = await runSavepoint(sp =>
    sp.executeRaw<{ generation_id: number | string; item_key: string; identity_hash: string }>(
      LIVE_CHRONICLE_GENERATION_ITEMS_SQL,
      [sourceId, CHRONICLE_EVENT_KIND, `depth:${oldSlug}`],
    ),
  ) ?? [];
  const liveGenId = liveGenRows.length > 0 ? Number(liveGenRows[0]!.generation_id) : null;
  const liveItems = new Map(liveGenRows.map(row => [row.item_key, row.identity_hash]));

  const ownedHashes = new Set<string>();
  const ledgerSlugs = new Set<string>();
  if (depthPageIds.length > 0) {
    const ledgerRows = await runSavepoint(sp =>
      sp.executeRaw<{ event_slugs: string[] | null; event_hashes: string[] | null }>(
        CHRONICLE_OWNED_LEDGER_SQL,
        [sourceId, depthPageIds],
      ),
    ) ?? [];
    for (const row of ledgerRows) {
      for (const slug of row.event_slugs ?? []) ledgerSlugs.add(slug);
      for (const hash of row.event_hashes ?? []) ownedHashes.add(hash);
    }
  }

  const updates: UpdatedOwnedEvent[] = [];
  for (const raw of candidates) {
    const tags = Array.isArray(raw.tags) ? raw.tags : [];
    const bodyBytes = raw.body_bytes == null ? null : Number(raw.body_bytes);
    const segmented = isSegmentedPage({ body_storage: raw.body_storage, body_bytes: bodyBytes });
    const ev = { ...raw, body_bytes: bodyBytes, segmented, tags };
    const isOwnedByLedger = ownsEventPage(ev, ownedHashes, tags);
    const evIdentity = pageIdentityHash(ev);
    const ownedByLiveGen = liveItems.has(raw.slug) && (isOwnedByLedger || liveItems.get(raw.slug) === evIdentity);
    const ownedByMovingLedger = ledgerSlugs.has(raw.slug) && isOwnedByLedger;
    if (!ownedByLiveGen && !ownedByMovingLedger) continue;

    const currentFm = raw.frontmatter && typeof raw.frontmatter === 'object' && !Array.isArray(raw.frontmatter)
      ? raw.frontmatter : {};
    const currentEvent = currentFm.event && typeof currentFm.event === 'object' && !Array.isArray(currentFm.event)
      ? currentFm.event as Record<string, unknown> : {};
    const updatedFrontmatter: Record<string, unknown> = {
      ...currentFm,
      event: { ...currentEvent, depth: newSlug },
    };
    const updatedEv = { ...ev, frontmatter: updatedFrontmatter };
    const newIdentityHash = pageIdentityHash(updatedEv);
    const newContentHash = segmented ? null : (eventHashesAsWritten(updatedEv, tags)[0] ?? null);
    updates.push({
      id: Number(raw.id),
      slug: raw.slug,
      oldContentHash: raw.content_hash,
      newContentHash,
      newIdentityHash,
      segmented,
    });
  }
  if (updates.length === 0) return;

  await runSavepoint(async sp => {
    for (const u of updates) {
      await sp.executeRaw(UPDATE_EVENT_DEPTH_SQL, [newSlug, u.segmented ? null : u.newContentHash, u.id, sourceId]);
    }
  });

  if (liveGenId !== null) {
    await runSavepoint(async sp => {
      for (const u of updates) {
        if (!liveItems.has(u.slug)) continue;
        await sp.executeRaw(UPDATE_LIVE_GEN_ITEM_IDENTITY_SQL, [u.newIdentityHash, liveGenId, u.slug]);
      }
    });
  }

  if (depthPageIds.length > 0) {
    await runSavepoint(async sp => {
      for (const u of updates) {
        if (u.newContentHash === null) continue;
        await sp.executeRaw(UPDATE_CHRONICLE_EVENT_HASH_SQL, [
          sourceId,
          depthPageIds,
          u.slug,
          u.newContentHash,
          u.oldContentHash,
        ]);
      }
    });
  }
}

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
    if (movingRows.length === 0) return;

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
      if (matching.length === 0) continue;

      const hasMovingLive = matching.some(r => r.state === 'live');
      const hasMovingHeld = matching.some(r => r.state === 'held');
      const preferExisting = mapping.preferExistingOnFallbackCarry && await isFallbackCarry();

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

      if (hasMovingHeld) {
        if (preferExisting) {
          const existing = await sp.executeRaw(EXISTS_GENERATION_STATE_SQL, [sourceId, mapping.kind, mapping.newKey, 'held']);
          if (existing.length > 0) {
            await sp.executeRaw(DELETE_HELD_GENERATION_SQL, [sourceId, mapping.kind, mapping.oldKey]);
          }
        } else {
          await sp.executeRaw(DELETE_HELD_GENERATION_SQL, [sourceId, mapping.kind, mapping.newKey]);
        }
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
  await rekeyOwnedChronicleEvents(runSavepoint, sourceId, oldSlug, newSlug);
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
