/**
 * #9820: extract_atoms on the opt-in batch route (`cycle.extract_atoms.route
 * batch`). The phase keeps its own code for every answer; this module holds
 * what is batch-specific: the route switch, the item's ledger origin, the
 * pickup before discovery, the recheck before submit, and the report.
 */

import type { BrainEngine } from '../engine.ts';
import type { ChatOpts, ChatResult } from '../ai/gateway.ts';
import type { BudgetTracker, PricingOverrides } from '../budget/budget-tracker.ts';
import { openBatchLane, pickupBatches, DEFAULT_MAX_REQUESTS, type BatchLane, type BatchLaneDeps, type PickupReport, type SubmitReport } from '../ai/batch/lane.ts';
import * as ledger from '../ai/batch/ledger.ts';
import type { BatchOrigin } from '../ai/batch/ledger.ts';
import type { WriteReceipt } from '../persistence/types.ts';
import { effectiveVisibility, folderRestricted } from '../search/private-visibility.ts';
import type { ExcludedPage } from './conversation-exclusions.ts';
import { exclusionNote, exclusionReport } from './exclusion-report.ts';
import { atomSendDecision, type AtomSendItem } from './extract-atoms-limits.ts';
import { sourceAtomPolicySkip } from './source-atom-policy.ts';
import { sourceIsOwnerOnly } from '../access/owner-only.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export const EXTRACT_ATOMS_ROUTE_KEY = 'cycle.extract_atoms.route';
export const BATCH_MAX_REQUESTS_KEY = 'ai.batch.max_requests';

/** `batch` only when the owner set it; anything else is the normal route. */
export async function extractAtomsRoute(engine: Pick<BrainEngine, 'getConfig'>): Promise<'sync' | 'batch'> {
  // silent-read-ok: a config read that fails keeps the normal route, like the phase's fail-soft model read
  const raw = await engine.getConfig(EXTRACT_ATOMS_ROUTE_KEY).catch(err => { rethrowCapabilityRefusal(err); return null; });
  return raw?.trim().toLowerCase() === 'batch' ? 'batch' : 'sync';
}

/** The discriminated origin an item is keyed by: page identity for a page, root label and root-relative path for a transcript. */
export function atomBatchOrigin(item: { kind: 'page'; slug: string; identity?: { pageId: number } } | { kind: 'transcript'; filePath: string; transcriptKey?: string }): BatchOrigin {
  if (item.kind === 'page') return { kind: 'page', key: item.identity ? String(item.identity.pageId) : `slug:${item.slug}` };
  return { kind: 'transcript', key: item.transcriptKey ?? `path:${item.filePath}` };
}

export interface AtomBatchRun {
  route: 'sync' | 'batch';
  replayOnly: boolean;
  /** The route is off, but this source has stored answers or requests in a batch: the lane opens to replay and wait on them, capturing nothing. */
  drain: boolean;
  lane: BatchLane | null;
  unavailable: string | null;
  pickup: PickupReport | null;
  submit: SubmitReport | null;
  /** Page slugs with a stored answer, offered before discovery. */
  readySlugs: string[];
  /** Page ids already in a batch: discovery does not spend its window on them. */
  inFlightPageIds: Set<number>;
  /** Transcript keys with a stored answer (replay-only runs read only these). */
  readyTranscriptKeys: Set<string>;
  pending: number;
  applied: number;
  syncReasons: Record<string, number>;
  slugs: Map<string, string>;
  /** Origin key -> the page or transcript as it was captured, so what would be sent is tested again when it joins a batch. */
  items?: Map<string, AtomSendItem>;
  /** The conversation pages an exclusion kept out of this run, by page id, for its output. */
  kept: Map<number, ExcludedPage>;
  /** Origin key -> ledger item id of each stored answer this run replayed and has not yet consumed. */
  answered: Map<string, number>;
}

/**
 * Before discovery: collect ended batches of this source (spends nothing),
 * then list the pages whose answers are ready and those still in flight.
 * Runs whatever the route is now: an answer already paid for is applied, and a
 * request still in a batch is not asked again on the normal route.
 */
export async function startAtomBatchRun(engine: BrainEngine, sourceId: string, opts: { dryRun?: boolean; replayOnly?: boolean; deps?: BatchLaneDeps; signal?: AbortSignal }): Promise<AtomBatchRun> {
  const run: AtomBatchRun = { route: opts.replayOnly ? 'batch' : await extractAtomsRoute(engine), replayOnly: opts.replayOnly === true, drain: false, lane: null, unavailable: null,
    pickup: null, submit: null, readySlugs: [], inFlightPageIds: new Set(), readyTranscriptKeys: new Set(), pending: 0, applied: 0, syncReasons: {}, slugs: new Map(), items: new Map(), kept: new Map(), answered: new Map() };
  if (opts.dryRun) return { ...run, route: 'sync' };
  run.pickup = await pickupBatches(engine, { phase: 'extract_atoms', sourceId, deps: opts.deps, signal: opts.signal }).catch(err => {
    console.error(`[extract_atoms] batch pickup failed (answers stay at the provider until the next run): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!run.pickup || (run.route !== 'batch' && !await ledger.ledgerPresent(engine))) return run;
  const ready = await ledger.itemsInState(engine, 'extract_atoms', sourceId, ['succeeded', 'publishing']);
  const inFlight = await ledger.itemsInState(engine, 'extract_atoms', sourceId, ['in_batch']);
  if (run.route !== 'batch') {
    if (ready.length === 0 && inFlight.length === 0) return run;
    run.drain = true;
  }
  const readyPageIds = ready.filter(i => i.origin_kind === 'page' && /^\d+$/.test(i.origin_key)).map(i => Number(i.origin_key));
  for (const i of ready) if (i.origin_kind === 'transcript') run.readyTranscriptKeys.add(i.origin_key);
  if (readyPageIds.length) {
    run.readySlugs = await ledger.livePageSlugs(engine, sourceId, readyPageIds);
  }
  for (const i of inFlight) {
    if (i.origin_kind === 'page' && /^\d+$/.test(i.origin_key)) run.inFlightPageIds.add(Number(i.origin_key));
  }
  return run;
}

/**
 * Discovery around the batch: pages with a stored answer come first, and pages
 * still in a batch neither take the discovery window nor get asked again.
 */
export async function discoverAroundAtomBatches<P extends { slug: string; identity?: { pageId: number } | null }>(
  run: AtomBatchRun, discover: (slugs: string[] | undefined, limit: number) => Promise<P[]>, affectedSlugs: string[] | undefined, limit: number,
): Promise<P[]> {
  const ready = run.readySlugs.length ? await discover(run.readySlugs, run.readySlugs.length) : [];
  const rest = run.replayOnly ? [] : await discover(affectedSlugs, limit + run.inFlightPageIds.size);
  const inFlight = rest.filter(page => page.identity && run.inFlightPageIds.has(page.identity.pageId));
  run.pending += inFlight.length;
  return [...ready, ...rest.filter(page => !inFlight.includes(page) && !ready.some(r => r.slug === page.slug))];
}

/** After the run's tracker exists: open the lane, or record why this run keeps the normal route. */
export async function openAtomBatchLane(engine: BrainEngine, run: AtomBatchRun, opts: { sourceId: string; model: string; tracker: BudgetTracker | null; pricingOverrides?: PricingOverrides; deps?: BatchLaneDeps }): Promise<void> {
  if (run.route !== 'batch' && !run.drain) return;
  // silent-read-ok: a config read that fails uses the default request cap
  const configured = Number(await engine.getConfig(BATCH_MAX_REQUESTS_KEY).catch(err => { rethrowCapabilityRefusal(err); return null; }));
  const opened = await openBatchLane(engine, { phase: 'extract_atoms', sourceId: opts.sourceId, model: opts.model, tracker: opts.tracker, pricingOverrides: opts.pricingOverrides,
    maxRequests: Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_REQUESTS, replayOnly: run.replayOnly, captureOff: run.drain, deps: opts.deps });
  if ('unavailable' in opened) {
    run.unavailable = opened.unavailable;
    console.error(`[extract_atoms] model_batch_route_unavailable: ${opened.unavailable}; this run uses the normal route`);
    return;
  }
  run.lane = opened;
}

type AtomBatchItem = Parameters<typeof atomBatchOrigin>[0] & AtomSendItem;

/**
 * One item's model call: a stored answer, the lane, or the normal route.
 * Null means no answer this run: the request waits on a batch (the item is
 * not stamped, so it comes back), or a replay-only run has nothing stored.
 * Input from an owner-only source counts as private, like a private page.
 */
export async function atomBatchChat(engine: BrainEngine, sourceId: string, run: AtomBatchRun, item: AtomBatchItem, chatOpts: ChatOpts, isPrivate: boolean, normal: (o: ChatOpts) => Promise<ChatResult>): Promise<ChatResult | null> {
  if (!run.lane) return run.replayOnly ? null : normal(chatOpts);
  const origin = atomBatchOrigin(item);
  if (item.kind === 'page') run.slugs.set(origin.key, item.slug);
  (run.items ??= new Map()).set(origin.key, item);
  const outcome = await run.lane.chat(origin, chatOpts, { private: isPrivate || await sourceIsOwnerOnly(engine, sourceId) });
  if (outcome.kind === 'pending') { run.pending++; return null; }
  if (outcome.kind === 'skip') return null;
  if (outcome.kind === 'answer') { run.applied++; run.answered.set(origin.key, outcome.itemId); return outcome.result; }
  run.syncReasons[outcome.reason] = (run.syncReasons[outcome.reason] ?? 0) + 1;
  return run.replayOnly ? null : normal(chatOpts);
}

/** A replay-only run (gbrain batch pickup) works only the transcripts that have a stored answer. */
export function atomBatchKeepsTranscript(run: AtomBatchRun, transcript: { filePath: string }, keys: ReadonlyMap<string, string>): boolean {
  return !run.replayOnly || run.readyTranscriptKeys.has(atomBatchOrigin({ kind: 'transcript', filePath: transcript.filePath, transcriptKey: keys.get(transcript.filePath) }).key);
}

/** Whether this item's answer came from a batch (no provider call, so no pacing). */
export function atomBatchAnswered(run: AtomBatchRun, item: AtomBatchItem): boolean {
  return run.answered.has(atomBatchOrigin(item).key);
}

/** The phase consumed this item's replayed answer; a publication that has not committed keeps the text until it does. No-op for any other item. */
export async function atomBatchApplied(run: AtomBatchRun, item: AtomBatchItem, published: readonly { state: string }[] = []): Promise<void> {
  const key = atomBatchOrigin(item).key;
  const itemId = run.answered.get(key);
  if (itemId === undefined || !run.lane) return;
  run.answered.delete(key);
  const requestIds = published.map(r => (r as Partial<WriteReceipt>).request_id).filter(Boolean);
  await run.lane.applied(itemId, requestIds.length ? requestIds.join(',') : null, published.some(r => r.state !== 'committed'));
}

/** The summary's batch suffix. */
export function atomBatchSummary(run: AtomBatchRun): string {
  const excluded = exclusionReport(run.kept.values());
  return (run.pending > 0 ? ` (${run.pending} waiting on a batch)` : '') + (excluded ? `; ${exclusionNote(excluded)}` : '');
}

/**
 * The submit-time recheck (review round 2, d7), run before counting and again as
 * each item joins a batch: the source's atom opt-out, the page still live, its
 * own `extract_atoms: false`, and its effective privacy now. Private input
 * (every transcript, private or folder-restricted pages, and everything in an
 * owner-only source) needs the owner's grant for this source incarnation.
 * Nothing is sent for an item that fails.
 */
export function atomBatchRecheck(engine: BrainEngine, sourceId: string, run: AtomBatchRun): (origin: BatchOrigin) => Promise<boolean> {
  return async origin => {
    if (await sourceAtomPolicySkip(engine, sourceId)) return false;
    const item = run.items?.get(origin.key);
    if (origin.kind === 'transcript') {
      return item?.kind === 'transcript' && await atomSendDecision(engine, item) === 'send' && ledger.hasSourceGrant(engine, sourceId);
    }
    const slug = run.slugs.get(origin.key);
    if (!slug) return false;
    const page = await engine.getPage(slug, { sourceId });
    if (!page || (page as { deleted_at?: unknown }).deleted_at || (/^\d+$/.test(origin.key) && String(page.id) !== origin.key)) return false;
    if (String((page.frontmatter as Record<string, unknown> | null | undefined)?.extract_atoms) === 'false') return false;
    if (item?.kind === 'page' && page.content_hash !== item.contentHash) return false; // edited since: it is offered again as it is now
    if (await atomSendDecision(engine, item ?? { kind: 'page', slug, content: '', contentHash: '' }, page) !== 'send') return false;
    const visibility = effectiveVisibility({ kind: 'page', page: { ...page, folder_restricted: await folderRestricted(engine, sourceId, slug) } });
    return (visibility === 'world' && !await sourceIsOwnerOnly(engine, sourceId)) || ledger.hasSourceGrant(engine, sourceId);
  };
}

/**
 * After the loop: send what was captured. A failure is reported, never thrown: the items are asked again next run.
 * Only requests now in a batch stay counted as waiting on one.
 */
export async function submitAtomBatch(engine: BrainEngine, sourceId: string, run: AtomBatchRun, signal?: AbortSignal): Promise<void> {
  if (!run.lane || run.lane.capturedCount === 0) return;
  const captured = run.lane.capturedCount;
  try {
    run.submit = await run.lane.submit(atomBatchRecheck(engine, sourceId, run), signal);
  } catch (err) {
    console.error(`[extract_atoms] batch submit failed (items are asked again next run): ${err instanceof Error ? err.message : String(err)}`);
  }
  run.pending = Math.max(0, run.pending - (captured - (run.submit?.waiting ?? 0)));
}

/** The report's batch block, present only when the batch route or a pickup did something. */
export function atomBatchDetails(run: AtomBatchRun): Record<string, unknown> {
  const excluded = exclusionReport(run.kept.values());
  const kept = excluded ? { excluded_conversations: excluded } : {};
  if (run.route !== 'batch' && !run.pickup?.batches_checked) return kept;
  return {
    ...kept,
    model_batch_pending: run.pending,
    model_batch: {
      route: run.route, ...(run.replayOnly ? { replay_only: true } : {}), ...(run.unavailable ? { unavailable: run.unavailable } : {}),
      pending: run.pending, applied: run.applied, normal_route: run.syncReasons,
      submit: run.submit, pickup: run.pickup,
    },
  };
}
