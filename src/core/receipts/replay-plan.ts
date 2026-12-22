/**
 * Idempotent, dry-run-by-default effect replay planner and executor for
 * gbrain.revision_receipt.v1.
 *
 * Uses MonotonicLease + JobEffectCheckpoint to ensure duplicate replay calls
 * for the same (brain_id, source_id, source_incarnation, resolved_revision,
 * generation_seq, content_sha256, effect, path) commit at most once with zero
 * duplicate side effects.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { DerivedLinkLockBusyError, withDerivedLinkLockTimeout } from '../derived-link-lock.ts';
import { lockReplayTargetTxSql, queueReplayProjectionJobTxSql } from '../engine-sql/revision-receipt.ts';
import type { WorkLeaseSqlExec } from '../engine-sql/work-lease.ts';
import { JobEffectCheckpoint } from '../work-lease/effect-checkpoint.ts';
import { MonotonicLease } from '../work-lease/monotonic-lease.ts';
import { buildReceiptWithPages, FILE_NAME } from './sql-adapter.ts';
import {
  REVISION_RECEIPT_CONTRACT_REVISION,
  REVISION_RECEIPT_SCHEMA_VERSION,
  type ReplayEffectAction,
  type ReplayRevisionEffectsRequest,
  type ReplayRevisionEffectsResult,
  type RevisionEffectName,
  type RevisionReceipt,
} from './types.ts';

class ReplayTargetChangedError extends Error {}

/** How long a replay waits for a job row another writer holds before it refuses. */
const REPLAY_LOCK_TIMEOUT_MS = 250;

export type ReplayEffectExecutor = (action: ReplayEffectAction, tx: WorkLeaseSqlExec) => Promise<void>;

function parseNumericPageId(pageId: string | null): number | null {
  if (!pageId) return null;
  const m = /^pg-(\d+)$/.exec(pageId);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function computeEffectKey(args: {
  brainId: string;
  sourceId: string;
  sourceIncarnation: string;
  resolvedRevision: string;
  generationSeq: number;
  contentSha256: string | null;
  effect: RevisionEffectName;
  path: string | null;
}): string {
  const raw = [
    args.brainId,
    args.sourceId,
    args.sourceIncarnation,
    args.resolvedRevision,
    String(args.generationSeq),
    args.contentSha256 ?? '',
    args.effect,
    args.path ?? '*',
  ].join('\0');
  return `eff_${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

export function planReplayActions(
  receipt: RevisionReceipt,
  effectFilter?: readonly RevisionEffectName[],
): ReplayEffectAction[] {
  if (!receipt.resolved_revision) return [];
  const allowed = effectFilter && effectFilter.length > 0 ? new Set(effectFilter) : null;
  const actions: ReplayEffectAction[] = [];
  const seen = new Set<string>();

  const pushAction = (
    effect: RevisionEffectName,
    path: string | null,
    reasonCode: string,
    contentSha256: string | null = null,
  ) => {
    if (allowed && !allowed.has(effect)) return;
    const key = computeEffectKey({
      brainId: receipt.brain_id,
      sourceId: receipt.source_id,
      sourceIncarnation: receipt.source_incarnation,
      resolvedRevision: receipt.resolved_revision!,
      generationSeq: receipt.generation.generation_seq,
      contentSha256,
      effect,
      path,
    });
    if (seen.has(key)) return;
    seen.add(key);
    actions.push({
      effect_key: key,
      effect,
      path,
      reason_code: reasonCode,
      status: 'planned',
    });
  };

  for (const p of receipt.paths) {
    if (!p.replay_eligible) continue;
    const pathSha = p.applied_evidence?.expected_content_sha256 ?? p.content_sha256 ?? null;
    if (p.applied_evidence) {
      if (p.applied_evidence.index.state === 'pending' || p.applied_evidence.index.state === 'stale' || p.applied_evidence.index.state === 'failed') {
        pushAction('index', p.path, p.reason_code ?? `index_${p.applied_evidence.index.state}`, pathSha);
      }
      if (p.applied_evidence.embed.state === 'pending' || p.applied_evidence.embed.state === 'stale' || p.applied_evidence.embed.state === 'failed') {
        pushAction('embed', p.path, p.reason_code ?? `embed_${p.applied_evidence.embed.state}`, pathSha);
      }
    } else if (p.status === 'deleted' && p.deletion_proof && !p.deletion_proof.verified_absent) {
      pushAction('index', p.path, p.reason_code ?? 'deletion_views_uncleared', p.deletion_proof.prior_content_sha256);
    } else if (p.status === 'held' && p.hold_or_skip?.recoverable) {
      pushAction('index', p.path, p.hold_or_skip.reason_code, pathSha);
    }
  }

  // Source-level pending/failed effects with no per-path action already planned.
  const effectNames: RevisionEffectName[] = ['git', 'worktree', 'index', 'embed', 'facts_backstop', 'loops'];
  const withoutPage = new Set([...receipt.paths.filter((p) => p.page_id === null && p.status !== 'deleted'), ...receipt.holds_and_skips].map(({ reason_code }) => reason_code));
  for (const name of effectNames) {
    const eff = receipt.effects[name];
    // Pending only because an entry above is unproven: that entry was planned there, or has nothing to replay.
    if (eff.error_code === null ? name === 'index' || name === 'embed' : withoutPage.has(eff.error_code)) continue;
    if (eff.state === 'pending' || eff.state === 'failed') {
      const hasPathAction = actions.some((a) => a.effect === name);
      if (!hasPathAction) {
        pushAction(name, null, eff.error_code ?? `effect_${name}_${eff.state}`, null);
      }
    }
  }

  return actions;
}

export async function replayRevisionEffects(
  engine: BrainEngine,
  req: ReplayRevisionEffectsRequest,
  opts: { executor?: ReplayEffectExecutor } = {},
): Promise<ReplayRevisionEffectsResult> {
  const dryRun = req.dry_run !== false;
  const { receipt, pages, otherReadings, readingsUnchecked } = await buildReceiptWithPages(engine, req);

  const notHead = !dryRun && receipt.resolved_revision !== receipt.checkpoint_coverage.head_revision;
  if (receipt.verdict === 'fail_closed' || notHead) {
    return {
      schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
      contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
      brain_id: receipt.brain_id,
      source_id: receipt.source_id,
      requested_revision: receipt.requested_revision,
      resolved_revision: receipt.resolved_revision,
      dry_run: dryRun,
      refused: true,
      refusal_reason: receipt.verdict === 'fail_closed' ? 'receipt_fail_closed' : 'revision_not_head',
      receipt_verdict: receipt.verdict,
      planned_actions: [],
      executed_count: 0,
      skipped_already_applied_count: 0,
    };
  }

  const planned = planReplayActions(receipt, req.effects);
  if (dryRun || planned.length === 0) {
    return {
      schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
      contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
      brain_id: receipt.brain_id,
      source_id: receipt.source_id,
      requested_revision: receipt.requested_revision,
      resolved_revision: receipt.resolved_revision,
      dry_run: dryRun,
      refused: false,
      refusal_reason: null,
      receipt_verdict: receipt.verdict,
      planned_actions: planned,
      executed_count: 0,
      skipped_already_applied_count: 0,
    };
  }

  const leaseKey = `replay-revision:${receipt.source_id}:${receipt.resolved_revision}`;
  const ckptKey = `replay-revision:${receipt.source_id}:${receipt.source_incarnation}:${receipt.resolved_revision}`;
  const leaseMgr = new MonotonicLease(engine);
  const ckpt = new JobEffectCheckpoint(engine);

  const acq = await leaseMgr.acquire(leaseKey, `replay:${process.pid}`, 60_000);
  if (!acq.acquired) {
    return {
      schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
      contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
      brain_id: receipt.brain_id,
      source_id: receipt.source_id,
      requested_revision: receipt.requested_revision,
      resolved_revision: receipt.resolved_revision,
      dry_run: false,
      refused: true,
      refusal_reason: 'replay_lease_busy',
      receipt_verdict: receipt.verdict,
      planned_actions: planned.map((a) => ({ ...a, status: 'refused' })),
      executed_count: 0,
      skipped_already_applied_count: 0,
    };
  }

  let executedCount = 0;
  let skippedCount = 0;
  let refusedAny = false;
  let refusalReason: string | null = null;
  const results: ReplayEffectAction[] = [];

  try {
    const pathEntryByPath = new Map(receipt.paths.map((p) => [p.path, p]));
    for (const action of planned) {
      const targetEntry = action.path ? pathEntryByPath.get(action.path) : undefined;
      const targetPageId = parseNumericPageId(targetEntry?.page_id ?? null);
      const canQueueProjection =
        action.effect === 'index' &&
        action.path !== null &&
        action.path.length > 0 &&
        targetEntry !== undefined &&
        targetPageId !== null &&
        targetEntry.status !== 'deleted' &&
        targetEntry.status !== 'held' &&
        targetEntry.status !== 'skipped' &&
        targetEntry.status !== 'absent';
      if (!opts.executor && !canQueueProjection) {
        refusedAny = true;
        refusalReason = refusalReason ?? 'live_replay_executor_required';
        results.push({ ...action, status: 'refused' });
        continue;
      }
      if (readingsUnchecked && req.paths?.length && action.path !== null && FILE_NAME.test(action.path)) {
        refusedAny = true;
        refusalReason = refusalReason ?? 'path_unchecked_use_slug';
        results.push({ ...action, status: 'refused' });
        continue;
      }
      const page = action.path === null ? null : pages.get(action.path);
      if (page === undefined) {
        refusedAny = true;
        refusalReason = refusalReason ?? 'replay_page_missing';
        results.push({ ...action, status: 'refused' });
        continue;
      }

      const outcome = await ckpt.runIdempotentEffect({
        checkpointKey: ckptKey,
        effectKey: action.effect_key,
        lease: acq.handle,
        run: (tx) =>
          withDerivedLinkLockTimeout(tx, REPLAY_LOCK_TIMEOUT_MS, async () => {
            // The job row is the only lock replay waits for, so it comes before the source and page: purge recovery holds a
            // job while it updates the source, and would deadlock with a replay that share-locked the source and waited for the job.
            const queued = opts.executor ? true : await queueReplayProjectionJobTxSql(tx, receipt.source_id, targetPageId!, 'replay_revision_effects');
            const current = queued && await lockReplayTargetTxSql(tx, {
              sourceId: receipt.source_id,
              sourceIncarnation: receipt.source_incarnation,
              lastCommit: receipt.checkpoint_coverage.git_published_rev,
              page,
              requestedPath: req.paths?.length ? action.path : null,
              otherReading: action.path === null ? null : (otherReadings.get(action.path) ?? null),
            });
            if (!current) throw new ReplayTargetChangedError();
            if (opts.executor) await opts.executor(action, tx);
          }),
      }).catch((err: unknown) => {
        if (err instanceof ReplayTargetChangedError || err instanceof DerivedLinkLockBusyError) return null;
        throw err;
      });
      if (outcome === null) {
        refusedAny = true;
        refusalReason = refusalReason ?? 'replay_target_changed_or_busy';
        results.push({ ...action, status: 'refused' });
      } else if (outcome.alreadyCommitted) {
        skippedCount += 1;
        results.push({ ...action, status: 'skipped_already_applied' });
      } else {
        executedCount += 1;
        results.push({ ...action, status: 'executed' });
      }
    }
    if (!refusedAny) {
      await ckpt.markComplete(ckptKey, acq.handle, {
        executed_count: executedCount,
        skipped_already_applied_count: skippedCount,
      });
    }
  } finally {
    await leaseMgr.release(acq.handle);
  }

  return {
    schema_version: REVISION_RECEIPT_SCHEMA_VERSION,
    contract_revision: REVISION_RECEIPT_CONTRACT_REVISION,
    brain_id: receipt.brain_id,
    source_id: receipt.source_id,
    requested_revision: receipt.requested_revision,
    resolved_revision: receipt.resolved_revision,
    dry_run: false,
    refused: refusedAny,
    refusal_reason: refusedAny ? (refusalReason ?? 'live_replay_executor_required') : null,
    receipt_verdict: receipt.verdict,
    planned_actions: results,
    executed_count: executedCount,
    skipped_already_applied_count: skippedCount,
  };
}
