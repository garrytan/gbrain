import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';
import { checkedRepairFilter, type GenerationRepairFilter } from './generation-repair.ts';

/** Page-origin non-fence kinds whose held rows bind to a single origin page slug. */
export const ORPHANED_ORIGIN_KINDS = [
  'atom',
  'chronicle_event',
  'extracted_facts',
  'dream_summary',
  'think_synthesis',
  'drift_report',
] as const;

export type OrphanedOriginKind = typeof ORPHANED_ORIGIN_KINDS[number];

const NO_FILTER = sqlFragment``;

/** Constant SQL expression mapping a page-origin derived_generations row (alias g) to its origin page slug, or NULL. */
const ORIGIN_SLUG_EXPR = sqlFragment`CASE
  WHEN g.kind = 'atom' AND starts_with(g.owner_key, 'source_slug:') THEN NULLIF(substring(g.owner_key from 13), '')
  WHEN g.kind = 'chronicle_event' AND starts_with(g.owner_key, 'depth:') THEN NULLIF(substring(g.owner_key from 7), '')
  WHEN g.kind = 'extracted_facts' AND starts_with(g.owner_key, 'page:') AND g.owner_key LIKE '%:conversation' AND length(g.owner_key) > 18
    THEN NULLIF(substring(g.owner_key from 6 for length(g.owner_key) - 18), '')
  WHEN g.kind = 'extracted_facts' AND starts_with(g.owner_key, 'page:') AND g.owner_key LIKE '%:backstop' AND length(g.owner_key) > 14
    THEN NULLIF(substring(g.owner_key from 6 for length(g.owner_key) - 14), '')
  WHEN g.kind IN ('fact_fence', 'take_fence', 'dream_summary', 'think_synthesis', 'drift_report')
   AND starts_with(g.owner_key, 'page:') THEN NULLIF(substring(g.owner_key from 6), '')
  ELSE NULL
END`;

/** Constant predicate matching held page-origin rows whose origin page was physically purged (neither live nor soft-deleted). */
const ORPHANED_ORIGIN_PREDICATE = sqlFragment`g.state = 'held'
  AND (${ORIGIN_SLUG_EXPR}) IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pages p
     WHERE p.source_id = g.source_id AND p.slug = (${ORIGIN_SLUG_EXPR})
  )`;

function filterFragment(unchecked: GenerationRepairFilter): SqlFragment {
  const filter = checkedRepairFilter(unchecked);
  const runPart = filter.runId !== undefined ? sqlFragment` AND g.run_id = ${filter.runId}` : NO_FILTER;
  const sincePart = filter.since !== undefined ? sqlFragment` AND g.created_at >= ${filter.since}::timestamptz` : NO_FILTER;
  const ownerPart = filter.ownerKey !== undefined ? sqlFragment` AND g.owner_key = ${filter.ownerKey}` : NO_FILTER;
  const idPart = filter.id !== undefined ? sqlFragment` AND g.id = ${filter.id}` : NO_FILTER;
  return sqlFragment`${runPart}${sincePart}${ownerPart}${idPart}`;
}

export interface HeldGenerationInspectRow {
  id: number;
  source_id: string;
  kind: string;
  owner_key: string;
  held_reason: string;
  hold_id: string;
  input_pin: string | null;
  partial: boolean;
  attempts: number;
  proposal_bytes: number | null;
  items: number | null;
  created_at: string;
  origin_slug: string | null;
  origin_exists: boolean | null;
  origin_live: boolean | null;
}

/**
 * Lists held generation rows with retained-proposal item count and origin-page existence/liveness,
 * shared by doctor `generation_held` and `gbrain repair generations --mode release-held`.
 */
export async function listHeldGenerationsForInspect(
  raw: EngineRawRead,
  sourceIds: readonly string[],
  opts: { kind?: string; filter?: GenerationRepairFilter } = {},
): Promise<HeldGenerationInspectRow[]> {
  const kindPart = opts.kind !== undefined ? sqlFragment` AND g.kind = ${opts.kind}` : NO_FILTER;
  const extraFilter = opts.filter ? filterFragment(opts.filter) : NO_FILTER;
  const { text, params } = renderFragment(
    sqlFragment`WITH held AS (
      SELECT g.id, g.source_id, g.kind, g.owner_key, g.held_reason, g.hold_id, g.input_pin,
             COALESCE(g.held_context->>'partial', 'false') = 'true' AS partial, g.attempts, g.proposal_bytes, jsonb_array_length(g.proposal) AS items,
             g.created_at::text AS created_at,
             (${ORIGIN_SLUG_EXPR}) AS origin_slug
        FROM derived_generations g
       WHERE g.source_id = ANY(${[...sourceIds]}::text[]) AND g.state = 'held'
         AND NOT (g.kind = 'consolidation' AND g.held_reason = 'tie')${kindPart}${extraFilter}
    )
    SELECT h.id, h.source_id, h.kind, h.owner_key, h.held_reason, h.hold_id, h.input_pin,
           h.partial, h.attempts, h.proposal_bytes, h.items, h.created_at, h.origin_slug,
           CASE WHEN h.origin_slug IS NULL THEN NULL
                ELSE EXISTS (SELECT 1 FROM pages p WHERE p.source_id = h.source_id AND p.slug = h.origin_slug)
           END AS origin_exists,
           CASE WHEN h.origin_slug IS NULL THEN NULL
                ELSE EXISTS (SELECT 1 FROM pages p WHERE p.source_id = h.source_id AND p.slug = h.origin_slug AND p.deleted_at IS NULL)
           END AS origin_live
      FROM held h
     ORDER BY h.id`,
  );
  const rows = await raw<HeldGenerationInspectRow>(text, params);
  return rows.map(row => ({
    ...row,
    id: Number(row.id),
    attempts: Number(row.attempts),
    proposal_bytes: row.proposal_bytes === null ? null : Number(row.proposal_bytes),
    items: row.items === null ? null : Number(row.items),
  }));
}

export interface HeldProposalPreviewRow {
  id: number;
  proposal: unknown[] | null;
}

/** Reads retained proposals for specific held generation ids (used to verify chronicle privacy non-widening). */
export async function readHeldProposalsByIds(
  raw: EngineRawRead,
  ids: readonly number[],
): Promise<Map<number, unknown[] | null>> {
  if (!ids.length) return new Map();
  const { text, params } = renderFragment(
    sqlFragment`SELECT id, proposal FROM derived_generations WHERE id = ANY(${[...ids]}::bigint[]) AND state = 'held'`,
  );
  const rows = await raw<HeldProposalPreviewRow>(text, params);
  return new Map(rows.map(row => [Number(row.id), Array.isArray(row.proposal) ? row.proposal : null]));
}

export interface OrphanedOriginHoldRow {
  id: number;
  source_id: string;
  kind: string;
  owner_key: string;
  origin_slug: string;
  held_reason: string;
  hold_id: string;
  created_at: string;
}

/**
 * #13086: held page-origin generation rows whose origin page was physically purged (neither live nor soft-deleted).
 */
export async function listOrphanedOriginHoldRows(
  raw: EngineRawRead,
  sourceIds: readonly string[],
  kinds: readonly string[],
  filter: GenerationRepairFilter = {},
): Promise<OrphanedOriginHoldRow[]> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT g.id, g.source_id, g.kind, g.owner_key, (${ORIGIN_SLUG_EXPR}) AS origin_slug,
                       g.held_reason, g.hold_id, g.created_at::text AS created_at
       FROM derived_generations g
      WHERE g.source_id = ANY(${[...sourceIds]}::text[]) AND g.kind = ANY(${[...kinds]}::text[])
        AND ${ORPHANED_ORIGIN_PREDICATE}${filterFragment(filter)}
      ORDER BY g.created_at, g.id`,
  );
  const rows = await raw<OrphanedOriginHoldRow>(text, params);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

/**
 * #13086: re-verifies the orphaned-origin-hold invariant under the caller's generation lock, deletes only that exact
 * hold row, and clears matching derived_generation_attempts rows.
 */
export async function deleteOrphanedOriginHoldRow(
  raw: EngineRawRead,
  row: { id: number; sourceId: string; kind: string; ownerKey: string; holdId: string },
): Promise<boolean> {
  const { text, params } = renderFragment(
    sqlFragment`DELETE FROM derived_generations g
      WHERE g.id = ${row.id} AND g.source_id = ${row.sourceId} AND g.kind = ${row.kind}
        AND g.owner_key = ${row.ownerKey} AND g.hold_id = ${row.holdId}
        AND ${ORPHANED_ORIGIN_PREDICATE}
      RETURNING g.id`,
  );
  const deleted = await raw<{ id: number }>(text, params);
  if (!deleted.length) return false;
  const cleanup = renderFragment(
    sqlFragment`DELETE FROM derived_generation_attempts
      WHERE source_id = ${row.sourceId} AND kind = ${row.kind} AND owner_key = ${row.ownerKey}`,
  );
  await raw(cleanup.text, cleanup.params);
  return true;
}

/**
 * #13086: deletes all held generation rows and attempt rows owned by a physically purged page slug in `sourceId`
 * (fence holds, atom holds, chronicle_event holds, extracted_facts holds, and single-page holds).
 */
export async function deletePurgedPageOriginHolds(
  raw: EngineRawRead,
  sourceId: string,
  slug: string,
): Promise<number> {
  const pageKey = `page:${slug}`;
  const atomKey = `source_slug:${slug}`;
  const depthKey = `depth:${slug}`;
  const efConvKey = `page:${slug}:conversation`;
  const efBackstopKey = `page:${slug}:backstop`;
  const match = sqlFragment`(
      (kind IN ('fact_fence', 'take_fence', 'dream_summary', 'think_synthesis', 'drift_report') AND owner_key = ${pageKey})
      OR (kind = 'atom' AND owner_key = ${atomKey})
      OR (kind = 'chronicle_event' AND owner_key = ${depthKey})
      OR (kind = 'extracted_facts' AND owner_key = ANY(${[efConvKey, efBackstopKey]}::text[]))
    )`;
  const delHeld = renderFragment(
    sqlFragment`DELETE FROM derived_generations
      WHERE source_id = ${sourceId} AND state = 'held' AND ${match}
      RETURNING id`,
  );
  const deleted = await raw<{ id: number }>(delHeld.text, delHeld.params);
  const delAttempts = renderFragment(
    sqlFragment`DELETE FROM derived_generation_attempts
      WHERE source_id = ${sourceId} AND ${match}`,
  );
  await raw(delAttempts.text, delAttempts.params);
  return deleted.length;
}

/** Lists live recorded generation item identity hashes (non-retired) for a generation key. */
export async function listLiveRecordedGenerationItems(
  raw: EngineRawRead,
  key: { sourceId: string; kind: string; ownerKey: string },
): Promise<Map<string, string>> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT i.item_key, i.identity_hash
      FROM derived_generation_items i
      JOIN derived_generations g ON g.id = i.generation_id
     WHERE g.source_id = ${key.sourceId} AND g.kind = ${key.kind} AND g.owner_key = ${key.ownerKey}
       AND g.state = 'live' AND i.action <> 'retired'`,
  );
  const rows = await raw<{ item_key: string; identity_hash: string }>(text, params);
  return new Map(rows.map(row => [row.item_key, row.identity_hash]));
}

/** Clears a specific held generation row and (only if matched) its attempt rows (e.g., when release-held lands unchanged). */
export async function clearHeldGenerationRow(
  raw: EngineRawRead,
  key: { sourceId: string; kind: string; ownerKey: string },
  holdId: string,
): Promise<boolean> {
  const delHeld = renderFragment(
    sqlFragment`DELETE FROM derived_generations
      WHERE source_id = ${key.sourceId} AND kind = ${key.kind} AND owner_key = ${key.ownerKey}
        AND state = 'held' AND hold_id = ${holdId}
      RETURNING id`,
  );
  const deleted = await raw<{ id: number }>(delHeld.text, delHeld.params);
  if (!deleted.length) return false;
  const delAttempts = renderFragment(
    sqlFragment`DELETE FROM derived_generation_attempts
      WHERE source_id = ${key.sourceId} AND kind = ${key.kind} AND owner_key = ${key.ownerKey}`,
  );
  await raw(delAttempts.text, delAttempts.params);
  return true;
}

/**
 * #13086: records the live event slugs and hashes released from a held chronicle_event generation onto the matching
 * extracted chronicle_page_state row so ownedEventHashes and chronicle duplicate checks stay accurate, without
 * clobbering intentional skipped states (e.g. no_extract, too_short, retired_page).
 */
export async function syncChroniclePageStateEvents(
  raw: EngineRawRead,
  input: {
    sourceId: string;
    pageId: number;
    slug: string;
    contentHash: string;
    extractorVersion: number;
    eventSlugs: readonly string[];
    eventHashes: readonly string[];
  },
): Promise<void> {
  const slugs = [...input.eventSlugs];
  const hashes = [...input.eventHashes];
  const { text, params } = renderFragment(
    sqlFragment`INSERT INTO chronicle_page_state (
        source_id, page_id, content_hash, extractor_version, slug, state, reason, trigger, event_slugs, event_hashes, next_attempt_at
      ) VALUES (
        ${input.sourceId}, ${input.pageId}, ${input.contentHash}, ${input.extractorVersion}, ${input.slug}, 'extracted', NULL, 'auto',
        ${slugs}::text[], ${hashes}::text[], NULL
      )
      ON CONFLICT (source_id, page_id, content_hash, extractor_version) DO UPDATE SET
        slug = EXCLUDED.slug,
        state = 'extracted',
        reason = NULL,
        next_attempt_at = NULL,
        event_slugs = EXCLUDED.event_slugs,
        event_hashes = EXCLUDED.event_hashes,
        updated_at = now()
      WHERE chronicle_page_state.state <> 'skipped' OR chronicle_page_state.reason = 'no_events'`,
  );
  await raw(text, params);
}

/** #13086: reads a live depth page's identity needed to sync chronicle_page_state during managed chronicle release activation. */
export async function readLiveDepthPageForChronicleSync(
  raw: EngineRawRead,
  sourceId: string,
  slug: string,
): Promise<{ id: number; slug: string; content_hash: string } | null> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT id, slug, content_hash
      FROM pages
      WHERE source_id = ${sourceId} AND slug = ${slug} AND deleted_at IS NULL AND content_hash IS NOT NULL`,
  );
  const [row] = await raw<{ id: number | string; slug: string; content_hash: string }>(text, params);
  return row ? { id: Number(row.id), slug: row.slug, content_hash: row.content_hash } : null;
}

/** #13086: reads current live content_hash values for a set of page slugs. */
export async function readLivePageContentHashes(
  raw: EngineRawRead,
  sourceId: string,
  slugs: readonly string[],
): Promise<Map<string, string>> {
  if (!slugs.length) return new Map();
  const { text, params } = renderFragment(
    sqlFragment`SELECT slug, content_hash
      FROM pages
      WHERE source_id = ${sourceId} AND slug = ANY(${[...slugs]}::text[]) AND deleted_at IS NULL AND content_hash IS NOT NULL`,
  );
  const rows = await raw<{ slug: string; content_hash: string }>(text, params);
  return new Map(rows.map(row => [row.slug, row.content_hash]));
}

/** #13086: checks whether a specific held generation row is still active before retrying or activating a release. */
export async function heldGenerationStillActive(
  raw: EngineRawRead,
  key: { sourceId: string; kind: string; ownerKey: string },
  holdId: string,
  partial?: boolean,
): Promise<boolean> {
  const partialPart = partial === undefined ? sqlFragment`` : sqlFragment` AND (COALESCE(held_context->>'partial', 'false') = 'true') = ${partial}`;
  const { text, params } = renderFragment(
    sqlFragment`SELECT 1 AS ok
      FROM derived_generations
      WHERE source_id = ${key.sourceId} AND kind = ${key.kind} AND owner_key = ${key.ownerKey}
        AND state = 'held' AND hold_id = ${holdId}${partialPart}
      LIMIT 1`,
  );
  const rows = await raw<{ ok: number }>(text, params);
  return rows.length > 0;
}

/**
 * #14756: drops each held chronicle_event result whose depth page has since been judged as it is now and had no event to publish. Any other later
 * judgement replaces the hold itself; an answer without events publishes nothing, so nothing did, and the result can never be released (its text is
 * gone). The live events stay. Returns how many it dropped.
 */
export async function dropAnsweredChronicleHolds(raw: EngineRawRead, extractorVersion: number): Promise<number> {
  const { text, params } = renderFragment(
    sqlFragment`DELETE FROM derived_generations g
      USING pages p, chronicle_page_state c
      WHERE g.kind = 'chronicle_event' AND g.state = 'held'
        AND p.source_id = g.source_id AND p.deleted_at IS NULL AND starts_with(g.owner_key, 'depth:') AND p.slug = substring(g.owner_key from 7)
        AND c.source_id = p.source_id AND c.page_id = p.id AND c.content_hash = p.content_hash AND c.extractor_version = ${extractorVersion}
        AND c.state = 'extracted' AND c.reason IS NOT NULL AND c.updated_at > g.updated_at
      RETURNING g.id`,
  );
  return (await raw<{ id: number }>(text, params)).length;
}
