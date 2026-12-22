/**
 * Conversation windowing for `extract-conversation-facts` (#6267, wave 15 P2.5).
 *
 *   eligible gap group → bounded windows (message cap + rendered-char budget)
 *
 * Before this module a dense time segment was rendered and then clipped at
 * SEGMENT_TEXT_CHAR_LIMIT with an `…(truncated)` marker, and the 31st reply
 * of a 31-turn group was dropped as a too-short segment, while the page was
 * still stamped complete. Here every eligible turn lands in exactly one
 * window and every rendered window fits the budget, header included.
 *
 * Eligibility is decided per gap-separated group BEFORE windowing: a group
 * needs MIN_SEGMENT_MESSAGES original messages, so an original singleton
 * stays ineligible and splitting one oversized turn never makes a page
 * eligible. Inside an eligible group a window closes when the next message
 * would exceed the message cap or the rendered budget, and that message
 * opens a new bounded window; a trailing single reply of an eligible group
 * is a legitimate one-message window, never glued across a gap and never
 * appended over the budget. A turn that cannot fit alone is split at
 * sentence boundaries (then word, then code-point boundaries) and each
 * piece keeps the `speaker (timestamp): ` prefix. A header that leaves no
 * room for text refuses before any window exists, so the caller fails the
 * page before it cleans up prior facts.
 *
 * Lives in `src/core/facts/` so core consumers never import from
 * `src/commands/` (the command re-exports these names for its callers).
 */
import { createHash } from 'node:crypto';
import type { ConversationMessage, ConversationSegment, SplitSegmentsOpts } from './conversation-types.ts';
import type { SpeakerOwnerBasis } from '../identity/speaker-owner.ts';
import { classifyNoiseTurn, projectSpansOntoSlice, type AgentNoiseScrubberMode, type ExclusionSpan } from '../transcripts/agent-noise-scrubber.ts';
import { isAssistantSpeakerLabel } from './conversation-owner-guard.ts';
import { keepQuietClaims } from './keep-quiet.ts';
import { typedTurnReader } from '../transcripts/pasted-turns.ts';

/** Maximum gap between adjacent messages before we cut a new segment. */
export const DEFAULT_SEGMENT_GAP_MINUTES = 30;

/**
 * Hard cap on messages per window, regardless of timing.
 * Tuned down from PR's 50 → 30 (Eng-v2 T5): combined with the 6500-char
 * SEGMENT_TEXT_CHAR_LIMIT, this keeps headroom under extract.ts's
 * MAX_TURN_TEXT_CHARS = 8000 so tail facts in dense Slack/email
 * segments don't vanish silently.
 */
export const DEFAULT_SEGMENT_MAX_MESSAGES = 30;

/** Minimum original messages a gap group needs to be worth extracting. */
export const MIN_SEGMENT_MESSAGES = 2;

/**
 * Budget on the rendered window passed to the extractor, header included.
 * Tuned down from PR's 7500 → 6500 (Eng-v2 T5) to leave headroom for the
 * topical/temporal header under extract.ts's MAX_TURN_TEXT_CHARS = 8000.
 * Since #6267 this is a window boundary, never a clip.
 */
export const SEGMENT_TEXT_CHAR_LIMIT = 6500;

/** Upper bound for a page's `conversation_segment_gap_minutes` (one week). */
export const MAX_PAGE_SEGMENT_GAP_MINUTES = 10_080;

/** Smallest text a split piece may carry, so a tight header still makes progress. */
const MIN_PIECE_CHARS = 32;

export function renderConversationLine(m: ConversationMessage): string {
  return `${m.speaker} (${m.timestamp}): ${m.text}`;
}

export function renderConversationHeader(pageTitle: string, participants: readonly string[], startIso: string, endIso: string): string {
  return [
    `Page: ${pageTitle}`,
    `Conversation between ${participants.join(' and ')} from ${startIso} to ${endIso}`,
    '---',
  ].join('\n');
}

function participantsOf(messages: readonly ConversationMessage[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of messages) {
    if (seen.has(m.speaker)) continue;
    seen.add(m.speaker);
    out.push(m.speaker);
  }
  return out;
}

export function segmentOf(messages: ConversationMessage[]): ConversationSegment {
  return {
    messages,
    startIso: messages[0].timestamp,
    endIso: messages[messages.length - 1].timestamp,
    participants: participantsOf(messages),
  };
}

function renderedLength(pageTitle: string, messages: readonly ConversationMessage[]): number {
  const header = renderConversationHeader(pageTitle, participantsOf(messages), messages[0].timestamp, messages[messages.length - 1].timestamp);
  let n = header.length;
  for (const m of messages) n += 1 + renderConversationLine(m).length;
  return n;
}

/**
 * Cut `text` into consecutive substrings of at most `budget` UTF-16 units
 * each, preferring a sentence end, then a whitespace gap, and never inside
 * a surrogate pair. `pieces.join('')` is exactly `text`.
 */
export function splitTurnText(text: string, budget: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > budget) {
    const head = rest.slice(0, budget);
    let cut = -1;
    const sentence = /[.!?…。！？][)"'”’»]*\s+/g;
    for (let m = sentence.exec(head); m; m = sentence.exec(head)) cut = m.index + m[0].length;
    if (cut < MIN_PIECE_CHARS) {
      const word = /\s+/g;
      for (let m = word.exec(head); m; m = word.exec(head)) cut = m.index + m[0].length;
    }
    if (cut < MIN_PIECE_CHARS) cut = budget;
    const code = head.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0 || pieces.length === 0) pieces.push(rest);
  return pieces;
}

export interface TurnOriginMeta {
  fullText: string;
  pieceStart: number;
  spans: readonly ExclusionSpan[];
  nonAssistantNoise: boolean;
  assistantNoise: boolean;
  /** Cached keep-quiet claims for a split oversized turn (computed once per source turn, O(1) across pieces). */
  quietClaims?: readonly Set<string>[];
  /** Deterministic digest of quietClaims when non-empty, else ''. */
  quietSha?: string;
  /** Lazily cached preserveGroupSender classification for split turns on group/room pages. */
  groupMeta?: Omit<TurnOriginMeta, 'pieceStart' | 'quietClaims' | 'quietSha' | 'groupMeta'>;
}

const TURN_ORIGIN_SYMBOL = Symbol.for('gbrain.conversationTurnOriginMeta');
type MessageWithOrigin = ConversationMessage & { [TURN_ORIGIN_SYMBOL]?: TurnOriginMeta };

function digestQuietClaims(claims: readonly Set<string>[]): string {
  if (claims.length === 0) return '';
  const canonical = claims.map((c) => [...c].sort().join(' ')).join('\n');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function computeBaseTurnMeta(fullText: string, preserveGroupSender = false): Omit<TurnOriginMeta, 'pieceStart'> {
  const nonAsst = classifyNoiseTurn(fullText, { trustedAssistant: false, ...(preserveGroupSender ? { preserveGroupSender: true } : {}) });
  const asst = nonAsst.noise ? nonAsst : classifyNoiseTurn(fullText, { trustedAssistant: true, ...(preserveGroupSender ? { preserveGroupSender: true } : {}) });
  return {
    fullText,
    spans: nonAsst.spans,
    nonAssistantNoise: nonAsst.noise,
    assistantNoise: asst.noise,
  };
}

/** True when any message in the window is a split piece of an oversized turn. */
export function hasSplitTurnInMessages(messages: readonly ConversationMessage[]): boolean {
  return messages.some((m) => Boolean((m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL]));
}

/** Deterministic O(window) privacy digest for any split oversized turns in the window (empty when none have keep-quiet cues). */
export function splitTurnQuietSha(messages: readonly ConversationMessage[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const m of messages) {
    const attached = (m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL];
    if (!attached?.quietSha) continue;
    const key = `${m.speaker}:${m.timestamp}:${attached.quietSha}`;
    if (!seen.has(key)) { seen.add(key); parts.push(attached.quietSha); }
  }
  if (parts.length === 0) return '';
  return parts.length === 1 ? parts[0]! : createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 16);
}

/** O(window) keep-quiet claims reusing cached per-turn claims for split oversized turns instead of rescanning full turns per piece. */
export function keepQuietClaimsForMessages(messages: readonly ConversationMessage[]): Set<string>[] {
  const out: Set<string>[] = [];
  const seenClaims = new Set<readonly Set<string>[]>();
  for (const m of messages) {
    const attached = (m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL];
    if (attached?.quietClaims) {
      if (!seenClaims.has(attached.quietClaims)) {
        seenClaims.add(attached.quietClaims);
        for (const c of attached.quietClaims) out.push(c);
      }
      continue;
    }
    for (const c of keepQuietClaims([m])) out.push(c);
  }
  return out;
}

/** True when any split piece in the window now projects to surviving non-noise text (invalidates a stale noise_skipped cache hit). */
export function hasSurvivingSplitTurnText(
  messages: readonly ConversationMessage[],
  opts?: { preserveGroupSender?: boolean },
): boolean {
  for (const m of messages) {
    const attached = (m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL];
    if (!attached) continue;
    const meta = getTurnOriginMeta(m, opts);
    if (meta.nonAssistantNoise) continue;
    if (projectSpansOntoSlice(m.text, meta.pieceStart, meta.spans).trim().length > 0) return true;
  }
  return false;
}

/** Complete-turn span/noise metadata for a windowed message (reads split-piece origin when split). */
export function getTurnOriginMeta(m: ConversationMessage, opts?: { preserveGroupSender?: boolean }): TurnOriginMeta {
  const preserve = opts?.preserveGroupSender === true;
  const attached = (m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL];
  if (attached) {
    if (!preserve) return attached;
    attached.groupMeta ??= computeBaseTurnMeta(attached.fullText, true);
    return { ...attached.groupMeta, pieceStart: attached.pieceStart, quietClaims: attached.quietClaims, quietSha: attached.quietSha };
  }
  return { ...computeBaseTurnMeta(m.text, preserve), pieceStart: 0 };
}

/** A turn without its pastes. A keep-quiet cue inside a paste still narrows what the assistant restates from it, so the cue's claims stay attached. */
function typedTurn(m: ConversationMessage, text: string): ConversationMessage {
  if (text === m.text) return m;
  const turn: ConversationMessage = { ...m, text };
  const quietClaims = keepQuietClaims([m]);
  if (quietClaims.length) {
    const meta: TurnOriginMeta = { ...computeBaseTurnMeta(text), pieceStart: 0, quietClaims, quietSha: digestQuietClaims(quietClaims) };
    Object.defineProperty(turn, TURN_ORIGIN_SYMBOL, { value: meta, enumerable: false });
  }
  return turn;
}

function splitOversizedTurn(m: ConversationMessage, pageTitle: string, maxChars: number): ConversationMessage[] {
  const fixed = renderedLength(pageTitle, [{ ...m, text: '' }]);
  const budget = maxChars - fixed;
  if (budget < MIN_PIECE_CHARS) {
    throw new Error(
      `conversation window header leaves no room for text: the page title, speaker "${m.speaker}" and timestamps render to ${fixed} of ${maxChars} characters; ` +
      'shorten the page title or the speaker label, then rerun extraction for this page',
    );
  }
  const baseMeta = computeBaseTurnMeta(m.text);
  const quietClaims = keepQuietClaimsForMessages([m]);
  const quietSha = digestQuietClaims(quietClaims);
  const sharedGroupBox: { groupMeta?: TurnOriginMeta['groupMeta'] } = {};
  let offset = 0;
  return splitTurnText(m.text, budget).map((text) => {
    const piece: ConversationMessage = { ...m, text };
    const meta: TurnOriginMeta = { ...baseMeta, pieceStart: offset, quietClaims, quietSha };
    Object.defineProperty(meta, 'groupMeta', {
      get: () => sharedGroupBox.groupMeta,
      set: (v) => { sharedGroupBox.groupMeta = v; },
      enumerable: false,
    });
    Object.defineProperty(piece, TURN_ORIGIN_SYMBOL, { value: meta, enumerable: false });
    offset += text.length;
    return piece;
  });
}

/** A closed window and the tag of the message it starts with. */
export interface TaggedWindow<Tag> { seg: ConversationSegment; tag: Tag }

/** What one pushed message did: dropped (filtered out), or accepted, opening a new gap group or not. */
export type WindowPush<Tag> = { accepted: false; windows: [] } | { accepted: true; startsGroup: boolean; windows: TaggedWindow<Tag>[] };

/**
 * splitIntoSegments as a stream: push messages in order, get each window as it closes, then `end()` for the rest.
 * Holds only the open window (and, while its gap group has a single original message, that message's split pieces), so
 * a caller can window a conversation of any length one segment at a time. The windows equal splitIntoSegments' over the
 * same messages.
 *
 * #13335: a turn is windowed as its speaker typed it (pasted-turns.ts). A turn that was only a paste keeps its place
 * and time in the group with no text, so it counts toward the group's minimum but is never the speaker's words.
 */
export function createWindowStream<Tag>(opts: SplitSegmentsOpts = {}) {
  const gapMs = (opts.gapMinutes ?? DEFAULT_SEGMENT_GAP_MINUTES) * 60_000;
  const maxMessages = opts.maxMessages ?? DEFAULT_SEGMENT_MAX_MESSAGES;
  const maxChars = opts.maxChars ?? SEGMENT_TEXT_CHAR_LIMIT;
  const pageTitle = opts.pageTitle ?? '';
  const sinceMs = opts.sinceIso ? Date.parse(opts.sinceIso) : NaN;
  const typed = typedTurnReader(opts.pasteCarriedAt ?? null);
  let lastTs: number | null = null;
  let groupMessages = 0;
  let cur: ConversationMessage[] = [];
  let curTag: Tag | undefined;
  let held: TaggedWindow<Tag>[] = [];
  const close = (out: TaggedWindow<Tag>[]) => {
    if (cur.length > 0) held.push({ seg: segmentOf(cur), tag: curTag as Tag });
    cur = [];
    if (groupMessages >= MIN_SEGMENT_MESSAGES) { out.push(...held); held = []; }
  };
  const endGroup = (out: TaggedWindow<Tag>[]) => {
    close(out);
    held = [];
    groupMessages = 0;
  };
  return {
    push(stored: ConversationMessage, tag: Tag): WindowPush<Tag> {
      const m = typedTurn(stored, typed(stored.speaker, `${stored.speaker}\0${stored.timestamp}`, stored.text));
      const ts = Date.parse(m.timestamp);
      if (!Number.isFinite(ts) || (Number.isFinite(sinceMs) && ts <= sinceMs)) return { accepted: false, windows: [] };
      const windows: TaggedWindow<Tag>[] = [];
      const startsGroup = lastTs === null || ts - lastTs > gapMs;
      if (startsGroup) endGroup(windows);
      lastTs = ts;
      groupMessages++;
      const parts = renderedLength(pageTitle, [m]) <= maxChars ? [m] : splitOversizedTurn(m, pageTitle, maxChars);
      for (const part of parts) {
        if (cur.length >= maxMessages || (cur.length > 0 && renderedLength(pageTitle, [...cur, part]) > maxChars)) close(windows);
        if (cur.length === 0) curTag = tag;
        cur.push(part);
      }
      if (groupMessages >= MIN_SEGMENT_MESSAGES && held.length) { windows.push(...held); held = []; }
      return { accepted: true, startsGroup, windows };
    },
    end(): TaggedWindow<Tag>[] {
      const windows: TaggedWindow<Tag>[] = [];
      endGroup(windows);
      return windows;
    },
  };
}

/**
 * Split parsed messages into bounded extraction windows.
 *
 * 1. Drop messages at or before `sinceIso` and unparseable timestamps.
 * 2. Cut gap groups on `gapMinutes`; a group with fewer than
 *    MIN_SEGMENT_MESSAGES messages is ineligible and dropped whole.
 * 3. Window each eligible group under `maxMessages` and `maxChars`
 *    (the rendered budget, header included, for `pageTitle`): a window
 *    closes when the next message would exceed either, and a turn that cannot
 *    fit alone is replaced by its pieces (same speaker and timestamp).
 */
export function splitIntoSegments(
  messages: ConversationMessage[],
  opts: SplitSegmentsOpts = {},
): ConversationSegment[] {
  const stream = createWindowStream<null>(opts);
  const out: ConversationSegment[] = [];
  for (const m of messages) for (const w of stream.push(m, null).windows) out.push(w.seg);
  for (const w of stream.end()) out.push(w.seg);
  return out;
}

/**
 * Render one window with its topical/temporal header. Windows from
 * `splitIntoSegments` always fit; a hand-built segment that does not is
 * refused instead of clipped, so an extractor never certifies text it did
 * not see.
 */
export function renderSegmentForExtraction(
  pageTitle: string,
  segment: ConversationSegment,
  maxChars: number = SEGMENT_TEXT_CHAR_LIMIT,
): string {
  const header = renderConversationHeader(pageTitle, segment.participants, segment.startIso, segment.endIso);
  const full = `${header}\n${segment.messages.map(renderConversationLine).join('\n')}`;
  if (full.length > maxChars) {
    throw new Error(
      `conversation window ${segment.startIso}..${segment.endIso} renders to ${full.length} characters, over the ${maxChars} budget; ` +
      'windows must come from splitIntoSegments, which bounds them',
    );
  }
  return full;
}

export interface ProjectedSegment {
  noiseSkipped: boolean;
  wouldSkip: boolean;
  modelText: string;
  strippedBytes: number;
  droppedTurns: number;
}

/**
 * Bank 2 positive speaker evidence (GST-5464 / g-harness-evals#38): when
 * scrubbing is on, the owner must have both their label in the segment AND at
 * least one surviving non-empty character after Layer 2 preamble stripping so
 * an envelope-only owner turn can never authorize an assistant-only claim.
 */
export function ownerHasSurvivingTextInSegment(
  owner: { label: string | null },
  seg: Pick<ConversationSegment, 'messages'>,
  mode: AgentNoiseScrubberMode,
  opts?: { preserveGroupSender?: boolean },
): boolean {
  if (owner.label === null) return false;
  if (mode !== 'on') return seg.messages.some((m) => m.speaker === owner.label && m.text.trim().length > 0);
  return seg.messages.some((m) => {
    if (m.speaker !== owner.label) return false;
    const meta = getTurnOriginMeta(m, opts);
    if (meta.nonAssistantNoise) return false;
    return projectSpansOntoSlice(m.text, meta.pieceStart, meta.spans).trim().length > 0;
  });
}

/**
 * Expand keep-quiet input with complete unsplit source turns whenever any
 * message in the window came from a split oversized turn, so a privacy cue
 * straddling a piece boundary still narrows the claim.
 */
export function quietSourceMessagesFor(
  messages: readonly ConversationMessage[],
): Array<{ speaker: string; text: string }> {
  const out: Array<{ speaker: string; text: string }> = [...messages];
  const seenFull = new Set<string>();
  for (const m of messages) {
    const meta = (m as MessageWithOrigin)[TURN_ORIGIN_SYMBOL];
    if (!meta || meta.fullText === m.text) continue;
    const key = `${m.speaker}\0${meta.fullText}`;
    if (seenFull.has(key)) continue;
    seenFull.add(key);
    out.push({ speaker: m.speaker, text: meta.fullText });
  }
  return out;
}

/**
 * Delivery-time span projection for a legacy conversation window. Never alters
 * legacy coordinates, window_text_sha, or archival text.
 */
export function projectSegmentForExtraction(
  pageTitle: string,
  seg: ConversationSegment,
  opts: {
    mode: AgentNoiseScrubberMode;
    ownerBasis?: SpeakerOwnerBasis | null;
    ownerLabel?: string | null;
    preserveGroupSender?: boolean;
    maxChars?: number;
  },
): ProjectedSegment {
  const legacyText = renderSegmentForExtraction(pageTitle, seg, opts.maxChars);
  if (opts.mode === 'off') {
    return { noiseSkipped: false, wouldSkip: false, modelText: legacyText, strippedBytes: 0, droppedTurns: 0 };
  }
  const allowAssistantLabels = opts.ownerBasis === 'session_user' || opts.ownerBasis === 'export_user';
  const surviving: ConversationMessage[] = [];
  let strippedBytes = 0;
  let droppedTurns = 0;
  for (const m of seg.messages) {
    const meta = getTurnOriginMeta(m, opts.preserveGroupSender ? { preserveGroupSender: true } : undefined);
    const projected = projectSpansOntoSlice(m.text, meta.pieceStart, meta.spans);
    const trustedAssistant =
      allowAssistantLabels && m.speaker !== opts.ownerLabel && isAssistantSpeakerLabel(m.speaker);
    const turnNoise = trustedAssistant ? meta.assistantNoise : meta.nonAssistantNoise;
    if (turnNoise || projected.trim().length === 0) {
      droppedTurns++;
      strippedBytes += Buffer.byteLength(m.text, 'utf8');
      continue;
    }
    if (projected !== m.text) {
      strippedBytes += Math.max(0, Buffer.byteLength(m.text, 'utf8') - Buffer.byteLength(projected, 'utf8'));
      surviving.push({ ...m, text: projected });
    } else {
      surviving.push(m);
    }
  }
  const wouldSkip = surviving.length === 0;
  if (opts.mode === 'shadow') {
    return { noiseSkipped: false, wouldSkip, modelText: legacyText, strippedBytes, droppedTurns };
  }
  if (wouldSkip) {
    return { noiseSkipped: true, wouldSkip: true, modelText: '', strippedBytes, droppedTurns };
  }
  if (droppedTurns === 0 && strippedBytes === 0) {
    return { noiseSkipped: false, wouldSkip: false, modelText: legacyText, strippedBytes: 0, droppedTurns: 0 };
  }
  const header = renderConversationHeader(pageTitle, seg.participants, seg.startIso, seg.endIso);
  const modelText = `${header}\n${surviving.map(renderConversationLine).join('\n')}`;
  return { noiseSkipped: false, wouldSkip: false, modelText, strippedBytes, droppedTurns };
}
