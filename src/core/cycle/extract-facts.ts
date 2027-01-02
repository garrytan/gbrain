/**
 * v0.32.2 — extract_facts cycle phase.
 *
 * Reconciles the facts DB index from the `## Facts` fence on each
 * entity page. Runs between the `extract` phase (which materializes
 * links + timeline) and `recompute_emotional_weight` so emotional
 * weight sees fresh take + fact state.
 *
 * Source-of-truth contract: the fence is canonical. For each page in
 * the affected slug set, this phase:
 *   1. Reads the markdown body (DB-side fetch via engine.getPage).
 *   2. Parses the `## Facts` fence with parseFactsFence.
 *   3. Maps ParsedFact → FenceExtractedFact via extractFactsFromFenceText.
 *   4. Collapses duplicate ACTIVE rows with the same (claim, source).
 *   5. Reconciles the page-scoped DB index by fence row number: matched
 *      (row_num, claim) rows are updated in place (ids stay stable), rows
 *      that left the fence are expired and detached (never deleted), and
 *      only new row numbers insert. No-op when already in sync (#1781).
 *
 * Warning-bearing parses are non-authoritative and preserve that page's
 * existing index. A page with no fence expires and detaches its fence-owned
 * rows; `cli:` conversation facts and soft-expired legacy rows are not
 * fence-owned and are left alone. Active fence-owned rows of soft-deleted
 * pages are expired at the start of each run.
 *
 * Unfenced rows (#5299): each run first fences the source's active
 * `row_num IS NULL` rows onto their live entity pages through the shared
 * core pass (`facts/unfenced-facts.ts`, also the v0.32.2 migration's Phase
 * B) and reconciles those pages in the same run. The inline writer's
 * DB-only fallback keeps producing such rows, so no manual migration retry
 * is needed.
 *
 * Empty-fence guard (Codex R2-#7; #2484; #2646; per page since #6278): rows
 * the fence step could not fence this run (a page whose file is not on this
 * host, a malformed fence, a held page lock, a claim the fence codec cannot
 * render) keep THEIR page out of the destructive reconciliation pass, while
 * every other page of the run's source reconciles. Reconciliation lists a
 * page's active `row_num IS NULL` rows and would classify them as stale, so
 * a source-wide count that merely tolerated them would expire the very rows
 * the fence step promised to keep. The guard is still source-scoped
 * (`source_id = sourceId`, the source-isolation invariant): a row counts when
 * `row_num IS NULL`, its `entity_slug` resolves to a live page in this
 * source, it is not soft-expired (`expired_at IS NULL`; `forget_fact` drains
 * rows that way) and the source has a `local_path`. `legacyRowsPending`
 * and `guardTriggered` still report the run (its rollup is a completed round,
 * since the other pages reconcile); status returns
 * `warn` naming each failed page. Rows with no backing page or checkout
 * (slugify-floor / stub-guard-blocked slugs from the inline writer) are
 * structurally unfenceable and never gate, and neither are the rows of a
 * clone gbrain owns (#6946), which stay database-only and out of
 * reconciliation.
 */

import { isEmbedSkippedByOwner } from '../embed-skip.ts';
import { withUnmanagedBeliefs } from '../belief/projection-point.ts';
import { capabilityMissing } from '../engine-capability-errors.ts';
import { isQuarantined } from '../quarantine.ts';
import { existsSync, readFileSync } from 'node:fs';

import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import type { GBrainConfig } from '../config.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { factOriginAllowedOnSlugSql, factOriginAllowedOnTargetSql } from '../access/member-facts.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';
import { askedWidenings, askToWiden, endedHolds, heldWidenings, holdOfRow, restatedPrivateRows, returnEndedHolds, rowsOpenBefore, type EndedHold } from '../trust/fence-guard.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { withWriteTrust } from '../persistence/context.ts';
import { deriveTrust, recordTaintEdges } from '../trust/taint.ts';
import { claimOriginTrust, stampClaimOrigins } from '../trust/claim-origin-rows.ts';
import { REDERIVE_READABLE_SQL } from '../eligibility/sql.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, mergeGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideFactWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { maintenanceCallerPreflight, maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { MaintenanceWriteWait } from '../persistence/maintenance-wait.ts';
import { resolveManagedFactsEmbedding } from '../persistence/facts-maintenance.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { REVISION_BACKFILL_PENDING } from '../page-state/types.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { ItemRun } from '../item-failure.ts';
import {
  supersessionChainOf,
  type SupersessionChain,
} from '../facts/supersede-resolve.ts';
import {
  factCellsDiffer,
  linkedDeadlineSignal,
  reconciledContext,
  resolveSupersession,
  withCrossPageLinks,
  type ExistingPageFact,
} from './extract-facts-helpers.ts';
import { writeReceipt } from '../extract/receipt-writer.ts';
import { fenceUnfencedFacts, isFenceHold, planUnfencedFacts } from '../facts/unfenced-facts.ts';
import { heldMoveIncomplete, moveHeldFacts } from '../facts/held-fact-move.ts';
import { pendingLegacyRows } from '../facts/pending-legacy-rows.ts';
import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { carryRestatements } from '../facts/derivation-inputs.ts';
import { waitingFactPages } from '../trust/deleted-lines.ts';
import { placeReturnedReadings } from '../facts/figure-series.ts';
import { listReusedSlugPages } from '../engine-sql/old-slug-facts.ts';
import { classifyRunStop, upsertExtractRollup } from '../extract/rollup-writer.ts';
import { factsFenceView, type ParsedFact } from '../facts-fence.ts';
import { clearFenceHold, fenceOwnerKey, fenceReadOf, listFenceHolds, publishFenceGeneration, readFenceBlocks, FACT_FENCE_KIND, type FenceRead } from '../generations/fence.ts';
import { factsFenceHeld, moveKeptRows } from '../generations/fence-evidence.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { factFenceItems, factPreimages, factRetireItem } from '../generations/adapters/fact-rows.ts';
import { incrementalFactsFence, segmentedBodyMatchesFile, segmentedFactsFence } from '../page-body/segment-facts.ts';
import {
  repeatedFenceRows,
  extractFactsFromFenceText,
  FACT_DATE_SOURCES,
  type FenceExtractedFact,
} from '../facts/extract-from-fence.ts';
import { embed, getEmbeddingDimensions, getEmbeddingModel, isAvailable } from '../ai/gateway.ts';
import { embeddingSendBlocked } from '../embedding-disabled.ts';
import { isAborted } from '../abort-check.ts';
import { parseMarkdown } from '../markdown.ts';
import { keepStoredFlushStart, trimBody } from '../trim-body.ts';
import { isWriteThroughDisabled, resolvePageWriteTarget } from '../write-through.ts';
import { readOnlyCheckout } from '../persistence/mirror-read-only.ts';
import { acquirePageLock } from '../page-lock.ts';
import {
  lockReconcileRevision,
  selectFactsReconcileDrain,
  settleFactsReconcile,
  FACTS_DRAIN_BUDGET_MS,
  type FactsReconcileDrainOpts,
  type FactsReconcileOutcome,
} from '../facts/reconcile-watermark.ts';



/**
 * Bring every fence row's `superseded_by` in line with its resolved
 * `superseded by #N` reference, inside the reconcile transaction. Warns only
 * for rows inserted by this run or whose link changes, so a permanently
 * unresolvable reference does not repeat its warning every cycle. Returns the
 * row numbers whose link changed.
 */
async function syncSupersession(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  desired: FenceExtractedFact[],
  chain: SupersessionChain,
  inserted: ReadonlySet<number>,
): Promise<{ warnings: string[]; changed: number[] }> {
  const current = await tx.executeRaw<{ id: number | string; row_num: number | string; expired_at: Date | string | null; superseded_by: number | string | null }>(
    `SELECT id, row_num, expired_at, superseded_by FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL`,
    [sourceId, slug],
  );
  const rows = new Map(current.map(r => [Number(r.row_num), r]));
  const byRow = new Map([...rows].map(([row, r]) => [row, { id: Number(r.id), struck: r.expired_at != null }]));
  const storedOf = (rowNum: number) => { const link = rows.get(rowNum)?.superseded_by; return link == null ? null : Number(link); };
  const links = withCrossPageLinks(chain, desired, storedOf);
  const warnings: string[] = [];
  const changed: number[] = [];
  for (const f of desired) {
    const row = rows.get(f.row_num);
    if (!row) continue;
    // A plan that read the row active while a forget expired it since (a reconcile with only inserts runs without the
    // page lock) does not judge the row's link: an active fence row is reactivated above, under the lock, before this.
    if (f.expired_at == null && row.expired_at != null) continue;
    const stored = storedOf(f.row_num);
    const { superseded_by, warning } = resolveSupersession(f, byRow, links, slug, stored);
    const differs = superseded_by !== stored;
    if (warning && (differs || inserted.has(f.row_num))) warnings.push(warning);
    if (!differs) continue;
    changed.push(f.row_num);
    await tx.setFactSupersededBy(sourceId, row.id, superseded_by);
  }
  return { warnings, changed };
}

/** The pages-table body a reconcile read: its strings, or a segmented page whose body stays in its segments. */
type CachedBody = { id: number; body_storage?: Page['body_storage']; compiled_truth: string | null; timeline: string | null };

/** The body a reconcile planned from is still the stored one: the same strings, or the same segmented body (content hash and size). */
function sameBody(current: Page, planned: Page): boolean {
  if (isSegmentedPage(current) || isSegmentedPage(planned)) {
    return isSegmentedPage(current) && isSegmentedPage(planned) && current.content_hash === planned.content_hash && current.body_bytes === planned.body_bytes;
  }
  return current.compiled_truth === planned.compiled_truth && current.timeline === planned.timeline;
}

/**
 * Destructive reconciliation may only trust the pages-table body when it
 * still matches the canonical Markdown file. The fact writer deliberately
 * commits Markdown first and then stamps the facts index, while page sync is
 * asynchronous. In that gap a sweep can observe the old pages.compiled_truth
 * plus the new fact row and otherwise delete the new row as "stale".
 *
 * `unavailable` preserves the existing DB-only/thin-client behaviour. A local
 * canonical file that exists but cannot be read is fail-closed: destructive
 * cleanup waits for a healthy sync/read instead of guessing that the cache is
 * authoritative.
 */
async function canonicalCacheState(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
  cached: CachedBody,
): Promise<'fresh' | 'stale' | 'unavailable'> {
  // sync.write_through=off: the fence writers already treat the file as
  // non-canonical (fence-write.ts legacy fallback), so a stale mirror file must
  // not block reconcile here either.
  if (await isWriteThroughDisabled(engine)) return 'unavailable';
  const target = await resolvePageWriteTarget(engine, slug, sourceId);
  if (!target.ok || !existsSync(target.filePath)) return 'unavailable';
  try {
    if (isSegmentedPage(cached)) return await segmentedBodyMatchesFile(engine, cached, target.filePath);
    const body = { compiled_truth: trimBody(cached.compiled_truth ?? ''), timeline: trimBody(cached.timeline ?? '') };
    const canonical = keepStoredFlushStart(parseMarkdown(readFileSync(target.filePath, 'utf-8'), target.filePath), body);
    return canonical.compiled_truth === body.compiled_truth
      && canonical.timeline === body.timeline
      ? 'fresh'
      : 'stale';
  } catch {
    return 'stale';
  }
}

async function refuseDestructiveReconcileOnStaleCache(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
  cached: CachedBody,
  warnings: string[],
): Promise<boolean> {
  const state = await canonicalCacheState(engine, slug, sourceId, cached);
  if (state !== 'stale') return false;
  warnings.push(
    `${slug}: FACTS_PAGE_CACHE_STALE: canonical Markdown differs from the pages cache; ` +
    'refusing destructive fact reconciliation until gbrain sync refreshes the page index.',
  );
  return true;
}

/**
 * #5575 I2/B3: new fence rows restate the page (no model), so they take its
 * tier capped at operator_curated (the caller's write scope) and pass the
 * write gate at it (an owner page never runs it). Held rows go to
 * write_gate_holds, rejected rows are skipped; inserted rows get input edges
 * and flag receipts. A row that restates a more trusted private fact is saved
 * private and the owner is asked, as on a page write (trust/fence-guard.ts),
 * unless its fact was open before it ended.
 */
type ReconcileRow = Parameters<BrainEngine['insertFacts']>[0][number] & Pick<FenceExtractedFact, 'claim_origin'>;
async function insertReconciledFacts<F extends ReconcileRow>(
  tx: BrainEngine, sourceId: string, slug: string, inserts: F[], derivation: Awaited<ReturnType<typeof deriveTrust>>, tally: GateTally,
): Promise<{ inserted: { inserted: number; ids: number[] }; allowed: F[] }> {
  const cfg = inserts.length ? await derivedGateConfig(tx) : null;
  const decisions = inserts.map(f => decideFactWrite(f, { sourceId, slug, payload: { ...(f as ReconcileRow), embedding: null }, input: derivedGateInput(claimOriginTrust(derivation.trust, f.claim_origin)), cfg: cfg! }));
  for (const d of decisions) if (d.action !== 'insert') await applyGateDecision(tx, d, { table: 'facts', sourceId }, async () => null, tally);
  const allowed = inserts.filter((_, i) => decisions[i].action === 'insert');
  const flags = decisions.filter(d => d.action === 'insert');
  const restated = await restatedPrivateRows(tx, sourceId, slug, allowed);
  for (const row of await rowsOpenBefore(tx, sourceId, slug, allowed.filter(f => restated.has(f.row_num)))) restated.delete(row);
  const inserted = allowed.length === 0 ? { inserted: 0, ids: [] as number[] }
    : await tx.insertFacts(allowed.map(f => ({ ...f, ...(restated.has(f.row_num) ? { visibility: restated.get(f.row_num)!.from as ReconcileRow['visibility'] } : {}), superseded_by_row: undefined })), { source_id: sourceId }); // gbrain-allow-direct-insert: extract_facts cycle phase reconciles fence → DB
  await stampClaimOrigins(tx, inserted.ids, allowed, () => derivation.trust);
  await askToWiden(tx, sourceId, slug, restated);
  await placeReturnedReadings(tx, sourceId, slug, inserted.ids);
  for (const [i, id] of inserted.ids.entries()) {
    await recordTaintEdges(tx, { table: 'facts', id, sourceId }, derivation.inputs);
    if (inserted.ids.length === allowed.length && await recordFlaggedRow(tx, flags[i], { table: 'facts', id, sourceId }) !== null) tally.flagged++;
  }
  return { inserted, allowed };
}

/**
 * Run one page's destructive reconcile under its page lock (5s, matching the
 * fence writers in fence-write.ts / forget.ts). A lock still held past the
 * deadline degrades to a FACTS_PAGE_LOCK_TIMEOUT warning for THAT page and a
 * null result, so one wedged page cannot abort the remaining slugs of the
 * phase run. Errors thrown by `fn` itself still propagate.
 */
async function underPageLock<T>(
  slug: string,
  fn: () => Promise<T>,
  opts: ExtractFactsOpts,
  warnings: string[],
): Promise<T | null> {
  const handle = await acquirePageLock(slug, { timeoutMs: 5_000, lockRoot: opts.pageLockRoot });
  if (!handle) {
    warnings.push(
      `${slug}: FACTS_PAGE_LOCK_TIMEOUT: page lock held by another writer; ` +
      'skipping destructive fact reconciliation for this page until the next run.',
    );
    return null;
  }
  try {
    return await fn();
  } finally {
    await handle.release();
  }
}

/**
 * Fence-owned DB rows for one page coordinate. Excludes `cli:`-origin
 * conversation facts (#1928) — they are not fence-owned, so they must
 * neither count as "stale" (which would force a wipe every cycle) nor
 * be compared against the fence's row set. Mirrors the
 * excludeSourcePrefixes filter deleteFactsForPage applies on the wipe.
 *
 * Also excludes soft-expired legacy rows (#2646: `row_num IS NULL AND
 * expired_at IS NOT NULL`) — rows that `forget_fact` expired via its
 * legacy DB-only path. They are not fence-owned (fence rows always
 * carry a row_num), so they must neither count as "stale" (forcing a
 * wipe every cycle) nor mask a fence row from insertion. Mirrors the
 * preserveExpiredLegacy filter deleteFactsForPage applies on the wipe.
 *
 * An ordinary expired legacy row does not suppress a fresh canonical fence
 * row. Explicit forget is different: its durable withdrawal record is
 * enforced by the facts trigger and import overlay, even after index rebuild.
 */
async function listExistingFactsForPage(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
): Promise<ExistingPageFact[]> {
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  return withoutCallerAccess(() => withEngineScope(engine, () => engine.executeRaw<ExistingPageFact>(
    `SELECT id, fact, source, row_num, superseded_by, expired_at, kind, visibility, notability, context,
            valid_from, valid_until, confidence, claim_metric, claim_value, claim_unit, claim_period,
            trust_tier, embedding IS NOT NULL AS has_embedding,
            (NOT ${REDERIVE_READABLE_SQL} OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = facts.id::text AND nr.reason <> 'input_lowered')) AS needs_rederive
       FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = $2
        AND COALESCE(source, '') NOT LIKE 'cli:%'
        AND NOT (row_num IS NULL AND expired_at IS NOT NULL)
        AND NOT (row_num IS NULL AND NOT (${projectionEligibleSql('facts', 'facts', undefined)} AND CASE WHEN EXISTS (SELECT 1 FROM pages target_p WHERE target_p.source_id = facts.source_id AND target_p.slug = facts.source_markdown_slug) THEN EXISTS (SELECT 1 FROM pages target_p WHERE target_p.source_id = facts.source_id AND target_p.slug = facts.source_markdown_slug AND target_p.deleted_at IS NULL AND ${factOriginAllowedOnTargetSql('facts', 'target_p')}) ELSE ${factOriginAllowedOnSlugSql('facts', 'facts.source_markdown_slug')} END))
      ORDER BY row_num ASC, id ASC`,
    [sourceId, slug],
  )));
}

/**
 * #12022: drop fence rows whose claim matches a `fact_purges` tombstone for
 * this source/page before reconcile matching or insertion so stale or held
 * fence rows never resurrect a purged claim or abort unrelated rows.
 */
async function filterPurgedExtractedFacts(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  rows: readonly FenceExtractedFact[],
): Promise<FenceExtractedFact[]> {
  if (!rows.length) return [];
  const flags = await db.readSourcePurgeFlags(sourceId);
  if (!flags.facts) return [...rows];
  const drop = new Set<number>();
  if (db.capabilities?.has('raw_sql') === false) {
    for (const r of rows) {
      const vis = r.visibility ?? 'private';
      if (await db.isFactPurged(sourceId, vis, r.fact, slug) || (r.entity_slug && r.entity_slug !== slug && await db.isFactPurged(sourceId, vis, r.fact, r.entity_slug))) {
        drop.add(r.row_num);
      }
    }
  } else {
    const payload = rows.map(r => ({
      row_num: r.row_num,
      claim: r.fact,
      visibility: r.visibility ?? 'private',
      entity_slug: r.entity_slug ?? null,
    }));
    const purged = await db.executeRaw<{ row_num: number }>(
      `WITH incoming AS MATERIALIZED (
        SELECT i.row_num, i.visibility, i.entity_slug, gbrain_fact_fingerprint(i.claim) AS fp
          FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer, claim text, visibility text, entity_slug text)
      )
      SELECT DISTINCT incoming.row_num
        FROM incoming
        JOIN fact_purges p
          ON p.source_id = $1
         AND p.visibility = incoming.visibility
         AND p.fact_hash = incoming.fp
         AND (p.subject IN ('*', $3::text) OR (incoming.entity_slug IS NOT NULL AND p.subject = incoming.entity_slug) OR ${unbackedEntitySql('incoming', '$1')})`,
      [sourceId, JSON.stringify(payload), slug],
    );
    for (const p of purged) drop.add(Number(p.row_num));
  }
  return drop.size ? rows.filter(r => !drop.has(r.row_num)) : [...rows];
}

/**
 * #12022: skip unmatched insert candidates that match a purge-hidden `needs_rederive`
 * fact row on this page (across any visibility, blocking both private->world widening
 * and world->private narrowing) while allowing legitimate post-purge re-derivation of
 * detached multi-input facts onto a page updated after `nr.marked_at` when no
 * `fact_purges` tombstone covers the hidden row. Fails closed without raw_sql or
 * SELECT privilege on `needs_rederive`.
 */
async function filterRederiveHiddenInserts(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  rows: readonly FenceExtractedFact[],
): Promise<FenceExtractedFact[]> {
  if (!rows.length) return [];
  if (db.capabilities?.has('raw_sql') === false) throw capabilityMissing('raw_sql', 'extract_facts');
  const payload = rows.map(r => ({
    row_num: r.row_num,
    claim: r.fact,
    visibility: r.visibility ?? 'private',
    entity_slug: r.entity_slug ?? null,
  }));
  const hidden = await db.executeRaw<{ row_num: number }>(
    `WITH incoming AS MATERIALIZED (
      SELECT i.row_num, i.visibility, i.entity_slug, gbrain_fact_fingerprint(i.claim) AS fp
        FROM jsonb_to_recordset($3::text::jsonb) AS i(row_num integer, claim text, visibility text, entity_slug text)
    )
    SELECT DISTINCT incoming.row_num
      FROM incoming
      JOIN facts f
        ON f.source_id = $1
       AND f.source_markdown_slug = $2
       AND gbrain_fact_fingerprint(f.fact) = incoming.fp
      LEFT JOIN pages p
        ON p.source_id = $1
       AND p.slug = $2
     WHERE (NOT ${REDERIVE_READABLE_SQL} OR EXISTS (
        SELECT 1 FROM needs_rederive nr
         WHERE nr.derived_table = 'facts'
           AND nr.derived_id = f.id::text
           AND nr.reason <> 'input_lowered'
           AND (
             nr.reason NOT LIKE '%:scrubbed'
             OR f.row_num IS NOT NULL
             OR f.expired_at IS NULL
             OR p.updated_at IS NULL
             OR p.updated_at <= nr.marked_at
             OR EXISTS (
               SELECT 1 FROM fact_purges fp
                WHERE fp.source_id = f.source_id
                  AND fp.visibility = f.visibility
                  AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
                  AND (fp.subject IN ('*', $2::text) OR (incoming.entity_slug IS NOT NULL AND fp.subject = incoming.entity_slug))
             )
           )
      ))
       AND NOT EXISTS (
        SELECT 1 FROM facts live
         WHERE live.source_id = $1
           AND live.source_markdown_slug = $2
           AND live.visibility = incoming.visibility
           AND live.expired_at IS NULL
           AND gbrain_fact_fingerprint(live.fact) = incoming.fp
           AND ${REDERIVE_READABLE_SQL}
           AND NOT EXISTS (
             SELECT 1 FROM needs_rederive nr2
              WHERE nr2.derived_table = 'facts'
                AND nr2.derived_id = live.id::text
                AND nr2.reason <> 'input_lowered'
           )
      )`,
    [sourceId, slug, JSON.stringify(payload)],
  );
  if (!hidden.length) return [...rows];
  const drop = new Set(hidden.map(h => Number(h.row_num)));
  return rows.filter(r => !drop.has(r.row_num));
}

/** The page a reconcile plans from: its body as strings, or a segmented page whose fences are read from its segments. */
type PageFenceInput = { id?: number; slug?: string; source_id?: string; body_storage?: Page['body_storage']; compiled_truth: string | null; timeline: string | null;
  effective_date?: Date | string | null; effective_date_source?: string | null };

interface FenceReconcilePlan {
  /** Rows the parsed fence carries (duplicates included), for the pages-with-facts count. */
  fenceRows: number;
  /** GBRA-161 PR 2: what the reconcile read of the fence; only a fence read whole retires rows (fence.ts). */
  read: FenceRead;
  extracted: FenceExtractedFact[];
  matched: Map<number, ExistingPageFact>;
  stale: ExistingPageFact[];
  updates: FenceExtractedFact[];
  toInsert: FenceExtractedFact[];
  /** Rows whose held fact ended as a repeat and comes back as it was saved (fence-guard.ts endedHolds). */
  returning: FenceExtractedFact[];
  /** Open facts that were saved in place of such a held fact; they end when it comes back. */
  replaced: ExistingPageFact[];
  /** #8819: stored rows with a row number no fence of the page ever held: never retired, moved when a new fence row claims their number. */
  kept: number[];
  chain: SupersessionChain;
  /** Stored rows that end as a copy of another row of the fence, by fact id, with the number of that row. */
  copies: Array<{ id: number; of: number }>;
  /** Nothing to write: every row matches and every supersession pointer is in place. */
  inSync: boolean;
}

/**
 * One page's reconcile plan against its stored rows. Null when the fence is
 * not authoritative (warnings are appended): a warning-bearing parse or a
 * fence in each section of the page (#6686: a split fence) preserves the page's existing index.
 * `managed` (#8819): on a managed brain every page write projects its fence with the page it replaced as evidence, so a
 * row no fence of the page ever held is not drift to wipe but a fact nobody withdrew; an unmanaged brain's reconcile
 * keeps treating rows its fence lacks as drift.
 */
async function planFenceReconcile(db: BrainEngine, page: PageFenceInput, slug: string, sourceId: string, warnings: string[], managed: boolean,
  ended?: readonly EndedHold[]): Promise<FenceReconcilePlan | null> {
  // A segmented page's view and fence text come from its fences rows: only runs changed since their row was written are read.
  const segmented = isSegmentedPage(page) ? await incrementalFactsFence(db, page) : null;
  const view = segmented?.view ?? factsFenceView({ ...page, slug });
  if (view.repeated.body || view.repeated.timeline) {
    const section = view.repeated.body ? 'body' : 'timeline';
    warnings.push(`${slug}: FACTS_FENCE_REPEATED_MARKER: multiple facts fence markers in one section; keeping existing facts (${section})`);
    return null;
  }
  // #6686: a lone fence below the timeline sentinel that parses cleanly is the page's fence, read where the writers
  // edit it; one that does not parse keeps the #3625 guard below.
  const below = !view.sections.body && view.sections.timeline ? view.timeline : null;
  const lone = below !== null && below.warnings.length === 0;
  const parsed = lone ? below : view.body;
  if (parsed.warnings.length > 0) {
    // The parser deliberately skips malformed rows and returns any rows it
    // could still recover. That partial result is not authoritative: using
    // it for reconciliation would interpret skipped rows as deletions.
    warnings.push(...parsed.warnings.map(w => `${slug}: ${w}`));
    return null;
  }
  // #3625: a fence below the timeline sentinel lands in page.timeline, where
  // parseFactsFence cannot see it; reading compiled_truth alone would treat
  // its rows as deleted. timelineHasGenuineFactsFenceMarker explains the scan.
  // #11003: a marker pair alone is not a fence (a quoted or prose mention of both markers holds no table): the timeline
  // counts when it parses to rows or to a malformed table, or when the marker scan finds a genuine begin line.
  const timelineFence = view.sections.timeline && (view.timeline.facts.length > 0 || view.timeline.warnings.some(w => !w.startsWith('FACTS_FENCE_UNBALANCED:')));
  if (!lone && (timelineFence || view.timelineMarker)) {
    // #6686: a fence in each section (a writer added one above the sentinel) is merged by an explicit repair.
    if (view.sections.body) {
      warnings.push(`${slug}: FACTS_FENCE_BELOW_SENTINEL: the page holds a ## Facts fence above the <!-- timeline --> sentinel and another below it `
        + `(a split fence), so extract_facts leaves its indexed facts as they are. Preview merging them into one with gbrain repair split-facts --source ${sourceId}, `
        + 'then apply the hash it prints.');
      return null;
    }
    warnings.push(
      `${slug}: FACTS_FENCE_BELOW_SENTINEL: a ## Facts fence was found below ` +
      `the <!-- timeline --> sentinel, where extract_facts cannot see it. ` +
      `Move the fence above the sentinel and re-save — leaving it in place ` +
      `preserves the existing indexed facts but they will not update.`,
    );
    return null;
  }
  // v0.35.4 (D-ENG-1): page.effective_date is the fallback valid_from, so
  // trajectory queries see claim dates rather than import dates. #7247: only a date the
  // page states; a creation or fallback date is when the page was made or imported.
  const pageEffectiveDate = page.effective_date && FACT_DATE_SOURCES.has(page.effective_date_source ?? '') ? new Date(page.effective_date) : null;
  // #1781: duplicate ACTIVE rows (same claim and source) index once.
  const existing = await listExistingFactsForPage(db, slug, sourceId);
  const holds = ended ?? await endedHolds(db, sourceId, slug);
  const duplicates = await repeatsWithoutOwnFact(db, sourceId, slug, parsed.facts, existing, holds);
  const extracted = await filterPurgedExtractedFacts(
    db,
    sourceId,
    slug,
    extractFactsFromFenceText(parsed.facts, slug, sourceId, { pageEffectiveDate })
      .filter(f => !duplicates.has(f.row_num)),
  );
  // Reconcile by row number, the fence's own unique identity. A DB row whose
  // (row_num, claim) is still in the fence keeps its id and has its other
  // cells updated in place; a row whose number disappeared or whose claim
  // was rewritten is expired and detached (row_num NULL), never deleted.
  const desiredByRow = new Map(extracted.map(f => [f.row_num, f]));
  const matched = new Map<number, ExistingPageFact>();
  const stale: ExistingPageFact[] = [];
  for (const fact of existing) {
    const desired = fact.row_num == null ? undefined : desiredByRow.get(Number(fact.row_num));
    if (desired && desired.fact === fact.fact) matched.set(desired.row_num, fact);
    else stale.push(fact);
  }
  const replaced: ExistingPageFact[] = [];
  for (const f of holds.length ? extracted : []) {
    const fact = matched.get(f.row_num);
    if (!fact || fact.needs_rederive === true || holdOfRow(holds, f)?.opened !== Number(fact.id)) continue;
    matched.delete(f.row_num);
    replaced.push(fact);
  }
  // GST-2511: a contested row whose widening the owner has not accepted keeps its visibility; the fence's world cell is
  // the lower-tier writer's request, which only the owner's accept applies (trust/fence-guard.ts). A private row that came
  // from a page no longer there to be checked stays private too.
  const widening = extracted.flatMap(f => {
    const fact = matched.get(f.row_num);
    return fact && fact.visibility !== 'world' && (f.visibility ?? 'private') === 'world' ? [Number(fact.id)] : [];
  });
  const heldWidening = await heldWidenings(db, sourceId, widening);
  const updates = extracted.map((f): FenceExtractedFact => {
    const fact = matched.get(f.row_num);
    return fact && heldWidening.has(Number(fact.id)) ? { ...f, visibility: fact.visibility as FenceExtractedFact['visibility'] } : f;
  }).filter(f => {
    const fact = matched.get(f.row_num);
    // #12022: never un-expire or resurrect a fact row hidden by a purge (needs_rederive, excluding input_lowered).
    if (fact?.needs_rederive === true) return false;
    return fact !== undefined && factCellsDiffer(fact, f);
  });
  const unmatched = await filterRederiveHiddenInserts(
    db,
    sourceId,
    slug,
    extracted.filter(f => !matched.has(f.row_num)),
  );
  const returning = unmatched.filter(f => holdOfRow(holds, f));
  const toInsert = unmatched.filter(f => !returning.includes(f));
  // #8819: on a managed brain, a stale row whose number and claim no fence of the page ever held was never in the fence,
  // so no edit of it withdrew the row: it stays active, and a new fence row claiming its number takes that position. A
  // row whose claim the fence states, at any number or visibility, still retires, so no wider copy of it stays active.
  const claims = new Set(extracted.map(f => f.fact));
  const positioned = managed ? stale.filter(fact => fact.row_num != null && !claims.has(fact.fact) && fact.needs_rederive !== true && fact.expired_at == null)
    .map(fact => ({ id: Number(fact.id), row_num: Number(fact.row_num), fact: fact.fact, visibility: fact.visibility })) : [];
  const { held } = await factsFenceHeld(db, { sourceId, slug, rows: positioned });
  const kept = positioned.filter(row => !held.has(row.id)).map(row => row.id);
  const retired = stale.filter(fact => !kept.includes(Number(fact.id)));
  const chain = supersessionChainOf(extracted, slug);
  let inSync = false;
  if (retired.length === 0 && updates.length === 0 && toInsert.length === 0 && returning.length === 0 && replaced.length === 0) {
    const byRow = new Map([...matched].map(([row, fact]) => [row, { id: Number(fact.id), struck: fact.expired_at != null }]));
    const storedOf = (row: number) => { const raw = matched.get(row)?.superseded_by; return raw == null ? null : Number(raw); };
    const links = withCrossPageLinks(chain, extracted, storedOf);
    inSync = extracted.every(f => resolveSupersession(f, byRow, links, slug, storedOf(f.row_num)).superseded_by === storedOf(f.row_num));
  }
  const read: FenceRead = segmented ? fenceReadOf(segmented.blocks) : readFenceBlocks(page, 'facts');
  const copies = retired.flatMap(f => f.row_num == null || !duplicates.has(Number(f.row_num)) ? [] : [{ id: Number(f.id), of: duplicates.get(Number(f.row_num))! }]);
  return { fenceRows: parsed.facts.length, copies, read, extracted, matched, stale: retired, updates, toInsert, returning, replaced, kept, chain, inSync };
}

/**
 * The rows of a facts table that repeat another (`repeatedFenceRows`) and have no fact of their own to keep. Two kinds of row stay:
 * one the owner confirmed for everyone, and one whose fact stands below a row that says `world` while its fact is held narrower,
 * because what somebody told for everyone is no repeat of what nobody else can read, or of what was taken back. So does such a row whose open fact an older version ended.
 */
async function repeatsWithoutOwnFact(db: BrainEngine, sourceId: string, slug: string, rows: ParsedFact[], existing: readonly ExistingPageFact[], holds: readonly EndedHold[]): Promise<Map<number, number>> {
  const repeats = repeatedFenceRows(rows);
  if (!repeats.size) return repeats;
  const involved = new Map(rows.filter(r => repeats.has(r.rowNum) || [...repeats.values()].includes(r.rowNum)).map(r => [r.rowNum, r]));
  const live = new Map(existing.filter(f => f.expired_at == null && involved.get(Number(f.row_num))?.claim === f.fact).map(f => [Number(f.row_num), f]));
  const ended = new Set([...involved.values()].filter(r => holdOfRow(holds, { row_num: r.rowNum, fact: r.claim, visibility: r.visibility })).map(r => r.rowNum));
  const narrower = existing.flatMap((f): Array<[number, ExistingPageFact]> => {
    const row = involved.get(Number(f.row_num));
    return row?.claim === f.fact && row.visibility === 'world' && f.visibility !== 'world' ? [[row.rowNum, f]] : [];
  });
  const held = await askedWidenings(db, sourceId, narrower.map(([, f]) => Number(f.id)));
  const waiting = new Set([...ended, ...narrower.filter(([, f]) => held.has(Number(f.id))).map(([row]) => row)]);
  const among = waiting.size ? repeatedFenceRows(rows.filter(r => !waiting.has(r.rowNum))) : repeats;
  const gone = [...repeats.keys()].filter(row => !among.has(row) && !live.has(row) && !ended.has(row) && involved.get(row)!.visibility === 'world');
  const standing = new Set([...live.keys(), ...ended, ...await rowsOpenBefore(db, sourceId, slug, gone.map(row => ({ row_num: row, fact: involved.get(row)!.claim })))]);
  const confirmed = (f?: ExistingPageFact) => f?.visibility === 'world' && f.trust_tier === 'user_confirmed';
  return new Map([...repeats].filter(([row, of]) => (!confirmed(live.get(row)) || confirmed(live.get(of))) && (among.has(row) || !standing.has(row))).map(([row, of]) => [row, among.get(row) ?? of]));
}

/**
 * The destructive half of a plan. A vector-bearing row is never replaced by
 * a row that could not be embedded: until embedding succeeds, rows keep
 * their positions (stale rows whose claim is still active in the fence stay,
 * others are expired in place, new rows wait). In-place updates still apply.
 */
/** `embeddingDeferred`: the caller skipped embedding on purpose (the stale-fact drain adds vectors), so a vectorless insert still replaces. */
function reconcileWrites(plan: FenceReconcilePlan, embeddingDeferred = false) {
  const deferInserts = !embeddingDeferred && plan.toInsert.some(f => !f.embedding) && plan.stale.some(f => f.has_embedding);
  const activeClaims = new Set(plan.extracted.filter(f => f.expired_at == null).map(f => `${f.fact}\u0000${f.source}`));
  return {
    deferInserts,
    detach: [...(deferInserts ? [] : plan.stale), ...plan.replaced],
    expireInPlace: deferInserts ? plan.stale.filter(f => f.expired_at == null && !activeClaims.has(`${f.fact}\u0000${f.source}`)) : [],
    inserts: deferInserts ? [] : plan.toInsert,
  };
}

/**
 * #10067: an in-sync plan writes nothing and never reaches the generation primitive, so a fence that parses again
 * answers a held `fence_absent` (or `no_proof`) generation here, as publishFenceGeneration does for a fence with writes.
 */
async function answerFenceHold(db: BrainEngine, sourceId: string, slug: string, plan: FenceReconcilePlan): Promise<void> {
  if (plan.read.state === 'parsed') await clearFenceHold(db, { kind: FACT_FENCE_KIND, sourceId, ownerKey: fenceOwnerKey(slug) });
}

/** #13291: two notes that state one fact can each have put a row in the fence. One row is indexed, and it stays while either note does. */
async function carryFenceCopies(tx: BrainEngine, sourceId: string, slug: string, copies: FenceReconcilePlan['copies'], detached: readonly ExistingPageFact[]): Promise<void> {
  const ended = new Set(detached.map(f => Number(f.id)));
  const going = copies.filter(copy => ended.has(copy.id));
  if (!going.length) return;
  const rows = await tx.executeRaw<{ id: number | string; row_num: number | string }>('SELECT id, row_num FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num=ANY($3::int[])', [sourceId, slug, going.map(copy => copy.of)]);
  const byRow = new Map(rows.map(row => [Number(row.row_num), Number(row.id)]));
  await carryRestatements(tx, sourceId, going.flatMap(copy => byRow.has(copy.of) ? [{ from: copy.id, to: byRow.get(copy.of)! }] : []));
}

/** One page's reconcile writes, inside a transaction that holds the page key. */
async function writeFenceReconcile(tx: BrainEngine, sourceId: string, slug: string, plan: FenceReconcilePlan,
  writes: ReturnType<typeof reconcileWrites>, signal?: AbortSignal): Promise<{ inserted: number; updated: number; deleted: number; held?: true; warnings: string[]; write_gate?: GateTally }> {
  // GBRA-161 PR 2: the fact generation decides before any row changes. A fence that is absent or not read whole holds
  // (`fence_absent`) and the page's rows stay exactly as they are; a published one records each retired row's before-state.
  const retiring = [...writes.detach, ...writes.expireInPlace].map(f => Number(f.id));
  const generation = await publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId, slug, read: plan.read, items: factFenceItems(plan.extracted),
    retire: (await factPreimages(tx, sourceId, retiring)).map(factRetireItem), writer: 'extract_facts' });
  if (generation.state === 'held') {
    return { inserted: 0, updated: 0, deleted: 0, held: true, warnings: [`${slug}: FACTS_FENCE_HELD: ${generation.reason}: the page's facts fence is ${plan.read.state}, so its `
      + `${retiring.length} fact row(s) were kept, not retired; gbrain doctor --only generation_held names the user's choice (restore the fence or write an empty one)`] };
  }
  const tally = emptyGateTally();
  // #5575 I2: the fence rows restate the page (no model), so every write here is at the page's tier, capped at operator_curated.
  const derivation = await deriveTrust(tx, [{ table: 'pages', sourceId, slug }], { channel: 'derive:facts_fence', projection: true });
  return withWriteTrust(tx, derivation.trust, async () => {
  // #12022: re-check updates and inserts under the page lock BEFORE detaching stale rows so a concurrent purge
  // cannot be undone and a renumbered live non-hidden duplicate copy is preserved.
  const blockedUpdateIds = new Set<number>();
  let heldPrivate = new Set<number>();
  if (plan.updates.length && tx.capabilities?.has('raw_sql') === false) {
    throw capabilityMissing('raw_sql', 'extract_facts');
  } else if (plan.updates.length) {
    const updateChecks = plan.updates.map(f => ({
      id: Number(plan.matched.get(f.row_num)!.id),
      visibility: f.visibility ?? 'private',
      entity_slug: f.entity_slug ?? null,
    }));
    const blocked = await tx.executeRaw<{ id: number }>(
      `WITH u AS MATERIALIZED (
        SELECT id, visibility, entity_slug
          FROM jsonb_to_recordset($2::text::jsonb) AS x(id bigint, visibility text, entity_slug text)
      )
      SELECT DISTINCT f.id
         FROM u
         JOIN facts f
           ON f.source_id = $1
          AND f.id = u.id
        WHERE (NOT ${REDERIVE_READABLE_SQL} OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text AND nr.reason <> 'input_lowered'))
           OR EXISTS (
             SELECT 1 FROM fact_purges p
              WHERE p.source_id = f.source_id
                AND p.visibility IN (f.visibility, u.visibility)
                AND p.fact_hash = gbrain_fact_fingerprint(f.fact)
                AND (
                  p.subject IN ('*', $3::text)
                  OR (f.entity_slug IS NOT NULL AND p.subject = f.entity_slug)
                  OR (u.entity_slug IS NOT NULL AND p.subject = u.entity_slug)
                )
           )`,
      [sourceId, JSON.stringify(updateChecks), slug],
    );
    for (const row of blocked) blockedUpdateIds.add(Number(row.id));
    // A delete of a page a fact came from may have made it private since the plan: lock the rows, then ask again.
    const world = updateChecks.filter(u => u.visibility === 'world').map(u => u.id);
    if (world.length) await tx.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) ORDER BY id FOR UPDATE', [sourceId, world]);
    heldPrivate = await heldWidenings(tx, sourceId, world);
  }
  const safeInserts = writes.inserts.length
    ? await filterRederiveHiddenInserts(tx, sourceId, slug, await filterPurgedExtractedFacts(tx, sourceId, slug, writes.inserts))
    : [];
  for (const fact of writes.expireInPlace) {
    await tx.expireFactInPlace(sourceId, fact.id);
  }
  for (const fact of writes.detach) {
    await tx.expireAndDetachFact(sourceId, fact.id);
  }
  const returned = await returnEndedHolds(tx, sourceId, slug, plan.returning);
  const appliedUpdates: FenceExtractedFact[] = [];
  for (const f of plan.updates) {
    const matched = plan.matched.get(f.row_num)!;
    if (blockedUpdateIds.has(Number(matched.id))) continue;
    await tx.updateFenceFactCells(sourceId, matched.id, {
      kind: f.kind ?? 'fact', visibility: heldPrivate.has(Number(matched.id)) ? 'private' : f.visibility ?? 'private', notability: f.notability ?? 'medium',
      context: reconciledContext(matched, f), validFrom: f.valid_from?.toISOString() ?? null,
      setValidUntil: f.expired_at == null, validUntil: f.valid_until?.toISOString() ?? null,
      expiredAt: f.expired_at?.toISOString() ?? null, source: f.source, confidence: f.confidence ?? 1.0,
      claimMetric: f.claim_metric ?? null, claimValue: f.claim_value ?? null,
      claimUnit: f.claim_unit ?? null, claimPeriod: f.claim_period ?? null,
    });
    appliedUpdates.push(f);
  }
  await moveKeptRows(tx, sourceId, slug, plan.kept, safeInserts.map(f => f.row_num));
  const { inserted, allowed } = await insertReconciledFacts(tx, sourceId, slug, safeInserts, derivation, tally);
  const insertedRows = new Set(allowed.map(f => f.row_num));
  await carryFenceCopies(tx, sourceId, slug, plan.copies, writes.detach);
  const linked = await syncSupersession(tx, sourceId, slug, plan.extracted, plan.chain, insertedRows);
  signal?.throwIfAborted();
  const updated = new Set([...returned, ...appliedUpdates.map(f => f.row_num), ...linked.changed.filter(row => !insertedRows.has(row))]);
  return { inserted: inserted.inserted, updated: updated.size, deleted: retiring.length, warnings: linked.warnings, ...(mergeGateTally(tally, undefined) ? { write_gate: tally } : {}) };
  });
}

export const FENCE_FACTS_INTENT = 'managed_maintenance_fence_facts';
export const DELETED_PAGE_FACTS_INTENT = 'managed_maintenance_deleted_page_facts_expire';

function maintenanceRequestIdFor(parts: unknown[]): string {
  const h = digest(parts);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Managed brains: one page's reconcile as a database-only request bound to
 * the page revision. The vectors embedded for new rows ride along; the
 * preparer replans under the page lock and uses a vector only for the same
 * (row, claim) under the brain's current embedding model. Null when the page
 * changed or the request is still pending (the next run retries).
 */
async function publishFenceReconcile(engine: BrainEngine, authority: MaintenanceAuthority, page: { id: number; knowledge_revision?: string | null },
  slug: string, { toInsert, returning }: Pick<FenceReconcilePlan, 'toInsert' | 'returning'>, deferEmbedding = false, signal?: AbortSignal): Promise<{ inserted: number; updated: number; deleted: number; deferred: boolean; warnings: string[]; write_gate?: GateTally } | null> {
  const sourceId = authority.writer.sourceId;
  const revision = page.knowledge_revision ?? REVISION_BACKFILL_PENDING;
  const embeddings = toInsert.filter(f => f.embedding).map(f => ({ row_num: f.row_num, fact: f.fact, model: f.embedding_model ?? null, vector: Array.from(f.embedding!) }));
  for (let attempt = 0; ; attempt++) {
    const requestId = maintenanceRequestIdFor(['extract-facts-fence-v1', authority.writer.sourceIncarnation, sourceId, slug, revision, digest(embeddings), attempt, ...(deferEmbedding ? ['defer-embedding'] : []),
      ...(returning.length ? [`returning=${returning.map(f => f.row_num).join(',')}`] : [])]);
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    try {
      const receipt = await submitDatabaseMaintenanceIntent(engine, authority, slug,
        { kind: FENCE_FACTS_INTENT, expected_revision: revision, page_id: page.id, embeddings, ...(deferEmbedding ? { defer_embedding: true } : {}) }, requestId, signal);
      return { inserted: Number(receipt.inserted ?? 0), updated: Number(receipt.updated ?? 0), deleted: Number(receipt.deleted ?? 0),
        deferred: receipt.deferred === true, warnings: Array.isArray(receipt.warnings) ? receipt.warnings.map(String) : [],
        ...(receipt.write_gate ? { write_gate: receipt.write_gate as GateTally } : {}) };
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed', 'write_pending'].includes(error.code)) return null;
      throw error;
    }
  }
}

/** Preparer for `managed_maintenance_fence_facts`: replans the page's reconcile under its key and applies it. */
export async function prepareFenceFactsReconcile(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const intent = row.intent as { page_id?: unknown; expected_revision?: unknown; defer_embedding?: unknown; embeddings?: Array<{ row_num: number; fact: string; model: string | null; vector: number[] }> } | null;
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!snapshot || snapshot.page.id !== Number(row.page_id) || Number(intent?.page_id) !== snapshot.page.id) {
    throw opError('page_identity_changed', 'The page was deleted or replaced before its facts fence was reconciled.',
      `Page ${row.slug} in source ${row.source_id} changed before request ${row.request_id} ran, so its fact index was left as it was. The next extract_facts run reconciles the current page.`);
  }
  await authorizeWrite(engine, row.authority, 'submit_job', row.slug);
  return { observedRevision: snapshot.revision, noop: true,
    validate: async tx => { await authorizeWrite(tx, row.authority, 'submit_job', row.slug); },
    apply: async tx => {
      const current = await tx.getPage(row.slug, { sourceId: row.source_id });
      const warnings: string[] = [];
      const plan = current ? await planFenceReconcile(tx, current, row.slug, row.source_id, warnings, true) : null;
      if (plan?.inSync) await answerFenceHold(tx, row.source_id, row.slug, plan);
      if (!plan || plan.inSync) return { status: 'completed', inserted: 0, updated: 0, deleted: 0, deferred: false, warnings };
      const signature = await resolveManagedFactsEmbedding(tx, config, true);
      const vectors = new Map((intent?.embeddings ?? [])
        .filter(e => signature && e.model === signature.model && e.vector.length === signature.dimensions && e.vector.every(Number.isFinite))
        .map(e => [`${e.row_num}\u0000${e.fact}`, e]));
      for (const fact of plan.toInsert) {
        const vector = vectors.get(`${fact.row_num}\u0000${fact.fact}`);
        if (vector) { fact.embedding = new Float32Array(vector.vector); fact.embedding_model = vector.model; }
      }
      const writes = reconcileWrites(plan, intent?.defer_embedding === true);
      const written = await writeFenceReconcile(tx, row.source_id, row.slug, plan, writes);
      return { status: 'completed', ...written, deferred: writes.deferInserts, warnings: [...warnings, ...written.warnings] };
    } };
}

/**
 * Managed brains: expire the active fence-owned rows of one soft-deleted
 * page as a database-only request. It admits only a page that is still
 * soft-deleted, never restores it, and the apply rechecks the deletion under
 * the page key, so a concurrent restore wins. Returns the expired ids.
 */
async function expireDeletedPageFactsManaged(engine: BrainEngine, authority: MaintenanceAuthority, slug: string, signal?: AbortSignal, liveGenId = '0'): Promise<number[]> {
  if (isAborted(signal)) return [];
  const sourceId = authority.writer.sourceId;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  if (!snapshot?.page.deleted_at || isAborted(signal)) return [];
  const requestTag = snapshot.page.body_storage === 'segmented' ? 'extract-facts-deleted-page-v2' : 'extract-facts-deleted-page-v1';
  const genKey = liveGenId && liveGenId !== '0' ? [`gen=${liveGenId}`] : [];
  let stillHeld: boolean | undefined;
  for (let attempt = 0; ; attempt++) {
    if (isAborted(signal)) return [];
    const requestId = maintenanceRequestIdFor([requestTag, authority.writer.sourceIncarnation, sourceId, slug, snapshot.revision, ...genKey, attempt]);
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior)) {
      if (prior.state === 'committed') {
        const outcome = prior.outcome as { expired?: unknown } | null;
        const expired = Array.isArray(outcome?.expired) ? outcome.expired.map(Number) : [];
        if (expired.length > 0) return expired;
        if (stillHeld === undefined) {
          stillHeld = !(await deletedPagesWithActiveFacts(engine, sourceId)).some(c => c.slug === slug);
        }
        if (stillHeld) return [];
      }
      continue;
    }
    try {
      const receipt = await submitDatabaseMaintenanceIntent(engine, authority, slug,
        { kind: DELETED_PAGE_FACTS_INTENT, expected_revision: snapshot.revision, page_id: snapshot.page.id, deleted_page: true }, requestId, signal);
      return Array.isArray(receipt.expired) ? receipt.expired.map(Number) : [];
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed', 'write_pending'].includes(error.code)) return [];
      throw error;
    }
  }
}

/** Preparer for `managed_maintenance_deleted_page_facts_expire`. */
export async function prepareDeletedPageFactsExpiry(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  if (!snapshot || snapshot.page.id !== Number(row.page_id) || !snapshot.page.deleted_at) {
    throw opError('page_identity_changed', 'The deleted page was restored, purged or replaced before its facts were expired.',
      `Page ${row.slug} in source ${row.source_id} is no longer the soft-deleted page request ${row.request_id} was admitted for, so its facts were left as they are. No action is needed; extract_facts reconciles a restored page from its fence.`);
  }
  await authorizeWrite(engine, row.authority, 'submit_job', row.slug);
  return { observedRevision: snapshot.revision, noop: true,
    validate: async tx => { await authorizeWrite(tx, row.authority, 'submit_job', row.slug); },
    apply: async tx => ({ status: 'completed', expired: await expireDeletedPageFacts(tx, row.source_id, row.slug, Number(row.page_id)) }) };
}

/**
 * GBRA-161 PR 2: one deleted page's fence rows expire (never detach: a restored page re-matches them) only on
 * `originGone`, which the fact generation rechecks under the page key; a restored page (or one whose id moved) expires
 * nothing. Each expired row's before-state is recorded on the ledger. Returns the expired ids.
 */
async function expireDeletedPageFacts(tx: BrainEngine, sourceId: string, slug: string, pageId: number | null): Promise<number[]> {
  const ids = (await tx.executeRaw<{ id: number }>(
    `SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND ($3::integer IS NULL OR p.id = $3::integer) AND p.deleted_at IS NOT NULL)`,
    [sourceId, slug, pageId])).map(r => Number(r.id));
  if (!ids.length) return [];
  const [stored] = await tx.executeRaw<{ id: number; compiled_truth: string | null; timeline: string | null; body_storage: BodyStorage | null; revision: string | null }>(
    'SELECT id, compiled_truth, timeline, body_storage, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL ORDER BY id DESC LIMIT 1', [sourceId, slug]);
  let read: FenceRead = stored ? readFenceBlocks(stored, 'facts') : { state: 'absent' };
  if (stored && read.state === 'segmented') {
    try {
      const seg = await segmentedFactsFence(tx, { id: stored.id, slug, source_id: sourceId });
      read = Object.values(seg.view.repeated).some(Boolean) ? { state: 'unread' } : fenceReadOf(seg.blocks);
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (err instanceof OperationError && (err.code === 'page_body_segmented' || err.code === 'withdrawal_capacity')) {
        read = { state: 'unread' };
      } else {
        throw err;
      }
    }
  }
  const generation = await publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId, slug, read, items: [], originGone: true,
    retire: (await factPreimages(tx, sourceId, ids)).map(factRetireItem), writer: 'deleted_page', pageRevision: stored?.revision ?? null });
  if (generation.state !== 'published') return [];
  return (await tx.expireFactsByIds(sourceId, ids)).map(r => Number(r.id));
}

export interface ExtractFactsOpts {
  /** Subset of slugs to reconcile. undefined = walk every page in the brain. */
  slugs?: string[];
  /** Wall-clock budget (ms) for soft-deleted-page fact expiry; 0 skips it. */
  deletedPageBudgetMs?: number;
  /** Dry-run: parse + count, no DB writes. */
  dryRun?: boolean;
  /** Optional source_id override for multi-source brains. Default 'default'. */
  sourceId?: string;
  /**
   * #1972: cooperative-abort signal. Checked at the top of the per-page loop
   * and forwarded to the per-page batch embed — so a long extract_facts bails well
   * under the worker's 30s force-evict instead of running to completion.
   */
  signal?: AbortSignal;
  /** Override the shared page-lock directory for deterministic tests. */
  pageLockRoot?: string;
  /**
   * #5151: with an explicit slug list on an unmanaged brain, also reconcile
   * a bounded batch of pages whose facts watermark is behind the page
   * (src/core/facts/reconcile-watermark.ts). The dream cycle sets it.
   */
  drain?: FactsReconcileDrainOpts;
  /** GBRA-438: write new rows without calling the embedding provider; the stale-fact embed drain adds their vectors later. */
  deferEmbedding?: boolean;
}

export interface ExtractFactsResult {
  pagesScanned: number;
  pagesWithFacts: number;
  factsInserted: number;
  /** Fence-owned rows whose cells were updated in place (ids kept). */
  factsUpdated: number;
  /** Fence-owned rows expired and detached because their row left the fence. */
  factsDeleted: number;
  /** Unfenced rows (`row_num IS NULL`, live entity page) still pending after this run's fence step. */
  legacyRowsPending: number;
  /** Pages (sorted slugs) that still hold those rows; they skip reconciliation while the other pages reconcile (#6278). */
  legacyPages: string[];
  /** Unfenced rows this run appended to their page's fence and stamped with a row number (#5299). */
  unfencedRowsFenced: number;
  /** GST-2492: held facts this run moved into their new entity page or their folder's holding page (present only when it moved any). */
  heldFactsMoved?: number;
  /** Active fence-owned rows expired because their page was soft-deleted. */
  factsExpiredForDeletedPages: number;
  guardTriggered: boolean;
  /** Pages whose fence write or reconcile threw and rolled back; later pages still ran. */
  pagesFailed: number;
  warnings: string[];
  /** #5575 B3: new fence rows the write gate flagged, held or rejected; present only when it did any. */
  writeGate?: GateTally;
}

/** Pages between macrotask yields in the reconcile walk (about 10 ms of work on PGLite). */
const FACTS_WALK_YIELD_EVERY = 50;

/**
 * Run the extract_facts phase against the current brain state. Returns
 * an ExtractFactsResult envelope; status mapping (ok / warn / fail)
 * happens in the cycle.ts caller.
 */
/** A run's counters before it scans anything; a guest source's run returns them unchanged. */
function emptyExtractFactsResult(): ExtractFactsResult {
  return {
    pagesScanned: 0,
    pagesWithFacts: 0,
    factsInserted: 0,
    factsUpdated: 0,
    factsDeleted: 0,
    legacyRowsPending: 0,
    legacyPages: [],
    unfencedRowsFenced: 0,
    factsExpiredForDeletedPages: 0,
    pagesFailed: 0,
    guardTriggered: false,
    warnings: [],
  };
}

export async function runExtractFacts(
  engine: BrainEngine,
  opts: ExtractFactsOpts = {},
): Promise<ExtractFactsResult> {
  const sourceId = opts.sourceId ?? 'default';
  // Managed brains reconcile the same way, but each page's writes publish as
  // a receipted database-only maintenance request. The authority is
  // preflighted on the first page that needs a write, so a run with nothing
  // to change never needs one; an unacceptable caller still refuses first.
  const managed = await maintenanceCallerPreflight(engine, sourceId);
  let authority: Promise<MaintenanceAuthority | null> | undefined;
  const managedAuthority = () => managed ? authority ??= maintenancePreflight(engine, sourceId) : Promise.resolve(null);
  const result = emptyExtractFactsResult();
  if (await (await import('../guests/derived.ts')).skipsGuestSource(engine, 'extract_facts', sourceId)) return result;

  // ── Fence unfenced rows (#5299) ─────────────────────────────────
  // The inline writer's DB-only fallback keeps producing `row_num IS NULL`
  // rows on live entity pages (a write from a host without the checkout,
  // `sync.write_through=off`). Each run fences them itself through the
  // shared core pass (the v0.32.2 migration's Phase B): the coordinator on a
  // managed brain, the page file + maintenance transaction otherwise. The
  // fenced pages join this run's reconcile below.
  let fencedSlugs: string[] = [];
  let unboundRefused = new Set<string>();
  let fenceStepFailed = false;
  if (!opts.dryRun) {
    try {
      const fence = await fenceUnfencedFacts(engine, await planUnfencedFacts(engine, { sourceId }), { pageLockRoot: opts.pageLockRoot });
      result.unfencedRowsFenced = fence.fenced;
      fencedSlugs = fence.fenced_slugs;
      unboundRefused = new Set(fence.unbound_refused.map(page => page.slug));
      for (const page of [...fence.failed_pages, ...fence.missing_files]) result.warnings.push(`FACTS_FENCE_FAILED: ${page}`);
      result.pagesFailed += fence.write_errors;
    } catch (e) {
      fenceStepFailed = !isFenceHold(e);
      result.warnings.push(`FACTS_FENCE_FAILED: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
    // GST-2492: facts a strict source holds move into their entity page once it exists, and a fact held on
    // memory/unattributed whose entity a folder rule now covers moves to that folder's holding page. A move still pending is reported, not counted.
    try {
      const held = await moveHeldFacts(engine, sourceId);
      if (held.moved + held.rehomed) result.heldFactsMoved = held.moved + held.rehomed;
      result.pagesFailed += held.write_errors;
      result.warnings.push(...held.unmovable.map(row => `HELD_FACT_UNMOVABLE: ${row.slug} facts ${row.fact_ids.join(',')} (${row.reason})`), ...heldMoveIncomplete(held).map(w => `${w.code}: ${w.text}`));
    } catch (e) {
      fenceStepFailed ||= !isFenceHold(e);
      result.warnings.push(`HELD_FACT_UNMOVABLE: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  }

  // ── Empty-fence guard (per page, #6278) ─────────────────────────
  // Rows the fence step could not fence this run keep their own page out of
  // the destructive reconciliation pass; the other pages reconcile.
  // #6610: rows the unbound-source policy keeps unfenced on database-only pages stay held out of reconciliation
  // but never gate the run; doctor fence_integrity names the opt-in that fences them.
  // #6946, #7098: so do the database-only rows of a clone gbrain owns or a read-only mirror, which is never fenced.
  const reused = await listReusedSlugPages(engine, [sourceId]);
  const pending = await pendingLegacyRows(engine, sourceId, reused.flatMap(page => page.ids));
  // Facts the owner deleted in a page's file and hasn't decided on keep that page out of reconciliation too, without a warning.
  const waiting = await waitingFactPages(engine, sourceId);
  const legacySlugs = new Set([...pending.keys(), ...waiting.keys()]);
  const gating = await readOnlyCheckout(engine, sourceId) ? [] : [...pending].map(([slug, n]) => [slug, n - (waiting.get(slug) ?? 0)] as const).filter(([slug, n]) => n > 0 && !unboundRefused.has(slug));
  const legacyCount = gating.reduce((sum, [, n]) => sum + n, 0);
  result.legacyRowsPending = legacyCount;
  result.legacyPages = gating.map(([slug]) => slug).sort();
  if (legacyCount > 0) {
    result.guardTriggered = true;
    result.warnings.push(
      `extract_facts: ${legacyCount} unfenced fact row(s) on ${gating.length} page(s) in source "${sourceId}" (entity page present, row_num NULL) ` +
      (opts.dryRun
        ? 'would be fenced by this phase; a dry run writes nothing, so those pages skip reconciliation.'
        : 'could not be fenced this run, so those pages keep their fact index and skip reconciliation while the other pages reconcile. ' +
          'The FACTS_FENCE_FAILED warnings name each page and why; ' +
          'a page whose recorded canonical file does not exist on this host is fenced by the cycle on the host that holds the file; ' +
          'a row the fence codec cannot render stays active and searchable (doctor fence_integrity lists it). ' +
          'Individual rows can instead be drained via `forget_fact`.'),
    );
  }

  // ── Facts of soft-deleted pages ────────────────────────────────
  // Deleting a page removes the fence that is the facts' system of record,
  // and a full walk never visits a deleted slug, so its derived rows would
  // stay active in recall indefinitely. Expire (never delete or detach) the
  // fence-owned rows of every soft-deleted page in this source: restoring the
  // page brings its fence back, and the next reconcile of that slug
  // re-activates the rows that are still in it (the withdrawal trigger keeps
  // forgotten claims expired). Rows of a page that simply has no DB row yet
  // (a fence write ahead of sync) are untouched.
  const expireBudgetMs = opts.deletedPageBudgetMs ?? (opts.drain ? (opts.drain.budgetMs ?? FACTS_DRAIN_BUDGET_MS) : undefined);
  const runDeletedExpiry = async () => {
    if (opts.dryRun || isAborted(opts.signal) || (expireBudgetMs !== undefined && expireBudgetMs <= 0)) return;
    const expireDeadline = expireBudgetMs !== undefined ? Date.now() + expireBudgetMs : undefined;
    const expired = managed
      ? await expireDeletedPagesManaged(engine, sourceId, managedAuthority, result.warnings, opts.signal, expireDeadline)
      : await expireDeletedPagesUnmanaged(engine, sourceId, result.warnings, opts.signal, expireDeadline);
    result.factsExpiredForDeletedPages = expired.length;
  };
  const deferDeletedExpiry = Boolean(opts.slugs && opts.slugs.length > 0);
  if (!deferDeletedExpiry) await runDeletedExpiry();

  // ── Resolve target slug set ───────────────────────────────────
  // v0.36.x #1096: presence — not length — distinguishes the modes.
  // `slugs: []` from an incremental sync no-op was previously treated
  // identically to `slugs: undefined` (full-walk intent) because
  // `opts.slugs && opts.slugs.length > 0` is falsy for both. On a
  // multi-thousand-page brain the unintended full walk exceeds the
  // autopilot-cycle timeout (~600s) and dead-letters the job.
  let slugs: string[];
  if (opts.slugs !== undefined) {
    // Caller explicitly passed a list (possibly empty). Empty array is a
    // real incremental no-op; don't escalate to full-brain walk.
    slugs = opts.slugs;
  } else {
    // Full walk: every page of this source; pages reconcile under `sourceId`,
    // so another source's slugs are never this run's work (#6803).
    const allSlugs = await engine.getAllSlugs({ sourceId });
    slugs = Array.from(allSlugs);
  }
  if (fencedSlugs.length > 0) slugs = Array.from(new Set([...slugs, ...fencedSlugs]));
  const ended = await endedHolds(engine, sourceId);
  slugs = Array.from(new Set([...slugs, ...ended.filter(hold => hold.opened !== null).map(hold => hold.slug)]));
  const watermark = !managed && !opts.dryRun;
  const explicit = new Set(slugs);
  if (watermark && opts.drain && opts.slugs !== undefined) {
    slugs = Array.from(new Set([...slugs, ...await selectFactsReconcileDrain(engine, sourceId, opts.drain)]));
  }
  const drainDeadline = Date.now() + (opts.drain?.budgetMs ?? FACTS_DRAIN_BUDGET_MS);
  // #6278 (Decision 57): a page still holding unadopted legacy rows keeps its
  // index as it is; reconciling it would classify those rows as stale.
  slugs = slugs.filter(slug => !legacySlugs.has(slug));

  // ── Reconcile each page ───────────────────────────────────────
  // Each page reconciles independently: 'stop' ends the walk (cancellation),
  // every other outcome moves on. A thrown error is isolated to its page
  // below. For the watermark, 'unchanged' is a complete no-op still to be
  // stamped and 'complete' was stamped inside the write transaction.
  type PageOutcome = FactsReconcileOutcome | 'unchanged' | 'skipped' | 'stop';
  let revision: string | null | undefined;
  // #10067: an in-sync page answers a fence hold, so the walk reads the source's held fact fences once.
  const heldFences = new Set(opts.dryRun ? [] : (await listFenceHolds(engine, [sourceId])).filter(hold => hold.kind === FACT_FENCE_KIND).map(hold => hold.slug));
  const reconcilePage = async (slug: string): Promise<PageOutcome> => {
    const page = await engine.getPage(slug, { sourceId });
    if (!page) {
      // Slug listed but not in DB — skip silently. The next cycle
      // will pick it up if it exists.
      return 'skipped';
    }
    revision = page.knowledge_revision ?? null;
    // #6259: a quarantined page projects no fence facts; its existing index is left as it is.
    if (isQuarantined(page.frontmatter as Record<string, unknown> | null)) return 'skipped';
    const plan = await planFenceReconcile(engine, page, slug, sourceId, result.warnings, managed, ended.filter(hold => hold.slug === slug));
    if (!plan) return 'invalid';
    if (plan.fenceRows > 0) result.pagesWithFacts += 1;
    if (opts.dryRun) return 'skipped';
    if (plan.inSync) {
      if (plan.read.state !== 'parsed' || !heldFences.has(slug)) return 'unchanged';
      await engine.transaction(async tx => {
        await tx.lockPageKeys([{ sourceId, slug }]);
        const current = await tx.getPage(slug, { sourceId });
        if (current && sameBody(current, page)) await answerFenceHold(tx, sourceId, slug, plan);
      });
      return 'unchanged';
    }
    const { toInsert } = plan;

    // v0.35.4 (D-CDX-3) — batch-embed new rows before insert so
    // vector recall and find_trajectory's drift_score see them. Rows updated in place keep their vectors: the claim text is
    // unchanged. Falls open without an embedding provider, with a warning.
    // #13533: the facts of a page the owner marked `embed_skip` never get a vector, so nothing waits for one.
    const vectorless = opts.deferEmbedding === true || isEmbedSkippedByOwner(page.frontmatter);
    if (toInsert.length > 0 && !vectorless) {
      if (isAvailable('embedding') && !await embeddingSendBlocked(engine)) {
        try {
          const texts = toInsert.map(e => e.fact);
          const embeddingModel = getEmbeddingModel();
          const dimensions = getEmbeddingDimensions();
          // #1972: forward the abort signal so a cancelled cycle's in-flight
          // batch embed (a network call) is itself abortable, not just the loop.
          const embeddings = await embed(texts, { abortSignal: opts.signal, embeddingModel, dimensions, inputType: 'document' });
          if (embeddings.length !== toInsert.length || embeddings.some(vector =>
            vector?.length !== dimensions || !vector.every(Number.isFinite))) {
            throw new Error('embedding provider returned an incomplete or invalid fact batch');
          }
          for (let i = 0; i < toInsert.length; i++) {
            toInsert[i].embedding = embeddings[i];
            toInsert[i].embedding_model = embeddingModel;
          }
        } catch (err) {
          // #3044: non-fatal, but never silent — the cycle folds warnings
          // into a 'warn' phase status.
          result.warnings.push(
            `${slug}: extract_facts batch embed failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        // #2821: same fail-open contract, never silently.
        result.warnings.push(
          `${slug}: embedding gateway unavailable — ${toInsert.length} fact(s) need embeddings (NULL embeddings: vector recall misses them until re-embedded)`,
        );
      }
    }

    if (isAborted(opts.signal)) {
      result.warnings.push(`${slug}: fact reconciliation deferred after cancellation; existing rows preserved`);
      return 'stop';
    }

    const writes = reconcileWrites(plan, vectorless);
    const { detach, expireInPlace, deferInserts } = writes;
    if (deferInserts) {
      result.warnings.push(`${slug}: destructive fact reconciliation deferred; existing vectors preserved until embedding succeeds`);
    }

    type Written = { inserted: number; updated: number; warnings: string[]; deleted?: number; deferred?: boolean; write_gate?: GateTally };
    const apply = async (): Promise<Written | null> => {
      const authority = await managedAuthority();
      if (authority) return publishFenceReconcile(engine, authority, page, slug, plan, vectorless, opts.signal);
      try {
        return await withUnmanagedBeliefs(engine, sourceId, [slug], 'extract_facts', run => maintenanceTransaction(engine, tx => run(tx, async () => {
          opts.signal?.throwIfAborted();
          if (watermark && !await lockReconcileRevision(tx, sourceId, slug, page.knowledge_revision ?? null)) return null;
          const current = await tx.getPage(slug, { sourceId });
          if (!current || !sameBody(current, page)) return null;
          const written = await writeFenceReconcile(tx, sourceId, slug, plan, writes, opts.signal);
          if (watermark && !deferInserts) await settleFactsReconcile(tx, sourceId, slug, 'complete', page.knowledge_revision ?? null);
          return written;
        })));
      } catch (error) {
        if (!isAborted(opts.signal)) throw error;
        result.warnings.push(`${slug}: fact reconciliation cancelled; transaction rolled back`);
        return null;
      }
    };
    const outcome = detach.length === 0 && expireInPlace.length === 0 && plan.updates.length === 0
      ? await apply()
      : await underPageLock(slug, async () => {
        if (await refuseDestructiveReconcileOnStaleCache(engine, slug, sourceId, page, result.warnings)) return null;
        if (isAborted(opts.signal)) return null;
        return apply();
      }, opts, result.warnings);
    if (!outcome) return isAborted(opts.signal) ? 'cancelled' : 'deferred';
    result.factsInserted += outcome.inserted;
    result.factsUpdated += outcome.updated;
    result.factsDeleted += outcome.deleted ?? detach.length + expireInPlace.length;
    // resolveSupersededByRow prefixes each message with the slug + row.
    for (const w of outcome.warnings) result.warnings.push(w);
    if (outcome.write_gate) result.writeGate = mergeGateTally(result.writeGate, outcome.write_gate);
    return (outcome.deferred ?? deferInserts) ? 'deferred' : 'complete';
  };

  for (const slug of slugs) {
    // GBRA-438: PGLite resolves queries on a microtask chain, so a macrotask yield every FACTS_WALK_YIELD_EVERY pages lets a
    // timer, a budget or a request (stdin) trip the abort mid-walk instead of after it.
    if (result.pagesScanned > 0 && result.pagesScanned % FACTS_WALK_YIELD_EVERY === 0) await new Promise(r => setTimeout(r, 0));
    // #1972: bail at the top of the per-page loop on abort. Each page is an
    // independent delete-then-insert commit, so breaking leaves a consistent
    // partial state; the receipt/rollup below still runs with partial counts.
    if (isAborted(opts.signal)) break;
    // Drained pages follow the explicit ones, so the drain budget ends the walk.
    if (!explicit.has(slug) && Date.now() > drainDeadline) break;
    result.pagesScanned += 1;
    revision = undefined;
    let outcome: PageOutcome;
    try {
      outcome = await reconcilePage(slug);
    } catch (error) {
      if (isAborted(opts.signal)) throw error;
      // One page the database rejects (CHECK/FK violation, malformed input the
      // parser tolerated) must not abort reconciliation for every later page.
      // Its transaction rolled back, so the existing index is preserved.
      result.pagesFailed += 1;
      result.warnings.push(`${slug}: FACTS_RECONCILE_FAILED: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
      outcome = 'deferred';
    }
    if (watermark && outcome !== 'complete' && outcome !== 'skipped') {
      const settled = outcome === 'unchanged' ? 'complete' : outcome === 'stop' ? 'cancelled' : outcome;
      await settleFactsReconcile(engine, sourceId, slug, settled, revision).catch((error: unknown) => {
        result.warnings.push(`${slug}: facts reconcile watermark not recorded: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (outcome === 'stop') break;
  }
  if (deferDeletedExpiry) await runDeletedExpiry();

  // v0.42 Wave B3: receipt + rollup. extract_facts is deterministic
  // (fence reconcile, no LLM cost); receipt only when facts were
  // actually inserted; rollup always fires.
  // Receipt pages are unmanaged-only, like extract_atoms'; the rollup below still books the run.
  if (!opts.dryRun && !managed && result.factsInserted > 0) {
    const runId = `efacts-${Date.now().toString(36)}-${sourceId.slice(0, 4)}`;
    try {
      await writeReceipt(engine, {
        kind: 'facts.fence',
        source_id: sourceId,
        run_id: runId,
        round: 'single',
        extracted_at: new Date().toISOString(),
        total_rows: result.factsInserted,
        cost_usd: 0,
        summary:
          `Reconciled ${result.factsInserted} facts (and deleted ${result.factsDeleted}) ` +
          `across ${result.pagesScanned} scanned pages.`,
      });
    } catch (err) {
      console.error(`[extract_facts] receipt write failed: ${(err as Error).message}`);
    }
  }
  if (!opts.dryRun) {
    // GBRA-190 G4: a page held by the empty-fence guard is skipped while every other page reconciles, so the run is a
    // completed round, not an `integrity_guard` halt; doctor fence_integrity names the held rows. One rollup per run.
    await upsertExtractRollup(engine, {
      kind: 'facts.fence',
      source_id: sourceId,
      cost_delta: 0,
      ...classifyRunStop({ error: fenceStepFailed || result.pagesFailed > 0 ? 'item_error' : false }),
    });
  }

  return result;
}

/**
 * A refused page never stops the expiry or the reconcile after it (GBRA-130 A-21): it is a
 * FACTS_EXPIRE_FAILED warning retried by the next run; a page the refusal breaker holds back is skipped.
 */
/** The soft-deleted pages of `sourceId` that still have active fence rows and are not already held `no_proof` for this deletion. */
async function deletedPagesWithActiveFacts(engine: BrainEngine, sourceId: string): Promise<Array<{ slug: string; liveGenId: string }>> {
  return (await engine.executeRaw<{ slug: string; live_gen_id: string }>(
    `SELECT DISTINCT f.source_markdown_slug AS slug,
        COALESCE((SELECT MAX(lg.id)::text FROM derived_generations lg
          WHERE lg.source_id = f.source_id AND lg.kind = 'fact_fence'
            AND lg.owner_key = 'page:' || f.source_markdown_slug AND lg.state = 'live'), '0') AS live_gen_id
      FROM facts f
      WHERE f.source_id = $1 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (
          SELECT 1 FROM pages p
          WHERE p.source_id = f.source_id
            AND p.slug = f.source_markdown_slug
            AND p.deleted_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM derived_generations g
              WHERE g.source_id = p.source_id
                AND g.kind = 'fact_fence'
                AND g.owner_key = 'page:' || p.slug
                AND g.state = 'held'
                AND g.held_reason = 'no_proof'
                AND g.held_context->>'writer' = 'deleted_page'
                AND (p.body_storage IS DISTINCT FROM 'segmented' OR COALESCE(g.held_context->>'read', '') <> 'segmented')
                AND (
                  (g.held_context->>'page_revision' IS NOT NULL AND g.held_context->>'page_revision' = p.knowledge_revision::text)
                  OR (g.held_context->>'page_revision' IS NULL AND GREATEST(g.created_at, g.updated_at) >= p.deleted_at)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM derived_generations lg
                  WHERE lg.source_id = g.source_id
                    AND lg.kind = g.kind
                    AND lg.owner_key = g.owner_key
                    AND lg.state = 'live'
                )
            )
        )
      ORDER BY 1`,
    [sourceId],
  )).map(row => ({ slug: row.slug, liveGenId: String(row.live_gen_id ?? '0') }));
}

async function expireDeletedPagesUnmanaged(engine: BrainEngine, sourceId: string,
  warnings: string[], signal?: AbortSignal, deadlineMs?: number): Promise<Array<{ id: number }>> {
  const expired: Array<{ id: number }> = [];
  const run = new ItemRun('extract_facts.expire_deleted');
  const candidates = await deletedPagesWithActiveFacts(engine, sourceId);
  for (let i = 0; i < candidates.length; i++) {
    if (i > 0 && i % FACTS_WALK_YIELD_EVERY === 0) await new Promise(r => setTimeout(r, 0));
    if (isAborted(signal) || (deadlineMs !== undefined && Date.now() > deadlineMs)) break;
    const { slug } = candidates[i]!;
    try {
      expired.push(...(await maintenanceTransaction(engine, async tx => {
        await tx.lockPageKeys([{ sourceId, slug }]);
        return expireDeletedPageFacts(tx, sourceId, slug, null);
      })).map(id => ({ id })));
      run.succeed();
    } catch (error) {
      if (isAborted(signal)) throw error;
      rethrowCapabilityRefusal(error);
      const failure = run.fail(slug, error);
      warnings.push(`FACTS_EXPIRE_FAILED: ${slug}: ${failure.code}: ${failure.message.slice(0, 200)}`);
    }
  }
  return expired;
}

async function expireDeletedPagesManaged(engine: BrainEngine, sourceId: string,
  managedAuthority: () => Promise<MaintenanceAuthority | null>, warnings: string[],
  signal?: AbortSignal, deadlineMs?: number): Promise<Array<{ id: number }>> {
  const { signal: passSignal, cleanup } = linkedDeadlineSignal(signal, deadlineMs);
  const expired: Array<{ id: number }> = [];
  const run = new ItemRun('extract_facts.expire_deleted');
  // Isolate deleted-page waits from the shared authority.wait used by live-page reconciles.
  const deletedWait = new MaintenanceWriteWait();
  try {
    if (isAborted(passSignal)) return expired;
    const candidates = await deletedPagesWithActiveFacts(engine, sourceId);
    for (let i = 0; i < candidates.length; i++) {
      if (i > 0 && i % FACTS_WALK_YIELD_EVERY === 0) await new Promise(r => setTimeout(r, 0));
      if (isAborted(passSignal) || (deadlineMs !== undefined && Date.now() > deadlineMs)) break;
      const { slug, liveGenId } = candidates[i]!;
      const baseAuthority = (await managedAuthority())!;
      const authority: MaintenanceAuthority = { ...baseAuthority, wait: deletedWait };
      try {
        expired.push(...(await expireDeletedPageFactsManaged(engine, authority, slug, passSignal, liveGenId)).map(id => ({ id })));
        run.succeed();
      } catch (error) {
        if (isAborted(signal)) throw error;
        rethrowCapabilityRefusal(error);
        if (error instanceof OperationError && error.detail === 'refusal_breaker') {
          warnings.push(`FACTS_EXPIRE_SKIPPED: ${slug}: ${error.code}: the same expiry was refused repeatedly; it is tried again once the page changes or the oldest refusal is 24 hours old`);
          continue;
        }
        const failure = run.fail(slug, error);
        warnings.push(`FACTS_EXPIRE_FAILED: ${slug}: ${failure.code}: ${failure.message.slice(0, 200)} (retried by the next extract_facts run${failure.requestId ? `; gbrain write-request -- ${failure.requestId} names the refusal` : ''})`);
      }
    }
    return expired;
  } finally {
    cleanup();
  }
}
