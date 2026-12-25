/**
 * #6712 PR 4b (design v3.2 §9): `sync status --json`'s live `convergence` block and the pass's status reason, read from
 * the pass row (one primary-key read) plus the withheld-delete record, the holds the status already read and
 * `sync.admission`'s status. Additive: no other status field changes meaning. A source with no pass row yet (or a
 * company-brain source) keeps PR 4a's shadow under `--detail`.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import type { SyncAdmissionStatus } from './sync-admission.ts';
import { digest } from './digest.ts';
import { EVERY_PASS_RESCREEN_CODES, fileDriftSide, GIT_HOLD_OP, holdRescreenDue, movedPagesPreviewArgv, outOfAttemptsHold, type GitHoldRecord } from './sync-holds.ts';
import { HOLD_ATTEMPTS_NEEDS_HUMAN } from './sync-fault-class.ts';
import { readDeletesWithheld, type DeletesWithheld } from './sync-markers.ts';
import { ABANDONED_QUIET_MS, ABANDONED_REPORT_STREAK, MANAGED_SYNC_PASS_OP, NOT_CONVERGED_REPORT_STREAK, passHealth, passReadClock, transientEnding, type PassRoundSummary,
  type PassRow } from './sync-pass-row.ts';

/**
 * #7614: the sources whose pass row is still the open one a reader saw (same last write, still `open`, source not
 * archived). A reader that saw an open row and then no live drain lease reads it interrupted only through this: a pass
 * that ended and released its lease between the two reads changed its row, so it is not reported killed.
 */
export async function openPassRowsStill(engine: Pick<BrainEngine, 'executeRaw'>, seen: ReadonlyArray<{ source_id: string; row: PassRow }>): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ source_id: string; updated_at: Date | string; outcome: string | null }>(`SELECT s.id AS source_id, c.updated_at,
    c.completed_keys->0->'telemetry'->>'outcome' AS outcome FROM sources s JOIN op_checkpoints c ON c.op=$1 AND c.fingerprint=s.id||':'||s.incarnation::text
    WHERE s.id=ANY($2::text[]) AND s.archived IS NOT TRUE`, [MANAGED_SYNC_PASS_OP, seen.map(entry => entry.source_id)]);
  const at = new Map(seen.map(entry => [entry.source_id, entry.row.updated_at]));
  return new Set(rows.filter(row => row.outcome === 'open' && new Date(row.updated_at).toISOString() === at.get(row.source_id)).map(row => row.source_id));
}

export interface PassConvergence {
  schema: 'convergence/1'; dry_run: false; source_id: string;
  /**
   * `target` is the commit the newest pass pinned (its telemetry), not a converged state. #7243: `converged_target` is the
   * commit the stored converged obligation records (the last stamp), null while no stamp backs one (a stuck source that never converged).
   */
  pass_id: string; kind: string; outcome: string; stop_reason: string | null; target: string; converged_target: string | null; converged_at: string | null;
  round: number; candidates: number; settled: number; remaining: number; eta_seconds: null; eta_reason: 'pass_round_local';
  counts: Record<string, number>;
  decisions: { both: number; unknown: number; deleted: number };
  db_ahead: PassRoundSummary['db_ahead']; full_skipped_db_ahead: number;
  legacy_unverified: number; legacy_pageless: number;
  keep_db_admitted: number; keep_db_pending: number;
  deletes_withheld: ({ count: number; ratio: number; set_hash: string; samples: string[] } & Pick<DeletesWithheld, 'trip' | 'moved'>) | null;
  classes: Record<string, { count: number; action: 'none' | 'owner' | 'repair' }>;
  settle_mismatch: string[];
  episode: { full_id: string | null; opened_at: string; inherited: { noEmbed: boolean; noExtract: boolean; noSchemaPack: boolean; from: string }; selection_fp: string | null;
    reserved_usd: number | null; approved_usd: number | null } | null;
  admission: SyncAdmissionStatus;
  not_converged_streak: number;
  duration_ms: number | null; timings_ms: Record<string, number>; last_full_at: string | null;
  /**
   * GST-3534: the commits the newest pass's rounds read and how many rounds read `I⋈P` whole or patched the previous read (null for
   * a pass written before them).
   */
  levels: { heads: number; whole: number; patched: number } | null;
  /** GST-3534: the newest stamp named `commit`, older than the HEAD it saw (`head_seen`), so the next sync owes the newer commits; else null. */
  stamped_behind: { commit: string; head_seen: string } | null;
  /** Files an older parser read that the newest pass read again after its stamp, or left to the next ones; null when it had none waiting. */
  reread: { done: number; left: number } | null;
}

/** The live block of one source's pass row (design §9's field table). `holds` are the incarnation's holds the status read. */
export async function passConvergence(engine: Pick<BrainEngine, 'executeRaw'>, input: { sourceId: string; incarnation: string; row: PassRow; holds: readonly GitHoldRecord[];
  admission: SyncAdmissionStatus; withheld?: DeletesWithheld | null }): Promise<PassConvergence> {
  const { telemetry: t, obligations: o } = input.row.value;
  const withheld = input.withheld !== undefined ? input.withheld : await readDeletesWithheld(engine, input.sourceId, input.incarnation);
  const decisions = { both: 0, unknown: 0, deleted: 0 };
  for (const hold of input.holds) if (hold.code === 'file_drift') { const side = fileDriftSide(hold.meta); if (side) decisions[side]++; }
  const summary = t.summary ?? { db_ahead: { pending: 0, db_only: 0, unproven: 0, by_prefix: {} }, full_skipped_db_ahead: 0, legacy_unverified: 0, legacy_pageless: 0 };
  const episode = o.episode;
  return { schema: 'convergence/1', dry_run: false, source_id: input.sourceId, pass_id: t.pass_id, kind: t.kind, outcome: t.outcome, stop_reason: t.stop_reason, target: t.target,
    converged_target: o.converged?.target ?? null, converged_at: o.converged?.at ?? null, round: t.round, candidates: t.candidates, settled: t.settled, remaining: t.remaining, eta_seconds: null, eta_reason: 'pass_round_local',
    counts: t.counts, decisions, db_ahead: summary.db_ahead, full_skipped_db_ahead: summary.full_skipped_db_ahead, legacy_unverified: summary.legacy_unverified,
    legacy_pageless: summary.legacy_pageless, keep_db_admitted: t.counts.keep_db_admitted ?? 0, keep_db_pending: t.counts.keep_db_pending ?? 0,
    deletes_withheld: withheld ? { count: withheld.count, ratio: withheld.ratio, set_hash: withheld.set_hash, samples: withheld.samples,
      ...(withheld.trip ? { trip: withheld.trip } : {}), ...(withheld.moved ? { moved: withheld.moved } : {}) } : null,
    classes: t.classes ?? {}, settle_mismatch: Object.keys(o.mismatch ?? {}).sort(),
    episode: episode ? { full_id: episode.full_id ?? null, opened_at: episode.opened_at, inherited: episode.inherited, selection_fp: digest(episode.selection),
      reserved_usd: o.cost?.reserved_usd ?? null, approved_usd: o.cost?.approved_usd ?? null } : null,
    admission: input.admission, not_converged_streak: o.not_converged_streak ?? 0,
    duration_ms: t.duration_ms, timings_ms: t.timings_ms, last_full_at: o.converged?.last_full_at ?? null, levels: t.levels ?? null,
    stamped_behind: o.stamped_behind ?? null, reread: t.reread ? { done: t.reread.done, left: t.reread.left } : null };
}

/** GST-2869: the rewrite was the attempt that exhausted a transient hold's retries, so the hold now waits on a person. */
const reachedAttemptCap = (record: GitHoldRecord) => (record.meta.attempts ?? 1) === HOLD_ATTEMPTS_NEEDS_HUMAN
  && (outOfAttemptsHold(record.code) || (record.code === 'page_write_failed' && record.meta.write_failure?.origin === 'freeze'));

/** GST-2843: how many of a pass's rewritten holds `passBanked` reads per page while it looks for one that settled its re-screen. */
const RESCREEN_PAGE = 500;

/**
 * GBRA-542: whether a pass committed work: a sync write it admitted committed, or it held a path it had not held before. Read
 * from durable rows, never from the pass row's heartbeat, so a pass that only reported progress is not counted.
 * GST-2843: or it re-screened a held path and the rewrite settled it: the hold is no longer due for a re-screen (an older
 * gbrain's hold now carries this screen's versions) and a drift hold names the page's current revision. A re-screen that
 * leaves the hold due (a code every pass re-screens) is not progress, so passes that only re-hold those still build the streak.
 * Nor is a rewrite marked `basis_moved`: the pass re-checked the path because its page or file moved again, so passes that
 * only re-hold a page that keeps moving build the streak too.
 * GST-2869: nor is a rewrite marked `retry_only` (re-checked only because `sync unblock` or `sources retry-held` asked, with
 * nothing due), nor one that brought a transient hold to its attempt cap: both leave the path where it was, waiting on a person.
 * A `retry_only` rewrite that changed the hold's code or bytes restarted `held_at`, so the first branch still counts it once.
 * Nor is a rewrite that carries a mirror's kept deletion (`meta.keep_deleted`): the page stays as the user decided, so passes
 * whose only work is carrying those paths build the streak too.
 */
export async function passBanked(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, incarnation: string, telemetry: { pass_id: string; started_at: string }): Promise<boolean> {
  const [row] = await engine.executeRaw<{ banked: boolean }>(`SELECT EXISTS (SELECT 1 FROM persistence_requests r JOIN persistence_source_bindings b ON b.worktree_id=r.worktree_id
      WHERE b.source_id=$1 AND b.source_incarnation::text=$6 AND r.source_incarnation=b.source_incarnation AND r.state='committed' AND COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%'
        AND r.completed_at >= $5::timestamptz AND r.intent->>'passId'=$2)
    OR EXISTS (SELECT 1 FROM op_checkpoints WHERE op=$3 AND left(fingerprint, length($4))=$4 AND completed_keys->0->>'run_id'=$2 AND (completed_keys->0->>'held_at')::timestamptz >= $5::timestamptz
        AND completed_keys->0->'meta'->'basis_moved' IS NULL) AS banked`,
    [sourceId, telemetry.pass_id, GIT_HOLD_OP, `${sourceId}:${incarnation}:`, telemetry.started_at, incarnation]);
  if (row?.banked === true) return true;
  for (let after = ''; ;) {
    const rewritten = await engine.executeRaw<{ fingerprint: string; record: GitHoldRecord; revision: string | null }>(`SELECT h.fingerprint, h.completed_keys->0 AS record, p.knowledge_revision::text AS revision
      FROM op_checkpoints h LEFT JOIN pages p ON p.source_id=$1 AND p.id=(h.completed_keys->0->>'page_id')::bigint
      WHERE h.op=$2 AND left(h.fingerprint, length($3))=$3 AND h.completed_keys->0->>'run_id'=$4 AND (h.completed_keys->0->>'updated_at')::timestamptz >= $5::timestamptz
        AND NOT (h.completed_keys->0->>'code' = ANY($6::text[])) AND h.completed_keys->0->'meta'->'basis_moved' IS NULL
        AND h.completed_keys->0->'meta'->'retry_only' IS NULL AND h.completed_keys->0->'meta'->'keep_deleted' IS NULL AND h.fingerprint > $7 ORDER BY h.fingerprint LIMIT $8`,
    [sourceId, GIT_HOLD_OP, `${sourceId}:${incarnation}:`, telemetry.pass_id, telemetry.started_at, [...EVERY_PASS_RESCREEN_CODES], after, RESCREEN_PAGE]);
    if (rewritten.some(({ record, revision }) => !holdRescreenDue(record, false) && !reachedAttemptCap(record)
      && (record.code !== 'file_drift' || record.page_id == null || (record.meta.page_revision ?? null) === revision))) return true;
    if (rewritten.length < RESCREEN_PAGE) return false;
    after = rewritten.at(-1)!.fingerprint;
  }
}

export type PassStatusReason = 'pass_unfinished' | 'pass_interrupted' | 'pass_terminated' | 'pass_abandoned' | 'not_converged' | 'settle_mismatch' | 'deletes_withheld' | 'selection_scoped' | 'admission_paused' | 'writeback_failed';

/**
 * #7355: passes in a row that never ended, the newest open one included once its row has been quiet past the no-progress
 * window. #7596: a caller that read the source's drain lease passes `interrupted` instead: the open pass counts when no process
 * holds the lease (its process was killed or crashed) and never while one does, since a pass writes its row only per batch.
 * #7611: nor does the streak an earlier pass stored while a live holder renews the lease: the open pass is running, and the
 * streak counts again once that holder stops renewing.
 * #7982: a pass that ended on a transient stop counts itself, so passes that hit the same statement timeout every time build the
 * streak too. `now` is the database clock at the row's read (`passReadClock`), never only this process's.
 * GBRA-542: a pass that committed work (`banked`, from `passBanked`) moved the source whatever stopped it, so it resets the streak.
 */
export function abandonedPasses(row: PassRow, now = passReadClock(row), interrupted?: boolean, banked?: boolean): number {
  const t = row.value.telemetry, streak = row.value.obligations.abandoned_streak ?? 0;
  if (banked) return 0;
  if (transientEnding(t)) return streak + 1;
  if (t.outcome !== 'open' || interrupted === false) return 0;
  return streak + ((interrupted ?? now - Date.parse(row.updated_at) >= ABANDONED_QUIET_MS) ? 1 : 0);
}

/**
 * The state the newest pass puts the source in (design §9): never `synced` while it is open or ended unconverged, or while a
 * writeback its stamp recorded (`converged.writeback`) has a failed or parked Git effect (`writebackFailed`: that request). Null: nothing to add.
 * #7596 `interrupted`: no process holds the source's drain lease (`readDrainLease`), so an open pass is one whose process
 * stopped without ending it (killed or crashed), not one still running: `pass_interrupted`.
 */
export function passStatusState(row: PassRow, withheld: DeletesWithheld | null, writebackFailed: string | null = null, now = passReadClock(row), interrupted?: boolean, banked?: boolean): ['synced' | 'resumable' | 'blocked', PassStatusReason] | null {
  const t = row.value.telemetry;
  if (abandonedPasses(row, now, interrupted, banked) >= ABANDONED_REPORT_STREAK) return ['blocked', 'pass_abandoned'];
  if (t.outcome === 'open' && interrupted) return ['resumable', 'pass_interrupted'];
  if (t.outcome === 'resumable' && t.stop_reason === 'terminated') return ['resumable', 'pass_terminated'];
  if (t.outcome === 'open' || (t.outcome === 'resumable' && t.stop_reason !== 'not_converged' && t.stop_reason !== 'admission_paused')) return ['resumable', 'pass_unfinished'];
  if (t.stop_reason === 'admission_paused') return ['resumable', 'admission_paused'];
  if (t.stop_reason === 'not_converged' || (row.value.obligations.not_converged_streak ?? 0) > 0) return ['resumable', 'not_converged'];
  if (passHealth(row, { now, stalledMs: Number.POSITIVE_INFINITY }).reason === 'settle_mismatch') return ['resumable', 'settle_mismatch'];
  if (writebackFailed) return ['blocked', 'writeback_failed'];
  if (withheld) return ['blocked', 'deletes_withheld'];
  if (row.value.obligations.stamped_behind) return ['resumable', 'pass_unfinished'];
  if (t.outcome === 'synced' && t.stop_reason === 'selection_scoped') return ['synced', 'selection_scoped'];
  return null;
}

/** #7130: deleting pages is the user's decision, never an agent's: next is ask_user whatever the actor. */
export function deletesWithheldNext(sourceId: string, withheld?: Pick<DeletesWithheld, 'count' | 'trip' | 'moved'> | null): Action {
  // #14041: old pages of moved files: joining them comes before any deletion, which would take their links and history along.
  if (withheld && (withheld.moved || withheld.trip === 'moved_files')) {
    const what = withheld.trip === 'moved_files' ? `${withheld.count} old page(s) of files that moved, or that Git can't show were just deleted` : `${withheld.count} page(s) whose files are gone, ${withheld.moved} of them old pages of files that moved`;
    return { ask_user: true, argv: movedPagesPreviewArgv(sourceId), consent: [], actor: 'user', requires_exclusive: false,
      verify: { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] },
      user_message: `Sync of ${sourceId} kept ${what}. None of them was deleted, and a note may be in the brain twice. Join them with ${movedPagesPreviewArgv(sourceId).join(' ')} (a preview; it lists what it can't join and why). An old page nobody needs goes with gbrain delete <slug>; GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source ${sourceId} deletes all of them with their links and history.`,
      why: 'The preview lists each old page with the page its file moved to (read-only); everything else of the source is synced.' };
  }
  return { ask_user: true, argv: ['gbrain', 'sync', '--source', sourceId, '--dry-run', '--json'], consent: [], actor: 'user', requires_exclusive: false,
    verify: { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] },
    user_message: `Sync of ${sourceId} withheld a bulk delete (over half of its file-backed pages, or over sync.max_deletes / sync.max_delete_ratio); nothing was deleted. Review the withheld set in the dry run. If the checkout is the wrong one or incomplete, restore it and sync again; if the deletion is intended, run GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source ${sourceId} on the brain host.`,
    why: 'The dry run lists the withheld set and its hash (read-only); everything else of the source is synced.' };
}

/** `SyncResult.deletes_withheld`: the withheld record as `sync status --json` reads it, and status's next step. */
export interface SyncDeletesWithheld extends Pick<DeletesWithheld,
  'source_id' | 'count' | 'reconcilable' | 'ratio' | 'set_hash' | 'samples' | 'trip' | 'caps' | 'moved'> {
  /** This run withheld a set no earlier run had (first trip, or the set changed); false: the same set is still withheld. */
  newly_withheld: boolean;
  fix: Action;
}
export function syncDeletesWithheld(record: DeletesWithheld, priorSetHash: string | null): SyncDeletesWithheld {
  const { source_id, count, reconcilable, ratio, set_hash, samples, trip, caps, moved } = record;
  return { source_id, count, reconcilable, ratio, set_hash, samples, ...(trip ? { trip } : {}), ...(caps ? { caps } : {}), ...(moved ? { moved } : {}),
    newly_withheld: priorSetHash !== set_hash, fix: deletesWithheldNext(source_id, record) };
}

/** The next step for a pass reason (`resume`: the plain sync's arguments). */
export function passStatusNext(sourceId: string, reason: PassStatusReason, row: PassRow, resume: string[], writebackFailed: string | null = null, interrupted?: boolean, banked?: boolean, withheld: DeletesWithheld | null = null): Action {
  const verify = { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] };
  const sync: Action = { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify, why: '' };
  const step = row.value.telemetry.outcome === 'open' ? row.value.telemetry.step : undefined;
  const seen = step && ` last seen at ${step.at} ${step.name === 'level_read' ? 'reading the files and pages of the source (the level read)'
    : `reading the Git history of held pages it re-checks (${step.done} of ${step.total} paths of its batch), before that batch commits`}.`;
  switch (reason) {
    case 'not_converged':
      return (row.value.obligations.not_converged_streak ?? 0) >= NOT_CONVERGED_REPORT_STREAK
        ? { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
          why: `The last ${row.value.obligations.not_converged_streak} passes of ${sourceId} ended not converged; another sync will not change that. Report what doctor shows with the gbrain version (read-only).` }
        : { ...sync, why: 'The last pass ran out of rounds before every path settled; the same sync continues from the current level.' };
    case 'deletes_withheld':
      return deletesWithheldNext(sourceId, withheld);
    case 'admission_paused':
      return { argv: ['gbrain', 'config', 'set', 'sync.admission', 'normal'], consent: [], actor: 'user', requires_exclusive: false, verify,
        user_message: `sync.admission pauses what sync admits for ${sourceId}; restore it with gbrain config set sync.admission normal when the pause is over.`,
        why: 'The pause is the owner\'s setting; it is never lifted automatically.' };
    case 'writeback_failed':
      return { argv: ['gbrain', 'sources', 'writer', 'retry-effects', sourceId, '--request-id', writebackFailed ?? '<id>', '--dry-run'], consent: [], actor: 'agent', requires_exclusive: false, verify,
        user_message: `The Git effect of a file sync rewrote in ${sourceId} (request ${writebackFailed}) failed and is parked, so the checkout does not hold what the brain holds. Fix the cause doctor's parked_effects names, then retry it with the same command without --dry-run.`,
        why: 'The preview names the parked effect and what a retry runs (read-only); until it commits, the source is never idle.' };
    case 'pass_abandoned':
      return { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
        why: `The last ${abandonedPasses(row, passReadClock(row), interrupted, banked)} sync passes of ${sourceId} stopped before they ended (the drain abandoned them for making no progress, their process was killed, or a termination signal stopped them) or on a transient stop that recurs (a statement timeout, a lost connection), so another plain sync is likely to stop the same way. Report what doctor shows, with the gbrain version and the newest sync run's drain.stall (read-only).${seen ? ` The newest pass was${seen}` : ''}` };
    case 'pass_terminated':
      return { ...sync, why: `The newest pass of ${sourceId} was stopped by a termination signal (SIGTERM or SIGHUP: an outer timeout, a supervisor stop or a closed terminal) and recorded its stop at ${row.updated_at}. The plain sync continues it from the current level.` };
    case 'pass_interrupted':
      return { ...sync, why: `The newest pass of ${sourceId} stopped before it ended and no process holds its drain lease: its process was killed or crashed (an out-of-memory kill or a timeout), or stopped on an error it does not record (a dropped connection), so nothing recorded a failure. The plain sync continues it from the current level; if that pass stops the same way, status reads pass_abandoned.${seen ? ` It was${seen}` : ''}` };
    case 'selection_scoped':
      return { ...sync, why: 'The last pass converged at a narrower selection and did not advance last_commit; the plain sync runs the configured selection.' };
    default:
      return { ...sync, why: reason === 'settle_mismatch' ? 'A path keeps settling without reading settled; the next sync re-admits it once and holds it after three passes in a row.'
        : row.value.obligations.stamped_behind ? `The newest pass stamped ${row.value.obligations.stamped_behind.commit} while other writers kept committing past it; the plain sync imports the newer commits.`
        : 'The newest pass did not finish; the plain sync continues it from the current level.' };
  }
}
