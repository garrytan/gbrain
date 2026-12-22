/**
 * Pure domain helpers for engineering-episodes source-removal safeguards:
 * operator impact formatting, typed refusal errors with actionable remedies,
 * FK-violation classification, and RAII cleanup-claim lifecycle management.
 *
 * Contains NO direct SQL — all database access lives in
 * `src/core/engine-sql/episode-removal.ts`.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import {
  claimSourceCleanup,
  inspectSourceEpisodeEnrollments,
  releaseSourceCleanupClaim,
  verifyAndRenewSourceCleanupClaimInTx,
  type SourceCleanupClaim,
  type SourceCleanupOperation,
  type SourceEpisodeEnrollment,
} from '../engine-sql/episode-removal.ts';

export interface ActiveCleanupClaimRef {
  sourceIncarnation: string;
  claimId: string;
}

function previewCommandString(sourceId: string, project: string | null): string {
  return project
    ? `gbrain episodes purge --source ${sourceId} --project ${project} --preview --json`
    : 'gbrain episodes status --json';
}

export function episodePurgePreviewFix(sourceId: string, project: string | null): Action {
  if (project) {
    return readFix(
      `Previews the scoped episode purge for source '${sourceId}' project '${project}' and returns a short-lived confirmation token, read-only.`,
      { argv: ['gbrain', 'episodes', 'purge', '--source', sourceId, '--project', project, '--preview', '--json'] },
    );
  }
  return readFix(
    `Shows active episode enrollments and partition details for source '${sourceId}', read-only.`,
    { argv: ['gbrain', 'episodes', 'status', '--json'] },
  );
}

export function episodeRemedyCommand(sourceId: string, enrollments: readonly SourceEpisodeEnrollment[]): string {
  return previewCommandString(sourceId, enrollments[0]?.project ?? null);
}

function describeEnrollment(e: SourceEpisodeEnrollment): string {
  const scope = [
    e.project ? `project=${e.project}` : null,
    e.tenant ? `tenant=${e.tenant}` : null,
    e.room ? `room=${e.room}` : null,
    e.mode ? `mode=${e.mode}` : null,
    `epoch=${e.epoch}`,
  ].filter(Boolean).join(', ');
  return scope;
}

/**
 * Operator-facing preview lines rendered outside the impact box in
 * `formatImpact` when a source has active episode enrollments.
 */
export function formatEpisodeImpactLines(sourceId: string, enrollments: readonly SourceEpisodeEnrollment[]): string[] {
  if (enrollments.length === 0) return [];
  const lines: string[] = [
    `⚠️  ${enrollments.length} episode enrollment(s) reference this source — source removal is`,
    '   blocked (FK RESTRICT) until an explicit confirmed episode purge releases the binding:',
  ];
  for (const e of enrollments) {
    lines.push(`   - ${describeEnrollment(e)}`);
    lines.push(`     Preview purge: ${previewCommandString(sourceId, e.project)}`);
  }
  lines.push('   Confirm with the printed token only after explicit approval, then retry source removal.');
  lines.push('');
  return lines;
}

/**
 * Full CLI refusal block printed when `sources remove` or `sources purge <id>`
 * is blocked by active episode enrollments.
 */
export function formatEpisodeEnrollmentBlock(sourceId: string, enrollments: readonly SourceEpisodeEnrollment[]): string {
  const lines: string[] = [
    '',
    `Cannot delete source "${sourceId}": ${enrollments.length} active episode enrollment(s) reference this source`,
    '(episode_enrollments.source_incarnation is ON DELETE RESTRICT — nothing was removed and no files were touched).',
    '',
  ];
  for (const e of enrollments) {
    lines.push(`  - ${describeEnrollment(e)}`);
  }
  lines.push('');
  lines.push('Release the episode binding first via a confirmed partition purge, then retry:');
  for (const e of enrollments) {
    lines.push(`  1. ${previewCommandString(sourceId, e.project)}`);
    if (e.project) {
      lines.push(`  2. After explicit approval, run: gbrain episodes purge --source ${sourceId} --project ${e.project} --confirm <TOKEN> --json`);
    }
  }
  lines.push(`  3. Retry: gbrain sources remove ${sourceId} --confirm-destructive`);
  lines.push('');
  return lines.join('\n');
}

/**
 * Typed refusal raised whenever removal, purge, or expired-archive cleanup
 * encounters an active episode enrollment on the target source incarnation.
 */
export function episodeEnrolledError(
  sourceId: string,
  enrollments: readonly SourceEpisodeEnrollment[],
  opts: { operation?: string } = {},
): OperationError {
  const primary = enrollments[0];
  const cmd = previewCommandString(sourceId, primary?.project ?? null);
  const details = enrollments.map(describeEnrollment).join('; ');
  const op = opts.operation ?? 'remove';
  return opError(
    'source_referenced',
    `Cannot ${op} source '${sourceId}': active episode enrollment(s) still reference this source (${details || 'episode_enrollments'}).`,
    `Nothing was removed and no files were touched. Release the episode binding first by previewing a scoped purge (${cmd}), confirming the printed token only with explicit user approval, and then retrying source removal.`,
    {
      reason: 'episode_enrollment_active',
      fix: episodePurgePreviewFix(sourceId, primary?.project ?? null),
    },
  );
}

/**
 * Typed refusal raised when another active source cleanup claim holds the
 * target incarnation (or when `enable` races an active cleanup).
 */
export function episodeCleanupBusyError(
  sourceId: string,
  claim: SourceCleanupClaim,
): OperationError {
  return opError(
    'episodes_busy',
    `Source '${sourceId}' already has an active ${claim.operation} cleanup claim (${claim.holder}, expires ${claim.expiresAt}).`,
    `Nothing was changed and no files were touched. Wait a moment for the active cleanup to finish (or for its lease to expire at ${claim.expiresAt}), inspect source status, then retry once.`,
    {
      reason: 'episode_source_cleanup_busy',
      fix: readFix('Lists registered sources and their status, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }),
    },
  );
}

/**
 * Typed refusal raised when a remover's durable cleanup claim expired and was
 * reaped or superseded before the final DELETE transaction committed.
 */
export function episodeCleanupClaimLostError(sourceId: string): OperationError {
  return opError(
    'source_changed',
    `Source '${sourceId}' cleanup claim expired or was superseded before deletion committed, so nothing was deleted.`,
    `Inspect source '${sourceId}' with gbrain sources list --json and gbrain episodes status --json to verify whether an episode enrollment or another cleanup took over before retrying.`,
    {
      reason: 'episode_cleanup_claim_lost',
      fix: readFix('Lists registered sources, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }),
    },
  );
}

/**
 * Detects whether a SQLSTATE 23503 foreign_key_violation came from the
 * `episode_enrollments` ON DELETE RESTRICT constraint.
 */
export function isEpisodeEnrollmentFkViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  if (String(e.code ?? '') !== '23503') return false;
  const hay = [e.table, e.table_name, e.constraint, e.constraint_name, e.detail, e.message]
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
  return hay.includes('episode_enrollments');
}

/**
 * Checks whether a source is blocked by episode enrollments for CLI `remove` /
 * `purge <id>` pre-checks and returns the formatted refusal text or null.
 */
export async function episodeBlockMessageForCli(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
): Promise<string | null> {
  const enrollments = await inspectSourceEpisodeEnrollments(engine, sourceId);
  return enrollments.length > 0 ? formatEpisodeEnrollmentBlock(sourceId, enrollments) : null;
}

/**
 * Classifies a removal failure for CLI `sources remove` / `sources purge <id>`
 * when an episode enrollment or busy cleanup claim raced in after the pre-check.
 * Returns the formatted stderr message to print before exit(5), or null.
 */
export async function episodeRemovalFailureMessageForCli(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  err: unknown,
): Promise<string | null> {
  if (err instanceof OperationError && err.reason === 'episode_enrollment_active') {
    const raced = await inspectSourceEpisodeEnrollments(engine, sourceId);
    return raced.length > 0 ? formatEpisodeEnrollmentBlock(sourceId, raced) : `${err.message}\n${err.suggestion}`;
  }
  if (err instanceof OperationError && err.code === 'episodes_busy') {
    return `${err.message}\n${err.suggestion}`;
  }
  if (isEpisodeEnrollmentFkViolation(err)) {
    const raced = await inspectSourceEpisodeEnrollments(engine, sourceId);
    if (raced.length > 0) return formatEpisodeEnrollmentBlock(sourceId, raced);
    return `Cannot delete source "${sourceId}": active episode enrollment(s) still reference this source. Inspect with gbrain episodes status --json and purge episodes before retrying.`;
  }
  return null;
}

/**
 * Verifies inside a transaction that a previously acquired durable cleanup
 * claim is still held and no episode enrollment raced in. Throws a typed
 * OperationError on enrollment or lost claim.
 */
export async function assertSourceCleanupClaimInTx(
  tx: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  claim: ActiveCleanupClaimRef | null | undefined,
): Promise<void> {
  if (!claim) {
    const enrollments = await inspectSourceEpisodeEnrollments(tx, sourceId);
    if (enrollments.length > 0) throw episodeEnrolledError(sourceId, enrollments);
    return;
  }
  const verified = await verifyAndRenewSourceCleanupClaimInTx(tx, {
    sourceId,
    sourceIncarnation: claim.sourceIncarnation,
    claimId: claim.claimId,
  });
  if (verified.status === 'enrolled') throw episodeEnrolledError(sourceId, [verified.enrollment]);
  if (verified.status === 'claim_lost') throw episodeCleanupClaimLostError(sourceId);
}

export interface WithCleanupClaimOpts {
  sourceId: string;
  operation: SourceCleanupOperation;
  holder: string;
  claimId?: string;
  expectedIncarnation?: string;
  expiredArchiveOnly?: boolean;
  existingClaim?: ActiveCleanupClaimRef | null;
  ttlMs?: number;
}

/**
 * Acquires a durable source-cleanup claim before running `work`, refuses
 * immediately on enrollment or busy contention before any file or page mutation,
 * and releases the claim in `finally` if the source was not deleted.
 */
export async function withSourceCleanupClaim<T>(
  engine: Pick<BrainEngine, 'executeRaw'> & Partial<Pick<BrainEngine, 'transaction'>>,
  opts: WithCleanupClaimOpts,
  work: (claim: ActiveCleanupClaimRef | null) => Promise<T>,
  onSkip?: (reason: 'not_found' | 'not_expired') => T,
): Promise<T> {
  if (opts.existingClaim) return work(opts.existingClaim);
  const claimId = opts.claimId ?? randomUUID();
  const acquired = await claimSourceCleanup(engine, {
    sourceId: opts.sourceId,
    claimId,
    operation: opts.operation,
    holder: opts.holder,
    expectedIncarnation: opts.expectedIncarnation,
    expiredArchiveOnly: opts.expiredArchiveOnly,
    ttlMs: opts.ttlMs,
  });
  if (acquired.status === 'enrolled') {
    throw episodeEnrolledError(opts.sourceId, [acquired.enrollment], { operation: opts.operation });
  }
  if (acquired.status === 'busy') {
    throw episodeCleanupBusyError(opts.sourceId, acquired.activeClaim);
  }
  if (acquired.status === 'source_changed') {
    throw opError(
      'source_changed',
      `Source '${opts.sourceId}' was replaced before ${opts.operation} began.`,
      `Inspect current source state with gbrain sources list --json before retrying.`,
      { fix: readFix('Lists registered sources, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }) },
    );
  }
  if (acquired.status === 'not_found' || acquired.status === 'not_expired') {
    if (onSkip) return onSkip(acquired.status);
    return work(null);
  }
  if (acquired.status === 'schema_absent') {
    return work(null);
  }
  const ref: ActiveCleanupClaimRef = {
    sourceIncarnation: acquired.claim.sourceIncarnation,
    claimId: acquired.claim.claimId,
  };
  try {
    return await work(ref);
  } finally {
    await releaseSourceCleanupClaim(engine, ref).catch(() => {});
  }
}
