/**
 * Wave B (spec 6.1): append_page. Text added to the end of a page region, idempotent by request_id, in time
 * proportional to the text added. The journal intent holds the appended text (or, from an upload session, a
 * reference to its staged parts), never the body.
 *
 * - A segmented page splices the text onto its region's tail (page-body/splice.ts): the tail segment is segmented
 *   again with the text, its new segments are staged and chunked, the content_hash resumes from the midstate before
 *   it, and nothing before the tail is read. A change of the region's fence trust restages the whole body
 *   (`rescanned: true` in the receipt).
 * - An inline page composes the new body and takes put_page's write path, which promotes it when the result crosses
 *   the segmented threshold.
 *
 * Preconditions are optional: `expected_revision` (`revision_changed`) and `expected_tail_sha256`, the sha256 of the
 * region's last min(4096, region bytes) raw bytes as get_page body:'none' returns it (`tail_changed`). A remote
 * caller is never shown, and cannot test, a tail that holds protected or facts text (a hash of hidden text is a
 * guessing oracle), as get_page withholds it.
 *
 * The segmented path writes its derived rows for the appended text after commit as any segmented write does (chunks,
 * embeddings). A remote append to the compiled truth records the bytes it added (`mentionRange`) for its `links` effect,
 * which mines those bytes alone (#7122, effect-links.ts); timeline rows and fence projections of the appended text follow
 * PR 4's incremental derivation.
 */
import { normalizeSlug } from '../utils.ts';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../operations.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../links-fence.ts';
import { bareTimelineSectionLine, FENCE_TOGGLE_RE, isBareTimelineHeading, parseMarkdown, serializePageToMarkdown, timelineSentinelKind } from '../markdown.ts';
import { buildContentFlagMarker, CONTENT_FLAG_KEY, isQuarantined } from '../quarantine.ts';
import { sizeStateField } from '../page-embedding-budget.ts';
import { assertKnowledgePublicationAllowed } from '../shared-skills/knowledge-guard.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { contentRefusalError, loadImportSanityConfig } from '../import-screen.ts';
import { assessWriteGate, DEFAULT_WRITE_GATE_CONFIG, frontmatterText, stripManagedFenceRows, writeGateApplies, writeGateDetail } from '../write-gate.ts';
import { applyTrustAllowRules } from '../trust/allow-rules.ts';
import { gateField, gateInput } from '../trust/gate-outcomes.ts';
import { recordPageGateReceipt } from '../write-gate-store.ts';
import { pageGateTrust, pageWriteTrust, recordAgentPageLowering, stampPageTrustMarker, storedPageTier } from '../trust/page-write.ts';
import { readPageBodyPolicy } from '../page-body/limits.ts';
import { isSegmentedPage, withoutBody } from '../page-body/page-shape.ts';
import { openSegmentedBody, readBodyRange } from '../page-body/read-range.ts';
import { ledgerApplies } from '../page-body/segment-ledger.ts';
import { buildSegmentedProjection } from '../page-body/projection.ts';
import { segmentWriteScope } from '../page-body/ingest.ts';
import { spliceSegmentedBody, splicePage, type BodyReplacement, type SplicePage } from '../page-body/splice.ts';
import { TIMELINE_SEPARATOR } from '../page-window/document.ts';
import { APPEND_TAIL_BYTES, inlineRegions, inlineRegionTail, type RegionTail } from '../page-body/tail-digest.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { pageIdentityError } from './page-identity.ts';
import { assertSegmentedCitationsReadable, citationBlocks, hiddenCitations, writerCannotRead } from './page-edit.ts';
import { readEntryState } from '../page-body/entry-state.ts';
import { remoteTargetHidden } from './page-visibility.ts';
import { remoteLinkHint } from './page-advisories.ts';
import { applySegmentedBody, materializedSnapshot, sealSegmentedPage } from './segmented-apply.ts';
import { StreamedFileContent } from './large-file.ts';
import { pageDatabaseOnlyPublication, pageFix, pageRefusal, preparePageMutation, prepareFileTarget, snapshotLedger } from './page-prepare.ts';
import { submitPageMutation } from './page-mutations.ts';
import { stagedUploadText } from './page-upload.ts';
import { isWriteRequestId } from './types.ts';
import type { PreparedMutation } from './coordinator.ts';
import type { WriteAuthority, WriteRequest } from './model.ts';
import type { ClaimPhaseClock } from './claim-phase.ts';

/** The most text one append_page call carries; a larger append goes through an upload session (mode 'append'). */
export const APPEND_TEXT_MAX_BYTES = 4 * 1024 * 1024;

export type AppendRegion = 'auto' | 'truth' | 'timeline';
export type AppendSeparator = 'auto' | 'none';
/** Staged parts of an upload session holding the text (lane 3b's commit_page_upload, mode 'append'). */
export interface AppendBodyRef { kind: 'staging'; staging_id: string; sha256: string; bytes: number }

export interface AppendPageInput {
  slug: string;
  source_id?: string;
  /** Exactly one of text and body_ref. */
  text?: string;
  body_ref?: AppendBodyRef;
  request_id: string;
  expected_revision?: string;
  expected_tail_sha256?: string;
  region?: AppendRegion;
  separator?: AppendSeparator;
  wait_ms?: unknown;
}

interface AppendIntent {
  kind: 'append_page';
  text?: string;
  body_ref?: AppendBodyRef;
  region: AppendRegion;
  separator: AppendSeparator;
  preconditions: { expected_revision?: string; expected_tail_sha256?: string };
}

/**
 * @internal The forced probe of the append cost test (test/large-pages/append-cost.test.ts): every segmented append
 * restages the whole body, as an append by put_page rewrite would.
 */
export const appendProbe = { fullRewrite: false };

const MARKERS = [FACTS_FENCE_BEGIN, FACTS_FENCE_END, TAKES_FENCE_BEGIN, TAKES_FENCE_END];
const SHA256 = /^[0-9a-f]{64}$/;
const invalid = (message: string, suggestion: string) => opError('invalid_params', message, suggestion);

/** Rejects appended text append_page never writes; the same rules for an inline and a segmented page. */
function assertAppendText(text: string): void {
  if (!text.length) throw invalid('append_page text is empty.', 'Pass the text to add as text.');
  if (text.includes('\0')) throw invalid('append_page text contains a NUL byte.', 'Pass text without NUL bytes; binary files are stored with file_upload.');
  if (!text.isWellFormed()) throw invalid('append_page text contains a lone UTF-16 surrogate.', 'Pass well-formed text.');
  if (MARKERS.some(marker => text.includes(marker))) {
    throw invalid('append_page text contains a protected facts or takes fence marker.',
      'Write facts with remember and takes with takes_add; append_page adds ordinary text only.');
  }
  if (text.includes(LINKS_FENCE_BEGIN) || text.includes(LINKS_FENCE_END)) {
    throw opError('append_links_fence', 'append_page text contains a links fence marker, so nothing was appended.',
      'Write each link with add_link (from, to, link_type); append_page adds ordinary text only.', { fix: {
        mcp: { tool: 'add_link', arguments: { from: '<FROM>', to: '<TO>', link_type: '<LINK_TYPE>' } },
        inputs: [{ name: 'FROM', how: 'The slug of the page you appended to.' }, { name: 'TO', how: 'The slug of the page one row of your links table points to.' },
          { name: 'LINK_TYPE', how: 'That row\'s type (omit link_type for an untyped link).' }],
        consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Adds the link as one row of the page\'s links section, keeping the rows already there; repeat it for each row.' } });
  }
  if (text.split('\n').some(line => timelineSentinelKind(line.trim()) === 'marker')) {
    throw invalid('append_page text contains a timeline sentinel line.', 'Pass region: \'timeline\' to add to the timeline, and drop the sentinel line from text.');
  }
}

function parseAppendInput(input: AppendPageInput): AppendIntent {
  if (typeof input.slug !== 'string' || !input.slug) throw invalid('append_page requires slug.', 'Pass the slug of the page to append to.');
  if (typeof input.request_id !== 'string' || !input.request_id) {
    throw invalid('append_page requires request_id.', 'Pass a new request_id (a UUID) for each append; a retry with the same request_id never appends twice.');
  }
  const region = input.region ?? 'auto';
  if (!['auto', 'truth', 'timeline'].includes(region)) throw invalid('region must be auto, truth or timeline.', 'Omit region to append to the last non-empty region.');
  const separator = input.separator ?? 'auto';
  if (!['auto', 'none'].includes(separator)) throw invalid('separator must be auto or none.', 'Omit separator to insert one newline when the tail lacks one.');
  if (input.expected_revision !== undefined && !isWriteRequestId(input.expected_revision)) {
    throw invalid('expected_revision must be the UUID returned by a page read.', 'Read the page with get_page body: \'none\' and pass its revision unchanged.');
  }
  const tail = input.expected_tail_sha256;
  if (tail !== undefined && (typeof tail !== 'string' || !SHA256.test(tail.toLowerCase()))) {
    throw invalid('expected_tail_sha256 must be a lowercase hex sha256.', 'Pass tail_sha256 from get_page body: \'none\' unchanged.');
  }
  if ((input.text === undefined) === (input.body_ref === undefined)) throw invalid('append_page takes exactly one of text and body_ref.', 'Pass the text to add as text.');
  if (input.text !== undefined) {
    if (typeof input.text !== 'string') throw invalid('append_page text must be a string.', 'Pass the text to add as text.');
    const bytes = Buffer.byteLength(input.text, 'utf8');
    if (bytes > APPEND_TEXT_MAX_BYTES) {
      throw opError('request_too_large', `append_page text is ${bytes} bytes, over the ${APPEND_TEXT_MAX_BYTES}-byte limit of one call.`,
        'Nothing was admitted. Send a larger append through an upload session: begin_page_upload with mode: \'append\', then upload_page_part and commit_page_upload.');
    }
    assertAppendText(input.text);
  } else {
    const ref = input.body_ref!;
    if (ref?.kind !== 'staging' || !isWriteRequestId(ref.staging_id) || typeof ref.sha256 !== 'string' || !SHA256.test(ref.sha256)
      || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0) throw invalid('body_ref must name a sealed upload staging.', 'Commit the upload session with commit_page_upload.');
  }
  return { kind: 'append_page', ...(input.text !== undefined ? { text: input.text } : { body_ref: { kind: 'staging', staging_id: input.body_ref!.staging_id,
    sha256: input.body_ref!.sha256, bytes: input.body_ref!.bytes } }), region, separator,
    preconditions: { ...(input.expected_revision ? { expected_revision: input.expected_revision.toLowerCase() } : {}),
      ...(tail ? { expected_tail_sha256: tail.toLowerCase() } : {}) } };
}

/**
 * Admit one append (append_page, and lane 3b's commit_page_upload for mode 'append' with `body_ref`) and wait for its
 * receipt as put_page does. A `tail_changed` refusal carries the current tail digest when the caller may see it.
 */
export async function admitPageAppend(ctx: OperationContext, input: AppendPageInput, opts: { stagedBody?: true; includeDanglingLinks?: true } = {}): Promise<Record<string, unknown>> {
  const intent = parseAppendInput(input);
  const params = { slug: input.slug, ...(input.source_id !== undefined ? { source_id: input.source_id } : {}), request_id: input.request_id,
    ...(input.wait_ms !== undefined ? { wait_ms: input.wait_ms } : {}), ...intent };
  try {
    return await submitPageMutation(ctx, { operation: 'append_page', params, ...opts });
  } catch (error) {
    if (!(error instanceof OperationError) || (error.canonical ?? error.code) !== 'tail_changed') throw error;
    const sourceId = String(error.receiptFields?.source_id ?? input.source_id ?? ctx.sourceId ?? 'default');
    const slug = normalizeSlug(String(error.receiptFields?.slug ?? input.slug));
    const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId });
    // The digest is withheld when the tail holds a citation this caller cannot read, or when that check fails. The
    // stored request's own write authority decides — the same predicate publication's tail guard used
    // (writerCannotRead: visibility, the effective trust floor, the filter policy and the re-derivation hold) — so the
    // admission refusal never discloses a digest the publication refusal withheld. A stored request that cannot be
    // read falls back to the read-policy-only check.
    const hidden = ctx.remote !== false ? await storedAppendHidden(ctx.engine, error, sourceId) : undefined;
    const found = snapshot && !snapshot.page.deleted_at ? await regionTail(ctx.engine, snapshot, intent.region, hidden).catch(() => null) : null;
    const tail = found && !(ctx.remote !== false && found.guarded) ? found : null;
    Object.assign(error, tailChangedError(sourceId, slug, tail));
    throw error;
  }
}

/** The tail-digest hiding rule of the stored append request itself (see admitPageAppend): the stored write authority's
 * full cannot-read predicate, or the read-policy-only check when the row cannot be read. */
async function storedAppendHidden(engine: BrainEngine, error: OperationError, sourceId: string): Promise<HiddenSlug> {
  const fields = error.receiptFields;
  const requestId = (error as { writeRequest?: { request_id?: unknown } }).writeRequest?.request_id;
  try {
    if (fields?.principal_kind && fields?.principal_id && typeof requestId === 'string' && isWriteRequestId(requestId)) {
      const [row] = await engine.readWriteRequestsByRequestIds(String(fields.principal_kind), String(fields.principal_id), [requestId]);
      const authority = (row?.authority ?? null) as WriteAuthority | null;
      if (authority?.remote) return writerCannotRead(engine, authority);
    }
  } catch { // silent-read-ok: the read-policy-only fallback still withholds a revoked citation's digest, and a failed stored-read must not break the caller's own refusal rewrite
    return (at: string) => remoteTargetHidden(engine, true, sourceId, at);
  }
  return (at: string) => remoteTargetHidden(engine, true, sourceId, at);
}

/** The region an append targets: `auto` is the last non-empty region (the timeline when it holds text). */
const targetRegion = (region: AppendRegion, hasTimeline: boolean): 'truth' | 'timeline' => region === 'auto' ? (hasTimeline ? 'timeline' : 'truth') : region;
const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

type HiddenSlug = (slug: string) => Promise<boolean>;

/**
 * Whether a citation block `hidden` hides reaches the last `APPEND_TAIL_BYTES` bytes of `text`. `partial` text is a
 * region's last rows: a leading indented line may continue a block that began before it, so it counts as hidden.
 * Only the sources of blocks that reach the window are resolved, so the check costs the tail, not the whole region.
 */
async function tailCitesHidden(engine: BrainEngine, sourceId: string, slug: string, text: string, partial: boolean, hidden: HiddenSlug): Promise<boolean> {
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
  const sources = await hiddenCitations(engine, sourceId, text, hidden, { pageSlug: slug, only: reaching });
  return blocks.some((block, index) =>
    ends[index]! > from && (sources?.has(block.source) || (partial && index === 0 && /^\s+\S/.test(block.text))));
}

/** The tail of a segmented region: its last rows' raw text, guarded when one of those rows holds a protected or facts region or `hidden` text. */
async function segmentedRegionTail(engine: BrainEngine, sourceId: string, slug: string, page: Pick<SplicePage, 'id' | 'generation'>, region: 'truth' | 'timeline', hidden?: HiddenSlug): Promise<RegionTail> {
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

/** The tail an append to `region` of the page in `snapshot` extends, raw; null for a segmented page that stopped being one. */
async function regionTail(engine: BrainEngine, snapshot: PageSnapshot, region: AppendRegion, hidden?: HiddenSlug): Promise<RegionTail | null> {
  if (isSegmentedPage(snapshot.page)) {
    const page = await splicePage(engine, Number(snapshot.page.id));
    return page && segmentedRegionTail(engine, snapshot.page.source_id, snapshot.page.slug, page, targetRegion(region, page.bodyBytes > page.truthBytes), hidden);
  }
  const { truth, timeline } = await inlineRegions(engine, Number(snapshot.page.id));
  const target = targetRegion(region, !!timeline);
  const text = target === 'timeline' ? timeline : truth, tail = inlineRegionTail(text, target);
  return !tail.guarded && hidden && await tailCitesHidden(engine, snapshot.page.source_id, snapshot.page.slug, text, false, hidden) ? { ...tail, guarded: true } : tail;
}

function tailChangedError(sourceId: string, slug: string, tail: RegionTail | null): { fix: ReturnType<typeof readFix>; detail: string } {
  const current = tail ? sha256Hex(tail.bytes) : null;
  const read = readFix(current ? `Returns the current revision and tail_sha256 (now ${current}).` : 'Returns the current revision and size.', {
    argv: ['gbrain', 'get', '--source', sourceId, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, body: 'none' } } });
  return { detail: JSON.stringify({ current_tail_sha256: current, ...(tail ? { tail_region: tail.region } : {}) }),
    fix: current ? { ...read, then: { mcp: { tool: 'append_page', arguments: { slug, source_id: sourceId, expected_tail_sha256: current } }, consent: [], actor: 'agent',
      why: 'Appends against the current tail, once the reread shows the text is still missing.', requires_exclusive: false,
      inputs: [{ name: 'text', how: 'the text to add' }, { name: 'request_id', how: 'a new request_id' }] } } : read };
}

function tailRefusal(row: WriteRequest, region: string): OperationError {
  return opError('tail_changed', `The ${region} tail of page ${row.slug} no longer has the expected sha256, so nothing was appended.`,
    `Another write changed the end of the page. Read it again (get_page body: 'none' returns tail_sha256), check whether the text is still missing, and append against the current tail with a new request_id.`,
    { fix: pageFix(row.source_id, row.slug) });
}

function revisionRefusal(row: WriteRequest, current: string): OperationError {
  return opError('revision_changed', `Page ${row.slug} changed since expected_revision was read (now ${current}), so nothing was appended.`,
    'Read the page again with get_page body: \'none\' and append against its current revision with a new request_id, or omit expected_revision to append unconditionally.',
    { detail: JSON.stringify({ current_revision: current }),
      fix: readFix('Returns the current revision and size.', { argv: ['gbrain', 'get', '--source', row.source_id, '--', row.slug],
        mcp: { tool: 'get_page', arguments: { slug: row.slug, source_id: row.source_id, body: 'none' } } }) });
}

/** The appended text: the intent's, or an upload session's staged parts read back in order and checked against the reference. */
async function appendedText(engine: BrainEngine, intent: AppendIntent): Promise<string> {
  if (intent.text !== undefined) return intent.text;
  const ref = intent.body_ref!;
  const text = await stagedUploadText(engine, ref);
  if (text === null) {
    throw opError('body_staging_expired', 'The staged text of this append is gone or changed, so nothing was appended.',
      'Begin a new upload session and send the text again.', { detail: JSON.stringify({ staging_id: ref.staging_id }) });
  }
  assertAppendText(text);
  return text;
}

/**
 * O(1)-memory streaming equivalent of `needsEmptyTimelineSentinel` (markdown.ts) over streamed truth bytes:
 * detects whether an emitted timeline-less truth region holds a bare dated `## Timeline` / `## History` section
 * that `splitBody` would peel off on reimport unless guarded by a trailing empty `<!-- timeline -->` sentinel.
 */
class StreamedTruthSentinelTracker {
  // Collapse any consecutive run of >=3 whitespace chars or >=3 '*' chars to length 2 before capping at 64 chars.
  // Every regex in findBareTimelineSection (FENCE_TOGGLE_RE, isBareTimelineHeading, bareTimelineSectionLine,
  // DATED_BULLET_RE) is invariant under this compression and finishes well before char 64, giving O(1) memory
  // with exact grammar equivalence on arbitrary-length lines.
  private static readonly MAX_COMPRESSED_CHARS = 64;
  private readonly decoder = new StringDecoder('utf8');
  private line = '';
  private sawLineChar = false;
  private wsRun = 0;
  private starRun = 0;
  private inFence = false;
  private sawContent = false;
  private candidate: { datedBullets: number } | null = null;
  private foundBareSection = false;

  private feedText(text: string): void {
    let i = 0;
    const len = text.length;
    while (i < len && !this.foundBareSection) {
      if (this.line.length >= StreamedTruthSentinelTracker.MAX_COMPRESSED_CHARS) {
        const nl = text.indexOf('\n', i);
        if (nl === -1) return;
        this.flushLine();
        i = nl + 1;
        continue;
      }
      const ch = text[i]!;
      if (ch === '\n') {
        this.flushLine();
        i++;
        continue;
      }
      this.sawLineChar = true;
      const c = text.charCodeAt(i);
      const isWs = c <= 0x20
        ? (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0b || c === 0x0c)
        : (c >= 0xa0 && /\s/.test(ch));
      if (isWs) {
        this.wsRun++;
        this.starRun = 0;
        if (this.wsRun <= 2) this.line += ch;
      } else if (ch === '*') {
        this.starRun++;
        this.wsRun = 0;
        if (this.starRun <= 2) this.line += ch;
      } else {
        this.wsRun = 0;
        this.starRun = 0;
        this.line += ch;
      }
      i++;
    }
  }

  private flushLine(): void {
    const raw = this.line;
    this.line = '';
    this.sawLineChar = false;
    this.wsRun = 0;
    this.starRun = 0;
    this.onLine(raw);
  }

  push(chunk: Uint8Array): void {
    if (this.foundBareSection || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const text = this.decoder.write(buf);
    if (text.length > 0) this.feedText(text);
  }

  finish(): boolean {
    if (!this.foundBareSection) {
      const tail = this.decoder.end();
      if (tail.length > 0) this.feedText(tail);
      if (this.sawLineChar) this.flushLine();
      if (this.candidate && this.candidate.datedBullets > 0) this.foundBareSection = true;
    }
    return this.foundBareSection;
  }

  private onLine(line: string): void {
    if (this.foundBareSection) return;
    if (this.candidate !== null) {
      const step = bareTimelineSectionLine(line, this.candidate.datedBullets);
      if (step === 'end') {
        if (this.candidate.datedBullets > 0) { this.foundBareSection = true; return; }
        this.candidate = null;
      } else if (step === 'bullet') {
        this.candidate.datedBullets++;
        this.sawContent = true;
        return;
      } else if (step === 'blank' || step === 'wrap') {
        if (FENCE_TOGGLE_RE.test(line)) this.inFence = !this.inFence;
        if (line.trim().length > 0) this.sawContent = true;
        return;
      } else {
        this.candidate = null;
      }
    }
    if (FENCE_TOGGLE_RE.test(line)) {
      this.inFence = !this.inFence;
      this.sawContent = true;
      return;
    }
    if (!this.inFence && this.sawContent && isBareTimelineHeading(line)) {
      this.candidate = { datedBullets: 0 };
    }
    if (line.trim().length > 0) this.sawContent = true;
  }
}

/** The new Markdown file of a segmented page: its stored regions with `replacements` applied (a ledger that rewrites bytes refuses: null). */
async function splicedPageFile(engine: BrainEngine, snapshot: PageSnapshot, frontmatter: Record<string, unknown>, replacements: readonly BodyReplacement[],
  appendTo?: 'truth' | 'timeline'): Promise<StreamedFileContent | null> {
  const ledger = snapshotLedger(snapshot);
  if (!appendTo && ledgerApplies(ledger)) return null;
  const head = serializePageToMarkdown({ ...withoutBody(snapshot.page), frontmatter, compiled_truth: '', timeline: '' } as never, snapshot.tags).slice(0, -1);
  const pageId = Number(snapshot.page.id);
  const produce = async function* (exec: BrainEngine): AsyncIterable<Uint8Array | string> {
    const body = await openSegmentedBody(exec, { pageId, ledger });
    // Exact same region ownership rule as page-body/splice.ts: an insertion at truthBytes appends to truth.
    const regionOf = (r: BodyReplacement): 'truth' | 'timeline' =>
      body.bodyBytes > body.truthBytes && (r.start === r.end ? r.start > body.truthBytes : r.start >= body.truthBytes) ? 'timeline' : 'truth';
    yield head;
    const truthTracker = new StreamedTruthSentinelTracker();
    let separated = false;
    for (const region of ['truth', 'timeline'] as const) {
      const pieces = async function* (): AsyncIterable<Uint8Array> {
        let first = true;
        for await (const piece of readBodyRange(exec, { pageId, space: 'stored', start: 0, end: Infinity, audience: 'trusted', region, body })) {
          if (appendTo) { yield piece.bytes; continue; }
          if (!piece.bytes.length) continue;
          const start = piece.storedStart, end = start + piece.bytes.length;
          const mine = replacements.filter(r => r.start === r.end
            ? regionOf(r) === region && (r.start > start || (first && r.start === start)) && r.start <= end
            : r.start < end && r.end > start);
          first = false;
          let cur = start;
          for (const r of mine) {
            if (r.start === r.end || r.start >= start) {
              if (r.start > cur) yield piece.bytes.subarray(cur - start, r.start - start);
              if (r.bytes.length) yield r.bytes;
              cur = r.start === r.end ? r.start : Math.min(r.end, end);
            } else {
              cur = Math.max(cur, Math.min(r.end, end));
            }
          }
          if (cur < end) yield piece.bytes.subarray(cur - start);
        }
        if (appendTo === region) {
          for (const r of replacements) yield r.bytes;
        } else if (!appendTo && first) {
          for (const r of replacements) {
            if (r.start === r.end && regionOf(r) === region && r.bytes.length) yield r.bytes;
          }
        }
      };
      for await (const bytes of pieces()) {
        if (!bytes.length) continue;
        if (region === 'truth') truthTracker.push(bytes);
        if (region === 'timeline' && !separated) { yield TIMELINE_SEPARATOR; separated = true; }
        yield bytes;
      }
    }
    if (!separated && truthTracker.finish()) yield '\n\n<!-- timeline -->';
    yield '\n';
  };
  return StreamedFileContent.measure(engine, produce);
}

export interface SegmentedSpliceRequest {
  /** The replacements to publish, from the live page's metadata; null declines (the caller takes its whole-body path). */
  replacements(page: SplicePage): Promise<{ replacements: BodyReplacement[]; appendTo?: 'truth' | 'timeline'; outcome?: Record<string, unknown> } | null>;
  /** Restage the whole body (appendProbe). */
  full?: boolean;
  /**
   * #10589: the page's new Markdown file from the frontmatter the write stamps, for a splice whose file its caller already
   * renders (a facts fence edit, which writes the file its whole-body path would); otherwise the stored regions with the
   * replacements applied.
   */
  file?: (frontmatter: Record<string, unknown>) => string;
}

/**
 * The publication of a splice of a segmented page (append_page, segmented edit_page): stage the touched segments,
 * then, in the publication transaction, version the page, flip the generation and reseal it when every occurrence has
 * chunks; as put_page, the write stamps the writer's trust marker and files a lowering. Null when the splice does not
 * apply: an external_untrusted write the gate scans whole, an always-loaded core page, a change that creates or empties
 * a region, or a file a withdrawal ledger rewrites. The caller then takes its whole-body path.
 */
export async function prepareSegmentedSpliceMutation(engine: BrainEngine, row: WriteRequest, stored: PageSnapshot, request: SegmentedSpliceRequest): Promise<PreparedMutation | null> {
  const source = { sourceId: row.source_id };
  const frontmatter: Record<string, unknown> = { ...(stored.page.frontmatter ?? {}) };
  if (frontmatter.always_load !== undefined || frontmatter.core_priority !== undefined) return null;
  const [, pack, storedTier] = await Promise.all([assertKnowledgePublicationAllowed(engine, row),
    loadActivePackForEngine(engine, { remote: row.authority.remote, sourceId: row.source_id }).catch(() => null), storedPageTier(engine, row.source_id, row.slug)]);
  const trust = pageWriteTrust(row, frontmatter);
  const gateTrust = pageGateTrust(row, trust, storedTier);
  const gateConfig = (await loadImportSanityConfig(engine)).writeGate ?? DEFAULT_WRITE_GATE_CONFIG;
  if (gateTrust?.tier === 'external_untrusted' && writeGateApplies(gateTrust.tier, gateConfig)) return null;
  const pageId = Number(stored.page.id);
  const page = await splicePage(engine, pageId);
  if (!page) return null;
  const built = await request.replacements(page);
  if (!built) return null;
  const policy = await readPageBodyPolicy(engine);
  const bodyBytes = built.replacements.reduce((n, r) => n + r.bytes.length - (r.end - r.start), page.bodyBytes);
  if (bodyBytes > policy.maxBytes && bodyBytes > page.bodyBytes) {
    throw contentRefusalError({ code: 'file_too_large', message: `File too large (${bodyBytes} bytes): page ${row.slug} would be over pages.max_bytes (${policy.maxBytes}), so nothing was written.` },
      `Page ${row.slug} is near the configured page ceiling, so this write refuses on every retry. Start a new page for further text, or ask the owner to raise pages.max_bytes.`,
      { fix: pageFix(row.source_id, row.slug) });
  }
  stampPageTrustMarker(row, frontmatter, trust, storedTier, stored.page.frontmatter);
  // As put_page's gate (import-screen.ts settleContentDisposition), over the new text only: the stored text was assessed when it was written.
  const gate = gateTrust && writeGateApplies(gateTrust.tier, gateConfig) ? await applyTrustAllowRules(engine, assessWriteGate([['title', stored.page.title],
    ['body', stripManagedFenceRows(built.replacements.map(r => Buffer.from(r.bytes).toString('utf8')).join('\n'))], ['frontmatter', frontmatterText(frontmatter)]],
    gateInput(gateTrust, row.id), gateConfig), { sourceId: row.source_id, sourceUri: gateTrust.origin?.source_uri ?? null }) : null;
  if (gate?.verdict === 'flag' && !isQuarantined(frontmatter)) frontmatter[CONTENT_FLAG_KEY] = buildContentFlagMarker('instruction_like', writeGateDetail(gate));
  const content = !row.worktree_id ? undefined : request.file ? request.file(frontmatter) : await splicedPageFile(engine, stored, frontmatter, built.replacements, built.appendTo);
  if (content === null) return null;
  const quarantined = isQuarantined(frontmatter);
  const splice = await spliceSegmentedBody(engine, { sourceId: row.source_id, slug: row.slug, page, frontmatter, tags: stored.tags, replacements: built.replacements,
    owner: { kind: row.operation === 'append_page' ? 'append' : 'edit', principalKind: row.principal_kind, principalId: row.principal_id, baseRevision: stored.revision },
    chunking: { quarantined, tier: page.crTier, corpusGeneration: page.corpusGeneration }, full: request.full });
  if (!splice) return null;
  const { prepared } = splice;
  const abort = () => engine.setBodyStagingState(prepared.stagingId, 'aborted').catch(() => undefined);
  try {
    const file = content ? await prepareFileTarget(engine, row, stored, content, undefined, { activePack: pack?.manifest, remote: row.authority.remote }) : undefined;
    const { flipRetireMaxRows } = policy;
    let applied: { complete: boolean } | null = null;
    return { observedRevision: stored.revision, file,
      // Publication re-runs the citation scan on the locked snapshot for an edit: a page the edit cites that was
      // revoked while the request waited refuses the edit whole, as admission did (live authorization inside the
      // publication transaction). An append is not gated by it: admission's tail guard is its citation check, the
      // same one the inline path keeps, and the refusal codes are edit_page's.
      ...(row.authority.remote && row.operation === 'edit_page' ? { validate: async (tx: BrainEngine) => {
        const locked = await splicePage(tx, pageId);
        if (locked) await assertSegmentedCitationsReadable(tx, row.authority, locked, row.slug);
      } } : {}),
      ...await pageDatabaseOnlyPublication(engine, row, file), ...(trust ? { trust } : {}),
      apply: async tx => {
        await tx.createVersion(row.slug, source);
        applied = await applySegmentedBody(tx, { slug: row.slug, sourceId: row.source_id, pageId, prepared, promotion: false, retireMaxRows: flipRetireMaxRows,
          meta: { title: stored.page.title, type: stored.page.type, frontmatter: frontmatter as never, page_kind: page.pageKind as never,
            content_author: row.authority.remote ? `mcp:${row.operation}` : null } });
        const lowered = storedTier ? await recordAgentPageLowering(tx, row, { tier: storedTier, revision: stored.revision }) : null;
        if (applied.complete) await sealSegmentedPage(tx, pageId);
        if (gate) await recordPageGateReceipt(tx, { slug: row.slug, sourceId: row.source_id, assessment: gate, requestId: row.id });
        const gateOutcome = gateField(gate, `p:${row.source_id}/${row.slug}`, null);
        const [after] = await tx.executeRaw<{ body_bytes: string }>('SELECT body_bytes::text AS body_bytes FROM pages WHERE id=$1', [pageId]);
        return { ...remoteLinkHint(row), status: 'created_or_updated', slug: row.slug, source_id: row.source_id, chunks: prepared.rows.chunks, noop: false,
          searchable: quarantined ? false : applied.complete ? true : 'pending', ...(applied.complete ? {} : { projection: 'pending' }),
          ...(splice.rescanned ? { rescanned: true } : {}), ...(lowered ? { trust_lowered: lowered } : {}),
          body_bytes: Number(after?.body_bytes ?? prepared.body.body_bytes), chunks_new: prepared.rows.chunks, ...built.outcome,
          ...await sizeStateField(tx, row.source_id, row.slug, { body_storage: 'segmented', body_bytes: prepared.body.body_bytes, frontmatter }),
          ...(gateOutcome ? { gate: gateOutcome } : {}) };
      },
      afterCommit: async target => {
        if (!applied) { await abort(); return; }
        if (!applied.complete) await buildSegmentedProjection(target, { sourceId: row.source_id, slug: row.slug }).catch(() => undefined);
        await segmentWriteScope(target, row.source_id).then(writes => writes(exec => exec.sweepSegments({ pageId }))).catch(() => undefined);
      } };
  } catch (error) {
    await abort();
    throw error;
  }
}

/** The preparer of an append_page request (service.ts dispatch). */
export async function prepareAppendMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig, signal?: AbortSignal, clock?: ClaimPhaseClock): Promise<PreparedMutation> {
  signal?.throwIfAborted();
  const intent = row.intent as unknown as AppendIntent;
  const stored = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  if (!stored || stored.page.deleted_at) throw pageRefusal('page_not_found', 'Page not found.', row,
    `Page ${row.slug} does not exist in source ${row.source_id} or is deleted, so nothing was appended. Create it with put_page; restore a deleted page with restore_page.`,
    pageFix(row.source_id, row.slug));
  if ((stored.page.id ?? null) !== row.page_id) throw pageIdentityError(true, 'The accepted page was deleted or recreated.');
  const expected = intent.preconditions?.expected_revision;
  if (expected && expected !== stored.revision) throw revisionRefusal(row, stored.revision);
  const text = await appendedText(engine, intent);
  const remote = row.authority.remote;
  const expectedTail = intent.preconditions?.expected_tail_sha256;
  // A remote writer's tail check fails like a changed tail when the tail holds a citation it cannot read (no digest oracle).
  const hidden = remote && expectedTail ? writerCannotRead(engine, row.authority) : undefined;
  const checkTail = (tail: RegionTail) => {
    if (expectedTail && ((remote && tail.guarded) || sha256Hex(tail.bytes) !== expectedTail)) throw tailRefusal(row, tail.region);
  };
  const separatorFor = (tail: RegionTail) => intent.separator === 'auto' && tail.bytes.length > 0 && tail.bytes[tail.bytes.length - 1] !== 0x0a ? '\n' : '';

  if (isSegmentedPage(stored.page)) {
    let mentionRange: PreparedMutation['mentionRange'];
    const prepared = await prepareSegmentedSpliceMutation(engine, row, stored, { full: appendProbe.fullRewrite, replacements: async page => {
      const region = targetRegion(intent.region, page.bodyBytes > page.truthBytes);
      const tail = await segmentedRegionTail(engine, row.source_id, row.slug, page, region, hidden);
      checkTail(tail);
      if (region === 'timeline' && page.bodyBytes === page.truthBytes) return null;
      const bytes = Buffer.from(separatorFor(tail) + text, 'utf8');
      const at = region === 'truth' ? page.truthBytes : page.bodyBytes;
      mentionRange = region === 'truth' ? { start: at, end: at + bytes.length, sha256: sha256Hex(bytes) } : undefined;
      return { replacements: [{ start: at, end: at, bytes }], appendTo: region, outcome: { appended_bytes: bytes.length, region } };
    } });
    if (prepared) {
      if (mentionRange) prepared.mentionRange = mentionRange;
      return prepared;
    }
    if (Number((stored.page as { body_bytes?: number | null }).body_bytes ?? 0) + Buffer.byteLength(text, 'utf8') + 1 > PAGE_MAX_BYTES) {
      throw opError('page_body_segmented', `Page ${row.slug} cannot take this append in segments (an external_untrusted write the gate scans whole, an always-loaded core page, or an append that starts a region), and it is over the ${PAGE_MAX_BYTES}-byte limit of a whole-body write. Nothing was appended.`,
        'Append to the last non-empty region (omit region), or write from a trusted caller.', { fix: pageFix(row.source_id, row.slug) });
    }
  }
  // Inline (or a segmented page the splice declined, within the whole-body limit): compose the body and take put_page's path.
  const snapshot = (await materializedSnapshot(engine, stored))!;
  const page = snapshot.page;
  const region = targetRegion(intent.region, !!(page.timeline ?? ''));
  const before = (region === 'timeline' ? page.timeline : page.compiled_truth) ?? '';
  checkTail((await regionTail(engine, stored, region, hidden))!);
  const after = before + separatorFor(inlineRegionTail(before, region)) + text;
  const content = serializePageToMarkdown({ ...page, ...(region === 'timeline' ? { timeline: after } : { compiled_truth: after }) }, snapshot.tags);
  const beforeBytes = Buffer.byteLength(page.compiled_truth ?? '', 'utf8') + Buffer.byteLength(page.timeline ?? '', 'utf8');
  const prepared = await preparePageMutation(engine, row, config, { content, expectedRevision: stored.revision }, signal, { clock });
  const apply = prepared.apply.bind(prepared);
  // The bytes the append adds to the stored truth: the parsed truth (trimmed) after the old one. Publication may still
  // rewrite bytes before them (Tier 1 fence normalization), so their range is taken from the end of the stored truth.
  const truth = region === 'truth' ? Buffer.from(parseMarkdown(content, row.slug).compiled_truth, 'utf8') : null;
  const start = Buffer.byteLength(before, 'utf8');
  const appended = truth && truth.length > start && truth.subarray(0, start).equals(Buffer.from(before, 'utf8')) ? truth.subarray(start) : null;
  const result = { ...prepared, apply: async (tx, preimage) => {
    const outcome = await apply(tx, preimage);
    const [row2] = await tx.executeRaw<{ bytes: string | null; truth: string | null }>(`SELECT COALESCE(body_bytes, octet_length(COALESCE(compiled_truth,'')) + octet_length(COALESCE(timeline,'')))::text AS bytes,
      (CASE WHEN body_storage='segmented' THEN truth_bytes ELSE octet_length(COALESCE(compiled_truth,'')) END)::text AS truth FROM pages WHERE id=$1`, [stored.page.id]);
    const bodyBytes = Number(row2?.bytes ?? 0);
    const truthEnd = Number(row2?.truth ?? 0);
    if (appended && truthEnd >= appended.length) result.mentionRange = { start: truthEnd - appended.length, end: truthEnd, sha256: sha256Hex(appended) };
    return { ...outcome, body_bytes: bodyBytes, appended_bytes: Math.max(0, bodyBytes - beforeBytes), chunks_new: Number(outcome.chunks ?? 0), region };
  } } as PreparedMutation;
  return result;
}
