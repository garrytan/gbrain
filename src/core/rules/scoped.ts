/**
 * Scoped owner corrections saved through gbrain correct --scoped and the save_scoped_correction op. The rule page
 * carries how the correction is treated; once the owner confirms that page, saveConfirmedScopedCorrection writes the
 * one private rule_meta:v1 fact the turn context cites, linked to the page by rule_ref. Retiring the page withdraws
 * the fact (retireRule).
 */
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import type { ScopedTreatment } from './scoped-treatment.ts';
import { captureScopedCorrection, findActiveScopedCorrection, personalBrainEligibility, type NaturalCaptureInput, type NaturalCaptureResult } from '../facts/scoped-correction-capture.ts';

/** Refuses a brain where a private correction could reach someone other than its owner. */
export async function assertCorrectionEligible(engine: BrainEngine): Promise<void> {
  const e = await personalBrainEligibility(engine);
  if (e.eligible) return;
  throw opError('correction_brain_not_eligible', `Nothing was saved: this brain isn't eligible for private owner corrections, because ${e.why}.`,
    'Tell the user why. gbrain correct explain shows the same reason. A plain gbrain correct still saves a standing rule here.', { reason: e.reason });
}

/** The scoped fact a rule page saves. */
interface ScopedRule { id: string; source_id: string; text: string; entity: string | null; treatment: ScopedTreatment }

const captureInput = (r: ScopedRule): NaturalCaptureInput => ({
  source_id: r.source_id, claim: r.text, disposition: r.treatment.disposition, action_class: r.treatment.action_class, entity_slug: r.entity,
  provenance: r.treatment.provenance, rule_ref: r.id, owner_confirmed: true, remote: false, content_origin: 'user_said', attributed_to: 'user',
});

function refused(r: NaturalCaptureResult): OperationError {
  const others = (r.candidates ?? []).map(c => `fact ${c.fact_id} "${c.claim}"`).join('; ');
  const fix = r.error_code === 'ambiguous_supersession_target'
    ? `These saved corrections overlap it: ${others}. Retire the ones it replaces with gbrain rules retire <id>, or pass --keep-existing to keep them all.`
    : r.error_code === 'claim_withdrawn' ? 'You undid these exact words earlier, and undone words stay undone. Save the correction in different words.'
      : r.fix?.why ?? 'Run gbrain correct explain.';
  return opError('correction_not_saved', `${r.message ?? 'The correction was refused.'} Nothing was saved.`, fix, { reason: r.error_code ?? 'refused' });
}

export interface ScopedPlan { replaces: number | null; lines: string[] }

/** What confirming would do, read before the owner is asked: the earlier correction it replaces, if any. */
export async function planScopedCorrection(engine: BrainEngine, r: ScopedRule): Promise<ScopedPlan> {
  const base: NaturalCaptureInput = { ...captureInput(r), ...(r.treatment.keep_existing ? { create_new: true } : {}) };
  const plan = await captureScopedCorrection(engine, { ...base, explicit_loosening_confirmed: true }, { preview: true });
  if (plan.status !== 'created' && plan.status !== 'superseded') throw refused(plan);
  return { replaces: plan.superseded_fact_id ?? null, lines: (plan.candidates ?? []).map(c => `Replaces your earlier correction: ${c.claim}`) };
}

export interface SavedScopedCorrection { fact_id: number; superseded_rule_ref: string | null }

/** Saves the confirmed page's correction once; a second call for the same page returns the one it saved. */
export async function saveConfirmedScopedCorrection(engine: BrainEngine, r: ScopedRule, replaces: number | null): Promise<SavedScopedCorrection> {
  await assertCorrectionEligible(engine);
  const saved = await findActiveScopedCorrection(engine, r.source_id, r.id);
  if (saved !== null) return { fact_id: saved, superseded_rule_ref: null };
  const out = await captureScopedCorrection(engine, { ...captureInput(r), explicit_loosening_confirmed: true, ...(replaces === null ? { create_new: true } : { replaces }) });
  if (out.fact_id === undefined) throw refused(out);
  return { fact_id: out.fact_id, superseded_rule_ref: out.superseded_rule_ref ?? null };
}
