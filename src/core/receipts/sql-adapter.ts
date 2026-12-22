/**
 * Engine-neutral RevisionReceipt SQL adapter (v1.2).
 *
 * Computes server-side brain_id, source_incarnation, generation_seq, per-path
 * applied_evidence (index + embed hash & version proof), 6-view deletion_proof
 * (incl. raw_data), and enforces strict unauthorized zero-oracle fail-closed rules.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { normalizeSlug } from '../utils.ts';
import {
  canonicalPageId,
  hasSourceOpenLoopsSql,
  probeDeletedDerivedViewsSql,
  readChunkEvidenceByPageIdsSql,
  readGenerationClockSql,
  readNeedsRederivePageIdsSql,
  readPagePurgesBySlugsSql,
  readSourceHoldsSql,
  readSourcePagesForReceiptSql,
  readSourcePendingOrFailedEffectsSql,
  readSourceReceiptMetaSql,
  readWriteRequestAndEffectsSql,
  type ChunkEvidenceRow,
  type PagePurgeRow,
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
import { areAllDerivedViewsCleared, evaluateRevisionReceipt } from './verdict.ts';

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

function makeUnauthorizedAbsentEntry(path: string): RevisionReceiptPathEntry {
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

function firstUnclearedViewReason(cleared: DeletionProof['derived_views_cleared']): string {
  if (!cleared.raw_data) return 'raw_data_not_cleared';
  if (!cleared.chunks) return 'chunks_not_cleared';
  if (!cleared.vectors) return 'vectors_not_cleared';
  if (!cleared.timeline_entries) return 'timeline_entries_not_cleared';
  if (!cleared.links_csr) return 'links_csr_not_cleared';
  if (!cleared.takes_and_facts) return 'takes_and_facts_not_cleared';
  return 'derived_views_not_cleared';
}

function defaultEffect(
  state: EffectState['state'],
  rev: string | null,
  ver: string | null,
  nowIso: string,
): EffectState {
  return { state, applied_version: ver, covered_revision: rev, updated_at: nowIso, error_code: null };
}

function isCallerSourceAuthorized(req: RevisionReceiptRequest): boolean {
  if (!req.caller.remote && req.caller.role === 'owner') return true;
  if (req.caller.authorizedSourceIds === undefined || req.caller.authorizedSourceIds === null) {
    return req.caller.role === 'owner' || req.caller.role === 'service';
  }
  return req.caller.authorizedSourceIds.includes(req.source_id);
}

function isCallerPrivilegedOperator(req: RevisionReceiptRequest): boolean {
  if (!req.caller.remote && req.caller.role === 'owner') return true;
  return (req.caller.role === 'owner' || req.caller.role === 'service') && isCallerSourceAuthorized(req);
}

function parseCursorOffset(cursor: string | null | undefined): { offset: number; invalid: boolean } {
  if (!cursor || cursor.trim().length === 0) return { offset: 0, invalid: false };
  const m = /^(?:offset:)?(\d+)$/.exec(cursor.trim());
  const offset = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(offset) ? { offset, invalid: false } : { offset: 0, invalid: true };
}

function finalizeReceipt(base: Omit<RevisionReceipt, 'verdict' | 'verified_complete'>): RevisionReceipt {
  const ev = evaluateRevisionReceipt(base);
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
  const absentPaths = args.requestedPaths.map(makeUnauthorizedAbsentEntry);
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

interface LiveEvalCounters {
  anyIndexPending: boolean;
  anyEmbedPending: boolean;
  anyEmbedComplete: boolean;
  anyEmbedApplicable: boolean;
}

function evaluateLivePathEntry(args: {
  path: string;
  live: PageReceiptRow;
  chunks: ChunkEvidenceRow | undefined;
  isNeedsRederive: boolean;
  embedEnabled: boolean;
  headRevision: string;
  revisionMatchesHead: boolean;
  counters: LiveEvalCounters;
}): RevisionReceiptPathEntry {
  const { live, chunks, embedEnabled, counters } = args;
  const expectedSha = readContentSha256(live);
  const revSuffix = live.knowledge_revision.slice(0, 12);
  const projMatches =
    live.text_projection_revision !== null && live.text_projection_revision === live.knowledge_revision;

  let indexState: PathAppliedEvidence['index'];
  if (!chunks || chunks.total_chunks === 0) {
    counters.anyIndexPending = true;
    indexState = { state: 'pending', applied_version: null, applied_content_sha256: null, matched: false };
  } else if (args.isNeedsRederive || !projMatches || chunks.indexed_chunks < chunks.total_chunks) {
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
    if (!chunks || chunks.total_chunks === 0 || chunks.embedded_chunks < chunks.total_chunks) {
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
    reasonCode = embedState.state === 'failed' ? 'embed_failed' : 'embed_pending';
    replayEligible = true;
  } else {
    status = 'embedding_pending';
    reasonCode = indexState.state === 'stale' ? 'index_stale' : 'index_pending';
    replayEligible = true;
  }

  return {
    path: args.path,
    page_id: `pg-${live.id}`,
    bound_revision: args.headRevision,
    revision_matched: args.revisionMatchesHead,
    status,
    content_sha256: expectedSha,
    replay_eligible: replayEligible,
    reason_code: reasonCode,
    hold_or_skip: null,
    applied_evidence: { expected_content_sha256: expectedSha, index: indexState, embed: embedState },
    deletion_proof: null,
  };
}

async function evaluateDeletedPathEntry(
  engine: BrainEngine,
  args: {
    path: string;
    slug: string;
    sourceId: string;
    sourceIncarnation: string;
    resolvedRevision: string;
    headRevision: string;
    revisionMatchesHead: boolean;
    deletedRow: PageReceiptRow | undefined;
    purgeRow: PagePurgeRow | undefined;
  },
): Promise<RevisionReceiptPathEntry> {
  const { deletedRow, purgeRow } = args;
  const cleared = await probeDeletedDerivedViewsSql(engine, {
    sourceId: args.sourceId,
    slug: args.slug,
    pageId: deletedRow?.id ?? null,
  });
  const verifiedAbsent = areAllDerivedViewsCleared(cleared);
  const kind = purgeRow ? 'physical_purge' : 'tombstone';
  const deletedAtUtc = purgeRow?.purged_at
    ? new Date(purgeRow.purged_at).toISOString()
    : deletedRow?.deleted_at
      ? new Date(deletedRow.deleted_at).toISOString()
      : null;
  const tombstoneId = deletedRow
    ? `tomb-${deletedRow.id}-${args.resolvedRevision}`
    : `purge-${args.slug}-${args.resolvedRevision}`;
  const priorPageId = deletedRow ? `pg-${deletedRow.id}` : null;
  const priorSha = purgeRow?.content_hash ?? deletedRow?.content_hash ?? null;
  const proofSha = createHash('sha256')
    .update(
      JSON.stringify({
        kind,
        source_id: args.sourceId,
        source_incarnation: args.sourceIncarnation,
        path: args.path,
        deleted_at_revision: args.resolvedRevision,
        tombstone_id: tombstoneId,
        purge_receipt_id: purgeRow?.request_id ?? null,
        prior_page_id: priorPageId,
        prior_content_sha256: priorSha,
        derived_views_cleared: cleared,
        verified_absent: verifiedAbsent,
      }),
    )
    .digest('hex');

  return {
    path: args.path,
    page_id: priorPageId,
    bound_revision: args.headRevision,
    revision_matched: args.revisionMatchesHead,
    status: 'deleted',
    content_sha256: null,
    replay_eligible: !verifiedAbsent,
    reason_code: verifiedAbsent
      ? (kind === 'physical_purge' ? 'physical_purge_verified' : 'tombstone_verified')
      : firstUnclearedViewReason(cleared),
    hold_or_skip: null,
    applied_evidence: null,
    deletion_proof: {
      kind,
      deleted_at_revision: args.resolvedRevision,
      deleted_at_utc: deletedAtUtc,
      tombstone_id: tombstoneId,
      purge_receipt_id: purgeRow?.request_id ?? null,
      prior_page_id: priorPageId,
      prior_content_sha256: priorSha,
      proof_sha256: proofSha,
      derived_views_cleared: cleared,
      verified_absent: verifiedAbsent,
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
}): RevisionReceiptEffects {
  const { sourceMeta, resolvedRevision, nowIso, counters, wreqRequest } = args;
  const allEffects = [...args.wreqEffects, ...args.sourcePendingEffects];
  const gitCommit = sourceMeta.last_commit ?? null;
  const uncommittedReq = wreqRequest !== null && wreqRequest.state !== 'committed';

  const gitRow = pickWorstEffectRow(allEffects, ['git']);
  const git: EffectState = gitRow
    ? {
        state: mapPersistenceEffectState(gitRow.state),
        applied_version: mapPersistenceEffectState(gitRow.state) === 'complete' ? (gitCommit ?? gitRow.revision) : null,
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
      : defaultEffect(
          'complete',
          resolvedRevision,
          gitCommit,
          sourceMeta.last_sync_at ? new Date(sourceMeta.last_sync_at).toISOString() : nowIso,
        );

  const worktree: EffectState = uncommittedReq
    ? {
        state: mapWriteRequestStateToEffect(wreqRequest.state),
        applied_version: null,
        covered_revision: resolvedRevision,
        updated_at: new Date(wreqRequest.updated_at).toISOString(),
        error_code: wreqRequest.error_code ?? `write_request_${wreqRequest.state}`,
      }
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
          ? defaultEffect('pending', resolvedRevision, null, nowIso)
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

interface HoldIndex {
  byPath: Map<string, HoldOrSkipSummaryEntry>;
  bySlug: Map<string, HoldOrSkipSummaryEntry>;
  byPageId: Map<string, HoldOrSkipSummaryEntry>;
}

function buildHoldIndex(holdsRaw: SyncHoldRecordRow[]): HoldIndex {
  const byPath = new Map<string, HoldOrSkipSummaryEntry>();
  const bySlug = new Map<string, HoldOrSkipSummaryEntry>();
  const byPageId = new Map<string, HoldOrSkipSummaryEntry>();
  for (const h of holdsRaw) {
    const norm = normalizePath(h.path);
    const entry: HoldOrSkipSummaryEntry = {
      path: norm,
      kind: h.kind,
      reason_code: h.reason_code,
      recoverable: h.recoverable,
    };
    if (norm && !byPath.has(norm)) byPath.set(norm, entry);
    const derivedSlug = h.slug ? normalizeSlug(h.slug) : pathToSlug(norm);
    if (derivedSlug) {
      if (!bySlug.has(derivedSlug)) bySlug.set(derivedSlug, entry);
      const mdKey = `${derivedSlug}.md`;
      if (!byPath.has(mdKey)) byPath.set(mdKey, entry);
    }
    for (const pid of h.page_ids) if (!byPageId.has(pid)) byPageId.set(pid, entry);
  }
  return { byPath, bySlug, byPageId };
}

function findMatchingHold(
  idx: HoldIndex,
  p: string,
  slug: string,
  live: PageReceiptRow | undefined,
  deletedRow: PageReceiptRow | undefined,
): HoldOrSkipSummaryEntry | undefined {
  if (live) {
    const byLiveId = idx.byPageId.get(canonicalPageId(live.id) ?? '');
    if (byLiveId) return byLiveId;
    if (live.source_path) {
      const byLivePath = idx.byPath.get(normalizePath(live.source_path));
      if (byLivePath) return byLivePath;
    }
    const byLiveSlug = idx.bySlug.get(normalizeSlug(live.slug));
    if (byLiveSlug) return byLiveSlug;
  }
  if (deletedRow) {
    const byDelId = idx.byPageId.get(canonicalPageId(deletedRow.id) ?? '');
    if (byDelId) return byDelId;
    if (deletedRow.source_path) {
      const byDelPath = idx.byPath.get(normalizePath(deletedRow.source_path));
      if (byDelPath) return byDelPath;
    }
    const byDelSlug = idx.bySlug.get(normalizeSlug(deletedRow.slug));
    if (byDelSlug) return byDelSlug;
  }
  return idx.byPath.get(p) ?? idx.byPath.get(`${slug}.md`) ?? idx.bySlug.get(slug);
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

function resolveBoundWriteRequestId(args: {
  req: RevisionReceiptRequest;
  reqRow: WriteRequestReceiptRow | null;
  sourceIncarnation: string;
  requestedPaths: string[];
  canonicalSlugs: Set<string>;
  purgeMap: Map<string, PagePurgeRow>;
  pageRows: PageReceiptRow[];
}): string | null {
  const { req, reqRow } = args;
  if (reqRow) {
    const incarnationOk = reqRow.source_incarnation === args.sourceIncarnation;
    const slugInScope = args.requestedPaths.length === 0 || args.canonicalSlugs.has(reqRow.slug);
    const pageMatch = args.pageRows.find((r) => r.slug === reqRow.slug);
    const purgeMatch = args.purgeMap.get(reqRow.slug);
    const matchesRowBinding =
      (pageMatch !== undefined &&
        (pageMatch.revision_write_request_id === reqRow.id || pageMatch.revision_write_request_id === reqRow.request_id)) ||
      (purgeMatch !== undefined &&
        (purgeMatch.request_id === reqRow.id || purgeMatch.request_id === reqRow.request_id));
    if (reqRow.state === 'committed' && incarnationOk && slugInScope && matchesRowBinding) {
      const requestedId = req.write_request_id ?? req.expected_write_request_id;
      return requestedId === reqRow.id ? reqRow.id : reqRow.request_id;
    }
    return null;
  }
  if (req.write_request_id && req.write_request_id.trim().length > 0) {
    const bound = args.pageRows.find((r) => r.revision_write_request_id === req.write_request_id);
    if (bound) return bound.revision_write_request_id;
  }
  return null;
}

interface ReceiptTarget {
  path: string;
  live: PageReceiptRow | undefined;
  deleted: PageReceiptRow[];
}

const rowPath = (r: PageReceiptRow): string => (r.source_path ? normalizePath(r.source_path) : `${r.slug}.md`);

/** One target per requested path. Exact source_path matches win over slug matches, and every tombstone at the path is kept. */
function resolveRequestedTargets(requestedPaths: string[], pageRows: PageReceiptRow[]): ReceiptTarget[] {
  const live = new Map<string, PageReceiptRow>();
  const deleted = new Map<string, PageReceiptRow[]>();
  const add = (key: string, row: PageReceiptRow) => {
    if (!row.deleted_at) {
      if (!live.has(key)) live.set(key, row);
      return;
    }
    const rows = deleted.get(key) ?? [];
    if (!rows.includes(row)) deleted.set(key, [...rows, row]);
  };
  for (const row of pageRows) if (row.source_path) add(normalizePath(row.source_path), row);
  for (const row of pageRows) {
    add(row.slug, row);
    add(`${row.slug}.md`, row);
  }
  return requestedPaths.map((path) => {
    const slug = pathToSlug(path);
    const liveRow = live.get(path) ?? live.get(slug);
    return { path, live: liveRow, deleted: liveRow ? [] : (deleted.get(path) ?? deleted.get(slug) ?? []) };
  });
}

/** One target per page row. A tombstone whose source_path was reused is listed under its own slug, so it is never hidden. */
function listSourceTargets(pageRows: PageReceiptRow[]): ReceiptTarget[] {
  const labels = new Map<PageReceiptRow, string>();
  const taken = new Set<string>();
  const byLiveFirst = [...pageRows.filter((r) => !r.deleted_at), ...pageRows.filter((r) => r.deleted_at)];
  for (const row of byLiveFirst) {
    const label = [rowPath(row), `${row.slug}.md`].find((l) => !taken.has(l)) ?? `pg-${row.id}`;
    taken.add(label);
    labels.set(row, label);
  }
  return pageRows.map((row) => ({
    path: labels.get(row)!,
    live: row.deleted_at ? undefined : row,
    deleted: row.deleted_at ? [row] : [],
  }));
}

export async function buildRevisionReceipt(
  engine: BrainEngine,
  req: RevisionReceiptRequest,
): Promise<RevisionReceipt> {
  const nowIso = new Date().toISOString();
  const requestedPaths = (req.paths ?? []).map(normalizePath).filter(Boolean);
  const requestedRevision = req.revision && req.revision.trim().length > 0 ? req.revision.trim() : 'HEAD';
  const callerPrincipals = req.caller.principals.length > 0 ? [...req.caller.principals] : ['anonymous'];

  const serverBrainId = (await engine.readPersistenceBrainId()) ?? '';
  const brainId = serverBrainId || 'unknown-brain';
  const brainMissing = serverBrainId.length === 0;
  const privileged = isCallerPrivilegedOperator(req);

  // Unauthorized or non-privileged remote callers fail closed with zero oracle
  // (no source_incarnation, generation, head_revision, write_request_id, or path existence).
  if (!privileged) {
    return buildFailClosedRedactedReceipt({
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
  }

  const sourceMeta = await readSourceReceiptMetaSql(engine, req.source_id);
  if (!sourceMeta || sourceMeta.archived) {
    return buildFailClosedRedactedReceipt({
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
  }

  const headRevision = sourceMeta.last_commit ?? `gen-${sourceMeta.incarnation.slice(0, 8)}`;
  const resolvedRevision = requestedRevision === 'HEAD' ? headRevision : requestedRevision;
  const revisionMatchesHead = headRevision === resolvedRevision;
  const { offset, invalid: invalidCursor } = parseCursorOffset(req.cursor);

  const [genClock, holdsRaw, hasLoops, wreqLookup, pagesQuery] = await Promise.all([
    readGenerationClockSql(engine, req.source_id),
    readSourceHoldsSql(engine, req.source_id, sourceMeta.incarnation),
    hasSourceOpenLoopsSql(engine, req.source_id),
    readWriteRequestAndEffectsSql(engine, req.source_id, req.write_request_id ?? req.expected_write_request_id ?? null),
    readSourcePagesForReceiptSql(engine, req.source_id, {
      paths: requestedPaths.length > 0 ? requestedPaths : undefined,
      includeDeleted: true,
      limit: requestedPaths.length > 0 ? undefined : req.limit,
      offset: requestedPaths.length > 0 ? undefined : offset,
    }),
  ]);

  const { rows: pageRows, totalMatching } = pagesQuery;
  const targets = requestedPaths.length > 0 ? resolveRequestedTargets(requestedPaths, pageRows) : listSourceTargets(pageRows);

  const canonicalSlugs = new Set<string>();
  for (const r of pageRows) canonicalSlugs.add(r.slug);
  for (const t of targets) canonicalSlugs.add(pathToSlug(t.path));
  const effectSlugFilter = requestedPaths.length > 0 ? [...canonicalSlugs] : null;

  const livePageIds = [...new Set(pageRows.filter((r) => !r.deleted_at).map((r) => r.id))];
  const [chunkEvidenceMap, needsRederiveSet, purgeMap, sourcePendingEffects] = await Promise.all([
    readChunkEvidenceByPageIdsSql(engine, livePageIds),
    readNeedsRederivePageIdsSql(engine, livePageIds),
    readPagePurgesBySlugsSql(engine, req.source_id, [...canonicalSlugs]),
    readSourcePendingOrFailedEffectsSql(engine, req.source_id, sourceMeta.incarnation, effectSlugFilter),
  ]);

  const holdIndex = buildHoldIndex(holdsRaw);
  const embedEnabled = req.embedding_enabled ?? false;
  const pathEntries: RevisionReceiptPathEntry[] = [];
  const holdsAndSkips: HoldOrSkipSummaryEntry[] = [];
  const matchedHolds = new Set<HoldOrSkipSummaryEntry>();
  const counters: LiveEvalCounters = {
    anyIndexPending: false,
    anyEmbedPending: false,
    anyEmbedComplete: false,
    anyEmbedApplicable: false,
  };

  for (const { path: p, live, deleted } of targets) {
    const slug = pathToSlug(p);
    const hold = (deleted.length > 0 ? deleted : [undefined])
      .map((row) => findMatchingHold(holdIndex, p, slug, live, row))
      .find((h) => h !== undefined);

    if (hold) {
      matchedHolds.add(hold);
      const pathHold: HoldOrSkipSummaryEntry = { ...hold, path: p };
      holdsAndSkips.push(pathHold);
      pathEntries.push(buildHeldPathEntry({ path: p, hold: pathHold, live, headRevision, embedEnabled }));
      continue;
    }

    if (live) {
      pathEntries.push(
        evaluateLivePathEntry({
          path: p,
          live,
          chunks: chunkEvidenceMap.get(live.id),
          isNeedsRederive: needsRederiveSet.has(live.id),
          embedEnabled,
          headRevision,
          revisionMatchesHead,
          counters,
        }),
      );
      continue;
    }

    const deletedEntries: RevisionReceiptPathEntry[] = [];
    for (const deletedRow of deleted.length > 0 ? deleted : [undefined]) {
      const canonicalDeletedSlug = deletedRow?.slug ?? slug;
      const purgeRow = purgeMap.get(canonicalDeletedSlug) ?? purgeMap.get(slug);
      if (!deletedRow && !purgeRow) continue;
      deletedEntries.push(
        await evaluateDeletedPathEntry(engine, {
          path: p,
          slug: canonicalDeletedSlug,
          sourceId: req.source_id,
          sourceIncarnation: sourceMeta.incarnation,
          resolvedRevision,
          headRevision,
          revisionMatchesHead,
          deletedRow,
          purgeRow,
        }),
      );
    }
    const deletedEntry = deletedEntries.find((e) => !e.deletion_proof?.verified_absent) ?? deletedEntries[0];
    if (deletedEntry) {
      pathEntries.push(deletedEntry);
      continue;
    }

    pathEntries.push({
      path: p,
      page_id: null,
      bound_revision: null,
      revision_matched: false,
      status: 'absent',
      content_sha256: null,
      replay_eligible: false,
      reason_code: 'path_not_found',
      hold_or_skip: null,
      applied_evidence: null,
      deletion_proof: null,
    });
  }

  const listedPaths = new Set(holdsAndSkips.map((h) => h.path));
  for (const h of holdsRaw) {
    if (requestedPaths.length > 0 && !h.unidentified) continue;
    const norm = normalizePath(h.path);
    const indexed = holdIndex.byPath.get(norm);
    if ((indexed && matchedHolds.has(indexed)) || listedPaths.has(norm)) continue;
    holdsAndSkips.push({ path: norm, kind: h.kind, reason_code: h.reason_code, recoverable: h.recoverable });
  }

  const reqRow = wreqLookup.request;
  const resolvedWriteRequestId = resolveBoundWriteRequestId({
    req,
    reqRow,
    sourceIncarnation: sourceMeta.incarnation,
    requestedPaths,
    canonicalSlugs,
    purgeMap,
    pageRows,
  });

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
  });

  const hasPaginationSlice =
    invalidCursor ||
    (requestedPaths.length === 0 &&
      (offset > 0 || (typeof req.limit === 'number' && offset + pathEntries.length < totalMatching)));
  const truncated = hasPaginationSlice;
  const omittedCount = hasPaginationSlice ? Math.max(0, totalMatching - pathEntries.length) : 0;
  const activatedAtUtc =
    genClock.activated_at_utc ??
    (sourceMeta.last_sync_at ? new Date(sourceMeta.last_sync_at).toISOString() : nowIso);
  const coverageAsOfUtc = computeMaxIso([new Date().toISOString(), nowIso, activatedAtUtc], nowIso);
  const observedIso = computeObservedIso(coverageAsOfUtc, activatedAtUtc, effects, pathEntries);

  return finalizeReceipt({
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
        revisionMatchesHead &&
        !counters.anyIndexPending &&
        !counters.anyEmbedPending &&
        holdsAndSkips.length === 0 &&
        (reqRow === null || reqRow.state === 'committed') &&
        effects.git.state === 'complete' &&
        effects.facts_backstop.state === 'complete',
      as_of_utc: coverageAsOfUtc,
    },
    path_set: {
      completeness: truncated ? 'sampled' : 'exhaustive',
      exhaustive: !truncated,
      requested_count: requestedPaths.length > 0 ? requestedPaths.length : totalMatching,
      returned_count: pathEntries.length,
      omitted_count: omittedCount,
      truncated,
      cursor: !invalidCursor && truncated && offset + pathEntries.length < totalMatching ? `offset:${offset + pathEntries.length}` : null,
    },
    effects,
    holds_and_skips: holdsAndSkips,
    degraded: brainMissing || truncated || !genClock.exact,
    paths: pathEntries,
  });
}
