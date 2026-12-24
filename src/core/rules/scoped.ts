/**
 * Scoped owner corrections saved through gbrain correct --scoped and the save_scoped_correction op. The rule page
 * carries how the correction is treated; once the owner confirms that page, saveConfirmedScopedCorrection writes the
 * one private rule_meta:v1 fact the turn context cites, linked to the page by rule_ref. Retiring the page withdraws
 * the fact (retireRule).
 */
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { readEnforcement } from '../policy/enforcement.ts';
import { personalBrainEligibility } from '../facts/brain-eligibility.ts';
import type { ScopedTreatment } from './scoped-treatment.ts';
import { canonicalRuleRef, captureScopedCorrection, claimFingerprintKey, findActiveScopedCorrection, resolveOwnerDirectRules, sanitizeRuleText, tokenizeStem, type NaturalCaptureInput, type NaturalCaptureResult } from '../facts/scoped-correction-capture.ts';

/** Refuses a brain where a private correction could reach someone other than its owner. */
export async function assertCorrectionEligible(engine: BrainEngine): Promise<void> {
  const e = await personalBrainEligibility(engine);
  if (e.eligible) return;
  throw opError('correction_brain_not_eligible', `Nothing was saved: this brain isn't eligible for private owner corrections, because ${e.why}.`,
    `${e.reason === 'shared_use' ? 'If only the owner uses it, he can say so with gbrain config set brain.audience personal, then save again.' : 'Tell the user why. gbrain correct explain shows the same reason.'} A plain gbrain correct still saves a standing rule here.`, { reason: e.reason });
}

/** The scoped fact a rule page saves. */
interface ScopedRule { id: string; source_id: string; text: string; entity: string | null; treatment: ScopedTreatment }

const captureInput = (r: ScopedRule): NaturalCaptureInput => ({
  source_id: r.source_id, claim: r.text, disposition: r.treatment.disposition, action_class: r.treatment.action_class, entity_slug: r.entity,
  provenance: r.treatment.provenance, rule_ref: r.id, owner_confirmed: true, remote: false, content_origin: 'user_said', attributed_to: 'user',
});

function refused(r: NaturalCaptureResult): OperationError {
  const fix = r.error_code === 'claim_withdrawn' ? 'You undid these exact words earlier, and undone words stay undone. Save the correction in different words.'
    : r.error_code === 'stale_supersession_target' || r.error_code === 'concurrent_supersession_conflict' ? 'gbrain correct explain lists the saved corrections with their fact numbers. Pass one of those to --replaces, or leave it out.'
      : r.fix?.why ?? 'Run gbrain correct explain.';
  return opError('correction_not_saved', `${r.message ?? 'The correction was refused.'} Nothing was saved.`, fix, { reason: r.error_code ?? 'refused' });
}

const saveInput = (r: ScopedRule): NaturalCaptureInput =>
  ({ ...captureInput(r), explicit_loosening_confirmed: true, ...(r.treatment.replaces === undefined ? { create_new: true } : { replaces: r.treatment.replaces }) });

interface SimilarCorrection { fact_id: number; claim: string; rule_ref: string | null; entity_slug: string | null; same_words: boolean }

/** The owner's saved corrections that share at least two distinctive words with `claim`, or repeat it. Only listed for the owner; nothing acts on it. */
async function findSimilarScopedCorrections(engine: BrainEngine, sourceId: string, claim: string): Promise<SimilarCorrection[]> {
  const { wire } = await resolveOwnerDirectRules(engine, {
    source_id: sourceId, max_rules: 500, diagnostic_wildcard_omitted_filters: true,
    session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' },
  });
  if (wire.outcome !== 'items') return [];
  const words = tokenizeStem(claim);
  return wire.items.flatMap((it) => {
    const same_words = claimFingerprintKey(it.claim) === claimFingerprintKey(sanitizeRuleText(claim));
    if (!same_words && [...tokenizeStem(it.claim)].filter((w) => words.has(w)).length < 2) return [];
    return [{ fact_id: it.fact_id, claim: it.claim, rule_ref: canonicalRuleRef(it.rule_ref ?? undefined) ?? null, entity_slug: it.entity_slug, same_words }];
  });
}

/**
 * What the owner is told before he confirms: the correction he named to be replaced, or the saved ones that share words with
 * this one, which all stay. gbrain never decides that one correction replaces another.
 */
export async function planScopedCorrection(engine: BrainEngine, page: ScopedRule): Promise<string[]> {
  const { saved, r } = await onSaved(engine, page);
  if (saved) return [];
  const similar = (await findSimilarScopedCorrections(engine, r.source_id, r.text)).filter(c => c.rule_ref !== r.id);
  const same = similar.find(c => c.same_words && c.entity_slug === (r.entity?.toLowerCase() ?? null) && c.fact_id !== r.treatment.replaces);
  if (same) throw opError('correction_not_saved', `You already saved these exact words (fact #${same.fact_id}). Nothing was saved.`, `To save them with other settings, pass --replaces ${same.fact_id}.`, { reason: 'already_saved' });
  const plan = await captureScopedCorrection(engine, saveInput(r), { preview: true });
  if (plan.status !== 'created' && plan.status !== 'superseded') throw refused(plan);
  if (plan.status === 'superseded') {
    const enforced = (await readEnforcement(engine)).mode === 'enforced';
    return (plan.candidates ?? []).map(c => `Replaces fact #${c.fact_id}: ${c.claim}${enforced && c.disposition !== 'allow' ? ' (while enforcement is on, its hold on sends stays until you also run gbrain policy release)' : ''}`);
  }
  return similar.slice(0, 3).map(c => `Also saved, and kept: fact #${c.fact_id} "${c.claim}" (to replace it instead, cancel and add --replaces ${c.fact_id})`);
}

/**
 * What the page's correction still needs. `saved`: the fact already says what the page says. A page the owner edited
 * replaces the fact it saved before.
 */
async function onSaved(engine: BrainEngine, r: ScopedRule): Promise<{ saved: SavedScopedCorrection | null; r: ScopedRule }> {
  const fact = await findActiveScopedCorrection(engine, r.source_id, r.id);
  if (!fact) return { saved: null, r };
  const same = sanitizeRuleText(fact.claim) === sanitizeRuleText(r.text) && fact.meta?.disposition === r.treatment.disposition
    && fact.meta.scope.action_class === r.treatment.action_class && (fact.meta.scope.entity_slug ?? null) === (r.entity?.toLowerCase() ?? null);
  return same ? { saved: { fact_id: fact.fact_id, superseded_rule_ref: fact.superseded_rule_ref }, r } : { saved: null, r: { ...r, treatment: { ...r.treatment, replaces: fact.fact_id } } };
}

export interface SavedScopedCorrection { fact_id: number; superseded_rule_ref: string | null }

/** Saves the confirmed page's correction once; a second call for the same page returns the one it saved. */
export async function saveConfirmedScopedCorrection(engine: BrainEngine, page: ScopedRule): Promise<SavedScopedCorrection> {
  await assertCorrectionEligible(engine);
  const { saved, r } = await onSaved(engine, page);
  if (saved) return saved;
  const out = await captureScopedCorrection(engine, saveInput(r));
  if (out.fact_id === undefined) throw refused(out);
  return { fact_id: out.fact_id, superseded_rule_ref: out.superseded_rule_ref ?? null };
}
