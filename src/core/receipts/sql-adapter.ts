/**
 * Engine-neutral RevisionReceipt SQL adapter (v1.2).
 *
 * Computes server-side brain_id, source_incarnation, generation_seq, per-path
 * applied_evidence (index + embed hash & version proof), 6-view deletion_proof
 * (incl. raw_data), and enforces strict unauthorized zero-oracle fail-closed rules.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { resolveSlugForPath } from '../sync.ts';
import { normalizeSlug } from '../utils.ts';
import {
  canonicalPageId,
  hasSourceOpenLoopsSql,
  probeDeletedDerivedViewsSql,
  readChunkEvidenceByPageIdsSql,
  readGenerationClockSql,
  readNeedsRederivePageIdsSql,
  readPageClockSql,
  readPagePurgesBySlugsSql,
  readPurgedSlugsWithResidueSql,
  readSkippedGitCommitsSql,
  readSourceContentVersionSql,
  readSourceHoldsSql,
  readSourcePagesForReceiptSql,
  readSourcePendingOrFailedEffectsSql,
  readSourceReceiptMetaSql,
  readWriteRequestAndEffectsSql,
  type ChunkEvidenceRow,
  type PageClock,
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
import { RevisionFiles, type FileMismatch } from './revision-files.ts';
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

/** Why an entry's evidence does not belong to the revision asked for: the revision is not the source's head, or its files disagree. */
type RevisionMismatch = 'revision_not_head' | FileMismatch;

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
  mismatch: RevisionMismatch | null;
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
    revision_matched: args.mismatch === null,
    status,
    content_sha256: expectedSha,
    replay_eligible: replayEligible,
    reason_code: reasonCode ?? args.mismatch,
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
    mismatch: RevisionMismatch | null;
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
    revision_matched: args.mismatch === null,
    status: 'deleted',
    content_sha256: null,
    replay_eligible: !verifiedAbsent,
    reason_code: verifiedAbsent
      ? (args.mismatch ?? (kind === 'physical_purge' ? 'physical_purge_verified' : 'tombstone_verified'))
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
  mismatch: RevisionMismatch | null;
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
              state: gitCommit === null ? 'not_applicable' : args.skippedCommit ? 'failed' : 'pending',
              applied_version: null,
              covered_revision: resolvedRevision,
              updated_at: args.skippedCommit ? new Date(args.skippedCommit.updated_at).toISOString() : nowIso,
              error_code: args.skippedCommit?.reason ?? args.mismatch,
            }
          : defaultEffect(
              gitCommit === null ? 'not_applicable' : 'complete',
              resolvedRevision,
              gitCommit,
              gitRow || sourceMeta.last_sync_at ? new Date((gitRow?.updated_at ?? sourceMeta.last_sync_at)!).toISOString() : nowIso,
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

type HoldNames = Map<string, HoldOrSkipSummaryEntry>;

interface HoldIndex {
  entries: Array<{ hold: SyncHoldRecordRow; entry: HoldOrSkipSummaryEntry }>;
  byPageId: Map<string, HoldOrSkipSummaryEntry>;
  /** Holds on a file, which apply to whatever page is there. */
  byName: HoldNames;
  /** Every hold that may match by name where no page row exists. */
  byNameWithoutPage: HoldNames;
}

function buildHoldIndex(holdsRaw: SyncHoldRecordRow[]): HoldIndex {
  const idx: HoldIndex = { entries: [], byPageId: new Map(), byName: new Map(), byNameWithoutPage: new Map() };
  for (const hold of holdsRaw) {
    const path = normalizePath(hold.path);
    const entry: HoldOrSkipSummaryEntry = { path, kind: hold.kind, reason_code: hold.reason_code, recoverable: hold.recoverable };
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

/** What a path entry's evidence came from: a page row, or the purge of a slug no page holds. */
interface DescribedPage {
  row?: PageReceiptRow;
  purge?: PagePurgeRow;
}

/**
 * The write request is reported only when it produced a page or purge that one of the returned entries describes. Rows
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
    const bound = args.described.some(({ row, purge }) => {
      const writer = row ? row.revision_write_request_id : purge?.request_id;
      return (row ?? purge)?.slug === reqRow.slug && writer === reqRow.id;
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
  /** Tombstones at the path when no live page is there, newest first; all of them must be cleared. */
  deleted: PageReceiptRow[];
  /** The slug whose purge answers for the target when it has no page row; null when no purge can be tied to it. */
  purgeSlug: string | null;
}

/** A last segment ending in an extension with a letter in it, so `v1.2` is still a slug. */
const FILE_NAME = /\.(?=[a-z0-9]*[a-z])[a-z0-9]+$/i;

/**
 * One target per requested path. The pages whose stored source_path is exactly that path answer for it, live before
 * tombstones. When no page is or was at the path, a request that is not a file name names a slug in any case, and a file
 * name spelled exactly as a slug (less `.md`) names a page with no stored path, so a page elsewhere never stands in for
 * the file that was asked about. A purge records only a slug, so it answers under the same spelling rule, and never while
 * a page row still holds the slug.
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
    const purgeSlug = holder || !namesSlug ? null : name;
    const live = rows.find((r) => !r.deleted_at);
    return { path, slug, live, deleted: live ? [] : rows, purgeSlug };
  });
}

/** The slugs whose writes, effects and purges bear on a target: its own pages', or its path's when it has none. */
function targetSlugs(target: ReceiptTarget): string[] {
  const rows = target.live ? [target.live] : target.deleted;
  return rows.length > 0 ? rows.map((r) => r.slug) : [target.slug, ...(target.purgeSlug === null ? [] : [target.purgeSlug])];
}

/**
 * One target per page row, then one per purged slug with surviving facts and one per file no page records. A tombstone
 * whose path was reused is listed under its own slug, so it is never hidden behind the page that replaced it.
 */
function listSourceTargets(pageRows: PageReceiptRow[], withoutPage: Array<{ slug: string; path?: string }>): ReceiptTarget[] {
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
      purgeSlug: null,
    })),
    ...withoutPage.map(({ slug, path }) => ({ path: claim([path ?? `${slug}.md`], path ?? `purged-${slug}`), slug, live: undefined, deleted: [], purgeSlug: slug })),
  ];
}

export async function buildRevisionReceipt(engine: BrainEngine, req: RevisionReceiptRequest): Promise<RevisionReceipt> {
  return (await buildReceiptWithPages(engine, req)).receipt;
}

/** A receipt with the page row behind each path entry, for a caller that must act on exactly those rows. */
export interface ReceiptWithPages {
  receipt: RevisionReceipt;
  pages: Map<string, PageReceiptRow>;
}

/** Every read shares one snapshot, so a concurrent write can never pair one version's identity with another's evidence. */
export async function buildReceiptWithPages(engine: BrainEngine, req: RevisionReceiptRequest): Promise<ReceiptWithPages> {
  const privileged = isCallerPrivilegedOperator(req);
  const pageClock = privileged ? await readPageClockSql(engine) : { seq: '0', settled: true };
  const source = privileged ? await readSourceReceiptMetaSql(engine, req.source_id) : null;
  const files = source?.last_commit && !source.archived ? { commit: source.last_commit, read: await RevisionFiles.open(engine, source, source.last_commit) } : null;
  return engine.transaction(
    async (tx) => {
      await tx.beginSnapshotRead({ readOnly: true });
      return buildReceiptInSnapshot(tx, req, pageClock, files);
    },
    { readOnly: true },
  );
}

async function buildReceiptInSnapshot(
  engine: BrainEngine,
  req: RevisionReceiptRequest,
  pageClock: PageClock,
  openedFiles: { commit: string; read: RevisionFiles | FileMismatch } | null,
): Promise<ReceiptWithPages> {
  const nowIso = new Date().toISOString();
  const requestedPaths = req.paths ?? [];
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
    return { receipt, pages: new Map() };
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
    return { receipt, pages: new Map() };
  }

  const headRevision =
    sourceMeta.last_commit ??
    `gen-${sourceMeta.incarnation.slice(0, 8)}-${(await readSourceContentVersionSql(engine, req.source_id)).slice(0, 16)}`;
  const resolvedRevision = requestedRevision === 'HEAD' ? headRevision : requestedRevision;
  const revisionMatchesHead = headRevision === resolvedRevision;
  const { offset, invalid: invalidCursor } = parseCursorOffset(req.cursor);

  const [genClock, holdsRaw, hasLoops, wreqLookup, purgedWithResidue, pagesQuery] = await Promise.all([
    readGenerationClockSql(engine, req.source_id, pageClock.seq),
    readSourceHoldsSql(engine, req.source_id, sourceMeta.incarnation),
    hasSourceOpenLoopsSql(engine, req.source_id),
    readWriteRequestAndEffectsSql(engine, req.source_id, req.write_request_id ?? req.expected_write_request_id ?? null),
    requestedPaths.length > 0 ? [] : readPurgedSlugsWithResidueSql(engine, req.source_id),
    readSourcePagesForReceiptSql(engine, req.source_id, {
      paths: requestedPaths.length > 0 ? requestedPaths : undefined,
      includeDeleted: true,
      limit: requestedPaths.length > 0 ? undefined : req.limit,
      offset: requestedPaths.length > 0 ? undefined : offset,
    }),
  ]);

  const { rows: pageRows } = pagesQuery;
  const sourceWide = requestedPaths.length === 0;
  const holdIndex = buildHoldIndex(holdsRaw);
  const files =
    sourceMeta.last_commit === null || !revisionMatchesHead
      ? null
      : openedFiles?.commit === sourceMeta.last_commit
        ? openedFiles.read
        : await RevisionFiles.open(engine, sourceMeta, sourceMeta.last_commit);
  const unreadable: RevisionMismatch | null = !revisionMatchesHead ? 'revision_not_head' : typeof files === 'string' ? files : null;
  const readable = files instanceof RevisionFiles ? files : null;
  const filesWithoutPage = (sourceWide && readable ? await readable.withoutPage(engine) : [])
    .map((path) => ({ path, slug: resolveSlugForPath(path) }))
    .filter(({ path, slug }) => !findMatchingHold(holdIndex, { path, slug, live: undefined, deleted: [], purgeSlug: null }));
  const listedByFile = new Set(filesWithoutPage.map(({ slug }) => slug));
  const withoutPage = [...purgedWithResidue.filter((slug) => !listedByFile.has(slug)).map((slug) => ({ slug })), ...filesWithoutPage];
  const extraStart = Math.max(0, offset - pagesQuery.totalMatching);
  const extraSlice = withoutPage.slice(extraStart, typeof req.limit === 'number' ? extraStart + req.limit - pageRows.length : undefined);
  const targets = sourceWide ? listSourceTargets(pageRows, extraSlice) : resolveRequestedTargets(requestedPaths, pageRows);
  const totalTargets = sourceWide ? pagesQuery.totalMatching + withoutPage.length : targets.length;
  const slugs = [...new Set(targets.flatMap(targetSlugs))];

  const livePageIds = [...new Set(pageRows.filter((r) => !r.deleted_at).map((r) => r.id))];
  const [chunkEvidenceMap, needsRederiveSet, purgeMap, sourcePendingEffects] = await Promise.all([
    readChunkEvidenceByPageIdsSql(engine, livePageIds),
    readNeedsRederivePageIdsSql(engine, livePageIds),
    readPagePurgesBySlugsSql(engine, req.source_id, slugs),
    readSourcePendingOrFailedEffectsSql(engine, req.source_id, sourceMeta.incarnation, sourceWide ? null : slugs),
  ]);

  const mismatches = readable ? await readable.compare(engine, targets.flatMap(({ live }) => (live ? [live] : []))) : new Map<number, RevisionMismatch>();
  const uncommitted = new Map<string, RevisionMismatch>();
  const embedEnabled = req.embedding_enabled ?? false;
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
    anyEmbedComplete: false,
    anyEmbedApplicable: false,
  };

  for (const target of targets) {
    const { path: p, slug, live, deleted } = target;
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
          isNeedsRederive: needsRederiveSet.has(live.id),
          embedEnabled,
          headRevision,
          mismatch,
          counters,
        }),
        { row: live },
      );
      continue;
    }

    const deletedEntries: Array<{ entry: RevisionReceiptPathEntry; page: DescribedPage }> = [];
    for (const deletedRow of deleted.length > 0 ? deleted : [undefined]) {
      // A purge removes the page row, so one recorded beside a tombstone belongs to an earlier page at that slug.
      const purgeRow = deletedRow || target.purgeSlug === null ? undefined : purgeMap.get(target.purgeSlug);
      if (!deletedRow && !purgeRow) continue;
      const droppedSlug = deletedRow?.slug ?? target.purgeSlug ?? slug;
      const stillHeld = readable && (await readable.stillHolds(engine, { slug: droppedSlug, source_path: deletedRow?.source_path ?? null }));
      const kept = unreadable ?? (stillHeld ? 'file_still_in_revision' : null);
      if (kept) uncommitted.set(droppedSlug, kept);
      const entry = await evaluateDeletedPathEntry(engine, {
        path: p,
        slug: droppedSlug,
        sourceId: req.source_id,
        sourceIncarnation: sourceMeta.incarnation,
        resolvedRevision,
        headRevision,
        mismatch: kept,
        deletedRow,
        purgeRow,
      });
      deletedEntries.push({ entry, page: { row: deletedRow, purge: purgeRow } });
    }
    const deletedEntry = deletedEntries.find((e) => !e.entry.deletion_proof?.verified_absent) ?? deletedEntries[0];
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
    if (matchedHolds.has(entry) || listedPaths.has(entry.path)) continue;
    listedPaths.add(entry.path);
    holdsAndSkips.push(entry);
  }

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
    mismatch: unreadable ?? [...uncommitted.values()][0] ?? null,
    skippedCommit,
  });

  const truncated = invalidCursor || (sourceWide && targets.length < totalTargets);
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
        revisionMatchesHead &&
        !counters.anyIndexPending &&
        !counters.anyEmbedPending &&
        holdsAndSkips.length === 0 &&
        (reqRow === null || reqRow.state === 'committed') &&
        (effects.git.state === 'complete' || effects.git.state === 'not_applicable') &&
        effects.facts_backstop.state === 'complete',
      as_of_utc: coverageAsOfUtc,
    },
    path_set: {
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
  return { receipt, pages };
}
