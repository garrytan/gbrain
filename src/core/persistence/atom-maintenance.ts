import { readFileSync } from 'node:fs';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import { acceptedPendingReceipt } from './accepted-pending.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { authorizeStoredRequest, authorizeWrite, submissionAuthority } from './authority.ts';
import { currentVerifiedLocalWriter, hostIdFor, registerLocalWriter } from './identity.ts';
import { admitWriteInTransaction, getWriteRequest, receiptFor } from './journal.ts';
import { digest, requireUuid, sha256 } from './digest.ts';
import { getWorktreeBinding, MANAGED_WRITER_PROBE_WAIT_MS, managedPersistenceEnabled, probeWorktreeWriter, type WorktreeBinding } from './ownership.ts';
import { foreignCheckout } from './git-durability-policy.ts';
import { isConnectorSourceKind } from './connector-identity.ts';
import { preparePageMutation } from './page-prepare.ts';
import { assertPersistenceAccepting, waitForWrite, writeResponse } from './service.ts';
import { MaintenanceWriteWait } from './maintenance-wait.ts';
import { STORAGE_ROLE } from '../storage-manifest/door.ts';
import type { PreparedMutation } from './coordinator.ts';
import type { WriteAuthority, WriteRequest } from './model.ts';
import type { WriteReceipt } from './types.ts';
import { MAX_DETERMINISTIC_FAILURES, renamedFromSql, sameInstant, withdrawnQuoteAtomCandidates, writeAtomPageState, type AtomPageInput } from '../cycle/extract-atoms-page-state.ts';
import { effectiveVisibility, withFolderRestricted } from '../search/private-visibility.ts';
import { storedPageTier } from '../trust/page-write.ts';
import { declareDerivation, deriveTrust, lowerToDerivedTier, recordTaintEdges } from '../trust/taint.ts';
import { stampDerivedRetirement, type DerivedRetiredBy } from './derived-retirement-hold.ts';
import type { GenerationKey, HeldReason, InputState } from '../generations/contract.ts';
import { atomGenerationAdapter, atomOwnerKey, atomPagePin, hasRetirableAtomCandidate, type AtomGenerationContext } from '../generations/adapters/atoms.ts';
import { markdownItem, pageIdentityHash } from '../generations/adapters/page.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { assertMemberPending, GENERATION_ACTIVATE_SLUG, listPendingMembers, memberRequestId, planManagedGeneration,
  recordActivation, settleIneligiblePendingRetire, settleMember, type ActivationIntent } from '../generations/managed.ts';
import { generationFenced, generationKeyLock, liveConflict, lockGeneration } from '../generations/publish.ts';
import { readAtomAutoRetireEligible } from '../engine-sql/derived-generations.ts';
import { lockGenerationKey } from '../engine-sql/fence-holds.ts';
import { clearHeldGenerationRow } from '../engine-sql/generation-holds.ts';
import { PageSourceMissingError } from '../page-state/guards.ts';
import {
  assertManagedAtomOwned, extractMarkdownVisibility, extractorOwnedAtomSql,
  heldAtomPrivacyLabels, isPreservableExistingAtom, ownerPrivacyGuardTier, persistAtomGuardLowering,
  preserveAtomMarkdownMetadata, readTranscriptGenerationOwnership, resolveHeldRequestedVisibility,
  supersedeWithdrawnLabelsOnlyProposal,
} from './atom-preservation.ts';

export interface AtomOrigin {
  kind: 'page' | 'transcript';
  locator: string;
  contentHash: string;
  textHash: string;
  pageId: number | null;
  revision: string | null;
  visibility: 'private' | 'world';
  generation?: number;
  /** #6503: the model read only the first `partialInputChars` characters; the batch records a partial disposition, not a completion. */
  partialInputChars?: number;
  /** GST-4061: the newest world withdrawal of the page's claims when the input was read; a later one is a new input. */
  withdrawnAt?: string;
  /** GST-4061: when the page's content was read; its completed scan is stamped at it, so a withdrawal during the model call counts. */
  readAt?: string;
  /** GST-4135: the digest of the complete model input, kept on the completion so an unchanged input is not extracted again. */
  inputSha256?: string;
}
export interface ManagedAtomSession {
  sourceId: string;
  incarnation: string;
  authority: WriteAuthority;
  binding: WorktreeBinding | null;
  /** Physical worktree binding observed at session preflight (may be non-null when `binding` is null for database-only modes). */
  observedBinding?: WorktreeBinding | null;
  config: GBrainConfig;
  /** #5854: the publish wait of the job this session runs in (a drain attempt shares one across its batches). */
  wait: MaintenanceWriteWait;
  retry?: AtomClaim & { checkpointKey: string; rows: WriteRequest[]; origin: AtomOrigin };
  /** #6325: the automatic attempt each failed drain key resumes under, claimed against that key's failed checkpoint. */
  attempts?: Map<string, AtomClaim>;
}
/** The run key a batch is admitted under and, for a retry, the checkpoint it advances (compare-and-set). */
interface AtomClaim { runKey: string; checkpointKey?: string; expectedCheckpoint?: unknown }
/** One `managed-atoms` checkpoint row. `attempts` counts completed failures of its content; `held` marks the bound; `partial` the input cap a cut item was read under (#6503). */
interface AtomCheckpoint { requestId?: string; failure?: string; attempts?: number; held?: boolean; partial?: number }
export type AtomResume = 'run' | 'done' | 'held';
export interface AtomIntent extends Record<string, unknown> {
  kind: 'managed_atom_page' | 'managed_atom_delete' | 'managed_atom_complete';
  runKey: string;
  origin: AtomOrigin;
  expected_revision?: string;
  content?: string;
  children?: string[];
  links?: LinkBatchInput[];
  failure?: string;
  checkpointKey?: string;
  expectedCheckpoint?: unknown;
  /** GBRA-161 PR 1b: the generation activation this member belongs to (absent on a batch admitted before the ledger). */
  activationId?: string;
  /** A page member: create (a new identity, admitted before the activation) or overwrite (after it, pending on it). */
  phase?: 'create' | 'overwrite';
  /** #13265: the member belongs to an operator's release, whose create never overwrites a page saved since it was planned. */
  release?: boolean;
  /** A retirement member's stamp (extractor or stale-atoms); requireEvidence enforces lock-time eligibility. */
  retiredBy?: DerivedRetiredBy;
  requireEvidence?: boolean;
  /** The generation key the batch publishes, so a retry republishes under the same key. */
  generationKey?: GenerationKey;
  /** Retained live generation key when a non-empty extraction took the unchanged branch without a new activation. */
  retainedGenerationKey?: GenerationKey;
  /** #10922: replacement activation/key+origin required before a non-private rename retirement commits. */
  replacementActivationId?: string;
  replacementGenerationKey?: GenerationKey;
  replacementOrigin?: AtomOrigin;
  /** #7514: a hold completion records the strike count it holds at instead of counting one more failure. */
  attempts?: number;
  /** Raw derived visibility before pre-preservation when a guarded visibility widening was held. */
  requested_visibility?: string;
  /** Held generation identity cleared atomically inside managed_atom_complete for unchanged releases. */
  releaseHold?: { key: GenerationKey; holdId: string };
}

const ownerStatusFix = (sourceId: string): Action => readFix(
  `Shows source ${sourceId}'s canonical owner, its state and any write in flight, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
const receiptFix = (requestId: string): Action => readFix(
  'Reads the atom request\'s durable receipt: its state, outcome and error, read-only.',
  { argv: ['gbrain', 'write-request', '--', requestId] });
const drainFix = (sourceId: string): Action => ({
  argv: ['gbrain', 'dream', '--drain', '--source', sourceId, '--json'], consent: ['paid'], actor: 'agent', requires_exclusive: false,
  why: `Re-reads source ${sourceId}'s current content and extracts its atom backlog under a new run; extraction calls the configured LLM.`,
});
const pageFix = (sourceId: string, slug: string): Action => readFix(
  `Shows which page holds ${slug} in source ${sourceId} now, with its type and revision.`,
  { argv: ['gbrain', 'get', '--source', sourceId, '--', slug] });

/**
 * The managed atom write target of a source and the owner refusal its session raises (null when it can run).
 * An unbound connector source is database-only by design (connector_database), like its connector sync:
 * its local_path is the connector's state directory, not a canonical checkout.
 */
async function atomOwnerTarget(engine: BrainEngine, sourceId: string, source: { local_path: string | null; kind: string | null }) {
  const binding = await getWorktreeBinding(engine, sourceId);
  const root = source.local_path || (sourceId === 'default' ? await engine.getConfig('sync.repo_path') : null);
  const writeThrough = !/^(false|0|off|no)$/i.test(await engine.getConfig('sync.write_through') ?? 'true');
  const connectorDatabase = writeThrough && !binding && isConnectorSourceKind(source.kind);
  const refusal = writeThrough && root && !binding && !connectorDatabase ? 'Atom maintenance requires the configured canonical owner.'
    : writeThrough && binding && (binding.owner_host_id !== hostIdFor(engine) || binding.state !== 'active' || !binding.local_path)
      ? 'The canonical atom owner is unavailable; no extraction was started.' : null;
  return { binding, writeThrough, connectorDatabase, refusal };
}

/** #5856: the owner refusal a managed atom drain of this source would hit in its session preflight, or null (always null when unmanaged). */
export async function atomDrainOwnerRefusal(engine: BrainEngine, sourceId: string): Promise<string | null> {
  if (!(await managedPersistenceEnabled(engine))) return null;
  const [source] = await engine.executeRaw<{ local_path: string | null; kind: string | null }>(
    "SELECT local_path,config->>'kind' AS kind FROM sources WHERE id=$1", [sourceId]);
  return source ? (await atomOwnerTarget(engine, sourceId, source)).refusal : null;
}

export async function managedAtomSession(engine: BrainEngine, sourceId: string, retry?: { requestId: string; retryId: string },
  wait: MaintenanceWriteWait = new MaintenanceWriteWait(), signal?: AbortSignal): Promise<ManagedAtomSession | null> {
  if (!(await managedPersistenceEnabled(engine))) return null;
  assertPersistenceAccepting(engine);
  const caller = currentSubmissionAuthority();
  if (caller && caller.kind !== 'application' || currentVerifiedLocalWriter()?.remote) {
    throw opError('permission_denied', 'Atom extraction cannot mutate a managed brain through an untrusted caller; a trusted local, source-wide writer is required.',
      `Run atom extraction for source ${sourceId} from the gbrain CLI in a terminal on the brain host; MCP and delegated callers cannot publish atoms. Nothing was extracted.`,
      { reason: 'trusted_cli_required', fix: { ...drainFix(sourceId), actor: 'user',
        user_message: 'Atom extraction has to run from a terminal on the machine that hosts this brain. Please run the command shown there; it calls the configured LLM.' } });
  }
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT incarnation,archived,local_path,config->>'kind' AS kind FROM sources WHERE id=$1", [sourceId]);
  if (!source || source.archived) throw opError('source_changed', 'The atom source is unavailable.',
    `Source ${sourceId} is missing or archived, so no atoms were extracted. Check the registered sources and run extraction against an active one (or restore ${sourceId} first).`,
    { fix: readFix('Lists the registered sources with their archived state, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  if (!currentVerifiedLocalWriter()) await registerLocalWriter(engine, 'cli');
  const authority = await submissionAuthority({ engine, remote: false, sourceId } as OperationContext,
    'submit_job', sourceId, source.incarnation, '__managed_atom_complete__');
  if (authority.slugPrefixes || authority.restrictedNamespace || authority.delegated) {
    throw opError('permission_denied', 'Atom maintenance requires a source-wide grant.',
      `This host's CLI writer registration is limited to slug prefixes, a restricted namespace or a delegation, so it cannot publish atoms across source ${sourceId}. Review the registration; widening it is the user's decision.`,
      { fix: readFix('Shows the CLI writer registrations and their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  }
  await authorizeWrite(engine, authority, 'put_page', 'atoms/preflight');
  await authorizeWrite(engine, authority, 'delete_page', 'atoms/preflight');
  const { binding, writeThrough, connectorDatabase, refusal } = await atomOwnerTarget(engine, sourceId, source);
  if (refusal) throw opError('owner_unavailable', refusal,
    `No extraction was started for source ${sourceId}. Check its canonical owner: run atom extraction on the host that owns the checkout, or have the user claim the checkout on this host with gbrain sources writer claim.`,
    { fix: ownerStatusFix(sourceId) });
  // GST-3743: a checkout nothing on this host commits (foreignCheckout) gets no atom file and no atom file removal.
  const foreign = writeThrough && await foreignCheckout(engine, sourceId, binding);
  if (writeThrough && binding && !foreign) {
    if (!await probeWorktreeWriter(binding, engine, wait.probeMs(MANAGED_WRITER_PROBE_WAIT_MS), signal)) throw opError('writer_lock_unavailable', 'The canonical atom writer is busy; no extraction was started.',
      `Another write holds source ${sourceId}'s canonical writer. Nothing was started, so run the atom drain again once the owner status shows it idle.`,
      { fix: ownerStatusFix(sourceId) });
  }
  if (!writeThrough) authority.databaseOnlyReason = 'disabled_by_config';
  else if (connectorDatabase) authority.databaseOnlyReason = 'connector_database';
  else if (!binding) authority.databaseOnlyReason = 'no_repo_configured';
  else if (foreign) authority.databaseOnlyReason = 'foreign_checkout';
  const session: ManagedAtomSession = { sourceId, incarnation: source.incarnation, authority, binding: writeThrough && !foreign ? binding : null, observedBinding: binding, config: { engine: engine.kind } as GBrainConfig, wait };
  if (retry) {
    if (!retry.retryId || retry.retryId.length > 128) throw opError('invalid_params', 'A bounded explicit atom retry identity is required.',
      `Submit the atom retry for request ${retry.requestId} as an extract-atoms-drain job; the job supplies its own bounded retry identity. Nothing was started.`,
      { fix: { argv: ['gbrain', 'jobs', 'submit', 'extract-atoms-drain', '--params', JSON.stringify({ sourceId, retryRequestId: retry.requestId })],
        consent: ['paid'], actor: 'agent', requires_exclusive: false,
        why: 'Queues one reviewed retry of the retained atom batch; extraction calls the configured LLM.' } });
    const prior = await getWriteRequest(engine, authority.principal, requireUuid(retry.requestId));
    if (!prior || prior.operation !== 'submit_job' || prior.source_id !== sourceId || prior.source_incarnation !== source.incarnation) {
      throw opError('not_found', 'No retained atom batch belongs to this writer, source and request.',
        `Request ${retry.requestId} is not an atom batch this CLI writer accepted for source ${sourceId}. Read the receipt to see which operation and source it belongs to; nothing was retried.`,
        { fix: receiptFix(retry.requestId) });
    }
    await authorizeStoredRequest(engine, prior);
    if (prior.compacted && !prior.intent) expiredAtomReceipt(prior);
    if (!String(prior.intent?.kind).startsWith('managed_atom_')) throw opError('not_found', 'No retained atom batch belongs to this writer, source and request.',
      `Request ${retry.requestId} in source ${sourceId} is a ${prior.operation} request, not an atom batch, so atom retry does not apply. Read its receipt instead; nothing was retried.`,
      { fix: receiptFix(retry.requestId) });
    const p = prior.intent as AtomIntent;
    const rows = await atomBatchRows(engine, session, p.runKey);
    for (let i = 0; i < rows.length; i++) {
      await authorizeStoredRequest(engine, rows[i]);
      if (['queued', 'running', 'recovering'].includes(rows[i].state)) rows[i] = session.wait.observe(await waitForWrite(engine, rows[i], session.config, session.wait.ms()));
      if (['queued', 'running', 'recovering'].includes(rows[i].state)) writeResponse(rows[i]);
    }
    const expired = rows.find(row => row.compacted && !row.intent);
    if (expired) expiredAtomReceipt(expired);
    if (!rows.some(row => row.state !== 'committed' || row.outcome?.failure)) throw opError('invalid_params', 'This atom batch already completed successfully.',
      `Every request in atom batch ${retry.requestId} for source ${sourceId} committed without a failure, so there is nothing to retry. Its receipt shows the outcome; new content is extracted by the regular atom drain.`,
      { fix: receiptFix(retry.requestId) });
    const checkpointKey = p.checkpointKey ?? p.runKey;
    const [checkpoint] = await engine.executeRaw<{ completed_keys: unknown }>("SELECT completed_keys FROM op_checkpoints WHERE op='managed-atoms' AND fingerprint=$1", [checkpointKey]);
    session.retry = { runKey: digest([checkpointKey, prior.id, retry.retryId]), checkpointKey,
      expectedCheckpoint: checkpoint?.completed_keys ?? null, rows, origin: p.origin };
  }
  return session;
}

export async function readAtomOrigin(engine: BrainEngine, session: ManagedAtomSession,
  item: { kind: 'page'; slug: string; content: string; contentHash: string; readAt?: string } | { kind: 'transcript'; filePath: string; content: string; contentHash: string }): Promise<AtomOrigin> {
  if (item.kind === 'transcript') {
    if (sha256(readFileSync(item.filePath)) !== sha256(item.content)) throw opError('source_changed', 'The atom transcript changed before extraction.',
      `The transcript was edited while source ${session.sourceId}'s atom extraction read it; nothing was extracted from it. Run the drain again to extract the current file.`,
      { fix: drainFix(session.sourceId) });
    return { kind: item.kind, locator: item.filePath, contentHash: item.contentHash, textHash: sha256(item.content), pageId: null, revision: null,
      visibility: effectiveVisibility({ kind: 'transcript' }) };
  }
  const snapshot = await engine.readPageSnapshot(item.slug, { sourceId: session.sourceId });
  if (!snapshot || snapshot.sourceIncarnation !== session.incarnation || snapshot.page.content_hash !== item.contentHash || snapshot.page.compiled_truth !== item.content) {
    throw opError('revision_conflict', 'The atom input changed before extraction.',
      `Page ${item.slug} in source ${session.sourceId} changed while its atoms were being prepared; nothing was extracted from it. Run the drain again to extract the current revision.`,
      { fix: drainFix(session.sourceId) });
  }
  const generation = await atomGeneration(engine, snapshot.page.id, item.contentHash);
  const [withdrawn] = await engine.executeRaw<{ at: string | null }>(
    `SELECT to_json(max(withdrawn_at))#>>'{}' AS at FROM fact_withdrawals WHERE source_id=$1 AND visibility='world' AND subject IN ('*', $2)
       AND ($3::timestamptz IS NULL OR withdrawn_at <= $3::timestamptz)`, [session.sourceId, item.slug, item.readAt ?? null]);
  return { kind: item.kind, locator: item.slug, contentHash: item.contentHash, textHash: sha256(item.content), pageId: snapshot.page.id,
    revision: snapshot.revision, visibility: effectiveVisibility({ kind: 'page', page: await withFolderRestricted(engine, snapshot.page) }), ...(generation > 0 ? { generation } : {}),
    ...(withdrawn?.at ? { withdrawnAt: withdrawn.at } : {}), ...(item.readAt ? { readAt: item.readAt } : {}) };
}

export const ATOM_GENERATION_OP = 'managed-atoms-generation';
export const ATOM_RETIRED_BY_REEXTRACT = 'managed-reextract';

/**
 * The generation a page's content keys on: the content a retirement kept (the extraction that retired) keeps
 * the generation its accepted batch already used, so that batch stays resumable; every other content moves on.
 */
async function atomGeneration(engine: BrainEngine, pageId: number, contentHash: string): Promise<number> {
  const [row] = await engine.executeRaw<{ generation: string | null; keep: string | null; keep_generation: string | null }>(
    `SELECT completed_keys->0->>'generation' AS generation, completed_keys->0->>'keep' AS keep, completed_keys->0->>'keep_generation' AS keep_generation
       FROM op_checkpoints WHERE op='${ATOM_GENERATION_OP}' AND fingerprint=$1`, [String(pageId)]);
  if (!row) return 0;
  return Number((row.keep !== null && row.keep === contentHash ? row.keep_generation : row.generation) ?? 0);
}

/**
 * Retiring an origin page's atoms invalidates its earlier completed extractions: the generation
 * changes the run key of every other content, so a retained receipt is not replayed, and discovery
 * offers the page again. `keepContentHash` (the extraction that retired) keeps its key and its state.
 */
export async function bumpAtomGeneration(tx: BrainEngine, sourceId: string, incarnation: string, pageId: number, keepContentHash: string | null): Promise<void> {
  const kept = keepContentHash === null ? null : await atomGeneration(tx, pageId, keepContentHash);
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
      VALUES('${ATOM_GENERATION_OP}',$1,jsonb_build_array(jsonb_build_object('generation',1,'keep',$2::text,'keep_generation',$3::integer)))
    ON CONFLICT(op,fingerprint) DO UPDATE SET updated_at=now(), completed_keys=jsonb_build_array(jsonb_build_object('generation',
      COALESCE((op_checkpoints.completed_keys->0->>'generation')::integer,0)+1,'keep',$2::text,'keep_generation',$3::integer))`,
  [String(pageId), keepContentHash, kept]);
  await tx.executeRaw('DELETE FROM extract_atoms_page_state WHERE source_incarnation=$1::uuid AND page_id=$2 AND content_hash IS DISTINCT FROM $3::text',
    [incarnation, pageId, keepContentHash]);
  await tx.executeRaw(`DELETE FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'=$1
    AND completed_keys->0->>'kind'='page' AND completed_keys->0->>'pageId'=$2 AND completed_keys->0->>'contentHash' IS DISTINCT FROM $3::text`,
  [sourceId, String(pageId), keepContentHash]);
}

/**
 * The atom input a run key covers. Revision and visibility are left out, so a
 * revision-only source change (a tag, a timeline row) is the same input for
 * the drain and for an explicit retry (#5699). GST-4061: a world withdrawal of the page's claims changes its canonical
 * body without changing its hash, so the newest one is part of the input (only when there is one: older keys stay).
 */
function atomInput(session: ManagedAtomSession, origin: AtomOrigin): unknown[] {
  // #6503: a cut item's run is keyed by the cap it was read under, so a raised cap is a new run (the partial checkpoint is released first).
  return ['managed-atoms-v1', session.incarnation, origin.kind, origin.locator, origin.pageId, origin.contentHash,
    ...(origin.partialInputChars ? ['partial', origin.partialInputChars] : []), ...(origin.withdrawnAt ? ['withdrawn', origin.withdrawnAt] : [])];
}

/** A retirement's regeneration generation enters the drain's key above 0, so earlier receipts are not replayed. */
function atomInputKey(session: ManagedAtomSession, origin: AtomOrigin): string {
  return digest([...atomInput(session, origin), ...(origin.generation ? [origin.generation] : [])]);
}

/**
 * The retry check adds the extracted text's hash: a transcript retry reads the current file under the retained content hash.
 * It leaves the generation out: a retirement the reviewed batch itself committed must not invalidate its own retry.
 */
export function atomRetryInputKey(session: ManagedAtomSession, origin: AtomOrigin): string {
  return digest([digest(atomInput(session, origin)), origin.textHash]);
}

function atomClaim(session: ManagedAtomSession, origin: AtomOrigin): AtomClaim {
  if (session.retry) {
    if (atomRetryInputKey(session, session.retry.origin) !== atomRetryInputKey(session, origin)) throw opError('source_changed', 'The atom retry input no longer matches its accepted source snapshot.',
      `${origin.kind === 'page' ? `Page ${origin.locator}` : 'The transcript'} in source ${session.sourceId} changed after the reviewed atom batch was accepted, so the retry cannot replay it. Nothing was retried; the regular drain extracts the current content as a new run.`,
      { fix: drainFix(session.sourceId) });
    return session.retry;
  }
  const key = drainKey(session, origin);
  return session.attempts?.get(key) ?? { runKey: key };
}

function drainKey(session: ManagedAtomSession, origin: AtomOrigin): string {
  // A database-only connector run is its own run: once an owner claims the source, the owner's
  // run extracts again instead of replaying the batch the claim refused (claiming keeps the incarnation).
  const key = atomInputKey(session, origin);
  return session.authority.databaseOnlyReason === 'connector_database' ? digest([key, 'connector_database']) : key;
}

function atomRequestId(key: string, slug: string): string {
  const hex = digest([key, slug]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The input pin an origin was read at, as the atom adapter reads it under the activation's locks. */
export function atomOriginPin(origin: AtomOrigin): string {
  return origin.kind === 'page'
    ? atomPagePin(origin.contentHash, origin.pageId !== null && origin.revision ? { pageId: origin.pageId, revision: origin.revision } : undefined)
    : origin.textHash;
}
const originInput = (origin: AtomOrigin, content: string | null) => ({ pin: atomOriginPin(origin), size: Buffer.byteLength(content ?? '') });

export interface ManagedAtomGeneration {
  key: GenerationKey;
  /** The origin text the model read (its size is the input size the floor scales by). */
  content: string | null;
  context?: AtomGenerationContext;
  runId?: string;
  /** A transcript key's current file. */
  locator?: string | null;
  approved?: { retire: string[]; retiredBy: DerivedRetiredBy; expect?: Record<string, string>; requireEvidence?: boolean };
  /** An operator release of the held row this result matches (gbrain repair generations --mode release-held). */
  release?: { holdId: string; reason: HeldReason };
  /** #13086: preserves partial-generation semantics when releasing a held partial atom generation. */
  partial?: boolean;
  /** GST-4061: the live generation the caller's decision was read from; another one refuses (generation_fenced). */
  expectedGeneration?: number;
  /** #10922: non-private rename retirement binds to the new slug's replacement activation or live generation. */
  replacement?: { activationId?: string; generationKey?: GenerationKey; origin: AtomOrigin };
  input?: InputState | null; writeOriginEvidenceKeys?: readonly string[]; retireExpect?: Readonly<Record<string, string>>; minFloorBase?: number;
}

export type ManagedAtomPublication =
  | { state: 'held'; reason: string; holdId: string; receipts: WriteReceipt[]; heldOwned?: number }
  | { state: 'admitted' | 'unchanged'; receipts: WriteReceipt[]; activationId?: string; retired: string[]; protected?: string[]; edited?: string[]; mismatched?: string[] };

/** GBRA-161 PR 1b: publishes one origin's atoms as a managed generation (create -> activate -> overwrite/retire -> complete). */
export async function publishManagedAtomGeneration(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin,
  atoms: Array<{ slug: string; content: string; links: LinkBatchInput[]; requestedVisibility?: string }>, generation: ManagedAtomGeneration): Promise<ManagedAtomPublication> {
  const originTrust = atoms.length
    ? (await deriveTrust(engine, origin.kind === 'page' && origin.pageId !== null ? [{ table: 'pages', id: origin.pageId }] : [], { channel: 'derive:atoms' })).trust
    : undefined;
  const transcriptOwnership = origin.kind === 'transcript' && atoms.length
    ? await readTranscriptGenerationOwnership(engine, generation.key, undefined, atoms.map(a => a.slug)) : undefined;
  const preparedAtoms: Array<{ slug: string; content: string; links: LinkBatchInput[]; requestedVisibility?: string }> = [];
  for (const atom of atoms) {
    const snapshot = await engine.readPageSnapshot(atom.slug, { sourceId: session.sourceId, includeDeleted: true });
    await assertManagedAtomOwned(engine, session.sourceId, atom.slug, snapshot, origin, generation.key, undefined, transcriptOwnership);
    if (isPreservableExistingAtom(snapshot)) {
      const rawVis = atom.requestedVisibility ?? extractMarkdownVisibility(atom.content);
      const guardTier = await ownerPrivacyGuardTier(engine, session.sourceId, snapshot!.page, originTrust, { managed: true });
      const content = preserveAtomMarkdownMetadata(atom.content, snapshot!.page.frontmatter, { guardedPrivate: guardTier !== null });
      const heldVis = guardTier !== null && heldAtomPrivacyLabels(rawVis, snapshot!.page.frontmatter, guardTier) ? rawVis : undefined;
      preparedAtoms.push({ ...atom, content, ...(heldVis ? { requestedVisibility: heldVis } : {}) });
    } else {
      preparedAtoms.push(atom);
    }
  }
  // #13086: when releasing a held partial atom generation without a recorded truncation cap, use conservative lower bound 1 so cap-raise re-extraction rediscovers the page.
  const effectiveOrigin: AtomOrigin = generation.partial === true && !origin.partialInputChars
    ? { ...origin, partialInputChars: 1 }
    : origin;
  const context: AtomGenerationContext = { ...generation.context, ...(effectiveOrigin.kind === 'transcript' ? { locator: effectiveOrigin.locator, verifyFile: true } : {}) };
  const claim = atomClaim(session, effectiveOrigin);
  const plan = await planManagedGeneration(engine, atomGenerationAdapter, { key: generation.key, items: preparedAtoms.map(atom => markdownItem(atom.slug, atom.content)),
    input: generation.input !== undefined ? generation.input : (generation.approved ? undefined : originInput(effectiveOrigin, generation.content)), partial: Boolean(effectiveOrigin.partialInputChars), context, runId: generation.runId,
    approved: generation.approved, release: generation.release, expectedGeneration: generation.expectedGeneration, writeOriginEvidenceKeys: generation.writeOriginEvidenceKeys, retireExpect: generation.retireExpect, minFloorBase: generation.minFloorBase },
    { retiredBy: ATOM_RETIRED_BY_REEXTRACT, scope: generation.approved ? null : claim.runKey, locator: generation.locator ?? (effectiveOrigin.kind === 'transcript' ? effectiveOrigin.locator : null) });
  if (plan.kind === 'held') return { state: 'held', reason: plan.outcome.reason, holdId: plan.outcome.holdId, receipts: [], heldOwned: typeof plan.outcome.context.owned === 'number' ? plan.outcome.context.owned : undefined };
  if (plan.kind === 'unchanged') {
    const unchangedRunKey = generation.release ? digest(['managed-atoms-release-unchanged', generation.key.sourceId, generation.key.ownerKey, generation.release.holdId]) : undefined;
    const releaseHold = generation.release && !generation.approved ? { key: generation.key, holdId: generation.release.holdId } : undefined;
    const receipts = generation.approved || plan.mismatched?.length ? [] : await publishManagedAtoms(engine, session, effectiveOrigin, [], undefined, undefined, undefined, preparedAtoms.length > 0 ? generation.key : undefined, unchangedRunKey, releaseHold);
    return { state: 'unchanged', receipts, retired: [], protected: plan.protectedKeys, edited: plan.edited, ...(plan.mismatched?.length ? { mismatched: plan.mismatched } : {}) };
  }
  // #9079: releases, approved retirements, and mismatched retries keep their own runKey off claim.runKey so resume never stalls.
  const runKey = generation.approved ? digest(['managed-atoms-approved', plan.intent.activationId])
    : generation.release ? digest(['managed-atoms-release', plan.intent.activationId])
    : plan.mismatched?.length ? digest(['managed-atoms-mismatched', plan.intent.activationId]) : claim.runKey;
  const advance = !generation.approved && claim.checkpointKey ? { checkpointKey: claim.checkpointKey, expectedCheckpoint: claim.expectedCheckpoint ?? null } : {};
  const { activationId } = plan.intent;
  const bySlug = new Map(preparedAtoms.map(atom => [atom.slug, atom]));
  type Admission = { slug: string; pageId: number | null; requestId: string; intent: Record<string, unknown>; child: boolean };
  const inputs: Admission[] = [];
  const later: Admission[] = [];
  for (const member of plan.members) {
    await authorizeWrite(engine, session.authority, member.action === 'retire' ? 'delete_page' : 'put_page', member.slug);
    const snapshot = await engine.readPageSnapshot(member.slug, { sourceId: session.sourceId, includeDeleted: true });
    const requestId = memberRequestId(activationId, member.slug, member.action);
    const shared = { runKey, origin: effectiveOrigin, activationId, generationKey: generation.key, ...(generation.release ? { release: true } : {}), ...advance };
    if (member.action === 'retire') {
      if (!snapshot || snapshot.page.deleted_at || isSegmentedPage(snapshot.page) || (member.before && pageIdentityHash({ ...snapshot.page, tags: snapshot.tags }) !== member.before)) throw opError('page_identity_changed', 'An atom the generation retires changed before admission.', `Atom ${member.slug} in source ${session.sourceId} changed after the generation was planned; nothing was admitted. Run the producer again.`, { fix: pageFix(session.sourceId, member.slug) });
      later.push({ slug: member.slug, pageId: snapshot.page.id, requestId, child: true, intent: { kind: 'managed_atom_delete', ...shared,
        expected_revision: snapshot.revision, retiredBy: plan.intent.retiredBy, ...(!generation.approved || generation.approved.requireEvidence ? { requireEvidence: true } : {}),
        ...(generation.replacement?.activationId ? { replacementActivationId: generation.replacement.activationId } : {}),
        ...(generation.replacement?.generationKey ? { replacementGenerationKey: generation.replacement.generationKey } : {}),
        ...(generation.replacement?.origin ? { replacementOrigin: generation.replacement.origin } : {}) } });
      continue;
    }
    const atom = bySlug.get(member.slug)!;
    if (generation.release && member.action === 'create' && snapshot && !snapshot.page.deleted_at) throw liveConflict(generation.key, [member.slug]);
    await assertManagedAtomOwned(engine, session.sourceId, member.slug, snapshot, origin, generation.key, undefined, transcriptOwnership);
    const memberContent = member.item?.content ?? atom.content;
    const reqVis = resolveHeldRequestedVisibility(atom.requestedVisibility, atom.content, memberContent);
    const entry: Admission = { slug: member.slug, pageId: snapshot?.page.id ?? null, requestId, child: true, intent: { kind: 'managed_atom_page', ...shared, phase: member.action,
      ...(snapshot ? { expected_revision: snapshot.revision } : {}), content: memberContent, links: atom.links,
      ...(reqVis ? { requested_visibility: reqVis } : {}) } };
    (member.action === 'create' ? inputs : later).push(entry);
  }
  const activation: ActivationIntent = { ...plan.intent, runKey };
  inputs.push({ slug: GENERATION_ACTIVATE_SLUG, pageId: null, requestId: activationId, child: false, intent: activation });
  inputs.push(...later);
  const rows = await engine.transaction(async tx => {
    await recordActivation(tx, plan.intent);
    const children: string[] = [];
    const accepted: WriteRequest[] = [];
    const complete: Admission[] = generation.approved || plan.mismatched?.length ? [] : [{ slug: '__managed_atom_complete__', pageId: null, requestId: atomRequestId(runKey, '__managed_atom_complete__'), child: false,
      intent: { kind: 'managed_atom_complete', runKey, origin: effectiveOrigin, children, activationId, generationKey: generation.key, ...advance } }];
    for (const input of [...inputs, ...complete]) {
      const row = await admitWriteInTransaction(tx, { principal: session.authority.principal, authority: session.authority,
        operation: 'submit_job', sourceId: session.sourceId, sourceIncarnation: session.incarnation,
        worktreeId: session.binding?.worktree_id, topologyGeneration: session.binding?.topology_generation,
        slug: input.slug, pageId: input.pageId, requestId: input.requestId, callerIntent: input.intent, intent: input.intent });
      accepted.push(row);
      if (input.child) children.push(row.id);
    }
    return accepted;
  });
  const retired = plan.members.filter(member => member.action === 'retire').map(member => member.slug);
  return { state: 'admitted', activationId, receipts: await waitAtomReceipts(engine, session, rows), retired, protected: plan.protectedKeys, edited: plan.edited, ...(plan.mismatched?.length ? { mismatched: plan.mismatched } : {}) };
}

async function waitAtomReceipts(engine: BrainEngine, session: ManagedAtomSession, rows: WriteRequest[]): Promise<WriteReceipt[]> {
  const receipts: WriteReceipt[] = [];
  for (const row of rows) {
    const finished = session.wait.observe(await waitForWrite(engine, row, session.config, session.wait.ms()));
    try { writeResponse(finished); }
    catch (error) {
      // #5601: an accepted batch still publishing is progress; its deterministic request ids resume it next run.
      const pending = acceptedPendingReceipt(error);
      if (!pending) throw error;
      receipts.push(pending);
      continue;
    }
    receipts.push(receiptFor(finished));
  }
  return receipts;
}

export interface ResumedMember { slug: string; activation_id: string; action: 'overwrite' | 'retire'; outcome: 'waited' | 'resubmitted' | 'kept_edited' | 'unrecoverable' | 'held_session_source' | 'blocked_replacement' | 'conflict'; reason?: string }

/**
 * GBRA-161 PR 1b: finishes what a crash after an activation left pending in this source. A member request still queued
 * is waited on; one that ended without committing (or was never journaled) is submitted again under a fresh id bound to
 * the failed one, unless its page changed since the activation planned it (then the page keeps its content and the mark
 * clears: a person's edit wins). A transcript member whose session no longer resolves to this source (#7870: a generation
 * planned before session routing) is held instead: not resubmitted, its page and pending mark left as they are, reported
 * with the reason. Returns one entry per pending member.
 */
export async function resumeManagedGenerationMembers(engine: BrainEngine, session: ManagedAtomSession,
  opts: { corpusDir: string | null }): Promise<ResumedMember[]> {
  const pending = await listPendingMembers(engine, [session.sourceId], atomGenerationAdapter.kind);
  const resumed: ResumedMember[] = [];
  for (const member of pending) {
    let row = await getWriteRequest(engine, session.authority.principal, memberRequestId(member.activation_id, member.slug, member.action));
    // Follow any earlier :after:<id> retries until the chain tip so repeated failures advance instead of replaying.
    const seen = new Set<string>();
    while (row && !seen.has(row.id) && ['conflict', 'failed', 'cancelled'].includes(row.state)) {
      seen.add(row.id);
      const next = await getWriteRequest(engine, session.authority.principal, memberRequestId(member.activation_id, member.slug, `${member.action}:after:${row.id}`));
      if (!next) break;
      row = next;
    }
    if (row && ['queued', 'running', 'recovering'].includes(row.state)) {
      row = session.wait.observe(await waitForWrite(engine, row, session.config, session.wait.ms()));
      if (row.state === 'committed') { resumed.push({ slug: member.slug, activation_id: member.activation_id, action: member.action, outcome: 'waited' }); continue; }
    }
    if (row?.state === 'committed') continue;
    const origin = (row?.intent as AtomIntent | null | undefined)?.origin;
    const hold = origin?.kind === 'transcript'
      ? await (await import('../cycle/synthesize-source-routing.ts')).transcriptSourceHold(engine, origin.locator, { corpusDir: opts.corpusDir, sourceId: session.sourceId })
      : null;
    if (hold) { resumed.push({ slug: member.slug, activation_id: member.activation_id, action: member.action, outcome: 'held_session_source', reason: hold.reason }); continue; }
    resumed.push({ slug: member.slug, activation_id: member.activation_id, action: member.action, outcome: await resubmitMember(engine, session, member, row) });
  }
  return resumed;
}

async function resubmitMember(engine: BrainEngine, session: ManagedAtomSession, member: Awaited<ReturnType<typeof listPendingMembers>>[number],
  failed: WriteRequest | null): Promise<ResumedMember['outcome']> {
  const [planned] = await engine.executeRaw<{ before: string | null }>(
    `SELECT m->>'before' AS before FROM derived_generation_activations a CROSS JOIN LATERAL jsonb_array_elements(a.members) m WHERE a.id=$1 AND m->>'slug'=$2`,
    [member.activation_id, member.slug]);
  const snapshot = await engine.readPageSnapshot(member.slug, { sourceId: session.sourceId });
  const rows = snapshot ? await atomGenerationAdapter.readItems(engine, { kind: member.kind, sourceId: member.source_id, ownerKey: member.owner_key }, [member.slug]) : new Map();
  const current = rows.get(member.slug);
  const before = member.action === 'retire' ? member.identity : planned?.before ?? null;
  if (!snapshot || !current?.live || (current.identityHash !== before && current.identityHash !== member.identity)) {
    await engine.transaction(tx => settleMember(tx, member.activation_id, member.slug));
    return 'kept_edited';
  }
  const prior = failed?.intent as AtomIntent | null | undefined;
  if (member.action === 'retire' && prior?.requireEvidence && await settleIneligiblePendingRetire(engine, session.sourceId, member.activation_id, member.slug)) return 'kept_edited';
  if (!prior?.origin || (member.action === 'overwrite' && typeof prior.content !== 'string')) return 'unrecoverable';
  if (member.action === 'retire') {
    const checkRow = { source_id: session.sourceId, source_incarnation: session.incarnation, slug: member.slug, request_id: failed?.request_id ?? member.activation_id } as WriteRequest;
    try { await checkManagedDeleteReplacement(engine, checkRow, prior); }
    catch (error) { if (error instanceof OperationError && error.code === 'revision_conflict') return 'blocked_replacement'; throw error; }
  }
  const intent: Record<string, unknown> = { ...prior, expected_revision: snapshot.revision };
  delete intent.checkpointKey; delete intent.expectedCheckpoint;
  const requestId = memberRequestId(member.activation_id, member.slug, `${member.action}:after:${failed?.id ?? 'missing'}`);
  const row = await engine.transaction(tx => admitWriteInTransaction(tx, { principal: session.authority.principal, authority: session.authority,
    operation: 'submit_job', sourceId: session.sourceId, sourceIncarnation: session.incarnation,
    worktreeId: session.binding?.worktree_id, topologyGeneration: session.binding?.topology_generation,
    slug: member.slug, pageId: snapshot.page.id, requestId, callerIntent: intent, intent }));
  const finished = session.wait.observe(await waitForWrite(engine, row, session.config, session.wait.ms()));
  if (finished.error_code === 'revision_conflict') return member.action === 'retire' ? 'blocked_replacement' : 'conflict';
  if (member.action === 'retire' && prior.requireEvidence && finished.error_code === 'page_identity_changed') return (await settleIneligiblePendingRetire(engine, session.sourceId, member.activation_id, member.slug)) ? 'kept_edited' : 'conflict';
  try { writeResponse(finished); }
  catch (error) {
    if (!acceptedPendingReceipt(error)) throw error;
  }
  return 'resubmitted';
}

/**
 * A batch's rows: its atom requests (by run key), its completion and the children the completion names. #10605: each arm is
 * indexed (persistence_requests_atom_run, the request id and the primary key), so the read no longer walks every receipt of
 * the writer and its TOASTed intent.
 */
export const ATOM_BATCH_ROWS_SQL = `SELECT * FROM persistence_requests WHERE source_id=$1 AND source_incarnation=$2::uuid
    AND principal_kind=$3 AND principal_id=$4 AND ((intent->>'runKey'=$5 AND intent->>'kind' LIKE 'managed_atom_%')
      OR request_id=$6::uuid OR id=ANY($7::uuid[])) ORDER BY sequence`;

async function atomBatchRows(engine: BrainEngine, session: ManagedAtomSession, key: string): Promise<WriteRequest[]> {
  const completionId = atomRequestId(key, '__managed_atom_complete__');
  const completion = await getWriteRequest(engine, session.authority.principal, completionId);
  if (completion && (completion.operation !== 'submit_job' || completion.source_id !== session.sourceId ||
    completion.source_incarnation !== session.incarnation || completion.slug !== '__managed_atom_complete__')) {
    throw opError('idempotency_conflict', 'The atom completion request ID belongs to another accepted operation.',
      `Atom completion request ${completionId} is already held by a ${completion.operation} request for ${completion.slug} in source ${completion.source_id}; nothing was admitted. Read that receipt and report the collision to the user with it rather than resubmitting.`,
      { fix: receiptFix(completionId) });
  }
  const children = (completion?.intent as AtomIntent | null)?.children ?? [];
  return engine.executeRaw<WriteRequest>(ATOM_BATCH_ROWS_SQL,
  [session.sourceId, session.incarnation, session.authority.principal.kind, session.authority.principal.id, key, completionId, children]);
}

function expiredAtomReceipt(row: WriteRequest): never {
  const error = new OperationError('recovery_required', 'The retained payload for this accepted request has expired; atom retry cannot recover it.',
    'Inspect the original receipt and current source and atom pages before deciding how to recover. No extraction was started.');
  error.writeRequest = receiptFor(row);
  error.writeError = 'recovery_required';
  throw error;
}

function malformedAtomReceipt(row: WriteRequest): never {
  if (row.compacted && !row.intent) expiredAtomReceipt(row);
  const failure = (row.outcome as { failure?: unknown } | null)?.failure;
  const params = JSON.stringify({ sourceId: row.source_id, retryRequestId: row.request_id });
  const error = new OperationError('extraction_failed', `The accepted atom extraction failed${typeof failure === 'string' && failure ? ` (${failure})` : ''}; a new attempt needs approval.`,
    `Approve one new attempt with gbrain jobs submit extract-atoms-drain --params '${params}'.`);
  error.why = 'This failed managed atom batch is not retried on its own (an explicit retry failed, or the drain has no checkpoint to count it against), so the same input is not paid for again without approval; the earlier atoms of the page stay as they were.';
  error.fix = { argv: ['gbrain', 'jobs', 'submit', 'extract-atoms-drain', '--params', params], consent: ['paid'], actor: 'agent', requires_exclusive: false,
    why: 'Runs one new paid extraction attempt for this batch; ask the user before spending.',
    verify: { argv: ['gbrain', 'write-request', '--', row.request_id] } };
  error.contractVersion = 1;
  error.writeRequest = receiptFor(row);
  throw error;
}

async function readAtomCheckpoint(engine: BrainEngine, key: string): Promise<AtomCheckpoint[] | null> {
  const [checkpoint] = await engine.executeRaw<{ completed_keys: AtomCheckpoint[] }>(
    "SELECT completed_keys FROM op_checkpoints WHERE op='managed-atoms' AND fingerprint=$1", [key]);
  return checkpoint?.completed_keys ?? null;
}

/**
 * Whether an origin's atoms are done, held, or need a model run, after waiting out any accepted batch.
 * #6325: the drain does not replay a failed batch's receipt. It resumes the next automatic attempt, whose
 * run key is fixed by the failed checkpoint (one stable id per failure, so a crashed attempt resumes and two
 * runs admit the same requests); its completion advances the failed checkpoint by compare-and-set. After
 * MAX_DETERMINISTIC_FAILURES completed failures of one content the checkpoint is `held`, and only an
 * explicit retry runs it again.
 */
export async function resumeManagedAtoms(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin): Promise<AtomResume> {
  if (session.retry) {
    const key = atomClaim(session, origin).runKey;
    const checkpoint = (await readAtomCheckpoint(engine, key))?.[0];
    if (checkpoint && !checkpoint.failure) return 'done';
    if (checkpoint?.requestId) {
      const failed = await getWriteRequest(engine, session.authority.principal, checkpoint.requestId);
      if (failed) { await authorizeStoredRequest(engine, failed); malformedAtomReceipt(failed); }
    }
    const resumed = await resumeAtomBatch(engine, session, key);
    return typeof resumed === 'string' ? resumed : malformedAtomReceipt(resumed);
  }
  const key = drainKey(session, origin);
  let failed: { row: WriteRequest; checkpoint: string } | null = null;
  for (;;) {
    const checkpoint = await readAtomCheckpoint(engine, key);
    const state = JSON.stringify(checkpoint);
    // A batch that completed failed without moving the checkpoint (it was purged) is reported, not looped on.
    if (failed && failed.checkpoint === state) malformedAtomReceipt(failed.row);
    const head = checkpoint?.[0];
    if (checkpoint && !head?.failure) return 'done';
    if (head?.held) return 'held';
    if (checkpoint) (session.attempts ??= new Map()).set(key, { runKey: digest([key, head?.requestId ?? null, 'automatic']), checkpointKey: key, expectedCheckpoint: checkpoint });
    const resumed = await resumeAtomBatch(engine, session, atomClaim(session, origin).runKey);
    if (typeof resumed === 'string') return resumed;
    failed = { row: resumed, checkpoint: state };
  }
}

/** Waits out the batch accepted under `key`: 'run' when there is none, 'done' when it completed, or its failed completion row. */
async function resumeAtomBatch(engine: BrainEngine, session: ManagedAtomSession, key: string): Promise<'run' | 'done' | WriteRequest> {
  const rows = await atomBatchRows(engine, session, key);
  if (!rows.length) return 'run';
  for (const row of rows) {
    await authorizeStoredRequest(engine, row);
    const completed = session.wait.observe(await waitForWrite(engine, row, session.config, session.wait.ms()));
    writeResponse(completed);
    if (completed.outcome?.failure) return completed;
  }
  if (!rows.some(row => row.request_id === atomRequestId(key, '__managed_atom_complete__'))) throw opError('storage_error', 'The accepted atom batch has no completion receipt.',
    `Source ${session.sourceId}'s atom pages were accepted but the batch's completion was never journaled, so its outcome is unconfirmed. Inspect the accepted request ${rows[0].request_id} and the owner before resubmitting anything.`,
    { fix: receiptFix(rows[0].request_id) });
  return 'done';
}

/**
 * #7923: two runs of one origin under one run key (a force-evicted phase still running beside the next run, a manual
 * drain beside the cycle) both find no accepted batch and both extract; the run that admits second reuses the batch's
 * deterministic request ids with other intents (a new extracted_at in each atom, another runId, other children or
 * atoms), and the journal refuses it with
 * idempotency_conflict. When a batch completion already holds this run key, that refusal means another run published
 * the origin: wait on its batch like a resume. Null for any other error, when no batch holds the run key (a real
 * collision stays a failure), or when waiting on that batch fails (the refusal is reported as before).
 */
export async function concurrentAtomBatch(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin,
  error: unknown): Promise<'done' | 'held' | 'pending' | null> {
  if (!(error instanceof OperationError) || error.code !== 'idempotency_conflict') return null;
  const completionId = atomRequestId(atomClaim(session, origin).runKey, '__managed_atom_complete__');
  if (!await getWriteRequest(engine, session.authority.principal, completionId)) return null;
  try {
    const resumed = await resumeManagedAtoms(engine, session, origin);
    return resumed === 'run' ? null : resumed;
  } catch (waited) {
    return acceptedPendingReceipt(waited) ? 'pending' : null;
  }
}

export interface ManagedAtomRetirement {
  slug: string;
  pageId: number;
  revision: string;
}

export async function publishManagedAtoms(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin,
  atoms: Array<{ slug: string; content: string; links: LinkBatchInput[]; requestedVisibility?: string; generationKey?: GenerationKey; expectedTarget?: { pageId: number | null; revision: string | null } }>,
  failure?: string, reviewedRetirements?: ManagedAtomRetirement[], heldAttempts?: number, retainedGenerationKey?: GenerationKey, runKeyOverride?: string, releaseHold?: { key: GenerationKey; holdId: string }): Promise<WriteReceipt[]> {
  const claim = atomClaim(session, origin);
  const key = runKeyOverride ?? claim.runKey;
  const advance = claim.checkpointKey ? { checkpointKey: claim.checkpointKey, expectedCheckpoint: claim.expectedCheckpoint ?? null } : {};
  const originTrust = atoms.length
    ? (await deriveTrust(engine, origin.kind === 'page' && origin.pageId !== null ? [{ table: 'pages', id: origin.pageId }] : [], { channel: 'derive:atoms' })).trust
    : undefined;
  const inputs: Array<{ slug: string; pageId: number | null; intent: AtomIntent }> = [];
  for (const atom of atoms) {
    await authorizeWrite(engine, session.authority, 'put_page', atom.slug);
    const snapshot = await engine.readPageSnapshot(atom.slug, { sourceId: session.sourceId, includeDeleted: true });
    const ownershipKey = atom.generationKey ?? retainedGenerationKey;
    await assertManagedAtomOwned(engine, session.sourceId, atom.slug, snapshot, origin, ownershipKey);
    const target = atom.expectedTarget ?? { pageId: snapshot?.page.id ?? null, revision: snapshot?.revision ?? null };
    if ((snapshot?.page.id ?? null) !== target.pageId || (snapshot?.revision ?? null) !== target.revision) {
      throw opError('page_identity_changed', 'The reviewed atom retry target changed before admission.',
        `Atom page ${atom.slug} in source ${session.sourceId} changed after the retry was reviewed; nothing was admitted. Read its current revision; the regular drain extracts against it as a new run.`,
        { fix: pageFix(session.sourceId, atom.slug) });
    }
    let content = atom.content;
    let heldVis: string | undefined;
    if (isPreservableExistingAtom(snapshot)) {
      const rawVis = atom.requestedVisibility ?? extractMarkdownVisibility(atom.content);
      const guardTier = await ownerPrivacyGuardTier(engine, session.sourceId, snapshot!.page, originTrust, { managed: true });
      content = preserveAtomMarkdownMetadata(atom.content, snapshot!.page.frontmatter, { guardedPrivate: guardTier !== null });
      if (guardTier !== null && heldAtomPrivacyLabels(rawVis, snapshot!.page.frontmatter, guardTier)) heldVis = rawVis;
    }
    inputs.push({ slug: atom.slug, pageId: target.pageId, intent: { kind: 'managed_atom_page', runKey: key, origin,
      ...advance,
      ...(ownershipKey ? { generationKey: ownershipKey } : {}),
      ...(target.revision ? { expected_revision: target.revision } : {}), content, links: atom.links,
      ...(heldVis ? { requested_visibility: heldVis } : {}) } as AtomIntent });
  }
  const originKey = origin.kind === 'page' ? 'source_slug' : 'source_path';
  // #6503: a partial extraction read only the head, so it retires nothing an earlier extraction produced.
  // #7013: retirement needs a replacement generation; a zero-yield extraction (or its retry) retires nothing.
  const retirements = failure || origin.partialInputChars || !atoms.length ? [] : reviewedRetirements ?? await engine.executeRaw<ManagedAtomRetirement>(
    `SELECT slug,id AS "pageId",knowledge_revision::text AS revision FROM pages
      WHERE source_id=$1 AND type='atom' AND deleted_at IS NULL
        AND frontmatter->>'${originKey}'=$2
        AND COALESCE(frontmatter->>'source_hash','')<>$3
        AND ${extractorOwnedAtomSql('pages')}
        AND NOT (slug=ANY($4::text[]))
      ORDER BY slug`,
    [session.sourceId, origin.locator, origin.contentHash.slice(0, 16), atoms.map(atom => atom.slug)],
  );
  for (const retirement of retirements) {
    await authorizeWrite(engine, session.authority, 'delete_page', retirement.slug);
    inputs.push({ slug: retirement.slug, pageId: retirement.pageId, intent: {
      kind: 'managed_atom_delete', runKey: key, origin, expected_revision: retirement.revision, ...advance,
    } as AtomIntent });
  }
  const rows = await engine.transaction(async tx => {
    const children: string[] = [];
    const accepted: WriteRequest[] = [];
    for (const input of [...inputs, { slug: '__managed_atom_complete__', pageId: null,
      intent: { kind: 'managed_atom_complete', runKey: key, origin, children, ...(failure ? { failure } : {}), ...(heldAttempts ? { attempts: heldAttempts } : {}), ...(retainedGenerationKey ? { retainedGenerationKey } : {}), ...(releaseHold ? { releaseHold } : {}), ...advance } as AtomIntent }]) {
      const requestId = atomRequestId(key, input.slug);
      const row = await admitWriteInTransaction(tx, { principal: session.authority.principal, authority: session.authority,
        operation: 'submit_job', sourceId: session.sourceId, sourceIncarnation: session.incarnation,
        worktreeId: session.binding?.worktree_id, topologyGeneration: session.binding?.topology_generation,
        slug: input.slug, pageId: input.pageId, requestId, callerIntent: input.intent, intent: input.intent });
      accepted.push(row);
      if (input.intent.kind !== 'managed_atom_complete') children.push(row.id);
    }
    return accepted;
  });
  const receipts: WriteReceipt[] = [];
  for (const row of rows) {
    const finished = session.wait.observe(await waitForWrite(engine, row, session.config, session.wait.ms()));
    try { writeResponse(finished); }
    catch (error) {
      // #5601: an accepted batch still publishing is progress; its deterministic request ids resume it next run.
      const pending = acceptedPendingReceipt(error);
      if (!pending) throw error;
      receipts.push(pending);
      continue;
    }
    receipts.push(receiptFor(finished));
  }
  return receipts;
}

const UNCOMMITTED_OP = 'managed-atoms-uncommitted';
export interface AtomWriteFailure { error: string; request_id: string; code: string; strikes?: number; held?: boolean }

/**
 * #7514: an atom batch whose write ended without committing (conflict, failed, cancelled) is a write failure with
 * the request id and refusal code of that write, never a provider failure. On the drain (not an explicit retry) each
 * time it is met counts one strike for the failed batch, with no model call: a failed batch is not re-extracted on
 * its own. At MAX_DETERMINISTIC_FAILURES strikes a journaled failure completion holds the origin (held_failed), so it
 * leaves the backlog and doctor lists it with its receipt and the reviewed retry. Null for any other error.
 */
export async function atomWriteFailure(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin, error: unknown): Promise<AtomWriteFailure | null> {
  const receipt = error instanceof OperationError ? error.writeRequest : undefined;
  if (!(error instanceof OperationError) || !receipt || !['conflict', 'failed', 'cancelled'].includes(receipt.state)) return null;
  const failure: AtomWriteFailure = { error: error.message, request_id: receipt.request_id, code: error.code };
  if (session.retry) return failure;
  const runKey = atomClaim(session, origin).runKey;
  const [strike] = await engine.executeRaw<{ strikes: number }>(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
      VALUES('${UNCOMMITTED_OP}',$1,jsonb_build_array(jsonb_build_object('requestId',$2::text,'code',$3::text,'strikes',1)))
    ON CONFLICT(op,fingerprint) DO UPDATE SET updated_at=now(), completed_keys=jsonb_build_array(jsonb_build_object('requestId',$2::text,'code',$3::text,
      'strikes',COALESCE((op_checkpoints.completed_keys->0->>'strikes')::integer,0)+1))
    RETURNING (completed_keys->0->>'strikes')::integer AS strikes`, [runKey, receipt.request_id, failure.code]);
  const strikes = Number(strike?.strikes ?? 1);
  if (strikes < MAX_DETERMINISTIC_FAILURES) return { ...failure, strikes, error: `${failure.error} (write did not commit: strike ${strikes} of ${MAX_DETERMINISTIC_FAILURES} on this content)` };
  const key = drainKey(session, origin);
  const checkpoint = await readAtomCheckpoint(engine, key);
  (session.attempts ??= new Map()).set(key, { runKey: digest([runKey, 'uncommitted-hold', checkpoint]), checkpointKey: key, expectedCheckpoint: checkpoint });
  const receipts = await publishManagedAtoms(engine, session, origin, [],
    `write did not commit: ${failure.code} (request ${receipt.request_id}): ${failure.error}`.slice(0, 500), undefined, strikes);
  const held = receipts.every(row => row.state === 'committed');
  if (held) await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op='${UNCOMMITTED_OP}' AND fingerprint=$1`, [runKey]);
  return { ...failure, strikes, held, error: `${failure.error} (write did not commit ${strikes} times on this content${held ? '; held: doctor extract_atoms_held_failed lists it' : ''})` };
}

export async function prepareManagedAtomMutation(engine: BrainEngine, row: WriteRequest, config: GBrainConfig): Promise<PreparedMutation> {
  const p = row.intent as AtomIntent | null;
  if (!p || !['managed_atom_page', 'managed_atom_delete', 'managed_atom_complete'].includes(p.kind) || !p.origin || row.authority.remote) {
    throw opError('permission_denied', 'Unsupported atom maintenance intent.',
      `Request ${row.request_id} in source ${row.source_id} is not an atom maintenance intent the trusted local writer can publish, so the coordinator refused it before any change. Atom extraction runs only from the gbrain CLI on the brain host; inspect the owner before resubmitting anything.`,
      { fix: ownerStatusFix(row.source_id) });
  }
  // GBRA-161 PR 1b: an overwrite or retirement member runs only after its activation: the activation rechecked the input
  // and the planned identities under the locks, so the member checks its item is pending on that live generation instead.
  // G6: that check runs under the publication locks only. A member is prepared before its activation publishes when both
  // are claimed in one generation group (journal.ts publicationGroupKey), where the activation applies first in the same transaction.
  const gated = Boolean(p.activationId) && (p.kind === 'managed_atom_delete' || p.phase === 'overwrite');
  const validate = async (tx: BrainEngine, publishing = true) => {
    // A connector preflighted as unbound publishes database-only; one claimed since then must use its owner.
    if (row.authority.databaseOnlyReason === 'connector_database' && await getWorktreeBinding(tx, row.source_id)) {
      throw opError('source_changed', 'The connector source gained a canonical owner after atom preflight; the next run extracts through its owner.',
        `Connector source ${row.source_id} was claimed by a canonical owner after this database-only atom run started; request ${row.request_id} changed nothing. Run the atom drain on the owning host.`,
        { fix: ownerStatusFix(row.source_id) });
    }
    if (gated) { if (publishing) await assertMemberPending(tx, row, p.activationId!, 'atom'); return; }
    if (p.origin.kind === 'transcript') {
      if (sha256(readFileSync(p.origin.locator)) !== p.origin.textHash) throw opError('source_changed', 'The accepted atom transcript changed.',
        `The transcript behind atom request ${row.request_id} in source ${row.source_id} was edited after acceptance, so the request published nothing. Run the atom drain again to extract the current file.`,
        { fix: drainFix(row.source_id) });
    } else {
      await authorizeWrite(tx, row.authority, 'submit_job', p.origin.locator);
      const snapshot = await tx.readPageSnapshot(p.origin.locator, { sourceId: row.source_id });
      if (!snapshot || snapshot.page.id !== p.origin.pageId || snapshot.revision !== p.origin.revision || snapshot.page.content_hash !== p.origin.contentHash) {
        throw opError('revision_conflict', 'The accepted atom source page changed.',
          `Page ${p.origin.locator} in source ${row.source_id} changed after atom request ${row.request_id} was accepted, so the request published nothing. Run the atom drain again to extract the current revision.`,
          { fix: drainFix(row.source_id) });
      }
    }
  };
  await validate(engine, false);
  const additionalPageKeys = p.origin.kind === 'page' ? [{ sourceId: row.source_id, slug: p.origin.locator }] : [];
  if (p.kind === 'managed_atom_delete') {
    if (!p.activationId) await replacementPublished(engine, row, p);
    const siblingSlugs = await collectDeleteReplacementSlugs(engine, row, p);
    for (const slug of siblingSlugs) if (slug && slug !== row.slug) additionalPageKeys.push({ sourceId: row.source_id, slug });
    await authorizeWrite(engine, row.authority, 'delete_page', row.slug);
    const prepared = await preparePageMutation(engine, { ...row, operation: 'delete_page' }, config, undefined, undefined, { allowMissingFile: true });
    return { ...prepared, additionalPageKeys, validate: async tx => {
      await validate(tx);
      if (p.requireEvidence && !(await readAtomAutoRetireEligible(tx.executeRaw.bind(tx), row.source_id, [row.slug])).has(row.slug)) {
        throw opError('page_identity_changed', 'Atom became user-protected before retirement.', `Atom ${row.slug} in source ${row.source_id} is no longer eligible for automatic retirement; keeping it.`, { fix: pageFix(row.source_id, row.slug) });
      }
      await checkManagedDeleteReplacement(tx, row, p);
      await authorizeWrite(tx, row.authority, 'delete_page', row.slug);
      await prepared.validate?.(tx);
    }, apply: async tx => {
      const result = await prepared.apply(tx);
      if (!prepared.noop) {
        await stampDerivedRetirement(tx, row.source_id, [row.slug], p.retiredBy ?? ATOM_RETIRED_BY_REEXTRACT);
        if (p.activationId) await settleMember(tx, p.activationId, row.slug);
        if (p.origin.kind === 'page' && p.origin.pageId !== null) {
          await bumpAtomGeneration(tx, row.source_id, row.source_incarnation, p.origin.pageId, p.origin.contentHash || null);
        }
      }
      return { ...result, atom_run_key: p.runKey, atom_kind: p.kind };
    } };
  }
  if (p.kind === 'managed_atom_complete') {
    const targets = await engine.executeRaw<{ slug: string }>('SELECT slug FROM persistence_requests WHERE id=ANY($1::uuid[]) AND source_incarnation=$2::uuid',
      [p.children ?? [], row.source_incarnation]);
    additionalPageKeys.push(...targets.map(target => ({ sourceId: row.source_id, slug: target.slug })));
    return { observedRevision: null, noop: true, additionalPageKeys, validate, apply: async tx => {
      if (p.releaseHold) {
        if (p.releaseHold.key.sourceId !== row.source_id) throw opError('permission_denied', 'Cross-source release hold is not allowed.', `Release hold source ${p.releaseHold.key.sourceId} does not match request source ${row.source_id}.`);
        await lockGenerationKey(tx.executeRaw.bind(tx), generationKeyLock(p.releaseHold.key));
        if (!await clearHeldGenerationRow(tx.executeRaw.bind(tx), p.releaseHold.key, p.releaseHold.holdId)) throw generationFenced('stale_generation', p.releaseHold.key, `held generation ${p.releaseHold.holdId} was already released or superseded`);
      }
      const children = p.children ?? [];
      const committed = await tx.executeRaw<{ id: string; kind: AtomIntent['kind'] }>(`SELECT r.id,
        COALESCE(r.intent->>'kind',r.outcome->>'atom_kind') AS kind FROM persistence_requests r
        JOIN pages atom ON atom.source_id=r.source_id AND atom.slug=r.slug AND atom.type='atom'
        WHERE r.id=ANY($1::uuid[]) AND r.source_incarnation=$2::uuid
        AND r.state='committed' AND COALESCE(r.intent->>'runKey',r.outcome->>'atom_run_key')=$3
        AND ((COALESCE(r.intent->>'kind',r.outcome->>'atom_kind')='managed_atom_page'
          AND atom.knowledge_revision::text=r.outcome->>'revision' AND atom.deleted_at IS NULL)
          OR (COALESCE(r.intent->>'kind',r.outcome->>'atom_kind')='managed_atom_delete'
          AND atom.id=r.page_id AND atom.deleted_at IS NOT NULL))`, [children, row.source_incarnation, p.runKey]);
      let activeAtomCount: number | null = null;
      let checkpointActivationId: string | undefined = p.activationId;
      let checkpointAtomsHash: string | undefined;
      if (p.activationId) {
        const [activation] = await tx.executeRaw<{ state: string; active_atoms: number | string }>(
          `SELECT a.state,
                  (SELECT count(*)::int FROM derived_generation_items i
                     JOIN derived_generations g ON g.id=i.generation_id
                    WHERE g.activation_id=a.id AND g.state='live' AND i.action IN ('published','kept','adopted','revived')) AS active_atoms
             FROM derived_generation_activations a WHERE a.id=$1`,
          [p.activationId],
        );
        if (activation?.state !== 'activated') throw opError('revision_conflict', 'The atom batch\'s generation was not activated.',
          `Activation ${p.activationId} of atom batch ${row.request_id} in source ${row.source_id} did not commit (another generation of its origin landed first, or an atom changed), so the batch was not marked complete; atoms it created are listed as orphan candidates and kept. The next atom drain extracts the source again.`,
          { fix: receiptFix(p.activationId) });
        activeAtomCount = Number(activation.active_atoms);
      } else if (p.retainedGenerationKey) {
        const [retained] = await tx.executeRaw<{ activation_id: string | null; input_pin: string | null; active_atoms: number | string }>(
          `SELECT g.activation_id, g.input_pin,
                  (SELECT count(*)::int FROM derived_generation_items i
                    WHERE i.generation_id=g.id AND i.action IN ('published','kept','adopted','revived')) AS active_atoms
             FROM derived_generations g
            WHERE g.source_id=$1 AND g.kind=$2 AND g.owner_key=$3 AND g.state='live'`,
          [p.retainedGenerationKey.sourceId, p.retainedGenerationKey.kind, p.retainedGenerationKey.ownerKey],
        );
        if (!retained) throw opError('revision_conflict', 'The retained atom generation is no longer live.',
          `Retained generation ${p.retainedGenerationKey.ownerKey} in source ${row.source_id} changed before atom batch ${row.request_id} completed, so the batch was not marked complete. The next atom drain extracts the source again.`,
          { fix: receiptFix(row.request_id) });
        activeAtomCount = Number(retained.active_atoms);
        checkpointActivationId = retained.activation_id ?? undefined;
        const pinHash = typeof retained.input_pin === 'string' ? retained.input_pin.split(':')[0] : null;
        if (pinHash && /^[0-9a-f]{64}$/i.test(pinHash) && pinHash !== p.origin.contentHash) checkpointAtomsHash = pinHash;
      }
      if (committed.length !== children.length) throw opError('revision_conflict', 'The atom batch is not fully committed.',
        `Some atom pages in batch ${row.request_id} for source ${row.source_id} did not commit or changed afterwards, so the batch was not marked complete. Read the batch receipt; the next atom drain extracts the source again.`,
        { fix: receiptFix(row.request_id) });
      if (p.origin.kind === 'page') {
        const snapshot = await tx.readPageSnapshot(p.origin.locator, { sourceId: row.source_id });
        if (!snapshot) throw opError('revision_conflict', 'The accepted atom source page changed.',
          `Page ${p.origin.locator} in source ${row.source_id} is gone since atom batch ${row.request_id} was accepted, so the batch was not marked complete. Read the page to confirm; nothing more is extracted from a removed page.`,
          { fix: pageFix(row.source_id, p.origin.locator) });
        // #6503: a partial batch stamps nothing; its checkpoint below carries the disposition.
        // Leave input_sha256 null on extract_atoms_page_state so deactivating the managed writer never lets classic reuse trust a managed scan.
        if (p.failure || !p.origin.partialInputChars) await writeAtomPageState(tx, row.source_id, { slug: p.origin.locator, content: snapshot.page.compiled_truth,
          contentHash: p.origin.contentHash, identity: { pageId: p.origin.pageId!, sourceIncarnation: row.source_incarnation,
            revision: p.origin.revision! }, readAt: p.origin.readAt }, p.failure ? 'failure' : 'complete');
      }
      // #6325: one strike per completed failure of this content, counted on the checkpoint it advances.
      const prior = Array.isArray(p.expectedCheckpoint) ? p.expectedCheckpoint[0] as AtomCheckpoint | undefined : undefined;
      const attempts = p.attempts ?? (prior?.failure ? Number(prior.attempts ?? 1) : 0) + 1;
      const atomCount = activeAtomCount ?? committed.filter(child => child.kind === 'managed_atom_page').length;
      const destination = row.worktree_id ? `worktree:${row.worktree_id}`
        : row.authority.databaseOnlyReason === 'connector_database' ? 'connector_database' : 'database';
      const checkpoint = JSON.stringify([{ sourceId: row.source_id, incarnation: row.source_incarnation, requestId: row.request_id,
        kind: p.origin.kind, locator: p.origin.locator, pageId: p.origin.pageId, contentHash: p.origin.contentHash, withdrawnAt: p.origin.withdrawnAt ?? null,
        destination,
        ...(checkpointAtomsHash ? { atomsContentHash: checkpointAtomsHash } : {}),
        ...(p.origin.inputSha256 ? { inputSha256: p.origin.inputSha256 } : {}),
        ...(p.failure ? { failure: p.failure, attempts, ...(attempts >= MAX_DETERMINISTIC_FAILURES ? { held: true } : {}) }
          : p.origin.partialInputChars ? { partial: p.origin.partialInputChars }
          : { atomCount, ...(checkpointActivationId && activeAtomCount! > 0 ? { activationId: checkpointActivationId } : {}) }) }]);
      await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('managed-atoms',$1,$2::text::jsonb)
        ON CONFLICT(op,fingerprint) DO NOTHING`, [p.runKey, checkpoint]);
      if (p.checkpointKey) {
        const advanced = await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('managed-atoms',$1,$2::text::jsonb)
          ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()
          WHERE op_checkpoints.completed_keys=$3::text::jsonb RETURNING fingerprint`,
        [p.checkpointKey, checkpoint, p.expectedCheckpoint === null ? null : JSON.stringify(p.expectedCheckpoint)]);
        if (!advanced.length) throw opError('revision_conflict', 'The atom retry checkpoint changed.',
          `Another atom run completed source ${row.source_id}'s atom checkpoint after retry ${row.request_id} was accepted, so the retry was not recorded. Read the retry receipt; the later run's atoms stand.`,
          { fix: receiptFix(row.request_id) });
      }
      return { status: p.failure ? 'failed' : p.origin.partialInputChars ? 'partial' : 'completed',
        ...(p.origin.partialInputChars && !p.failure ? { partial_input_chars: p.origin.partialInputChars } : {}),
        atoms: committed.filter(child => child.kind === 'managed_atom_page').length,
        retired: committed.filter(child => child.kind === 'managed_atom_delete').length,
        ...(p.failure ? { failure: p.failure } : {}) };
    } };
  }
  await authorizeWrite(engine, row.authority, 'put_page', row.slug);
  const existingSnapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  await assertManagedAtomOwned(engine, row.source_id, row.slug, existingSnapshot, p.origin, p.generationKey, p.activationId);
  if (p.release && p.phase === 'create' && p.generationKey && existingSnapshot && !existingSnapshot.page.deleted_at) throw liveConflict(p.generationKey, [row.slug]);
  // #5575 I2: the extractor read only the origin (a page, or a transcript file of the user's own sessions); the page write carries the declaration.
  const derivation = await deriveTrust(engine, p.origin.kind === 'page' && p.origin.pageId !== null ? [{ table: 'pages', id: p.origin.pageId }] : [],
    { channel: 'derive:atoms', requestId: row.id });
  const priorTierBefore = existingSnapshot ? await storedPageTier(engine, row.source_id, row.slug) : null;
  const guardTierBefore = isPreservableExistingAtom(existingSnapshot)
    ? await ownerPrivacyGuardTier(engine, row.source_id, existingSnapshot!.page, derivation.trust, { managed: true })
    : null;
  const rawVis = typeof p.requested_visibility === 'string'
    ? p.requested_visibility
    : (typeof p.content === 'string' ? extractMarkdownVisibility(p.content) : undefined);
  const heldLabelsBefore = existingSnapshot ? heldAtomPrivacyLabels(rawVis, existingSnapshot.page.frontmatter, guardTierBefore) : null;
  const preservedContent = typeof p.content === 'string' && isPreservableExistingAtom(existingSnapshot)
    ? preserveAtomMarkdownMetadata(p.content, existingSnapshot!.page.frontmatter, { guardedPrivate: guardTierBefore !== null })
    : p.content;
  const pageRow = { ...row, operation: 'put_page' as const, intent: { ...p, ...(preservedContent !== undefined ? { content: preservedContent } : {}), derivation: declareDerivation(derivation.trust, derivation.inputs) } };
  const prepared = await preparePageMutation(engine, pageRow, config, undefined, undefined, { allowMissingFile: true });
  return { ...prepared, trust: derivation.trust, additionalPageKeys, validate: async tx => {
    await validate(tx);
    await authorizeWrite(tx, row.authority, 'put_page', row.slug);
    const liveNow = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
    await assertManagedAtomOwned(tx, row.source_id, row.slug, liveNow, p.origin, p.generationKey, p.activationId);
    const derivationNow = await deriveTrust(tx, p.origin.kind === 'page' && p.origin.pageId !== null ? [{ table: 'pages', id: p.origin.pageId }] : [],
      { channel: 'derive:atoms', requestId: row.id });
    const priorTierNow = liveNow ? await storedPageTier(tx, row.source_id, row.slug) : null;
    const guardTierNow = isPreservableExistingAtom(liveNow)
      ? await ownerPrivacyGuardTier(tx, row.source_id, liveNow!.page, derivationNow.trust, { managed: true })
      : null;
    if ((liveNow?.page.id ?? null) !== (existingSnapshot?.page.id ?? null) || (liveNow?.revision ?? null) !== (existingSnapshot?.revision ?? null) ||
      priorTierNow !== priorTierBefore || guardTierNow !== guardTierBefore || derivationNow.trust.tier !== derivation.trust.tier) {
      throw opError('revision_conflict', 'The atom target changed during publication preparation.',
        `Atom slug ${row.slug} in source ${row.source_id} changed before publication; retrying against its current metadata.`,
        { fix: pageFix(row.source_id, row.slug) });
    }
    await prepared.validate?.(tx);
  }, apply: async tx => {
    if (isPreservableExistingAtom(existingSnapshot) && heldLabelsBefore === null) {
      await supersedeWithdrawnLabelsOnlyProposal(tx, Number(existingSnapshot!.page.id));
    }
    const result = await prepared.apply(tx);
    if (gated) await settleMember(tx, p.activationId!, row.slug);
    if (p.links?.length) await tx.addLinksBatch(p.links, { auditSite: 'cycle.extract_atoms.provenance' });
    const [atom] = await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [row.source_id, row.slug]);
    let loweredIds: number[] = [];
    if (atom) {
      loweredIds = await lowerToDerivedTier(tx, 'pages', [Number(atom.id)], derivation.trust);
      await recordTaintEdges(tx, { table: 'pages', id: Number(atom.id), sourceId: row.source_id }, derivation.inputs);
    }
    const guardLowered = existingSnapshot && priorTierBefore
      ? await persistAtomGuardLowering(tx, pageRow, {
          priorTier: priorTierBefore,
          priorRevision: existingSnapshot.revision,
          priorFrontmatter: existingSnapshot.page.frontmatter,
          guardTier: guardTierBefore,
          heldLabels: heldLabelsBefore,
          alreadyHeldLabels: Boolean(result.privacy_labels_kept),
          alreadyRecordedLowering: Boolean(result.trust_lowered),
          loweredIds,
        })
      : null;
    return {
      ...result,
      ...(guardLowered && !result.trust_lowered ? { trust_lowered: guardLowered } : {}),
      ...(guardLowered && heldLabelsBefore && !result.privacy_labels_kept
        ? { privacy_labels_kept: { keys: heldLabelsBefore.keys, proposal_ref: guardLowered.proposal_ref } }
        : {}),
      atom_run_key: p.runKey,
      atom_kind: p.kind,
    };
  } };
}

/**
 * #7013: an atom retirement publishes only after its batch's replacement generation did: at least one atom page
 * of the same run, every one of them committed (they are admitted ahead of the retirements). A put that conflicted
 * or failed, or a batch with no put at all (a zero-yield batch accepted before this check), retires nothing.
 */
/**
 * #10922: a generation-activated managed atom retirement publishes only once every active item of that live
 * generation has settled (no pending overwrite) and still exists live in `pages` bound to the origin, unless the
 * generation itself carries an explicit approval or empty-source proof.
 */
async function collectDeleteReplacementSlugs(db: BrainEngine, row: WriteRequest, p: AtomIntent): Promise<string[]> {
  const slugs = new Set<string>();
  const addActivationSlugs = async (activationId: string) => {
    const rows = await db.executeRaw<{ slug: string }>(
      `SELECT DISTINCT m->>'slug' AS slug FROM derived_generation_activations a
         CROSS JOIN LATERAL jsonb_array_elements(a.members) m
        WHERE a.id=$1 AND a.source_id=$2 AND m->>'action'<>'retire'
       UNION
       SELECT DISTINCT i.item_key AS slug FROM derived_generation_activations a
         JOIN derived_generation_items i ON i.generation_id=a.generation_id
        WHERE a.id=$1 AND a.source_id=$2 AND i.action IN ('published','kept','adopted','revived')
       UNION
       SELECT DISTINCT k AS slug FROM persistence_requests r
         CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(r.intent->'kept','[]'::jsonb) || COALESCE(r.intent->'carried','[]'::jsonb)) k
        WHERE r.request_id=$1::uuid AND r.source_id=$2`,
      [activationId, row.source_id],
    );
    for (const s of rows) if (s.slug) slugs.add(s.slug);
  };
  if (p.activationId) await addActivationSlugs(p.activationId);
  else {
    const rows = await db.executeRaw<{ slug: string }>(
      `SELECT DISTINCT slug FROM persistence_requests
        WHERE source_id=$1 AND source_incarnation=$2::uuid AND state='committed'
          AND COALESCE(intent->>'runKey',outcome->>'atom_run_key')=$3
          AND COALESCE(intent->>'kind',outcome->>'atom_kind')='managed_atom_page'`,
      [row.source_id, row.source_incarnation, p.runKey],
    );
    for (const s of rows) if (s.slug) slugs.add(s.slug);
  }
  if (p.replacementActivationId) await addActivationSlugs(p.replacementActivationId);
  else if (p.replacementGenerationKey) {
    const rows = await db.executeRaw<{ slug: string }>(
      `SELECT DISTINCT i.item_key AS slug FROM derived_generations g
         JOIN derived_generation_items i ON i.generation_id=g.id
        WHERE g.source_id=$1 AND g.kind=$2 AND g.owner_key=$3 AND g.state='live'
          AND i.action IN ('published','kept','adopted','revived')`,
      [p.replacementGenerationKey.sourceId, p.replacementGenerationKey.kind, p.replacementGenerationKey.ownerKey],
    );
    for (const s of rows) if (s.slug) slugs.add(s.slug);
  }
  return [...slugs];
}

async function checkManagedDeleteReplacement(db: BrainEngine, row: WriteRequest, p: AtomIntent): Promise<void> {
  if (p.activationId) await generationReplacementReady(db, row, p.activationId, p.origin, true);
  else await replacementPublished(db, row, p);
  if (p.replacementActivationId) {
    await generationReplacementReady(db, row, p.replacementActivationId, p.replacementOrigin ?? p.origin, false);
  } else if (p.replacementGenerationKey) {
    await liveGenerationReplacementReady(db, row, p.replacementGenerationKey, p.replacementOrigin ?? p.origin);
  }
}

async function generationReplacementReady(db: BrainEngine, row: WriteRequest, activationId: string, origin: AtomOrigin, allowApproved: boolean): Promise<void> {
  const [state] = await db.executeRaw<{ approved_or_proven: boolean; active_total: number; active_pending: number; active_live: number }>(
    `SELECT (g.completeness->>'approved' IS NOT NULL OR g.completeness->>'proof' IS NOT NULL) AS approved_or_proven,
            count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived'))::int AS active_total,
            count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived') AND i.pending)::int AS active_pending,
            count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived') AND EXISTS (
              SELECT 1 FROM pages ap
               WHERE ap.source_id=g.source_id AND ap.slug=i.item_key AND ap.type='atom'
                 AND ap.deleted_at IS NULL AND NULLIF(ap.frontmatter->>'imported_from','') IS NULL
                 AND (($3::text='page' AND ap.frontmatter->>'source_slug'=$4)
                   OR ($3::text<>'page' AND ap.frontmatter->>'source_path'=$4))
            ))::int AS active_live
       FROM derived_generation_activations a
       JOIN derived_generations g ON g.id=a.generation_id
       LEFT JOIN derived_generation_items i ON i.generation_id=g.id
      WHERE a.id=$1 AND a.source_id=$2 AND a.state='activated' AND g.state='live'
      GROUP BY g.id`,
    [activationId, row.source_id, origin.kind, origin.locator],
  );
  if (!state) {
    throw opError('revision_conflict', 'The atom generation is not live, so its earlier atom is kept.',
      `Atom ${row.slug} in source ${row.source_id} would be retired by activation ${activationId}, but that generation is not live; request ${row.request_id} retired nothing.`,
      { fix: receiptFix(row.request_id) });
  }
  if (allowApproved && state.approved_or_proven) return;
  const total = Number(state.active_total);
  const pending = Number(state.active_pending);
  const live = Number(state.active_live);
  if (total > 0 && pending === 0 && live > 0) return;
  const why = total === 0 ? 'the live generation has no active replacement atoms'
    : pending > 0 ? `${pending} replacement overwrite(s) in activation ${activationId} are still pending`
    : `none of the ${total} replacement atom(s) in activation ${activationId} are live`;
  throw opError('revision_conflict', 'The atom generation\'s replacement atoms are not ready yet, so the earlier atom is kept.',
    `Atom ${row.slug} in source ${row.source_id} would be retired by activation ${activationId}, but ${why}; request ${row.request_id} retired nothing. Read the receipt; the next atom drain resumes pending members in order.`,
    { fix: receiptFix(row.request_id) });
}

async function liveGenerationReplacementReady(db: BrainEngine, row: WriteRequest, key: GenerationKey, origin: AtomOrigin): Promise<void> {
  const [state] = await db.executeRaw<{ active_total: number; active_pending: number; active_live: number }>(
    `SELECT count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived'))::int AS active_total,
            count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived') AND i.pending)::int AS active_pending,
            count(*) FILTER (WHERE i.action IN ('published','kept','adopted','revived') AND EXISTS (
              SELECT 1 FROM pages ap
               WHERE ap.source_id=g.source_id AND ap.slug=i.item_key AND ap.type='atom'
                 AND ap.deleted_at IS NULL AND NULLIF(ap.frontmatter->>'imported_from','') IS NULL
                 AND (($4::text='page' AND ap.frontmatter->>'source_slug'=$5)
                   OR ($4::text<>'page' AND ap.frontmatter->>'source_path'=$5))
            ))::int AS active_live
       FROM derived_generations g
       LEFT JOIN derived_generation_items i ON i.generation_id=g.id
      WHERE g.source_id=$1 AND g.kind=$2 AND g.owner_key=$3 AND g.state='live'
      GROUP BY g.id`,
    [key.sourceId, key.kind, key.ownerKey, origin.kind, origin.locator],
  );
  const total = Number(state?.active_total ?? 0);
  const pending = Number(state?.active_pending ?? 0);
  const live = Number(state?.active_live ?? 0);
  if (total > 0 && pending === 0 && live > 0) return;
  const why = !state || total === 0 ? `the replacement generation for ${key.ownerKey} has no active atoms`
    : pending > 0 ? `${pending} replacement overwrite(s) for ${key.ownerKey} are still pending`
    : `none of the ${total} replacement atom(s) for ${key.ownerKey} are live`;
  throw opError('revision_conflict', 'The renamed page\'s replacement atoms are not live, so its earlier atom is kept.',
    `Atom ${row.slug} in source ${row.source_id} would be retired after rename, but ${why}; request ${row.request_id} retired nothing.`,
    { fix: receiptFix(row.request_id) });
}

async function replacementPublished(db: BrainEngine, row: WriteRequest, p: AtomIntent): Promise<void> {
  const [batch] = await db.executeRaw<{ puts: number; committed: number; live: number }>(`SELECT count(*)::int AS puts,
      count(*) FILTER (WHERE r.state='committed')::int AS committed,
      count(*) FILTER (WHERE r.state='committed' AND EXISTS (
        SELECT 1 FROM pages ap
         WHERE ap.source_id=r.source_id AND ap.slug=r.slug AND ap.type='atom'
           AND ap.deleted_at IS NULL AND NULLIF(ap.frontmatter->>'imported_from','') IS NULL
           AND (($4::text='page' AND ap.frontmatter->>'source_slug'=$5)
             OR ($4::text<>'page' AND ap.frontmatter->>'source_path'=$5))
      ))::int AS live
    FROM persistence_requests r
    WHERE r.source_id=$1 AND r.source_incarnation=$2::uuid AND COALESCE(r.intent->>'runKey',r.outcome->>'atom_run_key')=$3
      AND COALESCE(r.intent->>'kind',r.outcome->>'atom_kind')='managed_atom_page'`, [row.source_id, row.source_incarnation, p.runKey, p.origin.kind, p.origin.locator]);
  if (batch && batch.puts > 0 && batch.committed === batch.puts && batch.live > 0) return;
  const why = !batch?.puts ? 'that batch published no new atom'
    : batch.committed < batch.puts ? `${batch.puts - batch.committed} of its ${batch.puts} new atom page(s) did not commit`
    : `none of its ${batch.puts} committed replacement atom(s) are live`;
  throw opError('revision_conflict', 'The atom batch\'s replacement generation did not publish, so its earlier atom is kept.',
    `Atom ${row.slug} in source ${row.source_id} would be retired by batch ${p.runKey.slice(0, 12)}, but ${why}; request ${row.request_id} retired nothing. Read the batch receipt; the next atom drain extracts the source again.`,
    { fix: receiptFix(row.request_id) });
}

/**
 * A `managed-atoms` checkpoint `ac` for one page at its current content hash, completed or failed. Keyed on the page id, not
 * the slug it was recorded under (#7462): a rename keeps the row and its content, so it is not a new extraction input.
 */
function managedAtomIdentitySql(page: { sourceId: string; pageId: string; contentHash: string }): string {
  return `ac.op='managed-atoms' AND ac.completed_keys->0->>'sourceId'=${page.sourceId}
    AND ac.completed_keys->0->>'incarnation'=(SELECT incarnation::text FROM sources WHERE id=${page.sourceId})
    AND ac.completed_keys->0->>'kind'='page'
    AND ac.completed_keys->0->>'pageId'=${page.pageId}::text AND ac.completed_keys->0->>'contentHash'=${page.contentHash}`;
}

/** The completed, failure-free `managed-atoms` checkpoint `ac` for one page at its current content hash. */
export function managedAtomCompletedSql(page: { sourceId: string; pageId: string; contentHash: string }): string {
  return `${managedAtomIdentitySql(page)}
    AND ac.completed_keys->0->>'failure' IS NULL`;
}

/**
 * #6325: discovery and the backlog skip a page whose current content completed or is held after repeated failures.
 * #7391: given the current input cap, a partial checkpoint recorded below it (one `releasePartialDispositions` clears) is not skipped.
 * GST-4061: a completion settles the page only while no world withdrawal of its claims (subject the page or '*') is newer
 * than the newest one its run read (`withdrawnAt`, null when it read none), so a withdrawal recorded during the model call
 * still counts; the content hash does not change. A checkpoint written before that key existed compares its write time.
 */
export function managedAtomDiscoverySql(maxInputChars?: string): string {
  return `AND NOT EXISTS (SELECT 1 FROM op_checkpoints ac
  WHERE ${managedAtomIdentitySql({ sourceId: 'p.source_id', pageId: 'p.id', contentHash: 'p.content_hash' })}
    AND ((ac.completed_keys->0->>'failure' IS NULL AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=p.source_id
        AND w.visibility='world' AND w.subject IN ('*', p.slug) AND w.withdrawn_at > CASE WHEN ac.completed_keys->0->'withdrawnAt' IS NOT NULL
          THEN COALESCE((ac.completed_keys->0->>'withdrawnAt')::timestamptz, '-infinity'::timestamptz) ELSE ac.updated_at END))
      OR ac.completed_keys->0->>'held'='true')${maxInputChars ? `
    AND (ac.completed_keys->0->>'partial' IS NULL OR (ac.completed_keys->0->>'partial')::integer >= ${maxInputChars})` : ''})`;
}

export const MANAGED_ATOM_DISCOVERY_SQL = managedAtomDiscoverySql();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parseJsonb = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;

/**
 * GST-4135 / #10886: a managed page offered again after a fence-only edit (e.g. accepting a take, which changes
 * `contentHash` without changing the prose the model reads) or after a world withdrawal that changed nothing the model
 * sees needs no model call when its newest failure-free completion for the same page and locator read the same complete
 * model input (`inputSha256`, keyed by the extractor version). Before recording the completion under the new drain key
 * and `contentHash`, every live managed atom and live generation item for the page is verified against the current
 * visibility, date, hash lineage, withdrawal quotes, and non-empty generation completeness so renamed pages, visibility
 * or date flips, missing/deleted atoms, partial reads, legacy pre-digest checkpoints, and post-withdrawal empty rescans
 * with surviving atoms still extract normally.
 */
export async function reuseManagedAtomCompletion(engine: BrainEngine, session: ManagedAtomSession, origin: AtomOrigin,
  item: AtomPageInput, promptContent: string, page: { visibility: string; date: string | null; legacyInputSha256s?: string[]; omitRows?: ReadonlySet<number> }): Promise<boolean | 'stale_session'> {
  if (session.retry || origin.kind !== 'page' || origin.pageId === null || !origin.revision || !origin.inputSha256 || origin.partialInputChars) return false;
  const pinnedItem: AtomPageInput = item.identity
    ? item
    : { ...item, identity: { pageId: origin.pageId, sourceIncarnation: session.incarnation, revision: origin.revision }, readAt: origin.readAt };
  const ownerKey = atomOwnerKey({ kind: 'page', slug: origin.locator });
  const genKey: GenerationKey = { kind: 'atom', sourceId: session.sourceId, ownerKey };
  const preCandidates = await engine.executeRaw<{ slug: string }>(
    `SELECT DISTINCT slug FROM (
       SELECT a.slug FROM pages a
        WHERE a.source_id=$1 AND a.type='atom' AND a.deleted_at IS NULL
          AND a.frontmatter->>'managed_extraction'='true'
          AND (a.frontmatter->>'source_slug' = ANY(ARRAY[$2::text] || ARRAY(${renamedFromSql}))
            OR a.id IN (SELECT l.to_page_id FROM links l WHERE l.from_page_id=$3 AND l.link_source='atom-provenance'))
       UNION
       SELECT i.item_key AS slug FROM derived_generation_items i
         JOIN derived_generations dg ON dg.id=i.generation_id
        WHERE dg.source_id=$1 AND dg.kind='atom' AND dg.owner_key=$4 AND dg.state='live'
          AND i.action IN ('published','kept','adopted','revived')
     ) c`,
    [session.sourceId, origin.locator, origin.pageId, ownerKey],
  );
  const candidateSlugs = preCandidates.map(row => row.slug);
  const lockedSlugs = new Set(candidateSlugs);
  try {
  return await engine.transaction(async tx => {
    // Acquire the generation writer's locks (sorted page_write_guards + pages FOR UPDATE, then generationKeyLock) before validating.
    await lockGeneration(tx, atomGenerationAdapter, genKey, candidateSlugs);
    const [state] = await tx.executeRaw<{
      archived: boolean;
      incarnation: string;
      canonical_git: boolean;
      last_k: Record<string, unknown> | string | null;
      atoms: Array<{ slug: string; source_slug: string | null; visibility: string | null; date: string | null; source_hash: string | null }> | string;
      gen: { input_pin: string | null; activation_id: string | null; pending_items: number | string; active_items: string[] } | string | null;
    }>(`SELECT
        s.archived,
        s.incarnation::text AS incarnation,
        COALESCE(s.config->>'canonical', '') = 'git' AS canonical_git,
        (SELECT ac.completed_keys->0 FROM op_checkpoints ac
          WHERE ac.op='managed-atoms'
            AND ac.completed_keys->0->>'sourceId'=p.source_id
            AND ac.completed_keys->0->>'incarnation'=s.incarnation::text
            AND ac.completed_keys->0->>'kind'='page'
            AND ac.completed_keys->0->>'pageId'=p.id::text
            AND ac.completed_keys->0->>'failure' IS NULL
          ORDER BY ac.updated_at DESC, ac.fingerprint DESC LIMIT 1) AS last_k,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'slug', a.slug,
            'source_slug', a.frontmatter->>'source_slug',
            'visibility', a.frontmatter->>'visibility',
            'date', a.frontmatter->>'date',
            'source_hash', regexp_replace(COALESCE(a.frontmatter->>'source_hash', ''), '^pending:', '')))
          FROM pages a
         WHERE a.source_id=$1 AND a.type='atom' AND a.deleted_at IS NULL
           AND a.frontmatter->>'managed_extraction'='true'
           AND (a.frontmatter->>'source_slug' = ANY(ARRAY[$2::text] || ARRAY(${renamedFromSql}))
             OR a.id IN (SELECT l.to_page_id FROM links l WHERE l.from_page_id=p.id AND l.link_source='atom-provenance'))), '[]'::jsonb) AS atoms,
        (SELECT jsonb_build_object(
            'input_pin', dg.input_pin,
            'activation_id', dg.activation_id,
            'pending_items', (SELECT count(*)::int FROM derived_generation_items i WHERE i.generation_id=dg.id AND i.pending),
            'active_items', COALESCE((SELECT jsonb_agg(i.item_key ORDER BY i.item_key) FROM derived_generation_items i
              WHERE i.generation_id=dg.id AND i.action IN ('published','kept','adopted','revived')), '[]'::jsonb))
          FROM derived_generations dg
         WHERE dg.source_id=p.source_id AND dg.kind='atom' AND dg.owner_key=$6 AND dg.state='live') AS gen
      FROM pages p
      JOIN sources s ON s.id=p.source_id
     WHERE p.source_id=$1 AND p.slug=$2 AND p.id=$3
       AND p.content_hash=$4 AND p.knowledge_revision=$5::uuid AND p.deleted_at IS NULL
     FOR SHARE OF p, s`,
    [session.sourceId, origin.locator, origin.pageId, origin.contentHash, origin.revision, ownerKey]);
    if (!state) return false;
    if (state.archived || state.incarnation !== session.incarnation) return 'stale_session';
    if (!(await managedPersistenceEnabled(tx))) return 'stale_session';
    const liveWriteThrough = !/^(false|0|off|no)$/i.test(await tx.getConfig('sync.write_through') ?? 'true');
    if (liveWriteThrough !== (session.authority.databaseOnlyReason !== 'disabled_by_config')) return 'stale_session';
    if (session.authority.databaseOnlyReason === 'foreign_checkout' && state.canonical_git) return 'stale_session';
    const expectedBinding = session.observedBinding !== undefined ? session.observedBinding : session.binding;
    const liveBinding = await getWorktreeBinding(tx, session.sourceId, hostIdFor(engine));
    if ((liveBinding?.worktree_id ?? null) !== (expectedBinding?.worktree_id ?? null)
      || (liveBinding && expectedBinding && (liveBinding.state !== expectedBinding.state
        || liveBinding.owner_host_id !== expectedBinding.owner_host_id
        || liveBinding.owner_epoch !== expectedBinding.owner_epoch
        || liveBinding.topology_generation !== expectedBinding.topology_generation
        || liveBinding.git_durability !== expectedBinding.git_durability
        || liveBinding.local_path !== expectedBinding.local_path
        || liveBinding.relative_path !== expectedBinding.relative_path))) {
      return 'stale_session';
    }
    if (!state.last_k) return false;
    if (await hasRetirableAtomCandidate(tx, genKey, (await withdrawnQuoteAtomCandidates(tx, session.sourceId, pinnedItem, promptContent, page.omitRows)).map(c => c.slug))) return false;

    const k = parseJsonb<Record<string, unknown>>(state.last_k);
    const lastContentHash = typeof k.contentHash === 'string' ? k.contentHash : null;
    const digestMatches = k.inputSha256 === origin.inputSha256 || (typeof k.inputSha256 === 'string' && Boolean(page.legacyInputSha256s?.includes(k.inputSha256)));
    if (!lastContentHash || k.locator !== origin.locator || k.partial != null || k.held != null || !digestMatches) {
      return false;
    }

    const atomsContentHash = typeof k.atomsContentHash === 'string' ? k.atomsContentHash : lastContentHash;
    const expectedHash16 = atomsContentHash.slice(0, 16);
    const currentHash16 = origin.contentHash.slice(0, 16);
    const atoms = parseJsonb<Array<{ slug: string; source_slug: string | null; visibility: string | null; date: string | null; source_hash: string | null }>>(state.atoms) ?? [];
    const fits = atoms.every(atom =>
      atom.source_slug === origin.locator
      && (atom.source_hash === expectedHash16 || atom.source_hash === currentHash16)
      && sameInstant(atom.date, page.date)
      && (page.visibility === 'world') === (atom.visibility === 'world'));
    if (!fits) return false;

    const gen = state.gen ? parseJsonb<{ input_pin: string | null; activation_id: string | null; pending_items: number | string; active_items: string[] }>(state.gen) : null;
    if (atoms.some(atom => !lockedSlugs.has(atom.slug))) return false;
    if (gen) {
      if (Number(gen.pending_items) > 0) return false;
      const activeItems = gen.active_items ?? [];
      if (activeItems.some(slug => !lockedSlugs.has(slug))) return false;
      const liveSlugs = new Set(atoms.map(atom => atom.slug));
      if (liveSlugs.size !== activeItems.length || activeItems.some(slug => !liveSlugs.has(slug))) return false;
      if (!gen.input_pin?.startsWith(`${atomsContentHash}:${origin.pageId}:`)) return false;
    }

    const sessionDestination = session.binding?.worktree_id ? `worktree:${session.binding.worktree_id}`
      : session.authority.databaseOnlyReason === 'connector_database' ? 'connector_database' : 'database';
    let priorDestination: string | null = typeof k.destination === 'string' ? k.destination : null;
    let expectedAtomCount = typeof k.atomCount === 'number' ? k.atomCount : null;
    let expectedActivationId = typeof k.activationId === 'string' ? k.activationId : null;
    if ((expectedAtomCount === null || priorDestination === null) && typeof k.requestId === 'string' && UUID_RE.test(k.requestId)) {
      const [receipt] = await tx.executeRaw<{ atoms: number | string | null; activation_id: string | null; worktree_id: string | null; db_only_reason: string | null }>(
        `SELECT CASE WHEN outcome ? 'atoms' THEN (outcome->>'atoms')::int ELSE NULL END AS atoms,
                intent->>'activationId' AS activation_id,
                worktree_id::text AS worktree_id,
                authority->>'databaseOnlyReason' AS db_only_reason
           FROM persistence_requests
          WHERE source_id=$1 AND source_incarnation=$2::uuid AND request_id=$3::uuid AND state='committed'`,
        [session.sourceId, session.incarnation, k.requestId],
      );
      if (receipt) {
        if (expectedAtomCount === null) {
          expectedAtomCount = receipt.atoms === null ? null : Number(receipt.atoms);
          expectedActivationId = expectedAtomCount === 0 ? null : receipt.activation_id;
        }
        if (priorDestination === null) {
          priorDestination = receipt.worktree_id ? `worktree:${receipt.worktree_id}`
            : receipt.db_only_reason === 'connector_database' ? 'connector_database' : 'database';
        }
      }
    }
    if (priorDestination === null) {
      if (sessionDestination !== 'database') return false;
    } else if (priorDestination !== sessionDestination) {
      return false;
    }
    if (expectedAtomCount === null && (atoms.length === 0 || !gen)) return false;
    if (expectedAtomCount !== null) {
      if (expectedAtomCount === 0 && atoms.length > 0) return false;
      if (expectedAtomCount > 0 && atoms.length < expectedAtomCount) return false;
    }
    if (expectedActivationId !== null && gen?.activation_id !== expectedActivationId) return false;

    const nextCheckpoint = JSON.stringify([{
      ...k,
      contentHash: origin.contentHash,
      atomsContentHash,
      destination: sessionDestination,
      inputSha256: origin.inputSha256,
      withdrawnAt: origin.withdrawnAt ?? null,
      ...(expectedAtomCount !== null ? { atomCount: expectedAtomCount } : {}),
      ...(expectedActivationId !== null ? { activationId: expectedActivationId } : {}),
    }]);
    const key = drainKey(session, origin);
    const rows = await tx.executeRaw<{ fingerprint: string }>(
      `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('managed-atoms',$1,$2::text::jsonb)
        ON CONFLICT(op,fingerprint) DO NOTHING RETURNING fingerprint`,
      [key, nextCheckpoint],
    );
    if (!rows.length) {
      // Re-read in a fresh statement so PostgreSQL READ COMMITTED sees a sibling drain that committed while INSERT waited.
      const existing = (await readAtomCheckpoint(tx, key))?.[0];
      return Boolean(existing && existing.failure == null && existing.partial == null && existing.held == null);
    }
    await writeAtomPageState(tx, session.sourceId, pinnedItem, 'complete');
    return true;
  });
  } catch (error) { // capability-refusal-ok: only handles PageSourceMissingError; all other errors are rethrown
    if (error instanceof PageSourceMissingError) return 'stale_session';
    throw error;
  }
}

export interface HeldManagedAtom {
  source_id: string;
  kind: 'page' | 'transcript';
  locator: string;
  request_id: string;
  failure: string;
  attempts: number;
  held_at: string;
  /** #11154: true when the held request's retained payload (or one of its batch children) was compacted and cannot be recovered by batch retry. */
  receipt_expired: boolean;
}

/**
 * #6325: managed atom origins held after MAX_DETERMINISTIC_FAILURES failed extractions of their current
 * content, in the source's current incarnation, that no later run completed. A page whose content
 * changed since is back in the backlog and not listed.
 */
export async function listHeldManagedAtoms(engine: BrainEngine, sourceIds?: string[]): Promise<HeldManagedAtom[]> {
  const rows = await engine.executeRaw<HeldManagedAtom & { attempts: string | number; held_at: string | Date; receipt_expired: boolean }>(
    `SELECT DISTINCT ON (h.completed_keys->0->>'requestId')
        h.completed_keys->0->>'sourceId' AS source_id, h.completed_keys->0->>'kind' AS kind,
        h.completed_keys->0->>'locator' AS locator, h.completed_keys->0->>'requestId' AS request_id,
        h.completed_keys->0->>'failure' AS failure, h.completed_keys->0->>'attempts' AS attempts, h.updated_at AS held_at,
        EXISTS (SELECT 1 FROM persistence_requests pr
          WHERE pr.source_id=s.id AND pr.source_incarnation=s.incarnation
            AND pr.operation='submit_job'
            AND pr.request_id=(CASE WHEN (h.completed_keys->0->>'requestId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (h.completed_keys->0->>'requestId')::uuid END)
            AND (
              (pr.compacted IS TRUE AND pr.intent IS NULL)
              OR (pr.intent IS NOT NULL AND jsonb_typeof(pr.intent->'children')='array'
                AND EXISTS (SELECT 1 FROM persistence_requests child
                  WHERE child.source_id=s.id AND child.source_incarnation=s.incarnation
                    AND child.compacted IS TRUE AND child.intent IS NULL
                    AND child.id=ANY(ARRAY(
                      SELECT CASE WHEN elem ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN elem::uuid END
                        FROM jsonb_array_elements_text(pr.intent->'children') AS elem
                    ))))
            )) AS receipt_expired
       FROM op_checkpoints h JOIN sources s ON s.id=h.completed_keys->0->>'sourceId' AND s.incarnation::text=h.completed_keys->0->>'incarnation'
      WHERE h.op='managed-atoms' AND h.completed_keys->0->>'held'='true'
        AND ($1::text[] IS NULL OR s.id=ANY($1::text[])) AND s.config->>'role' IS DISTINCT FROM $2
        AND (h.completed_keys->0->>'kind'<>'page' OR EXISTS (SELECT 1 FROM pages p WHERE p.source_id=s.id
          AND p.id::text=h.completed_keys->0->>'pageId' AND p.content_hash=h.completed_keys->0->>'contentHash' AND p.deleted_at IS NULL))
        AND NOT EXISTS (SELECT 1 FROM op_checkpoints ac WHERE ac.op='managed-atoms' AND ac.completed_keys->0->>'failure' IS NULL
          AND ac.completed_keys->0->>'sourceId'=s.id AND ac.completed_keys->0->>'incarnation'=s.incarnation::text
          AND ac.completed_keys->0->>'kind'=h.completed_keys->0->>'kind'
          AND (CASE WHEN h.completed_keys->0->>'kind'='page' THEN ac.completed_keys->0->>'pageId'=h.completed_keys->0->>'pageId'
            ELSE ac.completed_keys->0->>'locator'=h.completed_keys->0->>'locator' END)
          AND ac.completed_keys->0->>'contentHash'=h.completed_keys->0->>'contentHash')
      ORDER BY h.completed_keys->0->>'requestId', h.updated_at`, [sourceIds ?? null, STORAGE_ROLE]);
  return rows.map(row => ({ ...row, attempts: Number(row.attempts), held_at: new Date(row.held_at).toISOString(), receipt_expired: Boolean(row.receipt_expired) }))
    .sort((a, b) => a.source_id.localeCompare(b.source_id) || a.locator.localeCompare(b.locator));
}
