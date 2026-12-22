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

/** The revision a job submitted without one stands for: the page as it is at submission, null when there is no page yet. */
export async function revisionOfferedNow(engine: BrainEngine, data: Record<string, unknown> | undefined): Promise<string | null> {
  if (typeof data?.slug !== 'string') return null;
  const sourceId = typeof data.sourceId === 'string' ? data.sourceId : 'default';
  return (await engine.readPageSnapshot(data.slug, { sourceId }))?.revision ?? null;
}

/** Whether the page is still the revision this job was submitted for. A job queued by an older version names none; it counts while the page has not been saved since. */
export function jobStillOffered(snapshot: PageSnapshot, job: { data: Record<string, unknown>; created_at?: Date | null }): boolean {
  if (job.data.revision !== undefined) return job.data.revision === snapshot.revision;
  return !job.created_at || new Date(snapshot.page.updated_at) <= new Date(job.created_at);
}

/** Whether the page is still the revision its waiting mark was made for. */
export function markStillOffered(snapshot: PageSnapshot, { write_policy: offer }: Pick<DueDerivedPageRow, 'write_policy'>): boolean {
  return (offer?.authority_revision ?? offer?.pending_revision) === snapshot.revision;
}
