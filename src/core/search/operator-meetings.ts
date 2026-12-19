/**
 * GST-4961 (B8): which `meeting` pages are the operator's own Markdown notes.
 *
 * `meeting` is a quoted page type (transcript-quote.ts `isQuotedPageType`): a meeting page a connector, a call
 * import or a pasted transcript wrote holds other people's words. A meeting note the operator typed and synced or
 * imported from their own source does not, and labelling it `[quoted transcript]` tells the reader their own
 * notes are someone else's. This module names those pages, and only those, so the read paths can leave them unquoted.
 *
 * The predicate fails closed. A page is an operator-authored meeting only when every gate holds, read from stored
 * data at read time, and any missing row, unknown source or failed read answers "not one" (the page stays quoted):
 *   1. its stored type is `meeting` (no other quoted type is ever exempt);
 *   2. its stored tier is the owner's, it is not a guest's or activation-flagged page, its write origin carries no
 *      tainted inputs and names no connector, MCP, webhook, remote, put_page or capture channel, and its source
 *      exists, is not a connector source and declares no tier below the owner's;
 *   3. its frontmatter carries no import or connector stamp (a lowering trust signal, a call or transcript import,
 *      a connector, meeting, recording or call id, a calendar event with its account, a provider with its timing);
 *   4. its body is inline and reads as notes: no transcript heading or timestamp density, no conversation format
 *      the parser detects, no line in an unambiguous speaker-turn or chat-export shape, no subtitle cue.
 * Nothing here writes; no statement is raw SQL.
 */
import type { BrainEngine, PageTrustRow } from '../engine.ts';
import type { Page } from '../types.ts';
import { BUILTIN_PATTERNS } from '../conversation-parser/builtins.ts';
import { createPatternDetector } from '../conversation-parser/parse.ts';
import { isTranscriptClaiming } from '../conversation-parser/transcript-signals.ts';
import { fenceRowHoldTexts, lowestFenceTrustMarker } from '../eligibility/fence-overlay.ts';
import { withdrawalFenceBlocks } from '../facts/withdrawal-overlay.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { frontmatterTrustCaps } from '../trust/channel.ts';
import { admitsTrust, OWNER_TIER_FLOOR, storedTrustTier } from '../trust/tier.ts';
import { holdFingerprint } from '../write-gate-store.ts';

/** The verified operator-authored meeting pages of one read: by page id, by `operatorMeetingKey`, and any stale chunk ids. */
export interface OperatorMeetingSet { readonly ids: ReadonlySet<number>; readonly keys: ReadonlySet<string>; readonly staleChunkIds?: ReadonlySet<number> }

type RowGateEngine = Partial<Pick<BrainEngine, 'readFenceOverlayRows' | 'getTimeline' | 'readRowTrustRows' | 'listLiveChunksByIds'>>;
type MeetingEngine = Pick<BrainEngine, 'readPageTrustRows' | 'readPageSnapshotsBatch' | 'readSourceRow'> & RowGateEngine;
/** A row or page that names a page: by `page_id`, else by its source and slug. */
interface MeetingRef { type?: string | null; result_type?: string | null; page_id?: number | null; source_id?: string | null; slug?: string | null; chunk_id?: number | null }
/** A page body as a read holds it: a live page, a stored version or a recorded interval. */
interface MeetingText { frontmatter?: unknown; compiled_truth?: unknown; timeline?: unknown; body_storage?: unknown; segmented?: boolean }

const MEETING_TYPE = 'meeting';
const TIMELINE_VERIFY_LIMIT = 500;
/** Affirmative write channels that publish the operator's own Markdown files (never confirm, release, claim/backfill, agent, connector or derived writes). */
const OPERATOR_FILE_CHANNELS = new Set([
  'import', 'sync', 'managed_file_import', 'managed_file_repair',
  'managed_grandfather', 'canonical_reconcile',
]);
/** Frontmatter stamps an importer writes. */
const IMPORT_KEYS = ['call_import', 'transcript_import', 'raw_transcript'];
const STAMP_KEYS = ['connector', 'meeting_id', 'recording_id', 'call_id', 'source_kind', 'ingested_via', 'captured_via'];
const CALENDAR_KEYS = ['account', 'organizer', 'calendar_id'];
const PROVIDER_KEYS = ['started_at', 'duration_min', 'source_url', 'source_account'];
/**
 * The conversation patterns whose single line is a speaker turn or a chat export row. The three left out
 * (`plain-role-no-time`, `bold-name-no-time`, `irc-classic`) also match ordinary notes (`**Owner:** alice`).
 */
const TURN_PATTERN_IDS = ['imessage-slack', 'telegram-bracket', 'bold-paren-time', 'bold-paren-time-12h', 'bold-time-dash', 'speaker-letter-no-time',
  'chatgpt-export-you-chatgpt', 'telegram-text-export', 'whatsapp-iso', 'whatsapp-us', 'discord-export', 'teams-export', 'signal-export',
  'discord-classic', 'matrix-element', 'irc-weechat', 'markdown-heading-turn', 'email-thread-heading', 'python-dict-utterance'];
const TURN_PATTERNS: readonly RegExp[] = TURN_PATTERN_IDS.map(id => {
  const entry = BUILTIN_PATTERNS.find(p => p.id === id);
  if (!entry) throw new Error(`operator-meetings: the ${id} conversation pattern (conversation-parser builtins) is missing`);
  return new RegExp(entry.regex.source, entry.regex.flags.replace(/[gy]/g, ''));
});
/** A WebVTT header or a WebVTT/SRT cue timing line (HH:MM:SS.mmm or MM:SS.mmm). */
const SUBTITLE_RES = [/^WEBVTT\b/, /^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}/];
/** Bare `Speaker: utterance` line (not bulleted, not bold metadata) for multi-turn dialogue detection. */
const PLAIN_TURN_RE = /^([A-Z][A-Za-z0-9'.-]{1,24}(?: [A-Z][A-Za-z0-9'.-]{1,24}){0,2})\s*:\s+\S/;
const PLAIN_LABEL_STOPWORDS = new Set([
  'date', 'time', 'start', 'end', 'when', 'where', 'location', 'room', 'owner', 'lead', 'host', 'organizer',
  'attendees', 'participants', 'present', 'guests', 'topic', 'agenda', 'subject', 'title', 'status', 'priority',
  'summary', 'overview', 'context', 'background', 'notes', 'note', 'decision', 'decisions', 'action', 'actions',
  'next', 'follow-up', 'followup', 'todo', 'risk', 'risks', 'blocker', 'blockers', 'open', 'question', 'questions',
  'answer', 'answers', 'link', 'links', 'ref', 'refs', 'reference', 'source', 'from', 'to', 'cc', 'bcc', 'sent',
  'goal', 'goals', 'metric', 'metrics', 'result', 'results', 'update', 'updates', 'issue', 'issues', 'project',
  'team', 'company', 'product', 'phase', 'step', 'part', 'section', 'example', 'warning', 'caveat', 'reason',
  'why', 'what', 'how',
]);
/** Every pattern anchors at the line start, so a longer line is read by this many characters. */
const TURN_LINE_CHARS = 4096;

export const EMPTY_OPERATOR_MEETINGS: OperatorMeetingSet = Object.freeze({ ids: new Set<number>([]), keys: new Set<string>([]) });

export function operatorMeetingKey(sourceId: string, slug: string): string {
  return `${sourceId}\u0000${slug}`;
}

/** Whether the set holds the page a row names: by its page id when the row has one, else by its own source and slug (a row naming neither is not in it). */
export function isOperatorMeetingRef(set: OperatorMeetingSet | undefined, ref: MeetingRef): boolean {
  if (!set) return false;
  if (typeof ref.page_id === 'number') return set.ids.has(ref.page_id);
  return typeof ref.source_id === 'string' && typeof ref.slug === 'string' && set.keys.has(operatorMeetingKey(ref.source_id, ref.slug));
}

const belowOwner = (tier: unknown) => !admitsTrust(storedTrustTier(tier), OWNER_TIER_FLOOR);
const filled = (value: unknown) => value !== undefined && value !== null && value !== false && (typeof value !== 'string' || value.trim().length > 0);

/** A JSON column as an object: the object, a JSON string of one, or (absent) an empty one; anything else is unreadable. */
function jsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return {};
  let parsed = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { return null; } }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/**
 * Whether any line of the text is a speaker turn, a chat export row or a subtitle cue: a shape meeting notes do not take.
 * A line is read as written and without its indent, blockquote and list markers, so a pasted turn inside a quote or a list counts.
 */
export function hasUnambiguousTranscriptLine(text: unknown): boolean {
  if (typeof text !== 'string') return true;
  for (const raw of text.split('\n')) {
    const line = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).slice(0, TURN_LINE_CHARS);
    if (!line.trim()) continue;
    const bare = line.replace(/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?/, '');
    if ([line, bare].some(l => TURN_PATTERNS.some(re => re.test(l))) || SUBTITLE_RES.some(re => re.test(bare))) return true;
  }
  return false;
}

/**
 * A search row of a verified operator meeting whose own text still reads as the operator's: its stamped tier (when the
 * row carries one) is the owner's, its chunk carries no fence trust marker below the owner's tier and no transcript line.
 */
/** Whether the text holds an alternating multi-speaker bare `Name: text` dialogue (>=3 turns, >=2 speakers, >=2 speaker switches, >=1 repeated speaker). */
function hasPlainDialogueTurns(text: string): boolean {
  const counts = new Map<string, number>();
  let total = 0, switches = 0, hasRepeat = false, prev: string | null = null;
  for (const raw of text.split('\n')) {
    const line = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).slice(0, TURN_LINE_CHARS);
    if (!line.trim()) continue;
    const unquoted = line.replace(/^[\s>]+/, '');
    const m = PLAIN_TURN_RE.exec(unquoted);
    if (!m) continue;
    const speaker = m[1]!.toLowerCase();
    if (PLAIN_LABEL_STOPWORDS.has(speaker)) continue;
    total++;
    const nextCount = (counts.get(speaker) ?? 0) + 1;
    counts.set(speaker, nextCount);
    if (nextCount >= 2) hasRepeat = true;
    if (prev !== null && prev !== speaker) switches++;
    prev = speaker;
    if (total >= 3 && counts.size >= 2 && switches >= 2 && hasRepeat) return true;
  }
  return false;
}

export function isOperatorMeetingRow(set: OperatorMeetingSet | undefined, row: MeetingRef & { chunk_text?: unknown; trust_tier?: unknown }): boolean {
  if (row.type !== MEETING_TYPE || !isOperatorMeetingRef(set, row)) return false;
  if (typeof row.chunk_id === 'number' && row.chunk_id > 0 && set?.staleChunkIds?.has(row.chunk_id)) return false;
  if (row.trust_tier !== undefined && belowOwner(row.trust_tier)) return false;
  const marked = lowestFenceTrustMarker(row.chunk_text);
  return !(marked !== null && belowOwner(marked)) && !hasUnambiguousTranscriptLine(row.chunk_text);
}

/** Gates 3 and 4: frontmatter with no import or connector stamp, and an inline body (`body`: compiled truth, then the timeline) that reads as notes. */
export function isOperatorAuthoredMeetingContent(frontmatter: unknown, body: unknown, bodyStorage?: unknown): boolean {
  if (bodyStorage === 'segmented' || typeof body !== 'string') return false;
  const fm = jsonObject(frontmatter);
  if (!fm) return false;
  if (frontmatterTrustCaps(fm).some(belowOwner)) return false;
  if (IMPORT_KEYS.some(k => filled(fm[k])) || STAMP_KEYS.some(k => filled(fm[k]))) return false;
  if (filled(fm.event_id) && CALENDAR_KEYS.some(k => filled(fm[k]))) return false;
  if (fm.conversation_parseable === true || fm.conversation_parseable === 'true') return false;
  if (filled(fm.provider) && PROVIDER_KEYS.some(k => filled(fm[k]))) return false;
  if (body.includes('gbrain:takes') || body.includes('gbrain:links') || body.includes('gbrain:materialized')) return false;
  if (body.includes('gbrain:facts')) {
    const blocks = withdrawalFenceBlocks(body);
    if (blocks.length === 0 || blocks.some(b => b.parsed.warnings.length > 0)) return false;
  }
  const marked = lowestFenceTrustMarker(body);
  if (marked !== null && belowOwner(marked)) return false;
  if (isTranscriptClaiming({ frontmatter: fm } as Page, body)) return false;
  const detector = createPatternDetector();
  detector.push(body);
  return detector.finish() === null && !hasUnambiguousTranscriptLine(body) && !hasPlainDialogueTurns(body);
}

/**
 * Gate 4, fence rows: a body with a `gbrain:facts:begin` table can hold lower-tier or held/flagged rows appended
 * under `withTrustKeep` while the page itself stays owner-tier. Zero queries when the body holds no facts fence.
 * Historical editions fail closed on any non-empty facts fence because live fact rows do not preserve historical row tiers.
 */
async function cleanFenceRows(engine: Partial<Pick<BrainEngine, 'readFenceOverlayRows'>>, ref: { sourceId: string; slug: string }, body: string, historical = false): Promise<boolean> {
  if (!body.includes('gbrain:facts:begin')) return true;
  const rows = withdrawalFenceBlocks(body).flatMap(block => block.parsed.facts);
  if (rows.length === 0) return true;
  if (historical || !engine.readFenceOverlayRows) return false;
  const incoming = rows.map(row => ({ row_num: row.rowNum, claim: row.claim, visibility: row.visibility, fp: holdFingerprint('fact', fenceRowHoldTexts(row)) }));
  const found = await engine.readFenceOverlayRows(ref, incoming, { hideHeld: false });
  return found.length === incoming.length && found.every(row => !row.held && !row.purged && row.row_flagged !== true && !belowOwner(row.row_tier));
}

/**
 * Gate 4, timeline rows: `add_timeline_entry` appends to `pages.timeline` under `withTrustKeep` while writing the
 * caller's tier and write origin to `timeline_entries`. Zero queries when `pages.timeline` is empty; historical
 * editions fail closed on any non-empty timeline because live rows do not preserve historical row tiers.
 */
async function cleanTimelineRows(engine: RowGateEngine, ref: { sourceId: string; slug: string }, hasTimeline: boolean, historical = false): Promise<boolean> {
  const ids = await timelineRowIds(engine, ref, hasTimeline, historical);
  if (!ids) return false;
  const owned = await ownerTimelineRows(engine, ids);
  return ids.every(id => owned.has(id));
}

/** The rows the timeline gate must find the owner's, or null when the page fails the gate without reading them. */
async function timelineRowIds(engine: RowGateEngine, ref: { sourceId: string; slug: string }, hasTimeline: boolean, historical = false): Promise<number[] | null> {
  if (!hasTimeline) return [];
  if (historical || !engine.getTimeline || !engine.readRowTrustRows) return null;
  const entries = await engine.getTimeline(ref.slug, { sourceId: ref.sourceId, limit: TIMELINE_VERIFY_LIMIT });
  if (entries.length >= TIMELINE_VERIFY_LIMIT) return null;
  const ids = entries.map(entry => Number(entry.id));
  return ids.some(id => !Number.isFinite(id)) ? null : ids;
}

/** Which of the timeline rows are the owner's, unflagged and cleanly written: one read for however many pages they belong to. */
async function ownerTimelineRows(engine: RowGateEngine, ids: readonly number[]): Promise<ReadonlySet<number>> {
  if (ids.length === 0 || !engine.readRowTrustRows) return new Set();
  const rows = await engine.readRowTrustRows({ table: 'timeline_entries', ids: [...ids] });
  return new Set(rows.filter(row => !belowOwner(row.trust_tier) && row.flagged !== true && cleanOrigin(row.write_origin)).map(row => Number(row.id)));
}

/** The inline body a content gate reads, or null for a segmented, unread or absent one. */
function meetingBody(page: MeetingText): { body: string; hasTimeline: boolean } | null {
  if (page.body_storage === 'segmented' || page.segmented === true || bodyUnread(page)) return null;
  const truth = page.compiled_truth;
  if (typeof truth !== 'string') return null;
  const timeline = typeof page.timeline === 'string' ? page.timeline : '';
  return { body: timeline ? `${truth}\n\n${timeline}` : truth, hasTimeline: timeline.trim().length > 0 };
}

/** Gate 2, origin: no tainted inputs and an affirmative operator file-write channel. */
function cleanOrigin(writeOrigin: unknown): boolean {
  const origin = jsonObject(writeOrigin);
  if (!origin) return false;
  if (Array.isArray(origin.taint_inputs) ? origin.taint_inputs.length > 0 : filled(origin.taint_inputs)) return false;
  const channel = origin.channel;
  return typeof channel === 'string' && (OPERATOR_FILE_CHANNELS.has(channel) || channel.startsWith('managed_sync_'));
}

/** Gate 2, page: the stored tier is the owner's, on a page that is no guest's, not flagged, and cleanly written. */
function trustedRow(row: PageTrustRow): boolean {
  return !belowOwner(row.trust_tier) && row.guest !== true && row.flagged !== true && cleanOrigin(row.write_origin);
}

/** Gate 2, source: it exists, is no connector's or guest's, and declares no tier below the owner's. One read per source per call. */
function sourceGate(engine: Pick<BrainEngine, 'readSourceRow'>): (sourceId: string) => Promise<boolean> {
  const seen = new Map<string, Promise<boolean>>();
  return sourceId => {
    let known = seen.get(sourceId);
    if (!known) {
      known = engine.readSourceRow(sourceId).then(row => {
        const config = row ? jsonObject(row.config) : null;
        return config !== null && !isConnectorSourceKind(config.kind) && config.guest !== true && !(filled(config.trust_tier) && belowOwner(config.trust_tier));
      });
      seen.set(sourceId, known);
    }
    return known;
  };
}

/**
 * Of `rows`, the meeting pages that pass every gate. A read with no `meeting` row runs no query. Each candidate's
 * trust, source and stored page are read here, never taken from the row; a failed read answers the empty set.
 */
export async function loadOperatorMeetings(engine: MeetingEngine, rows: readonly MeetingRef[]): Promise<OperatorMeetingSet> {
  const wanted = rows.filter(r => r.type === MEETING_TYPE && r.result_type !== 'fact');
  if (wanted.length === 0) return EMPTY_OPERATOR_MEETINGS;
  try {
    const ids = [...new Set(wanted.flatMap(r => (typeof r.page_id === 'number' && Number.isFinite(r.page_id) ? [r.page_id] : [])))];
    const keyed = new Map(wanted.flatMap(r => (typeof r.page_id !== 'number' && typeof r.source_id === 'string' && typeof r.slug === 'string'
      ? [[operatorMeetingKey(r.source_id, r.slug), { source_id: r.source_id, slug: r.slug }] as const] : [])));
    if (ids.length === 0 && keyed.size === 0) return EMPTY_OPERATOR_MEETINGS;
    const trusted = new Map<string, PageTrustRow>();
    const refused = new Set<string>();
    for (const row of await engine.readPageTrustRows({ ids, keys: [...keyed.values()] })) {
      const key = operatorMeetingKey(row.source_id, row.slug);
      if (trustedRow(row) && !refused.has(key)) trusted.set(key, row);
      else { refused.add(key); trusted.delete(key); }
    }
    const fromSource = sourceGate(engine);
    const candidates = (await Promise.all([...trusted.values()].map(async row => (await fromSource(row.source_id) ? [row] : [])))).flat();
    const found = { ids: new Set<number>(), keys: new Set<string>() };
    for (let rest = candidates; rest.length > 0;) {
      const batch = await engine.readPageSnapshotsBatch(rest.map(r => ({ slug: r.slug, sourceId: r.source_id })), { absentIsNull: true });
      // A batch answers the leading refs whose bodies fit its byte cap; one that answers none leaves its first ref unread (quoted).
      const covered = Math.max(1, Math.min(batch.covered, rest.length));
      const verified = await Promise.all(rest.slice(0, covered).map(async row => {
        const page = batch.snapshots.get(pageSnapshotKey(row.source_id, row.slug))?.page;
        if (!page || Number(page.id) !== Number(row.id) || page.type !== MEETING_TYPE) return null;
        const read = meetingBody(page);
        if (!read || !isOperatorAuthoredMeetingContent(page.frontmatter, read.body, page.body_storage)) return null;
        const ref = { sourceId: row.source_id, slug: row.slug };
        const [cleanFence, timelineIds] = await Promise.all([
          cleanFenceRows(engine, ref, read.body),
          timelineRowIds(engine, ref, read.hasTimeline),
        ]);
        return cleanFence && timelineIds ? { row, timelineIds } : null;
      }));
      const owned = await ownerTimelineRows(engine, verified.flatMap(v => v?.timelineIds ?? []));
      for (const v of verified) {
        if (!v || !v.timelineIds.every(id => owned.has(id))) continue;
        const { row } = v;
        found.ids.add(Number(row.id));
        found.keys.add(operatorMeetingKey(row.source_id, row.slug));
      }
      rest = rest.slice(covered);
    }
    const chunkRows = wanted.filter(r => typeof r.chunk_id === 'number' && Number.isSafeInteger(r.chunk_id) && r.chunk_id > 0 && isOperatorMeetingRef(found, r));
    if (chunkRows.length === 0) return found;
    const chunkIds = [...new Set(chunkRows.map(r => r.chunk_id!))];
    const staleChunkIds = new Set<number>();
    if (!engine.listLiveChunksByIds) {
      for (const id of chunkIds) staleChunkIds.add(id);
    } else {
      const liveChunks = await engine.listLiveChunksByIds(chunkIds, {}, undefined);
      const liveByChunk = new Map(liveChunks.map(c => [Number(c.id), Number(c.page_id)] as const));
      for (const r of chunkRows) {
        const livePageId = liveByChunk.get(r.chunk_id!);
        if (livePageId === undefined || (typeof r.page_id === 'number' && livePageId !== r.page_id)) staleChunkIds.add(r.chunk_id!);
      }
    }
    return staleChunkIds.size > 0 ? { ...found, staleChunkIds } : found;
  } catch { // silent-read-ok: the empty set is the closed answer; every meeting page of the read stays quoted
    return EMPTY_OPERATOR_MEETINGS;
  }
}

/** `loadOperatorMeetings` for reads whose rows name only their page id (get_chunks, get_timeline, get_tags, chronicle). */
export async function loadOperatorMeetingsByIds(engine: MeetingEngine & Pick<BrainEngine, 'listPageRefsByIds'>, ids: readonly number[]): Promise<OperatorMeetingSet> {
  const wanted = [...new Set(ids.map(Number).filter(Number.isFinite))];
  if (wanted.length === 0) return EMPTY_OPERATOR_MEETINGS;
  try {
    const refs = await engine.listPageRefsByIds(wanted);
    return await loadOperatorMeetings(engine, refs.map(r => ({ type: r.type, page_id: r.id, source_id: r.source_id, slug: r.slug })));
  } catch { // silent-read-ok: the empty set is the closed answer; every meeting page of the read stays quoted
    return EMPTY_OPERATOR_MEETINGS;
  }
}

/**
 * get_page and fetch: whether the page the caller already read is an operator-authored meeting. `trust` is the read's
 * own label (pageTrustForRead: a guest's page reads external there); the stored trust row and the source are read again here.
 */
export async function isOperatorAuthoredMeetingPage(engine: Pick<BrainEngine, 'readPageTrustRows' | 'readSourceRow'> & RowGateEngine,
  page: MeetingText & { id: number; type?: string | null; source_id?: string | null; slug?: string | null }, trust: { trust_tier?: unknown; guest?: unknown; unconfirmed?: unknown } | undefined): Promise<boolean> {
  if (page.type !== MEETING_TYPE || !trust || belowOwner(trust.trust_tier) || trust.guest || trust.unconfirmed === true) return false;
  return isOperatorAuthoredMeetingEdition(engine, { pageId: page.id }, edition(page), trust.trust_tier);
}

const edition = (page: MeetingText & { type?: string | null }) => {
  const read = meetingBody(page);
  return { type: page.type, frontmatter: page.frontmatter, body: read?.body ?? null, hasTimeline: read?.hasTimeline ?? false, bodyStorage: page.body_storage };
};

/**
 * A stored edition of a page (the current one, a retained version, a recorded interval) read as text: whether it is an
 * operator-authored meeting. `tier` is the edition's own stored tier, `opts.writeOrigin` its own stored write origin
 * (required on historical editions), and `text` its frontmatter and body; the page's live trust row (found by id, or by
 * source and slug, deleted or not) must also exist and be the owner's, no guest's, unflagged and cleanly written, so a
 * page an agent or a connector has since rewritten quotes its history too.
 */
export async function isOperatorAuthoredMeetingEdition(engine: Pick<BrainEngine, 'readPageTrustRows' | 'readSourceRow'> & RowGateEngine,
  ref: { pageId?: number | null; sourceId?: string | null; slug?: string | null },
  text: (MeetingText & { type?: string | null }) | ReturnType<typeof edition>, tier: unknown, opts?: { historical?: boolean; writeOrigin?: unknown }): Promise<boolean> {
  if (text.type !== MEETING_TYPE || belowOwner(tier)) return false;
  const historical = opts?.historical === true;
  try {
    if (historical && !cleanOrigin(opts?.writeOrigin)) return false;
    const read = 'body' in text ? text : edition(text);
    if (read.body === null || !isOperatorAuthoredMeetingContent(read.frontmatter, read.body, read.bodyStorage)) return false;
    const byId = typeof ref.pageId === 'number' && Number.isFinite(ref.pageId);
    if (!byId && !(typeof ref.sourceId === 'string' && typeof ref.slug === 'string')) return false;
    const rows = await engine.readPageTrustRows(byId ? { ids: [ref.pageId!] } : { keys: [{ source_id: ref.sourceId!, slug: ref.slug! }], includeDeleted: true });
    if (rows.length === 0 || !rows.every(trustedRow)) return false;
    const fromSource = sourceGate(engine);
    if (!(await Promise.all(rows.map(row => fromSource(row.source_id)))).every(Boolean)) return false;
    return (await Promise.all(rows.map(async row =>
      await cleanFenceRows(engine, { sourceId: row.source_id, slug: row.slug }, read.body!, historical)
      && await cleanTimelineRows(engine, { sourceId: row.source_id, slug: row.slug }, read.hasTimeline, historical),
    ))).every(Boolean);
  } catch { // silent-read-ok: false is the closed answer; the edition stays quoted
    return false;
  }
}
