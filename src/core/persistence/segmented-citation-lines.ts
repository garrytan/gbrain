/**
 * The hidden citation lines of a segmented page, streamed (PR 11321 review m1 finding 1). A receipt read
 * (get_write_request, list_write_requests) checks whether a segmented page still carries a citation block its reader
 * cannot read. The scan reads the page's segments in batches, decodes them as a stream, holds at most a bounded head
 * of any one line, judges each citation as its bullet arrives, can stop at the first hidden block, and runs at most a
 * few scans at once per process, so a page of receipts on a large segmented page never holds one whole-page copy per
 * receipt.
 */
import type { BrainEngine } from '../engine.ts';
import type { ManifestRow } from '../page-body/types.ts';
import { SCAN_LINE_BUFFER_BYTES, stageBatchBytes } from '../page-body/limits.ts';
import { TIMELINE_LINE_RE, TIMELINE_LINE_RE_CN, oracleText } from '../timeline-citations.ts';
import { findTimelineSourceDelimiter } from '../link-extraction.ts';

/** The characters of one line a scan holds; the rest of a longer line is dropped (the line's head identifies it). */
export const CITATION_LINE_HEAD_CHARS = SCAN_LINE_BUFFER_BYTES;
/** Segmented citation scans one process runs at once; the rest wait for a slot. */
export const MAX_CONCURRENT_CITATION_SCANS = 4;

/**
 * How the citation grammar reads one line: `null` when it is no dated `|` bullet, else the bullet's source (the text
 * before the `Source — Summary` delimiter, '' when it names none). citationBlocks (page-edit.ts) groups lines with it.
 */
export function citationLineSource(line: string): string | null {
  return citationLine(line).source;
}

/** citationLineSource's answer, and whether the bullet's separator carries a pipe (only a pipe bullet names a source). */
function citationLine(line: string): { source: string | null; pipe: boolean } {
  const en = TIMELINE_LINE_RE.exec(line), cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
  if (!en && !cn) return { source: null, pipe: false };
  const pipe = en ? en[2]!.includes('|') : cn![4]!.includes('|');
  const rest = pipe ? (en ? en[3]! : cn![5]!) : '';
  const at = findTimelineSourceDelimiter(rest);
  return { source: at > 0 ? rest.slice(0, at).trim() : '', pipe };
}

/**
 * A cut head the citation grammar may still finish as a pipe bullet: a line-start prefix of a line TIMELINE_LINE_RE
 * or TIMELINE_LINE_RE_CN admits — cut inside the date header, or past the whole header and its closing bold, before
 * the separator run closes or just past a run that carries a pipe (a closed run without one names no source). Every
 * date part before the separator is as required as the whole-line grammar makes it, so a bare separator run (no
 * date, or an EN date without its bold) is no open head at any length (Capy pipe finding). Each whitespace token is
 * a `\s*` run, so it answers on the collapsed text (oracleText) in one pass; the separator tail has one split per
 * head, so a long run never backtracks.
 */
const OPEN_PIPE_HEAD_RE = /^\s*(?:-\s*)?(?:\*?|\*\*\d{0,4}|\*\*\d{4}-\d{0,2}|\*\*\d{4}-\d{2}-\d{0,2}|\*\*\d{4}-\d{2}-\d{2}\*|\*\*\d{4}-\d{2}-\d{2}\*\*\s*(?:[|\-–—]*|[\-–—]*\|[|\-–—]*\s))$/;
const OPEN_PIPE_HEAD_RE_CN = /^\s*(?:-\s*)?(?:\*?|(?:\*\*)?\d{0,4}|(?:\*\*)?\d{4}年\d{0,2}|(?:\*\*)?\d{4}年\d{1,2}月\d{0,2}|(?:\*\*)?\d{4}年\d{1,2}月\d{1,2}日?\*|(?:\*\*)?\d{4}年\d{1,2}月\d{1,2}日?(?:\*\*)?\s*(?:[|\-–—]*|[\-–—]*\|[|\-–—]*\s))$/;
const openPipeHead = (head: string): boolean => {
  const text = oracleText(head);
  return OPEN_PIPE_HEAD_RE.test(text) || OPEN_PIPE_HEAD_RE_CN.test(text);
};

/** Whether a line continues the sourced citation block above it (an indented, non-blank line that is no bullet). */
export const continuesCitationBlock = (line: string): boolean => /^\s+\S/.test(line);

let activeScans = 0;
const waitingScans: Array<() => void> = [];

async function withScanSlot<T>(run: () => Promise<T>): Promise<T> {
  while (activeScans >= MAX_CONCURRENT_CITATION_SCANS) await new Promise<void>(resolve => waitingScans.push(resolve));
  activeScans++;
  try {
    return await run();
  } finally {
    activeScans--;
    waitingScans.shift()?.();
  }
}

/** Live rows' texts, read in batches of at most the engine's staging batch bytes. */
async function* rowTexts(engine: BrainEngine, sourceId: string, rows: readonly ManifestRow[]): AsyncIterable<[ManifestRow, Uint8Array]> {
  for (let i = 0; i < rows.length;) {
    let j = i, bytes = 0;
    while (j < rows.length && (j === i || bytes + rows[j]!.byteLen <= stageBatchBytes(engine.kind))) bytes += rows[j++]!.byteLen;
    const batch = rows.slice(i, j);
    const texts = await engine.readSegmentTexts(sourceId, batch.map(row => row.sha256));
    for (const row of batch) {
      const text = texts.get(Buffer.from(row.sha256).toString('hex'));
      if (!text) throw new Error(`Segment text ${Buffer.from(row.sha256).toString('hex')} of page ${row.pageId} is missing.`);
      yield [row, text];
    }
    i = j;
  }
}

/**
 * The line texts (each at most CITATION_LINE_HEAD_CHARS long) of the citation blocks whose cited page `hidden`
 * (called with the block's raw source) reports unreadable. Truth and timeline are separate physical regions: a region
 * whose bytes do not end on a newline ends its last line there, or that line would merge with the next region's first
 * bullet. A cut line is judged on its head exactly as citationBlocks judges the whole line (Capy cut finding): a
 * line whose dropped tail is blank is the head itself, trimmed; a dash bullet, a pipe bullet with its source in the
 * head, prose and a continuation line read as they do whole. Fail-closed only where the grammar still admits an
 * unseen source: a pipe bullet cut before its source delimiter, or a head that may still become a pipe bullet (its
 * separator, or the pipe in it, sits past the head), reads as a hidden citation. With `any`, the scan stops at the
 * first hidden block and returns its first line only. An error (a missing segment, a failed check) propagates; the
 * callers read it as every line hidden.
 */
export function segmentedHiddenCitationLineTexts(engine: BrainEngine, sourceId: string, page: { id: number; generation: number },
  hidden: (source: string) => Promise<boolean>, opts: { any?: boolean } = {}): Promise<ReadonlySet<string>> {
  return withScanSlot(async () => {
    const out = new Set<string>();
    let blockHidden: boolean | null = null; // the current block: null when it names no source, else whether it is hidden
    // head: the line's first characters; cut: characters were dropped; ink: a dropped character was not whitespace
    // (a blank dropped tail is what the grammar's trailing `\s*` trims, so the head alone is the whole line's answer).
    let head = '', cut = false, ink = false;
    const line = async (): Promise<boolean> => {
      const text = head, wasCut = cut && ink;
      head = ''; cut = false; ink = false;
      // Carbon r12 MUST 1: the open-head test runs before the grammar's own answer on the head, as cutOracle does in
      // the whole-body scan. A head cut inside or at the end of a separator run lets the grammar backtrack one
      // separator character into an empty source ('' with no pipe), which would end the block although the
      // finished line names a source past the head.
      const { source, pipe } = citationLine(text);
      if (wasCut && openPipeHead(text)) {
        blockHidden = true; // the separator or its pipe may sit past the head: a pipe bullet's source is unseen
        out.add(text);
      } else if (source === null && blockHidden !== null && continuesCitationBlock(text)) {
        if (blockHidden) out.add(text);
      } else if (source) {
        blockHidden = await hidden(source);
        if (blockHidden) out.add(text);
      } else if (source === '' && pipe && wasCut) {
        blockHidden = true; // a pipe bullet's source delimiter may sit past the head: judged hidden, never as a label
        out.add(text);
      } else {
        blockHidden = null;
      }
      return opts.any === true && out.size > 0;
    };
    const take = async (chunk: string): Promise<boolean> => {
      for (let at = 0; at < chunk.length;) {
        const nl = chunk.indexOf('\n', at);
        const end = nl === -1 ? chunk.length : nl;
        const room = CITATION_LINE_HEAD_CHARS - head.length;
        if (room > 0) head += chunk.slice(at, Math.min(end, at + room));
        if (end - at > room) {
          cut = true;
          if (!ink) ink = /\S/.test(chunk.slice(at + room, end));
        }
        if (nl === -1) return false;
        if (await line()) return true;
        at = nl + 1;
      }
      return false;
    };
    let region: string | undefined;
    let decoder = new TextDecoder('utf-8');
    for await (const [row, bytes] of rowTexts(engine, sourceId, await engine.readManifest(page.id, { generation: page.generation }))) {
      if (region !== undefined && row.region !== region) {
        if (await take(decoder.decode())) return out;
        decoder = new TextDecoder('utf-8');
        if ((head || cut) && await line()) return out;
      }
      region = row.region;
      if (await take(decoder.decode(bytes, { stream: true }))) return out;
    }
    if (await take(decoder.decode())) return out;
    if (head || cut) await line();
    return out;
  });
}
