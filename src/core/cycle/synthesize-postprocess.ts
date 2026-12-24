import { normalizeSlug } from '../utils.ts';
import { readFileSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { throwIfAborted } from '../abort-check.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import type { Action } from '../agent-output.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { ItemRun } from '../item-failure.ts';
import { readFix } from '../ops/op-fix.ts';
import { publicationHold } from '../persistence/accepted-pending.ts';
import { isWriteCapacityWait, outstandingCapacityOf } from '../persistence/admission-retry.ts';
import { STDIO_MEMBER_KEY } from '../access/caller.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { authorizeStoredRequest } from '../persistence/authority.ts';
import { readHonorAliases, withoutCallerAccess } from '../search/private-visibility.ts';
import { digest } from '../persistence/digest.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { parseWriteRequestId } from '../persistence/preconditions.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { maintenancePreflight, publishMaintenancePage, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { CANONICAL_FILE_MISSING } from '../persistence/publication-failure.ts';
import type { PhaseResult } from '../cycle.ts';
import type { DiscoveredTranscript } from './transcript-discovery.ts';
import { transcriptDerivation } from './dream-taint.ts';
import type { HeldChild } from '../engine-sql/held-synthesis.ts';
import { PRIVATE_MARK, privateTranscripts, writtenPrivate } from './dream-visibility.ts';
import { declareDerivation, readDerivationDeclaration } from '../trust/taint.ts';
import { addGroundingCounts, addVerifyStats, type ChildVerification } from './synthesize-child-verify.ts';
import { storedPageTier } from '../trust/page-write.ts';
import { emptyQuoteVerifyStats, groundSource, isDreamOwnedPage, resolveVerifyPrior, verifyDreamPage, type GroundedSource } from './synthesize-verify.ts';
import { attributionChecksEnabled } from './attribution-checks.ts';
import { resolveGroundingDecide, type GroundingDecide } from './grounding-decide.ts';
import { resolveCycleDate } from './cycle-date.ts';
import { carryForPostprocess, DEFERRED_READ_LABEL, isPostprocessReadTimeout, pendingOutputsFor, readPostprocessDeferrals, recordPostprocessPass,
  type DeferredRead, type PendingOutput, type PostprocessDeferral } from './synthesize-postprocess-deferral.ts';

interface OutputRef { slug: string; source_id: string; raw_source?: string; seat?: string; first_write_at?: Date; }
/** `verification` (GBRA-60): the child verified and stamped the page it wrote (synthesize-child-verify.ts). */
export interface RetainedOutput { job_id: number | bigint; job_key: string; input_slug: string; request: WriteRequest; verification?: ChildVerification }
/**
 * An output postprocessing leaves alone for good and reports once (GBRA-130 A-4, #12095): a later non-maintenance write
 * moved its page (#6360, revision_conflict), its postprocess request ended without committing (the request's
 * error_code), its retained request or carried provenance cannot be finished (recovery_required), or pre-admission
 * maintenance checks refused it because its canonical file is missing or drifted (source_changed).
 */
export interface PostprocessConflict { slug: string; source_id: string; request_id: string; code: string; detail?: string; message: string; fix: Action; }

export const POSTPROCESS_CONFLICTS_KEY = 'dream.synthesize.postprocess_conflicts';

export interface SynthesisPreCommitInput {
  slug: string;
  sourceId: string;
  expectedSourceId: string;
  content: string;
  previousFrontmatter?: Record<string, unknown> | null;
  transcriptPath?: string | null;
  transcriptHash?: string | null;
  derivation?: { tier?: string; inputs?: unknown[] } | null;
}

export type SynthesisPreCommitResult =
  | { ok: true }
  | { ok: false; code: 'precommit_validation_failed'; reasons: string[] };

const PROTECTED_SYNTHESIS_FM_KEYS = ['visibility', 'readable_by', 'immutable', 'origin_trust', 'source_trust'] as const;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Deterministic pre-commit schema, frontmatter, and provenance validation for
 * dream synthesis postprocessing (Wave B1 / K1). Refuses corrupted markdown,
 * dropped/weakened protected frontmatter, bad cycle dates, or broken
 * source/transcript provenance before any write commits.
 */
export function validateSynthesisPreCommit(input: SynthesisPreCommitInput): SynthesisPreCommitResult {
  const reasons: string[] = [];
  if (!input.slug || !input.slug.trim()) reasons.push('slug is empty');
  if (input.sourceId !== input.expectedSourceId) {
    reasons.push(`source_id mismatch (${input.sourceId} !== ${input.expectedSourceId})`);
  }
  if (!input.content || !input.content.trim()) {
    reasons.push('serialized content is empty');
    return { ok: false, code: 'precommit_validation_failed', reasons };
  }
  let parsed: ReturnType<typeof parseMarkdown>;
  try {
    parsed = parseMarkdown(input.content, input.slug);
  } catch (err) {
    reasons.push(`markdown parse failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, code: 'precommit_validation_failed', reasons };
  }
  const bodyAfterFrontmatter = input.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  if (!bodyAfterFrontmatter.trim()) {
    reasons.push('parsed page body is empty');
  }
  const fm = parsed.frontmatter as Record<string, unknown>;
  for (const dateKey of ['dream_cycle_date', 'dream_created_cycle_date'] as const) {
    const val = fm[dateKey];
    if (val !== undefined && val !== null) {
      const s = val instanceof Date
        ? `${val.getUTCFullYear()}-${String(val.getUTCMonth() + 1).padStart(2, '0')}-${String(val.getUTCDate()).padStart(2, '0')}`
        : String(val);
      if (!ISO_DAY_RE.test(s)) reasons.push(`invalid ${dateKey}: '${s}'`);
    }
  }
  if (fm.dream_generated === true && input.transcriptPath) {
    if (typeof fm.raw_source !== 'string' || !fm.raw_source.trim()) {
      reasons.push('missing raw_source provenance on dream_generated page');
    }
  }
  if (input.transcriptHash !== undefined && input.transcriptHash !== null && !String(input.transcriptHash).trim()) {
    reasons.push('empty transcriptHash provenance');
  }
  if (input.derivation !== undefined && input.derivation !== null) {
    if (typeof input.derivation.tier !== 'string' || !input.derivation.tier.trim()) {
      reasons.push('derivation.tier is missing or empty');
    }
    if (!Array.isArray(input.derivation.inputs)) {
      reasons.push('derivation.inputs must be an array');
    }
  }
  const prev = input.previousFrontmatter;
  if (prev) {
    for (const key of PROTECTED_SYNTHESIS_FM_KEYS) {
      const prevVal = prev[key];
      if (prevVal === undefined || prevVal === null) continue;
      const nextVal = fm[key];
      if (nextVal === undefined || nextVal === null) {
        reasons.push(`protected frontmatter key '${key}' was dropped`);
      } else if (key === 'visibility' && prevVal === 'private' && nextVal !== 'private') {
        reasons.push(`protected frontmatter 'visibility' weakened from private to '${String(nextVal)}'`);
      } else if (key === 'immutable' && prevVal === true && nextVal !== true) {
        reasons.push("protected frontmatter 'immutable' was cleared");
      }
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, code: 'precommit_validation_failed', reasons };
}
const CONFLICT_MEMORY_MS = 30 * 86_400_000;

const sameBody = (content: unknown, page: { compiled_truth: string; timeline?: string | null }, slug: string) => {
  if (typeof content !== 'string') return false;
  const child = parseMarkdown(content, slug);
  return child.compiled_truth.trim() === page.compiled_truth.trim() && (child.timeline ?? '').trim() === (page.timeline ?? '').trim();
};

/** Committed-or-pending requests on the output page after the child's put_page, oldest first. */
async function laterRequests(engine: BrainEngine, output: WriteRequest): Promise<WriteRequest[]> {
  return engine.executeRaw<WriteRequest>(
    `SELECT * FROM persistence_requests
      WHERE source_id=$1 AND source_incarnation=$2 AND slug=$3 AND sequence > $4
        AND state IN ('queued','running','recovering','committed')
      ORDER BY sequence`, [output.source_id, output.source_incarnation, output.slug, output.sequence]);
}

const localMaintenance = (r: WriteRequest) => r.operation === 'submit_job' && r.intent?.kind === 'managed_maintenance_page' && r.authority?.remote === false;

async function hasLiveStdioMemberBinding(engine: BrainEngine): Promise<boolean> {
  const raw = (await engine.getConfig(STDIO_MEMBER_KEY))?.trim();
  return Boolean(raw);
}

async function withVisibilityEngineScope<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<T> {
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  await readHonorAliases(engine, { onError: 'fail_closed' });
  return withoutCallerAccess(() => withEngineScope(engine, fn));
}

export async function isWorldVisibleOutput(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  try {
    return await withVisibilityEngineScope(engine, () => engine.readPageWorldVisible(sourceId, slug));
  // silent-read-ok: world-visibility check fails closed to non-public so restricted pages never leak into shared dream summaries
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return false;
  }
}

export async function isNonPublicOutput(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  return !(await isWorldVisibleOutput(engine, sourceId, slug));
}

const writerStatusFix = (sourceId: string, why: string): Action => readFix(why, { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
const receiptFix = (requestId: string): Action => readFix(`Reads postprocess request ${requestId}'s durable receipt: its state, recorded error and retained intent, read-only.`,
  { argv: ['gbrain', 'write-request', '--', requestId] });

const PREADMISSION_SOURCE_CHANGED_DETAILS: ReadonlySet<string> = new Set([
  CANONICAL_FILE_MISSING,
  'file_database_drift',
]);

const deterministicUuid = (value: unknown): string => {
  const key = digest(value);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
};

function isPreAdmissionSourceChangedConflict(error: unknown): error is OperationError & { detail: string } {
  return error instanceof OperationError
    && error.code === 'source_changed'
    && error.writeRequest == null
    && typeof error.detail === 'string'
    && PREADMISSION_SOURCE_CHANGED_DETAILS.has(error.detail);
}

function unmatchedOutputConflict(ref: OutputRef, output: RetainedOutput | undefined, sourceIncarnation: string): PostprocessConflict {
  const outputRequestId = output ? String(output.request.request_id) : undefined;
  const requestId = outputRequestId ?? deterministicUuid({
    kind: 'synthesis-postprocess-unmatched-v1',
    source: sourceIncarnation,
    slug: ref.slug,
    raw_source: ref.raw_source ?? null,
    first_write_at: ref.first_write_at?.toISOString() ?? null,
  });
  return {
    slug: ref.slug,
    source_id: ref.source_id,
    request_id: requestId,
    code: 'recovery_required',
    message: `Synthesis output ${ref.slug} in source ${ref.source_id} has no retained transcript or committed put_page revision${outputRequestId ? ` (child request ${outputRequestId})` : ''}, so postprocessing left it alone and did not verify or stamp it. Inspect the writer status before running synthesis again; do not republish the page by hand. This output is not retried.`,
    fix: writerStatusFix(ref.source_id, `Shows source ${ref.source_id}'s committed and pending maintenance requests, read-only.`),
  };
}

function preAdmissionSourceChangedConflict(ref: OutputRef, requestId: string, error: OperationError & { detail: string }): PostprocessConflict {
  const reason = error.detail === CANONICAL_FILE_MISSING
    ? `its canonical file is missing (${CANONICAL_FILE_MISSING})`
    : `its canonical file differs from the database copy (${error.detail})`;
  return {
    slug: ref.slug,
    source_id: ref.source_id,
    request_id: requestId,
    code: 'source_changed',
    detail: error.detail,
    message: `Postprocess write for page ${ref.slug} in source ${ref.source_id} was refused before admission because ${reason}, so postprocessing left it alone and did not verify or stamp it. Reconcile the file and database copy; this output is not retried until reconciled.`,
    fix: error.fix ?? readFix(`Previews how page ${ref.slug} reconciles with its canonical file; read-only.`,
      { argv: ['gbrain', 'sources', 'reconcile', ref.source_id, ref.slug, '--brain', 'host', '--preview', '--json'] }),
  };
}

/**
 * #8110: a postprocess receipt found on the page that an earlier local CLI writer registration of this brain made
 * (`gbrain auth local-writer register cli --replace` revoked it). It settles under this local writer's live grant,
 * checked as a stored request; a remote principal's row never qualifies.
 */
const isLocalLineage = (row: WriteRequest, authority: MaintenanceAuthority) => localMaintenance(row) && row.principal_kind === 'local_cli'
  && authority.writer.principal.kind === 'local_cli' && !authority.writer.remote && row.principal_id !== authority.writer.principal.id;

const isLocalDreamChild = (row: WriteRequest, authority: MaintenanceAuthority): boolean => {
  const a = row.authority;
  return authority.writer.principal.kind === 'local_cli'
    && !authority.writer.remote
    && row.operation === 'put_page'
    && row.principal_kind === 'local_stdio'
    && a?.principal?.kind === 'local_stdio'
    && a.principal.id === row.principal_id
    && a.remote === true
    && !a.delegated
    && a.restrictedNamespace === true
    && a.autoLinkTrusted === true
    && Array.isArray(a.delegatedPrefixes) && a.delegatedPrefixes.length > 0
    && a.actingFor === undefined
    && a.stdioMember === undefined;
};

/** The slug submitPageMutation journals for a client slug: it lowercases it (page-mutations.ts). */
export const journaledPageSlug = (slug: string): string => normalizeSlug(slug);

/**
 * #6616: each child's completed `brain_put_page` call joined to the committed
 * journal row it produced. The retained tool input holds what the child sent;
 * the journal holds the canonical forms (`parseWriteRequestId`: a printable
 * client id becomes its UUIDv5, a UUID is lowercased; the slug is lowercased),
 * so both are canonicalized here before matching on request id, source,
 * incarnation, committed put_page, slug and revision. Newest first. Shared by
 * slug discovery and postprocessing so the two cannot disagree.
 */
export async function loadCommittedSynthesisOutputs(engine: BrainEngine, authority: MaintenanceAuthority, childIds: number[]): Promise<RetainedOutput[]> {
  return committedRequestsFor(engine, authority, await retainedPutPageCalls(engine, childIds));
}

interface RetainedCall { job_id: number | bigint; job_key: string; input_slug: string; slug: string; requestId: string; revision: string; started_at?: string; verification?: ChildVerification }

async function retainedPutPageCalls(engine: BrainEngine, childIds: number[]): Promise<RetainedCall[]> {
  if (!childIds.length) return [];
  const tools = await engine.executeRaw<{ job_id: number | bigint; job_key: string; input: Record<string, unknown> | null; output: Record<string, unknown> | null; started_at: Date | string | null }>(
    `SELECT t.job_id,j.idempotency_key AS job_key,t.input,t.output,t.started_at
       FROM subagent_tool_executions t JOIN minion_jobs j ON j.id=t.job_id
      WHERE t.job_id=ANY($1::int[]) AND t.tool_name='brain_put_page' AND t.status='complete' AND t.output->>'state'='committed'`, [childIds]);
  return tools.flatMap(t => {
    const inputSlug = t.input?.slug;
    const revision = t.output?.revision;
    let requestId: string | undefined;
    try { requestId = parseWriteRequestId(t.input?.request_id); } catch { return []; }
    const startedAt = t.started_at ? new Date(t.started_at) : null;
    const verification = t.input?.dream_verify as ChildVerification | undefined;
    return requestId && typeof inputSlug === 'string' && typeof revision === 'string'
      ? [{ job_id: t.job_id, job_key: t.job_key, input_slug: inputSlug, slug: journaledPageSlug(inputSlug), requestId, revision,
        ...(startedAt && !Number.isNaN(startedAt.getTime()) ? { started_at: startedAt.toISOString() } : {}),
        ...(typeof verification?.transcript_hash === 'string' ? { verification } : {}) }] : [];
  });
}

/**
 * #6757: the committed journal row of each retained call, looked up by request id (a uuid, as the column is) within
 * the cycle's source, which `persistence_requests_request_id` serves; a text cast of the column defeats every index.
 */
export const COMMITTED_OUTPUT_REQUESTS_SQL = `SELECT row_to_json(p) AS request FROM persistence_requests p
      WHERE p.source_id=$2 AND p.request_id=ANY($1::uuid[]) AND p.source_incarnation=$3
        AND p.operation='put_page' AND p.state='committed'
      ORDER BY p.sequence DESC`;

async function committedRequestsFor(engine: BrainEngine, authority: MaintenanceAuthority, calls: RetainedCall[]): Promise<RetainedOutput[]> {
  if (!calls.length) return [];
  const requests = await engine.executeRaw<{ request: WriteRequest }>(COMMITTED_OUTPUT_REQUESTS_SQL,
    [[...new Set(calls.map(c => c.requestId))], authority.writer.sourceId, authority.writer.sourceIncarnation]);
  return requests.flatMap(({ request }) => calls
    .filter(c => c.requestId === String(request.request_id) && c.slug === request.slug && c.revision === request.outcome?.revision)
    .map(c => ({ job_id: c.job_id, job_key: c.job_key, input_slug: c.input_slug, request, ...(c.verification ? { verification: c.verification } : {}) })));
}

/** Child outputs for postprocessing, or the outputs to carry when the committed-outputs read hit the statement timeout (#6757). */
export interface CommittedOutputs { outputs: RetainedOutput[]; deferred?: { read: DeferredRead; elapsed_ms: number; pending: PendingOutput[] } }

/**
 * #6757: `loadCommittedSynthesisOutputs` for the phase. A statement timeout on the journal join defers the pass:
 * every retained call becomes a pending output with its transcript path and content hash, so a later pass finishes it
 * without the job rows or the transcript's current hash. Any other error, and a cancelled cycle, propagates.
 */
export async function loadCommittedOutputsOrDefer(engine: BrainEngine, authority: MaintenanceAuthority, childIds: number[],
  ctx: { jobRawSource: Map<number, string>; transcripts: Array<{ filePath: string; contentHash: string; seat?: string }>; signal?: AbortSignal }): Promise<CommittedOutputs> {
  const calls = await retainedPutPageCalls(engine, childIds);
  const started = Date.now();
  try {
    return { outputs: await committedRequestsFor(engine, authority, calls) };
  } catch (error) {
    if (!isPostprocessReadTimeout(error, ctx.signal)) throw error;
    const byPath = new Map(ctx.transcripts.map(t => [t.filePath, t]));
    const pending = pendingCalls(calls, jobId => byPath.get(ctx.jobRawSource.get(jobId) ?? ''));
    return { outputs: [], deferred: { read: 'committed_outputs', elapsed_ms: Date.now() - started, pending } };
  }
}

const pendingCalls = (calls: RetainedCall[], transcriptOf: (jobId: number) => { filePath: string; contentHash: string; seat?: string } | undefined): PendingOutput[] => calls.flatMap(c => {
  const transcript = transcriptOf(Number(c.job_id));
  return transcript ? [{ request_id: c.requestId, slug: c.slug, input_slug: c.input_slug, revision: c.revision, job_key: c.job_key,
    raw_source: transcript.filePath, transcript_hash: transcript.contentHash, ...(transcript.seat ? { seat: transcript.seat } : {}),
    ...(c.started_at ? { first_write_at: c.started_at } : {}) }] : [];
});

/**
 * #13989: the pages of children a later run finished are postprocessed against the transcript they were synthesized from,
 * whether or not that run discovers it again (it may have grown). A page its child already verified and stamped needs none.
 */
export async function carryFinishedChildren(engine: BrainEngine, authority: MaintenanceAuthority, children: HeldChild[]): Promise<void> {
  const byId = new Map(children.flatMap(c => c.raw_source && c.transcript_hash ? [[c.id, { filePath: c.raw_source, contentHash: c.transcript_hash, ...(c.seat ? { seat: c.seat } : {}) }] as const] : []));
  const calls = (await retainedPutPageCalls(engine, [...byId.keys()])).filter(c => !c.verification);
  await carryForPostprocess(engine, authority.writer.sourceId, authority.writer.sourceIncarnation, pendingCalls(calls, id => byId.get(id)));
}

/** A transcript as postprocessing reads it: the discovered one, or a carried output's file read again (#6757). */
type TranscriptInput = Pick<DiscoveredTranscript, 'filePath' | 'contentHash' | 'content' | 'seat'>;
interface Item { ref: OutputRef; output?: RetainedOutput; path?: string; transcript?: TranscriptInput; hash?: string }

const pendingOf = (item: Item): PendingOutput[] => item.output && item.path && item.hash && typeof item.output.request.outcome?.revision === 'string'
  ? [{ request_id: String(item.output.request.request_id), slug: item.output.request.slug, input_slug: item.output.input_slug,
    revision: item.output.request.outcome.revision, job_key: item.output.job_key, raw_source: item.path, transcript_hash: item.hash,
    ...(item.transcript?.seat ? { seat: item.transcript.seat } : {}), ...(item.ref.first_write_at ? { first_write_at: item.ref.first_write_at.toISOString() } : {}) }] : [];

/** A carried output's transcript: the one discovered this pass at its path, else its file; null for one no longer readable. */
function carriedTranscript(p: PendingOutput, byPath: Map<string, DiscoveredTranscript>): TranscriptInput | null | undefined {
  const found = byPath.get(p.raw_source);
  if (found) return found;
  // A conversation page is discovered from the database, never read here; it stays pending until a pass discovers it.
  if (!p.raw_source.startsWith('/')) return undefined;
  try { return { filePath: p.raw_source, contentHash: p.transcript_hash, content: readFileSync(p.raw_source, 'utf8'), ...(p.seat ? { seat: p.seat } : {}) }; }
  catch { return null; }
}

export async function postprocessManagedSynthesis(
  engine: BrainEngine,
  authority: MaintenanceAuthority,
  refs: OutputRef[],
  childIds: number[],
  jobRawSource: Map<number, string>,
  transcripts: DiscoveredTranscript[],
  opts: { cycleDate: string; quoteVerify: boolean; sinceByTranscript: Map<string, Date>; signal?: AbortSignal; grounding?: GroundingDecide;
    /** The child outputs slug discovery already loaded (loadCommittedOutputsOrDefer). */
    committedOutputs?: CommittedOutputs;
    /** #5575 I2: files under it are third-party speech; their outputs publish external_untrusted. */
    meetingTranscriptsDir?: string | null;
    /** Transcripts whose outputs were submitted private; one marked private since is added here. */
    privatePaths?: ReadonlySet<string> },
) {
  const stats = emptyQuoteVerifyStats();
  const writtenRefs: OutputRef[] = [];
  const finalizedRefs: OutputRef[] = [];
  const summaryExcludedSlugs = new Set<string>();
  const conflicts: PostprocessConflict[] = [];
  let pending = 0;
  const { sourceId, sourceIncarnation } = authority.writer;
  // #6757: outputs an earlier pass deferred are finished here, whether or not their child is in this pass.
  const carried = await pendingOutputsFor(engine, sourceId, sourceIncarnation);
  const settled: string[] = [], carry: PendingOutput[] = [];
  let deferred: CommittedOutputs['deferred'];
  if (opts.committedOutputs?.deferred) {
    const deferral = await recordPostprocessPass(engine, sourceId, sourceIncarnation, { settled, deferred: opts.committedOutputs.deferred });
    return { writtenRefs, finalizedRefs, summaryExcludedSlugs, stats, pending: deferral?.outputs ?? 0, conflicts, deferral };
  }
  if (!refs.length && !carried.length) return { writtenRefs, finalizedRefs, summaryExcludedSlugs, stats, pending, conflicts, deferral: null };
  const reported = await readReportedConflicts(engine);
  const supersession = opts.quoteVerify ? await attributionChecksEnabled(engine) : false; // #5425 [UC4], default off
  const outputs = opts.committedOutputs?.outputs ?? await loadCommittedSynthesisOutputs(engine, authority, childIds);
  const byPath = new Map(transcripts.map(t => [t.filePath, t]));
  const items: Item[] = [...refs].sort((a, b) => (a.raw_source ?? '').localeCompare(b.raw_source ?? '')).map(ref => {
    const output = outputs.find(o => o.request.slug === ref.slug);
    const path = output && jobRawSource.get(Number(output.job_id));
    const transcript = path ? byPath.get(path) : undefined;
    return { ref, output, path, transcript, hash: transcript?.contentHash };
  });
  const open = carried.filter(p => !outputs.some(o => String(o.request.request_id) === p.request_id));
  if (open.length) {
    const started = Date.now();
    let found: RetainedOutput[] | null = null;
    try {
      found = await committedRequestsFor(engine, authority, open.map(p => ({ job_id: 0, job_key: p.job_key, input_slug: p.input_slug, slug: p.slug, requestId: p.request_id, revision: p.revision })));
    } catch (error) {
      if (!isPostprocessReadTimeout(error, opts.signal)) throw error;
      deferred = { read: 'committed_outputs', elapsed_ms: Date.now() - started, pending: [] };
      pending += open.length;
    }
    for (const p of found ? open : []) {
      const output = found!.find(o => String(o.request.request_id) === p.request_id);
      const transcript = carriedTranscript(p, byPath);
      if (transcript === undefined) { carry.push(p); pending++; continue; }
      if (!output || !transcript) {
        settled.push(p.request_id);
        if (!reported.has(p.request_id)) conflicts.push({ slug: p.slug, source_id: sourceId, request_id: p.request_id, code: 'recovery_required',
          message: `Deferred synthesis output ${p.slug} in source ${sourceId} ${output ? `lost its transcript ${p.raw_source}` : `has no committed journal row for child request ${p.request_id}`}, so postprocessing left it alone and did not verify or stamp it. Review the page; this output is not retried.`,
          fix: writerStatusFix(sourceId, `Shows source ${sourceId}'s committed and pending maintenance requests, read-only.`) });
        continue;
      }
      items.push({ ref: { slug: output.request.slug, source_id: sourceId, raw_source: p.raw_source, ...(p.seat ? { seat: p.seat } : {}),
        ...(p.first_write_at ? { first_write_at: new Date(p.first_write_at) } : {}) }, output, path: p.raw_source, transcript, hash: p.transcript_hash });
    }
  }
  const privatePaths = new Set([...opts.privatePaths ?? [], ...await privateTranscripts(engine, items.flatMap(i => i.transcript ? [i.transcript] : []), { missing: 'private' })]);
  // #6757: a statement timeout on this request's own read defers it and every output after it.
  let readsFrom = 0;
  const readPrior = async (index: number, requestId: string): Promise<WriteRequest | null | undefined> => {
    const started = Date.now();
    try { return await getWriteRequest(engine, authority.writer.principal, requestId); } catch (error) {
      if (!isPostprocessReadTimeout(error, opts.signal)) throw error;
      deferred = { read: 'postprocess_request', elapsed_ms: Date.now() - started, pending: items.slice(index).flatMap(pendingOf) };
      readsFrom = index;
      return undefined;
    }
  };

  let grounded: GroundedSource | undefined;
  const run = new ItemRun('synthesize.postprocess');
  let itemError: unknown;
  const postprocessOne = async (index: number, { ref, output, path, transcript, hash }: Item): Promise<'stop' | void> => {
    if (ref.source_id !== authority.writer.sourceId) {
      throw opError('source_changed', 'The synthesis output source changed.',
        `Synthesis output ${ref.slug} belongs to source ${ref.source_id}, not ${authority.writer.sourceId} that this dream cycle writes, so it was not postprocessed. Check source ${authority.writer.sourceId}'s writer status, then run gbrain dream --phase synthesize --source ${authority.writer.sourceId} again.`,
        { fix: writerStatusFix(authority.writer.sourceId, `Shows source ${authority.writer.sourceId}'s maintenance writer and requests in flight, read-only.`) });
    }
    const revision = output?.request.outcome?.revision;
    if (!output || !transcript || typeof revision !== 'string') {
      if (output && typeof revision === 'string' && carried.some(p => p.request_id === String(output.request.request_id))) {
        pending++;
        return;
      }
      if (output && typeof revision !== 'string') settled.push(String(output.request.request_id));
      const conflict = unmatchedOutputConflict(ref, output, authority.writer.sourceIncarnation);
      if (!reported.has(conflict.request_id)) conflicts.push(conflict);
      return;
    }
    const outputRequestId = String(output.request.request_id);
    const finalizedRef = { ...ref, raw_source: path };
    // #6360: a postprocess adopted onto a maintenance-only drift binds its base revision too.
    const postprocessId = (base: string) => deterministicUuid({
      kind: 'synthesis-postprocess-v1', source: authority.writer.sourceIncarnation,
      slug: ref.slug, job: output.job_key, output: output.request.id, revision, transcript: hash, ...(base === revision ? {} : { base }),
    });
    let base = revision;
    let requestId = postprocessId(base);
    let prior = await readPrior(index, requestId);
    if (prior === undefined) return 'stop';
    let snapshot: Awaited<ReturnType<BrainEngine['readPageSnapshot']>> = null;
    if (!prior) {
      snapshot = await engine.readPageSnapshot(ref.slug, { sourceId: ref.source_id });
      if (!snapshot || snapshot.revision !== revision) {
        const later = await laterRequests(engine, output.request);
        const ours = later.find(r => localMaintenance(r) && typeof r.intent?.expected_revision === 'string'
          && r.request_id === postprocessId(r.intent.expected_revision as string));
        if (ours) {
          base = ours.intent!.expected_revision as string;
          requestId = ours.request_id;
          prior = ours;
        } else if (snapshot && later.filter(r => r.state === 'committed').every(localMaintenance) && sameBody(output.request.intent?.content, snapshot.page, ref.slug)) {
          base = snapshot.revision;
          requestId = postprocessId(base);
        } else {
          settled.push(outputRequestId);
          if (!reported.has(requestId)) conflicts.push({ slug: ref.slug, source_id: ref.source_id, request_id: requestId, code: 'revision_conflict',
            message: `Page ${ref.slug} in source ${ref.source_id} changed after the synthesis child committed revision ${revision}, so postprocessing left it alone and did not verify or stamp it. Review the page; this output is not retried.`,
            fix: readFix(`Shows page ${ref.slug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', ref.source_id, '--', ref.slug] }) });
          return;
        }
      }
    }
    const recordFinalized = async (restricted: boolean) => {
      finalizedRefs.push(finalizedRef);
      if (restricted || await isNonPublicOutput(engine, ref.source_id, ref.slug)) {
        summaryExcludedSlugs.add(ref.slug);
      }
    };
    if (prior) {
      await withVisibilityEngineScope(engine, () => authorizeStoredRequest(engine, isLocalLineage(prior, authority) ? { ...prior, authority: authority.writer } : prior));
      if (prior.state === 'committed') { settled.push(outputRequestId); await recordFinalized(false); return; }
      if (['conflict', 'failed', 'cancelled'].includes(prior.state)) {
        settled.push(outputRequestId);
        const code = prior.error_code ?? prior.state;
        if (!reported.has(prior.request_id)) conflicts.push({ slug: ref.slug, source_id: ref.source_id, request_id: prior.request_id, code,
          message: `Postprocess request ${prior.request_id} for page ${ref.slug} in source ${ref.source_id} ended ${prior.state} (${code}) without committing, so postprocessing left the page alone and did not verify or stamp it. Read the request's receipt for the cause; this output is not retried.`,
          fix: receiptFix(prior.request_id) });
        return;
      }
    }
    let restrictedOutput = false;
    // A page the child itself saved private is closed to a member connection because of this step, not because someone else closed it.
    try { await withVisibilityEngineScope(engine, () => authorizeStoredRequest(engine, output.request)); } catch (error) {
      if (error instanceof OperationError && error.code === 'page_not_found'
        && isLocalDreamChild(output.request, authority) && (privatePaths.has(transcript.filePath) || writtenPrivate(output.request) || !await hasLiveStdioMemberBinding(engine))) {
        await withVisibilityEngineScope(engine, () => authorizeStoredRequest(engine, output.request, false, { pageVisibility: false }));
        await withVisibilityEngineScope(engine, () => authorizeStoredRequest(engine, { ...output.request, operation: 'submit_job', authority: authority.writer }));
        restrictedOutput = true;
      } else {
        // #8110: the child's writer registration was revoked (a host move replaces it) or no longer grants the page; that
        // stays true on every pass, so the output is left alone and reported once instead of failing the phase each pass.
        if (!(error instanceof OperationError && error.code === 'permission_denied')) throw error;
        settled.push(outputRequestId);
        if (!reported.has(outputRequestId)) conflicts.push({ slug: ref.slug, source_id: ref.source_id, request_id: outputRequestId, code: 'permission_denied',
          message: `Synthesis child request ${outputRequestId} that wrote page ${ref.slug} in source ${ref.source_id} is no longer authorized (${error.message}), so postprocessing left the page alone and did not verify or stamp it. Review the page; this output is not retried.`,
          fix: readFix('Lists this brain\'s local writer registrations, their trust lanes and grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
        return;
      }
    }
    let content: string, unchanged = false;
    if (prior) {
      if (prior.intent?.kind !== 'managed_maintenance_page' || prior.intent.expected_revision !== base || typeof prior.intent.content !== 'string') {
        settled.push(outputRequestId);
        if (!reported.has(prior.request_id)) conflicts.push({ slug: ref.slug, source_id: ref.source_id, request_id: prior.request_id, code: 'recovery_required',
          message: `Postprocess request ${prior.request_id} for page ${ref.slug} in source ${ref.source_id} exists, but its retained intent does not match revision ${base}, so postprocessing left the page alone and did not verify or stamp it. Read the request's receipt; do not resubmit it under a new request. This output is not retried.`,
          fix: receiptFix(prior.request_id) });
        return;
      }
      content = prior.intent.content;
    } else {
      if (!snapshot) throw new Error(`synthesis postprocess: no snapshot for ${ref.slug}`);
      const firstDate = snapshot.page.frontmatter.dream_created_cycle_date || snapshot.page.frontmatter.dream_cycle_date || opts.cycleDate;
      const since = ref.first_write_at ?? opts.sinceByTranscript.get(transcript.filePath);
      // GBRA-60: the child stamped (and, with quote_verify, verified) this page against the same transcript and nothing
      // moved it since, so its stamp stands, as a committed postprocess would on a replay, and its stats count.
      const child = output.verification?.transcript_hash === hash && snapshot.revision === revision ? output.verification : undefined;
      let page = !child && isDreamOwnedPage(snapshot.page, since) ? { ...snapshot.page, frontmatter: { ...snapshot.page.frontmatter, dream_generated: true,
        dream_cycle_date: firstDate, dream_created_cycle_date: firstDate, raw_source: path, ...(transcript.seat ? { seat: transcript.seat } : {}) } } : snapshot.page;
      if (privatePaths.has(transcript.filePath)) page = { ...page, frontmatter: { ...page.frontmatter, ...PRIVATE_MARK } };
      if (opts.quoteVerify) {
        const prior = child?.quote_verify ? 'child' : since ? await resolveVerifyPrior(engine, snapshot.page, ref.source_id, since) : null;
        if (prior === 'child') {
          addVerifyStats(stats, child!.stats);
          if (opts.grounding && child!.grounding) addGroundingCounts(opts.grounding.stats, child!.grounding);
        }
        else if (prior === 'unchanged') stats.skipped_unchanged++;
        else {
          if (prior) stats.preexisting_diffed++;
          const source = grounded?.path === transcript.filePath ? grounded : (grounded = groundSource(transcript.filePath, transcript.content));
          const mechanical = verifyDreamPage(page, [source], { prior, checkedAt: opts.cycleDate, supersession }, stats);
          const verified = opts.grounding ? await opts.grounding.apply(mechanical, [source], `page:${ref.source_id}:${ref.slug}`, opts.cycleDate) : mechanical;
          if (verified.changed) stats.pages_repaired++;
          page = { ...page, compiled_truth: verified.compiled_truth, timeline: verified.timeline, frontmatter: verified.frontmatter as typeof page.frontmatter };
        }
      }
      content = serializePageToMarkdown(page, snapshot.tags);
      unchanged = content === serializePageToMarkdown(snapshot.page, snapshot.tags);
    }
    throwIfAborted(opts.signal, '[dream] synthesis postprocessing');
    // #5575 I2: the page publishes at its transcript's tier (lowered even when the content is unchanged), with its input edges.
    // A retained request replays the declaration it was admitted with (none for one admitted before tiers).
    const derivation = prior ? readDerivationDeclaration(prior.intent?.derivation) ?? undefined
      : await transcriptDerivation(engine, transcript, opts.meetingTranscriptsDir).then(d => declareDerivation(d.trust, d.inputs));
    // GBRA-60: a page the child already wrote verified and stamped, at the transcript's tier with no input edges to
    // record, has nothing left to publish; skipping keeps a strict source at one commit per output.
    if (unchanged && derivation && !derivation.inputs.length && await storedPageTier(engine, ref.source_id, ref.slug) === derivation.tier) {
      settled.push(outputRequestId);
      writtenRefs.push(finalizedRef);
      await recordFinalized(restrictedOutput);
      return;
    }
    const precheck = validateSynthesisPreCommit({
      slug: ref.slug,
      sourceId: ref.source_id,
      expectedSourceId: authority.writer.sourceId,
      content,
      previousFrontmatter: snapshot?.page.frontmatter,
      transcriptPath: path,
      transcriptHash: hash,
      derivation,
    });
    if (!precheck.ok) {
      settled.push(outputRequestId);
      if (!reported.has(requestId)) conflicts.push({
        slug: ref.slug,
        source_id: ref.source_id,
        request_id: requestId,
        code: precheck.code,
        message: `Pre-commit validation refused postprocess write for ${ref.slug} in source ${ref.source_id}: ${precheck.reasons.join('; ')}. Nothing was committed.`,
        fix: readFix(`Shows page ${ref.slug} as it is now, read-only.`, { argv: ['gbrain', 'get', '--source', ref.source_id, '--', ref.slug] }),
      });
      return;
    }
    try {
      await publishMaintenancePage(engine, authority, ref.slug, content, { requestId, expectedRevision: base, derivation });
    } catch (error) {
      if (isPreAdmissionSourceChangedConflict(error)) {
        settled.push(outputRequestId);
        if (!reported.has(requestId)) conflicts.push(preAdmissionSourceChangedConflict(ref, requestId, error));
        return;
      }
      deferPublishOrThrow(error, `${ref.slug} (request ${requestId})`);
      // #6757: carried too, so the same request finishes even after the transcript grows or the child's rows are pruned.
      carry.push(...pendingOf(items[index]!));
      pending++;
      return;
    }
    settled.push(outputRequestId);
    writtenRefs.push(finalizedRef);
    await recordFinalized(restrictedOutput);
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  for (const [index, item] of items.entries()) {
    throwIfAborted(opts.signal, '[dream] synthesis postprocessing');
    try {
      if (await postprocessOne(index, item) === 'stop') break;
      run.succeed();
    } catch (error) {
      throwIfAborted(opts.signal, '[dream] synthesis postprocessing');
      run.fail(item.ref.slug, error);
      itemError ??= error;
    }
  }
  if (deferred?.read === 'postprocess_request') pending += items.length - readsFrom;
  if (conflicts.length) await rememberConflicts(engine, reported, conflicts);
  const deferral = await recordPostprocessPass(engine, sourceId, sourceIncarnation, { settled, carry, deferred });
  if (itemError) throw itemError;
  return { writtenRefs, finalizedRefs, summaryExcludedSlugs, stats, pending, conflicts, deferral };
}

async function readReportedConflicts(engine: BrainEngine): Promise<Map<string, string>> {
  try {
    const parsed = JSON.parse(await engine.getConfig(POSTPROCESS_CONFLICTS_KEY) ?? '{}') as Record<string, unknown>;
    const cutoff = Date.now() - CONFLICT_MEMORY_MS;
    return new Map(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string' && Date.parse(e[1]) > cutoff));
  } catch { return new Map(); }
}

async function rememberConflicts(engine: BrainEngine, reported: Map<string, string>, conflicts: PostprocessConflict[]): Promise<void> {
  const at = new Date().toISOString();
  for (const c of conflicts) reported.set(c.request_id, at);
  await engine.setConfig(POSTPROCESS_CONFLICTS_KEY, JSON.stringify(Object.fromEntries(reported)));
}

/**
 * #6360, GBRA-130 A-4: postprocess conflicts are terminal (retrying cannot
 * help), so the phase warns once per output, naming each page and its code,
 * instead of failing every cycle, and the cooldown still stamps.
 */
export function withPostprocessConflicts(conflicts: PostprocessConflict[], result: PhaseResult): PhaseResult {
  if (!conflicts.length) return result;
  return { ...result, status: result.status === 'fail' ? 'fail' : 'warn',
    summary: `${result.summary}; ${conflicts.length} output page(s) left alone, not verified or stamped: ${conflicts.map(c => `${c.slug} (${c.detail ? `${c.code}/${c.detail}` : c.code})`).join(', ')}`,
    details: { ...result.details, postprocess_conflicts: conflicts } };
}

/**
 * A publish that is still pending after its wait (#5854) or whose admission
 * gave up on database contention without recording anything (#6051), or that a
 * checkout refresh refused (#13989), is deferred, never failed: the next cycle derives the same request id. So is
 * an unadmitted publish refused by a known positive outstanding-request cap
 * (`queue_capacity` with outstanding/limit counts, a principal or brain scope
 * and no write receipt): it waits for other writes to settle. A zero cap,
 * cumulative quotas, unknown capacity and a refusal carrying a receipt are
 * rethrown with every other error. A contended or capacity-blocked publish
 * writes one stderr line naming it.
 */
export function deferPublishOrThrow(error: unknown, what: string): void {
  const capacity = isWriteCapacityWait(error) && error.writeRequest == null ? outstandingCapacityOf(error) : null;
  if (capacity?.scope && capacity.limit !== null && capacity.limit > 0) {
    process.stderr.write(`[dream] synthesize: ${what} deferred, ${capacity.scope} outstanding write capacity is full (${capacity.outstanding}/${capacity.limit}); the next cycle admits it\n`);
    return;
  }
  const deferral = publicationHold(error);
  if (!deferral) throw error;
  if (deferral === 'refresh') process.stderr.write(`[dream] synthesize: ${what} deferred to the next cycle: ${(error as Error).message}\n`);
  if (deferral === 'contention') {
    process.stderr.write(`[dream] synthesize: ${what} deferred, write admission blocked by database contention; the next cycle admits it\n`);
  }
}

export const SYNTH_PUBLISH_DEFERRED = 'publish deferred (writer busy); finishes next cycle, no action needed';

/**
 * #5854/#6051: an output publish deferred by deferPublishOrThrow is never
 * counted as written: the phase warns, the cooldown stays unstamped, and the
 * next cycle resumes the same request id. #6757: so is an output whose
 * postprocess read hit the statement timeout (`deferral`); the phase names the
 * read, how long it ran and how many passes in a row deferred.
 */
export function withPublishPending(pending: number, result: PhaseResult, deferral?: PostprocessDeferral | null): PhaseResult {
  if (!pending && !deferral) return result;
  const read = deferral && `postprocessing deferred: ${DEFERRED_READ_LABEL[deferral.read]} hit the statement timeout after ${deferral.elapsed_ms} ms `
    + `(${deferral.consecutive} pass(es) in a row); ${deferral.outputs} output(s) finish next cycle without another synthesis call`;
  return { ...result, status: 'warn', summary: [result.summary, read, deferral && pending <= deferral.outputs ? null : SYNTH_PUBLISH_DEFERRED].filter(Boolean).join('; '),
    details: { ...result.details, publish_pending: pending, ...(deferral && pending <= deferral.outputs ? {} : { publish_deferred: SYNTH_PUBLISH_DEFERRED }),
      ...(deferral ? { postprocess_deferred: { ...deferral, doctor: 'gbrain doctor --only persistence_request_indexes --json' } } : {}) } };
}

/**
 * #6757: a pass that returned before postprocessing (nothing new to synthesize) still finishes the outputs an earlier
 * pass deferred; a pass that postprocessed already did. Runs after the phase body, on a real (not dry) run that did
 * not fail, skip or stop at a checkout refresh, only when this source has pending outputs no postprocess attempted since `startedAt`.
 */
export async function finishDeferredPostprocess(engine: BrainEngine,
  opts: { dryRun: boolean; sourceId?: string; brainDir: string | null; deadlineAtMs?: number | null; signal?: AbortSignal; date?: string; cycleDate?: string; now?: () => Date },
  startedAt: number, result: PhaseResult, loadConfig: (engine: BrainEngine) => Promise<{ quoteVerify: boolean; meetingTranscriptsDir: string | null }>): Promise<PhaseResult> {
  if (opts.dryRun || result.status === 'fail' || result.status === 'skipped' || result.details?.reason === 'worktree_refreshing') return result;
  const sourceId = opts.sourceId ?? 'default';
  const entry = (await readPostprocessDeferrals(engine))[sourceId];
  if (!entry?.pending?.length || Date.parse(entry.last_attempt_at) >= startedAt) return result;
  const authority = await maintenancePreflight(engine, sourceId, opts.brainDir ?? undefined, { deadlineAtMs: opts.deadlineAtMs });
  if (!authority) return result;
  const config = await loadConfig(engine);
  const processed = await postprocessManagedSynthesis(engine, authority, [], [], new Map(), [], {
    cycleDate: await resolveCycleDate(engine, { explicitDate: opts.date ?? opts.cycleDate, now: opts.now }), quoteVerify: config.quoteVerify,
    sinceByTranscript: new Map(), signal: opts.signal, grounding: config.quoteVerify ? await resolveGroundingDecide(engine) : undefined,
    meetingTranscriptsDir: config.meetingTranscriptsDir });
  const written = processed.writtenRefs.map(r => r.slug);
  const resumed = written.length ? { ...result, summary: `${result.summary}; ${written.length} deferred output page(s) postprocessed`,
    details: { ...result.details, pages_written: Number(result.details?.pages_written ?? 0) + written.length,
      written_slugs: [...(Array.isArray(result.details?.written_slugs) ? result.details.written_slugs as string[] : []), ...written], postprocess_resumed: written } } : result;
  return withPostprocessConflicts(processed.conflicts, withPublishPending(processed.pending, resumed, processed.deferral));
}
