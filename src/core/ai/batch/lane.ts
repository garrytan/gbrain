/**
 * The batch lane (#9820): an opt-in route that sends a phase's model requests
 * to Anthropic's Message Batches API at the batch rate and applies the answers
 * on a later run through the phase's own code.
 *
 * - capture: the phase calls `lane.chat(origin, opts)`. It runs the real
 *   `chat()` path on an isolated client whose local fetch records the exact
 *   request body and stops (`pending`), or, when this exact request already
 *   has a stored answer, returns it as the HTTP reply (`answer`), so stop
 *   reason, usage, cache tokens and refusals parse exactly as on the normal
 *   route. Neither touches the network, the budget tracker or usage records.
 * - submit: after the phase's loop, every captured item is rechecked (opt-out,
 *   permission, privacy), bounded, held against the run's cap at the batch
 *   rate, written to the ledger and sent once.
 * - pickup: at the next phase start (or `gbrain batch pickup`), ended batches
 *   are collected under their fixed manifest, settled per attempt and deleted
 *   at the provider once every answer is stored.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { BrainEngine } from '../../engine.ts';
import { batchLaneEligibility, chatOnBatchLane, type ChatOpts, type ChatResult } from '../gateway.ts';
import { invokeAI, isAIInvocationPolicyError } from '../invocation-guard.ts';
import { recordChatUsage } from '../chat-usage.ts';
import { settle as settleSpendHold } from '../../minions/budget-meter.ts';
import { resolveChatContextTokens } from '../model-resolver.ts';
import { priceFor, type PricingOverrides } from '../../budget/reservation-cost.ts';
import { BudgetExhausted, loadPricingOverrides, type BudgetTracker } from '../../budget/budget-tracker.ts';
import { priceAtPromptSize, pricingForRoute } from '../../model-pricing.ts';
import { AnthropicBatches, BatchProviderError, BatchScopeRefused, scopeFingerprint, type ProviderResultLine } from './anthropic-batches.ts';
import { BatchLaneUnsupported, BatchQueued, batchSignalOf } from './errors.ts';
import * as ledger from './ledger.ts';
import type { BatchOrigin, BatchPhase, BatchRow, BatchState, ItemRow } from './ledger.ts';

/** A request returns to the normal route after this many batch attempts without an answer. */
export const MAX_BATCH_ATTEMPTS = 2;
/** Provider limits per batch: 100,000 requests and 256 MB; the lane splits well under the size limit. */
const PROVIDER_MAX_REQUESTS = 100_000;
const MAX_BATCH_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_REQUESTS = 10_000;
/** An unconfirmed send that no provider batch matches after this long is released: Anthropic ends every batch within 24 hours. */
export const UNCONFIRMED_RELEASE_MS = 25 * 60 * 60 * 1000;
/** Reconciliation reads at most this many pages (100 batches each) back to the send's time before it waits for the next pickup. */
const MAX_LIST_PAGES = 50;
/** Reconciliation reads the listing this far back past the send's time, so a clock that differs from Anthropic's by up to this much still finds the batch. */
const LIST_SKEW_MS = 10 * 60 * 1000;
/** Bumped when the private-upload warning text changes; a grant records the version the owner saw. */
export const RETENTION_WARNING_VERSION = 1;
export const RETENTION_WARNING =
  'Anthropic keeps a batch and its results for up to 29 days, and batches are not covered by zero data retention. ' +
  'gbrain deletes each batch at Anthropic once its answers are stored, but until then the text you allow is held there.';

export interface BatchLaneDeps {
  /** The provider client for a key (tests inject a fake transport). */
  transport?: (apiKey: string) => AnthropicBatches;
  /** The lane chat (tests can wrap it). */
  chatOnLane?: typeof chatOnBatchLane;
}

export type LaneChatOutcome =
  | { kind: 'answer'; result: ChatResult; itemId: number }
  | { kind: 'pending' }
  | { kind: 'sync'; reason: string }
  | { kind: 'skip' };

interface Captured { origin: BatchOrigin; hash: string; params: Record<string, unknown>; bytes: number }

export interface SubmitReport {
  captured: number; dropped_recheck: number; unbounded: number; budget_stopped: number; submitted: number; batches: string[];
  reserved_usd: number; unknown_submission: number; refused: string | null;
  /** Requests now in a batch, confirmed or not; every other captured request is asked again on a later run. */
  waiting: number;
}

export interface PickupReport {
  batches_checked: number; collected: number; deleted: number; quarantined: number; held_scope: number; unknown_adopted: number; unknown_released: number;
  answers_stored: number; requeued: number; config_errors: number; discarded: number; settled_usd: number; expired_answers: number;
  /** Batches Anthropic no longer holds (404 under the key that sent them): their requests return to the queue, counted as spent at their hold. */
  gone_released: number;
  errors: string[];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function headerValue(headers: unknown, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) return (headers.find(([k]) => String(k).toLowerCase() === name) ?? [])[1] ?? null;
  for (const [k, v] of Object.entries(headers as Record<string, string>)) if (k.toLowerCase() === name) return v;
  return null;
}

/**
 * Worst-case batch-rate USD of one request: an input bound priced at the
 * highest rate its tokens could bill (cache writes at the request's TTL, the
 * long-prompt tier when the bound passes it) plus its whole output cap, at the
 * batch rate. Null when the model has no price.
 */
export function worstCaseBatchUsd(model: string, params: Record<string, unknown>, inputBound: number, overrides?: PricingOverrides): number | null {
  const row = priceFor(model, 'chat', overrides)?.pricing;
  if (!row) return null;
  const p = pricingForRoute(priceAtPromptSize(row, inputBound), 'batch');
  const body = JSON.stringify(params);
  const writeRate = body.includes('"cache_control"') ? (body.includes('"ttl":"1h"') ? p.input * 2 : (p.cache_write ?? p.input)) : p.input;
  const maxTokens = Number(params.max_tokens ?? 0);
  if (!Number.isFinite(maxTokens) || maxTokens < 0) return null;
  return (inputBound * Math.max(p.input, writeRate) + maxTokens * p.output) / 1_000_000;
}

/** Actual batch-rate USD of one answered request, from the usage the provider reported. */
export function settledBatchUsd(model: string, usage: Record<string, unknown> | undefined, overrides?: PricingOverrides): number {
  const row = priceFor(model, 'chat', overrides)?.pricing;
  if (!row || !usage) return 0;
  const n = (k: string) => { const v = Number(usage[k] ?? 0); return Number.isFinite(v) && v > 0 ? v : 0; };
  const input = n('input_tokens'), output = n('output_tokens'), read = n('cache_read_input_tokens'), write = n('cache_creation_input_tokens');
  const p = pricingForRoute(priceAtPromptSize(row, input + read + write), 'batch');
  return (input * p.input + output * p.output + read * (p.cache_read ?? p.input) + write * (p.cache_write ?? p.input)) / 1_000_000;
}

function resultClass(line: ProviderResultLine): 'succeeded' | 'config' | 'retry' | 'unbilled' {
  const r = line.result;
  if (r.type === 'succeeded') return 'succeeded';
  if (r.type === 'canceled' || r.type === 'expired') return 'unbilled';
  const type = r.error?.error?.type ?? r.error?.type ?? '';
  return type === 'invalid_request_error' || type === 'not_found_error' || type === 'permission_error' ? 'config' : 'retry';
}

export interface OpenLaneOpts {
  phase: BatchPhase;
  sourceId: string;
  model: string;
  tracker: BudgetTracker | null;
  maxRequests?: number;
  pricingOverrides?: PricingOverrides;
  /** Apply stored answers only: a request with no answer is skipped, nothing is captured or sent. */
  replayOnly?: boolean;
  /**
   * The route is off but this source still has stored answers or requests in a batch: replay an answer, keep a request
   * in a batch waiting, and send every other request on the normal route. Nothing is captured.
   */
  captureOff?: boolean;
  deps?: BatchLaneDeps;
}

/** Open the lane for one phase run, or say why the run keeps the normal route. */
export async function openBatchLane(engine: BrainEngine, opts: OpenLaneOpts): Promise<BatchLane | { unavailable: string }> {
  const eligible = batchLaneEligibility(opts.model);
  if (!eligible.ok) return { unavailable: eligible.reason };
  if (!priceFor(opts.model, 'chat', opts.pricingOverrides)) return { unavailable: `no price is known for ${opts.model}, so its batch hold cannot be bounded` };
  if (!await ledger.ledgerPresent(engine)) return { unavailable: 'the batch ledger (migration v346) is not applied; run gbrain apply-migrations --yes' };
  const grant = await ledger.hasSourceGrant(engine, opts.sourceId);
  return new BatchLane(engine, opts, eligible.apiKey, grant);
}

/** Nothing was sent. The requests go back to the queue. */
class BatchKeyChanged extends Error {
  constructor() { super('model_batch_key_changed: the Anthropic key was switched off, removed or replaced while this batch was collected, so it was not sent'); this.name = 'BatchKeyChanged'; }
}

export class BatchLane {
  private readonly captured = new Map<string, Captured>();
  private readonly fingerprint: string;
  private submitDisabled: string | null = null;

  constructor(private readonly engine: BrainEngine, private readonly opts: OpenLaneOpts, private readonly apiKey: string, readonly privateGrant: boolean) {
    this.fingerprint = scopeFingerprint(apiKey);
  }

  /** Refuses when the key this lane opened with is no longer the one in use: a saved key can be stopped or replaced while requests are collected. */
  private transport(): AnthropicBatches {
    const now = batchLaneEligibility(this.opts.model);
    if (!now.ok || now.apiKey !== this.apiKey) throw new BatchKeyChanged();
    return this.opts.deps?.transport?.(this.apiKey) ?? new AnthropicBatches(this.apiKey);
  }

  get capturedCount(): number { return this.captured.size; }

  /**
   * One phase model call. `private` is the item's effective privacy: private
   * input rides the lane only when the owner granted this source incarnation.
   */
  async chat(origin: BatchOrigin, chatOpts: ChatOpts, item: { private: boolean }): Promise<LaneChatOutcome> {
    if (item.private && !this.privateGrant) return { kind: 'sync', reason: 'private_source_without_grant' };
    let replayed: ItemRow | null = null;
    const laneFetch = (async (_url: unknown, init?: RequestInit) => {
      if (headerValue(init?.headers, 'anthropic-beta')) throw new BatchLaneUnsupported('the request needs a beta header');
      const params = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      delete params.stream;
      const canonical = JSON.stringify(params);
      const hash = sha256(canonical);
      const row = await ledger.getItem(this.engine, this.opts.phase, this.opts.sourceId, origin, hash);
      if (row && (row.state === 'succeeded' || row.state === 'publishing') && row.result_body) {
        replayed = row;
        return new Response(row.result_body, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (this.opts.replayOnly) throw new BatchLaneUnsupported('replay_only_miss');
      if (row?.state === 'in_batch') throw new BatchQueued(hash);
      if (this.opts.captureOff) throw new BatchLaneUnsupported('route_not_batch');
      if (row && (row.state === 'failed_config' || (row.state === 'queued' && row.batch_attempts >= MAX_BATCH_ATTEMPTS))) {
        throw new BatchLaneUnsupported('item_returns_to_normal_route');
      }
      this.captured.set(`${origin.kind}:${origin.key}`, { origin, hash, params, bytes: canonical.length });
      throw new BatchQueued(hash);
    }) as typeof fetch;
    try {
      const result = await (this.opts.deps?.chatOnLane ?? chatOnBatchLane)(chatOpts, laneFetch);
      if (!replayed) throw new Error('model_batch_replay_missing: the lane returned an answer it did not replay');
      return { kind: 'answer', result, itemId: (replayed as ItemRow).id };
    } catch (err) {
      const signal = batchSignalOf(err);
      if (signal instanceof BatchQueued) return { kind: 'pending' };
      if (signal instanceof BatchLaneUnsupported) return signal.reason === 'replay_only_miss' ? { kind: 'skip' } : { kind: 'sync', reason: signal.reason };
      throw err;
    }
  }

  /** The phase consumed an answer. `pending` keeps the text until the publication commits (`publicationRef` names it). */
  async applied(itemId: number, publicationRef: string | null, pending = false): Promise<void> {
    await ledger.markApplied(this.engine, itemId, publicationRef, pending);
  }

  /** An item settled elsewhere (its managed write committed, or its origin left the phase) no longer keeps its answer. */
  async settleOrigin(origin: BatchOrigin): Promise<void> {
    await ledger.settlePublishingOrigin(this.engine, this.opts.phase, this.opts.sourceId, origin);
  }

  /**
   * Upper bound on a request's input tokens: the token count (only for items that passed the recheck), or the model's
   * enforced input ceiling when counting fails for any reason; a key the provider refuses is then refused at the send,
   * which counts the attempt.
   */
  private async inputBound(params: Record<string, unknown>, signal?: AbortSignal): Promise<number | null> {
    try {
      return await this.transport().countTokens(params, signal);
    } catch { // silent-read-ok: a failed count falls back to the ceiling below
    }
    try {
      const ceiling = resolveChatContextTokens(this.opts.model);
      return typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? ceiling : null;
    } catch { // silent-read-ok: no known ceiling means no bound; submit counts the item unbounded and leaves it unsent
      return null;
    }
  }

  /**
   * Send what this run captured. Order (review round 2): recheck each item
   * (`recheck` returns false for an item that opted out, lost permission or
   * became private without a grant) right before its token count, then recheck
   * it again as it joins a batch, hold its worst case against the run's cap,
   * then write the ledger and POST once. Nothing leaves the machine for an item
   * a recheck dropped.
   */
  async submit(recheck: (origin: BatchOrigin) => Promise<boolean>, signal?: AbortSignal): Promise<SubmitReport> {
    const report: SubmitReport = { captured: this.captured.size, dropped_recheck: 0, unbounded: 0, budget_stopped: 0, submitted: 0, batches: [], reserved_usd: 0, unknown_submission: 0, refused: null, waiting: 0 };
    if (this.opts.replayOnly || this.opts.captureOff || this.captured.size === 0) return report;
    if (this.submitDisabled) { report.refused = this.submitDisabled; return report; }
    const bounded: Array<Captured & { bound: number; worst: number }> = [];
    for (const c of this.captured.values()) {
      if (!await recheck(c.origin)) { report.dropped_recheck++; continue; }
      const bound = await this.inputBound(c.params, signal);
      const worst = bound === null ? null : worstCaseBatchUsd(this.opts.model, c.params, bound, this.opts.pricingOverrides);
      if (bound === null || worst === null) { report.unbounded++; continue; }
      bounded.push({ ...c, bound, worst });
    }
    const maxRequests = Math.min(this.opts.maxRequests ?? DEFAULT_MAX_REQUESTS, PROVIDER_MAX_REQUESTS);
    const incarnation = await ledger.sourceIncarnation(this.engine, this.opts.sourceId);
    let cursor = 0;
    while (cursor < bounded.length) {
      const chunk: typeof bounded = [];
      let bytes = 0;
      while (cursor < bounded.length && chunk.length < maxRequests && bytes + bounded[cursor]!.bytes <= MAX_BATCH_BYTES) {
        const c = bounded[cursor]!;
        if (!await recheck(c.origin)) { report.dropped_recheck++; cursor++; continue; }
        try { this.opts.tracker?.holdUsd(c.worst, this.opts.model, 'model_batch.hold'); }
        catch (err) { if (err instanceof BudgetExhausted) { report.budget_stopped = bounded.length - cursor; cursor = bounded.length; break; } throw err; }
        chunk.push(c); bytes += c.bytes; cursor++;
      }
      if (chunk.length === 0) break;
      const outcome = await this.sendChunk(chunk, incarnation, signal);
      report.submitted += outcome.submitted;
      if (outcome.state !== 'failed') report.waiting += chunk.length;
      report.reserved_usd += chunk.reduce((s, c) => s + c.worst, 0);
      report.batches.push(outcome.id);
      if (outcome.state === 'unknown_submission') report.unknown_submission++;
      if (outcome.refused) { report.refused = outcome.refused; break; }
    }
    this.captured.clear();
    return report;
  }

  private async sendChunk(chunk: Array<Captured & { bound: number; worst: number }>, incarnation: string | null, signal?: AbortSignal): Promise<{ id: string; state: string; submitted: number; refused?: string }> {
    const id = randomBytes(16).toString('hex');
    const requests = chunk.map((c, n) => ({ custom_id: `gb-${id}-${n}`, params: c.params }));
    const manifestHash = sha256(requests.map((r, n) => `${r.custom_id}:${chunk[n]!.hash}`).join('\n'));
    const reserved = chunk.reduce((s, c) => s + c.worst, 0);
    await this.engine.transaction(async tx => {
      await ledger.insertBatch(tx, { id, phase: this.opts.phase, source_id: this.opts.sourceId, source_incarnation: incarnation, model: this.opts.model,
        scope_fingerprint: this.fingerprint, request_count: chunk.length, manifest_hash: manifestHash, reserved_usd: reserved });
      for (const [n, c] of chunk.entries()) {
        const itemId = await ledger.enqueueItem(tx, this.opts.phase, this.opts.sourceId, c.origin, c.hash);
        await ledger.insertAttempt(tx, { batch_id: id, custom_id: requests[n]!.custom_id, item_id: itemId, request_hash: c.hash, reserved_usd: c.worst });
      }
      await ledger.markItemsInBatch(tx, id);
      await ledger.setBatchState(tx, id, 'unknown_submission');
    });
    const sumBound = chunk.reduce((s, c) => s + c.bound, 0);
    const sumOut = chunk.reduce((s, c) => s + Number(c.params.max_tokens ?? 0), 0);
    let reservations: readonly string[] = [];
    try {
      const created = await invokeAI(
        { operation: 'model_batch.submit', kind: 'chat', model: this.opts.model, maxInputTokens: sumBound, maxOutputTokens: sumOut, estimatedInputTokens: sumBound, route: 'batch',
          onAdmitted: ids => { reservations = ids; }, deferSettle: true },
        async () => { // the holds are on the batch row before the send, so a crash after it still settles them
          if (reservations.length) await ledger.setBatchState(this.engine, id, null, { spend_reservations: reservations });
          return this.transport().create(requests, signal);
        },
        () => ({ inputTokens: sumBound, outputTokens: sumOut }),
        err => (err instanceof BatchProviderError && err.definitive) || err instanceof BatchScopeRefused || err instanceof BatchKeyChanged ? { inputTokens: 0, outputTokens: 0 } : null,
      );
      await ledger.setBatchState(this.engine, id, 'in_progress', { provider_batch_id: created.id, expires_at: created.expires_at ?? null, spend_reservations: reservations }, ['unknown_submission']);
      return { id, state: 'in_progress', submitted: chunk.length };
    } catch (err) {
      const definitive = isAIInvocationPolicyError(err) || (err instanceof BatchProviderError && err.definitive) || err instanceof BatchScopeRefused || err instanceof BatchKeyChanged;
      if (!definitive) {
        await ledger.setBatchState(this.engine, id, 'unknown_submission', { last_error: (err as Error).message, spend_reservations: reservations });
        return { id, state: 'unknown_submission', submitted: 0, refused: 'the batch submission did not confirm; it is held until reconciled (gbrain batch status)' };
      }
      const reason = isAIInvocationPolicyError(err) ? `refused by the spend policy: ${(err as Error).message}` : (err as Error).message;
      await releaseToQueue(this.engine, { id, spend_reservations: null }, reason, 0, ['unknown_submission']);
      this.submitDisabled = reason;
      return { id, state: 'failed', submitted: 0, refused: reason };
    }
  }
}

/**
 * Collect every open batch of a phase and source (or of all, for the CLI):
 * reconcile unconfirmed submissions, fetch ended results under the fixed
 * manifest, settle each attempt once, store answers, then delete at the
 * provider. Spends nothing new.
 */
export async function pickupBatches(engine: BrainEngine, scope: { phase?: BatchPhase; sourceId?: string; deps?: BatchLaneDeps; pricingOverrides?: PricingOverrides; signal?: AbortSignal }): Promise<PickupReport> {
  const report: PickupReport = { batches_checked: 0, collected: 0, deleted: 0, quarantined: 0, held_scope: 0, unknown_adopted: 0, unknown_released: 0, answers_stored: 0, requeued: 0, config_errors: 0, discarded: 0, settled_usd: 0, expired_answers: 0, gone_released: 0, errors: [] };
  if (!await ledger.ledgerPresent(engine)) return report;
  scope = { ...scope, pricingOverrides: scope.pricingOverrides ?? await loadPricingOverrides(engine) };
  for (const batch of await ledger.openBatches(engine, scope.phase ?? null, scope.sourceId ?? null)) {
    report.batches_checked++;
    try {
      await pickupOne(engine, batch, scope, report);
    } catch (err) {
      if (err instanceof BatchScopeRefused) { report.held_scope++; await ledger.setBatchState(engine, batch.id, null, { last_error: err.message }); continue; }
      report.errors.push(`${batch.id}: ${(err as Error).message}`);
    }
  }
  if (scope.phase && scope.sourceId) report.expired_answers = await ledger.expireStaleAnswers(engine, scope.phase, scope.sourceId);
  return report;
}

async function transportFor(batch: BatchRow, deps?: BatchLaneDeps): Promise<AnthropicBatches | string> {
  const eligible = batchLaneEligibility(batch.model);
  if (!eligible.ok) return `no batch key for ${batch.model} in this engine scope (${eligible.reason})`;
  if (scopeFingerprint(eligible.apiKey) !== batch.scope_fingerprint) return 'the configured Anthropic key is not the key this batch was sent with';
  return deps?.transport?.(eligible.apiKey) ?? new AnthropicBatches(eligible.apiKey);
}

async function pickupOne(engine: BrainEngine, batch: BatchRow, scope: { deps?: BatchLaneDeps; pricingOverrides?: PricingOverrides; signal?: AbortSignal }, report: PickupReport): Promise<void> {
  if (batch.state === 'collected' || batch.state === 'deleted' || batch.state === 'failed') await settleSpendHolds(engine, batch, batch.settled_usd); // a stop before its holds settled
  if (batch.state === 'preparing' || batch.state === 'quarantined' || batch.state === 'deleted' || batch.state === 'failed') return;
  const transport = await transportFor(batch, scope.deps);
  if (typeof transport === 'string') {
    report.held_scope++;
    await ledger.setBatchState(engine, batch.id, null, { last_error: transport });
    return;
  }
  let state = batch.state;
  let providerId = batch.provider_batch_id;
  if (state === 'unknown_submission') {
    const found = await reconcileUnknown(engine, batch, transport, scope.signal);
    if (found === 'released') { report.unknown_released++; return; }
    if (!found) return;
    providerId = found;
    report.unknown_adopted++;
    state = 'in_progress';
  }
  try {
    if (state === 'in_progress') {
      const remote = await transport.retrieve(providerId!, scope.signal);
      if (remote.processing_status !== 'ended') return;
      if (!await ledger.setBatchState(engine, batch.id, 'ended', { ended_at: remote.ended_at ?? null }, ['in_progress'])) return;
      state = 'ended';
    }
    if (state === 'ended') {
      if (!await collectResults(engine, batch, transport, providerId!, scope, report)) return;
      state = 'collected';
      report.collected++;
    }
  } catch (err) {
    if (!gone(err)) throw err;
    if (await releaseToQueue(engine, batch, 'Anthropic no longer holds this batch (404 under the key that sent it); its requests return to the queue', batch.reserved_usd, [state])) report.gone_released++;
    return;
  }
  if (state === 'collected') {
    try { await transport.delete(providerId!, scope.signal); } catch (err) { if (!gone(err)) throw err; }
    if (await ledger.setBatchState(engine, batch.id, 'deleted', {}, ['collected'])) report.deleted++;
  }
}

/** A 404 under the key that sent the batch (transportFor checked it): Anthropic no longer holds the batch. */
const gone = (err: unknown) => err instanceof BatchScopeRefused && err.status === 404;

/**
 * A submission that never confirmed. Pages back through this key's batches to
 * the send's time and adopts one only when its request count matches and,
 * once it has ended, its results carry exactly this batch's custom ids (each
 * holds the batch's full 128-bit id). When the whole listing back to the send
 * holds no match and no unended candidate, and the provider window has passed,
 * Anthropic never received it: its requests return to the queue and its hold
 * is freed. Never resubmits, cancels or deletes on its own.
 */
async function reconcileUnknown(engine: BrainEngine, batch: BatchRow, transport: AnthropicBatches, signal?: AbortSignal): Promise<string | 'released' | null> {
  const expected = new Set((await ledger.attemptsOf(engine, batch.id)).map(a => a.custom_id));
  const createdMs = Date.parse(batch.created_at);
  if (!Number.isFinite(createdMs)) return null;
  let unended = false;
  let complete = false;
  let afterId: string | undefined;
  for (let n = 0; n < MAX_LIST_PAGES && !complete; n++) {
    const page = await transport.listPage(afterId, signal);
    for (const remote of page.data) {
      if (remote.created_at && Date.parse(remote.created_at) < createdMs - LIST_SKEW_MS) { complete = true; break; }
      const counts = remote.request_counts;
      if (counts.processing + counts.succeeded + counts.errored + counts.canceled + counts.expired !== batch.request_count) continue;
      if (remote.processing_status !== 'ended') { unended = true; continue; }
      const ids = (await transport.results(remote.id, signal)).map(l => l.custom_id);
      if (ids.length !== expected.size || ids.some(id => !expected.has(id))) continue;
      if (!await ledger.setBatchState(engine, batch.id, 'in_progress', { provider_batch_id: remote.id, last_error: null, expires_at: remote.expires_at ?? null }, ['unknown_submission'])) return null;
      return remote.id;
    }
    if (!page.has_more || !page.last_id) complete = true;
    afterId = page.last_id ?? undefined;
  }
  if (!complete || unended || Date.now() - createdMs < UNCONFIRMED_RELEASE_MS) return null;
  return await releaseToQueue(engine, batch, 'Anthropic holds no batch for this send after the 24-hour window; its requests return to the queue', 0, ['unknown_submission']) ? 'released' : null;
}

/**
 * A batch that will never answer: mark it failed (freeing its hold) and return its requests to the queue, attempt
 * counted. Only from a state in `from`, so a batch another pickup adopted or collected meanwhile is left alone. Its
 * spend-meter holds settle at `settledUsd`. Returns whether it released.
 */
async function releaseToQueue(engine: BrainEngine, batch: Pick<BatchRow, 'id' | 'spend_reservations'>, reason: string, settledUsd: number, from: readonly BatchState[]): Promise<boolean> {
  let released = false;
  await engine.transaction(async tx => {
    released = await ledger.setBatchState(tx, batch.id, 'failed', { last_error: reason, settled_usd: settledUsd }, from);
    if (released) await ledger.requeueItemsOfBatch(tx, batch.id);
  });
  if (released) await settleSpendHolds(engine, batch, settledUsd);
  return released;
}

/**
 * Close the spend-meter holds of a batch's send at what the batch actually cost (the meters held its worst case), then
 * clear them from the row. A hold that fails to settle stays listed, so the next pickup settles it again (settling is
 * idempotent per hold).
 */
async function settleSpendHolds(engine: BrainEngine, batch: Pick<BatchRow, 'id' | 'spend_reservations'>, usd: number): Promise<void> {
  let ids: unknown = [];
  try { ids = JSON.parse(batch.spend_reservations ?? '[]'); } catch { ids = []; } // silent-read-ok: an unreadable list settles nothing; the holds stay at their worst case
  if (!Array.isArray(ids) || ids.length === 0) return;
  let settled = true;
  for (const id of ids) {
    await settleSpendHold(engine, String(id), Math.round(usd * 1_000_000) / 10_000, 'model_batch.settle')
      .catch(err => { settled = false; console.error(`[model_batch] ${batch.id}: spend hold ${String(id)} stays at its worst case until the next pickup: ${(err as Error).message}`); });
  }
  if (settled) await ledger.setBatchState(engine, batch.id, null, { spend_reservations: [] });
}

async function collectResults(engine: BrainEngine, batch: BatchRow, transport: AnthropicBatches, providerId: string, scope: { pricingOverrides?: PricingOverrides; signal?: AbortSignal }, report: PickupReport): Promise<boolean> {
  const attempts = new Map((await ledger.attemptsOf(engine, batch.id)).map(a => [a.custom_id, a]));
  const lines = await transport.results(providerId, scope.signal);
  const seen = new Map<string, string>();
  for (const line of lines) {
    const body = JSON.stringify(line.result);
    const prior = seen.get(line.custom_id);
    if (!attempts.has(line.custom_id) || (prior !== undefined && prior !== body)) {
      await quarantine(engine, batch, `result ${attempts.has(line.custom_id) ? 'duplicated with different content' : 'for an unknown request id'}: ${line.custom_id}`, report);
      return false;
    }
    seen.set(line.custom_id, body);
  }
  const missing = [...attempts.keys()].filter(id => !seen.has(id));
  if (missing.length) { await quarantine(engine, batch, `${missing.length} request id(s) missing from the ended batch's results`, report); return false; }
  let settled = 0;
  let owned = false;
  const usageRecords: Array<{ usage: Record<string, unknown>; usd: number }> = [];
  await engine.transaction(async tx => {
    owned = await ledger.setBatchState(tx, batch.id, 'collected', { last_error: null }, ['ended']);
    if (!owned) return;
    for (const line of lines) {
      const attempt = attempts.get(line.custom_id)!;
      const kind = resultClass(line);
      const usage = line.result.type === 'succeeded' ? (line.result.message.usage as Record<string, unknown> | undefined) : undefined;
      const usd = kind !== 'succeeded' ? 0 : priceFor(batch.model, 'chat', scope.pricingOverrides) ? settledBatchUsd(batch.model, usage, scope.pricingOverrides) : attempt.reserved_usd;
      if (!await ledger.settleAttempt(tx, batch.id, line.custom_id, kind === 'succeeded' ? 'succeeded' : kind === 'config' ? 'errored_config' : kind === 'retry' ? 'errored_retry' : line.result.type, usage ?? null, usd)) continue;
      settled += usd;
      if (usage) usageRecords.push({ usage, usd });
      if (kind === 'succeeded') {
        if (attempt.item_id === null) { report.discarded++; continue; }
        const stored = await ledger.applyAttemptResult(tx, attempt.item_id, attempt.request_hash, { state: 'succeeded', resultBody: JSON.stringify((line.result as { message: unknown }).message) });
        if (stored) report.answers_stored++; else report.discarded++;
      } else if (attempt.item_id === null) {
        continue;
      } else if (kind === 'config') {
        if (await ledger.applyAttemptResult(tx, attempt.item_id, attempt.request_hash, { state: 'failed_config' })) report.config_errors++;
      } else if (await ledger.applyAttemptResult(tx, attempt.item_id, attempt.request_hash, { state: 'queued' })) {
        report.requeued++;
      }
    }
    await ledger.setBatchState(tx, batch.id, null, { settled_from_attempts: true });
  });
  if (!owned) return false;
  report.settled_usd += settled;
  for (const { usage, usd } of usageRecords) {
    const n = (k: string) => { const v = Number(usage[k] ?? 0); return Number.isFinite(v) && v > 0 ? v : 0; };
    const read = n('cache_read_input_tokens'), write = n('cache_creation_input_tokens');
    recordChatUsage({ model: batch.model, provider: 'anthropic', phase: batch.phase, cost_usd: usd,
      usage: { input_tokens: n('input_tokens') + read + write, output_tokens: n('output_tokens'), cache_read_tokens: read, cache_write_tokens: write } });
  }
  await settleSpendHolds(engine, batch, settled);
  return true;
}

async function quarantine(engine: BrainEngine, batch: BatchRow, reason: string, report: PickupReport): Promise<void> {
  if (await ledger.setBatchState(engine, batch.id, 'quarantined', { last_error: reason }, ['ended'])) report.quarantined++;
}

/** Ask the provider to cancel a batch. Requests it confirms unbilled settle at zero when the batch is next collected. */
export async function cancelBatch(engine: BrainEngine, id: string, deps?: BatchLaneDeps): Promise<{ ok: true; batch: BatchRow } | { ok: false; reason: string }> {
  const batch = await ledger.getBatch(engine, id);
  if (!batch) return { ok: false, reason: `no batch ${id}` };
  if (batch.state !== 'in_progress' || !batch.provider_batch_id) return { ok: false, reason: `batch ${batch.id} is ${batch.state}; only an in-progress batch can be canceled` };
  const transport = await transportFor(batch, deps);
  if (typeof transport === 'string') return { ok: false, reason: transport };
  await transport.cancel(batch.provider_batch_id);
  return { ok: true, batch };
}

/**
 * Release a batch that cannot finish on its own (an unconfirmed send, or a quarantined batch). Without `apply` it only
 * previews. With it, a batch Anthropic holds is deleted there first, then its requests return to the queue (attempt
 * counted) and its hold is freed; a quarantined batch was billed, so it counts as spent at its hold.
 */
export async function releaseBatch(engine: BrainEngine, id: string, opts: { apply: boolean; deps?: BatchLaneDeps }): Promise<{ ok: true; applied: boolean; batch: BatchRow; requests: number } | { ok: false; reason: string }> {
  const batch = await ledger.getBatch(engine, id);
  if (!batch) return { ok: false, reason: `no batch ${id}` };
  if (batch.state !== 'unknown_submission' && batch.state !== 'quarantined') return { ok: false, reason: `batch ${batch.id} is ${batch.state}; only an unconfirmed or quarantined batch can be released` };
  if (!opts.apply) return { ok: true, applied: false, batch, requests: batch.request_count };
  if (batch.provider_batch_id) {
    const transport = await transportFor(batch, opts.deps);
    if (typeof transport === 'string') return { ok: false, reason: transport };
    try {
      await transport.delete(batch.provider_batch_id);
    } catch (err) {
      if (!(err instanceof BatchScopeRefused && err.status === 404)) return { ok: false, reason: `Anthropic did not delete ${batch.provider_batch_id}: ${(err as Error).message}` };
    }
  }
  if (!await releaseToQueue(engine, batch, `released by the owner from ${batch.state}`, batch.provider_batch_id ? batch.reserved_usd : 0, [batch.state])) {
    return { ok: false, reason: `batch ${batch.id} changed state while it was being released; run gbrain batch status` };
  }
  return { ok: true, applied: true, batch, requests: batch.request_count };
}
