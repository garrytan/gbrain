/**
 * GST-5715 Part 1C: owner-host pre-admission bounded probe & retryable wait for transient uncommitted local edits,
 * plus consumer fallback probe for writes admitted on non-owner hosts.
 *
 * - On the owner host (when `persistence.uncommitted_precheck` is ON and opt-in adoption does not claim the write):
 *   1. Fast-paths clean files immediately (zero extra Git spawns when file matches DB snapshot).
 *   2. Classifies mismatches with `classifyFileDrift`; only `uncommitted_local_edit` enters the bounded probe.
 *   3. Checks the durable 120 s dirty horizon (`dirty-horizon.ts`); once elapsed, degrades cleanly to non-retryable terminal refusal.
 *   4. Probes for up to `min(probe_ms, remainingWaitMs)` (default 2.5 s) in 250 ms steps; if the file becomes clean/committed,
 *      proceeds in the same call with zero error.
 *   5. Before throwing `markNotAdmitted` `retryable: true`, checks `(principal, request_id)` for any concurrent admission (Loop 3 #10).
 * - On the consumer (fallback when admitted on a non-owner host): probes once bounded by `min(probe_ms, remaining clock budget)`;
 *   if cleared, releases the unpublished claim to re-prepare; else falls through to terminal non-retryable `uncommitted_local_edit`.
 */
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { insideGitCheckout } from '../hardened-git.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { resolveSourceLocalFilePath } from '../markdown.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { OperationError, markNotAdmitted, opError } from '../ops/contract.ts';
import { gitDurabilityPolicy } from './git-durability-policy.ts';
import { hostIdFor } from './identity.ts';
import { getWriteRequest, getWriteRequestById, publicationGroupKey, releaseUnpublishedClaim } from './journal.ts';
import type { Principal, WriteRequest } from './model.ts';
import { getWorktreeBinding, type WorktreeBinding } from './ownership.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { readGitHold } from './sync-holds.ts';
import { writeSwitchOn } from './switches.ts';
import { adoptLocalEditsOn } from './local-edit-adoption.ts';
import { fileMatchesSnapshot, frontmatterDriftWrite } from './page-prepare.ts';
import { classifyFileDrift, inspectGitPathAsync, isExcludedPublicationGroup, readBoundedRegularFile } from './drift-classify.ts';
import { clearDirtyHorizon, readUncommittedMaxAgeMs, readUncommittedProbeMs, recordDirtyHorizon } from './dirty-horizon.ts';
import type { ClaimPhaseClock } from './claim-phase.ts';

const PRECHECK_EXCLUDED_OPS: ReadonlySet<string> = new Set([
  'delete_page', 'restore_page', 'revert_version', 'purge_deleted_pages', 'put_pages', 'fast_import_head',
]);
const ADOPTING_OPS: ReadonlySet<string> = new Set(['remember', 'capture', 'add_timeline_entry', 'append_page']);
const FRONTMATTER_PRESERVING_OPS: ReadonlySet<string> = new Set(['remember', 'capture', 'append_page', 'edit_page', 'add_timeline_entry']);
const DEFAULT_POLL_INTERVAL_MS = 250;

export interface UncommittedEditSignal {
  root: string;
  path: string;
  relPath: string;
  mtimeMs: number;
  headCommit: string;
  headBlob: string | null;
}

/** Test seams for deterministic timing without multi-second waits. */
export const uncommittedPrecheckSeams: {
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  beforeNotAdmittedThrow?: (input: { sourceId: string; requestId: string }) => void | Promise<void>;
} = {};

async function boundedSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (uncommittedPrecheckSeams.sleep) { await uncommittedPrecheckSeams.sleep(ms, signal); return; }
  await new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Builds the pre-admission retryable wait refusal (marked `not_admitted: true`, `retryable: true`, `fix.next: wait`). */
export function uncommittedWaitRefusal(input: {
  sourceId: string;
  slug: string;
  requestId: string;
  delayMs: number;
  remote: boolean;
}): OperationError {
  const delayMs = Math.max(250, Math.round(input.delayMs));
  const seconds = Math.max(1, Math.round(delayMs / 1000));
  const error = opError(
    'source_changed',
    `The canonical file of ${input.slug} in source ${input.sourceId} has an uncommitted local edit; nothing was admitted. Retry in about ${seconds} s.`,
    `Nothing was saved or admitted. Retry the same call with request_id ${input.requestId} after ${delayMs} ms (retry_after_ms=${delayMs}).`,
    {
      reason: 'uncommitted_local_edit',
      detail: `retry_after_ms=${delayMs}`,
      retryable: true,
      docs: 'docs/guides/write-refusals.md#uncommitted_local_edit',
      fix: {
        argv: ['gbrain', 'sources', 'writer', 'status', '--source', input.sourceId, '--json'],
        consent: [],
        actor: 'provider',
        requires_exclusive: false,
        why: `The canonical file of ${input.slug} has an uncommitted local edit that may be committed shortly. Nothing was admitted; retry the same call with request_id ${input.requestId} after ${delayMs} ms.`,
        docs: 'docs/guides/write-refusals.md#uncommitted_local_edit',
      },
    },
  );
  error.requestId = input.requestId;
  return markNotAdmitted(error);
}

export type PrecheckOutcome = { status: 'proceed' } | { status: 'prior'; prior: WriteRequest };

export interface PrecheckUncommittedInput {
  operation: string;
  sourceId: string;
  sourceIncarnation: string;
  slug: string;
  principal: Principal;
  requestId: string;
  snapshot: PageSnapshot | null;
  binding: WorktreeBinding | null;
  remote: boolean;
  expectedRevisionSet?: boolean;
  multiPageTargets?: boolean;
  grouped?: boolean;
  remainingWaitMs?: number;
  signal?: AbortSignal;
}

/**
 * Owner-host pre-admission probe and wait check, called right before `admitWrite`.
 * Returns `{ status: 'proceed' }` to continue admitting normally, `{ status: 'prior', prior }` if a concurrent
 * retry admitted `(principal, request_id)` during the probe, or throws `uncommittedWaitRefusal` (`not_admitted: true`).
 */
export async function precheckUncommittedLocalEdit(engine: BrainEngine, input: PrecheckUncommittedInput): Promise<PrecheckOutcome> {
  const enteredAt = Date.now();
  if (input.signal?.aborted || (input.remainingWaitMs !== undefined && input.remainingWaitMs <= 0)) return { status: 'proceed' };
  if (lacksRawSql(engine) || PRECHECK_EXCLUDED_OPS.has(input.operation) || input.multiPageTargets === true) return { status: 'proceed' };
  const { binding, snapshot } = input;
  if (!binding?.worktree_id || !binding.local_path || binding.owner_host_id !== hostIdFor(engine)) return { status: 'proceed' };
  if (!snapshot || snapshot.page.deleted_at || !snapshot.page.source_path || isSegmentedPage(snapshot.page)) return { status: 'proceed' };
  // silent-read-ok: switch fallback defaults off
  if (!await writeSwitchOn(engine, 'uncommitted_precheck').catch(err => { rethrowCapabilityRefusal(err); return false; })) return { status: 'proceed' };
  // When opt-in local-edit adoption is enabled for this source + operation, let the consumer adopt instead of waiting pre-admission.
  // Grouped writes (batch:*, maintenance:*) cannot adopt at the consumer, so they still probe before admission.
  if (!input.grouped && ADOPTING_OPS.has(input.operation) && await adoptLocalEditsOn(engine, input.sourceId)) return { status: 'proceed' };
  if (!insideGitCheckout(binding.local_path) || (binding.canonical_git !== true && !(await gitDurabilityPolicy(binding, binding.local_path)).durable)) return { status: 'proceed' };

  const probeCapMs = await readUncommittedProbeMs(engine);
  const callerAbsDeadline = input.remainingWaitMs !== undefined ? enteredAt + input.remainingWaitMs : null;
  const budgetMs = input.remainingWaitMs !== undefined ? Math.min(probeCapMs, Math.max(0, input.remainingWaitMs)) : probeCapMs;
  const pollMs = uncommittedPrecheckSeams.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = callerAbsDeadline !== null ? Math.min(enteredAt + budgetMs, callerAbsDeadline) : enteredAt + budgetMs;
  const hardAbsDeadline = probeCapMs > 0
    ? deadline
    : (callerAbsDeadline !== null ? Math.min(enteredAt + 1_000, callerAbsDeadline) : enteredAt + 1_000);
  if (hardAbsDeadline <= Date.now()) return { status: 'proceed' };

  const root = join(binding.local_path, binding.relative_path);
  const mode = await scannerSlugRootMode(engine, input.sourceId, root);
  const path = resolveSourceLocalFilePath(root, snapshot.page.source_path, input.slug, mode);
  if (!path || !existsSync(path) || !isWriteTargetContained(path, root)) return { status: 'proceed' };
  const relPath = relative(root, path).split(sep).join('/');

  const remainingHardMs = hardAbsDeadline - Date.now();
  if (remainingHardMs <= 0) return { status: 'proceed' };
  // Single absolute deadline + abort controller bounding setup, initial Git classification, and the poll loop.
  const budgetCtrl = new AbortController();
  const onParentAbort = () => budgetCtrl.abort(input.signal?.reason);
  input.signal?.addEventListener('abort', onParentAbort, { once: true });
  const budgetTimer = setTimeout(() => budgetCtrl.abort(new Error('uncommitted_precheck_budget')), remainingHardMs);
  budgetTimer.unref?.();

  try {
    // Phase 1: initial read, clean fast-path, and drift classification bounded by the single deadline.
    let initialMtimeMs: number;
    let activePack: Awaited<ReturnType<typeof loadActivePackForEngine>> extends infer P ? P extends { manifest?: infer M } ? M : undefined : undefined;
    let verdict: Awaited<ReturnType<typeof classifyFileDrift>>;
    try {
      const initialFile = await readBoundedRegularFile(root, path, PAGE_MAX_BYTES, budgetCtrl.signal);
      if (!initialFile.ok) return { status: 'proceed' };
      initialMtimeMs = initialFile.mtimeMs;
      // silent-read-ok: missing schema pack falls back to untyped markdown match
      const pack = await loadActivePackForEngine(engine, { remote: input.remote, sourceId: input.sourceId }).catch(err => { rethrowCapabilityRefusal(err); return null; });
      activePack = pack?.manifest as typeof activePack;
      if (await fileMatchesSnapshot(engine, input.slug, initialFile.text, snapshot, snapshot.page.source_path, activePack)) {
        await clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath })
          .catch(err => { rethrowCapabilityRefusal(err); });
        return { status: 'proceed' };
      }
      if (await readGitHold(engine, input.sourceId, input.sourceIncarnation, relPath)) return { status: 'proceed' };

      verdict = await classifyFileDrift(engine, {
        sourceId: input.sourceId, sourceIncarnation: input.sourceIncarnation, worktreeId: binding.worktree_id, binding,
        root, path, slug: input.slug, operation: input.operation, snapshot,
        expectedRevisionSet: input.expectedRevisionSet, multiPageTargets: input.multiPageTargets,
        fastImportEnabled: false, activePack,
        frontmatterSpliceCandidate: FRONTMATTER_PRESERVING_OPS.has(input.operation)
          ? async () => (await frontmatterDriftWrite(engine, input.slug, initialFile.text, snapshot, null, activePack)) !== null
          : undefined,
        signal: budgetCtrl.signal,
      });
    } catch (err) {
      // Budget expiry during inconclusive initial classification yields safely to normal admission.
      if (budgetCtrl.signal.aborted && !input.signal?.aborted) return { status: 'proceed' };
      throw err;
    }
    if (verdict.kind !== 'uncommitted_local_edit') {
      if (verdict.kind === 'sync_lag_file_ahead' || verdict.kind === 'pending_import' || verdict.kind === 'frontmatter_only_drift') {
        await clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath })
          .catch(err => { rethrowCapabilityRefusal(err); });
      }
      return { status: 'proceed' };
    }

    // Phase 2: dirty verdict confirmed. Record horizon and poll until deadline; budget expiry exits polling
    // and continues into Phase 3 so the retryable not_admitted refusal is NEVER swallowed!
    const now = () => uncommittedPrecheckSeams.now?.() ?? Date.now();
    const maxAgeMs = await readUncommittedMaxAgeMs(engine);
    const firstHorizon = await recordDirtyHorizon(engine, {
      sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath: verdict.relPath,
      mtimeMs: verdict.mtimeMs, maxAgeMs, nowMs: now(),
    });
    if (!firstHorizon.withinHorizon) return { status: 'proceed' };

    let latestMtime = initialMtimeMs;
    try {
      while (Date.now() < deadline && !budgetCtrl.signal.aborted) {
        await boundedSleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), budgetCtrl.signal);
        if (budgetCtrl.signal.aborted) break;
        const current = await readBoundedRegularFile(root, path, PAGE_MAX_BYTES, budgetCtrl.signal);
        if (!current.ok) {
          if (current.reason === 'aborted' && budgetCtrl.signal.aborted && !input.signal?.aborted) break;
          return { status: 'proceed' };
        }
        latestMtime = current.mtimeMs;
        if (await fileMatchesSnapshot(engine, input.slug, current.text, snapshot, snapshot.page.source_path, activePack)) {
          await clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath, expectedFirstDirtyAt: firstHorizon.firstDirtyAtIso })
            .catch(err => { rethrowCapabilityRefusal(err); });
          return { status: 'proceed' };
        }
        const inspected = await inspectGitPathAsync(root, relPath, current.bytes, current.localExec, budgetCtrl.signal);
        if (inspected.kind === 'clean_committed') {
          await clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath, expectedFirstDirtyAt: firstHorizon.firstDirtyAtIso })
            .catch(err => { rethrowCapabilityRefusal(err); });
          return { status: 'proceed' };
        }
        if (inspected.kind !== 'dirty_unstaged' && inspected.kind !== 'dirty_staged_equal') {
          return { status: 'proceed' };
        }
      }
    } catch (err) {
      if (!(budgetCtrl.signal.aborted && !input.signal?.aborted)) throw err;
    }
    if (input.signal?.aborted) return { status: 'proceed' };

    // Phase 3: probe budget elapsed while file remained dirty — reconcile concurrent admission and throw retryable refusal.
    await uncommittedPrecheckSeams.beforeNotAdmittedThrow?.({ sourceId: input.sourceId, requestId: input.requestId });
    // Loop 3 #10 + outside-voice#1: if a concurrent call already admitted (principal, request_id), return proceed
    // so normal admitWrite validates intent digest, acting-for, and stored authority (returning the receipt or idempotency_conflict).
    const prior = await getWriteRequest(engine, input.principal, input.requestId);
    if (prior) return { status: 'proceed' };

    const postHorizon = await recordDirtyHorizon(engine, {
      sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath,
      mtimeMs: latestMtime, maxAgeMs, nowMs: now(),
    });
    if (!postHorizon.withinHorizon) return { status: 'proceed' };
    throw uncommittedWaitRefusal({ sourceId: input.sourceId, slug: input.slug, requestId: input.requestId, delayMs: postHorizon.retryAfterMs, remote: input.remote });
  } finally {
    clearTimeout(budgetTimer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Consumer fallback probe invoked from `coordinator.ts:finishUnpublishedFailure` when an already-admitted write
 * (e.g. submitted through a non-owner host) hits `uncommitted_local_edit` at preparation.
 * Probes once (bounded by `min(probe_ms, remaining clock budget)`); if cleared/committed, releases the unpublished
 * claim so re-preparation proceeds. Otherwise returns null so the request finishes as terminal non-retryable `conflict`.
 */
export async function probeUncommittedAtConsumer(
  engine: BrainEngine,
  row: WriteRequest,
  error: unknown,
  clock?: ClaimPhaseClock,
): Promise<{ released: WriteRequest } | { claimLost: WriteRequest } | null> {
  const edit = (error as { uncommittedEdit?: UncommittedEditSignal } | null)?.uncommittedEdit;
  if (!edit || !(error instanceof OperationError) || error.code !== 'source_changed' || error.reason !== 'uncommitted_local_edit'
    || (row.target_kind ?? 'page') !== 'page' || !row.worktree_id || row.intent?.uncommitted_probe_attempted
    || isExcludedPublicationGroup(publicationGroupKey(row)) || lacksRawSql(engine)
    // silent-read-ok: switch fallback defaults off
    || !await writeSwitchOn(engine, 'uncommitted_precheck').catch(err => { rethrowCapabilityRefusal(err); return false; })) {
    return null;
  }
  const binding = await getWorktreeBinding(engine, row.source_id);
  if (!binding?.local_path || !insideGitCheckout(binding.local_path)) return null;
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
  if (!snapshot || snapshot.page.deleted_at || !snapshot.page.source_path) return null;
  const initialFile = await readBoundedRegularFile(edit.root, edit.path, PAGE_MAX_BYTES, clock?.signal);
  if (!initialFile.ok) return null;

  const now = () => uncommittedPrecheckSeams.now?.() ?? Date.now();
  const maxAgeMs = await readUncommittedMaxAgeMs(engine);
  const horizon = await recordDirtyHorizon(engine, {
    sourceId: row.source_id, incarnation: row.source_incarnation, relPath: edit.relPath,
    mtimeMs: initialFile.mtimeMs, maxAgeMs, nowMs: now(),
  });
  if (!horizon.withinHorizon) return null;

  const probeCapMs = await readUncommittedProbeMs(engine);
  const clockBudgetMs = clock?.deadlineAt !== undefined ? Math.max(0, clock.deadlineAt - Date.now() - 250) : probeCapMs;
  const budgetMs = Math.min(probeCapMs, clockBudgetMs);
  const pollMs = uncommittedPrecheckSeams.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + budgetMs;
  // silent-read-ok: missing schema pack falls back to untyped markdown match
  const pack = await loadActivePackForEngine(engine, { remote: row.authority.remote, sourceId: row.source_id }).catch(err => { rethrowCapabilityRefusal(err); return null; });

  let cleared = false;
  while (Date.now() < deadline && !clock?.signal?.aborted) {
    await boundedSleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), clock?.signal);
    if (clock?.signal?.aborted) break;
    const current = await readBoundedRegularFile(edit.root, edit.path, PAGE_MAX_BYTES, clock?.signal);
    if (!current.ok) break;
    if (await fileMatchesSnapshot(engine, row.slug, current.text, snapshot, snapshot.page.source_path, pack?.manifest)) {
      cleared = true;
      break;
    }
    const inspected = await inspectGitPathAsync(edit.root, edit.relPath, current.bytes, current.localExec, clock?.signal);
    if (inspected.kind === 'clean_committed') {
      cleared = true;
      break;
    }
    if (inspected.kind !== 'dirty_unstaged' && inspected.kind !== 'dirty_staged_equal') break;
  }
  if (!cleared) return null;

  void clearDirtyHorizon(engine, { sourceId: row.source_id, incarnation: row.source_incarnation, relPath: edit.relPath }).catch(() => undefined);
  return stampIntentAndReleaseClaim(engine, row, { uncommitted_probe_attempted: true }, 'uncommitted_edit_cleared');
}

export async function stampIntentAndReleaseClaim(
  engine: BrainEngine,
  row: WriteRequest,
  patch: Record<string, unknown>,
  reason: string,
): Promise<{ released: WriteRequest } | { claimLost: WriteRequest }> {
  const kept = await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    const [held] = await tx.executeRaw(
      `UPDATE persistence_requests SET intent=intent||$3::text::jsonb
       WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running' RETURNING id`,
      [row.id, row.execution_token, JSON.stringify(patch)],
    );
    if (held) await releaseUnpublishedClaim(tx, row, reason);
    return !!held;
  });
  const current = (await getWriteRequestById(engine, row.id))!;
  return kept ? { released: current } : { claimLost: current };
}
