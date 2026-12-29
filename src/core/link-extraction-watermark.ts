/**
 * The link-extraction freshness watermark every stale-page selector, counter
 * and publisher uses: the later of the code's `LINK_EXTRACTOR_VERSION_TS` and
 * the time the effective line-grammar behavior last changed
 * (`_internal.link_extraction_generation`, written by `gbrain config` in the
 * same transaction as the setting). A page extracted before the watermark is
 * stale, so turning the grammar on or off re-extracts every page once and the
 * graph converges to what the current settings derive.
 *
 * Strict on purpose: a failed read throws rather than silently using the code
 * watermark, so a page is never stamped fresh against the wrong watermark.
 */
import { LINK_EXTRACTOR_VERSION_TS } from './link-extraction.ts';
import { LINK_EXTRACTION_GENERATION_KEY } from './line-grammar.ts';

/**
 * #6803 (D5): every `LINK_EXTRACTOR_VERSION_TS` value carries its release note, written with the code and copied into
 * the CHANGELOG at ship. A bump re-stales every page brain-wide, and a plain `gbrain extract --stale` drains a large
 * brain only a few percent per 30-minute run, so the note names the re-extraction and the command that finishes it.
 * Pinned by test/link-extractor-bump-notes.test.ts.
 */
export const EXTRACTOR_BUMP_NOTES: Readonly<Record<string, string>> = {
  '2026-12-29T00:00:00Z': "Naming a page no longer counts as a statement: a link's address or title and the word portfolio alone no longer make a person's company links `invested_in`, and `[a person] is a co-founder` no longer makes that person the thing founded, so every page re-extracts its links once, brain-wide (zero model calls), and wrong edges written before go away. " +
    'Plain `gbrain extract --stale` drains it 30 minutes per run and resumes (the cron default); `gbrain extract --stale --catch-up` finishes it in one run on the brain host. `gbrain extract --stale --dry-run --json` reports `actionable: 0` when done.',
  '2026-12-18T00:00:00Z': 'Transcript-origin pages no longer populate wanted_links, and shell expressions or non-note asset extensions are rejected as wanted targets, so every page re-extracts its links once, brain-wide (zero model calls) to prune stale derived wanted_links rows without modifying or deleting transcript pages. ' +
    'Plain `gbrain extract --stale` drains it 30 minutes per run and resumes (the cron default); `gbrain extract --stale --catch-up` finishes it in one run on the brain host. `gbrain extract --stale --dry-run --json` reports `actionable: 0` when done.',
  '2026-10-08T00:00:00Z': 'Link typing picks up the held-out-confirmed Q2 units (U1, U3, U4), so every page re-extracts its links once, brain-wide (zero model calls). ' +
    'Plain `gbrain extract --stale` drains it 30 minutes per run and resumes (the cron default); `gbrain extract --stale --catch-up` finishes it in one run on the brain host ' +
    '(about 6 h at 290K pages and 10 ms RTT; each page commits alone, safe to interrupt). `gbrain extract --stale --dry-run --json` reports `actionable: 0` when done.',
};

/** The later of two ISO-8601 instants, returned as written (a microsecond stamp keeps its precision). */
export function laterInstant(a: string, b: string | null | undefined): string {
  if (!b) return a;
  const tb = Date.parse(b);
  const ta = Date.parse(a);
  if (!Number.isFinite(tb)) return a;
  if (tb !== ta) return tb > ta ? b : a;
  // Same millisecond: compare the sub-millisecond digits as written.
  const micros = (s: string) => Number((/\.(\d+)Z?$/.exec(s)?.[1] ?? '0').padEnd(6, '0').slice(0, 6));
  return micros(b) > micros(a) ? b : a;
}

/** The watermark for a known generation value (null: the grammar settings never changed). */
export function linkExtractorWatermarkFor(generation: string | null | undefined): string {
  return laterInstant(LINK_EXTRACTOR_VERSION_TS, generation);
}

/** Follow-up command for finishing link extraction with frontmatter edges enabled. */
export const STALE_EXTRACT_WITH_FRONTMATTER_CMD = 'gbrain extract --stale --include-frontmatter';

/** Format doctor's small-brain link-extraction backlog note from an already-computed actionable count. */
export function formatSmallBrainBacklogNote(pending: number): string {
  return pending ? `; ${pending} page(s) pending link extraction (gbrain extract --stale finishes them)` : '';
}

/** Doctor's note for a brain too small to grade: the exact link-extraction backlog, or '' when there is none. */
export async function smallBrainBacklogNote(engine: { getConfig(key: string): Promise<string | null>; countStalePagesForExtraction(o: { versionTs: string }): Promise<number> }): Promise<string> {
  const pending = await engine.countStalePagesForExtraction({ versionTs: await effectiveLinkExtractorWatermark(engine) }).catch(() => 0);
  return formatSmallBrainBacklogNote(pending);
}

export async function effectiveLinkExtractorWatermark(engine: { getConfig(key: string): Promise<string | null> }): Promise<string> {
  return linkExtractorWatermarkFor(await engine.getConfig(LINK_EXTRACTION_GENERATION_KEY));
}
