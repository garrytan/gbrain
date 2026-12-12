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
import type { TranscriptFormat, TranscriptMessage } from './types.ts';
import { transcriptFullId, transcriptSlugId } from './types.ts';
import { renderPartContent, renderSessionParts, type ImportRedactionPattern, type RedactedSession, type RenderedPart, type SpeakerOwnerStamp } from './render.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { TRANSCRIPT_LANE_SCAN_OPTS, redactFindings, type EchoDictionary } from '../secret-scan.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { scrubArchiveTurn, type AgentNoiseScrubberMode } from './agent-noise-scrubber.ts';
import { filterSignalsForDay, formatSessionTakeaway } from './session-takeaway.ts';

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
  /** Hash-stability flag: omit ## Session Takeaway when checking pre-PR-1 closed-day ledger hashes. */
  omitTakeaway?: boolean;
  /** Optional user redaction patterns applied alongside built-in secret rules to cron_job metadata. */
  redactionPatterns?: readonly ImportRedactionPattern[];
  /** Archive-lane boilerplate scrubber mode (GST-6366, A1): scrubs only when === 'on'. */
  scrubberMode?: AgentNoiseScrubberMode;
}

export interface ArchiveDayRender {
  baseSlug: string;
  parts: RenderedPart[];
  messages: number;
  /** True when every message on this day scrubbed to pure harness boilerplate (zero surviving turns). */
  allNoise?: boolean;
  /** Pre-scrub per-rule redaction counts (including signal/cwd redactions for this day). */
  redactions?: Record<string, number>;
}

export function renderArchiveDay(input: ArchiveDayInput): ArchiveDayRender {
  const { harness, conversationKey, day, slice, redacted } = input;
  const scrubberMode: AgentNoiseScrubberMode = input.scrubberMode ?? 'on';
  const safeCronJob = input.channel?.cronJob ? redactCronJob(input.channel.cronJob, input.redactionPatterns, redacted.echoValues) : undefined;
  const label = conversationLabel(harness, input.scopeKey ?? conversationKey, input.channel, input.redactionPatterns, redacted.echoValues);
  const baseSlug = archiveDayBaseSlug(harness, day, label, conversationKey);

  // Filter already-redacted coding signals strictly to this local day, and fold signal/cwd redactions into redactionCounts
  // BEFORE scrubbing/truncation so the day's redaction receipt stays complete.
  const daySignals = input.omitTakeaway ? [] : filterSignalsForDay(redacted.session.codingSignals, day, input.timezone);
  const extraRedactionParts: string[] = [];
  if (!input.omitCronJobStamp && safeCronJob) extraRedactionParts.push(safeCronJob);
  if (daySignals.length > 0) {
    if (redacted.session.meta.cwd) extraRedactionParts.push(redacted.session.meta.cwd);
    for (const sig of daySignals) extraRedactionParts.push(sig.value);
  }
  const dayRedactions = redactionCounts(slice.messages, extraRedactionParts.length ? extraRedactionParts.join('\n') : undefined);

  const preserveGroupSender = input.channel?.verified === true && (input.channel.chatType === 'group' || input.channel.chatType === 'room');
  const keptMessages: TranscriptMessage[] = [];
  const keptIndexes: number[] = [];
  if (scrubberMode === 'on') {
    for (let i = 0; i < slice.messages.length; i++) {
      const m = slice.messages[i]!;
      const res = scrubArchiveTurn(m.text, { harness, preserveGroupSender });
      if (!res.hasSurvivingText) continue;
      keptMessages.push(res.stripped ? { ...m, text: res.text } : m);
      keptIndexes.push(slice.indexes[i]!);
    }
  } else {
    keptMessages.push(...slice.messages);
    keptIndexes.push(...slice.indexes);
  }

  if (keptMessages.length === 0) {
    return { baseSlug, parts: [], messages: 0, allNoise: true, redactions: dayRedactions };
  }

  const flags = redacted.imperativeFlags;
  const sub: RedactedSession = {
    session: { meta: { ...redacted.session.meta, startedAt: keptMessages.find(m => m.timestamp)?.timestamp }, messages: keptMessages },
    redactionCount: 0,
    imperativesFlagged: flags ? keptIndexes.filter(i => flags[i]).length : 0,
    ...(flags ? { imperativeFlags: keptIndexes.map(i => flags[i] === true) } : {}),
  };
  const rendered = renderSessionParts(sub, { sourcePath: '', layout: 'single', partTargetBytes: input.partTargetBytes, ...(input.owner ? { owner: input.owner } : {}) });
  const takeaway = formatSessionTakeaway({ signals: daySignals, cwd: redacted.session.meta.cwd });
  const timestamps = keptMessages.map(m => m.timestamp).filter(Boolean);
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
    messages: keptMessages.length,
    redactions: dayRedactions,
    complete: input.complete,
    ...(input.embeddingHold ? { embedding_hold: input.embeddingHold } : {}),
  };
  const parts = rendered.parts.map((part): RenderedPart => {
    const slug = part.part === 1 ? baseSlug : baseSlug + '-p' + part.part;
    const frontmatterId = archiveDayId(harness, conversationKey, day, part.part);
    const imported = part.frontmatter.transcript_import as Record<string, unknown>;
    const body = part.part === 1 && takeaway ? takeaway + '\n\n' + part.body : part.body;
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
    return { ...part, slug, frontmatterId, frontmatter, body, content: renderPartContent(frontmatter, body) };
  });
  return { baseSlug, parts, messages: keptMessages.length, redactions: dayRedactions };
}

export interface DayIndexEntry { slug: string; harness: string; messages: number }

/** Current archive projection format (v2 = GST-6366 boilerplate scrubbing + Session Takeaway). */
export const ARCHIVE_PROJECTION_VERSION = 2;

export function archiveProjectionKey(scrubberMode: AgentNoiseScrubberMode): string {
  return 'v' + ARCHIVE_PROJECTION_VERSION + ':' + scrubberMode;
}

export function closedSessionSignature(
  days: readonly string[],
  dayIds: Record<string, string[]> | undefined,
  _today: string,
  daySigFn: (ids: string[]) => string,
): string | undefined {
  if (!dayIds || days.length === 0) return undefined;
  const sorted = [...days].sort();
  const parts: string[] = [];
  for (const d of sorted) {
    const ids = dayIds[d];
    if (!ids) return undefined;
    parts.push(d + ':' + daySigFn(ids));
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

export function canPrefilterBackfillDay(opts: {
  reproject?: boolean;
  projectionKey: string;
  done: { hash?: string; noise?: true; held?: unknown; complete?: boolean; source?: string; redaction?: string; session_source?: string; projection_key?: string } | undefined;
  day: string;
  today: string;
  sig: string | undefined;
  sessionSig: string | undefined;
  hasChangedClosedDay: boolean;
  redactionVersion: string;
}): boolean {
  const { reproject, projectionKey, done, day, today, sig, sessionSig, hasChangedClosedDay, redactionVersion } = opts;
  if (!done || (!done.hash && !done.noise) || done.held || !done.complete || day >= today || !sig) return false;
  if (done.source !== sig || done.redaction !== redactionVersion) return false;
  if (done.session_source !== undefined && sessionSig && done.session_source !== sessionSig) return false;
  if (done.session_source === undefined && hasChangedClosedDay) return false;
  if (reproject && done.projection_key !== projectionKey) return false;
  return true;
}

/**
 * Keep pre-upgrade archive hash when only speaker_owner, cron_job, or PR-1 projection
 * (scrub + Session Takeaway on an already-closed day without --reproject) changed.
 * Always evaluates against the FRESH redacted session and FRESH readable_by so new
 * cross-day secret echo redactions or ACL changes still trigger a rewrite immediately.
 */
function parseProjectionScrubberMode(projectionKey: string | undefined): AgentNoiseScrubberMode | null {
  if (!projectionKey) return null;
  const m = /^v\d+:(on|off|shadow)$/.exec(projectionKey);
  return m ? (m[1] as AgentNoiseScrubberMode) : null;
}

/**
 * R12: when an existing archived page scrubs to all-noise, never retain stale unredacted bytes
 * if redaction rules changed or current redaction (including cross-day echoes) alters the day.
 */
export function maybeRewriteRedactedAllNoiseDay(
  before: { hash?: string; redaction?: string; projection_key?: string } | undefined,
  dayInput: ArchiveDayInput,
  redactionVersion: string,
): { rendered: ArchiveDayRender; contentHash: string; omitTakeaway: boolean } | null {
  if (!before?.hash) return null;
  const omitTakeaway = parseProjectionScrubberMode(before.projection_key) === null;
  const plain = renderArchiveDay({ ...dayInput, scrubberMode: 'off', omitTakeaway });
  if (plain.allNoise || plain.parts.length === 0) return null;
  const plainHash = createHash('sha256').update(plain.parts.map(p => p.content).join('\u0000')).digest('hex');
  const plainHasRedactions =
    Object.values(plain.redactions ?? {}).some(n => n > 0) ||
    plain.parts.some(p => p.body.includes('<REDACTED:'));
  if (plainHash !== before.hash && (before.redaction !== redactionVersion || plainHasRedactions)) {
    return { rendered: plain, contentHash: plainHash, omitTakeaway };
  }
  return null;
}

export function maybeKeepPlainArchiveDay(
  beforeHash: string | undefined,
  dayInput: ArchiveDayInput,
  rendered: ArchiveDayRender,
  contentHash: string,
  preserveClosedPreProjection = false,
  priorProjectionKey?: string,
): { rendered: ArchiveDayRender; contentHash: string; matchedPriorProjection?: boolean } {
  const hasOwner = rendered.parts.some(p => p.frontmatter[SPEAKER_OWNER_KEY]) || Boolean(dayInput.owner?.member);
  const hasCron = Boolean(dayInput.channel?.verified && dayInput.channel?.cronJob);
  if (!beforeHash || (beforeHash === contentHash && !rendered.allNoise) || (!hasOwner && !hasCron && !preserveClosedPreProjection)) {
    return { rendered, contentHash };
  }
  const baseVariants: Array<Partial<ArchiveDayInput>> = [
    {},
    ...(hasCron ? [{ omitCronJobStamp: true as const }] : []),
    ...(hasOwner ? [{ owner: undefined }] : []),
    ...(hasCron && hasOwner ? [{ owner: undefined, omitCronJobStamp: true as const }] : []),
  ];
  const priorMode = parseProjectionScrubberMode(priorProjectionKey);
  const priorProjectionVariants: Array<Partial<ArchiveDayInput>> = preserveClosedPreProjection
    ? priorMode
      ? baseVariants.map(v => ({ ...v, scrubberMode: priorMode }))
      : baseVariants.map(v => ({ ...v, scrubberMode: 'off' as const, omitTakeaway: true as const }))
    : [];
  const variants: Array<Partial<ArchiveDayInput>> = [
    ...baseVariants.slice(1),
    ...priorProjectionVariants,
  ];
  for (const v of variants) {
    const plain = renderArchiveDay({ ...dayInput, ...v });
    if (plain.allNoise || plain.parts.length === 0) continue;
    const plainHash = createHash('sha256').update(plain.parts.map(p => p.content).join('\u0000')).digest('hex');
    if (plainHash === beforeHash) {
      const matchedPriorProjection = v.scrubberMode !== undefined || v.omitTakeaway === true;
      return { rendered: plain, contentHash: plainHash, matchedPriorProjection };
    }
  }
  return { rendered, contentHash };
}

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
