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
import { sourceAtomPolicySkip } from './source-atom-policy.ts';

export const EXTRACT_ATOMS_ROUTE_KEY = 'cycle.extract_atoms.route';
export const BATCH_MAX_REQUESTS_KEY = 'ai.batch.max_requests';

/** `batch` only when the owner set it; anything else is the normal route. */
export async function extractAtomsRoute(engine: Pick<BrainEngine, 'getConfig'>): Promise<'sync' | 'batch'> {
  const raw = await engine.getConfig(EXTRACT_ATOMS_ROUTE_KEY).catch(() => null);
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
}

/**
 * Before discovery: collect ended batches of this source (spends nothing),
 * then list the pages whose answers are ready and those still in flight.
 * Runs whenever the ledger has open batches, whatever the route is now.
 */
export async function startAtomBatchRun(engine: BrainEngine, sourceId: string, opts: { dryRun?: boolean; replayOnly?: boolean; deps?: BatchLaneDeps; signal?: AbortSignal }): Promise<AtomBatchRun> {
  const run: AtomBatchRun = { route: opts.replayOnly ? 'batch' : await extractAtomsRoute(engine), replayOnly: opts.replayOnly === true, lane: null, unavailable: null,
    pickup: null, submit: null, readySlugs: [], inFlightPageIds: new Set(), readyTranscriptKeys: new Set(), pending: 0, applied: 0, syncReasons: {}, slugs: new Map() };
  if (opts.dryRun) return { ...run, route: 'sync' };
  run.pickup = await pickupBatches(engine, { phase: 'extract_atoms', sourceId, deps: opts.deps, signal: opts.signal }).catch(err => {
    console.error(`[extract_atoms] batch pickup failed (answers stay at the provider until the next run): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (run.route !== 'batch' || !run.pickup) return run;
  const ready = await ledger.itemsInState(engine, 'extract_atoms', sourceId, ['succeeded', 'publishing']);
  const readyPageIds = ready.filter(i => i.origin_kind === 'page' && /^\d+$/.test(i.origin_key)).map(i => Number(i.origin_key));
  for (const i of ready) if (i.origin_kind === 'transcript') run.readyTranscriptKeys.add(i.origin_key);
  if (readyPageIds.length) {
    run.readySlugs = (await engine.executeRaw<{ slug: string }>(
      `SELECT slug FROM pages WHERE source_id=$1 AND id = ANY($2::bigint[]) AND deleted_at IS NULL`, [sourceId, readyPageIds])).map(r => r.slug);
  }
  for (const i of await ledger.itemsInState(engine, 'extract_atoms', sourceId, ['in_batch'])) {
    if (i.origin_kind === 'page' && /^\d+$/.test(i.origin_key)) run.inFlightPageIds.add(Number(i.origin_key));
  }
  return run;
}

/** After the run's tracker exists: open the lane, or record why this run keeps the normal route. */
export async function openAtomBatchLane(engine: BrainEngine, run: AtomBatchRun, opts: { sourceId: string; model: string; tracker: BudgetTracker | null; pricingOverrides?: PricingOverrides; deps?: BatchLaneDeps }): Promise<void> {
  if (run.route !== 'batch') return;
  const configured = Number(await engine.getConfig(BATCH_MAX_REQUESTS_KEY).catch(() => null));
  const opened = await openBatchLane(engine, { phase: 'extract_atoms', sourceId: opts.sourceId, model: opts.model, tracker: opts.tracker, pricingOverrides: opts.pricingOverrides,
    maxRequests: Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_REQUESTS, replayOnly: run.replayOnly, deps: opts.deps });
  if ('unavailable' in opened) {
    run.unavailable = opened.unavailable;
    console.error(`[extract_atoms] model_batch_route_unavailable: ${opened.unavailable}; this run uses the normal route`);
    return;
  }
  run.lane = opened;
}

export type AtomChatOutcome = { kind: 'answer'; result: ChatResult; itemId: number | null } | { kind: 'pending' } | { kind: 'skip' };

/** One item's model call: the lane when it can take it, else the normal route (never in a replay-only run). */
export async function atomBatchChat(run: AtomBatchRun, origin: BatchOrigin, slug: string | null, chatOpts: ChatOpts, item: { private: boolean }, normal: (o: ChatOpts) => Promise<ChatResult>): Promise<AtomChatOutcome> {
  if (!run.lane) return run.replayOnly ? { kind: 'skip' } : { kind: 'answer', result: await normal(chatOpts), itemId: null };
  if (slug) run.slugs.set(origin.key, slug);
  const outcome = await run.lane.chat(origin, chatOpts, item);
  if (outcome.kind === 'pending') { run.pending++; return outcome; }
  if (outcome.kind === 'skip') return outcome;
  if (outcome.kind === 'answer') { run.applied++; return { kind: 'answer', result: outcome.result, itemId: outcome.itemId }; }
  run.syncReasons[outcome.reason] = (run.syncReasons[outcome.reason] ?? 0) + 1;
  return run.replayOnly ? { kind: 'skip' } : { kind: 'answer', result: await normal(chatOpts), itemId: null };
}

/** The phase consumed a replayed answer; a publication that has not committed keeps the text until it does. */
export async function atomBatchApplied(run: AtomBatchRun, itemId: number | null, published: readonly WriteReceipt[] = []): Promise<void> {
  if (itemId === null || !run.lane) return;
  const pending = published.some(r => r.state !== 'committed');
  await run.lane.applied(itemId, published.length ? published.map(r => r.request_id).join(',') : null, pending);
}

/**
 * The submit-time recheck (review round 2, d7): the source's atom opt-out, the
 * page still live, and its effective privacy now. Private input (every
 * transcript, and private or folder-restricted pages) needs the owner's grant
 * for this source incarnation. Nothing is sent for an item that fails.
 */
export function atomBatchRecheck(engine: BrainEngine, sourceId: string, run: AtomBatchRun): (origin: BatchOrigin) => Promise<boolean> {
  return async origin => {
    if (await sourceAtomPolicySkip(engine, sourceId)) return false;
    if (origin.kind === 'transcript') return ledger.hasSourceGrant(engine, sourceId);
    const slug = run.slugs.get(origin.key);
    if (!slug) return false;
    const page = await engine.getPage(slug, { sourceId });
    if (!page || (page as { deleted_at?: unknown }).deleted_at) return false;
    const visibility = effectiveVisibility({ kind: 'page', page: { ...page, folder_restricted: await folderRestricted(engine, sourceId, slug) } });
    return visibility === 'world' || ledger.hasSourceGrant(engine, sourceId);
  };
}

/** After the loop: send what was captured. A failure is reported, never thrown: the items are asked again next run. */
export async function submitAtomBatch(engine: BrainEngine, sourceId: string, run: AtomBatchRun, signal?: AbortSignal): Promise<void> {
  if (!run.lane || run.lane.capturedCount === 0) return;
  try {
    run.submit = await run.lane.submit(atomBatchRecheck(engine, sourceId, run), signal);
  } catch (err) {
    console.error(`[extract_atoms] batch submit failed (items are asked again next run): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The report's batch block, present only when the batch route or a pickup did something. */
export function atomBatchDetails(run: AtomBatchRun): Record<string, unknown> {
  if (run.route !== 'batch' && !run.pickup?.batches_checked) return {};
  return {
    model_batch_pending: run.pending,
    model_batch: {
      route: run.route, ...(run.replayOnly ? { replay_only: true } : {}), ...(run.unavailable ? { unavailable: run.unavailable } : {}),
      pending: run.pending, applied: run.applied, normal_route: run.syncReasons,
      submit: run.submit, pickup: run.pickup,
    },
  };
}
