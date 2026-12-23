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
import type { ArchiveLedgerEntry } from './archive.ts';
import type { ParsedSession, TranscriptFormat, TranscriptMessage } from './types.ts';
import { fileHasTimes, transcriptFullId, transcriptSlugId } from './types.ts';
import { renderPartContent, renderSessionParts, type ImportRedactionPattern, type RedactedSession, type RenderedPart, type SpeakerOwnerStamp } from './render.ts';
import type { KnownRedaction } from './known-secrets.ts';
import { holdsContextMarks, keepSavedTurns, readSavedTurns, sameWords } from './saved-turns.ts';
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
  const label = conversationLabel(harness, input.scopeKey ?? conversationKey, input.channel, input.redactionPatterns, redacted.echoValues);
  const baseSlug = archiveDayBaseSlug(harness, day, label, conversationKey);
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

/** The part pages a day has under the name it had before. */
export const renamedPages = (before: ArchiveLedgerEntry | undefined, baseSlug: string): string[] =>
  (before?.slug && before.slug !== baseSlug ? [before.slug, ...Array.from({ length: Math.max(0, (before.parts ?? 1) - 1) }, (_, i) => `${before.slug}-p${i + 2}`)] : []);

export interface SavedDay {
  before: ArchiveLedgerEntry | undefined;
  input: ArchiveDayInput;
  /** The messages the day holds once it is written, and their times when the chat format records none (pinLedgerDays). */
  ids: string[];
  times?: string[];
  /** The ledger's `reread` for the day once it is written. */
  reread: boolean;
  /** Part pages the day has now. */
  parts: number;
  /** 'waiting': a write of the day is not published yet, so its page is not the newest. 'kept': the chat has nothing its page lacks, or no page of the day is live. */
  state: 'write' | 'waiting' | 'kept';
}

/** Stands in a day's `ids` for turns only its page has when no id of theirs is known. */
const ONLY_ON_PAGE = 'only-on-page';

/**
 * The day to write: the chat's messages (`own` their ids), with the turns of the day's page that the chat no longer holds
 * (saved-turns.ts). The page is read unless the ledger shows that the chat alone gives the same day: it names every message
 * (`ids`), the chat has them all, and the page knows nothing more (`reread` is false; a row from an older version does not say).
 */
export async function keepSavedDay(engine: BrainEngine, before: ArchiveLedgerEntry | undefined, input: ArchiveDayInput, session: ParsedSession, own: string[],
  redact: (session: ParsedSession) => RedactedSession, explains: KnownRedaction['explains']): Promise<SavedDay> {
  const { messages } = input.slice;
  const times = session.messages[0]?.position === undefined ? undefined : messages.map(m => m.timestamp);
  const write: SavedDay = { before, input, ids: own, ...(times ? { times } : {}), reread: holdsContextMarks(messages), parts: before?.parts ?? 0, state: 'write' };
  if (!before) return write;
  const filtered = new Set(session.filteredMessageIds);
  const gone = before.ids?.filter(id => !own.includes(id) && !filtered.has(id)) ?? [];
  const fewer = (before.messages ?? 0) > messages.length;
  const lost = before.ids ? gone.length > 0 : fewer;
  // An older copy of a session can hold a turn that was taken back since: it adds nothing to a page that is there.
  const partial = (session.meta.raw as { partial_copy?: unknown } | undefined)?.partial_copy === true;
  if (before.pending) return { ...write, state: 'waiting' };
  if (before.ids && before.reread === false && !gone.length && !fewer && before.hash) return write;
  if (partial && before.hash) return { ...write, state: 'kept' };
  const saved = before.slug ? await readSavedTurns(engine, before.source_id, before.slug, archiveDayId(input.harness, input.conversationKey, input.day, 1).slice(0, -1),
    messages, times && !before.times ? session.messages : input.slice.indexes.map(i => session.messages[i]!), { undated: !fileHasTimes(session), ids: times && !before.times ? before.ids : undefined }) : null;
  if (!saved) return { ...write, state: lost && before.hash ? 'kept' : 'write' };
  if (partial) return { ...write, state: 'kept', before: { ...before, hash: 'unknown', messages: saved.turns.length, source: undefined } };
  // After a refused write the ledger can name messages that were never saved.
  const sure = before.hash && before.hash !== 'unknown' ? before.ids : undefined;
  const named = new Set(sure);
  // A row from before ids went by place (pinLedgerDays) dates the chat's last message by its last activity then, the page's last time.
  const lastTime = fileHasTimes(session) ? undefined : saved.lastTime;
  const known = sure && ((m: TranscriptMessage) => named.has(archiveMessageId(m)) || (m.position !== undefined && named.has(archiveMessageId({ ...m, position: undefined })))
    || (lastTime !== undefined && named.has(archiveMessageId({ ...m, position: undefined, timestamp: lastTime }))));
  const merged = keepSavedTurns(saved, session, input.redacted, redact, { only: input.slice.indexes, known, explains });
  const parts = Math.max(write.parts, saved.parts);
  if (!merged) return { ...write, parts };
  const { messages: all } = merged.redacted.session;
  const beside = (ids: string[]) => ({ ids: [...ids, ...own.filter(id => !ids.includes(id))], ...(times ? { times: [...ids.map(id => before.times?.[before.ids?.indexOf(id) ?? -1] ?? times[0]!), ...times.filter((_, i) => !ids.includes(own[i]!))] } : {}) });
  const reread = merged.kept > 0 || holdsContextMarks(all);
  const next: SavedDay = { ...write, reread, parts, input: { ...input, redacted: merged.redacted, slice: { day: input.day, messages: all, indexes: all.map((_, i) => i) } } };
  const readers = (list?: string[]) => JSON.stringify([...(list ?? [])].sort());
  if (!merged.added && !merged.removed && sameWords(saved, all) && readers(saved.readableBy) === readers(input.readableBy)) {
    if (before.hash && own.every(id => before.ids?.includes(id))) return { ...next, state: 'kept' };
    // The ledger does not name every message of the page for certain, so a log that holds others than `source` is read again (daysMissingTurns).
    return { ...next, state: 'kept', before: { ...before, ...beside(before.ids ?? []), reread, ...(before.hash ? {} : { hash: 'unknown', messages: saved.turns.length }), source: daySignature(own) } };
  }
  // An id the chat does not have tells an older gbrain, which does not know `reread`, to leave the page as it is.
  return { ...next, ...beside(!merged.kept ? [] : sure && gone.length ? gone : [ONLY_ON_PAGE]) };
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
