/**
 * types.ts — the transcript-adapter seam (cathedral-4).
 *
 * One contract for every dead-log format gbrain can import: coding-harness
 * session logs (Claude Code, Codex, OpenClaw, Hermes, Grok) and consumer chat
 * exports (ChatGPT, Claude.ai). Each adapter is a leaf module in this
 * directory; the registry in detect.ts is the only place formats are
 * enumerated. Every adapter carries a DATED SPEC_TARGET (the
 * bootstrap/host-specs.ts discipline) because these are host formats gbrain
 * does not control.
 *
 * Cardinality: one FILE may contain MANY sessions (Hermes state.db, ChatGPT
 * conversations.json), so `parse` is an AsyncGenerator of sessions whose
 * RETURN value is the per-file diagnostics — a zero-yield file must still be
 * able to explain itself (drift signal: bytesRead > 0 with zero sessions).
 *
 * Timestamps are REAL source timestamps, always. Every supported format
 * carries per-message times; an adapter must surface them, never invent them
 * — forged times would corrupt provenance and the rendered page's
 * conversation format round-trip.
 */

import { createHash } from 'crypto';
import type { SpeakerOwnerBasis } from '../identity/speaker-owner.ts';
import type { VoiceOriginatingEvent } from '../voice-ref/identity.ts';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { slugifySegment } from '../sync.ts';
import { carryWithheld } from '../libraries/session-mark.ts';
import { archiveMessageId } from './archive-message-id.ts';

export type TranscriptFormat =
  | 'claude-code'
  | 'codex'
  | 'openclaw'
  | 'hermes'
  | 'grok'
  | 'gemini-cli'
  | 'chatgpt'
  | 'claude-export'
  | 'perplexity';

/** The speaker label of a message another agent sent into a session. */
export const OTHER_AGENT_SPEAKER = 'Another agent';

export interface TranscriptMessage {
  role: 'user' | 'assistant';
  /** Display name when the source carries one (consumer exports); omitted → role label. */
  speaker?: string;
  /** Another agent wrote this user-role message (#12768); `speaker` says so, and it never counts as the owner's. */
  fromAgent?: true;
  /** ISO 8601 UTC, from the SOURCE. Adapters never invent timestamps. */
  timestamp: string;
  text: string;
  /** The message only lists the sources of the answer before it: their links. */
  sources?: readonly string[];
  /**
   * #12639: the message's place among its session's messages, from 0. Set only when the format records no time per
   * message (Grok), so `timestamp` is a session time that moves as the session grows and other messages share it.
   */
  position?: number;
  /** Exact platform-verified originating event identity when explicitly supplied by the source (never inferred). */
  originatingEvent?: VoiceOriginatingEvent;
  /** Canonical opaque voice reference (`voice:v1:<sha256>`) derived strictly from originatingEvent or explicitly supplied. */
  voiceRef?: string;
  /** Set when explicit voice metadata for this message conflicted; fail-closed so another copy cannot fill voiceRef. */
  voiceRefConflict?: boolean;
  /** Canonical opaque voice_refs implicated in this turn's conflict so day/reconcile poisoning stays fail-closed. */
  voiceRefConflictRefs?: string[];
}

function collectConflictRefs(a: TranscriptMessage, b: TranscriptMessage): string[] {
  const refs = new Set<string>();
  if (a.voiceRef) refs.add(a.voiceRef);
  for (const r of a.voiceRefConflictRefs ?? []) refs.add(r);
  if (b.voiceRef) refs.add(b.voiceRef);
  for (const r of b.voiceRefConflictRefs ?? []) refs.add(r);
  return [...refs].sort();
}

export function mergeMessageVoiceMetadata(cur: TranscriptMessage, incoming: TranscriptMessage): TranscriptMessage {
  return carryWithheld(incoming, carryWithheld(cur, mergedVoice(cur, incoming)));
}

function mergedVoice(cur: TranscriptMessage, incoming: TranscriptMessage): TranscriptMessage {
  if (cur.voiceRefConflict || incoming.voiceRefConflict) {
    const refs = collectConflictRefs(cur, incoming);
    const sameRefs = (cur.voiceRefConflictRefs ?? []).length === refs.length &&
      refs.every((r, idx) => cur.voiceRefConflictRefs?.[idx] === r);
    if (cur.voiceRefConflict && !cur.voiceRef && !cur.originatingEvent && sameRefs) return cur;
    const { voiceRef: _dropRef, originatingEvent: _dropOrigin, voiceRefConflictRefs: _dropConflictRefs, ...rest } = cur;
    return { ...rest, voiceRefConflict: true, ...(refs.length > 0 ? { voiceRefConflictRefs: refs } : {}) };
  }
  if (cur.voiceRef && incoming.voiceRef && cur.voiceRef !== incoming.voiceRef) {
    const refs = collectConflictRefs(cur, incoming);
    const { voiceRef: _dropRef, originatingEvent: _dropOrigin, voiceRefConflictRefs: _dropConflictRefs, ...rest } = cur;
    return { ...rest, voiceRefConflict: true, ...(refs.length > 0 ? { voiceRefConflictRefs: refs } : {}) };
  }
  if (!cur.voiceRef && incoming.voiceRef) {
    return {
      ...cur,
      voiceRef: incoming.voiceRef,
      ...(incoming.originatingEvent && !cur.originatingEvent ? { originatingEvent: incoming.originatingEvent } : {}),
    };
  }
  if (cur.voiceRef && cur.voiceRef === incoming.voiceRef && !cur.originatingEvent && incoming.originatingEvent) {
    return { ...cur, originatingEvent: incoming.originatingEvent };
  }
  return cur;
}

export interface TranscriptSessionMeta {
  harness: TranscriptFormat;
  /** Source-native session/conversation id (uniqueness suffix for the slug). */
  sessionId: string;
  /** Further ids of the same conversation, where the provider has several: an older export may name it by any of them. */
  otherIds?: readonly string[];
  /**
   * #12714: this file's own id, set when a harness went on with session `sessionId` in a new file (a resumed Claude
   * Code transcript that starts with records of the session it continues, a resumed Codex thread's next rollout). A
   * per-session page is keyed by it, so the files of one session never overwrite each other's page; the conversation
   * archive merges them by `sessionId`.
   */
  segmentId?: string;
  /** The path the session is imported under, when it is held by two files and every one of them yields it (#12640). */
  sourcePath?: string;
  title?: string;
  cwd?: string;
  model?: string;
  /** ISO 8601 UTC session start; slug date derives from this (fallback: first message). */
  startedAt?: string;
  /** When the session's log was last written, for a format that records no time per message (TranscriptMessage.position). */
  lastActiveAt?: string;
  /** When the tool itself says the session was created. Unset when `startedAt` was taken from another time. */
  createdAt?: string;
  /**
   * Raw session metadata for engine.putRawData — a plain OBJECT, never a
   * pre-stringified JSON string (the postgres.js double-encode trap).
   */
  raw?: Record<string, unknown>;
  /**
   * GST-3216: set only when the source itself shows the user-role turns are the brain owner's own (an interactive
   * top-level session, the owner's own account export), with the signal it rests on. Unset means speaker-unknown.
   */
  ownerBasis?: SpeakerOwnerBasis;
  /** The `ownerBasis` a page saved before #12768 and #12725 has, where it has none now. */
  savedOwnerBasis?: SpeakerOwnerBasis;
  /** The owner's private notes were shown in the session (private-notes-mark.ts), so its pages are private. */
  privateNotes?: true;
}

export interface ParsedSession {
  /**
   * The file doesn't show clearly what a gbrain read returned. The import leaves such a conversation unsaved on a brain
   * with a library, and on every brain (`always`) when the conversation itself shows one. `safeId` names it without its
   * title, which can repeat library text.
   */
  unchecked?: { always: boolean; safeId: string };
  meta: TranscriptSessionMeta;
  /** Oldest → newest. Empty-message sessions are skipped by the caller. */
  messages: TranscriptMessage[];
  /** Archive message IDs of recognized synthetic notices, and of second copies of a kept message, still present in the source store that the adapter filtered out. */
  filteredMessageIds?: string[];
}

/**
 * Per-file diagnostics: the AsyncGenerator RETURN value. `sessions` counts
 * yields; `zeroSessionsReason` makes an empty file explain itself (the
 * parser-drift signal is `bytesRead > 0 && sessions === 0 && !expectedEmpty`).
 */
export interface FileDiagnostics {
  bytesRead: number;
  skippedLines: number;
  truncated: boolean;
  sessions: number;
  zeroSessionsReason?: string;
  /** First per-session parse failure when a multi-session store yielded valid sessions around a bad row. */
  partialError?: string;
  /**
   * File was understood and simply has no importable text turns (a grok
   * session that is only system + tool/reasoning traffic). Not host-format
   * drift — ingest must not freeze the watermark.
   */
  expectedEmpty?: boolean;
  /**
   * E-N4: the file yielded assistant turns but not one user turn. The usual
   * cause is a host format change the parser no longer recognizes (#5163), so
   * ingest reports it as drift and holds the watermark.
   */
  userTurnsMissing?: boolean;
  /**
   * #6741: a Codex sub-agent rollout with assistant turns and no user turn. Its
   * task arrives as injected context by design, so it is understood, not drift,
   * and does not hold the watermark.
   */
  subagentRollout?: boolean;
  /**
   * #12830: a Codex guardian_review approval rollout skipped by default (not
   * drift; does not hold the watermark). Opt in via --include-guardian or
   * transcripts.codex.include_guardian.
   */
  guardianReviewSkipped?: boolean;
}

export interface ParseSessionsOpts {
  /**
   * Per-format byte budget; claude-code and codex have none unless it is given.
   * Most adapters REJECT a monolithic file over budget rather than truncating it; codex instead degrades to a bounded head+tail
   * read, so an over-budget rollout still imports.
   */
  maxBytes?: number;
  /** Optional session-id filter so multi-session stores (Hermes SQLite) query one session directly. */
  sessionId?: string;
  /** Optional run-scoped Hermes snapshot pool so one archive run snapshots state.db once. */
  snapshotPool?: import('./hermes-snapshot.ts').HermesSnapshotPool;
  /** Test seam for tmpdir free-space checks before snapshotting a SQLite store. */
  statfs?: import('./hermes-snapshot.ts').StatfsFn;
  /** Optional snapshot temp root override (defaults to os.tmpdir()). */
  tmpRoot?: string;
  /** #12830: opt in to importing Codex guardian_review approval rollouts (skipped by default). */
  includeGuardian?: boolean;
  /** #12640: read a Gemini `.json` whose resumed `.jsonl` cannot be read, as a partial copy that never replaces an archived day. */
  stalePairCopy?: boolean;
}

export interface TranscriptAdapter {
  format: TranscriptFormat;
  specTarget: HostSpecTarget;
  /** Cheap sniff over the file's head bytes; detect.ts owns ordering. */
  detect(path: string, sample: Buffer): boolean;
  parse(path: string, opts?: ParseSessionsOpts): AsyncGenerator<ParsedSession, FileDiagnostics>;
}

let filtered: WeakMap<ParsedSession, readonly TranscriptMessage[]> | undefined;
/** The messages behind `filteredMessageIds`, which a page saved earlier may still show (saved-turns.ts drops them there). */
export const filteredMessages = (session: ParsedSession): readonly TranscriptMessage[] => filtered?.get(session) ?? [];
export function setFilteredMessages(session: ParsedSession, messages: readonly TranscriptMessage[]): void {
  // Each once: a log can record a message several times, and every one named here takes one turn off the page.
  if (messages.length) (filtered ??= new WeakMap()).set(session, [...new Map(messages.map((m) => [archiveMessageId(m), m])).values()]);
}

/** Whether the chat file dates its messages; Grok's has one time for the chat. */
export const fileHasTimes = (session: ParsedSession) => (session.meta.raw as { timestamp_source?: unknown } | undefined)?.timestamp_source === undefined;

/** Said when a log dropped turns and does not show whether the user did (`raw.unclear_removals`, Gemini CLI). */
export const unclearRemovalsNote = (chats: number) =>
  `${chats} chat(s) dropped turns without showing whether you took them back; gbrain kept those turns`;

// ── Byte caps (format-specific; see adapter headers) ────────────────────────

/** Hard cap for a session-log file that is read whole into memory. */
export const TRANSCRIPT_JSONL_HARD_CAP = 50 * 1024 * 1024;
/**
 * Monolithic consumer-export JSON cannot be partially parsed — over this the
 * adapter rejects with a split-the-export error instead of truncating.
 */
export const TRANSCRIPT_EXPORT_JSON_HARD_CAP = 200 * 1024 * 1024;

// ── Slug construction (ONE helper — no per-adapter templates) ───────────────

/** Per-provider page directories, matching skills/conversation-archive layout. */
const SLUG_DIRS: Record<TranscriptFormat, string> = {
  'claude-code': 'conversations/sessions',
  codex: 'conversations/sessions',
  openclaw: 'conversations/sessions',
  hermes: 'conversations/sessions',
  grok: 'conversations/sessions',
  'gemini-cli': 'conversations/sessions',
  chatgpt: 'conversations/chatgpt',
  'claude-export': 'conversations/claude',
  perplexity: 'conversations/perplexity',
};

const HARNESS_FORMATS: ReadonlySet<TranscriptFormat> = new Set([
  'claude-code',
  'codex',
  'openclaw',
  'hermes',
  'grok',
  'gemini-cli',
]);

export const TRANSCRIPT_PROVIDER_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$/;
export const TRANSCRIPT_PROVIDER_ERROR = '--provider needs 1–40 lowercase letters or digits, with single hyphens allowed between them';

/**
 * Stable HASHED id suffixes. Always a sha256 prefix, never a cleaned prefix
 * of the source id: prefix identity let same-prefix session ids silently
 * overwrite a same-day page (slug collision) or dedup-skip a different-day
 * one (frontmatter-id collision) — reproduced adversarially against PGLite.
 * 12 hex chars (48 bits) for the slug keeps collisions negligible at
 * backfill-everything scale; 16 hex chars (64 bits) for the dedup identity.
 */
export function transcriptSlugId(sourceId: string, provider?: string): string {
  return transcriptFullId(sourceId, provider).slice(0, 12);
}

export function transcriptFullId(sourceId: string, provider?: string): string {
  return createHash('sha256').update(provider === undefined ? sourceId : `provider:${provider}\0${sourceId}`).digest('hex').slice(0, 16);
}

/** Max slugified-title length inside an export slug (keeps slugs readable). */
const TITLE_SLUG_MAX = 48;

/**
 * Normalize an adapter's source timestamp to UTC (gbrain-evals N12-2). A
 * string carrying an explicit offset ('2026-08-10T22:30:00-07:00') becomes
 * its UTC ISO instant, so the date and the hour downstream come from the
 * same instant. Everything else passes through unchanged: UTC strings stay
 * byte-identical (no churn for existing imports), and unparseable or
 * zone-less strings keep their current behavior. Non-strings become ''.
 */
export function utcTimestamp(v: unknown): string {
  if (typeof v !== 'string') return '';
  if (!/[+-]\d{2}:?\d{2}$/.test(v.trim())) return v;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? v : new Date(ms).toISOString();
}

/**
 * The one slug builder for every imported conversation page.
 *
 * Harness sessions:  conversations/sessions/YYYY-MM-DD-<harness>-<hash12>
 * ChatGPT threads:   conversations/chatgpt/YYYY-MM-DD-<titleslug>-<hash12>
 * Claude.ai threads: conversations/claude/YYYY-MM-DD-<titleslug>-<hash12>
 *
 * `dateIso` is the session start (UTC); callers fall back to the first
 * message timestamp when the source lacks a start time. Part pages append
 * their own `-pN` suffix at render time — never here.
 */
export function buildTranscriptSlug(
  format: TranscriptFormat,
  dateIso: string,
  meta: { sessionId: string; title?: string },
  provider?: string,
): string {
  const day = dateIso.slice(0, 10);
  const id = transcriptSlugId(meta.sessionId, provider);
  if (provider === undefined && HARNESS_FORMATS.has(format)) return `${SLUG_DIRS[format]}/${day}-${format}-${id}`;
  const title = slugifySegment(meta.title ?? '').slice(0, TITLE_SLUG_MAX).replace(/-$/, '');
  const label = title || 'untitled';
  return `${provider === undefined ? SLUG_DIRS[format] : `conversations/${provider}`}/${day}-${label}-${id}`;
}
