import { relayForPair } from './lookup.mjs';
import {
  ID_RE, buildAnswerEnvelope, parseWireEnvelope, serializeWireEnvelope,
  validateLookupRequest, validateLookupSuccess, verifiedAnswer, verifiedAsk,
} from './wire.mjs';

/** @import { AnswerOutcome, ApprovedIndex, AskContextResponderOptions, LookupPolicy, LookupRequest } from './index.mjs' */
/** @import { LookupSuccess, LookupTarget, PollResult, RelayHistoryMessage } from './index.mjs' */

export const DEFAULT_MAX_RESPONSES_PER_POLL = 20;
const MAX_TRACKED_STATE = 4096;
const CONFLICT_PHASE = ':conflict';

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

/** @typedef {{ req: LookupRequest, ask: import('./index.mjs').AskEnvelope, key: string, conflict: boolean, effectiveExpires: number }} WorkItem */
/** @typedef {{ seq: number, failed: boolean, failCount: number, lastAt: number }} AttemptState */
/** @typedef {{ digest: string, conflicted: boolean, maxExpires: number, fallbackDigests: Set<string>, attemptsByPhase: Map<string, AttemptState> }} RequestRecord */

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
  /** @type {Set<string>} */
  const answered = new Set();
  /** @type {Set<string>} */
  const conflictAnswered = new Set();
  /** @type {Map<string, Set<string>>} */
  const answeredDigests = new Map();
  /** @type {Map<string, Map<string, WorkItem>>} */
  const groups = new Map();
  /** @type {Map<string, number>} */
  const keyMaxExpires = new Map();
  /** @type {Map<string, number>} */
  const expiredKeyMaxExpires = new Map();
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
    if (!valid) continue;
    if (valid.req.expires <= now) {
      const prevExpiredMax = expiredKeyMaxExpires.get(key) ?? 0;
      if (valid.req.expires > prevExpiredMax) expiredKeyMaxExpires.set(key, valid.req.expires);
      continue;
    }
    const prevKeyMax = keyMaxExpires.get(key) ?? 0;
    if (valid.req.expires > prevKeyMax) keyMaxExpires.set(key, valid.req.expires);
    const group = groups.get(key) ?? new Map();
    const prev = group.get(valid.ask.askDigest);
    const maxDigestExpires = prev ? Math.max(prev.effectiveExpires, valid.req.expires) : valid.req.expires;
    /** @type {WorkItem} */
    const candidate = { ...valid, key, conflict: false, effectiveExpires: maxDigestExpires };
    if (!prev || byUrgency(candidate, prev) < 0) {
      group.set(valid.ask.askDigest, candidate);
    } else {
      prev.effectiveExpires = maxDigestExpires;
    }
    groups.set(key, group);
  }
  return { conflictAnswered, answered, answeredDigests, groups, keyMaxExpires, expiredKeyMaxExpires };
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
  /** @type {Map<string, RequestRecord>} */
  const requests = new Map();
  let attemptSeq = 0;
  let lastDispatchedRetry = false;

  /** @param {number} nowMs @param {Set<string>} activeKeys */
  const pruneCapacity = (nowMs, activeKeys) => {
    if (requests.size < MAX_TRACKED_STATE) return;
    for (const [k, rec] of requests.entries()) {
      if (rec.maxExpires <= nowMs && !activeKeys.has(k)) requests.delete(k);
      if (requests.size < MAX_TRACKED_STATE) return;
    }
    for (const [k, rec] of requests.entries()) {
      if (!Number.isFinite(rec.maxExpires) && !activeKeys.has(k)) requests.delete(k);
      if (requests.size < MAX_TRACKED_STATE) return;
    }
    for (const [k, rec] of requests.entries()) {
      if (rec.maxExpires <= nowMs) requests.delete(k);
      if (requests.size < MAX_TRACKED_STATE) return;
    }
  };

  /**
   * @param {string} key
   * @param {string | null} digest
   * @param {boolean} conflicted
   * @param {number | undefined} observedAskExpires
   * @param {number} nowMs
   * @param {Set<string>} activeKeys
   * @returns {RequestRecord | null}
   */
  const observeRequest = (key, digest, conflicted, observedAskExpires, nowMs, activeKeys) => {
    const existing = requests.get(key);
    if (existing) {
      if (observedAskExpires !== undefined && (!Number.isFinite(existing.maxExpires) || observedAskExpires > existing.maxExpires)) {
        existing.maxExpires = observedAskExpires;
      }
      if (conflicted || (digest !== null && existing.digest !== '' && existing.digest !== digest)) {
        existing.conflicted = true;
        existing.fallbackDigests.clear();
      } else if (digest !== null && existing.digest === '') {
        existing.digest = digest;
      }
      requests.delete(key);
      requests.set(key, existing);
      return existing;
    }
    pruneCapacity(nowMs, activeKeys);
    if (requests.size >= MAX_TRACKED_STATE) return null;
    /** @type {RequestRecord} */
    const created = {
      digest: digest ?? '',
      conflicted,
      maxExpires: observedAskExpires ?? Infinity,
      fallbackDigests: new Set(),
      attemptsByPhase: new Map(),
    };
    requests.set(key, created);
    return created;
  };

  /** @param {WorkItem} item */
  const phaseKeyOf = item => item.conflict ? CONFLICT_PHASE : item.ask.askDigest;

  /** @param {WorkItem} item @param {boolean} failed @param {number} nowMs @param {Set<string>} activeKeys */
  const recordAttempt = (item, failed, nowMs, activeKeys) => {
    const rec = observeRequest(item.key, item.ask.askDigest, item.conflict, item.effectiveExpires, nowMs, activeKeys);
    if (!rec) return;
    const phase = phaseKeyOf(item);
    const prev = rec.attemptsByPhase.get(phase);
    rec.attemptsByPhase.set(phase, {
      seq: ++attemptSeq,
      failed,
      failCount: failed ? (prev?.failCount ?? 0) + 1 : 0,
      lastAt: nowMs,
    });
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
        const {
          conflictAnswered, answered, answeredDigests, groups, keyMaxExpires, expiredKeyMaxExpires,
        } = collectAsks(messages, opts, pollNow, stats);

        /** @type {Set<string>} */
        const activeKeys = new Set();
        for (const key of conflictAnswered) activeKeys.add(key);
        for (const key of answeredDigests.keys()) activeKeys.add(key);
        for (const key of groups.keys()) activeKeys.add(key);

        /** @type {Set<string>} */
        const expiredLingering = new Set();
        for (const [key, rec] of requests.entries()) {
          if (rec.maxExpires <= pollNow) {
            if (groups.has(key) || (!conflictAnswered.has(key) && !answeredDigests.has(key))) {
              requests.delete(key);
            } else {
              rec.fallbackDigests.clear();
              rec.attemptsByPhase.clear();
              expiredLingering.add(key);
            }
          }
        }

        for (const key of conflictAnswered) {
          if (expiredLingering.has(key)) continue;
          const liveMax = keyMaxExpires.get(key);
          const existing = requests.get(key);
          if (liveMax !== undefined || (existing && existing.maxExpires > pollNow)) {
            observeRequest(key, null, true, liveMax, pollNow, activeKeys);
          }
        }
        for (const [key, digests] of answeredDigests.entries()) {
          if (expiredLingering.has(key)) continue;
          const liveMax = keyMaxExpires.get(key);
          const existing = requests.get(key);
          if (liveMax !== undefined || (existing && existing.maxExpires > pollNow)) {
            for (const digest of digests) observeRequest(key, digest, false, liveMax, pollNow, activeKeys);
          } else if (!conflictAnswered.has(key) && digests.size === 1) {
            const [onlyDigest] = digests;
            observeRequest(key, onlyDigest, false, expiredKeyMaxExpires.get(key), pollNow, activeKeys);
          }
        }
        for (const [key, group] of groups.entries()) {
          const maxExp = keyMaxExpires.get(key);
          for (const digest of group.keys()) observeRequest(key, digest, false, maxExp, pollNow, activeKeys);
        }

        /** @type {WorkItem[]} */
        const work = [];
        for (const [key, group] of groups.entries()) {
          if (conflictAnswered.has(key)) continue;
          const rec = requests.get(key);
          if (!rec) continue;
          const allDigests = new Set(group.keys());
          const priorDigests = answeredDigests.get(key);
          if (priorDigests) for (const d of priorDigests) allDigests.add(d);
          const conflict = Boolean(rec?.conflicted) || allDigests.size > 1;
          const sorted = [...group.values()].sort(byUrgency);
          const item = conflict
            ? (sorted.find(entry => !answered.has(JSON.stringify([entry.key, entry.ask.askDigest]))) ?? sorted[0])
            : sorted.find(entry => !answered.has(JSON.stringify([entry.key, entry.ask.askDigest])));
          if (item) {
            const knownMax = rec && Number.isFinite(rec.maxExpires) ? rec.maxExpires : 0;
            const effectiveExpires = conflict
              ? Math.max(item.effectiveExpires, keyMaxExpires.get(key) ?? item.effectiveExpires, knownMax)
              : item.effectiveExpires;
            work.push({ ...item, conflict, effectiveExpires });
          }
        }
        work.sort(byUrgency);

        /** @type {WorkItem[]} */
        const unserved = [];
        /** @type {Array<{ item: WorkItem, st: AttemptState }>} */
        const urgentRetries = [];
        /** @type {Array<{ item: WorkItem, st: AttemptState }>} */
        const regularAttempted = [];
        for (const item of work) {
          const st = requests.get(item.key)?.attemptsByPhase.get(phaseKeyOf(item));
          if (!st) {
            unserved.push(item);
            continue;
          }
          const slackAtFail = Math.max(1, item.req.expires - st.lastAt);
          const backoffMs = Math.max(1, Math.min(Math.floor(slackAtFail / 4), 250 * (2 ** Math.min(st.failCount - 1, 8))));
          if (st.failed && pollNow - st.lastAt >= backoffMs) urgentRetries.push({ item, st });
          else regularAttempted.push({ item, st });
        }
        urgentRetries.sort((a, b) => byUrgency(a.item, b.item) || a.st.failCount - b.st.failCount || a.st.seq - b.st.seq);
        regularAttempted.sort((a, b) => a.st.seq - b.st.seq || byUrgency(a.item, b.item));

        /** @type {WorkItem[]} */
        const orderedWork = [];
        /** @type {Set<WorkItem>} */
        const promotedRetries = new Set();
        let uIdx = 0;
        let rIdx = 0;
        let nextRetry = !lastDispatchedRetry;
        while (uIdx < unserved.length || rIdx < urgentRetries.length) {
          const hasRetry = rIdx < urgentRetries.length;
          const hasUnserved = uIdx < unserved.length;
          const retryEarlier = hasRetry && (!hasUnserved || urgentRetries[rIdx].item.req.expires <= unserved[uIdx].req.expires);
          if (retryEarlier && (!hasUnserved || nextRetry)) {
            const promoted = urgentRetries[rIdx++].item;
            if (hasUnserved) promotedRetries.add(promoted);
            orderedWork.push(promoted);
            nextRetry = false;
          } else if (hasUnserved) {
            orderedWork.push(unserved[uIdx++]);
            nextRetry = true;
          } else {
            orderedWork.push(urgentRetries[rIdx++].item);
          }
        }
        for (const entry of regularAttempted) orderedWork.push(entry.item);

        let attempts = 0;
        for (const item of orderedWork) {
          if (attempts >= limit || signal?.aborted) break;
          const { ask } = item;
          if (relay.now() >= item.effectiveExpires) continue;
          const rec = requests.get(item.key);
          const forceUnavailable = !item.conflict && Boolean(rec?.fallbackDigests.has(ask.askDigest));
          try {
            /** @type {AnswerOutcome} */
            const outcome = forceUnavailable ? { status: 'unavailable' } : answerFor(opts, item);
            let wire = serializeWireEnvelope(buildAnswerEnvelope(ask, outcome), opts.maxWireChars);
            let isExcerpt = 'text' in outcome;
            if (!wire.ok) {
              wire = serializeWireEnvelope(buildAnswerEnvelope(ask, { status: 'unavailable' }), opts.maxWireChars);
              isExcerpt = false;
              if (!wire.ok) {
                recordAttempt(item, true, relay.now(), activeKeys);
                lastDispatchedRetry = promotedRetries.has(item);
                stats.errors++;
                continue;
              }
            }
            if (signal?.aborted || relay.now() >= item.effectiveExpires) continue;
            attempts++;
            if (item.conflict) stats.conflicts++;
            const sent = await relay.send(
              wire.text,
              signal,
              item.effectiveExpires,
              isExcerpt
                ? work => {
                  const trackedRec = requests.get(item.key);
                  if (!trackedRec) return;
                  work.then(
                    late => {
                      if (late && (late.credentials_masked === true || late.withheld === true || late.delivered_whole === false)) {
                        if (requests.get(item.key) === trackedRec && !trackedRec.conflicted && relay.now() < trackedRec.maxExpires) {
                          trackedRec.fallbackDigests.add(ask.askDigest);
                        }
                      }
                    },
                    () => {},
                  );
                }
                : undefined,
            );
            if (signal?.aborted || relay.now() >= item.effectiveExpires) continue;
            const needsFallback = isExcerpt && Boolean(sent && (
              sent.credentials_masked === true || sent.withheld === true || sent.delivered_whole === false
            ));
            if (needsFallback) {
              const currentRec = observeRequest(item.key, ask.askDigest, item.conflict, item.effectiveExpires, relay.now(), activeKeys);
              if (currentRec && !currentRec.conflicted) currentRec.fallbackDigests.add(ask.askDigest);
              if (sent && sent.ok === false) recordAttempt(item, true, relay.now(), activeKeys);
              if (attempts >= limit) {
                lastDispatchedRetry = promotedRetries.has(item);
                stats.errors++;
                continue;
              }
              const fallback = serializeWireEnvelope(buildAnswerEnvelope(ask, { status: 'unavailable' }), opts.maxWireChars);
              if (!fallback.ok) {
                recordAttempt(item, true, relay.now(), activeKeys);
                lastDispatchedRetry = promotedRetries.has(item);
                stats.errors++;
                continue;
              }
              if (signal?.aborted || relay.now() >= item.effectiveExpires) continue;
              attempts++;
              const fallbackSent = await relay.send(fallback.text, signal, item.effectiveExpires);
              if (signal?.aborted || relay.now() >= item.effectiveExpires) continue;
              const fbRejected = isSendRejected(fallbackSent);
              recordAttempt(item, fbRejected, relay.now(), activeKeys);
              lastDispatchedRetry = promotedRetries.has(item);
              if (fbRejected) {
                stats.errors++;
                continue;
              }
              stats.answered++;
              continue;
            }
            const rejected = isSendRejected(sent);
            recordAttempt(item, rejected, relay.now(), activeKeys);
            lastDispatchedRetry = promotedRetries.has(item);
            if (rejected) {
              stats.errors++;
              continue;
            }
            stats.answered++;
          } catch {
            if (!signal?.aborted && relay.now() < item.effectiveExpires) {
              recordAttempt(item, true, relay.now(), activeKeys);
              lastDispatchedRetry = promotedRetries.has(item);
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
