import type { BrainEngine } from '../engine.ts';
import { chargeConflictReprepare } from '../engine-sql/conflict-reprepare.ts';
import { readFix } from '../ops/op-fix.ts';
import { completeWrite, getWriteRequestById, lockCounters, releaseUnpublishedClaim } from './journal.ts';
import { principalKey, requestPrincipal, type WriteRequest } from './model.ts';
import { isRevisionlessSectionEdit } from './page-edit.ts';
import { declareDurablePersistence } from './protocol.ts';
import { withAttempt, type PublicationFailure, type PublicationFailureDetail, type PublicationStage } from './publication-failure.ts';

export const MAX_CONFLICT_REPREPARE_ATTEMPTS = 5;
export const CONFLICT_REPREPARE_ATTEMPTS_KEY = 'conflict_reprepare_attempts';
export const CONFLICT_REPREPARE_PENDING_ORIGIN = 'conflict_reprepare_pending';
export const CONFLICT_REPREPARE_EXHAUSTED_ORIGIN = 'conflict_reprepare_exhausted';
const EXHAUSTED = CONFLICT_REPREPARE_EXHAUSTED_ORIGIN;

export function isConflictReprepareCapped(row: WriteRequest, failure: { code?: string }): boolean {
  return row.operation === 'edit_page' && isRevisionlessSectionEdit(row.intent) && failure.code === 'revision_conflict';
}

export function isPendingConflictReprepare(failure?: PublicationFailure): boolean {
  return (failure?.detail as { origin?: unknown } | undefined)?.origin === CONFLICT_REPREPARE_PENDING_ORIGIN;
}

export function currentConflictReprepareAttempts(row: WriteRequest): number {
  return Number(row.intent?.[CONFLICT_REPREPARE_ATTEMPTS_KEY] ?? 0);
}

export function conflictReprepareBackoffMs(attempt: number): number {
  const base = Math.min(500, 25 * 2 ** Math.max(0, attempt - 1));
  return Math.max(10, Math.min(500, Math.round(base * (0.75 + Math.random() * 0.5))));
}

export function conflictReprepareDueMs(row: WriteRequest, fallbackMs: number): number {
  const due = row.next_attempt_at == null ? NaN : new Date(row.next_attempt_at).getTime();
  return Number.isFinite(due) ? Math.max(0, due - Date.now()) : fallbackMs;
}

export function conflictReprepareExhaustedFailure(row: WriteRequest, attempts: number, limit: number, retryAfterMs: number): PublicationFailure {
  return {
    code: 'revision_conflict',
    message: `edit_page.section: ${row.slug} (source_id: ${row.source_id}) changed during all ${attempts} attempts. Request ${row.request_id} was admitted but did not commit.`,
    detail: { origin: EXHAUSTED, attempts, limit, retry_after_ms: retryAfterMs } as unknown as PublicationFailureDetail,
  };
}

export async function releaseOrFailConflictReprepare(engine: BrainEngine, row: WriteRequest, stage: PublicationStage): Promise<WriteRequest> {
  const retryAfterMs = conflictReprepareBackoffMs(currentConflictReprepareAttempts(row) + 1);
  return engine.transaction(async tx => {
    await declareDurablePersistence(tx);
    await lockCounters(tx, ['brain', principalKey(requestPrincipal(row)), ...(row.worktree_id ? [`worktree:${row.worktree_id}`] : [])]);
    const charged = await chargeConflictReprepare(tx, row, retryAfterMs);
    if (!charged) return (await getWriteRequestById(tx, row.id))!;
    const attempts = currentConflictReprepareAttempts(charged);
    if (attempts >= MAX_CONFLICT_REPREPARE_ATTEMPTS) {
      const failure = conflictReprepareExhaustedFailure(charged, attempts, MAX_CONFLICT_REPREPARE_ATTEMPTS, retryAfterMs);
      return completeWrite(tx, row, 'conflict', {}, withAttempt(failure, stage, tx), charged);
    }
    await releaseUnpublishedClaim(tx, row, 'revision_changed_repreparing');
    return (await getWriteRequestById(tx, row.id))!;
  });
}

export function storedConflictReprepareExhausted(row: WriteRequest) {
  const detail = row.error_detail;
  if (detail?.origin !== EXHAUSTED) return undefined;
  const { attempts, limit, retry_after_ms } = detail;
  return {
    summary: { attempts: Number(attempts), limit: Number(limit), retry_after_ms: Number(retry_after_ms) },
    detail: `origin=${EXHAUSTED} operation=edit_page slug=${row.slug} source_id=${row.source_id} request_id=${row.request_id} attempt_count=${attempts} limit=${limit} retry_after_ms=${retry_after_ms}`,
    suggestion: `Reconcile request ${row.request_id} with get_write_request. If it did not commit, wait ${retry_after_ms} ms (retry_after_ms), then retry once with a new request_id.`,
    fix: readFix('Check the admitted write’s terminal receipt before submitting another section edit.',
      { argv: ['gbrain', 'write-request', '--', row.request_id], mcp: { tool: 'get_write_request', arguments: { request_id: row.request_id } } }),
    docs: 'docs/guides/write-refusals.md#edit_page',
    retryable: false,
  };
}
