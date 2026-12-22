/**
 * Which text a queued fact extraction may send (#13452).
 *
 * A write offers one version of a page's text for extraction. The queued job and the page's waiting mark keep that
 * version, and neither may send another one: `gbrain sync --no-extract`, `gbrain import` or a sync past the extraction
 * limit can replace the text while the offer still waits, and nobody asked for the new text to go to a paid model.
 * `withdrawFactsOffers` also ends an offer whose text did not change when the page is saved again with `--no-extract`.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { clearStaleFactsAuthorityOnSkipSql, probeDerivedCoverageSchemaSql } from '../engine-sql/derived-coverage.ts';
import { listOpenFactsJobsSql, listOpenFactsMarksSql, listSavedPagesSql, type DueDerivedPageRow } from '../engine-sql/derived-coverage-queries.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { computeExtractableContentHash } from './durable-coverage.ts';

const WITHDRAW_BATCH = 500;

const offerKeyPrefix = (sourceId: string, slug: string): string => `facts-absorb:${sourceId}:${slug}:`;

/** The key of the job an unmanaged write submits. It names the text, so an edited page gets a new job and a repeated save does not. */
export function factsOfferKey(sourceId: string, slug: string, text: string): string {
  return `${offerKeyPrefix(sourceId, slug)}${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/** The body a job or mark is compared with; null for a segmented page, which is compared by revision or body generation. */
const inlineText = ({ page }: PageSnapshot): string | null => isSegmentedPage(page) ? null : page.compiled_truth;

/** Whether the page still holds the text this job was submitted for. A job submitted by hand names no version and reads the page as it is. */
export function jobTextStillOffered(snapshot: PageSnapshot, sourceId: string, data: Record<string, unknown>, key: string | null): boolean {
  const { slug } = snapshot.page;
  const text = inlineText(snapshot);
  const namesText = key !== null && key.startsWith(offerKeyPrefix(sourceId, slug));
  if (namesText && text !== null) return key === factsOfferKey(sourceId, slug, text);
  if (typeof data.revision === 'string') return data.revision === snapshot.revision;
  return !namesText;
}

/** Whether the page still holds the text its waiting mark was made for. */
export function markTextStillOffered(snapshot: PageSnapshot, row: Pick<DueDerivedPageRow, 'write_policy'>): boolean {
  const offer = row.write_policy;
  const text = inlineText(snapshot);
  if (text === null) {
    if (offer?.authority_body_generation != null) return offer.authority_body_generation === snapshot.bodyGeneration;
  } else if (offer?.authority_extractable_hash != null) {
    return offer.authority_extractable_hash === computeExtractableContentHash(text);
  }
  return (offer?.authority_revision ?? offer?.pending_revision) === snapshot.revision;
}

/**
 * Ends the offers a run found for the pages it just saved with `--no-extract`: waiting jobs, jobs that have not called
 * the model yet, and waiting marks. An offer another command made while the run was going stays. A managed job already
 * ends when its page's revision changes.
 */
export async function withdrawFactsOffers(engine: BrainEngine, sourceId: string, saved: { since: string | null; slugs: readonly string[] }): Promise<void> {
  if ((saved.since === null && saved.slugs.length === 0) || await readManagedMode(engine)) return;
  const pages = await listSavedPagesSql(engine, sourceId, saved.since, saved.slugs);
  const hasMarks = await probeDerivedCoverageSchemaSql(engine);
  const { MinionQueue } = await import('../minions/queue.ts');
  const queue = new MinionQueue(engine);
  for (let i = 0; i < pages.length; i += WITHDRAW_BATCH) {
    const batch = pages.slice(i, i + WITHDRAW_BATCH);
    const marks = hasMarks ? await listOpenFactsMarksSql(engine, batch.map(page => page.id), saved.since) : [];
    const sent = new Set(marks.filter(mark => mark.sent).map(mark => mark.page_id));
    const jobs = await listOpenFactsJobsSql(engine, sourceId, {
      slugs: batch.map(page => page.slug), unsentSlugs: batch.filter(page => !sent.has(page.id)).map(page => page.slug), before: saved.since,
    });
    await queue.cancelJobs(jobs.map(job => job.id), {
      reason: 'no_extract: the page was saved again with --no-extract', rootStatuses: ['waiting', 'delayed', 'paused', 'active'],
    });
    if (!hasMarks) continue;
    const marked = new Set(marks.map(mark => mark.page_id));
    const queued = new Set(jobs.map(job => job.slug));
    for (const page of batch) {
      if (page.revision === null || !(marked.has(page.id) || queued.has(page.slug))) continue;
      await clearStaleFactsAuthorityOnSkipSql(engine, { pageId: page.id, revision: page.revision, reason: 'no_extract', endUndispatchedLease: true });
    }
  }
}
