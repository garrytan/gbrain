/**
 * Engine-neutral RevisionReceipt SQL adapter (v1.3).
 *
 * Computes server-side brain_id, source_incarnation, generation_seq, per-path
 * applied_evidence (index + embed hash & version proof), 6-view deletion_proof
 * (incl. raw_data), and enforces strict unauthorized zero-oracle fail-closed rules.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { splitEmbeddingSignature } from '../embedding-invalidation.ts';
import { resolveSlugForPath } from '../sync.ts';
import { normalizeSlug } from '../utils.ts';
import {
  canonicalPageId,
  DROPPED_COLUMN,
  hasSourceOpenLoopsSql,
  probeDeletedDerivedViewsSql,
  readChunkEvidenceByPageIdsSql,
  readCustomEmbeddingColumnsSql,
  readGenerationClockSql,
  readGonePagesSql,
  readPagesAwaitingRebuildSql,
  readPageClockSql,
  readRemovalsRecordedSql,
  readSkippedGitCommitsSql,
  readSourceContentVersionSql,
  readSourceHoldsSql,
  readSourcePagesForReceiptSql,
  readSourcePendingOrFailedEffectsSql,
  readSourceReceiptMetaSql,
  readWriteRequestAndEffectsSql,
  type ChunkEvidenceRow,
  type GonePage,
  type PageClock,
  type PageReceiptRow,
  type PersistenceEffectRow,
  type SourceReceiptRow,
  type SyncHoldRecordRow,
  type WriteRequestReceiptRow,
} from '../engine-sql/revision-receipt.ts';
import {
  REVISION_RECEIPT_CONTRACT_REVISION,
  REVISION_RECEIPT_SCHEMA_VERSION,
  type DeletionProof,
  type EffectState,
  type HoldOrSkipSummaryEntry,
  type PathAppliedEvidence,
  type RevisionReceipt,
  type RevisionReceiptEffects,
  type RevisionReceiptPathEntry,
  type RevisionReceiptRequest,
} from './types.ts';
import { readConnectorHolds } from './connector-holds.ts';
import { isConnectorSourceKind } from '../persistence/connector-kinds.ts';
import { PlainFolder, RevisionFiles, type FileMismatch } from './revision-files.ts';
import { checkStoredChunks, type StoredChunksCheck } from './stored-chunks.ts';
import { judgeEvidence } from './verdict.ts';

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

function pathToSlug(p: string): string {
  return normalizeSlug(normalizePath(p).replace(/\.md$/i, ''));
}

function readContentSha256(page: PageReceiptRow): string | null {
  return typeof page.content_hash === 'string' && page.content_hash.trim().length > 0
    ? page.content_hash.trim()
    : null;
}

function makeAbsentEntry(path: string): RevisionReceiptPathEntry {
  return {
    path,
    page_id: null,
    bound_revision: null,
    revision_matched: false,
    status: 'absent',
    content_sha256: null,
    replay_eligible: false,
    reason_code: null,
    hold_or_skip: null,
    applied_evidence: null,
    deletion_proof: null,
  };
}

function firstUnclearedViewReason(cleared: DeletionProof['derived_views_cleared']): string | null {
  if (!cleared.raw_data) return 'raw_data_not_cleared';
  if (!cleared.chunks) return 'chunks_not_cleared';
  if (!cleared.vectors) return 'vectors_not_cleared';
  if (!cleared.timeline_entries) return 'timeline_entries_not_cleared';
  if (!cleared.links_csr) return 'links_csr_not_cleared';
  if (!cleared.takes_and_facts) return 'takes_and_facts_not_cleared';
  return null;
}

function defaultEffect(
  state: EffectState['state'],
  rev: string | null,
  ver: string | null,
  nowIso: string,
): EffectState {
  return { state, applied_version: ver, covered_revision: rev, updated_at: nowIso, error_code: null };
}

/**
 * Page names, ids and hashes go only to the trusted local command. A remote caller is refused whatever its role, the
 * brain owner and local MCP over stdio included, because per-page read rules are not applied here.
 */
function isCallerPrivilegedOperator({ caller, source_id }: RevisionReceiptRequest): boolean {
  if (caller.remote !== false) return false;
  return caller.role === 'owner' || (caller.role === 'service' && (caller.authorizedSourceIds?.includes(source_id) ?? true));
}

function parseCursorOffset(cursor: string | null | undefined): { offset: number; invalid: boolean } {
  if (!cursor || cursor.trim().length === 0) return { offset: 0, invalid: false };
  const m = /^(?:offset:)?(\d+)$/.exec(cursor.trim());
  const offset = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(offset) ? { offset, invalid: false } : { offset: 0, invalid: true };
}

function finalizeReceipt(base: Omit<RevisionReceipt, 'verdict' | 'verified_complete'>): RevisionReceipt {
  const ev = judgeEvidence(base);
  return { ...base, verified_complete: ev.verified_complete, verdict: ev.verdict };
}

function buildFailClosedRedactedReceipt(args: {
  req: RevisionReceiptRequest;
  brainId: string;
  brainMissing: boolean;
  requestedPaths: string[];
  requestedRevision: string;
  callerPrincipals: string[];
  nowIso: string;
  sourceIncarnation: string;
  generationId: string;
  scopeFiltered: boolean;
  pathCompleteness: 'exhaustive' | 'unknown';
  degraded: boolean;
}): RevisionReceipt {
  const absentPaths = args.requestedPaths.map(makeAbsentEntry);
  return finalizeReceipt({
    schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
    contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
    brain_id: args.brainId,
    expected_brain_id: args.req.expected_brain_id ?? null,
    write_request_id: null,
    expected_write_request_id: args.req.expected_write_request_id ?? null,
    source_id: args.req.source_id,
    source_incarnation: args.sourceIncarnation,
    expected_source_incarnation: args.req.expected_source_incarnation ?? null,
    requested_revision: args.requestedRevision,
    resolved_revision: null,
    observed_at_utc: args.nowIso,
    scope: {
      caller_principals: args.callerPrincipals,
      caller_role: args.req.caller.role,
      grant_epoch: args.req.caller.grant_epoch ?? 0,
      confidential_opt_in: args.req.caller.confidential_opt_in ?? false,
      authority_mode: args.req.caller.authority_mode ?? 'read_only',
      scope_filtered: args.scopeFiltered,
    },
    generation: {
      generation_id: args.generationId,
      generation_seq: 0,
      expected_min_generation_seq: args.req.expected_min_generation_seq ?? null,
      activated_at_utc: args.nowIso,
    },
    checkpoint_coverage: {
      head_revision: null,
      covered_through_revision: null,
      git_published_rev: null,
      complete: false,
      as_of_utc: args.nowIso,
    },
    path_set: {
      covers: args.requestedPaths.length > 0 ? 'named_paths' : 'whole_source',
      completeness: args.pathCompleteness,
      exhaustive: args.pathCompleteness === 'exhaustive',
      requested_count: absentPaths.length,
      returned_count: absentPaths.length,
      omitted_count: 0,
      truncated: false,
      cursor: null,
    },
    effects: {
      git: defaultEffect('unknown', null, null, args.nowIso),
      worktree: defaultEffect('unknown', null, null, args.nowIso),
      index: defaultEffect('unknown', null, null, args.nowIso),
      embed: defaultEffect('unknown', null, null, args.nowIso),
      facts_backstop: defaultEffect('unknown', null, null, args.nowIso),
      loops: defaultEffect('unknown', null, null, args.nowIso),
    },
    holds_and_skips: [],
    degraded: args.brainMissing || args.degraded,
    paths: absentPaths,
  });
}

/** Why an entry's evidence does not belong to the revision asked for: the revision is not the source's head, or its files disagree. */
type RevisionMismatch = 'revision_not_head' | FileMismatch;

/** Why a receipt for a whole source cannot be complete although every page it lists may be. */
export type CoverageGap =
  /** There is no page to check. */
  | 'no_pages_to_check'
  /** The source has no Git, so no revision says which files it should have. */
  | 'source_not_versioned'
  /** Pages may have been removed from the source without a record. */
  | 'removals_not_recorded';

interface LiveEvalCounters {
  anyIndexPending: boolean;
  anyEmbedPending: boolean;
  anyCustomEmbedding: boolean;
  anyVectorUnproven: boolean;
  anyEmbedComplete: boolean;
  anyEmbedApplicable: boolean;
}

function evaluateLivePathEntry(args: {
  path: string;
  live: PageReceiptRow;
  chunks: ChunkEvidenceRow | undefined;
  awaitingRebuild: boolean;
  embedEnabled: boolean;
  customEmbedding: boolean;
  stored: StoredChunksCheck | undefined;
  headRevision: string;
  mismatch: RevisionMismatch | null;
  diskMismatch: RevisionMismatch | null;
  counters: LiveEvalCounters;
}): RevisionReceiptPathEntry {
  const { live, chunks, stored, embedEnabled, counters } = args;
  const customEmbedding = args.customEmbedding || (chunks?.other_column_chunks ?? 0) > 0;
  const expectedSha = readContentSha256(live);
  const revSuffix = live.knowledge_revision.slice(0, 12);
  const projMatches =
    live.text_projection_revision !== null && live.text_projection_revision === live.knowledge_revision;

  let indexState: PathAppliedEvidence['index'];
  const rebuildDue = args.awaitingRebuild || !projMatches || (chunks !== undefined && chunks.indexed_chunks < chunks.total_chunks);
  const textUnchecked = !rebuildDue && stored?.text === 'unchecked';
  if (!chunks || chunks.total_chunks === 0 || textUnchecked) {
    counters.anyIndexPending = true;
    indexState = { state: 'pending', applied_version: null, applied_content_sha256: null, matched: false };
  } else if (rebuildDue || stored?.text !== 'current') {
    counters.anyIndexPending = true;
    indexState = {
      state: 'stale',
      applied_version: `idx-gen-${live.generation}-${revSuffix}`,
      applied_content_sha256: null,
      matched: false,
    };
  } else {
    const appliedVersion = `idx-gen-${live.generation}-${revSuffix}`;
    indexState = {
      state: 'applied',
      applied_version: appliedVersion,
      applied_content_sha256: expectedSha,
      matched: expectedSha !== null && appliedVersion.length > 0,
    };
  }

  let embedState: PathAppliedEvidence['embed'];
  if (!embedEnabled) {
    embedState = {
      state: 'not_applicable',
      applied_version: null,
      applied_content_sha256: null,
      model_id: null,
      matched: false,
    };
  } else {
    counters.anyEmbedApplicable = true;
    if (customEmbedding) {
      counters.anyEmbedPending = true;
      counters.anyCustomEmbedding = true;
      embedState = { state: 'pending', applied_version: null, applied_content_sha256: null, model_id: null, matched: false };
    } else if (!chunks || chunks.total_chunks === 0 || chunks.embedded_chunks < chunks.total_chunks) {
      counters.anyEmbedPending = true;
      embedState = {
        state: 'pending',
        applied_version: null,
        applied_content_sha256: null,
        model_id: chunks?.latest_model ?? null,
        matched: false,
      };
    } else if (chunks.stale_embedded_chunks > 0) {
      counters.anyEmbedPending = true;
      embedState = {
        state: 'stale',
        applied_version: `emb-stale-gen-${live.generation}-${revSuffix}`,
        applied_content_sha256: chunks.stale_embed_hash,
        model_id: chunks.latest_model ?? null,
        matched: false,
      };
    } else if (chunks.other_model_chunks > 0) {
      counters.anyEmbedPending = true;
      embedState = { state: 'pending', applied_version: null, applied_content_sha256: null, model_id: chunks.latest_model, matched: false };
    } else if (indexState.state !== 'applied' || !stored?.vectorsProven) {
      counters.anyEmbedPending = true;
      counters.anyVectorUnproven ||= indexState.state === 'applied';
      embedState = { state: 'pending', applied_version: null, applied_content_sha256: null, model_id: null, matched: false };
    } else {
      const modelId = chunks.latest_model ?? 'default-embedding';
      const appliedVersion = `emb-gen-${live.generation}-${modelId}`;
      const matched = expectedSha !== null && appliedVersion.length > 0;
      if (matched) counters.anyEmbedComplete = true;
      embedState = {
        state: 'applied',
        applied_version: appliedVersion,
        applied_content_sha256: expectedSha,
        model_id: modelId,
        matched,
      };
    }
  }

  let status: RevisionReceiptPathEntry['status'];
  let reasonCode: string | null = null;
  let replayEligible = false;

  if (indexState.matched && embedState.matched) {
    status = 'embedding_complete';
  } else if (indexState.matched && embedState.state === 'not_applicable') {
    status = 'indexed';
  } else if (indexState.matched && embedState.state === 'stale') {
    status = 'embedding_complete';
    reasonCode = 'embed_content_sha256_stale';
    replayEligible = true;
  } else if (indexState.matched && (embedState.state === 'pending' || embedState.state === 'failed')) {
    status = 'embedding_pending';
    const everyChunkHasVector = chunks !== undefined && chunks.embedded_chunks === chunks.total_chunks;
    const unproven = !customEmbedding && everyChunkHasVector && chunks.other_model_chunks === 0;
    reasonCode = customEmbedding ? 'custom_embedding_column' : unproven ? 'embed_input_not_proven' : everyChunkHasVector ? 'embed_model_not_current' : 'embed_pending';
    replayEligible = !customEmbedding && !unproven;
  } else {
    status = 'embedding_pending';
    const noChunks = !chunks || chunks.total_chunks === 0;
    reasonCode = indexState.state === 'stale' ? 'index_stale' : noChunks ? 'index_pending' : 'index_text_not_checked';
    replayEligible = indexState.state === 'stale' || noChunks;
  }

  return {
    path: args.path,
    page_id: `pg-${live.id}`,
    bound_revision: args.headRevision,
    revision_matched: args.mismatch === null,
    status,
    content_sha256: expectedSha,
    replay_eligible: replayEligible,
    reason_code: reasonCode ?? args.mismatch ?? args.diskMismatch,
    hold_or_skip: null,
    applied_evidence: { expected_content_sha256: expectedSha, index: indexState, embed: embedState },
    deletion_proof: null,
  };
}

/** An index or embedding effect reads complete for a revision only when it holds for everything asked for, as that revision has it. */
function countUnprovenEntries(counters: LiveEvalCounters, entries: RevisionReceiptPathEntry[], notAllListed: boolean, embedEnabled: boolean): void {
  const unproven = notAllListed || entries.some((entry) => !entry.revision_matched);
  const left = entries.flatMap(({ deletion_proof }) => (deletion_proof ? [deletion_proof.derived_views_cleared] : []));
  counters.anyIndexPending ||= unproven || left.some((views) => !views.chunks);
  if (embedEnabled && (unproven || left.some((views) => !views.vectors))) {
    counters.anyEmbedApplicable = true;
    counters.anyEmbedPending = true;
  }
}

/**
 * A deleted page's entry. It never proves the deletion: nothing here shows that every copy of a page is gone, so
 * `verified_absent` stays false and the entry is incomplete. `kind` and `reason_code` say how the page went and what is left.
 */
function buildDeletedPathEntry(args: {
  path: string;
  sourceId: string;
  sourceIncarnation: string;
  resolvedRevision: string;
  headRevision: string;
  mismatch: RevisionMismatch | null;
  page: { row: PageReceiptRow; cleared: DeletionProof['derived_views_cleared'] } | GonePage;
}): RevisionReceiptPathEntry {
  const { page, mismatch } = args;
  const row = 'row' in page ? page.row : null;
  const gone = 'row' in page ? null : page;
  // No row can point at a page id that is gone, except a link, which keeps its text and drops the id of the page it came from.
  const cleared: DeletionProof['derived_views_cleared'] =
    'row' in page ? page.cleared : { chunks: true, timeline_entries: true, links_csr: false, vectors: true, takes_and_facts: !page.facts_left, raw_data: true };
  const left = gone ? (gone.facts_left ? 'takes_and_facts_not_cleared' : null) : firstUnclearedViewReason(cleared);
  const removedAt = row ? row.deleted_at : gone!.removed_at;
  const proof: Omit<DeletionProof, 'proof_sha256'> = {
    kind: gone?.kind === 'purged' ? 'physical_purge' : 'tombstone',
    deleted_at_revision: args.resolvedRevision,
    deleted_at_utc: removedAt ? new Date(removedAt).toISOString() : null,
    tombstone_id: row ? `tomb-${row.id}-${args.resolvedRevision}` : `${gone!.kind === 'purged' ? 'purge' : 'removed'}-${gone!.slug}-${args.resolvedRevision}`,
    purge_receipt_id: gone?.kind === 'purged' ? gone.request_id : null,
    prior_page_id: row ? `pg-${row.id}` : null,
    prior_content_sha256: row ? row.content_hash : gone!.content_hash,
    derived_views_cleared: cleared,
    verified_absent: false,
  };
  return {
    path: args.path,
    page_id: proof.prior_page_id,
    bound_revision: args.headRevision,
    // Only a row says which path the page had, so only then can the revision be said not to hold its file.
    revision_matched: row !== null && mismatch === null,
    status: 'deleted',
    content_sha256: null,
    replay_eligible: left !== null,
    reason_code: left ?? mismatch ?? (row ? 'deleted_not_verified' : gone!.kind === 'purged' ? 'purged_not_verified' : 'removed_not_verified'),
    hold_or_skip: null,
    applied_evidence: null,
    deletion_proof: {
      ...proof,
      proof_sha256: createHash('sha256').update(JSON.stringify({ ...proof, source_id: args.sourceId, source_incarnation: args.sourceIncarnation, path: args.path })).digest('hex'),
    },
  };
}

function mapPersistenceEffectState(raw: string): EffectState['state'] {
  if (raw === 'committed' || raw === 'settled' || raw === 'retired') return 'complete';
  if (raw === 'failed' || raw === 'parked') return 'failed';
  if (raw === 'queued' || raw === 'deferred' || raw === 'pending' || raw === 'running') return 'pending';
  return 'unknown';
}

function mapWriteRequestStateToEffect(raw: string): EffectState['state'] {
  if (raw === 'committed') return 'complete';
  if (raw === 'failed' || raw === 'conflict' || raw === 'cancelled') return 'failed';
  if (raw === 'queued' || raw === 'deferred' || raw === 'running' || raw === 'recovering') return 'pending';
  return 'unknown';
}

function pickWorstEffectRow(
  rows: PersistenceEffectRow[],
  kinds: readonly string[],
): PersistenceEffectRow | undefined {
  const matching = rows.filter((r) => kinds.includes(r.kind));
  if (matching.length === 0) return undefined;
  const rank = (s: EffectState['state']): number =>
    s === 'failed' ? 3 : s === 'unknown' ? 2 : s === 'pending' ? 1 : 0;
  let best = matching[0]!;
  for (let i = 1; i < matching.length; i++) {
    const candidate = matching[i]!;
    if (rank(mapPersistenceEffectState(candidate.state)) > rank(mapPersistenceEffectState(best.state))) {
      best = candidate;
    }
  }
  return best;
}

function buildReceiptEffects(args: {
  sourceMeta: SourceReceiptRow;
  resolvedRevision: string;
  nowIso: string;
  embedEnabled: boolean;
  hasLoops: boolean;
  counters: LiveEvalCounters;
  wreqRequest: WriteRequestReceiptRow | null;
  wreqEffects: PersistenceEffectRow[];
  sourcePendingEffects: PersistenceEffectRow[];
  /** Why the files at the revision do not carry what was asked for, or null when they do. */
  mismatch: string | null;
  /** The same for the files on disk; null when nothing asked for has a file that could differ. */
  disk: { mismatch: string | null } | null;
  coverageGap: CoverageGap | null;
  skippedCommit: { reason: string | null; updated_at: string } | undefined;
}): RevisionReceiptEffects {
  const { sourceMeta, resolvedRevision, nowIso, counters, wreqRequest } = args;
  const allEffects = [...args.wreqEffects, ...args.sourcePendingEffects];
  const gitCommit = sourceMeta.last_commit ?? null;
  const uncommittedReq = wreqRequest !== null && wreqRequest.state !== 'committed';

  const gitRow = pickWorstEffectRow(allEffects, ['git']);
  const gitRowState = gitRow ? mapPersistenceEffectState(gitRow.state) : 'complete';
  const git: EffectState =
    gitRow && gitRowState !== 'complete'
      ? {
          state: gitRowState,
          applied_version: null,
          covered_revision: resolvedRevision,
          updated_at: new Date(gitRow.updated_at).toISOString(),
          error_code: gitRow.error_code ?? null,
        }
      : uncommittedReq
        ? {
            state: mapWriteRequestStateToEffect(wreqRequest.state),
            applied_version: null,
            covered_revision: resolvedRevision,
            updated_at: new Date(wreqRequest.updated_at).toISOString(),
            error_code: wreqRequest.error_code ?? `write_request_${wreqRequest.state}`,
          }
        : args.mismatch || (gitCommit === null && args.skippedCommit)
          ? {
              state: args.mismatch === null ? 'not_applicable' : args.skippedCommit ? 'failed' : 'pending',
              applied_version: null,
              covered_revision: resolvedRevision,
              updated_at: args.skippedCommit ? new Date(args.skippedCommit.updated_at).toISOString() : nowIso,
              error_code: (args.mismatch === null ? args.coverageGap : null) ?? args.skippedCommit?.reason ?? args.mismatch,
            }
          : {
              state: gitCommit === null ? 'not_applicable' : 'complete',
              applied_version: gitCommit,
              covered_revision: resolvedRevision,
              updated_at: gitRow || sourceMeta.last_sync_at ? new Date((gitRow?.updated_at ?? sourceMeta.last_sync_at)!).toISOString() : nowIso,
              error_code: args.coverageGap,
            };

  const worktree: EffectState = uncommittedReq
    ? {
        state: mapWriteRequestStateToEffect(wreqRequest.state),
        applied_version: null,
        covered_revision: resolvedRevision,
        updated_at: new Date(wreqRequest.updated_at).toISOString(),
        error_code: wreqRequest.error_code ?? `write_request_${wreqRequest.state}`,
      }
    : args.disk === null
      ? defaultEffect('not_applicable', resolvedRevision, null, nowIso)
      : args.disk.mismatch
        ? { ...defaultEffect('pending', resolvedRevision, null, nowIso), error_code: args.disk.mismatch }
        : defaultEffect('complete', resolvedRevision, `wt-${resolvedRevision}`, nowIso);

  const auxRow = pickWorstEffectRow(allEffects, ['withdrawal-mirror', 'links']);
  const auxState = auxRow ? mapPersistenceEffectState(auxRow.state) : 'complete';
  const index: EffectState =
    auxRow && auxState !== 'complete'
      ? {
          state: auxState,
          applied_version: null,
          covered_revision: resolvedRevision,
          updated_at: new Date(auxRow.updated_at).toISOString(),
          error_code: auxRow.error_code ?? `effect_${auxRow.kind}_${auxState}`,
        }
      : defaultEffect(
          counters.anyIndexPending ? 'pending' : 'complete',
          resolvedRevision,
          counters.anyIndexPending ? null : `idx-${resolvedRevision}`,
          nowIso,
        );

  const embedRow = pickWorstEffectRow(allEffects, ['embedding', 'embed']);
  const embed: EffectState =
    embedRow && mapPersistenceEffectState(embedRow.state) !== 'complete'
      ? {
          state: mapPersistenceEffectState(embedRow.state),
          applied_version: null,
          covered_revision: resolvedRevision,
          updated_at: new Date(embedRow.updated_at).toISOString(),
          error_code: embedRow.error_code ?? null,
        }
      : !args.embedEnabled || !counters.anyEmbedApplicable
        ? defaultEffect('not_applicable', resolvedRevision, null, nowIso)
        : counters.anyEmbedPending
          ? { ...defaultEffect('pending', resolvedRevision, null, nowIso), error_code: counters.anyCustomEmbedding ? 'custom_embedding_column' : counters.anyVectorUnproven ? 'embed_input_not_proven' : null }
          : defaultEffect(
              counters.anyEmbedComplete ? 'complete' : 'not_applicable',
              resolvedRevision,
              counters.anyEmbedComplete ? `emb-${resolvedRevision}` : null,
              nowIso,
            );

  const factsRow = pickWorstEffectRow(allEffects, ['facts-backstop', 'facts_backstop']);
  const factsBackstop: EffectState = factsRow
    ? (() => {
        const mapped = mapPersistenceEffectState(factsRow.state);
        return {
          state: mapped,
          applied_version: mapped === 'complete' ? (factsRow.revision ?? `facts-${resolvedRevision}`) : null,
          covered_revision: resolvedRevision,
          updated_at: new Date(factsRow.updated_at).toISOString(),
          error_code: factsRow.error_code ?? null,
        };
      })()
    : uncommittedReq
      ? {
          state: mapWriteRequestStateToEffect(wreqRequest.state),
          applied_version: null,
          covered_revision: resolvedRevision,
          updated_at: new Date(wreqRequest.updated_at).toISOString(),
          error_code: wreqRequest.error_code ?? `write_request_${wreqRequest.state}`,
        }
      : defaultEffect('complete', resolvedRevision, `facts-${resolvedRevision}`, nowIso);

  return {
    git,
    worktree,
    index,
    embed,
    facts_backstop: factsBackstop,
    loops: defaultEffect(
      args.hasLoops ? 'complete' : 'not_applicable',
      resolvedRevision,
      args.hasLoops ? `loops-${resolvedRevision}` : null,
      nowIso,
    ),
  };
}

function computeMaxIso(timestamps: Array<string | null | undefined>, fallbackIso: string): string {
  let maxMs = Date.parse(fallbackIso);
  for (const ts of timestamps) {
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
  }
  return new Date(maxMs).toISOString();
}

function computeObservedIso(
  coverageAsOfIso: string,
  activatedAtUtc: string,
  effects: RevisionReceiptEffects,
  pathEntries: RevisionReceiptPathEntry[],
): string {
  return computeMaxIso(
    [
      new Date().toISOString(),
      coverageAsOfIso,
      activatedAtUtc,
      effects.git.updated_at,
      effects.worktree.updated_at,
      effects.index.updated_at,
      effects.embed.updated_at,
      effects.facts_backstop.updated_at,
      effects.loops.updated_at,
      ...pathEntries.map((p) => p.deletion_proof?.deleted_at_utc),
    ],
    coverageAsOfIso,
  );
}

type HoldNames = Map<string, HoldOrSkipSummaryEntry>;

interface HoldIndex {
  entries: Array<{ hold: SyncHoldRecordRow; entry: HoldOrSkipSummaryEntry }>;
  byPageId: Map<string, HoldOrSkipSummaryEntry>;
  /** Holds on a file, which apply to whatever page is there. */
  byName: HoldNames;
  /** Every hold that may match by name where no page row exists. */
  byNameWithoutPage: HoldNames;
}

function buildHoldIndex(holdsRaw: SyncHoldRecordRow[], boundRevision: string): HoldIndex {
  const idx: HoldIndex = { entries: [], byPageId: new Map(), byName: new Map(), byNameWithoutPage: new Map() };
  for (const hold of holdsRaw) {
    const path = normalizePath(hold.path);
    const entry: HoldOrSkipSummaryEntry = { path, bound_revision: boundRevision, kind: hold.kind, reason_code: hold.reason_code, recoverable: hold.recoverable };
    idx.entries.push({ hold, entry });
    for (const pid of hold.page_ids) if (!idx.byPageId.has(pid)) idx.byPageId.set(pid, entry);
    if (hold.match_name === 'never') continue;
    const slug = hold.slug ? normalizeSlug(hold.slug) : pathToSlug(path);
    for (const key of [path, ...hold.other_paths.map(normalizePath), ...[slug, ...hold.reached_slugs].flatMap((name) => [name, `${name}.md`])]) {
      if (!idx.byNameWithoutPage.has(key)) idx.byNameWithoutPage.set(key, entry);
      if (hold.match_name === 'always' && !idx.byName.has(key)) idx.byName.set(key, entry);
    }
  }
  return idx;
}

function findMatchingHold(idx: HoldIndex, target: ReceiptTarget): HoldOrSkipSummaryEntry | undefined {
  const rows = target.live ? [target.live] : target.deleted;
  for (const row of rows) {
    const held =
      idx.byPageId.get(canonicalPageId(row.id) ?? '') ??
      (row.source_path ? idx.byName.get(normalizePath(row.source_path)) : undefined) ??
      idx.byName.get(normalizeSlug(row.slug));
    if (held) return held;
  }
  const names = rows.length > 0 ? idx.byName : idx.byNameWithoutPage;
  return names.get(target.path) ?? names.get(`${target.slug}.md`) ?? names.get(target.slug);
}

function buildHeldPathEntry(args: {
  path: string;
  hold: HoldOrSkipSummaryEntry;
  live: PageReceiptRow | undefined;
  headRevision: string;
  embedEnabled: boolean;
}): RevisionReceiptPathEntry {
  const expectedSha = args.live ? readContentSha256(args.live) : null;
  return {
    path: args.path,
    page_id: args.live ? `pg-${args.live.id}` : null,
    bound_revision: args.headRevision,
    revision_matched: false,
    status: args.hold.kind,
    content_sha256: expectedSha,
    replay_eligible: args.hold.recoverable,
    reason_code: args.hold.reason_code,
    hold_or_skip: { kind: args.hold.kind, reason_code: args.hold.reason_code, recoverable: args.hold.recoverable },
    applied_evidence:
      args.hold.kind === 'held'
        ? {
            expected_content_sha256: expectedSha,
            index: { state: 'pending', applied_version: null, applied_content_sha256: null, matched: false },
            embed: {
              state: args.embedEnabled ? 'pending' : 'not_applicable',
              applied_version: null,
              applied_content_sha256: null,
              model_id: null,
              matched: false,
            },
          }
        : null,
    deletion_proof: null,
  };
}

/** What a path entry's evidence came from: a page row, or the record of a page that is gone. */
interface DescribedPage {
  row?: PageReceiptRow;
  gone?: GonePage;
}

/**
 * The write request is reported only when it produced a page or removal that one of the returned entries describes. Rows
 * record the request's internal id; the caller-chosen request_id is unique per principal only and never proves authorship.
 */
function resolveBoundWriteRequestId(args: {
  req: RevisionReceiptRequest;
  reqRow: WriteRequestReceiptRow | null;
  ambiguous: boolean;
  sourceIncarnation: string;
  described: DescribedPage[];
}): string | null {
  const { req, reqRow } = args;
  if (args.ambiguous) return null;
  if (reqRow) {
    if (reqRow.state !== 'committed' || reqRow.source_incarnation !== args.sourceIncarnation) return null;
    const bound = args.described.some(({ row, gone }) => {
      const writer = row ? row.revision_write_request_id : gone?.request_id;
      return (row ?? gone)?.slug === reqRow.slug && writer === reqRow.id;
    });
    if (!bound) return null;
    return (req.write_request_id ?? req.expected_write_request_id) === reqRow.id ? reqRow.id : reqRow.request_id;
  }
  const requested = req.write_request_id;
  return requested && args.described.some(({ row }) => row?.revision_write_request_id === requested) ? requested : null;
}

interface ReceiptTarget {
  path: string;
  slug: string;
  live: PageReceiptRow | undefined;
  /** Tombstones at the path when no live page is there, newest first. */
  deleted: PageReceiptRow[];
  /** The slug whose removal answers for the target when it has no page row; null when no removal can be tied to it. */
  goneSlug: string | null;
}

/** A last segment ending in an extension with a letter in it, so `v1.2` is still a slug. */
export const FILE_NAME = /\.(?=[a-z0-9]*[a-z])[a-z0-9]+$/i;

/**
 * One target per requested path. The pages whose stored source_path is exactly that path answer for it, live before
 * tombstones. When no page is or was at the path, a request that is not a file name names a slug in any case, and a file
 * name spelled exactly as a slug (less `.md`) names a page with no stored path, so a page elsewhere never stands in for
 * the file that was asked about. The record of a page that is gone names only a slug, so it answers under the same spelling
 * rule, and never while a page row holds the slug.
 */
function resolveRequestedTargets(requestedPaths: string[], pageRows: PageReceiptRow[]): ReceiptTarget[] {
  const byPath = new Map<string, PageReceiptRow[]>();
  const bySlug = new Map(pageRows.map((row) => [row.slug, row]));
  for (const row of pageRows) {
    if (!row.source_path) continue;
    byPath.set(row.source_path, [...(byPath.get(row.source_path) ?? []), row]);
  }
  return requestedPaths.map((path) => {
    const slug = pathToSlug(path);
    const isFile = FILE_NAME.test(path);
    const stem = path.replace(/\.md$/, '');
    const name = normalizeSlug(stem);
    const namesSlug = !isFile || stem === name;
    const holder = bySlug.get(name);
    const named = !namesSlug || (isFile && holder?.source_path) ? undefined : holder;
    const rows = byPath.get(path) ?? (named ? [named] : []);
    const goneSlug = holder || !namesSlug ? null : name;
    const live = rows.find((r) => !r.deleted_at);
    return { path, slug, live, deleted: live ? [] : rows, goneSlug };
  });
}

/** The slugs whose writes, effects and removals bear on a target: its own pages', or its path's when it has none. */
function targetSlugs(target: ReceiptTarget): string[] {
  const rows = target.live ? [target.live] : target.deleted;
  return rows.length > 0 ? rows.map((r) => r.slug) : [target.slug, ...(target.goneSlug === null ? [] : [target.goneSlug])];
}

/**
 * One target per page row, then one per page that is gone and one per file no page records. A tombstone or a gone page
 * whose path was reused is listed under a name of its own, so it is never hidden behind the page that replaced it.
 */
function listSourceTargets(pageRows: PageReceiptRow[], withoutPage: Array<{ slug: string; path?: string; kind?: GonePage['kind'] }>): ReceiptTarget[] {
  const taken = new Set<string>();
  const claim = (candidates: string[], fallback: string): string => {
    let label = candidates.find((l) => !taken.has(l)) ?? fallback;
    for (let n = 2; taken.has(label); n += 1) label = `${fallback}-${n}`;
    taken.add(label);
    return label;
  };
  const labels = new Map<PageReceiptRow, string>();
  for (const row of [...pageRows.filter((r) => !r.deleted_at), ...pageRows.filter((r) => r.deleted_at)]) {
    labels.set(row, claim([...(row.source_path ? [row.source_path] : []), `${row.slug}.md`], `pg-${row.id}`));
  }
  return [
    ...pageRows.map((row) => ({
      path: labels.get(row)!,
      slug: row.slug,
      live: row.deleted_at ? undefined : row,
      deleted: row.deleted_at ? [row] : [],
      goneSlug: null,
    })),
    ...withoutPage.map(({ slug, path, kind }) => ({ path: claim([path ?? `${slug}.md`], path ?? `${kind}-${slug}`), slug, live: undefined, deleted: [], goneSlug: slug })),
  ];
}

interface ResolvedTargets {
  targets: ReceiptTarget[];
  totalTargets: number;
  gonePages: Map<string, GonePage>;
  /** Requested paths that two live pages record, or that name one file from the repository's root and another from the source's folder. */
  ambiguous: Set<string>;
  /** The slugs of the live pages that record a requested path, when there is more than one. */
  twins: Map<string, string[]>;
  /** For each requested file path, the other path it could mean. */
  otherReadings: Map<string, string>;
}

async function resolveTargets(
  engine: BrainEngine,
  args: { req: RevisionReceiptRequest; sourceIncarnation: string; readable: RevisionFiles | null; holdIndex: HoldIndex; pageRows: PageReceiptRow[]; totalPages: number; offset: number },
): Promise<ResolvedTargets> {
  const { req, readable, pageRows, offset } = args;
  if (req.paths?.length) {
    const targets = resolveRequestedTargets(req.paths, pageRows);
    const otherReadings = new Map(
      req.paths.flatMap((path) => {
        const other = FILE_NAME.test(path) ? (readable?.otherReading(path) ?? null) : null;
        return other === null ? [] : [[path, other] as const];
      }),
    );
    const goneSlugs = [...targets.flatMap(({ goneSlug }) => goneSlug ?? []), ...[...otherReadings.values()].map((path) => resolveSlugForPath(path))];
    const gonePages = await readGonePagesSql(engine, req.source_id, args.sourceIncarnation, [...new Set(goneSlugs)]);
    // A brain upgraded from before one page per file was enforced may still hold two.
    const twins = new Map(
      req.paths.flatMap((path) => {
        const slugs = pageRows.filter((row) => row.source_path === path && !row.deleted_at).map((row) => row.slug);
        return slugs.length > 1 ? [[path, slugs.sort()] as const] : [];
      }),
    );
    const ambiguous = new Set(twins.keys());
    for (const { path, live, deleted } of targets) {
      const other = otherReadings.get(path);
      if (other === undefined || !(live || deleted.length > 0 || (await readable!.knows(engine, path)))) continue;
      if ((await readable!.knows(engine, other)) || gonePages.has(resolveSlugForPath(other))) ambiguous.add(path);
    }
    return { targets, totalTargets: targets.length, gonePages, ambiguous, twins, otherReadings };
  }
  const gonePages = await readGonePagesSql(engine, req.source_id, args.sourceIncarnation, null);
  const files = ((await readable?.withoutPage(engine)) ?? [])
    .map((path) => ({ path, slug: resolveSlugForPath(path) }))
    .filter(({ path, slug }) => !findMatchingHold(args.holdIndex, { path, slug, live: undefined, deleted: [], goneSlug: null }));
  const listedByFile = new Set(files.map(({ slug }) => slug));
  const withoutPage = [...[...gonePages.values()].filter(({ slug }) => !listedByFile.has(slug)).map(({ slug, kind }) => ({ slug, kind })), ...files];
  const start = Math.max(0, offset - args.totalPages);
  const slice = withoutPage.slice(start, typeof req.limit === 'number' ? start + req.limit - pageRows.length : undefined);
  return { targets: listSourceTargets(pageRows, slice), totalTargets: args.totalPages + withoutPage.length, gonePages, ambiguous: new Set(), twins: new Map(), otherReadings: new Map() };
}

/** The entry for a target no live page answers for: a tombstone with something left before one with nothing, else a page that is gone. */
async function evaluateDeletedTarget(
  engine: BrainEngine,
  args: Omit<Parameters<typeof buildDeletedPathEntry>[0], 'path' | 'mismatch' | 'page'> & {
    target: ReceiptTarget;
    gone: GonePage | undefined;
    unreadable: RevisionMismatch | null;
    readable: RevisionFiles | null;
    uncommitted: Map<string, RevisionMismatch>;
  },
): Promise<{ entry: RevisionReceiptPathEntry; page: DescribedPage } | undefined> {
  const { target, gone } = args;
  const entries: Array<{ entry: RevisionReceiptPathEntry; page: DescribedPage }> = [];
  const add = async (dropped: { slug: string; source_path: string | null }, page: Parameters<typeof buildDeletedPathEntry>[0]['page'], described: DescribedPage) => {
    const kept = args.unreadable ?? ((await args.readable?.stillHolds(engine, dropped)) ? 'file_still_in_revision' : null);
    if (kept) args.uncommitted.set(dropped.slug, kept);
    entries.push({ entry: buildDeletedPathEntry({ ...args, path: target.path, mismatch: kept, page }), page: described });
  };
  for (const row of target.deleted) {
    await add(row, { row, cleared: await probeDeletedDerivedViewsSql(engine, { sourceId: args.sourceId, slug: row.slug, pageId: row.id }) }, { row });
  }
  if (gone && entries.length === 0) await add({ slug: gone.slug, source_path: null }, gone, { gone });
  return entries.find(({ entry }) => entry.replay_eligible) ?? entries[0];
}

export async function buildRevisionReceipt(engine: BrainEngine, req: RevisionReceiptRequest): Promise<RevisionReceipt> {
  return (await buildReceiptWithPages(engine, req)).receipt;
}

/** A receipt with the page row behind each path entry, for a caller that must act on exactly those rows. */
export interface ReceiptWithPages {
  receipt: RevisionReceipt;
  pages: Map<string, PageReceiptRow>;
  /** The other path each requested file path could mean, and whether that could not be checked because the source's files cannot be read here. */
  otherReadings: Map<string, string>;
  readingsUnchecked: boolean;
  /** What the reader of the receipt should know about its reasons. Empty for a caller who gets no evidence. */
  notes: string[];
}

const NO_EVIDENCE = { pages: new Map<string, PageReceiptRow>(), otherReadings: new Map<string, string>(), readingsUnchecked: false, notes: [] };

const COVERAGE_NOTES: Record<CoverageGap, string> = {
  no_pages_to_check: 'This source has no pages, so the receipt checked nothing.',
  source_not_versioned: 'This source has no Git, so nothing says which files it should have, and the receipt cannot speak for the whole source. Name the paths you need checked.',
  removals_not_recorded: 'Pages may have been removed from this source before gbrain recorded removals, so the receipt cannot speak for the whole source. Name the paths you need checked.',
};

function receiptNotes(twins: Map<string, string[]>, customColumns: string[], counters: LiveEvalCounters, coverageGap: CoverageGap | null, filesCompared: boolean): string[] {
  return [
    ...(filesCompared ? ['Markdown files were compared with their pages by text, title and stored details, and images by their bytes. A pass does not mean that a Markdown file has the same bytes: its formatting may differ.'] : []),
    ...[...twins].map(([path, slugs]) => `${slugs.length} pages are recorded for ${path}: ${slugs.join(', ')}. Name the one you mean by its slug.`),
    ...(customColumns.length > 0
      ? [`Embeddings cannot be proven in this brain because of its custom embedding column (${customColumns.join(', ')}): a chunk does not record which model filled which column.${customColumns.includes(DROPPED_COLUMN) ? ' A dropped column still counts, and this stays so: a vector from before it was dropped can look current, and Postgres no longer says what the column held.' : ''}`]
      : counters.anyCustomEmbedding
        ? ['Embeddings cannot be proven for pages whose text also has a vector in embedding_image or embedding_multimodal: a chunk does not record which model filled which column.']
        : []),
    ...(counters.anyVectorUnproven ? ['Some embeddings are not shown to be current (embed_input_not_proven): nothing records that the stored vector was made for this column from the page as it is now. It may predate that record, belong to another column, or be on a page that is embedded without its title. This does not resolve by itself, and what helps depends on how the page was embedded. With its title: gbrain embed --all --source <id>. Without it, embedding again changes nothing. A page that records no contextual mode needs gbrain repair contextual-mode --source <id> --apply, a brain in tokenmax mode needs gbrain reindex --synopsis --source <id> --yes, and any other page gets its title when its text next changes. Each of these sends text to the provider and costs money, so it is the owner\'s choice.'] : []),
    ...(coverageGap ? [COVERAGE_NOTES[coverageGap]] : []),
  ];
}

/**
 * Every read shares one snapshot, so a concurrent write can never pair one version's identity with another's evidence, and
 * the settings that decide which files a source imports are the ones in force for the pages compared with them.
 */
export async function buildReceiptWithPages(engine: BrainEngine, req: RevisionReceiptRequest): Promise<ReceiptWithPages> {
  const privileged = isCallerPrivilegedOperator(req);
  const pageClock = privileged ? await readPageClockSql(engine) : { seq: '0', settled: true };
  return engine.transaction(
    async (tx) => {
      await tx.beginSnapshotRead({ readOnly: true });
      return buildReceiptInSnapshot(tx, req, pageClock);
    },
    { readOnly: true },
  );
}

async function buildReceiptInSnapshot(
  engine: BrainEngine,
  req: RevisionReceiptRequest,
  pageClock: PageClock,
): Promise<ReceiptWithPages> {
  const nowIso = new Date().toISOString();
  const requestedPaths = [...new Set(req.paths ?? [])];
  const requestedRevision = req.revision && req.revision.trim().length > 0 ? req.revision.trim() : 'HEAD';
  const callerPrincipals = req.caller.principals.length > 0 ? [...req.caller.principals] : ['anonymous'];

  const serverBrainId = (await engine.readPersistenceBrainId()) ?? '';
  const brainId = serverBrainId || 'unknown-brain';
  const brainMissing = serverBrainId.length === 0;
  const privileged = isCallerPrivilegedOperator(req);

  // Unauthorized or non-privileged remote callers fail closed with zero oracle
  // (no source_incarnation, generation, head_revision, write_request_id, or path existence).
  if (!privileged) {
    const receipt = buildFailClosedRedactedReceipt({
      req,
      brainId,
      brainMissing,
      requestedPaths,
      requestedRevision,
      callerPrincipals,
      nowIso,
      sourceIncarnation: 'redacted',
      generationId: 'redacted',
      scopeFiltered: true,
      pathCompleteness: 'exhaustive',
      degraded: false,
    });
    return { receipt, ...NO_EVIDENCE };
  }

  const sourceMeta = await readSourceReceiptMetaSql(engine, req.source_id);
  if (!sourceMeta || sourceMeta.archived) {
    const receipt = buildFailClosedRedactedReceipt({
      req,
      brainId,
      brainMissing,
      requestedPaths,
      requestedRevision,
      callerPrincipals,
      nowIso,
      sourceIncarnation: sourceMeta?.incarnation ?? 'missing',
      generationId: 'missing',
      scopeFiltered: false,
      pathCompleteness: 'unknown',
      degraded: true,
    });
    return { receipt, ...NO_EVIDENCE };
  }

  const headRevision =
    sourceMeta.last_commit ??
    `gen-${sourceMeta.incarnation.slice(0, 8)}-${(await readSourceContentVersionSql(engine, req.source_id)).slice(0, 16)}`;
  const resolvedRevision = requestedRevision === 'HEAD' ? headRevision : requestedRevision;
  const revisionMatchesHead = headRevision === resolvedRevision;
  const { offset, invalid: invalidCursor } = parseCursorOffset(req.cursor);

  const [genClock, holdsRaw, hasLoops, wreqLookup, pagesQuery] = await Promise.all([
    readGenerationClockSql(engine, req.source_id, pageClock.seq),
    Promise.all([readSourceHoldsSql(engine, req.source_id, sourceMeta.incarnation, isConnectorSourceKind(sourceMeta.config?.kind)), readConnectorHolds(engine, sourceMeta)]).then((holds) => holds.flat()),
    hasSourceOpenLoopsSql(engine, req.source_id),
    readWriteRequestAndEffectsSql(engine, req.source_id, req.write_request_id ?? req.expected_write_request_id ?? null),
    readSourcePagesForReceiptSql(engine, req.source_id, {
      paths: requestedPaths.length > 0 ? requestedPaths : undefined,
      includeDeleted: true,
      limit: requestedPaths.length > 0 ? undefined : req.limit,
      offset: requestedPaths.length > 0 ? undefined : offset,
    }),
  ]);

  const { rows: pageRows } = pagesQuery;
  const sourceWide = requestedPaths.length === 0;
  const holdIndex = buildHoldIndex(holdsRaw, headRevision);
  const files = revisionMatchesHead ? await RevisionFiles.open(engine, sourceMeta) : null;
  const unreadable: RevisionMismatch | null = !revisionMatchesHead ? 'revision_not_head' : typeof files === 'string' ? files : null;
  const readable = files instanceof RevisionFiles ? files : null;
  const { targets, totalTargets, gonePages, ambiguous, twins, otherReadings } = await resolveTargets(engine, { req, sourceIncarnation: sourceMeta.incarnation, readable, holdIndex, pageRows, totalPages: pagesQuery.totalMatching, offset });
  const slugs = [...new Set(targets.flatMap(targetSlugs))];
  const embedEnabled = req.embedding_enabled ?? false;
  const customColumns = embedEnabled ? await readCustomEmbeddingColumnsSql(engine, req.embedding_columns) : [];
  const customEmbedding = customColumns.length > 0;
  const embeddingSpace = embedEnabled && req.embedding_signature ? splitEmbeddingSignature(req.embedding_signature) : null;

  const livePageIds = [...new Set(pageRows.filter((r) => !r.deleted_at).map((r) => r.id))];
  const [chunkEvidenceMap, awaitingRebuild, sourcePendingEffects] = await Promise.all([
    readChunkEvidenceByPageIdsSql(engine, livePageIds, embeddingSpace),
    readPagesAwaitingRebuildSql(engine, sourceMeta.incarnation, livePageIds),
    readSourcePendingOrFailedEffectsSql(engine, req.source_id, sourceMeta.incarnation, sourceWide ? null : slugs),
  ]);

  const livePages = targets.flatMap(({ live }) => (live ? [live] : []));
  const storedChunks = await checkStoredChunks(engine, req.source_id, livePages, customEmbedding ? null : (embeddingSpace?.model ?? null));
  // In a source that names no folder, a page that records a file came from one that gbrain can no longer place.
  const unplaced: Array<[number, RevisionMismatch]> = files === null ? livePages.filter((page) => page.source_path !== null).map((page) => [page.id, 'no_checkout']) : [];
  const compared = files === null || typeof files === 'string' ? null : await files.compare(engine, livePages);
  const mismatches: Map<number, RevisionMismatch> = compared?.revision ?? new Map(unplaced);
  const uncommitted = new Map<string, RevisionMismatch>();
  const pathEntries: RevisionReceiptPathEntry[] = [];
  const described: DescribedPage[] = [];
  const emit = (entry: RevisionReceiptPathEntry, page: DescribedPage = {}): void => {
    pathEntries.push(entry);
    described.push(page);
  };
  const holdsAndSkips: HoldOrSkipSummaryEntry[] = [];
  const matchedHolds = new Set<HoldOrSkipSummaryEntry>();
  const counters: LiveEvalCounters = {
    anyIndexPending: false,
    anyEmbedPending: false,
    anyCustomEmbedding: false,
    anyVectorUnproven: false,
    anyEmbedComplete: false,
    anyEmbedApplicable: false,
  };

  for (const target of targets) {
    const { path: p, live, deleted } = target;
    if (ambiguous.has(p)) {
      emit({ ...makeAbsentEntry(p), status: 'unknown', reason_code: 'path_ambiguous_use_slug' });
      continue;
    }
    const hold = findMatchingHold(holdIndex, target);
    const mismatch = unreadable ?? (live ? mismatches.get(live.id) : undefined) ?? null;
    if (live && mismatch) uncommitted.set(live.slug, mismatch);

    if (hold) {
      matchedHolds.add(hold);
      const pathHold: HoldOrSkipSummaryEntry = { ...hold, path: p };
      holdsAndSkips.push(pathHold);
      emit(buildHeldPathEntry({ path: p, hold: pathHold, live, headRevision, embedEnabled }), { row: live });
      continue;
    }

    if (live) {
      emit(
        evaluateLivePathEntry({
          path: p,
          live,
          chunks: chunkEvidenceMap.get(live.id),
          awaitingRebuild: awaitingRebuild.has(live.id),
          embedEnabled,
          customEmbedding,
          stored: storedChunks.get(live.id),
          headRevision,
          mismatch,
          diskMismatch: compared?.disk.get(live.id) ?? null,
          counters,
        }),
        { row: live },
      );
      continue;
    }

    const deletedEntry = await evaluateDeletedTarget(engine, { target, gone: gonePages.get(target.goneSlug ?? ''), sourceId: req.source_id, sourceIncarnation: sourceMeta.incarnation, resolvedRevision, headRevision, unreadable, readable, uncommitted });
    if (deletedEntry) {
      emit(deletedEntry.entry, deletedEntry.page);
      continue;
    }

    emit({
      path: p,
      page_id: null,
      bound_revision: null,
      revision_matched: false,
      status: 'absent',
      content_sha256: null,
      replay_eligible: false,
      reason_code: readable?.has(p) ? 'file_not_imported' : 'path_not_found',
      hold_or_skip: null,
      applied_evidence: null,
      deletion_proof: null,
    });
  }

  const listedPaths = new Set(holdsAndSkips.map((h) => h.path));
  for (const { hold, entry } of holdIndex.entries) {
    if (!sourceWide && !hold.unidentified) continue;
    // A hold can match a page elsewhere, as after a rename that was undone, while its own file is still held.
    if (listedPaths.has(entry.path) || (matchedHolds.has(entry) && !readable?.has(entry.path))) continue;
    listedPaths.add(entry.path);
    holdsAndSkips.push(entry);
  }
  const held = holdsAndSkips[0]?.reason_code ?? null;

  const noPage = pathEntries.filter((entry, i) => described[i]!.row === undefined && entry.status !== 'deleted');
  const truncated = invalidCursor || (sourceWide && targets.length < totalTargets);
  const omitted = truncated ? 'receipt_truncated' : null;
  countUnprovenEntries(counters, pathEntries, truncated || held !== null || totalTargets === 0, embedEnabled);
  const outsideRevision = readable ? noPage.find((entry) => !readable.has(entry.path)) : undefined;

  const reqRow = wreqLookup.request;
  const resolvedWriteRequestId = resolveBoundWriteRequestId({
    req,
    reqRow,
    ambiguous: wreqLookup.ambiguous,
    sourceIncarnation: sourceMeta.incarnation,
    described,
  });

  const checkedForSkip = sourceMeta.last_commit === null ? slugs : unreadable ? [] : [...uncommitted.keys()];
  const [skippedCommit] = checkedForSkip.length > 0 ? await readSkippedGitCommitsSql(engine, req.source_id, sourceMeta.incarnation, checkedForSkip) : [];

  const coverageGap: CoverageGap | null = !sourceWide ? null : totalTargets === 0 ? 'no_pages_to_check' : unreadable === null && readable === null ? 'source_not_versioned' : (await readRemovalsRecordedSql(engine, req.source_id)) ? null : 'removals_not_recorded';
  const effects = buildReceiptEffects({
    sourceMeta,
    resolvedRevision,
    nowIso,
    embedEnabled,
    hasLoops,
    counters,
    wreqRequest: reqRow,
    wreqEffects: wreqLookup.effects,
    sourcePendingEffects,
    mismatch: unreadable ?? (files instanceof PlainFolder ? null : ([...uncommitted.values()][0] ?? outsideRevision?.reason_code ?? (readable ? held : null) ?? omitted)),
    disk: unreadable
      ? { mismatch: unreadable }
      : omitted || held || noPage.length > 0 || (livePages.length > 0 && (compared || unplaced.length > 0))
        ? { mismatch: [...(compared?.disk ?? mismatches).values()][0] ?? noPage[0]?.reason_code ?? held ?? omitted }
        : null,
    coverageGap,
    skippedCommit,
  });

  const nextOffset = offset + targets.length;
  const activatedAtUtc =
    genClock.activated_at_utc ??
    (sourceMeta.last_sync_at ? new Date(sourceMeta.last_sync_at).toISOString() : nowIso);
  const coverageAsOfUtc = computeMaxIso([new Date().toISOString(), nowIso, activatedAtUtc], nowIso);
  const observedIso = computeObservedIso(coverageAsOfUtc, activatedAtUtc, effects, pathEntries);

  const receipt = finalizeReceipt({
    schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
    contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
    brain_id: brainId,
    expected_brain_id: req.expected_brain_id ?? null,
    write_request_id: resolvedWriteRequestId,
    expected_write_request_id: req.expected_write_request_id ?? null,
    source_id: req.source_id,
    source_incarnation: sourceMeta.incarnation,
    expected_source_incarnation: req.expected_source_incarnation ?? null,
    requested_revision: requestedRevision,
    resolved_revision: resolvedRevision,
    observed_at_utc: observedIso,
    scope: {
      caller_principals: callerPrincipals,
      caller_role: req.caller.role,
      grant_epoch: req.caller.grant_epoch ?? 0,
      confidential_opt_in: req.caller.confidential_opt_in ?? false,
      authority_mode: req.caller.authority_mode ?? 'read_only',
      scope_filtered: false,
    },
    generation: {
      generation_id: genClock.generation_id,
      generation_seq: genClock.generation_seq,
      expected_min_generation_seq: req.expected_min_generation_seq ?? null,
      activated_at_utc: activatedAtUtc,
    },
    checkpoint_coverage: {
      head_revision: headRevision,
      covered_through_revision: headRevision,
      git_published_rev: sourceMeta.last_commit ?? null,
      complete:
        pageClock.settled &&
        coverageGap === null &&
        revisionMatchesHead &&
        !counters.anyIndexPending &&
        !counters.anyEmbedPending &&
        holdsAndSkips.length === 0 &&
        (reqRow === null || reqRow.state === 'committed') &&
        (effects.git.state === 'complete' || effects.git.state === 'not_applicable') &&
        (effects.worktree.state === 'complete' || effects.worktree.state === 'not_applicable') &&
        effects.facts_backstop.state === 'complete',
      as_of_utc: coverageAsOfUtc,
    },
    path_set: {
      covers: sourceWide ? 'whole_source' : 'named_paths',
      completeness: truncated ? 'sampled' : 'exhaustive',
      exhaustive: !truncated,
      requested_count: totalTargets,
      returned_count: pathEntries.length,
      omitted_count: totalTargets - targets.length,
      truncated,
      cursor: !invalidCursor && nextOffset < totalTargets && targets.length > 0 ? `offset:${nextOffset}` : null,
    },
    effects,
    holds_and_skips: holdsAndSkips,
    degraded: brainMissing || truncated || !genClock.exact,
    paths: pathEntries,
  });
  const pages = new Map(described.flatMap(({ row }, i) => (row ? [[pathEntries[i]!.path, row] as const] : [])));
  return { receipt, pages, otherReadings, readingsUnchecked: unreadable !== null, notes: receiptNotes(twins, customColumns, counters, coverageGap, compared !== null && livePages.length > 0) };
}
