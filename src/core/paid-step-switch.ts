/**
 * Off switches for the paid steps that used to be stopped only by setting their dollar cap to 0.
 * A step is off while its key holds an explicit value that is not true/1/yes/on; unset leaves it on.
 * A read that fails throws: a step that cannot read its switch must not start paid work.
 * The old zero caps keep working beside these (`*.budget_usd 0` still spends nothing).
 */
import { isConfigTruthy } from './config.ts';

export const MAINTENANCE_EMBED_SWITCH = 'maintenance.embed';
export const GRADE_TAKES_SWITCH = 'cycle.grade_takes.enabled';
export const CALIBRATION_PROFILE_SWITCH = 'cycle.calibration_profile.enabled';
export const STANDING_QUESTIONS_REFRESH_SWITCH = 'cycle.standing_questions.refresh';
export const EXTRACT_ATOMS_SWITCH = 'cycle.extract_atoms.enabled';
/** The dream sort of new conversations, a paid step of its own that `dream.synthesize.budget_usd 0` never stopped. */
export const DREAM_TRIAGE_SWITCH = 'dream.triage.enabled';

export async function paidStepOff(engine: { getConfig?(key: string): Promise<string | null | undefined> }, key: string): Promise<boolean> {
  const raw = await engine.getConfig?.(key);
  return raw !== null && raw !== undefined && !isConfigTruthy(raw);
}
