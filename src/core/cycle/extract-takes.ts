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
 * indexed row whose (row_num, claim) left the page's fence, so a row the
 * index and the fence disagree on is re-inserted fresh, while a row whose
 * claim is unchanged keeps its resolution and vector (#5167). Without
 * rebuild, ON CONFLICT (page_id, row_num) DO UPDATE keeps the table in sync
 * incrementally.
 * #13212: a take the fence never held (one `consolidate` promoted) did not
 * leave it. It is kept and counted in `takesKept`; when a fence row has its
 * number, the row takes the number and the take moves to a free one with its id.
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
import type { ParsedTake, ParseResult } from '../takes-fence.ts';
import { parseMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { StreamedTakes } from '../page-body/segment-takes.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { walkEngineMarkdownFiles } from '../../commands/extract-tree.ts';
import { takesPreparation } from '../takes-write.ts';
import { withWriteTrust } from '../persistence/context.ts';
import { derivedWriteTrust, recordTaintEdges } from '../trust/taint.ts';
import { storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { contestHeldRows, guardTakeRows, heldRows, type HeldChange } from '../trust/fence-guard.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideTakeWrite, recordFlaggedRow } from '../write-gate-store.ts';
import { buildTakeRows, sanitizeForJsonb } from '../batch-rows.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { publishFenceGeneration, readFenceBlocks, takeRowIdentity, TAKE_FENCE_KIND, type FenceRead } from '../generations/fence.ts';
import { takeFenceItems, takeItem, takePreimages } from '../generations/adapters/take-rows.ts';
import { fenceTakeIdentity, highestTakeNumber, joinTakesSections, STORED_TAKE_COLUMNS, takesFenceHeld, takesSections, type StoredTakeRef } from '../generations/fence-evidence.ts';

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
  /** db path: told of each renumbered take once its page is stored, so a run that fails later has still named it. */
  onMoved?: (move: MovedTake) => void;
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
  /** #13212: stored takes the pages' fences do not list and never held; they were kept. Present only when there are any. */
  takesKept?: number;
  /** #13212: the kept takes that gave their row number to a fence row, and the numbers they have now. */
  takesMoved?: MovedTake[];
  /** #5575 B3: new rows the write gate flagged, held or rejected; present only when it did any. */
  writeGate?: GateTally;
}

export interface MovedTake { source_id: string; slug: string; from: number; to: number }

/** What the person running a reconcile is told about a renumbered take: a command or a note that still has the old number means the fence row now. */
export const movedTakeLine = ({ source_id, slug, from, to }: MovedTake) => `Take #${from} of ${slug}${source_id === 'default' ? '' : ` (source ${source_id})`} is now take #${to}: it is stored only in the database and a fence row has number ${from}. `
  + `Anything that still says #${from} now means that row.`;

/**
 * Resolve a slug to its DB page_id. Returns null when no row exists for
 * that slug (e.g. file on disk that hasn't been imported yet).
 */
async function getPageIdForSlug(engine: BrainEngine, slug: string, sourceId: string): Promise<{ id: number; quarantined: boolean } | null> {
  const rows = await engine.executeRaw<{ id: number; quarantined: boolean | null }>(
    `SELECT id, frontmatter ? $3 AS quarantined FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL LIMIT 1`,
    [slug, sourceId, QUARANTINE_KEY],
  );
  return rows[0] ? { id: rows[0].id, quarantined: rows[0].quarantined === true } : null;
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
async function unheldTakes(db: BrainEngine, pageId: number, candidates: number[], change: HeldChange): Promise<number[]> {
  if (!candidates.length) return [];
  const page = await reconcileTier(db, pageId);
  const held = page ? await heldRows(db, 'takes', candidates, { writer: page.tier, pending: true }) : new Map();
  if (page && held.size) await contestHeldRows(db, { sourceId: page.sourceId, slug: page.slug, table: 'takes', proposer: 'takes_reextract', writer: page.tier,
    rows: [...held].map(([id, tier]) => ({ id, tier, change })) });
  return candidates.filter(id => !held.has(id));
}

/**
 * #13212: the stored takes the fence does not list as they are: `left` once were in it, `kept` never were. `moves` gives
 * each kept take whose number a fence row has a free number. A take more trusted than the page is not moved: it keeps its
 * number, and the write guard leaves the fence row unwritten and asks the owner.
 */
async function unlistedTakes(db: BrainEngine, page: { id: number; slug: string; source_id: string }, stored: readonly StoredTakeRef[], { takes, reservedRowNums }: ParseResult) {
  const listed = new Map(takes.map(t => [t.rowNum, fenceTakeIdentity(t)]));
  const rows = stored.filter(row => listed.get(Number(row.row_num)) !== takeRowIdentity(row));
  const held = await takesFenceHeld(db, { sourceId: page.source_id, slug: page.slug, rows, reserved: new Set(reservedRowNums) });
  const kept = rows.filter(row => !held.has(Number(row.id)));
  let clashing = kept.filter(row => listed.has(Number(row.row_num)));
  if (clashing.length) {
    const trusted = await heldRows(db, 'takes', clashing.map(row => Number(row.id)), { writer: (await reconcileTier(db, page.id))?.tier, pending: true });
    clashing = clashing.filter(row => !trusted.has(Number(row.id)));
  }
  let last = clashing.length ? Math.max(await highestTakeNumber(db, page), ...listed.keys(), ...reservedRowNums) : 0;
  return { left: rows.filter(row => held.has(Number(row.id))), kept, moves: clashing.map(row => ({ id: Number(row.id), from: Number(row.row_num), to: ++last })) };
}

/**
 * Renumbers takes of one page; the rows that name a take by its number (synthesis evidence, a kept take it replaced) follow
 * it. The move stamps `updated_at`, so a body replaced before it that listed a take like it at the new number is no evidence.
 */
async function moveTakes(tx: BrainEngine, pageId: number, moves: ReadonlyArray<{ id: number; from: number; to: number }>, kept: readonly number[]): Promise<void> {
  await tx.executeRaw(`WITH m AS (SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS m(id bigint, "from" integer, "to" integer)),
      cited AS (UPDATE synthesis_evidence e SET take_row_num = m."to" FROM m WHERE e.take_page_id = $1 AND e.take_row_num = m."from")
    UPDATE takes t SET updated_at = clock_timestamp(), row_num = COALESCE((SELECT m."to" FROM m WHERE m.id = t.id), t.row_num),
        superseded_by = COALESCE((SELECT m."to" FROM m WHERE m."from" = t.superseded_by), t.superseded_by)
      WHERE t.page_id = $1 AND t.id = ANY($3::bigint[]) AND (t.id IN (SELECT id FROM m) OR t.superseded_by IN (SELECT "from" FROM m))`,
  [pageId, JSON.stringify(moves), [...kept]]);
}

/**
 * Remove takes whose rows left the page's fence (and, under rebuild, rows whose claim diverged; rows that still match keep
 * resolution and vector). A take the fence never held did not leave it and is kept (#13212). Only a fence that parsed
 * cleanly is authoritative (a skipped malformed row is not a deletion), and a page without a takes marker keeps whatever
 * the index holds. GBRA-161 PR 2: the deletions, and the takes the upsert will replace at their row number (B-19), go
 * through the take generation first, which records each full row; a fence that is not read whole (a marker only in code, a
 * segmented page) holds and nothing is deleted or upserted. Returns the takes to upsert, none when held. The caller
 * upserts them in the same transaction: it holds the page row, so no take is stored on the page in between.
 */
async function reconcileTakesGeneration(tx: BrainEngine, page: { id: number; slug: string; source_id: string }, read: FenceRead, parsed: ParseResult,
  rebuild: boolean, dryRun: boolean, hasBegin: boolean, result: ExtractTakesResult): Promise<ParsedTake[]> {
  const { takes, warnings } = parsed;
  if (!dryRun) await lockPage(tx, page.id);
  const stored = hasBegin ? await tx.executeRaw<StoredTakeRef>(`SELECT ${STORED_TAKE_COLUMNS} FROM takes WHERE page_id = $1`, [page.id]) : [];
  const { left, kept, moves } = await unlistedTakes(tx, page, stored, parsed);
  if (kept.length) result.takesKept = (result.takesKept ?? 0) + kept.length;
  const move = async () => {
    if (!moves.length) return;
    (result.takesMoved ??= []).push(...moves.map(({ from, to }) => ({ source_id: page.source_id, slug: page.slug, from, to })));
    if (!dryRun) await moveTakes(tx, page.id, moves, kept.map(row => Number(row.id)));
  };
  if (dryRun || warnings.length > 0) { await move(); return takes; }
  const claims = new Map(takes.map(t => [t.rowNum, sanitizeForJsonb(t.claim)]));
  const gone = left.filter(row => !claims.has(Number(row.row_num))), replaced = left.filter(row => claims.has(Number(row.row_num)) && claims.get(Number(row.row_num)) !== row.claim);
  const ids = [...await unheldTakes(tx, page.id, gone.map(row => Number(row.id)), 'removed'), ...(rebuild ? await unheldTakes(tx, page.id, replaced.map(row => Number(row.id)), 'replaced') : [])];
  const before = await takePreimages(tx, page.id, ids, takes), moved = new Set(moves.map(m => m.id));
  const outcome = await publishFenceGeneration(tx, { kind: TAKE_FENCE_KIND, sourceId: page.source_id, slug: page.slug, read, items: takeFenceItems(takes),
    retire: before.gone.map(row => takeItem(row)), overwrite: before.replaced.filter(row => !moved.has(Number(row.id))).map(row => takeItem(row, takeFenceItems(takes.filter(t => t.rowNum === Number(row.row_num)))[0]?.key)),
    writer: 'extract_takes' });
  if (outcome.state === 'held') {
    result.warnings.push(`${page.slug}: TAKES_FENCE_HELD: ${outcome.reason}: the page's takes fence is ${read.state}, so its ${ids.length} take row(s) were kept and nothing was upserted; `
      + 'gbrain doctor --only generation_held names the user\'s choice (restore the fence or write an empty one)');
    return [];
  }
  await move();
  if (ids.length) await tx.executeRaw('DELETE FROM takes WHERE id = ANY($1::bigint[])', [ids]);
  return takes;
}

/** What a takes reconcile read of the page's fence: segmented bodies are never read whole here (fence.ts). */
function takesFenceRead(page: { body_storage?: BodyStorage | null; compiled_truth: string | null; timeline: string | null }): FenceRead {
  return isSegmentedPage(page) ? { state: 'segmented' } : readFenceBlocks(page, 'takes');
}

/**
 * #5575 I2/B3: takes rows restate their page's fence (no model), so each row
 * takes its page's tier capped at operator_curated (a projection) and passes
 * the write gate at that tier (an owner page never runs it).
 */
async function upsertProjectedTakes(db: BrainEngine, rows: TakeBatchInput[], result: ExtractTakesResult): Promise<number> {
  if (!rows.length) return 0;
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
    upserted += await withWriteTrust(db, trust, () => write(db));
  }
  if (tally.flagged || tally.held || tally.rejected) result.writeGate = tally;
  return upserted;
}

/** Reconciles one page's takes and upserts its fence rows, in the caller's transaction. Returns how many were upserted, null when there was nothing to upsert. */
async function writePageTakes(tx: BrainEngine, page: { id: number; slug: string; source_id: string }, read: FenceRead, parsed: ParseResult,
  rebuild: boolean, dryRun: boolean, hasBegin: boolean, result: ExtractTakesResult): Promise<number | null> {
  const takes = await reconcileTakesGeneration(tx, page, read, parsed, rebuild, dryRun, hasBegin, result);
  if (!takes.length) return null;
  return dryRun ? takes.length : upsertProjectedTakes(tx, takes.map(t => takesPreparation.toCanonicalBatchInput(page.id, t)), result);
}

/** Holds the page row until the transaction ends, so no other write changes the page or numbers a take of it in between. */
const lockPage = (tx: BrainEngine, pageId: number) => tx.executeRaw('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [pageId]);

const inPageTransaction = <T>(engine: BrainEngine, dryRun: boolean, run: (tx: BrainEngine) => Promise<T>): Promise<T> => dryRun ? run(engine) : maintenanceTransaction(engine, run);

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

  for (const { path, relPath } of files) {
    const slug = relPath.replace(/\.md$/, '').split(sep).join('/');
    if (slugFilter && !slugFilter.has(slug)) continue;
    result.pagesScanned++;

    let sections: ReturnType<typeof parseMarkdown> & { id: number; slug: string; source_id: string };
    try {
      sections = { ...parseMarkdown(readFileSync(path, 'utf-8')), id: 0, slug, source_id: sourceId };
    } catch (e) {
      result.warnings.push(`TAKES_FILE_READ_FAILED: ${relPath}: ${(e as Error).message}`);
      continue;
    }

    const { parsed, hasBegin } = joinTakesSections(await takesSections(engine, sections)), { takes, warnings } = parsed;
    if (warnings.length) {
      for (const w of warnings) {
        result.warnings.push(`${slug}: ${w}`);
        if (w.startsWith('TAKES_HOLDER_INVALID')) {
          result.failedFiles.push({ path: relPath, error: w });
        }
      }
    }
    if (takes.length === 0 && !hasBegin) continue;

    const page = await getPageIdForSlug(engine, slug, sourceId);
    if (page === null) {
      if (takes.length > 0) result.warnings.push(`TAKES_PAGE_NOT_IN_DB: slug=${slug} has takes fence but no page row; run 'gbrain sync' first`);
      continue;
    }
    // #6259: the stored page decides (the gate stamps quarantine on it); a quarantined page projects no takes.
    if (page.quarantined) continue;
    const target = { id: page.id, slug, source_id: sourceId }, read = readFenceBlocks(sections, 'takes');
    const count = await inPageTransaction(engine, dryRun, tx => writePageTakes(tx, target, read, parsed, opts.rebuild === true, dryRun, hasBegin, result));
    if (count === null) continue;
    result.pagesWithTakes++;
    result.takesUpserted += count;
  }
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
  opts: { slugs?: string[]; dryRun?: boolean; rebuild?: boolean; sourceId?: string; onMoved?: (move: MovedTake) => void } = {},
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
  const coordinated = !dryRun && await managedPersistenceEnabled(engine);
  const covered = dryRun || coordinated ? new Set<string>() : new Set(await coveredSources(engine));
  const authorities = new Map<string, Promise<MaintenanceAuthority>>();
  const authorityFor = (sourceId: string) => {
    if (!authorities.has(sourceId)) authorities.set(sourceId, maintenancePreflight(engine, sourceId).then(a => a!));
    return authorities.get(sourceId)!;
  };

  let told = 0;
  const tellMoves = () => { for (const move of result.takesMoved?.slice(told) ?? []) { told++; opts.onMoved?.(move); } };
  for (const { slug, source_id } of refs) {
    tellMoves();
    result.pagesScanned++;
    const page = await engine.getPage(slug, { sourceId: source_id });
    if (!page) continue;
    // #6259: a quarantined page projects no takes (its existing rows are left as they are).
    if (isQuarantined(page.frontmatter as Record<string, unknown> | null)) continue;
    if (coordinated) {
      // A page with no takes marker at all yields no prune, no upsert and no
      // warning; near-miss and unbalanced markers still reach the parser.
      if ((await readPageTakes(engine, page)).hasMarker) await reextractCoordinated(engine, authorityFor, slug, source_id, rebuild, result);
      continue;
    }
    // Read again under the lock, so a take another write adds to the section meanwhile does not read as removed.
    const reconcile = async (tx: BrainEngine): Promise<number> => {
      if (!dryRun) await lockPage(tx, page.id);
      const current = dryRun ? page : await tx.getPage(slug, { sourceId: source_id });
      return current && current.id === page.id && !isQuarantined(current.frontmatter as Record<string, unknown> | null) ? reconcilePageTakes(tx, current, await readPageTakes(tx, current), slug, rebuild, dryRun, result) : 0;
    };
    if (covered.has(source_id)) {
      await withUnmanagedBeliefs(engine, source_id, [slug], 'takes_reextract', run => maintenanceTransaction(engine, tx => run(tx, async () => {
        result.takesUpserted += await reconcile(tx);
      })));
      continue;
    }
    result.takesUpserted += await inPageTransaction(engine, dryRun, reconcile);
  }
  tellMoves();
  return result;
}

type TakesPage = { id: number; slug: string; source_id: string; body_storage?: BodyStorage | null; compiled_truth: string | null; timeline: string | null };
const TAKES_PAGE_COLUMNS = 'id, slug, source_id, body_storage, compiled_truth, timeline';

const readPageTakes = async (engine: BrainEngine, page: TakesPage): Promise<StreamedTakes> => joinTakesSections(await takesSections(engine, page));

/**
 * Record one page's takes warnings, then write its takes (writePageTakes). Returns how many it upserted.
 */
async function reconcilePageTakes(
  tx: BrainEngine,
  page: TakesPage,
  read: StreamedTakes,
  slug: string,
  rebuild: boolean,
  dryRun: boolean,
  result: ExtractTakesResult,
): Promise<number> {
  for (const w of read.parsed.warnings) {
    result.warnings.push(`${slug}: ${w}`);
    if (w.startsWith('TAKES_HOLDER_INVALID')) {
      // DB-source path: no on-disk file path, use slug as the failedFiles
      // identifier. recordSyncFailures' dedup-by-(path, commit, error)
      // works the same against slug-shaped paths.
      result.failedFiles.push({ path: slug, error: w });
    }
  }
  const count = await writePageTakes(tx, page, takesFenceRead(page), read.parsed, rebuild, dryRun, read.hasBegin, result);
  if (count !== null) result.pagesWithTakes++;
  return count ?? 0;
}

export const TAKES_REEXTRACT_INTENT = 'managed_maintenance_takes_reextract';

/** The page's takes reconcile as it stands: what a write would prune, rebuild and upsert. */
async function plannedTakes(db: BrainEngine, page: { id: number; slug: string; source_id: string }, read: StreamedTakes, rebuild: boolean) {
  const { takes, warnings } = read.parsed;
  const stored = await db.executeRaw<StoredTakeRef & { weight: number | string; since_date: string | null;
    until_date: string | null; source: string | null; superseded_by: number | null; active: boolean }>(
    `SELECT ${STORED_TAKE_COLUMNS}, weight, since_date, until_date, source, superseded_by, active FROM takes WHERE page_id = $1`, [page.id]);
  const { left, kept } = await unlistedTakes(db, page, read.hasBegin ? stored : [], read.parsed);
  const { rows } = buildTakeRows(takes.map(t => takesPreparation.toCanonicalBatchInput(page.id, t)));
  const byRow = new Map(stored.map(r => [Number(r.row_num), r]));
  const claims = new Map(rows.map(row => [row.row_num, row.claim]));
  const prunes = warnings.length === 0 && left.some(row => !claims.has(Number(row.row_num)) || (rebuild && claims.get(Number(row.row_num)) !== row.claim));
  const upserts = rows.some(row => {
    const s = byRow.get(row.row_num);
    return !s || s.claim !== row.claim || s.kind !== row.kind || s.holder !== row.holder
      || Math.abs(Number(s.weight) - row.weight) > 1e-4 || (s.since_date ?? null) !== row.since_date || (s.until_date ?? null) !== row.until_date
      || (s.source ?? null) !== row.source || (s.superseded_by == null ? null : Number(s.superseded_by)) !== row.superseded_by || s.active !== row.active;
  });
  return { changed: prunes || upserts, takes, kept: kept.length };
}

/**
 * Managed brains guard `takes` (#5728): each page that needs a change
 * publishes a database-only `managed_maintenance_takes_reextract` request
 * bound to its revision, and its preparer reconciles the page against the
 * text read under the page lock. Rows carry the `superseded_by` the
 * canonical publication projects (the shared
 * `takesPreparation.toCanonicalBatchInput`), so a page it already projected
 * keeps the same values and admits nothing. Resolution columns stay
 * untouched, as on the unmanaged path: some resolutions live only in the
 * database.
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
    `SELECT ${TAKES_PAGE_COLUMNS} FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [sourceId, slug]);
  if (!snapshot || !page || Number(page.id) !== snapshot.page.id) return;
  const read = await readPageTakes(engine, page);
  const plan = await plannedTakes(engine, page, read, rebuild);
  if (!plan.changed) {
    recordTakesWarnings(slug, read.parsed.warnings, result);
    if (plan.takes.length) result.pagesWithTakes++;
    if (plan.kept) result.takesKept = (result.takesKept ?? 0) + plan.kept;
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
      if (receipt.takes_kept) result.takesKept = (result.takesKept ?? 0) + Number(receipt.takes_kept);
      if (receipt.takes_moved) (result.takesMoved ??= []).push(...receipt.takes_moved as MovedTake[]);
      recordTakesWarnings(slug, Array.isArray(receipt.warnings) ? receipt.warnings.map(String) : [], result);
      return;
    } catch (error) {
      if (error instanceof OperationError && ['revision_conflict', 'page_not_found', 'page_identity_changed', 'write_pending'].includes(error.code)) {
        result.warnings.push(`${slug}: TAKES_REEXTRACT_DEFERRED: the page changed or its request is still pending (${error.code}); rerun to extract it`
          + (error.code === 'write_pending' ? `. Its request ${requestId} can still finish on its own: gbrain write-request ${requestId} --json shows the result, with any take it renumbered under takes_moved` : ''));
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
        `SELECT ${TAKES_PAGE_COLUMNS} FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [row.source_id, row.slug]);
      const local: ExtractTakesResult = { pagesScanned: 0, pagesWithTakes: 0, takesUpserted: 0, warnings: [], failedFiles: [] };
      const read = page && (isSegmentedPage(page) ? segmented : await readPageTakes(tx, page));
      const upserted = page && read ? await reconcilePageTakes(tx, page, read, row.slug, rebuild, false, local) : 0;
      return { status: 'completed', takes_upserted: upserted, with_takes: local.pagesWithTakes > 0, ...(local.takesKept ? { takes_kept: local.takesKept } : {}), ...(local.takesMoved ? { takes_moved: local.takesMoved } : {}), ...(local.writeGate ? { write_gate: local.writeGate } : {}),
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
    onMoved: opts.onMoved,
  });
}

/** Re-export so callers don't have to import from the relative path. */
export { join, relative };
