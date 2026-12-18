/**
 * #8358: link drift, the operator repair for edges an older extractor typed.
 *
 * A fix to link inference (a type rule, an edge direction, a newly resolvable reference) reaches a page only when
 * the page is extracted again. The extractor watermark (LINK_EXTRACTOR_VERSION_TS) is not moved for such fixes,
 * because a move re-extracts every page of every brain; so pages extracted before a fix keep the edges the old code
 * derived until they are next edited.
 *
 * The preview is read-only: for one window of a source's live pages (slug keyset) it prepares each page's automatic
 * links with the current extractor, exactly as put_page and `extract --stale` prepare them, and compares them with
 * the stored derived links the way a preserving publication does (derived-links.ts previewDerivedLinkChanges). A page
 * whose stored set differs is listed with the edges a re-extraction would add and remove, paired as retyped or
 * reversed where the endpoints match. Pages already stale for extraction (staleForExtractionSql: never extracted,
 * edited since, older than the watermark, or holding a wanted link whose page now exists) are only counted as
 * pending: `gbrain extract --stale` and the cycle re-derive them anyway. The digest covers the listed pages, their
 * revisions and their changes.
 *
 * Apply re-runs the same preview and refuses unless its digest equals the one the operator confirmed, then
 * re-extracts exactly the listed pages on the managed extraction path (links-maintenance.ts), which re-prepares each
 * page under its guards and publishes only if the page revision did not move. Nothing runs on upgrade.
 *
 * Not covered: `mentions` edges (the mention pass; `gbrain extract --by-mention --rebuild` reconciles them), the
 * links fence (authored, not inferred), quarantined pages (never extracted) and pages whose preparation cannot read
 * its settings (counted as skipped).
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { previewDerivedLinkChanges } from './derived-links.ts';
import { isQuarantined } from './quarantine.ts';
import { staleAmongStatement } from './engine-sql/pages.ts';
import { effectiveLinkExtractorWatermark } from './link-extraction-watermark.ts';
import { preparationConfigView } from './persistence/config-snapshot.ts';
import { prepareAutomaticLinks } from './persistence/links-preparation.ts';
import { extractManagedStaleLinks } from './persistence/links-maintenance.ts';

export const LINK_DRIFT_DEFAULT_LIMIT = 200;
export const LINK_DRIFT_MAX_LIMIT = 1000;
/** Edges listed per page and kind in a preview; the totals always count every edge. */
const EDGES_PER_PAGE = 20;

export interface LinkDriftEdge { from: string; to: string; type: string; producer: string; from_source_id: string; to_source_id: string }
export interface LinkDriftPage {
  slug: string;
  revision: string;
  /** Same endpoints and producer, another type: `was` is stored, `now` is what the current extractor derives. */
  retyped: Array<LinkDriftEdge & { was: string }>;
  /** Same type and producer, endpoints swapped: the stored edge points the other way. */
  reversed: LinkDriftEdge[];
  added: LinkDriftEdge[];
  removed: LinkDriftEdge[];
}
export interface LinkDriftPreview {
  source_id: string;
  after_slug: string;
  limit: number;
  scanned: number;
  /** Stale for extraction already: the stale drain re-derives these, so they are not drift. */
  pending: number;
  skipped: number;
  drifted: number;
  totals: { retyped: number; reversed: number; added: number; removed: number };
  pages: LinkDriftPage[];
  /** Pass as --after-slug for the next window; null when the source ends inside this one. */
  next_after_slug: string | null;
  digest: string;
}

interface EdgeLike { from_slug: string; to_slug: string; link_type?: string | null; link_source?: string | null; from_source_id?: string | null; to_source_id?: string | null }

const edge = (row: EdgeLike, sourceId: string): LinkDriftEdge => ({ from: row.from_slug, to: row.to_slug, type: row.link_type ?? '',
  producer: row.link_source ?? 'markdown', from_source_id: row.from_source_id ?? sourceId, to_source_id: row.to_source_id ?? sourceId });
const ends = (e: LinkDriftEdge) => JSON.stringify([e.from_source_id, e.from, e.to_source_id, e.to, e.producer]);
const swapped = (e: LinkDriftEdge) => JSON.stringify([e.to_source_id, e.to, e.from_source_id, e.from, e.producer]);

/** Pairs a page's removals with its additions: same endpoints = retyped, swapped endpoints and type = reversed. */
export function classifyLinkDrift(slug: string, revision: string, add: LinkDriftEdge[], remove: LinkDriftEdge[]): LinkDriftPage {
  const page: LinkDriftPage = { slug, revision, retyped: [], reversed: [], added: [], removed: [] };
  const unpaired = [...add];
  for (const old of remove) {
    const typed = unpaired.findIndex(next => ends(next) === ends(old) && next.type !== old.type);
    if (typed >= 0) { page.retyped.push({ ...unpaired[typed]!, was: old.type }); unpaired.splice(typed, 1); continue; }
    const turned = unpaired.findIndex(next => ends(next) === swapped(old) && next.type === old.type);
    if (turned >= 0) { page.reversed.push(unpaired[turned]!); unpaired.splice(turned, 1); continue; }
    page.removed.push(old);
  }
  page.added = unpaired;
  return page;
}

export function linkDriftDigest(sourceId: string, pages: readonly LinkDriftPage[]): string {
  return createHash('sha256').update(JSON.stringify([sourceId, pages.map(p => [p.slug, p.revision, p.retyped, p.reversed, p.added, p.removed])])).digest('hex');
}

/** Read-only drift report for one slug window of a source. */
export async function previewLinkDrift(engine: BrainEngine, opts: { sourceId: string; limit?: number; afterSlug?: string }): Promise<LinkDriftPreview> {
  const limit = Math.max(1, Math.min(LINK_DRIFT_MAX_LIMIT, Math.floor(opts.limit ?? LINK_DRIFT_DEFAULT_LIMIT)));
  const afterSlug = opts.afterSlug ?? '';
  const settings = await preparationConfigView(engine);
  const listed = await engine.listPages({ sourceId: opts.sourceId, sort: 'slug', ...(afterSlug ? { slugAfter: afterSlug } : {}), limit: limit + 1 });
  const window = listed.slice(0, limit);
  const full: LinkDriftPage[] = [];
  let skipped = 0;
  const stale = staleAmongStatement(window.map(p => Number(p.id)), await effectiveLinkExtractorWatermark(settings));
  const pendingIds = new Set((window.length ? await engine.executeRaw<{ id: number }>(stale.text, stale.params) : []).map(row => Number(row.id)));
  for (const listedPage of window) {
    if (pendingIds.has(Number(listedPage.id))) continue;
    const snapshot = await engine.readPageSnapshot(listedPage.slug, { sourceId: opts.sourceId });
    if (!snapshot || isQuarantined(snapshot.page.frontmatter)) { skipped++; continue; }
    const prepared = await prepareAutomaticLinks(settings, listedPage.slug, snapshot.page, opts.sourceId);
    if (!prepared.rows || !prepared.attendanceComplete) { skipped++; continue; }
    const change = await previewDerivedLinkChanges(engine, { slug: listedPage.slug, sourceId: opts.sourceId, pageId: Number(snapshot.page.id) }, prepared.rows);
    if (!change.add.length && !change.remove.length) continue;
    full.push(classifyLinkDrift(listedPage.slug, snapshot.revision, change.add.map(r => edge(r, opts.sourceId)), change.remove.map(r => edge(r, opts.sourceId))));
  }
  const totals = { retyped: 0, reversed: 0, added: 0, removed: 0 };
  for (const p of full) { totals.retyped += p.retyped.length; totals.reversed += p.reversed.length; totals.added += p.added.length; totals.removed += p.removed.length; }
  const digest = linkDriftDigest(opts.sourceId, full);
  const shown = full.map(p => ({ ...p, retyped: p.retyped.slice(0, EDGES_PER_PAGE), reversed: p.reversed.slice(0, EDGES_PER_PAGE),
    added: p.added.slice(0, EDGES_PER_PAGE), removed: p.removed.slice(0, EDGES_PER_PAGE) }));
  return { source_id: opts.sourceId, after_slug: afterSlug, limit, scanned: window.length, pending: pendingIds.size, skipped, drifted: full.length, totals, pages: shown,
    next_after_slug: listed.length > limit ? window[window.length - 1]!.slug : null, digest };
}

export type LinkDriftApplyResult =
  | { status: 'applied'; drifted: number; pages: number; created: number; removed: number; skipped: number; digest: string }
  | { status: 'unchanged'; digest: string }
  | { status: 'digest_mismatch'; digest: string; drifted: number };

/** Re-extracts the pages a fresh preview lists, only when its digest is the one the operator confirmed. */
export async function applyLinkDrift(engine: BrainEngine, opts: { sourceId: string; limit?: number; afterSlug?: string; confirm: string }): Promise<LinkDriftApplyResult> {
  const preview = await previewLinkDrift(engine, opts);
  if (preview.digest !== opts.confirm) return { status: 'digest_mismatch', digest: preview.digest, drifted: preview.drifted };
  if (!preview.drifted) return { status: 'unchanged', digest: preview.digest };
  const run = await extractManagedStaleLinks(engine, { sourceId: opts.sourceId, slugs: preview.pages.map(p => p.slug), mentions: false, backlog: false });
  return { status: 'applied', drifted: preview.drifted, pages: run.pages, created: run.created, removed: run.removed, skipped: run.skipped, digest: preview.digest };
}
