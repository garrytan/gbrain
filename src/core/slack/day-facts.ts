/**
 * What an update of a Slack day means for the facts already read from it (#13176). A long day that only gained messages
 * keeps its facts, and the next extraction reads from the first new line. After any other update the sync retires the
 * day's facts, as it does for every connector page, and the next extraction reads the day whole.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { PAGE_INLINE_MAX_BYTES } from '../page-size-policy.ts';
import type { FactVisibility } from '../facts/visibility.ts';
import { slackDayOnlyGrew } from './render.ts';

export interface SlackDayFacts {
  /** The day's facts still stand. */
  stay: boolean;
  /**
   * Says where the next extraction starts, in the transaction that stores the update. Does nothing when the update stored nothing new.
   * An unmanaged sync queues that extraction later, so until readOn the day would be read whole.
   */
  record(tx: BrainEngine): Promise<void>;
  /** Whether the facts still stand once the update is stored: what new facts may show, `visibility` at most, can have been narrowed meanwhile. When that cannot be read, they do not. */
  stillStay(visibility?: FactVisibility): Promise<boolean>;
  /** Has the next extraction start at the first new line. */
  readOn(db: BrainEngine): Promise<void>;
  /** Has the next extraction read the day whole. */
  readWhole(db: BrainEngine): Promise<void>;
}

/** Call it before the update is stored. Null when the source has no such day yet. */
export async function planSlackDayFacts(engine: BrainEngine, before: Page | null, after: Pick<Page, 'compiled_truth' | 'frontmatter' | 'type'>, managed: boolean): Promise<SlackDayFacts | null> {
  const [{ probeDerivedCoverageSchemaSql }, { readPageWatermark, restartFactsReadAfter }, { stripProtectedFencesForLlmExtraction: strip }, { MAX_TURN_TEXT_CHARS }, { originAccessRestricted, resolveDefaultVisibility, tightenToStoredPage }, { hasWiderFactFromPage }] = await Promise.all([
    import('../engine-sql/derived-coverage.ts'), import('../extraction-watermark.ts'), import('../facts/durable-coverage.ts'), import('../facts/extract.ts'),
    import('../facts/visibility.ts'), import('../facts/retire.ts')]);
  const inline = Buffer.byteLength(after.compiled_truth, 'utf8') <= PAGE_INLINE_MAX_BYTES;
  // A day over 1 MiB is stored and read in segments, without this watermark.
  if (!before || isSegmentedPage(before) && !inline || !await probeDerivedCoverageSchemaSql(engine).catch(() => false)) return null;
  const old = isSegmentedPage(before) ? '' : strip(before.compiled_truth ?? ''), text = strip(after.compiled_truth);
  const { stored } = await readPageWatermark(engine, before.source_id, before.slug, 'facts_backstop');
  const wasRead = stored?.sha256 === createHash('sha256').update(old, 'utf8').digest('hex');
  const becamePrivate = after.frontmatter.visibility === 'private' && before.frontmatter?.visibility !== 'private';
  // Facts stay only while a new read would show them to as many readers. A restriction the owner set is on the stored page only.
  const narrower = async (pages: Array<Pick<Page, 'frontmatter' | 'type'>>, visibility?: FactVisibility) => {
    let bound = false, isPrivate = (visibility ?? await resolveDefaultVisibility(engine)) === 'private';
    for (const { type, frontmatter } of pages) {
      bound ||= await originAccessRestricted(engine, before.source_id, before.slug, frontmatter ?? {});
      isPrivate ||= bound || await tightenToStoredPage(engine, before.source_id, 'world', { slug: before.slug, type, frontmatter }) === 'private';
    }
    return hasWiderFactFromPage(engine, before.source_id, before.slug, { private: isPrivate, bound, managed });
  };
  const stay = wasRead && !before.deleted_at && !becamePrivate && !isSegmentedPage(before) && inline
    && text.length > MAX_TURN_TEXT_CHARS && slackDayOnlyGrew(old, text) && !await narrower([before, after]);
  const storedPage = (db: BrainEngine) => db.getPage(before.slug, { sourceId: before.source_id });
  return {
    stay,
    record: async tx => { if ((await storedPage(tx))?.content_hash !== before.content_hash) await restartFactsReadAfter(tx, Number(before.id), stay && managed ? sharedLines(old, text) : ''); },
    stillStay: async visibility => {
      try {
        const now = stay ? await storedPage(engine) : null;
        return now !== null && !await narrower([now], visibility);
      } catch (error) {
        rethrowCapabilityRefusal(error);
        return false;
      }
    },
    readOn: db => restartFactsReadAfter(db, Number(before.id), sharedLines(old, text)),
    readWhole: db => restartFactsReadAfter(db, Number(before.id), ''),
  };
}

/** What both texts begin with: `before` itself when the new messages all follow it, else the lines up to the first new one. */
function sharedLines(before: string, after: string): string {
  if (after.startsWith(before)) return before;
  let same = 0;
  while (same < before.length && before[same] === after[same]) same++;
  return after.slice(0, after.lastIndexOf('\n', same - 1) + 1);
}
