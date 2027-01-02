/**
 * Life Chronicle event publication (#5876, E5/E8, C4b/C12; GBRA-161 PR 3).
 *
 * One extraction generation of a depth page (meeting, conversation, calendar
 * page) is published against the immutable snapshot the judge read, through the
 * generation primitive (generations/adapters/chronicle-events.ts):
 *
 *   - The activation re-validates that the depth page still has the judged
 *     revision, content hash, source incarnation and privacy, and that the
 *     writer whose revision was decided still holds the extraction grant. Any
 *     change → `superseded`; no model call or transaction spans the judge.
 *   - Events carry the depth page's effective visibility.
 *   - Ownership is content-addressed: an event is the extractor's while its
 *     live content_hash is one the ledger recorded for this depth page. An
 *     operator-edited event (hash changed) is never overwritten or retired;
 *     an operator-deleted event (deleted without a verified retirement) is
 *     never resurrected.
 *   - A complete generation (`replaces`) retires the previous generation's
 *     owned events it did not reproduce, with their timeline projection rows, in
 *     the activation: versioned, soft-deleted, `retired_by: life-chronicle`, and
 *     restorable with `gbrain repair generations --kind chronicle-event`. A result
 *     below the shrink floor is held and retires nothing; so does an empty or
 *     partial one (#7013). An empty generation retires only with a proof: the
 *     revision became ineligible (`originIneligible`) or the depth page is gone
 *     (`originGone`).
 *
 * Managed brains publish each new or changed event through the chronicle event
 * intent (database-only), then one `managed_generation_activate` request that
 * retires and flips the ledger; unmanaged brains do it all in one transaction.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { computeContentHash } from '../ingestion/types.ts';
import { parseMarkdown, serializeMarkdown } from '../markdown.ts';
import { digest } from '../persistence/digest.ts';
import { paidAnswerStored } from '../ai/paid-call.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { awaitExistingMaintenanceRequest, maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { preparePageMutation } from '../persistence/page-prepare.ts';
import { stampDerivedRetirement } from '../persistence/derived-retirement-hold.ts';
import type { Visibility } from '../search/private-visibility.ts';
import type { ChronicleEventProposal } from './extract-events.ts';
import { resolveChronicleEventSlugs, separateHeldEventSlugs } from './event-identity.ts';
import { declareDerivation, deriveTrust } from '../trust/taint.ts';
import { derivationWriteTrust } from '../trust/page-write.ts';
import { CHRONICLE_CAPTURED_VIA } from '../trust/channel.ts';
import { derivedGateConfig, derivedGateInput, timelineRowAllowed } from '../trust/derived-gate.ts';
import { assessTimelineForGate, type WriteGateAssessment } from '../write-gate.ts';
import { recordWriteGateReceipt } from '../write-gate-store.ts';
import type { InputState, ProposedItem } from '../generations/contract.ts';
import { originGone, type EmptySourceProof } from '../generations/proofs.ts';
import { generationFenced, generationKeyLock, publishGeneration, readLiveGeneration, type PublishOutcome, type PublishRequest } from '../generations/publish.ts';
import { planManagedGeneration, recordActivation, type ActivationIntent } from '../generations/managed.ts';
import { markdownItem, pageIdentityHash, readPageRows } from '../generations/adapters/page.ts';

import { CHRONICLE_EXTRACTOR_VERSION } from './contract.ts';
import { lockGenerationKey } from '../engine-sql/fence-holds.ts';
import { clearHeldGenerationRow, heldGenerationStillActive, listLiveRecordedGenerationItems, readLiveDepthPageForChronicleSync, readLivePageContentHashes, syncChroniclePageStateEvents } from '../engine-sql/generation-holds.ts';
import { CHRONICLE_EVENT_KIND, CHRONICLE_RETIRED_BY, chronicleEventAdapter, chronicleEventItem, chronicleOwnerKey, depthInputPin, depthPinBroken,
  adoptionWrites, eventHashesAsWritten, orphanedDepthKeys, ownedEventHashes, ownsEventPage, pinDepth, verifiedChronicleRetirement, type ChronicleDepthPin, type ChronicleEventContent, type ChronicleGenerationContext } from '../generations/adapters/chronicle-events.ts';
import type { HeldReason } from '../generations/contract.ts';

export { CHRONICLE_CAPTURED_VIA, CHRONICLE_RETIRED_BY, depthPinBroken, eventHashesAsWritten, ownedEventHashes, pinDepth, type ChronicleDepthPin };
export const CHRONICLE_EVENT_INTENT = 'managed_maintenance_chronicle_event';
export const CHRONICLE_RETIRE_INTENT = 'managed_maintenance_chronicle_retire';

export interface BuiltChronicleEvent {
  slug: string;
  title: string;
  compiledTruth: string;
  frontmatter: Record<string, unknown>;
  when: string;
  day: string;
  summary: string;
}

/** Event identity is content-addressed on (who, what, depth): a re-run upserts the same page. Same-day collisions, and a slug an event of a moved page still holds, are resolved at publication (event-identity.ts). */
export function buildChronicleEvent(ev: ChronicleEventProposal, ctx: {
  depthSlug: string; attendees: string[]; effectiveDate: string | null; tz: string; visibility: Visibility; depthHash: string;
  isoDay: (when: string, tz: string) => string; normalizeKind: (kind: string) => string;
}): BuiltChronicleEvent {
  const who = ev.who.length ? ev.who : ctx.attendees;
  const when = ev.when || ctx.effectiveDate || ctx.isoDay(new Date(0).toISOString(), ctx.tz);
  const day = ctx.isoDay(when, ctx.tz);
  const hash = computeContentHash(`${who.join(',')}|${ev.what}|${ctx.depthSlug}`).slice(0, 8);
  const event = { when, who, what: ev.what, where: ev.where ?? null, kind: ctx.normalizeKind(ev.kind), depth: ctx.depthSlug };
  return {
    slug: `life/events/${day}-${hash}`,
    title: ev.what.slice(0, 120).trim(), // Trimmed like parseMarkdown trims it: the saved title must match the planned identity.
    compiledTruth: `${ev.what} — see [[${ctx.depthSlug}]].`,
    frontmatter: { event, event_date: when, captured_via: CHRONICLE_CAPTURED_VIA, visibility: ctx.visibility, chronicle_depth_hash: ctx.depthHash },
    when, day, summary: ev.what,
  };
}

type TargetVerdict = { write: true; restore: boolean; expectedRevision: string | null } | { write: false; reason: 'operator_deleted' | 'operator_edited' };

/** Whether an event slug may be written: absent, owned and live, or retired by a verified chronicle retirement (restored). */
async function judgeTarget(db: BrainEngine, sourceId: string, existing: PageSnapshot | null, owned: Set<string>): Promise<TargetVerdict> {
  if (!existing) return { write: true, restore: false, expectedRevision: null };
  if (existing.page.deleted_at) {
    return await verifiedChronicleRetirement(db, sourceId, existing.page, existing.tags)
      ? { write: true, restore: true, expectedRevision: existing.revision }
      : { write: false, reason: 'operator_deleted' };
  }
  return ownsEventPage(existing.page, owned, existing.tags)
    ? { write: true, restore: false, expectedRevision: existing.revision }
    : { write: false, reason: 'operator_edited' };
}

function requestIdFor(value: unknown): string {
  const key = digest(value);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

function supersededError(reason: string): OperationError {
  return opError('revision_conflict', `chronicle_superseded: ${reason}. The depth page, its privacy or its writer grant changed after it was judged; nothing from this generation is published.`,
    'Nothing to do: the newer revision carries its own extraction decision, and the next chronicle cycle judges it.');
}

/** A publication failure that means the judged generation no longer applies. */
export function isSupersession(error: unknown): boolean {
  return error instanceof OperationError
    && ['revision_conflict', 'page_identity_changed', 'source_changed', 'permission_denied', 'page_not_found', 'generation_fenced', 'generation_live_conflict'].includes(error.code);
}

export interface ChronicleGenerationResult {
  written: Array<{ slug: string; hash: string }>;
  retired: string[];
  protected: Array<{ slug: string; reason: 'operator_deleted' | 'operator_edited' }>;
  superseded?: string;
  /** The result was held (`generation_held`): nothing was published or retired. */
  held?: string;
}

/**
 * Publish one generation (possibly empty) for a pinned depth page. `replaces`: a complete judged generation, which may
 * retire the previous generation's owned events it did not reproduce (within the shrink floor and valve); without it
 * (an empty or partial judged generation, #7013) it adds and retires nothing. `proof` makes an empty `replaces`
 * generation retire every owned event: `originIneligible` (the revision no longer qualifies) or `originGone` (the
 * depth page is gone; `pin` is then null).
 */
export async function publishChronicleGeneration(engine: BrainEngine, opts: {
  sourceId: string; pin: ChronicleDepthPin | null; depthSlug?: string; events: BuiltChronicleEvent[]; decisionRequestId: string | null;
  replaces: boolean; proof?: EmptySourceProof; maintenance?: MaintenanceAuthority | null; signal?: AbortSignal;
  /** Write nothing: only give the events already live exactly as proposed their generation. */
  adopt?: boolean;
}): Promise<ChronicleGenerationResult> {
  const { sourceId, pin } = opts;
  const depthSlug = pin?.slug ?? opts.depthSlug!;
  const maintenance = opts.maintenance === undefined ? await maintenancePreflight(engine, sourceId) : opts.maintenance;
  const result: ChronicleGenerationResult = { written: [], retired: [], protected: [] };
  if (opts.signal?.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
  const key = { kind: CHRONICLE_EVENT_KIND, sourceId, ownerKey: chronicleOwnerKey(depthSlug) };
  const context: ChronicleGenerationContext = { decisionRequestId: opts.decisionRequestId, ...(pin?.answerId ? { answerId: pin.answerId } : {}) };
  let input: InputState | null = null;
  const items: ProposedItem[] = [];
  const members = new Map<string, { event: BuiltChronicleEvent; verdict: Extract<TargetVerdict, { write: true }>; markdown: string }>();
  if (pin) {
    const broken = await depthPinBroken(engine, sourceId, pin, opts.decisionRequestId);
    if (broken) return { ...result, superseded: broken };
    input = await chronicleEventAdapter.readInput(engine, key, context);
    if (input?.pin !== depthInputPin(pin)) return { ...result, superseded: 'superseded' };
    const owned = await ownedEventHashes(engine, sourceId, pin.pageId);
    for (const event of await resolveChronicleEventSlugs(engine, sourceId, await separateHeldEventSlugs(engine, { sourceId, pageId: pin.pageId, ownerKey: key.ownerKey }, opts.events))) {
      const verdict = await judgeTarget(engine, sourceId, await engine.readPageSnapshot(event.slug, { sourceId, includeDeleted: true }), owned);
      if (!verdict.write) { result.protected.push({ slug: event.slug, reason: verdict.reason }); continue; }
      const markdown = serializeMarkdown(event.frontmatter, event.compiledTruth, '', { type: 'event', title: event.title, tags: [] });
      items.push(chronicleEventItem(event.slug, { markdown, title: event.title, compiledTruth: event.compiledTruth, frontmatter: event.frontmatter,
        when: event.when, day: event.day, summary: event.summary }));
      members.set(event.slug, { event, verdict, markdown });
    }
  }
  context.planned = Object.fromEntries(items.map(item => [item.key, item.identityHash]));
  if (opts.adopt) {
    context.adopt = true;
    const live = await chronicleEventAdapter.readItems(engine, key, items.map(item => item.key), context);
    items.splice(0, items.length, ...items.filter(item => live.get(item.key)?.live && live.get(item.key)!.identityHash === item.identityHash));
  }
  if (!opts.replaces && !items.length) return result;
  const request = { key, items, input, partial: !opts.replaces, ...(opts.proof ? { proof: opts.proof } : {}), context };
  let outcome: PublishOutcome | null;
  try {
    outcome = maintenance ? await publishManagedChronicle(engine, maintenance, request, pin, members, opts.decisionRequestId)
      : await publishGeneration(engine, chronicleEventAdapter, request);
  } catch (error) {
    if (!isSupersession(error)) throw error;
    return { ...result, written: await writtenEvents(engine, sourceId, items), superseded: 'superseded' };
  }
  if (outcome?.state === 'held') return { ...result, held: outcome.reason };
  return { ...result, written: await writtenEvents(engine, sourceId, items), retired: outcome?.state === 'published' ? outcome.retired : [] };
}

/** The live content hash of each proposed event (what the chronicle ledger records as the extractor's). */
async function writtenEvents(engine: BrainEngine, sourceId: string, items: ReadonlyArray<Pick<ProposedItem, 'key'>>): Promise<Array<{ slug: string; hash: string }>> {
  if (!items.length) return [];
  const rows = await engine.executeRaw<{ slug: string; content_hash: string | null }>(
    'SELECT slug, content_hash FROM pages WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL', [sourceId, items.map(item => item.key)]);
  const hashes = new Map(rows.map(row => [row.slug, row.content_hash]));
  return items.flatMap(item => hashes.get(item.key) ? [{ slug: item.key, hash: String(hashes.get(item.key)) }] : []);
}

/**
 * The managed publication (database-only): the plan's new and changed events go through the chronicle event intent,
 * one request each, then one `managed_generation_activate` request, journaled on the depth page and bound to its
 * revision, rechecks the pin and every member, retires the dropped events with their projection rows and flips the
 * ledger in one transaction. null: nothing to publish.
 */
const FENCED_ACTIVATION_ERROR_CODES = new Set([
  'generation_fenced', 'revision_conflict', 'page_identity_changed', 'page_not_found',
]);

async function syncChroniclePageStateInTx(
  tx: BrainEngine,
  generationKey: PublishRequest<ChronicleGenerationContext>['key'],
  expectedIdentities: ReadonlyMap<string, string>,
  slugs: readonly string[],
): Promise<void> {
  if (!generationKey.ownerKey.startsWith('depth:')) return;
  const raw = tx.executeRaw.bind(tx);
  const depth = await readLiveDepthPageForChronicleSync(raw, generationKey.sourceId, generationKey.ownerKey.slice('depth:'.length));
  if (!depth) return;
  const uniqueSlugs = [...new Set(slugs)];
  const rows = uniqueSlugs.length
    ? await readPageRows(tx, generationKey.sourceId, 'p.slug = ANY($2::text[]) AND p.deleted_at IS NULL', [uniqueSlugs])
    : [];
  const verifiedSlugs = rows
    .filter(row => !row.deleted && row.type === 'event' && expectedIdentities.get(row.slug) === pageIdentityHash(row))
    .map(row => row.slug);
  const hashMap = await readLivePageContentHashes(raw, generationKey.sourceId, verifiedSlugs);
  const eventSlugs: string[] = [];
  const eventHashes: string[] = [];
  for (const slug of verifiedSlugs) {
    const h = hashMap.get(slug);
    if (h) { eventSlugs.push(slug); eventHashes.push(h); }
  }
  await syncChroniclePageStateEvents(raw, {
    sourceId: generationKey.sourceId,
    pageId: depth.id,
    slug: depth.slug,
    contentHash: depth.content_hash,
    extractorVersion: CHRONICLE_EXTRACTOR_VERSION,
    eventSlugs,
    eventHashes,
  });
}

async function awaitPriorChronicleActivation(
  engine: BrainEngine,
  maintenance: MaintenanceAuthority,
  priorAct: WriteRequest,
  generationKey: PublishRequest<ChronicleGenerationContext>['key'],
  activationId: string,
  expectedGeneration: number,
  retired: string[],
): Promise<PublishOutcome | 'retry'> {
  try {
    const outcome = await awaitExistingMaintenanceRequest(engine, maintenance, priorAct);
    const gen = Number((outcome as { generation?: unknown } | null)?.generation ?? expectedGeneration + 1);
    return { state: 'published', generationId: 0, generation: gen, puts: [], kept: [], adopted: [], retired, protected: [] };
  } catch (error) {
    if ((error instanceof OperationError && error.code === 'write_pending') || isSupersession(error)) throw error;
    const refreshed = await getWriteRequest(engine, maintenance.writer.principal, activationId);
    if (refreshed && isTerminal(refreshed) && refreshed.state !== 'committed') {
      if (refreshed.error_code && FENCED_ACTIVATION_ERROR_CODES.has(refreshed.error_code)) {
        throw generationFenced('stale_generation', generationKey, refreshed.error_message ?? `prior activation failed with ${refreshed.error_code}`);
      }
      return 'retry';
    }
    throw error;
  }
}

async function publishManagedChronicle(engine: BrainEngine, maintenance: MaintenanceAuthority, request: PublishRequest<ChronicleGenerationContext>,
  pin: ChronicleDepthPin | null, members: Map<string, { event: BuiltChronicleEvent; verdict: Extract<TargetVerdict, { write: true }>; markdown: string }>,
  decisionRequestId: string | null, scopeOverride?: string | null, ownedOverride?: ReadonlySet<string>): Promise<PublishOutcome | null> {
  const retryableScope = typeof scopeOverride === 'string' && scopeOverride.length > 0 ? scopeOverride : null;
  const maxAttempts = retryableScope ? 64 : 1;
  const owned = ownedOverride ? new Set(ownedOverride) : (pin ? await ownedEventHashes(engine, request.key.sourceId, pin.pageId) : new Set<string>());
  const derivation = pin ? await deriveTrust(engine, [{ table: 'pages', id: pin.pageId }], { channel: 'derive:chronicle' }) : null;
  const gateCfg = pin ? await derivedGateConfig(engine) : null;
  const pinnedRequest: PublishRequest<ChronicleGenerationContext> = retryableScope && request.expectedGeneration === undefined
    ? { ...request, expectedGeneration: (await readLiveGeneration(engine, request.key))?.generation ?? 0 }
    : request;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (pinnedRequest.release) {
      if (!await heldGenerationStillActive(engine.executeRaw.bind(engine), pinnedRequest.key, pinnedRequest.release.holdId)) {
        throw generationFenced('stale_generation', pinnedRequest.key, `held generation ${pinnedRequest.release.holdId} was already released or superseded`);
      }
    }
    const scope = retryableScope
      ? (attempt === 0 ? retryableScope : `${retryableScope}:retry:${attempt}`)
      : (scopeOverride !== undefined ? scopeOverride
        // #13022: a rename puts another page's generations under this key, so its generation numbers can repeat; the live row's id never does.
        : `${decisionRequestId ?? ''}:live:${(await readLiveGeneration(engine, pinnedRequest.key))?.id ?? 0}`);
    const plan = await planManagedGeneration(engine, chronicleEventAdapter, pinnedRequest, { scope });
    if (plan.kind === 'held') return plan.outcome;
    if (plan.kind === 'unchanged') {
      if (pinnedRequest.release) {
        const preLive = await readLiveGeneration(engine, pinnedRequest.key);
        const lockSlugs = [...new Set([...(pin ? [pin.slug] : []), ...(preLive ? [...preLive.items.keys()] : [])])].sort();
        await engine.transaction(async tx => {
          if (lockSlugs.length) await tx.lockPageKeys(lockSlugs.map(slug => ({ sourceId: pinnedRequest.key.sourceId, slug })));
          await lockGenerationKey(tx.executeRaw.bind(tx), generationKeyLock(pinnedRequest.key));
          const live = await readLiveGeneration(tx, pinnedRequest.key);
          if (pinnedRequest.expectedGeneration !== undefined && (live?.generation ?? 0) !== pinnedRequest.expectedGeneration) {
            throw generationFenced('stale_generation', pinnedRequest.key, `the live generation is ${live?.generation ?? 0}, release planned against ${pinnedRequest.expectedGeneration}`);
          }
          const curInput = await chronicleEventAdapter.readInput(tx, pinnedRequest.key, pinnedRequest.context);
          if (pinnedRequest.input && curInput?.pin !== pinnedRequest.input.pin) {
            throw generationFenced('pin_moved', pinnedRequest.key, 'its input changed after the release read it');
          }
          const cleared = await clearHeldGenerationRow(tx.executeRaw.bind(tx), pinnedRequest.key, pinnedRequest.release!.holdId);
          if (!cleared) {
            throw generationFenced('stale_generation', pinnedRequest.key, `held generation ${pinnedRequest.release!.holdId} was already released or superseded`);
          }
          const expectedIds = new Map<string, string>(live?.items ?? []);
          for (const item of pinnedRequest.items) expectedIds.set(item.key, item.identityHash);
          await syncChroniclePageStateInTx(tx, pinnedRequest.key, expectedIds, [...expectedIds.keys()]);
        });
      }
      return { state: 'unchanged', generation: null, retired: [], protected: [] };
    }
    const retired = plan.members.filter(member => member.action === 'retire').map(member => member.slug);
    if (retryableScope) {
      const priorAct = await getWriteRequest(engine, maintenance.writer.principal, plan.intent.activationId);
      if (priorAct) {
        if (priorAct.state === 'committed') {
          const gen = Number((priorAct.outcome as { generation?: unknown } | null)?.generation ?? plan.intent.expectedGeneration + 1);
          return { state: 'published', generationId: 0, generation: gen, puts: [], kept: [], adopted: [], retired, protected: [] };
        }
        if (!isTerminal(priorAct)) {
          const awaited = await awaitPriorChronicleActivation(
            engine, maintenance, priorAct, pinnedRequest.key, plan.intent.activationId, plan.intent.expectedGeneration, retired,
          );
          if (awaited !== 'retry') return awaited;
          continue;
        }
        if (priorAct.error_code && FENCED_ACTIVATION_ERROR_CODES.has(priorAct.error_code)) {
          throw generationFenced('stale_generation', pinnedRequest.key, priorAct.error_message ?? `prior activation failed with ${priorAct.error_code}`);
        }
        continue;
      }
    }

    const memberSubmissions: Array<{ slug: string; intent: Record<string, unknown> & { kind: string; expected_revision: string | null }; requestId: string }> = [];
    let priorMemberFailed = false;
    for (const member of plan.members) {
      if (member.action === 'retire' || !pin || !derivation || !gateCfg) continue;
      const { event, verdict, markdown } = members.get(member.slug)!;
      if (member.action === 'overwrite' && member.identity === member.before) continue;
      if (request.context?.adopt) throw adoptionWrites();
      // #5575 B3: the event's summary lands on the depth page's timeline; a quarantined or rejected one projects nothing.
      const gate = assessTimelineForGate({ summary: event.summary, source: `life-chronicle:event:${event.slug}` }, derivedGateInput(derivation.trust), gateCfg);
      const projection = timelineRowAllowed(gate) ? { depth_slug: pin.slug, date: event.day, summary: event.summary } : undefined;
      const intent = { kind: CHRONICLE_EVENT_INTENT, content: markdown, expected_revision: verdict.expectedRevision,
        restore_retired: verdict.restore, depth: pin, decision_request_id: decisionRequestId, activation_id: plan.intent.activationId,
        ...(pinnedRequest.release ? { release_hold_id: pinnedRequest.release.holdId } : {}),
        owned_hashes: [...owned], ...(projection ? { event_projection: projection } : {}), derivation: declareDerivation(derivation.trust, derivation.inputs) };
      const requestId = requestIdFor({ writer: maintenance.writer.principal, slug: event.slug, intent });
      if (retryableScope) {
        const priorMember = await getWriteRequest(engine, maintenance.writer.principal, requestId);
        if (priorMember && isTerminal(priorMember) && priorMember.state !== 'committed') {
          priorMemberFailed = true;
          break;
        }
      }
      memberSubmissions.push({ slug: event.slug, intent, requestId });
    }
    if (priorMemberFailed) continue;

    // A purge locks the source row first, so it either scrubs an admitted event text or is seen here before the text is journaled.
    const notPurged = async (tx: BrainEngine) => {
      if (pin?.answerId && !await paidAnswerStored(tx, request.key.sourceId, pin.answerId)) throw supersededError('purged');
    };
    await engine.transaction(tx => recordActivation(tx, plan.intent));
    for (const submission of memberSubmissions) {
      await submitDatabaseMaintenanceIntent(engine, maintenance, submission.slug, submission.intent, submission.requestId, undefined, notPurged);
    }
    const depth = await engine.readPageSnapshot(request.key.ownerKey.slice('depth:'.length), { sourceId: request.key.sourceId, includeDeleted: true });
    const activation: ActivationIntent & { expected_revision: string | null } = { ...plan.intent, runKey: plan.intent.activationId,
      expected_revision: depth?.revision ?? null, ...(depth?.page.deleted_at ? { deleted_page: true } : {}) };
    await submitDatabaseMaintenanceIntent(engine, maintenance, request.key.ownerKey.slice('depth:'.length), activation, plan.intent.activationId);
    return { state: 'published', generationId: 0, generation: plan.intent.expectedGeneration + 1, puts: [], kept: [], adopted: [], retired, protected: [] };
  }

  throw opError('storage_error', 'Chronicle release retry limit reached.',
    `Chronicle release for ${request.key.ownerKey} in source ${request.key.sourceId} exhausted ${maxAttempts} prior terminal activation attempts.`);
}

/** C-6: retires the events of up to `limit` depth pages of `sourceId` that are gone, each through `originGone`; returns the count. */
export async function retireOrphanedChronicleEvents(engine: BrainEngine, sourceId: string, maintenance?: MaintenanceAuthority | null, limit = 50): Promise<number> {
  let retired = 0;
  const keys = await orphanedDepthKeys(engine, sourceId, limit);
  if (keys.length && maintenance === undefined) maintenance = await maintenancePreflight(engine, sourceId);
  for (const ownerKey of keys) {
    const generation = await publishChronicleGeneration(engine, { sourceId, pin: null, depthSlug: ownerKey.slice('depth:'.length), events: [],
      decisionRequestId: null, replaces: true, proof: originGone(), maintenance });
    retired += generation.retired.length;
  }
  return retired;
}

interface ChronicleIntent extends Record<string, unknown> {
  kind: string;
  depth: ChronicleDepthPin;
  decision_request_id: string | null;
  owned_hashes: string[];
  release_hold_id?: string;
  restore_retired?: boolean;
  event_projection?: { depth_slug: string; date: string; summary: string };
}

/** Preparer for the two chronicle maintenance intents; validation re-runs under the publication's page locks. */
export async function prepareChronicleMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const p = row.intent as ChronicleIntent | null;
  if (!p || !p.depth || !Array.isArray(p.owned_hashes) || row.authority.remote) {
    throw opError('invalid_params', 'Unsupported Life Chronicle maintenance intent.',
      'Life Chronicle maintenance is submitted only by the chronicle phase on the brain host; let `gbrain dream --phase chronicle` resubmit it rather than replaying this request.');
  }
  const owned = new Set(p.owned_hashes);
  const retire = p.kind === CHRONICLE_RETIRE_INTENT;
  const check = async (tx: BrainEngine) => {
    if (typeof p.release_hold_id === 'string' && p.release_hold_id.length > 0) {
      const genKey = { kind: CHRONICLE_EVENT_KIND, sourceId: row.source_id, ownerKey: chronicleOwnerKey(p.depth.slug) };
      if (!await heldGenerationStillActive(tx.executeRaw.bind(tx), genKey, p.release_hold_id)) {
        throw generationFenced('stale_generation', genKey, `held generation ${p.release_hold_id} is no longer held`);
      }
    }
    const reason = await depthPinBroken(tx, row.source_id, p.depth, p.decision_request_id);
    if (reason) throw supersededError(reason);
    const target = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
    if (retire) {
      if (!target || target.page.deleted_at || !ownsEventPage(target.page, owned, target.tags)) throw supersededError('event_changed');
      return;
    }
    const verdict = await judgeTarget(tx, row.source_id, target, owned);
    if (!verdict.write) throw supersededError(verdict.reason);
  };
  await check(engine);
  const operation = retire ? 'delete_page' : 'put_page';
  const intent = row.intent!.expected_revision === null ? { ...row.intent, expected_revision: undefined } : row.intent;
  const prepared = await preparePageMutation(engine, { ...row, operation, intent }, config, undefined, undefined, { allowMissingFile: true });
  return { ...prepared, additionalPageKeys: [...prepared.additionalPageKeys ?? [], { sourceId: row.source_id, slug: p.depth.slug }],
    validate: async (tx) => { await prepared.validate?.(tx); await check(tx); },
    apply: async (tx) => {
      const outcome = await prepared.apply(tx);
      if (retire) {
        if (!prepared.noop) await stampRetired(tx, row.source_id, row.slug);
        return { ...outcome, retired_by: CHRONICLE_RETIRED_BY };
      }
      const projection = p.event_projection;
      if (!projection) return outcome;
      const { projected } = await tx.upsertEventProjection({ depthSlug: projection.depth_slug, eventSlug: row.slug,
        date: projection.date, summary: projection.summary, sourceId: row.source_id });
      const trust = derivationWriteTrust({ derivation: p.derivation } as never);
      if (projected && trust) {
        const assessment = assessTimelineForGate({ summary: projection.summary, source: `life-chronicle:event:${row.slug}` },
          derivedGateInput(trust, row.id), await derivedGateConfig(tx));
        const [event] = await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [row.source_id, row.slug]);
        if (event) await recordProjectionFlag(tx, assessment, Number(event.id), projection.date, row.source_id, row.id);
      }
      return { ...outcome, event_projected: projected };
    } };
}

/** A retirement journaled by an earlier release (`managed_maintenance_chronicle_retire`): the stamp, and its projection row goes with it (C-3). */
async function stampRetired(tx: BrainEngine, sourceId: string, slug: string): Promise<void> {
  await stampDerivedRetirement(tx, sourceId, [slug], CHRONICLE_RETIRED_BY);
  await tx.executeRaw('DELETE FROM timeline_entries t USING pages p WHERE p.id=t.event_page_id AND p.source_id=$1 AND p.slug=$2', [sourceId, slug]);
}

/** A flagged event projection's receipt on its timeline row (found by its event page and date). */
async function recordProjectionFlag(tx: BrainEngine, assessment: WriteGateAssessment, eventPageId: number, date: string, sourceId: string, requestId?: string): Promise<void> {
  if (assessment.verdict !== 'flag') return;
  const [entry] = await tx.executeRaw<{ id: number }>('SELECT id FROM timeline_entries WHERE event_page_id=$1 AND date=$2::date', [eventPageId, date]);
  if (entry) await recordWriteGateReceipt(tx, { targetTable: 'timeline_entries', targetId: Number(entry.id), sourceId, assessment, requestId });
}

interface ParsedHeldChronicleItem {
  item: ProposedItem;
  event: ChronicleEventContent;
}

function parseHeldChronicleProposal(
  depthSlug: string,
  proposal: readonly unknown[],
  depthVisibility: Visibility,
  expectedDepthHash?: string,
): { ok: true; entries: ParsedHeldChronicleItem[] } | { ok: false; reason: string } {
  const entries: ParsedHeldChronicleItem[] = [];
  for (const raw of proposal) {
    const rec = raw as Partial<ProposedItem> | null;
    if (!rec || typeof rec.key !== 'string' || typeof rec.content !== 'string' || typeof rec.identityHash !== 'string') {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    let parsed: ChronicleEventContent;
    try {
      parsed = JSON.parse(rec.content) as ChronicleEventContent;
    } catch {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    if (
      !parsed || typeof parsed !== 'object'
      || typeof parsed.markdown !== 'string' || typeof parsed.title !== 'string'
      || typeof parsed.compiledTruth !== 'string' || typeof parsed.when !== 'string'
      || typeof parsed.day !== 'string' || typeof parsed.summary !== 'string'
      || !parsed.frontmatter || typeof parsed.frontmatter !== 'object' || Array.isArray(parsed.frontmatter)
    ) {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    const evObj = parsed.frontmatter.event as { depth?: unknown } | undefined;
    if (evObj?.depth !== depthSlug) {
      return { ok: false, reason: `held chronicle proposal targets a different depth page` };
    }
    if (depthVisibility === 'private' && parsed.frontmatter.visibility !== 'private') {
      return { ok: false, reason: `depth page ${depthSlug} is private; cannot release non-private held chronicle events` };
    }
    const proposalDepthHash = typeof parsed.frontmatter.chronicle_depth_hash === 'string' && parsed.frontmatter.chronicle_depth_hash.length > 0
      ? parsed.frontmatter.chronicle_depth_hash
      : null;
    if (expectedDepthHash && proposalDepthHash && proposalDepthHash !== expectedDepthHash) {
      return { ok: false, reason: `held chronicle proposal targets an older revision of ${depthSlug}; the next chronicle run drops it once the page as it is now has been judged` };
    }
    let md: ReturnType<typeof parseMarkdown>;
    try {
      md = parseMarkdown(parsed.markdown, rec.key);
    } catch {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    if (md.type !== 'event') {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    const mdEvObj = md.frontmatter.event as { depth?: unknown } | undefined;
    if (mdEvObj?.depth !== depthSlug) {
      return { ok: false, reason: `held chronicle proposal targets a different depth page` };
    }
    if (depthVisibility === 'private' && md.frontmatter.visibility !== 'private') {
      return { ok: false, reason: `depth page ${depthSlug} is private; cannot release non-private held chronicle events` };
    }
    const mdDepthHash = typeof md.frontmatter.chronicle_depth_hash === 'string' && md.frontmatter.chronicle_depth_hash.length > 0
      ? md.frontmatter.chronicle_depth_hash
      : null;
    if ((expectedDepthHash && mdDepthHash && mdDepthHash !== expectedDepthHash) || (proposalDepthHash && mdDepthHash !== proposalDepthHash)) {
      return { ok: false, reason: `held chronicle proposal targets an older revision of ${depthSlug}; the next chronicle run drops it once the page as it is now has been judged` };
    }
    if (markdownItem(rec.key, parsed.markdown).identityHash !== rec.identityHash) {
      return { ok: false, reason: 'held chronicle proposal is malformed' };
    }
    entries.push({ item: { key: rec.key, content: rec.content, identityHash: rec.identityHash }, event: parsed });
  }
  return { ok: true, entries };
}

/**
 * #13086: shared preview/doctor/apply check for a held chronicle_event proposal — verifies the depth page is live,
 * matches the held input pin and depth hash, parses cleanly for that depth page, and will not widen a private depth
 * page's visibility.
 */
export async function chronicleProposalPrivacyRefusal(
  engine: BrainEngine,
  sourceId: string,
  depthSlug: string,
  proposal: readonly unknown[],
  expectedInputPin?: string | null,
): Promise<string | null> {
  const snap = await engine.readPageSnapshot(depthSlug, { sourceId });
  if (!snap?.page.content_hash) return `origin page ${depthSlug} is gone; the held result cannot publish`;
  const pin = await pinDepth(engine, snap);
  const parsed = parseHeldChronicleProposal(depthSlug, proposal, pin.visibility, pin.contentHash);
  if (!parsed.ok) return parsed.reason;
  if (expectedInputPin && depthInputPin(pin) !== expectedInputPin) {
    return `origin page ${depthSlug} changed since the chronicle generation was held; its result can't publish until the page is judged again`;
  }
  return null;
}

export type ReleaseChronicleOutcome =
  | { applied: true; outcome: 'released'; detail: Record<string, unknown> }
  | { applied: false; outcome: 'refused' | 'changed_since_preview'; reason: string };

/**
 * #13086: releases one held `chronicle_event` generation on either a managed or unmanaged brain, enforcing depth
 * liveness, revision-pin freshness, privacy non-widening, and operator-edit/delete protection (unioned with live
 * recorded generation ownership), then syncing `chronicle_page_state` so `ownedEventHashes` recognizes the released
 * events.
 */
export async function releaseChronicleHold(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    ownerKey: string;
    holdId: string;
    reason: HeldReason;
    proposal: readonly ProposedItem[];
    managed: boolean;
    inputPin?: string | null;
    partial?: boolean;
  },
): Promise<ReleaseChronicleOutcome> {
  const refused = (reason: string): ReleaseChronicleOutcome => ({ applied: false, outcome: 'refused', reason: `${opts.ownerKey}: ${reason}` });
  if (!opts.ownerKey.startsWith('depth:')) return refused('not a chronicle depth key');
  const depthSlug = opts.ownerKey.slice('depth:'.length);
  const snap = await engine.readPageSnapshot(depthSlug, { sourceId: opts.sourceId });
  if (!snap?.page.content_hash) return refused(`origin page ${depthSlug} is gone; the held result cannot publish`);
  const pin = await pinDepth(engine, snap);
  const parsed = parseHeldChronicleProposal(depthSlug, opts.proposal, pin.visibility, pin.contentHash);
  if (!parsed.ok) return refused(parsed.reason);
  if (opts.inputPin && depthInputPin(pin) !== opts.inputPin) {
    return { applied: false, outcome: 'changed_since_preview', reason: `${opts.ownerKey}: depth page ${depthSlug} changed since the chronicle generation was held; its result can't publish until the page is judged again` };
  }

  const key = { kind: CHRONICLE_EVENT_KIND, sourceId: opts.sourceId, ownerKey: opts.ownerKey };
  const owned = await ownedEventHashes(engine, opts.sourceId, pin.pageId);
  const recorded = await listLiveRecordedGenerationItems(engine.executeRaw.bind(engine), key);
  const existingRows = new Map(
    (parsed.entries.length
      ? await readPageRows(engine, opts.sourceId, 'p.slug = ANY($2::text[]) AND p.deleted_at IS NULL', [parsed.entries.map(e => e.item.key)])
      : []
    ).map(row => [row.slug, row]),
  );
  const items: ProposedItem[] = [];
  const members = new Map<string, { event: BuiltChronicleEvent; verdict: Extract<TargetVerdict, { write: true }>; markdown: string }>();
  for (const { item, event } of parsed.entries) {
    const existing = await engine.readPageSnapshot(item.key, { sourceId: opts.sourceId, includeDeleted: true });
    const existingRow = existingRows.get(item.key);
    if (existing && !existing.page.deleted_at && existing.page.type === 'event' && existing.page.content_hash && existingRow && !existingRow.deleted) {
      const existingIdentity = pageIdentityHash(existingRow);
      const recordedIdentity = recorded.get(item.key);
      const fm = existing.page.frontmatter ?? {};
      const isChronicleOrigin = String(fm.captured_via ?? '').startsWith('life-chronicle:')
        && (fm.event as { depth?: unknown } | undefined)?.depth === depthSlug;
      if (
        (recordedIdentity && recordedIdentity === existingIdentity)
        || (isChronicleOrigin && existingIdentity === item.identityHash)
      ) {
        owned.add(existing.page.content_hash);
      }
    }
    const verdict = await judgeTarget(engine, opts.sourceId, existing, owned);
    if (!verdict.write) continue;
    items.push(item);
    members.set(item.key, {
      event: {
        slug: item.key,
        title: event.title,
        compiledTruth: event.compiledTruth,
        frontmatter: event.frontmatter,
        when: event.when,
        day: event.day,
        summary: event.summary,
      },
      verdict,
      markdown: event.markdown,
    });
  }
  if (parsed.entries.length > 0 && items.length === 0) {
    return refused('all held chronicle events are protected by operator edits or deletions');
  }

  const context: ChronicleGenerationContext = {
    decisionRequestId: null,
    planned: Object.fromEntries(items.map(item => [item.key, item.identityHash])),
  };
  const input = await chronicleEventAdapter.readInput(engine, key, context);
  if (!input || input.pin !== depthInputPin(pin)) {
    return { applied: false, outcome: 'changed_since_preview', reason: `${opts.ownerKey}: depth page ${depthSlug} changed since preview` };
  }
  const liveGen = await readLiveGeneration(engine, key);
  const request: PublishRequest<ChronicleGenerationContext> = {
    key,
    items,
    input,
    expectedGeneration: liveGen?.generation ?? 0,
    ...(opts.partial ? { partial: true } : {}),
    runId: `release:${opts.holdId}`,
    release: { holdId: opts.holdId, reason: opts.reason },
    note: { released: opts.reason },
    context,
  };

  const proposedIdentities = new Map<string, string>(items.map(item => [item.key, item.identityHash]));
  const carriedSlugsForLock = opts.partial
    ? [...recorded.keys()].filter(slug => !proposedIdentities.has(slug))
    : [];
  let outcome: PublishOutcome | null;
  try {
    if (opts.managed) {
      const maintenance = await maintenancePreflight(engine, opts.sourceId);
      if (!maintenance) return refused('the source is no longer managed; preview again');
      outcome = await publishManagedChronicle(engine, maintenance, request, pin, members, null, `release:${opts.holdId}`, owned);
    } else {
      outcome = await publishGeneration(engine, chronicleEventAdapter, {
        ...request,
        ...(carriedSlugsForLock.length ? { lockExtraKeys: carriedSlugsForLock } : {}),
        onActivated: async (tx, info) => {
          const expectedIds = new Map<string, string>(info.live?.items ?? []);
          for (const [slug, hash] of proposedIdentities) expectedIds.set(slug, hash);
          await syncChroniclePageStateInTx(tx, key, expectedIds, info.itemKeys);
        },
      });
    }
  } catch (error) {
    if (isSupersession(error)) {
      return { applied: false, outcome: 'changed_since_preview', reason: `${opts.ownerKey}: ${error instanceof Error ? error.message : String(error)}` };
    }
    throw error;
  }

  if (outcome?.state === 'held') return refused(`still held (${outcome.reason})`);
  return {
    applied: true,
    outcome: 'released',
    detail: {
      generation: outcome?.generation ?? null,
      ...(outcome?.state === 'published' ? { retired: outcome.retired.length } : {}),
    },
  };
}
