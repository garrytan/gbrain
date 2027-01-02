import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { assertPurgeAge } from '../engine-errors.ts';
import { loadConfig } from '../config.ts';
import { OperationError, type OperationContext } from '../ops/contract.ts';
import { requireConsent, type ConsentRequest } from '../consent.ts';
import { managedPersistenceEnabled } from './ownership.ts';
import { admitPageMutation, awaitPageMutation, requestPrincipalForContext, submitPageMutation, type AdmittedPageMutation, type PageMutationInput } from './page-mutations.ts';
import { getWriteRequest, readOutstandingRoom } from './journal.ts';
import { isTerminal, type WriteRequest } from './model.ts';
import { isWriteCapacityWait } from './admission-retry.ts';
import { readBackgroundPauseShare, resolveAdmissionOrigin } from './admission-origin.ts';
import { withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { redactKeptClaims } from './kept-claims.ts';
import { closeKeptDerived, dropKeptPages, keepPages } from './kept-pages.ts';
import { noteErased, settleChosenPages } from './kept-orders.ts';
import { dropPageFiles, onlyTheirs, pageFileIds, recordDroppedFiles, settleOwedFiles } from './stored-files.ts';
import { linkStreamSlugs, PURGE_SWEEP_BATCH_MEMBERS, redactExpiredPageJournal } from './page-purge.ts';
import { derivedRowsFrom, hideDerivedRows, type DerivationRef, type DerivedRow } from '../facts/derivation-inputs.ts';
import { filterSameSourceDerivedFactRows, listDerivedFactTargetSlugs, listDerivedFactTargetSlugsFromRows, mirrorScrubbedDerivedPagesToDisk, readReferencedPageDerivationInputs, rebuildScrubbedDerivedPages, scrubDerivedPageFacts, type RewrittenDerivedPage, type ScrubbedFactMarker } from '../facts/derived-page-purge.ts';
import { describeKeptFacts, keepOwnedFacts } from '../facts/owned-facts.ts';
import { identityDowngradePurgeHold } from '../engine-sql/identity-downgrade-purge-hold.ts';
import { readRederiveHeldPages } from '../engine-sql/derived-purge-filter.ts';
import { isPhantomResidueTombstone, listLegacyPhantomRepointIds, lockDeletedPhantomPageRow, PHANTOM_RESIDUE_HELD_CODE, phantomResidueHeld, readPhantomResidueTombstones, readPhantomUnrepointableDerivedTargets, repointLegacyPhantomDerivationInputs } from '../engine-sql/phantom-residue.ts';
import { atomRetirementPurgeHold } from './atom-retirement-hold.ts';
import { derivedRetirementPurgeHold } from './derived-retirement-hold.ts';
import { faultPoint } from './fault-points.ts';
import { clearDerivedOriginParks, DERIVED_ORIGIN_PARKED_CODE, derivedOriginPurgeHold, pruneOwedPurges, readDerivedOriginParks, readOwedPurges, recordOwedPurge, releaseStaleHolds, type DerivedOriginPark } from './derived-origin-hold.ts';
import type { CarryForecast } from '../repair/origin-carry.ts';
import { writerOnboardingPreflight } from './onboarding.ts';
import { clearPurgePark, isParked, notePurgeSourceWriter, PURGE_PARK_LIMIT, purgeParkKey, prunePurgeParks, readPurgeParks, recordPurgeFailure, type PurgePark } from './purge-parks.ts';
import { ItemRun, type ItemFailure } from '../item-failure.ts';
import { readUnreviewedSyncTombstones, syncDeleteHeld } from './sync-delete-tombstones.ts';
import { APPROVED_PURGE_JOB } from '../minions/handlers/purge.ts';
import { assertBulkPurgeSafe } from './bulk-purge-breaker.ts';
export { readPurgeRetentionHours } from '../sync-reconcile.ts';

/**
 * #9653 + #13501: tombstones the automatic purges keep, whatever their age: any non-restatement page hidden only
 * because one of its inputs was purged, whose needs_rederive mark is still open (hideDerivedRows keeps `marked_at`
 * equal to the `deleted_at` it set). Atoms/chronicle events and pages a person or sync deleted expire on time; the
 * consented and explicit purges remove a kept one.
 */
const readRederiveHeldConcepts = readRederiveHeldPages;

/**
 * #9653: the preview lines for the concepts an input purge hid: how many the next concept synthesis rebuilds, and one
 * line per concept it keeps hidden with the reason (concept-rebuild.ts). `removes` (an explicit purge) says it purges
 * the expired ones instead.
 */
export function rebuildNote(rebuild: PurgeSelection['rebuild'], removes = false): string {
  if (!rebuild.held.length) return '';
  const kept = new Set(rebuild.kept.map(k => `${k.source_id}/${k.slug}`));
  const next = rebuild.held.filter(c => !kept.has(`${c.source_id}/${c.slug}`));
  return [`${rebuild.held.length} concept(s) hidden by an input purge are kept out of the automatic purge.`,
    ...(next.length ? [`${next.length} of them are rebuilt by the next concept synthesis that still finds at least two members for them (one with fewer stays hidden until an explicit purge): ${next.slice(0, 20).map(c => `${c.source_id}/${c.slug}`).join(', ')}${next.length > 20 ? ` and ${next.length - 20} more` : ''}.`] : []),
    ...rebuild.kept.slice(0, 20).map(keptReason), ...(rebuild.kept.length > 20 ? [`...and ${rebuild.kept.length - 20} more kept hidden`] : []),
    ...(removes ? ['This purge removes any of them listed above instead.'] : [])].join('\n');
}

import { scrubPurgedSlugs } from '../feedback/store.ts';
import { keptReason, readHeldConcepts, type RebuildKept } from './concept-rebuild.ts';
import { scrubPurgedNameStores } from './purge-name-stores.ts';
import { pageSecretOccurrences, scrubPurgedSlugHolds, scrubPurgedSlugStores } from './purge-slug-stores.ts';
import { discardAnswersOfPages } from '../ai/batch/ledger.ts';
import { claimContextFacts, closeFactsOfClosedPages, returnContextFacts, type ClaimedFact } from './context-facts.ts';
import { keepFactReadersWithoutPages } from '../facts/gone-page-readers.ts';
import { expireGonePageFacts } from '../facts/gone-page-facts.ts';
import { dropRowsPagesLost } from '../table-rules.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { maintenanceTransaction } from './attribution.ts';
import { maintenancePublishWaitMs } from './maintenance-wait.ts';
import { DreamWriteDeferralPass, pendingRequestId, writeStatusCommand, DREAM_WRITE_DEFERRED_CODE } from '../cycle/dream-write-deferral.ts';

/** `of_these_pages`: see purgeDeletedPagesCoordinated. */
type ByOrder = boolean | 'of_these_pages';

/** A tombstone that moved under a concurrent writer; the next run retries it. */
const DEFERRAL_CODES = new Set(['revision_conflict', 'page_not_found', 'page_identity_changed']);

/** #9742: a purge accepted and still pending after its publish wait commits on its own later; it is not a failure. */
const pendingPurgeReason = (requestId: string) =>
  `Accepted and still pending after the publish wait (request_id ${requestId}); it commits on its own, so it is not a failure (${writeStatusCommand(requestId)}).`;

export interface DeletedPagePurge {
  slugs: string[];
  count: number;
  /** Every expired tombstone not purged this run, with its reason. On an unmanaged brain: the belief-ledger expiry's failed and parked tombstones. */
  blocked: Array<{ source_id: string; slug: string; reason: string; code: string | null; binding_state?: string }>;
  /**
   * Tombstones restored, changed or removed by a concurrent writer; retried next run. On a manual run with
   * dream.write_deferral.enabled=false, also each purge accepted and still pending (in `blocked`, code `write_pending`, with its request id).
   */
  deferred: number;
  /** Operational failures (owner, binding, storage, protocol); on an unmanaged brain, recorded tombstones whose delete failed (retried next run). */
  failed: number;
  /** #6741 C: tombstones not submitted because their source's writer is not active (in `blocked`, code `writer_not_active`). */
  inactive: number;
  /** #6741 C: tombstones not submitted after PURGE_PARK_LIMIT failures (in `blocked`, code `purge_parked`); doctor purge_parked_pages names them. */
  parked: number;
  /** True when the >50% bulk-purge safety breaker aborted an automated cycle purge. */
  bulk_purge_aborted?: boolean;
  /**
   * #6884: tombstones not submitted because the writer's outstanding-request capacity was in use (in `blocked`, code
   * `write_capacity_deferred`); the next run submits them. Never a failure and never a park.
   */
  capacity_deferred: number;
  /** #13276: the facts a person confirmed that outlived a page purged here, by id (describeKeptFacts names them). */
  kept_fact_ids?: number[];
  /** #7130: managed sync tombstones with no live twin an automatic purge kept (in `blocked`, code `sync_delete_unreviewed`). */
  held: number;
  /** #13009: phantom-redirect tombstones still carrying unmoved data an automatic purge kept (in `blocked`, code `phantom_redirect_residue_unreviewed`). */
  phantom_residue_held?: number;
  /**
   * W3 (#7587), manual runs too since #9742. Tombstones not purged because an accepted purge of their source was still
   * pending after its wait (in `blocked`, code `dream_write_deferred`); never a failure. `deferral` names the receipts.
   */
  write_deferred?: number;
  deferral?: DreamWriteDeferralPass;
  /**
   * GST-2689: expired origins kept because a page derived from them could not be labelled private before the row went
   * (in `blocked`, code `derived_origin_parked`); doctor derived_origin_parked names each with the page that blocks it.
   */
  origin_parked?: number;
  /** Present when `failed > 0`, so the caller cannot report success. */
  error?: { class: string; code: string; message: string };
}

/**
 * D6 (#6114): the one consent request for a manual hard purge, used by
 * `gbrain pages purge-deleted` and by the `purge_deleted_pages` op (reached
 * through `gbrain call`), so no manual entry point purges without it. The
 * approved command is always the gated `pages purge-deleted --yes`. The
 * autopilot purge phase calls `purgeDeletedPagesCoordinated` directly, with `automatic` (#7130).
 */
export function purgeConsentRequest(count: number, olderThanHours: number, json: boolean, args: readonly string[], retryParked = false, parked = 0, syncUnreviewed = 0, approvalArgv: readonly string[] = [], phantomResidueUnreviewed = 0, phantomDerivedLiveTargets: readonly string[] = []): ConsentRequest {
  const retry = retryParked ? ['--retry-parked'] : [];
  const retried = retryParked && parked > 0 ? `, including ${parked} parked page(s) retried once more` : '';
  const sync = syncUnreviewed > 0 ? `; ${syncUnreviewed} of them were deleted by a managed sync, not a person, and nobody has reviewed that; their saved versions go too` : '';
  const phantom = phantomResidueUnreviewed > 0 ? `; ${phantomResidueUnreviewed} of them were soft-deleted by a phantom redirect while still holding unmoved data` : '';
  const derivedLive = phantomDerivedLiveTargets.length > 0 ? `; purging will also permanently remove derived facts from other page(s) (live or soft-deleted and still restorable): ${phantomDerivedLiveTargets.join(', ')}` : '';
  return {
    command: 'pages purge-deleted', effects: ['destructive'], actor: 'agent',
    what: `Permanently purge ${count} soft-deleted page(s)${retried}${sync}${phantom}${derivedLive}`,
    why: 'A hard purge removes soft-deleted pages, their chunks and links, from every source of this brain.',
    risk: `Purged pages cannot be restored with \`gbrain restore\`; they can only come back from a backup${derivedLive}.`,
    user_message: `Permanently delete ${count} page(s) soft-deleted more than ${olderThanHours}h ago${retried}, across every source in this brain${sync}${phantom}${derivedLive}? They cannot be restored afterwards; only a backup brings them back.`,
    argv: ['gbrain', 'pages', 'purge-deleted', '--older-than', `${olderThanHours}h`, ...retry, ...(json ? ['--json'] : []), ...approvalArgv, '--yes'],
    preview_argv: ['gbrain', 'pages', 'purge-deleted', '--older-than', `${olderThanHours}h`, ...retry, '--dry-run', '--json'],
    args,
  };
}

/** The `purge_deleted_pages` op (`gbrain call`): the D6 consent first (`yes` is `--yes`); an empty purge set needs none. */
export async function consentedPurgeDeletedPages(engine: BrainEngine, olderThanHours: number, yes: boolean, guard?: { ctx: OperationContext; params: Record<string, unknown> }) {
  const forecast = await (await import('../repair/origin-carry.ts')).forecastCarry(engine, olderThanHours);
  const preview = await selectPurgeCandidates(engine, olderThanHours, { forecast });
  if (preview.count === 0) return { status: 'purged', count: 0, slugs: [] };
  await requireConsent(purgeConsentRequest(preview.count, olderThanHours, false, yes ? ['--yes'] : [], false, 0, preview.sync_unreviewed, [], preview.phantom_residue_unreviewed ?? 0, preview.phantom_derived_live_targets ?? []));
  const approved = guard ? await guardPurgeSet(guard.ctx, guard.params, preview) : { needs_approval: [] as string[], only: undefined, claim: undefined };
  let result: DeletedPagePurge;
  try {
    result = await purgeDeletedPagesCoordinated(engine, olderThanHours, { byOrder: true, release: forecast.release.map(origin => origin.id), only: withApproved(notHeld(forecast), approved.only) });
  } catch (e) {
    if (approved.claim && e instanceof OperationError && e.code === 'bulk_purge_aborted') {
      await (await import('../policy/approvals.ts')).releaseClaim(engine, approved.claim.approval_id, approved.claim.claimed_at);
    }
    throw e;
  }
  const kept = await describeKeptFacts(engine, result.kept_fact_ids ?? [], guard?.ctx.remote ?? false);
  return { status: result.failed ? 'partial' : 'purged', count: result.count, slugs: result.slugs, ...(kept.length ? { kept_facts: kept } : {}), ...(result.blocked.length ? { blocked: result.blocked } : {}),
    ...(approved.needs_approval.length ? { needs_approval: approved.needs_approval } : {}) };
}

/**
 * One purged page as an approval binds it: source/slug and its soft-delete time to the microsecond the database stores,
 * so a page deleted again within the same millisecond is a different target. A path that has only a Date (a re-read after
 * the exact check) gets the millisecond form; null with no time.
 */
export function purgeTargetOf(p: PurgePage): string | null {
  if (p.deleted_us !== undefined && /^\d{1,19}$/.test(p.deleted_us)) {
    const us = BigInt(p.deleted_us);
    return `${p.source_id}/${p.slug}@${new Date(Number(us / 1000n)).toISOString().slice(0, 19)}.${String(us % 1000000n).padStart(6, '0')}Z`;
  }
  const ms = p.deleted_at ? new Date(p.deleted_at).getTime() : NaN;
  return Number.isFinite(ms) ? `${p.source_id}/${p.slug}@${new Date(ms).toISOString()}` : null;
}

/** A purge's exact pages, as an approval binds them. */
export function purgeTargets(selection: Pick<PurgeSelection, 'pages' | 'candidates'>): string[] {
  return [...(selection.pages ?? []), ...selection.candidates].map(purgeTargetOf).filter((t): t is string => t !== null).sort();
}

/**
 * Purges only these targets, checked again where each page is purged (each path passes the page's current soft-delete
 * time), so a page restored and deleted again after the approval was claimed has a new time and is kept.
 */
export function approvedPurgeFilter(targets: readonly string[]): PurgeFilter {
  const approved = new Set(targets);
  // A millisecond-form target (an approval from before microsecond targets) matches nothing, so it fails closed.
  const byMs = new Set(targets.filter(t => /\.\d{6}Z$/.test(t)).map(t => t.replace(/(\.\d{3})\d{3}Z$/, '$1Z')));
  return p => { const target = purgeTargetOf(p); return target !== null && (p.deleted_us !== undefined ? approved.has(target) : byMs.has(target)); };
}

/**
 * GST-4183: an agent session's purge asks the enforced policy (policy/dispatch-guard.ts) with its exact page set, after
 * consent, so a refused consent spends no approval. Under a claimed approval it purges only the pages the owner approved
 * and names the rest (soft-deleted since the request), which need a new approval.
 */
export async function guardPurgeSet(ctx: OperationContext, params: Record<string, unknown>, selection: Pick<PurgeSelection, 'pages' | 'candidates'>): Promise<{ only?: PurgeFilter; targets?: string[]; needs_approval: string[]; claim?: { approval_id: string; claimed_at: string } }> {
  if (!(await import('../interaction.ts')).ownerWriteAgentMarker()) return { needs_approval: [] };
  const current = purgeTargets(selection);
  let claim: { approval_id: string; claimed_at: string } | undefined;
  const approved = await (await import('../policy/dispatch-guard.ts')).guardPolicyEffect(ctx, 'purge_deleted_pages', params, false, new Date(), current, c => { claim = c; });
  if (!approved) return { needs_approval: [] };
  const page = (t: string) => t.replace(/@[^@]*$/, '');
  const targets = current.filter(t => approved.includes(t));
  return { only: approvedPurgeFilter(targets), targets, needs_approval: current.filter(t => !approved.includes(t)).map(page), ...(claim ? { claim } : {}) };
}

/**
 * GST-4183: a purge job queued from an agent session (gbrain jobs submit purge, or the submit_job op) whose cutoff is
 * inside the restore window asks the enforced policy like gbrain pages purge-deleted, with the page set at submit; the
 * job then purges only the approved pages (purge_targets, rechecked by approvedPurgeFilter when it runs). purge_targets
 * is gbrain's to write: a submitter's own value is dropped, and so is approval_id. An approved job is queued as
 * APPROVED_PURGE_JOB, which a worker from before purge_targets existed never claims, so none purges past the approval.
 */
export async function guardPurgeJob(engine: BrainEngine, data: Record<string, unknown>): Promise<{ name: string; data: Record<string, unknown>; release?: () => Promise<boolean> }> {
  const { purge_targets: _submitted, approval_id: approvalId, allowBulkPurge: _untrustedBulkOverride, ...rest } = data;
  if (rest.scope === 'sources' || !(await import('../policy/effects.ts')).purgeInsideRestoreWindow(rest.olderThanHours)) return { name: 'purge', data: rest };
  const hours = rest.olderThanHours as number;
  const approved = await guardPurgeSet({ engine, remote: false } as never, { older_than_hours: hours, ...(typeof approvalId === 'string' ? { approval_id: approvalId } : {}) },
    await selectPurgeCandidates(engine, hours, { automatic: true }));
  const claim = approved.claim;
  const release = claim ? { release: async () => (await import('../policy/approvals.ts')).releaseClaim(engine, claim.approval_id, claim.claimed_at) } : {};
  return approved.targets ? { name: APPROVED_PURGE_JOB, data: { ...rest, purge_targets: approved.targets }, ...release } : { name: 'purge', data: rest, ...release };
}

/**
 * GST-4183 3c-B: queue a purge job after its guard, as the last step before the enqueue, so no refusal between them spends
 * the owner's approval; an enqueue that throws gives the claim back.
 */
export async function enqueueGuardedPurge<T>(engine: BrainEngine, data: Record<string, unknown>, add: (name: string, data: Record<string, unknown>) => Promise<T>): Promise<T> {
  const guarded = await guardPurgeJob(engine, data);
  try { return await add(guarded.name, guarded.data); }
  catch (e) { await guarded.release?.(); throw e; }
}

/**
 * GST-4183: in enforced mode an agent session replays a purge job only as it was queued: new data, or a plain purge whose
 * cutoff is inside the restore window (which no approval covers), is refused, and the agent submits it again through
 * guardPurgeJob, which asks the owner.
 */
export async function guardPurgeReplay(engine: BrainEngine, job: { name: string; data: Record<string, unknown> }, overrides?: Record<string, unknown>): Promise<void> {
  if (!(await import('../interaction.ts')).ownerWriteAgentMarker()) return;
  if ((await (await import('../policy/enforcement.ts')).readEnforcement(engine)).mode !== 'enforced') return;
  const changed = !!overrides && Object.keys(overrides).length > 0;
  const unapproved = job.name === 'purge' && job.data.scope !== 'sources' && (await import('../policy/effects.ts')).purgeInsideRestoreWindow(job.data.olderThanHours);
  if (!changed && !unapproved) return;
  const { opError } = await import('../ops/contract.ts');
  throw opError('permission_denied', `In enforced mode an agent session can't replay a ${job.name} job ${changed ? 'with new data' : 'whose cutoff is inside the 72-hour restore window'}, so it was not queued.`,
    'Submit the purge again with gbrain jobs submit purge (or the submit_job op), which asks the owner to approve the pages it would purge.');
}

/** The engine preview's pages carry their soft-delete time to the millisecond; an approval binds the microsecond the row stores. */
async function withDeletedUs(engine: BrainEngine, pages: Array<{ slug: string; source_id: string; deleted_at: Date }>): Promise<{ pages: Array<{ slug: string; source_id: string; deleted_at: Date; deleted_us?: string }>; store_pages?: number }> {
  if (!pages.length) return { pages };
  const rows = await engine.executeRaw<{ source_id: string; slug: string; deleted_us: string; store_pages?: number | string }>(`SELECT p.source_id, p.slug, floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text AS deleted_us,
      (SELECT COUNT(*)::int FROM pages) AS store_pages
    FROM pages p WHERE p.deleted_at IS NOT NULL AND (p.source_id || '/' || p.slug) = ANY($1::text[])`, [pages.map(p => `${p.source_id}/${p.slug}`)]);
  const us = new Map(rows.map(r => [`${r.source_id}/${r.slug}`, r.deleted_us]));
  const rawTotal = rows[0]?.store_pages;
  const storePages = rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal)) ? Number(rawTotal) : undefined;
  return {
    pages: pages.map(p => {
      const exact = us.get(`${p.source_id}/${p.slug}`);
      return exact !== undefined && Math.floor(Number(exact) / 1000) === p.deleted_at.getTime() ? { ...p, deleted_us: exact } : p;
    }),
    ...(storePages !== undefined ? { store_pages: storePages } : {}),
  };
}

export function withApproved(only: PurgeFilter, approved?: PurgeFilter): PurgeFilter {
  return approved ? p => only(p) && approved(p) : only;
}

/** GST-2689: the run purges no origin its preview left out as held, even when the blocker clears in between. */
export function notHeld(forecast: CarryForecast): PurgeFilter {
  const held = new Set(forecast.hold.map(origin => `${origin.source_id}/${origin.slug}`));
  return page => !held.has(`${page.source_id}/${page.slug}`);
}

/** An expired tombstone of a source the belief ledger records (unmanaged brain), in scan order, with its live failure record. */
interface RecordedTombstone { id: number; source_id: string; slug: string; deleted_us: string; key: string; park?: PurgePark }

async function recordedTombstones(engine: BrainEngine, hours: string, released: readonly number[] = []): Promise<RecordedTombstone[]> {
  const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string; deleted_us: string }>(`SELECT p.id, p.source_id, p.slug,
      floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text AS deleted_us FROM pages p
    WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND ${identityDowngradePurgeHold('p')} AND ${atomRetirementPurgeHold('p')} AND ${derivedRetirementPurgeHold('p')} AND (${derivedOriginPurgeHold('p')} OR p.id = ANY($2::int[]))
      AND EXISTS (SELECT 1 FROM belief_events e WHERE e.source_id = p.source_id AND e.subject_kind = 'coverage')
    ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC`, [hours, [...released]]);
  const parks = rows.length ? await readPurgeParks(engine) : new Map<string, PurgePark>();
  return rows.map(row => {
    const key = purgeParkKey(row.source_id, row.slug, row.deleted_us);
    const park = parks.get(key);
    return { ...row, id: Number(row.id), key, ...(park ? { park } : {}) };
  });
}

const parkedReason = (park: PurgePark) =>
  `Parked after ${park.failures} failed purges (last: ${park.code ?? 'error'}: ${park.reason}); retry once with gbrain pages purge-deleted --retry-parked.`;

interface RecordedExpiry { slugs: string[]; exclude: number[]; blocked: DeletedPagePurge['blocked']; failed: number; parked: number; phantomResidueHeld: number; reparked: DerivedOriginPark[]; keptFacts: number[] }

const keptFactIds = (ids: readonly number[]) => ids.length ? { kept_fact_ids: [...new Set(ids)] } : {};

/**
 * W1 (BELIEF_LEDGER.md 6.5): on an unmanaged brain, each expired tombstone of a source the belief ledger records is
 * removed under its page key inside a belief batch, which appends `page.expired` (retention, never a purge: no
 * tombstone, nothing redacted) and a `link.retracted` for each link the delete cascades away, in its own stream. The bulk delete then takes the rest.
 *
 * GBRA-130 A-49: each tombstone is its own transaction and its own item. A failure stops the run only when it is
 * run-scoped or ItemRun's breaker finds it systemic; otherwise the tombstone is reported and kept out of the bulk
 * delete (`exclude`). A content failure counts toward the shared purge park (purge-parks.ts), so after
 * PURGE_PARK_LIMIT failures it is parked and skipped, like the managed purge's; a transient one is retried next run.
 */
async function expireRecordedTombstones(engine: BrainEngine, olderThanHours: number, retryParked: boolean, held: ReadonlySet<number>, only?: PurgeFilter, breakerAllowed?: ReadonlySet<string>, automatic = false, byOrder: ByOrder = false): Promise<RecordedExpiry> {
  assertPurgeAge(olderThanHours);
  const hours = String(Math.floor(olderThanHours));
  const { parkUncarriedInPurge } = await import('../repair/origin-carry.ts');
  await prunePurgeParks(engine);
  const run = new ItemRun('purge.recorded_tombstones');
  const out: RecordedExpiry = { slugs: [], exclude: [], blocked: [], failed: 0, parked: 0, phantomResidueHeld: 0, reparked: [], keptFacts: [] };
  const failures: Array<{ row: RecordedTombstone; failure: ItemFailure }> = [];
  /** The tombstone's own rollback signal: a restore or a hold beat the delete, so the facts keep the readers they had. */
  const notDue = Symbol('not due any more');
  for (const row of await recordedTombstones(engine, hours)) {
    if (held.has(row.id)) continue;
    if (only && !only(row)) { out.exclude.push(row.id); continue; }
    if (isParked(row.park) && !retryParked) {
      out.parked++;
      out.exclude.push(row.id);
      out.blocked.push({ source_id: row.source_id, slug: row.slug, code: 'purge_parked', reason: parkedReason(row.park) });
      continue;
    }
    if (breakerAllowed && !breakerAllowed.has(`${row.source_id}/${row.slug}`)) { out.exclude.push(row.id); continue; }
    try {
      const publicationId = randomUUID(), report = { appended: 0 };
      let keptHere: number[] = [];
      const rebuiltTargets: { slugs: string[]; unsealed: string[]; pages: RewrittenDerivedPage[]; scrubbedBySlug: Record<string, ScrubbedFactMarker[]> } = { slugs: [], unsealed: [], pages: [], scrubbedBySlug: {} };
      const deleted = await maintenanceTransaction(engine, async tx => {
        await declarePersistenceProtocol(tx);
        const claimed = await claimContextFacts(tx, row.source_id, [row.slug]);
        const preRefInputs = await readReferencedPageDerivationInputs(tx, row.source_id, row.slug, row.id, { includeUnfencedAbout: true });
        const preInputs: DerivationRef[] = [{ table: 'pages', id: row.id }, ...preRefInputs.inputs];
        const derivedTargets = await listDerivedFactTargetSlugs(tx, row.source_id, preInputs, new Set([row.slug]), { includeUnfencedAbout: true, retentionOnlyRestatements: true });
        const slugs = [...new Set([row.slug, ...await linkStreamSlugs(tx, row.source_id, row.id), ...derivedTargets])].sort();
        await tx.lockPageKeys(slugs.map(slug => ({ sourceId: row.source_id, slug })));
        const erased = await withBeliefBatch(tx, { sourceId: row.source_id, slugs, publicationId, op: 'purge_deleted_pages', hardDeleteEvent: 'page.expired', report },
          async () => {
            out.reparked.push(...await parkUncarriedInPurge(tx, [row.id]));
            const eligible = await tx.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE id = $1 AND deleted_at IS NOT NULL AND deleted_at < now() - ($2 || ' hours')::interval AND ${identityDowngradePurgeHold('pages')} AND ${atomRetirementPurgeHold('pages')} AND ${derivedRetirementPurgeHold('pages')} AND ${derivedOriginPurgeHold('pages')}
              AND ($3::text IS NULL OR floor(extract(epoch FROM deleted_at)*1000000)::bigint::text = $3) FOR UPDATE`,
              [row.id, hours, only ? row.deleted_us : null]);
            if (!eligible.length) return false;
            if (!row.slug.includes('/')) await repointLegacyPhantomDerivationInputs(tx, row.id);
            if (automatic && await isPhantomResidueTombstone(tx, row.id)) {
              const liveTargets = (await readPhantomUnrepointableDerivedTargets(tx, [row.id])).get(row.id) ?? [];
              out.exclude.push(row.id);
              out.phantomResidueHeld++;
              out.blocked.push(phantomResidueHeld(row, olderThanHours, liveTargets));
              return false;
            }
            if (!byOrder) await keepPages(tx, [row.id]);
            const fileIds = await pageFileIds(tx, [row.id]);
            const refInputs = await readReferencedPageDerivationInputs(tx, row.source_id, row.slug, row.id, { includeUnfencedAbout: true });
            const purgedInputs: DerivationRef[] = [{ table: 'pages', id: row.id }, ...refInputs.inputs];
            const purgedHere = new Set(refInputs.inputs.map(i => `${i.table}:${i.id}`));
            const walk = await derivedRowsFrom(tx, purgedInputs, {
              excludeOwnOf: { sourceId: row.source_id, slugs: [row.slug], pageIds: [row.id], includeUnfencedAbout: true },
              retentionOnlyRestatements: true,
            });
            if (refInputs.truncated || walk.truncated) {
              throw new OperationError(
                'withdrawal_capacity',
                `Derived rows from expired page ${row.slug} exceeded the single-pass walk cap.`,
                'Purge this page explicitly or reduce derived facts referencing it before retrying.',
              );
            }
            const { rows: derivedRows, kept } = await keepOwnedFacts(tx, row, walk.rows.filter(r => !purgedHere.has(`${r.table}:${r.id}`)), { retention: true });
            keptHere = kept;
            const noteCopy = byOrder ? null : await noteErased(tx, row.source_id, [{ id: row.id, inputs: purgedInputs, derived: derivedRows }]);
            let withdrawn: readonly string[] = [];
            if (byOrder) await closeKeptDerived(tx, [...purgedInputs, ...derivedRows]);
            const sameSourceFacts = await filterSameSourceDerivedFactRows(tx, row.source_id, derivedRows);
            if (sameSourceFacts.length) {
              await hideDerivedRows(tx, sameSourceFacts, { sourceId: row.source_id, requestId: null, reason: 'retention purge' });
              const scrub = await scrubDerivedPageFacts(tx, {
                sourceId: row.source_id,
                excludeSlugs: new Set([row.slug]),
                purgedInputs,
                purgedPageIds: [row.id],
                derivedRows: sameSourceFacts,
                requestId: null,
                actor: 'system:retention_purge',
                reason: 'retention purge',
                redactVersions: false,
                createVersion: true,
                checkPendingPublication: false,
                requireHeldPageKeys: true,
                excludeUnfencedAbout: true,
              });
              withdrawn = scrub.tombstonedClaims;
              rebuiltTargets.slugs.push(...scrub.rewrittenSlugs);
              rebuiltTargets.unsealed.push(...scrub.unsealedSlugs);
              rebuiltTargets.pages.push(...scrub.rewrittenPages);
              for (const [k, v] of Object.entries(scrub.scrubbedBySlug)) { const list = rebuiltTargets.scrubbedBySlug[k] ?? []; list.push(...v); rebuiltTargets.scrubbedBySlug[k] = list; }
            }
            await (noteCopy ? noteCopy(withdrawn) : redactKeptClaims(tx, row.source_id, withdrawn));
            const secrets = await pageSecretOccurrences(tx, [row.id]);
            await closeFactsOfClosedPages(tx, [row.id]);
            await keepFactReadersWithoutPages(tx, { ids: [row.id] });
            const gone = await tx.executeRaw<{ source_id: string; slug: string; deleted_at: string }>(`DELETE FROM pages WHERE id = $1 AND deleted_at IS NOT NULL AND deleted_at < now() - ($2 || ' hours')::interval AND ${identityDowngradePurgeHold('pages')} AND ${atomRetirementPurgeHold('pages')} AND ${derivedRetirementPurgeHold('pages')} AND ${derivedOriginPurgeHold('pages')}
              AND ($3::text IS NULL OR floor(extract(epoch FROM deleted_at)*1000000)::bigint::text = $3) RETURNING source_id, slug, deleted_at::text AS deleted_at`,
              [row.id, hours, only ? row.deleted_us : null]);
            if (!gone.length) throw notDue;
            await dropRowsPagesLost(tx, [row.id]);
            await expireGonePageFacts(tx, gone);
            await scrubPurgedSlugs(tx, row.source_id, [row.slug]);
            await scrubPurgedNameStores(tx, row.source_id, [row.slug]);
            await scrubPurgedSlugHolds(tx, row.source_id, [{ slug: row.slug, id: row.id, deletedAt: gone[0].deleted_at }]); // before the slug stores: their scrub removes the rename record the hold sweep reads
            await scrubPurgedSlugStores(tx, row.source_id, [row.slug], { secretOccurrences: secrets.map(o => o.id) });
            await discardAnswersOfPages(tx, row.source_id, [row.id]);
            await redactExpiredPageJournal(tx, row.source_id, [row.slug]);
            const files = await dropPageFiles(tx, fileIds);
            if (byOrder) files.push(...(await dropKeptPages(tx, row.source_id, { slugs: byOrder === true ? [row.slug] : [], pageIds: [row.id] })).files.map(file => ({ ...file, source_id: row.source_id })));
            await recordDroppedFiles(tx, row.source_id, await onlyTheirs(tx, files));
            return true;
          });
        if (!erased) await returnContextFacts(tx, claimed);
        return erased;
      });
      run.succeed();
      if (rebuiltTargets.slugs.length || rebuiltTargets.unsealed.length) {
        await rebuildScrubbedDerivedPages(engine, row.source_id, [...new Set(rebuiltTargets.slugs)], [...new Set(rebuiltTargets.unsealed)]);
      }
      if (rebuiltTargets.pages.length) {
        await mirrorScrubbedDerivedPagesToDisk(engine, row.source_id, rebuiltTargets.pages, rebuiltTargets.scrubbedBySlug);
      }
      if (report.appended) await markBeliefCommits(engine, [publicationId]).catch(() => undefined);
      if (deleted) { out.slugs.push(row.slug); out.keptFacts.push(...keptHere); }
      if (row.park) await clearPurgePark(engine, row.key);
    } catch (error) { // capability-refusal-ok: the page stays, and its failure is reported and retried
      if (error === notDue) {
        run.succeed();
        if (row.park) await clearPurgePark(engine, row.key);
        continue;
      }
      const failure = run.fail(`${row.source_id}/${row.slug}`, error);
      failures.push({ row, failure });
      out.failed++;
      out.exclude.push(row.id);
      out.blocked.push({ source_id: row.source_id, slug: row.slug, code: failure.code,
        reason: `${failure.message}; ${failure.class === 'content'
          ? `parked after ${PURGE_PARK_LIMIT} failed purges (gbrain doctor: purge_parked_pages), then retried once with gbrain pages purge-deleted --retry-parked`
          : 'retried on the next run'}` });
    }
  }
  if (!run.systemic()) {
    for (const { row, failure } of failures) {
      if (failure.class === 'content') await recordPurgeFailure(engine, { source_id: row.source_id, slug: row.slug, deleted_us: row.deleted_us, code: failure.code, reason: failure.message });
    }
  }
  return out;
}

/** One expired tombstone a managed purge submits, in scan order; `park` is its live failure record, if any. */
export interface PurgeCandidate { id?: number; source_id: string; slug: string; cutoff: string; deleted_us: string; key: string; park?: PurgePark; sync_unreviewed?: true; phantom_residue_unreviewed?: true }

/**
 * #6741 C: what a purge with these options would do, read-only. The one eligibility selector behind the
 * `pages purge-deleted` dry-run preview, its consent request, the `purge_deleted_pages` op and the real purge (the
 * CLI, the cycle phase and the Minion job), so the preview, the consent and the run cannot disagree. The
 * `--older-than` cutoff, the #6729 rename-recovery hold (identityDowngradePurgeHold) and the #7013 restorable-atom hold
 * (atomRetirementPurgeHold) apply to every page, parked
 * or not, so `retryParked` retries only parked pages the cutoff selects and never a held page.
 */
export interface PurgeSelection {
  managed: boolean;
  count: number;
  slugs: string[];
  /** Unmanaged only: the engine's preview rows. */
  pages?: Array<{ slug: string; source_id: string; deleted_at: Date; deleted_us?: string; phantom_residue_unreviewed?: true }>;
  /** Total rows in pages (live + all tombstones) captured alongside non-empty previews for bulk-purge ratio checks. */
  store_pages?: number;
  candidates: PurgeCandidate[];
  /** Tombstones not submitted: their source's writer needs recovery (`writer_not_active`) or they are parked (`purge_parked`). */
  blocked: DeletedPagePurge['blocked'];
  /** Every parked tombstone the cutoff selects; `retried` when `retryParked` puts it back among the candidates. */
  parked: Array<{ source_id: string; slug: string; failures: number; code: string | null; retried: boolean }>;
  inactive: number;
  /** #7130 `automatic`: managed sync tombstones with no live twin kept out of the candidates (in `blocked`, code `sync_delete_unreviewed`). */
  held: number;
  /** #7130: how many candidates are managed sync tombstones with no live twin (the manual preview and consent name them). */
  sync_unreviewed: number;
  /** #13009 `automatic`: phantom-redirect tombstones carrying unmoved data kept out of candidates (in `blocked`, code `phantom_redirect_residue_unreviewed`). */
  phantom_residue_held?: number;
  /** #13009: how many candidates are phantom-redirect tombstones still carrying unmoved data (named in manual preview and consent). */
  phantom_residue_unreviewed?: number;
  /** #13009: source_id + slug pairs of selected candidates that are phantom-redirect tombstones still carrying unmoved data. */
  phantom_residue_pages?: Array<{ source_id: string; slug: string }>;
  /** #13009: other page slugs (live or soft-deleted and still restorable) whose active facts depend on selected phantom tombstones via unrepointable derivation edges. */
  phantom_derived_live_targets?: string[];
  /** Per source in the scan: whether its writer passed the owner verification (the park rearm reads it). */
  writers: Record<string, boolean>;
  /** GST-2689: the candidates that are parked origins the run's carry releases first (`forecast.release`). */
  released_origins: Array<{ source_id: string; slug: string }>;
  /** #9653: the concepts an input purge hid, which an automatic purge keeps, and those the next synthesis will not rebuild, with why. */
  rebuild: { held: Array<{ source_id: string; slug: string }>; kept: RebuildKept[] };
}

/**
 * What keeps an expired tombstone of page `page` (source `source`) out of every managed purge: an archived source, or the
 * rename-recovery, restorable-atom, derived-retirement or derived-origin hold; `released` (an SQL int[]) lifts the
 * derived-origin hold for the parked origins a manual purge's preview counts as released.
 */
export function purgeHoldsSql(page: string, source: string, released?: string): string {
  const origin = released ? `(${derivedOriginPurgeHold(page)} OR ${page}.id = ANY(${released}))` : derivedOriginPurgeHold(page);
  return `NOT ${source}.archived AND ${identityDowngradePurgeHold(page)} AND ${atomRetirementPurgeHold(page)} AND ${derivedRetirementPurgeHold(page)} AND ${origin}`;
}

/**
 * GST-2689 `forecast` (repair/origin-carry.ts forecastCarry; the consented manual purge's preview and consent): the
 * selection the run makes once its carry has run, so it counts the parked origins the carry releases and leaves out the
 * origins it parks; the run itself reads the parks as they are.
 */
export async function selectPurgeCandidates(engine: BrainEngine, olderThanHours: number, opts: { retryParked?: boolean; automatic?: boolean; forecast?: CarryForecast; model?: boolean } = {}): Promise<PurgeSelection> {
  assertPurgeAge(olderThanHours);
  const release = (opts.forecast?.release ?? []).map(origin => origin.id), hold = (opts.forecast?.hold ?? []).map(origin => origin.id);
  if (!await managedPersistenceEnabled(engine)) {
    const parked = (await recordedTombstones(engine, String(Math.floor(olderThanHours)), release))
      .filter((row): row is RecordedTombstone & { park: PurgePark } => isParked(row.park));
    const skipped = new Set(opts.retryParked ? [] : parked.map(row => row.id));
    const unreviewed = (await readUnreviewedSyncTombstones(engine, olderThanHours)).filter(row => !skipped.has(row.id));
    const kept = opts.automatic ? unreviewed : [];
    const keptSyncIds = new Set(kept.map(row => row.id));
    const phantomUnreviewed = (await readPhantomResidueTombstones(engine, olderThanHours)).filter(row => !skipped.has(row.id) && !keptSyncIds.has(row.id));
    const phantomKept = opts.automatic ? phantomUnreviewed : [];
    const excludeIds = [...skipped, ...kept.map(row => row.id), ...phantomKept.map(row => row.id), ...hold, ...opts.automatic ? await readRederiveHeldConcepts(engine) : []];
    const preview = await engine.purgeDeletedPages(olderThanHours, { dryRun: true, excludeIds });
    // The engine's preview keeps every parked origin; the ones the run frees are read here under the purge's other holds.
    const released = release.length ? (await engine.executeRaw<{ slug: string; source_id: string; deleted_at: Date | string }>(`SELECT p.slug, p.source_id, p.deleted_at FROM pages p
      WHERE p.id = ANY($1::int[]) AND p.id <> ALL($2::int[]) AND p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($3 || ' hours')::interval
        AND ${identityDowngradePurgeHold('p')} AND ${atomRetirementPurgeHold('p')} AND ${derivedRetirementPurgeHold('p')}`,
      [release, excludeIds, String(Math.max(0, Math.floor(olderThanHours)))])).map(row => ({ slug: row.slug, source_id: row.source_id, deleted_at: new Date(row.deleted_at) }))
      .filter(row => !(preview.pages ?? []).some(page => page.source_id === row.source_id && page.slug === row.slug)) : [];
    const enriched = await withDeletedUs(engine, [...(preview.pages ?? []), ...released].sort((a, b) => a.deleted_at.getTime() - b.deleted_at.getTime() || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)));
    const phantomKeySet = opts.automatic ? new Set<string>() : new Set(phantomUnreviewed.map(row => `${row.source_id}\0${row.slug}`));
    const pages: NonNullable<PurgeSelection['pages']> = enriched.pages.map(page => phantomKeySet.has(`${page.source_id}\0${page.slug}`) ? { ...page, phantom_residue_unreviewed: true as const } : page);
    const held = kept.filter(row => row.expired);
    const phantomHeld = phantomKept.filter(row => row.expired);
    const phantomResiduePages = pages.filter(page => page.phantom_residue_unreviewed).map(({ source_id, slug }) => ({ source_id, slug }));
    const phantomDerivedMap = await readPhantomUnrepointableDerivedTargets(engine, phantomUnreviewed.filter(r => r.expired).map(r => r.id));
    const phantomDerivedLiveTargets = opts.automatic
      ? []
      : [...new Set(phantomUnreviewed.filter(r => r.expired && phantomKeySet.has(`${r.source_id}\0${r.slug}`)).flatMap(r => phantomDerivedMap.get(r.id) ?? []))].sort();
    return { managed: false, count: pages.length, slugs: pages.map(page => page.slug), pages, ...(enriched.store_pages !== undefined ? { store_pages: enriched.store_pages } : {}), candidates: [], released_origins: released.map(({ source_id, slug }) => ({ source_id, slug })),
      blocked: [...(opts.retryParked ? [] : parked.map(row => ({ source_id: row.source_id, slug: row.slug, code: 'purge_parked', reason: parkedReason(row.park) }))),
        ...held.map(row => syncDeleteHeld(row, olderThanHours)),
        ...phantomHeld.map(row => phantomResidueHeld(row, olderThanHours, phantomDerivedMap.get(row.id) ?? []))],
      parked: parked.map(row => ({ source_id: row.source_id, slug: row.slug, failures: row.park.failures, code: row.park.code, retried: opts.retryParked === true })),
      inactive: 0, held: held.length, sync_unreviewed: opts.automatic ? 0 : unreviewed.filter(row => row.expired).length,
      ...(phantomHeld.length ? { phantom_residue_held: phantomHeld.length } : {}),
      ...(phantomResiduePages.length ? { phantom_residue_unreviewed: phantomResiduePages.length, phantom_residue_pages: phantomResiduePages } : {}),
      ...(phantomDerivedLiveTargets.length ? { phantom_derived_live_targets: phantomDerivedLiveTargets } : {}),
      writers: {}, rebuild: await readHeldConcepts(engine, opts.model ?? true) };
  }
  const hours = Math.max(0, Math.floor(olderThanHours));
  // Read first: a concept rebuilt between the two reads is no longer held, and isn't this run's page either.
  const rederive = new Set(opts.automatic ? await readRederiveHeldConcepts(engine) : []);
  const rows = await engine.executeRaw<{ id: number | string; source_id: string; slug: string; cutoff: string; deleted_us: string; store_pages?: number | string }>(
    `SELECT p.id, p.source_id, p.slug, (now() - ($1 || ' hours')::interval)::text AS cutoff,
      floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text AS deleted_us,
      (SELECT COUNT(*)::int FROM pages) AS store_pages FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($1 || ' hours')::interval AND ${purgeHoldsSql('p', 's', '$2::int[]')} AND p.id <> ALL($3::int[])
      ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC`, [String(hours), release, hold]);
  const states = new Map<string, { state: string; physical_error?: string }>();
  if (rows.length) for (const source of (await writerOnboardingPreflight(engine)).sources) states.set(source.source_id, source);
  const parks = rows.length ? await readPurgeParks(engine) : new Map<string, PurgePark>();
  const unreviewed = new Map(rows.length ? (await readUnreviewedSyncTombstones(engine, hours)).map(row => [row.id, row]) : []);
  const phantomResidue = new Set(rows.length ? (await readPhantomResidueTombstones(engine, hours)).map(row => row.id) : []);
  const phantomDerivedMap = phantomResidue.size ? await readPhantomUnrepointableDerivedTargets(engine, [...phantomResidue]) : new Map<number, string[]>();
  const managedDerivedTargets = new Set<string>();
  const rawStorePages = rows[0]?.store_pages;
  const managedStorePages = rawStorePages !== undefined && rawStorePages !== null && Number.isFinite(Number(rawStorePages)) ? Number(rawStorePages) : undefined;
  const selection: PurgeSelection = { managed: true, count: 0, slugs: [], ...(managedStorePages !== undefined ? { store_pages: managedStorePages } : {}), candidates: [], blocked: [], parked: [], inactive: 0, held: 0, sync_unreviewed: 0, writers: {}, released_origins: [],
    rebuild: await readHeldConcepts(engine, opts.model ?? true) };
  for (const { id, ...row } of rows) {
    const writer = states.get(row.source_id);
    const active = writer?.state !== 'recovery_required';
    selection.writers[row.source_id] = active;
    if (!active) {
      selection.inactive++;
      selection.blocked.push({ source_id: row.source_id, slug: row.slug, code: 'writer_not_active', binding_state: writer!.state,
        reason: `Source ${row.source_id}'s writer is ${writer!.state}${writer!.physical_error ? ` (${writer!.physical_error})` : ''}, so the purge submitted nothing; it resumes once gbrain sources writer status --source ${row.source_id} shows the writer ready.` });
      continue;
    }
    if (rederive.has(Number(id))) continue;
    const syncUnreviewedRow = unreviewed.get(Number(id));
    const syncUnreviewed = syncUnreviewedRow !== undefined;
    if (syncUnreviewedRow && opts.automatic) {
      selection.held++;
      selection.blocked.push(syncDeleteHeld(syncUnreviewedRow, hours));
      continue;
    }
    const phantomUnreviewed = phantomResidue.has(Number(id));
    if (phantomUnreviewed && opts.automatic) {
      selection.phantom_residue_held = (selection.phantom_residue_held ?? 0) + 1;
      selection.blocked.push(phantomResidueHeld(row, hours, phantomDerivedMap.get(Number(id)) ?? []));
      continue;
    }
    const key = purgeParkKey(row.source_id, row.slug, row.deleted_us);
    // A record marked while the writer was not active is dropped by this run (the rearm), so it does not count here.
    const park = parks.get(key)?.inactive_seen ? undefined : parks.get(key);
    if (isParked(park)) {
      selection.parked.push({ source_id: row.source_id, slug: row.slug, failures: park.failures, code: park.code, retried: opts.retryParked === true });
      if (!opts.retryParked) {
        selection.blocked.push({ source_id: row.source_id, slug: row.slug, code: 'purge_parked', reason: parkedReason(park) });
        continue;
      }
    }
    if (syncUnreviewed) selection.sync_unreviewed++;
    if (phantomUnreviewed) {
      selection.phantom_residue_unreviewed = (selection.phantom_residue_unreviewed ?? 0) + 1;
      (selection.phantom_residue_pages ??= []).push({ source_id: row.source_id, slug: row.slug });
      for (const target of phantomDerivedMap.get(Number(id)) ?? []) managedDerivedTargets.add(target);
    }
    if (release.includes(Number(id))) selection.released_origins.push({ source_id: row.source_id, slug: row.slug });
    selection.candidates.push({ id: Number(id), ...row, key, ...(park ? { park } : {}), ...(syncUnreviewed ? { sync_unreviewed: true as const } : {}), ...(phantomUnreviewed ? { phantom_residue_unreviewed: true as const } : {}) });
  }
  if (managedDerivedTargets.size) selection.phantom_derived_live_targets = [...managedDerivedTargets].sort();
  selection.count = selection.candidates.length;
  selection.slugs = selection.candidates.map(candidate => candidate.slug);
  return selection;
}

/**
 * #6741 C: the cycle purge phase's status: a coordinator failure fails it; a source in recovery, a parked page or a capacity deferral (#6884) warns,
 * and so does an unmanaged recorded tombstone whose delete failed (GBRA-130 A-49: `failed` without `error`).
 */
export function purgePhaseStatus(result: DeletedPagePurge): 'ok' | 'warn' | 'fail' {
  return result.error ? 'fail' : result.inactive || result.parked || result.capacity_deferred || result.failed || result.held || result.phantom_residue_held || result.write_deferred || result.origin_parked || result.bulk_purge_aborted ? 'warn' : 'ok';
}

/** The purge phase summary's note on the pages it did not submit (empty when there are none). */
export function purgePhaseNote(result: DeletedPagePurge): string {
  const parts = [result.inactive ? `${result.inactive} waiting on a writer in recovery` : '', !result.error && result.failed ? `${result.failed} failed (see details)` : '',
    result.parked ? `${result.parked} parked (gbrain doctor: purge_parked_pages)` : '',
    result.capacity_deferred ? `${result.capacity_deferred} deferred to the next run (write capacity in use)` : '',
    result.held ? `${result.held} deleted by a managed sync held for review (gbrain pages purge-deleted --dry-run; purge with --yes or restore each)` : '',
    result.phantom_residue_held ? `${result.phantom_residue_held} phantom-redirect tombstone(s) with unmoved data held for review (gbrain pages purge-deleted --dry-run; restore each or purge with --yes)` : '',
    result.write_deferred ? `${result.write_deferred} deferred: an accepted purge is still publishing (gbrain doctor: dream_write_deferred)` : '',
    result.origin_parked ? `${result.origin_parked} kept: a page derived from each could not be labelled private (gbrain doctor: derived_origin_parked)` : '',
    result.bulk_purge_aborted ? 'aborted by >50% bulk-purge safety breaker (preview with gbrain pages purge-deleted --dry-run)' : ''].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/**
 * #5405: hard-delete tombstones older than the recovery window. An unmanaged
 * brain keeps the engine's bulk delete. A managed brain refuses that bulk
 * delete, so each expired tombstone is purged through the coordinator with the
 * trusted-local `delete_page --purge` protocol, bound to the tombstone's
 * revision. Pages in archived sources are left to the source-lifecycle purge.
 * A tombstone that cannot be purged is reported, never forced.
 *
 * #6741 C: each attempt is a new permanent request id, so the selection
 * (selectPurgeCandidates) submits nothing for a source whose writer needs
 * recovery and skips a tombstone that failed PURGE_PARK_LIMIT times (parked,
 * purge-parks.ts); `retryParked` (`gbrain pages purge-deleted --retry-parked`)
 * gives each parked tombstone the cutoff selects one more attempt.
 *
 * #6884: the run submits only while the writer has outstanding-request room
 * (at the background pause line for a background run), so a large backlog
 * no longer turns into thousands of `queue_capacity` failures and parks
 * ahead of interactive writes; the rest is `capacity_deferred` to the next run.
 *
 * #7130: `automatic` (the cycle purge phase and the `purge` job, which run without consent) keeps every tombstone a
 * managed sync made unless a live page of its source has the same content (sync-delete-tombstones.ts); it is
 * reported `held` (code `sync_delete_unreviewed`). The consented manual purge leaves `automatic` unset.
 *
 * GST-2689: every run first labels private the pages an expired origin is the only privacy of (repair/origin-carry.ts);
 * an origin it could not carry is parked and kept by every path below (code `derived_origin_parked`).
 */
/** A page a purge filter sees; deleted_at or deleted_us is its current soft-delete time, where the path has it. */
export interface PurgePage { source_id: string; slug: string; deleted_at?: Date | string | null; deleted_us?: string }
/** Limits a purge to pages the caller already showed the person (`gbrain maintain --purge --expect`), or the owner approved. */
export type PurgeFilter = (page: PurgePage) => boolean;

async function repointLegacyPhantomTombstones(engine: BrainEngine, olderThanHours: number): Promise<void> {
  const targets = await listLegacyPhantomRepointIds(engine, olderThanHours);
  if (!targets.length) return;
  await maintenanceTransaction(engine, async tx => {
    await declarePersistenceProtocol(tx);
    for (const target of targets) {
      if (await lockDeletedPhantomPageRow(tx, target.id, target.source_id)) {
        await repointLegacyPhantomDerivationInputs(tx, target.id);
      }
    }
  });
}

/**
 * `byOrder`: a person asked for this purge, so no copy of the pages stays and older copies of them go too. Without it (the
 * nightly cleanup) each page is copied for the owner before it is erased (kept-pages.ts). `of_these_pages`: GBrain itself lets go of pages it
 * has just made, so copies of older pages with their names stay.
 */
export async function purgeDeletedPagesCoordinated(engine: BrainEngine, olderThanHours: number, opts: { retryParked?: boolean; automatic?: boolean; only?: PurgeFilter; release?: readonly number[]; allowBulkPurge?: boolean; byOrder?: ByOrder } = {}): Promise<DeletedPagePurge> {
  // Refuse an age that is not a finite number of hours, 0 or more, before the carry, the recorded-tombstone expiry or
  // any other step runs: a negative or NaN age used to clamp to 0 there and hard-delete every recorded tombstone even
  // though the engine purge itself refuses it (engine-errors.ts PurgeAgeError).
  assertPurgeAge(olderThanHours);
  await repointLegacyPhantomTombstones(engine, olderThanHours);
  const { release = [], allowBulkPurge = false, ...purge } = opts;
  let breakerAllowed: ReadonlySet<string> | undefined, chosen: PurgePage[] = [];
  if (!allowBulkPurge || opts.byOrder) {
    const releaseForecast = release.length
      ? ({ release: release.map((id) => ({ id })), hold: [] } as unknown as CarryForecast)
      : undefined;
    const preview = await selectPurgeCandidates(engine, olderThanHours, {
      retryParked: purge.retryParked,
      automatic: purge.automatic,
      ...(releaseForecast ? { forecast: releaseForecast } : {}),
      model: false,
    });
    const list = preview.managed ? preview.candidates : (preview.pages ?? []);
    const counted = purge.only ? list.filter((p) => purge.only!(p)) : list;
    chosen = counted;
    const deleteCount = counted.length;
    if (deleteCount > 0) {
      const totalCount = preview.store_pages ?? ((await engine.getStats()).page_count + preview.count);
      assertBulkPurgeSafe({
        storeName: 'pages',
        deleteCount,
        totalCount,
        command: purge.automatic ? 'gbrain maintain --purge' : 'gbrain pages purge-deleted',
        allowBulkPurge,
      });
    }
    // Always bind deletions to the exact previewed set (even when empty) so concurrent expiries cannot bypass the breaker,
    // while keeping caller-scope parked tombstone reporting intact.
    if (!allowBulkPurge) breakerAllowed = new Set(counted.map((p) => `${p.source_id}/${p.slug}`));
  }
  // GST-2766: an owner purge a park held is recorded apart from the park, so the carry clearing the park never drops it.
  await releaseStaleHolds(engine);
  for (const park of await readDerivedOriginParks(engine)) if (park.held_request_id) await recordOwedPurge(engine, park.page_id, park.held_request_id);
  await pruneOwedPurges(engine);
  const owed = new Set((await readOwedPurges(engine)).map(record => record.page_id));
  const carried = await (await import('../repair/origin-carry.ts')).carryPrivateBeforePurge(engine, olderThanHours);
  const origins = originParked(carried.parks);
  // GST-2689: a consented manual purge releases now the parked origins its preview counted, once their carry landed.
  await clearDerivedOriginParks(engine, carried.unparked.filter(origin => release.includes(origin.id)).map(origin => origin.id));
  await faultPoint('purge:after_carry');
  const result = await purgeExpired(engine, olderThanHours, { ...purge, ...(breakerAllowed ? { breakerAllowed } : {}), owed });
  const reparked = new Set(result.blocked.filter(b => b.code === DERIVED_ORIGIN_PARKED_CODE).map(b => `${b.source_id}/${b.slug}`));
  await clearDerivedOriginParks(engine, carried.unparked.filter(origin => !reparked.has(`${origin.source_id}/${origin.slug}`)).map(origin => origin.id));
  if (opts.byOrder) {
    const left = new Set(result.blocked.map(b => `${b.source_id}/${b.slug}`));
    await settleChosenPages(engine, chosen.filter(p => !left.has(`${p.source_id}/${p.slug}`)));
  }
  await settleOwedFiles(engine);
  const parked = origins.length + (result.origin_parked ?? 0);
  return parked ? { ...result, blocked: [...origins, ...result.blocked], origin_parked: parked } : result;
}

/** Cycle purge phase wrapper: turns a >50% bulk-purge abort into a warn result so sibling retention steps still run. */
export async function purgeDeletedPagesForCycle(engine: BrainEngine, olderThanHours: number): Promise<DeletedPagePurge> {
  try {
    return await purgeDeletedPagesCoordinated(engine, olderThanHours, { automatic: true });
  } catch (e) {
    if (e instanceof OperationError && e.code === 'bulk_purge_aborted') {
      return {
        slugs: [],
        count: 0,
        blocked: [{ source_id: '*', slug: '*', code: 'bulk_purge_aborted', reason: e.message }],
        deferred: 0,
        failed: 0,
        inactive: 0,
        parked: 0,
        capacity_deferred: 0,
        held: 0,
        bulk_purge_aborted: true,
      };
    }
    throw e;
  }
}

function originParked(parks: DerivedOriginPark[]): DeletedPagePurge['blocked'] {
  return parks.map(park => ({ source_id: park.source_id, slug: park.slug, code: DERIVED_ORIGIN_PARKED_CODE,
    reason: `Kept: ${park.blocking_slug ?? 'a page derived from it'} is private only through this page and could not be labelled private (${park.code ?? 'error'}: ${park.reason}); `
      + 'the next purge tries again once the cause is fixed (gbrain doctor: derived_origin_parked).' }));
}

/**
 * GST-2766, a brain without managed persistence: each expired page an owner purge is owed for (held, then released), under
 * the purge's other holds, goes through the coordinator as that explicit purge, so it writes the purge tombstones the
 * bulk expiry does not. A failure is reported and retried by the next run.
 */
async function purgeOwedPages(engine: BrainEngine, config: OperationContext['config'], olderThanHours: number, ids: readonly number[], only?: PurgeFilter) {
  const out = { slugs: [] as string[], blocked: [] as DeletedPagePurge['blocked'], failed: 0, reparked: [] as DerivedOriginPark[], keptFacts: [] as number[] };
  if (!ids.length) return out;
  const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string; deleted_us: string }>(`SELECT p.id, p.source_id, p.slug, floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text AS deleted_us FROM pages p WHERE p.id = ANY($1::int[])
    AND p.deleted_at IS NOT NULL AND p.deleted_at < now() - ($2 || ' hours')::interval AND ${identityDowngradePurgeHold('p')} AND ${atomRetirementPurgeHold('p')}
    AND ${derivedRetirementPurgeHold('p')} AND ${derivedOriginPurgeHold('p')} ORDER BY p.deleted_at, p.id`, [[...ids], String(Math.max(0, Math.floor(olderThanHours)))]);
  for (const row of rows) {
    if (only && !only(row)) continue;
    try {
      const ctx: OperationContext = { engine, config, remote: false, sourceId: row.source_id, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
      const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
      if (!snapshot?.page.deleted_at) continue;
      if (only && !only({ source_id: row.source_id, slug: row.slug, deleted_at: snapshot.page.deleted_at })) continue;
      const purged = await submitPageMutation(ctx, { operation: 'delete_page', waitMs: maintenancePublishWaitMs(), params: { slug: row.slug, source_id: row.source_id,
        purge: true, expected_revision: snapshot.revision, request_id: randomUUID() } });
      if ((purged.purge_held as { code?: unknown } | undefined)?.code === DERIVED_ORIGIN_PARKED_CODE) {
        out.reparked.push(...(await readDerivedOriginParks(engine)).filter(park => park.page_id === Number(row.id)));
        continue;
      }
      if (purged.status === 'purged') { out.slugs.push(row.slug); out.keptFacts.push(...((purged.kept_facts ?? []) as Array<{ id: number }>).map(f => f.id), ...(purged.kept_fact_ids as number[] | undefined) ?? []); }
    } catch (error) {
      const pending = pendingRequestId(error);
      if (pending) {
        out.blocked.push({ source_id: row.source_id, slug: row.slug, code: 'write_pending', reason: pendingPurgeReason(pending) });
        continue;
      }
      out.failed++;
      out.blocked.push({ source_id: row.source_id, slug: row.slug, code: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null,
        reason: `${error instanceof Error ? error.message : String(error)}; retried on the next run` });
    }
  }
  return out;
}

async function runCoordinatedPurgeWaves(
  engine: BrainEngine,
  config: OperationContext['config'],
  selection: PurgeSelection,
  deferral: Awaited<ReturnType<typeof DreamWriteDeferralPass.start>>,
  reconciledFailures: ReadonlySet<string>,
  opts: { automatic?: boolean; olderThanHours: number; deleteOnly?: PurgeFilter; owed?: ReadonlySet<number>; byOrder?: ByOrder },
  acc: { slugs: string[]; keptFacts: number[]; blocked: DeletedPagePurge['blocked']; reparked: DerivedOriginPark[]; deferred: number; failed: number; capacityDeferred: number; phantomResidueHeld: number },
): Promise<void> {
  const share = resolveAdmissionOrigin() === 'background' ? await readBackgroundPauseShare(engine) : 1;
  let principal: Awaited<ReturnType<typeof requestPrincipalForContext>> | undefined;
  const deferFrom = (startIndex: number, reason: string) => {
    for (const rest of selection.candidates.slice(startIndex)) acc.blocked.push({ source_id: rest.source_id, slug: rest.slug, code: 'write_capacity_deferred', reason });
    acc.capacityDeferred = selection.candidates.length - startIndex;
  };
  const handleItemError = async (row: PurgeSelection['candidates'][number], error: unknown): Promise<'deferred' | 'other'> => {
    const entry = principal ? await deferral?.defer(error, { sourceId: row.source_id, subject: `${row.source_id}/${row.slug}`, principal }) : null;
    if (entry) {
      acc.blocked.push({ source_id: row.source_id, slug: row.slug, code: DREAM_WRITE_DEFERRED_CODE,
        reason: `Accepted and still pending after the publish wait (request_id ${entry.request_id}); the next run reconciles it before submitting more in this source (${writeStatusCommand(entry.request_id)}).` });
      return 'deferred';
    }
    const pending = opts.automatic ? null : pendingRequestId(error);
    if (pending) {
      acc.deferred++;
      acc.blocked.push({ source_id: row.source_id, slug: row.slug, code: 'write_pending', reason: pendingPurgeReason(pending) });
      return 'deferred';
    }
    const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null;
    const detail = typeof (error as { detail?: unknown })?.detail === 'string' ? (error as { detail: string }).detail : null;
    const reason = error instanceof Error ? error.message : String(error);
    if (detail === PHANTOM_RESIDUE_HELD_CODE || (code === 'revision_conflict' && reason.includes('phantom-redirect tombstone holds unmoved data'))) {
      acc.phantomResidueHeld++;
      acc.blocked.push(phantomResidueHeld(row, opts.olderThanHours));
      return 'other';
    }
    if (code && DEFERRAL_CODES.has(code)) acc.deferred++;
    else { acc.failed++; await recordPurgeFailure(engine, { source_id: row.source_id, slug: row.slug, deleted_us: row.deleted_us, code, reason }); }
    acc.blocked.push({ source_id: row.source_id, slug: row.slug, code, reason });
    return 'other';
  };
  // #12835: retention purges skip the cross-page claim sweep and run in O(1) via the slug index, so they submit
  // one at a time (preserving DreamWriteDeferralPass's single-entry-per-source contract). Owed (owner-initiated) purges
  // still run the full claim-substring sweep and pipeline bounded waves up to min(PURGE_SWEEP_BATCH_MEMBERS, room.room)
  // so #6884's shared journal sweep scans the journal once per wave instead of once per page.
  const isOwedCandidate = (row: PurgeSelection['candidates'][number]): boolean =>
    row.id !== undefined && Boolean(opts.owed?.has(row.id));
  const recordTerminalFailure = async (row: PurgeSelection['candidates'][number], code: string | null, reason: string) => {
    if (code === 'revision_conflict' && reason.includes('phantom-redirect tombstone holds unmoved data')) {
      acc.phantomResidueHeld++;
      acc.blocked.push(phantomResidueHeld(row, opts.olderThanHours));
      return;
    }
    if (code && DEFERRAL_CODES.has(code)) acc.deferred++;
    else { acc.failed++; await recordPurgeFailure(engine, { source_id: row.source_id, slug: row.slug, deleted_us: row.deleted_us, code, reason }); }
    acc.blocked.push({ source_id: row.source_id, slug: row.slug, code, reason });
  };
  for (let index = 0; index < selection.candidates.length; ) {
    const first = selection.candidates[index]!;
    const held = deferral?.hold(first.source_id);
    if (held) {
      acc.blocked.push({ source_id: first.source_id, slug: first.slug, code: DREAM_WRITE_DEFERRED_CODE,
        reason: `Not submitted: an accepted purge in source ${first.source_id} (request_id ${held.request_id}) is still pending; the next run reconciles it first (${writeStatusCommand(held.request_id)}).` });
      index++;
      continue;
    }
    if (reconciledFailures.has(`${first.source_id}/${first.slug}`)) { index++; continue; }
    if (opts.deleteOnly && !opts.deleteOnly(first)) { index++; continue; }
    const waveSourceId = first.source_id;
    const waveOwed = isOwedCandidate(first);
    const waveCtx: OperationContext = { engine, config, remote: false, sourceId: waveSourceId, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } };
    let waveLimit: number;
    try {
      principal ??= await requestPrincipalForContext(waveCtx);
      const room = await readOutstandingRoom(engine, principal, share);
      if (room.room <= 0) {
        deferFrom(index, `Not submitted: ${room.used} ${room.scope} outstanding write requests are in use, and this run submits only below ${room.limit}${share < 1 ? ` (a background run stops at ${Math.round(share * 100)}% of the cap, persistence.capacity.background_pause_pct)` : ''}; the next run submits it.`);
        break;
      }
      // Pipeline multi-item owed waves only when deferral is active or on manual runs; automatic runs with
      // write deferral disabled stay serial so un-waited queued trailing members never accumulate failure parks.
      waveLimit = waveOwed && (deferral !== null || !opts.automatic) ? Math.min(PURGE_SWEEP_BATCH_MEMBERS, room.room) : 1;
    } catch (error) {
      if (isWriteCapacityWait(error)) { deferFrom(index, `Not submitted: ${error.message}; the next run submits it.`); break; }
      await handleItemError(first, error);
      index++;
      continue;
    }
    const wave: Array<{ row: PurgeSelection['candidates'][number]; pageId: number; ctx: OperationContext; input: PageMutationInput; admitted: AdmittedPageMutation }> = [];
    let capacityStoppedAt: { index: number; reason: string } | null = null;
    while (index < selection.candidates.length && wave.length < waveLimit) {
      const row = selection.candidates[index]!;
      if (row.source_id !== waveSourceId || isOwedCandidate(row) !== waveOwed) break;
      if (reconciledFailures.has(`${row.source_id}/${row.slug}`) || (opts.deleteOnly && !opts.deleteOnly(row))) { index++; continue; }
      try {
        const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
        if (!snapshot?.page.deleted_at) { index++; continue; }
        if (new Date(snapshot.page.deleted_at).getTime() >= new Date(row.cutoff).getTime()) { acc.deferred++; index++; continue; }
        if (opts.deleteOnly && !opts.deleteOnly({ source_id: row.source_id, slug: row.slug, deleted_at: snapshot.page.deleted_at })) { index++; continue; }
        const input: PageMutationInput = {
          operation: 'delete_page',
          waitMs: maintenancePublishWaitMs(),
          params: {
            slug: row.slug, source_id: row.source_id, purge: true,
            ...(opts.owed?.has(Number(snapshot.page.id)) ? {} : { retention: true, ...(opts.automatic ? { automatic_retention: true } : {}), ...(opts.byOrder ? { by_order: opts.byOrder } : {}) }),
            expected_revision: snapshot.revision, request_id: randomUUID(),
          },
        };
        const admitted = await admitPageMutation(waveCtx, input);
        const mixedQueue = wave.length > 0 && (admitted.row.worktree_id ?? null) !== (wave[0]!.admitted.row.worktree_id ?? null);
        wave.push({ row, pageId: Number(snapshot.page.id), ctx: waveCtx, input, admitted });
        index++;
        if (mixedQueue) break;
      } catch (error) {
        if (isWriteCapacityWait(error)) { capacityStoppedAt = { index, reason: `Not submitted: ${error.message}; the next run submits it.` }; break; }
        const kind = await handleItemError(row, error);
        index++;
        if (kind === 'deferred') break;
      }
    }
    for (let wi = 0; wi < wave.length; wi++) {
      const item = wave[wi]!;
      try {
        const purged = await awaitPageMutation(item.ctx, item.input, item.admitted, maintenancePublishWaitMs());
        if ((purged.purge_held as { code?: unknown } | undefined)?.code === DERIVED_ORIGIN_PARKED_CODE) {
          acc.reparked.push(...await readDerivedOriginParks(engine).then(parks => parks.filter(park => park.page_id === item.pageId)));
          continue;
        }
        acc.slugs.push(item.row.slug);
        acc.keptFacts.push(...(purged.kept_fact_ids as number[] | undefined) ?? []);
        if (item.row.park) await clearPurgePark(engine, item.row.key);
      } catch (error) {
        const trailing = wave.slice(wi + 1);
        const pendingId = pendingRequestId(error);
        if (!pendingId || trailing.length === 0) {
          await handleItemError(item.row, error);
          if (pendingId) break;
          continue;
        }
        // Multi-item owed wave timed out: inspect trailing members first so terminal failures are recorded accurately
        // and DreamWriteDeferralPass pins the source hold to the FIFO tail pending member of the wave.
        const stillPending: Array<{ item: (typeof wave)[number]; state: WriteRequest['state'] }> = [];
        for (const t of trailing) {
          const current = principal ? await getWriteRequest(engine, principal, t.admitted.row.request_id) : null;
          if (current?.state === 'committed') {
            const outcome = current.outcome as { purge_held?: { code?: unknown }; kept_fact_ids?: number[] } | null;
            if (outcome?.purge_held?.code === DERIVED_ORIGIN_PARKED_CODE) {
              acc.reparked.push(...await readDerivedOriginParks(engine).then(parks => parks.filter(park => park.page_id === t.pageId)));
            } else {
              acc.slugs.push(t.row.slug);
              acc.keptFacts.push(...outcome?.kept_fact_ids ?? []);
              if (t.row.park) await clearPurgePark(engine, t.row.key);
            }
          } else if (current && isTerminal(current)) {
            const code = current.error_code ?? (current.state === 'cancelled' ? 'cancelled' : current.state === 'conflict' ? 'revision_conflict' : 'storage_error');
            const reason = current.error_message ?? `Purge request ${t.admitted.row.request_id} ended ${current.state}.`;
            await recordTerminalFailure(t.row, code, reason);
          } else {
            stillPending.push({ item: t, state: current?.state ?? t.admitted.row.state });
          }
        }
        // Pin deferral to the wave tail and track EVERY other pending member (including item and any different-worktree
        // trailing member) as companions so reconciliation holds until all settle and surfaces every terminal failure.
        const tail = stillPending.at(-1);
        if (tail && deferral && principal) {
          const tailErr = new OperationError('write_pending', `Purge request ${tail.item.admitted.row.request_id} is still pending.`,
            `The wave tail purge request is still pending after the publish wait; inspect it with ${writeStatusCommand(tail.item.admitted.row.request_id)} and let the next run reconcile it.`);
          tailErr.writeRequest = { request_id: tail.item.admitted.row.request_id, state: tail.state === 'queued' ? 'queued' : 'running', retry_after_ms: 1000 };
          const companions = [item, ...stillPending.map(p => p.item)]
            .filter(m => m !== tail.item)
            .map(m => ({ subject: `${m.row.source_id}/${m.row.slug}`, requestId: m.admitted.row.request_id }));
          const entry = await deferral.defer(tailErr, { sourceId: tail.item.row.source_id, subject: `${tail.item.row.source_id}/${tail.item.row.slug}`, principal, companions });
          const heldFirst = deferral.hold(item.row.source_id);
          const pinnedId = (entry ?? heldFirst)!.request_id;
          acc.blocked.push({ source_id: item.row.source_id, slug: item.row.slug, code: DREAM_WRITE_DEFERRED_CODE,
            reason: `Accepted and still pending after the publish wait (request_id ${item.admitted.row.request_id}); the next run reconciles wave tail ${pinnedId} first (${writeStatusCommand(pinnedId)}).` });
          for (const { item: p } of stillPending) {
            if (p !== tail.item) deferral.hold(p.row.source_id);
            acc.blocked.push({ source_id: p.row.source_id, slug: p.row.slug, code: DREAM_WRITE_DEFERRED_CODE,
              reason: p === tail.item
                ? `Accepted and still pending after the publish wait (request_id ${p.admitted.row.request_id}); the next run reconciles it first (${writeStatusCommand(p.admitted.row.request_id)}).`
                : `Accepted and still pending after the publish wait (request_id ${p.admitted.row.request_id}); the next run reconciles wave tail ${pinnedId} first (${writeStatusCommand(pinnedId)}).` });
          }
        } else {
          await handleItemError(item.row, error);
          for (const { item: p } of stillPending) {
            const heldTrailing = deferral?.hold(p.row.source_id);
            if (heldTrailing) {
              acc.blocked.push({ source_id: p.row.source_id, slug: p.row.slug, code: DREAM_WRITE_DEFERRED_CODE,
                reason: `Accepted and still pending behind an earlier purge in source ${p.row.source_id} (request_id ${p.admitted.row.request_id}); the next run reconciles ${heldTrailing.request_id} first (${writeStatusCommand(heldTrailing.request_id)}).` });
            } else {
              acc.deferred++;
              acc.blocked.push({ source_id: p.row.source_id, slug: p.row.slug, code: 'write_pending', reason: pendingPurgeReason(p.admitted.row.request_id) });
            }
          }
        }
        break;
      }
    }
    if (capacityStoppedAt) {
      deferFrom(capacityStoppedAt.index, capacityStoppedAt.reason);
      break;
    }
  }
}

async function purgeExpired(engine: BrainEngine, olderThanHours: number, opts: { retryParked?: boolean; automatic?: boolean; only?: PurgeFilter; breakerAllowed?: ReadonlySet<string>; owed?: ReadonlySet<number>; byOrder?: ByOrder }): Promise<DeletedPagePurge> {
  const { parkUncarriedInPurge } = await import('../repair/origin-carry.ts');
  const config = loadConfig() ?? { engine: engine.kind };
  const deleteOnly: PurgeFilter | undefined = opts.breakerAllowed
    ? (opts.only
        ? (page) => opts.only!(page) && opts.breakerAllowed!.has(`${page.source_id}/${page.slug}`)
        : (page) => opts.breakerAllowed!.has(`${page.source_id}/${page.slug}`))
    : opts.only;
  if (!await managedPersistenceEnabled(engine)) {
    // #7130: a brain deactivated after managed syncs keeps their tombstones' records and receipts, so the hold applies here too.
    const kept = opts.automatic ? await readUnreviewedSyncTombstones(engine, olderThanHours) : [];
    const keptSyncIds = new Set(kept.map(row => row.id));
    // #13009: already-soft-deleted phantom tombstones still holding unmoved data stay out of automatic purges.
    const phantomKept = opts.automatic ? (await readPhantomResidueTombstones(engine, olderThanHours)).filter(row => !keptSyncIds.has(row.id)) : [];
    // GST-2766: a page an owner purge is owed for is left out of both expiries and purged as that purge, tombstones included.
    const owed = [...opts.owed ?? []].filter(id => !keptSyncIds.has(id) && !phantomKept.some(row => row.id === id));
    const rederive = opts.automatic ? await readRederiveHeldConcepts(engine) : [];
    const recorded = await expireRecordedTombstones(engine, olderThanHours, opts.retryParked === true, new Set([...kept.map(row => row.id), ...phantomKept.map(row => row.id), ...owed, ...rederive]), opts.only, opts.breakerAllowed, opts.automatic === true, opts.byOrder);
    const exclude = [...recorded.exclude, ...kept.map(row => row.id), ...phantomKept.map(row => row.id), ...owed, ...rederive];
    const reparked = [...recorded.reparked];
    const rebuiltBySource = new Map<string, { slugs: Set<string>; unsealed: Set<string>; pages: Map<string, RewrittenDerivedPage>; scrubbedBySlug: Record<string, ScrubbedFactMarker[]> }>();
    const deferredWalk: DeletedPagePurge['blocked'] = [];
    const latePhantomHeld: Array<{ id: number; source_id: string; slug: string; liveTargets: string[] }> = [];
    let deferredConflicts = 0;
    let deferredFailed = 0;
    const keptFacts = [...recorded.keptFacts];
    const result = await maintenanceTransaction(engine, async tx => {
      await declarePersistenceProtocol(tx);
      const hoursStr = String(Math.max(0, Math.floor(olderThanHours)));
      // #12022: pre-discover doomed pages and their derived target slugs and lock all page keys in sorted order
      // BEFORE taking FOR UPDATE row locks so target pages B stay serialized with concurrent writers.
      const preCandidates = await tx.executeRaw<{ id: number; source_id: string; slug: string; deleted_us: string }>(
        `SELECT id, source_id, slug, floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS deleted_us FROM pages
          WHERE deleted_at IS NOT NULL
            AND deleted_at < now() - ($1 || ' hours')::interval
            AND ${identityDowngradePurgeHold('pages')}
            AND ${atomRetirementPurgeHold('pages')}
            AND ${derivedRetirementPurgeHold('pages')}
            AND ${derivedOriginPurgeHold('pages')}
            AND NOT (id = ANY($2::int[]))
          ORDER BY source_id, slug`,
        [hoursStr, exclude],
      );
      const filteredPre = deleteOnly ? preCandidates.filter(p => deleteOnly(p)) : preCandidates;
      const claimed: Array<{ sourceId: string; pages: Map<string, number>; facts: ClaimedFact[] }> = [];
      const claimFor = async (pages: ReadonlyArray<{ id: number; source_id: string; slug: string }>) => {
        for (const sourceId of new Set(pages.map(p => p.source_id))) {
          const slugs = new Map(pages.filter(p => p.source_id === sourceId).map(p => [p.slug, Number(p.id)]));
          claimed.push({ sourceId, pages: slugs, facts: await claimContextFacts(tx, sourceId, [...slugs.keys()]) });
        }
      };
      await claimFor(filteredPre);
      const lockedKeys = new Map<string, { sourceId: string; slug: string }>();
      for (const p of filteredPre) {
        const pRefInputs = await readReferencedPageDerivationInputs(tx, p.source_id, p.slug, Number(p.id), { includeUnfencedAbout: true });
        const pInputs: DerivationRef[] = [{ table: 'pages', id: Number(p.id) }, ...pRefInputs.inputs];
        const tSlugs = await listDerivedFactTargetSlugs(tx, p.source_id, pInputs, new Set([p.slug]), { includeUnfencedAbout: true, retentionOnlyRestatements: true });
        if (!tSlugs.length) continue;
        lockedKeys.set(`${p.source_id}\u0000${p.slug}`, { sourceId: p.source_id, slug: p.slug });
        for (const t of tSlugs) lockedKeys.set(`${p.source_id}\u0000${t}`, { sourceId: p.source_id, slug: t });
      }
      if (lockedKeys.size) {
        const orderedKeys = [...lockedKeys.values()].sort((a, b) =>
          (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
        await tx.lockPageKeys(orderedKeys);
      }
      // FOR UPDATE: a page restored (and deleted again) while this runs waits, and the delete is limited to the locked pages
      // the filter approved, so a page soft-deleted after this read is never purged under the approval.
      const approved = deleteOnly ? (await tx.executeRaw<{ id: number; source_id: string; slug: string; deleted_us: string }>(
        `SELECT id, source_id, slug, floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS deleted_us FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1 || ' hours')::interval FOR UPDATE`,
        [hoursStr])).filter(page => deleteOnly(page)).map(page => Number(page.id)) : undefined;
      const skip = new Set(exclude);
      const expiring = approved ?? (await tx.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1 || ' hours')::interval`,
        [hoursStr])).map(page => Number(page.id));
      // GST-2689: the recheck parks, in this transaction, each origin a page written after the carry still depends on; the delete's hold skips it.
      reparked.push(...await parkUncarriedInPurge(tx, expiring.filter(id => !skip.has(id))));
      // #12022: walk derived rows per doomed page (never merging past the 1000-row cap) and scrub with held page keys.
      const doomed = await tx.executeRaw<{ id: number; source_id: string; slug: string }>(
        `SELECT id, source_id, slug FROM pages
          WHERE deleted_at IS NOT NULL
            AND deleted_at < now() - ($1 || ' hours')::interval
            AND ${identityDowngradePurgeHold('pages')}
            AND ${atomRetirementPurgeHold('pages')}
            AND ${derivedRetirementPurgeHold('pages')}
            AND ${derivedOriginPurgeHold('pages')}
            AND NOT (id = ANY($2::int[]))
            AND ($3::int[] IS NULL OR id = ANY($3::int[]))
          ORDER BY source_id, slug
          FOR UPDATE`,
        [hoursStr, exclude, approved ?? null],
      );
      // A page that was restored and renamed before its lock was held is not in `doomed`, but another deleted page may have its name by now.
      const taken = new Map(doomed.map(page => [`${page.source_id}\u0000${page.slug}`, Number(page.id)]));
      for (const claim of claimed) {
        const lost = (fact: ClaimedFact) => (taken.get(`${claim.sourceId}\u0000${fact.new_slug}`) ?? claim.pages.get(fact.new_slug)) !== claim.pages.get(fact.new_slug);
        await returnContextFacts(tx, claim.facts.filter(lost));
        claim.facts = claim.facts.filter(fact => !lost(fact));
      }
      await claimFor(doomed.filter(page => !filteredPre.some(pre => pre.id === page.id)));
      // #13009: repoint any legacy pre-fix moved-fact derivation_inputs edges on locked root phantom
      // tombstones BEFORE residue re-verification and derived-row walks so neither automatic nor manual
      // --yes purges scrub moved facts from live canonical pages.
      const rootDoomed = doomed.filter(d => !d.slug.includes('/'));
      for (const d of rootDoomed) await repointLegacyPhantomDerivationInputs(tx, Number(d.id));
      let latePhantomIds: Set<number> | null = null;
      let lateDerivedMap: Map<number, string[]> | null = null;
      if (opts.automatic && rootDoomed.length > 0) {
        latePhantomIds = new Set<number>();
        for (const d of rootDoomed) {
          if (await isPhantomResidueTombstone(tx, Number(d.id))) latePhantomIds.add(Number(d.id));
        }
        if (latePhantomIds.size > 0) lateDerivedMap = await readPhantomUnrepointableDerivedTargets(tx, [...latePhantomIds]);
      }
      const doomedBySource = new Map<string, Array<{ id: number; slug: string }>>();
      for (const d of doomed) {
        if (latePhantomIds?.has(Number(d.id))) {
          latePhantomHeld.push({ id: Number(d.id), source_id: d.source_id, slug: d.slug, liveTargets: lateDerivedMap?.get(Number(d.id)) ?? [] });
          continue;
        }
        const list = doomedBySource.get(d.source_id) ?? [];
        list.push({ id: Number(d.id), slug: d.slug });
        doomedBySource.set(d.source_id, list);
      }
      const eligibleIds: number[] = [];
      for (const [sourceId, pagesInSource] of doomedBySource) {
        let candidates: Array<{ page: { id: number; slug: string }; purgedInputs: DerivationRef[]; derivedRows: DerivedRow[]; rawTargetSlugs: string[]; kept: number[] }> = [];
        const activeSlugs = new Set<string>();
        for (const p of pagesInSource) {
          const refInputs = await readReferencedPageDerivationInputs(tx, sourceId, p.slug, p.id, { includeUnfencedAbout: true });
          const purgedInputs: DerivationRef[] = [{ table: 'pages', id: p.id }, ...refInputs.inputs];
          const purgedHere = new Set(refInputs.inputs.map(i => `${i.table}:${i.id}`));
          const walk = await derivedRowsFrom(tx, purgedInputs, {
            excludeOwnOf: { sourceId, slugs: [p.slug], pageIds: [p.id], includeUnfencedAbout: true },
            retentionOnlyRestatements: true,
          });
          if (refInputs.truncated || walk.truncated) {
            deferredWalk.push({
              source_id: sourceId,
              slug: p.slug,
              code: 'withdrawal_capacity',
              reason: 'Kept: derived rows from this expired page exceeded the single-pass walk cap; purge it explicitly or reduce derived facts referencing it.',
            });
            deferredFailed++;
            continue;
          }
          const { rows: derivedRows, kept } = await keepOwnedFacts(tx, { ...p, source_id: sourceId }, walk.rows.filter(r => !purgedHere.has(`${r.table}:${r.id}`)), { retention: true });
          const purgedFactIds = new Set(refInputs.inputs.filter(i => i.table === 'facts').map(i => String(i.id)));
          const rawTargetSlugs = derivedRows.length
            ? await listDerivedFactTargetSlugsFromRows(tx, sourceId, derivedRows, purgedFactIds, new Set([p.slug]))
            : [];
          candidates.push({ page: p, purgedInputs, derivedRows, rawTargetSlugs, kept });
          activeSlugs.add(p.slug);
        }
        // Iterate deferrals to a fixed point so deferring page B re-checks any earlier page A whose derived targets included B.
        for (let changed = true; changed;) {
          changed = false;
          const next: typeof candidates = [];
          for (const item of candidates) {
            const effectiveTargets = item.rawTargetSlugs.filter(t => !activeSlugs.has(t));
            if (effectiveTargets.some(t => !lockedKeys.has(`${sourceId}\u0000${t}`))) {
              deferredWalk.push({
                source_id: sourceId,
                slug: item.page.slug,
                code: 'revision_conflict',
                reason: 'Kept: a target page gained derived facts after page keys were locked; retried on the next run.',
              });
              deferredConflicts++;
              activeSlugs.delete(item.page.slug);
              changed = true;
            } else {
              next.push(item);
            }
          }
          candidates = next;
        }
        const purgedPageIds = candidates.map(c => c.page.id);
        keptFacts.push(...candidates.flatMap(c => c.kept));
        const allPurgedInputs = candidates.flatMap(c => c.purgedInputs);
        eligibleIds.push(...purgedPageIds);
        if (!opts.byOrder) await keepPages(tx, purgedPageIds);
        const allDerivedRows = [...new Map(
          candidates.flatMap(item => item.derivedRows).map(r => [`${r.table}:${r.id}`, r] as const),
        ).values()];
        const noteCopies = opts.byOrder ? null : await noteErased(tx, sourceId, candidates.map(c => ({ id: c.page.id, inputs: c.purgedInputs, derived: c.derivedRows })));
        let withdrawn: readonly string[] = [];
        if (opts.byOrder) await closeKeptDerived(tx, [...allPurgedInputs, ...allDerivedRows]);
        const allPurgedFactIds = new Set(allPurgedInputs.filter(i => i.table === 'facts').map(i => String(i.id)));
        const sameSourceFacts = await filterSameSourceDerivedFactRows(tx, sourceId, allDerivedRows, allPurgedFactIds);
        if (sameSourceFacts.length) {
          await hideDerivedRows(tx, sameSourceFacts, { sourceId, requestId: null, reason: 'retention purge' });
          const scrub = await scrubDerivedPageFacts(tx, {
            sourceId,
            excludeSlugs: activeSlugs,
            purgedInputs: allPurgedInputs,
            purgedPageIds,
            derivedRows: sameSourceFacts,
            requestId: null,
            actor: 'system:retention_purge',
            reason: 'retention purge',
            redactVersions: false,
            createVersion: true,
            checkPendingPublication: false,
            requireHeldPageKeys: true,
            excludeUnfencedAbout: true,
          });
          withdrawn = scrub.tombstonedClaims;
          if (scrub.rewrittenSlugs.length || scrub.unsealedSlugs.length || scrub.rewrittenPages.length) {
            const entry = rebuiltBySource.get(sourceId) ?? { slugs: new Set<string>(), unsealed: new Set<string>(), pages: new Map<string, RewrittenDerivedPage>(), scrubbedBySlug: {} };
            for (const s of scrub.rewrittenSlugs) entry.slugs.add(s);
            for (const s of scrub.unsealedSlugs) entry.unsealed.add(s);
            for (const rp of scrub.rewrittenPages) entry.pages.set(rp.slug, rp);
            for (const [k, v] of Object.entries(scrub.scrubbedBySlug)) { const list = entry.scrubbedBySlug[k] ?? []; list.push(...v); entry.scrubbedBySlug[k] = list; }
            rebuiltBySource.set(sourceId, entry);
          }
        }
        await (noteCopies ? noteCopies(withdrawn) : redactKeptClaims(tx, sourceId, withdrawn));
      }
      await closeFactsOfClosedPages(tx, eligibleIds);
      const fileIds = await pageFileIds(tx, eligibleIds);
      const purged = eligibleIds.length
        ? await tx.purgeDeletedPages(olderThanHours, { onlyIds: eligibleIds })
        : { slugs: [], count: 0, pages: [] };
      await dropRowsPagesLost(tx, eligibleIds);
      for (const { pages, facts } of claimed) await returnContextFacts(tx, facts.filter(fact => !eligibleIds.includes(pages.get(fact.new_slug)!)));
      const bySource = new Map<string, string[]>();
      for (const page of purged.pages ?? []) bySource.set(page.source_id, [...bySource.get(page.source_id) ?? [], page.slug]);
      const files = await dropPageFiles(tx, fileIds);
      for (const [sourceId, slugs] of bySource) {
        await redactExpiredPageJournal(tx, sourceId, slugs);
        const copied = opts.byOrder ? (await dropKeptPages(tx, sourceId, { slugs: opts.byOrder === true ? slugs : [], pageIds: eligibleIds })).files : [];
        await recordDroppedFiles(tx, sourceId, await onlyTheirs(tx, [...files.filter(file => file.source_id === sourceId), ...copied]));
      }
      return purged;
    });
    for (const [sourceId, entry] of rebuiltBySource) {
      await rebuildScrubbedDerivedPages(engine, sourceId, [...entry.slugs], [...entry.unsealed]);
      if (entry.pages.size) {
        await mirrorScrubbedDerivedPagesToDisk(engine, sourceId, [...entry.pages.values()], entry.scrubbedBySlug);
      }
    }
    const owner = await purgeOwedPages(engine, config, olderThanHours, owed, deleteOnly);
    reparked.push(...owner.reparked);
    const held = kept.filter(row => row.expired);
    const phantomHeld = phantomKept.filter(row => row.expired);
    const phantomHeldDerived = phantomHeld.length ? await readPhantomUnrepointableDerivedTargets(engine, phantomHeld.map(r => r.id)) : new Map<number, string[]>();
    const totalPhantomHeld = phantomHeld.length + latePhantomHeld.length + recorded.phantomResidueHeld;
    return { slugs: [...recorded.slugs, ...result.slugs, ...owner.slugs], count: recorded.slugs.length + result.count + owner.slugs.length,
      blocked: [...originParked(reparked), ...recorded.blocked, ...deferredWalk, ...owner.blocked, ...held.map(row => syncDeleteHeld(row, olderThanHours)), ...phantomHeld.map(row => phantomResidueHeld(row, olderThanHours, phantomHeldDerived.get(row.id) ?? [])), ...latePhantomHeld.map(row => phantomResidueHeld(row, olderThanHours, row.liveTargets))],
      deferred: deferredConflicts, failed: recorded.failed + owner.failed + deferredFailed, inactive: 0, parked: recorded.parked, capacity_deferred: 0, held: held.length, ...(totalPhantomHeld ? { phantom_residue_held: totalPhantomHeld } : {}), ...(reparked.length ? { origin_parked: reparked.length } : {}), ...keptFactIds([...keptFacts, ...owner.keptFacts]) };
  }
  // W3 (#7587): a run reconciles the purges an earlier run left pending before it selects or submits anything; #9742: a
  // consented manual run defers a still-pending purge the same way instead of counting it failed.
  const deferral = await DreamWriteDeferralPass.start(engine, 'purge', true);
  const selection = await selectPurgeCandidates(engine, olderThanHours, opts);
  for (const [sourceId, active] of Object.entries(selection.writers)) await notePurgeSourceWriter(engine, sourceId, active);
  await prunePurgeParks(engine);
  const slugs: string[] = [];
  const blocked: DeletedPagePurge['blocked'] = [...selection.blocked];
  let deferred = 0, failed = 0, capacityDeferred = 0;
  const reparked: DerivedOriginPark[] = [];
  const reconciledFailures = new Set<string>();
  let reconciledPhantomHeld = selection.phantom_residue_held ?? 0;
  for (const entry of deferral?.reconcile.failed ?? []) {
    const [source_id, ...rest] = entry.subject.split('/');
    const slug = rest.join('/');
    reconciledFailures.add(entry.subject);
    if (opts.automatic && entry.code === 'revision_conflict' && entry.message.includes('phantom-redirect tombstone holds unmoved data')) {
      if (!blocked.some(b => b.source_id === source_id && b.slug === slug && b.code === PHANTOM_RESIDUE_HELD_CODE)) {
        blocked.push(phantomResidueHeld({ source_id: source_id!, slug }, olderThanHours));
        reconciledPhantomHeld++;
      }
      continue;
    }
    const candidate = selection.candidates.find(row => row.source_id === source_id && row.slug === slug);
    blocked.push({ source_id: source_id!, slug, code: entry.code, reason: `The purge an earlier run left pending (request_id ${entry.request_id}) ended with ${entry.code}: ${entry.message}` });
    if (DEFERRAL_CODES.has(entry.code)) { deferred++; continue; }
    failed++;
    if (candidate) await recordPurgeFailure(engine, { source_id: candidate.source_id, slug: candidate.slug, deleted_us: candidate.deleted_us, code: entry.code, reason: entry.message });
  }
  const keptFacts: number[] = [];
  const acc = { slugs, keptFacts, blocked, reparked, deferred, failed, capacityDeferred, phantomResidueHeld: reconciledPhantomHeld };
  await runCoordinatedPurgeWaves(engine, config, selection, deferral, reconciledFailures, { automatic: opts.automatic, olderThanHours, deleteOnly, owed: opts.owed, byOrder: opts.byOrder }, acc);
  ({ deferred, failed, capacityDeferred } = acc);
  const failures = blocked.filter(b => !b.code || !DEFERRAL_CODES.has(b.code) && b.code !== 'writer_not_active' && b.code !== 'purge_parked' && b.code !== 'write_capacity_deferred' && b.code !== 'sync_delete_unreviewed' && b.code !== PHANTOM_RESIDUE_HELD_CODE && b.code !== DREAM_WRITE_DEFERRED_CODE && b.code !== 'write_pending');
  const error = failed > 0 ? { class: 'ManagedPurgeFailed', code: 'managed_purge_failed',
    message: `${failed} expired page(s) could not be purged through the coordinator: ${failures.slice(0, 3)
      .map(b => `${b.source_id}/${b.slug}: ${b.reason}`).join('; ')}` } : undefined;
  const parked = selection.parked.filter(park => !park.retried).length;
  return { slugs, count: slugs.length, blocked: [...originParked(reparked), ...blocked], deferred, failed, inactive: selection.inactive, parked, capacity_deferred: capacityDeferred, held: selection.held,
    ...(acc.phantomResidueHeld ? { phantom_residue_held: acc.phantomResidueHeld } : {}),
    ...(reparked.length ? { origin_parked: reparked.length } : {}), ...keptFactIds(keptFacts), ...(deferral ? { write_deferred: deferral.skipped, deferral } : {}), ...(error ? { error } : {}) };
}
