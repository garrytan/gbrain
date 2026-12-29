import { isConnectorSourceKind } from './connector-identity.ts';
import type { BrainEngine, NewFact } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { normalizeTargetFences } from '../fence-repair/import-step.ts';
import { wholeBodySnapshot } from './segmented-apply.ts';
import type { FactsBackstopCtx } from '../facts/backstop.ts';
import { factEventTime } from '../facts/event-time.ts';
import { ENTITY_HINTS_CAP, type ExtractedFact, type FactEmbeddingSignature } from '../facts/extract.ts';
import { readFactsEmbeddingDim } from '../embedding-dim-check.ts';
import { currentEmbeddingSignature } from '../embedding.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { hostFix, opTransport, readFix } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { resolveEntitySlugWithSource } from '../entities/resolve.ts';
import { resolveEntityForSave } from '../entities/name-key.ts';
import { offRulePage } from '../rules/admission.ts';
import { appendContextNote, type InferredVia } from '../facts/subject-infer.ts';
import { inferenceNote } from '../facts/subject-infer-write.ts';
import { resolveDefaultVisibility } from '../facts/visibility.ts';
import { FACT_WITHDRAWN_MESSAGE, withdrawnFromDetail } from '../facts/withdrawal.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { authorizeStoredRequest, authorizeWrite, submissionAuthority } from './authority.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { initializeLocalPersistence } from './page-mutations.ts';
import { prepareFileTarget } from './page-prepare.ts';
import { currentVerifiedLocalWriter, hostIdFor } from './identity.ts';
import { checkoutRefreshRefusal } from './refresh-hold.ts';
import { getWorktreeBinding, managedPersistenceEnabled, probeWorktreeWriter, type WorktreeBinding } from './ownership.ts';
import { authorizeFactsBackstop } from './effect-facts.ts';
import { admitWriteInTransaction, getWriteRequest, getWriteRequestById, receiptFor } from './journal.ts';
import { assertPersistenceAccepting, awaitWrite, persistenceConsumerConfig, writeResponse } from './service.ts';
import { MaintenanceWriteWait } from './maintenance-wait.ts';
import { CONSUMER_LIVE_MS } from './consumer-heartbeat.ts';
import { digest, requireUuid, sha256 } from './digest.ts';
import { isTerminal, type WriteAuthority, type WriteRequest } from './model.ts';
import type { WriteReceipt } from './types.ts';
import { FACTS_BATCH_INCOMPLETE_MESSAGE, isEntityMovedRefusal } from './verb-errors.ts';
import { assertAmbientCaptureAdmissible, captureGateLaneForSource } from '../facts/capture-sources.ts';
import { declareDerivation, type DerivationDeclaration } from '../trust/taint.ts';
import type { TaintInput, WriteTrust } from '../trust/tier.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { withSpeakerNote } from '../facts/speaker-context.ts';
import { refusedFence, type RefusedFence } from '../fence-repair/refusal.ts';

export interface ManagedFactsResult {
  inserted: number; duplicate: number; superseded: number; fact_ids: number[]; entity_slugs: string[]; write_requests: WriteReceipt[];
  /** #6506: candidates the automatic extraction skipped because the exact claim was forgotten in this source and visibility. */
  withdrawn_skipped?: number;
  /** #6333 shadow: same-page rewordings the managed preparer counted; nothing was dropped. */
  would_dedup_same_page?: number;
  /** sb2-02 (GST-5459): near-duplicate cosine drops vetoed (under 'on') or observed (under 'shadow') by the dedup safety guard. */
  dedup_vetoed?: number;
  /** GBRA-130 A-36: entity requests that ended refused for their own page; the other entities' facts committed. */
  refused?: ManagedFactsRefusal[];
  /** #13277: the refusals above that a stored facts or takes fence caused, located. */
  refused_fences?: RefusedFence[];
  /** #13277: the pages among the refusals above that were deleted since; nothing can take their facts any more. */
  refused_gone?: string[];
}
/** What a batch's refused entity requests say, on its result or on the error thrown when no page took its facts. */
export type StoredFactRefusals = Required<Pick<ManagedFactsResult, 'refused' | 'refused_fences' | 'refused_gone'>>;
export interface ManagedFactsRefusal { slug: string; code: string; request_id: string }
export interface ManagedFactsDestinationRefusal {
  source_id: string;
  origin_slug: string | null;
  original_request_id: string | null;
  target_slug: string;
  target_request_id: string;
  state: string;
  error_code: string | null;
  reason: string | null;
  error_message: string | null;
}
export interface ManagedFactsRefusalAttribution {
  source_id: string;
  origin_slug: string | null;
  original_request_id: string | null;
  target_slug: string;
  target_request_id: string;
  error_code: string | null;
  reason: string | null;
  destinations: ManagedFactsDestinationRefusal[];
}
const FACTS_REFUSAL_ATTRIBUTION = Symbol.for('gbrain.factsRefusalAttribution');
const STORED_FACT_REFUSALS = Symbol('gbrain.storedFactRefusals');
const SAVE_AGAIN_AT = Symbol('gbrain.saveAgainAt');
/** #14013: when a failed save behind `err` may be made again (ms), or null when it waits for no time. */
export const factSaveAgainAt = (err: unknown): number | null => (err as Record<symbol, number> | null)?.[SAVE_AGAIN_AT] ?? null;
const PRE_EXTRACTION_WRITER_BUSY = Symbol('gbrain.preExtractionWriterBusy');
export function isPreExtractionWriterBusy(err: unknown): err is OperationError {
  return err instanceof OperationError
    && err.code === 'writer_lock_unavailable'
    && err.writeRequest === undefined
    && (err as unknown as Record<symbol, unknown>)[PRE_EXTRACTION_WRITER_BUSY] === true;
}
export interface ManagedFactOrigin { slug: string; pageId: number; revision: string; }
export type FrozenExtractedFact = Omit<NewFact, 'embedding' | 'valid_from' | 'valid_until' | 'expired_at'> & {
  embedding: number[] | null; valid_from: string | null; valid_until: string | null;
  original_entity_slug?: string | null;
  /** #5836: a write-time inferred subject dedups exact text only, never superseding or dropping a similar fact. */
  entity_inferred?: InferredVia;
};
export interface ManagedFactIntent extends Record<string, unknown> {
  kind: 'managed_facts_entity' | 'managed_facts_complete';
  batchKey: string; inputDigest: string; origin: ManagedFactOrigin | null; originalRequestId: string | null;
  expected_revision?: string; facts?: FrozenExtractedFact[]; children?: string[];
  /** Direct single-fact writes keep writeSingleFact's supersession rule. */
  supersede?: true;
  /** #13216: writeSingleFact's `extracted`: the one saved fact these facts may replace, and only identical text is a duplicate. */
  extracted?: { updates: number | null };
  /**
   * #6506: automatic extraction only. A candidate whose exact claim was forgotten or purged in this source, or that the
   * user replaced since the page of `origin` said it (#13259), is skipped and counted (`withdrawn_skipped`) instead of
   * refusing the entity's whole group; a purge committed after the facts were prepared still refuses it. Explicit writers
   * (remember, the fence writers) never set it and keep the refusal. Frozen in the stored intent, so a replay and a
   * resumed batch decide exactly as the admission did.
   */
  withdrawn?: 'skip';
  /**
   * writeSingleFact only: a `memory/unattributed` row keeps the resolver's
   * fallback slug as its entity (no row number), so dedup stays per entity.
   */
  attribute_fallback?: true;
  embedding?: FactEmbeddingSignature | null;
  /**
   * #14145: a request made again (readmitMovedFacts) is written at the revision its page has when it is prepared. The facts
   * never depended on that page's text; bound to the revision read at admission, it loses the page to every other note in turn.
   */
  at_current_revision?: true;
  /** #6091: the ambient capture lane (`hook:*`, `sweep:*`) the facts came from; admission re-checks its gate. */
  capture_source?: string;
  /** #5575 I2: the extraction's taint, declared at prompt-build time (trust/taint.ts). */
  derivation?: DerivationDeclaration;
  /**
   * #6898 follow-up: set when the entity's facts were split into parts of at most
   * MANAGED_FACTS_PUBLICATION_MAX facts, each its own request and publication. `deferred_facts` counts
   * the facts left to later parts and `follow_up` names their request ids; both are copied into the
   * part's receipt, so a part never reads as the whole group (the batch's completion request does).
   */
  part?: ManagedFactsPart;
}
export interface ManagedFactsPart { index: number; of: number; deferred_facts: number; follow_up: string[] }
export interface ManagedFactsSession {
  authority: WriteAuthority; binding: WorktreeBinding | null; config: GBrainConfig;
  batchKey: string; inputDigest: string; origin: ManagedFactOrigin | null; originalRequestId: string | null;
  completionRequestId: string;
  embedding?: FactEmbeddingSignature | null;
  /** #6048: the batch is keyed by its input alone and the caller asked to re-admit facts the canonical file check refused. */
  fileRefusalRetry?: boolean;
  /** #6506: the batch is keyed by its input alone (no request id), so a stored withdrawal refusal would replay on every run. */
  inputKeyed?: boolean;
  /** #14013: when a failed save may be made again (ms), set while that time is ahead. */
  saveAgainAt?: number;
  /** #13277: this run admitted a follow-up batch, so a refusal that is left was tried against the pages as they are now. */
  readmitted?: boolean;
  /**
   * #7602: automatic extraction with no caller request id re-admits an entity request refused because its entity page
   * moved, at the page's current revision. Explicit fact writers (remember, the fence writers) leave it unset and keep the refusal.
   */
  entityMoveRetry?: boolean;
  /** #6091: set when the facts come from an ambient capture lane. */
  captureSource?: string;
  /**
   * GBRA-130 A-36: automatic extraction reports an entity refused for its own page under `refused` instead of throwing,
   * so a replay returns the committed entities' counts. Explicit fact writers leave it unset and keep the refusal.
   */
  reportRefusals?: boolean;
  derivation?: DerivationDeclaration;
  /**
   * #6778: the publish wait, one budget per session: 30 s bounded by the job's deadline
   * (FactsBackstopCtx.deadlineAtMs), zero for later publishes once one is still pending.
   */
  wait: MaintenanceWriteWait;
  /** The job's abort signal: a cancelled job stops waiting at once and its write stays pending. */
  signal?: AbortSignal;
}

/** #6048: follow-up batches one extraction may admit for each followed refusal walk (file check, withdrawal, #7602 moved entity). */
export const MAX_FILE_REFUSAL_RETRIES = 3;

/**
 * #14013: hours each new try of a failed save waits after the failure before it. The first three wait for nothing, so a run
 * started once the disk has room saves the facts; all of them end within the 30 days the failed request keeps its facts.
 */
const FAILED_SAVE_WAIT_HOURS = [0, 0, 0, 1, 6, 36, 168, 168] as const;
export const MAX_FAILED_SAVE_RETRIES = FAILED_SAVE_WAIT_HOURS.length;

/**
 * #6898 follow-up: the most facts one entity request publishes. A publication holds the brain-wide
 * persistence_counters row from its admission check to its commit, and each fact adds a dedup check and
 * an index insert to that window (measured ~3.5 ms per fact on Postgres; 200 facts on a 1.6 MB entity page
 * held it 1.2 s, past the 1 s lock_timeout every other admission waits under). A larger group is admitted
 * as parts in the same batch, published one after another in queue order.
 */
export const MANAGED_FACTS_PUBLICATION_MAX = 50;

const receiptFix = (requestId: string): Action => readFix('Reads the fact request\'s durable receipt: its operation, state and outcome, read-only.',
  { argv: ['gbrain', 'write-request', '--', requestId], mcp: { tool: 'get_write_request', arguments: { request_id: requestId } } });
const pageFix = (sourceId: string, slug: string): Action => readFix(`Shows page ${slug} in source ${sourceId} as it is now, with its revision.`,
  { argv: ['gbrain', 'get', '--source', sourceId, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId } } });
const ownerStatusFix = (sourceId: string): Action => readFix(`Shows source ${sourceId}'s canonical owner, its state and any write in flight, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
const embeddingsFix = (): Action => readFix('Reports the brain\'s embedding model, dimensions and vector columns, read-only.',
  { argv: ['gbrain', 'doctor', '--only', 'embeddings', '--json'] });

function managedFactRequestId(batchKey: string, slug: string, part = 1): string {
  const hex = digest(part === 1 ? [batchKey, slug] : [batchKey, slug, part]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function validateManagedFactsCompletion(engine: BrainEngine, session: ManagedFactsSession, prior: WriteRequest): Promise<void> {
  await authorizeStoredRequest(engine, prior);
  const inputDigest = prior.intent?.inputDigest ?? prior.outcome?.input_digest;
  if (prior.operation !== 'extract_facts' || prior.slug !== '__managed_facts_complete__'
    || prior.source_id !== session.authority.sourceId || prior.source_incarnation !== session.authority.sourceIncarnation
    || inputDigest !== undefined && inputDigest !== session.inputDigest) {
    throw opError('idempotency_conflict', 'This request ID already belongs to another operation or extraction input.',
      `Request ${prior.request_id} was already accepted for a different operation or extraction input, so nothing was admitted. Give this extraction a new request_id; read the receipt to see what the original request did.`,
      { fix: receiptFix(prior.request_id) });
  }
  if (prior.compacted && !prior.intent && isTerminal(prior) && prior.state !== 'committed') {
    const error = new OperationError('facts_payload_expired', 'The accepted fact extraction failed and its retained payload has expired.',
      'Inspect the original receipt. Any new extraction requires separate approval and a new request identity.');
    error.writeRequest = receiptFor(prior);
    throw error;
  }
  if (inputDigest !== session.inputDigest) throw opError('idempotency_conflict', 'The retained fact request cannot verify this extraction input.',
    `Request ${prior.request_id} no longer retains the input digest needed to prove it matches this extraction, so nothing was admitted. Read its receipt; a new extraction needs a new request_id.`,
    { fix: receiptFix(prior.request_id) });
}

export async function resolveManagedFactsEmbedding(engine: BrainEngine, config: GBrainConfig,
  lock = false): Promise<FactEmbeddingSignature | null> {
  const rows = await engine.executeRaw<{ key: string; value: string }>(`SELECT key,value FROM config
    WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key${lock ? ' FOR SHARE' : ''}`);
  const values = Object.fromEntries(rows.map(row => [row.key, row.value]));
  if (values.embedding_disabled !== undefined && values.embedding_disabled !== 'true' && values.embedding_disabled !== 'false') {
    throw opError('embedding_configuration', 'Selected brain embedding_disabled must be true or false.',
      'The brain\'s embedding_disabled setting is neither true nor false, so fact extraction stopped before admission. Read it, then have the user set it to true or false with gbrain config set embedding_disabled.',
      { fix: readFix('Shows the stored embedding_disabled value and the plane it comes from, read-only.', { argv: ['gbrain', 'config', 'get', 'embedding_disabled'] }) });
  }
  if (config.embedding_disabled || values.embedding_disabled === 'true') return null;
  const model = values.embedding_model;
  if (!model) return null;
  const dimensions = /^[1-9]\d*$/.test(values.embedding_dimensions ?? '') ? Number(values.embedding_dimensions) : null;
  if (!/[:/]/.test(model) && /^[^\s]+$/.test(model) && dimensions) {
    // #6113: a legacy row stores the model without its provider. Name the one supported rewrite (a preview first).
    const signature = currentEmbeddingSignature();
    const gateway = signature ? signature.slice(0, signature.lastIndexOf(':')) : null;
    const target = gateway?.endsWith(`:${model}`) ? gateway : null;
    throw opError('embedding_configuration', 'The selected brain records its embedding model without a provider, so facts cannot be embedded.',
      `The brain's embedding_model row is ${JSON.stringify(model)} with no provider prefix (a row from an older install), so fact extraction stopped before admission; gbrain config set cannot change it. `
      + `Preview the supported rewrite with gbrain migrate embeddings --to ${target ?? `<provider>:${model}`} --dry-run and show the user its cost: it re-embeds active facts, so applying it needs the user's paid authorization.`,
      { fix: target ? readFix(`Previews rewriting the brain's embedding identity to ${target}, read-only.`, { argv: ['gbrain', 'migrate', 'embeddings', '--to', target, '--dry-run'] }) : embeddingsFix() });
  }
  if (!/^[^\s:]+:[^\s]+$/.test(model) || !dimensions || !Number.isSafeInteger(dimensions)) {
    throw opError('embedding_configuration', 'The selected brain has no verifiable facts embedding model and dimensions.',
      `The brain's embedding_model (${JSON.stringify(model)}) is not provider:model or embedding_dimensions is not a positive integer, so fact extraction stopped before admission. Check embedding readiness; correcting the configuration is the user's decision.`,
      { fix: embeddingsFix() });
  }
  const shape = await readFactsEmbeddingDim(engine);
  if (!shape.exists || !shape.columnType || shape.dims !== dimensions) {
    throw opError('embedding_configuration', 'The selected brain facts embedding provenance does not match its vector column.',
      `The facts vector column ${shape.exists ? `holds ${shape.dims ?? 'unknown'}-dimension vectors` : 'is missing'}, but ${model} is configured for ${dimensions}, so fact extraction stopped before admission. Check embedding readiness and show the user the mismatch.`,
      { fix: embeddingsFix() });
  }
  return { model, dimensions };
}

export async function assertManagedFactsEmbedding(engine: BrainEngine, config: GBrainConfig,
  expected: FactEmbeddingSignature | null | undefined, lock = false): Promise<void> {
  const current = await resolveManagedFactsEmbedding(engine, config, lock);
  if (!expected || !current || expected.model !== current.model || expected.dimensions !== current.dimensions) {
    throw opError('embedding_configuration', 'The selected brain facts embedding policy or model changed; retained vectors cannot be installed.',
      `The facts embedding changed from ${expected ? `${expected.model} (${expected.dimensions})` : 'none'} to ${current ? `${current.model} (${current.dimensions})` : 'none'} after the facts were embedded, so nothing was admitted. Run the extraction again (the same request_id is safe: nothing was accepted) to embed under the current model.`,
      { fix: embeddingsFix() });
  }
}

export async function prepareManagedFactsSession(ctx: FactsBackstopCtx,
  input: { turnText: string; pageSlug?: string }, derivation?: { trust: WriteTrust; inputs: readonly TaintInput[] }): Promise<ManagedFactsSession | null> {
  const engine = ctx.engine;
  if (!(await managedPersistenceEnabled(engine))) return null;
  assertPersistenceAccepting(engine);
  const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT incarnation,archived,local_path,config->>'kind' AS kind FROM sources WHERE id=$1", [ctx.sourceId]);
  if (!source || source.archived) throw opError('source_changed', 'The fact extraction source is unavailable.',
    `Source ${ctx.sourceId} is missing or archived, so no facts were extracted. Extract into an active source, or restore ${ctx.sourceId} first (the user's decision).`,
    { fix: readFix('Lists the registered sources with their archived state, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  let authority: WriteAuthority;
  let origin: ManagedFactOrigin | null = null;
  if (ctx.persistenceRequestId) {
    const original = await getWriteRequestById(engine, requireUuid(ctx.persistenceRequestId));
    if (!original || original.state !== 'committed' || original.source_id !== ctx.sourceId || original.source_incarnation !== source.incarnation || original.slug !== input.pageSlug) {
      throw opError('permission_denied', 'Fact extraction requires its original committed page authority.',
        `The page write that triggered fact extraction for ${input.pageSlug ?? 'this turn'} in source ${ctx.sourceId} is not a committed write of that page, so nothing was extracted. Read the write's receipt; facts are extracted only after it commits.`,
        original ? { fix: receiptFix(original.request_id) } : {});
    }
    await authorizeFactsBackstop(engine, original);
    authority = structuredClone(original.authority);
  } else {
    let operation = ctx.operationContext;
    if (!operation) {
      const verified = currentVerifiedLocalWriter();
      const job = currentSubmissionAuthority();
      if (job && job.kind !== 'application' || ctx.remote !== false && !verified && job?.kind !== 'application') {
        throw opError('writer_coordinator_required', 'Managed facts require the original operation or durable job authority before extraction.',
          `Fact extraction for source ${ctx.sourceId} ran outside an operation or durable job, so it has no authority to publish; nothing was extracted. Submit it as the extract_facts operation (an MCP tool call, or gbrain call extract_facts on the brain host).`);
      }
      operation = { engine, remote: verified?.remote ?? false, sourceId: ctx.sourceId, config: { engine: engine.kind } } as OperationContext;
    }
    if (operation.engine !== engine || operation.sourceId && operation.sourceId !== ctx.sourceId) throw opError('permission_denied', 'The extraction context does not match its source.',
      `The calling operation targets ${operation.sourceId ? `source ${operation.sourceId}` : 'another brain'}, but extraction was asked to write into source ${ctx.sourceId}; nothing was extracted. Run the extraction with the same source as its operation.`);
    await initializeLocalPersistence(operation);
    authority = await submissionAuthority(operation, 'extract_facts', ctx.sourceId, source.incarnation, input.pageSlug ?? 'memory/unattributed');
  }
  if (authority.slugPrefixes !== null || authority.restrictedNamespace || authority.delegated) {
    throw opError('permission_denied', 'Multi-entity fact extraction requires an unconfined source grant.',
      `This writer's grant on source ${ctx.sourceId} is limited to slug prefixes, a restricted namespace or a delegation, so it cannot write facts across entities; nothing was extracted. Save a single fact inside the grant with remember, or ask the brain host's operator for a source-wide grant.`,
      { fix: ctx.operationContext
        ? hostFix(ctx.operationContext, opTransport(ctx.operationContext) === 'http' ? ['gbrain', 'auth', 'clients', '--json'] : ['gbrain', 'auth', 'local-writer', 'list', '--json'],
          'Shows the connection\'s current grant so the operator can decide whether to widen it to the whole source.')
        : readFix('Shows the CLI writer registrations and their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  }
  await authorizeWrite(engine, authority, 'extract_facts', input.pageSlug ?? 'memory/unattributed');
  for (const hint of ctx.entityHints?.slice(0, ENTITY_HINTS_CAP) ?? []) {
    const resolved = await resolveEntitySlugWithSource(engine, ctx.sourceId, hint);
    if (resolved && resolved.source !== 'fallback_slugify') {
      await authorizeWrite(engine, authority, 'extract_facts', resolved.slug);
      await authorizePageVisibility(engine, authority, resolved.slug);
    }
  }
  if (input.pageSlug) {
    await authorizePageVisibility(engine, authority, input.pageSlug);
    const snapshot = await engine.readPageSnapshot(input.pageSlug, { sourceId: ctx.sourceId });
    if (!snapshot || snapshot.sourceIncarnation !== source.incarnation || snapshot.page.compiled_truth !== input.turnText) {
      throw opError('revision_conflict', 'The source page changed before fact extraction.',
        `Page ${input.pageSlug} in source ${ctx.sourceId} no longer holds the text being extracted, so nothing was extracted. Read the current page and extract from its current text.`,
        { fix: pageFix(ctx.sourceId, input.pageSlug) });
    }
    origin = { slug: input.pageSlug, pageId: snapshot.page.id, revision: snapshot.revision };
    if (ctx.persistenceRequestId) {
      const original = (await getWriteRequestById(engine, ctx.persistenceRequestId))!;
      let authorizedRevisionMatches = original.outcome?.revision === snapshot.revision;
      if (!authorizedRevisionMatches) {
        const { readDerivedCoverageRowSql } = await import('../engine-sql/derived-coverage.ts');
        const { computeExtractableContentHash, isMissingDerivedCoverageSchemaError } = await import('../facts/durable-coverage.ts');
        const cov = await readDerivedCoverageRowSql(engine, Number(snapshot.page.id), 'facts_backstop')
          .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
        const wp = cov?.write_policy;
        if (cov && cov.authority_request_id === ctx.persistenceRequestId && wp?.authority_revision === snapshot.revision) {
          authorizedRevisionMatches = wp.authority_extractable_hash != null
            && wp.authority_extractable_hash === computeExtractableContentHash(snapshot.page.compiled_truth);
        }
      }
      if (!authorizedRevisionMatches) throw opError('revision_conflict', 'The original page write has been superseded.',
        `A newer write replaced page ${input.pageSlug} in source ${ctx.sourceId} after request ${original.request_id} committed, so facts are not extracted from the superseded revision. Nothing needs resubmitting: the newer revision's write runs its own extraction.`,
        { fix: pageFix(ctx.sourceId, input.pageSlug) });
    }
  }
  const binding = await getWorktreeBinding(engine, ctx.sourceId);
  const root = source.local_path || (ctx.sourceId === 'default' ? await engine.getConfig('sync.repo_path') : null);
  const writeThrough = !/^(false|0|off|no)$/i.test(await engine.getConfig('sync.write_through') ?? 'true');
  // An unbound connector source is database-only by design (connector_database), like its connector sync.
  const connectorDatabase = writeThrough && !binding && isConnectorSourceKind(source.kind);
  if (writeThrough && root && !binding && !connectorDatabase) throw opError('owner_unavailable', 'The fact source has no canonical owner; extraction has not started.',
    `Source ${ctx.sourceId} has a checkout but no canonical owner, so facts cannot be written through to it. Check writer status; claiming the checkout is the user's decision on the brain host.`,
    { fix: ownerStatusFix(ctx.sourceId) });
  if (writeThrough && binding) {
    if (binding.state !== 'active' || !binding.owner_host_id) throw opError('owner_unavailable', 'The canonical fact writer is unavailable; extraction has not started.',
      `Source ${ctx.sourceId}'s canonical worktree is ${binding.state}, not active, so facts cannot be published yet. Check writer status and extract again once the owner is active.`,
      { fix: ownerStatusFix(ctx.sourceId) });
    if (binding.owner_host_id === hostIdFor(engine)) {
      if (!await probeWorktreeWriter(binding, engine)) {
        const busyErr = opError('writer_lock_unavailable', 'The canonical fact writer is busy; extraction has not started.',
          `Another write holds source ${ctx.sourceId}'s canonical writer. Nothing was admitted, so run the extraction again once the writer is idle (the same request_id is safe).`,
          { fix: ownerStatusFix(ctx.sourceId) });
        Object.defineProperty(busyErr, PRE_EXTRACTION_WRITER_BUSY, { value: true, enumerable: false, configurable: false });
        throw busyErr;
      }
    }
  }
  if (!writeThrough) authority.databaseOnlyReason = 'disabled_by_config';
  else if (connectorDatabase) authority.databaseOnlyReason = 'connector_database';
  else if (!binding) authority.databaseOnlyReason = 'no_repo_configured';
  const textHash = ctx.persistenceRequestId && input.pageSlug
    ? (await import('../facts/durable-coverage.ts')).computeExtractableContentHash(input.turnText)
    : sha256(input.turnText);
  const inputDigest = digest(ctx.requestIntent ?? { text: textHash, source: ctx.source, sessionId: ctx.sessionId, entityHints: ctx.entityHints ?? [],
    visibility: ctx.visibility ?? null, validFrom: ctx.validFrom?.toISOString() ?? null, sourceSlug: ctx.sourceSlug ?? null,
    model: ctx.model ?? null, filter: ctx.notabilityFilter ?? 'all' });
  const seed = ctx.persistenceRequestId ?? (ctx.requestId ? requireUuid(ctx.requestId) : inputDigest);
  const batchKey = digest(['managed-facts-v1', authority.principal, source.incarnation, seed]);
  // With no caller config, admit under the config this process's consumer prepares with, so the embedding signature
  // checked at admission is the one checked at preparation (a keyless consumer never receives embedded facts).
  const config = ctx.operationContext?.config ?? ctx.config ?? persistenceConsumerConfig(engine) ?? { engine: engine.kind } as GBrainConfig;
  const session: ManagedFactsSession = { authority, binding: writeThrough ? binding : null, config,
    batchKey, inputDigest, origin, originalRequestId: ctx.persistenceRequestId ?? null,
    completionRequestId: ctx.requestId ? requireUuid(ctx.requestId) : managedFactRequestId(batchKey, '__managed_facts_complete__'),
    // #7439: a page-triggered job keeps its write's batch identity on retry, so its retained file refusal is
    // rechecked once the hold clears instead of replayed forever. #7402: a caller's explicit request_id keeps
    // returning its own recorded outcome, so it never rechecks.
    fileRefusalRetry: !ctx.requestId && (!!ctx.persistenceRequestId || ctx.reAdmitFileRefusals === true && seed === inputDigest),
    inputKeyed: seed === inputDigest,
    wait: new MaintenanceWriteWait(ctx.deadlineAtMs ?? null), ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    ...(captureGateLaneForSource(ctx.source) ? { captureSource: ctx.source } : {}),
    ...(derivation ? { derivation: declareDerivation(derivation.trust, derivation.inputs) } : {}) };
  const prior = await getWriteRequest(engine, authority.principal, session.completionRequestId);
  // A sweep's part is read again once its retained facts expired (resumeSweepPart), so its batch is checked there.
  if (prior && !sweepPart(session)) await validateManagedFactsCompletion(engine, session, prior);
  return session;
}

/**
 * GBRA-130 A-36: codes one entity request ends on for reasons of its own page (changed, segmented, fence or content
 * refused). Automatic extraction reports them under `refused` and keeps the committed entities' counts. A file-check
 * refusal (`source_changed`) and a withdrawal refusal are not among them: they keep the batch refused, so the
 * follow-up walks (#6048, #6506) re-admit their retained facts once the cause clears. An automatic extraction follows a
 * `revision_conflict` whose entity page moved (#7602, followEntityMoves) before it reports it.
 */
const ENTITY_REFUSAL_CODES: ReadonlySet<string> = new Set(['revision_conflict', 'invalid_fence', 'target_fence_malformed', 'page_body_segmented',
  'invalid_params', 'page_identity_changed', 'page_not_found', 'request_too_large', 'payload_too_large']);

/**
 * Every row is awaited and collected before anything throws. A refused entity (ENTITY_REFUSAL_CODES) is reported when
 * the session asks for it and another entity committed, and the completion receipt that only says the batch is
 * incomplete is not a failure of its own; any other terminal row, then a still-pending one, then a refusal with
 * nothing committed beside it, throws as its receipt.
 */
export function destinationRefusalReason(row: WriteRequest, err?: OperationError): string | null {
  const detail = row.error_detail as { origin?: unknown; reason?: unknown } | null | undefined;
  if (typeof detail?.origin === 'string' && detail.origin) return detail.origin;
  if (typeof detail?.reason === 'string' && detail.reason) return detail.reason;
  if (row.error_code === 'source_changed') {
    if (row.error_message === 'The canonical file was removed outside coordinated publication.') return 'canonical_file_missing';
    if (row.error_message === 'The canonical file contains an uncoordinated local edit.') return 'file_database_drift';
    if (row.error_message?.includes('preparation_stalled')) return 'sync_held';
  }
  if (typeof err?.reason === 'string' && err.reason) return err.reason;
  if (typeof err?.detail === 'string' && /^[a-z0-9_:-]+$/i.test(err.detail)) return err.detail;
  return row.error_code ?? null;
}

export function factsRefusalAttribution(err: unknown): ManagedFactsRefusalAttribution | null {
  if (!err || typeof err !== 'object') return null;
  const attached = (err as Record<symbol, unknown>)[FACTS_REFUSAL_ATTRIBUTION];
  return attached && typeof attached === 'object' ? attached as ManagedFactsRefusalAttribution : null;
}

/** The refusals behind an error collectManagedFacts threw because no page took the batch's facts, or null for any other error. */
export const storedFactRefusals = (err: unknown): StoredFactRefusals | null =>
  (err as Record<symbol, StoredFactRefusals> | null | undefined)?.[STORED_FACT_REFUSALS] ?? null;

async function describeRefusals(engine: BrainEngine, rows: WriteRequest[]): Promise<StoredFactRefusals> {
  const out: StoredFactRefusals = { refused: rows.map(row => ({ slug: row.slug, code: row.error_code!, request_id: row.request_id })), refused_fences: [], refused_gone: [] };
  for (const row of rows) {
    if (await refusedPageGone(engine, row)) out.refused_gone.push(row.slug);
    else out.refused_fences.push(...refusedFence(row.slug, row));
  }
  return out;
}

const refusedPageGone = async (engine: BrainEngine, row: WriteRequest): Promise<boolean> =>
  row.page_id !== null && !await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });

function toDestinationRefusal(
  row: WriteRequest,
  fallbackOrigin: string | null,
  fallbackOriginalRequestId: string | null,
  err?: OperationError,
): ManagedFactsDestinationRefusal {
  const intent = row.intent as ManagedFactIntent | null;
  return {
    source_id: row.source_id,
    origin_slug: intent?.origin?.slug ?? fallbackOrigin,
    original_request_id: intent?.originalRequestId ?? fallbackOriginalRequestId,
    target_slug: row.slug,
    target_request_id: row.request_id,
    state: row.state,
    error_code: row.error_code,
    reason: destinationRefusalReason(row, err),
    error_message: row.error_message,
  };
}

function throwAttributedWriteResponse(
  row: WriteRequest,
  session: ManagedFactsSession,
  uncommittedEntities: WriteRequest[],
  markNonRetryable = false,
): void {
  try {
    writeResponse(row);
  } catch (error) {
    if (error instanceof OperationError) {
      if (markNonRetryable) error.retryable = false;
      if (session.saveAgainAt !== undefined) Object.defineProperty(error, SAVE_AGAIN_AT, { value: session.saveAgainAt, enumerable: false });
      const primary = isEntityRequest(row) ? row : uncommittedEntities[0];
      if (primary) {
        const originSlug = session.origin?.slug ?? null;
        const originalRequestId = session.originalRequestId ?? null;
        const seen = new Set<string>();
        const destinations: ManagedFactsDestinationRefusal[] = [];
        for (const candidate of [primary, ...uncommittedEntities]) {
          if (seen.has(candidate.request_id)) continue;
          seen.add(candidate.request_id);
          destinations.push(toDestinationRefusal(candidate, originSlug, originalRequestId, candidate === row ? error : undefined));
        }
        const first = destinations[0]!;
        const attribution: ManagedFactsRefusalAttribution = {
          source_id: primary.source_id,
          origin_slug: first.origin_slug,
          original_request_id: first.original_request_id,
          target_slug: first.target_slug,
          target_request_id: first.target_request_id,
          error_code: first.error_code,
          reason: first.reason,
          destinations,
        };
        Object.defineProperty(error, FACTS_REFUSAL_ATTRIBUTION, { value: attribution, enumerable: false, configurable: true });
      }
    }
    throw error;
  }
}

async function collectManagedFacts(engine: BrainEngine, session: ManagedFactsSession, rows: WriteRequest[]): Promise<ManagedFactsResult> {
  const result: ManagedFactsResult = { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [], write_requests: [] };
  const refused: WriteRequest[] = [];
  const failedEntities: WriteRequest[] = [];
  let pending: WriteRequest | null = null;
  let failed: WriteRequest | null = null;
  let committed = 0;
  for (const row of rows) {
    if ((row.intent?.inputDigest ?? row.outcome?.input_digest) !== session.inputDigest) throw opError('idempotency_conflict', 'The fact request ID was already used with different extraction input.',
      `Request ${row.request_id} in source ${row.source_id} was accepted for different extraction input, so this extraction was not merged into it. Give this extraction a new request_id; read the receipt to see the original.`,
      { fix: receiptFix(row.request_id) });
    await authorizeStoredRequest(engine, row);
    const finished = session.wait.observe((await awaitWrite(engine, row, session.config, { waitMs: session.wait.ms(), signal: session.signal })).row);
    result.write_requests.push(receiptFor(finished));
    if (finished.state !== 'committed') {
      if (!isTerminal(finished)) pending ??= finished;
      else if (ownPageRefusal(finished)) refused.push(finished);
      else {
        if (isEntityRequest(finished)) failedEntities.push(finished);
        if (isEntityRequest(finished) || !refused.length || finished.error_message !== FACTS_BATCH_INCOMPLETE_MESSAGE) failed ??= finished;
      }
      continue;
    }
    if (isEntityRequest(row)) {
      committed++;
      const out = finished.outcome!;
      result.inserted += Number(out.inserted ?? 0);
      result.duplicate += Number(out.duplicate ?? 0);
      result.superseded += Number(out.superseded ?? 0);
      result.fact_ids.push(...(out.fact_ids as number[] ?? []));
      if (out.withdrawn_skipped) result.withdrawn_skipped = (result.withdrawn_skipped ?? 0) + Number(out.withdrawn_skipped);
      if (out.would_dedup_same_page) result.would_dedup_same_page = (result.would_dedup_same_page ?? 0) + Number(out.would_dedup_same_page);
      if (out.dedup_vetoed) result.dedup_vetoed = (result.dedup_vetoed ?? 0) + Number(out.dedup_vetoed);
      if (out.inserted && out.fenced && !result.entity_slugs.includes(row.slug)) result.entity_slugs.push(row.slug);
    }
  }
  const uncommittedEntities = [...failedEntities, ...refused];
  for (const row of [failed, pending]) if (row) throwAttributedWriteResponse(row, session, uncommittedEntities);
  // #7602: the refusal stands after every follow-up walk, so a retry replays the same stored receipt.
  if (refused.length) {
    const refusals = await describeRefusals(engine, refused);
    if (session.reportRefusals && committed) return { ...result, ...refusals };
    try {
      throwAttributedWriteResponse(refused[0], session, refused, true);
    } catch (error) {
      if (error instanceof OperationError) Object.defineProperty(error, STORED_FACT_REFUSALS, { value: refusals, enumerable: false });
      throw error;
    }
  }
  return result;
}

/** The sweep's batch for one part of a transcript: keyed by its text alone, and re-admitted until every page took its facts. */
const sweepPart = (session: ManagedFactsSession): boolean => !!session.fileRefusalRetry && !!session.inputKeyed;

export async function resumeManagedFacts(engine: BrainEngine, session: ManagedFactsSession): Promise<ManagedFactsResult | null> {
  if (sweepPart(session)) return resumeSweepPart(engine, session);
  const rows = await followedBatch(engine, session);
  return rows && collectManagedFacts(engine, session, rows);
}

async function followedBatch(engine: BrainEngine, session: ManagedFactsSession): Promise<WriteRequest[] | null> {
  const stored = await storedBatch(engine, session);
  if (!stored) return null;
  const files = session.fileRefusalRetry ? await followFileRefusals(engine, session, stored) : stored;
  const embedded = session.fileRefusalRetry || session.inputKeyed ? await followEmbeddingRefusals(engine, session, files) : files;
  const rows = session.inputKeyed ? await followWithdrawalRefusals(engine, session, embedded) : embedded;
  return session.entityMoveRetry ? followFailedSaves(engine, session, await followRepairedFences(engine, session, await followEntityMoves(engine, session, rows))) : rows;
}

/**
 * #13438: a part of a transcript is read once and its facts are kept with the refused requests, for as long as receipts
 * are (persistence.receipt_retention_days). Once they expired, or no follow-up can re-admit them, the part is read again
 * (null: the caller pays for one extraction) under the next read's own batch key, moved onto `session`. Never while a
 * refused page's table still cannot be read, or in a run that just re-admitted them.
 */
async function resumeSweepPart(engine: BrainEngine, session: ManagedFactsSession): Promise<ManagedFactsResult | null> {
  const root = session.batchKey;
  const read = (n: number) => {
    const batchKey = digest([root, 'read', n]);
    return { batchKey, completionRequestId: managedFactRequestId(batchKey, '__managed_facts_complete__') };
  };
  let next = 1;
  while (await getWriteRequest(engine, session.authority.principal, read(next).completionRequestId)) Object.assign(session, read(next++));
  try {
    const rows = await followedBatch(engine, session);
    if (!rows || !await needsReading(engine, session, rows)) return rows && await collectManagedFacts(engine, session, rows);
  } catch (error) {
    if (!(error instanceof OperationError) || error.code !== 'facts_payload_expired') throw error;
  }
  Object.assign(session, read(next));
  return null;
}

async function needsReading(engine: BrainEngine, session: ManagedFactsSession, rows: WriteRequest[]): Promise<boolean> {
  const left = rows.filter(row => isEntityRequest(row) && row.state !== 'committed');
  if (session.readmitted || !left.length || !left.every(ownPageRefusal)) return false;
  let kept = 0;
  for (const row of left) {
    if (await refusedPageGone(engine, row)) continue;
    if (refusedFence(row.slug, row).length && !await factsTableReadable(engine, row.source_id, row.slug)) return false;
    kept++;
  }
  return kept > 0;
}

/** Whether an automatic write of facts to `slug` would find its stored facts table readable now. A page with no live row has none. */
export async function factsTableReadable(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const stored = await engine.readPageSnapshot(slug, { sourceId });
  if (!stored) return true;
  if (!await managedPersistenceEnabled(engine)) {
    const { factsFileUnparsed } = await import('../facts/fence-write.ts');
    if (await factsFileUnparsed(engine, sourceId, slug)) return false;
  }
  try {
    const snapshot = await wholeBodySnapshot(engine, stored, 'facts fence write');
    if (snapshot) await normalizeTargetFences(engine, { sourceId, slug, kind: 'facts', page: snapshot.page });
    return true;
  } catch (refusal) {
    if (refusal instanceof OperationError) return false;
    throw refusal;
  }
}

/**
 * Every request journaled under the session's batch key, once its completion receipt validates; null when nothing was accepted.
 *
 * #9302: one admission transaction writes a batch's entity requests and then its completion, which names them
 * (`children`), so each read here goes through an index: the completion by its request id (the principal's unique
 * key), its entities by id. A completion whose intent was compacted away keeps only its entity count, and its
 * entities, journaled just before it, are read walking the principal's journal down from it until that many are found.
 * With no completion, the batch key is checked on completion rows alone, whose intents are small: the old single
 * `request_id OR batch key` read could use no index for the JSON arm and detoasted every extract_facts intent the
 * principal ever journaled (embeddings included), about 14 s a batch on a small instance.
 */
interface FactsJournalScope {
  sourceId: string;
  sourceIncarnation: string;
  principal: WriteAuthority['principal'];
}

function queryFactsJournal(engine: BrainEngine, scope: FactsJournalScope, where: string, params: unknown[]): Promise<WriteRequest[]> {
  return engine.executeRaw<WriteRequest>(`SELECT * FROM persistence_requests
    WHERE operation='extract_facts' AND source_id=$1 AND source_incarnation=$2::uuid AND principal_kind=$3 AND principal_id=$4 AND ${where}`,
    [scope.sourceId, scope.sourceIncarnation, scope.principal.kind, scope.principal.id, ...params]);
}

async function readBatchEntities(
  engine: BrainEngine,
  scope: FactsJournalScope,
  completion: WriteRequest,
  batchKey: string,
): Promise<WriteRequest[]> {
  const children = (completion.intent as ManagedFactIntent | null)?.children;
  const count = Number(completion.outcome?.entity_requests);
  return children
    ? queryFactsJournal(engine, scope, 'id=ANY($5::uuid[])', [children])
    : queryFactsJournal(
        engine,
        scope,
        `sequence<$5 AND slug<>'__managed_facts_complete__' AND COALESCE(intent->>'batchKey',outcome->>'batch_key')=$6
          ORDER BY sequence DESC LIMIT $7`,
        [completion.sequence, batchKey, Number.isInteger(count) ? count : null],
      );
}

async function storedBatch(engine: BrainEngine, session: ManagedFactsSession): Promise<WriteRequest[] | null> {
  const scope: FactsJournalScope = {
    sourceId: session.authority.sourceId,
    sourceIncarnation: session.authority.sourceIncarnation,
    principal: session.authority.principal,
  };
  const [completion] = await queryFactsJournal(engine, scope, 'request_id=$5::uuid', [session.completionRequestId]);
  if (!completion) {
    const [orphan] = await queryFactsJournal(engine, scope, `slug='__managed_facts_complete__' AND COALESCE(intent->>'batchKey',outcome->>'batch_key')=$5 ORDER BY sequence LIMIT 1`, [session.batchKey]);
    if (!orphan) return null;
    throw opError('storage_error', 'The accepted facts batch has no completion receipt.',
      `Facts batch requests were accepted in source ${session.authority.sourceId} but their completion request ${session.completionRequestId} was never journaled, so the outcome is unconfirmed. Inspect accepted request ${orphan.request_id} before resubmitting anything.`,
      { fix: receiptFix(orphan.request_id) });
  }
  await validateManagedFactsCompletion(engine, session, completion);
  const entities = await readBatchEntities(engine, scope, completion, session.batchKey);
  return [...entities, completion].sort((a, b) => Number(a.sequence) - Number(b.sequence));
}

const FOLLOW_UP_RETRY_LABELS = ['file-refusal-retry', 'embedding-retry', 'withdrawal-retry', 'fence-repaired-retry', 'entity-moved-retry', 'failed-save-retry'] as const;
const followUpLimit = (label: string): number => label === 'failed-save-retry' ? MAX_FAILED_SAVE_RETRIES : MAX_FILE_REFUSAL_RETRIES;

/**
 * GST-6991: read-only, index-bound lookup from an origin page write's `persistence_request_id`
 * to its managed-facts root batch and any admitted follow-up retry batches. Returns `null` when
 * no managed-facts batch was admitted for that original write; otherwise returns whether every
 * destination entity page has committed in its latest batch and the unresolved destinations.
 */
type BatchLabel = 'root' | typeof FOLLOW_UP_RETRY_LABELS[number];

function partIndexOf(row: WriteRequest): number | null {
  const p = (row.intent as ManagedFactIntent | null)?.part?.index
    ?? (row.outcome as { part?: { index?: unknown } } | null)?.part?.index;
  return typeof p === 'number' && Number.isInteger(p) && p > 0 ? p : null;
}

const isBatchEntityChild = (row: WriteRequest) => row.slug !== '__managed_facts_complete__';

function applyBatchToUnresolved(
  unresolvedBySlug: Map<string, WriteRequest[]>,
  label: BatchLabel,
  entities: WriteRequest[],
): void {
  const grouped = new Map<string, WriteRequest[]>();
  for (const row of entities) {
    if (!isBatchEntityChild(row)) continue;
    const list = grouped.get(row.slug) ?? [];
    list.push(row);
    grouped.set(row.slug, list);
  }
  for (const [slug, rows] of grouped) {
    rows.sort((a, b) => Number(a.sequence) - Number(b.sequence));
    const nextUnresolved = rows.filter(r => r.state !== 'committed');
    if (label !== 'entity-moved-retry') {
      if (nextUnresolved.length > 0) unresolvedBySlug.set(slug, nextUnresolved);
      else unresolvedBySlug.delete(slug);
      continue;
    }
    const prev = unresolvedBySlug.get(slug) ?? [];
    const carried = prev.filter(r => !isEntityMovedRefusal(r));
    const followedPrev = prev.filter(r => isEntityMovedRefusal(r));
    if (followedPrev.length > 1) {
      const allHaveFacts = followedPrev.every(r => Array.isArray((r.intent as ManagedFactIntent | null)?.facts))
        && rows.every(r => Array.isArray((r.intent as ManagedFactIntent | null)?.facts));
      const nextFacts = allHaveFacts
        ? rows.reduce((sum, r) => sum + ((r.intent as ManagedFactIntent).facts?.length ?? 0), 0)
        : 0;
      const prevFacts = allHaveFacts
        ? followedPrev.reduce((sum, r) => sum + ((r.intent as ManagedFactIntent).facts?.length ?? 0), 0)
        : 0;
      const coveredAllByFacts = allHaveFacts && prevFacts > 0 && nextFacts >= prevFacts;
      // readmitMovedFacts admits all uncompacted entity-moved rows for a slug together via regroupParts
      // (which renumbers retry parts starting at 1), so a committed compacted retry covers all followedPrev rows.
      const compactedCommittedCoverage = nextUnresolved.length === 0
        && rows.some(r => r.compacted)
        && followedPrev.every(r => !r.compacted
          && r.page_id === rows[0]?.page_id
          && ((r.intent as ManagedFactIntent | null)?.facts?.length ?? 0) > 0);
      if (!coveredAllByFacts && !compactedCommittedCoverage) {
        const coveredParts = new Set(rows.map(partIndexOf).filter((p): p is number => p !== null));
        for (const oldRow of followedPrev) {
          const oldPart = partIndexOf(oldRow);
          if (!oldRow.intent || oldPart === null || !coveredParts.has(oldPart)) carried.push(oldRow);
        }
      }
    }
    const combined = [...carried, ...nextUnresolved];
    if (combined.length > 0) unresolvedBySlug.set(slug, combined);
    else unresolvedBySlug.delete(slug);
  }
}

export async function inspectManagedFactsBatchRefusals(
  engine: BrainEngine,
  originalRequestId: string,
): Promise<{ resolved: boolean; destinations: ManagedFactsDestinationRefusal[] } | null> {
  const original = await getWriteRequestById(engine, originalRequestId);
  if (!original) return null;
  const principal = original.authority?.principal ?? { kind: original.principal_kind, id: original.principal_id };
  const scope: FactsJournalScope = {
    sourceId: original.source_id,
    sourceIncarnation: original.source_incarnation,
    principal,
  };
  const rootBatchKey = digest(['managed-facts-v1', principal, original.source_incarnation, original.id]);
  const rootCompletionId = managedFactRequestId(rootBatchKey, '__managed_facts_complete__');
  const candidates: Array<{ label: BatchLabel; batchKey: string; completionRequestId: string }> = [
    { label: 'root', batchKey: rootBatchKey, completionRequestId: rootCompletionId },
  ];
  for (const label of FOLLOW_UP_RETRY_LABELS) {
    for (let retry = 1; retry <= followUpLimit(label); retry++) {
      const followUpKey = digest([rootBatchKey, label, retry]);
      candidates.push({ label, batchKey: followUpKey, completionRequestId: managedFactRequestId(followUpKey, '__managed_facts_complete__') });
    }
  }
  const completions = await queryFactsJournal(
    engine,
    scope,
    'request_id=ANY($5::uuid[]) ORDER BY sequence ASC',
    [candidates.map(c => c.completionRequestId)],
  );
  const byReqId = new Map(completions.map(c => [c.request_id, c]));
  const rootCompletion = byReqId.get(rootCompletionId);
  if (!rootCompletion) return null;

  const metaByReqId = new Map(candidates.map(c => [c.completionRequestId, c]));
  const orderedBatches = completions
    .map(c => ({ completion: c, meta: metaByReqId.get(c.request_id)! }))
    .filter(entry => entry.meta !== undefined);

  const allChildIds: string[] = [];
  for (const { completion } of orderedBatches) {
    const children = (completion.intent as ManagedFactIntent | null)?.children;
    if (Array.isArray(children) && children.length > 0) allChildIds.push(...children);
  }
  const childRows = allChildIds.length > 0
    ? await queryFactsJournal(engine, scope, 'id=ANY($5::uuid[])', [[...new Set(allChildIds)]])
    : [];
  const childById = new Map(childRows.map(r => [r.id, r]));

  const unresolvedBySlug = new Map<string, WriteRequest[]>();
  let hasUninspectableUncommitted = false;
  let sawAnyEntity = false;

  for (const { completion, meta } of orderedBatches) {
    const children = (completion.intent as ManagedFactIntent | null)?.children;
    let entities: WriteRequest[] | null = null;
    if (Array.isArray(children) && children.length > 0) {
      entities = children.map(id => childById.get(id)).filter((r): r is WriteRequest => r !== undefined);
      if (entities.length < children.length && completion.state !== 'committed') {
        hasUninspectableUncommitted = true;
      }
    } else if (!completion.compacted || completion.state === 'committed') {
      const count = Number(completion.outcome?.entity_requests);
      if (Number.isInteger(count) && count > 0) {
        entities = await readBatchEntities(engine, scope, completion, meta.batchKey);
      }
    }
    if (!entities) {
      if (completion.state !== 'committed') hasUninspectableUncommitted = true;
      continue;
    }
    if (entities.some(isBatchEntityChild)) sawAnyEntity = true;
    applyBatchToUnresolved(unresolvedBySlug, meta.label, entities);
  }

  const destinations: ManagedFactsDestinationRefusal[] = [];
  for (const rows of unresolvedBySlug.values()) {
    rows.sort((a, b) => Number(a.sequence) - Number(b.sequence));
    destinations.push(toDestinationRefusal(rows[rows.length - 1]!, original.slug, original.id));
  }
  if (destinations.length === 0 && (hasUninspectableUncommitted || (!sawAnyEntity && rootCompletion.state !== 'committed'))) {
    return null;
  }
  return { resolved: destinations.length === 0, destinations };
}

/** A terminal refusal of an entity request for reasons of its own page (ENTITY_REFUSAL_CODES). */
const ownPageRefusal = (row: WriteRequest): boolean =>
  isEntityRequest(row) && isTerminal(row) && row.state !== 'committed' && ENTITY_REFUSAL_CODES.has(row.error_code ?? '') && !withdrawalRefusal(row);

const isEntityRequest = (row: WriteRequest) => (row.intent?.kind ?? row.outcome?.kind) === 'managed_facts_entity';

/**
 * #6048, #7439: an input-keyed batch (the sweep has no request id to give a window)
 * and a page-triggered job's batch (keyed by its write) would replay a terminal
 * file-check refusal forever. Walk the follow-up
 * batches instead: while every request of the latest one is terminal and each
 * uncommitted entity request is a `source_changed` refusal that kept its facts,
 * look for the next follow-up, or admit it when every refused page now passes
 * the file check. Returns the committed entity requests of earlier batches and
 * all requests of the latest one, for collectManagedFacts to report.
 */
async function followFileRefusals(engine: BrainEngine, session: ManagedFactsSession, stored: WriteRequest[]): Promise<WriteRequest[]> {
  return followRefusals(engine, session, stored, 'file-refusal-retry', row => row.error_code === 'source_changed', readmitRefusedFacts);
}

/**
 * #8526: the same walk for a batch the write owner's consumer refused `embedding_configuration`, typically because it ran
 * with a stale embedding config. The worker cannot see that consumer's config, so a follow-up is admitted only once no
 * full consumer that was already running at the refusal is still live (the owner host's, or any when the rows have no
 * worktree); until then the stored refusal replays and no follow-up is spent. The retained facts re-enter as #7602's do (readmitMovedFacts: current revision,
 * retained visibility, an unattributed group kept, a deleted or replaced entity left refused), and admission rechecks the
 * retained signature against the brain's current config, so after a real model change nothing is admitted. No
 * extraction runs again.
 */
async function followEmbeddingRefusals(engine: BrainEngine, session: ManagedFactsSession, stored: WriteRequest[]): Promise<WriteRequest[]> {
  return followRefusals(engine, session, stored, 'embedding-retry', row => row.error_code === 'embedding_configuration',
    async (tx, followUp, refused) => await ownerRestartedSince(tx, refused) ? readmitMovedFacts(tx, followUp, refused) : null);
}

async function ownerRestartedSince(engine: BrainEngine, refused: WriteRequest[]): Promise<boolean> {
  const worktrees = [...new Set(refused.map(row => row.worktree_id).filter((id): id is string => !!id))];
  const since = refused.map(row => new Date(row.completed_at ?? row.updated_at ?? 0).getTime()).reduce((a, b) => Math.max(a, b), 0);
  const [row] = await engine.executeRaw<{ stale: boolean }>(`SELECT EXISTS (SELECT 1 FROM persistence_consumers c
    WHERE c.mode IN ('full','promoted') AND c.renewed_at>now()-($2::integer*interval '1 millisecond') AND c.started_at<=$3::timestamptz
      AND (cardinality($1::uuid[])=0 OR c.host_id IN (SELECT owner_host_id FROM persistence_worktrees WHERE id=ANY($1::uuid[])))) AS stale`,
  [worktrees, CONSUMER_LIVE_MS, new Date(since).toISOString()]);
  return !row?.stale;
}

/**
 * #6506 (UC1): the same walk for an input-keyed batch whose entity request was
 * refused because a candidate's exact claim had been forgotten. Older batches
 * were admitted before automatic extraction skipped withdrawn candidates, so
 * the stored refusal (`invalid_params` with the fact_withdrawn message, or the
 * typed `error_detail.origin = 'withdrawal'`, which a withdrawal committed
 * between preparation and locked validation also leaves) would replay on every
 * run of the unchanged input. The follow-up re-admits the retained facts under
 * `withdrawn: 'skip'`; no extraction runs again and the historical receipts
 * stay as they were.
 */
async function followWithdrawalRefusals(engine: BrainEngine, session: ManagedFactsSession, stored: WriteRequest[]): Promise<WriteRequest[]> {
  return followRefusals(engine, session, stored, 'withdrawal-retry', withdrawalRefusal, readmitWithdrawnFacts);
}

/**
 * #7602: two extractions target one entity page and the other publishes first, so this batch's entity request, admitted
 * at the revision it read, is refused `revision_conflict` at preparation or publication. The retained facts never
 * depended on the entity's content: the follow-up re-admits them at the page's current revision, no extraction runs
 * again, and the historical receipt stays as it was. A page deleted or replaced since keeps the refusal. Each batch is
 * settled first, so a follow-up refused by a write that lands while it is prepared is followed within the same run.
 */
async function followEntityMoves(engine: BrainEngine, session: ManagedFactsSession, rows: WriteRequest[]): Promise<WriteRequest[]> {
  const settle = settleBatch(engine, session);
  return followRefusals(engine, session, await settle(rows), 'entity-moved-retry', isEntityMovedRefusal, readmitMovedFacts, settle);
}

const settleBatch = (engine: BrainEngine, session: ManagedFactsSession) => async (batch: WriteRequest[]): Promise<WriteRequest[]> => {
  const settled: WriteRequest[] = [];
  for (const row of batch) settled.push(isTerminal(row) ? row
    : session.wait.observe((await awaitWrite(engine, row, session.config, { waitMs: session.wait.ms(), signal: session.signal })).row));
  return settled;
};

/**
 * #13339: the same walk for facts refused because their page's facts table had a row nobody could read. The stored refusal
 * would replay after the table is repaired, so the session behind it would wait forever. The retained facts are re-admitted
 * as #7602's are, once every refused page's table passes the check the write itself makes; until then nothing is admitted.
 * It runs after the entity walk, whose follow-ups can meet the same table, and follows a page that moves again. A sweep's
 * part follows every refusal of a page's own the same way. One re-admission per run, unless the page only moved: the next
 * run tries again, against the page as it is then. No extraction runs again.
 */
async function followRepairedFences(engine: BrainEngine, session: ManagedFactsSession, rows: WriteRequest[]): Promise<WriteRequest[]> {
  const settle = settleBatch(engine, session);
  const unread = (row: WriteRequest) => ownPageRefusal(row) && refusedFence(row.slug, row).length > 0;
  const own = (row: WriteRequest) => unread(row) || sweepPart(session) && ownPageRefusal(row) && !isEntityMovedRefusal(row);
  const settled = await settle(rows);
  if (!settled.some(own)) return settled;
  let tried = false;
  return followRefusals(engine, session, settled, 'fence-repaired-retry', row => own(row) || isEntityMovedRefusal(row), async (db, followUp, refused) => {
    if (refused.some(own)) {
      if (tried) return null;
      for (const { slug } of refused.filter(unread)) if (!await factsTableReadable(db, session.authority.sourceId, slug)) return null;
      tried = true;
    }
    return readmitMovedFacts(db, followUp, refused);
  }, settle);
}

/** #14013: a save its storage or the load stopped (a full disk, a lost connection, statement timeouts past the retries), not its facts. */
const FAILED_SAVE_CODES: ReadonlySet<string> = new Set(['storage_error', 'write_interrupted', 'preparation_stalled']);
export const isFailedFactSave = (row: { state: string; error_code: string | null }): boolean => row.state === 'failed' && FAILED_SAVE_CODES.has(row.error_code ?? '');

/**
 * #14013: the same walk for a save that failed for a cause outside its facts. The cause can be gone by a later run, but the
 * request ids are made from the note, so the failed receipt would answer every run and the paid extraction would be lost.
 * The retained facts are re-admitted as #7602's are, one try a run and no sooner than FAILED_SAVE_WAIT_HOURS; a facts-absorb job waits in the queue until then. A page whose
 * file cannot be written now spends no try. It runs last, because a follow-up of the walks before it can fail too.
 */
async function followFailedSaves(engine: BrainEngine, session: ManagedFactsSession, rows: WriteRequest[]): Promise<WriteRequest[]> {
  const settle = settleBatch(engine, session);
  const failed = (row: WriteRequest) => isEntityRequest(row) && !row.recovery && isFailedFactSave(row);
  const settled = await settle(rows);
  if (!settled.some(failed)) return settled;
  let tried = false;
  return followRefusals(engine, session, settled, 'failed-save-retry', row => failed(row) || isEntityMovedRefusal(row), async (db, followUp, refused, retry) => {
    const stopped = refused.filter(failed);
    if (stopped.length) {
      const last = Math.max(...stopped.map(row => new Date(row.completed_at ?? row.updated_at).getTime()));
      const due = last + FAILED_SAVE_WAIT_HOURS[retry - 1]! * 3_600_000;
      if (Date.now() < due) { session.saveAgainAt = due; return null; }
      if (tried) return null;
      for (const { slug } of stopped) {
        const page = await db.readPageSnapshot(slug, { sourceId: session.authority.sourceId });
        if (page && await fileRefusal(db, followUp, page)) return null;
      }
      tried = true;
    }
    return readmitMovedFacts(db, followUp, refused);
  }, settle);
}

/** Why the page's file cannot be written now, or null: the check a write makes, against a fresh read of the page. */
async function fileRefusal(engine: BrainEngine, followUp: ManagedFactsSession, page: PageSnapshot): Promise<OperationError | null> {
  const { sourceId, remote } = followUp.authority;
  const activePack = (await loadActivePackForEngine(engine, { remote, sourceId }).catch(() => null))?.manifest;
  try {
    await prepareFileTarget(engine, { source_id: sourceId, worktree_id: followUp.binding?.worktree_id ?? null, slug: page.page.slug }, page, null, undefined, { activePack, remote });
    return null;
  } catch (refusal) {
    if (refusal instanceof OperationError) return refusal;
    throw refusal;
  }
}

function withdrawalRefusal(row: WriteRequest): boolean {
  return withdrawnFromDetail(row.error_detail) !== undefined || row.error_code === 'invalid_params' && row.error_message === FACT_WITHDRAWN_MESSAGE;
}

/**
 * While every request of the latest batch is terminal and each uncommitted
 * entity request is a `refused` refusal that kept its facts for this input,
 * look for the next follow-up batch (`digest([batchKey, label, n])`), or admit
 * it through `readmit`, at most followUpLimit(label) times. With `settle`
 * (partial mode), only the matching refusals are followed, each admitted batch
 * is settled before the next look, and every other entity request of the batch,
 * and a matching one `readmit` left out, is carried as it stands.
 * A sweep's part (#13438) carries the others too, so two pages refused for different reasons don't keep each other waiting.
 */
async function followRefusals(engine: BrainEngine, session: ManagedFactsSession, stored: WriteRequest[], label: string,
  refused: (row: WriteRequest) => boolean,
  readmit: (engine: BrainEngine, followUp: ManagedFactsSession, refused: WriteRequest[], retry: number) => Promise<WriteRequest[] | null>,
  settle?: (batch: WriteRequest[]) => Promise<WriteRequest[]>): Promise<WriteRequest[]> {
  const carried: WriteRequest[] = [];
  let latest = stored;
  for (let retry = 1; retry <= followUpLimit(label); retry++) {
    if (latest.some(row => !isTerminal(row))) break;
    const uncommitted = latest.filter(row => isEntityRequest(row) && row.state !== 'committed');
    const followed = uncommitted.filter(row => refused(row) && (row.intent as ManagedFactIntent | null)?.facts?.length
      && (row.intent as ManagedFactIntent).inputDigest === session.inputDigest);
    const retained = followed.map(row => row.intent as ManagedFactIntent);
    if (!followed.length || !settle && !sweepPart(session) && followed.length !== uncommitted.length
      || retained.some(intent => !sameSignature(intent.embedding, retained[0]!.embedding))) break;
    const followUpKey = digest([session.batchKey, label, retry]);
    const followUp: ManagedFactsSession = { ...session, batchKey: followUpKey, embedding: retained[0]!.embedding ?? null,
      completionRequestId: managedFactRequestId(followUpKey, '__managed_facts_complete__') };
    let admitted = await storedBatch(engine, followUp);
    if (!admitted) {
      admitted = await readmit(engine, followUp, followed, retry);
      if (!admitted) break;
      session.readmitted = true;
    }
    carried.push(...latest.filter(row => isEntityRequest(row)
      && (row.state === 'committed' || !followed.includes(row) || !admitted.some(next => next.slug === row.slug))));
    latest = settle ? await settle(admitted) : admitted;
  }
  return [...carried, ...latest];
}

function sameSignature(a: FactEmbeddingSignature | null | undefined, b: FactEmbeddingSignature | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * #6048: admit the refused requests' retained facts as `followUp` with
 * `withdrawn: 'skip'`, or return null (nothing admitted) while any refused page
 * still fails the canonical file check or is no longer the page the request
 * named (a page created again under the slug has another id). A refresh moves
 * the file before it imports the page, so a failed check throws
 * `worktree_refreshing`, for the caller to try again later, while a refresh holds
 * the checkout or when the page has moved since it was read. Each refused
 * request must still be authorized under its stored authority and its page
 * under the current writer grant; facts target the page's current revision and
 * are never wider than the current default visibility. No extraction runs again.
 */
async function readmitRefusedFacts(engine: BrainEngine, followUp: ManagedFactsSession, refused: WriteRequest[]): Promise<WriteRequest[] | null> {
  const { sourceId } = followUp.authority;
  const narrowed = await retainedVisibility(engine);
  const entities: ManagedFactsEntityInput[] = [];
  for (const row of refused) {
    await authorizeStoredRequest(engine, row);
    await authorizeWrite(engine, followUp.authority, 'extract_facts', row.slug);
    const page = await engine.readPageSnapshot(row.slug, { sourceId });
    if (!page || row.page_id !== null && page.page.id !== row.page_id) return null;
    if (await fileRefusal(engine, followUp, page)) {
      const refresh = await checkoutRefreshRefusal(engine, sourceId, 'extraction');
      if (refresh) throw refresh;
      const current = await engine.readPageSnapshot(row.slug, { sourceId });
      if (current?.page.id !== page.page.id || current.revision === page.revision) return null;
      throw opError('worktree_refreshing', `Page ${row.slug} in source ${sourceId} changed while its file was being checked.`,
        'Nothing was saved and the extracted facts are kept. The next try checks the page again.', { fix: ownerStatusFix(sourceId) });
    }
    const { expected_revision: _refusedRevision, facts, ...kept } = row.intent as ManagedFactIntent;
    entities.push({ slug: row.slug, pageId: page.page.id, intent: { ...kept, batchKey: followUp.batchKey, withdrawn: 'skip', expected_revision: page.revision,
      facts: facts!.map(narrowed) } });
  }
  return admitManagedFactsBatch(engine, followUp, regroupParts(followUp.batchKey, entities), entities.some(entity => entity.intent.facts!.some(fact => fact.embedding != null)));
}

/**
 * #6506: admit the refused requests' retained facts as `followUp` with
 * `withdrawn: 'skip'`. Each refused request must still be authorized under
 * its stored authority and its page under the current writer grant; facts
 * target the entity page's current revision (the retained origin revision is
 * re-checked at preparation), only while it is still the page the request named,
 * and are never wider than the current default visibility. No extraction runs again.
 */
async function readmitWithdrawnFacts(engine: BrainEngine, followUp: ManagedFactsSession, refused: WriteRequest[]): Promise<WriteRequest[] | null> {
  const { sourceId } = followUp.authority;
  const narrowed = await retainedVisibility(engine);
  const entities: ManagedFactsEntityInput[] = [];
  for (const row of refused) {
    await authorizeStoredRequest(engine, row);
    await authorizeWrite(engine, followUp.authority, 'extract_facts', row.slug);
    const page = await engine.readPageSnapshot(row.slug, { sourceId });
    const { expected_revision: _refusedRevision, facts, ...kept } = row.intent as ManagedFactIntent;
    if (row.page_id !== null ? page?.page.id !== row.page_id : !page && facts!.some(fact => fact.entity_slug === row.slug)) return null;
    entities.push({ slug: row.slug, pageId: page?.page.id ?? null, intent: { ...kept, batchKey: followUp.batchKey, withdrawn: 'skip',
      ...(page ? { expected_revision: page.revision } : {}), facts: facts!.map(narrowed) } });
  }
  return admitManagedFactsBatch(engine, followUp, regroupParts(followUp.batchKey, entities), entities.some(entity => entity.intent.facts!.some(fact => fact.embedding != null)));
}

/**
 * Retained facts are never wider than the current default visibility. Every follow-up is admitted with
 * `withdrawn: 'skip'`, whose preparation and locked validation skip a claim forgotten at any visibility, so a narrowed
 * fact never re-saves a claim forgotten at its retained visibility.
 */
async function retainedVisibility(engine: BrainEngine): Promise<(fact: FrozenExtractedFact) => FrozenExtractedFact> {
  const privateOnly = await resolveDefaultVisibility(engine) === 'private';
  return fact => privateOnly && fact.visibility !== 'private' ? { ...fact, visibility: 'private' } : fact;
}

/**
 * #7602: admit the refused requests' retained facts as `followUp` with `withdrawn: 'skip'` at each entity page's current revision. A request whose
 * page was deleted or replaced since admission is left out and keeps its refusal; null when none is left. One admitted before its page
 * existed (the page for facts about nobody) follows the page another extraction has made since, unless its facts are about that page. Each refused request must still be authorized
 * under its stored authority and its page under the current writer grant; the retained intent is otherwise kept as
 * admitted. No extraction runs again.
 */
async function readmitMovedFacts(engine: BrainEngine, followUp: ManagedFactsSession, refused: WriteRequest[]): Promise<WriteRequest[] | null> {
  const { sourceId } = followUp.authority;
  const narrowed = await retainedVisibility(engine);
  const entities: ManagedFactsEntityInput[] = [];
  for (const row of refused) {
    await authorizeStoredRequest(engine, row);
    await authorizeWrite(engine, followUp.authority, 'extract_facts', row.slug);
    const page = await engine.readPageSnapshot(row.slug, { sourceId });
    const { expected_revision: _movedRevision, facts, ...kept } = row.intent as ManagedFactIntent;
    if (row.page_id !== null ? page?.page.id !== row.page_id : page && facts!.some(fact => fact.entity_slug === row.slug)) continue;
    entities.push({ slug: row.slug, pageId: page?.page.id ?? null, intent: { ...kept, batchKey: followUp.batchKey, withdrawn: 'skip', at_current_revision: true,
      ...(page ? { expected_revision: page.revision } : {}), facts: facts!.map(narrowed) } });
  }
  if (!entities.length) return null;
  return admitManagedFactsBatch(engine, followUp, regroupParts(followUp.batchKey, entities), entities.some(entity => entity.intent.facts!.some(fact => fact.embedding != null)));
}

export async function publishManagedFacts(engine: BrainEngine, session: ManagedFactsSession, ctx: FactsBackstopCtx,
  facts: ExtractedFact[], visibility: 'private' | 'world', pageSlug?: string,
  options: { supersede?: boolean; extracted?: { updates: number | null }; explicitContext?: boolean; attributeFallback?: boolean; entityIsKey?: boolean; withdrawn?: 'skip'; originalSubjects?: ReadonlyMap<ExtractedFact, string> } = {}): Promise<ManagedFactsResult> {
  const embedded = facts.some(fact => fact.embedding !== null && fact.embedding !== undefined);
  if (embedded) await assertManagedFactsEmbedding(engine, session.config, session.embedding);
  const sourceId = session.authority.sourceId;
  const groups = new Map<string, FrozenExtractedFact[]>();
  const { holdingHome, refuseUnheldFact } = await import('../facts/held-fact-move.ts');
  for (const fact of facts) {
    if (ctx.abortSignal?.aborted) throw new DOMException('Fact extraction was aborted before admission.', 'AbortError');
    if (ctx.notabilityFilter === 'high-only' && fact.notability !== 'high' || ctx.notabilityFilter === 'medium-and-up' && fact.notability === 'low') continue;
    const resolved = offRulePage(!fact.entity_slug ? null : options.entityIsKey ? { slug: fact.entity_slug, source: 'fallback_slugify' as const }
      : await resolveEntityForSave(engine, sourceId, fact.entity_slug));
    const entitySlug = resolved && resolved.source !== 'fallback_slugify' ? resolved.slug : null;
    const attributed = entitySlug ?? (options.attributeFallback && resolved ? resolved.slug : null);
    // GST-2492: on a strict source a kept fallback entity is held on its holding page (its folder's under a folder rule).
    const home = !entitySlug && attributed ? await holdingHome(engine, sourceId, attributed) : null;
    // GST-2635: one no holding page can carry (an exact page rule, an unreadable access state) refuses as remember does, before admission.
    if (home && 'refused' in home) await refuseUnheldFact(engine, sourceId, attributed!, home, ctx.remote !== false);
    const slug = entitySlug ?? (home && 'slug' in home ? home.slug : 'memory/unattributed');
    await authorizeWrite(engine, session.authority, 'extract_facts', slug);
    await authorizePageVisibility(engine, session.authority, slug);
    const group = groups.get(slug) ?? [];
    const originalSubject = options.originalSubjects?.get(fact);
    const context = options.explicitContext ? fact.context ?? null : withSpeakerNote(ctx.speaker, ctx.sourceSlug ?? pageSlug ?? null);
    // #5836: an inferred subject carries its provenance note into the fence cell and the row.
    group.push({ ...fact, entity_slug: attributed, visibility, context: fact.entity_inferred ? appendContextNote(context, inferenceNote(fact.entity_inferred)) : context,
      ...(originalSubject && originalSubject !== attributed ? { original_entity_slug: originalSubject } : {}),
      embedding: fact.embedding ? Array.from(fact.embedding) : null,
      valid_from: factEventTime(fact, ctx)?.toISOString() ?? null, valid_until: fact.valid_until?.toISOString() ?? null });
    groups.set(slug, group);
  }
  const inputs: ManagedFactsEntityInput[] = [];
  for (const [slug, group] of groups) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
    if (snapshot?.page.deleted_at || group.some(fact => fact.entity_slug === slug) && !snapshot) throw opError('page_identity_changed', 'The resolved fact entity was removed.',
      `Entity page ${slug} in source ${sourceId} was deleted after the facts were resolved to it, so nothing was admitted. Run the extraction again (the same request_id is safe: nothing was accepted); it resolves entities against the current pages.`,
      { fix: pageFix(sourceId, slug) });
    const intent: ManagedFactIntent = { kind: 'managed_facts_entity', batchKey: session.batchKey,
      inputDigest: session.inputDigest, origin: session.origin, originalRequestId: session.originalRequestId,
      embedding: session.embedding ?? null, ...(options.supersede ? { supersede: true as const } : {}),
      ...(options.extracted ? { extracted: options.extracted } : {}),
      ...(options.attributeFallback ? { attribute_fallback: true as const } : {}),
      ...(options.withdrawn === 'skip' ? { withdrawn: 'skip' as const } : {}),
      ...(session.captureSource ? { capture_source: session.captureSource } : {}),
      ...(session.derivation ? { derivation: session.derivation } : {}),
      ...(snapshot ? { expected_revision: snapshot.revision } : {}), facts: group };
    inputs.push(...entityParts(session.batchKey, { slug, pageId: snapshot?.page.id ?? null, intent }));
  }
  const admitted = await admitManagedFactsBatch(engine, session, inputs, embedded, ctx.abortSignal);
  return collectManagedFacts(engine, session, session.entityMoveRetry ? await followEntityMoves(engine, session, admitted) : admitted);
}

interface ManagedFactsEntityInput { slug: string; pageId: number | null; intent: ManagedFactIntent }

/**
 * #6898 follow-up: one entity's facts as requests of at most MANAGED_FACTS_PUBLICATION_MAX facts. A group
 * within the cap stays one request, exactly as before. Every part targets the revision the batch read; a
 * later part also accepts the revision its committed predecessor left (facts-prepare.ts).
 */
/** A follow-up batch re-admits refused parts: an entity's retained facts are rejoined in part order and split again. */
function regroupParts(batchKey: string, inputs: ManagedFactsEntityInput[]): ManagedFactsEntityInput[] {
  const bySlug = new Map<string, ManagedFactsEntityInput>();
  for (const { intent: { part: _part, ...intent }, ...input } of inputs) {
    const seen = bySlug.get(input.slug);
    bySlug.set(input.slug, seen ? { ...seen, intent: { ...seen.intent, facts: [...seen.intent.facts!, ...intent.facts!] } } : { ...input, intent });
  }
  return [...bySlug.values()].flatMap(input => entityParts(batchKey, input));
}

function entityParts(batchKey: string, input: ManagedFactsEntityInput): ManagedFactsEntityInput[] {
  const facts = input.intent.facts!;
  if (facts.length <= MANAGED_FACTS_PUBLICATION_MAX) return [input];
  const of = Math.ceil(facts.length / MANAGED_FACTS_PUBLICATION_MAX);
  const ids = Array.from({ length: of }, (_, i) => managedFactRequestId(batchKey, input.slug, i + 1));
  return ids.map((_, i) => ({ ...input, intent: { ...input.intent,
    facts: facts.slice(i * MANAGED_FACTS_PUBLICATION_MAX, (i + 1) * MANAGED_FACTS_PUBLICATION_MAX),
    part: { index: i + 1, of, deferred_facts: Math.max(0, facts.length - (i + 1) * MANAGED_FACTS_PUBLICATION_MAX), follow_up: ids.slice(i + 1) } } }));
}

/** One transaction: the session's per-entity fact requests, then the completion request that names them. */
async function admitManagedFactsBatch(engine: BrainEngine, session: ManagedFactsSession, inputs: ManagedFactsEntityInput[],
  embedded: boolean, signal?: AbortSignal): Promise<WriteRequest[]> {
  const sourceId = session.authority.sourceId;
  return engine.transaction(async tx => {
    await assertAmbientCaptureAdmissible(tx, session.captureSource);
    if (embedded) await assertManagedFactsEmbedding(tx, session.config, session.embedding, true);
    const children: string[] = [];
    const accepted: WriteRequest[] = [];
    for (const input of [...inputs, { slug: '__managed_facts_complete__', pageId: null, intent: {
      kind: 'managed_facts_complete', batchKey: session.batchKey, inputDigest: session.inputDigest,
      origin: session.origin, originalRequestId: session.originalRequestId, children,
      ...(session.captureSource ? { capture_source: session.captureSource } : {}) } as ManagedFactIntent }]) {
      if (signal?.aborted) throw new DOMException('Fact extraction was aborted before admission.', 'AbortError');
      await authorizePageVisibility(tx, session.authority, input.slug);
      const requestId = input.intent.kind === 'managed_facts_complete' ? session.completionRequestId
        : managedFactRequestId(session.batchKey, input.slug, input.intent.part?.index);
      const row = await admitWriteInTransaction(tx, { principal: session.authority.principal, authority: session.authority,
        operation: 'extract_facts', sourceId, sourceIncarnation: session.authority.sourceIncarnation,
        worktreeId: session.binding?.worktree_id, topologyGeneration: session.binding?.topology_generation,
        requestId, slug: input.slug, pageId: input.pageId, callerIntent: input.intent, intent: input.intent });
      accepted.push(row);
      if (input.intent.kind === 'managed_facts_entity') children.push(row.id);
    }
    return accepted;
  });
}
