import type { BrainEngine } from '../core/engine.ts';
import { isEngineCapabilityRefusal } from '../core/engine-capability-refusal.ts';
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
    noExtract?: boolean;
    company?: boolean;
    signal?: AbortSignal;
    timeBudgetMs?: number;
    maxPages?: number;
  },
): Promise<ImportLinkExtractionSummary | null> {
  if (opts.noExtract || opts.company || opts.importedSlugs.length === 0) return null;
  if (opts.signal?.aborted || requestSignal()?.aborted) return null;
  const timeBudgetMs = opts.timeBudgetMs ?? IMPORT_LINKS_BUDGET_MS;
  const maxPages = opts.maxPages ?? Math.max(IMPORT_LINKS_MAX_PAGES, opts.importedSlugs.length);
  const startMs = Date.now();
  try {
    if (opts.managed) {
      const r = await withNonResidentEffectsPaused(engine, () => extractManagedStaleLinks(engine, {
        sourceId: opts.sourceId,
        slugs: opts.importedSlugs,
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
    const baseOpts = {
      dryRun: false,
      jsonMode: false,
      quiet: true,
      includeFrontmatter: true,
      sourceIdFilter: opts.sourceId,
      catchUp: false,
      signal: opts.signal,
      mentions: false,
    };
    const r1 = await extractStaleFromDB(engine, { ...baseOpts, slugs: opts.importedSlugs, maxPages, timeBudgetMs });
    let linksCreated = r1.linksCreated;
    let pagesProcessed = r1.pagesProcessed;
    let attendanceSkipped = r1.skippedAttendanceIncomplete ?? 0;
    let failed = r1.linkFailed ?? 0;
    let staleRemaining = Math.max(0, r1.staleRemaining - attendanceSkipped);
    const remainingPages = maxPages - pagesProcessed;
    const remainingMs = timeBudgetMs - (Date.now() - startMs);
    if (staleRemaining > 0 && remainingPages > 0 && remainingMs > 0 && !opts.signal?.aborted && !requestSignal()?.aborted) {
      const r2 = await extractStaleFromDB(engine, { ...baseOpts, maxPages: remainingPages, timeBudgetMs: remainingMs });
      linksCreated += r2.linksCreated;
      pagesProcessed += r2.pagesProcessed;
      const att2 = r2.skippedAttendanceIncomplete ?? 0;
      attendanceSkipped += att2;
      failed += r2.linkFailed ?? 0;
      staleRemaining = Math.max(0, r2.staleRemaining - att2);
    }
    return {
      linksCreated,
      pagesProcessed,
      staleRemaining,
      ...(attendanceSkipped ? { skippedAttendanceIncomplete: attendanceSkipped } : {}),
      ...(failed ? { failed } : {}),
    };
  } catch (e) {
    if (isEngineCapabilityRefusal(e)) throw e;
    if (opts.signal?.aborted) return null;
    if (requestSignal()?.aborted) throw e;
    console.error(
      `  Warning: post-import link extraction did not finish (${e instanceof Error ? e.message : String(e)}); run 'gbrain extract --stale' to retry.`,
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
      `  ${links.staleRemaining} page(s) still pending link extraction — run 'gbrain extract --stale${sourceId ? ` --source-id ${sourceId}` : ''}' to finish`,
    );
  }
  return lines;
}
