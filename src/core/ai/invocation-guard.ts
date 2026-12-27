import { normalizeChatSdkUsage } from '../budget/chat-pricing.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readSpendHook } from '../spend-hook/setting.ts';
import { paidCallsAreOff, paidCallsOffError, paidModelBlocked } from '../paid-calls-off.ts';

export interface AIInvocation {
  operation: string;
  model: string;
  kind: 'chat' | 'embedding' | 'rerank' | 'multimodal' | 'decide' | 'transcription' | 'web_search';
  maxInputTokens?: number;
  maxOutputTokens?: number;
  cacheWriteTtl?: '5m' | '1h';
  /** The input tokens the request is estimated at, for meters when the provider reports no usage. */
  estimatedInputTokens?: number;
  /** The embedding of a search's own words, not of a page. */
  forSearch?: boolean;
  /** What the call costs when its price isn't by tokens (a web search). */
  estimatedCostUsd?: number;
  /** `batch`: the call is an Anthropic batch, billed at the batch rate (model-pricing.ts pricingForRoute). */
  route?: 'batch';
  /** Called once the guards admit the call, with the ids of the spend-meter holds they took (mcp_spend_reservations). */
  onAdmitted?: (reservationIds: readonly string[]) => void;
  /**
   * On success, leave spend-meter holds open at their maximum instead of settling them at the call's usage: a batch is
   * billed a day later, and the caller settles each hold by id at the actual cost then. Other guards settle as usual.
   */
  deferSettle?: boolean;
}
export interface AIInvocationUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
}
export interface AIInvocationPermit {
  settle(usage: AIInvocationUsage | null): Promise<void>;
  /** The spend-meter holds this permit took. */
  reservationIds?: readonly string[];
  /** Keep those holds open (counted at their maximum) for a later settle by id; a permit without it settles instead. */
  defer?(usage: AIInvocationUsage | null): Promise<void>;
}

function settleOrDefer(permit: AIInvocationPermit, usage: AIInvocationUsage | null): Promise<void> {
  return permit.defer ? permit.defer(usage) : permit.settle(usage);
}
export type AIInvocationGuard = (call: AIInvocation) => Promise<AIInvocationPermit>;
/** `preflightOnly`: it checks each call and holds nothing (a `keepRetries` preflight with no guard around it). */
type InstalledGuard = AIInvocationGuard & { preflightOnly?: boolean };
const guards = new AsyncLocalStorage<InstalledGuard>();
const refused = new WeakSet<object>();

/** Preserve admission refusals through provider fallback/error normalization. */
export function isAIInvocationPolicyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refused.has(error);
}

/** Isolated to this async job; concurrent local work never inherits its owner. */
export function withAIInvocationGuard<T>(guard: AIInvocationGuard, run: () => Promise<T>, opts: { inherit?: boolean } = {}): Promise<T> {
  const parent = opts.inherit ? guards.getStore() : undefined;
  if (!parent) return guards.run(guard, run);
  return guards.run(async call => {
    const outer = await parent(call);
    let inner: AIInvocationPermit;
    try { inner = await guard(call); }
    // #9086: nothing was dispatched, so release the outer hold at zero usage instead of keeping it as unknown.
    catch (error) { await outer.settle({ inputTokens: 0, outputTokens: 0 }); throw error; }
    return { settle: async usage => { await outer.settle(usage); await inner.settle(usage); },
      reservationIds: [...outer.reservationIds ?? [], ...inner.reservationIds ?? []],
      defer: async usage => { await settleOrDefer(outer, usage); await settleOrDefer(inner, usage); } };
  }, run);
}
/** `keepRetries`: with no guard around it the preflight only checks, so `hasAIInvocationGuard` stays false and the SDK keeps its own retries. */
export function withAIInvocationPreflight<T>(preflight: (call: AIInvocation) => Promise<void>, run: () => Promise<T>, opts: { keepRetries?: boolean } = {}): Promise<T> {
  const parent = guards.getStore();
  const guard: InstalledGuard = async call => {
    await preflight(call);
    return parent ? parent(call) : { settle: async () => {} };
  };
  guard.preflightOnly = opts.keepRetries === true && !hasAIInvocationGuard();
  return guards.run(guard, run);
}
/** True where paid calls are off too: every call must then reach `invokeAI`, which refuses it. */
export function hasAIInvocationGuard(): boolean { return paidCallsAreOff() || (guards.getStore() !== undefined && !hasAIInvocationPreflightOnly()); }
/** True inside a `keepRetries` preflight with no guard around it: each call must still go through `invokeAI`. */
export function hasAIInvocationPreflightOnly(): boolean { return guards.getStore()?.preflightOnly === true; }
/** `model` for one `invokeAI` call: under a `keepRetries` preflight, the SDK's second and later attempts run the preflight again. */
export function preflightRetries<M>(model: M, call: AIInvocation): M {
  const guard = guards.getStore();
  if (!guard?.preflightOnly || typeof model !== 'object' || model === null) return model;
  let attempts = 0;
  return new Proxy(model, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (key !== 'doEmbed' && key !== 'doGenerate') return value.bind(target);
    return async (...args: unknown[]) => {
      if (attempts++) await admit(guard, call);
      return value.apply(target, args);
    };
  } });
}

/**
 * Who a model call is for: the write request, effect, job or cycle phase that
 * caused it. Set by the persistence effect dispatcher, the facts queue, the job
 * worker and the cycle runner; read by invocation observers.
 */
export interface AIAttribution {
  request_id?: string;
  effect?: string;
  job_id?: number | string;
  job_name?: string;
  phase?: string;
  /** The source a brain-wide phase is working on. */
  source_id?: string;
}
const attributions = new AsyncLocalStorage<AIAttribution>();

/** Run `fn` with `patch` merged over the current attribution. */
export function withAIAttribution<T>(patch: AIAttribution, fn: () => T): T {
  return attributions.run({ ...attributions.getStore(), ...patch }, fn);
}
export function currentAIAttribution(): AIAttribution | null { return attributions.getStore() ?? null; }

/**
 * One observed model call. Observation never changes execution: retries,
 * token defaults and admission behave exactly as with no observer installed.
 * Usage is the provider-reported usage of the call's final attempt.
 */
export interface AIInvocationEvent {
  call: AIInvocation;
  outcome: 'ok' | 'error' | 'refused';
  usage: AIInvocationUsage | null;
  startedAt: number;
  ms: number;
  attribution: AIAttribution | null;
}
export type AIInvocationObserver = (event: AIInvocationEvent) => void;
const observers = new Set<AIInvocationObserver>();
let observerFailures = 0;

/** Register an observer of every model call in this process. Returns its disposer; adding the same function twice is a no-op. */
export function observeAIInvocations(observer: AIInvocationObserver): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}
const meters = new AsyncLocalStorage<AIInvocationObserver>();
/** True when a global observer or an enclosing meter (`withAIInvocationMeter`) would see a call. */
export function hasAIInvocationObservers(): boolean { return observers.size > 0 || meters.getStore() !== undefined; }

/** Observe only the model calls made inside `run` (one search request's cost); an enclosing meter still sees them. */
export function withAIInvocationMeter<T>(meter: AIInvocationObserver, run: () => Promise<T>): Promise<T> {
  const parent = meters.getStore();
  return meters.run(parent ? event => { parent(event); meter(event); } : meter, run);
}
/** Observer throws are swallowed and counted here, never surfaced to the call. */
export function aiInvocationObserverFailures(): number { return observerFailures; }

function notifyObservers(event: AIInvocationEvent): void {
  for (const observer of observers) {
    try { observer(event); } catch { observerFailures += 1; }
  }
}

/**
 * One provider attempt. No guessed usage, no release on an ambiguous failure:
 * a failed attempt settles null (keep the maximum) unless `rejected` proves the
 * provider refused the request unbilled.
 */
export async function invokeAI<T>(call: AIInvocation, run: () => Promise<T>, usage: (result: T) => AIInvocationUsage | null | Promise<AIInvocationUsage | null>,
  rejected?: (error: unknown) => AIInvocationUsage | null): Promise<T> {
  const meter = meters.getStore();
  if (observers.size === 0 && !meter) return admitAndRun(call, run, usage, rejected);
  const startedAt = Date.now();
  let outcome: AIInvocationEvent['outcome'] = 'error';
  let measured: AIInvocationUsage | null = null;
  try {
    const result = await admitAndRun(call, run, usage, rejected);
    outcome = 'ok';
    try { measured = await usage(result); } catch { measured = null; }
    return result;
  } catch (error) {
    if (isAIInvocationPolicyError(error)) outcome = 'refused';
    throw error;
  } finally {
    const event: AIInvocationEvent = { call, outcome, usage: measured, startedAt, ms: Date.now() - startedAt, attribution: currentAIAttribution() };
    notifyObservers(event);
    if (meter) { try { meter(event); } catch { observerFailures += 1; } }
  }
}

async function admit(guard: AIInvocationGuard, call: AIInvocation): Promise<AIInvocationPermit> {
  try { return await guard(call); }
  catch (error) {
    if (typeof error === 'object' && error !== null) refused.add(error);
    throw error;
  }
}

async function admitAndRun<T>(call: AIInvocation, run: () => Promise<T>, usage: (result: T) => AIInvocationUsage | null | Promise<AIInvocationUsage | null>,
  rejected?: (error: unknown) => AIInvocationUsage | null): Promise<T> {
  if (paidModelBlocked(call.model, call.kind === 'web_search' ? 'chat' : call.kind)) {
    const error = paidCallsOffError('This request');
    refused.add(error);
    throw error;
  }
  const guard = guards.getStore();
  return withSpendHook(call, guard ? () => runGuarded(guard, call, run, usage, rejected) : run, usage, rejected);
}

/**
 * Asks the user's own program (`spend.hook`, spend-hook/hook.ts) before `run` and tells it the usage after. Its "stop"
 * throws `SpendHookStop`, a policy refusal like a guard's. It holds nothing and retries nothing, so it isn't a guard.
 */
export async function withSpendHook<T>(call: AIInvocation, run: () => Promise<T>, usage: (result: T) => AIInvocationUsage | null | Promise<AIInvocationUsage | null>,
  rejected?: (error: unknown) => AIInvocationUsage | null): Promise<T> {
  const setting = readSpendHook();
  if (!setting) return run();
  let after: ((outcome: 'ok' | 'error', usage: AIInvocationUsage | null) => Promise<void>) | null;
  try { after = await (await import('../spend-hook/hook.ts')).askSpendHook(setting, call, currentAIAttribution()); }
  catch (error) {
    if (typeof error === 'object' && error !== null) refused.add(error);
    throw error;
  }
  if (!after) return run();
  let result: T;
  try { result = await run(); }
  catch (error) {
    await after('error', isAIInvocationPolicyError(error) ? { inputTokens: 0, outputTokens: 0 } : rejected?.(error) ?? null);
    throw error;
  }
  let measured: AIInvocationUsage | null = null;
  if (!call.deferSettle) try { measured = await usage(result); } catch { measured = null; }
  await after('ok', measured);
  return result;
}

async function runGuarded<T>(guard: AIInvocationGuard, call: AIInvocation, run: () => Promise<T>, usage: (result: T) => AIInvocationUsage | null | Promise<AIInvocationUsage | null>,
  rejected?: (error: unknown) => AIInvocationUsage | null): Promise<T> {
  const permit = await admit(guard, call);
  call.onAdmitted?.(permit.reservationIds ?? []);
  let result: T;
  try { result = await run(); }
  catch (error) { await permit.settle(rejected?.(error) ?? null); throw error; }
  let measured: AIInvocationUsage | null;
  try { measured = await usage(result); }
  catch (error) { await permit.settle(null); throw error; }
  await (call.deferSettle ? settleOrDefer(permit, measured) : permit.settle(measured));
  return result;
}

export function sdkInvocationUsage(result: unknown): AIInvocationUsage | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, any>;
  const u = r.usage;
  if (!u || typeof u !== 'object') return null;
  const tokensOnly = u.tokens ?? u.total_tokens;
  const normalized = normalizeChatSdkUsage(tokensOnly === undefined ? u : {
    ...u, inputTokens: u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? tokensOnly,
    outputTokens: u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? 0,
  }, r.providerMetadata);
  if (normalized.unknownUsage) return null;
  const { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheWrite5mTokens, cacheWrite1hTokens, hasExplicitCacheWriteSplit } = normalized;
  return { inputTokens: uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    ...(hasExplicitCacheWriteSplit ? { cacheWrite5mTokens, cacheWrite1hTokens } : {}) };
}

export async function responseInvocationUsage(response: Response): Promise<AIInvocationUsage | null> {
  try { return sdkInvocationUsage(await response.clone().json()); } catch { return null; }
}
