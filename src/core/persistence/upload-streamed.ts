/**
 * Wave B (spec 6.2): the preparation of a committed upload over the single-string ceiling (PAGE_MAX_BYTES). The sealed
 * parts are spooled, one part at a time, into a private file that the segmented streamed import reads in its two
 * passes (page-body/streamed-import.ts, the reader `put --file` and managed imports use); the import verifies the
 * admitted sha256, stages the segments, and the spool is removed before publication, which reads only the staged rows.
 * No step holds the body as one string.
 *
 * Trust follows put_page: a remote writer's frontmatter and channel name the tier the write gate assesses and the tier
 * the page row ends with (min of writer and stored), and its gate-owned markers are stripped. The write gate scans a
 * whole body, so where it applies to that tier this refuses (`file_too_large`) as a put_page over the ceiling would;
 * a trusted local writer takes the source owner's tier, as a local `put --file` streamed on an unmanaged brain does. A
 * page bound to a worktree publishes database-only (`db_only`): its canonical file is not written from this path. An
 * always-loaded core page (before or after) refuses: the core guard renders the page whole.
 */
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { FRONTMATTER_HEAD_MAX_BYTES, readPageBodyPolicy } from '../page-body/limits.ts';
import { importStreamedMarkdownFile, type StreamedPreparedImport } from '../page-body/streamed-import.ts';
import { assertPageRevision } from '../page-state/types.ts';
import { contentRefusalError, PAGE_OVER_LIMIT_SUGGESTION } from '../import-screen.ts';
import { pageGateTrust, stampPageTrustMarker, storedPageTier } from '../trust/page-write.ts';
import type { WriteTrust } from '../trust/tier.ts';
import { sizeStateField } from '../page-embedding-budget.ts';
import { coreMarking } from '../core-memory.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { protectedRegions } from '../fence-scan.ts';
import { sanitizeText } from '../batch-rows.ts';
import { isQuotedPageType, neutralizeToolCalls, quotesTier, transcriptQuoteMarkerLine, unquoteTranscriptText } from '../search/transcript-quote.ts';
import { isOperatorAuthoredMeetingEdition } from '../search/operator-meetings.ts';
import { frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { summarizedToolCallsError } from './unquote-remote.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { segmentedFactsFenceView } from '../page-body/segment-facts.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, hasRepeatedFactsFenceMarker, parseFactsFenceFor, type FactsFenceParseResult } from '../facts-fence.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { bodyStagingGoneError } from '../engine-sql/page-body.ts';
import { ownerSourceGateInput, writeTrustOfGate } from './attribution.ts';
import { keepStoredProvenance, pageDatabaseOnlyPublication, provenanceWriteTrust } from './page-prepare.ts';
import { pageIdentityError } from './page-identity.ts';
import { remoteLinkHint } from './page-advisories.ts';
import { stagedUploadParts, stagedUploadWork, type StagingBodyRef } from './page-upload.ts';
import type { PreparedMutation } from './coordinator.ts';
import type { WriteRequest } from './model.ts';
import { assertPrivateRequestKept, privateRequestGuarded, readPrivateRequest } from './visibility-request.ts';
import { assertReadersKeyCanonical } from './readers-request.ts';
import { admitPolicyFrontmatter } from '../policy/admission.ts';
import { admitRuleFrontmatter } from '../rules/admission.ts';
import { defaultSourceMemberWriter, defaultSourceWriterFolderShared, defaultSourceWriterIsOwner, defaultSourceWriterReaders, ownerRewriteOf, remoteLabelsChecked, storedWriterReadsHeld } from './page-visibility.ts';

const text = (value: unknown) => (typeof value === 'string' ? value : null);

function hasQuotedScalar(value: unknown, slug: string): boolean {
  if (typeof value === 'string') return unquoteTranscriptText(value, slug) !== value;
  if (Array.isArray(value)) return value.some(v => hasQuotedScalar(v, slug));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.values(value).some(v => hasQuotedScalar(v, slug));
  }
  return false;
}

function bodyStartsWithTargetQuote(headText: string, targetMarker: string): boolean {
  const bodyOffset = frontmatterBodyOffset(headText);
  const candidates = bodyOffset > 0 ? [headText, headText.slice(bodyOffset)] : [headText];
  for (const candidate of candidates) {
    const trimmed = candidate.trimStart();
    if (trimmed.startsWith(targetMarker)) return true;
    const afterHeader = trimmed.replace(/^\[observed [^\]\r\n]*\][^\r\n]*\r?\n/, '');
    if (afterHeader !== trimmed && afterHeader.startsWith(targetMarker)) return true;
  }
  return false;
}



/**
 * Bounded O(1)-state streaming scanner for remote uploads > PAGE_MAX_BYTES:
 * matches `targetMarker + \r?\n + [ \t]* + `{3,}text + \r?\n` across arbitrary part boundaries
 * and fence backtick lengths, while separating matches before frontmatterBodyOffset from body matches.
 */
export function createStreamedQuoteScanner(targetMarker: string | null, checkSummarized: boolean) {
  const SUMMARIZED = ', arguments omitted]';
  let sumCarry = '';
  let sawSummarized = false;
  let state: 'scan' | 'ws' | 'ticks' | 'tail' = 'scan';
  let scanCarry = '';
  let ticks = 0;
  let tailMatched = '';
  let pendingMatchStart = -1;
  let lastQuoteMatchAt = -1;
  let totalChars = 0;

  const feedFence = (chunkText: string, startIdx: number): number => {
    let i = startIdx;
    while (i < chunkText.length && state !== 'scan') {
      const ch = chunkText[i]!;
      if (state === 'ws') {
        if (ch === ' ' || ch === '\t') { i++; continue; }
        if (ch === '`') { state = 'ticks'; ticks = 1; i++; continue; }
        state = 'scan'; scanCarry = ''; return i;
      }
      if (state === 'ticks') {
        if (ch === '`') { ticks++; i++; continue; }
        if (ticks >= 3 && ch === 't') { state = 'tail'; tailMatched = 't'; i++; continue; }
        state = 'scan'; scanCarry = ''; return i;
      }
      if (tailMatched.length < 4) {
        if (ch === 'text'[tailMatched.length]) { tailMatched += ch; i++; continue; }
        state = 'scan'; scanCarry = ''; return i;
      }
      if (tailMatched === 'text' && ch === '\r') { tailMatched = 'text\r'; i++; continue; }
      if (ch === '\n') {
        lastQuoteMatchAt = Math.max(lastQuoteMatchAt, pendingMatchStart);
        state = 'scan'; scanCarry = '';
        return i + 1;
      }
      state = 'scan'; scanCarry = ''; return i;
    }
    return i;
  };

  const push = (chunkText: string) => {
    if (!chunkText) return;
    if (checkSummarized && !sawSummarized) {
      const win = sumCarry + chunkText;
      if (win.includes(SUMMARIZED)) sawSummarized = true;
      else sumCarry = win.slice(-(SUMMARIZED.length - 1));
    }
    if (targetMarker && lastQuoteMatchAt < FRONTMATTER_HEAD_MAX_BYTES) {
      let pos = 0;
      while (pos < chunkText.length && lastQuoteMatchAt < FRONTMATTER_HEAD_MAX_BYTES) {
        if (state !== 'scan') {
          pos = feedFence(chunkText, pos);
          continue;
        }
        const win = scanCarry + chunkText.slice(pos);
        const hit = win.indexOf(targetMarker);
        if (hit === -1) {
          scanCarry = win.length > targetMarker.length ? win.slice(win.length - targetMarker.length) : win;
          break;
        }
        const after = hit + targetMarker.length;
        if (after >= win.length || (win[after] === '\r' && after + 1 >= win.length)) {
          scanCarry = win.slice(hit);
          break;
        }
        const eolLen = win[after] === '\n' ? 1 : (win[after] === '\r' && win[after + 1] === '\n') ? 2 : 0;
        if (eolLen > 0) {
          pendingMatchStart = totalChars + pos - scanCarry.length + hit;
          const resumeInChunk = Math.max(0, after + eolLen - scanCarry.length);
          scanCarry = '';
          state = 'ws';
          ticks = 0;
          tailMatched = '';
          pos += resumeInChunk;
        } else {
          const nextHitStart = hit + 1;
          if (nextHitStart < scanCarry.length) {
            scanCarry = scanCarry.slice(nextHitStart);
          } else {
            pos += nextHitStart - scanCarry.length;
            scanCarry = '';
          }
        }
      }
    }
    totalChars += chunkText.length;
  };

  return {
    push,
    get sawSummarized() { return sawSummarized; },
    get needsMore() {
      return (targetMarker !== null && lastQuoteMatchAt < FRONTMATTER_HEAD_MAX_BYTES)
        || (checkSummarized && !sawSummarized);
    },
    sawQuoteAtOrAfter(offset: number) { return lastQuoteMatchAt >= offset; },
  };
}

async function assertStreamedQuoteAllowed(
  engine: BrainEngine,
  row: WriteRequest,
  snapshot: PageSnapshot | null,
  storedTier: string | null,
  headText: string,
  targetMarker: string,
  sawBodyQuote: boolean,
  sawFrontmatterQuote: boolean,
  storedHasTargetMarker: boolean,
): Promise<void> {
  let refuseQuote = false;
  if (!snapshot || snapshot.page.deleted_at) {
    let incomingType = '';
    try {
      incomingType = String(parseMarkdownHead(unquoteTranscriptText(headText, row.slug, true)).frontmatter.type ?? '');
    } catch { // silent-read-ok: malformed frontmatter is refused by importStreamedMarkdownFile
    }
    refuseQuote = isQuotedPageType(incomingType) || bodyStartsWithTargetQuote(headText, targetMarker);
  } else {
    const inline = isSegmentedPage(snapshot.page) ? null : await inlineRegions(engine, Number(snapshot.page.id));
    const [inlineTruth, inlineEntries] = inline ? Object.values(inline) : [undefined, undefined];
    const storedMeetingOwn = snapshot.page.type === 'meeting' && !quotesTier(storedTier)
      && await isOperatorAuthoredMeetingEdition(engine, { sourceId: row.source_id, slug: row.slug },
        { type: snapshot.page.type, frontmatter: snapshot.page.frontmatter, compiled_truth: inlineTruth, timeline: inlineEntries, body_storage: snapshot.page.body_storage }, storedTier);
    if ((isQuotedPageType(snapshot.page.type) && !storedMeetingOwn) || quotesTier(storedTier)) {
      refuseQuote = true;
    } else {
      let storedFm: unknown = snapshot.page.frontmatter;
      if (typeof storedFm === 'string') {
        try { storedFm = JSON.parse(storedFm); } catch { /* silent-read-ok: keep raw string if stored frontmatter is not JSON */ }
      }
      const frontmatterAddsQuote = sawFrontmatterQuote && !hasQuotedScalar([snapshot.page.title, storedFm], row.slug);
      if (frontmatterAddsQuote) {
        refuseQuote = true;
      } else if (sawBodyQuote) {
        if (inline) {
          const storedText = Object.values(inline).join('\n');
          refuseQuote = unquoteTranscriptText(storedText, row.slug) === storedText;
        } else {
          refuseQuote = bodyStartsWithTargetQuote(headText, targetMarker) || !storedHasTargetMarker;
        }
      }
    }
  }
  if (refuseQuote) {
    throw opError('invalid_params',
      `commit_page_upload: this streamed upload over ${PAGE_MAX_BYTES} bytes contains a read-quote fence for ${row.slug}; storing it verbatim would overwrite the page with a quoted copy of itself and drop frontmatter keys, so nothing was written.`,
      `Strip the read-quote fences for ${row.slug} before uploading over ${PAGE_MAX_BYTES} bytes, use edit_page or append_page for targeted changes, or upload up to ${PAGE_MAX_BYTES} bytes (which unquotes automatically).`);
  }
}

/**
 * put_page keeps, for a remote writer, the takes fence and the non-world facts rows remote reads hide
 * (preserveProtectedTakes, mergeHiddenFactRowsIntoBody) and refuses to drop timeline rows its content omits
 * (assertTimelineNotOmitted); all compare whole bodies. Streamed, this refuses instead: a remote replace over the
 * ceiling of a page holding a takes fence, a repeated or malformed facts fence or one with a non-world row or a world
 * row held from the writer (GST-2891), or timeline rows (unless drop_timeline), is `upload_protected_content`. Bounded:
 * one probe of the live manifest and of timeline_entries, the facts fence alone (segmentedFactsFenceView reads only the
 * runs holding a fence marker) and one overlay read of its rows.
 */
const PROTECTED_PAIRS = [
  { begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END },
  { begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END },
] as const;

async function assertNothingHiddenDropped(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, p: Record<string, unknown>, targetMarker: string): Promise<{ hasTargetMarker: boolean }> {
  const [found] = await engine.executeRaw<{
    has_takes: boolean;
    has_tail: boolean;
    has_tail_takes: boolean;
    has_target_marker: boolean;
    truth_facts_slots: number;
    timeline_facts_slots: number;
    has_timeline: boolean;
  }>(`SELECT
      EXISTS (SELECT 1 FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id WHERE m.page_id = $1 AND m.staging_id IS NULL
        AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
        AND m.protected_regions @> '[{"kind":"takes"}]'::jsonb) AS has_takes,
      EXISTS (SELECT 1 FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id WHERE m.page_id = $1 AND m.staging_id IS NULL
        AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
        AND m.protected_regions @> '[{"kind":"tail"}]'::jsonb) AS has_tail,
      EXISTS (SELECT 1 FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id
        JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
        WHERE m.page_id = $1 AND m.staging_id IS NULL
          AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
          AND m.protected_regions @> '[{"kind":"tail"}]'::jsonb
          AND position($2::bytea in t.body) > 0) AS has_tail_takes,
      EXISTS (SELECT 1 FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id
        JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
        WHERE m.page_id = $1 AND m.staging_id IS NULL
          AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
          AND position($3::bytea in t.body) > 0) AS has_target_marker,
      (SELECT count(DISTINCT COALESCE((s->>'open_start')::bigint, m.byte_start + (s->>'start')::bigint))::int
         FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id,
              jsonb_array_elements(m.facts_slots) AS s
        WHERE m.page_id = $1 AND m.staging_id IS NULL
          AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
          AND m.region = 'truth') AS truth_facts_slots,
      (SELECT count(DISTINCT COALESCE((s->>'open_start')::bigint, m.byte_start + (s->>'start')::bigint))::int
         FROM page_body_manifest m JOIN pages pg ON pg.id = m.page_id,
              jsonb_array_elements(m.facts_slots) AS s
        WHERE m.page_id = $1 AND m.staging_id IS NULL
          AND m.gen_from <= pg.body_generation AND (m.gen_to IS NULL OR m.gen_to > pg.body_generation)
          AND m.region = 'timeline') AS timeline_facts_slots,
      EXISTS (SELECT 1 FROM timeline_entries WHERE page_id = $1) AS has_timeline`, [Number(snapshot.page.id), Buffer.from(TAKES_FENCE_BEGIN, 'utf8'), Buffer.from(targetMarker, 'utf8')]);
  const segmented = isSegmentedPage(snapshot.page);
  const inline = segmented ? null : await inlineRegions(engine, Number(snapshot.page.id));
  let repeated: boolean;
  let fences: FactsFenceParseResult[];
  let inlineHasTakes = false;
  let hiddenQuotedOrTailFacts = false;
  if (inline) {
    repeated = Object.values(inline).some(hasRepeatedFactsFenceMarker);
    fences = Object.values(inline).map(region => parseFactsFenceFor(region, { slug: row.slug }));
    for (const region of Object.values(inline)) {
      const clean = sanitizeText(region);
      const scanned = protectedRegions(clean, PROTECTED_PAIRS);
      if (scanned.regions.some(r => r.pair === 1) || (scanned.truncatedAt !== -1 && clean.startsWith(TAKES_FENCE_BEGIN, scanned.truncatedAt))) {
        inlineHasTakes = true;
      }
      if (scanned.regions.some(r => r.pair === 0 && !r.read) || (scanned.truncatedAt !== -1 && !clean.startsWith(TAKES_FENCE_BEGIN, scanned.truncatedAt))) {
        hiddenQuotedOrTailFacts = true;
      }
    }
  } else {
    const view = await segmentedFactsFenceView(engine, { id: Number(snapshot.page.id), slug: row.slug, source_id: row.source_id });
    repeated = Object.values(view.repeated).some(Boolean);
    fences = Object.values(view).filter((value): value is FactsFenceParseResult => typeof value === 'object' && value !== null && 'facts' in value);
    const liveBodyFacts = view.sections.body ? 1 : 0;
    const liveTimelineFacts = Object.entries(view.sections).some(([k, v]) => k !== 'body' && Boolean(v)) ? 1 : 0;
    hiddenQuotedOrTailFacts = Boolean(found?.has_tail)
      || Number(found?.truth_facts_slots ?? 0) > liveBodyFacts
      || Number(found?.timeline_facts_slots ?? 0) > liveTimelineFacts;
  }
  let hiddenFacts = repeated || hiddenQuotedOrTailFacts || fences.some(fence => fence.warnings.length > 0 || fence.facts.some(fact => fact.visibility !== 'world'));
  // GST-2891: a world row whose stored fact is narrower is held from a writer that reads world facts only (heldRowSql);
  // put_page restores such a row (mergeHiddenFactRows), so here it refuses like any other hidden row.
  if (!hiddenFacts && !await storedWriterReadsHeld(engine, row.authority)) {
    const rows = fences.flatMap(fence => fence.facts).map(fact => ({ row_num: fact.rowNum, claim: fact.claim, visibility: fact.visibility, fp: null }));
    hiddenFacts = (await engine.readFenceOverlayRows({ sourceId: row.source_id, slug: row.slug }, rows, { hideHeld: true })).some(found => found.narrower);
  }
  const reason = found?.has_takes || found?.has_tail_takes || inlineHasTakes ? 'takes'
    : hiddenFacts ? 'facts'
    : found?.has_timeline && p.drop_timeline !== true ? 'timeline' : null;
  if (!reason) return { hasTargetMarker: Boolean(found?.has_target_marker) };
  throw opError('upload_protected_content', reason === 'takes'
    ? `Page ${row.slug} holds a takes fence that remote reads hide, and a remote replace over ${PAGE_MAX_BYTES} bytes cannot carry it over, so nothing was written.`
    : reason === 'facts'
      ? `Page ${row.slug} has hidden facts rows or a facts fence that cannot be read unambiguously. A remote replace over ${PAGE_MAX_BYTES} bytes cannot safely carry those rows over, so nothing was written.`
      : `Page ${row.slug} has timeline rows, and a remote replace over ${PAGE_MAX_BYTES} bytes cannot check which of them its content keeps, so nothing was written.`,
    reason === 'takes' || reason === 'facts'
      ? `Replace the page with content of at most ${PAGE_MAX_BYTES} bytes (put_page keeps the hidden ${reason === 'takes' ? 'takes fence' : 'facts rows'}), or ask the user to write it locally on the brain host.`
      : `Upload the page again and commit it with drop_timeline: true only if deleting every timeline entry of the page is intended; otherwise replace it with content of at most ${PAGE_MAX_BYTES} bytes, which put_page checks entry by entry.`,
    { reason, docs: 'docs/guides/write-refusals.md#upload_protected_content' });
}

export async function prepareStreamedUpload(engine: BrainEngine, row: WriteRequest, ref: StagingBodyRef): Promise<PreparedMutation> {
  const p = row.intent as Record<string, unknown>;
  const policy = await readPageBodyPolicy(engine);
  if (!policy.segmented || ref.bytes > policy.maxBytes) {
    throw contentRefusalError({ code: 'file_too_large', message: `Page too large (${ref.bytes} bytes): segmented page storage (pages.segmented_storage) is off or the page is over pages.max_bytes (${policy.maxBytes}).` },
      PAGE_OVER_LIMIT_SUGGESTION, { legacy_error: 'request_too_large' });
  }
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  assertPageRevision(snapshot, { expectedRevision: text(p.expected_revision) });
  if ((snapshot?.page.id ?? null) !== row.page_id) throw pageIdentityError(!!snapshot, 'The accepted page was deleted or recreated.');
  const remote = row.authority.remote === true;
  const targetMarker = remote ? transcriptQuoteMarkerLine(row.slug) : null;
  const storedProbe = remote && snapshot && !snapshot.page.deleted_at
    ? await assertNothingHiddenDropped(engine, row, snapshot, p, targetMarker!)
    : { hasTargetMarker: false };
  const storedTier = remote && snapshot ? await storedPageTier(engine, row.source_id, row.slug) : null;
  const defaultSourceWriter = await defaultSourceMemberWriter(engine, row.authority);
  const defaultSourceOwner = await defaultSourceWriterIsOwner(engine, defaultSourceWriter) || await defaultSourceWriterFolderShared(engine, row.authority, row.source_id, row.slug, defaultSourceWriter);
  const ownerRewrite = await ownerRewriteOf(engine, row.authority, row.source_id, row.slug, row.operation === 'put_page');
  let trust: WriteTrust | undefined;
  const dir = await mkdtemp(join(tmpdir(), 'gbrain-upload-'));
  let ready: StreamedPreparedImport | undefined;
  let headText = '';
  let result: Awaited<ReturnType<typeof importStreamedMarkdownFile>>;
  try {
    const path = join(dir, 'page.md');
    const spool = await open(path, 'wx', 0o600);
    const head: Buffer[] = [];
    let headBytes = 0;
    const checkSummarized = remote && snapshot != null && !snapshot.page.deleted_at && isQuotedPageType(snapshot.page.type);
    const decoder = remote ? new TextDecoder('utf-8') : null;
    const scanner = remote ? createStreamedQuoteScanner(targetMarker, checkSummarized) : null;
    try {
      for await (const part of stagedUploadParts(engine, ref)) {
        if (!part) throw bodyStagingGoneError(row.slug, ref.staging_id, null);
        if (headBytes < FRONTMATTER_HEAD_MAX_BYTES) {
          const keep = Buffer.from(part.subarray(0, FRONTMATTER_HEAD_MAX_BYTES - headBytes));
          head.push(keep);
          headBytes += keep.length;
        }
        if (decoder && scanner?.needsMore) {
          scanner.push(decoder.decode(part, { stream: true }));
        }
        await spool.write(part);
      }
      if (decoder && scanner?.needsMore) {
        scanner.push(decoder.decode());
      }
    } finally { await spool.close(); }
    headText = Buffer.concat(head).toString('utf8');
    let sawFrontmatterQuote = false;
    if (remote && headText) {
      try {
        sawFrontmatterQuote = hasQuotedScalar(parseMarkdownHead(headText).frontmatter, row.slug);
      } catch { // silent-read-ok: malformed frontmatter is refused by importStreamedMarkdownFile
      }
    }
    if (scanner?.sawSummarized && snapshot) {
      let losesCalls = true;
      if (!isSegmentedPage(snapshot.page)) {
        const storedInline = await inlineRegions(engine, Number(snapshot.page.id));
        const storedText = Object.values(storedInline).join('\n');
        losesCalls = neutralizeToolCalls(storedText) !== storedText;
      }
      if (losesCalls) throw summarizedToolCallsError('commit_page_upload', row.slug);
    }
    const sawBodyQuote = scanner ? scanner.sawQuoteAtOrAfter(frontmatterBodyOffset(headText)) : false;
    if (remote && targetMarker && (sawBodyQuote || sawFrontmatterQuote)) {
      await assertStreamedQuoteAllowed(engine, row, snapshot, storedTier, headText, targetMarker, sawBodyQuote, sawFrontmatterQuote, storedProbe.hasTargetMarker);
    }
    const stat = await lstat(path);
    if (stat.size !== ref.bytes) throw bodyStagingGoneError(row.slug, ref.staging_id, null);
    stagedUploadWork.streamed++;
    result = await importStreamedMarkdownFile(engine, path, `${row.slug}.md`, { sourceId: row.source_id, noEmbed: true, inferFrontmatter: false,
      // GST-4037 D: a remote replace keeps the stored page's first-ingest record, as edit_page does (#10330). GST-4056: the
      // text's author is this write's own channel, server-set for a remote writer.
      content_author: remote ? `mcp:${row.operation}` : text(p.ingested_via),
      content: { provenance: remote && snapshot ? { source_kind: null, source_uri: null, ingested_via: null }
        : { source_kind: text(p.source_kind), source_uri: text(p.source_uri), ingested_via: text(p.ingested_via) },
        ...(remote ? { writer: {
          gate: async (frontmatter: Record<string, unknown>) => {
            trust = provenanceWriteTrust(row, frontmatter, snapshot?.page.frontmatter);
            const gate = pageGateTrust(row, trust, storedTier);
            return gate ? { tier: gate.tier, origin: { channel: gate.origin?.channel ?? row.operation }, requestId: null } : ownerSourceGateInput(engine, row.source_id, frontmatter);
          },
          stamp: (frontmatter: Record<string, unknown>) => {
            keepStoredProvenance(frontmatter, snapshot?.page.frontmatter);
            stampPageTrustMarker(row, frontmatter, trust, storedTier, snapshot?.page.frontmatter);
            defaultSourceWriterReaders(defaultSourceWriter, frontmatter, snapshot?.page, defaultSourceOwner, ownerRewrite);
            admitPolicyFrontmatter(row.authority.remote, row.slug, { frontmatter }, snapshot?.page.type);
            admitRuleFrontmatter(row.authority.remote, row.slug, { frontmatter }, snapshot?.page.type);
          },
        } } : {}) },
      coordinated: { snapshot, sha256: ref.sha256, slug: row.slug, prepare: async value => { ready = value; return value.result; },
        owner: { kind: 'put', principalKind: row.principal_kind, principalId: row.principal_id, baseRevision: snapshot?.revision ?? null } } }, stat, policy)
      .catch(error => { throw error instanceof OperationError && error.code === 'source_changed' ? bodyStagingGoneError(row.slug, ref.staging_id, null) : error; });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (!ready) {
    if (result.refusal?.code === 'file_too_large') throw contentRefusalError(result.refusal, PAGE_OVER_LIMIT_SUGGESTION, { legacy_error: 'request_too_large' });
    if (result.refusal) throw contentRefusalError(result.refusal, 'Correct the content as the message says, then upload it again with a new request_id.', { legacy_error: 'invalid_params' });
    throw opError('invalid_params', result.error ?? 'The uploaded page could not be prepared.', `Page ${row.slug} was not written. Fix what the message names, then upload it again with a new request_id.`);
  }
  const prepared: StreamedPreparedImport = ready;
  await remoteLabelsChecked(engine, row.authority, row.slug, snapshot?.page, { parsedPage: { frontmatter: prepared.frontmatter } });
  const privateRequest = privateRequestGuarded(row.operation, p.kind) ? readPrivateRequest('', () => prepared.frontmatter) : null;
  if (privateRequest) assertPrivateRequestKept(row, privateRequest.frontmatter);
  if (privateRequestGuarded(row.operation, p.kind)) assertReadersKeyCanonical(row, headText, prepared.frontmatter, !row.authority.remote);
  if (coreMarking(snapshot?.page.frontmatter).core || coreMarking(prepared.frontmatter).core) {
    throw opError('page_body_segmented', `Page ${row.slug} is (or would become) always-loaded core memory, whose budget renders the page whole, and this upload is over ${PAGE_MAX_BYTES} bytes. Nothing was written.`,
      'Write a core page within the single-string ceiling, or drop always_load from its frontmatter.');
  }
  if (prepared.observedRevision !== (snapshot?.revision ?? null)) {
    throw opError('revision_conflict', 'The page changed during upload preparation.', `Page ${row.slug} changed while this upload was prepared, so nothing was written. Read the page and upload again against its current revision.`);
  }
  const pageTrust = remote ? trust : writeTrustOfGate(await ownerSourceGateInput(engine, row.source_id, prepared.frontmatter));
  const mutation: PreparedMutation = { observedRevision: prepared.observedRevision, noop: prepared.noop, ...(pageTrust ? { trust: pageTrust } : {}),
    ...await pageDatabaseOnlyPublication(engine, row, undefined),
    ...(prepared.afterCommit ? { afterCommit: prepared.afterCommit } : {}),
    apply: async (tx, preimage) => {
      await prepared.apply(tx, preimage);
      const final = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
      mutation.postimage = final;
      return { ...remoteLinkHint(row), status: prepared.noop ? 'skipped' : 'created_or_updated', slug: row.slug, source_id: row.source_id, noop: prepared.noop,
        chunks: result.chunks, ...(prepared.noop ? {} : await sizeStateField(tx, row.source_id, row.slug, final?.page)) };
    } };
  return mutation;
}
