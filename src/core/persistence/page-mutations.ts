import { normalizeSlug } from '../utils.ts';
import { emitReplacedNotice } from './git-push-holds.ts';
import { emitKeptFilesNotice } from '../kept-files.ts';
import { randomUUID } from 'node:crypto';
import { pageQuarantinedNotice } from '../quarantine.ts';
import { indexRestoredNotice } from './git-door.ts';
import { fenceNormalizedNotice, type FencesNormalized } from '../fence-repair/report.ts';
import { parseFenceRepairReceipt } from '../fence-repair/receipt.ts';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isHostAbsolutePath } from '../path-confine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { admitChangeReason, CHANGE_REASON_OPERATIONS } from './change-reason.ts';
import { SENT_TEXT_INTENT_KEY, sentTextMark, type SentText } from './secret-placeholders.ts';
import { screenWriteSecrets, type SecretsRedacted } from './write-secrets.ts';
import { grantedWriteSource, readsButWritesOnly, writeGrantRefusal } from './write-grant.ts';
import { VERSION } from '../../version.ts';
import { ownerBuildMismatch } from './publication-failure.ts';
import { enforceClientSlugFence, enforceSubagentSlugFence, isLegacyStoredPageSlug, normalizeSlugPrefix, parseSourceIdParam, requireWritablePage, validatePageSlug } from '../ops/context.ts';
import { suffixedSlugAdmission } from './suffixed-slug.ts';
import { defaultSlug, detectBinaryNullByte, explicitCaptureType, mergeCaptureFrontmatter, normalizeForHash } from '../capture-content.ts';
import { computeContentHash } from '../ingestion/types.ts';
import { resolveSlugForPath } from '../sync.ts';
import { scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { sha256 } from './digest.ts';
import { receiptReservation } from './receipt-bytes.ts';
import { assertPersistenceAccepting, estimatedRetryAfterMs, waiterOnlyOwner, onPersistenceLane, waitForWrite, writeResponse } from './service.ts';
import { parseWireWriteWaitMs } from './write-wait.ts';
import { withRefreshFenceBudget } from './admission-retry.ts';
import { assertTimelineNotOmitted, isTimelineSection, timelineSectionOf, type TimelineSection } from './timeline-omission.ts';
import { assertLargePageSnapshotAdmission } from './large-page-guard.ts';
import { contentOriginTier, isTrustTier, type TrustTier } from '../trust/tier.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { contentSizeHold, frontmatterBodyOffset, parseMarkdownHead } from '../markdown.ts';
import { dataFrontmatter, dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { throwIfHeld } from '../trust/gate-outcomes.ts';
import { admitWrite, assertPageRequestIdentity, assertReplayIntent, getWriteRequest, intentDigest, type WriteAdmission } from './journal.ts';
import { submissionAuthority, authorizeStoredRequest, sharedWriterRow } from './authority.ts';
import { currentVerifiedLocalWriter, hostIdFor, readLocalWriter, registerLocalWriter, withVerifiedLocalRegistration } from './identity.ts';
import type { BrainEngine } from '../engine.ts';
import { claimWorktree, getWorktreeBinding } from './ownership.ts';
import { clientRequestIdOf, parseMutationPrecondition } from './preconditions.ts';
import { assertPurgeParams } from './purge-params.ts';
import type { Principal, WriteRequest } from './model.ts';
import { normalizeSubagentPageInput, stripPageTextNul, undeclaredPageTypeWarning, type PageTypeWarning } from './page-input.ts';
import { assertKnowledgePublicationAllowed } from '../shared-skills/knowledge-guard.ts';
import { dropDocumentImportClaim } from './content-author-schema.ts';
import { decideUnboundWrite, isUnboundSourcePage } from './unbound-source.ts';
import { assertRestoreOrigin } from './detached-pages.ts';
import { isSourceDbOnlySlug } from './source-storage.ts';
import { colonSlugWindowsRefusal, isWindowsColonTarget } from './native-file-target.ts';
import { CALLER_CONTENT_OPERATIONS, publishesDatabaseOnly } from './page-prepare.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { liveSearchable } from './searchable.ts';
import { withKeptFacts } from './kept-facts.ts';
import { copyWriteAdvisoryMarkers, withLiveDanglingLinks } from './page-advisories.ts';
import { ADMISSION_SOURCE_SQL, cachedPreadmitBrain, dropPreadmitCache, preadmitReads, preadmitRecheckFailed } from './preadmit-cache.ts';
import { pipelined } from '../page-state/transactions.ts';
import { EXISTING_PAGE_OPERATIONS, refuseLegacySpelling, storedWriteSlug } from './legacy-slug-put.ts';
import { holdsQuoteHeader, holdsReadQuote, holdsSummarizedToolCalls, isQuotedPageType, quotesTier, unquoteTranscriptText } from '../search/transcript-quote.ts';
import { isOperatorAuthoredMeetingEdition } from '../search/operator-meetings.ts';
import { readStoredBody } from '../facts/file-body-guard.ts';
import { isMirrorOnlyPage, sourceMirrorReadOnly } from './mirror-read-only.ts';
import { perCallWriteSource } from '../access/attest-sources.ts';
import type { GuestSource } from '../guests/sources.ts';
import { admitGuestOperation, assertGuestFrontmatter, assertGuestReaders, GUEST_NOTE_INTENT_KEY, guestPageImmutable, guestSourcesUnreadable, refuseRemoteGuestDelete, schemaBehindGuests } from '../guests/admission.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { assertStorageSourceWriter } from '../storage-manifest/door.ts';
import { OWNED_FOLDER_KINDS } from '../owned-folder/paths.ts';
import { assertPolicySlugWrite } from '../policy/admission.ts';
import { assertRuleSlugWrite } from '../rules/admission.ts';
import { assertActionSlugWrite } from '../ledger/admission.ts';
import { extractIncrementalF6ForMutation } from '../facts/f6-incremental.ts';
import { assertPageRevision, REVISION_BACKFILL_PENDING, type PageSnapshot } from '../page-state/types.ts';
import type { WorktreeBinding } from './ownership.ts';
import { precheckUncommittedLocalEdit } from './uncommitted-precheck.ts';

export async function requestPrincipalForContext(ctx: OperationContext): Promise<Principal> {
  // #5994: a failed-writes replay is admitted under the original writer.
  if (ctx.replayAuthority) return { ...ctx.replayAuthority.principal };
  if (ctx.auth?.principal) return { ...ctx.auth.principal };
  const verified = currentVerifiedLocalWriter();
  if (verified) return verified.principal;
  const lane = ctx.remote === false ? 'cli' : 'stdio';
  const local = await readLocalWriter(ctx.engine, lane);
  return { kind: lane === 'cli' ? 'local_cli' : 'local_stdio', id: local.id };
}
/** A local installation registers once; revoked records are never silently replaced. */
export async function initializeLocalPersistence(ctx: OperationContext): Promise<void> {
  if (!ctx.auth && !currentVerifiedLocalWriter()) await registerLocalWriter(ctx.engine, ctx.remote === false ? 'cli' : 'stdio');
}
const flatSql = (sql: string) => sql.replace(/\s+/g, ' ').trim();
/**
 * Pre-admission reads every page of one batch makes with the same arguments:
 * the source row, the worktree binding, the writer registration, the shared
 * skillpack roots, the persistence identity and config values, and a managed
 * import's source-root and company-profile checks. All of them are rechecked
 * under lock by the admission transaction or by publication.
 */
type AdmissionSource = { incarnation: string; archived: boolean; local_path: string | null; kind: string | null; role: string | null; guest_writers: string[] | null; guest_trust_ceiling: string | null; guest_sources_hidden: boolean };
const BATCH_SHARED_READS = new Set([
  ADMISSION_SOURCE_SQL,
  'SELECT s.source_id,s.source_incarnation,s.worktree_id,s.relative_path, s.topology_generation::text AS topology_generation,w.owner_host_id,w.owner_epoch::text AS owner_epoch,w.state, h.local_path,h.coordination_path FROM persistence_source_bindings s JOIN persistence_worktrees w ON w.id=s.worktree_id LEFT JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=$2::uuid WHERE s.source_id=$1',
  'SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid',
  'SELECT local_path FROM sources WHERE id=$1 AND incarnation=$2::uuid',
  'SELECT brain_id FROM persistence_brain WHERE singleton=1',
  'SELECT value FROM config WHERE key=$1',
  "SELECT config,incarnation FROM sources WHERE id=$1",
  "SELECT r.id FROM source_ingestion_receipts r JOIN sources s ON s.id=r.source_id AND s.incarnation=r.source_incarnation WHERE r.source_id=$1 AND r.profile='company-brain' LIMIT 1",
  'SELECT s.id,s.local_path,h.local_path AS worktree_path,b.relative_path FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid WHERE NOT s.archived',
]);
/**
 * A managed import's no-op screen (import-mutations.ts) only decides that a
 * file is skipped; a file it does not skip is admitted and rechecked under
 * lock. It also answers the local writer's credential check and the shared
 * skill pack roots once per batch. The credential check reads the writer row
 * through the typed `readLocalWriterRow`; `WRITER_ROW_SQL` names it here.
 */
const WRITER_ROW_SQL = 'SELECT lane,credential_hash,grant_ceiling,revoked_at FROM persistence_local_writers WHERE id=$1::uuid';
export const SCREENING_SHARED_READS: ReadonlySet<string> = new Set([
  WRITER_ROW_SQL,
  'SELECT p.source_id,p.source_incarnation,s.local_path AS source_root, h.local_path AS worktree_root,b.relative_path FROM shared_skill_packs p JOIN sources s ON s.id=p.source_id AND s.incarnation=p.source_incarnation LEFT JOIN persistence_source_bindings b ON b.source_id=p.source_id AND b.source_incarnation=p.source_incarnation LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid',
]);
/** The shared reads above, plus their typed twins: the brain identity and the unlocked writer row. */
export function batchSharedReads(engine: BrainEngine, extra?: ReadonlySet<string>): BrainEngine {
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(id: string, read: () => Promise<T>): Promise<T> => {
    let value = reads.get(id) as Promise<T> | undefined;
    if (!value) { value = read(); reads.set(id, value); value.catch(() => reads.delete(id)); }
    return value;
  };
  return new Proxy(engine, { get(target, key) {
    if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal }) =>
      BATCH_SHARED_READS.has(flatSql(sql)) || extra?.has(flatSql(sql)) ? once(JSON.stringify([flatSql(sql), params ?? null]), () => target.executeRaw(sql, params, opts)) : target.executeRaw(sql, params, opts);
    if (key === 'readPersistenceBrainId') return () => once('typed:brain', () => target.readPersistenceBrainId());
    // The managed import's company-profile check reads the source's incarnation and receipt once per batch, as its two statements did.
    if (key === 'readSourceIncarnation') return (id: string) => once(JSON.stringify(['typed:incarnation', id]), () => target.readSourceIncarnation(id)).then(row => row && { ...row });
    if (key === 'hasCompanyBrainReceipt') return (id: string) => once(JSON.stringify(['typed:receipt', id]), () => target.hasCompanyBrainReceipt(id));
    // The authorization's plain writer read (once the shared LOCAL_WRITER_SQL statement above, now the typed member) and
    // the screen's credential check, once per batch.
    if (key === 'readLocalWriterRow') return sharedWriterRow(target, reads, once);
    if (key === 'getConfig') return (name: string) => once(`config:${name}`, () => target.getConfig(name));
    // The unsourced-put fork guard lists the sources once per batch, not once per page; a caller gets its own copy of each row.
    if (key === 'listAllSources') return (opts?: { includeArchived?: boolean; localPathOnly?: boolean }) =>
      once(JSON.stringify(['sources', opts ?? null]), () => target.listAllSources(opts)).then(rows => rows.map(row => ({ ...row })));
    if (key === 'getAllConfig' && extra) return () => once('config:*', () => target.getAllConfig()).then(all => ({ ...all }));
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}
/**
 * #6007: prepares one batch's page admissions under one writer verification
 * and one read snapshot. `run` gets the caller's context (for a page that may
 * claim the source's worktree) and a context whose engine answers the batch's
 * shared pre-admission reads once; the local writer is verified once for the
 * whole call instead of once per page.
 */
export async function withBatchAdmission<T>(ctx: OperationContext, run: (own: OperationContext, shared: OperationContext) => Promise<T>): Promise<T> {
  const shared: OperationContext = { ...ctx, engine: batchSharedReads(ctx.engine) };
  if (ctx.auth || currentVerifiedLocalWriter()) return run(ctx, shared);
  await initializeLocalPersistence(ctx);
  const registration = await readLocalWriter(ctx.engine, ctx.remote === false ? 'cli' : 'stdio');
  return withVerifiedLocalRegistration(ctx.engine, registration, () => run(ctx, shared));
}
/** Validate explicit routing before any admission, including dry-run adapters. */
/**
 * validatePageSlug, except that delete and restore may name a slug an older
 * gbrain stored and today's grammar refuses, when an existing row in
 * `sourceId` holds exactly that slug (#6212). Such a row publishes
 * database-only (page-prepare.ts prepareFileTarget).
 */
export async function validateMutationSlug(ctx: OperationContext, operation: string, slug: string, sourceId: string): Promise<void> {
  if ((operation === 'delete_page' || operation === 'restore_page') && isLegacyStoredPageSlug(slug)
    && await ctx.engine.readPageSnapshot(slug, { sourceId, includeDeleted: true })) return;
  validatePageSlug(slug);
}

export function pageMutationSource(
  ctx: OperationContext,
  params: Record<string, unknown>,
  operation: string,
  opts?: { rejectNull?: boolean },
): string {
  const sourceId = parseSourceIdParam(params.source_id, operation, opts?.rejectNull ? { rejectNull: true } : undefined) ?? ctx.sourceId ?? 'default';
  if (sourceId === '__all__') {
    throw new OperationError('invalid_params', 'A mutation must target exactly one source.',
      `Pass source_id as one source (for example ${ctx.sourceId && ctx.sourceId !== '__all__' ? ctx.sourceId : 'default'}); writes never fan out across sources.`);
  }
  const granted = grantedWriteSource(ctx);
  if (ctx.remote !== false && sourceId !== granted && !perCallWriteSource(ctx, sourceId)) {
    throw writeGrantRefusal(ctx,
      `${readsButWritesOnly(ctx, sourceId, granted)}This connection writes only to source ${granted}. Pass source_id ${granted} (or omit it), or ask the brain host's operator to grant write access to ${sourceId}.`);
  }
  return sourceId;
}
/**
 * #5622: a trusted `capture --file` path becomes a source-relative physical path
 * or 'cli-file'; the host path is never stored. Returns the slug sync would give
 * that file, so only a capture under that slug binds the file as its origin.
 */
async function resolveCaptureFile(ctx: OperationContext, sourceId: string, p: Record<string, unknown>): Promise<string | null> {
  if (Object.hasOwn(p, 'capture_path')) {
    throw new OperationError('invalid_params', 'capture_path is reserved for the capture owner.', 'Drop capture_path and pass the text as content; gbrain sets the capture path itself.');
  }
  if (p.local_file === undefined) return null;
  if (ctx.remote !== false || typeof p.local_file !== 'string' || !isAbsolute(p.local_file)) {
    throw new OperationError('invalid_params', 'Capture file paths are accepted only from the trusted local CLI.',
      'Read the file yourself and pass its content; file capture runs through the gbrain capture command on the brain host.');
  }
  const file = p.local_file;
  delete p.local_file;
  const sourceLocalPath = await ctx.engine.readSourceLocalPath(sourceId);
  const binding = await getWorktreeBinding(ctx.engine, sourceId);
  let root = binding ? binding.owner_host_id === hostIdFor(ctx.engine) && binding.local_path ? join(binding.local_path, binding.relative_path) : null
    : sourceLocalPath || (sourceId === 'default' ? await ctx.engine.getConfig('sync.repo_path') : null);
  if (root && !isHostAbsolutePath(root)) root = null;
  let origin: string | null = null;
  try { if (root) origin = relative(realpathSync(root), realpathSync(file)); } catch { /* unreadable or absent root */ }
  if (!root || !origin || isAbsolute(origin) || origin === '..' || origin.startsWith(`..${sep}`) || !/\.mdx?$/i.test(origin)) {
    p.source_uri = 'cli-file';
    return null;
  }
  const capturePath = origin.split(sep).join('/');
  p.capture_path = capturePath;
  const canonicalRoot = realpathSync(root);
  return resolveSlugForPath(scannerSourcePath(canonicalRoot, join(canonicalRoot, capturePath), await scannerSlugRootMode(ctx.engine, sourceId, canonicalRoot)));
}

export function pendingAwareResponse(ctx: OperationContext, row: WriteRequest): Record<string, unknown> {
  try { return writeResponse(row, { retryAfterMs: estimatedRetryAfterMs(ctx.engine, 1), waiterOnlyOwner: waiterOnlyOwner(ctx.engine) }); } catch (error) {
    // #5929: a trusted local caller is told when an owner on another build ran the failed attempt.
    const mismatch = ctx.remote === false ? ownerBuildMismatch(row.error_detail, VERSION) : null;
    if (mismatch && error instanceof OperationError) { error.why = mismatch.why; error.fix = mismatch.fix; }
    throw error;
  }
}

/**
 * A committed reply whose outcome left the projection pending says whether search sees the page now (searchable.ts), in
 * the reply and its `write_request`; `projection: 'pending'` stays only while it still is.
 */
export async function withLiveSearchable(ctx: OperationContext, response: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (response.searchable !== 'pending') return response;
  const live = await liveSearchable(ctx, response as Parameters<typeof liveSearchable>[1]);
  const settle = (fields: Record<string, unknown>) => {
    const { projection, ...rest } = fields;
    return { ...(live.searchable === 'pending' ? { projection } : {}), ...rest, ...live };
  };
  const receipt = response.write_request as Record<string, unknown> | undefined;
  return { ...settle(response), ...(receipt ? { write_request: settle(receipt) } : {}) };
}

/** #6188 (D21): a write whose fence Tier 1 rewrote carries one `fence_normalized` coaching notice; a strict write whose door restored a stale index entry carries `git_index_restored`. */
export function emitFenceNotice(ctx: Pick<OperationContext, 'emitNotice'>, response: Record<string, unknown>, slug?: string): void {
  const report = response.fences_normalized as FencesNormalized | undefined;
  if (report) ctx.emitNotice?.(fenceNormalizedNotice(report, slug));
  // #6259: a write the content-quality gate quarantined says so (`quarantined` plus one safety notice).
  const quarantined = response.quarantined as { reason: string; detail: string } | undefined;
  if (quarantined && slug) ctx.emitNotice?.(pageQuarantinedNotice(slug, quarantined, 'write'));
  const restored = (response.persistence as { git_index_restored?: string[] } | undefined)?.git_index_restored;
  if (restored?.length) ctx.emitNotice?.(indexRestoredNotice(restored));
}

/** Owner-internal `put_page` kinds the trusted local file writers (import, frontmatter repair, quarantine clear) submit; every other caller is refused them. */
const OWNER_FILE_INTENTS: ReadonlySet<string> = new Set(['managed_file_import', 'managed_file_repair', 'managed_quarantine_clear']);

/** #6007: a `put_pages` child: its batch, its position and the batch size are part of its identity. */
export interface PageBatchMember { id: string; index: number; size: number; requestId: string; repeats?: number[] }

export type PageMutationInput = {
  operation: string;
  params: Record<string, unknown>;
  waitMs?: number;
  managedFileImport?: true;
  timelineSection?: TimelineSection;
  /** The caller named no revision of its own: one in `params` was filled in for it (a repeat, a background save), so it speaks for no Timeline the caller read. */
  unpinned?: true;
  databaseOnly?: 'overwrite_restore' | 'detached' | 'private_derived' | 'no_repo_configured' | 'disabled_by_config';
  /** commit_page_upload: `params.body_ref` names the caller's sealed upload session (persistence/page-upload.ts). */
  stagedBody?: true;
  unsourcedForkGuard?: true;
  serverComposed?: true;
  /** #13341: set by document import only; any other write that names the importer as its author loses that name. */
  documentImport?: true;
  /** Set by the handlers whose page text an agent or a person sent (secret-placeholders.ts). */
  sentText?: SentText;
  includeDanglingLinks?: true;
};

export interface AdmittedPageMutation {
  row: WriteRequest;
  prior: boolean;
  replayedAtAdmit: boolean;
  isInternalPut: boolean;
  arrived: number;
  arrivedEpochMs: number;
  wireWaitMs: number | undefined;
  typeWarning?: PageTypeWarning | null;
  slugAdvisory?: string | null;
  secretsRedacted?: SecretsRedacted | null;
}

/**
 * Admit a page mutation into `persistence_requests` (`state='queued'`) without starting or blocking on the consumer wait.
 * Used by `submitPageMutation` and by batched coordinators (`purgeDeletedPagesCoordinated`, #12835) that pre-enqueue a
 * bounded wave so `sweepForPurge` (#6884) sees all wave members queued together.
 */
export async function admitPageMutation(ctx: OperationContext, input: PageMutationInput): Promise<AdmittedPageMutation> {
  assertPersistenceAccepting(ctx.engine);
  // #6007: wait_ms is a reply deadline from arrival, never part of the write's identity.
  const arrived = performance.now();
  const arrivedEpochMs = Date.now();
  const { wait_ms: wireWait, ...params } = input.params;
  const wireWaitMs = parseWireWriteWaitMs(wireWait);
  const waitMs = () => wireWaitMs !== undefined ? Math.max(0, wireWaitMs - (performance.now() - arrived)) : input.waitMs ?? ctx.writeWaitMs;
  // Phase 4.2: pre-admission reads that admission rechecks come from this process's cache; a refusal the
  // cache could explain drops it and prepares the write once more, uncached, so it ends as it would without it.
  const cached = await preadmitReads(ctx.engine);
  let prepared = await preparePageAdmission(cached ? { ...ctx, engine: cached } : ctx, { ...input, params }).catch(error => {
    // A source let go of a lost computer has no folder any more, and the cached row may still name it.
    if (!cached || (error as OperationError).detail !== 'unbound_source') throw error;
    dropPreadmitCache(ctx.engine);
    return preparePageAdmission(ctx, { ...input, params });
  });
  // A replay returns its stored receipt without the locked admission recheck, so it is authorized again uncached:
  // a writer revoked since the cache was filled is refused, as without the cache.
  const isInternalPut = input.operation === 'put_page'
    && (input.managedFileImport === true || Object.hasOwn(params, 'fence_repair') || typeof params.kind === 'string');
  if (prepared.prior && cached) prepared = await preparePageAdmission(ctx, { ...input, params });
  if (prepared.prior) {
    return { row: prepared.prior, prior: true, replayedAtAdmit: true, isInternalPut, arrived, arrivedEpochMs, wireWaitMs };
  }
  const brainId = cached ? cachedPreadmitBrain(ctx.engine) : undefined;
  // Phase 4.4: the admission transaction runs on the warm single-write lane when it is free.
  // GST-1387: an explicit wait_ms also bounds the refresh-fence wait, so wait_ms 0 is refused at once, never held.
  let replayedAtAdmit = false;
  const admitHooks = { onReplay: () => { replayedAtAdmit = true; } };
  const admit = (admission: WriteAdmission) => {
    replayedAtAdmit = false;
    return withRefreshFenceBudget(() => onPersistenceLane(ctx.engine, transaction => admitWrite(ctx.engine, admission, undefined, transaction, admitHooks),
      () => admitWrite(ctx.engine, admission, undefined, undefined, admitHooks)), wireWaitMs !== undefined ? waitMs() : undefined);
  };
  if (!input.managedFileImport && prepared.precheck && prepared.admission.slug && prepared.admission.requestId) {
    await precheckUncommittedLocalEdit(ctx.engine, {
      operation: prepared.admission.operation,
      sourceId: prepared.admission.sourceId,
      sourceIncarnation: prepared.admission.sourceIncarnation,
      slug: prepared.admission.slug,
      principal: prepared.admission.principal,
      requestId: prepared.admission.requestId,
      snapshot: prepared.precheck.snapshot,
      binding: prepared.precheck.binding,
      remote: ctx.remote !== false,
      expectedRevisionSet: typeof params.expected_revision === 'string',
      remainingWaitMs: waitMs(),
    });
  }
  let row: WriteRequest;
  try { row = await admit(brainId ? { ...prepared.admission, brainId } : prepared.admission); }
  catch (error) {
    if (!cached || !preadmitRecheckFailed(error)) throw error;
    dropPreadmitCache(ctx.engine);
    prepared = await preparePageAdmission(ctx, { ...input, params: { ...params, request_id: prepared.admission.requestId } });
    if (prepared.prior) {
      return { row: prepared.prior, prior: true, replayedAtAdmit: true, isInternalPut, arrived, arrivedEpochMs, wireWaitMs };
    }
    row = await admit(prepared.admission);
  }
  return {
    row, prior: false, replayedAtAdmit, isInternalPut, arrived, arrivedEpochMs, wireWaitMs,
    typeWarning: prepared.typeWarning, slugAdvisory: prepared.slugAdvisory, secretsRedacted: prepared.secretsRedacted,
  };
}

/** Wait for an already-admitted page mutation to settle and return its response. */
export async function awaitPageMutation(
  ctx: OperationContext,
  input: PageMutationInput,
  admitted: AdmittedPageMutation,
  waitMsOverride?: number,
): Promise<Record<string, unknown>> {
  const waitMs = waitMsOverride ?? (admitted.wireWaitMs !== undefined
    ? Math.max(0, admitted.wireWaitMs - (performance.now() - admitted.arrived))
    : input.waitMs ?? ctx.writeWaitMs);
  const finishSettled = async (settledRow: WriteRequest, replayed = false): Promise<Record<string, unknown>> => {
    const searchable = await withKeptFacts(ctx, settledRow, await withLiveSearchable(ctx, throwIfHeld(pendingAwareResponse(ctx, settledRow), false)));
    if (!input.includeDanglingLinks) return searchable;
    return withLiveDanglingLinks(ctx, settledRow, searchable, { internal: admitted.isInternalPut, replayed });
  };
  const settled = await waitForWrite(ctx.engine, admitted.row, ctx.config, waitMs);
  if (admitted.prior) return finishSettled(settled, true);
  const response = await finishSettled(settled, admitted.replayedAtAdmit);
  emitFenceNotice(ctx, response, admitted.row.slug);
  if (!admitted.isInternalPut) { await emitReplacedNotice(ctx, admitted.row.source_id); await emitKeptFilesNotice(ctx, admitted.row.source_id); }
  if (!admitted.isInternalPut) {
    await extractIncrementalF6ForMutation(ctx, settled, {
      wireWaitMs: admitted.wireWaitMs,
      deadlineAtMs: admitted.wireWaitMs !== undefined ? admitted.arrivedEpochMs + admitted.wireWaitMs : undefined,
    });
  }
  const merged = { ...response, ...(admitted.typeWarning ? { type_warning: admitted.typeWarning } : {}), ...(admitted.slugAdvisory ? { slug_advisory: admitted.slugAdvisory } : {}),
    ...(admitted.secretsRedacted ? { secrets_redacted: admitted.secretsRedacted } : {}) };
  return input.includeDanglingLinks ? copyWriteAdvisoryMarkers(ctx, response, merged) : merged;
}

export async function submitPageMutation(ctx: OperationContext, input: PageMutationInput): Promise<Record<string, unknown>> {
  const admitted = await admitPageMutation(ctx, input);
  return awaitPageMutation(ctx, input, admitted);
}

/**
 * #8042: a remote put_page (put_pages too) of a quoted page's get_page content writes the page body, not the fences
 * get_page added (search/transcript-quote.ts). A fence naming the page is removed when its stored type or the type the
 * new content declares is one get_page quotes (either, so a retype keeps the body), or (GST-687) when the stored page is
 * below the owner's tier, which get_page quotes too; an owner-tier note keeps a fence naming it only when its stored body
 * already holds one, so a fence read before a claim raised the page's tier is never stored.
 * GST-687: content carrying a tool-call summary that only the neutralized read of the stored chat page holds (get_page's
 * reading shape, fetch) is refused, so a read-then-write never replaces a stored tool call with its summary.
 */
/** Every string in `value` with the fences naming `slug` removed (get_page's quotedPageMeta, reversed). */
function unquotedStrings(value: unknown, slug: string): unknown {
  return typeof value === 'string' ? unquoteTranscriptText(value, slug)
    : Array.isArray(value) ? value.map(v => unquotedStrings(v, slug))
    : value && typeof value === 'object' && !(value instanceof Date) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unquotedStrings(v, slug)])) : value;
}

/**
 * #8377: a quoted read's reading shape fences the title and each frontmatter string as `slug`'s (a whole-markdown read is
 * fenced once instead, and its metadata is the page's own). YAML indents those fences, so the body's unquote misses them.
 * #8384: only the top-level keys that held a fence are rewritten; every other line keeps the bytes the caller sent, so a
 * naive datetime keeps its brain-timezone reading. A fenced key not found on its own line, or a line rewrite that does not
 * parse back to the unquoted values (a flow mapping continued on an unindented line, an anchor another key aliases),
 * rewrites the whole block.
 */
function unquotedFrontmatter(sent: string, content: string, slug: string): string {
  const offset = frontmatterBodyOffset(content);
  if (!offset || !frontmatterBodyOffset(sent) || !/```text|\\[xuU]/.test(content.slice(0, offset))) return content;
  let frontmatter: Record<string, unknown>;
  try {
    ({ frontmatter } = parseMarkdownHead(content));
  } catch {
    return content; // silent-read-ok: the write's own parse refuses frontmatter it cannot read
  }
  const data = unquotedStrings(frontmatter, slug) as Record<string, unknown>;
  const fenced = new Set(Object.keys(data).filter(k => JSON.stringify(data[k]) !== JSON.stringify(frontmatter[k])));
  if (!fenced.size) return content;
  const lines = content.slice(0, offset).split('\n');
  const open = lines.findIndex(l => l.trim().length > 0);
  const close = lines.length - (lines[lines.length - 1] === '' ? 2 : 1);
  const out = lines.slice(0, open + 1);
  for (let i = open + 1; i < close;) {
    let end = i + 1;
    while (end < close && /^(?:[ \t]|-(?:[ \t]|\r?$)|\r?$)/.test(lines[end]!)) end++;
    const m = /^(?:"([^"]*)"|'([^']*)'|([^\s#'"-][^:]*?))[ \t]*:(?:[ \t]|\r?$)/.exec(lines[i]!);
    const key = m?.[1] ?? m?.[2] ?? m?.[3];
    if (key !== undefined && fenced.delete(key)) {
      const eol = lines[i]!.endsWith('\r') ? '\r' : '';
      out.push(...dumpFrontmatterYaml({ [key]: data[key] }).trimEnd().split('\n').map(l => l + eol));
    } else out.push(...lines.slice(i, end));
    i = end;
  }
  const whole = dataFrontmatter.stringify('', data) + content.slice(offset);
  if (fenced.size) return whole;
  const partial = [...out, ...lines.slice(close)].join('\n') + content.slice(offset);
  try {
    return JSON.stringify(parseMarkdownHead(partial).frontmatter) === JSON.stringify(data) ? partial : whole;
  } catch {
    return whole;
  }
}

/** `content` without any quote fence naming `slug`; a `fragment` (edit_page and append_page text) has no frontmatter of its own. */
export function withoutReadQuotes(slug: string, content: string, fragment = false): string {
  const lead = fragment ? content.length - content.trimStart().length : 0;
  const body = content.slice(0, lead) + unquoteTranscriptText(content.slice(lead), slug, true);
  return fragment ? body : unquotedFrontmatter(content, body, slug);
}

export async function unquotedPutContent(engine: BrainEngine, sourceId: string, slug: string, content: string, operation = 'put_page', fragment = false): Promise<string> {
  const unquoted = withoutReadQuotes(slug, content, fragment);
  // commit_page_upload and edit_page compare calls at preparation (read-quote-guard.ts); append_page replaces none.
  const summarized = (operation === 'put_page' || operation === 'capture') && /, arguments omitted\]/.test(unquoted);
  if (!summarized && unquoted === content) return unquoted;
  const stored = await engine.readStoredPageHead(sourceId, slug);
  let cachedBody: Awaited<ReturnType<typeof readStoredBody>> | undefined;
  const loadBody = async () => (cachedBody === undefined ? (cachedBody = await readStoredBody(engine, sourceId, slug)) : cachedBody);
  // Compared with the stored body's tool calls; a segmented page reads NULL inline columns, so its summarized round trip is refused.
  const losesCalls = async () => {
    const body = await loadBody();
    return body?.compiled_truth == null || holdsSummarizedToolCalls(`${body.compiled_truth}\n${body.timeline ?? ''}`, unquoted);
  };
  if (summarized && stored && isQuotedPageType(stored.type) && await losesCalls()) {
    throw new OperationError('invalid_params', `${operation}: this content has tool calls that a read of ${slug} summarized; writing it would replace the stored calls with their summaries.`,
      'Nothing was written. Change the page with edit_page, or read it with get_page include_content: true (its content keeps the stored text) and write that back.');
  }
  if (unquoted === content) return unquoted;
  if (!stored) {
    if (fragment) return content;
    const incomingType = String(parseMarkdownHead(unquoted).frontmatter.type ?? '');
    return isQuotedPageType(incomingType) ? unquoted : content;
  }
  const body = await loadBody();
  const storedMeetingOwn = stored.type === 'meeting' && !quotesTier(stored.trust_tier)
    && await isOperatorAuthoredMeetingEdition(engine, { sourceId, slug },
      { type: stored.type, frontmatter: stored.frontmatter, compiled_truth: body?.compiled_truth, timeline: body?.timeline, body_storage: stored.body_storage }, stored.trust_tier);
  if ((isQuotedPageType(stored.type) && !storedMeetingOwn) || quotesTier(stored.trust_tier)) return unquoted;
  // An owner-tier page (or verified operator-authored meeting note) keeps a fence naming it only when its stored body already holds one:
  // a fence read while the page sat below the owner's tier (or from a pre-upgrade quoted read) is a read's, not the page's.
  // Its title and frontmatter are judged the same way, by the stored title and frontmatter.
  // A segmented body reads NULL inline columns, so its segments are read for one.
  const storedText = `${body?.compiled_truth ?? ''}\n${body?.timeline ?? ''}`;
  const quotesItself = body?.compiled_truth != null ? unquoteTranscriptText(storedText, slug) !== storedText
    : stored.body_storage !== 'segmented' || await pageQuotesItself(engine, sourceId, slug);
  const kept = quotesItself ? content : fragment ? unquoted : unquoteTranscriptText(content, slug, true);
  if (fragment) return kept;
  const storedMeta = [stored.title, typeof stored.frontmatter === 'string' ? JSON.parse(stored.frontmatter) : stored.frontmatter];
  return JSON.stringify(unquotedStrings(storedMeta, slug)) === JSON.stringify(storedMeta) ? unquotedFrontmatter(content, kept, slug) : kept;
}

/** Whether the stored page's body, of any size, holds a quote of the page itself (true too when there is no page to read). */
async function pageQuotesItself(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const { storedBodyChunks } = await import('./read-quote-guard.ts');
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  return !snapshot || holdsReadQuote(slug, storedBodyChunks(engine, snapshot.page));
}

/**
 * #13054: the page text of a remote write without the fences a read added, screened for secrets again as it will be
 * stored. Returns only the parameters that hold page text; edit_page and append_page text is checked by its own
 * validators after this, so nothing a fence hid reaches a page unchecked.
 */
async function unquotedPageText(ctx: OperationContext, operation: string, sourceId: string, slug: string, p: Record<string, unknown>, serverComposed?: true):
  Promise<{ params: Record<string, unknown>; redacted: SecretsRedacted | null }> {
  const fragment = operation === 'edit_page' || operation === 'append_page';
  let changed = false;
  // On a page that quotes itself an edit's own quote can name either copy of the text, so such an edit is refused, never guessed. One read answers for every field.
  let ownQuote: Promise<boolean> | undefined;
  const pageHoldsQuote = async () => {
    const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId });
    return !!snapshot && holdsQuoteHeader(slug, (await import('./read-quote-guard.ts')).storedBodyChunks(ctx.engine, snapshot.page));
  };
  const editText = async (value: string) => {
    const text = withoutReadQuotes(slug, value, true);
    if (text !== value && await (ownQuote ??= pageHoldsQuote())) {
      throw (await import('./page-edit.ts')).editError('edit_invalid', `edit_page: this edit has a quote of ${slug}, and the page already holds a quote of itself, so the edit could change the wrong copy. Nothing was written.`,
        'Save the whole page instead: read it with get_page include_content: true, change the text, and write it back with put_page or an upload.');
    }
    return text;
  };
  const unquote = async (value: unknown) => {
    if (typeof value !== 'string') return value;
    const text = operation === 'edit_page' ? await editText(value) : await unquotedPutContent(ctx.engine, sourceId, slug, value, operation, fragment);
    changed ||= text !== value;
    return text;
  };
  const each = async (value: unknown, keys: readonly string[]) => !value || typeof value !== 'object' || Array.isArray(value) ? value
    : { ...value, ...Object.fromEntries(await Promise.all(keys.filter(key => Object.hasOwn(value, key)).map(async key => [key, await unquote((value as Record<string, unknown>)[key])] as const))) };
  const params = operation === 'edit_page'
    ? { ...(p.section !== undefined ? { section: await each(p.section, ['content']) } : {}),
      ...(p.edits !== undefined ? { edits: Array.isArray(p.edits) ? await Promise.all(p.edits.map(edit => each(edit, ['old_text', 'new_text']))) : p.edits } : {}) }
    : operation === 'append_page' ? { ...(p.text !== undefined ? { text: await unquote(p.text) } : {}) } : { content: await unquote(p.content) };
  return changed && !serverComposed ? screenWriteSecrets(ctx, operation, params) : { params, redacted: null };
}

/** Validate capture body text (nonempty, no binary NUL, declared schema-pack type) and return its effective type. */
async function validateCaptureContent(ctx: OperationContext, content: unknown, explicitParamType: unknown): Promise<string> {
  if (typeof content !== 'string' || !normalizeForHash(content) || detectBinaryNullByte(Buffer.from(content)) !== -1) {
    throw new OperationError('invalid_params', 'Capture requires nonempty text without binary NUL bytes.',
      'Pass content as non-empty text; binary files are not captured (store them with file_upload instead).');
  }
  const explicitType = explicitCaptureType(content, typeof explicitParamType === 'string' ? explicitParamType : undefined);
  if (explicitType) {
    const { loadActivePackForWriteVocabulary, packDeclaresPageType, undeclaredPageTypeMessage, undeclaredPageTypeSuggestion } = await import('../schema-pack/write-vocabulary.ts');
    const pack = await loadActivePackForWriteVocabulary(ctx);
    if (pack && !packDeclaresPageType(pack, explicitType)) throw new OperationError('invalid_params', undeclaredPageTypeMessage(explicitType, pack, 'capture'), undeclaredPageTypeSuggestion(pack));
  }
  return explicitType ?? 'note';
}

/** The digest a repeated request_id must have. delete_page leaves `force` out of a purge; an earlier version's request has it. */
function repeatedDigest(prior: WriteRequest, sourceId: string, operation: string, callerIntent: Record<string, unknown>, purging: boolean): string {
  const digest = (intent: Record<string, unknown>) => intentDigest({ operation, sourceId, slug: prior.slug, callerIntent: intent });
  return purging && prior.digest === digest({ ...callerIntent, force: true }) ? prior.digest : digest(callerIntent);
}
/** A local job that resends exactly its own write gets the receipt although the page is private by now (a dream child saves such pages itself): it holds only what the job sent. */
const resendsOwnWrite = (ctx: OperationContext, prior: WriteRequest, digest: string): boolean =>
  ctx.viaSubagent === true && !ctx.auth && prior.authority.restrictedNamespace === true && !prior.authority.delegated && prior.digest === digest;

/**
 * Every check a page mutation passes before it is journaled, without admitting
 * it: either the authorized prior request with this request_id (a replay), or
 * the admission to submit. `put_pages` admits several of these together.
 */
export async function preparePageAdmission(ctx: OperationContext,
  input: { operation: string; params: Record<string, unknown>; managedFileImport?: true; batch?: PageBatchMember; timelineSection?: TimelineSection; unpinned?: true;
    /** #6712 `repair overwritten-edits` and database-store dedupe collapses: publish to the database only, never rewriting files on disk. */
    databaseOnly?: 'overwrite_restore' | 'detached' | 'private_derived' | 'no_repo_configured' | 'disabled_by_config'; stagedBody?: true;
    /** pages-02: put_page's handler (and put_pages, and commit_page_upload for a new page, when the caller named no source) asks for the unsourced-put fork refusal, applied to a fresh request after the write authority. */
    unsourcedForkGuard?: true;
    /** GST-4024: the page text is rebuilt by the server from the stored page; the operation screened the caller's own text (secrets.on_write). */
    serverComposed?: true; documentImport?: true;
    /** A local handler's page text is an agent's or a person's own, so a read's placeholders in it keep the stored secrets, as every remote write's do. */
    sentText?: SentText }
): Promise<{ prior: WriteRequest; admission?: undefined; typeWarning?: undefined; slugAdvisory?: undefined; secretsRedacted?: undefined; precheck?: undefined }
  | { prior?: undefined; admission: WriteAdmission; typeWarning: PageTypeWarning | null; slugAdvisory: string | null; secretsRedacted: SecretsRedacted | null; precheck?: { snapshot: PageSnapshot | null; binding: WorktreeBinding | null } }> {
  // Refuse bodies over the page ceiling before the journal reserves intent bytes so they never read as retryable queue_capacity.
  const body = input.params.content;
  const bodyBytes = (input.operation === 'put_page' || input.operation === 'capture') && typeof body === 'string' && body.length > PAGE_MAX_BYTES / 3
    ? Buffer.byteLength(body, 'utf-8') : 0;
  if (bodyBytes > PAGE_MAX_BYTES) {
    throw new OperationError('request_too_large', contentSizeHold(bodyBytes, PAGE_MAX_BYTES)!.message,
      `Nothing was admitted or written, and the same content is refused on every retry. Pages up to ${PAGE_MAX_BYTES} bytes are stored and searchable; send a smaller page.`);
  }
  // secrets.on_write: a remote write's text is screened before anything reads it, so a refused or redacted value is never
  // journaled and every guard below checks the parameters that are. A server-composed resubmit carries stored text the
  // caller never sent, so only what its operation screened is screened.
  const screened = input.serverComposed ? { params: input.params, redacted: null } : screenWriteSecrets(ctx, input.operation, input.params);
  const sentParams = input.params;
  input = { ...input, params: screened.params };
  let secretsRedacted = screened.redacted;
  const unquotePageText = async (slug: string) => {
    const { params, redacted } = await unquotedPageText(ctx, input.operation, sourceId, slug, p, input.serverComposed);
    if (redacted) secretsRedacted = { count: (secretsRedacted?.count ?? 0) + redacted.count, patterns: [...new Set([...secretsRedacted?.patterns ?? [], ...redacted.patterns])].sort() };
    return params;
  };
  if (input.operation === 'fast_import_head') {
    throw new OperationError('invalid_params', 'fast_import_head is reserved for the trusted canonical owner.',
      'Submit a normal page write; inline fast-import is admitted internally by the canonical owner.');
  }
  if (input.operation === 'put_page' && ['kind', 'preview', 'backup_reference'].some(key => Object.hasOwn(input.params, key))) {
    if (ctx.remote !== false || input.managedFileImport !== true || !OWNER_FILE_INTENTS.has(String(input.params.kind)) ||
      ['preview', 'backup_reference'].some(key => Object.hasOwn(input.params, key))) {
      throw new OperationError('invalid_params', 'Reserved persistence fields cannot be submitted through put_page. Use trusted local reconciliation administration.',
        'Drop kind, preview and backup_reference from put_page; reconciling a canonical file runs through gbrain sources reconcile on the brain host.');
    }
  }
  // #8765 review: a managed_sync_ kind marks managed sync's own rows, so no page write may carry one (a capture's event kind).
  if (typeof input.params.kind === 'string' && input.params.kind.startsWith('managed_sync_')) {
    throw new OperationError('invalid_params', `kind ${input.params.kind} is reserved for managed sync, so nothing was written.`,
      'Use another kind, or drop kind.');
  }
  const bodyRefKind = (input.params.body_ref as { kind?: unknown } | null | undefined)?.kind;
  const staged = input.stagedBody === true && ['put_page', 'append_page'].includes(input.operation) && bodyRefKind === 'staging';
  const imported = input.managedFileImport === true && input.operation === 'put_page' && bodyRefKind === 'input_file';
  if (Object.hasOwn(input.params, 'body_ref') && ((!staged && !imported) || Object.hasOwn(input.params, 'content') || Object.hasOwn(input.params, 'text'))) {
    throw new OperationError('invalid_params', 'body_ref is reserved for commit_page_upload.',
      'Drop body_ref and send the page as content; a page larger than one request goes through begin_page_upload, upload_page_part and commit_page_upload.');
  }
  // #6188: a fence repair's receipt is recorded only by the trusted local fence repair, never by a caller.
  if (Object.hasOwn(input.params, 'fence_repair') && (input.operation !== 'put_page' || ctx.remote !== false || !parseFenceRepairReceipt(input.params.fence_repair))) {
    throw new OperationError('invalid_params', 'fence_repair is reserved for the trusted fence repair.',
      'Drop fence_repair and submit the page without it; gbrain repair fences records its own receipt on the brain host. To fix a malformed facts or takes fence, correct it in content (or write facts with remember and takes with takes_add); a held file is repaired by the brain host operator with gbrain repair fences, so ask the user to run it.');
  }
  // G6: the hidden-row merge of an untrusted capture's body (page-prepare.ts) is opted into only by the trusted local ingest_capture
  // handler, whose caller never saw the page's non-world rows; a remote put_page has it already, through its authority.
  // GST-2891: and by an enforced member's put_page or edit_page (cli/enforced-member.ts), whose reads left out held rows.
  if (Object.hasOwn(input.params, 'keep_hidden_rows') && (!['put_page', 'edit_page'].includes(input.operation) || ctx.remote !== false || input.params.keep_hidden_rows !== true)) {
    throw new OperationError('invalid_params', 'keep_hidden_rows is reserved for trusted local ingestion.',
      'Drop keep_hidden_rows and submit the page without it; a remote put_page already keeps the rows its caller could not read.');
  }
  // The way back from the Rust engine (brain-copy/bring-back.ts) has every fact of the page from there, so its table alone says which are over. It names
  // the file it may write over by its hash, once it has kept a copy (page-prepare.ts, compareFileTarget). `in_git`: that engine has committed the file
  // already, in the source's own repository, so only the database gets the page.
  if (Object.hasOwn(input.params, 'brought_back') && (!['put_page', 'delete_page', 'restore_page'].includes(input.operation) || ctx.remote !== false || input.params.brought_back !== true && !/^(?:in_git|[0-9a-f]{64})$/.test(String(input.params.brought_back)))) {
    throw new OperationError('invalid_params', 'brought_back is reserved for the way back from the Rust engine.',
      'Drop brought_back and submit the page without it; to remove a fact, use forget.');
  }
  // How far that engine trusts the page. It lowered that with each save by an agent, so the way back is no write by one.
  if (Object.hasOwn(input.params, 'brought_trust') && (!Object.hasOwn(input.params, 'brought_back') || !isTrustTier(input.params.brought_trust))) {
    throw new OperationError('invalid_params', 'brought_trust is reserved for the way back from the Rust engine.', 'Drop brought_trust and submit the page without it.');
  }
  if (Object.hasOwn(input.params, 'defer_embedding') && (input.operation !== 'put_page' || ctx.remote !== false || typeof input.params.defer_embedding !== 'boolean')) {
    throw new OperationError('invalid_params', 'defer_embedding is reserved for trusted local imports.',
      'Drop defer_embedding and submit the page without it; deferred embedding is reserved for local CLI imports.');
  }
  const { page_batch: _forged, timeline_section: _section, unpinned_write: _unpinned, [GUEST_NOTE_INTENT_KEY]: _guestNote, [SENT_TEXT_INTENT_KEY]: _sentText, ...params } = screened.params;
  const p: Record<string, unknown> = { ...params, ...parseMutationPrecondition(params) };
  if (p.content_origin !== undefined) contentOriginTier(p.content_origin);
  if (p.refuse_lowering !== undefined && typeof p.refuse_lowering !== 'boolean') {
    throw new OperationError('invalid_params', 'refuse_lowering must be a boolean.', 'Pass refuse_lowering: true to refuse writes that would lower a page trust tier, or omit it.');
  }
  if (input.batch) p.page_batch = { id: input.batch.id, index: input.batch.index, size: input.batch.size, ...(input.batch.repeats?.length ? { repeats: input.batch.repeats } : {}) };
  const requestId = input.batch ? input.batch.requestId : typeof p.request_id === 'string' ? p.request_id : randomUUID();
  const sourceId = pageMutationSource(ctx, p, input.operation);
  assertPolicySlugWrite(ctx.remote !== false, p);
  assertRuleSlugWrite(ctx.remote !== false, p);
  assertActionSlugWrite(ctx.remote !== false, p);
  await initializeLocalPersistence(ctx);
  const captureSlug = input.operation === 'capture' ? await resolveCaptureFile(ctx, sourceId, p) : null;
  const principal = await requestPrincipalForContext(ctx);
  // Independent reads go out together on Postgres; the first refusal in this order is the one reported.
  const [, prior, [source]] = await pipelined(ctx.engine, [
    () => assertPageRequestIdentity(ctx.engine, principal, requestId),
    () => getWriteRequest(ctx.engine, principal, requestId),
    () => ctx.engine.executeRaw<AdmissionSource>(ADMISSION_SOURCE_SQL, [sourceId]).catch(e => schemaBehindGuests(ctx.engine, e)),
  ]) as [unknown, WriteRequest | null, AdmissionSource[]];
  if (source?.guest_sources_hidden) throw guestSourcesUnreadable(sourceId);
  const guest: GuestSource | null = source?.guest_writers ? { source_id: sourceId, writers: source.guest_writers, trust_ceiling: source.guest_trust_ceiling! } : null;
  // GBRA-504: a guest source admits only its listed writers' plain put_page, carrying the guest attribution, which joins
  // the intent (and so the replay identity) here; every other write to it is refused before anything is journaled.
  const guestNote = guest ? admitGuestOperation(guest, { principal, operation: input.operation, remote: ctx.remote !== false,
    plainPut: !input.batch && !staged && !imported && input.managedFileImport !== true, params: p, channels: ctx.guestChannels }) : null;
  if (guestNote) p[GUEST_NOTE_INTENT_KEY] = guestNote;
  // GBRA-217: a reason is refused before anything is journaled; its canonical form joins the replay identity. An
  // operation that records no reason never journals one a caller passed anyway.
  if (CHANGE_REASON_OPERATIONS.includes(input.operation) && Object.hasOwn(p, 'reason')) {
    const reason = admitChangeReason(p.reason);
    if (reason === null) delete p.reason; else p.reason = reason;
  } else delete p.reason;
  const { request_id: _request, ...callerIntent } = p;
  const purging = input.operation === 'delete_page' && p.purge === true && p.retention === undefined;
  if (prior) {
    const digest = repeatedDigest(prior, sourceId, input.operation, callerIntent, purging), check = { pageVisibility: !resendsOwnWrite(ctx, prior, digest) };
    await submissionAuthority(ctx, prior.operation, prior.source_id, prior.source_incarnation, prior.slug, check);
    await authorizeStoredRequest(ctx.engine, prior, false, check);
    assertReplayIntent(prior, digest);
    return { prior };
  }
  // E: a write on an existing page addresses the exact stored row (legacy-slug-put.ts storedWriteSlug), so a page stored under another spelling changes in place, never a composed twin.
  const storedKey = EXISTING_PAGE_OPERATIONS.includes(input.operation) && typeof p.slug === 'string' ? await storedWriteSlug(ctx.engine, sourceId, p.slug, normalizeSlug(p.slug)) : null;
  if (input.operation === 'delete_page') assertPurgeParams(p, ctx.remote);
  if (purging) await (await import('../belief/purge-gate.ts')).assertPagePurgeStarts(ctx.engine, sourceId, requestId, p);
  if (guest && input.operation === 'delete_page' && ctx.remote !== false && typeof p.slug === 'string') await refuseRemoteGuestDelete(ctx.engine, sourceId, storedKey ?? normalizeSlug(p.slug), principal);
  if (!source || source.archived) {
    throw new OperationError('source_changed', 'The write source is not active.',
      `Source ${sourceId} is archived or not registered, so nothing was written. Write to an active source (sources_list shows them).`);
  }
  // GST-1943: the storage manifest takes page writes only from the storage verbs (and the owner's import of its own commits).
  assertStorageSourceWriter(ctx, sourceId, source.role, { managedFileImport: input.managedFileImport });
  if (source.kind && OWNED_FOLDER_KINDS.includes(source.kind)) await (await import('../owned-folder/remove.ts')).assertOwnedPagesUnchanged(ctx.engine, sourceId, input.operation);
  // A managed file import keeps the file canonical: its content is re-read and compared at preparation.
  const nulRemoved = input.managedFileImport ? 0 : stripPageTextNul(input.operation, p);
  if (nulRemoved) ctx.logger?.warn(`[nul_removed] ${input.operation} ${JSON.stringify(String(p.slug))}: removed ${nulRemoved} U+0000 character(s) from the page text; the page is stored without them.`);
  let slug = storedKey ?? (typeof p.slug === 'string' ? normalizeSlug(p.slug) : '');
  const intent = ['takes_add','takes_update','takes_supersede','takes_resolve','takes_remove'].includes(input.operation)
    ? await (await import('./takes-prepare.ts')).normalizeTakesIntent(ctx,p) : { ...p };
  delete intent.request_id; if (!input.documentImport) dropDocumentImportClaim(intent);
  if (input.operation === 'capture') {
    const type = await validateCaptureContent(ctx, p.content, p.type), rawCaptureContent = p.content as string;
    if (!slug) {
      slug = defaultSlug(normalizeForHash(rawCaptureContent), new Date(), type);
      if (ctx.auth?.boundSlugPrefixes?.length) slug = `${normalizeSlugPrefix(ctx.auth.boundSlugPrefixes[0]).replace(/\/$/, '')}/${slug}`;
    }
    intent.content = mergeCaptureFrontmatter(rawCaptureContent, { type, capturedVia: ctx.remote === false ? 'capture-cli' : 'capture-mcp',
      ...Object.fromEntries(['who','what','where','kind','depth'].filter(key => typeof p[key] === 'string').map(key => [key, p[key]])) });
    delete intent.kind;
    intent.capture_hash = computeContentHash(normalizeForHash(rawCaptureContent));
    // Only a file whose own path names this slug can be the page's origin; sync keys origins by path.
    if (typeof intent.capture_path === 'string' && captureSlug !== slug) {
      delete intent.capture_path;
      intent.source_uri = 'cli-file';
    }
    if (typeof intent.capture_path === 'string') intent.capture_file_hash = sha256(rawCaptureContent);
  }
  await validateMutationSlug(ctx, input.operation, slug, sourceId);
  enforceClientSlugFence(ctx, slug, input.operation);
  enforceSubagentSlugFence(ctx, slug, input.operation);
  // Preserve same-source diagnostics for new timeline writes without making
  // terminal replay depend on a page that may have since been purged.
  if (input.operation === 'add_timeline_entry') await requireWritablePage({ ...ctx, sourceId }, slug, input.operation, 'page');
  intent.slug = slug;
  // #8667: only a remote write that supplies page text is an ingestion; any other keeps the page's provenance.
  if (ctx.remote !== false) {
    const via = CALLER_CONTENT_OPERATIONS.includes(input.operation) ? `mcp:${input.operation}` : null;
    Object.assign(intent, { source_kind: via, source_uri: null, ingested_via: via });
  }
  const [authority, , snapshot, boundAtStart, writeThroughSetting, repoPath, readFloor] = await pipelined(ctx.engine, [
    () => submissionAuthority(ctx, input.operation, sourceId, source.incarnation, slug),
    () => assertKnowledgePublicationAllowed(ctx.engine, { source_id: sourceId, source_incarnation: source.incarnation, slug, operation: input.operation,
      intent: { purge: intent.purge, retention: intent.retention } }),
    () => ctx.engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }),
    () => getWorktreeBinding(ctx.engine, sourceId),
    () => ctx.engine.getConfig('sync.write_through'),
    async () => !source.local_path && sourceId === 'default' ? ctx.engine.getConfig('sync.repo_path') : null,
    async () => input.operation === 'edit_page' && ctx.remote !== false ? (await resolveReadEligibility(ctx)).floor : undefined,
  ]) as [Awaited<ReturnType<typeof submissionAuthority>>, unknown, Awaited<ReturnType<BrainEngine['readPageSnapshot']>>, Awaited<ReturnType<typeof getWorktreeBinding>>, string | null, string | null, TrustTier | undefined];
  if (readFloor) authority.readFloor = readFloor;
  const belowFloor = authority.readFloor !== undefined && snapshot && !snapshot.page.deleted_at
    ? await (await import('./page-edit.ts')).editsBelowReadFloor(ctx.engine, authority, snapshot.page.id, p) : false;
  // Every route unquotes after its write checks, and after the replay check: the request digest covers what the caller sent, so a retry matches whatever the page's type is by then.
  if (input.operation === 'put_page' && ctx.remote !== false && typeof p.content === 'string') {
    const unquoted = await unquotePageText(slug);
    Object.assign(p, unquoted);
    Object.assign(intent, unquoted);
  }
  if (input.operation === 'put_page') await normalizeSubagentPageInput(ctx, intent);
  const typeWarning = input.operation === 'put_page' && input.managedFileImport !== true
    ? await undeclaredPageTypeWarning(ctx, { ...intent, slug }, sourceId) : null;
  if (input.operation === 'capture' && ctx.remote !== false && typeof p.content === 'string') {
    const unquoted = String((await unquotePageText(slug)).content);
    if (unquoted !== p.content) {
      const unquotedType = await validateCaptureContent(ctx, unquoted, p.type);
      (await import('./page-visibility.ts')).assertSubmittedReaders(ctx.remote, slug, unquoted);
      p.content = unquoted;
      intent.content = mergeCaptureFrontmatter(unquoted, { type: unquotedType, capturedVia: 'capture-mcp',
        ...Object.fromEntries(['who','what','where','kind','depth'].filter(key => typeof p[key] === 'string').map(key => [key, p[key]])) });
      intent.capture_hash = computeContentHash(normalizeForHash(unquoted));
    }
  }
  if (input.unpinned) intent.unpinned_write = true;
  // #5969 (D3): read from the text as sent; a replay carries the section its first admission read.
  if ((input.operation === 'capture' || (input.operation === 'put_page' && input.managedFileImport !== true && p.kind === undefined)) && typeof p.content === 'string') {
    intent.timeline_section = isTimelineSection(input.timelineSection) ? input.timelineSection : timelineSectionOf(p.content, slug, snapshot, ctx.remote !== false);
  }
  if (ctx.remote !== false && snapshot && !snapshot.page.deleted_at && (input.operation === 'edit_page' || input.operation === 'append_page')) {
    const unquoted = await unquotePageText(slug);
    if (typeof unquoted.text === 'string') (await import('./page-append.ts')).assertAppendText(unquoted.text);
    Object.assign(p, unquoted);
    Object.assign(intent, unquoted);
  }
  // A put/capture by a page's exact decomposed spelling is refused, never written to a composed twin (legacy-slug-put.ts).
  if ((input.operation === 'put_page' || input.operation === 'capture') && input.managedFileImport !== true) await refuseLegacySpelling(ctx, sourceId, p.slug, slug, authority);
  // A batch child or an upload commit carries a source_id whether or not the caller named one (put_page's own source_id is the caller's); a batch asks for the guard only when its caller named none.
  if (input.unsourcedForkGuard === true) {
    const guardOp = input.operation === 'edit_page' || input.operation === 'append_page' || input.operation === 'capture' ? input.operation : 'put_page';
    const named = ctx.remote !== false ? { ...p, slug } : p; // a remote capture without a slug is checked by the slug derived for it
    await (await import('./unsourced-put-fork.ts')).assertUnsourcedPutKeepsSource(ctx, sourceId, input.batch || input.stagedBody ? { ...named, source_id: undefined } : named,
      { targetHasRow: ctx.remote === false && (guardOp === 'put_page' || guardOp === 'capture') ? !!snapshot : Boolean(snapshot && !snapshot.page.deleted_at), ...(input.stagedBody ? { uploadCommit: true as const } : {}), operation: guardOp });
  }
  if (ctx.remote !== false && !input.managedFileImport && !input.serverComposed && (input.operation === 'capture' || (input.operation === 'put_page' && p.kind === undefined))) {
    await assertLargePageSnapshotAdmission(ctx, slug, sourceId, input.operation === 'capture' ? { ...intent, content: p.content } : intent, snapshot, input.operation === 'capture' ? 'capture' : 'put_page', authority);
  }
  if (typeof intent.content === 'string' && (typeof p.expected_revision !== 'string' || p.expected_revision === snapshot?.revision)) {
    await assertTimelineNotOmitted(ctx.engine, { intent, remote: ctx.remote !== false, writer: typeof p.expected_revision === 'string' && !input.unpinned ? 'editing' : 'preserving',
      slug, sourceId, content: intent.content, prior: snapshot, operation: input.operation === 'capture' ? 'capture' : 'put_page' });
  }
  if (guestNote) {
    if (snapshot?.page.deleted_at) throw guestPageImmutable(`put_page over the deleted guest page ${slug}`);
    await assertGuestReaders(ctx.engine, assertGuestFrontmatter(p.content, guestNote), currentCallerAccess().audience);
  }
  const slugAdvisory = (input.operation === 'put_page' || input.operation === 'capture') && input.managedFileImport !== true
    ? suffixedSlugAdmission(ctx, slug, !!snapshot && !snapshot.page.deleted_at, input.operation) : null;
  // #5616: typed edit refusals before admission; publication repeats them on the locked snapshot.
  if (input.operation === 'edit_page') {
    const { applyPageEdits, applyPageSectionEdit, assertEditRevision, assertSegmentedEditFences, isUnpinnedSectionAdd, parseEditInput, withoutPageText } = await import('./page-edit.ts');
    if (!snapshot || snapshot.page.deleted_at) throw new OperationError('page_not_found', `Page not found: ${slug}`, 'edit_page changes an existing page; create it with put_page.');
    const target = parseEditInput(p, ctx.remote !== false);
    if (isUnpinnedSectionAdd(p)) {
      (await import('./unsourced-put-fork.ts')).assertAddNamesSource(ctx, sourceId, p);
      if (snapshot.revision === REVISION_BACKFILL_PENDING) assertPageRevision(snapshot);
    } else assertEditRevision(snapshot.revision, p.expected_revision);
    // A segmented page is matched by its preparation, which streams the segments (spec 6.3): never read whole here.
    if (!isSegmentedPage(snapshot.page)) {
      if (target.kind === 'edits') applyPageEdits(snapshot.page, snapshot.tags, ctx.remote !== false, target.edits, target.within);
      else try { applyPageSectionEdit(snapshot.page, snapshot.tags, ctx.remote !== false, target.section); }
      catch (error) { throw belowFloor ? withoutPageText(error, slug) : error; }
    } else {
      await assertSegmentedEditFences(ctx.engine, snapshot.page, target.kind === 'edits' ? target.within : undefined, ctx.remote !== false);
    }
  }
  // Wave B: an append names an existing page; its preconditions are checked when it is prepared, on the page it extends.
  if (input.operation === 'append_page' && (!snapshot || snapshot.page.deleted_at)) {
    throw new OperationError('page_not_found', `Page not found: ${slug}`, 'append_page adds to an existing page; create it with put_page.');
  }
  let binding = boundAtStart;
  const sandbox = ctx.viaSubagent === true && !(ctx.allowedSlugPrefixes?.length);
  const configuredWriteThrough = !/^(false|0|off|no)$/i.test(writeThroughSetting ?? 'true');
  const configuredRoot = source.local_path || repoPath;
  const root = configuredRoot && isHostAbsolutePath(configuredRoot) ? configuredRoot : null;
  // Checkout paths belong to a host binding; sources.local_path may name
  // another host's original checkout after a verified ownership transfer.
  const localRoot = binding ? binding.owner_host_id === hostIdFor(ctx.engine) && binding.local_path
    ? join(binding.local_path, binding.relative_path) : null : root;
  // #7324: a declared db_only page is canonical in the database, so its detach restore publishes database-only even
  // where write-through would re-create its file (a managed checkout); assertRestoreOrigin still requires the file gone.
  const databaseOnly = input.databaseOnly ?? (input.operation === 'restore_page' && p.detach === true && localRoot
    && isSourceDbOnlySlug(localRoot, slug, 'not_db_only') ? 'detached' : undefined);
  const writeThrough = configuredWriteThrough && !sandbox && !databaseOnly && p.brought_back !== 'in_git';
  if (sandbox) authority.databaseOnlyReason = 'subagent_sandbox';
  else if (databaseOnly) authority.databaseOnlyReason = databaseOnly;
  else if (!configuredWriteThrough) authority.databaseOnlyReason = 'disabled_by_config';
  else if (!root && !binding) authority.databaseOnlyReason = configuredRoot ? 'relative_root' : 'no_repo_configured';
  if (p.local_dir !== undefined) {
    let matches = false;
    if (ctx.remote === false && typeof p.local_dir === 'string' && localRoot) {
      try { matches = realpathSync(resolve(p.local_dir)) === realpathSync(resolve(localRoot)); } catch { /* missing local binding */ }
    }
    if (!matches) throw new OperationError('invalid_params', 'The CLI directory must match the selected source canonical root.',
      'Register the source canonical path, then omit --dir or use that same path.');
  }
  if (writeThrough && root && !binding) {
    // #5393: a revert is also judged on the version it writes.
    const fileBacked = Boolean(snapshot?.page.source_path) || Boolean(input.operation === 'revert_version' && snapshot
      && (await ctx.engine.executeRaw<{ source_path: string | null }>('SELECT source_path FROM page_versions WHERE id=$1 AND page_id=$2',
        [p.version_id, snapshot.page.id]))[0]?.source_path);
    const decision = await decideUnboundWrite(ctx.engine, { sourceId, sourceKind: source.kind, fileBacked, path: ctx.remote === false ? root : null });
    if (decision.kind === 'claim') binding = await claimWorktree(ctx.engine, sourceId, root, undefined, undefined, { automatic: true });
    else authority.databaseOnlyReason = decision.reason;
  }
  // #6609 (D5): a restore that writes no file refuses a page whose recorded file is gone, unless detach.
  if (input.operation === 'restore_page') await assertRestoreOrigin(ctx.engine, { sourceId, slug, snapshot,
    publishesFile: writeThrough && binding !== null, detach: p.detach === true, remote: ctx.remote !== false });
  // #5032: canonical file hosts refuse Windows ':' paths before admission; database-only writes (incl. read-only mirrors, #5409) pass.
  if (writeThrough && binding?.owner_host_id === hostIdFor(ctx.engine) && binding.local_path && isWindowsColonTarget(snapshot?.page.source_path ?? `${slug}.md`)
    && !(snapshot && !snapshot.page.source_path && await isUnboundSourcePage(ctx.engine, sourceId, slug))
    && !await sourceMirrorReadOnly(ctx.engine, sourceId)
    && !(snapshot && !snapshot.page.source_path && await isMirrorOnlyPage(ctx.engine, sourceId, slug))
    && !publishesDatabaseOnly(join(binding.local_path, binding.relative_path), slug, snapshot)) {
    throw colonSlugWindowsRefusal(slug, sourceId);
  }
  if ((input.sentText || secretsRedacted || input.serverComposed) && (staged || [intent.content, intent.text, intent.edits, intent.section].some(value => JSON.stringify(value ?? '').includes('<REDACTED:')))) {
    intent[SENT_TEXT_INTENT_KEY] = { ...input.sentText, ...(input.serverComposed ? { composed: true } : {}), ...(secretsRedacted ? sentTextMark(sentParams, intent, secretsRedacted.patterns) : {}) } satisfies SentText;
  }
  return { typeWarning, slugAdvisory, secretsRedacted,
    precheck: writeThrough ? { snapshot, binding: binding ?? null } : undefined,
    admission: { origin: ctx.admissionOrigin, principal, operation: input.operation, sourceId, sourceIncarnation: source.incarnation,
    slug, pageId: snapshot?.page.id ?? null, requestId, clientRequestId: input.batch ? undefined : clientRequestIdOf(params.request_id), callerIntent, intent, authority,
    ...(input.operation === 'edit_page'
      ? { terminalReservation: receiptReservation({ intent, authority }, (await import('./page-edit.ts')).EDIT_PAGE_RECEIPT_RESERVE) }
      : input.operation === 'delete_page' && intent.purge === true
        ? { terminalReservation: receiptReservation({ intent, authority }, (await import('./page-purge.ts')).DELETE_PAGE_PURGE_RECEIPT_RESERVE) }
        : {}),
    worktreeId: writeThrough ? binding?.worktree_id : null, topologyGeneration: writeThrough ? binding?.topology_generation : null, deferrable: ctx.refuseDuringRefresh !== true } };
}
