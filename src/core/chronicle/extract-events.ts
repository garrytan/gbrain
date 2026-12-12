// v0.42.x — Life Chronicle (#2390) event extractor (Phase A.3).
//
// Pipeline (mirrors facts/extract + facts/backstop, but emits EVENT pages +
// timeline projections instead of facts):
//   deterministic when/who  →  judge (LLM, injectable)  →  PARSE BARRIER
//   →  write event pages (content-addressed, idempotent)  →  project to timeline
//
// The judge is injectable so the deterministic write path is testable without a
// real gateway. The default judge calls the chat gateway and classifies every
// failure (no provider, provider error, refusal, truncation, unparseable
// output) so none is ever recorded as a genuine no_events answer.
import type { BrainEngine } from '../engine.ts';
import { matchingCloseBracket } from '../llm-json.ts';
import { maintenancePreflight } from '../persistence/prepared-maintenance.ts';
import { parseConversation } from '../conversation-parser/parse.ts';
import { isAssistantSpeakerLabel } from '../facts/conversation-owner-guard.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { chroniclePageDate } from './eligibility.ts';
import { chronicleSettings } from './config.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from './contract.ts';
import { digest, sha256 } from '../persistence/digest.ts';
import { buildChronicleEvent, pinDepth, publishChronicleGeneration, type BuiltChronicleEvent, type ChronicleEventAttribution } from './publish.ts';
import { diagnoseMalformedProposals, type MalformedProposalDiagnostics } from './proposal-diagnostics.ts';

export interface ChronicleEventProposal {
  when: string;            // ISO datetime or YYYY-MM-DD
  who: string[];           // entity slugs / names
  what: string;            // one-clause summary
  where?: string | null;
  kind: string;            // meeting|call|commitment|decision|… (open vocab)
}
export interface ChronicleJudgeInput {
  slug: string;
  type: string;
  title: string;
  body: string;
  effectiveDate: string | null;   // depth page effective_date (deterministic when)
  attendees: string[];            // deterministic who from frontmatter
}
export interface ChronicleJudgeResult {
  events: ChronicleEventProposal[];
  /**
   * #2606 — distinct judge-failure signal so an unusable response is never
   * recorded as a legitimate `no_events`:
   *   - 'truncated': the model hit the output-token cap (stopReason 'length');
   *     the JSON array was cut mid-stream and must not be parsed as complete.
   *   - 'parse_failed': the model returned text but no valid JSON array.
   *   - 'chat_error': the provider call failed (#5876 E2: never `no_events`).
   *   - 'refused': refusal or content filter.
   * Only a parsed empty array is a genuine no-events answer.
   */
  failure?: 'truncated' | 'parse_failed' | 'llm_unavailable' | 'chat_error' | 'refused';
}
export type ChronicleJudge = (input: ChronicleJudgeInput) => Promise<ChronicleJudgeResult>;

/**
 * Proposals refused before publication, never written:
 *   - 'future_dated': dated after the depth page's own day (a plan, follow-up or scheduled item).
 *   - 'date_imprecise': the judge could not give the day ("back in 2024" → "2024").
 *   - 'over_cap' (#5329): past the page's `chronicle.max_events_per_page` after the date screen, in the judge's order.
 */
export type ChronicleDropReason = 'future_dated' | 'date_imprecise' | 'over_cap';
export type ChronicleDropCounts = Partial<Record<ChronicleDropReason, number>>;

export interface ChronicleExtractResult {
  slug: string;
  status: 'extracted' | 'no_events' | 'skipped';
  events_written: number;
  /** On `no_events`: the drop reason when the judge proposed events and every one was dropped. */
  reason?: string;
  /** Owned events of an earlier generation this run retired. */
  events_retired?: number;
  /** Proposals refused before publication, by reason. */
  events_dropped?: ChronicleDropCounts;
  /** #7234: on `malformed_proposal`, which check refused the batch (fixed codes and counts, never values). */
  malformed?: MalformedProposalDiagnostics;
}

const KIND_VOCAB = new Set([
  'meeting', 'call', 'meal', 'solo', 'travel', 'work',
  'commitment', 'decision', 'intro', 'conflict', 'milestone', 'event',
]);

function normalizeKind(k: string): string {
  const n = (k || '').trim().toLowerCase();
  return KIND_VOCAB.has(n) ? n : 'event';
}

/** Resolve a when value to a stable YYYY-MM-DD at the pinned timezone. */
export function isoDay(when: string, tz: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return when.slice(0, 10);
  if (tz === 'UTC') return d.toISOString().slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

/** PARSE BARRIER: a proposal must fully validate before ANY DB write. */
export function isValidProposal(e: unknown): e is ChronicleEventProposal {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.when === 'string' && o.when.length >= 4 &&
    // Must be a REAL parseable date — otherwise isoDay()/::date would write a
    // garbage event page and then throw on the projection cast (partial write).
    !Number.isNaN(new Date(o.when).getTime()) &&
    typeof o.what === 'string' && o.what.trim().length > 0 &&
    Array.isArray(o.who) && o.who.every((w) => typeof w === 'string') &&
    typeof o.kind === 'string'
  );
}

function collectAttendees(fm: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const key of ['attendees', 'people', 'who']) {
    const v = fm[key];
    if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x.trim()) out.add(x.trim());
  }
  return [...out];
}

export interface ChronicleJudgeContext {
  input: ChronicleJudgeInput;
  effectiveDate: string | null;
  attendees: string[];
  /** The instants that date the page itself: its own date (eligibility's), a meeting's end, a conversation's last message. */
  pageDates: Date[];
  /** #7937: true when every parsed conversation turn was assistant-authored (skip judge; 0 events). */
  assistantOnly?: boolean;
  /** #7937: number of assistant-authored turns deterministically stripped before judging. */
  excludedAssistantTurns?: number;
  /** #7937: deterministic speaker attribution derived from the kept non-assistant conversation turns. */
  conversationAttribution?: ChronicleEventAttribution;
}

/** A date-only value (YYYY-MM-DD, stored as midnight UTC) is its own day; an instant is its day in `tz`. */
function pageDay(d: Date, tz: string): string {
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : isoDay(iso, tz);
}

/**
 * The last day (YYYY-MM-DD in `tz`) an event extracted from this page may carry: the page's own
 * day (its latest dating instant, so the whole day counts) and never after today. An undated page
 * is bounded by today alone.
 */
export function chronicleEventCutoff(ctx: Pick<ChronicleJudgeContext, 'pageDates'>, tz: string, now: Date): string {
  const today = isoDay(now.toISOString(), tz);
  if (ctx.pageDates.length === 0) return today;
  const own = ctx.pageDates.map((d) => pageDay(d, tz)).reduce((a, b) => (b > a ? b : a));
  return own < today ? own : today;
}

const DAY_PRECISION = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;

/**
 * CL-1/CL-2: refuse proposals the page cannot support before anything is written. A `when` without
 * a day (YYYY, YYYY-MM) is `date_imprecise`: the timeline stores days, so pinning it to the first of
 * the month or year would invent one. A day after the page's own day is `future_dated`.
 * #5329: of the dated survivors, at most `maxEvents` are kept, the first in the judge's order (a
 * deterministic cut: the judge lists a page's events as it reads them); the rest are `over_cap`.
 * The cap runs after the screen, so a proposal dropped for its date never takes a slot. Counting
 * costs no provider call.
 */
export function screenChronicleProposals(proposals: ChronicleEventProposal[], ctx: Pick<ChronicleJudgeContext, 'pageDates'>,
  tz: string, now: Date, cap: { maxEvents: number }): { kept: ChronicleEventProposal[]; dropped: ChronicleDropCounts } {
  const cutoff = chronicleEventCutoff(ctx, tz, now);
  const kept: ChronicleEventProposal[] = [];
  const dropped: ChronicleDropCounts = {};
  for (const ev of proposals) {
    const reason: ChronicleDropReason | null = !DAY_PRECISION.test(ev.when.trim()) ? 'date_imprecise'
      : isoDay(ev.when.trim(), tz) > cutoff ? 'future_dated'
      : kept.length >= cap.maxEvents ? 'over_cap' : null;
    if (reason) dropped[reason] = (dropped[reason] ?? 0) + 1;
    else kept.push(ev);
  }
  return { kept, dropped };
}

/** The drop reason a page records when the judge proposed events and every one was dropped. */
export function allDroppedReason(dropped: ChronicleDropCounts): ChronicleDropReason {
  return (dropped.date_imprecise ?? 0) > (dropped.future_dated ?? 0) ? 'date_imprecise' : 'future_dated';
}

/**
 * #7013: a judged generation replaces the previous one (its unreproduced owned events retire) only when it is complete:
 * at least one event, no proposal dropped (date screen or cap) and the judge read the whole body. An empty or partial
 * generation publishes what it has and retires nothing.
 */
export function replacesPreviousGeneration(built: { events: readonly unknown[]; dropped: ChronicleDropCounts }, bodyTruncated: boolean): boolean {
  return built.events.length > 0 && Object.keys(built.dropped).length === 0 && !bodyTruncated;
}

/**
 * #8972: what the judge reads of one snapshot. `inputHash` covers every field the judge sees (page fields and the body's
 * first JUDGE_BODY_CHARS), the extractor version, what the events are stamped with (`stamp`: the depth page's
 * effective visibility and source incarnation) and the settings that screen the judge's proposals (`stamp.tz`,
 * `stamp.maxEvents`), so an unchanged hash means a re-judge would publish the same events. A generation that dropped
 * proposals as future-dated also depends on the screen's cutoff day: its row records `cutoffInputHash` instead.
 * `window` is that body window; `windowHash` its sha256.
 */
export function chronicleJudgedInput(input: ChronicleJudgeInput, stamp: { visibility: string; incarnation: string; tz: string; maxEvents: number }): { inputHash: string; window: string; windowHash: string } {
  const window = input.body.slice(0, JUDGE_BODY_CHARS);
  return { inputHash: digest(['chronicle-judge-input-v1', CHRONICLE_EXTRACTOR_VERSION, { ...input, body: window }, stamp]), window, windowHash: sha256(window) };
}

/** #8972: the judged-input hash of a generation whose future-dated proposals were dropped against `cutoff` (an ISO day). */
export function cutoffInputHash(inputHash: string, cutoff: string): string {
  return digest(['chronicle-judge-input-cutoff-v1', inputHash, cutoff]);
}

/** The latest message timestamp of a chat-shaped body (multi-day conversations end on their last message). */
export function lastMessageAt(body: string, fallbackDate: string | undefined): Date | null {
  const { messages } = parseConversation(body, { fallbackDate, noPolish: true, noFallback: true });
  let last: Date | null = null;
  for (const m of messages) {
    const d = new Date(m.timestamp);
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() > 1970 && (!last || d > last)) last = d;
  }
  return last;
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The judge input for one immutable depth snapshot (E5: the judge never re-reads the page). `lastMessage` is the
 * body's last message time when the caller read the body itself (a segmented page, block by block); `compiled_truth`
 * is then its lead.
 */
const GENERIC_ASSISTANT_ROLES = new Set(['assistant', 'ai', 'system', 'model', 'bot']);
const EXPLICIT_AI_TRANSCRIPT_ROLES = new Set(['assistant', 'ai', 'system', 'model', 'user', 'human']);
const GENERIC_USER_ROLES = new Set(['user', 'human', 'me', 'owner', 'self', 'you', 'q']);
const NON_TURN_HEADINGS = new Set([
  'summary', 'notes', 'context', 'decisions', 'action items', 'overview', 'metadata',
  'takeaways', 'facts', 'takes', 'timeline', 'transcript', 'messages', 'conversation',
  'background', 'key points', 'open loops', 'follow-ups', 'follow ups', 'references',
]);
const AI_TRANSCRIPT_META_RE = /claude|codex|chatgpt|openai|anthropic|openclaw|transcript-archive|agent-session|ai-chat|cursor|hermes|gemini/i;
const UNAMBIGUOUS_AI_LABELS = new Set(['chatgpt', 'openai', 'gpt', 'gpt-4', 'gpt-4o', 'gpt-5', 'copilot', 'codex']);

function normalizeSpeakerHeading(raw: string): string {
  return raw
    .replace(/\s*(?:\([^)]*\)|\[[^\]]*\]|[-—–]\s*\d{4}-\d{2}-\d{2}.*)$/g, '')
    .replace(/:+$/, '')
    .trim();
}

type TurnFormat = 'heading' | 'bold' | 'bracket' | 'plain';

function matchHeadingTurn(line: string, requiredLevel?: number): { level: number; kind: 'turn'; speaker: string } | { level: number; kind: 'section' } | null {
  const m = /^(#{2,6})\s+(.+?)\s*$/.exec(line);
  if (!m) return null;
  const level = m[1]!.length;
  if (requiredLevel !== undefined && level !== requiredLevel) return null;
  const label = normalizeSpeakerHeading(m[2]!);
  if (!label || NON_TURN_HEADINGS.has(label.toLowerCase())) return { level, kind: 'section' };
  return { level, kind: 'turn', speaker: label };
}

function matchBoldTurn(line: string): string | null {
  if (!/^\*\*[^*\n]+?:\*\*|^\*\*[^*\n]+?\*\*(?:\s*\([^)\n]{1,40}\))?\s*:/.test(line)) return null;
  const bold = /^\*\*([^*\n]{1,60}?)\*\*/.exec(line);
  const label = bold?.[1]?.replace(/:+$/, '').trim();
  return label || null;
}

function matchBracketTurn(line: string): string | null {
  const m = /^\[[^\]\n]{4,40}\]\s+([^:\n]{1,60}):(?:\s|$)/.exec(line);
  return m?.[1]?.trim() || null;
}

function matchPlainTurn(line: string, allowAnyName: boolean): string | null {
  const m = /^([A-Za-z][A-Za-z0-9 _.-]{0,40}):(?:\s|$)/.exec(line);
  if (!m) return null;
  const label = m[1]!.trim();
  const lower = label.toLowerCase();
  if (allowAnyName) return label;
  if (GENERIC_ASSISTANT_ROLES.has(lower) || GENERIC_USER_ROLES.has(lower) || isAssistantSpeakerLabel(label)) {
    return label;
  }
  return null;
}

function isAiTranscriptMetadata(fm: Record<string, unknown>): boolean {
  for (const key of ['captured_via', 'source_kind', 'platform', 'harness', 'source', 'ingested_via']) {
    const val = fm[key];
    if (typeof val === 'string' && AI_TRANSCRIPT_META_RE.test(val)) return true;
  }
  return false;
}

/** Detect the dominant transcript delimiter family so Markdown subheadings inside assistant replies never break the turn span. */
function detectTurnFormat(lines: readonly string[]): { format: TurnFormat; headingLevel?: number } | null {
  let boldCount = 0;
  let bracketCount = 0;
  let plainRoleCount = 0;
  const headingLevels = new Map<number, number>();
  let fence: { char: '`' | '~'; len: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fm = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fm) {
      const ch = fm[1]![0] as '`' | '~';
      const len = fm[1]!.length;
      if (!fence) fence = { char: ch, len };
      else if (fence.char === ch && len >= fence.len && trimmed.slice(len).trim() === '') fence = null;
      continue;
    }
    if (fence) continue;
    if (matchBracketTurn(line)) { bracketCount++; continue; }
    if (matchBoldTurn(line)) { boldCount++; continue; }
    const h = matchHeadingTurn(line);
    if (h && h.kind === 'turn') {
      const lower = h.speaker.toLowerCase();
      if (GENERIC_ASSISTANT_ROLES.has(lower) || GENERIC_USER_ROLES.has(lower) || isAssistantSpeakerLabel(h.speaker)) {
        headingLevels.set(h.level, (headingLevels.get(h.level) ?? 0) + 1);
      }
      continue;
    }
    if (matchPlainTurn(line, false)) plainRoleCount++;
  }

  if (bracketCount > 0 && bracketCount >= boldCount) return { format: 'bracket' };
  if (boldCount > 0) return { format: 'bold' };
  if (headingLevels.size > 0) {
    const bestLevel = [...headingLevels.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
    return { format: 'heading', headingLevel: bestLevel };
  }
  if (plainRoleCount > 0) return { format: 'plain' };
  return null;
}

/**
 * #7937: deterministically exclude assistant-authored turns on conversation pages before the judge reads
 * the page, stripping only the raw assistant turn spans in the page's detected delimiter family so:
 *   - non-conversation pages (e.g. `meetings/`) are never filtered;
 *   - Markdown subheadings inside an assistant reply stay inside that assistant turn span;
 *   - plain-format human speakers (`You:`, `Q:`, `Alice:`) following `Assistant:` always start a new turn;
 *   - non-turn preamble sections (`## Summary`, notes) stay intact and filtered text never grows past raw body length;
 *   - named assistant labels (e.g. `Claude`) are excluded only with explicit AI-transcript evidence (roles,
 *     AI-harness metadata, or the `You`/`ChatGPT` export pair), never solely because a human thread uses `Me:`.
 */
function filterAssistantConversationTurns(
  page: { slug: string; type: string; frontmatter?: Record<string, unknown> | null },
  body: string,
  fallbackDate: string | undefined,
): {
  judgeBody: string;
  assistantOnly: boolean;
  excludedAssistantTurns: number;
  conversationAttribution?: ChronicleEventAttribution;
  lastKeptMessageAt: Date | null;
} {
  const isConversationShaped = page.type === 'conversation' || page.slug.startsWith('conversations/');
  if (!isConversationShaped) {
    return { judgeBody: body, assistantOnly: false, excludedAssistantTurns: 0, lastKeptMessageAt: null };
  }

  const lines = body.split('\n');
  const detected = detectTurnFormat(lines);
  if (!detected) {
    return { judgeBody: body, assistantOnly: false, excludedAssistantTurns: 0, lastKeptMessageAt: null };
  }

  type Span = { kind: 'preamble' | 'section' | 'turn'; speaker?: string; start: number; end: number };
  const spans: Span[] = [];
  let current: Span = { kind: 'preamble', start: 0, end: 0 };
  let fence: { char: '`' | '~'; len: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0] as '`' | '~';
      const len = fenceMatch[1]!.length;
      if (!fence) fence = { char: ch, len };
      else if (fence.char === ch && len >= fence.len && trimmed.slice(len).trim() === '') fence = null;
      current.end = i + 1;
      continue;
    }
    if (!fence) {
      let header: { kind: 'turn'; speaker: string } | { kind: 'section' } | null = null;
      if (detected.format === 'heading') {
        const h = matchHeadingTurn(line, detected.headingLevel);
        if (h) header = h.kind === 'turn' ? { kind: 'turn', speaker: h.speaker } : { kind: 'section' };
      } else if (detected.format === 'bold') {
        const sp = matchBoldTurn(line);
        if (sp) header = { kind: 'turn', speaker: sp };
        else if (current.kind === 'preamble') {
          const h = matchHeadingTurn(line, 2);
          if (h?.kind === 'section') header = { kind: 'section' };
        }
      } else if (detected.format === 'bracket') {
        const sp = matchBracketTurn(line);
        if (sp) header = { kind: 'turn', speaker: sp };
      } else if (detected.format === 'plain') {
        const sp = matchPlainTurn(line, true);
        if (sp) header = { kind: 'turn', speaker: sp };
      }
      if (header) {
        if (current.end > current.start) spans.push(current);
        current = header.kind === 'turn'
          ? { kind: 'turn', speaker: header.speaker, start: i, end: i + 1 }
          : { kind: 'section', start: i, end: i + 1 };
        continue;
      }
    }
    current.end = i + 1;
  }
  if (current.end > current.start) spans.push(current);

  const turns = spans.filter((s): s is Span & { kind: 'turn'; speaker: string } => s.kind === 'turn' && Boolean(s.speaker));
  if (turns.length === 0) {
    return { judgeBody: body, assistantOnly: false, excludedAssistantTurns: 0, lastKeptMessageAt: null };
  }

  const lowerSpeakers = new Set(turns.map((t) => t.speaker.trim().toLowerCase()));
  const hasExplicitAiRole = [...lowerSpeakers].some((s) => EXPLICIT_AI_TRANSCRIPT_ROLES.has(s));
  const hasChatGptPair = lowerSpeakers.has('you') && [...lowerSpeakers].some((s) => UNAMBIGUOUS_AI_LABELS.has(s));
  const allowNamedAssistants = hasExplicitAiRole || hasChatGptPair || isAiTranscriptMetadata(page.frontmatter ?? {});
  const isExcluded = (speaker: string): boolean => {
    const lower = speaker.trim().toLowerCase();
    return GENERIC_ASSISTANT_ROLES.has(lower) || UNAMBIGUOUS_AI_LABELS.has(lower) || (allowNamedAssistants && isAssistantSpeakerLabel(speaker));
  };

  let excludedAssistantTurns = 0;
  const keptTurnSpeakers: string[] = [];
  const keptChunks: string[] = [];
  let nonTurnContent = false;

  for (const span of spans) {
    if (span.kind === 'turn' && span.speaker) {
      if (isExcluded(span.speaker)) {
        excludedAssistantTurns++;
        continue;
      }
      keptTurnSpeakers.push(span.speaker.trim());
      keptChunks.push(lines.slice(span.start, span.end).join('\n'));
    } else {
      const text = lines.slice(span.start, span.end).join('\n');
      if (text.replace(/^#+\s+.*$/gm, '').replace(/^[-*_]{3,}$/gm, '').trim().length > 0) {
        nonTurnContent = true;
      }
      keptChunks.push(text);
    }
  }

  let conversationAttribution: ChronicleEventAttribution | undefined;
  if (keptTurnSpeakers.length > 0) {
    const speakers = [...new Set(keptTurnSpeakers.filter(Boolean))];
    if (speakers.length === 1) {
      const only = speakers[0]!;
      conversationAttribution = {
        attributedTo: GENERIC_USER_ROLES.has(only.toLowerCase()) ? 'user' : 'participant',
        speaker: only,
      };
    } else if (speakers.length > 1) {
      conversationAttribution = { attributedTo: 'conversation', speakers: speakers.slice(0, 10) };
    }
  }

  if (excludedAssistantTurns === 0) {
    return {
      judgeBody: body,
      assistantOnly: false,
      excludedAssistantTurns: 0,
      conversationAttribution,
      lastKeptMessageAt: lastMessageAt(body, fallbackDate),
    };
  }
  if (keptTurnSpeakers.length === 0 && !nonTurnContent) {
    return { judgeBody: '', assistantOnly: true, excludedAssistantTurns, lastKeptMessageAt: null };
  }
  const judgeBody = keptChunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    judgeBody,
    assistantOnly: false,
    excludedAssistantTurns,
    conversationAttribution,
    lastKeptMessageAt: lastMessageAt(judgeBody, fallbackDate),
  };
}

export function chronicleJudgeContext(page: { slug: string; type: string; title: string; compiled_truth?: string | null;
  effective_date?: unknown; effective_date_source?: string | null; frontmatter?: Record<string, unknown> | null },
  lastMessage?: Date | null): ChronicleJudgeContext {
  const fm = (page.frontmatter ?? {}) as Record<string, unknown>;
  const edRaw = page.effective_date as unknown;
  const effectiveDate: string | null =
    edRaw instanceof Date ? edRaw.toISOString()
    : typeof edRaw === 'string' && edRaw ? edRaw
    : typeof fm.date === 'string' ? fm.date
    : null;
  const attendees = collectAttendees(fm);
  const rawBody = page.compiled_truth ?? '';
  const own = chroniclePageDate({ effectiveDate: page.effective_date as Date | string | null | undefined,
    effectiveDateSource: page.effective_date_source ?? null, frontmatter: fm });
  const fallbackDate = own?.toISOString().slice(0, 10);
  const filtered = filterAssistantConversationTurns(page, rawBody, fallbackDate);
  const last = lastMessage !== undefined
    ? lastMessage
    : (filtered.excludedAssistantTurns > 0 ? filtered.lastKeptMessageAt : lastMessageAt(rawBody, fallbackDate));
  const pageDates = [own, asDate(fm.end), last].filter((d): d is Date => d !== null);
  return {
    effectiveDate, attendees, pageDates,
    assistantOnly: filtered.assistantOnly,
    excludedAssistantTurns: filtered.excludedAssistantTurns,
    ...(filtered.conversationAttribution ? { conversationAttribution: filtered.conversationAttribution } : {}),
    input: { slug: page.slug, type: page.type, title: page.title, body: filtered.judgeBody, effectiveDate, attendees },
  };
}

/** Proposals → event pages for one depth snapshot; proposals the page cannot support, then those past the cap, are dropped first. */
export function buildChronicleEvents(proposals: ChronicleEventProposal[], ctx: ChronicleJudgeContext,
  depth: { slug: string; visibility: 'private' | 'world'; contentHash: string }, opts: { tz: string; now: Date; maxEvents: number },
): { events: BuiltChronicleEvent[]; dropped: ChronicleDropCounts } {
  const { kept, dropped } = screenChronicleProposals(proposals, ctx, opts.tz, opts.now, { maxEvents: opts.maxEvents });
  const events = kept.map((ev) => buildChronicleEvent(ev, {
    depthSlug: depth.slug, attendees: ctx.attendees, effectiveDate: ctx.effectiveDate, tz: opts.tz,
    visibility: depth.visibility, depthHash: depth.contentHash, isoDay, normalizeKind,
    ...(ctx.conversationAttribution ? { attribution: ctx.conversationAttribution } : {}),
  }));
  return { events, dropped };
}

/**
 * Run the chronicle extractor for one depth page. Idempotent: event slugs are
 * content-addressed (re-run upserts the same pages) and the projection upserts
 * on (event_page_id, date). A crash between writes re-runs to the same state.
 * The judge reads one snapshot; publication re-validates it and reconciles the
 * previous generation (publish.ts). Direct callers keep this result shape; the
 * `chronicle` phase classifies failures itself (cycle/chronicle.ts).
 */
export async function runChronicleExtract(
  engine: BrainEngine,
  opts: { slug: string; sourceId?: string; judge?: ChronicleJudge; tz?: string; signal?: AbortSignal;
    /** #5329: events published from this page; `chronicle.max_events_per_page` when omitted. */
    maxEvents?: number },
): Promise<ChronicleExtractResult> {
  const sourceId = opts.sourceId ?? 'default';
  const tz = opts.tz ?? 'UTC';
  const maxEvents = opts.maxEvents ?? (await chronicleSettings(engine)).maxEventsPerPage;
  const snapshot = await engine.readPageSnapshot(opts.slug, { sourceId });
  if (!snapshot) return { slug: opts.slug, status: 'skipped', events_written: 0, reason: 'page_not_found' };
  const ctx = chronicleJudgeContext(snapshot.page);
  // #5523: a managed brain refuses the legacy putPage/projection writers.
  // Claim maintenance authority before judge spend; null when unmanaged.
  const maintenance = await maintenancePreflight(engine, sourceId);
  // #7937: a conversation whose turns are all assistant-authored produces no chronicle events without calling the judge,
  // and retires any previously-published events for this depth page via an originIneligible empty generation.
  if (ctx.assistantOnly) {
    const pin = await pinDepth(engine, snapshot);
    const generation = await publishChronicleGeneration(engine, {
      sourceId,
      pin,
      maintenance,
      decisionRequestId: null,
      signal: opts.signal,
      events: [],
      replaces: true,
      proof: { kind: 'originIneligible', reason: 'assistant_only_conversation' },
    });
    if (generation.superseded) {
      return { slug: opts.slug, status: 'skipped', events_written: 0, reason: generation.superseded, events_retired: generation.retired.length };
    }
    return { slug: opts.slug, status: 'no_events', events_written: 0, events_retired: generation.retired.length, reason: 'assistant_only_conversation' };
  }

  const judge = opts.judge ?? defaultJudge(engine);
  let result: ChronicleJudgeResult;
  try {
    result = await judge(ctx.input);
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    return { slug: opts.slug, status: 'skipped', events_written: 0, reason: 'judge_error' };
  }

  // #2606: a truncated or unparseable judge response is a FAILURE, not an
  // empty page. Record it as a distinct skipped reason so operators (and
  // retries) can tell it apart from a genuine no_events.
  if (result?.failure) {
    return { slug: opts.slug, status: 'skipped', events_written: 0, reason: `judge_${result.failure}` };
  }
  const proposals = Array.isArray(result?.events) ? result.events : [];
  // PARSE BARRIER — reject the WHOLE batch on any malformed proposal; no partial writes.
  if (!proposals.every(isValidProposal)) {
    return { slug: opts.slug, status: 'skipped', events_written: 0, reason: 'malformed_proposal', malformed: diagnoseMalformedProposals(proposals) };
  }
  const pin = await pinDepth(engine, snapshot);
  const built = buildChronicleEvents(proposals, ctx, { slug: pin.slug, visibility: pin.visibility, contentHash: pin.contentHash },
    { tz, now: new Date(), maxEvents });
  const bodyTruncated = isSegmentedPage(snapshot.page) || ctx.input.body.length > JUDGE_BODY_CHARS;
  const generation = await publishChronicleGeneration(engine, {
    sourceId, pin, maintenance, decisionRequestId: null, signal: opts.signal, events: built.events,
    replaces: replacesPreviousGeneration(built, bodyTruncated),
  });
  const dropped = Object.keys(built.dropped).length ? { events_dropped: built.dropped } : {};
  if (generation.superseded) {
    return { slug: opts.slug, status: 'skipped', events_written: generation.written.length, reason: generation.superseded,
      events_retired: generation.retired.length, ...dropped };
  }
  if (built.events.length === 0) {
    return { slug: opts.slug, status: 'no_events', events_written: 0, events_retired: generation.retired.length,
      ...(proposals.length ? { reason: allDroppedReason(built.dropped) } : {}), ...dropped };
  }
  return { slug: opts.slug, status: 'extracted', events_written: generation.written.length, events_retired: generation.retired.length, ...dropped };
}

const JUDGE_SYSTEM = `You segment a meeting, conversation or calendar page into the discrete timeline EVENTS it records as having HAPPENED by the end of the page's date.
Return ONLY a JSON array. Each element: {"when": YYYY-MM-DD or ISO datetime, "who": [entity slugs/names], "what": one-clause summary, "where": optional string, "kind": one of meeting|call|meal|solo|travel|work|commitment|decision|intro|conflict|milestone|event}.
Extract only what already happened: the meeting or conversation itself, what was decided, said, agreed or done in it, and earlier events the text dates. A commitment made in the meeting is an event on the meeting's day ("Amara agreed to send the deck"), never on its due date.
Never extract plans, intentions, follow-ups, deadlines, upcoming or scheduled meetings, or anything the text places after the page's date.
"when": the page's date for the meeting itself and for what happened in it. For an earlier event, use the day the text gives. If the text gives only a year or a month ("back in 2024", "last month"), write just that precision ("2024", "2026-03"); never invent a day such as the first of the month or year, and never move the event to the page's date.
Use the provided attendee slugs for "who" when the text does not name participants. No prose, no markdown — just the JSON array.`;

/**
 * #2606: default output-token cap for the judge. Raised from the original
 * 1500 (which event-dense pages overflowed, silently truncating the JSON
 * array). Override via `chronicle.judge_max_tokens`.
 */
const DEFAULT_JUDGE_MAX_TOKENS = 4000;
/** Page body characters the judge reads at most. */
export const JUDGE_BODY_CHARS = 12_000;
/** Judge input outside the body: the system prompt plus headroom for the wrapper, title, attendees and date rule. */
export const JUDGE_PROMPT_CHARS = JUDGE_SYSTEM.length + 2_000;

/** The judge's output-token cap: `chronicle.judge_max_tokens`, else the default. */
export async function chronicleJudgeMaxTokens(engine: BrainEngine): Promise<number> {
  const capRaw = await engine.getConfig('chronicle.judge_max_tokens').catch(() => null);
  const n = capRaw ? parseInt(capRaw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_JUDGE_MAX_TOKENS;
}

export function defaultJudge(engine: BrainEngine): ChronicleJudge {
  return async (input) => {
    const body = (input.body || '').slice(0, JUDGE_BODY_CHARS);
    // #7937: when deterministic assistant-turn exclusion leaves no non-assistant text, return no events with zero model spend.
    if (!body.trim()) return { events: [] };
    const { isAvailable, chat } = await import('../ai/gateway.ts');
    // #2608: a missing chat provider used to return a bare `{events: []}` —
    // indistinguishable from "the judge read the page and found no events",
    // so keyless daemons reported clean no_events runs forever. Surface it as
    // a distinct failure (mapped to status 'skipped' / judge_llm_unavailable).
    if (!isAvailable('chat')) return { events: [], failure: 'llm_unavailable' };
    // #2606: configurable cap so event-dense pages have headroom.
    const maxTokens = await chronicleJudgeMaxTokens(engine);
    // extraction.date_grounding: the page date is the observation date; a
    // relative "last Tuesday" resolves against it, never against today.
    const { isConsumerDateGroundingOn } = await import('../facts/extract.ts');
    const grounded = await isConsumerDateGroundingOn(engine, 'chronicle');
    const { observationDateFrom, observationDateLine, observationDateRule } = await import('../ai/date-grounding.ts');
    const dateLine = grounded ? `${observationDateLine(observationDateFrom(input.effectiveDate))}\n` : '';
    let text: string;
    try {
      const res = await chat({
        system: grounded ? `${JUDGE_SYSTEM}\n${observationDateRule()}` : JUDGE_SYSTEM,
        messages: [{
          role: 'user',
          content:
            dateLine +
            `<page slug="${input.slug}" type="${input.type}" date="${input.effectiveDate ?? ''}">\n` +
            `${input.title}\n\n${body}\n</page>\n\n` +
            `Known attendees: ${input.attendees.slice(0, 10).join(', ') || '(none)'}.\nExtract the events.`,
        }],
        maxTokens,
      });
      if (res.stopReason === 'refusal' || res.stopReason === 'content_filter') return { events: [], failure: 'refused' };
      // #2606: output hit the token cap — the JSON array is cut mid-stream.
      // Do NOT feed it to the parser as if complete; surface the truncation.
      if (res.stopReason === 'length') return { events: [], failure: 'truncated' };
      text = res.text;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // A budget refusal is the caller's to classify (no_pricing / cap), not a provider failure.
      if ((err as { tag?: string })?.tag === 'BUDGET_EXHAUSTED') throw err;
      return { events: [], failure: 'chat_error' };
    }
    const parsed = parseJudgeJson(text);
    // #2606: non-empty model text with no parseable JSON array is a parse
    // failure, distinct from the model legitimately answering `[]`.
    if (parsed === null) return { events: [], failure: 'parse_failed' };
    return { events: parsed };
  };
}

/**
 * Tolerant JSON-array extraction from a model response (mirrors facts parser).
 *
 * #2606: returns `null` on parse FAILURE (empty text, no `[...]` found,
 * JSON.parse throw, non-array result) so callers can distinguish "the model
 * said no events" (a legitimate `[]`) from "the response was unusable".
 * The slice ends at the array's own closing bracket (`matchingCloseBracket`),
 * not the last `]` in the reply, so a citation after it cannot widen it.
 */
export function parseJudgeJson(text: string): ChronicleEventProposal[] | null {
  if (!text) return null;
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('[');
  const end = matchingCloseBracket(s, start);
  if (end === -1) return null;
  try {
    const arr = JSON.parse(s.slice(start, end + 1));
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}
