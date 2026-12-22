/**
 * Which version of a page a queued fact extraction may send (#13452).
 *
 * A write offers one revision of a page for extraction. The queued job and the page's waiting mark count only for that
 * revision: `gbrain sync --no-extract`, `gbrain import` or a sync past the extraction limit can save another one while
 * the offer still waits, and nobody asked for that one to go to a paid model. Every saved change gives the page a new
 * revision, so a page saved with `--no-extract` needs no separate withdrawal.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { DueDerivedPageRow } from '../engine-sql/derived-coverage-queries.ts';

/** What a job submitted without a revision stands for: the page as it is at submission, null when there is no page yet. */
export async function pageOfferedNow(engine: BrainEngine, data: Record<string, unknown> | undefined): Promise<{ page_id: number | null; revision: string | null }> {
  const sourceId = typeof data?.sourceId === 'string' ? data.sourceId : 'default';
  const snapshot = typeof data?.slug === 'string' ? await engine.readPageSnapshot(data.slug, { sourceId }) : null;
  return { page_id: snapshot ? Number(snapshot.page.id) : null, revision: snapshot?.revision ?? null };
}

/** Whether the page is still the revision this job was submitted for. A job queued before v0.60.880.0 names none and cannot show what it was submitted for. */
export function jobStillOffered(snapshot: PageSnapshot, data: Record<string, unknown>): boolean {
  return data.revision === snapshot.revision;
}

/** Whether the page is still the revision its waiting mark was made for. A mark without a write policy comes from a job submitted by hand; only that job knows the model and visibility it was given, so no other job may replace it. */
export function markStillOffered(snapshot: PageSnapshot, { write_policy: offer }: Pick<DueDerivedPageRow, 'write_policy'>): boolean {
  return (offer?.authority_revision ?? offer?.pending_revision) === snapshot.revision;
}
