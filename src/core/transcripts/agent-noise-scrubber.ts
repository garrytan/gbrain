/**
 * Deterministic 4-layer zero-LLM OpenClaw / agent noise & meta-talk scrubber
 * (GST-5464, sb2-05: A1 B1 C1 D1).
 *
 * Pure, engine-free, Node-builtins-only module: safe to import from Stop-hook
 * children, corpus planners, conversation window projectors, and extractors.
 *
 * Concept attribution (Apache-2.0): inspired by mem0ai/mem0
 * (commit cae3d8cda894: integrations/openclaw/filtering.ts, isolation.ts,
 * recall.ts). Written clean-room as gbrain-native TypeScript with zero copied
 * code. Per approved choice D1, over-broad destructive reference rules are
 * intentionally NOT implemented (arbitrary fenced code/JSON/log blocks,
 * Error:/Warning:/Info:/Debug:/Loading/Fetching lines, [timestamp] or [P0]
 * prefixes, inline session/tool IDs, sub-agent sessions, and short user
 * confirmations like "yes"/"ok" inside conversations are all preserved).
 *
 * Archival & coordinate invariant: callers NEVER mutate raw transcripts,
 * page bodies, window_text_sha inputs, or corpus .progress stripped_offset.
 * Compute exclusion spans once on the complete source turn and project onto
 * delivery slices only.
 */

/** Bump whenever deterministic noise-skip rules narrow so prior noise_skipped incremental records reopen automatically. */
export const AGENT_NOISE_SCRUBBER_RULES_VERSION = 1;

export type AgentNoiseScrubberMode = 'on' | 'off' | 'shadow';

export type ExclusionSpanKind =
  | 'openclaw_conversation_info'
  | 'openclaw_sender'
  | 'openclaw_replied_message'
  | 'openclaw_media_attached'
  | 'openclaw_image_tool_boilerplate'
  | 'openclaw_post_compaction_audit'
  | 'claude_harness_tag';

export interface ExclusionSpan {
  /** UTF-16 code-unit start offset (inclusive) in the inspected turn string. */
  start: number;
  /** UTF-16 code-unit end offset (exclusive) in the inspected turn string. */
  end: number;
  kind: ExclusionSpanKind;
}

export type TurnNoiseReason =
  | 'empty_after_preamble'
  | 'heartbeat_sentinel'
  | 'pre_compaction_flush'
  | 'standalone_current_time'
  | 'openclaw_system_notice'
  | 'assistant_boilerplate'
  | 'assistant_meta_talk';

export interface PreambleStripResult {
  /** Byte-identical original string when 0 spans matched (no trim). */
  text: string;
  spans: ExclusionSpan[];
  strippedBytes: number;
}

export interface TurnClassification {
  noise: boolean;
  reason: TurnNoiseReason | null;
  spans: ExclusionSpan[];
  /** Surviving text after removing spans (exact original when 0 spans). */
  scrubbed: string;
  /** True when non-whitespace text survives Layer 2 preamble removal. */
  hasSurvivingText: boolean;
}

export type AgentSessionClass =
  | 'main'
  | 'cron'
  | 'subagent'
  | 'webhook'
  | 'relay'
  | 'group'
  | 'channel'
  | 'direct'
  | 'conversation'
  | 'unknown';

export interface AgentSessionClassification {
  sessionClass: AgentSessionClass;
  cronJob: string | null;
  isSubagent: boolean;
}

export interface CronPageDetection {
  isCron: boolean;
  jobName: string | null;
}

const MAX_ENVELOPE_CHARS = 16_384;
const MAX_ENVELOPE_LINES = 128;
const MAX_ENVELOPE_JSON_DEPTH = 4;
const MAX_MEDIA_ATTACHED_CHARS = 512;
const MAX_IMAGE_BOILERPLATE_CHARS = 2_048;
const MAX_POST_COMPACTION_CHARS = 4_096;
const MAX_HARNESS_TAG_CHARS = 16_384;
const MAX_ASSISTANT_BOILERPLATE_CHARS = 280;
const MAX_PRE_COMPACTION_FLUSH_CHARS = 600;

const FENCE_JSON = '\x60\x60\x60json';
const FENCE_CLOSE = '\x60\x60\x60';

const ENVELOPE_HEADERS: ReadonlyArray<{ header: string; kind: ExclusionSpanKind }> = [
  { header: 'Conversation info (untrusted metadata):', kind: 'openclaw_conversation_info' },
  { header: 'Sender (untrusted metadata):', kind: 'openclaw_sender' },
  { header: 'Replied message (untrusted, for context):', kind: 'openclaw_replied_message' },
];

const KNOWN_OPENCLAW_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'message_id',
  'sender',
  'sender_id',
  'label',
  'username',
  'chat_id',
  'channel',
  'reply_to_id',
  'timestamp',
  'conversation_label',
  'group_subject',
  'group_channel',
  'is_group_chat',
  'was_mentioned',
  'e164',
]);

const CLAUDE_HARNESS_TAGS: readonly string[] = [
  'local-command-stdout',
  'local-command-stderr',
  'command-name',
  'command-message',
  'command-args',
];

const IMAGE_BOILERPLATE_PREFIX = 'To send an image back, prefer the message tool';
const IMAGE_BOILERPLATE_END = 'Keep caption in the text body.';
const POST_COMPACTION_END = 'after memory compaction.';

const OPENCLAW_CRON_SLUG_RE =
  /^conversations\/openclaw\/\d{4}-\d{2}-\d{2}\/cron-([^/]+?)-[0-9a-f]{8}(?:-p\d+)?$/i;

export function normalizeCronJobSlug(raw: string): string | null {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug.length > 0 ? slug : null;
}

/**
 * Layer 1: structural OpenClaw session-key parser aligned with
 * openclaw-skill-plugin-code.ts keyClassOf() (no substring /:cron:/ regex).
 */
export function classifyAgentSessionKey(sessionKey: string | null | undefined): AgentSessionClassification {
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) {
    return { sessionClass: 'unknown', cronJob: null, isSubagent: false };
  }
  const parts = sessionKey.trim().toLowerCase().split(':');
  if (parts[0] === 'hook') return { sessionClass: 'webhook', cronJob: null, isSubagent: false };
  const rest = parts[0] === 'agent' ? parts.slice(2) : parts;
  if (rest[0] === 'hook') return { sessionClass: 'webhook', cronJob: null, isSubagent: false };
  if (rest.length === 1 && rest[0] === 'main') return { sessionClass: 'main', cronJob: null, isSubagent: false };
  if (rest[0] === 'cron' && rest.length >= 2 && rest[1]) {
    return { sessionClass: 'cron', cronJob: normalizeCronJobSlug(rest[1]), isSubagent: false };
  }
  if (rest.includes('subagent')) return { sessionClass: 'subagent', cronJob: null, isSubagent: true };
  if (rest[0] === 'relay' || (typeof rest[0] === 'string' && rest[0].startsWith('relay-'))) {
    return { sessionClass: 'relay', cronJob: null, isSubagent: false };
  }
  if (rest.includes('group')) return { sessionClass: 'group', cronJob: null, isSubagent: false };
  if (rest.includes('channel')) return { sessionClass: 'channel', cronJob: null, isSubagent: false };
  if (rest.includes('direct') || rest.includes('dm')) return { sessionClass: 'direct', cronJob: null, isSubagent: false };
  if (rest.includes('thread')) return { sessionClass: 'conversation', cronJob: null, isSubagent: false };
  return { sessionClass: 'unknown', cronJob: null, isSubagent: false };
}

/** Extract raw verbatim cron job token from a canonical OpenClaw `agent:<id>:cron:<job>` session key, or null. */
export function extractOpenClawCronJobRaw(sessionKey: string | null | undefined): string | null {
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) return null;
  const rawParts = sessionKey.trim().split(':');
  const lower = rawParts.map((p) => p.toLowerCase());
  if (lower[0] !== 'agent' || !rawParts[1]?.trim() || lower[2] !== 'cron' || rawParts.length < 4) return null;
  const job = rawParts[3]?.trim() ?? '';
  return job.length > 0 ? job : null;
}

/**
 * Layer 1 (B1): identify archived OpenClaw cron day pages strictly from
 * transcript_archive frontmatter + canonical slug. Never guesses from prose.
 */
export function detectOpenClawCronPage(page: {
  slug: string;
  frontmatter?: Record<string, unknown> | null;
}): CronPageDetection {
  const ta = page.frontmatter?.transcript_archive;
  if (!ta || typeof ta !== 'object' || Array.isArray(ta)) return { isCron: false, jobName: null };
  const archive = ta as Record<string, unknown>;
  if (archive.harness !== 'openclaw') return { isCron: false, jobName: null };
  if (typeof archive.cron_job === 'string' && archive.cron_job.trim().length > 0) {
    return { isCron: true, jobName: normalizeCronJobSlug(archive.cron_job) };
  }
  const slugMatch = OPENCLAW_CRON_SLUG_RE.exec(page.slug);
  if (slugMatch) {
    // Archive labels are sliced to 24 chars then trailing '-' trimmed, so 23- or 24-char labels without cron_job are ambiguous.
    const label = slugMatch[1] ?? '';
    return { isCron: true, jobName: label.length > 0 && label.length < 23 ? normalizeCronJobSlug(label) : null };
  }
  if (archive.cron_job === true) return { isCron: true, jobName: null };
  return { isCron: false, jobName: null };
}

function lineEndAt(text: string, pos: number): number {
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl;
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function consumeBlankLines(text: string, from: number): number {
  let pos = from;
  if (pos < text.length && text[pos] === '\r') pos++;
  if (pos < text.length && text[pos] === '\n') pos++;
  while (pos < text.length) {
    const end = lineEndAt(text, pos);
    const content = stripCr(text.slice(pos, end));
    if (content.trim().length > 0) break;
    pos = end < text.length ? end + 1 : end;
  }
  return pos;
}

function isPlainMetadataValue(value: unknown, depth: number): boolean {
  if (depth > MAX_ENVELOPE_JSON_DEPTH) return false;
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return true;
  if (Array.isArray(value)) {
    if (depth >= MAX_ENVELOPE_JSON_DEPTH) return false;
    for (const item of value) {
      if (!isPlainMetadataValue(item, depth + 1)) return false;
    }
    return true;
  }
  if (t === 'object') {
    if (depth >= MAX_ENVELOPE_JSON_DEPTH) return false;
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!isPlainMetadataValue(v, depth + 1)) return false;
    }
    return true;
  }
  return false;
}

function matchFencedEnvelopeAt(text: string, pos: number): { end: number; kind: ExclusionSpanKind; isGroupChat?: boolean } | null {
  const headerEnd = lineEndAt(text, pos);
  if (headerEnd >= text.length) return null;
  const headerLine = stripCr(text.slice(pos, headerEnd));
  const hit = ENVELOPE_HEADERS.find((h) => h.header === headerLine);
  if (!hit) return null;

  const fenceStart = headerEnd + 1;
  const fenceEnd = lineEndAt(text, fenceStart);
  if (fenceEnd >= text.length) return null;
  if (stripCr(text.slice(fenceStart, fenceEnd)).trimEnd() !== FENCE_JSON) return null;

  const bodyStart = fenceEnd + 1;
  const hardLimit = Math.min(text.length, pos + MAX_ENVELOPE_CHARS);
  let scan = bodyStart;
  let lines = 0;
  let closeLineStart = -1;
  let closeLineEnd = -1;

  while (scan < hardLimit && lines < MAX_ENVELOPE_LINES) {
    const end = lineEndAt(text, scan);
    if (end > hardLimit) return null;
    const line = stripCr(text.slice(scan, end));
    if (line.trimEnd() === FENCE_CLOSE) {
      closeLineStart = scan;
      closeLineEnd = end;
      break;
    }
    if (line.trimStart().startsWith(FENCE_CLOSE)) return null;
    lines++;
    if (end >= text.length) break;
    scan = end + 1;
  }
  if (closeLineStart < 0) return null;

  const rawJson = text.slice(bodyStart, closeLineStart);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || !keys.some((k) => KNOWN_OPENCLAW_ENVELOPE_KEYS.has(k))) return null;
  if (!isPlainMetadataValue(record, 0)) return null;

  const isGroupChat = (parsed as Record<string, unknown>).is_group_chat === true;
  return { end: consumeBlankLines(text, closeLineEnd), kind: hit.kind, ...(isGroupChat ? { isGroupChat: true } : {}) };
}

function matchMediaAttachedAt(text: string, pos: number): { end: number; kind: ExclusionSpanKind } | null {
  if (!text.startsWith('[media attached:', pos)) return null;
  const end = lineEndAt(text, pos);
  if (end - pos > MAX_MEDIA_ATTACHED_CHARS) return null;
  const line = stripCr(text.slice(pos, end)).trimEnd();
  if (!line.endsWith(']')) return null;
  return { end: consumeBlankLines(text, end), kind: 'openclaw_media_attached' };
}

function matchImageBoilerplateAt(text: string, pos: number): { end: number; kind: ExclusionSpanKind } | null {
  if (!text.startsWith(IMAGE_BOILERPLATE_PREFIX, pos)) return null;
  const cap = Math.min(text.length, pos + MAX_IMAGE_BOILERPLATE_CHARS);
  const windowSlice = text.slice(pos, cap);
  const sentinelAt = windowSlice.indexOf(IMAGE_BOILERPLATE_END);
  if (sentinelAt < 0) return null;
  const afterSentinel = pos + sentinelAt + IMAGE_BOILERPLATE_END.length;
  const end = lineEndAt(text, afterSentinel);
  if (stripCr(text.slice(afterSentinel, end)).trim().length > 0) return null;
  return { end: consumeBlankLines(text, end), kind: 'openclaw_image_tool_boilerplate' };
}

function matchPostCompactionAt(text: string, pos: number): { end: number; kind: ExclusionSpanKind } | null {
  if (!text.startsWith('System: [', pos)) return null;
  const bracketClose = text.indexOf(']', pos + 9);
  if (bracketClose < 0 || bracketClose > pos + 74) return null;
  const inside = text.slice(pos + 9, bracketClose);
  if (inside.includes('\n') || !/^20\d{2}-\d{2}-\d{2}\b/.test(inside)) return null;

  let cursor = bracketClose + 1;
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor++;
  if (text.startsWith('\u26A0\uFE0F', cursor)) cursor += 2;
  else if (text.startsWith('\u26A0', cursor)) cursor += 1;
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor++;
  if (!text.startsWith('Post-Compaction Audit:', cursor)) return null;

  const cap = Math.min(text.length, pos + MAX_POST_COMPACTION_CHARS);
  const windowSlice = text.slice(cursor, cap);
  const sentinelAt = windowSlice.indexOf(POST_COMPACTION_END);
  if (sentinelAt < 0) return null;
  const afterSentinel = cursor + sentinelAt + POST_COMPACTION_END.length;
  const end = lineEndAt(text, afterSentinel);
  if (stripCr(text.slice(afterSentinel, end)).trim().length > 0) return null;
  return { end: consumeBlankLines(text, end), kind: 'openclaw_post_compaction_audit' };
}

function matchClaudeHarnessTagAt(text: string, pos: number): { end: number; kind: ExclusionSpanKind } | null {
  if (text[pos] !== '<') return null;
  for (const tag of CLAUDE_HARNESS_TAGS) {
    const open = '<' + tag + '>';
    if (!text.startsWith(open, pos)) continue;
    const close = '</' + tag + '>';
    const bodyStart = pos + open.length;
    const cap = Math.min(text.length, pos + MAX_HARNESS_TAG_CHARS);
    const closeAt = text.indexOf(close, bodyStart);
    if (closeAt < 0 || closeAt + close.length > cap) return null;
    const afterClose = closeAt + close.length;
    const end = lineEndAt(text, afterClose);
    const tail = stripCr(text.slice(afterClose, end));
    if (tail.trim().length === 0) {
      return { end: consumeBlankLines(text, end), kind: 'claude_harness_tag' };
    }
    let nextPos = afterClose;
    while (nextPos < end && (text[nextPos] === ' ' || text[nextPos] === '\t')) nextPos++;
    if (text[nextPos] === '<' && CLAUDE_HARNESS_TAGS.some((t) => text.startsWith('<' + t + '>', nextPos))) {
      return { end: nextPos, kind: 'claude_harness_tag' };
    }
    return null;
  }
  return null;
}

/**
 * Layer 2: locate contiguous byte-0 trusted-preamble exclusion spans on a
 * single turn. Stops immediately at the first non-preamble or malformed block.
 * Returns [] when nothing matches.
 */
export interface EnvelopeScrubOpts {
  /** Keep Sender (untrusted metadata) blocks so group/room third-party speakers never collapse into the owner. */
  preserveGroupSender?: boolean;
}

export function findEnvelopeExclusionSpans(text: string, opts?: EnvelopeScrubOpts): ExclusionSpan[] {
  if (!text) return [];
  const spans: ExclusionSpan[] = [];
  let probe = 0;
  while (probe < text.length) {
    const end = lineEndAt(text, probe);
    if (stripCr(text.slice(probe, end)).trim().length > 0) break;
    probe = end < text.length ? end + 1 : end;
  }
  let pos = probe;
  let preserveSender = opts?.preserveGroupSender === true;
  while (pos < text.length) {
    const fenced = matchFencedEnvelopeAt(text, pos);
    if (fenced) {
      if (fenced.isGroupChat) preserveSender = true;
      if (fenced.kind === 'openclaw_sender' && preserveSender) break;
      const spanStart = spans.length === 0 && probe > 0 ? 0 : pos;
      spans.push({ start: spanStart, end: fenced.end, kind: fenced.kind });
      pos = fenced.end;
      continue;
    }
    const match =
      matchMediaAttachedAt(text, pos) ??
      matchImageBoilerplateAt(text, pos) ??
      matchPostCompactionAt(text, pos) ??
      matchClaudeHarnessTagAt(text, pos);
    if (!match || match.end <= pos) break;
    const spanStart = spans.length === 0 && probe > 0 ? 0 : pos;
    spans.push({ start: spanStart, end: match.end, kind: match.kind });
    pos = match.end;
  }
  return spans;
}

/** Remove sorted non-overlapping exclusion spans from text. Returns exact input on empty spans. */
export function applyExclusionSpans(text: string, spans: readonly ExclusionSpan[]): string {
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const s of spans) {
    const start = Math.max(cursor, Math.min(text.length, s.start));
    const end = Math.max(start, Math.min(text.length, s.end));
    if (start > cursor) out += text.slice(cursor, start);
    cursor = end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

/**
 * Project complete-turn exclusion spans onto a split piece slice starting at
 * sliceStart in the complete turn. Byte-identical on zero overlap.
 */
export function projectSpansOntoSlice(
  sliceText: string,
  sliceStart: number,
  spans: readonly ExclusionSpan[],
): string {
  if (spans.length === 0 || sliceText.length === 0) return sliceText;
  const sliceEnd = sliceStart + sliceText.length;
  const local: ExclusionSpan[] = [];
  for (const s of spans) {
    if (s.end <= sliceStart || s.start >= sliceEnd) continue;
    local.push({
      start: Math.max(0, s.start - sliceStart),
      end: Math.min(sliceText.length, s.end - sliceStart),
      kind: s.kind,
    });
  }
  if (local.length === 0) return sliceText;
  return applyExclusionSpans(sliceText, local);
}

/** Strip contiguous byte-0 trusted preamble spans from a single turn. Byte-identical on 0 matches. */
export function stripAgentPreamble(text: string, opts?: EnvelopeScrubOpts): PreambleStripResult {
  const spans = findEnvelopeExclusionSpans(text, opts);
  if (spans.length === 0) return { text, spans, strippedBytes: 0 };
  const stripped = applyExclusionSpans(text, spans);
  const strippedBytes = Buffer.byteLength(text, 'utf8') - Buffer.byteLength(stripped, 'utf8');
  return { text: stripped, spans, strippedBytes: Math.max(0, strippedBytes) };
}

// ---------------------------------------------------------------------------
// Layer 3 — Whole-turn noise gate & trusted-assistant boilerplate
// ---------------------------------------------------------------------------

const HEARTBEAT_SENTINEL_RE = /^(?:HEARTBEAT_OK|NO_REPLY)[.!\s]*$/i;
const STANDALONE_CURRENT_TIME_RE =
  /^Current time:\s*(?:[A-Za-z]{3,9},?\s+)?(?:[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{4}-\d{2}-\d{2})(?:[\sT,–—-]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?(?:\s*\(?[A-Za-z]{2,5}(?:[+-]\d{1,2}(?::\d{2})?)?\)?)?(?:\s*\([A-Za-z0-9_+-]+\/[A-Za-z0-9_+-]+\))?)?\.?\s*$/i;
const OPENCLAW_SYSTEM_NOTICE_RE =
  /^System:\s*\[\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\s+[A-Za-z0-9_/+:-]{1,16})?)?\]\s*(?:Slack message edited(?:\s+in\s+(?:channel\s+)?[#@]?[A-Za-z0-9_.-]+)?|Gateway restart(?:\s+(?:scheduled|complete|completed|finished|triggered|pending)(?:\s+in\s+\d+\s*(?:ms|s|m))?)?|Exec (?:failed|completed)\s*\([^)\n]{1,120}\)(?:\s*::\s*(?:exit\s+-?\d+|code\s+-?\d+|signal\s+[A-Z0-9_-]+|timed?\s*out|ok|done|error|killed))?)\.?\s*$/;
const PRE_COMPACTION_FLUSH_RE =
  /^Pre-compaction memory flush[.!:\s]*(?:[^\n]{0,420}\bNO_REPLY[.!?"'\s]*(?:\nCurrent time:\s*[^\n]{1,120})?|(?:\s*Store durable memories now[^\n]{0,240}\.?))$/i;

const ASSISTANT_BOILERPLATE_CLAUSE_RE = new RegExp(
  '^(?:' +
    "(?:got it|noted|understood|sounds good|sure(?: thing)?|of course|no problem|you(?:'| a)?re welcome|happy to help|glad to help|done|all set|will do|perfect|great|okay|ok)" +
    "|(?:i(?:'| ha)?ve (?:updated|noted|saved|recorded|done) (?:that|this|it)(?: for you)?)" +
    "|(?:(?:please )?let me know if (?:you need|there(?:'| i)?s) anything else(?: i can help(?: you)? with)?)" +
    '|(?:is there anything else i can help(?: you)? with)' +
    '|(?:feel free to (?:ask|reach out|let me know)(?: if you (?:have|need) any(?: other)? questions?)?)' +
    '|(?:how can i help(?: you)?(?: today)?)' +
    "|(?:i(?:'| a)?m here (?:if|whenever) you need(?: anything else| help)?)" +
    ')[.!?,;:\\s]*$',
  'i',
);

function isAssistantBoilerplate(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed.length > MAX_ASSISTANT_BOILERPLATE_CHARS) return false;
  if (/\d|https?:\/\/|[$€£¥]/.test(trimmed)) return false;
  if (trimmed.includes('\n\n')) return false;
  const clauses = trimmed
    .split(/(?<=[.!?])\s+|\n+/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length === 0 || clauses.length > 3) return false;
  return clauses.every((c) => ASSISTANT_BOILERPLATE_CLAUSE_RE.test(c));
}

// ---------------------------------------------------------------------------
// Layer 4 — Multi-signal agent tool-capability meta-talk filter (>= 2 groups)
// ---------------------------------------------------------------------------

const META_GROUP_A: readonly RegExp[] = [
  /\b(?:i|my|me|assistant|agent)\b[^.!?\n]{0,60}\bin this (?:session|chat|context)\b/i,
  /\bin this (?:session|chat|context)\b[^.!?\n]{0,60}\b(?:i|my|me|callable|tool registry|assistant|agent)\b/i,
  /\bmy (?:live |current )?callable tool registry\b/i,
  /\btools? i (?:currently )?have access to\b/i,
  /\bi (?:do not|don't) (?:currently )?see\b[^.!?\n]{0,60}\btools?\b/i,
  /\b(?:in|for) (?:this|the current) (?:chat|session|context)\b[^.!?\n]{0,60}\b(?:gbrain|memory|mcp|plugin)\s+(?:tools?|verbs?|hooks?)\b[^.!?\n]{0,40}\b(?:are|is) not\b/i,
  /\b(?:gbrain|openclaw)[-_](?:context|skill|turn|mem0)\b[^.!?\n]{0,60}\bin this (?:session|chat|context)\b/i,
  /\b(?:memory_(?:search|get|add|update|delete|list)|gbrain[_ ](?:query|search|remember|put_page|get_page|extract_facts))\b[^.!?\n]{0,40}\bin this (?:session|chat|context)\b/i,
];

const SUBSTANTIVE_CLAUSE_BREAK_RE =
  /(?:,\s*(?:so|but|however|therefore|meaning|which means)\b|;\s*|\b(?:we agreed|we decided|decided to|approved|launch|ship|moves? to|owns? pricing|deadline|budget)\b)/i;

const META_GROUP_B: readonly RegExp[] = [
  /\b(?:tools?|verbs?|hooks?|plugins?|mcp)\b[^.!?\n]{0,35}\b(?:are|is) (?:not |currently )?(?:exposed|available|accessible|registered|wired|loaded)\b/i,
  /\b(?:plugin|engine|hook) (?:does not|doesn't|failed to|cannot) (?:expose|provide|register|load)\b/i,
  /\b(?:gbrain|openclaw)[-_](?:context|skill|turn|mem0)\b[^.!?\n]{0,40}\b(?:not (?:exposed|available|loaded|wired)|does not expose|doesn't expose)\b/i,
  /\b(?:do not|don't|cannot) (?:have access to|access|call|invoke)\b[^.!?\n]{0,40}\b(?:gbrain|memory|mcp) tools?\b/i,
];

const META_GROUP_C: readonly RegExp[] = [
  /\b(?:memory_(?:search|get|add|update|delete|list)|gbrain[_ ](?:query|search|remember|put_page|get_page|extract_facts))\b[^.!?\n]{0,30}\b(?:tools?|verbs?|is|are|not)\b/i,
  /\bworkspace memory files?\b/i,
  /\bmemory wiki\b[^.!?\n]{0,40}\bcapabilit(?:y|ies)\b/i,
  /\b(?:mcp|memory) tools?\b[^.!?\n]{0,40}\b(?:in this session|tool registry|available|exposed)\b/i,
];

/**
 * Layer 4: pure deterministic multi-group scorer requiring Group A (ephemeral
 * session / self-referential frame) PLUS at least one orthogonal tool/plugin
 * exposure or memory/MCP self-reference group (B or C), so third-person
 * infrastructure/ops facts naming MCP or gbrain tools are never dropped.
 */
export function isAgentMetaTalk(text: string): boolean {
  if (!text || text.trim().length < 12) return false;
  if (SUBSTANTIVE_CLAUSE_BREAK_RE.test(text)) return false;
  if (!META_GROUP_A.some((rx) => rx.test(text))) return false;
  return META_GROUP_B.some((rx) => rx.test(text)) || META_GROUP_C.some((rx) => rx.test(text));
}

/**
 * Pre-extract Layer 4 gate (trusted assistant provenance ONLY): true only when
 * EVERY non-empty sentence (including short concrete decisions like "Ship May 5.")
 * is either generic assistant boilerplate or matches a strict Layer 4 meta group.
 */
function isPureAssistantMetaTalk(trimmed: string): boolean {
  if (!isAgentMetaTalk(trimmed)) return false;
  const sentences = trimmed
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (sentences.length === 0) return false;
  return sentences.every((s) => {
    if (isAssistantBoilerplate(s)) return true;
    if (SUBSTANTIVE_CLAUSE_BREAK_RE.test(s)) return false;
    return META_GROUP_B.some((rx) => rx.test(s)) || META_GROUP_C.some((rx) => rx.test(s));
  });
}

/**
 * Classify one complete turn across Layers 2, 3, and (when trustedAssistant is
 * true) pre-extract Layer 4. Never mutates archival text.
 */
export function classifyNoiseTurn(
  text: string,
  opts?: { trustedAssistant?: boolean; preserveGroupSender?: boolean },
): TurnClassification {
  const pre = stripAgentPreamble(text, opts?.preserveGroupSender ? { preserveGroupSender: true } : undefined);
  const trimmed = pre.text.trim();
  const hasSurvivingText = trimmed.length > 0;
  if (!hasSurvivingText) {
    return {
      noise: true,
      reason: 'empty_after_preamble',
      spans: pre.spans,
      scrubbed: pre.text,
      hasSurvivingText: false,
    };
  }
  if (HEARTBEAT_SENTINEL_RE.test(trimmed)) {
    return { noise: true, reason: 'heartbeat_sentinel', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
  }
  if (trimmed.length <= MAX_PRE_COMPACTION_FLUSH_CHARS && !trimmed.includes('\n\n') && PRE_COMPACTION_FLUSH_RE.test(trimmed)) {
    return { noise: true, reason: 'pre_compaction_flush', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
  }
  if (!trimmed.includes('\n') && STANDALONE_CURRENT_TIME_RE.test(trimmed)) {
    return { noise: true, reason: 'standalone_current_time', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
  }
  if (!trimmed.includes('\n') && OPENCLAW_SYSTEM_NOTICE_RE.test(trimmed)) {
    return { noise: true, reason: 'openclaw_system_notice', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
  }
  if (opts?.trustedAssistant === true) {
    if (isAssistantBoilerplate(trimmed)) {
      return { noise: true, reason: 'assistant_boilerplate', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
    }
    if (isPureAssistantMetaTalk(trimmed)) {
      return { noise: true, reason: 'assistant_meta_talk', spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
    }
  }
  return { noise: false, reason: null, spans: pre.spans, scrubbed: pre.text, hasSurvivingText };
}

export interface ArchiveTurnScrubOpts {
  harness?: string;
  preserveGroupSender?: boolean;
}

export interface ArchiveTurnScrubResult {
  /** Scrubbed text (byte-identical original when nothing matched). */
  text: string;
  stripped: boolean;
  hasSurvivingText: boolean;
}

const ARCHIVE_XML_WRAPPER_TAGS: readonly string[] = [
  'custom_user_instructions',
  'system-reminder',
  'environment_details',
  'user_instructions',
  'available_skills',
  'local-command-stdout',
  'local-command-stderr',
  'command-name',
  'command-message',
  'command-args',
];

const MAX_ARCHIVE_XML_WRAPPER_CHARS = 256 * 1024;
const CLAUDE_PLACEHOLDER_LINE_RE = /^\[(?:tool:\s*[^\r\n\]]+|tool result|thinking|image)\]$/;
const GEMINI_OAUTH_BANNER_LINE_RE = /^(?:Loaded cached credentials\.?|Cached credentials are loaded\.?|Logged in (?:with|as) Google\b[^\n]*|Authenticated (?:with|via) (?:Google|OAuth|Gemini API|Vertex AI)\b[^\n]*|Opening authentication page in your browser\b[^\n]*|Waiting for authentication\.{0,3}|Authentication (?:complete|succeeded|successful)\.?|YOLO mode is enabled\b[^\n]*|Data collection is disabled\.?|Using Gemini Code Assist\b[^\n]*|MCP STDERR \([^)]+\):[^\n]*|\[MCP\s+(?:STDERR|INFO|WARN)\b[^\]]*\][^\n]*)$/i;
const GEMINI_OAUTH_PROMPT_RE = /^Please visit the following URL to authorize\b[^\n]*$/i;
const GEMINI_OAUTH_URL_RE = /^https:\/\/accounts\.google\.com\/o\/oauth2\/\S+$/i;
const GEMINI_OAUTH_CODE_PROMPT_RE = /^Enter the authorization code:?\s*$/i;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;

/**
 * Find `closeTag` finishing a line outside Markdown fenced code blocks within `[start, cap)`.
 * Returns `{ closeAt, closeLineEnd }`, or `{ closeAt: -1, exhausted }` where `exhausted` means
 * no matching close exists anywhere to the end of `text` (safe to cache for O(N) scanning).
 */
function findCloseTagOutsideFences(
  text: string,
  start: number,
  cap: number,
  closeTag: string,
): { closeAt: number; closeLineEnd: number; exhausted: boolean } {
  let cursor = start;
  let innerFenceChar = '';
  let innerFenceLen = 0;
  // Check remainder of the opening line first (single-line <tag>...</tag>).
  const firstLineEnd = lineEndAt(text, start);
  const firstHit = text.indexOf(closeTag, start);
  if (firstHit < 0) return { closeAt: -1, closeLineEnd: -1, exhausted: true };
  if (firstHit >= start && firstHit + closeTag.length <= Math.min(cap, firstLineEnd)) {
    const trailing = stripCr(text.slice(firstHit + closeTag.length, firstLineEnd)).trim();
    if (trailing.length === 0) return { closeAt: firstHit, closeLineEnd: firstLineEnd, exhausted: false };
  }
  cursor = firstLineEnd < text.length ? firstLineEnd + 1 : text.length;
  while (cursor < cap) {
    const le = lineEndAt(text, cursor);
    const rawLine = stripCr(text.slice(cursor, le));
    const fm = FENCE_OPEN_RE.exec(rawLine);
    if (fm) {
      const marker = fm[1]!;
      if (innerFenceLen === 0) {
        innerFenceChar = marker[0]!;
        innerFenceLen = marker.length;
      } else if (marker[0] === innerFenceChar && marker.length >= innerFenceLen && rawLine.trim().length === marker.length) {
        innerFenceChar = '';
        innerFenceLen = 0;
      }
    } else if (innerFenceLen === 0) {
      const idx = rawLine.indexOf(closeTag);
      if (idx >= 0) {
        const abs = cursor + idx;
        if (abs + closeTag.length <= cap && rawLine.slice(idx + closeTag.length).trim().length === 0) {
          return { closeAt: abs, closeLineEnd: le, exhausted: false };
        }
      }
    }
    cursor = le < text.length ? le + 1 : text.length;
  }
  return { closeAt: -1, closeLineEnd: -1, exhausted: false };
}

function stripArchiveXmlWrappers(text: string): { text: string; stripped: boolean } {
  if (!text.includes('<')) return { text, stripped: false };
  let out = '';
  let pos = 0;
  let stripped = false;
  let fenceChar = '';
  let fenceLen = 0;
  // Cache tags known to have no closing tag anywhere remaining in text (keeps scan O(N) on hostile input).
  const missingCloseFrom = new Map<string, number>();

  while (pos < text.length) {
    const lineEnd = lineEndAt(text, pos);
    const nextLine = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const rawLine = stripCr(text.slice(pos, lineEnd));
    const fm = FENCE_OPEN_RE.exec(rawLine);
    if (fm) {
      const marker = fm[1]!;
      if (fenceLen === 0) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && rawLine.trim().length === marker.length) {
        fenceChar = '';
        fenceLen = 0;
      }
      out += text.slice(pos, nextLine);
      pos = nextLine;
      continue;
    }
    if (fenceLen > 0) {
      out += text.slice(pos, nextLine);
      pos = nextLine;
      continue;
    }

    // Match harness XML wrappers ONLY when anchored as whole blocks at line start (never mid-sentence prose).
    let ws = pos;
    while (ws < lineEnd && (text[ws] === ' ' || text[ws] === '\t')) ws++;
    if (ws < lineEnd && text[ws] === '<') {
      let matchedEnd = -1;
      for (const tag of ARCHIVE_XML_WRAPPER_TAGS) {
        const prefix = '<' + tag;
        if (!text.startsWith(prefix, ws)) continue;
        const afterName = ws + prefix.length;
        const nextCh = text[afterName];
        if (nextCh !== '>' && nextCh !== ' ' && nextCh !== '\t' && nextCh !== '\n') continue;
        const openLimit = Math.min(text.length, afterName + 257);
        const relOpen = text.slice(afterName, openLimit).indexOf('>');
        if (relOpen < 0) continue;
        const openEnd = afterName + relOpen;
        const missFrom = missingCloseFrom.get(tag);
        if (missFrom !== undefined && openEnd + 1 >= missFrom) continue;
        const closeTag = '</' + tag + '>';
        const cap = Math.min(text.length, openEnd + 1 + MAX_ARCHIVE_XML_WRAPPER_CHARS);
        const found = findCloseTagOutsideFences(text, openEnd + 1, cap, closeTag);
        if (found.closeAt < 0) {
          if (found.exhausted) missingCloseFrom.set(tag, openEnd + 1);
          continue;
        }
        matchedEnd = found.closeLineEnd < text.length ? found.closeLineEnd + 1 : found.closeLineEnd;
        break;
      }
      if (matchedEnd > pos) {
        stripped = true;
        pos = matchedEnd;
        continue;
      }
    }

    out += text.slice(pos, nextLine);
    pos = nextLine;
  }

  return stripped ? { text: out, stripped: true } : { text, stripped: false };
}

function stripArchiveScaffoldingLines(
  text: string,
  opts?: { stripClaudePlaceholders: boolean; stripGeminiBanners: boolean },
): { text: string; stripped: boolean } {
  if (!opts?.stripClaudePlaceholders && !opts?.stripGeminiBanners) return { text, stripped: false };
  const lines = text.split('\n');
  const kept: string[] = [];
  let stripped = false;
  let fenceChar = '';
  let fenceLen = 0;
  let expectingOauthUrl = false;
  let expectingOauthCode = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const clean = stripCr(raw);
    const trimmed = clean.trim();
    const fm = FENCE_OPEN_RE.exec(clean);
    if (fm) {
      const marker = fm[1]!;
      if (fenceLen === 0) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.length === marker.length) {
        fenceChar = '';
        fenceLen = 0;
      }
      expectingOauthUrl = false;
      expectingOauthCode = false;
      kept.push(raw);
      continue;
    }
    if (fenceLen > 0) {
      kept.push(raw);
      continue;
    }

    if (opts.stripClaudePlaceholders && CLAUDE_PLACEHOLDER_LINE_RE.test(trimmed)) {
      stripped = true;
      continue;
    }

    if (opts.stripGeminiBanners) {
      if (expectingOauthUrl && GEMINI_OAUTH_URL_RE.test(trimmed)) {
        stripped = true;
        expectingOauthUrl = false;
        expectingOauthCode = true;
        continue;
      }
      if (expectingOauthCode && GEMINI_OAUTH_CODE_PROMPT_RE.test(trimmed)) {
        stripped = true;
        expectingOauthCode = false;
        continue;
      }
      if (GEMINI_OAUTH_PROMPT_RE.test(trimmed)) {
        stripped = true;
        expectingOauthUrl = true;
        expectingOauthCode = false;
        continue;
      }
      if (GEMINI_OAUTH_BANNER_LINE_RE.test(trimmed)) {
        stripped = true;
        expectingOauthUrl = false;
        expectingOauthCode = false;
        continue;
      }
      if (trimmed.length > 0) {
        expectingOauthUrl = false;
        expectingOauthCode = false;
      }
    }

    kept.push(raw);
  }

  return stripped ? { text: kept.join('\n'), stripped: true } : { text, stripped: false };
}

/**
 * Single archive-lane turn scrubber (GST-6366, A1): strips Layer-2 preambles,
 * exact XML harness wrappers, Claude standalone tool/thinking/image placeholders,
 * and Gemini CLI OAuth/startup banners. Runs post-ids / post-redactSession in
 * archive-day.ts only when facts.agent_noise_scrubber === 'on'. Never bumps
 * AGENT_NOISE_SCRUBBER_RULES_VERSION and leaves clean text byte-identical.
 */
export function scrubArchiveTurn(text: string, opts?: ArchiveTurnScrubOpts): ArchiveTurnScrubResult {
  if (!text) return { text, stripped: false, hasSurvivingText: false };
  const pre = stripAgentPreamble(text, opts?.preserveGroupSender ? { preserveGroupSender: true } : undefined);
  let cur = pre.text;
  let stripped = pre.spans.length > 0;

  const xml = stripArchiveXmlWrappers(cur);
  if (xml.stripped) {
    cur = xml.text;
    stripped = true;
  }

  const stripGeminiBanners = !opts?.harness || opts.harness === 'gemini-cli';
  const lineRes = stripArchiveScaffoldingLines(cur, { stripClaudePlaceholders: true, stripGeminiBanners });
  if (lineRes.stripped) {
    cur = lineRes.text;
    stripped = true;
  }

  if (!stripped) {
    return { text, stripped: false, hasSurvivingText: text.trim().length > 0 };
  }

  const cleaned = cur.replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, stripped: true, hasSurvivingText: cleaned.length > 0 };
}

