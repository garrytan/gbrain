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
const MAX_TERMINAL_SLOTS = 4096;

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
        if (Array.isArray(page?.messages)) messages.push(...page.messages);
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
 * @returns {number | null}
 */
function findLiveAskMaxExpires(messages, ask, opts, now) {
  /** @type {number | null} */
  let maxExpires = null;
  for (const msg of messages) {
    if (!msg || !Object.hasOwn(msg, 'from') || !Object.hasOwn(msg, 'text')
      || typeof msg.from !== 'string' || !msg.from || msg.from === opts.coordinatorPeer
      || (opts.selfPeer !== undefined && msg.from !== opts.selfPeer)) continue;
    const env = parseWireEnvelope(msg.text);
    if (env?.kind !== 'ask' || env.requestId !== ask.requestId || env.job !== ask.job
      || env.worker !== ask.worker || env.targetRevision !== ask.targetRevision || env.askDigest !== ask.askDigest) continue;
    const valid = verifiedAsk(env);
    if (valid !== null && valid.ask.expires > now && (maxExpires === null || valid.ask.expires > maxExpires)) {
      maxExpires = valid.ask.expires;
    }
  }
  return maxExpires;
}

/** @param {import('./index.mjs').RelaySendResult | undefined} res */
function isSendTerminalUnavailable(res) {
  return Boolean(res && (res.credentials_masked === true || res.withheld === true));
}

/** @param {import('./index.mjs').RelaySendResult | undefined} res */
function isSendTransportFailure(res) {
  return Boolean(res && (res.ok === false || res.delivered_whole === false));
}

/** @typedef {{ promise: Promise<import('./index.mjs').RelaySendResult>, settled: boolean, rejected: boolean, result: import('./index.mjs').RelaySendResult | undefined, askExpires: number, waiters: Set<() => void> }} SendAttempt */

/** @param {SendAttempt | null | undefined} send */
function isSettledUnavailable(send) {
  return Boolean(send && send.settled && !send.rejected && isSendTerminalUnavailable(send.result));
}
/** @typedef {{ outcome: 'result', result: LookupResult } | { outcome: 'poll', askExpires: number, pendingSend?: SendAttempt | null } | { outcome: 'recheck' } | { outcome: 'failed' }} InitialPhaseOutcome */
/** @typedef {{ ask: AskEnvelope, signal: AbortSignal, deadline: number }} FlightCaller */
/** @typedef {{ join: (caller: FlightCaller) => Promise<InitialPhaseOutcome | null>, finished: () => boolean }} InitialFlight */
/** @typedef {{ activeFlight: InitialFlight | null, activeSend: SendAttempt | null, unavailableUntil: number }} RequestSlot */

/** @param {AskContextLookupOptions} opts @returns {ReturnType<import('./index.mjs').createAskContextLookup>} */
export function createAskContextLookup(opts) {
  const relay = relayForPair(opts, opts.coordinatorPeer);
  const {
    waitBudgetMs = DEFAULT_WAIT_BUDGET_MS, initialPollMs = DEFAULT_INITIAL_POLL_MS,
    maxPollMs = DEFAULT_MAX_POLL_MS, maxPollsPerCall = DEFAULT_MAX_POLLS_PER_CALL,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS, sleep = defaultSleep,
  } = opts;
  if (!Number.isSafeInteger(maxPollsPerCall) || maxPollsPerCall < 0) throw new RangeError('Invalid poll limit');
  /** @type {Map<string, RequestSlot>} */
  const slots = new Map();
  /** @type {Set<() => void>} */
  const capacityWaiters = new Set();

  const notifyCapacity = () => {
    for (const wake of capacityWaiters) wake();
  };

  /** @param {string} key @returns {RequestSlot} */
  const getOrCreateSlot = key => {
    let slot = slots.get(key);
    if (!slot) {
      slot = { activeFlight: null, activeSend: null, unavailableUntil: 0 };
      slots.set(key, slot);
    }
    return slot;
  };

  /** @param {string} key @param {RequestSlot} slot @param {number} nowMs */
  const releaseSlotIfIdle = (key, slot, nowMs) => {
    if (slot.activeSend && (slot.activeSend.settled || slot.activeSend.askExpires <= nowMs)) {
      slot.activeSend = null;
    }
    if (slot.unavailableUntil <= nowMs) slot.unavailableUntil = 0;
    if (!slot.activeFlight && !slot.activeSend && slot.unavailableUntil === 0 && slots.get(key) === slot) {
      slots.delete(key);
    }
  };

  /** @param {string} key @param {RequestSlot} slot @param {number} askExpires @param {number} nowMs */
  const rememberTerminalUnavailable = (key, slot, askExpires, nowMs) => {
    if (askExpires <= nowMs) return;
    if (askExpires > slot.unavailableUntil) slot.unavailableUntil = askExpires;
    if (slots.get(key) === slot) {
      slots.delete(key);
      slots.set(key, slot);
    }
    if (slots.size <= MAX_TERMINAL_SLOTS) return;
    for (const [k, s] of slots.entries()) {
      if (!s.activeFlight && !s.activeSend && s.unavailableUntil <= nowMs) slots.delete(k);
      if (slots.size <= MAX_TERMINAL_SLOTS) return;
    }
    for (const [k, s] of slots.entries()) {
      if (!s.activeFlight && !s.activeSend && k !== key) {
        slots.delete(k);
        if (slots.size <= MAX_TERMINAL_SLOTS) return;
      }
    }
  };

  /** @param {number} nowMs */
  const liveSendStats = nowMs => {
    let count = 0;
    let earliestExpiry = Infinity;
    for (const [key, slot] of slots.entries()) {
      const send = slot.activeSend;
      if (send && (send.settled || send.askExpires <= nowMs)) {
        slot.activeSend = null;
      }
      if (slot.unavailableUntil <= nowMs) slot.unavailableUntil = 0;
      if (slot.activeSend) {
        count++;
        if (slot.activeSend.askExpires < earliestExpiry) earliestExpiry = slot.activeSend.askExpires;
      } else if (!slot.activeFlight && slot.unavailableUntil === 0) {
        slots.delete(key);
      }
    }
    return { count, earliestExpiry };
  };

  /** @param {string} key @param {RequestSlot} slot @param {SendAttempt} rec */
  const trackActiveSend = (key, slot, rec) => {
    slot.activeSend = rec;
    const finishSend = () => {
      if (slot.activeSend === rec) slot.activeSend = null;
      const nowMs = relay.now();
      if (isSettledUnavailable(rec)) rememberTerminalUnavailable(key, slot, rec.askExpires, nowMs);
      releaseSlotIfIdle(key, slot, nowMs);
      for (const wake of rec.waiters) wake();
      rec.waiters.clear();
      notifyCapacity();
    };
    rec.promise.then(
      res => {
        rec.settled = true;
        rec.result = res;
        finishSend();
      },
      () => {
        rec.settled = true;
        rec.rejected = true;
        finishSend();
      },
    );
  };

  /**
   * @param {AbortSignal} signal
   * @param {number | (() => number)} deadline
   * @param {SendAttempt | null} watched
   */
  const historyWatchingSend = async (signal, deadline, watched) => {
    if (!watched) return relay.history(signal, deadline);
    if (isSettledUnavailable(watched)) return null;
    const getDeadline = typeof deadline === 'function' ? deadline : () => deadline;
    const wake = new AbortController();
    const combined = AbortSignal.any([signal, wake.signal]);
    /** @type {ReturnType<typeof setTimeout> | null} */
    let graceTimer = null;
    const scheduleAbort = () => {
      if (wake.signal.aborted || graceTimer !== null) return;
      const rem = getDeadline() - relay.now();
      const grace = rem <= 20 ? 0 : Math.min(25, Math.floor(rem / 4));
      if (grace === 0) wake.abort();
      else graceTimer = setTimeout(() => { graceTimer = null; wake.abort(); }, grace);
    };
    const onSettled = () => {
      if (isSettledUnavailable(watched)) scheduleAbort();
    };
    watched.waiters.add(onSettled);
    try {
      if (isSettledUnavailable(watched)) return null;
      return await relay.history(combined, deadline);
    } catch (err) {
      if (wake.signal.aborted && isSettledUnavailable(watched) && !signal.aborted) return null;
      throw err;
    } finally {
      if (graceTimer !== null) clearTimeout(graceTimer);
      watched.waiters.delete(onSettled);
    }
  };

  /** @param {number} ms @param {AbortSignal} signal @param {() => boolean} isExpired */
  const waitForSendCapacity = async (ms, signal, isExpired) => {
    signal.throwIfAborted();
    if (!(ms > 0) || isExpired()) throw new Error('Call deadline reached');
    const waiter = Promise.withResolvers();
    const onWake = () => waiter.resolve(undefined);
    const onAbort = () => waiter.reject(signal.reason);
    const timer = setTimeout(onWake, timerDelay(ms));
    capacityWaiters.add(onWake);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await waiter.promise;
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
      capacityWaiters.delete(onWake);
      signal.removeEventListener('abort', onAbort);
    }
  };

  /**
   * @param {number} remaining
   * @param {number} waitMs
   * @param {AbortSignal} signal
   * @param {() => boolean} isExpired
   * @param {SendAttempt | null} watchedSend
   */
  const waitPoll = async (remaining, waitMs, signal, isExpired, watchedSend) => {
    if (!watchedSend || watchedSend.settled) {
      await boundedCall(remaining, signal, isExpired, s => sleep(waitMs, s));
      return;
    }
    const wake = new AbortController();
    const combined = AbortSignal.any([signal, wake.signal]);
    const onSettled = () => {
      if (watchedSend.rejected || isSendTerminalUnavailable(watchedSend.result) || isSendTransportFailure(watchedSend.result)) {
        wake.abort();
      }
    };
    watchedSend.waiters.add(onSettled);
    try {
      await boundedCall(remaining, combined, isExpired, s => sleep(waitMs, s));
    } catch (err) {
      if (wake.signal.aborted && !signal.aborted && !isExpired()) return;
      throw err;
    } finally {
      watchedSend.waiters.delete(onSettled);
    }
  };

  /**
   * @param {string} inFlightKey
   * @param {RequestSlot} slot
   * @param {AskEnvelope} initialAsk
   * @param {import('./index.mjs').AnswerMatch} match
   * @param {FlightCaller} firstCaller
   * @returns {InitialFlight}
   */
  const createFlight = (inFlightKey, slot, initialAsk, match, firstCaller) => {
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

    const finalizeFlight = () => {
      clearTimer();
      isFinished = true;
      if (slot.activeFlight === flight) slot.activeFlight = null;
      releaseSlotIfIdle(inFlightKey, slot, relay.now());
    };

    /** @returns {Promise<InitialPhaseOutcome>} */
    const run = async () => {
      /** @type {SendAttempt | null} */
      let currentSend = null;
      /** @type {SendAttempt | null} */
      let observedSend = null;
      /** @returns {Promise<InitialPhaseOutcome | null>} */
      const readHistoryPhase = async () => {
        const messages = await historyWatchingSend(controller.signal, getFlightDeadline, observedSend);
        if (!syncFlight()) return { outcome: 'recheck' };
        if (messages === null) return { outcome: 'result', result: { status: 'unavailable' } };
        const answer = reduceAnswerMessages(messages, match);
        if (answer) return { outcome: 'result', result: answer };
        if (isSettledUnavailable(observedSend) || slot.unavailableUntil > relay.now()) {
          return { outcome: 'result', result: { status: 'unavailable' } };
        }
        const liveAskExpires = findLiveAskMaxExpires(messages, initialAsk, opts, relay.now());
        if (liveAskExpires !== null) {
          const active = slot.activeSend && !slot.activeSend.settled ? slot.activeSend : null;
          return { outcome: 'poll', askExpires: liveAskExpires, pendingSend: active };
        }
        return null;
      };
      /** @returns {InitialPhaseOutcome | null} */
      const checkPriorSend = () => {
        const prior = slot.activeSend;
        if (!prior) return null;
        if (prior.settled || prior.askExpires <= relay.now()) {
          slot.activeSend = null;
          return isSettledUnavailable(prior) ? { outcome: 'result', result: { status: 'unavailable' } } : null;
        }
        return { outcome: 'poll', askExpires: prior.askExpires, pendingSend: prior };
      };
      try {
        if (!syncFlight()) return { outcome: 'recheck' };
        observedSend = slot.activeSend;
        let phase = await readHistoryPhase();
        if (phase) return phase;
        if (observedSend?.settled) {
          phase = await readHistoryPhase();
          if (phase) return phase;
        }
        phase = checkPriorSend();
        if (phase) return phase;

        for (;;) {
          const stats = liveSendStats(relay.now());
          if (stats.count < MAX_PENDING_SENDS) break;
          if (!syncFlight()) return { outcome: 'recheck' };
          const flightDeadline = getFlightDeadline();
          const rem = Math.min(flightDeadline, stats.earliestExpiry) - relay.now();
          if (!(rem > 0)) {
            if (relay.now() >= flightDeadline) return { outcome: 'recheck' };
            continue;
          }
          observedSend = slot.activeSend;
          await waitForSendCapacity(rem, controller.signal, () => relay.now() >= getFlightDeadline());
          if (!syncFlight()) return { outcome: 'recheck' };
          phase = await readHistoryPhase() ?? checkPriorSend();
          if (phase) return phase;
        }

        const beforeSend = syncFlight();
        if (!beforeSend) return { outcome: 'recheck' };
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
            currentSend = {
              promise: work,
              settled: false,
              rejected: false,
              result: undefined,
              askExpires: bestAsk.expires,
              waiters: new Set(),
            };
            trackActiveSend(inFlightKey, slot, currentSend);
            if (slot.activeFlight === flight) slot.activeFlight = null;
          });
          if (!syncFlight()) return { outcome: 'recheck' };
          if (isSendTerminalUnavailable(sent)) {
            rememberTerminalUnavailable(inFlightKey, slot, bestAsk.expires, relay.now());
            return { outcome: 'result', result: { status: 'unavailable' } };
          }
          if (isSendTransportFailure(sent)) {
            needsReconcile = true;
          }
        } catch {
          if (!syncFlight()) return { outcome: 'recheck' };
          needsReconcile = true;
        }

        if (needsReconcile) {
          if (!syncFlight()) return { outcome: 'recheck' };
          const snapshot = await historyWatchingSend(controller.signal, getFlightDeadline, currentSend);
          if (!syncFlight()) return { outcome: 'recheck' };
          if (snapshot === null) return { outcome: 'result', result: { status: 'unavailable' } };
          const reconciled = reduceAnswerMessages(snapshot, match);
          if (reconciled) return { outcome: 'result', result: reconciled };
        }
        if (!syncFlight()) return { outcome: 'recheck' };
        if (isSettledUnavailable(currentSend)) return { outcome: 'result', result: { status: 'unavailable' } };
        const unsettled = currentSend && !/** @type {SendAttempt} */ (currentSend).settled ? currentSend : null;
        return { outcome: 'poll', askExpires: bestAsk.expires, pendingSend: unsettled };
      } catch {
        if (isSettledUnavailable(currentSend) || isSettledUnavailable(observedSend) || slot.unavailableUntil > relay.now()) {
          return syncFlight() ? { outcome: 'result', result: { status: 'unavailable' } } : { outcome: 'recheck' };
        }
        return syncFlight() ? { outcome: 'failed' } : { outcome: 'recheck' };
      } finally {
        finalizeFlight();
      }
    };

    /** @type {Promise<InitialPhaseOutcome> | null} */
    let done = null;
    const leaveEntry = (/** @type {FlightCaller} */ entry) => {
      callers.delete(entry);
      if (!syncFlight() && done === null) finalizeFlight();
    };

    /** @type {InitialFlight} */
    const flight = {
      finished: () => isFinished || controller.signal.aborted,
      async join(entry) {
        if (entry.signal.aborted || relay.now() >= entry.deadline) {
          leaveEntry(entry);
          return null;
        }
        const stopped = /** @type {PromiseWithResolvers<null>} */ (Promise.withResolvers());
        const onAbort = () => {
          leaveEntry(entry);
          stopped.resolve(null);
        };
        entry.signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (entry.signal.aborted || relay.now() >= entry.deadline) {
            leaveEntry(entry);
            return null;
          }
          callers.add(entry);
          syncFlight();
          if (done === null) done = run();
          const res = await Promise.race([done, stopped.promise]);
          return entry.signal.aborted || relay.now() >= entry.deadline ? null : res;
        } finally {
          entry.signal.removeEventListener('abort', onAbort);
          leaveEntry(entry);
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

    /** @type {SendAttempt | null} */
    let watchedSend = null;
    const inspectWatched = () => {
      if (!watchedSend?.settled) return 'pending';
      const settled = watchedSend;
      watchedSend = null;
      if (!settled.rejected && isSendTerminalUnavailable(settled.result)) return 'unavailable';
      if (settled.rejected || isSendTransportFailure(settled.result)) return 'retry';
      return 'ok';
    };
    try {
      let pollsUsed = 0;
      let delay = Math.min(initialPollMs, maxPollMs);
      while (active()) {
        /** @type {FlightCaller} */
        const entry = { ask, signal, deadline };
        const slot = getOrCreateSlot(inFlightKey);
        let flight = slot.activeFlight;
        if (!flight || flight.finished()) {
          flight = createFlight(inFlightKey, slot, ask, match, entry);
          slot.activeFlight = flight;
        }
        const shared = await flight.join(entry);
        if (!shared || !active()) return pending;
        if (shared.outcome === 'recheck') continue;
        if (shared.outcome === 'failed') return pending;
        if (shared.outcome === 'result') return finish(shared.result);

        watchedSend = shared.pendingSend ?? null;
        const preStatus = inspectWatched();
        if (preStatus === 'unavailable') return finish({ status: 'unavailable' });
        if (preStatus === 'retry') continue;

        let needResendCheck = false;
        while (pollsUsed < maxPollsPerCall && active()) {
          const beforeStatus = inspectWatched();
          if (beforeStatus === 'unavailable') return finish({ status: 'unavailable' });
          if (beforeStatus === 'retry' || shared.askExpires <= relay.now()) { needResendCheck = true; break; }
          const remaining = deadline - relay.now();
          const untilAskExpiry = Number.isFinite(shared.askExpires) ? Math.max(1, shared.askExpires - relay.now()) : remaining;
          await waitPoll(remaining, Math.min(delay, remaining, untilAskExpiry), signal, () => relay.now() >= deadline, watchedSend);
          if (!active()) return pending;
          const afterStatus = inspectWatched();
          if (afterStatus === 'unavailable') return finish({ status: 'unavailable' });
          if (afterStatus === 'retry') { needResendCheck = true; break; }
          pollsUsed++;
          const snapshot = await historyWatchingSend(signal, deadline, watchedSend);
          if (!active()) return pending;
          if (snapshot === null) return finish({ status: 'unavailable' });
          const answer = reduceAnswerMessages(snapshot, match);
          if (answer) return finish(answer);
          delay = Math.min(delay * 2, maxPollMs);
        }
        if (inspectWatched() === 'unavailable') return finish({ status: 'unavailable' });
        if (needResendCheck) continue;
        break;
      }
    } catch {
      return isSettledUnavailable(watchedSend) ? finish({ status: 'unavailable' }) : pending;
    }
    return pending;
  };
}
