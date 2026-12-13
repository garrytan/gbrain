import { relayForPair } from './lookup.mjs';
import {
  ID_RE, buildAnswerEnvelope, parseWireEnvelope, serializeWireEnvelope,
  validateLookupRequest, validateLookupSuccess, verifiedAnswer, verifiedAsk,
} from './wire.mjs';

/** @import { AnswerOutcome, ApprovedIndex, AskContextResponderOptions, LookupPolicy, LookupRequest } from './index.mjs' */
/** @import { LookupSuccess, LookupTarget, PollResult, RelayHistoryMessage } from './index.mjs' */

export const DEFAULT_MAX_RESPONSES_PER_POLL = 20;
const MAX_DEFERRED_FAILED = 256;
const MAX_TRACKED_STATE = 4096;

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

/** @typedef {{ excerpt: LookupSuccess, contentKey: string, terms: Set<string> }} Candidate */

/** @param {ApprovedIndex} index @param {LookupTarget} target */
function verifiedCandidates(index, target) {
  /** @type {Map<string, Candidate>} */
  const unique = new Map();
  for (const entry of index) {
    const excerpt = verifyExcerptEntry(entry, target);
    if (!excerpt) continue;
    const contentKey = JSON.stringify([excerpt.text, excerpt.revision]);
    const key = JSON.stringify([excerpt.source, excerpt.text, excerpt.revision]);
    let candidate = unique.get(key);
    if (!candidate) {
      candidate = { excerpt, contentKey, terms: new Set([...tokens(excerpt.text), ...tokens(excerpt.source)]) };
      unique.set(key, candidate);
    }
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
  /** @type {Map<string, Set<string>>} */
  const contentDocs = new Map();
  for (const candidate of candidates) {
    let docTerms = contentDocs.get(candidate.contentKey);
    if (!docTerms) {
      docTerms = new Set();
      contentDocs.set(candidate.contentKey, docTerms);
    }
    for (const term of candidate.terms) docTerms.add(term);
  }
  const docTermSets = [...contentDocs.values()];
  const totalWeight = (question.size ? 1 : 0) + (reason.size ? 0.5 : 0);
  const weights = query.map(term => {
    const inQuestion = question.has(term);
    const weight = inQuestion ? 1 : 0.5;
    const coverage = weight / (inQuestion ? question.size : reason.size);
    const count = docTermSets.reduce((n, doc) => n + Number(doc.has(term)), 0);
    const idf = 1 + Math.log((1 + docTermSets.length) / (1 + count));
    return { term, coverage, score: weight * idf };
  });
  /** @type {Map<string, { excerpt: LookupSuccess, score: number }>} */
  const byContent = new Map();
  for (const { excerpt, contentKey, terms } of candidates) {
    let matched = 0, coveredWeight = 0, score = 0;
    for (const weight of weights) {
      if (!terms.has(weight.term)) continue;
      matched++;
      coveredWeight += weight.coverage;
      score += weight.score;
    }
    if (matched >= Math.min(2, query.length) && coveredWeight / totalWeight >= 0.4) {
      const prev = byContent.get(contentKey);
      if (!prev || score > prev.score || (score === prev.score && excerpt.source < prev.excerpt.source)) {
        byContent.set(contentKey, { excerpt, score });
      }
    }
  }
  const [top, next] = [...byContent.values()].sort((a, b) => b.score - a.score || compare(a.excerpt.source, b.excerpt.source));
  if (!top || (next && next.score >= top.score * 0.95)) return { status: 'unavailable' };
  return top.excerpt;
}

/** @param {string} a @param {string} b */
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @typedef {{ req: LookupRequest, ask: import('./index.mjs').AskEnvelope, key: string, conflict: boolean }} WorkItem */
/** @typedef {{ expires: number, requestId: string, key: string, askDigest: string }} FairnessCursor */

/** @param {WorkItem} a @param {WorkItem} b */
function byUrgency(a, b) {
  return a.req.expires - b.req.expires || compare(a.req.requestId, b.req.requestId)
    || compare(a.key, b.key) || compare(a.ask.askDigest, b.ask.askDigest);
}

/** @param {WorkItem} item @param {FairnessCursor} cursor */
function compareToCursor(item, cursor) {
  return item.req.expires - cursor.expires || compare(item.req.requestId, cursor.requestId)
    || compare(item.key, cursor.key) || compare(item.ask.askDigest, cursor.askDigest);
}

/**
 * @param {RelayHistoryMessage[]} messages
 * @param {AskContextResponderOptions} opts
 * @param {number} now
 * @param {PollResult} stats
 */
function collectAsks(messages, opts, now, stats) {
  /** @type {Set<string>} */
  const answered = new Set();
  /** @type {Set<string>} */
  const conflictAnswered = new Set();
  /** @type {Map<string, Set<string>>} */
  const answeredDigests = new Map();
  /** @type {Map<string, Map<string, WorkItem>>} */
  const groups = new Map();
  for (const msg of messages) {
    if (!msg || !Object.hasOwn(msg, 'from') || !Object.hasOwn(msg, 'text')
      || (msg.from !== opts.hostPeer && msg.from !== opts.selfPeer)) continue;
    const env = parseWireEnvelope(msg.text);
    if (!env) continue;
    const key = JSON.stringify([env.job, env.worker, env.targetRevision, env.requestId]);
    if (msg.from === opts.selfPeer && env.kind === 'answer') {
      const prior = verifiedAnswer(env);
      const hasCorrelators = typeof env.job === 'string' && ID_RE.test(env.job)
        && typeof env.worker === 'string' && ID_RE.test(env.worker)
        && typeof env.targetRevision === 'string' && ID_RE.test(env.targetRevision)
        && typeof env.requestId === 'string' && ID_RE.test(env.requestId)
        && typeof env.askDigest === 'string' && env.askDigest.length > 0;
      if (prior || hasCorrelators) {
        const digest = /** @type {string} */ (env.askDigest);
        answered.add(JSON.stringify([key, digest]));
        let digests = answeredDigests.get(key);
        if (!digests) {
          digests = new Set();
          answeredDigests.set(key, digests);
        }
        digests.add(digest);
        if ((prior && 'status' in prior && prior.status === 'conflict') || env.status === 'conflict') {
          conflictAnswered.add(key);
        }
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
    if (conflictAnswered.has(key)) continue;
    const allDigests = new Set(group.keys());
    const priorDigests = answeredDigests.get(key);
    if (priorDigests) for (const d of priorDigests) allDigests.add(d);
    const item = [...group.values()].sort(byUrgency).find(item => !answered.has(JSON.stringify([item.key, item.ask.askDigest])));
    if (item) work.push({ ...item, conflict: allDigests.size > 1 });
  }
  return { work: work.sort(byUrgency), answered, conflictAnswered, answeredDigests, groups };
}

/** @param {import('./index.mjs').RelaySendResult | undefined} sent */
function isSendRejected(sent) {
  return Boolean(sent && (
    sent.ok === false
    || sent.withheld === true
    || sent.delivered_whole === false
    || sent.credentials_masked === true
  ));
}

/** @param {AskContextResponderOptions} opts @param {WorkItem} item @returns {AnswerOutcome} */
function answerFor(opts, { req, conflict }) {
  if (conflict) return { status: 'conflict' };
  if (opts.isOutOfScope?.(req) === true) return { status: 'out_of_scope' };
  return lookupFromApprovedIndex(opts.approvedIndex, req);
}

/** @param {Promise<void>} prev @param {AbortSignal | undefined} signal */
async function waitTurn(prev, signal) {
  if (!signal) {
    await prev;
    return true;
  }
  if (signal.aborted) return false;
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.resolve(false);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([prev.then(() => !signal.aborted), aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** @param {AskContextResponderOptions} opts @returns {ReturnType<import('./index.mjs').createAskContextResponder>} */
export function createAskContextResponder(opts) {
  const relay = relayForPair(opts, opts.hostPeer);
  const limit = opts.maxResponsesPerPoll ?? DEFAULT_MAX_RESPONSES_PER_POLL;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid response limit');
  if (typeof opts.selfPeer !== 'string' || !opts.selfPeer || opts.selfPeer === opts.hostPeer) {
    throw new TypeError('Expected a distinct responder peer');
  }
  /** @type {Promise<void>} */
  let activePoll = Promise.resolve();
  /** @type {Map<string, { key: string, expires: number }>} */
  const pendingFallbacks = new Map();
  /** @type {Map<string, { key: string, expires: number, seq: number }>} */
  const deferredFailed = new Map();
  /** @type {Map<string, number>} */
  const detectedConflicts = new Map();
  /** @type {Map<string, { digest: string, expires: number }>} */
  const seenDigests = new Map();
  /** @type {FairnessCursor | null} */
  let fairnessCursor = null;
  let failureSeq = 0;

  /** @param {string} key @param {number} expires @param {number} nowMs */
  const rememberConflict = (key, expires, nowMs) => {
    const prev = detectedConflicts.get(key);
    const nextExpires = prev === undefined ? expires
      : (Number.isFinite(prev) && Number.isFinite(expires) ? Math.max(prev, expires) : Number.isFinite(expires) ? expires : prev);
    detectedConflicts.delete(key);
    if (detectedConflicts.size >= MAX_TRACKED_STATE) {
      for (const [k, exp] of detectedConflicts.entries()) {
        if (exp <= nowMs) detectedConflicts.delete(k);
        if (detectedConflicts.size < MAX_TRACKED_STATE) break;
      }
      while (detectedConflicts.size >= MAX_TRACKED_STATE) {
        const oldest = detectedConflicts.keys().next().value;
        if (oldest === undefined) break;
        detectedConflicts.delete(oldest);
      }
    }
    detectedConflicts.set(key, nextExpires);
    seenDigests.delete(key);
  };

  /** @param {string} key @param {string} digest @param {number} expires @param {number} nowMs */
  const rememberDigest = (key, digest, expires, nowMs) => {
    if (detectedConflicts.has(key)) {
      rememberConflict(key, expires, nowMs);
      return;
    }
    const prev = seenDigests.get(key);
    if (prev && prev.digest !== digest) {
      const mergedExpires = Number.isFinite(prev.expires) && Number.isFinite(expires)
        ? Math.max(prev.expires, expires)
        : Number.isFinite(expires) ? expires : prev.expires;
      rememberConflict(key, mergedExpires, nowMs);
      return;
    }
    const nextExpires = prev === undefined ? expires
      : (Number.isFinite(prev.expires) && Number.isFinite(expires) ? Math.max(prev.expires, expires) : Number.isFinite(expires) ? expires : prev.expires);
    seenDigests.delete(key);
    while (seenDigests.size >= MAX_TRACKED_STATE) {
      const oldest = seenDigests.keys().next().value;
      if (oldest === undefined) break;
      seenDigests.delete(oldest);
    }
    seenDigests.set(key, { digest, expires: nextExpires });
  };

  /** @param {string} fallbackKey @param {string} key @param {number} expires */
  const rememberFallback = (fallbackKey, key, expires) => {
    pendingFallbacks.delete(fallbackKey);
    while (pendingFallbacks.size >= MAX_TRACKED_STATE) {
      const oldest = pendingFallbacks.keys().next().value;
      if (oldest === undefined) break;
      pendingFallbacks.delete(oldest);
    }
    pendingFallbacks.set(fallbackKey, { key, expires });
  };

  /** @param {WorkItem} item @param {string} fallbackKey */
  const rememberFailed = (item, fallbackKey) => {
    fairnessCursor = {
      expires: item.req.expires,
      requestId: item.req.requestId,
      key: item.key,
      askDigest: item.ask.askDigest,
    };
    deferredFailed.delete(fallbackKey);
    while (deferredFailed.size >= MAX_DEFERRED_FAILED) {
      const oldest = deferredFailed.keys().next().value;
      if (oldest === undefined) break;
      deferredFailed.delete(oldest);
    }
    deferredFailed.set(fallbackKey, { key: item.key, expires: item.req.expires, seq: ++failureSeq });
  };

  return {
    async pollOnce({ signal } = {}) {
      const stats = { seen: 0, answered: 0, skipped: 0, conflicts: 0, errors: 0 };
      if (signal?.aborted) return stats;
      const prev = activePoll;
      const { promise: done, resolve: release } = Promise.withResolvers();
      activePoll = prev.then(() => done);
      try {
        const ready = await waitTurn(prev, signal);
        if (!ready || signal?.aborted) return stats;
        let messages;
        try {
          messages = await relay.history(signal);
        } catch {
          stats.errors++;
          return stats;
        }
        if (signal?.aborted) return stats;
        const pollNow = relay.now();
        const { work, answered, conflictAnswered, answeredDigests, groups } = collectAsks(messages, opts, pollNow, stats);
        /** @param {string} key */
        const groupMaxExpires = key => {
          const group = groups.get(key);
          if (!group || group.size === 0) return Infinity;
          let maxExp = 0;
          for (const entry of group.values()) {
            if (entry.req.expires > maxExp) maxExp = entry.req.expires;
          }
          return maxExp;
        };
        for (const key of conflictAnswered) {
          rememberConflict(key, groupMaxExpires(key), pollNow);
        }
        for (const [key, digests] of answeredDigests.entries()) {
          const exp = groupMaxExpires(key);
          for (const digest of digests) rememberDigest(key, digest, exp, pollNow);
        }
        for (const [key, group] of groups.entries()) {
          const exp = groupMaxExpires(key);
          for (const digest of group.keys()) rememberDigest(key, digest, exp, pollNow);
        }
        for (const item of work) {
          if (item.conflict || detectedConflicts.has(item.key)) {
            item.conflict = true;
            rememberConflict(item.key, item.req.expires, pollNow);
          }
        }
        for (const [key, meta] of seenDigests.entries()) {
          if (meta.expires <= pollNow && !groups.has(key) && !answeredDigests.has(key)) {
            seenDigests.delete(key);
          }
        }
        for (const [key, exp] of detectedConflicts.entries()) {
          if (exp <= pollNow && !groups.has(key) && !conflictAnswered.has(key)) {
            detectedConflicts.delete(key);
          }
        }
        for (const [fbKey, meta] of pendingFallbacks.entries()) {
          if (meta.expires <= pollNow || answered.has(fbKey) || conflictAnswered.has(meta.key) || detectedConflicts.has(meta.key)) {
            pendingFallbacks.delete(fbKey);
          }
        }
        for (const [fbKey, meta] of deferredFailed.entries()) {
          if (meta.expires <= pollNow || answered.has(fbKey) || conflictAnswered.has(meta.key)) {
            deferredFailed.delete(fbKey);
          }
        }
        /** @type {WorkItem[]} */
        const untriedAfter = [];
        /** @type {WorkItem[]} */
        const untriedBefore = [];
        /** @type {Array<{ item: WorkItem, seq: number }>} */
        const failedItems = [];
        for (const item of work) {
          const fbKey = JSON.stringify([item.key, item.ask.askDigest]);
          const failed = deferredFailed.get(fbKey);
          if (failed !== undefined) {
            failedItems.push({ item, seq: failed.seq });
          } else if (fairnessCursor && compareToCursor(item, fairnessCursor) <= 0) {
            untriedBefore.push(item);
          } else {
            untriedAfter.push(item);
          }
        }
        failedItems.sort((a, b) => a.seq - b.seq || byUrgency(a.item, b.item));
        const orderedWork = [...untriedAfter, ...untriedBefore, ...failedItems.map(entry => entry.item)];
        let attempts = 0;
        for (const item of orderedWork) {
          if (attempts >= limit || signal?.aborted) break;
          const { req, ask } = item;
          if (relay.now() >= req.expires) continue;
          const fallbackKey = JSON.stringify([item.key, ask.askDigest]);
          const forceUnavailable = !item.conflict && pendingFallbacks.has(fallbackKey);
          try {
            /** @type {AnswerOutcome} */
            const outcome = forceUnavailable ? { status: 'unavailable' } : answerFor(opts, item);
            let wire = serializeWireEnvelope(buildAnswerEnvelope(ask, outcome), opts.maxWireChars);
            let isExcerpt = 'text' in outcome;
            if (!wire.ok) {
              wire = serializeWireEnvelope(buildAnswerEnvelope(ask, { status: 'unavailable' }), opts.maxWireChars);
              isExcerpt = false;
              if (!wire.ok) {
                stats.errors++;
                continue;
              }
            }
            if (signal?.aborted || relay.now() >= req.expires) continue;
            attempts++;
            if (item.conflict) stats.conflicts++;
            const sent = await relay.send(wire.text, signal, req.expires);
            if (signal?.aborted || relay.now() >= req.expires) continue;
            const needsFallback = isExcerpt && Boolean(sent && (
              sent.credentials_masked === true || sent.withheld === true || sent.delivered_whole === false
            ));
            if (needsFallback) {
              rememberFallback(fallbackKey, item.key, req.expires);
              if (sent && sent.ok === false) rememberFailed(item, fallbackKey);
              if (attempts >= limit) {
                stats.errors++;
                continue;
              }
              const fallback = serializeWireEnvelope(buildAnswerEnvelope(ask, { status: 'unavailable' }), opts.maxWireChars);
              if (!fallback.ok) {
                rememberFailed(item, fallbackKey);
                stats.errors++;
                continue;
              }
              if (signal?.aborted || relay.now() >= req.expires) continue;
              attempts++;
              const fallbackSent = await relay.send(fallback.text, signal, req.expires);
              if (signal?.aborted || relay.now() >= req.expires) continue;
              if (isSendRejected(fallbackSent)) {
                rememberFailed(item, fallbackKey);
                stats.errors++;
                continue;
              }
              pendingFallbacks.delete(fallbackKey);
              deferredFailed.delete(fallbackKey);
              stats.answered++;
              continue;
            }
            if (isSendRejected(sent)) {
              rememberFailed(item, fallbackKey);
              stats.errors++;
              continue;
            }
            pendingFallbacks.delete(fallbackKey);
            deferredFailed.delete(fallbackKey);
            stats.answered++;
          } catch {
            if (!signal?.aborted && relay.now() < req.expires) {
              rememberFailed(item, fallbackKey);
            }
            stats.errors++;
          }
        }
        stats.skipped = stats.seen - stats.answered - stats.errors;
        return stats;
      } finally {
        release(undefined);
      }
    },
  };
}
