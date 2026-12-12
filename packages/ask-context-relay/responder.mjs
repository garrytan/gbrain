import { relayForPair } from './lookup.mjs';
import {
  buildAnswerEnvelope, parseWireEnvelope, serializeWireEnvelope,
  validateLookupRequest, validateLookupSuccess, verifiedAnswer, verifiedAsk,
} from './wire.mjs';

/** @import { AnswerOutcome, ApprovedIndex, AskContextResponderOptions, LookupPolicy, LookupRequest } from './index.mjs' */
/** @import { LookupSuccess, LookupTarget, PollResult, RelayHistoryMessage } from './index.mjs' */

export const DEFAULT_MAX_RESPONSES_PER_POLL = 20;

/** @param {unknown} entry @param {LookupTarget} target */
export function verifyExcerptEntry(entry, target) {
  return validateLookupSuccess(entry, target);
}

const stopWords = new Set([
  'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'did', 'do', 'does', 'for', 'from',
  'has', 'have', 'how', 'if', 'in', 'is', 'it', 'me', 'of', 'on', 'or', 'our', 'please', 'should',
  'that', 'the', 'their', 'this', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which',
  'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

/** @param {string} text */
function tokens(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter(term => !stopWords.has(term));
}

/** @typedef {{ excerpt: LookupSuccess, terms: Set<string> }} Candidate */

/** @param {ApprovedIndex} index @param {LookupTarget} target */
function verifiedCandidates(index, target) {
  /** @type {Map<string, Candidate>} */
  const unique = new Map();
  for (const entry of index) {
    const excerpt = verifyExcerptEntry(entry, target);
    if (!excerpt) continue;
    const key = JSON.stringify([excerpt.text, excerpt.revision]);
    let candidate = unique.get(key);
    if (!candidate) {
      candidate = { excerpt, terms: new Set(tokens(excerpt.text)) };
      unique.set(key, candidate);
    }
    if (excerpt.source < candidate.excerpt.source) candidate.excerpt = excerpt;
    for (const term of tokens(excerpt.source)) candidate.terms.add(term);
    if (Array.isArray(entry.keywords)) {
      for (const word of entry.keywords) {
        if (typeof word === 'string') for (const term of tokens(word)) candidate.terms.add(term);
      }
    }
  }
  return [...unique.values()];
}

/** @param {ApprovedIndex} index @param {LookupRequest} req @param {LookupPolicy} [opts] @returns {AnswerOutcome} */
export function lookupFromApprovedIndex(index, req, opts) {
  if (opts?.isOutOfScope?.(req) === true) return { status: 'out_of_scope' };
  if (!validateLookupRequest(req)) return { status: 'unavailable' };
  const question = new Set(tokens(req.question));
  const reason = new Set(tokens(req.reason).filter(term => !question.has(term)));
  const query = [...question, ...reason];
  if (!query.length) return { status: 'unavailable' };
  const candidates = verifiedCandidates(index, { job: req.job, targetRevision: req.revision });
  const totalWeight = (question.size ? 1 : 0) + (reason.size ? 0.5 : 0);
  const weights = query.map(term => {
    const inQuestion = question.has(term);
    const weight = inQuestion ? 1 : 0.5;
    const coverage = weight / (inQuestion ? question.size : reason.size);
    const count = candidates.reduce((n, c) => n + Number(c.terms.has(term)), 0);
    const idf = 1 + Math.log((1 + candidates.length) / (1 + count));
    return { term, coverage, score: weight * idf };
  });
  const ranked = [];
  for (const { excerpt, terms } of candidates) {
    let matched = 0, coveredWeight = 0, score = 0;
    for (const weight of weights) {
      if (!terms.has(weight.term)) continue;
      matched++;
      coveredWeight += weight.coverage;
      score += weight.score;
    }
    if (matched >= Math.min(2, query.length) && coveredWeight / totalWeight >= 0.4) ranked.push({ excerpt, score });
  }
  const [top, next] = ranked.sort((a, b) => b.score - a.score);
  if (!top || (next && next.score >= top.score * 0.95)) return { status: 'unavailable' };
  return top.excerpt;
}

/** @param {string} a @param {string} b */
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @typedef {{ req: LookupRequest, ask: import('./index.mjs').AskEnvelope, key: string, conflict: boolean }} WorkItem */

/** @param {WorkItem} a @param {WorkItem} b */
function byUrgency(a, b) {
  return a.req.expires - b.req.expires || compare(a.req.requestId, b.req.requestId)
    || compare(a.key, b.key) || compare(a.ask.askDigest, b.ask.askDigest);
}

/**
 * @param {RelayHistoryMessage[]} messages
 * @param {AskContextResponderOptions} opts
 * @param {number} now
 * @param {PollResult} stats
 */
function collectAsks(messages, opts, now, stats) {
  const answered = new Set();
  const conflictAnswered = new Set();
  /** @type {Map<string, Map<string, WorkItem>>} */
  const groups = new Map();
  for (const msg of messages) {
    if (!msg || !Object.hasOwn(msg, 'from') || !Object.hasOwn(msg, 'text')
      || (msg.from !== opts.hostPeer && msg.from !== opts.selfPeer)) continue;
    const env = parseWireEnvelope(msg.text);
    if (!env) continue;
    const key = JSON.stringify([env.job, env.worker, env.targetRevision, env.requestId]);
    if (msg.from === opts.selfPeer) {
      const prior = verifiedAnswer(env);
      if (prior) {
        answered.add(JSON.stringify([key, env.askDigest]));
        if ('status' in prior && prior.status === 'conflict') conflictAnswered.add(key);
      }
    }
    if (msg.from !== opts.hostPeer || env.kind !== 'ask') continue;
    stats.seen++;
    const valid = verifiedAsk(env);
    if (!valid || valid.req.expires <= now) continue;
    const item = { ...valid, key, conflict: false };
    const group = groups.get(key) ?? new Map();
    const prev = group.get(item.ask.askDigest);
    if (!prev || byUrgency(item, prev) < 0) group.set(item.ask.askDigest, item);
    groups.set(key, group);
  }
  /** @type {WorkItem[]} */
  const work = [];
  for (const [key, group] of groups.entries()) {
    if (group.size > 1 && conflictAnswered.has(key)) continue;
    const item = [...group.values()].sort(byUrgency).find(item => !answered.has(JSON.stringify([item.key, item.ask.askDigest])));
    if (item) work.push({ ...item, conflict: group.size > 1 });
  }
  return work.sort(byUrgency);
}

/** @param {AskContextResponderOptions} opts @param {WorkItem} item @returns {AnswerOutcome} */
function answerFor(opts, { req, conflict }) {
  if (conflict) return { status: 'conflict' };
  if (opts.isOutOfScope?.(req) === true) return { status: 'out_of_scope' };
  return lookupFromApprovedIndex(opts.approvedIndex, req);
}

/** @param {AskContextResponderOptions} opts @returns {ReturnType<import('./index.mjs').createAskContextResponder>} */
export function createAskContextResponder(opts) {
  const relay = relayForPair(opts, opts.hostPeer);
  const limit = opts.maxResponsesPerPoll ?? DEFAULT_MAX_RESPONSES_PER_POLL;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid response limit');
  if (typeof opts.selfPeer !== 'string' || !opts.selfPeer || opts.selfPeer === opts.hostPeer) {
    throw new TypeError('Expected a distinct responder peer');
  }
  return {
    async pollOnce({ signal } = {}) {
      const stats = { seen: 0, answered: 0, skipped: 0, conflicts: 0, errors: 0 };
      if (signal?.aborted) return stats;
      let messages;
      try {
        messages = await relay.history(signal);
      } catch {
        stats.errors++;
        return stats;
      }
      if (signal?.aborted) return stats;
      const work = collectAsks(messages, opts, relay.now(), stats);
      let attempts = 0;
      for (const item of work) {
        if (attempts >= limit || signal?.aborted) break;
        const { req, ask } = item;
        if (relay.now() >= req.expires) continue;
        try {
          const outcome = answerFor(opts, item);
          let wire = serializeWireEnvelope(buildAnswerEnvelope(ask, outcome), opts.maxWireChars);
          if (!wire.ok) {
            wire = serializeWireEnvelope(buildAnswerEnvelope(ask, { status: 'unavailable' }), opts.maxWireChars);
            if (!wire.ok) {
              stats.errors++;
              continue;
            }
          }
          if (signal?.aborted || relay.now() >= req.expires) continue;
          attempts++;
          if (item.conflict) stats.conflicts++;
          await relay.send(wire.text, signal, req.expires);
          if (signal?.aborted || relay.now() >= req.expires) continue;
          stats.answered++;
        } catch {
          stats.errors++;
        }
      }
      stats.skipped = stats.seen - stats.answered - stats.errors;
      return stats;
    },
  };
}
