/**
 * Imported mail that was not read for promises (#13281). `gbrain waiting` counts it, because a promise in it is not
 * listed. Nothing here reads mail or queues a read.
 */
import type { BrainEngine } from '../engine.ts';
import { mailReads } from '../engine-sql/unread-mail.ts';
import { LOOPS_UNREAD, readLoopsExtractOutcomes } from './loop-catchup.ts';
import { LOOPS_EXTRACT_WINDOW_DAYS, isLoopsExtractionEnabled } from './loops-extract.ts';
import { readLoopsExtractDailyCap } from './loops-spend.ts';

export interface UnreadMail { source_id: string; threads: number }

const NOT_READ = new Set([LOOPS_UNREAD, 'skipped:extraction_disabled', 'skipped:stale_revision', 'skipped:dead_letter', 'skipped:refused', 'skipped:ineligible_excluded_label_unresolved']);

/** Per source, the threads of the last 30 days that should have been read and were not. Empty when the user turned reading mail off. */
export async function countUnreadMail(engine: BrainEngine, sourceIds: string[], now = Date.now()): Promise<UnreadMail[]> {
  if (!await isLoopsExtractionEnabled(engine) || (await readLoopsExtractDailyCap(engine)).capUsd <= 0) return [];
  const since = new Date(now - LOOPS_EXTRACT_WINDOW_DAYS * 86_400_000).toISOString();
  const counts: UnreadMail[] = [];
  for (const source_id of sourceIds) {
    const outcomes = await readLoopsExtractOutcomes(engine, source_id);
    const threads = (await mailReads(engine, source_id, since)).filter(({ slug, date, queued_rev, finished_rev }) => {
      const rev = Date.parse(date);
      const recorded = outcomes[slug];
      if (recorded && recorded.rev >= rev) return NOT_READ.has(recorded.outcome);
      // Mail synced before the sweep recorded it: only its jobs tell.
      return Number(queued_rev ?? 0) >= rev && Number(finished_rev ?? 0) < rev;
    }).length;
    if (threads > 0) counts.push({ source_id, threads });
  }
  return counts;
}

export function unreadMailLines(mail: UnreadMail[]): string[] {
  if (mail.length === 0) return [];
  return [...mail.map(({ source_id, threads }) => `  - ${threads} mail thread${threads === 1 ? '' : 's'} of ${source_id} from the last ${LOOPS_EXTRACT_WINDOW_DAYS} days`),
    '  The mail is saved, so your agent can read it and find what you promised.'];
}
