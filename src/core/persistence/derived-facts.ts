import type { BrainEngine, FactVisibility, NewFact } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { maintenanceTransaction } from './attribution.ts';
import { withTrustKeep } from './context.ts';
import { managedPersistenceEnabled } from './ownership.ts';
import { deriveTrust, recordTaintEdges } from '../trust/taint.ts';
import { propagateFactLowering } from '../trust/propagation.ts';
import { storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideFactWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { inheritRelinkedEntities } from '../facts/conversation-relink-carry.ts';
import { OWNER_FALLBACK_NOTE } from '../facts/conversation-owner-guard.ts';
import { appendContextNote } from '../facts/subject-infer.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { recordDerivationInputs } from '../facts/derivation-inputs.ts';
import { unbackedEntitySql, withdrawalCoversRowSql } from '../facts/withdrawal-schema.ts';
import { REDERIVE_READABLE_SQL, withdrawnFactHiddenSql } from '../eligibility/sql.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import {
  SUPPORT_EVIDENCE_KEY,
  isWindowRetired,
  lowerTrustTier,
  mergeSupportEntries,
  orderedSurvivingSupports,
  pruneRetiredSupportEntries,
  readSupportEvidence,
  remainingSupports,
  remapMovedSupportEntries,
  supportListEqual,
  writeOriginWithSupport,
  type DormantSupport,
  type FactSupportEntry,
  type SupportAttachment,
  type SupportRetirement,
} from '../facts/support-evidence.ts';

/**
 * #5575 I2: the conversation fact extractor's context is the page alone, so
 * its rows carry the page's stored tier capped at agent_written (an
 * own-session transcript import is agent_written, a third-party one
 * external_untrusted) and an edge to the page.
 */
export const conversationDerivation = (engine: BrainEngine, sourceId: string, slug: string) =>
  deriveTrust(engine, [{ table: 'pages', sourceId, slug }], { channel: 'derive:conversation_facts' });

/** Edges for the fact ids a batch insert returned (`{ ids }`); other results (deletes, counts) record none. */
async function recordInsertedEdges(tx: BrainEngine, sourceId: string, result: unknown, inputs: Awaited<ReturnType<typeof conversationDerivation>>['inputs']) {
  const ids = (result as { ids?: unknown } | null)?.ids;
  for (const id of Array.isArray(ids) ? ids : []) await recordTaintEdges(tx, { table: 'facts', id: Number(id), sourceId }, inputs);
}

/**
 * #5575 B3: one batch of extracted rows through the write gate at the page's
 * declared tier (ENG-18): allowed rows are inserted with their input edges
 * and flag receipts, held rows go to write_gate_holds, rejected rows are
 * counted and skipped.
 */
type FenceRow = NewFact & { row_num: number; source_markdown_slug: string };
export async function insertGatedFacts(tx: BrainEngine, sourceId: string, slug: string, batch: FenceRow[],
  derivation: Awaited<ReturnType<typeof conversationDerivation>>): Promise<{ inserted: number; ids: number[]; write_gate: GateTally }> {
  const rows = await inheritRelinkedEntities(tx, sourceId, slug, batch); // #6764: a cleared free-relinked claim keeps its entity
  const cfg = await derivedGateConfig(tx);
  const input = derivedGateInput(derivation.trust);
  const write_gate = emptyGateTally();
  const decisions = rows.map(row => decideFactWrite({ fact: row.fact, context: row.context, source: row.source },
    { sourceId, slug, payload: { ...row, embedding: null }, input, cfg }));
  for (const decision of decisions) if (decision.action !== 'insert') await applyGateDecision(tx, decision, { table: 'facts', sourceId }, async () => null, write_gate);
  const allowed = rows.filter((_, i) => decisions[i].action === 'insert');
  const flags = decisions.filter(decision => decision.action === 'insert');
  const result = allowed.length ? await tx.insertFacts(allowed, { source_id: sourceId }) : { inserted: 0, ids: [] }; // gbrain-allow-direct-insert: conversation fact rows that passed the write gate
  for (const [i, id] of result.ids.entries()) {
    await recordTaintEdges(tx, { table: 'facts', id, sourceId }, derivation.inputs);
    if (result.ids.length === allowed.length && await recordFlaggedRow(tx, flags[i], { table: 'facts', id, sourceId }) !== null) write_gate.flagged++;
  }
  return { inserted: result.inserted, ids: result.ids, write_gate };
}

/** The conversation fact index's gated batch insert, in writeDerivedFacts' transaction shape (unmanaged brains). */
export async function insertDerivedFacts(engine: BrainEngine, sourceId: string, slug: string, rows: FenceRow[]) {
  const derivation = await conversationDerivation(engine, sourceId, slug);
  return writeDerivedFacts(engine, sourceId, slug, db => insertGatedFacts(db, sourceId, slug, rows, derivation));
}

/**
 * Unmanaged brains: database-only fact rows derived from page text (the
 * conversation fact index) commit in one maintenance transaction under the
 * maintenance principal, at the page's derived tier (#5575 I2). A managed
 * brain publishes them as receipted maintenance requests instead
 * (facts/conversation-publication.ts, cycle/extract-facts.ts), so this
 * refuses there rather than write a guarded table without a receipt.
 */
export async function writeDerivedFacts<T>(engine: BrainEngine, sourceId: string, slug: string,
  fn: (db: BrainEngine) => Promise<T>): Promise<T> {
  if (await managedPersistenceEnabled(engine)) {
    throw opError('writer_coordinator_required', 'Managed brains publish derived facts through receipted maintenance requests.',
      `The derived facts of ${slug} in source ${sourceId} were not written: a managed brain publishes them through the coordinator, which this caller bypassed. Run the extraction command again; report this if it repeats.`);
  }
  const { trust, inputs } = await conversationDerivation(engine, sourceId, slug);
  return maintenanceTransaction(engine, async db => {
    await lockConversationSupportScope(db, [sourceId]);
    const result = await fn(db);
    await recordInsertedEdges(db, sourceId, result, inputs);
    return result;
  }, trust);
}

/**
 * Serialize cross-page conversation support re-anchoring, deletion, purge, and
 * publication within a source at Level 1.5 (before page_write_guards, pages,
 * and facts locks) via transaction-scoped advisory locks in sorted source order.
 * Prevents both phantom active facts across concurrent re-anchor/re-extraction
 * and AB-BA 40P01 deadlocks between concurrent deletes of mutually supporting pages.
 */
export async function lockConversationSupportScope(
  tx: BrainEngine,
  sourceIds: readonly string[] | 'all',
): Promise<void> {
  const unique = sourceIds === 'all' ? null : [...new Set(sourceIds)].sort();
  if (unique && !unique.length) return;
  await tx.executeRaw(
    unique
      ? `SELECT count(pg_advisory_xact_lock(hashtextextended('gbrain:conversation-support:' || s, 0)))
           FROM unnest($1::text[]) AS s`
      : `SELECT count(pg_advisory_xact_lock(hashtextextended('gbrain:conversation-support:' || id, 0)))
           FROM (SELECT id FROM sources ORDER BY id) s`,
    unique ? [unique] : undefined,
  );
}

interface DerivedFactSupportPatch {
  id: number;
  writeOrigin: string | null;
  sourceMarkdownSlug?: string;
  rowNum?: number;
  updateSourceWindow?: boolean;
  sourceWindow?: string | null;
  visibility?: FactVisibility;
  trustTier?: string;
  clearSlot?: boolean;
  updateSourceSession?: boolean;
  sourceSession?: string | null;
  updateContext?: boolean;
  context?: string | null;
}

/**
 * Verify that support-evidence mutations run inside an attributed transaction
 * (coordinator publication, coordinatedDatabaseWrite, or maintenanceTransaction).
 */
async function assertAttributedSupportTransaction(tx: BrainEngine): Promise<void> {
  if (typeof tx.readTransactionSettings !== 'function') return;
  const [principalKind] = await tx.readTransactionSettings(['gbrain.write_principal_kind']);
  if (!principalKind) {
    throw opError(
      'writer_coordinator_required',
      'Derived fact support mutations require an attributed persistence transaction.',
      'Run derived fact support mutations inside writeDerivedFacts, maintenanceTransaction, or a coordinated persistence transaction.',
    );
  }
}

/**
 * Single canonical persistence write for derived-fact support provenance and
 * ownership re-anchoring. Runs strictly inside an attributed transaction after
 * row-level `FOR UPDATE` locking and enforces active + non-withdrawn guards
 * (`fact_withdrawals` fail-closed) on every update.
 *
 * A provenance-only patch assigns `write_origin` alone. `facts_refuse_purged`
 * fires on any UPDATE that names `visibility`, even unchanged, so naming it here
 * would refuse support bookkeeping on a claim whose sibling row was purged.
 */
async function applyDerivedFactSupportRowUpdate(
  tx: BrainEngine,
  sourceId: string,
  patch: DerivedFactSupportPatch,
): Promise<boolean> {
  await assertAttributedSupportTransaction(tx);
  const { id, writeOrigin, ...rowFields } = patch;
  const originOnly = Object.values(rowFields).every(value => value === undefined);
  const updated = await tx.executeRaw<{ id: number | string }>(
    `UPDATE facts
        SET write_origin = $3::text::jsonb${originOnly ? '' : `,
            source_markdown_slug = COALESCE($4, source_markdown_slug),
            row_num = COALESCE($5::int, row_num),
            source_window = CASE WHEN $6::boolean THEN $7::text::jsonb ELSE source_window END,
            visibility = COALESCE($8, visibility),
            trust_tier = COALESCE($9, trust_tier),
            dimension = CASE WHEN $10::boolean THEN NULL ELSE dimension END,
            value = CASE WHEN $10::boolean THEN NULL ELSE value END,
            value_hash = CASE WHEN $10::boolean THEN NULL ELSE value_hash END,
            dim_status = CASE WHEN $10::boolean THEN NULL ELSE dim_status END,
            source_session = CASE WHEN $11::boolean THEN $12 ELSE source_session END,
            context = CASE WHEN $13::boolean THEN $14 ELSE context END`}
      WHERE source_id = $1 AND id = $2
        AND expired_at IS NULL AND superseded_by IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND ${withdrawnFactHiddenSql('facts')}
      RETURNING id`,
    originOnly ? [sourceId, id, writeOrigin] : [
      sourceId,
      id,
      writeOrigin,
      patch.sourceMarkdownSlug ?? null,
      patch.rowNum ?? null,
      patch.updateSourceWindow === true,
      patch.sourceWindow ?? null,
      patch.visibility ?? null,
      patch.trustTier ?? null,
      patch.clearSlot === true,
      patch.updateSourceSession === true,
      patch.sourceSession ?? null,
      patch.updateContext === true,
      patch.context ?? null,
    ],
  );
  return updated.length > 0;
}

interface LockedSupportRow {
  id: number | string;
  source_markdown_slug: string | null;
  source_window: unknown;
  write_origin: unknown;
}

async function lockAndMutateSupportOriginRows(
  tx: BrainEngine,
  sourceId: string,
  selector: { ids: readonly number[] } | { slug: string },
  transform: (row: LockedSupportRow, current: FactSupportEntry[]) => FactSupportEntry[] | null,
): Promise<void> {
  const sortedIds = 'ids' in selector ? [...new Set(selector.ids)].sort((a, b) => a - b) : null;
  const filterSlug = 'slug' in selector ? selector.slug : null;
  const rows = await tx.executeRaw<LockedSupportRow>(
    `SELECT id, source_markdown_slug, source_window, write_origin FROM facts
      WHERE source_id = $1
        AND (($2::bigint[] IS NOT NULL AND id = ANY($2::bigint[]))
          OR ($2::bigint[] IS NULL AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'
              AND EXISTS (
                SELECT 1
                  FROM jsonb_array_elements(COALESCE(write_origin->'${SUPPORT_EVIDENCE_KEY}', '[]'::jsonb)) AS se
                 WHERE se->>'slug' = $3
              )))
        AND expired_at IS NULL AND superseded_by IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND ${withdrawnFactHiddenSql('facts')}
      ORDER BY id
      FOR UPDATE`,
    [sourceId, sortedIds, filterSlug],
  );
  for (const row of rows) {
    const current = readSupportEvidence(row.write_origin);
    const next = transform(row, current);
    if (next === null || supportListEqual(current, next)) continue;
    await applyDerivedFactSupportRowUpdate(tx, sourceId, {
      id: Number(row.id),
      writeOrigin: writeOriginWithSupport(row.write_origin, next),
    });
  }
}

/**
 * Persist corroborating page/window anchors onto surviving duplicate target rows
 * inside `facts.write_origin.support_evidence` under `ORDER BY id FOR UPDATE`.
 */
export async function recordSupportEvidence(
  tx: BrainEngine,
  sourceId: string,
  attachments: readonly SupportAttachment[],
): Promise<void> {
  if (!attachments.length) return;
  const grouped = new Map<number, FactSupportEntry[]>();
  for (const a of attachments) {
    const list = grouped.get(a.factId) ?? [];
    list.push({ slug: a.slug, ...(a.window ? { window: a.window } : {}), visibility: a.visibility });
    grouped.set(a.factId, list);
  }
  await lockAndMutateSupportOriginRows(tx, sourceId, { ids: [...grouped.keys()] }, (row, current) =>
    mergeSupportEntries(current, grouped.get(Number(row.id)) ?? [], { slug: row.source_markdown_slug, window: row.source_window }));
}

/** Update any `support_evidence` window entries whose window moved during incremental segment reuse. */
export async function moveSupportEvidenceWindows(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  moves: ReadonlyArray<{ from: string; to: SourceWindow }>,
): Promise<void> {
  if (!moves.length) return;
  const moveMap = new Map(moves.map(m => [m.from, m.to]));
  await lockAndMutateSupportOriginRows(tx, sourceId, { slug }, (row, current) =>
    remapMovedSupportEntries(current, slug, moveMap, { slug: row.source_markdown_slug, window: row.source_window }));
}

/** A renamed page keeps the support it gave ($1 source, $2 old slug, $3 new slug). Run by `moveSlugBindings` with the page's other slug-keyed rows. */
export const MOVE_SUPPORT_EVIDENCE_SLUG_SQL = `UPDATE facts f SET write_origin = jsonb_set(f.write_origin, '{${SUPPORT_EVIDENCE_KEY}}', (
      SELECT jsonb_agg(CASE WHEN se.entry->>'slug' = $2 THEN jsonb_set(se.entry, '{slug}', to_jsonb($3::text)) ELSE se.entry END ORDER BY se.ord)
        FROM jsonb_array_elements(f.write_origin->'${SUPPORT_EVIDENCE_KEY}') WITH ORDINALITY AS se(entry, ord)))
   WHERE f.source_id = $1 AND jsonb_typeof(f.write_origin->'${SUPPORT_EVIDENCE_KEY}') = 'array'
     AND f.write_origin->'${SUPPORT_EVIDENCE_KEY}' @> jsonb_build_array(jsonb_build_object('slug', $2::text))`;

/**
 * Remove stale support entries belonging to `slug` when `slug` (or a subset of
 * its windows) is re-extracted without re-asserting those facts.
 */
export async function pruneSupportEvidenceForPage(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  retirement: SupportRetirement,
  retainedByFactId: ReadonlyMap<number, ReadonlySet<string>>,
): Promise<void> {
  await lockAndMutateSupportOriginRows(tx, sourceId, { slug }, (row, current) =>
    pruneRetiredSupportEntries(current, slug, retirement, retainedByFactId.get(Number(row.id))));
}

/**
 * Before clearing conversation facts on `(sourceId, slug)`, re-anchor any
 * active, non-withdrawn retiring fact that still has a live, non-withdrawn
 * surviving support (another live window on `slug` or another non-deleted page).
 * Updates `derivation_inputs` atomically on cross-page ownership transfer, and
 * lowers what was derived from a fact whose new page is less trusted.
 *
 * A purge that leaves no live support moves the claim to a soft-deleted page
 * that still states it: hidden until a restore, and purged when that page is.
 * A re-extraction reports such support in `dormant` for its own rows to carry.
 */
export async function reanchorSurvivingSupports(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  retirement: SupportRetirement,
  dormant?: DormantSupport[],
): Promise<number[]> {
  const rows = await tx.executeRaw<{
    id: number | string;
    fact: string;
    visibility: FactVisibility;
    entity_slug: string | null;
    attributed_to: string | null;
    dimension: string | null;
    value_hash: string | null;
    valid_from: Date | string | null;
    source_window: unknown;
    trust_tier: string | null;
    write_origin: unknown;
    source_session: string | null;
    context: string | null;
  }>(
    `SELECT id, fact, visibility, entity_slug, attributed_to, dimension, value_hash, valid_from, source_window, trust_tier, write_origin, source_session, context
       FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2
        AND source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'
        AND NOT (source = ANY($3::text[]))
        AND expired_at IS NULL AND superseded_by IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'
        AND ${withdrawnFactHiddenSql('facts')}
      ORDER BY id
      FOR UPDATE`,
    [sourceId, slug, [...AUDIT_ROW_SOURCES]],
  );
  if (!rows.length) return [];

  const retiringRows = rows.filter(row =>
    retirement.mode === 'full' ? true : isWindowRetired(row.source_window, retirement));
  if (!retiringRows.length) return [];

  const crossPageSlugs = [...new Set(retiringRows.flatMap(row =>
    readSupportEvidence(row.write_origin).filter(e => e.slug !== slug).map(e => e.slug)))];
  const targetPages = new Map<string, { id: number; trustTier: string | null }>();
  const liveSlugs = new Set<string>(), deletedSlugs = new Set<string>(), existingSlugs = new Set<string>();
  const purge = retirement.mode === 'full' && retirement.page === 'purged' ? retirement : null;
  const isFenceKeyUniqueViolation = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false;
    const rec = err as { code?: unknown; constraint?: unknown; constraint_name?: unknown; message?: unknown; cause?: unknown };
    if (rec.code === '23505') {
      const text = String(rec.constraint ?? rec.constraint_name ?? rec.message ?? '');
      return text.includes('idx_facts_fence_key') || text.includes('facts_fence_key');
    }
    return rec.cause ? isFenceKeyUniqueViolation(rec.cause) : false;
  };

  let retiringPageId: number | null = null;
  if (crossPageSlugs.length) {
    // Lock candidate pages in ascending id order FOR SHARE so a concurrent softDeletePage/DELETE
    // cannot delete a chosen target page mid-reanchor (eliminating deleted-target TOCTOU).
    const pages = await tx.executeRaw<{ id: number | string; slug: string; trust_tier: string | null; deleted: boolean; eligible_target: boolean }>(
      `SELECT id, slug, trust_tier, deleted_at IS NOT NULL AS deleted,
              (NOT (COALESCE(frontmatter, '{}'::jsonb) ? '${QUARANTINE_KEY}')
                AND ${REDERIVE_READABLE_SQL}
                AND NOT EXISTS (
                  SELECT 1 FROM needs_rederive nr
                   WHERE nr.derived_table = 'pages'
                     AND nr.derived_id = pages.id::text
                )) AS eligible_target
         FROM pages
        WHERE source_id = $1 AND slug = ANY($2::text[])
        ORDER BY id
        FOR SHARE`,
      [sourceId, [...crossPageSlugs, slug]],
    );
    for (const p of pages) {
      if (p.slug === slug) { retiringPageId = Number(p.id); continue; }
      existingSlugs.add(p.slug);
      if (p.eligible_target !== true || (p.deleted && purge?.leaving?.has(p.slug))) continue;
      (p.deleted ? deletedSlugs : liveSlugs).add(p.slug);
      targetPages.set(p.slug, { id: Number(p.id), trustTier: p.trust_tier });
    }
  }

  const reanchored: number[] = [];
  const moved: Array<{ id: number; tier: TrustTier }> = [];
  for (const row of retiringRows) {
    const id = Number(row.id);
    const ordered = orderedSurvivingSupports(row.write_origin, slug, retirement, liveSlugs, purge ? deletedSlugs : new Set());
    if (!ordered.length) {
      const supports = readSupportEvidence(row.write_origin).filter(e => deletedSlugs.has(e.slug));
      if (supports.length) dormant?.push({ fact: row.fact, entity_slug: row.entity_slug, visibility: row.visibility, attributed_to: row.attributed_to, supports });
      continue;
    }

    for (let chosenIdx = 0; chosenIdx < ordered.length; chosenIdx++) {
      const chosen = ordered[chosenIdx]!;
      const nextOrigin = writeOriginWithSupport(row.write_origin, remainingSupports(row, slug, retirement, existingSlugs, chosen));
      const isSamePage = chosen.slug === slug && Boolean(chosen.window);
      const chosenPage = isSamePage ? null : targetPages.get(chosen.slug);
      if (!isSamePage && !chosenPage) continue;

      const nextVisibility: FactVisibility = row.visibility === 'private' || chosen.visibility === 'private' ? 'private' : 'world';
      let outcome: 'applied' | 'skip_candidate' | 'row_gone' = 'row_gone';

      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          outcome = await tx.transaction(async sp => {
            const [meta] = await sp.executeRaw<{
              next_row_num: number | string;
              slot_collision: boolean;
              target_withdrawn: boolean;
              target_purged: boolean;
            }>(
              `WITH cand AS (
                  SELECT $1::text AS source_id,
                         $2::text AS source_markdown_slug,
                         $3::text AS entity_slug,
                         $8::text AS visibility,
                         $9::text AS fact
                )
                SELECT
                  COALESCE((SELECT max(row_num) + 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2), 0) AS next_row_num,
                  ($10::boolean = false AND $3::text IS NOT NULL AND $4::text IS NOT NULL AND EXISTS (
                    SELECT 1 FROM facts
                     WHERE source_id = $1 AND source_markdown_slug = $2 AND entity_slug = $3
                       AND dimension = $4 AND value_hash IS NOT DISTINCT FROM $5
                       AND valid_from IS NOT DISTINCT FROM $6::timestamptz AND id <> $7
                  )) AS slot_collision,
                  EXISTS (
                    SELECT 1 FROM fact_withdrawals fw, cand
                     WHERE fw.source_id = cand.source_id
                       AND fw.visibility = cand.visibility
                       AND (${withdrawalCoversRowSql('fw', 'cand')} OR fw.subject = cand.source_markdown_slug)
                       AND fw.fact_hash IN (gbrain_fact_fingerprint(cand.fact), gbrain_fact_fingerprint_v1(cand.fact))
                  ) AS target_withdrawn,
                  EXISTS (
                    SELECT 1 FROM fact_purges fp, cand
                     WHERE fp.source_id = cand.source_id
                       AND fp.visibility = cand.visibility
                       AND (fp.subject = '*' OR fp.subject = cand.entity_slug OR fp.subject = cand.source_markdown_slug OR ${unbackedEntitySql('cand')})
                       AND fp.fact_hash = gbrain_fact_fingerprint(cand.fact)
                  ) AS target_purged`,
              [
                sourceId,
                chosen.slug,
                row.entity_slug,
                row.dimension,
                row.value_hash,
                row.valid_from ? new Date(row.valid_from).toISOString() : null,
                id,
                nextVisibility,
                row.fact,
                isSamePage,
              ],
            );
            if (meta?.target_withdrawn || meta?.target_purged) return 'skip_candidate';

            const applied = await withTrustKeep(sp, ['facts'], () => applyDerivedFactSupportRowUpdate(sp, sourceId, isSamePage
              ? {
                  id,
                  writeOrigin: nextOrigin,
                  updateSourceWindow: true,
                  sourceWindow: JSON.stringify(chosen.window),
                  visibility: nextVisibility,
                }
              : {
                  id,
                  writeOrigin: nextOrigin,
                  sourceMarkdownSlug: chosen.slug,
                  rowNum: Number(meta?.next_row_num ?? 0),
                  updateSourceWindow: true,
                  sourceWindow: chosen.window ? JSON.stringify(chosen.window) : null,
                  visibility: nextVisibility,
                  trustTier: lowerTrustTier(row.trust_tier, chosenPage!.trustTier) ?? row.trust_tier ?? 'unknown',
                  clearSlot: Boolean(meta?.slot_collision),
                  updateSourceSession: Boolean(
                    row.source_session
                    && (row.source_session.startsWith(`${CONVERSATION_FACTS_SOURCE_PREFIX}:`) || row.source_session.includes(slug)),
                  ),
                  sourceSession: `${CONVERSATION_FACTS_SOURCE_PREFIX}:${chosen.slug}`,
                  updateContext: true,
                  context: row.context?.includes(OWNER_FALLBACK_NOTE)
                    ? appendContextNote(`from ${chosen.slug}`, OWNER_FALLBACK_NOTE)
                    : `from ${chosen.slug}`,
                }));
            return applied ? 'applied' : 'row_gone';
          });
          break;
        } catch (err) { // capability-refusal-ok: only retries PostgreSQL 23505 idx_facts_fence_key; all other errors rethrow immediately
          if (!isSamePage && isFenceKeyUniqueViolation(err) && attempt < 4) continue;
          throw err;
        }
      }

      if (outcome === 'skip_candidate') continue;
      if (outcome === 'row_gone') break;

      if (!isSamePage && chosenPage) {
        const retiredInputIds = [`${sourceId}:${slug}`, ...(retiringPageId !== null ? [String(retiringPageId)] : [])];
        await tx.executeRaw(
          `DELETE FROM derivation_inputs
            WHERE derived_table = 'facts' AND derived_id = $1
              AND input_table = 'pages' AND input_id = ANY($2::text[])`,
          [String(id), retiredInputIds],
        );
        await recordDerivationInputs(tx, { table: 'facts', id, sourceId }, [{ table: 'pages', id: chosenPage.id }]);
        moved.push({ id, tier: storedTrustTier(row.trust_tier) });
      }
      reanchored.push(id);
      break;
    }
  }
  if (moved.length) await propagateFactLowering(tx, moved);
  return reanchored;
}
