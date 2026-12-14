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
import type { BrainEngine } from '../engine.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { readSegmentedBody } from '../page-body/ingest.ts';
import { slugifySegment } from '../sync.ts';
import type { ParsedSession, TranscriptFormat, TranscriptMessage } from './types.ts';
import { transcriptFullId, transcriptSlugId } from './types.ts';
import { formatRenderedTurnBlock, renderPartContent, renderSessionParts, scanOnlyTurns, type ImportRedactionPattern, type RedactedSession, type RenderedPart, type SpeakerOwnerStamp } from './render.ts';
import { SPEAKER_OWNER_KEY } from '../identity/speaker-owner.ts';
import { TRANSCRIPT_LANE_SCAN_OPTS, applyRedaction, planRedaction, redactFindings, type EchoDictionary } from '../secret-scan.ts';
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

/**
 * Collect one-way non-plaintext digests of filtered message IDs and scan-only turn texts
 * so appending only a filtered synthetic notice invalidates closed-day backfill prefiltering
 * without ever retaining or serializing plaintext notice text.
 */
export function collectScanContextDigests(session: ParsedSession, out: Set<string>): void {
  for (const id of session.filteredMessageIds ?? []) out.add('f:' + id);
  for (const texts of scanOnlyTurns(session)?.values() ?? []) {
    for (const text of texts) {
      out.add('s:' + createHash('sha256').update(text).digest('hex'));
    }
  }
}

export function finalizeScanContextSig(digests: ReadonlySet<string>): string | undefined {
  if (digests.size === 0) return undefined;
  return createHash('sha256').update([...digests].sort().join(',')).digest('hex');
}

export function sessionScanContextSig(session: ParsedSession): string | undefined {
  const digests = new Set<string>();
  collectScanContextDigests(session, digests);
  return finalizeScanContextSig(digests);
}

export function closedSessionSignature(
  days: readonly string[],
  dayIds: Record<string, string[]> | undefined,
  _today: string,
  daySigFn: (ids: string[]) => string,
  scanContextSig?: string,
): string | undefined {
  if (!dayIds || days.length === 0) return undefined;
  const sorted = [...days].sort();
  const parts: string[] = [];
  for (const d of sorted) {
    const ids = dayIds[d];
    if (!ids) return undefined;
    parts.push(d + ':' + daySigFn(ids));
  }
  if (scanContextSig) parts.push('ctx:' + scanContextSig);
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
  hasScanContext?: boolean;
  redactionVersion: string;
}): boolean {
  const { reproject, projectionKey, done, day, today, sig, sessionSig, hasChangedClosedDay, hasScanContext, redactionVersion } = opts;
  if (!done || (!done.hash && !done.noise) || done.held || !done.complete || day >= today || !sig) return false;
  if (done.source !== sig || done.redaction !== redactionVersion) return false;
  if (done.session_source !== undefined && sessionSig && done.session_source !== sessionSig) return false;
  if (done.session_source === undefined && (hasChangedClosedDay || hasScanContext)) return false;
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

const REDACTED_TOKEN_SPLIT_RE = /(<REDACTED:[A-Za-z0-9_.-]+>)/g;

/**
 * Re-redact already-stored archive markdown/metadata text against the current
 * session echo dictionary, transcript rules, and user patterns while preserving
 * existing `<REDACTED:...>` markers verbatim.
 */
export function redactStoredArchiveText(
  text: string,
  echoValues: EchoDictionary | undefined,
  patterns: readonly ImportRedactionPattern[],
): string {
  const segments = text.split(REDACTED_TOKEN_SPLIT_RE);
  let changed = false;
  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i]!;
    if (!seg) continue;
    const plan = planRedaction(sanitizeForJsonb(seg), {
      ...TRANSCRIPT_LANE_SCAN_OPTS,
      ...(echoValues?.size ? { echoValues } : {}),
    });
    let next = applyRedaction(plan);
    for (const { regex } of patterns) next = next.replace(regex, '<REDACTED:user-pattern>');
    if (next !== seg) {
      segments[i] = next;
      changed = true;
    }
  }
  return changed ? segments.join('') : text;
}

/**
 * Plain (unscrubbed) fallback render for an existing day that scrubbed to all-noise
 * when no human turns were lost and the stored page actually held unredacted bytes.
 */
export function renderPlainAllNoiseFallback(
  before: { hash?: string; projection_key?: string } | undefined,
  dayInput: ArchiveDayInput,
): { rendered: ArchiveDayRender; contentHash: string; omitTakeaway: boolean } | null {
  if (!before?.hash) return null;
  const omitTakeaway = parseProjectionScrubberMode(before.projection_key) === null;
  const plain = renderArchiveDay({ ...dayInput, scrubberMode: 'off', omitTakeaway });
  if (plain.allNoise || plain.parts.length === 0) return null;
  const plainHash = createHash('sha256').update(plain.parts.map(p => p.content).join('\u0000')).digest('hex');
  return { rendered: plain, contentHash: plainHash, omitTakeaway };
}

async function readStoredBodyRegions(engine: BrainEngine, sourceId: string, page: { id: number } & Parameters<typeof isSegmentedPage>[0]): Promise<{ truthText: string; historyText: string }> {
  if (isSegmentedPage(page)) {
    const truthChunks: string[] = [];
    const historyChunks: string[] = [];
    const truthDec = new TextDecoder();
    const historyDec = new TextDecoder();
    for await (const seg of readSegmentedBody(engine, page.id, sourceId)) {
      if (seg.region === 'truth') truthChunks.push(truthDec.decode(seg.bytes, { stream: true }));
      else historyChunks.push(historyDec.decode(seg.bytes, { stream: true }));
    }
    truthChunks.push(truthDec.decode());
    historyChunks.push(historyDec.decode());
    return { truthText: truthChunks.join(''), historyText: historyChunks.join('') };
  }
  const raw = await inlineRegions(engine, page.id);
  const historyText = Object.entries(raw).find(([k]) => k !== 'truth')?.[1] ?? '';
  return { truthText: raw.truth, historyText };
}

export interface DirectTurnReplacement { from: string; to: string }

/**
 * Exact anchored-turn replacements for retained turns that fresh redactSession directly
 * redacted (e.g. a short <8-char dangling-label secret handed off by a filtered notice
 * that never enters echoValues). Matching the exact rendered turn block scopes replacement
 * strictly to that turn while preserving compacted/missing turns untouched.
 */
export function buildDirectTurnReplacements(
  rawMessages: readonly TranscriptMessage[],
  slice: DaySlice,
  fallbackStartTs?: string,
): DirectTurnReplacement[] {
  const firstTs = slice.messages.find(m => m.timestamp)?.timestamp ?? fallbackStartTs ?? '';
  let lastTs = firstTs;
  const out: DirectTurnReplacement[] = [];
  for (let k = 0; k < slice.messages.length; k++) {
    const redactedMsg = slice.messages[k]!;
    const ts = redactedMsg.timestamp || lastTs;
    lastTs = ts;
    const rawMsg = rawMessages[slice.indexes[k]!];
    if (!rawMsg || (rawMsg.text === redactedMsg.text && rawMsg.speaker === redactedMsg.speaker)) continue;
    if (!ts) continue;
    const from = formatRenderedTurnBlock(rawMsg, ts);
    const to = formatRenderedTurnBlock(redactedMsg, ts);
    if (from !== to) out.push({ from, to });
  }
  return out;
}

function applyDirectTurnReplacements(text: string, replacements: readonly DirectTurnReplacement[] | undefined): string {
  if (!replacements?.length || !text) return text;
  let out = text;
  for (const r of replacements) out = out.replaceAll(r.from, r.to);
  return out;
}

/**
 * Inspect the existing archived page part(s) for `before` against current session
 * `echoValues`, direct turn redactions, and redaction rules. Returns null when zero
 * stored bytes change (preserving compacted/human history without rewriting); returns
 * re-redacted parts in place preserving canonical page fields (type/title/tags) and
 * both truth and timeline regions when stored pages hold unredacted secret bytes.
 */
export async function reRedactStoredDayParts(opts: {
  engine: BrainEngine;
  sourceId: string;
  before: { slug?: string; parts?: number };
  harness: TranscriptFormat;
  conversationKey: string;
  day: string;
  echoValues: EchoDictionary | undefined;
  patterns: readonly ImportRedactionPattern[];
  directReplacements?: readonly DirectTurnReplacement[];
}): Promise<{ parts: RenderedPart[]; contentHash: string; redactions: number } | null> {
  const { engine, sourceId, before, harness, conversationKey, day, echoValues, patterns, directReplacements } = opts;
  if (!before.slug) return null;
  const partCount = Math.max(1, before.parts ?? 1);
  const parts: RenderedPart[] = [];
  let changed = false;
  let totalRedactions = 0;
  for (let i = 0; i < partCount; i++) {
    const partNum = i + 1;
    const slug = partNum === 1 ? before.slug : before.slug + '-p' + partNum;
    const page = await engine.getPage(slug, { sourceId });
    if (!page) return null;
    const { truthText, historyText } = await readStoredBodyRegions(engine, sourceId, page);
    const nextTruth = redactStoredArchiveText(applyDirectTurnReplacements(truthText, directReplacements), echoValues, patterns);
    const nextHistory = historyText ? redactStoredArchiveText(applyDirectTurnReplacements(historyText, directReplacements), echoValues, patterns) : '';
    const tags = await engine.getTags(slug, { sourceId });
    const fm: Record<string, unknown> = {
      ...(page.type ? { type: page.type } : {}),
      ...(page.title ? { title: page.title } : {}),
      ...(tags.length ? { tags } : {}),
      ...(page.frontmatter ?? {}),
    };
    const rawTitle = typeof fm.title === 'string' ? fm.title : undefined;
    const nextTitle = rawTitle !== undefined ? redactStoredArchiveText(rawTitle, echoValues, patterns) : undefined;
    const taRaw = fm.transcript_archive && typeof fm.transcript_archive === 'object'
      ? { ...(fm.transcript_archive as Record<string, unknown>) }
      : undefined;
    const rawCron = typeof taRaw?.cron_job === 'string' ? taRaw.cron_job : undefined;
    const nextCron = rawCron !== undefined ? redactStoredArchiveText(rawCron, echoValues, patterns) : undefined;
    if (nextTruth !== truthText || nextHistory !== historyText || nextTitle !== rawTitle || nextCron !== rawCron) changed = true;
    if (nextTitle !== undefined) fm.title = nextTitle;
    const combinedBody = nextHistory ? nextTruth + '\n\n<!-- timeline -->\n\n' + nextHistory : nextTruth;
    const partCounts = redactionCounts([], nextCron ? combinedBody + '\n' + nextCron : combinedBody);
    totalRedactions += Object.values(partCounts).reduce((a, b) => a + b, 0);
    if (taRaw) {
      if (nextCron !== undefined) taRaw.cron_job = nextCron;
      taRaw.redactions = partCounts;
      fm.transcript_archive = taRaw;
    }
    const frontmatterId = typeof fm.id === 'string' ? fm.id : archiveDayId(harness, conversationKey, day, partNum);
    parts.push({ slug, part: partNum, frontmatterId, frontmatter: fm, body: combinedBody, content: renderPartContent(fm, combinedBody) });
  }
  if (!changed) return null;
  return { parts, contentHash: createHash('sha256').update(parts.map(p => p.content).join('\u0000')).digest('hex'), redactions: totalRedactions };
}

export interface ScanWorkInput {
  harness: TranscriptFormat;
  conversationKey: string;
  days: string[];
  dayIds?: Record<string, string[]>;
  scanContextSig?: string;
}

export function collectArchiveWorkItems<E extends ScanWorkInput, L extends { hash?: string; noise?: true; held?: unknown; complete?: boolean; source?: string; redaction?: string; session_source?: string; projection_key?: string }>(opts: {
  scanned: E[];
  mode: 'run' | 'backfill';
  reproject?: boolean;
  from: string;
  to: string;
  today: string;
  projectionKey: string;
  redactionVersion: string;
  ledger: Map<string, L>;
  covered: (harness: string, day: string) => boolean;
  daySignature: (ids: Iterable<string>) => string;
  onLegacySkipped: (harness: TranscriptFormat, hash: string, day: string) => void;
  onUnchanged: () => void;
}): { items: Array<{ entry: E; hash: string; days: string[]; sessionSig?: string }>; allDays: Set<string> } {
  const { scanned, mode, reproject, from, to, today, projectionKey, redactionVersion, ledger, covered, daySignature, onLegacySkipped, onUnchanged } = opts;
  const items: Array<{ entry: E; hash: string; days: string[]; sessionSig?: string }> = [];
  const allDays = new Set<string>();
  for (const entry of scanned) {
    const hash = transcriptFullId(entry.conversationKey);
    const sessionSig = closedSessionSignature(entry.days, entry.dayIds, today, daySignature, entry.scanContextSig);
    const hasChangedClosedDay = mode === 'backfill' && entry.days.some(d => {
      const s = entry.dayIds?.[d] ? daySignature(entry.dayIds[d]!) : undefined;
      const prev = ledger.get(entry.harness + '.' + hash + '.' + d);
      return !s || !prev || prev.source !== s;
    });
    const live: string[] = [];
    for (const day of entry.days.filter(d => d >= from && d <= to)) {
      if (covered(entry.harness, day)) {
        onLegacySkipped(entry.harness, hash, day);
        continue;
      }
      const done = ledger.get(entry.harness + '.' + hash + '.' + day);
      const sig = entry.dayIds?.[day] ? daySignature(entry.dayIds[day]!) : undefined;
      if (mode === 'backfill' && canPrefilterBackfillDay({
        reproject, projectionKey, done, day, today, sig, sessionSig, hasChangedClosedDay, hasScanContext: Boolean(entry.scanContextSig), redactionVersion,
      })) { onUnchanged(); continue; }
      live.push(day);
      allDays.add(day);
    }
    if (live.length) items.push({ entry, hash, days: live, sessionSig });
  }
  return { items, allDays };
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
