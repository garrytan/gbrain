import { realpathSync } from 'node:fs';
import { factOriginAllowedOnSlugSql, factOriginAllowedOnTargetSql, readersSourcedFactSql } from '../access/member-facts.ts';
import { keptOutOfGitSql } from '../facts/private-fact-pages.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { namesReadersSql, withoutCallerAccess } from '../search/private-visibility.ts';
import { enterClaimStep, type ClaimPhaseClock } from './claim-phase.ts';
import { boundedReads } from './bounded-reads.ts';
import { join } from 'node:path';
import type { BrainEngine, FactRow } from '../engine.ts';
import { loadConfig, type GBrainConfig } from '../config.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { readFix, trustedCliRequired } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { fenceOperationError, scanCanonicalFences } from '../fence-repair/refusal.ts';
import { fenceRewriteWarnings } from '../fence-shared.ts';
import { fenceCellReadBackProblem, formatFenceDate, normalizeClaimWhitespace, parseFactsFence, parseFactsFenceFor, renderFactsTable, replaceOrInsertFactsFence, isHoldingSlug, UNATTRIBUTED_MEMORY_SLUG, type ParsedFact } from '../facts-fence.ts';
import { heldRowsInVersions, prepareFenceRowRetirement } from '../facts/fence-fact-append.ts';
import { noteBelief } from '../belief/ledger.ts';
import { isConnectorPage } from '../facts/connector-pages.ts';
import { extractFactsFromFenceText } from '../facts/extract-from-fence.ts';
import { submissionAuthority, authorizeStoredRequest, authorizeWrite } from './authority.ts';
import { currentVerifiedLocalWriter, hostIdFor, registerLocalWriter } from './identity.ts';
import { acquireWorktree, getWorktreeBinding, managedPersistenceEnabled, type WorktreeBinding } from './ownership.ts';
import { checkOwner, ownerUnavailableError } from './owner-refusal.ts';
import { admitWrite, admitWriteInTransaction, assertReplayIntent, getWriteRequest, intentDigest, type WriteAdmission } from './journal.ts';
import { assertRefusalBreakerClosed } from './refusal-breaker.ts';
import { retryWriteAdmission, waitOutRefreshFence } from './admission-retry.ts';
import { outstandingAdmissionWindow } from './limits.ts';
import { receiptReservation } from './receipt-bytes.ts';
import { resolveAdmissionOrigin } from './admission-origin.ts';
import { declareDurablePersistence } from './protocol.ts';
import { CANONICAL_FILE_MISSING } from './publication-failure.ts';
import { assertPersistenceAccepting, waitForWrite, writeResponse } from './service.ts';
import { preparePageMutation, prepareFileTarget } from './page-prepare.ts';
import { prepareTakesMutation } from './takes-prepare.ts';
import { digest, sha256 } from './digest.ts';
import type { PreparedMutation } from './coordinator.ts';
import { withTrustKeep } from './context.ts';
import { isTerminal, type WriteAuthority, type WriteRequest } from './model.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { nativeLockCapability } from './native-lock.ts';
import { assertPhysicalRoot } from './physical-root.ts';
import { REPAIRED_BY_WRITE } from './physical-root-record.ts';
import { isConnectorSourceKind } from './connector-identity.ts';
import { MaintenanceWriteWait } from './maintenance-wait.ts';
import { auditConflictsCommand, FILE_DRIFT_MESSAGE, liveFileDrift } from './drift-conflicts.ts';
import { checkMaintenanceDriftAdmission } from './drift-classify.ts';
import { lowerToDerivedTier, readDerivationDeclaration, recordTaintEdges, type DerivationDeclaration } from '../trust/taint.ts';
import { derivationWriteTrust, raisePageLabelGuard, recordAgentPageLowering, storedPageTier } from '../trust/page-write.ts';
import { sameInstantTies } from '../facts/claim-ties.ts';
import type { LabelEdit } from './label-edit.ts';
import { activationSuppressedSql } from '../eligibility/sql.ts';
import { withPendingFenceRows } from '../eligibility/fence-overlay.ts';
import { isTrustTier, laterRowKeepsFact, minTrust, type TrustTier } from '../trust/tier.ts';
import { refuseRuleFactTarget } from '../rules/admission.ts';
import { factPreimages, recordConsolidationGeneration } from '../generations/adapters/fact-rows.ts';

export interface MaintenanceAuthority {
  writer: WriteAuthority;
  binding: WorktreeBinding | null;
  /** #5854: the job's publish wait (one wait per job, bounded by its deadline); a fresh 30 s budget when absent. */
  wait?: MaintenanceWriteWait;
}

function ownerStatusFix(sourceId: string): Action {
  return readFix('Shows the source\'s canonical binding, owner host and any pending recovery.',
    { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
}

function receiptFix(row: Pick<WriteRequest, 'request_id'>): Action {
  return readFix('The receipt is the record of what this maintenance request did; read it before planning another.',
    { argv: ['gbrain', 'write-request', '--', row.request_id] });
}

function maintenanceRequestId(value: unknown): string {
  const key = digest(value);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

/**
 * The cheap up-front part of a managed maintenance preflight, for runs that
 * resolve `maintenancePreflight` lazily at their first write: refuses a
 * caller the coordinator cannot accept (a remote job or writer) and an
 * inactive source before any provider work, dry runs included. Returns
 * whether the brain is managed; needs no canonical owner.
 */
export async function maintenanceCallerPreflight(engine: BrainEngine, sourceId: string): Promise<boolean> {
  if (!await managedPersistenceEnabled(engine)) return false;
  assertPersistenceAccepting(engine);
  const job = currentSubmissionAuthority();
  if (job && job.kind !== 'application' || currentVerifiedLocalWriter()?.remote) {
    throw trustedCliRequired('Managed fact maintenance requires a local writer; remote maintenance jobs are not supported.');
  }
  const [source] = await engine.executeRaw<{ archived: boolean }>('SELECT archived FROM sources WHERE id=$1', [sourceId]);
  if (!source || source.archived) throw opError('source_changed', 'The maintenance source is not active.',
    `Source '${sourceId}' is missing or archived, so maintenance submitted nothing and no model was called. Check it with the command in fix; restore an archived source with gbrain sources restore ${sourceId} before running maintenance on it.`,
    { fix: readFix('Lists registered sources, archived ones included.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  return true;
}

export async function maintenancePreflight(engine: BrainEngine, sourceId: string, root?: string,
  opts: { deadlineAtMs?: number | null; requireOwner?: boolean } = {}): Promise<MaintenanceAuthority | null> {
  if (!await managedPersistenceEnabled(engine)) return null;
  assertPersistenceAccepting(engine);
  const job = currentSubmissionAuthority();
  const verified = currentVerifiedLocalWriter();
  if (job && job.kind !== 'application' || verified?.remote) {
    throw trustedCliRequired('Managed maintenance requires a registered local CLI writer; remote maintenance jobs are not supported.');
  }
  if (!verified) await registerLocalWriter(engine, 'cli');
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT incarnation,archived,local_path,config->>'kind' AS kind FROM sources WHERE id=$1", [sourceId]);
  if (!source || source.archived) throw opError('source_changed', 'The maintenance source is not active.',
    `Source '${sourceId}' is missing or archived, so maintenance submitted nothing. Check it with the command in fix; restore an archived source with gbrain sources restore ${sourceId} before running maintenance on it.`,
    { fix: readFix('Lists registered sources, archived ones included.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  const writer = await submissionAuthority({ engine, remote: false, sourceId } as OperationContext,
    'submit_job', sourceId, source.incarnation, 'maintenance');
  if (writer.slugPrefixes !== null) throw opError('permission_denied', 'Managed maintenance requires a source-wide grant.',
    `The CLI writer registration is limited to slug prefixes, but maintenance on '${sourceId}' writes anywhere in the source. Review the grant with the command in fix; widening it is the user's decision.`,
    { fix: readFix('Shows the CLI writer registration and its source, operation and slug-prefix grant.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  const binding = await getWorktreeBinding(engine, sourceId);
  const writeThrough = !/^(false|0|off|no)$/i.test(await engine.getConfig('sync.write_through') ?? 'true');
  // An unbound Google or GitHub source publishes database-only, exactly as its own connector sync does
  // (its local_path is the connector's state directory, not a canonical checkout).
  if (!binding && isConnectorSourceKind(source.kind) && !(writeThrough && opts.requireOwner)) {
    writer.databaseOnlyReason = 'connector_database';
    return { writer, binding: null, wait: new MaintenanceWriteWait(opts.deadlineAtMs) };
  }
  const configuredRoot = source.local_path || (sourceId === 'default' ? await engine.getConfig('sync.repo_path') : null);
  if (writeThrough && (opts.requireOwner || configuredRoot || binding)) {
    const hostId = hostIdFor(engine);
    const owner = checkOwner(binding, source.incarnation, hostId);
    if (owner.reason) throw ownerUnavailableError({ sourceId, reason: owner.reason, binding, incarnation: source.incarnation, hostId, remote: false, work: 'maintenance' });
    if (root && realpathSync(root) !== realpathSync(join(owner.binding.local_path, owner.binding.relative_path))) {
      throw opError('source_changed', 'The maintenance directory is not the canonical source root.',
        `Run maintenance for '${sourceId}' against its registered canonical root (the command in fix shows it), or without a directory argument; nothing was submitted.`,
        { fix: ownerStatusFix(sourceId) });
    }
    await nativeLockCapability();
    try {
      assertPhysicalRoot(owner.binding.local_path, { worktreeId: owner.binding.worktree_id, coordinationPath: owner.binding.coordination_path });
    } catch (error) {
      // #7760: a changed device id or a lost reservation takes the ordinary write's locked, ownership-verified repair; a busy lock keeps the refusal.
      if (!(error instanceof OperationError) || !REPAIRED_BY_WRITE.includes(error.detail ?? '')) throw error;
      const lock = await acquireWorktree(owner.binding, 0, undefined, engine);
      if (!lock) throw error;
      await lock.release();
    }
  }
  if (!writeThrough) writer.databaseOnlyReason = 'disabled_by_config';
  else if (!binding) writer.databaseOnlyReason = 'no_repo_configured';
  return { writer, binding: writeThrough ? binding : null, wait: new MaintenanceWriteWait(opts.deadlineAtMs) };
}

async function validateMaintenance(engine: BrainEngine, authority: MaintenanceAuthority, slug: string): Promise<void> {
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean }>(
    'SELECT incarnation,archived FROM sources WHERE id=$1', [authority.writer.sourceId]);
  if (!source || source.archived || source.incarnation !== authority.writer.sourceIncarnation) {
    throw opError('source_changed', 'The accepted maintenance source changed.',
      `Source '${authority.writer.sourceId}' was archived or replaced after maintenance started, so nothing more was submitted for it. Check it with the command in fix, then run the maintenance command again so it preflights the current source.`,
      { fix: readFix('Lists registered sources, archived ones included.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  }
  // A source preflighted as unbound publishes database-only; one claimed since then must use its owner.
  if ((authority.writer.databaseOnlyReason === 'connector_database' || authority.writer.databaseOnlyReason === 'no_repo_configured')
    && await getWorktreeBinding(engine, authority.writer.sourceId, null)) {
    throw opError('source_changed',
      authority.writer.databaseOnlyReason === 'connector_database'
        ? 'The connector source gained a canonical owner after maintenance preflight.'
        : 'The source gained a canonical owner after maintenance preflight.',
      'Rerun the maintenance command.');
  }
  await authorizeWrite(engine, authority.writer, 'submit_job', slug);
  await authorizePageVisibility(engine, authority.writer, slug);
}

async function submitMaintenance(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  intent: Record<string, unknown>, requestId: string, file = true, signal?: AbortSignal, beforeAdmit?: (tx: BrainEngine) => Promise<void>): Promise<Record<string, unknown>> {
  const prepared = await prepareMaintenanceAdmission(engine, authority, slug, intent, requestId, file);
  if (!('prior' in prepared) && signal?.aborted) {
    throw opError('write_pending', 'The maintenance wait was cancelled before admitting the write.',
      `Submission for ${slug} in '${authority.writer.sourceId}' stopped before admitting a new request because the caller's budget or abort signal fired.`);
  }
  return awaitMaintenance(engine, authority, 'prior' in prepared ? prepared.prior : await admitWrite(engine, prepared.admission, undefined, undefined, { beforeAdmit }), signal);
}

function awaitMaintenance(engine: BrainEngine, authority: MaintenanceAuthority, row: WriteRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const wait = authority.wait ??= new MaintenanceWriteWait();
  return waitForWrite(engine, row, loadConfig() ?? { engine: engine.kind }, wait.ms(), signal).then(done => {
    // A caller-budget abort returning a non-terminal row is not evidence of a stalled writer; do not poison authority.wait.
    const observed = signal?.aborted && !isTerminal(done) ? done : wait.observe(done);
    return writeResponse(observed);
  });
}

/** Every check a maintenance request passes before it is journaled: the authorized prior request with its id (a replay), or the admission to submit. */
async function prepareMaintenanceAdmission(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  intent: Record<string, unknown>, requestId: string, file: boolean): Promise<{ prior: WriteRequest } | { admission: WriteAdmission }> {
  await validateMaintenance(engine, authority, slug);
  const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
  if (prior) {
    await authorizeStoredRequest(engine, prior);
    assertReplayIntent(prior, intentDigest({ operation: 'submit_job', sourceId: authority.writer.sourceId, slug, callerIntent: intent }));
    return { prior };
  }
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: authority.writer.sourceId, includeDeleted: true });
  // A deleted-page intent (extract_facts expiring a soft-deleted page's facts) admits only a page that is still soft-deleted.
  if (intent.deleted_page === true && !snapshot?.page.deleted_at) {
    throw opError('page_identity_changed', 'The deleted page was restored or purged before maintenance admitted its request.',
      `Page ${slug} in '${authority.writer.sourceId}' is no longer soft-deleted, so nothing was submitted for it. Run maintenance again to plan from the current pages.`);
  }
  // #5876: only a Life Chronicle event its extractor retired may be restored by a later generation; the stamp counts only
  // when the generation ledger (or the chronicle ledger's owned hashes) verifies it (GBRA-161 PR 3).
  if (snapshot?.page.deleted_at && intent.deleted_page !== true && !(intent.restore_retired === true
    && await (await import('../generations/adapters/chronicle-events.ts')).verifiedChronicleRetirement(engine, authority.writer.sourceId, snapshot.page))) {
    throw opError('page_not_found', 'Maintenance cannot restore a deleted page.',
      `Page ${slug} in '${authority.writer.sourceId}' was deleted after maintenance read it, and maintenance never recreates deleted pages; nothing was submitted. Run maintenance again to plan from the current pages.`);
  }
  if ((snapshot?.revision ?? null) !== intent.expected_revision) throw opError('revision_conflict', 'The maintenance target changed before admission.',
    `Page ${slug} in '${authority.writer.sourceId}' changed after maintenance read it; nothing was submitted. Run maintenance again so it works from the current revision.`);
  // #6278: the same fence scan the canonical projection runs, over the whole
  // submitted body and timeline, before a request exists. A fence defect the
  // write would not clear (a second facts fence in the timeline survives
  // every adoption, which replaces only the first fence) is refused here with
  // its fence reason, so maintenance skips the page instead of admitting a
  // request that fails at preparation; the census already lists the stored
  // defect as a repair candidate. A repair whose postimage is clean passes.
  if (typeof intent.content === 'string') {
    const scan = scanCanonicalFences(parseMarkdown(intent.content, slug));
    if (scan.defects.length) throw fenceOperationError(scan.defects[0]!, slug, authority.writer.sourceId);
  }
  // #6643 (B1): a canonical file that already differs from the database refuses at publication; refuse before a request
  // exists, so a producer that runs every cycle stops adding a conflict receipt per cycle. A replay above still returns its receipt.
  if (file && authority.binding && snapshot && !snapshot.page.deleted_at) {
    const live = await liveFileDrift(engine, authority.writer.sourceId, slug, snapshot);
    if (live.still_present === true && await checkMaintenanceDriftAdmission(engine, {
      sourceId: authority.writer.sourceId, sourceIncarnation: authority.writer.sourceIncarnation,
      binding: authority.binding, slug, intent, snapshot, livePath: live.path ?? null,
    }) === 'refuse') throw maintenanceDriftRefusal(authority.writer.sourceId, slug);
    // #6696 (A12): the recorded canonical file is gone, so publication would refuse source_changed; refuse before a request exists.
    if (live.reason === CANONICAL_FILE_MISSING && !PUBLISHES_WITHOUT_FILE.has(String(intent.kind))) throw maintenanceGhostRefusal(authority.writer.sourceId, slug);
  }
  // #6696 (A12): the same write refused K times in the window is not admitted again until something it depends on changes.
  await assertRefusalBreakerClosed(engine, { principal: authority.writer.principal, sourceId: authority.writer.sourceId, slug,
    digest: intentDigest({ operation: 'submit_job', sourceId: authority.writer.sourceId, slug, callerIntent: intent }) });
  return { admission: { principal: authority.writer.principal, requestId, operation: 'submit_job',
    sourceId: authority.writer.sourceId, sourceIncarnation: authority.writer.sourceIncarnation, slug,
    pageId: snapshot?.page.id ?? null, authority: authority.writer, callerIntent: intent, intent,
    ...(intent.kind === 'managed_maintenance_concept_purge' && intent.purge === true
      ? { terminalReservation: receiptReservation({ intent, authority: authority.writer }, (await import('./page-purge.ts')).DELETE_PAGE_PURGE_RECEIPT_RESERVE) }
      : {}),
    worktreeId: file ? authority.binding?.worktree_id : null, topologyGeneration: file ? authority.binding?.topology_generation : null } };
}

/** #6643: `source_changed` / `file_database_drift` before admission: the audit and repair commands, never a new request. */
export function maintenanceDriftRefusal(sourceId: string, slug: string): OperationError {
  return opError('source_changed', FILE_DRIFT_MESSAGE,
    `Maintenance submitted nothing for ${slug} in '${sourceId}': its canonical file differs from the database copy, so the write would only add another conflict receipt. `
    + `List every such page with ${auditConflictsCommand(sourceId)}, then preview the resolution with gbrain repair file-drift --source ${sourceId} --slug ${slug} --prefer file (or --prefer database). Neither copy was changed.`,
    { detail: 'file_database_drift', fix: readFix(`Lists the pages of source ${sourceId} whose writes keep refusing source_changed, grouped by slug; read-only.`,
      { argv: ['gbrain', 'sources', 'reconcile', sourceId, '--brain', 'host', '--audit', '--conflicts', '--json'] }) });
}

/**
 * #6696 (A12): maintenance kinds whose preparer passes `allowMissingFile` (chronicle, stale-atom retirement, ghost-page
 * retirement, which exists to soft-delete pages whose canonical file is gone, and the atoms-restore revert of a retired
 * atom, whose file the retirement removed): a missing canonical file publishes, so it is no ghost.
 */
export const PUBLISHES_WITHOUT_FILE: ReadonlySet<string> = new Set(['managed_maintenance_chronicle_event', 'managed_maintenance_chronicle_retire', 'managed_maintenance_retire_stale_atoms',
  'managed_maintenance_retire_ghost_page', 'managed_maintenance_restore_reextract_atom', 'managed_maintenance_restore_hidden_derived_page']);

/** GST-3612: `think --take` on a managed brain, a takes_add of the anchor page at the synthesis's derived tier (the take is the derived row). */
export const THINK_TAKE_INTENT = 'managed_maintenance_think_take';

/** #6696 (A12): `source_changed` / `canonical_file_missing` before admission: the page's recorded file is gone; never a new request. */
export function maintenanceGhostRefusal(sourceId: string, slug: string): OperationError {
  return opError('source_changed', 'The canonical file was removed outside coordinated publication.',
    `Maintenance submitted nothing for ${slug} in '${sourceId}': the page's canonical file is missing, so the write would only add another conflict receipt. `
    + `Import the deletion with gbrain sync --source ${sourceId}, or restore the file and preview the page with gbrain sources reconcile ${sourceId} ${slug} --brain host --preview. Neither copy was changed.`,
    { detail: CANONICAL_FILE_MISSING, docs: 'docs/guides/write-refusals.md#canonical_file_missing', fix: readFix(`Previews how page ${slug} and its missing canonical file reconcile; read-only.`,
      { argv: ['gbrain', 'sources', 'reconcile', sourceId, slug, '--brain', 'host', '--preview', '--json'] }) });
}

/** #5523: a Life Chronicle timeline row projected onto the depth page in the same publication. */
export interface MaintenanceEventProjection { depth_slug: string; date: string; summary: string; }

/**
 * `keepTrust`: the edit authors nothing (it only changes privacy labels), so the page keeps its stored trust tier (withTrustKeep).
 * `labelEdit` (GST-2468): the label keys the write sets or removes; the canonical file keeps its bytes except those lines (page-prepare.ts labelEditFile).
 */
type MaintenancePageOptions = { requestId?: string; expectedRevision: string | null; file?: boolean;
  eventProjection?: MaintenanceEventProjection; derivation?: DerivationDeclaration; keepTrust?: true; labelEdit?: LabelEdit;
  /** #8194: with keepTrust, the fence rows `gbrain repair open-facts` opens in place (repair/open-facts.ts openFactsPublication). */
  openFacts?: Array<{ id: number; row_num: number | null; fact_md5: string }>;
  /** GST-3179: a concept rebuild's members at the revisions its narrative read, re-checked under the publication lock. */
  rebuildMembers?: ReadonlyArray<{ slug: string; revision: string }>;
  /** Checked in every admission attempt's own transaction (admission-retry.ts AdmissionHooks); a single page's publication only. */
  beforeAdmit?: (tx: BrainEngine) => Promise<void> };

/** A maintenance page publication's intent and request id; `batch` (G6) is the run's batch id, part of both. */
function maintenancePageRequest(authority: MaintenanceAuthority, slug: string, content: string, options: MaintenancePageOptions, batch?: string) {
  const projection = options.eventProjection ? { event_projection: options.eventProjection } : {};
  const derivation = options.derivation ? { derivation: options.derivation } : {};
  const grouped = batch ? { maintenance_batch: batch } : {};
  const members = options.rebuildMembers ? { rebuild_members: options.rebuildMembers } : {};
  const keep = { ...(options.keepTrust ? { keep_trust: true } : {}), ...(options.labelEdit ? { label_edit: options.labelEdit } : {}),
    ...(options.keepTrust && options.openFacts ? { open_facts: options.openFacts } : {}) };
  return { intent: { kind: 'managed_maintenance_page', content, expected_revision: options.expectedRevision, ...projection, ...derivation, ...grouped, ...members, ...keep },
    requestId: options.requestId ?? maintenanceRequestId({ authority: authority.writer, slug, content, revision: options.expectedRevision, file: options.file ?? true,
      ...projection, ...derivation, ...grouped, ...members, ...keep }) };
}

/** `derivation` (#5575 I2): the deriver's taint declaration; the page and its edges are stamped from it at publication. */
export async function publishMaintenancePage(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  content: string, options: MaintenancePageOptions): Promise<Record<string, unknown>> {
  const { intent, requestId } = maintenancePageRequest(authority, slug, content, options);
  return submitMaintenance(engine, authority, slug, intent, requestId, options.file, undefined, options.beforeAdmit);
}

/**
 * G6: one run's maintenance pages as one batch. Every page is checked, then every request is admitted in one transaction
 * before any is waited on (#9708: a batch longer than outstandingAdmissionWindow goes in parts of that size, each
 * settled before the next is admitted, so a batch larger than the outstanding-request cap drains instead of being refused), each carrying the batch id, so the owner claims them as one contiguous run and publishes them
 * in groups of up to PAGE_BATCH_GROUP_MAX on Postgres (journal.ts publicationGroupKey: an independent group, one page's
 * failure never cancels another). The batch id is derived from its pages, so a rerun over the same pages and revisions
 * replays the same requests; a caller that names each page's request id passes a `batch` id that a rerun over a different
 * split of the same pages repeats (GBRA-443: a repair window resumed mid-window). An interactive admission waits out a
 * refresh fence like a single write does (admission-retry.ts). Each page settles on its own: its receipt, or the error
 * publishMaintenancePage would throw.
 */
export async function publishMaintenancePages(engine: BrainEngine, authority: MaintenanceAuthority,
  pages: Array<{ slug: string; content: string } & MaintenancePageOptions>, opts: { batch?: string } = {}): Promise<Array<{ receipt: Record<string, unknown> } | { error: unknown }>> {
  if (new Set(pages.map(page => page.slug)).size !== pages.length) throw new TypeError('A maintenance batch publishes each page once.');
  const batch = opts.batch ?? digest(['maintenance-batch-v1', authority.writer.sourceId, pages.map(page => [page.slug, page.expectedRevision, sha256(page.content)])]);
  const window = pages.length > 1 ? await outstandingAdmissionWindow(engine) : 1;
  if (pages.length > window) {
    const parts: Array<{ receipt: Record<string, unknown> } | { error: unknown }> = [];
    for (let at = 0; at < pages.length; at += window) parts.push(...await publishMaintenancePages(engine, authority, pages.slice(at, at + window), { batch }));
    return parts;
  }
  const prepared: Array<{ prior: WriteRequest } | { admission: WriteAdmission } | { error: unknown }> = [];
  for (const page of pages) {
    const { intent, requestId } = maintenancePageRequest(authority, page.slug, page.content, page, batch);
    prepared.push(await prepareMaintenanceAdmission(engine, authority, page.slug, intent, requestId, page.file ?? true).catch(error => ({ error })));
  }
  const fresh = prepared.flatMap(entry => 'admission' in entry ? [entry.admission] : []);
  // One admission transaction, retried on contention as admitWrite is; when it fails, every page it carried fails with it.
  const admitted: WriteRequest[] | { error: unknown } = !fresh.length ? [] : await waitOutRefreshFence(resolveAdmissionOrigin() === 'interactive',
    () => retryWriteAdmission(`maintenance batch ${batch}`, remaining => engine.transaction(async tx => {
      await declareDurablePersistence(tx, `${Math.min(1000, remaining)}ms`, `${remaining}ms`);
      const rows: WriteRequest[] = [];
      for (const admission of fresh) rows.push(await admitWriteInTransaction(tx, admission));
      return rows;
    }), 30_000, error => engine.reconnect({ error }))).catch(error => ({ error }));
  const out: Array<{ receipt: Record<string, unknown> } | { error: unknown }> = [];
  let next = 0;
  for (const entry of prepared) {
    if ('error' in entry) { out.push(entry); continue; }
    if ('admission' in entry && 'error' in admitted) { out.push(admitted); continue; }
    const row = 'prior' in entry ? entry.prior : (admitted as WriteRequest[])[next++]!;
    out.push(await awaitMaintenance(engine, authority, row).then(receipt => ({ receipt }), error => ({ error })));
  }
  return out;
}

/** A maintenance request with its own intent kind, keyed by the intent (a retry replays its receipt). */
export async function submitMaintenanceIntent(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  intent: Record<string, unknown> & { kind: string; expected_revision: string | null }, requestId?: string): Promise<Record<string, unknown>> {
  return submitMaintenance(engine, authority, slug, intent, requestId ?? maintenanceRequestId({ authority: authority.writer, slug, intent }));
}

/**
 * A database-only maintenance request under a caller-chosen request id: a
 * preview-approved item (`gbrain repair extractor-facts`) replays its own id
 * after a crash. No worktree is bound, so no file is staged.
 */
export async function submitDatabaseMaintenanceIntent(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  intent: Record<string, unknown> & { kind: string; expected_revision: string | null }, requestId: string, signal?: AbortSignal,
  beforeAdmit?: (tx: BrainEngine) => Promise<void>): Promise<Record<string, unknown>> {
  return submitMaintenance(engine, authority, slug, intent, requestId, false, signal, beforeAdmit);
}

/** #13086: awaits an already-admitted maintenance request without re-submitting a mutated intent. */
export async function awaitExistingMaintenanceRequest(
  engine: BrainEngine,
  authority: MaintenanceAuthority,
  row: WriteRequest,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  await authorizeStoredRequest(engine, row);
  return awaitMaintenance(engine, authority, row, signal);
}

/** The dream provenance stamp of a maintenance output page's frontmatter (seat null drops a seat an earlier run stamped). */
export function maintenanceStampFrontmatter(frontmatter: Record<string, unknown>, cycleDate: string, rawSource?: string, rawTraceExemptReason?: string,
  seat?: string | null): Record<string, unknown> {
  const firstDate = frontmatter.dream_created_cycle_date || frontmatter.dream_cycle_date || cycleDate;
  const { seat: _staleSeat, ...kept } = frontmatter;
  return { ...(seat === null ? kept : frontmatter), dream_generated: true,
    dream_cycle_date: firstDate, dream_created_cycle_date: firstDate, ...(rawSource ? { raw_source: rawSource } : {}),
    ...(rawTraceExemptReason ? { raw_trace_exempt: true, raw_trace_exempt_reason: rawTraceExemptReason } : {}),
    ...(seat ? { seat } : {}) };
}

/** A maintenance output page's current snapshot, or the refusal stamping a page that disappeared raises. */
export async function stampTarget(engine: BrainEngine, authority: MaintenanceAuthority, slug: string) {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: authority.writer.sourceId });
  if (!snapshot) throw opError('page_not_found', 'A maintenance output page disappeared.',
    `Output page ${slug} in '${authority.writer.sourceId}' no longer exists, so it was not stamped. Confirm with the command in fix, then run maintenance again to regenerate it if it is still wanted.`,
    { fix: readFix('Shows whether the page exists in this source now.', { argv: ['gbrain', 'get', '--source', authority.writer.sourceId, '--', slug] }) });
  return snapshot;
}

/** `derivation` (#5575 I2): the deriver's taint declaration, stamped onto the output page. */
export async function stampMaintenancePage(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  cycleDate: string, rawSource?: string, rawTraceExemptReason?: string, seat?: string | null, derivation?: DerivationDeclaration): Promise<void> {
  const snapshot = await stampTarget(engine, authority, slug);
  const page = { ...snapshot.page, frontmatter: maintenanceStampFrontmatter(snapshot.page.frontmatter, cycleDate, rawSource, rawTraceExemptReason, seat) };
  await publishMaintenancePage(engine, authority, slug, serializePageToMarkdown(page, snapshot.tags), { expectedRevision: snapshot.revision,
    ...(derivation ? { derivation } : {}) });
}

export async function verifyMaintenanceOutputs(engine: BrainEngine, authority: MaintenanceAuthority,
  refs: Array<{ slug: string; source_id: string }>): Promise<number> {
  for (const ref of refs) {
    if (ref.source_id !== authority.writer.sourceId) throw opError('permission_denied', 'A maintenance output belongs to another source.',
      `Output ${ref.slug} is in source '${ref.source_id}', but this maintenance run is authorized only for '${authority.writer.sourceId}'; outputs were not verified. Run maintenance separately per source, and report this to the user if it repeats, since a phase must only emit pages in its own source.`);
    await validateMaintenance(engine, authority, ref.slug);
    const snapshot = await engine.readPageSnapshot(ref.slug, { sourceId: ref.source_id });
    if (!snapshot) throw opError('page_not_found', 'A maintenance output page disappeared.',
      `Output page ${ref.slug} in '${ref.source_id}' no longer exists, so it was not verified. Confirm with the command in fix, then run maintenance again to regenerate it if it is still wanted.`,
      { fix: readFix('Shows whether the page exists in this source now.', { argv: ['gbrain', 'get', '--source', ref.source_id, '--', ref.slug] }) });
    if (authority.binding) await prepareFileTarget(engine, { source_id: ref.source_id, slug: ref.slug,
      worktree_id: authority.binding.worktree_id }, snapshot, serializePageToMarkdown(snapshot.page, snapshot.tags));
  }
  return authority.binding ? refs.length : 0;
}

export interface FactSnapshot { id: number; value: Record<string, unknown>; trust_tier?: string | null; flagged?: boolean; }

/**
 * Which members of a consolidation cluster end, and at which later member's effective time: the first one that says
 * something else. A restatement (the same claim text and typed value said again later) is the value still holding, so it
 * never ends the member before it, and a member with no differing successor stays open. A cluster's typed members already
 * share metric, unit and period, so the value is the typed part that can differ under the same text.
 *
 * GST-4049: a member's effective time is its valid_from, or its save time when it has no event date (`at`). An undated
 * member takes its place in the chain at its save time, but it never ends a dated one: a fact extracted today from an
 * old document carries today's save time, which says nothing about when the dated value stopped holding. Dated members at
 * one instant keep row-id order, as they always have; an undated member is ended only by one strictly after it, since one
 * batch of facts shares a single save time and a close at that instant would expire the fact as it is saved.
 * `origin` is the row's `write_origin`: a guess, or a `remember` that names no origin, ends nothing the user may have
 * said (trust/tier.ts laterRowKeepsFact).
 */
export function consolidationCloses<T>(members: readonly T[],
  claim: (member: T) => { text: string; value: unknown; at: number; dated: boolean; origin?: unknown }): Array<{ member: T; next: T }> {
  const read = (member: T) => { const c = claim(member); return { ...c, key: JSON.stringify([normalizeClaimWhitespace(c.text), c.value == null ? null : Number(c.value)]) }; };
  const chronological = members.map((member, index) => ({ member, index, ...read(member) })).sort((a, b) => a.at - b.at || a.index - b.index);
  return chronological.flatMap((own, i) => {
    const next = chronological.slice(i + 1).find(later => later.key !== own.key && (later.dated || !own.dated) && ((own.dated && later.dated) || later.at > own.at)
      && !laterRowKeepsFact(later.origin, own.origin));
    return next ? [{ member: own.member, next: next.member }] : [];
  });
}

/**
 * GST-4049: when each fact was saved, as Postgres prints it (microseconds kept), for undated members of a chain, and its
 * `write_origin`. Read apart from the fact snapshots, whose digests pending requests carry.
 */
async function factSaves(engine: BrainEngine, sourceId: string, ids: number[]): Promise<Map<number, { created_at: string; write_origin: unknown }>> {
  const rows = await engine.executeRaw<{ id: number; created_at: string; write_origin: unknown }>(
    `SELECT id, to_json(created_at)#>>'{}' AS created_at, write_origin FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[])`, [sourceId, ids]);
  return new Map(rows.map(row => [Number(row.id), row]));
}

/** A fence cell for a chain close: milliseconds kept when present, since a close to the second can end a fact before it began. */
export function fenceCloseInstant(at: string): string {
  const d = new Date(at);
  return d.getUTCMilliseconds() ? d.toISOString() : formatFenceDate(d);
}
interface EvidencePage { slug: string; revision: string; id: number; }

/** Whole fact rows as comparable snapshots; `lock` takes FOR UPDATE inside a transaction. */
export type ReadFactsOriginMode = false | 'target' | 'prospective_target' | 'managed_adoption' | 'consolidation_target';

export async function readFacts(engine: BrainEngine, sourceId: string, ids: number[], lock = false, excludeBlockedOrigin: ReadFactsOriginMode = false, targetSlug?: string): Promise<FactSnapshot[]> {
  if (!ids.length) return [];
  const guarded = excludeBlockedOrigin !== false;
  if (guarded && schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  const runQuery = () => {
    const params: unknown[] = [sourceId, ids];
    let originFilter = '';
    if (excludeBlockedOrigin !== false) {
      if (!targetSlug) throw new Error(`readFacts: ${excludeBlockedOrigin} mode requires targetSlug`);
      params.push(targetSlug);
      const isConsolidation = excludeBlockedOrigin === 'consolidation_target';
      const includeWithdrawn = excludeBlockedOrigin === 'managed_adoption';
      const elig = projectionEligibleSql('facts', 'f', undefined, includeWithdrawn ? { includeWithdrawn: true } : undefined);
      const noReaders = isConsolidation ? ` AND NOT ${readersSourcedFactSql('f')}` : '';
      const targetUnlabelled = isConsolidation
        ? ` AND t.page_readers IS NULL AND NOT ${namesReadersSql('t')} AND t.folder_rule_ids IS NULL AND NOT gbrain_access_pending_covers(t.source_id, t.slug)`
        : '';
      const noFile = isConsolidation ? '' : ` AND NOT ${keptOutOfGitSql('f')}`;
      originFilter = excludeBlockedOrigin === 'prospective_target'
        ? ` AND ${elig}${noFile} AND ${factOriginAllowedOnSlugSql('f', '$3::text', true)}`
        : ` AND ${elig}${noReaders}${noFile} AND EXISTS (SELECT 1 FROM pages t WHERE t.source_id = f.source_id AND t.slug = $3 AND t.deleted_at IS NULL${targetUnlabelled} AND ${factOriginAllowedOnTargetSql('f', 't', isConsolidation ? { requireTargetNonPrivate: true } : undefined)})`;
    }
    return engine.executeRaw<FactSnapshot>(`SELECT f.id,jsonb_build_object(
      'source_id',f.source_id,'entity_slug',f.entity_slug,'source_markdown_slug',f.source_markdown_slug,'row_num',f.row_num,
      'fact',f.fact,'kind',f.kind,'visibility',f.visibility,'notability',f.notability,'context',f.context,
      'valid_from',f.valid_from,'valid_until',f.valid_until,'expired_at',f.expired_at,'superseded_by',f.superseded_by,
      'consolidated_at',f.consolidated_at,'consolidated_into',f.consolidated_into,
      'source',f.source,'source_session',f.source_session,'confidence',f.confidence,
      'claim_metric',f.claim_metric,'claim_value',f.claim_value,'claim_unit',f.claim_unit,'claim_period',f.claim_period,
      'event_type',f.event_type,'dimension',f.dimension,'value',f.value,'dim_status',f.dim_status,'attributed_to',f.attributed_to
    ) AS value,f.trust_tier,${activationSuppressedSql('facts', 'f')} AS flagged FROM facts f
    WHERE f.source_id=$1 AND f.id=ANY($2::bigint[])${originFilter} ORDER BY f.id${lock ? ' FOR UPDATE' : ''}`, params);
  };
  const rows = guarded
    ? await withoutCallerAccess(() => withEngineScope(engine, runQuery))
    : await runQuery();
  return rows.map(row => ({ ...row, id: Number(row.id), flagged: row.flagged === true }));
}

export async function submitMaintenanceConsolidation(engine: BrainEngine, authority: MaintenanceAuthority,
  slug: string, cluster: FactRow[], take: { claim: string; weight: number; source: string; since: string },
  derivation?: DerivationDeclaration): Promise<Record<string, unknown>> {
  const sourceId = authority.writer.sourceId;
  const rawFacts = await readFacts(engine, sourceId, cluster.map(f => f.id));
  if (rawFacts.length !== cluster.length || rawFacts.some(f => f.value.visibility !== 'world' || f.value.expired_at || f.value.consolidated_at)) {
    throw opError('revision_conflict', 'The consolidation facts are no longer eligible.',
      `Facts on ${slug} in '${sourceId}' were expired, consolidated or made private after clustering; nothing was submitted. The next consolidate run re-clusters the current facts.`);
  }
  const pages: EvidencePage[] = [];
  for (const pageSlug of [...new Set([slug, ...rawFacts.map(f => f.value.source_markdown_slug).filter((s): s is string => typeof s === 'string' && !!s)])].sort()) {
    const snapshot = await engine.readPageSnapshot(pageSlug, { sourceId, excludePrivate: true });
    if (!snapshot) throw opError('page_not_found', 'The consolidation evidence page is unavailable.',
      `Evidence page ${pageSlug} in '${sourceId}' was deleted or made private after clustering; nothing was submitted. The next consolidate run re-clusters without it.`);
    pages.push({ slug: pageSlug, revision: snapshot.revision, id: snapshot.page.id });
  }
  const facts = await readFacts(engine, sourceId, cluster.map(f => f.id), false, 'consolidation_target', slug);
  if (facts.length !== cluster.length) {
    throw opError('page_not_found', 'The consolidation evidence page is unavailable.',
      `Evidence behind facts on ${slug} in '${sourceId}' is restricted, deleted, quarantined, or withdrawn; nothing was submitted. The next consolidate run re-clusters without it.`);
  }
  for (const fact of facts) {
    const observed = cluster.find(f => f.id === fact.id)!;
    if (fact.value.fact !== observed.fact || fact.value.entity_slug !== slug || fact.value.confidence !== observed.confidence ||
      fact.value.source !== observed.source || fact.value.source_session !== observed.source_session ||
      (fact.value.valid_from == null ? null : Date.parse(String(fact.value.valid_from))) !== (observed.valid_from?.getTime() ?? null)) {
      throw opError('revision_conflict', 'The consolidation input changed after clustering.',
        `A fact on ${slug} in '${sourceId}' was edited after clustering; nothing was submitted. The next consolidate run re-clusters the current facts.`);
    }
  }
  const target = pages.find(p => p.slug === slug)!;
  const intent = { kind: 'managed_maintenance_consolidate', expected_revision: target.revision, facts, pages, ...take, ...(derivation ? { derivation } : {}) };
  const requestId = maintenanceRequestId({ source: authority.writer.sourceIncarnation, slug, intent });
  return submitMaintenance(engine, authority, slug, intent, requestId);
}

/** One legacy fact the v0.32.2 backfill adopts at a fence position; `hash` pins its whole row at admission. */
export interface FactFenceAssignment { id: number; row_num: number; hash: string }

/**
 * The row hash an adoption or held-move plan pins. `valid_from` and `valid_until` count to the second, the precision a fence
 * cell keeps: the facts reconcile rewrites a new row's sub-second time to its cell's, and a request still pending across
 * that reconcile commits instead of ending revision_conflict beside a second request for the same move (GST-2492).
 */
const SUBSECOND = /\.\d+(?=Z$|[+-]\d\d(?::?\d\d)?$)/;
const toSecond = (time: unknown) => (typeof time === 'string' ? time.replace(SUBSECOND, '') : time);
const pinnedFactHash = (value: Record<string, unknown> | null | undefined) =>
  digest(value ? { ...value, valid_from: toSecond(value.valid_from), valid_until: toSecond(value.valid_until) } : null);

/**
 * v0.32.2 on a managed brain: publish the page with its rendered facts fence
 * and adopt the legacy rows in place, so the canonical projection matches
 * them by (source, page, row_num) instead of inserting duplicates.
 */
const MALFORMED_ADOPTION = 'A fact adoption assigns one fact or fence position twice.';
/**
 * The fact-fence adoption planner's revision, part of every adoption intent
 * and so of its request identity: bump it when the planner or the publisher's
 * read-back check changes, and every held-back page gets a fresh attempt.
 */
export const FACT_FENCE_PLANNER = 2;
/**
 * GST-2492: the same publication moves facts held on memory/unattributed (a strict source's facts for an entity that had
 * no page) into their entity page's fence: the rows keep their ids and move in place, and their holding rows are struck.
 */
export const HELD_FACT_MOVE = 'managed_maintenance_move_held_fact';
/** A struck (withdrawn) held row that leaves its holding page with its entity's live rows (GST-2492). */
export type HeldDrop = { row_num: number; entity: string; claim: string };
/** How long a refused adoption is held back; the owner that refused it may since have restarted onto code that adopts it. */
const ADOPTION_REFUSAL_HOLD_MS = 24 * 60 * 60 * 1000;

/** The refusals a fact-fence adoption gets again for the same inputs (#6650). */
function deterministicAdoptionRefusal(prior: Pick<WriteRequest, 'error_code' | 'error_message'>): boolean {
  return prior.error_code === 'fence_unrenderable' || (prior.error_code === 'invalid_params' && prior.error_message === MALFORMED_ADOPTION);
}

/** What `planFactFenceAdoption` decided: submit (or replay) `requestId`, or skip because this build already refused these inputs. */
export type FactFenceAdoptionPlan =
  | { kind: 'submit'; requestId: string; intent: Record<string, unknown>; facts: FactSnapshot[] }
  | { kind: 'suppressed'; prior: WriteRequest };

/**
 * Choose the request for one page's adoption. A pending or committed receipt
 * for the same inputs is replayed. After a terminal refusal the same inputs
 * get a fresh attempt identity (a drifted file, a conflict), except a
 * deterministic refusal of the same intent (same planner revision) in the
 * last day: retrying it would only mint another identical failed request
 * every cycle, so the page waits a day or a planner change.
 */
export async function planFactFenceAdoption(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  options: { content: string; expectedRevision: string; assignments: Array<{ id: number; row_num: number }>; move?: { note: string; from_entity?: string; from_slug?: string; drop?: readonly HeldDrop[]; to_database?: true } }): Promise<FactFenceAdoptionPlan> {
  const current = await readFacts(engine, authority.writer.sourceId, options.assignments.map(a => a.id));
  const facts: FactFenceAssignment[] = options.assignments.map(a => ({ ...a, hash: pinnedFactHash(current.find(f => f.id === a.id)?.value) }));
  const intent = { kind: options.move ? HELD_FACT_MOVE : 'managed_maintenance_adopt_fact_fence', expected_revision: options.expectedRevision,
    source_incarnation: authority.writer.sourceIncarnation, content: options.content, facts, planner: FACT_FENCE_PLANNER,
    ...(options.move ? { note: options.move.note, ...(options.move.from_entity ? { from_entity: options.move.from_entity } : {}),
      ...(options.move.from_slug ? { from_slug: options.move.from_slug } : {}), ...(options.move.drop?.length ? { drop: options.move.drop } : {}), ...(options.move.to_database ? { to_database: true } : {}) } : {}) };
  for (let attempt = 0; ; attempt++) {
    const requestId = maintenanceRequestId({ authority: authority.writer, slug, intent, ...(attempt ? { attempt } : {}) });
    const prior = await getWriteRequest(engine, authority.writer.principal, requestId);
    if (!prior || prior.state === 'committed' || !isTerminal(prior)) return { kind: 'submit', requestId, intent, facts: current };
    if (prior.state === 'failed' && deterministicAdoptionRefusal(prior)
      && Date.now() - new Date(prior.completed_at ?? prior.updated_at).getTime() < ADOPTION_REFUSAL_HOLD_MS) {
      return { kind: 'suppressed', prior };
    }
  }
}

/**
 * GST-2492: the struck held rows of an entity with no live row left on holding page `from`, removed from it (and its saved
 * versions) once a rule narrows the entity below that page's readers. The request id is returned before the wait.
 */
export function planHeldRowDrop(authority: MaintenanceAuthority, from: string, revision: string, drop: readonly HeldDrop[]) {
  const intent = { kind: HELD_FACT_MOVE, expected_revision: revision, source_incarnation: authority.writer.sourceIncarnation, facts: [], drop,
    note: 'moved', planner: FACT_FENCE_PLANNER, ...(from === UNATTRIBUTED_MEMORY_SLUG ? {} : { from_slug: from }) };
  return { intent, requestId: maintenanceRequestId({ authority: authority.writer, slug: from, intent }) };
}

export async function submitPlannedFactFenceAdoption(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  plan: Extract<FactFenceAdoptionPlan, { kind: 'submit' }>, file: boolean): Promise<Record<string, unknown>> {
  return submitMaintenance(engine, authority, slug, plan.intent, plan.requestId, file);
}

export async function submitFactFenceAdoption(engine: BrainEngine, authority: MaintenanceAuthority, slug: string,
  options: { content: string; expectedRevision: string; assignments: Array<{ id: number; row_num: number }>; file: boolean }): Promise<Record<string, unknown>> {
  const plan = await planFactFenceAdoption(engine, authority, slug, options);
  if (plan.kind === 'suppressed') {
    throw opError('fence_unrenderable', 'The same fact-fence adoption was already refused.',
      `Fact-fence adoption request ${plan.prior.request_id} for ${slug} was refused with ${plan.prior.error_code} for the same inputs in the last day, so it was not submitted again; nothing changed. It is retried once a day has passed, or right away by a gbrain build whose adoption planner changed.`,
      { fix: receiptFix(plan.prior) });
  }
  return submitPlannedFactFenceAdoption(engine, authority, slug, plan, options.file);
}

const READ_BACK_TEXT: Record<NonNullable<ReturnType<typeof fenceCellReadBackProblem>>, string> = {
  row_missing: 'the row is missing from the rendered fence', struck: 'it reads back struck', empty: 'it reads back empty',
  visibility: 'its visibility differs', text: 'its text differs by more than whitespace',
};

/**
 * `clock` (#6278): the claim's phase clock; the adoption's await boundaries (read facts, parse, occupied rows, the page) name
 * their step, and its preparation reads of `facts` run bounded by the remaining budget (`boundedReads`).
 */
async function prepareFactFenceAdoption(unbounded: BrainEngine, row: WriteRequest, config: GBrainConfig, clock?: ClaimPhaseClock): Promise<PreparedMutation> {
  refuseRuleFactTarget(row.slug);
  const engine = boundedReads(unbounded, clock);
  const p = row.intent!;
  const facts = p.facts as FactFenceAssignment[];
  const held = p.kind === HELD_FACT_MOVE;
  if (p.source_incarnation !== row.source_incarnation) throw opError('source_changed', 'The fact adoption source changed.',
    `Source ${row.source_id} was replaced after fact-fence adoption request ${row.request_id} for ${row.slug} was accepted, so nothing was published. Read the receipt with gbrain write-request -- ${row.request_id}; the next fact backfill run plans against the current source.`,
    { fix: receiptFix(row) });
  if (new Set(facts.map(f => f.id)).size !== facts.length || new Set(facts.map(f => f.row_num)).size !== facts.length) {
    throw opError('invalid_params', MALFORMED_ADOPTION,
      `Fact-fence adoption request ${row.request_id} for ${row.slug} in ${row.source_id} was refused before publication; nothing changed. The plan itself is malformed, so report the request ID to the user rather than running the same backfill again.`,
      { fix: receiptFix(row) });
  }
  // The holding page a held row moves off (`from_slug`, memory/unattributed when absent), and the struck rows of the
  // entity that leave it with the live ones (GST-2492): withdrawn, so they are removed rather than moved.
  const fromSlug = held && typeof p.from_slug === 'string' && isHoldingSlug(p.from_slug) ? p.from_slug : UNATTRIBUTED_MEMORY_SLUG;
  const drop = held && Array.isArray(p.drop) ? p.drop as HeldDrop[] : [];
  const scrubbing = (keys: Array<{ entity: string; claim: string }>, after: PreparedMutation['afterEffects']) => async (tx: BrainEngine, outcome: Record<string, unknown>) => {
    await after?.(tx, outcome);
    const edited = await heldRowsInVersions(tx, row.source_id, fromSlug, [...keys, ...drop], true);
    outcome.held_versions_edited = { slug: fromSlug, moved_to: facts.length ? row.slug : null, fact_ids: facts.map(f => f.id), rows: edited.rows, versions: edited.versions,
      ...(drop.length ? { struck_rows: drop.length } : {}), ...(edited.segmented ? { segmented_versions_not_edited: edited.segmented } : {}) };
  };
  const unhold = (tx: BrainEngine) => tx.executeRaw('UPDATE facts SET row_num=NULL WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num=ANY($3::int[]) AND expired_at IS NOT NULL',
    [row.source_id, fromSlug, drop.map(d => d.row_num)]);
  if (held && !facts.length) {
    const page = await prepareFenceRowRetirement(unbounded, { ...row, intent: { kind: 'managed_maintenance_page' } }, config, fromSlug,
      { note: 'moved', rowNum: [], validUntil: null, drop });
    if (!page) throw opError('revision_conflict', 'The struck held rows already left their holding page.',
      `The struck rows of request ${row.request_id} are no longer on ${fromSlug} in ${row.source_id}; nothing was written. The next maintenance run plans from the current page.`, { fix: receiptFix(row) });
    return { ...page.mutation, afterEffects: scrubbing([], page.mutation.afterEffects), apply: async (tx, preimage) => { await unhold(tx); return page.mutation.apply(tx, preimage); } };
  }
  enterClaimStep(clock, 'adoption_parse_fence');
  // A held row of a page a connector writes takes no row there: it leaves the holding page and stays in the database.
  const toDatabase = held && p.to_database === true;
  const fence = new Map(toDatabase ? [] : parseFactsFenceFor(p.content as string, { slug: row.slug }).facts.map(f => [f.rowNum, f]));
  // GST-2492 PR 2 (gbrain repair facts-home): a database-only fact with no entity, or whose entity has no page, is adopted
  // onto a holding page; its cell must name the fact's entity (none for a fact with no entity), so the projection keeps it.
  // A held move onto a holding page (a held row whose entity a folder rule now covers) keeps its entity the same way.
  const holdingAdoption = isHoldingSlug(row.slug);
  // A held row keyed by a bare name (`from_entity`) moves to the page that name resolved to, and is re-keyed to it.
  const fromEntity = held && typeof p.from_entity === 'string' ? p.from_entity : null;
  const ownsRow = (value: Record<string, unknown>, rowNum: number) => holdingAdoption
    ? (fence.get(rowNum)?.entity ?? null) === (value.entity_slug === row.slug ? null : value.entity_slug ?? null)
    : value.entity_slug === (fromEntity ?? row.slug);
  // `lock` is the publication transaction's re-check: the claim's clock stamps only the preparation's reads.
  const check = async (db: BrainEngine, lock: boolean) => {
    if (!lock) enterClaimStep(clock, 'adoption_read_facts', undefined, 'db');
    const current = await readFacts(db, row.source_id, facts.map(f => f.id), lock, held ? 'target' : 'managed_adoption', row.slug);
    if (toDatabase !== await isConnectorPage(db, row.source_id, row.slug)) throw opError('revision_conflict', 'The page these facts are about changed its writer.',
      `Whether a connector writes ${row.slug} in ${row.source_id} changed before request ${row.request_id} published; nothing was written. The next maintenance run plans from the current page.`, { fix: receiptFix(row) });
    for (const assignment of facts) {
      const fact = current.find(f => f.id === assignment.id);
      if (!fact || pinnedFactHash(fact.value) !== assignment.hash || !ownsRow(fact.value, assignment.row_num) || fact.value.expired_at !== null
        || (held ? fact.value.source_markdown_slug !== fromSlug || fact.value.row_num === null : fact.value.row_num !== null)) {
        throw opError('revision_conflict', 'A legacy fact changed, was already adopted or moved to another owner before adoption.',
          `A legacy fact on ${row.slug} in ${row.source_id} changed before fact-fence adoption request ${row.request_id} published; nothing was written. The next fact backfill run re-reads the facts and plans a fresh request.`,
          { fix: receiptFix(row) });
      }
      // #6278: the fence codec trims and folds line endings, so the cell is
      // compared with the legacy text modulo that whitespace; the cell's text
      // is what the projection expects and is written back on apply.
      const problem = toDatabase ? null : fenceCellReadBackProblem(fence.get(assignment.row_num), { fact: String(fact.value.fact), visibility: String(fact.value.visibility) });
      if (problem) {
        throw opError('fence_unrenderable', 'The adopted fence row does not render its legacy fact.',
          `Fact-fence adoption request ${row.request_id} for ${row.slug} in ${row.source_id} was refused before publication; nothing changed. Fence row ${assignment.row_num} does not read back as legacy fact ${assignment.id} (${READ_BACK_TEXT[problem]}). This is a gbrain planning defect, not caller input: report the request ID with the gbrain version; the legacy fact stays active and searchable and nothing is lost.`,
          { fix: receiptFix(row) });
      }
    }
    if (toDatabase) return current;
    if (!lock) enterClaimStep(clock, 'adoption_occupied_rows', undefined, 'db');
    const occupied = await db.executeRaw(`SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2
      AND row_num=ANY($3::integer[])${lock ? ' FOR UPDATE' : ''}`, [row.source_id, row.slug, facts.map(f => f.row_num)]);
    if (occupied.length) throw opError('revision_conflict', 'An adopted fence position is already owned by another fact.',
      `Another fact took a fence row on ${row.slug} in ${row.source_id} before adoption request ${row.request_id} published; nothing was written. The next fact backfill run plans from the current fence.`,
      { fix: receiptFix(row) });
    return current;
  };
  const checkedFacts = await check(engine, false);
  const pendingNums: number[] = [];
  let pendingTier: TrustTier | null = null;
  let pendingUnconfirmed = false;
  for (const assignment of facts) {
    const snap = checkedFacts.find(f => f.id === assignment.id);
    if (snap && isTrustTier(snap.trust_tier) && snap.trust_tier !== 'user_confirmed') {
      pendingNums.push(assignment.row_num);
      pendingTier = pendingTier ? minTrust(pendingTier, snap.trust_tier) : snap.trust_tier;
      if (snap.flagged === true) pendingUnconfirmed = true;
    }
  }
  const pageRow = { ...row, intent: { kind: 'managed_maintenance_page', content: p.content, expected_revision: p.expected_revision } };
  const preparePage = () => preparePageMutation(unbounded, pageRow, config, undefined, undefined, { clock });
  const prepared: PreparedMutation = toDatabase ? { observedRevision: p.expected_revision as string, databaseOnlyReason: 'connector_page', apply: async () => ({ database_only: true }) }
    : pendingNums.length && pendingTier
    ? await withPendingFenceRows({ sourceId: row.source_id, slug: row.slug, rowNums: pendingNums, tier: pendingTier, unconfirmed: pendingUnconfirmed }, preparePage)
    : await preparePage();
  const holding = held ? await prepareFenceRowRetirement(unbounded, pageRow, config, fromSlug, { note: String(p.note), remove: p.note === 'moved',
    rowNum: (await readFacts(engine, row.source_id, facts.map(f => f.id))).map(f => Number(f.value.row_num)), validUntil: null, drop }) : null;
  // GST-2492 (A2): a row removed from its holding page (it moved where not every reader of that page can read) leaves the
  // page's saved versions too, in this transaction; the receipt records which rows, how many versions and where they went.
  const afterEffects = held && p.note === 'moved'
    ? scrubbing(facts.map(f => ({ entity: holdingAdoption ? fence.get(f.row_num)!.entity ?? '' : fromEntity ?? row.slug,
      claim: fence.get(f.row_num)?.claim ?? String(checkedFacts.find(c => c.id === f.id)!.value.fact) })), prepared.afterEffects)
    : prepared.afterEffects;
  return { ...prepared, ...(afterEffects ? { afterEffects } : {}), ...(holding ? { companions: [holding] } : {}), validate: async tx => { await prepared.validate?.(tx); await check(tx, true); }, apply: async tx => {
    // Runs ahead of the page import and its canonical projection, so the
    // projection's expiry pass and insertFacts see the adopted positions.
    // The fence cell's parsed text is written back with the row number: the
    // projection expires any row whose (row_num, fact, visibility) differs from
    // its fence row and inserts a new one, which would lose the legacy id.
    const adopted = toDatabase ? await tx.executeRaw(`UPDATE facts SET entity_slug=$2,source_markdown_slug=NULL,row_num=NULL
      WHERE source_id=$1 AND id=ANY($3::int[]) AND source_markdown_slug=$4 RETURNING id`, [row.source_id, row.slug, facts.map(f => f.id), fromSlug])
      : await tx.executeRaw(`UPDATE facts f SET row_num=a.row_num,source_markdown_slug=$2,fact=a.fact${held && !holdingAdoption ? ',entity_slug=$2' : ''}
      FROM jsonb_to_recordset($3::text::jsonb) AS a(id integer,row_num integer,fact text)
      WHERE f.source_id=$1 AND f.id=a.id AND ${held ? 'f.source_markdown_slug=$4' : 'f.row_num IS NULL'} RETURNING f.id`,
    [row.source_id, row.slug, JSON.stringify(facts.map(({ id, row_num }) => ({ id, row_num, fact: fence.get(row_num)!.claim }))), ...(held ? [fromSlug] : [])]);
    if (adopted.length !== facts.length) throw opError('revision_conflict', 'A legacy fact was adopted by another run.',
      `Another run adopted a legacy fact on ${row.slug} in ${row.source_id} while request ${row.request_id} was publishing, so its transaction rolled back. Read the receipt with gbrain write-request -- ${row.request_id} for the final state before planning any new adoption.`,
      { fix: receiptFix(row) });
    if (held) noteBelief({ kind: 'transferred', fromSlug, table: 'facts', ids: facts.map(f => f.id) });
    if (drop.length) await unhold(tx);
    const outcome = await prepared.apply(tx);
    return { ...outcome, facts_adopted: facts.length };
  } };
}

/**
 * #5575 I2: a maintenance intent that carries a derivation declaration
 * publishes at the declared tier (never above agent_written), lowers its
 * derived row when the publication changed no content column, and records
 * the complete input edges (ENG-7). A consolidation's or a think take's takes
 * fence edit keeps the entity page's tier (page-prepare's fence-edit rule);
 * the take row it wrote (`take_id`) is the derived row.
 * #7918: a declaration that is present but unreadable publishes at `unknown`
 * (fail closed) with no input edges. #7917: a page the publication lowered
 * files a `lower_page` proposal the owner sees in `gbrain trust review`.
 */
export async function prepareMaintenanceMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig, clock?: ClaimPhaseClock): Promise<PreparedMutation> {
  const preparedKind = await prepareMaintenanceKind(engine, row, config, clock);
  const recheckUnbound = !row.worktree_id
    && (row.authority.databaseOnlyReason === 'connector_database' || row.authority.databaseOnlyReason === 'no_repo_configured');
  const prepared: PreparedMutation = recheckUnbound ? { ...preparedKind, validate: async tx => {
    await preparedKind.validate?.(tx);
    if (await getWorktreeBinding(tx, row.source_id, null)) {
      throw opError('source_changed',
        row.authority.databaseOnlyReason === 'connector_database'
          ? 'The connector source gained a canonical owner after maintenance preflight.'
          : 'The source gained a canonical owner after maintenance preflight.',
        'Rerun the maintenance command.');
    }
  } } : preparedKind;
  const trust = derivationWriteTrust(row.intent);
  if (!trust) return prepared;
  const declaration = readDerivationDeclaration(row.intent?.derivation);
  const takeWrite = row.intent?.kind === 'managed_maintenance_consolidate' || row.intent?.kind === THINK_TAKE_INTENT;
  return { ...prepared, trust, apply: async (tx, preimage) => {
    const snapshot = takeWrite ? null : await tx.readPageSnapshot(row.slug, { sourceId: row.source_id });
    const prior = snapshot ? { tier: await storedPageTier(tx, row.source_id, row.slug), revision: snapshot.revision } : null;
    const outcome = await prepared.apply(tx, preimage);
    const [derived] = takeWrite ? (outcome.take_id ? [{ table: 'takes' as const, id: Number(outcome.take_id) }] : [])
      : (await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [row.source_id, row.slug]))
        .map(page => ({ table: 'pages' as const, id: Number(page.id) }));
    if (derived) {
      const lowered = await lowerToDerivedTier(tx, derived.table, [derived.id], trust);
      if (declaration) await recordTaintEdges(tx, { ...derived, sourceId: row.source_id }, declaration.inputs);
      // GST-2518: a publication whose labels were kept already filed its proposal with them; a second record would withdraw them.
      if (lowered.length && prior?.tier && !outcome.privacy_labels_kept) await recordAgentPageLowering(tx, row, { tier: prior.tier, revision: prior.revision });
    }
    return outcome;
  } };
}

/** `clock` (#6278): the claim's phase clock, threaded to the page and adoption preparers' step boundaries. */
async function prepareMaintenanceKind(engine: BrainEngine, row: WriteRequest, config: GBrainConfig, clock?: ClaimPhaseClock): Promise<PreparedMutation> {
  if (row.authority.remote) throw trustedCliRequired('Remote maintenance publication is not supported.');
  enterClaimStep(clock, 'maintenance_dispatch');
  if (row.intent?.kind === 'managed_maintenance_restore_extractor_facts') return (await import('../repair/extractor-facts.ts')).prepareExtractorFactsRestore(engine, row);
  if (row.intent?.kind === 'managed_maintenance_restore_unwithdrawn_facts') return (await import('../repair/unwithdrawn-facts.ts')).prepareUnwithdrawnFactsRestore(engine, row);
  if (row.intent?.kind === 'managed_maintenance_expire_purged_page_facts') return (await import('../repair/purged-page-facts.ts')).preparePurgedPageFactsExpiry(engine, row);
  if (row.intent?.kind === 'managed_maintenance_expire_captured_facts') return (await import('../repair/captured-facts.ts')).prepareCapturedFactsExpiry(engine, row);
  if (row.intent?.kind === 'managed_maintenance_agent_session_facts') return (await import('../repair/agent-session-facts.ts')).prepareAgentSessionFactsWrite(engine, row);
  if (row.intent?.kind === 'managed_maintenance_restore_redacted_facts') return (await import('../repair/redacted-facts.ts')).prepareRedactedFactsRestore(engine, row);
  if (row.intent?.kind === 'managed_maintenance_tighten_fact_visibility') return (await import('../repair/visibility.ts')).prepareFactVisibilityTighten(engine, row);
  if (row.intent?.kind === 'managed_maintenance_open_fact_visibility') return (await import('../repair/open-facts.ts')).prepareOpenFactsIntent(engine, row);
  if (row.intent?.kind === 'managed_maintenance_conversation_label_retire') return (await import('../repair/conversation-labels.ts')).prepareConversationLabelRetirement(engine, row);
  if (row.intent?.kind === 'managed_maintenance_conversation_run') return (await import('../repair/conversation-run.ts')).prepareConversationRunStep(engine, row, config, clock);
  if (row.intent?.kind === 'managed_maintenance_people_move') return (await import('../people/moves.ts')).preparePeopleMove(engine, row);
  if (row.intent?.kind === 'managed_maintenance_conversation_relink') return (await import('../facts/conversation-relink.ts')).prepareConversationRelink(engine, row);
  if (row.intent?.kind === 'managed_maintenance_identity_backfill') return (await import('../identity/speaker-backfill.ts')).prepareIdentityBackfill(engine, row);
  if (row.intent?.kind === 'managed_maintenance_owner_relink') return (await import('../facts/owner-relink.ts')).prepareOwnerRelink(engine, row);
  if (row.intent?.kind === 'managed_maintenance_owner_move') return (await import('../facts/owner-relink.ts')).prepareOwnerMove(engine, row);
  if (row.intent?.kind === 'managed_maintenance_conversation_facts') return (await import('../facts/conversation-publication.ts')).prepareConversationFactsPublication(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_fence_facts') return (await import('../cycle/extract-facts.ts')).prepareFenceFactsReconcile(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_deleted_page_facts_expire') return (await import('../cycle/extract-facts.ts')).prepareDeletedPageFactsExpiry(engine, row);
  if (row.intent?.kind === 'managed_maintenance_takes_reextract') return (await import('../cycle/extract-takes.ts')).prepareTakesReextract(engine, row);
  if (row.intent?.kind === 'managed_maintenance_take_reproject') return (await import('../repair/take-supersession.ts')).prepareTakeReprojection(engine, row);
  if (row.intent?.kind === THINK_TAKE_INTENT) {
    const prepared = await prepareTakesMutation(engine, { ...row, operation: 'takes_add', intent: { ...row.intent, kind: 'take' } }, config, undefined, derivationWriteTrust(row.intent));
    return { ...prepared, apply: async (tx, preimage) => {
      const outcome = await prepared.apply(tx, preimage);
      if (outcome.row_num === undefined) return outcome;
      const [take] = await tx.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=$2', [row.page_id, outcome.row_num]);
      return take ? { ...outcome, take_id: Number(take.id) } : outcome;
    } };
  }
  if (row.intent?.kind === 'managed_maintenance_timeline_extract') return (await import('../../commands/extract-timeline-db.ts')).prepareTimelineExtract(engine, row);
  if (row.intent?.kind === 'managed_maintenance_meeting_timeline') return (await import('../extract-timeline-from-meetings.ts')).prepareMeetingTimeline(engine, row);
  if (row.intent?.kind === 'managed_maintenance_page') {
    const page = await preparePageMutation(engine, row.intent.expected_revision === null
      ? { ...row, intent: { ...row.intent, expected_revision: undefined } } : row, config, undefined, undefined, { clock });
    // GST-2521: keep_trust is the owner's label door, which also raises the page's label guard.
    const kept: PreparedMutation = row.intent.keep_trust === true ? { ...page, apply: (tx, preimage) => withTrustKeep(tx, ['pages'], async () => {
      const outcome = await page.apply(tx, preimage);
      await raisePageLabelGuard(tx, row.source_id, row.slug);
      return outcome;
    }) } : page;
    // #8194: only the owner's label door (keep_trust) may name fence rows `gbrain repair open-facts` opens in place.
    const prepared = row.intent.keep_trust === true && row.intent.open_facts !== undefined
      ? (await import('../repair/open-facts.ts')).openFactsPublication(row, kept) : kept;
    const projection = row.intent.event_projection as MaintenanceEventProjection | undefined;
    if (!projection) return prepared;
    // #5523: the event page and its depth-page timeline row commit together in
    // the coordinator's source-scoped transaction; a missing depth page
    // projects nothing, exactly like the legacy writer.
    return { ...prepared, additionalPageKeys: [...prepared.additionalPageKeys ?? [],
      { sourceId: row.source_id, slug: projection.depth_slug }], apply: async tx => {
      const outcome = await prepared.apply(tx);
      const { projected } = await tx.upsertEventProjection({ depthSlug: projection.depth_slug, eventSlug: row.slug,
        date: projection.date, summary: projection.summary, sourceId: row.source_id });
      return { ...outcome, event_projected: projected };
    } };
  }
  if (row.intent?.kind === 'managed_maintenance_adopt_fact_fence' || row.intent?.kind === 'managed_maintenance_move_held_fact') return prepareFactFenceAdoption(engine, row, config, clock);
  if (row.intent?.kind === 'managed_maintenance_phantom_merge') return (await import('../cycle/phantom-redirect-managed.ts')).preparePhantomMerge(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_restore_kept_page') return (await import('./kept-restore.ts')).prepareKeptRestore(row);
  if (row.intent?.kind === 'managed_maintenance_concept_purge') return (await import('./concept-rebuild.ts')).prepareConceptPurge(engine, row, config, clock);
  if (row.intent?.kind === 'managed_maintenance_phantom_delete') return (await import('../cycle/phantom-redirect-managed.ts')).preparePhantomDelete(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_chronicle_event' || row.intent?.kind === 'managed_maintenance_chronicle_retire') {
    return (await import('../chronicle/publish.ts')).prepareChronicleMutation(engine, row, config);
  }
  if (row.intent?.kind === 'managed_maintenance_retire_stale_atoms') return (await import('../repair/stale-atoms.ts')).prepareStaleAtomRetirement(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_restore_reextract_atom') return (await import('../repair/atoms-restore.ts')).prepareAtomRestore(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_restore_hidden_derived_page') return (await import('../repair/hidden-derived-pages.ts')).prepareHiddenDerivedPageRestore(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_retire_ghost_page') return (await import('../repair/ghost-pages.ts')).prepareGhostPageRetirement(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_page_move') return (await import('./page-move.ts')).preparePageMove(engine, row);
  if (row.intent?.kind === 'managed_maintenance_page_move_cleanup') return (await import('./page-move.ts')).preparePageMoveCleanup(engine, row);
  if (row.intent?.kind === 'managed_maintenance_file_drift_remove') return (await import('../repair/file-drift.ts')).prepareDriftFileRemoval(engine, row);
  if (row.intent?.kind === 'managed_maintenance_file_drift_detach') return (await import('../repair/file-drift.ts')).prepareDriftDetach(engine, row);
  if (row.intent?.kind === 'managed_maintenance_merge_legacy_twin') return (await import('../repair/legacy-twins.ts')).prepareLegacyTwinMerge(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_resolve_origin_twin') return (await import('../repair/origin-twins.ts')).prepareOriginTwinResolve(engine, row, config);
  if (row.intent?.kind === 'managed_maintenance_fold_moved_page') return (await import('../repair/moved-pages.ts')).prepareMovedPageFold(engine, row, config);
  if (row.intent?.kind !== 'managed_maintenance_consolidate') throw opError('invalid_params', 'Unsupported maintenance request.',
    `Request ${row.request_id} for ${row.slug} in ${row.source_id} carries a maintenance kind this gbrain version does not publish (likely queued by a newer release); nothing changed. Upgrade gbrain on the brain host, and read the receipt before submitting anything new.`,
    { fix: receiptFix(row) });
  const p = row.intent;
  const facts = p.facts as FactSnapshot[];
  const pages = p.pages as EvidencePage[];
  // GST-4049: an undated fact takes its place in the chain at its save time, which never changes. Ties stay dated-only: a
  // batch shares one save time, and consolidationCloses never ends an undated fact at its own instant.
  const saves = await factSaves(engine, row.source_id, facts.map(f => f.id));
  const eventAt = (f: FactSnapshot) => (f.value.valid_from != null ? String(f.value.valid_from) : saves.get(f.id)?.created_at);
  if (sameInstantTies(facts.filter(f => f.value.valid_from != null).map(f => ({ id: f.id, at: Date.parse(String(f.value.valid_from)), metric: (f.value.claim_metric as string | null) ?? null,
    unit: (f.value.claim_unit as string | null) ?? null, period: (f.value.claim_period as string | null) ?? null }))).length) {
    return { observedRevision: p.expected_revision as string, noop: true, apply: async () => ({ status: 'skipped', reason: 'same_instant_typed_claims', noop: true,
      facts_consolidated: 0, takes_written: 0 }) };
  }
  const [existing] = await engine.executeRaw<{ id: number; row_num: number; active: boolean; resolved_at: unknown }>(
    "SELECT id,row_num,active,resolved_at FROM takes WHERE page_id=$1 AND claim=$2 AND kind='fact' AND holder='self' AND (active OR NOT COALESCE(write_origin ? 'taken_back', false)) ORDER BY id LIMIT 1", [row.page_id, p.claim]);
  if (existing && (!existing.active || existing.resolved_at)) {
    return { observedRevision: p.expected_revision as string, noop: true, validate: async tx => {
      const [current] = await tx.executeRaw<{ active: boolean; resolved_at: unknown }>(
        'SELECT active,resolved_at FROM takes WHERE id=$1 AND page_id=$2', [existing.id, row.page_id]);
      if (!current || current.active && !current.resolved_at) throw opError('revision_conflict', 'The retired take changed during preparation.',
        `The take for this consolidation on ${row.slug} in ${row.source_id} was reactivated while request ${row.request_id} was being prepared; nothing was written. The next consolidate run re-reads the take.`,
        { fix: receiptFix(row) });
    }, apply: async () => ({ status: 'skipped', reason: 'retired_take', noop: true,
      facts_consolidated: 0, takes_written: 0, take_id: Number(existing.id) }) };
  }
  // The chain closes each fact at its successor's effective time, never later than an expiry it already carries (a
  // `remember --ttl` date is never extended). A fenced fact is closed in its fence row, published with the take on this
  // page, and its row derives from that cell; an unfenced fact has no fence row and is closed in the database. A fenced
  // fact whose fence is on another page stays open: this publication does not write that file.
  const closes = consolidationCloses(facts.filter(f => eventAt(f) !== undefined).sort((a, b) => a.id - b.id), f => ({ text: String(f.value.fact),
    value: f.value.claim_value, at: Date.parse(eventAt(f)!), dated: f.value.valid_from != null, origin: saves.get(f.id)?.write_origin }))
    .map(({ member, next }) => {
      const successor = eventAt(next)!;
      const expiry = member.value.valid_until == null ? null : String(member.value.valid_until);
      return { fact: member, until: expiry !== null && Date.parse(expiry) <= Date.parse(successor) ? expiry : successor };
    });
  const fenceCloses = new Map(closes.filter(c => c.fact.value.row_num !== null && c.fact.value.source_markdown_slug === row.slug)
    .map(c => [Number(c.fact.value.row_num), c]));
  const databaseCloses = closes.filter(c => c.fact.value.row_num === null);
  let closedRows: ParsedFact[] = [];
  const closeInFence = (body: string): string => {
    if (!fenceCloses.size) return body;
    const fence = parseFactsFence(body);
    for (const [rowNum, { fact }] of fenceCloses) {
      if (!fenceRewriteWarnings(fence).length && !fenceCellReadBackProblem(fence.facts.find(f => f.rowNum === rowNum), { fact: String(fact.value.fact), visibility: String(fact.value.visibility) })) continue;
      throw opError('revision_conflict', 'A consolidated fact does not match its fence row.',
        `Fact ${fact.id} on ${row.slug} in ${row.source_id} does not read back from fence row ${rowNum}, so consolidation request ${row.request_id} could not close it in the page and wrote nothing. The next extract_facts run reconciles the fence, and the next consolidate run re-clusters the current facts.`,
        { fix: receiptFix(row) });
    }
    const rows = fence.facts.map(f => fenceCloses.has(f.rowNum) ? { ...f, validUntil: fenceCloseInstant(fenceCloses.get(f.rowNum)!.until) } : f);
    closedRows = rows.filter(f => fenceCloses.has(f.rowNum));
    return replaceOrInsertFactsFence(body, renderFactsTable(rows));
  };
  const prepared = await prepareTakesMutation(engine, { ...row, operation: existing ? 'takes_update' : 'takes_add',
      intent: existing ? { source: p.source, row_num: Number(existing.row_num), expected_revision: p.expected_revision }
        : { ...p, kind: 'fact', holder: 'self' } }, config, closeInFence);
  return { ...prepared, additionalPageKeys: pages.map(page => ({ sourceId: row.source_id, slug: page.slug })),
    validate: async tx => {
      await prepared.validate?.(tx);
      const current = await readFacts(tx, row.source_id, facts.map(f => f.id), true, 'consolidation_target', row.slug);
      if (digest(current) !== digest(facts) || current.some(f => f.value.visibility !== 'world' || f.value.expired_at || f.value.consolidated_at ||
        f.value.valid_until && Date.parse(String(f.value.valid_until)) <= Date.now())) {
        throw opError('revision_conflict', 'The consolidation evidence changed.',
          `Facts behind consolidation request ${row.request_id} on ${row.slug} in ${row.source_id} changed or expired before it published; nothing was written. The next consolidate run re-clusters the current facts.`,
          { fix: receiptFix(row) });
      }
      const expectedSlugs = new Set([row.slug, ...current.map(f => f.value.source_markdown_slug).filter((s): s is string => typeof s === 'string' && !!s)]);
      for (const page of pages) {
        const snap = expectedSlugs.has(page.slug)
          ? await tx.readPageSnapshot(page.slug, { sourceId: row.source_id, excludePrivate: true })
          : null;
        if (!snap || snap.page.id !== page.id || snap.revision !== page.revision) {
          throw opError('revision_conflict', 'A consolidation evidence page changed.',
            `Evidence page ${page.slug} in ${row.source_id} changed while consolidation request ${row.request_id} was being prepared; nothing was written. The next consolidate run re-clusters from the current pages.`,
            { fix: receiptFix(row) });
        }
      }
    }, apply: async tx => {
      const outcome = await prepared.apply(tx);
      const [take] = await tx.executeRaw<{ id: number }>(
        "SELECT id FROM takes WHERE page_id=$1 AND claim=$2 AND kind='fact' AND holder='self' AND (active OR NOT COALESCE(write_origin ? 'taken_back', false)) ORDER BY id LIMIT 1", [row.page_id, p.claim]);
      if (!take) throw opError('storage_error', 'The consolidated take did not commit.',
        `Consolidation request ${row.request_id} on ${row.slug} in ${row.source_id} did not find its take inside the publication transaction, so the transaction rolled back. Read the receipt with gbrain write-request -- ${row.request_id} and check the owner with gbrain sources writer status --source ${row.source_id} --json before any new consolidation.`,
        { fix: receiptFix(row) });
      const before = await factPreimages(tx, row.source_id, facts.map(f => f.id));
      for (const fact of facts) await tx.consolidateFact(fact.id, take.id);
      for (const { fact, until } of databaseCloses) {
        await tx.executeRaw('UPDATE facts SET valid_until=LEAST(valid_until,$1::timestamptz) WHERE source_id=$2 AND id=$3', [until, row.source_id, fact.id]);
      }
      const derived = extractFactsFromFenceText(closedRows, row.slug, row.source_id);
      for (const [i, cell] of closedRows.entries()) {
        await tx.executeRaw('UPDATE facts SET valid_until=$1::timestamptz WHERE source_id=$2 AND id=$3 AND row_num=$4 AND source_markdown_slug=$5',
          [derived[i].valid_until, row.source_id, fenceCloses.get(cell.rowNum)!.fact.id, cell.rowNum, row.slug]);
      }
      await recordConsolidationGeneration(tx, row.source_id, row.slug, before);
      return { ...outcome, noop: false, facts_consolidated: facts.length, takes_written: existing ? 0 : 1, take_id: Number(take.id) };
    } };
}
