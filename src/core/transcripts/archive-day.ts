/**
 * archive-day.ts — the conversation archive's day layout (GST-2768).
 *
 * One page per (harness, conversation, local day). The day comes from the source's pinned timezone, while the
 * message anchors inside the body stay UTC exactly as the per-session renderer writes them. Day pages live in their
 * own slug and id namespace, so they never meet a per-session page:
 *
 *   slug  conversations/<harness>/<YYYY-MM-DD>/<label>-<id8>      (parts 2..N append -pN)
 *   id    <harness>-<hash16>-d<YYYYMMDD>-pN                      (per-session pages use <harness>-<hash16>-pN)
 *
 * The label never carries a raw chat id or name: dm, group-<hash8>, room-<hash8>, cron-<job> from verified channel
 * metadata, else the harness name. The body, escaping and part split are the per-session renderer's
 * (renderSessionParts) run over the day's already-redacted messages; only the slug, id and frontmatter differ.
 * transcript_import stays on every day page (audit-secrets and Dream select on it) with layout: day, and
 * transcript_archive records the day, the pinned timezone and what the day holds.
 */

import { createHash } from 'node:crypto';
import { slugifySegment } from '../sync.ts';
import type { BrainEngine } from '../engine.ts';
import { archiveMessageId, daySignature } from './archive-message-id.ts';
import { isShrunkAgainstLedger, ledgerSlugs, type ArchiveLedgerEntry, type ResolvedPendingDay } from './archive-pending.ts';
import type { ParsedSession, TranscriptFormat, TranscriptMessage } from './types.ts';
import { fileHasTimes, transcriptFullId, transcriptSlugId } from './types.ts';
import { renderPartContent, renderSessionParts, type ImportRedactionPattern, type RedactedSession, type RenderedPart, type SpeakerOwnerStamp } from './render.ts';
import type { KnownRedaction } from './known-secrets.ts';
import { asBefore, hasLostLogin, holdsContextMarks, keepSavedTurns, readSavedTurns, sameWords, turnsOfBoth, type SavedTurns, type Unread } from './saved-turns.ts';
import { shownBefore, USER_MARK, type SavedTurn } from './saved-page.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { TRANSCRIPT_LANE_SCAN_OPTS, redactFindings, type EchoDictionary } from '../secret-scan.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';

export type ArchiveChatType = 'direct' | 'group' | 'room';

export interface ArchiveChannel {
  /** From the harness's own session row; only a verified value can widen a page to a group. */
  chatType?: ArchiveChatType;
  verified: boolean;
  cronJob?: string;
}

/** YYYY-MM-DD of an instant in timeZone. */
export function localDay(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return get('year') + '-' + get('month') + '-' + get('day');
}

/** Throws a RangeError for a zone this runtime does not know. */
export function assertTimeZone(timeZone: string): string {
  new Intl.DateTimeFormat('en-CA', { timeZone });
  return timeZone;
}

/** day plus delta calendar days. */
export function addDays(day: string, delta: number): string {
  const d = new Date(day + 'T00:00:00.000Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export interface DaySlice { day: string; messages: TranscriptMessage[]; indexes: number[] }

/**
 * Group messages by local day, oldest day first. A message without a timestamp carries the previous message's day
 * (the renderer carries its anchor the same way); one before any timestamp joins the first dated day.
 */
export function sliceSessionByDay(messages: readonly TranscriptMessage[], timeZone: string): DaySlice[] {
  const byDay = new Map<string, DaySlice>();
  let current: string | null = null;
  const pending: number[] = [];
  messages.forEach((m, i) => {
    if (m.timestamp && !Number.isNaN(Date.parse(m.timestamp))) current = localDay(m.timestamp, timeZone);
    if (current === null) { pending.push(i); return; }
    let slice = byDay.get(current);
    if (!slice) byDay.set(current, slice = { day: current, messages: [], indexes: [] });
    for (const p of pending.splice(0)) { slice.messages.push(messages[p]!); slice.indexes.push(p); }
    slice.messages.push(m);
    slice.indexes.push(i);
  });
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** 8 hex chars naming a conversation inside a label or a group principal; never the raw key. */
export function conversationHash8(harness: TranscriptFormat, conversationKey: string): string {
  return createHash('sha256').update(harness + ':' + conversationKey).digest('hex').slice(0, 8);
}

function redactCronJob(
  raw: string,
  patterns?: readonly ImportRedactionPattern[],
  echoValues?: EchoDictionary,
): string {
  let out = redactFindings(sanitizeForJsonb(raw), {
    ...TRANSCRIPT_LANE_SCAN_OPTS, formerRules: true, // it names the page, which has to keep its name
    ...(echoValues?.size ? { echoValues } : {}),
  }).text;
  if (patterns) {
    for (const { regex } of patterns) out = out.replace(regex, '<REDACTED:user-pattern>');
  }
  return out;
}

export function conversationLabel(
  harness: TranscriptFormat,
  conversationKey: string,
  channel?: ArchiveChannel,
  redactionPatterns?: readonly ImportRedactionPattern[],
  echoValues?: EchoDictionary,
): string {
  if (channel?.verified && channel?.cronJob) {
    const safeJob = redactCronJob(channel.cronJob, redactionPatterns, echoValues);
    const labelPart = safeJob.includes('<REDACTED:') ? '' : slugifySegment(safeJob).slice(0, 24).replace(/-+$/, '');
    return 'cron-' + (labelPart || conversationHash8(harness, conversationKey));
  }
  if (channel?.verified && (channel.chatType === 'group' || channel.chatType === 'room')) return channel.chatType + '-' + conversationHash8(harness, conversationKey);
  if (channel?.verified && channel.chatType === 'direct') return 'dm';
  return harness;
}

/** The day page's slug; the label's hyphen runs fold and its edge hyphens drop, so the write gate never refuses it (slug_hyphen_run). */
export function archiveDayBaseSlug(harness: TranscriptFormat, day: string, label: string, conversationKey: string): string {
  const safe = label.replace(/-+/g, '-').replace(/^-|-$/g, '') || harness;
  return 'conversations/' + harness + '/' + day + '/' + safe + '-' + transcriptSlugId(conversationKey).slice(0, 8);
}

export function archiveDayId(harness: TranscriptFormat, conversationKey: string, day: string, part: number): string {
  return harness + '-' + transcriptFullId(conversationKey) + '-d' + day.replace(/-/g, '') + '-p' + part;
}

/** Counts of <REDACTED:rule> markers per rule in the day's text: the per-day receipt (never values). */
export function redactionCounts(messages: readonly TranscriptMessage[], extra?: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of messages) {
    for (const hit of (m.text + '\n' + (m.speaker ?? '')).matchAll(/<REDACTED:([A-Za-z0-9_.-]+)>/g)) out[hit[1]!] = (out[hit[1]!] ?? 0) + 1;
  }
  if (extra) {
    for (const hit of extra.matchAll(/<REDACTED:([A-Za-z0-9_.-]+)>/g)) out[hit[1]!] = (out[hit[1]!] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export interface ArchiveDayInput {
  harness: TranscriptFormat;
  conversationKey: string;
  /** The harness's own key (OpenClaw session key) the group label hashes; defaults to conversationKey. */
  scopeKey?: string;
  channel?: ArchiveChannel;
  day: string;
  timezone: string;
  /** The whole session, redacted (redaction always runs over every day of it). */
  redacted: RedactedSession;
  slice: DaySlice;
  complete: boolean;
  partTargetBytes: number;
  readableBy?: string[];
  /** The embedding hold the page carries from its first write (archive_backfill, archive_open_day), so no embed runs before the hold row exists. */
  embeddingHold?: string;
  /** GST-3216: stamp the day's speaker_owner marker (render.ts) when the session shows whose the user turns are. */
  owner?: SpeakerOwnerStamp;
  /** Hash-stability flag: omit cron_job frontmatter stamp when checking pre-upgrade ledger hashes. */
  omitCronJobStamp?: boolean;
  /** Optional user redaction patterns applied alongside built-in secret rules to cron_job metadata. */
  redactionPatterns?: readonly ImportRedactionPattern[];
}

export interface ArchiveDayRender { baseSlug: string; parts: RenderedPart[]; messages: number }

/** What a job's name must not say: also a word the chat hides beside its label only, or the page would get another name than an earlier version gave it. */
const notInNames = ({ echoValues, besideLabel }: RedactedSession): EchoDictionary => new Map([...besideLabel ?? [], ...echoValues ?? []]);
const dayLabel = (input: ArchiveDayInput) => conversationLabel(input.harness, input.scopeKey ?? input.conversationKey, input.channel, input.redactionPatterns, notInNames(input.redacted));
const daySlug = (input: ArchiveDayInput) => archiveDayBaseSlug(input.harness, input.day, dayLabel(input), input.conversationKey);

export function renderArchiveDay(input: ArchiveDayInput): ArchiveDayRender {
  const { harness, conversationKey, day, slice, redacted } = input;
  const flags = redacted.imperativeFlags;
  const sub: RedactedSession = {
    session: { meta: { ...redacted.session.meta, startedAt: slice.messages.find(m => m.timestamp)?.timestamp }, messages: slice.messages },
    redactionCount: 0,
    imperativesFlagged: flags ? slice.indexes.filter(i => flags[i]).length : 0,
    ...(flags ? { imperativeFlags: slice.indexes.map(i => flags[i] === true) } : {}),
  };
  const rendered = renderSessionParts(sub, { sourcePath: '', layout: 'single', partTargetBytes: input.partTargetBytes, ...(input.owner ? { owner: input.owner } : {}) });
  const safeCronJob = input.channel?.cronJob ? redactCronJob(input.channel.cronJob, input.redactionPatterns, notInNames(redacted)) : undefined;
  const label = dayLabel(input);
  const baseSlug = daySlug(input);
  const timestamps = slice.messages.map(m => m.timestamp).filter(Boolean);
  const single = rendered.parts.length === 1;
  const archive = {
    layout: 'day',
    harness,
    conversation_key_hash: transcriptFullId(conversationKey),
    day,
    timezone: input.timezone,
    ...(input.channel?.verified && input.channel.chatType ? { chat_type: input.channel.chatType } : {}),
    ...(safeCronJob && !input.omitCronJobStamp ? { cron_job: safeCronJob } : {}),
    first_ts: timestamps[0] ?? null,
    last_ts: timestamps[timestamps.length - 1] ?? null,
    messages: slice.messages.length,
    redactions: redactionCounts(slice.messages, !input.omitCronJobStamp ? safeCronJob : undefined),
    complete: input.complete,
    ...(input.embeddingHold ? { embedding_hold: input.embeddingHold } : {}),
  };
  const parts = rendered.parts.map((part): RenderedPart => {
    const slug = part.part === 1 ? baseSlug : baseSlug + '-p' + part.part;
    const frontmatterId = archiveDayId(harness, conversationKey, day, part.part);
    const imported = part.frontmatter.transcript_import as Record<string, unknown>;
    const frontmatter: Record<string, unknown> = {
      type: 'conversation',
      title: harness + ' ' + label + ' ' + day + (single ? '' : ' (part ' + part.part + ')'),
      date: day,
      id: frontmatterId,
      ...(input.readableBy ? { readable_by: input.readableBy } : {}),
      ...(part.frontmatter.visibility ? { visibility: part.frontmatter.visibility } : {}),
      transcript_import: { ...imported, layout: 'day', day },
      transcript_archive: archive,
      ...(part.frontmatter[SPEAKER_OWNER_KEY] ? { [SPEAKER_OWNER_KEY]: part.frontmatter[SPEAKER_OWNER_KEY] } : {}),
    };
    return { ...part, slug, frontmatterId, frontmatter, content: renderPartContent(frontmatter, part.body) };
  });
  return { baseSlug, parts, messages: slice.messages.length };
}

export const archiveDayHash = (rendered: ArchiveDayRender): string => createHash('sha256').update(rendered.parts.map(p => p.content).join('\u0000')).digest('hex');

/** Keep pre-upgrade archive hash when only speaker_owner or cron_job frontmatter stamps changed (GST-3216 / GST-5464). */
export function maybeKeepPlainArchiveDay(
  beforeHash: string | undefined,
  dayInput: ArchiveDayInput,
  rendered: ArchiveDayRender,
  contentHash: string,
): { rendered: ArchiveDayRender; contentHash: string } {
  const hasOwner = rendered.parts.some(p => p.frontmatter[SPEAKER_OWNER_KEY]);
  const hasCron = Boolean(dayInput.channel?.verified && dayInput.channel?.cronJob);
  if (!beforeHash || beforeHash === contentHash || (!hasOwner && !hasCron)) return { rendered, contentHash };
  const variants = [
    ...(hasCron ? [{ omitCronJobStamp: true as const }] : []),
    ...(hasOwner ? [{ owner: undefined }] : []),
    ...(hasCron && hasOwner ? [{ owner: undefined, omitCronJobStamp: true as const }] : []),
  ];
  for (const v of variants) {
    const plain = renderArchiveDay({ ...dayInput, ...v });
    const plainHash = archiveDayHash(plain);
    if (plainHash === beforeHash) { Object.assign(dayInput, v); return { rendered: plain, contentHash: plainHash }; }
  }
  return { rendered, contentHash };
}

export interface SavedDay {
  input: ArchiveDayInput;
  /** The messages the day holds once it is written, and their times when the chat format records none (pinLedgerDays). */
  ids: string[];
  times?: string[];
  /** The ledger's `reread` for the day once it is written. */
  reread: boolean;
  /** The names the day's pages have or had, the one to write last: none of them is overwritten or deleted unread. */
  names: string[];
  /** The part pages that were read. */
  onPage: string[];
  /** What the ledger says of a kept day from now on, when that is news. */
  row?: ArchiveLedgerEntry;
  /** 'kept': the chat has nothing its page lacks, no page of the day is live, or a write that is not published yet holds more than the chat. */
  state: 'write' | 'kept';
}

/** Whether the file is a shortened copy of a session whose log is gone (gemini-cli.ts). */
export const isOlderCopy = (session: ParsedSession): boolean => (session.meta.raw as { partial_copy?: unknown } | undefined)?.partial_copy === true;

/** Stands in a day's `ids` for what only its page knows when no id says it: a turn, or that text on it was a login. */
const ONLY_ON_PAGE = 'only-on-page';
/** Beside it: the ledger didn't know the day when its page was read, so no other page was asked what a mark there hides. */
const NO_LEDGER = 'no-ledger';

/** So many days without a row between two saved ones can be quiet ones: a run reads that many back (DEFAULT_RUN_WINDOW_DAYS). */
const QUIET_DAYS = 2;

/** The rows with a message that the chat no longer holds. */
function lostFrom(rows: readonly ArchiveLedgerEntry[], session: ParsedSession): ArchiveLedgerEntry[] {
  const held = new Set([...session.messages.flatMap(m => [archiveMessageId(m), archiveMessageId({ ...m, position: undefined })]), ...session.filteredMessageIds ?? []]);
  // A write that is not settled can have put a part of the day on its page.
  return rows.filter(row => [...row.ids ?? [], ...row.pending?.ids ?? []].some(id => !held.has(id)));
}

/**
 * Whether the chat still has every message that is on a page of it, so that what those pages hide can be told from the file.
 * No, when a day's row can't say what its page has (one from before ids, one that names fewer messages than it counts, or one
 * whose write isn't known to have gone through), when a page of the chat has no row (a brain built again from its pages), or
 * when the file begins later than the chat did. A message left out now (`filteredMessageIds`) isn't read for logins.
 */
export async function holdsEverySavedMessage(engine: BrainEngine, sourceId: string, rows: readonly ArchiveLedgerEntry[], session: ParsedSession, chat: { harness: string; conversationKey: string; timezone: string }): Promise<boolean> {
  const first = session.messages.find(m => m.timestamp)?.timestamp;
  const startGone = !!first && !!session.meta.startedAt && localDay(session.meta.startedAt, chat.timezone) < localDay(first, chat.timezone);
  const says = (row: ArchiveLedgerEntry) => (row.ids ? row.hash !== 'unknown' && row.ids.length >= (row.messages ?? 0) : !row.hash && !!row.pending?.ids);
  if ((startGone && rows.length) || !rows.every(says) || lostFrom(rows, { ...session, filteredMessageIds: [] }).length) return false;
  const saved = await engine.executeRaw<{ day: string | null }>(`SELECT DISTINCT frontmatter->'transcript_archive'->>'day' AS day FROM pages
    WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter @> jsonb_build_object('transcript_archive', jsonb_build_object('harness', $2::text, 'conversation_key_hash', $3::text))`,
    [sourceId, chat.harness, transcriptFullId(chat.conversationKey)]);
  return saved.every(page => rows.some(row => row.day === page.day));
}

/**
 * What the pages of those days say, one list per day, the earliest first. The day before and after each is read along: `pw:`
 * can be the last message of a day and the password the first of the next. A row from before ids can't tell what is lost.
 * An empty list stands for each day that isn't read, so that two days beside each other in the list are so in the chat too.
 */
export async function turnsOfLostDays(engine: BrainEngine, rows: readonly ArchiveLedgerEntry[], harness: TranscriptFormat, conversationKey: string, session: ParsedSession): Promise<SavedTurn[][]> {
  const days: SavedTurn[][] = [];
  const lost = new Set([...lostFrom(rows, session), ...rows.filter(row => !row.ids && !row.pending?.ids)]);
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : 1));
  for (const [i, row] of sorted.entries()) {
    const turns: SavedTurn[] = [];
    days.push(turns);
    if (![sorted[i - 1], row, sorted[i + 1]].some(one => one && lost.has(one))) continue;
    for (const slug of new Set([row.slug, row.pending?.slug, ...row.pending?.stale_slugs?.map(slug => slug.replace(/-p\d+$/, '')) ?? []])) {
      const page = slug && await readSavedTurns(engine, row.source_id, slug, archiveDayId(harness, conversationKey, row.day, 1).slice(0, -1), [], [], { undated: !fileHasTimes(session) });
      if (page) turns.push(...page.turns);
    }
  }
  return days;
}

/**
 * The day to write: the chat's messages (`own` their ids), with the turns of the day's page that the chat no longer holds
 * (saved-turns.ts). The page is read unless the ledger shows that the chat alone gives the same day: it names every message
 * (`ids`), the chat has them all, and the page knows nothing more (`reread` is false; a row from an older version does not say).
 * `otherDays` are the ledger's rows of the chat's other days: a message gone from one of them can have named a secret here, and
 * so can one of a day that was never archived. `chatDays` are the days the chat still has messages of.
 * `resolved` tells what became of a write the coordinator accepted (archive-pending.ts). While it waits nothing is read,
 * because the page is not the newest. After one that failed or was published only in part, the pages can hold either version.
 */
export async function keepSavedDay(engine: BrainEngine, sourceId: string, before: ArchiveLedgerEntry | undefined, resolved: ResolvedPendingDay, input: ArchiveDayInput, session: ParsedSession, own: string[],
  redact: (session: ParsedSession) => RedactedSession, { explains, complete }: Pick<KnownRedaction, 'explains' | 'complete'>, otherDays: () => ArchiveLedgerEntry[] = () => [], chatDays: readonly string[] = []): Promise<SavedDay> {
  const { messages } = input.slice;
  const times = session.messages[0]?.position === undefined ? undefined : messages.map(m => m.timestamp);
  const write: SavedDay = { input, ids: own, ...(times ? { times } : {}), reread: holdsContextMarks(messages), names: [], onPage: [], state: 'write' };
  // A login that a message of another day gave away, before the chat lost it: this day can say it again, and only that day's page tells.
  const others = [...otherDays()].sort((a, b) => (a.day < b.day ? -1 : 1));
  // A chat with a complete record needs no look at them.
  const hasAddress = !complete && messages.some(m => shownBefore(m.text, true) !== m.text);
  const lostDays = hasAddress ? await turnsOfLostDays(engine, others, input.harness, input.conversationKey, session) : [];
  const elsewhere = lostDays.filter((turns, i) => hasLostLogin([...lostDays[i - 1]?.slice(-1) ?? [], ...turns], input.redacted.session.messages, fileHasTimes(session), explains)).flat();
  const chatAlone = (): ArchiveDayInput => {
    if (!elsewhere.length) return input;
    const redacted = asBefore(input.redacted, elsewhere);
    return { ...input, redacted, slice: { ...input.slice, messages: input.slice.indexes.map(i => redacted.session.messages[i]!) } };
  };
  if (!before) {
    // A brain that was built again from its pages has no ledger. A login its page hides stays hidden then.
    const saved = await readSavedTurns(engine, sourceId, daySlug(input), archiveDayId(input.harness, input.conversationKey, input.day, 1).slice(0, -1), messages, input.slice.indexes.map(i => session.messages[i]!), { undated: !fileHasTimes(session), words: input.redacted.besideLabel });
    const merged = saved && (elsewhere.length || saved.turns.some(turn => turn.text.includes(USER_MARK))) ? keepSavedTurns(saved, session, input.redacted, redact, { only: input.slice.indexes, explains, unread: 'all', elsewhere }) : null;
    if (!merged) return elsewhere.length ? { ...write, ids: [ONLY_ON_PAGE, ...own], reread: true, input: chatAlone() } : write;
    const { messages: all } = merged.redacted.session;
    return { ...write, ids: [ONLY_ON_PAGE, NO_LEDGER, ...own], reread: true, input: { ...input, redacted: merged.redacted, slice: { day: input.day, messages: all, indexes: all.map((_, i) => i) } } };
  }
  const { pendingState, pendingSnap, effectiveBefore } = resolved;
  const partial = pendingState === 'partial_commit';
  // A write that failed can have followed one that was published only in part, so its snapshot counts too.
  const unsure = partial || pendingState === 'failed';
  const filtered = new Set(session.filteredMessageIds);
  const shrunk = isShrunkAgainstLedger(resolved, own, messages.length, filtered, false);
  if (pendingState === 'in_flight') return { ...write, state: shrunk ? 'kept' : 'write' };
  const rows = [effectiveBefore, unsure || !effectiveBefore ? pendingSnap ?? before : undefined].filter(row => row !== undefined);
  // Earlier names whose pages such a write was still to delete can be the only ones with a turn or a note.
  const left = unsure ? pendingSnap?.stale_slugs?.map(slug => slug.replace(/-p\d+$/, '')) ?? [] : [];
  const target = daySlug(input);
  const names = [...new Set([...left, ...rows.flatMap(row => row.slug ?? []), target])];
  const gone = [...new Set(rows.flatMap(row => row.ids ?? []))].filter(id => !own.includes(id) && !filtered.has(id));
  const fewer = rows.some(row => (row.messages ?? 0) > messages.length);
  const first = session.messages.find(m => m.timestamp)?.timestamp;
  // A day that was held never got a page, and its row can't say what it had.
  const lost = [...lostFrom(others, session), ...others.filter(row => !row.ids && !row.pending?.ids && !chatDays.includes(row.day))];
  const began = first && session.meta.startedAt ? localDay(session.meta.startedAt, input.timezone) : undefined;
  const firstDay = first ? localDay(first, input.timezone) : input.day;
  const startGone = began !== undefined && began < firstDay;
  const shortened = lost.length > 0 || rows.some(row => row.ids?.includes(ONLY_ON_PAGE)) || startGone;
  /** Up to where the chat is whole again: its start, or more days in a row than are quiet, that nobody archived. */
  const skipped = () => {
    const known = [...new Set([input.day, ...chatDays, ...others.map(row => row.day)])].sort();
    const whole = [firstDay, ...lost.map(row => row.day)].sort().at(-1)!;
    return (startGone && began! < known[0]!) || known.some((day, i) => i > 0 && day <= whole && day > addDays(known[i - 1]!, QUIET_DAYS + 1));
  };
  // What the chat lost and no page says: a day whose page is gone or was cut, or days that were never archived. A version
  // that didn't note NO_LEDGER left a turn that is only on the page, with nothing else that the chat lost.
  const unread: Unread | undefined = !hasAddress ? undefined : rows.some(row => row.ids?.includes(NO_LEDGER) || (row.ids?.includes(ONLY_ON_PAGE) && !lost.length && !startGone)) ? 'all'
    : lost.some(row => lostDays[others.indexOf(row)]!.length < (row.messages || 1)) || (shortened && skipped()) ? 'place' : undefined;
  if (rows.every(row => row.hash && row.ids && row.reread === false && row.slug === target) && !gone.length && !fewer && !shortened && !elsewhere.length) return { ...write, names };
  // An older copy of a session can hold a turn that was taken back since: it adds nothing to a page that is there.
  const olderCopy = isOlderCopy(session);
  if (olderCopy && effectiveBefore?.hash && !unsure) return { ...write, names, state: 'kept' };
  const idPrefix = archiveDayId(input.harness, input.conversationKey, input.day, 1).slice(0, -1);
  // A Grok day from before ids went by place (pinLedgerDays) names its messages by the chat's times then.
  const dated = times && rows.every(row => row.ids && !row.times) ? rows.flatMap(row => row.ids!) : undefined;
  const raw = dated ? session.messages : input.slice.indexes.map(i => session.messages[i]!);
  const pages: Array<{ name: string; saved: SavedTurns }> = [];
  for (const name of names) {
    const saved = await readSavedTurns(engine, before.source_id, name, idPrefix, messages, raw, { undated: !fileHasTimes(session), ids: dated, words: input.redacted.besideLabel });
    if (saved) pages.push({ name, saved });
  }
  const found: SavedDay = { ...write, names, onPage: pages.flatMap(({ name, saved }) => ledgerSlugs({ slug: name, parts: saved.parts }, [])) };
  if (!pages.length) return { ...found, input: chatAlone(), state: shrunk ? 'kept' : 'write' };
  const saved = pages.map(page => page.saved).reduce(turnsOfBoth);
  // The row of a page that stays as it is. 'unknown': no write of it is known to have gone through.
  const { source_id, harness, conversation_key_hash, day } = before;
  const confirmed = !partial && effectiveBefore?.hash ? effectiveBefore : undefined;
  const keptRow: ArchiveLedgerEntry = confirmed
    ?? { source_id, harness, conversation_key_hash, day, hash: 'unknown', slug: pages[0]!.name, parts: Math.max(saved.parts, ...rows.map(row => row.parts ?? 1)), messages: saved.turns.length, ids: [...new Set(rows.flatMap(row => row.ids ?? []))] };
  // A page under another name than the ledger's, or one of two, is read again, and so is one of which old parts are still to be deleted.
  const settles = pages.length === 1 && pages[0]!.name === keptRow.slug && !(unsure && pendingSnap?.stale_slugs?.length);
  if (olderCopy) return { ...found, state: 'kept', ...(settles && !confirmed ? { row: keptRow } : {}) };
  // After a write that was refused or published in part the ledger can name messages the page does not have.
  const sure = !unsure && effectiveBefore?.hash && effectiveBefore.hash !== 'unknown' ? effectiveBefore.ids : undefined;
  const named = new Set(sure);
  // Such a row dates the chat's last message by its last activity then, the page's last time.
  const lastTime = fileHasTimes(session) ? undefined : saved.lastTime;
  const known = sure && ((m: TranscriptMessage) => named.has(archiveMessageId(m)) || (m.position !== undefined && named.has(archiveMessageId({ ...m, position: undefined })))
    || (lastTime !== undefined && named.has(archiveMessageId({ ...m, position: undefined, timestamp: lastTime }))));
  const merged = keepSavedTurns(saved, session, input.redacted, redact, { only: input.slice.indexes, known, explains, unread, elsewhere, dayBefore: lostDays[others.findLastIndex(row => row.day < input.day)]?.slice(-1) });
  if (!merged) return found;
  const { messages: all } = merged.redacted.session;
  const reread = merged.kept > 0 || merged.lost || holdsContextMarks(all);
  const timeOf = (id: string) => rows.map(row => row.times?.[row.ids?.indexOf(id) ?? -1]).find(time => time !== undefined) ?? times![0]!;
  const beside = (ids: string[]) => ({ ids: [...ids, ...own.filter(id => !ids.includes(id))], ...(times ? { times: [...ids.map(timeOf), ...times.filter((_, i) => !ids.includes(own[i]!))] } : {}) });
  const next: SavedDay = { ...found, reread, input: { ...input, redacted: merged.redacted, slice: { day: input.day, messages: all, indexes: all.map((_, i) => i) } } };
  const readers = (list?: string[]) => JSON.stringify([...(list ?? [])].sort());
  // A write published in part is finished as soon as the chat allows it.
  if (pages.length === 1 && (!partial || shrunk) && !merged.added && !merged.removed && sameWords(saved, all) && readers(saved.readableBy) === readers(input.readableBy)) {
    if (!settles || (confirmed && own.every(id => confirmed.ids?.includes(id)))) return { ...next, state: 'kept' };
    // The ledger does not name every message of the page for certain, so a log that holds others than `source` is read again (daysMissingTurns).
    return { ...next, state: 'kept', row: { ...keptRow, ...beside(keptRow.ids ?? []), reread, source: daySignature(own) } };
  }
  // An id the chat does not have tells an older gbrain, which does not know `reread`, to leave the page as it is.
  return { ...next, ...beside(!merged.kept && !merged.lost ? [] : sure && gone.length ? gone : [ONLY_ON_PAGE, ...(gone.includes(NO_LEDGER) ? [NO_LEDGER] : [])]) };
}

export interface DayIndexEntry { slug: string; harness: string; messages: number }

/** conversations/days/<day>: the day's conversation pages with message counts, so a dated question has one place to land. */
export function renderDayIndex(day: string, timezone: string, entries: readonly DayIndexEntry[], readableBy?: string[], embeddingHold?: string): RenderedPart {
  const sorted = [...entries].sort((a, b) => a.harness.localeCompare(b.harness) || a.slug.localeCompare(b.slug));
  const frontmatter: Record<string, unknown> = {
    type: 'conversation',
    title: 'Conversations on ' + day,
    date: day,
    id: 'archive-day-index-d' + day.replace(/-/g, ''),
    ...(readableBy ? { readable_by: readableBy } : {}),
    transcript_archive_index: { day, timezone, conversations: sorted.length, ...(embeddingHold ? { embedding_hold: embeddingHold } : {}) },
  };
  const lines = sorted.map(e => '- [[' + e.slug + ']] (' + e.harness + ', ' + e.messages + ' message' + (e.messages === 1 ? '' : 's') + ')');
  const body = ['# Conversations on ' + day, '', ...lines].join('\n');
  return { slug: 'conversations/days/' + day, content: renderPartContent(frontmatter, body), frontmatterId: String(frontmatter.id), part: 1, frontmatter, body };
}
