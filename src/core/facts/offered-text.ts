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
import { clearStaleFactsAuthorityOnSkipSql } from '../engine-sql/derived-coverage.ts';
import type { DueDerivedPageRow } from '../engine-sql/derived-coverage-queries.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { computeExtractableContentHash, isMissingDerivedCoverageSchemaError } from './durable-coverage.ts';

const WITHDRAW_BATCH = 500;

const offerKeyPrefix = (sourceId: string, slug: string): string => `facts-absorb:${sourceId}:${slug}:`;

/** The key of the job an unmanaged write submits. It names the text, so an edited page gets a new job and a repeated save does not. */
export function factsOfferKey(sourceId: string, slug: string, text: string): string {
  return `${offerKeyPrefix(sourceId, slug)}${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/** Whether the page still holds the text this job was submitted for. A job submitted by hand names no version and reads the page as it is. */
export function jobTextStillOffered(snapshot: PageSnapshot, sourceId: string, data: Record<string, unknown>, key: string | null): boolean {
  const { page, revision } = snapshot;
  const namesText = key !== null && key.startsWith(offerKeyPrefix(sourceId, page.slug));
  if (namesText && !isSegmentedPage(page)) return key === factsOfferKey(sourceId, page.slug, page.compiled_truth);
  if (typeof data.revision === 'string') return data.revision === revision;
  return !namesText;
}

/** Whether the page still holds the text its waiting mark was made for. */
export function markTextStillOffered(snapshot: PageSnapshot, row: Pick<DueDerivedPageRow, 'write_policy'>): boolean {
  const offer = row.write_policy;
  if (isSegmentedPage(snapshot.page)) {
    if (offer?.authority_body_generation != null) return offer.authority_body_generation === snapshot.bodyGeneration;
  } else if (offer?.authority_extractable_hash != null) {
    return offer.authority_extractable_hash === computeExtractableContentHash(snapshot.page.compiled_truth);
  }
  return (offer?.authority_revision ?? offer?.pending_revision) === snapshot.revision;
}

/** Ends every waiting offer for pages a run just saved with `--no-extract`. A managed job already ends when its page's revision changes. */
export async function withdrawFactsOffers(engine: BrainEngine, sourceId: string, slugs: readonly string[]): Promise<void> {
  if (slugs.length === 0 || await readManagedMode(engine)) return;
  const { MinionQueue } = await import('../minions/queue.ts');
  const queue = new MinionQueue(engine);
  for (let i = 0; i < slugs.length; i += WITHDRAW_BATCH) {
    const batch = slugs.slice(i, i + WITHDRAW_BATCH);
    const jobs = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM minion_jobs
        WHERE name = 'facts-absorb' AND status IN ('waiting', 'delayed', 'paused')
          AND data->>'sourceId' = $1 AND data->>'slug' = ANY($2::text[])`,
      [sourceId, batch]);
    await queue.cancelJobs(jobs.map(job => Number(job.id)), {
      reason: 'no_extract: the page was saved again with --no-extract', rootStatuses: ['waiting', 'delayed', 'paused'],
    });
    try {
      const marked = await engine.executeRaw<{ page_id: number; revision: string }>(
        `SELECT p.id AS page_id, p.knowledge_revision::text AS revision
           FROM page_extraction_state s JOIN pages p ON p.id = s.page_id
          WHERE s.pipeline = 'facts_backstop' AND s.outcome IN ('pending', 'deferred', 'failed')
            AND p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND p.knowledge_revision IS NOT NULL`,
        [sourceId, batch]);
      for (const row of marked) {
        await clearStaleFactsAuthorityOnSkipSql(engine, { pageId: Number(row.page_id), revision: row.revision, reason: 'no_extract' });
      }
    } catch (err) {
      if (!isMissingDerivedCoverageSchemaError(err)) throw err;
    }
  }
}
