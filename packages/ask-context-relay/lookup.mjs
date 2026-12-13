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
const MAX_PENDING_SENDS = 256;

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
 * @param {(work: Promise<T>) => void} [onStart]
 */
async function boundedCall(ms, signal, isExpired, run, onStart) {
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
    onStart?.(work);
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
    /** @param {AbortSignal | undefined} signal @param {number | (() => number)} [deadline] */
    async history(signal, deadline = Infinity) {
      const getDeadline = typeof deadline === 'function' ? deadline : () => deadline;
      /** @type {RelayHistoryMessage[]} */
      const messages = [];
      for (const lane of lanes) {
        const args = { with: peer, limit: MAX_HISTORY_LIMIT, ...(lane ? { lane } : {}) };
        const rem = typeof deadline === 'function' ? callTimeoutMs : Math.min(callTimeoutMs, deadline - now());
        const page = await boundedCall(rem, signal, () => now() >= getDeadline(), s => transport.relayHistory(args, { signal: s }));
        signal?.throwIfAborted();
        if (now() >= getDeadline()) throw new Error('History deadline reached');
        if (page.messages) messages.push(...page.messages);
      }
      return messages;
    },
    /** @param {string} text @param {AbortSignal | undefined} signal @param {number | (() => number)} deadline @param {(work: Promise<import('./index.mjs').RelaySendResult>) => void} [onStart] */
    send(text, signal, deadline, onStart) {
      const getDeadline = typeof deadline === 'function' ? deadline : () => deadline;
      const args = { to: peer, text, ...(lane ? { lane } : {}) };
      const rem = typeof deadline === 'function' ? callTimeoutMs : Math.min(callTimeoutMs, deadline - now());
      return boundedCall(rem, signal, () => now() >= getDeadline(), s => transport.relaySend(args, { signal: s }), onStart);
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

/** @typedef {{ outcome: 'result', result: LookupResult } | { outcome: 'poll', askExpires: number } | { outcome: 'recheck' } | { outcome: 'failed' }} InitialPhaseOutcome */
/** @typedef {{ ask: AskEnvelope, signal: AbortSignal, deadline: number }} FlightCaller */
/** @typedef {{ promise: Promise<import('./index.mjs').RelaySendResult>, settled: boolean, rejected: boolean, result: import('./index.mjs').RelaySendResult | undefined, askExpires: number }} PendingSendRecord */
/** @typedef {{ join: (caller: FlightCaller) => Promise<InitialPhaseOutcome | null>, finished: () => boolean }} InitialFlight */

/** @param {AskContextLookupOptions} opts @returns {ReturnType<import('./index.mjs').createAskContextLookup>} */
export function createAskContextLookup(opts) {
  const relay = relayForPair(opts, opts.coordinatorPeer);
  const {
    waitBudgetMs = DEFAULT_WAIT_BUDGET_MS, initialPollMs = DEFAULT_INITIAL_POLL_MS,
    maxPollMs = DEFAULT_MAX_POLL_MS, maxPollsPerCall = DEFAULT_MAX_POLLS_PER_CALL,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, sleep = defaultSleep,
  } = opts;
  if (!Number.isSafeInteger(maxPollsPerCall) || maxPollsPerCall < 0) throw new RangeError('Invalid poll limit');
  /** @type {Map<string, InitialFlight>} */
  const inFlight = new Map();
  /** @type {Map<string, PendingSendRecord>} */
  const pendingSends = new Map();

  /** @param {string} key @param {PendingSendRecord} rec */
  const trackPendingSend = (key, rec) => {
    pendingSends.delete(key);
    while (pendingSends.size >= MAX_PENDING_SENDS) {
      const oldest = pendingSends.keys().next().value;
      if (oldest === undefined) break;
      pendingSends.delete(oldest);
    }
    pendingSends.set(key, rec);
    rec.promise.then(
      res => {
        rec.settled = true;
        rec.result = res;
        if (pendingSends.get(key) === rec) pendingSends.delete(key);
      },
      () => {
        rec.settled = true;
        rec.rejected = true;
        if (pendingSends.get(key) === rec) pendingSends.delete(key);
      },
    );
  };

  /**
   * @param {string} inFlightKey
   * @param {AskEnvelope} initialAsk
   * @param {import('./index.mjs').AnswerMatch} match
   * @param {FlightCaller} firstCaller
   * @returns {InitialFlight}
   */
  const createFlight = (inFlightKey, initialAsk, match, firstCaller) => {
    /** @type {Set<FlightCaller>} */
    const callers = new Set([firstCaller]);
    const controller = new AbortController();
    /** @type {ReturnType<typeof setTimeout> | null} */
    let deadlineTimer = null;
    let isFinished = false;

    const clearTimer = () => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    /** @returns {FlightCaller[]} */
    const liveCallers = () => {
      const currentNow = relay.now();
      /** @type {FlightCaller[]} */
      const live = [];
      for (const c of callers) {
        if (c.signal.aborted || currentNow >= c.deadline) {
          callers.delete(c);
        } else {
          live.push(c);
        }
      }
      return live;
    };

    const maxDeadline = () => {
      const live = liveCallers();
      let max = -Infinity;
      for (const c of live) if (c.deadline > max) max = c.deadline;
      return max;
    };

    const syncFlight = () => {
      clearTimer();
      if (isFinished || controller.signal.aborted) return null;
      const live = liveCallers();
      if (live.length === 0) {
        controller.abort();
        return null;
      }
      let max = -Infinity;
      for (const c of live) if (c.deadline > max) max = c.deadline;
      const rem = max - relay.now();
      if (!(rem > 0)) {
        controller.abort();
        return null;
      }
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        syncFlight();
      }, Math.max(1, timerDelay(rem)));
      return { live, max };
    };

    const getFlightDeadline = () => maxDeadline();

    /** @returns {Promise<InitialPhaseOutcome>} */
    const run = async () => {
      try {
        // 0) If an earlier cancelled/timed-out send for this exact key is still unsettled and unexpired, await its settlement and reconcile before permitting any new send
        const prior = pendingSends.get(inFlightKey);
        if (prior && !prior.settled) {
          if (prior.askExpires <= relay.now()) {
            if (pendingSends.get(inFlightKey) === prior) pendingSends.delete(inFlightKey);
          } else {
            if (!syncFlight()) return { outcome: 'recheck' };
          try {
            await boundedCall(callTimeoutMs, controller.signal, () => relay.now() >= getFlightDeadline(), () => prior.promise);
          } catch {
            // Timed out waiting on prior send, prior send rejected, or all callers cancelled
          }
          if (!syncFlight()) return { outcome: 'recheck' };
          if (!prior.settled) {
            const snapshot = await relay.history(controller.signal, getFlightDeadline);
            if (!syncFlight()) return { outcome: 'recheck' };
            const reconciled = reduceAnswerMessages(snapshot, match);
            if (reconciled) return { outcome: 'result', result: reconciled };
            return { outcome: 'poll', askExpires: prior.askExpires };
          }
          if (!prior.rejected) {
            const sent = prior.result;
            if (sent && (sent.credentials_masked === true || sent.withheld === true)) {
              return { outcome: 'result', result: { status: 'unavailable' } };
            }
            if (!(sent && (sent.ok === false || sent.delivered_whole === false))) {
              const snapshot = await relay.history(controller.signal, getFlightDeadline);
              if (!syncFlight()) return { outcome: 'recheck' };
              const reconciled = reduceAnswerMessages(snapshot, match);
              if (reconciled) return { outcome: 'result', result: reconciled };
              return { outcome: 'poll', askExpires: prior.askExpires };
            }
          }
          }
        }

        if (!syncFlight()) return { outcome: 'recheck' };
        const messages = await relay.history(controller.signal, getFlightDeadline);
        if (!syncFlight()) return { outcome: 'recheck' };
        const result = reduceAnswerMessages(messages, match);
        if (result) return { outcome: 'result', result };

        const beforeSend = syncFlight();
        if (!beforeSend) return { outcome: 'recheck' };
        if (hasLiveAsk(messages, initialAsk, opts, relay.now())) {
          return { outcome: 'poll', askExpires: Infinity };
        }

        let bestAsk = beforeSend.live[0].ask;
        for (const c of beforeSend.live) {
          if (c.ask.expires > bestAsk.expires) bestAsk = c.ask;
        }
        const wire = serializeWireEnvelope(bestAsk, opts.maxWireChars);
        if (!wire.ok) return { outcome: 'result', result: { status: 'unavailable' } };
        if (!syncFlight()) return { outcome: 'recheck' };

        let needsReconcile = false;
        try {
          const sent = await relay.send(wire.text, controller.signal, getFlightDeadline, work => {
            trackPendingSend(inFlightKey, {
              promise: work,
              settled: false,
              rejected: false,
              result: undefined,
              askExpires: bestAsk.expires,
            });
          });
          if (!syncFlight()) return { outcome: 'recheck' };
          if (sent && (sent.credentials_masked === true || sent.withheld === true)) {
            return { outcome: 'result', result: { status: 'unavailable' } };
          }
          if (sent && (sent.ok === false || sent.delivered_whole === false)) {
            needsReconcile = true;
          }
        } catch {
          if (!syncFlight()) return { outcome: 'recheck' };
          needsReconcile = true;
        }

        if (needsReconcile) {
          if (!syncFlight()) return { outcome: 'recheck' };
          const snapshot = await relay.history(controller.signal, getFlightDeadline);
          if (!syncFlight()) return { outcome: 'recheck' };
          const reconciled = reduceAnswerMessages(snapshot, match);
          if (reconciled) return { outcome: 'result', result: reconciled };
        }
        if (!syncFlight()) return { outcome: 'recheck' };
        return { outcome: 'poll', askExpires: bestAsk.expires };
      } catch {
        return syncFlight() ? { outcome: 'failed' } : { outcome: 'recheck' };
      } finally {
        clearTimer();
        isFinished = true;
        if (inFlight.get(inFlightKey) === flight) inFlight.delete(inFlightKey);
      }
    };

    /** @type {Promise<InitialPhaseOutcome> | null} */
    let done = null;

    /** @type {InitialFlight} */
    const flight = {
      finished: () => isFinished || controller.signal.aborted,
      async join(entry) {
        if (entry.signal.aborted || relay.now() >= entry.deadline) {
          callers.delete(entry);
          syncFlight();
          return null;
        }
        callers.add(entry);
        syncFlight();
        if (done === null) done = run();
        const stopped = /** @type {PromiseWithResolvers<null>} */ (Promise.withResolvers());
        const onAbort = () => {
          callers.delete(entry);
          syncFlight();
          stopped.resolve(null);
        };
        entry.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const res = await Promise.race([done, stopped.promise]);
          return entry.signal.aborted || relay.now() >= entry.deadline ? null : res;
        } finally {
          entry.signal.removeEventListener('abort', onAbort);
          callers.delete(entry);
          syncFlight();
        }
      },
    };
    return flight;
  };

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

    try {
      while (active()) {
        /** @type {FlightCaller} */
        const entry = { ask, signal, deadline };
        let flight = inFlight.get(inFlightKey);
        if (!flight || flight.finished()) {
          flight = createFlight(inFlightKey, ask, match, entry);
          inFlight.set(inFlightKey, flight);
        }
        const shared = await flight.join(entry);
        if (!shared || !active()) return pending;
        if (shared.outcome === 'recheck' || (shared.outcome === 'poll' && shared.askExpires <= relay.now())) {
          continue;
        }
        if (shared.outcome === 'failed') return pending;
        if (shared.outcome === 'result') return finish(shared.result);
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
