/**
 * Shared 18-Papers B1 paid-window guard (CREW.md bar 1: single isolated Particle window)
 * and R138 3-family model-panel calibration receipt verifier (GST-4402).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { GbrainUnderTest } from '../gbrain-under-test.ts';
import { overlaySummary } from '../gbrain-under-test.ts';
import {
  PaidArmRefusal,
  WindowRefusal,
  ledgerCaps,
  paidWindowArgs,
  requireRs1Window,
  type PaidWindow,
} from '../paid-arm.ts';
import {
  PANEL_DISCLOSURE,
  PANEL_KAPPA_MIN,
  PANEL_MIN_LABELS,
  familyOf as panelFamilyOf,
  panelJudgeCheck,
  type PanelCheck,
  type PanelLabel,
  type PanelMember,
} from '../stats/panel.ts';

export const B1_PANEL_MIN_PER_CLASS = 10;

/** Reject model strings whose provider prefix conflicts with the bare model name (e.g. openai:particle-1). */
export function assertConsistentModelProvider(model: string): void {
  const trimmed = model.trim();
  const colon = trimmed.indexOf(':');
  if (colon <= 0) return;
  const prefix = trimmed.slice(0, colon).toLowerCase();
  const bare = trimmed.slice(colon + 1).replace(/^[^/]*\//, '').toLowerCase();
  const bareIsParticle = bare === 'particle-1' || bare.startsWith('particle-');
  const prefixIsParticle = prefix === 'particle' || prefix === 'particle-ai';
  if (bareIsParticle !== prefixIsParticle) {
    throw new PaidArmRefusal(
      `conflicting provider prefix and model id "${model}": Particle models must use the particle: prefix and non-Particle models must not`,
    );
  }
}

/** True when a model id belongs to Particle (must run alone inside an explicit Particle paid window). */
export function isParticleModel(model: string): boolean {
  assertConsistentModelProvider(model);
  const bare = model.trim().split(':').pop()!.replace(/^[^/]*\//, '').toLowerCase();
  return panelFamilyOf(model) === 'particle' || bare === 'particle-1' || bare.startsWith('particle-');
}

/** True when a paid-window unit name explicitly grants Particle spend (rejecting negated names like non-particle). */
export function isParticleWindowUnit(unit: string): boolean {
  const normalized = unit.trim().toLowerCase();
  if (/(?:^|[-_])(?:non|no|not|without)[-_]?particle(?:$|[-_])/.test(normalized)) return false;
  return /(?:^|[-_])particle(?:$|[-_])/.test(normalized);
}

/**
 * Enforce single-Particle-window isolation (CREW.md bar 1) and paid-window cap checks:
 *   1. Never mix particle-1 with non-Particle models in one run.
 *   2. Any run including particle-1 MUST supply --paid-window <unit> --window-cap-usd <n>
 *      where <unit> explicitly names a Particle window (refusing non-Particle windows).
 *   3. Non-Particle runs MUST NOT use a Particle-only paid window.
 *   4. When requireWindowForAll is true (or whenever --paid-window is passed), verify ledger
 *      program cap and budget-run cap are known and do not exceed --window-cap-usd.
 */
export function requireB1PaidWindow(
  argv: readonly string[],
  opts: {
    what: string;
    models: readonly string[];
    ledgerPath: string;
    budgetRunId?: string;
    requireWindowForAll?: boolean;
  },
): PaidWindow | null {
  const hasParticle = opts.models.some(isParticleModel);
  const hasNonParticle = opts.models.some(m => !isParticleModel(m));

  if (hasParticle && hasNonParticle) {
    throw new PaidArmRefusal(
      `${opts.what}: refusing to mix particle-1 with non-Particle models (${opts.models.join(', ')}) in one paid run; run particle-1 alone in its own isolated Particle paid window`,
    );
  }

  let parsedWindow: PaidWindow | null;
  try {
    parsedWindow = paidWindowArgs(argv);
  } catch (e) {
    if (e instanceof WindowRefusal) throw new PaidArmRefusal(`${opts.what}: ${e.message}`);
    throw e;
  }

  if (hasParticle) {
    if (!parsedWindow) {
      throw new PaidArmRefusal(
        `${opts.what}: particle-1 requires an explicit isolated Particle paid window (--paid-window <particle-unit> --window-cap-usd <n>)`,
      );
    }
    if (!isParticleWindowUnit(parsedWindow.unit)) {
      throw new PaidArmRefusal(
        `${opts.what}: refusing to run particle-1 inside non-Particle paid window "${parsedWindow.unit}"; pass a granted Particle window unit (naming "particle")`,
      );
    }
  } else if (parsedWindow && isParticleWindowUnit(parsedWindow.unit)) {
    throw new PaidArmRefusal(
      `${opts.what}: refusing to run non-Particle models (${opts.models.join(', ')}) inside Particle-only paid window "${parsedWindow.unit}"`,
    );
  }

  const mustVerifyWindow = hasParticle || Boolean(opts.requireWindowForAll) || parsedWindow !== null;
  if (!mustVerifyWindow) return null;

  try {
    return requireRs1Window(argv, {
      what: opts.what,
      keyless: false,
      caps: () => ledgerCaps(opts.ledgerPath, opts.budgetRunId),
    });
  } catch (e) {
    if (e instanceof WindowRefusal) throw new PaidArmRefusal(`${opts.what}: ${e.message}`);
    throw e;
  }
}

export interface B1PanelArmInput {
  arm: string;
  judge: string;
  voters: PanelMember[];
  labels: PanelLabel[];
  verdicts: Record<string, string>;
  classes: string[];
  min_per_class?: number;
}

export interface B1PanelArmRecord extends B1PanelArmInput {
  report: PanelCheck;
}

export interface B1PanelCheckReceipt {
  schema_version: 1;
  kind: 'b1-r138-panel-check';
  track: 'pinned-questions-paid' | 'b1-entity-audit';
  mode: 'paid' | 'keyless';
  gbrain_version: string;
  gbrain_overlay: Record<string, unknown> | null;
  judge_check_receipt_sha256: string | null;
  judge_prompt_sha256: string;
  created_at: string;
  per_arm: Record<string, B1PanelArmRecord>;
  passes: boolean;
  disclosure: string;
}

/**
 * Build a B1 R138 3-family model-panel receipt by evaluating every arm through stats/panel.ts
 * panelJudgeCheck with exclude='family' and minFamilies=3 (1.0 vote per provider family; Neon+Carbon
 * split Google at 0.5 each; ties drop to cant_tell; fails if drop_rate > 15% or kappa < 0.6 or n < 100).
 */
export function buildB1PanelReceipt(opts: {
  track: B1PanelCheckReceipt['track'];
  mode: 'paid' | 'keyless';
  gut: GbrainUnderTest;
  judgeCheckReceiptSha256?: string | null;
  judgePromptSha256: string;
  arms: readonly B1PanelArmInput[];
  createdAt?: string;
}): B1PanelCheckReceipt {
  const perArm: Record<string, B1PanelArmRecord> = {};
  let allPass = opts.arms.length > 0;
  for (const arm of opts.arms) {
    const minPerClass = arm.min_per_class ?? B1_PANEL_MIN_PER_CLASS;
    const report = panelJudgeCheck({
      judge: arm.judge,
      voters: arm.voters,
      labels: arm.labels,
      verdicts: new Map(Object.entries(arm.verdicts)),
      classes: arm.classes,
      minPerClass,
      exclude: 'family',
      panelOptions: { minFamilies: 3 },
    });
    if (!report.passes) allPass = false;
    perArm[arm.arm] = { ...arm, min_per_class: minPerClass, report };
  }
  return {
    schema_version: 1,
    kind: 'b1-r138-panel-check',
    track: opts.track,
    mode: opts.mode,
    gbrain_version: opts.gut.version,
    gbrain_overlay: overlaySummary(opts.gut),
    judge_check_receipt_sha256: opts.judgeCheckReceiptSha256 ?? null,
    judge_prompt_sha256: opts.judgePromptSha256,
    created_at: opts.createdAt ?? new Date().toISOString(),
    per_arm: perArm,
    passes: allPass,
    disclosure: PANEL_DISCLOSURE,
  };
}

/**
 * Validate and bind a paid B1 R138 3-family model-panel receipt before any counted launch.
 * Recomputes panelJudgeCheck from raw voters, per-voter votes, and judge verdicts for every requested arm
 * so a missing arm, keyless receipt, wrong judge/prompt/build, <3 provider families, >15% cant_tell
 * drop rate, <100 decided items, or per-arm kappa < 0.6 always fails closed.
 */
export function readB1PanelReceipt(
  path: string | undefined,
  opts: {
    track: B1PanelCheckReceipt['track'];
    gut: GbrainUnderTest;
    judgeCheckSha256?: string | null;
    judgePromptSha256: string;
    expectedArms: readonly string[];
    expectedJudgeFor: (arm: string) => string;
  },
): { sha256: string; receipt: B1PanelCheckReceipt; reports: Record<string, PanelCheck> } {
  const refuse = (why: string): never => {
    throw new PaidArmRefusal(
      `${opts.track}: counted launch requires a passing R138 3-family panel receipt (--panel-receipt <path>): ${why}`,
    );
  };
  if (!path) return refuse('none given');
  if (!existsSync(path)) return refuse(`${path} does not exist`);
  const raw = readFileSync(path);
  let r: B1PanelCheckReceipt;
  try {
    r = JSON.parse(raw.toString('utf8')) as B1PanelCheckReceipt;
  } catch {
    return refuse(`${path} is not valid JSON`);
  }
  if (r.schema_version !== 1 || r.kind !== 'b1-r138-panel-check') {
    return refuse(`${path} is not a b1-r138-panel-check v1 receipt`);
  }
  if (r.track !== opts.track) {
    return refuse(`receipt track is ${String(r.track)}, expected ${opts.track}`);
  }
  if (r.mode !== 'paid') {
    return refuse(`receipt mode is ${String(r.mode)}, must be paid`);
  }
  if (
    r.gbrain_version !== opts.gut.version ||
    JSON.stringify(r.gbrain_overlay ?? null) !== JSON.stringify(overlaySummary(opts.gut) ?? null)
  ) {
    return refuse(`receipt measured gbrain ${r.gbrain_version}, not the build under test (${opts.gut.version})`);
  }
  if (opts.judgeCheckSha256 && r.judge_check_receipt_sha256 !== opts.judgeCheckSha256) {
    return refuse(`receipt judge_check_receipt_sha256 (${String(r.judge_check_receipt_sha256)}) does not match judge-check receipt ${opts.judgeCheckSha256}`);
  }
  if (r.judge_prompt_sha256 !== opts.judgePromptSha256) {
    return refuse(`receipt judge_prompt_sha256 differs from this runner's prompt (${opts.judgePromptSha256})`);
  }
  if (r.disclosure !== PANEL_DISCLOSURE) {
    return refuse(`receipt disclosure must be "${PANEL_DISCLOSURE}"`);
  }
  if (r.passes !== true) {
    return refuse('receipt top-level passes flag is not true');
  }
  if (!r.per_arm || typeof r.per_arm !== 'object') {
    return refuse('receipt is missing per_arm records');
  }

  const reports: Record<string, PanelCheck> = {};
  for (const arm of opts.expectedArms) {
    const entry = r.per_arm[arm];
    if (!entry) return refuse(`missing R138 panel calibration for arm ${arm}`);
    const expectedJudge = opts.expectedJudgeFor(arm);
    if (entry.judge !== expectedJudge) {
      return refuse(`arm ${arm} calibrated judge ${entry.judge}, expected ${expectedJudge}`);
    }
    if (!Array.isArray(entry.voters) || !Array.isArray(entry.labels) || !entry.verdicts || typeof entry.verdicts !== 'object') {
      return refuse(`arm ${arm} is missing raw voters, labels, or verdicts required for independent recomputation`);
    }
    const seenLabelIds = new Set<string>();
    for (const lbl of entry.labels) {
      const id = typeof (lbl as { id?: unknown })?.id === 'string' ? (lbl as { id: string }).id.trim() : '';
      if (!id) return refuse(`arm ${arm} contains a panel label with a missing or empty item id`);
      if (seenLabelIds.has(id)) return refuse(`arm ${arm} contains duplicate panel label id "${id}" (must be unique independent items)`);
      seenLabelIds.add(id);
    }
    for (const v of entry.voters) {
      const derived = panelFamilyOf(v.model);
      if (v.family !== derived) {
        return refuse(`arm ${arm} voter ${v.model} declared family "${v.family}" != derived "${derived}"`);
      }
    }
    const voterFamilies = new Set(entry.voters.map(v => panelFamilyOf(v.model)));
    if (voterFamilies.size < 3) {
      return refuse(`arm ${arm} seated only ${voterFamilies.size} provider families; R138 requires >= 3`);
    }
    if (entry.voters.some(v => panelFamilyOf(v.model) === 'particle')) {
      return refuse(`arm ${arm} includes particle-1 as a panel voter (forbidden)`);
    }
    if (!Array.isArray(entry.classes) || entry.classes.length < 2) {
      return refuse(`arm ${arm} is missing classes[] required for Cohen's kappa recomputation`);
    }
    const minPerClass = typeof entry.min_per_class === 'number' && Number.isInteger(entry.min_per_class) && entry.min_per_class >= B1_PANEL_MIN_PER_CLASS
      ? entry.min_per_class
      : B1_PANEL_MIN_PER_CLASS;
    const recomputed = panelJudgeCheck({
      judge: entry.judge,
      voters: entry.voters,
      labels: entry.labels,
      verdicts: new Map(Object.entries(entry.verdicts)),
      classes: entry.classes,
      minPerClass,
      exclude: 'family',
      panelOptions: { minFamilies: 3 },
    });
    if (!recomputed.passes) {
      return refuse(`arm ${arm} failed recomputed R138 panel check: ${recomputed.failures.join('; ')}`);
    }
    if (recomputed.counted < PANEL_MIN_LABELS || recomputed.kappa.kappa === null || recomputed.kappa.kappa < PANEL_KAPPA_MIN) {
      return refuse(`arm ${arm} below R138 thresholds (counted=${recomputed.counted}, kappa=${recomputed.kappa.kappa})`);
    }
    reports[arm] = recomputed;
  }

  return {
    sha256: createHash('sha256').update(raw).digest('hex'),
    receipt: r,
    reports,
  };
}
