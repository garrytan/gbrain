import {
  MAX_HISTORY_LIMIT, buildAskEnvelope, parseWireEnvelope, reduceAnswerMessages,
  resolveLanesForPoll, serializeWireEnvelope, validateLookupRequest, verifiedAsk,
} from './wire.mjs';

/** @import { AskContextLookupOptions, AskEnvelope, LookupResult, RelayHistoryMessage, RelayOptions } from './index.mjs' */

export const DEFAULT_WAIT_BUDGET_MS = 2000;
export const DEFAULT_INITIAL_POLL_MS = 250;
export const DEFAULT_MAX_POLL_MS = 1000;
export const DEFAULT_MAX_POLLS_PER_CALL = 8;
export const DEFAULT_CALL_TIMEOUT_MS = 1500;

/** @param {number} ms @param {AbortSignal} signal */
async function defaultSleep(ms, signal) {
  const { promise, resolve } = Promise.withResolvers();
  const done = () => resolve(undefined);
  const timer = setTimeout(done, timerDelay(ms));
  signal.addEventListener('abort', done, { once: true });
  try {
    await promise;
  } finally {
    signal.removeEventListener('abort', done);
    clearTimeout(timer);
  }
}

/** @param {number} ms */
function timerDelay(ms) {
  return Math.min(Math.max(0, Math.floor(ms)), 2_147_483_647);
}

/**
 * @template T
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @param {() => boolean} isExpired
 * @param {(callSignal: AbortSignal) => Promise<T>} run
 */
async function boundedCall(ms, signal, isExpired, run) {
  signal?.throwIfAborted();
  if (!(ms > 0) || isExpired()) throw new Error('Call deadline reached');
  const controller = new AbortController();
  const callSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timerDelay(ms));
  const cancelled = /** @type {PromiseWithResolvers<never>} */ (Promise.withResolvers());
  cancelled.promise.catch(() => {});
  const abort = () => cancelled.reject(callSignal.reason);
  callSignal.addEventListener('abort', abort, { once: true });
  try {
    callSignal.throwIfAborted();
    if (isExpired()) throw new Error('Call deadline reached');
    /** @type {Promise<T>} */
    let work;
    try {
      work = Promise.resolve(run(callSignal));
    } catch (err) {
      work = Promise.reject(err);
    }
    work.catch(() => {});
    const result = await Promise.race([cancelled.promise, work]);
    callSignal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    callSignal.removeEventListener('abort', abort);
  }
}

/** @param {RelayOptions} opts @param {string} peer */
export function relayForPair(opts, peer) {
  if (typeof peer !== 'string' || !peer) throw new TypeError('A trusted peer is required');
  const transport = 'transport' in opts ? opts.transport : opts;
  const { now = Date.now, callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, laneMode = { kind: 'none' } } = opts;
  const lanes = resolveLanesForPoll(laneMode);
  const lane = lanes[0];

  return {
    now,
    /** @param {AbortSignal | undefined} signal @param {number} [deadline] */
    async history(signal, deadline = Infinity) {
      /** @type {RelayHistoryMessage[]} */
      const messages = [];
      for (const lane of lanes) {
        const args = { with: peer, limit: MAX_HISTORY_LIMIT, ...(lane ? { lane } : {}) };
        const rem = Math.min(callTimeoutMs, deadline - now());
        const page = await boundedCall(rem, signal, () => now() >= deadline, s => transport.relayHistory(args, { signal: s }));
        signal?.throwIfAborted();
        if (now() >= deadline) throw new Error('History deadline reached');
        if (page.messages) messages.push(...page.messages);
      }
      return messages;
    },
    /** @param {string} text @param {AbortSignal | undefined} signal @param {number} deadline */
    send(text, signal, deadline) {
      const args = { to: peer, text, ...(lane ? { lane } : {}) };
      const rem = Math.min(callTimeoutMs, deadline - now());
      return boundedCall(rem, signal, () => now() >= deadline, s => transport.relaySend(args, { signal: s }));
    },
  };
}

/**
 * @param {RelayHistoryMessage[]} messages
 * @param {AskEnvelope} ask
 * @param {AskContextLookupOptions} opts
 * @param {number} now
 */
function hasLiveAsk(messages, ask, opts, now) {
  return messages.some(msg => {
    if (!msg || !Object.hasOwn(msg, 'from') || !Object.hasOwn(msg, 'text')
      || typeof msg.from !== 'string' || !msg.from || msg.from === opts.coordinatorPeer
      || (opts.selfPeer !== undefined && msg.from !== opts.selfPeer)) return false;
    const env = parseWireEnvelope(msg.text);
    if (env?.kind !== 'ask' || env.requestId !== ask.requestId || env.job !== ask.job
      || env.worker !== ask.worker || env.targetRevision !== ask.targetRevision || env.askDigest !== ask.askDigest) return false;
    const valid = verifiedAsk(env);
    return valid !== null && valid.ask.expires > now;
  });
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @param {() => boolean} isExpired
 * @returns {Promise<T | null>}
 */
async function awaitWhileActive(promise, signal, isExpired) {
  if (signal.aborted || isExpired()) return null;
  const stopped = /** @type {PromiseWithResolvers<null>} */ (Promise.withResolvers());
  const onAbort = () => stopped.resolve(null);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await Promise.race([promise, stopped.promise]);
    return signal.aborted || isExpired() ? null : res;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** @typedef {{ outcome: 'result', result: LookupResult } | { outcome: 'poll', askExpires: number } | { outcome: 'aborted' } | { outcome: 'failed' }} InitialPhaseOutcome */

/** @param {AskContextLookupOptions} opts @returns {ReturnType<import('./index.mjs').createAskContextLookup>} */
export function createAskContextLookup(opts) {
  const relay = relayForPair(opts, opts.coordinatorPeer);
  const {
    waitBudgetMs = DEFAULT_WAIT_BUDGET_MS, initialPollMs = DEFAULT_INITIAL_POLL_MS,
    maxPollMs = DEFAULT_MAX_POLL_MS, maxPollsPerCall = DEFAULT_MAX_POLLS_PER_CALL,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, sleep = defaultSleep,
  } = opts;
  if (!Number.isSafeInteger(maxPollsPerCall) || maxPollsPerCall < 0) throw new RangeError('Invalid poll limit');
  /** @type {Map<string, Promise<InitialPhaseOutcome>>} */
  const inFlight = new Map();

  return async function lookup(req, { signal: caller } = {}) {
    if (!validateLookupRequest(req)) return { status: 'unavailable' };
    const start = relay.now();
    const deadline = Math.min(req.expires, start + waitBudgetMs);
    /** @type {LookupResult} */
    const pending = { status: 'pending' };
    if (caller?.aborted || !(start < deadline)) return pending;
    const timeout = AbortSignal.timeout(timerDelay(deadline - start));
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    const active = () => !signal.aborted && relay.now() < deadline;
    /** @param {LookupResult} result */
    const finish = result => active() ? result : pending;
    if (!active()) return pending;
    try {
      if (opts.isOutOfScope?.(req) === true) return finish({ status: 'out_of_scope' });
    } catch {
      return finish({ status: 'unavailable' });
    }
    const ask = buildAskEnvelope(req);
    const match = { ...ask, trustedPeer: opts.coordinatorPeer, expectedAskDigest: ask.askDigest };
    const inFlightKey = JSON.stringify([ask.requestId, ask.askDigest]);

    /** @returns {Promise<InitialPhaseOutcome>} */
    const runInitialPhase = async () => {
      try {
        const messages = await relay.history(signal, deadline);
        if (!active()) return { outcome: 'aborted' };
        const result = reduceAnswerMessages(messages, match);
        if (result) return { outcome: 'result', result };

        if (!hasLiveAsk(messages, ask, opts, relay.now())) {
          const wire = serializeWireEnvelope(ask, opts.maxWireChars);
          if (!wire.ok) return { outcome: 'result', result: { status: 'unavailable' } };
          if (!active()) return { outcome: 'aborted' };
          let needsReconcile = false;
          try {
            const sent = await relay.send(wire.text, signal, deadline);
            if (!active()) return { outcome: 'aborted' };
            if (sent && (sent.credentials_masked === true || sent.withheld === true)) {
              return { outcome: 'result', result: { status: 'unavailable' } };
            }
            if (sent && (sent.ok === false || sent.delivered_whole === false)) {
              needsReconcile = true;
            }
          } catch {
            needsReconcile = true;
          }
          if (needsReconcile) {
            if (!active()) return { outcome: 'aborted' };
            const snapshot = await relay.history(signal, deadline);
            if (!active()) return { outcome: 'aborted' };
            const reconciled = reduceAnswerMessages(snapshot, match);
            if (reconciled) return { outcome: 'result', result: reconciled };
          }
          if (!active()) return { outcome: 'aborted' };
          return { outcome: 'poll', askExpires: ask.expires };
        }
        return { outcome: 'poll', askExpires: Infinity };
      } catch {
        return active() ? { outcome: 'failed' } : { outcome: 'aborted' };
      }
    };

    try {
      while (active()) {
        const existing = inFlight.get(inFlightKey);
        if (existing) {
          const shared = await awaitWhileActive(existing, signal, () => relay.now() >= deadline);
          if (!shared || !active()) return pending;
          if (shared.outcome === 'aborted' || (shared.outcome === 'poll' && shared.askExpires <= relay.now())) {
            continue;
          }
          if (shared.outcome === 'failed') return pending;
          if (shared.outcome === 'result') return finish(shared.result);
          break;
        }
        /** @type {Promise<InitialPhaseOutcome>} */
        let entry;
        entry = runInitialPhase().finally(() => {
          if (inFlight.get(inFlightKey) === entry) inFlight.delete(inFlightKey);
        });
        inFlight.set(inFlightKey, entry);
        const mine = await entry;
        if (!active() || mine.outcome === 'aborted' || mine.outcome === 'failed') return pending;
        if (mine.outcome === 'result') return finish(mine.result);
        break;
      }
      if (!active()) return pending;

      let delay = Math.min(initialPollMs, maxPollMs);
      for (let poll = 0; poll < maxPollsPerCall && active(); poll++) {
        const remaining = deadline - relay.now();
        await boundedCall(remaining, signal, () => relay.now() >= deadline, s => sleep(Math.min(delay, remaining), s));
        if (!active()) return pending;
        const snapshot = await relay.history(signal, deadline);
        if (!active()) return pending;
        const answer = reduceAnswerMessages(snapshot, match);
        if (answer) return finish(answer);
        delay = Math.min(delay * 2, maxPollMs);
      }
    } catch {
      return pending;
    }
    return pending;
  };
}
