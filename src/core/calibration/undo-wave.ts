/**
 * v0.36.1.0 (T17 / D18 CDX-3) — undo-wave reversal.
 *
 * Reverses the calibration wave's mutations on canonical state. Every new
 * row written by the v0.36.1.0 wave carries `wave_version = 'v0.36.1.0'`
 * so a precise revert is possible without touching pre-wave data.
 *
 * Reversal scope (4 steps):
 *
 * Step 1 — Reverse auto-applied take resolutions.
 *   take_grade_cache rows with applied=true + wave_version match identify
 *   which (take_id, page_id, row_num) the grade_takes phase mutated. We
 *   UNSET the takes.resolved_at / resolved_quality / resolved_outcome
 *   columns to NULL for those takes ONLY IF resolved_by indicates this
 *   wave's auto-grade ('gbrain:grade_takes'). Manual resolutions
 *   (resolved_by='garry' etc.) are left alone — operator intent persists.
 *
 * Step 2 — Delete calibration_profiles rows from this wave.
 *   Straightforward DELETE WHERE wave_version = ?.
 *
 * Step 3 — Purge take_nudge_log rows from this wave.
 *   Straightforward DELETE WHERE wave_version = ?.
 *
 * Step 4 — Optionally scrub gstack learnings.
 *   When --scrub-gstack is passed, invoke gstack-learnings-prune (if on
 *   PATH) with the wave's namespace prefix to drop the learning entries
 *   E4 wrote during the wave. Best-effort: failure logs a warning and
 *   the rest of the undo proceeds.
 *
 * Managed brains publish each grade through the page's writer. A refused
 * publication leaves the matching cache entry applied so undo can retry.
 *
 * Dry-run posture:
 *   undoWave({ dryRun: true }) computes the counts without writing.
 *   Returns the same UndoWaveResult shape so the operator sees what would
 *   be reverted.
 */

import { execFileSync } from '../spawn.ts';
import { GSTACK_LEARNING_NAMESPACE } from './gstack-coupling.ts';
import type { BrainEngine } from '../engine.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { MANAGED_MODE_SQL } from '../persistence/managed-mode.ts';
import { purgeCalibrationProfilesByWave } from '../engine-sql/calibration-profiles.ts';
import { OperationError } from '../ops/contract.ts';

export interface UndoWaveOpts {
  /** Wave version to reverse. v0.36.1.0 ship state: 'v0.36.1.0'. */
  waveVersion: string;
  /** When true, compute counts only — no writes. */
  dryRun?: boolean;
  /** When true, attempt the gstack-learnings scrub via the binary. Default false. */
  scrubGstack?: boolean;
  /** The resolved_by label that identifies wave-applied resolutions. Default 'gbrain:grade_takes'. */
  resolvedByLabel?: string;
}

export interface UndoWaveResult {
  wave_version: string;
  dry_run: boolean;
  /** Number of take rows whose resolution was reverted. */
  resolutions_reverted: number;
  /** Number of calibration_profiles rows deleted. */
  profiles_deleted: number;
  /** Number of take_nudge_log rows purged. */
  nudges_purged: number;
  /** Number of take_grade_cache rows marked applied=false (audit trail kept). */
  grade_cache_unapplied: number;
  /** True when the gstack scrub step ran (whether or not it succeeded). */
  gstack_scrub_attempted: boolean;
  /** Per-take publication refusals and optional scrub failures. */
  warnings: string[];
}

interface WaveTake { take_id: number; source_id: string; slug: string; row_num: number }

export async function clearWaveGrades(tx: BrainEngine, ids: number[], label: string, wave: string) {
  return tx.executeRaw<{ id: number }>(
    `UPDATE takes SET resolved_at=NULL, resolved_outcome=NULL, resolved_quality=NULL,
       resolved_value=NULL, resolved_unit=NULL, resolved_source=NULL, resolved_by=NULL
     WHERE id = ANY($1::bigint[]) AND resolved_by=$2
       AND EXISTS (SELECT 1 FROM take_grade_cache WHERE take_id=takes.id AND wave_version=$3 AND applied)
     RETURNING id`, [ids, label, wave]);
}

/** Validate and lock the grade and its audit row before publishing the changed file. */
export async function lockWaveGrade(tx: BrainEngine, id: number, page: number, row: number, claim: string, label: string, wave: string) {
  return (await tx.executeRaw(`SELECT 1 FROM takes t JOIN take_grade_cache c ON c.take_id=t.id
    WHERE t.id=$1 AND t.page_id=$2 AND t.row_num=$3 AND t.claim=$4 AND t.resolved_by=$5
      AND c.wave_version=$6 AND c.applied FOR UPDATE OF t,c`, [id, page, row, claim, label, wave])).length > 0;
}

async function publishGradeUndo(engine: BrainEngine, take: WaveTake, wave: string, label: string) {
  const { maintenancePreflight, submitMaintenanceIntent } = await import('../persistence/prepared-maintenance.ts');
  const sourceId = take.source_id;
  const authority = await maintenancePreflight(engine, sourceId);
  if (!authority) throw new Error('Persistence mode changed. Run undo again.');
  const snapshot = await engine.readPageSnapshot(take.slug, { sourceId });
  if (!snapshot) throw new Error('Page missing or deleted. Restore it and run undo again.');
  await submitMaintenanceIntent(engine, authority, take.slug, {
    kind: 'managed_maintenance_undo_grade', expected_revision: snapshot.revision, take_id: Number(take.take_id),
    row_num: Number(take.row_num), wave_version: wave, resolved_by: label,
  }, crypto.randomUUID());
}

/** Reverse the applied grades, then clean up the wave's calibration records. */
export async function undoWave(
  engine: BrainEngine,
  opts: UndoWaveOpts,
): Promise<UndoWaveResult> {
  const waveVersion = opts.waveVersion;
  const dryRun = opts.dryRun ?? false;
  const resolvedByLabel = opts.resolvedByLabel ?? 'gbrain:grade_takes';
  const result: UndoWaveResult = {
    wave_version: waveVersion,
    dry_run: dryRun,
    resolutions_reverted: 0,
    profiles_deleted: 0,
    nudges_purged: 0,
    grade_cache_unapplied: 0,
    gstack_scrub_attempted: false,
    warnings: [],
  };

  // Step 1: count + reverse takes resolutions written by this wave.
  // Identify wave-applied takes via take_grade_cache.applied=true AND
  // wave_version match. Cross-check resolved_by to ensure we're not
  // un-resolving a take a manual `gbrain takes resolve` operation
  // overrode after grade_takes wrote it.
  const targetTakeRows = await engine.executeRaw<{ take_id: number; needs_publication: boolean }>(
    `SELECT take_id, (${MANAGED_MODE_SQL}) IS NOT FALSE AS needs_publication
       FROM (SELECT DISTINCT take_id FROM take_grade_cache WHERE wave_version=$1 AND applied) c`,
    [waveVersion],
  );
  // Postgres returns bigint ids as BigInt, which a `$1::bigint[]` parameter cannot bind.
  const targetTakeIds = targetTakeRows.map(r => Number(r.take_id));

  if (targetTakeIds.length > 0) {
    if (dryRun) {
      const counted = await engine.executeRaw<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM takes
         WHERE id = ANY($1::bigint[])
           AND resolved_by = $2`,
        [targetTakeIds, resolvedByLabel],
      );
      result.resolutions_reverted = counted[0]?.count ?? 0;
    } else if (targetTakeRows[0].needs_publication) {
      const grades = await engine.executeRaw<WaveTake>(
        `SELECT t.id AS take_id, t.row_num, p.slug, p.source_id FROM takes t JOIN pages p ON p.id=t.page_id
          WHERE t.id=ANY($1::bigint[]) AND t.resolved_by=$2 ORDER BY p.source_id, p.slug, t.row_num`,
        [targetTakeIds, resolvedByLabel]);
      for (const take of grades) {
        try {
          await publishGradeUndo(engine, take, waveVersion, resolvedByLabel);
          result.resolutions_reverted++;
        } catch (error) {
          if (error instanceof OperationError && error.reason === 'trusted_cli_required') throw error;
          result.warnings.push(`Take #${take.row_num} on ${take.slug} in ${take.source_id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else {
      const reverted = await maintenanceTransaction(engine, tx => clearWaveGrades(tx, targetTakeIds, resolvedByLabel, waveVersion));
      result.resolutions_reverted = reverted.length;
    }
  }

  // Step 1b: mark take_grade_cache rows applied=false so the audit trail
  // shows they WERE applied but this wave was reverted. Useful for the
  // confidence-drift check (CDX-11 mitigation) so the historical
  // applied=true rows aren't counted in confidence-vs-accuracy.
  if (!dryRun) {
    const cacheUnset = await engine.executeRaw<{ take_id: number }>(
      `UPDATE take_grade_cache
         SET applied = false
       WHERE wave_version = $1 AND applied = true AND take_id=ANY($3::bigint[])
         AND NOT EXISTS (SELECT 1 FROM takes WHERE takes.id=take_grade_cache.take_id AND resolved_by=$2)
       RETURNING take_id`,
      [waveVersion, resolvedByLabel, targetTakeIds],
    );
    result.grade_cache_unapplied = cacheUnset.length;
  } else {
    const cacheCount = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM take_grade_cache
       WHERE wave_version = $1 AND applied = true`,
      [waveVersion],
    );
    result.grade_cache_unapplied = cacheCount[0]?.count ?? 0;
  }

  // Step 2: delete calibration_profiles rows.
  result.profiles_deleted = await purgeCalibrationProfilesByWave(engine, { waveVersion, dryRun });

  // Step 3: purge take_nudge_log rows.
  if (dryRun) {
    const counted = await engine.executeRaw<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM take_nudge_log WHERE wave_version = $1`,
      [waveVersion],
    );
    result.nudges_purged = counted[0]?.count ?? 0;
  } else {
    const purged = await engine.executeRaw<{ id: number }>(
      `DELETE FROM take_nudge_log WHERE wave_version = $1 RETURNING id`,
      [waveVersion],
    );
    result.nudges_purged = purged.length;
  }

  // Step 4: optional gstack-learnings scrub.
  if (opts.scrubGstack && !dryRun) {
    result.gstack_scrub_attempted = true;
    try {
      execFileSync('gstack-learnings-prune', [
        '--key-prefix',
        GSTACK_LEARNING_NAMESPACE,
      ], { encoding: 'utf8', timeout: 10_000 });
    } catch (err) {
      result.warnings.push(
        `gstack scrub failed: ${err instanceof Error ? err.message : String(err)}. ` +
          `Run \`gstack-learnings-prune --key-prefix ${GSTACK_LEARNING_NAMESPACE}\` manually.`,
      );
    }
  }

  return result;
}
