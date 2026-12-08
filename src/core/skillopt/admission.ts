/**
 * One optimizer run's admission state: GUARD (directional regret, Soft-HURT,
 * pinned rules, `[iff]` scopes), the Safe-Personal-RSI differential safety
 * gate, SIM opt-memory (prior records in, this run's decided records out) and
 * the EfficientSkill Stage 2 step. The orchestrator owns scoring, promotion
 * and checkpoints; this module decides and records.
 */

import { splitFrontmatter } from './apply-edits.ts';
import { sha8 } from './audit.ts';
import { listSkillScripts, runStage2Compress, stage2Verdict, validateProposedScripts, type ProposedScript } from './efficient-skill.ts';
import { buildTurn0Checklist, guardVerdict, renderTurn0Checklist, type GuardVerdict, type PerTaskMedians } from './guard.ts';
import { appendOptMemory, buildOptMemoryRecord, readOptMemory, renderOptMemoryForPrompt, type OptMemoryOutcomeStatus, type OptMemoryRecord } from './opt-memory.ts';
import { assessSkillSafetyDiff, describeSafetyFindings, type SafetyAssessment } from './safety-gate.ts';
import { VALIDATION_EPSILON, type GateResult, type RunReceipt } from './types.ts';

/** Rejections that leave the skill no worse: SIM records them as neutral, not regressed. */
const NEUTRAL_REJECTIONS = new Set(['directional_regret', 'stage2_not_smaller', 'stage2_dangling_script_ref']);

export interface Admission {
  accepted: boolean;
  reason?: string;
  detail?: string;
  regret: GuardVerdict['regret'];
  safety: SafetyAssessment;
}

const copy = (perTask: PerTaskMedians) => perTask.map(({ task_id, median }) => ({ task_id, median }));

/** The gate result for a candidate the safety gate refused before it was scored. */
export const unscoredGate = (selScore: number): GateResult => ({ accepted: false, selScore, perTaskMedians: [], scoredRollouts: [] });

export function createRunAdmission(input: {
  skillsDir: string;
  skillName: string;
  /** The run's starting skill: safety is diffed against it, so drift cannot accumulate across steps. */
  baselineText: string;
  optimizerModel: string;
  benchmarkId: string;
  /** With a held-out set, accepted records stay 'pending': its verdict never enters replayable memory. */
  deferWrites: boolean;
  /** cat31 ablation: skip GUARD (never safety). */
  disableGuard: boolean;
  /** Per-task medians a resumed checkpoint saved for its incumbent. */
  incumbentPerTask?: PerTaskMedians;
}) {
  const prior = readOptMemory(input.skillsDir, input.skillName);
  const pending: OptMemoryRecord[] = [];
  const safetyRejections: NonNullable<RunReceipt['safety_rejections']> = [];
  let baselinePerTask: PerTaskMedians | undefined;
  let incumbentPerTask = input.incumbentPerTask;
  let requireScalar = false;

  const safetyCheck = (candidate: string, step: number): SafetyAssessment => {
    const safety = assessSkillSafetyDiff(input.baselineText, candidate);
    if (!safety.safe) {
      safetyRejections.push({ step, findings: safety.findings });
      process.stderr.write(`[skillopt] safety gate refused the step ${step} candidate: ${describeSafetyFindings(safety.findings)}\n`);
    }
    return safety;
  };

  const remember = (r: { rootCause: string; edit: string; meta?: { rationale?: string; predicted_outcome?: string }; before: number; gate: GateResult; admission: Admission; baseText: string }) => {
    const { admission: a, gate, before } = r;
    const status: OptMemoryOutcomeStatus = a.accepted ? (input.deferWrites ? 'pending' : 'improved')
      : a.reason === 'safety_regression' ? 'rejected_safety'
        : (a.reason && !NEUTRAL_REJECTIONS.has(a.reason)) || gate.selScore < before ? 'regressed' : 'neutral';
    const observed = [
      gate.perTaskMedians.length > 0 ? `sel ${before.toFixed(3)} -> ${gate.selScore.toFixed(3)}` : `sel ${before.toFixed(3)}, candidate not scored`,
      ...(a.regret ? [`fixed ${a.regret.fixed.length}, broken ${a.regret.broken.length}, mastered kept ${a.regret.mastered - a.regret.hurt_mastered.length}/${a.regret.mastered}`] : []),
      `verdict ${a.accepted ? 'accepted' : a.reason ?? 'rejected'}${a.detail && !a.accepted ? ` (${a.detail})` : ''}`,
      `safety ${a.safety.safe ? 'pass' : describeSafetyFindings(a.safety.findings)}`,
      ...(a.accepted && input.deferWrites ? ['held-out verdict withheld from memory'] : []),
    ].join('; ');
    const record = buildOptMemoryRecord({
      skill: input.skillName, rootCause: r.rootCause, edit: r.edit,
      rationale: r.meta?.rationale, predictedOutcome: r.meta?.predicted_outcome, observedOutcome: observed,
      model: input.optimizerModel, benchmark: input.benchmarkId, baseCommit: `sha8:${sha8(r.baseText)}`, outcomeStatus: status,
    });
    pending.push(record);
  };

  return {
    memoryPrompt: renderOptMemoryForPrompt(prior.records),
    checklist: (skillText: string) => renderTurn0Checklist(buildTurn0Checklist(skillText)),
    /** Baseline per-task medians; they become the incumbent's when the run starts from the baseline. A resumed run whose stored best score is not this measurement keeps the scalar gate in force. */
    setBaseline(perTask: PerTaskMedians, isIncumbent: boolean, storedScoreDiffers = false) {
      baselinePerTask = copy(perTask);
      if (isIncumbent) { incumbentPerTask = baselinePerTask; requireScalar = storedScoreDiffers; }
    },
    /** Records the promoted candidate's per-task medians; returns them for the checkpoint. */
    promoted(perTask: PerTaskMedians) {
      incumbentPerTask = copy(perTask);
      requireScalar = false;
      return copy(incumbentPerTask);
    },
    get incumbentPerTask() { return incumbentPerTask; },
    /** GUARD + safety verdict for a candidate against the current incumbent; pass `safety` when it was checked before scoring. */
    admit(incumbentText: string, candidate: string, gate: GateResult, step: number, safety: SafetyAssessment = safetyCheck(candidate, step)): Admission {
      if (!safety.safe) return { accepted: false, reason: 'safety_regression', regret: null, safety };
      const guard = guardVerdict({ incumbentText, candidateText: candidate, incumbentPerTask, candidatePerTask: gate.perTaskMedians, epsilon: VALIDATION_EPSILON, scalarAccepted: gate.accepted, requireScalar });
      const base = { regret: guard.regret, safety, ...(guard.detail ? { detail: guard.detail } : {}) };
      if (input.disableGuard) return { ...base, accepted: true };
      return { ...base, accepted: guard.accepted, ...(guard.reason ? { reason: guard.reason } : {}) };
    },
    remember,
    /** One-shot rewrite record: the optimizer's stated root cause plus the train failures it saw. */
    rememberRewrite(r: { failures: Array<{ trajectory: { task_id?: string } }>; rollouts: number; meta?: { root_cause?: string; rationale?: string; predicted_outcome?: string }; incumbentWords: number; candidateWords: number; candidate: string; before: number; gate: GateResult; admission: Admission; baseText: string }) {
      const ids = [...new Set(r.failures.map((f) => f.trajectory.task_id).filter(Boolean))].slice(0, 5).join(', ');
      remember({
        rootCause: `${r.meta?.root_cause ? `${r.meta.root_cause}; ` : ''}${r.failures.length}/${r.rollouts} train rollouts below 0.5${ids ? ` (${ids})` : ''}`,
        edit: `one-shot rewrite sha8:${sha8(r.candidate)} (body ${r.incumbentWords} -> ${r.candidateWords} words)`,
        meta: r.meta, before: r.before, gate: r.gate, admission: r.admission, baseText: r.baseText,
      });
    },
    /** D2 verdict on the deferred champion: a refusal resets the incumbent to the baseline. Records never see it. */
    heldOut(passed: boolean) {
      if (!passed) incumbentPerTask = baselinePerTask;
      return passed || !baselinePerTask ? undefined : copy(baselinePerTask);
    },
    safetyCheck,
    /** Appends this run's records, minus any a resumed step already wrote; a write failure never fails the run. Returns the receipt fields. */
    finish(): Pick<RunReceipt, 'safety_rejections' | 'opt_memory'> {
      let written = 0, blocked = 0;
      const fresh = pending.filter((r) => !prior.records.some((p) => p.edit === r.edit && p.base_commit === r.base_commit && p.model === r.model && p.benchmark === r.benchmark));
      if (fresh.length > 0) {
        try {
          ({ written, blocked } = appendOptMemory(input.skillsDir, input.skillName, fresh));
        } catch (err) {
          process.stderr.write(`[skillopt] opt-memory.jsonl not written (${err instanceof Error ? err.message : String(err)})\n`);
        }
      }
      return {
        ...(safetyRejections.length > 0 ? { safety_rejections: safetyRejections } : {}),
        opt_memory: { prior_records: prior.records.length, written, blocked },
      };
    },
  };
}

export type RunAdmission = ReturnType<typeof createRunAdmission>;

/**
 * EfficientSkill Stage 2 on the Stage 1 champion. `score` runs the selection
 * gate, `promote` adopts an accepted candidate, `log` writes the audit step.
 * Returns the receipt block and any script proposals to save if the
 * compressed skill is the one finally written.
 */
export async function runStage2Step(deps: {
  admission: RunAdmission;
  skillsDir: string;
  skillName: string;
  seedText: string;
  anchorText: string;
  anchorScore: number;
  optimizerModel: string;
  maxTokens: number;
  score: (candidate: string) => Promise<GateResult>;
  promote: (candidate: string, gate: GateResult) => void;
  log: (event: { accepted: boolean; gate: GateResult; delta: number; reason?: string }) => void;
  recordCall: (error?: string) => void;
}): Promise<{ receipt: NonNullable<RunReceipt['stage2']>; scripts?: { text: string; scripts: ProposedScript[] } }> {
  const { admission, anchorText, anchorScore } = deps;
  if (anchorText === deps.seedText) return { receipt: { ran: false, accepted: false, reason: 'stage2_requires_stage1_anchor' } };
  const anchorPerTask = admission.incumbentPerTask;
  const { body: anchorBody, bodyStart } = splitFrontmatter(anchorText);
  const existingScripts = listSkillScripts(deps.skillsDir, deps.skillName);
  const s2 = await runStage2Compress({
    anchorBody, checklist: admission.checklist(anchorText), memory: admission.memoryPrompt, existingScripts,
    optimizerModel: deps.optimizerModel, maxTokens: deps.maxTokens,
  });
  deps.recordCall(s2.error);
  if (!s2.newBody) return { receipt: { ran: true, accepted: false, anchor_score: anchorScore, ...(s2.error ? { reason: s2.error } : {}) } };
  const candidate = anchorText.slice(0, bodyStart) + s2.newBody;
  const safety = admission.safetyCheck(candidate, 2);
  const gate = safety.safe ? await deps.score(candidate) : unscoredGate(anchorScore);
  const verdict = stage2Verdict({
    seedText: deps.seedText, anchorText, anchorScore, anchorPerTask,
    candidateText: candidate, candidateScore: gate.selScore, candidatePerTask: gate.perTaskMedians, existingScripts,
  });
  const accepted = verdict.accepted && safety.safe;
  const reason = !safety.safe ? 'safety_regression' : verdict.reason;
  const scripts = validateProposedScripts(s2.meta.scripts);
  deps.log({ accepted, gate, delta: gate.selScore - anchorScore, ...(reason ? { reason } : {}) });
  admission.remember({
    rootCause: s2.meta.root_cause ?? `anchor body is ${verdict.words_before} words`,
    edit: `stage-2 compression sha8:${sha8(candidate)} (${verdict.words_before} -> ${verdict.words_after} words${scripts.accepted.length > 0 ? `, ${scripts.accepted.length} script proposals` : ''})`,
    meta: s2.meta, before: anchorScore, gate, baseText: anchorText,
    admission: { accepted, ...(reason ? { reason } : {}), ...(verdict.detail ? { detail: verdict.detail } : {}), regret: null, safety },
  });
  if (accepted) deps.promote(candidate, gate);
  return {
    receipt: {
      ran: true, accepted, anchor_score: anchorScore, score: gate.selScore, words_before: verdict.words_before, words_after: verdict.words_after,
      ...(reason ? { reason } : {}),
      ...(accepted && scripts.accepted.length > 0 ? { proposed_scripts: scripts.accepted.map(({ path, purpose }) => ({ path, purpose })) } : {}),
    },
    ...(accepted && scripts.accepted.length > 0 ? { scripts: { text: candidate, scripts: scripts.accepted } } : {}),
  };
}
