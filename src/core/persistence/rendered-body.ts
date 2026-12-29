import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { withoutSafetyAssessments } from './reconcile-safety.ts';
import { parseMarkdown, parseMarkdownHead, type ParseOpts } from '../markdown.ts';
import type { ByteSource } from '../page-body/body-digests.ts';
import { FRONTMATTER_HEAD_MAX_BYTES } from '../page-body/limits.ts';
import { isSegmentedPage, pageBodyBytes, withoutBody } from '../page-body/page-shape.ts';
import { ledgerApplies, type BodyLedger } from '../page-body/segment-ledger.ts';
import { TIMELINE_SEPARATOR } from '../page-window/document.ts';
import { segmentedExportMarkdown } from '../export-snapshot.ts';
import { EMPTY_TIMELINE_SENTINEL } from '../streamed-timeline-sentinel.ts';
import { digest } from './digest.ts';
import { canonical, importedFileType, snapshotLedger } from './page-prepare.ts';

/**
 * #12500: whether the file is a frontmatter block equal to the page's followed by exactly the bytes gbrain renders for its
 * stored body. Such a file holds the page, not a local edit, even when its parse differs from the stored text: a splice
 * before that fix, or one over the whole-body ceiling, can store text that does not parse back from its own file.
 */
export async function holdsRenderedBody(engine: BrainEngine, slug: string, bytes: ByteSource, snapshot: PageSnapshot,
  activePack?: ParseOpts['activePack'], between?: () => Promise<void>): Promise<boolean> {
  if (!isSegmentedPage(snapshot.page)) return false;
  const block = Buffer.from(bytes.subarray(0, Math.min(bytes.length, FRONTMATTER_HEAD_MAX_BYTES)));
  const close = block.indexOf('\n---\n\n');
  if (close < 0) return false;
  const at = close + '\n---\n\n'.length;
  // The block alone holds no body text, and its fields are the page's. Without a title of its own the page takes one from
  // the body, which is not read here; what gbrain renders always has it.
  const head = block.subarray(0, at).toString('utf8');
  const { compiled_truth, timeline, ...parsed } = parseMarkdown(head, slug, { activePack });
  if (compiled_truth || timeline || !parseMarkdownHead(head, { activePack }).frontmatter.title) return false;
  const own = { ...parsed, compiled_truth: '', timeline: '' };
  const type = importedFileType(own, snapshot.page, false);
  if (digest(canonical({ ...own, frontmatter: withoutSafetyAssessments(own.frontmatter), type }, own.tags))
    !== digest(canonical({ ...withoutBody(snapshot.page), frontmatter: withoutSafetyAssessments(snapshot.page.frontmatter ?? {}), compiled_truth: '', timeline: '' }, snapshot.tags))) return false;
  const added = bytes.length - at - pageBodyBytes(snapshot.page) - 1;
  const readings: BodyLedger[] = [0, Buffer.byteLength(TIMELINE_SEPARATOR), Buffer.byteLength(EMPTY_TIMELINE_SENTINEL)].includes(added) ? [{ withdrawals: [] }] : [];
  const ledger = snapshotLedger(snapshot);
  if (ledgerApplies(ledger)) readings.push(ledger);
  // Compared piece by piece, so an edited file stops the stored body's read at its first difference.
  const renders = async (reading: BodyLedger) => {
    let from = at;
    for await (const piece of segmentedExportMarkdown(engine, snapshot.page, reading, '')) {
      const part = typeof piece === 'string' ? Buffer.from(piece, 'utf8') : piece;
      if (from + part.length > bytes.length || Buffer.compare(bytes.subarray(from, from + part.length), part) !== 0) return false;
      from += part.length;
      await between?.();
    }
    return from === bytes.length;
  };
  for (const reading of readings) if (await renders(reading)) return true;
  return false;
}
