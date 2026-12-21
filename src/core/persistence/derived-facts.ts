import type { BrainEngine, FactVisibility, NewFact } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { maintenanceTransaction } from './attribution.ts';
import { managedPersistenceEnabled } from './ownership.ts';
import { deriveTrust, recordTaintEdges } from '../trust/taint.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideFactWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { inheritRelinkedEntities } from '../facts/conversation-relink-carry.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { recordDerivationInputs } from '../facts/derivation-inputs.ts';
import { withdrawnFactHiddenSql } from '../eligibility/sql.ts';
import type { SourceWindow } from '../page-body/derivations.ts';
import {
  SUPPORT_EVIDENCE_KEY,
  isWindowRetired,
  lowerTrustTier,
  mergeSupportEntries,
  orderedSurvivingSupports,
  pruneRetiredSupportEntries,
  readSupportEvidence,
  remapMovedSupportEntries,
  supportListEqual,
  writeOriginWithSupport,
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
  return maintenanceTransaction(engine, async db => { const result = await fn(db); await recordInsertedEdges(db, sourceId, result, inputs); return result; }, trust);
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
 */
async function applyDerivedFactSupportRowUpdate(
  tx: BrainEngine,
  sourceId: string,
  patch: DerivedFactSupportPatch,
): Promise<boolean> {
  await assertAttributedSupportTransaction(tx);
  const updated = await tx.executeRaw<{ id: number | string }>(
    `UPDATE facts
        SET write_origin = $3::text::jsonb,
            source_markdown_slug = COALESCE($4, source_markdown_slug),
            row_num = COALESCE($5::int, row_num),
            source_window = CASE WHEN $6::boolean THEN $7::text::jsonb ELSE source_window END,
            visibility = COALESCE($8, visibility),
            trust_tier = COALESCE($9, trust_tier),
            dimension = CASE WHEN $10::boolean THEN NULL ELSE dimension END,
            value = CASE WHEN $10::boolean THEN NULL ELSE value END,
            value_hash = CASE WHEN $10::boolean THEN NULL ELSE value_hash END,
            dim_status = CASE WHEN $10::boolean THEN NULL ELSE dim_status END
      WHERE source_id = $1 AND id = $2
        AND expired_at IS NULL AND superseded_by IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND ${withdrawnFactHiddenSql('facts')}
      RETURNING id`,
    [
      sourceId,
      patch.id,
      patch.writeOrigin,
      patch.sourceMarkdownSlug ?? null,
      patch.rowNum ?? null,
      patch.updateSourceWindow === true,
      patch.sourceWindow ?? null,
      patch.visibility ?? null,
      patch.trustTier ?? null,
      patch.clearSlot === true,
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
  ids: readonly number[] | null,
  transform: (row: LockedSupportRow, current: FactSupportEntry[]) => FactSupportEntry[] | null,
): Promise<void> {
  const rows = await tx.executeRaw<LockedSupportRow>(
    `SELECT id, source_markdown_slug, source_window, write_origin FROM facts
      WHERE source_id = $1
        AND (($2::bigint[] IS NOT NULL AND id = ANY($2::bigint[]))
          OR ($2::bigint[] IS NULL AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'))
        AND expired_at IS NULL AND superseded_by IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND ${withdrawnFactHiddenSql('facts')}
      ORDER BY id
      FOR UPDATE`,
    [sourceId, ids !== null ? [...ids].sort((a, b) => a - b) : null],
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
  await lockAndMutateSupportOriginRows(tx, sourceId, [...grouped.keys()], (row, current) =>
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
  await lockAndMutateSupportOriginRows(tx, sourceId, null, (row, current) =>
    remapMovedSupportEntries(current, slug, moveMap, { slug: row.source_markdown_slug, window: row.source_window }));
}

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
  await lockAndMutateSupportOriginRows(tx, sourceId, null, (row, current) =>
    pruneRetiredSupportEntries(current, slug, retirement, retainedByFactId.get(Number(row.id))));
}

/**
 * Before clearing conversation facts on `(sourceId, slug)`, re-anchor any
 * active, non-withdrawn retiring fact that still has a live, non-withdrawn
 * surviving support (another live window on `slug` or another non-deleted page).
 * Updates `derivation_inputs` atomically on cross-page ownership transfer.
 */
export async function reanchorSurvivingSupports(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  retirement: SupportRetirement,
): Promise<number[]> {
  const rows = await tx.executeRaw<{
    id: number | string;
    fact: string;
    visibility: FactVisibility;
    entity_slug: string | null;
    dimension: string | null;
    value_hash: string | null;
    valid_from: Date | string | null;
    source_window: unknown;
    trust_tier: string | null;
    write_origin: unknown;
  }>(
    `SELECT id, fact, visibility, entity_slug, dimension, value_hash, valid_from, source_window, trust_tier, write_origin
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
  const livePages = new Map<string, { id: number; trustTier: string | null }>();
  let retiringPageId: number | null = null;
  if (crossPageSlugs.length) {
    const pages = await tx.executeRaw<{ id: number | string; slug: string; trust_tier: string | null; deleted_at: unknown }>(
      `SELECT id, slug, trust_tier, deleted_at FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])`,
      [sourceId, [...crossPageSlugs, slug]],
    );
    for (const p of pages) {
      if (p.slug === slug) retiringPageId = Number(p.id);
      else if (p.deleted_at === null) livePages.set(p.slug, { id: Number(p.id), trustTier: p.trust_tier });
    }
  }
  const liveCrossSet = new Set(livePages.keys());

  const reanchored: number[] = [];
  for (const row of retiringRows) {
    const id = Number(row.id);
    const ordered = orderedSurvivingSupports(row.write_origin, slug, retirement, liveCrossSet);
    if (!ordered.length) continue;

    for (let chosenIdx = 0; chosenIdx < ordered.length; chosenIdx++) {
      const chosen = ordered[chosenIdx]!;
      const remaining = ordered.filter((_, i) => i !== chosenIdx);
      const nextOrigin = writeOriginWithSupport(row.write_origin, remaining);

      if (chosen.slug === slug && chosen.window) {
        const applied = await applyDerivedFactSupportRowUpdate(tx, sourceId, {
          id,
          writeOrigin: nextOrigin,
          updateSourceWindow: true,
          sourceWindow: JSON.stringify(chosen.window),
        });
        if (applied) reanchored.push(id);
        break;
      }

      const chosenPage = livePages.get(chosen.slug);
      if (!chosenPage) continue;
      const nextVisibility: FactVisibility = row.visibility === 'private' || chosen.visibility === 'private' ? 'private' : 'world';
      const [meta] = await tx.executeRaw<{ next_row_num: number | string; slot_collision: boolean; target_withdrawn: boolean }>(
        `SELECT
            COALESCE((SELECT max(row_num) + 1 FROM facts WHERE source_id = $1 AND source_markdown_slug = $2), 0) AS next_row_num,
            ($3::text IS NOT NULL AND $4::text IS NOT NULL AND EXISTS (
              SELECT 1 FROM facts
               WHERE source_id = $1 AND source_markdown_slug = $2 AND entity_slug = $3
                 AND dimension = $4 AND value_hash IS NOT DISTINCT FROM $5
                 AND valid_from IS NOT DISTINCT FROM $6::timestamptz AND id <> $7
            )) AS slot_collision,
            EXISTS (
              SELECT 1 FROM fact_withdrawals fw
               WHERE fw.source_id = $1
                 AND fw.visibility = $8
                 AND fw.fact_hash IN (gbrain_fact_fingerprint($9), gbrain_fact_fingerprint_v1($9))
                 AND (fw.subject = '*' OR fw.subject = $2 OR ($3::text IS NOT NULL AND fw.subject = $3))
            ) AS target_withdrawn`,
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
        ],
      );
      if (meta?.target_withdrawn) continue;

      const nextTrust = lowerTrustTier(row.trust_tier, chosenPage.trustTier) ?? row.trust_tier ?? 'unknown';
      const applied = await applyDerivedFactSupportRowUpdate(tx, sourceId, {
        id,
        writeOrigin: nextOrigin,
        sourceMarkdownSlug: chosen.slug,
        rowNum: Number(meta?.next_row_num ?? 0),
        updateSourceWindow: true,
        sourceWindow: chosen.window ? JSON.stringify(chosen.window) : null,
        visibility: nextVisibility,
        trustTier: nextTrust,
        clearSlot: Boolean(meta?.slot_collision),
      });
      if (!applied) break;

      const retiredInputIds = [`${sourceId}:${slug}`, ...(retiringPageId !== null ? [String(retiringPageId)] : [])];
      await tx.executeRaw(
        `DELETE FROM derivation_inputs
          WHERE derived_table = 'facts' AND derived_id = $1
            AND input_table = 'pages' AND input_id = ANY($2::text[])`,
        [String(id), retiredInputIds],
      );
      await recordDerivationInputs(tx, { table: 'facts', id, sourceId }, [{ table: 'pages', id: chosenPage.id }]);
      reanchored.push(id);
      break;
    }
  }
  return reanchored;
}
