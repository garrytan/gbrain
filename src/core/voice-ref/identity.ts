import { createHash } from 'node:crypto';

export const VOICE_REF_PREFIX = 'voice:v1:';
export const VOICE_REF_RE = /^voice:v1:[a-f0-9]{64}$/;
export const VOICE_REF_RAW_SOURCE = 'voice-ref:v1';
export const VOICE_TURN_ID_RE = /^[^\s\u0000-\u001f\u007f\u2028\u2029]{1,128}$/;

const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const OPAQUE_ID_RE = /^[^\s\u0000-\u001f\u007f\u2028\u2029:/?#\\]{1,128}$/;
const DISALLOWED_CHANNELS = new Set(['__proto__', 'constructor', 'prototype']);
const IDENTITY_FIELD_ORDER = ['channel', 'chat_id', 'topic_id', 'message_id'] as const;

export type VoiceIdentityField = typeof IDENTITY_FIELD_ORDER[number];

/**
 * Exact platform-verified originating-event identity for an external voice turn.
 * Never inferred from timestamps, transcript text, or fuzzy matching.
 */
export interface VoiceOriginatingEvent {
  channel: string;
  chat_id: string;
  topic_id?: string | null;
  message_id: string;
}

export interface ExtractedVoiceIdentity {
  voiceRef: string;
  originatingEvent?: VoiceOriginatingEvent;
  channel?: string;
  identityFields: VoiceIdentityField[];
}

export type VoiceIdentityExtraction =
  | { status: 'absent' }
  | { status: 'partial'; presentFields: VoiceIdentityField[] }
  | { status: 'invalid'; reason: string }
  | { status: 'conflict'; reason: string; conflictedVoiceRefs?: string[] }
  | { status: 'ok'; value: ExtractedVoiceIdentity };

export function isVoiceRef(value: unknown): value is string {
  return typeof value === 'string' && VOICE_REF_RE.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseOpaqueId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    const str = String(value);
    return OPAQUE_ID_RE.test(str) ? str : null;
  }
  if (typeof value !== 'string') return null;
  if (!OPAQUE_ID_RE.test(value)) return null;
  return value;
}

function parseChannel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  if (!CHANNEL_RE.test(lower) || DISALLOWED_CHANNELS.has(lower)) return null;
  return lower;
}

type AliasIdResolution =
  | { state: 'absent' }
  | { state: 'ok'; value: string }
  | { state: 'invalid' }
  | { state: 'conflict'; values: [string, string] };

function resolveOpaqueAliasPair(snake: unknown, camel: unknown): AliasIdResolution {
  const hasSnake = snake !== undefined && snake !== null;
  const hasCamel = camel !== undefined && camel !== null;
  if (!hasSnake && !hasCamel) return { state: 'absent' };

  const parsedSnake = hasSnake ? parseOpaqueId(snake) : null;
  const parsedCamel = hasCamel ? parseOpaqueId(camel) : null;

  if (hasSnake && parsedSnake === null) return { state: 'invalid' };
  if (hasCamel && parsedCamel === null) return { state: 'invalid' };
  if (hasSnake && hasCamel && parsedSnake !== parsedCamel) {
    return { state: 'conflict', values: [parsedSnake!, parsedCamel!] };
  }

  return { state: 'ok', value: (parsedSnake ?? parsedCamel)! };
}

type DetailedOriginParse =
  | { status: 'ok'; value: VoiceOriginatingEvent }
  | { status: 'partial'; presentFields: VoiceIdentityField[] }
  | { status: 'conflict'; reason: string; conflictedVoiceRefs?: string[] }
  | { status: 'invalid'; reason: string };

function parseOriginatingEventDetailed(raw: unknown): DetailedOriginParse {
  const rec = asRecord(raw);
  if (!rec) return { status: 'invalid', reason: 'invalid_originating_event' };

  const hasChannel = rec.channel !== undefined && rec.channel !== null;
  const channel = hasChannel ? parseChannel(rec.channel) : null;
  const chat = resolveOpaqueAliasPair(rec.chat_id, rec.chatId);
  const topic = resolveOpaqueAliasPair(rec.topic_id, rec.topicId);
  const msg = resolveOpaqueAliasPair(rec.message_id, rec.messageId);

  if (chat.state === 'conflict' || topic.state === 'conflict' || msg.state === 'conflict') {
    const candidateRefs = new Set<string>();
    if (
      channel !== null &&
      chat.state !== 'invalid' && chat.state !== 'absent' &&
      msg.state !== 'invalid' && msg.state !== 'absent' &&
      topic.state !== 'invalid'
    ) {
      const chatVals = chat.state === 'conflict' ? chat.values : [chat.value];
      const topicVals: Array<string | undefined> = topic.state === 'conflict' ? topic.values : topic.state === 'ok' ? [topic.value] : [undefined];
      const msgVals = msg.state === 'conflict' ? msg.values : [msg.value];
      for (const c of chatVals) {
        for (const t of topicVals) {
          for (const m of msgVals) {
            candidateRefs.add(makeVoiceRef(t !== undefined ? { channel, chat_id: c, topic_id: t, message_id: m } : { channel, chat_id: c, message_id: m }));
          }
        }
      }
    }
    const sorted = [...candidateRefs].sort();
    return {
      status: 'conflict',
      reason: 'conflicting_originating_event_aliases',
      ...(sorted.length > 0 ? { conflictedVoiceRefs: sorted } : {}),
    };
  }
  if ((hasChannel && channel === null) || chat.state === 'invalid' || topic.state === 'invalid' || msg.state === 'invalid') {
    return { status: 'invalid', reason: 'invalid_originating_event' };
  }

  const presentFields: VoiceIdentityField[] = [];
  if (channel !== null) presentFields.push('channel');
  if (chat.state === 'ok') presentFields.push('chat_id');
  if (topic.state === 'ok') presentFields.push('topic_id');
  if (msg.state === 'ok') presentFields.push('message_id');

  if (channel === null || chat.state !== 'ok' || msg.state !== 'ok') {
    if (presentFields.length > 0) {
      return { status: 'partial', presentFields };
    }
    return { status: 'invalid', reason: 'invalid_originating_event' };
  }

  return {
    status: 'ok',
    value: topic.state === 'ok'
      ? { channel, chat_id: chat.value, topic_id: topic.value, message_id: msg.value }
      : { channel, chat_id: chat.value, message_id: msg.value },
  };
}

export function parseVoiceOriginatingEvent(raw: unknown): VoiceOriginatingEvent | null {
  const res = parseOriginatingEventDetailed(raw);
  return res.status === 'ok' ? res.value : null;
}

export function voiceOriginIdentityFields(origin: VoiceOriginatingEvent): VoiceIdentityField[] {
  return origin.topic_id !== undefined && origin.topic_id !== null
    ? ['channel', 'chat_id', 'topic_id', 'message_id']
    : ['channel', 'chat_id', 'message_id'];
}

/**
 * Derive the canonical opaque `voice:v1:<sha256>` reference from an exact verified
 * originating event. Throws if any required field is missing or malformed.
 */
export function makeVoiceRef(origin: VoiceOriginatingEvent): string {
  const parsed = parseVoiceOriginatingEvent(origin);
  if (!parsed) {
    throw new Error('voice_ref requires exact valid { channel, chat_id, message_id } (and optional valid topic_id)');
  }
  const canonical = JSON.stringify({
    v: 1,
    channel: parsed.channel,
    chat_id: parsed.chat_id,
    topic_id: parsed.topic_id ?? null,
    message_id: parsed.message_id,
  });
  return VOICE_REF_PREFIX + createHash('sha256').update(canonical).digest('hex');
}

function readCandidateOrigins(source: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const key of ['originatingEvent', 'originating_event', 'voiceOrigin', 'voice_origin']) {
    if (source[key] !== undefined && source[key] !== null) out.push(source[key]);
  }
  return out;
}

function readCandidateVoiceRefs(source: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const key of ['voiceRef', 'voice_ref']) {
    if (source[key] !== undefined && source[key] !== null) out.push(source[key]);
  }
  return out;
}

/**
 * Inspect explicit structured originating-event / voice_ref metadata on one or more
 * source objects (for example a message and its enclosing entry or __openclaw block).
 * Never inspects free-text bodies or timestamps; fails closed on partial or conflicting fields.
 */
export function extractExplicitVoiceIdentity(...sources: Array<Record<string, unknown> | null | undefined>): VoiceIdentityExtraction {
  const origins: VoiceOriginatingEvent[] = [];
  const rawRefs: string[] = [];
  const conflictRefs = new Set<string>();
  let sawPartialFields: VoiceIdentityField[] | null = null;
  let sawInvalid: string | null = null;
  let sawConflict: string | null = null;

  for (const src of sources) {
    if (!src) continue;
    const nested = asRecord(src.__openclaw);
    for (const candidate of [src, nested]) {
      if (!candidate) continue;

      for (const rawOrigin of readCandidateOrigins(candidate)) {
        const detailed = parseOriginatingEventDetailed(rawOrigin);
        if (detailed.status === 'ok') {
          origins.push(detailed.value);
        } else if (detailed.status === 'conflict') {
          sawConflict = detailed.reason;
          for (const ref of detailed.conflictedVoiceRefs ?? []) conflictRefs.add(ref);
        } else if (detailed.status === 'partial') {
          sawPartialFields = detailed.presentFields;
        } else {
          sawInvalid = detailed.reason;
        }
      }

      for (const rawRef of readCandidateVoiceRefs(candidate)) {
        if (isVoiceRef(rawRef)) {
          rawRefs.push(rawRef);
        } else {
          sawInvalid = 'invalid_voice_ref';
        }
      }
    }
  }

  const derivedRefs = new Set<string>(conflictRefs);
  for (const origin of origins) derivedRefs.add(makeVoiceRef(origin));
  for (const ref of rawRefs) derivedRefs.add(ref);
  const sortedRefs = [...derivedRefs].sort();

  if (sawConflict) {
    return {
      status: 'conflict',
      reason: sawConflict,
      ...(sortedRefs.length > 0 ? { conflictedVoiceRefs: sortedRefs } : {}),
    };
  }

  if (derivedRefs.size > 1) {
    return {
      status: 'conflict',
      reason: 'conflicting_voice_identity',
      conflictedVoiceRefs: sortedRefs,
    };
  }
  if (derivedRefs.size === 1) {
    if (sawInvalid || sawPartialFields) {
      return {
        status: 'conflict',
        reason: sawInvalid ?? 'partial_alongside_voice_ref',
        conflictedVoiceRefs: sortedRefs,
      };
    }
    const [voiceRef] = derivedRefs;
    const primaryOrigin = origins[0];
    return {
      status: 'ok',
      value: {
        voiceRef: voiceRef!,
        ...(primaryOrigin ? { originatingEvent: primaryOrigin, channel: primaryOrigin.channel } : {}),
        identityFields: primaryOrigin ? voiceOriginIdentityFields(primaryOrigin) : [],
      },
    };
  }
  if (sawInvalid) {
    return { status: 'invalid', reason: sawInvalid };
  }
  if (sawPartialFields) {
    return { status: 'partial', presentFields: sawPartialFields };
  }
  return { status: 'absent' };
}
