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
import { archiveMessageId } from './archive-message-id.ts';
import { isShrunkAgainstLedger, ledgerSlugs, type ArchiveLedgerEntry, type ResolvedPendingDay } from './archive-pending.ts';
import type { ParsedSession, TranscriptFormat, TranscriptMessage } from './types.ts';
import { fileHasTimes, transcriptFullId, transcriptSlugId } from './types.ts';
import { renderPartContent, renderSessionParts, type ImportRedactionPattern, type RedactedSession, type RenderedPart, type SpeakerOwnerStamp } from './render.ts';
import type { KnownRedaction } from './known-secrets.ts';
import { holdsContextMarks, keepSavedTurns, readSavedTurns, sameWords, turnsOfBoth, type SavedTurns } from './saved-turns.ts';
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
    ...TRANSCRIPT_LANE_SCAN_OPTS,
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

const dayLabel = (input: ArchiveDayInput) => conversationLabel(input.harness, input.scopeKey ?? input.conversationKey, input.channel, input.redactionPatterns, input.redacted.echoValues);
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
  const safeCronJob = input.channel?.cronJob ? redactCronJob(input.channel.cronJob, input.redactionPatterns, redacted.echoValues) : undefined;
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
      transcript_import: { ...imported, layout: 'day', day },
      transcript_archive: archive,
      ...(part.frontmatter[SPEAKER_OWNER_KEY] ? { [SPEAKER_OWNER_KEY]: part.frontmatter[SPEAKER_OWNER_KEY] } : {}),
    };
    return { ...part, slug, frontmatterId, frontmatter, content: renderPartContent(frontmatter, part.body) };
  });
  return { baseSlug, parts, messages: slice.messages.length };
}

export interface SavedDay {
  input: ArchiveDayInput;
  /** The messages the day holds once it is written. */
  ids: string[];
  /** The ledger's `reread` for the day once it is written. */
  reread: boolean;
  /** The names the day's pages have or had, the one to write last: none of them is overwritten or deleted unread. */
  names: string[];
  /** The part pages that were read. */
  onPage: string[];
  /** 'kept': the chat has nothing its page lacks, no page of the day is live, or a write that is not published yet holds more than the chat. */
  state: 'write' | 'kept';
}

/** Stands in a day's `ids` for turns only its page has when no id of theirs is known. */
const ONLY_ON_PAGE = 'only-on-page';

/**
 * The day to write: the chat's messages (`own` their ids), with the turns of the day's page that the chat no longer holds
 * (saved-turns.ts). The page is read unless the ledger shows that the chat alone gives the same day: it names every message
 * (`ids`), the chat has them all, and the page knows nothing more (`reread` is false; a row from an older version does not say).
 * `resolved` tells what became of a write the coordinator accepted (archive-pending.ts). While it waits nothing is read,
 * because the page is not the newest. After one that failed or was published only in part, the pages can hold either version.
 */
export async function keepSavedDay(engine: BrainEngine, before: ArchiveLedgerEntry | undefined, resolved: ResolvedPendingDay, input: ArchiveDayInput, session: ParsedSession, own: string[],
  redact: (session: ParsedSession) => RedactedSession, explains: KnownRedaction['explains']): Promise<SavedDay> {
  const write: SavedDay = { input, ids: own, reread: holdsContextMarks(input.slice.messages), names: [], onPage: [], state: 'write' };
  if (!before) return write;
  const { pendingState, pendingSnap, effectiveBefore } = resolved;
  const partial = pendingState === 'partial_commit';
  // A write that failed can have followed one that was published only in part, so its snapshot counts too.
  const unsure = partial || pendingState === 'failed';
  const filtered = new Set(session.filteredMessageIds);
  const shrunk = isShrunkAgainstLedger(resolved, own, input.slice.messages.length, filtered, false);
  if (pendingState === 'in_flight') return { ...write, state: shrunk ? 'kept' : 'write' };
  const rows = [effectiveBefore, unsure || !effectiveBefore ? pendingSnap ?? before : undefined].filter(row => row !== undefined);
  // Earlier names whose pages such a write was still to delete can be the only ones with a turn or a note.
  const left = unsure ? pendingSnap?.stale_slugs?.map(slug => slug.replace(/-p\d+$/, '')) ?? [] : [];
  const target = daySlug(input);
  const names = [...new Set([...left, ...rows.flatMap(row => row.slug ?? []), target])];
  const gone = [...new Set(rows.flatMap(row => row.ids ?? []))].filter(id => !own.includes(id) && !filtered.has(id));
  const fewer = rows.some(row => (row.messages ?? 0) > input.slice.messages.length);
  if (rows.every(row => row.hash && row.ids && row.reread === false && row.slug === target) && !gone.length && !fewer) return { ...write, names };
  const idPrefix = archiveDayId(input.harness, input.conversationKey, input.day, 1).slice(0, -1);
  const pages: Array<{ name: string; saved: SavedTurns }> = [];
  for (const name of names) {
    const saved = await readSavedTurns(engine, before.source_id, name, idPrefix, input.slice.messages);
    if (saved) pages.push({ name, saved });
  }
  const found: SavedDay = { ...write, names, onPage: pages.flatMap(({ name, saved }) => ledgerSlugs({ slug: name, parts: saved.parts }, [])) };
  if (!pages.length) return { ...found, state: shrunk ? 'kept' : 'write' };
  const saved = pages.map(page => page.saved).reduce(turnsOfBoth);
  // A file without message times (Grok) dates its last message by the chat's last activity, so that one was saved under the page's last time.
  // After a write that was refused or published in part the ledger can name messages the page does not have.
  const ids = !unsure && effectiveBefore?.ids ? new Set(effectiveBefore.ids) : undefined;
  const lastTime = fileHasTimes(session) ? undefined : saved.lastTime;
  const known = ids && ((m: TranscriptMessage) => ids.has(archiveMessageId(m)) || (lastTime !== undefined && ids.has(archiveMessageId({ ...m, timestamp: lastTime }))));
  const merged = keepSavedTurns(saved, session, input.redacted, redact, { only: input.slice.indexes, known, explains });
  if (!merged) return found;
  const { messages } = merged.redacted.session;
  const readers = (list?: string[]) => JSON.stringify([...(list ?? [])].sort());
  // A write published in part is finished as soon as the chat allows it.
  const settled = pages.length === 1 && (!partial || shrunk) && !merged.added && !merged.removed && sameWords(saved, messages) && readers(saved.readableBy) === readers(input.readableBy);
  return {
    // An id the chat does not have tells an older gbrain, which does not know `reread`, to leave the page as it is.
    ...found, ids: merged.kept ? [...(gone.length ? gone : [ONLY_ON_PAGE]), ...own] : own, reread: merged.kept > 0 || holdsContextMarks(messages), state: settled ? 'kept' : 'write',
    input: { ...input, redacted: merged.redacted, slice: { day: input.day, messages, indexes: messages.map((_, i) => i) } },
  };
}

export interface DayIndexEntry { slug: string; harness: string; messages: number }

/** conversations/days/<day>: the day's conversation pages with message counts, so a dated question has one place to land. */
export function renderDayIndex(day: string, timezone: string, entries: readonly DayIndexEntry[], readableBy?: string[]): RenderedPart {
  const sorted = [...entries].sort((a, b) => a.harness.localeCompare(b.harness) || a.slug.localeCompare(b.slug));
  const frontmatter: Record<string, unknown> = {
    type: 'conversation',
    title: 'Conversations on ' + day,
    date: day,
    id: 'archive-day-index-d' + day.replace(/-/g, ''),
    ...(readableBy ? { readable_by: readableBy } : {}),
    transcript_archive_index: { day, timezone, conversations: sorted.length },
  };
  const lines = sorted.map(e => '- [[' + e.slug + ']] (' + e.harness + ', ' + e.messages + ' message' + (e.messages === 1 ? '' : 's') + ')');
  const body = ['# Conversations on ' + day, '', ...lines].join('\n');
  return { slug: 'conversations/days/' + day, content: renderPartContent(frontmatter, body), frontmatterId: String(frontmatter.id), part: 1, frontmatter, body };
}
