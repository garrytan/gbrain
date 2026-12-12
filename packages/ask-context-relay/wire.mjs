import { createHash } from 'node:crypto';

/** @import { AnswerEnvelope, AnswerMatch, AnswerOutcome, AskDigestInput, AskEnvelope, LaneMode } from './index.mjs' */
/** @import { LookupRequest, LookupSuccess, LookupTarget, ParsedWireEnvelope, RelayHistoryMessage, SerializedEnvelope } from './index.mjs' */

export const ASK_CONTEXT_PROTOCOL = 'gbrain.ask-context.v1';
export const MAX_EXCERPT_TEXT_UTF8_BYTES = 4096;
export const DEFAULT_MAX_WIRE_CHARS = 5800;
export const HARD_MAX_WIRE_CHARS = 5900;
export const MAX_HISTORY_LIMIT = 100;
export const MAX_LANE_HISTORY_SCANNED = 1000;
export const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const SOURCE_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const LANE_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** @param {string | Uint8Array} input */
export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/** @param {AskDigestInput} input */
export function computeAskDigest({ worker, question, reason, inReplyTo }) {
  return sha256Hex(JSON.stringify([worker, question, reason, inReplyTo ?? null]));
}

/** @param {import('./index.mjs').WireRequestIdInput} input */
export function computeWireRequestId({ job, worker, revision, requestId }) {
  return sha256Hex(JSON.stringify([ASK_CONTEXT_PROTOCOL, job, worker, revision, requestId]));
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function plainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === 'string' && value.length > 0;
}

/** @param {unknown} value @returns {value is string} */
function validId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

/** @param {unknown} req @returns {req is LookupRequest} */
export function validateLookupRequest(req) {
  return plainObject(req)
    && ['job', 'worker', 'revision', 'requestId'].every(key => Object.hasOwn(req, key) && validId(req[key]))
    && Object.hasOwn(req, 'question') && nonempty(req.question)
    && Object.hasOwn(req, 'reason') && nonempty(req.reason)
    && (req.inReplyTo === undefined || (Object.hasOwn(req, 'inReplyTo') && nonempty(req.inReplyTo) && req.inReplyTo.length <= 128))
    && Object.hasOwn(req, 'expires') && typeof req.expires === 'number' && Number.isSafeInteger(req.expires) && req.expires > 0;
}

/** @param {unknown} candidate @param {LookupTarget} target @returns {LookupSuccess | null} */
export function validateLookupSuccess(candidate, { job, targetRevision }) {
  if (!validId(job) || !validId(targetRevision) || !plainObject(candidate)
    || !['job', 'targetRevision', 'scope', 'source', 'revision', 'text'].every(key => Object.hasOwn(candidate, key))) return null;
  const { scope, source, revision, text } = candidate;
  if (candidate.job !== job || candidate.targetRevision !== targetRevision || scope !== 'public'
    || typeof source !== 'string' || !SOURCE_RE.test(source) || !nonempty(text)
    || Buffer.byteLength(text, 'utf8') > MAX_EXCERPT_TEXT_UTF8_BYTES || sha256Hex(text) !== revision) return null;
  return { job, targetRevision, scope, source, revision, text };
}

/** @param {LookupRequest} req @returns {AskEnvelope} */
export function buildAskEnvelope(req) {
  const { job, worker, revision, question, reason, inReplyTo, expires } = req;
  return {
    protocol: ASK_CONTEXT_PROTOCOL, kind: 'ask', requestId: computeWireRequestId(req), job, worker, targetRevision: revision,
    askDigest: computeAskDigest(req), question, reason, ...(inReplyTo === undefined ? {} : { inReplyTo }), expires,
  };
}

/** @param {AskEnvelope} ask @param {AnswerOutcome} outcome @returns {AnswerEnvelope} */
export function buildAnswerEnvelope(ask, outcome) {
  const { requestId, job, worker, targetRevision, askDigest } = ask;
  const header = /** @type {const} */ ({
    protocol: ASK_CONTEXT_PROTOCOL, kind: 'answer', requestId, job, worker, targetRevision, askDigest,
  });
  if ('status' in outcome) {
    const { status } = outcome;
    return { ...header, status: status === 'conflict' || status === 'out_of_scope' ? status : 'unavailable' };
  }
  const success = validateLookupSuccess(outcome, ask);
  return success ? { ...header, status: 'answered', ...success } : { ...header, status: 'unavailable' };
}

/** @param {object} envelope @param {number} [maxWireChars] @returns {SerializedEnvelope} */
export function serializeWireEnvelope(envelope, maxWireChars = DEFAULT_MAX_WIRE_CHARS) {
  const limit = Math.min(maxWireChars, HARD_MAX_WIRE_CHARS);
  const text = JSON.stringify(envelope);
  const chars = text.length;
  return chars <= limit ? { ok: true, text, chars } : { ok: false, chars, limit };
}

/** @param {unknown} text @returns {ParsedWireEnvelope | null} */
export function parseWireEnvelope(text) {
  if (typeof text !== 'string') return null;
  try {
    const env = JSON.parse(text);
    if (!plainObject(env) || !Object.hasOwn(env, 'protocol') || env.protocol !== ASK_CONTEXT_PROTOCOL
      || !Object.hasOwn(env, 'kind') || (env.kind !== 'ask' && env.kind !== 'answer')) return null;
    return /** @type {ParsedWireEnvelope} */ (env);
  } catch {
    return null;
  }
}

/** @param {LaneMode} laneMode @returns {Array<string | undefined>} */
export function resolveLanesForPoll(laneMode) {
  if (laneMode?.kind === 'none') return [undefined];
  const lanes = laneMode?.kind === 'fixed' ? [laneMode.lane] : laneMode?.kind === 'explicit' ? laneMode.lanes : null;
  if (!Array.isArray(lanes) || !lanes.length || Array.from(lanes).some(l => typeof l !== 'string' || !LANE_RE.test(l))) {
    throw new TypeError('Expected an unlaned pair or valid fixed or explicit lanes');
  }
  return [...new Set(lanes)];
}

/** @param {LaneMode} laneMode */
export function resolveLaneForSend(laneMode) {
  return resolveLanesForPoll(laneMode)[0];
}

/** @param {ParsedWireEnvelope} env @returns {{req: LookupRequest, ask: AskEnvelope} | null} */
export function verifiedAsk(env) {
  if (env.kind !== 'ask' || !['job', 'worker', 'requestId', 'targetRevision', 'question', 'reason', 'expires', 'askDigest']
    .every(key => Object.hasOwn(env, key))) return null;
  const { job, worker, requestId, targetRevision, question, reason, inReplyTo, expires } = env;
  const req = {
    job, worker, requestId, revision: targetRevision, question, reason,
    ...(inReplyTo === undefined ? {} : { inReplyTo }), expires,
  };
  if (!validateLookupRequest(req) || computeAskDigest(req) !== env.askDigest) return null;
  const { revision, ...fields } = req;
  return { req, ask: { protocol: ASK_CONTEXT_PROTOCOL, kind: 'ask', ...fields, targetRevision: revision, askDigest: env.askDigest } };
}

/** @param {ParsedWireEnvelope} env @returns {AnswerOutcome | null} */
export function verifiedAnswer(env) {
  if (env.kind !== 'answer' || !['status', 'job', 'worker', 'targetRevision', 'requestId', 'askDigest']
    .every(key => Object.hasOwn(env, key))) return null;
  const { status, job, worker, targetRevision, requestId, askDigest } = env;
  if (!validId(job) || !validId(worker) || !validId(targetRevision) || !validId(requestId) || !nonempty(askDigest)) return null;
  if (status === 'conflict' || status === 'unavailable' || status === 'out_of_scope') return { status };
  return status === 'answered' ? validateLookupSuccess(env, { job, targetRevision }) : null;
}

/** @param {readonly RelayHistoryMessage[]} messages @param {AnswerMatch} match @returns {AnswerOutcome | null} */
export function reduceAnswerMessages(messages, match) {
  const { trustedPeer, requestId, job, worker, targetRevision, expectedAskDigest } = match;
  /** @type {Map<string, AnswerOutcome>} */
  const outcomes = new Map();
  for (const msg of messages) {
    if (!msg || !Object.hasOwn(msg, 'from') || !Object.hasOwn(msg, 'text')
      || msg.from !== trustedPeer || !nonempty(trustedPeer)) continue;
    const env = parseWireEnvelope(msg.text);
    if (env?.kind !== 'answer' || env.requestId !== requestId || env.job !== job
      || env.worker !== worker || env.targetRevision !== targetRevision) continue;
    if (env.askDigest !== expectedAskDigest) return { status: 'conflict' };
    const outcome = verifiedAnswer(env) ?? /** @type {const} */ ({ status: 'unavailable' });
    const key = 'status' in outcome ? `status:${outcome.status}`
      : `answered:${sha256Hex(JSON.stringify([outcome.source, outcome.revision, outcome.text]))}`;
    outcomes.set(key, outcome);
    if (outcomes.size > 1) return { status: 'conflict' };
  }
  return outcomes.values().next().value ?? null;
}
