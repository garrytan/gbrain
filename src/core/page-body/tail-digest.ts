/**
 * The append precondition's tail digest (Wave B, spec 6.1): sha256 of a region's last min(4096, region bytes) raw
 * stored bytes. get_page body:'none' returns it (tail_sha256) and append_page's expected_tail_sha256 compares against
 * it. A remote caller is never given, and cannot test, a tail holding protected or facts text, or one whose citation
 * blocks name a page that caller cannot read: a hash of hidden text is a guessing oracle. Segmented pages:
 * page-window/segmented.ts tailDigest; inline pages: here.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { PROTECTED_PAIRS } from '../remote-body.ts';
import { protectedRegions } from '../fence-scan.ts';
import { citationBlocks, hiddenCitations } from '../persistence/page-edit.ts';
import { isCitationLimit, newCitationBudget } from '../persistence/citation-budget.ts';
import { readEntryState } from './entry-state.ts';
import type { SplicePage } from './splice.ts';

export const APPEND_TAIL_BYTES = 4096;

export interface RegionTail {
  region: 'truth' | 'timeline';
  /** The region's last min(APPEND_TAIL_BYTES, region bytes) raw bytes. */
  bytes: Uint8Array;
  /** Those bytes hold protected or facts text: withheld from (and not testable by) a remote caller. */
  guarded: boolean;
}

/** The caller's cannot-read predicate a tail digest is guarded with (the read policy, or a stored write's full rule),
 * asked about a cited page in the source the citation names. */
/** `capExempt`: the caller this path exempts from the citation budget (the owner speaking for itself), asked on overflow. */
export type HiddenSlug = ((slug: string, sourceId: string) => Promise<boolean>) & { capExempt?: () => Promise<boolean> };

/**
 * Whether a citation block `hidden` hides reaches the last `APPEND_TAIL_BYTES` bytes of `text`. `partial` text is a
 * region's last rows: a leading indented line may continue a block that began before it, so it counts as hidden.
 * Only the sources of blocks that reach the window are resolved, so the check costs the tail, not the whole region.
 * The append refusal and the get_page body:'none' digest both guard with it: a hash of hidden tail text is a
 * guessing oracle.
 */
export async function tailCitesHidden(engine: BrainEngine, sourceId: string, slug: string, text: string, partial: boolean, hidden: HiddenSlug): Promise<boolean> {
  // `partial` text may be a leading continuation of a block whose bullet sits before it: that line holds no pipe of
  // its own, so the pipe test alone would read the tail as plain text and grade a guess of its hidden detail.
  if (!text.includes('|') && !partial) return false;
  const blocks = citationBlocks(text);
  const ends: number[] = [];
  for (let end = 0, i = 0; i < blocks.length; i++) { end += Buffer.byteLength(blocks[i]!.text, 'utf8') + 1; ends.push(end); }
  const from = Buffer.byteLength(text, 'utf8') - APPEND_TAIL_BYTES;
  const reaching = new Set(blocks.flatMap((block, index) =>
    ends[index]! > from && block.source ? [block.source] : []));
  if (!reaching.size && !(partial && blocks.length && /^\s+\S/.test(blocks[0]!.text) && ends[0]! > from)) return false;
  // Carbon r16 MUST 2: the reaching lines' lookups share one budget; past it the tail reads as hidden (fail closed).
  let sources: ReadonlySet<string> | undefined;
  try { sources = await hiddenCitations(engine, sourceId, text, hidden, { pageSlug: slug, only: reaching, budget: newCitationBudget(hidden.capExempt ?? (async () => false)) }); }
  catch (error) { if (isCitationLimit(error)) return true; throw error; }
  return blocks.some((block, index) =>
    ends[index]! > from && (sources?.has(block.source) || (partial && index === 0 && /^\s+\S/.test(block.text))));
}

export const tailSha256 = (tail: RegionTail) => createHash('sha256').update(tail.bytes).digest('hex');

/** The tail of an inline region's raw text, guarded when a facts or takes fence (or an unclosed opener) reaches it. */
export function inlineRegionTail(text: string, region: 'truth' | 'timeline'): RegionTail {
  const raw = Buffer.from(text, 'utf8');
  const from = Math.max(0, raw.length - APPEND_TAIL_BYTES);
  const { regions, truncatedAt } = protectedRegions(text, PROTECTED_PAIRS);
  const at = (index: number) => Buffer.byteLength(text.slice(0, index), 'utf8');
  return { region, bytes: raw.subarray(from), guarded: (truncatedAt !== -1 && at(truncatedAt) < raw.length) || regions.some(r => at(r.end) > from) };
}

/**
 * The tail of a segmented region: its last rows' raw text, guarded when one of those rows holds a protected or facts
 * region or `hidden` text. The get_page `body: 'none'` tail digest guards with the same walk-back and the same
 * citation rule (page-window/segmented.ts tailDigest), so an append precondition and a read-side digest never
 * disagree. Lives here, beside the tail family it shares the window and the guard rule with (carbon r10 MUST 1):
 * the read path and the append path import it from this module, so no read module eager-imports the append path,
 * whose write modules (page-mutations, journal, PGLite WAL repair) must never load on a cold get_page.
 */
export async function segmentedRegionTail(engine: BrainEngine, sourceId: string, slug: string, page: Pick<SplicePage, 'id' | 'generation'>, region: 'truth' | 'timeline', hidden?: HiddenSlug): Promise<RegionTail> {
  const rows = await engine.executeRaw<{ sha256: Uint8Array; byte_len: number; cut_kind: string; guarded: boolean; entry_state: unknown }>
    (`SELECT sha256, byte_len, cut_kind, entry_state,
      (protected_regions <> '[]'::jsonb OR facts_slots <> '[]'::jsonb) AS guarded FROM page_body_manifest
    WHERE page_id=$1 AND staging_id IS NULL AND gen_from<=$2 AND (gen_to IS NULL OR gen_to>$2) AND region=$3 AND byte_len > 0
    ORDER BY seq DESC LIMIT 8`, [page.id, page.generation, region]);
  const tail: typeof rows = [];
  for (let i = 0, bytes = 0; i < rows.length && bytes < APPEND_TAIL_BYTES; i++) { tail.unshift(rows[i]!); bytes += Number(rows[i]!.byte_len); }
  if (!tail.length) return { region, bytes: new Uint8Array(), guarded: false };
  // A tail row that begins mid-line (`entry_state.at: 'mid'`) has no line start to classify, and a tail whose first
  // line is an indented continuation cannot attribute its block without the bullet above it — one giant line can span
  // several rows. Walk back through the rows before the window, joining every walked row's text in front of the scan,
  // until the scan begins at a line the citation scanner can attribute (a complete line that starts at column 0) or
  // the fetched rows run out. Only then does a citation the caller cannot read that reaches the window guard the tail;
  // a caller who can read every cited page keeps its digest, exactly as an unsegmented page grades. A line spanning
  // every fetched row (over about 7 MiB) stays unclassifiable, so remote hash grading fails closed rather than turn
  // hidden text into an oracle.
  const earliest = tail[0]!;
  const texts = await engine.readSegmentTexts(sourceId, tail.map(r => r.sha256));
  const fetched = new Map(texts);
  const textOf = async (row: (typeof rows)[number]): Promise<string> => {
    const hex = Buffer.from(row.sha256).toString('hex');
    let text = fetched.get(hex);
    if (!text) {
      const read = await engine.readSegmentTexts(sourceId, [row.sha256]);
      text = read.get(hex);
      if (!text) throw new Error(`Segment text ${hex} of page ${page.id} is missing.`);
      fetched.set(hex, text);
    }
    return Buffer.from(text).toString('utf8');
  };
  const raw = Buffer.concat(tail.map(r => {
    const text = texts.get(Buffer.from(r.sha256).toString('hex'));
    if (!text) throw new Error(`Segment text ${Buffer.from(r.sha256).toString('hex')} of page ${page.id} is missing.`);
    return text;
  }));
  let scan = raw.toString('utf8');
  const firstLine = scan.slice(0, scan.indexOf('\n') + 1 || scan.length);
  let unclassifiable = readEntryState(earliest.entry_state)?.at === 'mid' || /^\s/.test(firstLine);
  for (let i = tail.length; unclassifiable && i < rows.length; i++) {
    scan = await textOf(rows[i]!) + scan;
    if (readEntryState(rows[i]!.entry_state)?.at !== 'mid') {
      const joined = scan.slice(0, scan.indexOf('\n') + 1 || scan.length);
      if (!/^\s/.test(joined)) unclassifiable = false;
    }
  }
  const guarded = tail.some(r => r.guarded) || (!!hidden && (unclassifiable || await tailCitesHidden(engine, sourceId, slug, scan, true, hidden)));
  return { region, bytes: raw.subarray(Math.max(0, raw.length - APPEND_TAIL_BYTES)), guarded };
}

/** An inline page's stored regions, read raw (no withdrawal overlay), as the append path compares them. */
export async function inlineRegions(engine: Pick<BrainEngine, 'executeRaw'>, pageId: number): Promise<{ truth: string; timeline: string }> {
  const [row] = await engine.executeRaw<{ compiled_truth: string | null; timeline: string | null }>('SELECT compiled_truth, timeline FROM pages WHERE id=$1', [pageId]);
  return { truth: row?.compiled_truth ?? '', timeline: row?.timeline ?? '' };
}

/** get_page body:'none' for an inline page: the digest of its last non-empty region's tail, as tailDigest reports a
 * segmented page's. `cites` (the caller's source, slug and cannot-read predicate) withholds the digest when a
 * citation block reaching the tail names a page the caller cannot read, or when that check cannot run: a hash of
 * hidden text is a guessing oracle there too. */
export async function inlineTailDigest(engine: BrainEngine, pageId: number, remote: boolean,
  cites?: { sourceId: string; slug: string; hidden: HiddenSlug }): Promise<{ tail_sha256: string; tail_region: string } | Record<string, never>> {
  const { truth, timeline } = await inlineRegions(engine, pageId);
  const text = timeline ? timeline : truth;
  const tail = timeline ? inlineRegionTail(timeline, 'timeline') : inlineRegionTail(truth, 'truth');
  if (remote && cites) {
    try {
      if (await tailCitesHidden(engine, cites.sourceId, cites.slug, text, false, cites.hidden)) return {};
    } catch { // silent-read-ok: a citation check that cannot run withholds the digest instead of grading a guess
      return {};
    }
  }
  return remote && tail.guarded ? {} : { tail_sha256: tailSha256(tail), tail_region: tail.region };
}
