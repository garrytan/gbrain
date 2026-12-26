import type { BrainEngine } from './engine.ts';
import { importFromContent, type ImportResult } from './import-file.ts';
import type { Page } from './types.ts';

/**
 * Saves a page again whose text was built from `page`, the stored page the caller read (re-chunking, a marker taken
 * out, a verified quote). It lands only while the page is still at that revision: a save made after the read stays, and
 * this one throws (`pageMovedOn`). A page whose revision is not backfilled yet has none to compare, so it lands unchecked.
 * Unmanaged brains only, like every direct import.
 */
export function rewriteStoredPage(engine: BrainEngine, page: Pick<Page, 'slug' | 'source_id' | 'knowledge_revision'>, markdown: string,
  opts: Parameters<typeof importFromContent>[3] = {}): Promise<ImportResult> {
  return importFromContent(engine, page.slug, markdown, { ...opts, sourceId: page.source_id, preserveGateMarkers: true,
    expectedBaseRevision: page.knowledge_revision ?? undefined });
}

/** The page was saved, deleted or created since the caller read it, so the import wrote nothing. */
export function pageMovedOn(error: unknown): boolean {
  return ['revision_conflict', 'page_identity_changed'].includes((error as { code?: string } | null)?.code ?? '');
}
