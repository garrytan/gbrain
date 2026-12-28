/**
 * SKILL check: `skill_follow_health`, the doctor face of G2 personal skill
 * follow (commands/skill-follow.ts). Reads local follow state only, so it runs
 * identically on repo-less brains and with no brain. Surfaces quarantined
 * revisions (d18) and revoked follow enrollments (d20).
 */
import { readFollowState } from '../../skill-follow.ts';
import type { Check } from '../../doctor.ts';
import type { DoctorEntry } from '../context.ts';
import { checkError, infoCheck } from '../check-fix.ts';

async function runSkillFollowHealth(): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const state = readFollowState(process.env);
    if (!state) {
      checks.push(infoCheck('skill_follow_health', 'Personal skill follow is not enrolled on this machine', 'not_applicable'));
      return checks;
    }
    const quarantined = Object.values(state.quarantined);
    const syncedCount = Object.keys(state.skills).length;
    const details = {
      enrolled: state.enrolled,
      dir: state.dir,
      source_id: state.source_id,
      brain_id: state.brain_id,
      last_sync_at: state.last_sync_at,
      synced_count: syncedCount,
      quarantined: quarantined.map(q => ({
        name: q.name,
        revision: q.revision,
        reasons: q.reasons,
        quarantine_dir: q.quarantine_dir,
        quarantined_at: q.quarantined_at,
      })),
      ...(state.revoked ? { revoked: state.revoked } : {}),
    };
    if (state.revoked) {
      checks.push({
        name: 'skill_follow_health',
        status: 'warn',
        message: `Personal skill follow for source "${state.source_id}" was revoked (${state.revoked.code}); followed skills were removed fail-closed. Run: gbrain skills follow-dir --json`,
        details,
      });
      return checks;
    }
    if (quarantined.length > 0) {
      const issues = quarantined.map(q => ({
        type: 'skill_follow_quarantined',
        skill: q.name,
        action: `Revision ${q.revision.slice(0, 8)} was quarantined (${q.reasons.join('; ')}); fix or roll back the source skill and re-sync.`,
      }));
      checks.push({
        name: 'skill_follow_health',
        status: 'warn',
        message: `${quarantined.length} followed skill revision(s) quarantined (not installed into ${state.dir}). Run: gbrain skills follow-dir --json`,
        issues,
        details,
      });
      return checks;
    }
    if (!state.enrolled) {
      checks.push(infoCheck('skill_follow_health', 'Personal skill follow is disabled on this machine', 'not_applicable'));
      return checks;
    }
    checks.push({
      name: 'skill_follow_health',
      status: 'ok',
      message: `Following ${syncedCount} personal skill(s) from "${state.source_id}" into ${state.dir}`,
      details,
    });
  } catch (err) {
    checks.push(checkError('skill_follow_health', 'read personal skill follow state', err, { status: 'warn' }));
  }
  return checks;
}

export const skillFollowHealthEntry: DoctorEntry = {
  name: 'skill_follow_health',
  emits: ['skill_follow_health'],
  run: runSkillFollowHealth,
};
