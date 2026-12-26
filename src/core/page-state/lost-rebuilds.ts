/**
 * #13556: before queuePageProjectionJob unsealed the page it queued, any later update of that page's row deleted the
 * job, so the page kept the chunks made before a fence row's tier changed. This scan finds those pages and queues them
 * again under LOST_REBUILD; the ordinary rebuild does the rest. It reads and queues, calls no provider, and keeps every
 * vector whose chunk text stands.
 *
 * It walks `pages` by id in windows of SCAN_WINDOW, each its own short read, and takes a page's guard only to queue it.
 * The position is stored after every window, so a run stopped anywhere continues there. A brain is scanned twice, the
 * second time at least RESCAN_AFTER_MS after the first ended: a process of an older version still running after the
 * upgrade can lose a rebuild behind the first scan. Pages stored in segments have a scan of their own, with its own
 * position: an earlier version may have finished the other one without them.
 */
import type { BrainEngine } from '../engine.ts';
import { chunkFenceMarker, FENCE_TRUST_ORIGIN, loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { markedFenceChunkTexts } from '../markdown-chunks.ts';
import { chunkGenerationFilter, currentTextProjectionFilter } from '../search/safe-chunks.ts';
import { trustRankSql } from '../trust/tier.ts';
import { isQuarantined } from '../quarantine.ts';
import { yieldToEventLoop } from '../persistence/journal.ts';
import { factsMarkersStale } from '../page-body/fence-refresh.ts';
import { queuePageProjection } from './projections.ts';

export const LOST_REBUILD = 'lost_rebuild';
export const LOST_REBUILD_SCAN_KEY = 'projections.lost_rebuild_scan';
export const LOST_SEGMENTED_REBUILD_SCAN_KEY = 'projections.lost_segmented_rebuild_scan';
export const RESCAN_AFTER_MS = 24 * 60 * 60 * 1000;
const SCANS = 2;
const SCAN_WINDOW = 500;

export interface LostRebuildScan { scans: number; after: number; ended_at: string | null; queued: number }

export async function readLostRebuildScan(engine: Pick<BrainEngine, 'getConfig'>, segmented = false): Promise<LostRebuildScan> {
  try {
    const stored = JSON.parse(await (segmented ? engine.getConfig(LOST_SEGMENTED_REBUILD_SCAN_KEY) : engine.getConfig(LOST_REBUILD_SCAN_KEY)) ?? '{}') as Partial<LostRebuildScan>;
    return { scans: Number(stored.scans) || 0, after: Number(stored.after) || 0, ended_at: stored.ended_at ?? null, queued: Number(stored.queued) || 0 };
  } catch { return { scans: 0, after: 0, ended_at: null, queued: 0 }; }
}

const MARKED = `starts_with(c.chunk_text, '[') AND position('${FENCE_TRUST_ORIGIN}' IN left(c.chunk_text, 100)) > 0`;
/** OFFSET 0: each probe reads one page's rows by key; without it the planner hashes the whole facts and chunks tables for every window. */
const fenceRow = (filter = 'TRUE') => `EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL AND ${filter} OFFSET 0)`;
const SCANNED = `p.deleted_at IS NULL AND p.page_kind = 'markdown' AND ${currentTextProjectionFilter('p')}
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT s.archived)`;
const CANDIDATE = `${SCANNED} AND p.body_storage IS DISTINCT FROM 'segmented'
  AND CASE WHEN ${fenceRow()} THEN ${fenceRow(`${trustRankSql('f.trust_tier')} < ${trustRankSql('p.trust_tier')}`)}
    OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id AND ${chunkGenerationFilter('p', 'c')} AND ${MARKED} OFFSET 0) ELSE false END`;
const windowSql = (candidate: string) => `SELECT p.id, p.source_id, p.slug, (${candidate}) AS candidate FROM pages p WHERE p.id > $1 ORDER BY p.id LIMIT ${SCAN_WINDOW}`;
export const LOST_REBUILD_WINDOW_SQL = windowSql(CANDIDATE);
const SEGMENTED_WINDOW_SQL = windowSql(`${SCANNED} AND p.body_storage = 'segmented' AND ${fenceRow()}`);

async function lostItsRebuild(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const page = (await engine.readPageSnapshot(slug, { sourceId }))?.page;
  if (!page || page.deleted_at || isQuarantined(page.frontmatter)) return false;
  const body = { compiled_truth: page.compiled_truth ?? '', timeline: page.timeline ?? '' };
  const expected = markedFenceChunkTexts(body, await loadFenceChunkOverlay(engine, { sourceId, slug, ...body }));
  const stored = (await engine.getChunks(slug, { sourceId, includeUnsealed: true })).map(chunk => chunk.chunk_text).filter(chunkFenceMarker);
  return JSON.stringify([...expected].sort()) !== JSON.stringify([...stored].sort());
}

interface Scan { key: string; window: string; lost: (page: { id: number; source_id: string; slug: string }) => Promise<boolean> }
type ScanOpts = { budgetMs?: number; stop?: () => boolean; now?: () => number };

/**
 * Continues both scans until they end, `budgetMs` has passed or `stop` says so, and returns how many pages it queued.
 * A brain whose scans are done answers from two config reads.
 */
export async function queueLostRebuilds(engine: BrainEngine, opts: ScanOpts = {}): Promise<{ queued: number; done: boolean }> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const spent = () => opts.stop?.() === true || (opts.budgetMs !== undefined && now() - startedAt >= opts.budgetMs);
  const inline = await continueScan(engine, { key: LOST_REBUILD_SCAN_KEY, window: LOST_REBUILD_WINDOW_SQL, lost: page => lostItsRebuild(engine, page.source_id, page.slug) }, startedAt, now, spent);
  if (!inline.done) return inline;
  const segmented = await continueScan(engine, { key: LOST_SEGMENTED_REBUILD_SCAN_KEY, window: SEGMENTED_WINDOW_SQL, lost: page => factsMarkersStale(engine, Number(page.id)) }, startedAt, now, spent);
  return { queued: inline.queued + segmented.queued, done: segmented.done };
}

async function continueScan(engine: BrainEngine, scan: Scan, startedAt: number, now: () => number, spent: () => boolean): Promise<{ queued: number; done: boolean }> {
  const state = await readLostRebuildScan(engine, scan.key === LOST_SEGMENTED_REBUILD_SCAN_KEY);
  if (state.scans >= SCANS) return { queued: 0, done: true };
  if (state.after === 0 && state.ended_at && startedAt - Date.parse(state.ended_at) < RESCAN_AFTER_MS) return { queued: 0, done: true };
  const save = () => engine.setConfig(scan.key, JSON.stringify(state));
  let queued = 0;
  do {
    const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string; candidate: boolean }>(
      scan.window, [state.after]);
    for (const row of rows) {
      if (row.candidate) {
        if (spent()) { await save(); return { queued, done: false }; }
        if (await scan.lost(row)) {
          await engine.transaction(async tx => {
            await tx.lockPageKeys([{ sourceId: row.source_id, slug: row.slug }]);
            await queuePageProjection(tx, row.source_id, row.slug, LOST_REBUILD);
          });
          queued++;
          state.queued++;
        }
      }
      state.after = Number(row.id);
    }
    if (rows.length < SCAN_WINDOW) {
      Object.assign(state, { scans: state.scans + 1, after: 0, ended_at: new Date(now()).toISOString() });
      await save();
      return { queued, done: true };
    }
    await save();
    await yieldToEventLoop();
  } while (!spent());
  return { queued, done: false };
}
