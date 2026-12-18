import { createHash } from 'node:crypto';

export const VOICE_REF_PREFIX = 'voice:v1:';
export const VOICE_REF_RE = /^voice:v1:[a-f0-9]{64}$/;
export const VOICE_REF_RAW_SOURCE = 'voice-ref:v1';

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
  | { status: 'conflict'; reason: string }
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

function presentIdentityFields(raw: Record<string, unknown>): VoiceIdentityField[] {
  const fields: VoiceIdentityField[] = [];
  if (raw.channel !== undefined && raw.channel !== null && raw.channel !== '') fields.push('channel');
  if ((raw.chat_id ?? raw.chatId) !== undefined && (raw.chat_id ?? raw.chatId) !== null && (raw.chat_id ?? raw.chatId) !== '') {
    fields.push('chat_id');
  }
  if ((raw.topic_id ?? raw.topicId) !== undefined && (raw.topic_id ?? raw.topicId) !== null && (raw.topic_id ?? raw.topicId) !== '') {
    fields.push('topic_id');
  }
  if ((raw.message_id ?? raw.messageId) !== undefined && (raw.message_id ?? raw.messageId) !== null && (raw.message_id ?? raw.messageId) !== '') {
    fields.push('message_id');
  }
  return fields;
}

export function parseVoiceOriginatingEvent(raw: unknown): VoiceOriginatingEvent | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const channel = parseChannel(rec.channel);
  const rawChat = rec.chat_id !== undefined ? rec.chat_id : rec.chatId;
  const rawTopic = rec.topic_id !== undefined ? rec.topic_id : rec.topicId;
  const rawMsg = rec.message_id !== undefined ? rec.message_id : rec.messageId;

  const chat_id = parseOpaqueId(rawChat);
  const message_id = parseOpaqueId(rawMsg);
  if (!channel || !chat_id || !message_id) return null;

  let topic_id: string | null = null;
  if (rawTopic !== undefined && rawTopic !== null) {
    const parsedTopic = parseOpaqueId(rawTopic);
    if (!parsedTopic) return null;
    topic_id = parsedTopic;
  }

  return topic_id === null
    ? { channel, chat_id, message_id }
    : { channel, chat_id, topic_id, message_id };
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

function readCandidateOrigin(source: Record<string, unknown>): unknown {
  for (const key of ['originatingEvent', 'originating_event', 'voiceOrigin', 'voice_origin']) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

function readCandidateVoiceRef(source: Record<string, unknown>): unknown {
  for (const key of ['voiceRef', 'voice_ref']) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

/**
 * Inspect explicit structured originating-event / voice_ref metadata on one or more
 * source objects (for example a message and its enclosing entry or __openclaw block).
 * Never inspects free-text bodies or timestamps; fails closed on partial or conflicting fields.
 */
export function extractExplicitVoiceIdentity(...sources: Array<Record<string, unknown> | null | undefined>): VoiceIdentityExtraction {
  const origins: VoiceOriginatingEvent[] = [];
  const rawRefs: string[] = [];
  let sawPartialFields: VoiceIdentityField[] | null = null;
  let sawInvalid: string | null = null;

  for (const src of sources) {
    if (!src) continue;
    const nested = asRecord(src.__openclaw);
    for (const candidate of [src, nested]) {
      if (!candidate) continue;

      const rawOrigin = readCandidateOrigin(candidate);
      if (rawOrigin !== undefined) {
        const parsed = parseVoiceOriginatingEvent(rawOrigin);
        if (parsed) {
          origins.push(parsed);
        } else {
          const rec = asRecord(rawOrigin);
          const fields = rec ? presentIdentityFields(rec) : [];
          if (fields.length > 0 && fields.length < 3) {
            sawPartialFields = fields;
          } else {
            sawInvalid = 'invalid_originating_event';
          }
        }
      }

      const rawRef = readCandidateVoiceRef(candidate);
      if (rawRef !== undefined) {
        if (isVoiceRef(rawRef)) {
          rawRefs.push(rawRef);
        } else {
          sawInvalid = 'invalid_voice_ref';
        }
      }
    }
  }

  const derivedRefs = new Set<string>();
  for (const origin of origins) derivedRefs.add(makeVoiceRef(origin));
  for (const ref of rawRefs) derivedRefs.add(ref);

  if (derivedRefs.size > 1) {
    return { status: 'conflict', reason: 'conflicting_voice_identity' };
  }
  if (derivedRefs.size === 1) {
    if (sawInvalid || sawPartialFields) {
      return { status: 'conflict', reason: sawInvalid ?? 'partial_alongside_voice_ref' };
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
  if (sawPartialFields) {
    return { status: 'partial', presentFields: sawPartialFields };
  }
  if (sawInvalid) {
    return { status: 'invalid', reason: sawInvalid };
  }
  return { status: 'absent' };
}
