/**
 * v0.28: extract-takes phase. Parses fenced takes blocks out of markdown
 * pages and upserts them into the `takes` table.
 *
 * Two paths (mirror src/commands/extract.ts dual-path pattern):
 *   - fs:  walk *.md files under repoPath; parse each fence; batch upsert
 *   - db:  iterate engine.getAllSlugs(); fetch each page's compiled_truth +
 *          timeline; parse fence; batch upsert
 *
 * Source-of-truth contract: markdown is canonical. The takes table is a
 * derived index. `gbrain takes rebuild <slug>` (rebuild) first deletes every
 * indexed row whose (row_num, claim) is not in the page's fence, so a row the
 * index and the fence disagree on is re-inserted fresh, while a row whose
 * claim is unchanged keeps its resolution and vector (#5167). Without
 * rebuild, ON CONFLICT (page_id, row_num) DO UPDATE keeps the table in sync
 * incrementally.
 * On a managed brain the db path publishes each page that needs a change as a
 * receipted database-only maintenance request (the `takes` guard refuses any
 * other writer).
 *
 * Sync-failure surfacing: malformed table rows produce
 * `TAKES_TABLE_MALFORMED` and `TAKES_ROW_NUM_COLLISION` warnings. v0.28
 * threads them through as ExtractTakesResult.warnings; the v0_28_0
 * orchestrator persists to ~/.gbrain/sync-failures.jsonl via the existing
 * v0.22.12 classifier path (extension follow-up — not blocking v0.28).
 */

import { withUnmanagedBeliefs } from '../belief/projection-point.ts';
import { coveredSources } from '../belief/coverage-report.ts';
import { isQuarantined, QUARANTINE_KEY } from '../quarantine.ts';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine, TakeBatchInput } from '../engine.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN, type ParsedTake } from '../takes-fence.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { parseTakesFenceBlocks, type StreamedTakes } from '../page-body/segment-takes.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { walkEngineMarkdownFiles } from '../../commands/extract-tree.ts';
import { takesPreparation } from '../takes-write.ts';
import { movePromotedTakes, unlistedPromotedTakes } from '../engine-sql/promoted-takes.ts';
import { withWriteTrust } from '../persistence/context.ts';
import { derivedWriteTrust, recordTaintEdges } from '../trust/taint.ts';
import { storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { contestHeldRows, guardTakeRows, heldRows, type HeldChange } from '../trust/fence-guard.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideTakeWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { buildTakeRows } from '../batch-rows.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { publishFenceGeneration, readFenceBlocks, TAKE_FENCE_KIND, type FenceRead } from '../generations/fence.ts';
import { takeFenceItems, takeItem, takePreimages } from '../generations/adapters/take-rows.ts';

export interface ExtractTakesOpts {
  /** Brain repo root. Required for source='fs'. */
  repoPath?: string;
  /** Source: 'fs' walks markdown files; 'db' iterates engine pages. Default 'fs'. */
  source?: 'fs' | 'db';
  /**
   * Optional incremental list of slugs to re-extract (used by sync→extract
   * pipe). Empty/undefined = full walk.
   */
  slugs?: string[];
  /** Dry-run: parse + count, don't write. */
  dryRun?: boolean;
  /** When true, first deletes each affected page's indexed rows whose (row_num, claim) left its fence. */
  rebuild?: boolean;
  /** db path: only pages of this source (default: every source holding the slug). */
  sourceId?: string;
}

export interface ExtractTakesResult {
  pagesScanned: number;
  pagesWithTakes: number;
  takesUpserted: number;
  warnings: string[];
  /**
   * v0.32 EXP-4 producer seam (codex review #4). Subset of warnings shaped
   * for `recordSyncFailures()`: each entry is a `(path, error)` pair the
   * caller can hand to sync.ts so doctor's `sync_failures` check shows the
   * breakdown by code (`TAKES_HOLDER_INVALID=N`).
   *
   * Currently captures only `TAKES_HOLDER_INVALID` warnings — the other
   * fence-parse warnings (TAKES_TABLE_MALFORMED etc.) are non-fatal data
   * quality signals that already surface via `result.warnings` for
   * progress-line visibility but don't need persistent JSONL records yet.
   * Extend this list when a new warning class earns sync-failure persistence.
   *
   * `path` is the file path on FS-source extraction and the slug on
   * DB-source extraction (slug is the closest stable identifier when
   * there's no on-disk file to point at).
   */
  failedFiles: Array<{ path: string; error: string }>;
  /** #5575 B3: new rows the write gate flagged, held or rejected; present only when it did any. */
  writeGate?: GateTally;
}

/**
 * Resolve a slug to its DB page_id. Returns null when no row exists for
 * that slug (e.g. file on disk that hasn't been imported yet).
 */
async function getPageIdForSlug(engine: BrainEngine, slug: string, sourceId: string): Promise<number | null> {
  const rows = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL LIMIT 1`,
    [slug, sourceId],
  );
  return rows[0]?.id ?? null;
}

/** The tier a takes reconcile restates the page at: its page's tier, capped as a projection (upsertProjectedTakes). */
async function reconcileTier(engine: BrainEngine, pageId: number): Promise<{ tier: TrustTier; sourceId: string; slug: string } | null> {
  const [page] = await engine.executeRaw<{ source_id: string; slug: string; trust_tier: string | null }>('SELECT source_id, slug, trust_tier FROM pages WHERE id = $1', [pageId]);
  if (!page) return null;
  const tier = derivedWriteTrust({ channel: 'derive:takes_fence', inputs: [{ table: 'pages', id: pageId, tier: storedTrustTier(page.trust_tier) }], projection: true }).tier;
  return { tier, sourceId: page.source_id, slug: page.slug };
}

/**
 * W1 #6783 §12 (a): of the stored takes a reconcile would delete, those more trusted than the page's restatement or held
 * by an open contest stay; each gets the owner's `forget` proposal. Returns the rest, which the take generation retires.
 */
async function unheldTakes(db: BrainEngine, pageId: number, where: string, params: unknown[], change: HeldChange): Promise<number[]> {
  const candidates = (await db.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE page_id = $1 AND ${where}`, [pageId, ...params])).map(r => Number(r.id));
  if (!candidates.length) return [];
  const page = await reconcileTier(db, pageId);
  const held = page ? await heldRows(db, 'takes', candidates, { writer: page.tier, pending: true }) : new Map();
  if (page && held.size) await contestHeldRows(db, { sourceId: page.sourceId, slug: page.slug, table: 'takes', proposer: 'takes_reextract', writer: page.tier,
    rows: [...held].map(([id, tier]) => ({ id, tier, change })) });
  return candidates.filter(id => !held.has(id));
}

/**
 * Remove takes whose rows left the page's fence (and, under rebuild, rows whose claim diverged; rows that still match keep
 * resolution and vector). Only a fence that parsed cleanly is authoritative (a skipped malformed row is not a deletion),
 * and a page without a takes marker keeps whatever the index holds. GBRA-161 PR 2: the deletions, and the takes the upsert
 * will replace at their row number (B-19), go through the take generation first, which records each full row; a fence
 * that is not read whole (a marker only in code, a segmented page) holds and nothing is deleted or upserted. Returns
 * false when held. A take the old `consolidate` step promoted and the section never listed is neither deleted nor
 * replaced (engine-sql/promoted-takes.ts). `inTx`: `db` is the caller's transaction; otherwise the deletes run in their own.
 */
async function reconcileTakesGeneration(db: BrainEngine, inTx: boolean, page: { id: number; slug: string; source_id: string }, read: FenceRead, takes: ParsedTake[],
  warnings: string[], rebuild: boolean, dryRun: boolean, hasBegin: boolean, result: ExtractTakesResult): Promise<boolean> {
  if (dryRun || (warnings.length > 0 && !hasBegin)) return true;
  const prune = async (tx: BrainEngine): Promise<boolean> => {
    const promoted = hasBegin ? await unlistedPromotedTakes(tx, page, takes) : [];
    await movePromotedTakes(tx, page.id, promoted, takes.map(t => t.rowNum));
    if (warnings.length > 0) return true;
    const kept = promoted.map(t => t.id);
    const ids = hasBegin ? [...new Set([...await unheldTakes(tx, page.id, 'NOT (row_num = ANY($2::integer[])) AND NOT (id = ANY($3::bigint[]))', [takes.map(t => t.rowNum), kept], 'removed'),
      ...(rebuild ? await unheldTakes(tx, page.id, `NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) AS f(row_num int, claim text) WHERE f.row_num = takes.row_num AND f.claim = takes.claim) AND NOT (id = ANY($3::bigint[]))`,
      [JSON.stringify(takes.map(t => ({ row_num: t.rowNum, claim: t.claim }))), kept], 'replaced') : [])])] : [];
    const before = await takePreimages(tx, page.id, ids, takes);
    const outcome = await publishFenceGeneration(tx, { kind: TAKE_FENCE_KIND, sourceId: page.source_id, slug: page.slug, read, items: takeFenceItems(takes),
      retire: before.gone.map(row => takeItem(row)), overwrite: before.replaced.map(row => takeItem(row, takeFenceItems(takes.filter(t => t.rowNum === Number(row.row_num)))[0]?.key)),
      writer: 'extract_takes' });
    if (outcome.state === 'held') {
      result.warnings.push(`${page.slug}: TAKES_FENCE_HELD: ${outcome.reason}: the page's takes fence is ${read.state}, so its ${ids.length} take row(s) were kept and nothing was upserted; `
        + 'gbrain doctor --only generation_held names the user\'s choice (restore the fence or write an empty one)');
      return false;
    }
    if (ids.length) await tx.executeRaw('DELETE FROM takes WHERE id = ANY($1::bigint[])', [ids]);
    return true;
  };
  return inTx ? prune(db) : maintenanceTransaction(db, prune);
}

/** What a takes reconcile read of the page's fence: segmented bodies are never read whole here (fence.ts). */
function takesFenceRead(page: { body_storage?: BodyStorage | null; compiled_truth: string | null; timeline: string | null }): FenceRead {
  return isSegmentedPage(page) ? { state: 'segmented' } : readFenceBlocks(page, 'takes');
}

const BATCH_SIZE = 100;

/**
 * #5575 I2/B3: takes rows restate their page's fence (no model), so each row
 * takes its page's tier capped at operator_curated (a projection) and passes
 * the write gate at that tier (an owner page never runs it). Rows of pages
 * with different tiers commit in separate transactions; `inTx` writes one
 * page's rows inside the caller's coordinated transaction instead.
 */
async function upsertProjectedTakes(engine: BrainEngine, rows: TakeBatchInput[], result: ExtractTakesResult, inTx?: BrainEngine): Promise<number> {
  if (!rows.length) return 0;
  const db = inTx ?? engine;
  const pages = new Map((await db.executeRaw<{ id: number; source_id: string; slug: string; trust_tier: string | null }>(
    'SELECT id,source_id,slug,trust_tier FROM pages WHERE id=ANY($1::int[])', [[...new Set(rows.map(r => r.page_id))]]))
    .map(page => [Number(page.id), { ...page, input: { table: 'pages' as const, id: Number(page.id), tier: storedTrustTier(page.trust_tier) } }]));
  const cfg = await derivedGateConfig(db);
  const tally = result.writeGate ?? emptyGateTally();
  let upserted = 0;
  for (const tier of new Set(rows.map(r => pages.get(r.page_id)?.input.tier ?? 'unknown'))) {
    const group = rows.filter(r => (pages.get(r.page_id)?.input.tier ?? 'unknown') === tier);
    const inputs = [...new Set(group.map(r => pages.get(r.page_id)).filter(p => !!p))].map(p => p!.input);
    const trust = derivedWriteTrust({ channel: 'derive:takes_fence', inputs, projection: true });
    const write = async (tx: BrainEngine) => {
      const decisions = group.map(r => decideTakeWrite({ claim: r.claim, source: r.source }, { sourceId: pages.get(r.page_id)?.source_id ?? 'default',
        slug: pages.get(r.page_id)?.slug ?? null, pageId: r.page_id, payload: { ...r }, input: derivedGateInput(trust), cfg }));
      for (const [i, d] of decisions.entries()) if (d.action !== 'insert') await applyGateDecision(tx, d, { table: 'takes', sourceId: pages.get(group[i].page_id)?.source_id ?? 'default' }, async () => null, tally);
      // W1 #6783 §12 (a): a row that would replace or deactivate a more trusted (or contested) take is not written.
      const held = await guardTakeRows(tx, group.filter((_, i) => decisions[i].action === 'insert').map(r => ({ page_id: r.page_id, row_num: r.row_num, claim: r.claim,
        kind: r.kind, holder: r.holder, active: r.active ?? true })), [], { pending: true });
      for (const pageId of new Set(held.map(h => h.page_id))) {
        const page = pages.get(pageId);
        if (page) await contestHeldRows(tx, { sourceId: page.source_id, slug: page.slug, table: 'takes', proposer: 'takes_reextract', rows: held.filter(h => h.page_id === pageId) });
      }
      const heldKeys = new Set(held.map(h => `${h.page_id}:${h.row_num}`));
      const insertable = (r: TakeBatchInput, i: number) => decisions[i].action === 'insert' && !heldKeys.has(`${r.page_id}:${r.row_num}`);
      const allowed = group.filter(insertable);
      const flags = decisions.filter((d, i) => insertable(group[i], i));
      const count = allowed.length ? await tx.addTakesBatch(allowed) : 0;
      for (const [i, r] of allowed.entries()) {
        const page = pages.get(r.page_id);
        const [take] = await tx.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=$2', [r.page_id, r.row_num]);
        if (!take || !page) continue;
        await recordTaintEdges(tx, { table: 'takes', id: Number(take.id), sourceId: page.source_id }, [page.input]);
        if (await recordFlaggedRow(tx, flags[i], { table: 'takes', id: Number(take.id), sourceId: page.source_id }) !== null) tally.flagged++;
      }
      return count;
    };
    upserted += inTx ? await withWriteTrust(inTx, trust, () => write(inTx)) : await maintenanceTransaction(engine, write, trust);
  }
  if (tally.flagged || tally.held || tally.rejected) result.writeGate = tally;
  return upserted;
}

async function flushBatch(
  engine: BrainEngine,
  buffer: TakeBatchInput[],
  result: ExtractTakesResult,
  dryRun: boolean,
): Promise<void> {
  if (buffer.length === 0) return;
  if (dryRun) {
    result.takesUpserted += buffer.length;
  } else {
    result.takesUpserted += await upsertProjectedTakes(engine, buffer, result);
  }
  buffer.length = 0;
}

/**
 * Walk the repo's markdown files and extract takes from any fenced blocks.
 * Pages without a fence are no-ops.
 */
export async function extractTakesFromFs(
  engine: BrainEngine,
  opts: { repoPath: string; slugs?: string[]; dryRun?: boolean; rebuild?: boolean; sourceId?: string },
): Promise<ExtractTakesResult> {
  const sourceId = opts.sourceId ?? 'default';
  const result: ExtractTakesResult = {
    pagesScanned: 0, pagesWithTakes: 0, takesUpserted: 0, warnings: [], failedFiles: [],
  };
  const dryRun = opts.dryRun ?? false;
  const slugFilter = opts.slugs && opts.slugs.length > 0 ? new Set(opts.slugs) : null;

  const files = await walkEngineMarkdownFiles(engine, opts.repoPath);
  const buffer: TakeBatchInput[] = [];

  for (const { path, relPath } of files) {
    const slug = relPath.replace(/\.md$/, '').split(sep).join('/');
    if (slugFilter && !slugFilter.has(slug)) continue;
    result.pagesScanned++;

    let body: string;
    try {
      body = readFileSync(path, 'utf-8');
    } catch (e) {
      result.warnings.push(`TAKES_FILE_READ_FAILED: ${relPath}: ${(e as Error).message}`);
      continue;
    }

    const { takes, warnings } = parseTakesFence(body);
    if (warnings.length) {
      for (const w of warnings) {
        result.warnings.push(`${slug}: ${w}`);
        if (w.startsWith('TAKES_HOLDER_INVALID')) {
          result.failedFiles.push({ path: relPath, error: w });
        }
      }
    }
    if (takes.length === 0 && !body.includes(TAKES_FENCE_BEGIN)) continue;

    const pageId = await getPageIdForSlug(engine, slug, sourceId);
    if (pageId === null) {
      if (takes.length > 0) result.warnings.push(`TAKES_PAGE_NOT_IN_DB: slug=${slug} has takes fence but no page row; run 'gbrain sync' first`);
      continue;
    }
    // #6259: the stored page decides (the gate stamps quarantine on it); a quarantined page projects no takes.
    if ((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND frontmatter ? $2', [pageId, QUARANTINE_KEY])).length) continue;
    if (!await reconcileTakesGeneration(engine, false, { id: pageId, slug, source_id: sourceId }, readFenceBlocks({ compiled_truth: body, timeline: '' }, 'takes'),
      takes, warnings, opts.rebuild === true, dryRun, body.includes(TAKES_FENCE_BEGIN), result)) continue;
    if (takes.length === 0) continue;

    result.pagesWithTakes++;
    for (const t of takes) {
      buffer.push(takesPreparation.toCanonicalBatchInput(pageId, t));
      if (buffer.length >= BATCH_SIZE) await flushBatch(engine, buffer, result, dryRun);
    }
  }
  await flushBatch(engine, buffer, result, dryRun);
  return result;
}

/**
 * Iterate engine pages and re-extract takes from each `compiled_truth` body.
 * Snapshot-stable (uses listAllPageRefs). Doesn't read disk — works on
 * Postgres-only deployments without a local checkout.
 *
 * v0.32.8: replaces the prior `getAllSlugs() → getPage(slug)` pattern. The
 * old version dropped `source_id` between the enumeration and the lookup,
 * so a non-default-source page either matched the wrong (default-source)
 * row or returned null when it didn't exist in default. Now we enumerate
 * (slug, source_id) pairs and pass `sourceId` to getPage explicitly.
 */
export async function extractTakesFromDb(
  engine: BrainEngine,
  opts: { slugs?: string[]; dryRun?: boolean; rebuild?: boolean; sourceId?: string } = {},
): Promise<ExtractTakesResult> {
  const result: ExtractTakesResult = {
    pagesScanned: 0, pagesWithTakes: 0, takesUpserted: 0, warnings: [], failedFiles: [],
  };
  const dryRun = opts.dryRun ?? false;
  const rebuild = opts.rebuild ?? false;
  // Every (slug, source_id) pair across all sources; bare slugs re-extract
  // the page in every source that holds that slug.
  const slugFilter = opts.slugs && opts.slugs.length > 0 ? new Set(opts.slugs) : null;
  const refs = (await engine.listAllPageRefs()).filter(ref => (!slugFilter || slugFilter.has(ref.slug)) && (!opts.sourceId || ref.source_id === opts.sourceId));
  const buffer: TakeBatchInput[] = [];
  const coordinated = !dryRun && await managedPersistenceEnabled(engine);
  const covered = dryRun || coordinated ? new Set<string>() : new Set(await coveredSources(engine));
  const authorities = new Map<string, Promise<MaintenanceAuthority>>();
  const authorityFor = (sourceId: string) => {
    if (!authorities.has(sourceId)) authorities.set(sourceId, maintenancePreflight(engine, sourceId).then(a => a!));
    return authorities.get(sourceId)!;
  };

  for (const { slug, source_id } of refs) {
    result.pagesScanned++;
    const page = await engine.getPage(slug, { sourceId: source_id });
    if (!page) continue;
    // #6259: a quarantined page projects no takes (its existing rows are left as they are).
    if (isQuarantined(page.frontmatter as Record<string, unknown> | null)) continue;
    const read = await readPageTakes(engine, page);
    if (coordinated) {
      // A page with no takes marker at all yields no prune, no upsert and no
      // warning; near-miss and unbalanced markers still reach the parser.
      if (read.hasMarker) await reextractCoordinated(engine, authorityFor, slug, source_id, rebuild, result);
      continue;
    }
    if (covered.has(source_id)) {
      await withUnmanagedBeliefs(engine, source_id, [slug], 'takes_reextract', run => maintenanceTransaction(engine, tx => run(tx, async () => {
        const takes = await reconcilePageTakes(tx, true, page, read, slug, rebuild, false, result);
        result.takesUpserted += await upsertProjectedTakes(engine, takes.map(t => takesPreparation.toCanonicalBatchInput(page.id, t)), result, tx);
      })));
      continue;
    }
    const takes = await reconcilePageTakes(engine, false, page, read, slug, rebuild, dryRun, result);
    for (const t of takes) {
      buffer.push(takesPreparation.toCanonicalBatchInput(page.id, t));
      if (buffer.length >= BATCH_SIZE) await flushBatch(engine, buffer, result, dryRun);
    }
  }
  await flushBatch(engine, buffer, result, dryRun);
  return result;
}

type TakesPage = { id: number; slug: string; source_id: string; body_storage?: BodyStorage | null; compiled_truth: string | null; timeline: string | null };
const TAKES_PAGE_COLUMNS = 'id, slug, source_id, body_storage, compiled_truth, timeline';

/** parseTakesFence over the page's `${compiled_truth}\n${timeline}`; a segmented body is read block by block (page-body/segment-takes.ts). */
async function readPageTakes(engine: BrainEngine, page: TakesPage): Promise<StreamedTakes> {
  if (isSegmentedPage(page)) return parseTakesFenceBlocks(bodyBlocks(engine, page), page);
  const body = `${page.compiled_truth ?? ''}\n${page.timeline ?? ''}`;
  return { parsed: parseTakesFence(body), hasBegin: body.includes(TAKES_FENCE_BEGIN), hasMarker: body.includes('gbrain:takes:') };
}

/**
 * Record one page's takes warnings, then prune rows that left a cleanly parsed
 * fence (and, under rebuild, clear the page). Returns the takes the caller upserts.
 */
async function reconcilePageTakes(
  db: BrainEngine,
  inTx: boolean,
  page: TakesPage,
  read: StreamedTakes,
  slug: string,
  rebuild: boolean,
  dryRun: boolean,
  result: ExtractTakesResult,
): Promise<ParsedTake[]> {
  const { takes, warnings } = read.parsed;
  for (const w of warnings) {
    result.warnings.push(`${slug}: ${w}`);
    if (w.startsWith('TAKES_HOLDER_INVALID')) {
      // DB-source path: no on-disk file path, use slug as the failedFiles
      // identifier. recordSyncFailures' dedup-by-(path, commit, error)
      // works the same against slug-shaped paths.
      result.failedFiles.push({ path: slug, error: w });
    }
  }
  if (!await reconcileTakesGeneration(db, inTx, page, takesFenceRead(page), takes, warnings, rebuild, dryRun, read.hasBegin, result)) return [];
  if (takes.length === 0) return [];
  result.pagesWithTakes++;
  return takes;
}

export const TAKES_REEXTRACT_INTENT = 'managed_maintenance_takes_reextract';

/** The page's takes reconcile as it stands: what a write would prune, rebuild and upsert. */
async function plannedTakes(db: BrainEngine, page: { id: number; slug: string; source_id: string }, read: StreamedTakes, rebuild: boolean) {
  const { takes, warnings } = read.parsed;
  const { rows } = buildTakeRows(takes.map(t => takesPreparation.toCanonicalBatchInput(page.id, t)));
  const stored = await db.executeRaw<{ row_num: number; claim: string; kind: string; holder: string; weight: number | string; since_date: string | null;
    until_date: string | null; source: string | null; superseded_by: number | null; active: boolean }>(
    'SELECT row_num, claim, kind, holder, weight, since_date, until_date, source, superseded_by, active FROM takes WHERE page_id = $1', [page.id]);
  const byRow = new Map(stored.map(r => [Number(r.row_num), r]));
  const kept = new Set((read.hasBegin ? await unlistedPromotedTakes(db, page, takes) : []).map(t => t.row_num));
  const owned = stored.filter(r => !kept.has(Number(r.row_num)));
  const prunes = warnings.length === 0 && read.hasBegin && owned.some(r => !takes.some(t => t.rowNum === Number(r.row_num)));
  const diverged = rebuild && owned.some(r => !takes.some(t => t.rowNum === Number(r.row_num) && t.claim === r.claim));
  const upserts = rows.some(row => {
    const s = byRow.get(row.row_num);
    return !s || s.claim !== row.claim || s.kind !== row.kind || s.holder !== row.holder
      || Math.abs(Number(s.weight) - row.weight) > 1e-4 || (s.since_date ?? null) !== row.since_date || (s.until_date ?? null) !== row.until_date
      || (s.source ?? null) !== row.source || (s.superseded_by == null ? null : Number(s.superseded_by)) !== row.superseded_by || s.active !== row.active;
  });
  return { changed: prunes || diverged || upserts, takes };
}

/**
 * Managed brains guard `takes` (#5728): each page that needs a change
 * publishes a database-only `managed_maintenance_takes_reextract` request
 * bound to its revision, and its preparer reconciles the page against the
 * text read under the page lock. Rows carry the `superseded_by` the
 * canonical publication projects (the shared
 * `takesPreparation.toCanonicalBatchInput`), so a page it already projected
 * keeps the same values and admits nothing. Resolution columns stay
 * untouched unless the claim changed, as on the unmanaged path: some
 * resolutions live only in the database.
 */
async function reextractCoordinated(
  engine: BrainEngine,
  authorityFor: (sourceId: string) => Promise<MaintenanceAuthority>,
  slug: string,
  sourceId: string,
  rebuild: boolean,
  result: ExtractTakesResult,
): Promise<void> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  const [page] = await engine.executeRaw<TakesPage>(
    `SELECT ${TAKES_PAGE_COLUMNS} FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'pages')}`, [sourceId, slug]);
  if (!snapshot || !page || Number(page.id) !== snapshot.page.id) return;
  const read = await readPageTakes(engine, page);
  const plan = await plannedTakes(engine, page, read, rebuild);
  if (!plan.changed) {
    recordTakesWarnings(slug, read.parsed.warnings, result);
    if (plan.takes.length) result.pagesWithTakes++;
    return;
  }
  const authority = await authorityFor(sourceId);
  for (let attempt = 0; ; attempt++) {
    const h = digest(['extract-takes-db-v1', authority.writer.sourceIncarnation, sourceId, slug, snapshot.revision, rebuild, attempt]);
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    try {
      const receipt = await submitDatabaseMaintenanceIntent(engine, authority, slug,
        { kind: TAKES_REEXTRACT_INTENT, expected_revision: snapshot.revision, rebuild }, requestId);
      result.takesUpserted += Number(receipt.takes_upserted ?? 0);
      const gate = receipt.write_gate as GateTally | undefined;
      if (gate) { const t = result.writeGate ??= emptyGateTally(); t.flagged += gate.flagged; t.held += gate.held; t.rejected += gate.rejected; }
      if (receipt.with_takes === true) result.pagesWithTakes++;
      recordTakesWarnings(slug, Array.isArray(receipt.warnings) ? receipt.warnings.map(String) : [], result);
      return;
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed', 'write_pending'].includes(error.code)) {
        result.warnings.push(`${slug}: TAKES_REEXTRACT_DEFERRED: the page changed or its request is still pending (${error.code}); rerun to extract it`);
        return;
      }
      throw error;
    }
  }
}

function recordTakesWarnings(slug: string, warnings: string[], result: ExtractTakesResult): void {
  for (const w of warnings) {
    result.warnings.push(`${slug}: ${w}`);
    if (w.startsWith('TAKES_HOLDER_INVALID')) result.failedFiles.push({ path: slug, error: w });
  }
}

/** Preparer for `managed_maintenance_takes_reextract`: reconciles one page's takes under its key. */
export async function prepareTakesReextract(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!snapshot || snapshot.page.id !== Number(row.page_id)) {
    throw opError('page_identity_changed', 'The page was deleted or replaced before its takes were extracted.',
      `Page ${row.slug} in source ${row.source_id} changed before request ${row.request_id} ran, so its takes index was left as it was. Run gbrain extract takes --source db again; it reads the current page.`);
  }
  await authorizeWrite(engine, row.authority, 'submit_job', row.slug);
  const rebuild = (row.intent as { rebuild?: unknown } | null)?.rebuild === true;
  // A segmented body is read here, at the observed revision, never inside the publication.
  const segmented = isSegmentedPage(snapshot.page) ? await readPageTakes(engine, snapshot.page as TakesPage) : null;
  return { observedRevision: snapshot.revision, noop: true,
    validate: async tx => { await authorizeWrite(tx, row.authority, 'submit_job', row.slug); },
    apply: async tx => {
      const [page] = await tx.executeRaw<TakesPage>(
        `SELECT ${TAKES_PAGE_COLUMNS} FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'pages')}`, [row.source_id, row.slug]);
      const local: ExtractTakesResult = { pagesScanned: 0, pagesWithTakes: 0, takesUpserted: 0, warnings: [], failedFiles: [] };
      const read = page && (isSegmentedPage(page) ? segmented : await readPageTakes(tx, page));
      const takes = page && read ? await reconcilePageTakes(tx, true, page, read, row.slug, rebuild, false, local) : [];
      const upserted = takes.length ? await upsertProjectedTakes(tx, takes.map(t => takesPreparation.toCanonicalBatchInput(page!.id, t)), local, tx) : 0;
      return { status: 'completed', takes_upserted: upserted, with_takes: local.pagesWithTakes > 0, ...(local.writeGate ? { write_gate: local.writeGate } : {}),
        warnings: local.warnings.map(w => w.slice(row.slug.length + 2)) };
    } };
}

/** Single-entry dispatch for `gbrain extract takes` and the v0_28_0 orchestrator. */
export async function extractTakes(
  engine: BrainEngine,
  opts: ExtractTakesOpts,
): Promise<ExtractTakesResult> {
  const source = opts.source ?? (opts.repoPath ? 'fs' : 'db');
  if (source === 'fs') {
    if (!opts.repoPath) throw new Error('extractTakes: source=fs requires repoPath');
    return extractTakesFromFs(engine, {
      repoPath: opts.repoPath,
      slugs: opts.slugs,
      dryRun: opts.dryRun,
      rebuild: opts.rebuild,
    });
  }
  return extractTakesFromDb(engine, {
    slugs: opts.slugs,
    dryRun: opts.dryRun,
    rebuild: opts.rebuild,
    sourceId: opts.sourceId,
  });
}

/** Re-export so callers don't have to import from the relative path. */
export { join, relative };
