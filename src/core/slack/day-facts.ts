/**
 * What an update of a Slack day means for the facts already read from it (#13176). A long day that only gained messages
 * keeps its facts, and the next extraction reads from the first new line. After any other update the sync retires the
 * day's facts, as it does for every connector page, and the next extraction reads the day whole.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { PAGE_INLINE_MAX_BYTES } from '../page-size-policy.ts';
import { slackDayOnlyGrew } from './render.ts';

export interface SlackDayFacts {
  /** The day's facts still stand. */
  stay: boolean;
  /** The source's newest fact before the update; a managed worker may read the new text before the old facts are retired. */
  newestFact: number;
  /** Says where the next extraction starts. A managed brain runs it in the publication, any other right after the import. */
  record(db: BrainEngine): Promise<void>;
}

/** Call it before the update is stored. Null when the source has no such day yet. */
export async function planSlackDayFacts(engine: BrainEngine, before: Page | null, after: Pick<Page, 'compiled_truth' | 'frontmatter'>): Promise<SlackDayFacts | null> {
  const [{ probeDerivedCoverageSchemaSql }, { readPageWatermark, restartFactsReadAfter }, { stripProtectedFencesForLlmExtraction: strip }, { MAX_TURN_TEXT_CHARS }] = await Promise.all([
    import('../engine-sql/derived-coverage.ts'), import('../extraction-watermark.ts'), import('../facts/durable-coverage.ts'), import('../facts/extract.ts')]);
  if (!before || !await probeDerivedCoverageSchemaSql(engine).catch(() => false)) return null;
  const [{ newest }] = await engine.executeRaw<{ newest: string }>('SELECT COALESCE(max(id), 0) AS newest FROM facts WHERE source_id = $1', [before.source_id]) as [{ newest: string }];
  const old = strip(before.compiled_truth ?? ''), text = strip(after.compiled_truth);
  const { stored } = await readPageWatermark(engine, before.source_id, before.slug, 'facts_backstop');
  const wasRead = stored?.sha256 === createHash('sha256').update(old, 'utf8').digest('hex');
  const becamePrivate = after.frontmatter.visibility === 'private' && before.frontmatter?.visibility !== 'private';
  const stay = wasRead && !before.deleted_at && !becamePrivate && !isSegmentedPage(before) && Buffer.byteLength(after.compiled_truth, 'utf8') <= PAGE_INLINE_MAX_BYTES
    && text.length > MAX_TURN_TEXT_CHARS && slackDayOnlyGrew(old, text);
  return { stay, newestFact: Number(newest), record: db => restartFactsReadAfter(db, Number(before.id), stay ? sharedLines(old, text) : '') };
}

/** What both texts begin with: `before` itself when the new messages all follow it, else the lines up to the first new one. */
function sharedLines(before: string, after: string): string {
  if (after.startsWith(before)) return before;
  let same = 0;
  while (same < before.length && before[same] === after[same]) same++;
  return after.slice(0, after.lastIndexOf('\n', same - 1) + 1);
}
