import type { BrainEngine } from '../core/engine.ts';
import { lacksRawSql } from '../core/engine-capabilities.ts';
import { isEngineCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { STALE_EXTRACT_WITH_FRONTMATTER_CMD } from '../core/link-extraction-watermark.ts';
import { requestSignal } from '../core/request-signal.ts';
import { extractManagedStaleLinks } from '../core/persistence/links-maintenance.ts';
import { withNonResidentEffectsPaused } from '../core/persistence/service.ts';
import { extractStaleFromDB } from './extract.ts';

/** Bounded post-import link-extraction budget (matches managed sync's tail budget). */
export const IMPORT_LINKS_BUDGET_MS = 5 * 60_000;
/** Bounded post-import backlog cap per run (matches SYNC_TAIL_MAX_PAGES). */
export const IMPORT_LINKS_MAX_PAGES = 1000;

export interface ImportLinkExtractionSummary {
  linksCreated: number;
  pagesProcessed: number;
  staleRemaining: number;
  skippedAttendanceIncomplete?: number;
  failed?: number;
}

/**
 * Extract wikilink and frontmatter graph edges (plus canonical timeline rows and
 * `links_extracted_at` watermarks) for pages imported by `gbrain import`, using the
 * same deterministic DB extractors as `sync` / `extract --stale` (zero LLM keys).
 * Imported slugs always run first; any remaining stale backlog (such as earlier
 * `wanted_links` origins unblocked by this import) drains within the same cap.
 */
export async function extractImportLinks(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    managed: boolean;
    importedSlugs: readonly string[];
    /** Slugs this run found unchanged; the stale ones are extracted when nothing was imported (resume after a kill). */
    unchangedSlugs?: readonly string[];
    noExtract?: boolean;
    company?: boolean;
    signal?: AbortSignal;
    timeBudgetMs?: number;
    maxPages?: number;
  },
): Promise<ImportLinkExtractionSummary | null> {
  if (opts.noExtract || opts.company || lacksRawSql(engine)) return null;
  if (opts.signal?.aborted || requestSignal()?.aborted) return null;
  let slugs = opts.importedSlugs;
  if (slugs.length === 0 && opts.unchangedSlugs?.length) {
    // A run killed after its file loop leaves every page committed but unextracted;
    // the rerun imports nothing, so pick up this run's pages that still lack extraction.
    try {
      const rows = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])
           AND (links_extracted_at IS NULL OR links_extracted_at < updated_at)`,
        [opts.sourceId, [...new Set(opts.unchangedSlugs)]],
      );
      slugs = rows.map(r => r.slug);
    } catch (e) {
      if (isEngineCapabilityRefusal(e)) throw e;
      if (opts.signal?.aborted) return null;
      if (requestSignal()?.aborted) throw e;
      const sourceFlag = opts.sourceId && opts.sourceId !== 'default' ? ` --source-id ${opts.sourceId}` : '';
      console.error(
        `  Warning: could not look up pages pending link extraction (${e instanceof Error ? e.message : String(e)}); run '${STALE_EXTRACT_WITH_FRONTMATTER_CMD}${sourceFlag}' to retry.`,
      );
      return null;
    }
  }
  if (slugs.length === 0) return null;
  const timeBudgetMs = opts.timeBudgetMs ?? IMPORT_LINKS_BUDGET_MS;
  const maxPages = opts.maxPages ?? Math.max(IMPORT_LINKS_MAX_PAGES, slugs.length);
  try {
    if (opts.managed) {
      const r = await withNonResidentEffectsPaused(engine, () => extractManagedStaleLinks(engine, {
        sourceId: opts.sourceId,
        slugs,
        maxPages,
        timeBudgetMs,
        signal: opts.signal,
        mentions: false,
      }));
      const attendanceSkipped = r.attendance_skipped ?? 0;
      return {
        linksCreated: r.created,
        pagesProcessed: r.pages,
        staleRemaining: Math.max(0, r.remaining - attendanceSkipped),
        ...(attendanceSkipped ? { skippedAttendanceIncomplete: attendanceSkipped } : {}),
        ...(r.failed ? { failed: r.failed } : {}),
      };
    }
    const r = await extractStaleFromDB(engine, {
      dryRun: false,
      jsonMode: false,
      quiet: true,
      includeFrontmatter: true,
      sourceIdFilter: opts.sourceId,
      catchUp: false,
      timeBudgetMs,
      maxPages,
      signal: opts.signal,
      mentions: false,
      slugs,
    });
    const attendanceSkipped = r.skippedAttendanceIncomplete ?? 0;
    return {
      linksCreated: r.linksCreated,
      pagesProcessed: r.pagesProcessed,
      staleRemaining: Math.max(0, r.staleRemaining - attendanceSkipped),
      ...(attendanceSkipped ? { skippedAttendanceIncomplete: attendanceSkipped } : {}),
      ...(r.linkFailed ? { failed: r.linkFailed } : {}),
    };
  } catch (e) {
    if (isEngineCapabilityRefusal(e)) throw e;
    if (opts.signal?.aborted) return null;
    if (requestSignal()?.aborted) throw e;
    const sourceFlag = opts.sourceId && opts.sourceId !== 'default' ? ` --source-id ${opts.sourceId}` : '';
    console.error(
      `  Warning: post-import link extraction did not finish (${e instanceof Error ? e.message : String(e)}); run '${STALE_EXTRACT_WITH_FRONTMATTER_CMD}${sourceFlag}' to retry.`,
    );
    return null;
  }
}

export function importLinksJsonFields(links: ImportLinkExtractionSummary | null): Record<string, unknown> {
  if (!links) return {};
  return {
    links_created: links.linksCreated,
    ...(links.staleRemaining > 0 ? { links_stale_remaining: links.staleRemaining } : {}),
  };
}

export function importLinksResultFields(links: ImportLinkExtractionSummary | null): { linksCreated?: number } {
  return links ? { linksCreated: links.linksCreated } : {};
}

export function importLinksSummaryLines(links: ImportLinkExtractionSummary | null, sourceId?: string): string[] {
  if (!links) return [];
  const lines = [`  ${links.linksCreated} links extracted (${links.pagesProcessed} pages)`];
  if (links.staleRemaining > 0) {
    lines.push(
      `  ${links.staleRemaining} page(s) still pending link extraction — run '${STALE_EXTRACT_WITH_FRONTMATTER_CMD}${sourceId ? ` --source-id ${sourceId}` : ''}' to finish`,
    );
  }
  return lines;
}
