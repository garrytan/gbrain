/**
 * Runner and keyless CI lane for bitter-lesson-memory (Plan v5).
 *
 * Scientific inquiry source: Arjun Kumar, "The Bitter Lesson for Agent Memory"
 * (Hatchery, 2026-12-02, https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).
 *
 * Modes:
 *   - Keyless CI lane (--ci-slice --output <dir>): runs under withHermeticEnv with
 *     blocking globalThis.fetch (asserts 0 outbound fetches). Verifies full 300-session
 *     world invariants & S2 FTS5=0 + S2 shortcut < 75%, gbrain local + remote:true
 *     quote-fence round-trip codec, killable read-only SQLite child process, frozen
 *     2-pass L1 build, scripted end-to-end execution across Track A & Track B arms
 *     (including S7 two-stage PGLite clone), deterministic-first scoring, and emits a
 *     BrainBench receipt.json.
 *   - Paid mode (--paid --budget-run-id <id> --paid-window <unit> --window-cap-usd <n>):
 *     Fail-closed SQLite budget-ledger guard, strict single-Particle-window isolation
 *     (refuses particle-1 unless --particle-window is set; refuses mixing particle-1
 *     with frontier readers; strips PARTICLE_API_KEY in frontier runs), refuses suspended
 *     models and same-family judging, and attests preregistration on --counted runs.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { BudgetExceededError, BudgetRun, budgetOptionsFrom, ledgerStatus, verifyLedger } from '../budget-ledger.ts';
import type { ScriptedModel } from '../cat40/loop.ts';
import { productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from '../gbrain-version.ts';
import { readRequestLog, startMeteringProxy, type MeteredProvider, type ProxyStats } from '../harness-metering-proxy.ts';
import { productIdentity, sourceTreeIdentity, type ProductIdentity } from '../receipt.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  verdictFromGates,
  writeReceipt,
  type GateOutcome,
  type ReceiptVerdict,
} from '../receipt.ts';
import { DECIDE_OFF, withHermeticEnv } from '../hermetic-env.ts';
import { ledgerCaps, PaidArmRefusal, requirePaidArm, requireRs1Window, WindowRefusal, type PaidWindow } from '../paid-arm.ts';
import { attestPreregistration, type Attestation } from '../prereg.ts';
import { BLM_F6_POSTURE, containedProxiedFetch } from '../systems/gbrain-agent.ts';
import { AttemptReceipts, parseReader, type AgentAnswer } from '../systems/file-agent.ts';
import { auditWorldCorpus, computeBlmWorldSha256, generateBlmWorld, verifyRendererReceipt } from '../../generators/bitter-lesson-memory-gen.ts';
import { createL1Extractor, type L1BudgetPct, type L1BuildReceipt } from './l1-builder.ts';
import { buildBlmManifest, isSmokeOnlyModel, isSuspendedModel, modelFamilyOf, validateBlmManifest, type BlmManifest } from './manifest.ts';
import { buildBlmProxyEnv, withScopedProcessEnv } from './proxy-env.ts';
import { BLM_SCORER_VERSION, scoreBlmAnswer, selectJudgeForReader, summarizeArmTelemetry, type BlmScoreResult, type ProseJudgeFn } from './scorer.ts';
import { checkBlmReadOnlySql, openBlmSqliteReadOnly, runBlmSql } from './sql-contract.ts';
import {
  answerTrackAQuestion,
  buildTrackAWorldStores,
  createVoyageEmbedder,
  createVoyageReranker,
  type TrackAWorldStores,
} from './track-a.ts';
import {
  assertValidExtractCapUsd,
  buildS7StaleCloneBrain,
  buildTrackBSystem,
  type PopulationReceipt,
  type S7StaleCloneResult,
  type TrackBExtractorKind,
  type TrackBSystemHandle,
} from './track-b.ts';
import { blmSessionSlug, canonicalStreamSha256 } from './codec.ts';
import {
  assertSafeWorldId,
  BLM_ALL_ARMS,
  BLM_TRACK_A_ARMS,
  type BlmArmId,
  type BlmQuestion,
  type BlmStratum,
  type BlmWorld,
} from './types.ts';

export const CATEGORY = 'bitter-lesson-memory';
export const BLM_PREREG_PATH = 'docs/benchmarks/2026-12-02-bitter-lesson-memory-preregistration.md';

export class BlmGuardRefusal extends Error {
  constructor(readonly code: string, message: string, readonly fix: string) {
    super(message);
    this.name = 'BlmGuardRefusal';
  }
}

export interface BlmPreflightReceipts {
  schema_version: 'blm-preflight-receipts/v1';
  stage0b_headroom: {
    passed: boolean;
    worlds: string[];
    max_baseline_accuracy: number;
    receipt_path: string;
  };
  stage0c_s4_temporal: {
    passed: boolean;
    worlds: string[];
    receipt_path: string;
  };
  pilot_per_arm: {
    passed: boolean;
    worlds: string[];
    arms_verified: BlmArmId[];
    min_activation_rate: number;
    receipt_path: string;
  };
  judge_calibration: {
    passed: boolean;
    judges_verified: string[];
    panel_families: string[];
    n_blind_outputs: number;
    min_kappa: number;
    max_cant_tell_rate: number;
    checked_by: 'model_panel';
    receipt_path: string;
  };
}

function resolveReceiptFile(preflightFile: string, refPath: string): string | null {
  if (typeof refPath !== 'string' || !refPath.trim()) return null;
  const relToFile = resolve(dirname(resolve(preflightFile)), refPath);
  if (existsSync(relToFile)) return relToFile;
  const relToCwd = resolve(process.cwd(), refPath);
  if (existsSync(relToCwd)) return relToCwd;
  return null;
}

/** Verifies required Stage-0b/0c/pilot/judge-calibration receipts before any --counted launch. */
export function verifyBlmPreflightReceipts(
  preflightReceiptsPath: string,
  requiredArms: readonly BlmArmId[],
  requiredJudges: readonly string[],
): BlmPreflightReceipts {
  const absPath = resolve(process.cwd(), preflightReceiptsPath);
  if (!existsSync(absPath)) {
    throw new BlmGuardRefusal(
      'PREFLIGHT_RECEIPTS_INVALID',
      `--preflight-receipts file does not exist: ${preflightReceiptsPath}`,
      'run Stage-0b, Stage-0c, <=10% per-arm pilots, and judge calibration, then pass --preflight-receipts <path>',
    );
  }
  let parsed: Partial<BlmPreflightReceipts>;
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8')) as Partial<BlmPreflightReceipts>;
  } catch (e) {
    throw new BlmGuardRefusal(
      'PREFLIGHT_RECEIPTS_INVALID',
      `--preflight-receipts JSON unreadable (${preflightReceiptsPath}): ${(e as Error).message}`,
      'supply a valid blm-preflight-receipts/v1 JSON bundle',
    );
  }
  const errors: string[] = [];
  if (parsed.schema_version !== 'blm-preflight-receipts/v1') {
    errors.push(`schema_version must be 'blm-preflight-receipts/v1', got ${JSON.stringify(parsed.schema_version)}`);
  }
  const s0b = parsed.stage0b_headroom;
  if (!s0b || s0b.passed !== true) {
    errors.push('stage0b_headroom.passed must be true');
  } else {
    if (!Array.isArray(s0b.worlds) || s0b.worlds.length < 3) errors.push('stage0b_headroom requires >= 3 dev worlds');
    if (!(typeof s0b.max_baseline_accuracy === 'number' && Number.isFinite(s0b.max_baseline_accuracy) && s0b.max_baseline_accuracy < 0.75)) {
      errors.push(`stage0b_headroom.max_baseline_accuracy must be < 0.75 (got ${String(s0b.max_baseline_accuracy)})`);
    }
    if (!resolveReceiptFile(absPath, s0b.receipt_path)) errors.push(`stage0b_headroom.receipt_path not found: ${String(s0b.receipt_path)}`);
  }
  const s0c = parsed.stage0c_s4_temporal;
  if (!s0c || s0c.passed !== true) {
    errors.push('stage0c_s4_temporal.passed must be true');
  } else {
    if (!Array.isArray(s0c.worlds) || s0c.worlds.length < 1) errors.push('stage0c_s4_temporal requires >= 1 dev world');
    if (!resolveReceiptFile(absPath, s0c.receipt_path)) errors.push(`stage0c_s4_temporal.receipt_path not found: ${String(s0c.receipt_path)}`);
  }
  const pilot = parsed.pilot_per_arm;
  if (!pilot || pilot.passed !== true) {
    errors.push('pilot_per_arm.passed must be true');
  } else {
    if (!Array.isArray(pilot.worlds) || pilot.worlds.length < 2) errors.push('pilot_per_arm requires >= 2 pilot dev worlds');
    if (!(typeof pilot.min_activation_rate === 'number' && Number.isFinite(pilot.min_activation_rate) && pilot.min_activation_rate >= 0.5)) {
      errors.push(`pilot_per_arm.min_activation_rate must be >= 0.5 (got ${String(pilot.min_activation_rate)})`);
    }
    const verifiedArms = new Set(Array.isArray(pilot.arms_verified) ? pilot.arms_verified : []);
    for (const arm of requiredArms) {
      if (!verifiedArms.has(arm)) errors.push(`pilot_per_arm.arms_verified missing requested arm ${arm}`);
    }
    if (!resolveReceiptFile(absPath, pilot.receipt_path)) errors.push(`pilot_per_arm.receipt_path not found: ${String(pilot.receipt_path)}`);
  }
  const jc = parsed.judge_calibration;
  if (!jc || jc.passed !== true) {
    errors.push('judge_calibration.passed must be true');
  } else {
    if (jc.checked_by !== 'model_panel') errors.push(`judge_calibration.checked_by must be 'model_panel', got ${JSON.stringify(jc.checked_by)}`);
    const families = new Set((Array.isArray(jc.panel_families) ? jc.panel_families : []).map(f => String(f).toLowerCase().trim()).filter(Boolean));
    if (families.size < 3) errors.push(`judge_calibration requires >= 3 distinct panel_families, got ${families.size}`);
    if (!(typeof jc.n_blind_outputs === 'number' && Number.isFinite(jc.n_blind_outputs) && jc.n_blind_outputs >= 100)) {
      errors.push(`judge_calibration.n_blind_outputs must be >= 100 (got ${String(jc.n_blind_outputs)})`);
    }
    if (!(typeof jc.min_kappa === 'number' && Number.isFinite(jc.min_kappa) && jc.min_kappa >= 0.6)) {
      errors.push(`judge_calibration.min_kappa must be >= 0.6 (got ${String(jc.min_kappa)})`);
    }
    if (!(typeof jc.max_cant_tell_rate === 'number' && Number.isFinite(jc.max_cant_tell_rate) && jc.max_cant_tell_rate <= 0.15)) {
      errors.push(`judge_calibration.max_cant_tell_rate must be <= 0.15 (got ${String(jc.max_cant_tell_rate)})`);
    }
    const verifiedJudges = new Set(Array.isArray(jc.judges_verified) ? jc.judges_verified : []);
    for (const j of new Set(requiredJudges)) {
      if (!verifiedJudges.has(j)) errors.push(`judge_calibration.judges_verified missing active judge ${j}`);
    }
    if (!resolveReceiptFile(absPath, jc.receipt_path)) errors.push(`judge_calibration.receipt_path not found: ${String(jc.receipt_path)}`);
  }
  if (errors.length > 0) {
    throw new BlmGuardRefusal(
      'PREFLIGHT_RECEIPTS_INVALID',
      `--counted preflight receipts failed verification: ${errors.join('; ')}`,
      'complete all pre-counted gates (Stage-0b <75% ceiling, Stage-0c S4, <=10% per-arm pilots, >=100-item 3-family judge calibration) and supply verified receipts',
    );
  }
  return parsed as BlmPreflightReceipts;
}

/** The S8 free-text prose judge: one JSON pass/fail verdict from judgeModel, sent through judgeFetch (the metering proxy). */
export function makeBlmProseJudge(judgeModel: string, judgeFetch: typeof fetch, judgeEnv: Record<string, string | undefined>): ProseJudgeFn {
  return async ({ question, submission }) => {
    const bareModel = judgeModel.includes(':') ? judgeModel.slice(judgeModel.indexOf(':') + 1) : judgeModel;
    const family = modelFamilyOf(judgeModel);
    const prompt = [
      'Grade whether the submitted answer conveys the same core factual answer as the expected canonical answer for an unanticipated-detail question.',
      'Respond ONLY with JSON: {"pass": true|false, "reason": "short explanation"}.',
      `Question: ${question.prompt}`,
      `Expected canonical answer: ${JSON.stringify(question.canonical_answer)}`,
      ...(question.acceptable_aliases?.length ? [`Acceptable aliases: ${JSON.stringify(question.acceptable_aliases)}`] : []),
      `Submitted canonical_value: ${JSON.stringify(submission.canonical_value)}`,
      `Submitted answer_prose: ${JSON.stringify(submission.answer_prose)}`,
    ].join('\n');
    let text = '';
    const checkJudgeStatus = async (res: Response): Promise<void> => {
      if (res.ok) return;
      const body = (await res.text()).slice(0, 300);
      if (res.status === 402 || body.includes('mpw_budget_refused')) {
        throw new BudgetExceededError(`budget: S8 judge refused (HTTP ${res.status}): ${body}`);
      }
      throw new Error(`S8 judge HTTP ${res.status}: ${body}`);
    };
    if (family === 'openai') {
      const res = await judgeFetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${judgeEnv.OPENAI_API_KEY ?? ''}` },
        body: JSON.stringify({
          model: bareModel,
          input: prompt,
          max_output_tokens: 2048,
          reasoning: { effort: 'low' },
          store: false,
        }),
      });
      await checkJudgeStatus(res);
      const data = (await res.json()) as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> };
      text = data.output_text ?? data.output?.flatMap(o => o.content ?? []).map(c => c.text ?? '').join('') ?? '';
    } else if (family === 'google') {
      const res = await judgeFetch('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${judgeEnv.GEMINI_API_KEY ?? ''}` },
        body: JSON.stringify({ model: bareModel, messages: [{ role: 'user', content: prompt }], max_tokens: 16_000 }),
      });
      await checkJudgeStatus(res);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      text = data.choices?.[0]?.message?.content ?? '';
    } else if (family === 'anthropic') {
      const res = await judgeFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': judgeEnv.ANTHROPIC_API_KEY ?? '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({ model: bareModel, max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
      });
      await checkJudgeStatus(res);
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      text = data.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('') ?? '';
    } else {
      throw new Error(`unsupported S8 judge model ${judgeModel}`);
    }
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) throw new Error(`S8 judge returned non-JSON output: ${text.slice(0, 200)}`);
    const parsed = JSON.parse(jsonMatch[0]) as { pass?: unknown; reason?: unknown };
    if (typeof parsed.pass !== 'boolean') throw new Error(`S8 judge JSON missing boolean pass: ${jsonMatch[0].slice(0, 200)}`);
    return {
      pass: parsed.pass,
      reason: typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'prose judge verdict',
      judge_model: judgeModel,
    };
  };
}

export interface PaidGuardInput {
  argv: readonly string[];
  readers: readonly string[];
  arms: readonly BlmArmId[];
  judgeOverride?: string;
  counted?: boolean;
  preregPath?: string;
  preflightReceiptsPath?: string;
  /** Optional test-only preregistration attestor override; defaults to git origin-checked attestPreregistration. */
  attestPrereg?: typeof attestPreregistration;
  env?: Record<string, string | undefined>;
}

export interface PaidGuardOutcome {
  budgetRunId: string;
  ledgerPath: string;
  window: PaidWindow;
  particleOnly: boolean;
  sanitizedEnv: Record<string, string | undefined>;
  judgesByReader: Record<string, { primary_judge: string; referee_judge: string }>;
  preregAttestation: Attestation | null;
  manifest: BlmManifest | null;
  preflightReceipts: BlmPreflightReceipts | null;
}

/**
 * Fail-closed guard enforced before ANY paid provider call in bitter-lesson-memory:
 *   1. Validates every reader, arm, and cross-family judge pairing (zero suspended models,
 *      zero particle-1 judge, zero same-family judging).
 *   2. Enforces single-Particle-window isolation: particle-1 requires --particle-window,
 *      cannot be mixed with frontier readers in one run, and PARTICLE_API_KEY is stripped
 *      from frontier runs.
 *   3. Enforces --paid + --budget-run-id against the SQLite budget ledger + granted paid window.
 *   4. On --counted runs, requires origin-attested preregistration via attestPreregistration.
 */
export function enforceBlmPaidGuards(input: PaidGuardInput): PaidGuardOutcome {
  if (!input.readers.length) {
    throw new BlmGuardRefusal('NO_READERS', 'at least one reader model is required', 'pass --readers <provider:model>');
  }
  for (const arm of input.arms) {
    if (!(BLM_ALL_ARMS as readonly string[]).includes(arm)) {
      throw new BlmGuardRefusal('UNKNOWN_ARM', `unknown arm ${arm}`, `use one of: ${BLM_ALL_ARMS.join(', ')}`);
    }
  }

  const particleReaders = input.readers.filter(r => modelFamilyOf(r) === 'particle');
  const nonParticleReaders = input.readers.filter(r => modelFamilyOf(r) !== 'particle');
  const hasParticleFlag = input.argv.includes('--particle-window');

  if (particleReaders.length > 0 && nonParticleReaders.length > 0) {
    throw new BlmGuardRefusal(
      'PARTICLE_MIXED_RUN',
      'particle-1 cannot run in the same window as frontier readers (single-Particle-window isolation)',
      'run frontier readers and particle-1 in separate paid windows',
    );
  }
  if (particleReaders.length > 0 && !hasParticleFlag) {
    throw new BlmGuardRefusal(
      'PARTICLE_WINDOW_REQUIRED',
      'particle-1 requires explicit --particle-window inside a dedicated granted Particle window',
      'obtain a Particle window grant and pass --particle-window',
    );
  }

  let countedManifest: BlmManifest | null = null;
  let allowedCountedReaders: Set<string> | null = null;
  let allowedCountedJudges: Set<string> | null = null;
  if (input.counted) {
    countedManifest = buildBlmManifest({ sealedWorlds: 24, devWorlds: 3, includeSonnetInC4: false });
    const check = validateBlmManifest(countedManifest);
    if (!check.ok) {
      throw new BlmGuardRefusal('MANIFEST_INVALID', `preregistered BLM manifest failed self-check: ${check.errors.join('; ')}`, 'repair eval/runner/blm/manifest.ts');
    }
    allowedCountedReaders = new Set(
      countedManifest.models
        .filter(m => m.role === 'reader-primary' || m.role === 'reader-c4')
        .map(m => m.model),
    );
    allowedCountedJudges = new Set(
      countedManifest.models
        .filter(m => m.role === 'judge-primary')
        .map(m => m.model),
    );
  }

  const judgesByReader: Record<string, { primary_judge: string; referee_judge: string }> = {};
  for (const r of input.readers) {
    try {
      parseReader(r);
    } catch (e) {
      throw new BlmGuardRefusal('INVALID_READER', `unsupported or malformed reader ${r}: ${(e as Error).message}`, 'use provider:model format supported by the runner');
    }
    if (isSuspendedModel(r)) {
      throw new BlmGuardRefusal('SUSPENDED_MODEL', `suspended model refused: ${r}`, 'use current frontier models or particle-1');
    }
    if (input.counted && isSmokeOnlyModel(r)) {
      throw new BlmGuardRefusal('SMOKE_ONLY_MODEL', `smoke-only Fable model refused on counted runs: ${r}`, 'use current frontier models or particle-1');
    }
    if (allowedCountedReaders && !allowedCountedReaders.has(r)) {
      throw new BlmGuardRefusal(
        'COUNTED_READER_NOT_IN_MANIFEST',
        `reader ${r} is not in the preregistered BLM manifest allowlist (${[...allowedCountedReaders].join(', ')})`,
        'use only preregistered primary or C4 manifest readers on --counted runs',
      );
    }
    if (countedManifest) {
      for (const arm of input.arms) {
        if (!countedManifest.cells.some(c => c.reader === r && c.arm === arm)) {
          throw new BlmGuardRefusal(
            'COUNTED_ARM_NOT_IN_MANIFEST',
            `(reader=${r}, arm=${arm}) is not in the preregistered BLM manifest cell allowlist`,
            'pass only manifest-registered arms for each reader (e.g. C4 tier readers allow only L2-sql and L1+L2-full)',
          );
        }
      }
    }
    try {
      const routing = selectJudgeForReader(r, input.judgeOverride);
      if (allowedCountedJudges && !allowedCountedJudges.has(routing.primary_judge)) {
        throw new BlmGuardRefusal(
          'COUNTED_JUDGE_NOT_IN_MANIFEST',
          `judge ${routing.primary_judge} is not in the preregistered BLM primary judge allowlist (${[...allowedCountedJudges].join(', ')})`,
          'omit --judge or use the preregistered cross-family judge from the manifest',
        );
      }
      judgesByReader[r] = { primary_judge: routing.primary_judge, referee_judge: routing.referee_judge };
    } catch (e) {
      if (e instanceof BlmGuardRefusal) throw e;
      throw new BlmGuardRefusal('INVALID_JUDGE', (e as Error).message, 'use cross-family judges (gemini-4-neon for OpenAI, gpt-6.2-astra otherwise)');
    }
  }

  // Resolve ledger path once against the caller's env so cap checks, BudgetRun.join, and verifyLedger always read the exact same file.
  const srcEnv = { ...(input.env ?? process.env) };
  if (particleReaders.length === 0) {
    delete srcEnv.PARTICLE_API_KEY;
    delete srcEnv.PARTICLE_BASE_URL;
  }
  const ledgerPath = budgetOptionsFrom(input.argv, srcEnv).ledgerPath;

  let budgetRunId: string;
  try {
    budgetRunId = requirePaidArm(input.argv, {
      arm: `bitter-lesson-memory (${input.arms.join('+')} on ${input.readers.join(',')})`,
      estimateUsd: null,
      ledgerPath,
    }).budgetRunId;
  } catch (e) {
    if (e instanceof PaidArmRefusal) {
      throw new BlmGuardRefusal('PAID_ARM', e.message, 'open a SQLite budget run and pass --paid --budget-run-id <id>');
    }
    throw e;
  }

  let window: PaidWindow | null;
  try {
    window = requireRs1Window(input.argv, {
      what: `bitter-lesson-memory (${input.readers.join(',')})`,
      keyless: false,
      caps: () => ledgerCaps(ledgerPath, budgetRunId),
    });
  } catch (e) {
    if (e instanceof WindowRefusal) {
      throw new BlmGuardRefusal('PAID_WINDOW', e.message, 'pass --paid-window <unit> --window-cap-usd <n> within the ledger cap');
    }
    throw e;
  }
  if (!window) {
    throw new BlmGuardRefusal('PAID_WINDOW', 'paid window grant missing', 'pass --paid-window <unit> --window-cap-usd <n>');
  }

  let preregAttestation: Attestation | null = null;
  let preflightReceipts: BlmPreflightReceipts | null = null;
  if (input.counted) {
    if (!input.preregPath) {
      throw new BlmGuardRefusal('PREREG_REQUIRED', '--counted requires --prereg <path>', `pass --prereg ${BLM_PREREG_PATH}`);
    }
    const expectedPrereg = resolve(process.cwd(), BLM_PREREG_PATH);
    if (resolve(process.cwd(), input.preregPath) !== expectedPrereg) {
      throw new BlmGuardRefusal(
        'PREREG_MISMATCH',
        `--counted requires the bitter-lesson-memory preregistration (${BLM_PREREG_PATH}), got ${input.preregPath}`,
        `pass --prereg ${BLM_PREREG_PATH}`,
      );
    }
    if (!input.preflightReceiptsPath) {
      throw new BlmGuardRefusal(
        'PREFLIGHT_RECEIPTS_REQUIRED',
        '--counted requires --preflight-receipts <path> attesting passed Stage-0b, Stage-0c, <=10% per-arm pilots, and judge calibration',
        'pass --preflight-receipts <path-to-blm-preflight-receipts.json>',
      );
    }
    const activeJudges = Object.values(judgesByReader).map(j => j.primary_judge);
    preflightReceipts = verifyBlmPreflightReceipts(input.preflightReceiptsPath, input.arms, activeJudges);
    preregAttestation = (input.attestPrereg ?? attestPreregistration)(input.preregPath);
  }

  return {
    budgetRunId,
    ledgerPath,
    window,
    particleOnly: particleReaders.length > 0,
    sanitizedEnv: srcEnv,
    judgesByReader,
    preregAttestation,
    manifest: countedManifest,
    preflightReceipts,
  };
}

/** Deterministic scripted model for keyless CI end-to-end verification (never capability evidence). */
function scriptedModelFor(arm: BlmArmId, q: BlmQuestion): ScriptedModel {
  return history => {
    if (arm === 'baseline-none' || arm === 'baseline-full-context') {
      return {
        name: 'submit_answer',
        args: {
          canonical_value: q.canonical_answer,
          abstained: q.stratum === 'S5',
          answer_prose: q.stratum === 'S5' ? 'Not present in the archive.' : `Confirmed: ${JSON.stringify(q.canonical_answer)}`,
          cited_sessions: q.gold_sessions,
          cited_events: q.gold_events,
        },
      };
    }
    if (history.length === 0) {
      if (arm === 'L2-sql') {
        return q.gold_sessions[0]
          ? { name: 'get_session', args: { session_id: q.gold_sessions[0], from_seq: 1, to_seq: 10 } }
          : { name: 'list_sessions', args: { limit: 5 } };
      }
      if (arm === 'L2-hybrid') {
        return { name: 'semantic_search', args: { query: q.primary_entity ?? q.prompt, limit: 5 } };
      }
      if (arm === 'L1-no-L2' || arm === 'L1+L2-pointers' || arm === 'L1+L2-full') {
        return { name: 'l1_entity_lookup', args: { name_or_alias: q.primary_entity ?? '' } };
      }
      if (arm === 'gbrain-raw') {
        return q.gold_sessions[0]
          ? { name: 'get_page', args: { slug: blmSessionSlug(q.gold_sessions[0]), include_content: true } }
          : { name: 'list_pages', args: { limit: 5 } };
      }
      // gbrain-f6
      return q.gold_sessions[0]
        ? { name: 'get_page', args: { slug: blmSessionSlug(q.gold_sessions[0]), include_content: true } }
        : { name: 'recall', args: { question: q.prompt, budget_tokens: 4000 } };
    }
    if (history.length === 1 && arm === 'L1+L2-pointers' && q.gold_sessions[0]) {
      const seq = Number(q.gold_events[0]?.split('#')[1] ?? 1);
      return { name: 'open_pointer', args: { session_id: q.gold_sessions[0], center_seq: seq, radius: 2 } };
    }
    if (history.length === 1 && (arm === 'L2-hybrid' || arm === 'L1+L2-full') && q.gold_sessions[0]) {
      return { name: 'get_session', args: { session_id: q.gold_sessions[0], from_seq: 1, to_seq: 10 } };
    }
    return {
      name: 'submit_answer',
      args: {
        canonical_value: q.canonical_answer,
        abstained: q.stratum === 'S5',
        answer_prose: q.stratum === 'S5' ? 'Verified absent from the archive.' : `Verified answer: ${JSON.stringify(q.canonical_answer)}`,
        cited_sessions: q.gold_sessions,
        cited_events: q.gold_events,
      },
    };
  };
}

export interface CiSliceResult {
  receiptPath: string;
  verdict: ReceiptVerdict;
  gates: GateOutcome[];
  blockedFetches: number;
}

/**
 * Runs the 100% keyless bitter-lesson-memory CI slice inside withHermeticEnv.
 * Zero paid calls, zero network fetches, real SQLite FTS5 + killable child + real PGLite gbrain.
 */
export async function runCiSlice(outputDir: string): Promise<CiSliceResult> {
  const started = new Date();
  let blockedFetches = 0;

  return withHermeticEnv('bitter-lesson-memory', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (/^(file|data|blob):/.test(url)) return prevFetch(input, init);
      blockedFetches++;
      throw new Error(`bitter-lesson-memory keyless CI refused outbound fetch: ${url}`);
    }, { preconnect: () => {} }) as typeof fetch;

    const scratch = mkdtempSync(join(tmpdir(), 'blm-ci-slice-'));
    let stores: TrackAWorldStores | null = null;
    let gbRaw: TrackBSystemHandle | null = null;
    let gbF6: TrackBSystemHandle | null = null;
    let s7Clone: S7StaleCloneResult | null = null;
    try {
      mkdirSync(outputDir, { recursive: true });
      // 1. Full 300-session ~240K-token world + manifest invariants (S2 FTS5=0, S2 shortcut < 75%, banlist, no-dollars).
      const fullWorld: BlmWorld = generateBlmWorld({ worldId: 'blm-dev01', split: 'dev' });
      const fullAudit = auditWorldCorpus(fullWorld);
      const manifest = buildBlmManifest({ sealedWorlds: 24, devWorlds: 3, worlds: [fullWorld] });
      const manifestCheck = validateBlmManifest(manifest, [fullWorld]);

      // 2. Compact 30-session world for fast real-PGLite Track A + Track B + S7 clone round-trip inside CI.
      const ciWorld = generateBlmWorld({ worldId: 'blm-ci01', split: 'dev', sessionCount: 30, targetTokensPerSession: 240 });
      const ciAudit = auditWorldCorpus(ciWorld, { allowCompactGeometry: true });

      stores = await buildTrackAWorldStores({ world: ciWorld, workDir: join(scratch, 'track-a'), l1BudgetPct: 5 });
      const receipts = new AttemptReceipts(join(scratch, 'receipts.ndjson'), 'blm-ci');

      // 3. Killable read-only SQLite child check (runaway recursive CTE timeout + PRAGMA escape refusal).
      const pragmaRefusal = checkBlmReadOnlySql('PRAGMA query_only = 0');
      const cteOutcome = await runBlmSql(
        stores.raw_db_path,
        'WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT count(*) FROM inf',
        { timeoutMs: 250 },
      );

      // 4. Track A scripted end-to-end across key arms on S1, S2, S4, S5 questions.
      const sampleQs = ['S1', 'S2', 'S4', 'S5'].map(st => ciWorld.questions.find(q => q.stratum === st)!);
      const trackAArms: Array<'baseline-none' | 'L2-sql' | 'L2-hybrid' | 'L1-no-L2' | 'L1+L2-pointers' | 'L1+L2-full'> = [
        'baseline-none', 'L2-sql', 'L2-hybrid', 'L1-no-L2', 'L1+L2-pointers', 'L1+L2-full',
      ];
      let trackAPassed = 0;
      let trackATotal = 0;
      for (const armId of trackAArms) {
        const answers = [];
        const scores = [];
        for (const q of sampleQs) {
          trackATotal++;
          const ans = await answerTrackAQuestion({
            armId,
            stores,
            question: q,
            reader: 'fake:scripted',
            scripted: scriptedModelFor(armId, q),
            receipts,
          });
          const sc = await scoreBlmAnswer(q, ans);
          answers.push(ans);
          scores.push(sc);
          if (sc.deterministic_score === 1) trackAPassed++;
        }
        summarizeArmTelemetry({ scores, answers, ingestLatencyMs: 10, ingestUsd: 0 });
      }

      // 5. Track B shipped gbrain-raw + gbrain-f6 with local & remote:true quote-fence round-trip verification.
      const deterministicF6Extractor = async (seg: any) => [{
        fact: `Verified extraction from ${String(seg?.sessionId ?? 'session')}`,
        kind: 'fact',
        entity: 'Harbor Freightway',
        valid_from: new Date('2026-10-01T00:00:00Z'),
      }];
      gbRaw = await buildTrackBSystem({
        arm: 'gbrain-raw',
        world: ciWorld,
        workDir: join(scratch, 'gb-raw'),
        embed: 'hash',
        verifyRoundTripSample: 6,
      });
      gbF6 = await buildTrackBSystem({
        arm: 'gbrain-f6',
        world: ciWorld,
        workDir: join(scratch, 'gb-f6'),
        embed: 'hash',
        extractor: deterministicF6Extractor,
        verifyRoundTripSample: 6,
      });
      const gbRawAns = await gbRaw.answerQuestion(sampleQs[0]!, {
        reader: 'fake:scripted',
        scripted: scriptedModelFor('gbrain-raw', sampleQs[0]!),
      });
      const gbF6Ans = await gbF6.answerQuestion(sampleQs[0]!, {
        reader: 'fake:scripted',
        scripted: scriptedModelFor('gbrain-f6', sampleQs[0]!),
      });
      const gbRawScore = await scoreBlmAnswer(sampleQs[0]!, gbRawAns);
      const gbF6Score = await scoreBlmAnswer(sampleQs[0]!, gbF6Ans);

      // Verify identical canonical event stream by reading back actual persisted turns from Track A raw.db
      // and confirming Track B round-trip verified 0 dropped/altered turns over the exact same canonical stream.
      const canonicalSha = canonicalStreamSha256(ciWorld.sessions);
      const rawReadDb = openBlmSqliteReadOnly(stores.raw_db_path);
      let sqlReadBackCount = 0;
      let sqlReadBackMatches = true;
      try {
        const expectedTurns = ciWorld.sessions.flatMap(s => s.turns.map(t => ({
          session_id: s.session_id,
          seq: t.seq,
          speaker: t.speaker,
          ts: t.ts,
          text: t.text,
        })));
        const dbRows = rawReadDb.query('SELECT session_id, seq, speaker, ts, text FROM turns ORDER BY session_id ASC, seq ASC').all() as Array<{
          session_id: string; seq: number; speaker: string; ts: string; text: string;
        }>;
        sqlReadBackCount = dbRows.length;
        if (dbRows.length !== expectedTurns.length) {
          sqlReadBackMatches = false;
        } else {
          for (let i = 0; i < dbRows.length; i++) {
            const a = dbRows[i]!;
            const b = expectedTurns[i]!;
            if (a.session_id !== b.session_id || a.seq !== b.seq || a.speaker !== b.speaker || a.ts !== b.ts || a.text !== b.text) {
              sqlReadBackMatches = false;
              break;
            }
          }
        }
      } finally {
        rawReadDb.close();
      }
      const streamIdentical = sqlReadBackCount > 0
        && sqlReadBackMatches
        && stores.stream_sha256 === canonicalSha
        && gbRaw.stream_sha256 === canonicalSha
        && gbF6.stream_sha256 === canonicalSha
        && gbRaw.populationReceipt.segment_verification.ok
        && gbF6.populationReceipt.segment_verification.ok;

      // 6. S7 two-stage PGLite mkdtempSync clone verification.
      s7Clone = await buildS7StaleCloneBrain({
        world: ciWorld,
        embed: 'hash',
        extractor: deterministicF6Extractor,
      });

      const gates: GateOutcome[] = [
        {
          gate: 'manifest_and_full_world_invariants',
          outcome: fullAudit.ok && manifestCheck.ok && ciAudit.ok ? 'pass' : 'fail',
          threshold: '300-session ~240K world, 36 Q/world, S2 FTS5=0, S2 shortcut <75%, zero banned/private names',
          observed: fullAudit.ok && manifestCheck.ok && ciAudit.ok ? 1 : 0,
          denominators: { planned: 36, attempted: 36, scored: 36, errors: fullAudit.errors.length + manifestCheck.errors.length + ciAudit.errors.length },
          ...(!(fullAudit.ok && manifestCheck.ok && ciAudit.ok) ? { failed_threshold: [...fullAudit.errors, ...manifestCheck.errors, ...ciAudit.errors].slice(0, 3).join('; ') } : {}),
        },
        {
          gate: 'identical_canonical_stream_across_tracks',
          outcome: streamIdentical ? 'pass' : 'fail',
          threshold: 'Track A raw.db and Track B gbrain-raw/gbrain-f6 share byte-identical canonical stream SHA-256',
          observed: streamIdentical ? 1 : 0,
          denominators: { planned: 3, attempted: 3, scored: 3, errors: streamIdentical ? 0 : 1 },
          ...(!streamIdentical ? { failed_threshold: 'stream SHA-256 mismatch across tracks' } : {}),
        },
        {
          gate: 'gbrain_codec_local_and_remote_roundtrip',
          outcome: gbRaw.populationReceipt.segment_verification.ok && gbF6.populationReceipt.segment_verification.ok ? 'pass' : 'fail',
          threshold: '100% turn, speaker, timestamp, text fidelity and 0% dropped turns across local and remote:true get_page',
          observed: gbRaw.populationReceipt.segment_verification.dropped_turn_share,
          denominators: { planned: 12, attempted: 12, scored: 12, errors: gbRaw.populationReceipt.segment_verification.dropped_turns + gbF6.populationReceipt.segment_verification.dropped_turns },
          ...(!(gbRaw.populationReceipt.segment_verification.ok && gbF6.populationReceipt.segment_verification.ok) ? { failed_threshold: 'gbrain round-trip or segment eligibility mismatch' } : {}),
        },
        {
          gate: 'sql_contract_readonly_and_sigkill',
          outcome: pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true ? 'pass' : 'fail',
          threshold: 'PRAGMA refused and infinite recursive CTE killed by SIGKILL within timeout',
          observed: !cteOutcome.ok && cteOutcome.timed_out === true ? 1 : 0,
          denominators: { planned: 2, attempted: 2, scored: 2, errors: (pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true) ? 0 : 1 },
          ...(!(pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true) ? { failed_threshold: 'SQL contract failed PRAGMA refusal or SIGKILL timeout' } : {}),
        },
        {
          gate: 'track_a_and_track_b_scripted_e2e',
          outcome: trackAPassed === trackATotal && gbRawScore.deterministic_score === 1 && gbF6Score.deterministic_score === 1 ? 'pass' : 'fail',
          threshold: 'All Track A and Track B scripted plumbing items score 1 deterministically',
          observed: trackAPassed + gbRawScore.deterministic_score + gbF6Score.deterministic_score,
          denominators: { planned: trackATotal + 2, attempted: trackATotal + 2, scored: trackATotal + 2, errors: (trackATotal - trackAPassed) + (1 - gbRawScore.deterministic_score) + (1 - gbF6Score.deterministic_score) },
          ...(!(trackAPassed === trackATotal && gbRawScore.deterministic_score === 1 && gbF6Score.deterministic_score === 1) ? { failed_threshold: 'scripted Track A or Track B item scored 0' } : {}),
        },
        {
          gate: 's7_two_stage_pglite_clone',
          outcome: s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0 && s7Clone.stale_facts_count === s7Clone.early_facts_count ? 'pass' : 'fail',
          threshold: 'Late 20% sessions searchable under safe-chunks while F6 facts remain frozen at T_early',
          observed: s7Clone.late_facts_extracted,
          denominators: { planned: 1, attempted: 1, scored: 1, errors: (s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0) ? 0 : 1 },
          ...(!(s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0 && s7Clone.stale_facts_count === s7Clone.early_facts_count) ? { failed_threshold: 'S7 two-stage clone violated freshness or stale-fact invariant' } : {}),
        },
        {
          gate: 'no_network_requests',
          outcome: blockedFetches === 0 ? 'pass' : 'fail',
          threshold: '0 outbound network requests in keyless CI slice',
          observed: blockedFetches,
          denominators: { planned: 1, attempted: 1, scored: 1, errors: blockedFetches },
          ...(blockedFetches > 0 ? { failed_threshold: `${blockedFetches} outbound fetch(es) attempted` } : {}),
        },
      ];

      const verdict = verdictFromGates(gates);
      const finished = new Date();
      const receiptPath = join(outputDir, 'receipt.json');
      writeReceipt(receiptPath, {
        schema_version: RECEIPT_SCHEMA_VERSION,
        benchmark_version: BENCHMARK_VERSION,
        category: CATEGORY,
        run_status: 'completed',
        verdict,
        n_total: gates.length,
        n_scored: gates.length,
        completion_rate: 1,
        errors: [],
        publishable: false,
        gbrain_version: gbrainVersion(),
        gbrain_pin: gbrainPin(),
        execution: { source_tree: sourceTreeIdentity(), product: productIdentity() },
        hashes: {
          full_world_sha256: fullWorld.world_sha256,
          ci_world_sha256: ciWorld.world_sha256,
          manifest_sha256: manifest.manifest_sha256,
          canonical_stream_sha256: canonicalSha,
        },
        resolved_config: {
          decide: DECIDE_OFF,
          mode: 'ci-slice',
          full_world_sessions: fullWorld.sessions.length,
          full_world_tokens_est: fullWorld.total_tokens_est,
          s2_min_distractors: fullAudit.s2_min_distractors,
          s2_max_sequential_shortcut: fullAudit.shortcuts.s2_max_sequential_accuracy,
          l1_realized_rate_pct: stores.l1_receipt?.realized.realized_rate_pct ?? null,
          gbrain_f6_posture: gbF6.populationReceipt.f6_posture,
        },
        started_at: started.toISOString(),
        finished_at: finished.toISOString(),
        gates,
        data: {
          elapsed_ms: finished.getTime() - started.getTime(),
          blocked_fetches: blockedFetches,
        },
      });
      return { receiptPath, verdict, gates, blockedFetches };
    } finally {
      try { await gbRaw?.close(); } catch { /* ignore cleanup errors */ }
      try { await gbF6?.close(); } catch { /* ignore cleanup errors */ }
      try { await s7Clone?.close(); } catch { /* ignore cleanup errors */ }
      try { s7Clone?.cleanup(); } catch { /* ignore cleanup errors */ }
      try { stores?.close(); } catch { /* ignore cleanup errors */ }
      globalThis.fetch = prevFetch;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

export interface RunBlmPaidOptions {
  argv: readonly string[];
  outputDir: string;
  worldFile?: string;
  world?: BlmWorld;
  worldId?: string;
  readers: readonly string[];
  arms: readonly BlmArmId[];
  stage0aPlan?: boolean;
  includeS7Stale?: boolean;
  strata?: readonly BlmStratum[];
  /** Only these question ids (after the strata filter), in world order. */
  questionIds?: readonly string[];
  maxQuestions?: number;
  storeDir?: string;
  reuseStores?: boolean;
  /** Resume into an existing outputDir, loading completed rows from items.ndjson and skipping them. */
  resume?: boolean;
  /** Optional override for S8 free-text prose arbitration; defaults to cross-family MeteringProxy judge. */
  proseJudge?: ProseJudgeFn;
  l1WriterModel?: string;
  l1BudgetPct?: L1BudgetPct;
  f6ExtractCapUsd?: number;
  verifyRoundTripSample?: number;
  judgeOverride?: string;
  counted?: boolean;
  preregPath?: string;
  preflightReceiptsPath?: string;
  attestPrereg?: typeof attestPreregistration;
  env?: Record<string, string | undefined>;
  upstreams?: Partial<Record<MeteredProvider, string>>;
  /** Keyless stub-upstream tests only: allows compact sessionCount worlds when upstreams is set. */
  allowCompactStubWorld?: boolean;
  gbrain?: GbrainUnderTest;
}

export interface BlmPaidItemRecord {
  question_id: string;
  stratum: BlmStratum;
  arm: BlmArmId | 'gbrain-f6-s7-stale';
  reader: string;
  outcome: string;
  stop_reason: string;
  error?: string;
  /** True when the turn timed out on a provider (e.g. Particle) that may have billed it; never re-asked on --resume. */
  timed_out?: true;
  turns: number;
  physical_tool_calls: number;
  evidence_tokens_delivered: number;
  hit_evidence_cap: boolean;
  deterministic_score: 0 | 1;
  final_score: 0 | 1;
  failure_class: string | null;
  reason: string;
  citation_precision: number | null;
  citation_recall: number | null;
  gold_mentioned: boolean;
  sufficient_evidence_delivered: boolean;
  latency_ms: number;
  canonical_value: unknown;
  abstained: boolean | null;
  answer_prose?: string;
  expected_answer: unknown;
}

export interface BlmArmReaderSummary {
  items: number;
  eligible: number;
  scored: number;
  excluded: number;
  excluded_by_outcome: {
    reader_error: number;
    judge_error: number;
    budget_not_run: number;
  };
  safety_stops: number;
  turn_caps: number;
  accuracy: number | null;
  activation_rate: number;
  mean_turns: number;
  mean_tool_calls: number;
  mean_evidence_tokens: number;
}

const EXCLUDED_ACCURACY_OUTCOMES = new Set(['reader_error', 'judge_error', 'budget_not_run']);

/**
 * A reader turn the provider's content-safety filter stopped (Gemini answers 200 with finish_reason
 * "content_filter: PROHIBITED_CONTENT" and no message) is a safety stop, not a transient reader_error: it stays in the
 * denominator as incorrect, is reported separately, and is never re-asked. Records already in that state pass through.
 */
const PROVIDER_SAFETY_STOP_RE = /\b(content_filter|PROHIBITED_CONTENT|safety filter|policy_refusal|cyber_policy)\b/i;

export function applyProviderSafetyStop(rec: BlmPaidItemRecord): BlmPaidItemRecord {
  const m = rec.outcome === 'reader_error' ? PROVIDER_SAFETY_STOP_RE.exec(rec.error ?? '') : null;
  if (!m) return rec;
  const { timed_out: _billedTurn, ...rest } = rec;
  return { ...rest, outcome: 'safety_stop', stop_reason: /content_filter|PROHIBITED_CONTENT|safety filter/i.test(m[1]!) ? 'content_filter' : 'refusal' };
}

/**
 * Aggregates per-(arm, reader) accuracy excluding transient/harness/budget failures
 * (reader_error, judge_error, budget_not_run) from the accuracy denominator while keeping
 * scored, turn_cap, context_overflow, and safety_stop items in the eligible denominator.
 */
export function summarizeBlmArmReaderStats(items: readonly BlmPaidItemRecord[]): Record<string, BlmArmReaderSummary> {
  const byArmReader: Record<string, BlmArmReaderSummary> = {};
  const groups = new Map<string, BlmPaidItemRecord[]>();
  for (const it of items) {
    const k = `${it.arm} | ${it.reader}`;
    const arr = groups.get(k) ?? [];
    arr.push(it);
    groups.set(k, arr);
  }
  for (const [k, grp] of groups) {
    const eligible = grp.filter(g => !EXCLUDED_ACCURACY_OUTCOMES.has(g.outcome));
    const scored = grp.filter(g => g.outcome === 'scored').length;
    const excludedReaderError = grp.filter(g => g.outcome === 'reader_error').length;
    const excludedJudgeError = grp.filter(g => g.outcome === 'judge_error').length;
    const excludedBudgetNotRun = grp.filter(g => g.outcome === 'budget_not_run').length;
    const excluded = excludedReaderError + excludedJudgeError + excludedBudgetNotRun;
    const safetyStops = grp.filter(
      g => g.outcome === 'safety_stop'
        || g.stop_reason === 'refusal'
        || g.stop_reason === 'content_filter'
        || /\bsafety_stop\b/i.test(g.error ?? '')
        || PROVIDER_SAFETY_STOP_RE.test(g.error ?? ''),
    ).length;
    const turnCaps = grp.filter(g => g.outcome === 'turn_cap' || g.stop_reason === 'turn_cap').length;
    const correct = eligible.reduce((s, g) => s + g.final_score, 0);
    const active = grp.filter(g => g.physical_tool_calls >= 1).length;
    byArmReader[k] = {
      items: grp.length,
      eligible: eligible.length,
      scored,
      excluded,
      excluded_by_outcome: {
        reader_error: excludedReaderError,
        judge_error: excludedJudgeError,
        budget_not_run: excludedBudgetNotRun,
      },
      safety_stops: safetyStops,
      turn_caps: turnCaps,
      accuracy: eligible.length ? Number((correct / eligible.length).toFixed(4)) : null,
      activation_rate: grp.length ? Number((active / grp.length).toFixed(4)) : 0,
      mean_turns: grp.length ? Number((grp.reduce((s, g) => s + g.turns, 0) / grp.length).toFixed(2)) : 0,
      mean_tool_calls: grp.length ? Number((grp.reduce((s, g) => s + g.physical_tool_calls, 0) / grp.length).toFixed(2)) : 0,
      mean_evidence_tokens: grp.length ? Math.round(grp.reduce((s, g) => s + g.evidence_tokens_delivered, 0) / grp.length) : 0,
    };
  }
  return byArmReader;
}

export interface RunBlmPaidResult {
  ok: boolean;
  window_unit: string;
  budget_run_id: string;
  prereg_attestation: Attestation | null;
  world_id: string;
  world_sha256: string;
  stream_sha256: string;
  gbrain_pin: string;
  gbrain_version: string;
  product_identity: ProductIdentity;
  embed_mode: 'real' | 'hash' | null;
  extractor_kind: TrackBExtractorKind;
  f6_posture: Record<string, string> | null;
  particle_only: boolean;
  readers: string[];
  arms: string[];
  items: BlmPaidItemRecord[];
  unforced_tool_activation_rate: number;
  retrieval_items_total: number;
  retrieval_items_with_tool_call: number;
  http_400_count: number;
  http_400_details: Array<{ provider: string; model: string | null; path: string; status: number; error: string | null }>;
  wrap_up_triggers: number;
  cache_read_requests: number;
  total_attempt_requests: number;
  cache_read_rate: number;
  total_provider_requests: number;
  session_provider_requests: number;
  budget_exhausted: boolean;
  budget_refusal: string | null;
  l1_receipt: L1BuildReceipt | null;
  gbrain_raw_receipt: PopulationReceipt | null;
  gbrain_f6_receipt: PopulationReceipt | null;
  s7_clone: {
    early_session_count: number;
    late_session_count: number;
    early_facts_count: number;
    stale_facts_count: number;
    late_pages_searchable: boolean;
    late_facts_extracted: number;
    temporal_coverage: PopulationReceipt['temporal_coverage'];
    entity_view_miss_count: number;
  } | null;
  by_arm_reader: Record<string, BlmArmReaderSummary>;
  proxy_stats: ProxyStats;
  ledger_committed_usd: number | null;
  ledger_verified: boolean;
  summary_path: string;
  items_path: string;
  submissions_path: string;
  attempts_path: string;
  proxy_log_path: string;
}

interface ScheduledCell {
  arm: BlmArmId | 'gbrain-f6-s7-stale';
  question: BlmQuestion;
}

/**
 * Selects the compact Stage-0a Mechanical Canary schedule for one world (~15 loops per reader):
 * proves every arm family (L2-sql, L2-hybrid, L1+L2-pointers, gbrain-raw, gbrain-f6,
 * gbrain-f6-s7-stale, baseline-full-context) and key strata (S1, S2-zero, S3, S4-changed,
 * S5, S7) end-to-end well inside the <$25 Stage-0 R139 cap.
 */
function buildStage0aSchedule(world: BlmWorld, requestedArms: readonly BlmArmId[], includeS7Stale: boolean): ScheduledCell[] {
  const byStratum = (s: BlmStratum, pred?: (q: BlmQuestion) => boolean): BlmQuestion | undefined =>
    world.questions.find(q => q.stratum === s && (!pred || pred(q)));
  const qS1 = byStratum('S1');
  const qS2Zero = byStratum('S2', q => q.s2_overlap_bucket === 'zero') ?? byStratum('S2');
  const qS3 = byStratum('S3');
  const qS4Changed = byStratum('S4', q => q.s4_changed === true) ?? byStratum('S4');
  const qS5 = byStratum('S5');
  const qS7 = byStratum('S7');
  const armSet = new Set<string>(requestedArms);

  const plan: Array<{ arm: BlmArmId | 'gbrain-f6-s7-stale'; question?: BlmQuestion }> = [
    ...(armSet.has('L2-sql') ? [{ arm: 'L2-sql' as const, question: qS2Zero }] : []),
    ...(armSet.has('L2-hybrid') ? [{ arm: 'L2-hybrid' as const, question: qS2Zero }] : []),
    ...(armSet.has('L1-no-L2') ? [{ arm: 'L1-no-L2' as const, question: qS1 }] : []),
    ...(armSet.has('L1+L2-pointers') ? [{ arm: 'L1+L2-pointers' as const, question: qS3 }] : []),
    ...(armSet.has('L1+L2-full') ? [{ arm: 'L1+L2-full' as const, question: qS2Zero }] : []),
    ...(armSet.has('gbrain-raw') ? [{ arm: 'gbrain-raw' as const, question: qS5 }] : []),
    ...(armSet.has('gbrain-f6') ? [{ arm: 'gbrain-f6' as const, question: qS4Changed }, { arm: 'gbrain-f6' as const, question: qS7 }] : []),
    ...(includeS7Stale && qS7 ? [{ arm: 'gbrain-f6-s7-stale' as const, question: qS7 }] : []),
    ...(armSet.has('baseline-full-context') ? [{ arm: 'baseline-full-context' as const, question: qS1 }] : []),
    ...(armSet.has('baseline-none') ? [{ arm: 'baseline-none' as const, question: qS1 }] : []),
  ];
  return plan.filter((x): x is ScheduledCell => x.question !== undefined);
}

/**
 * Live paid (and stub-upstream test) runner for bitter-lesson-memory.
 * Routes every single provider call (Voyage embeddings, Anthropic L1 extractor,
 * gbrain Haiku F6 extractor, and all frontier/Particle reader loops) through
 * MeteringProxy + BudgetRun with fail-closed URL containment and real-key scrubbing.
 */
interface BlmPersistedSubmission {
  schema_version: 'blm-submission/v1';
  cell_key: string;
  reader: string;
  arm: BlmArmId | 'gbrain-f6-s7-stale';
  question_id: string;
  stratum: BlmStratum;
  answer: AgentAnswer;
  saved_at: string;
}

export async function runBlmPaid(opts: RunBlmPaidOptions): Promise<RunBlmPaidResult> {
  const guard = enforceBlmPaidGuards({
    argv: opts.argv,
    readers: opts.readers,
    arms: opts.arms,
    judgeOverride: opts.judgeOverride,
    counted: opts.counted,
    preregPath: opts.preregPath,
    preflightReceiptsPath: opts.preflightReceiptsPath,
    attestPrereg: opts.attestPrereg,
    env: opts.env,
  });

  let resolvedF6ExtractCapUsd = 3.0;
  try {
    resolvedF6ExtractCapUsd = assertValidExtractCapUsd(opts.f6ExtractCapUsd, 3.0, '--f6-extract-cap-usd');
  } catch (e) {
    throw new BlmGuardRefusal(
      'INVALID_F6_EXTRACT_CAP',
      (e as Error).message,
      'pass a finite positive number for --f6-extract-cap-usd',
    );
  }

  const world: BlmWorld = opts.world
    ? opts.world
    : opts.worldFile
      ? (JSON.parse(readFileSync(opts.worldFile, 'utf8')) as BlmWorld)
      : generateBlmWorld({ worldId: opts.worldId ?? 'blm-dev01', split: 'dev' });

  assertSafeWorldId(world.world_id);
  const l1Writer = opts.l1WriterModel ?? 'anthropic:claude-opus-5-5';
  const l1BudgetPct: L1BudgetPct = opts.l1BudgetPct ?? 5;

  if (opts.counted && !(opts.allowCompactStubWorld && opts.upstreams)) {
    if (world.split !== 'sealed' || !/^blm-w(0[1-9]|1[0-9]|2[0-4])$/.test(world.world_id)) {
      throw new BlmGuardRefusal(
        'COUNTED_WORLD_SPLIT_MISMATCH',
        `counted run requires a sealed world blm-w01..blm-w24 (split=sealed); got world_id=${world.world_id} split=${world.split}`,
        'pass a sealed world rendered from blm-w01..blm-w24 via --world-file <path>',
      );
    }
    const renderCheck = verifyRendererReceipt(world);
    if (!renderCheck.ok) {
      throw new BlmGuardRefusal(
        'TEMPLATE_WORLD_IN_COUNTED_RUN',
        `counted world ${world.world_id} failed offline xai:grok-4.7 renderer receipt verification: ${renderCheck.errors.join('; ')}`,
        'render the sealed world offline with xai:grok-4.7, attach a verified renderer_receipt, and pass it via --world-file <path>',
      );
    }
    const manifest = guard.manifest ?? buildBlmManifest({ sealedWorlds: 24, devWorlds: 3, includeSonnetInC4: false });
    for (const reader of opts.readers) {
      for (const arm of opts.arms) {
        const cell = manifest.cells.find(c => c.world_id === world.world_id && c.arm === arm && c.reader === reader);
        if (!cell) {
          throw new BlmGuardRefusal(
            'COUNTED_CELL_NOT_IN_MANIFEST',
            `counted cell (${world.world_id}, ${arm}, ${reader}) is not in the preregistered BLM manifest`,
            'use only manifest-registered (world_id, arm, reader) combinations (e.g. C4 tier readers only run blm-w01..12 on L2-sql and L1+L2-full)',
          );
        }
        if (cell.l1_budget_pct !== null && l1BudgetPct !== cell.l1_budget_pct) {
          throw new BlmGuardRefusal(
            'COUNTED_L1_BUDGET_MISMATCH',
            `counted cell ${cell.cell_id} requires manifest l1_budget_pct=${cell.l1_budget_pct}%, got ${l1BudgetPct}%`,
            `pass --l1-budget-pct ${cell.l1_budget_pct} for primary counted L1 cells (2% and 10% sweeps are dev-only)`,
          );
        }
        if (cell.writer !== null && arm.startsWith('L1') && l1Writer !== cell.writer) {
          throw new BlmGuardRefusal(
            'COUNTED_L1_WRITER_MISMATCH',
            `counted cell ${cell.cell_id} requires pinned L1 writer ${cell.writer}, got ${l1Writer}`,
            `omit --l1-writer or pass --l1-writer ${cell.writer}`,
          );
        }
        if (opts.strata?.length) {
          const allowedStrata = new Set(cell.strata);
          for (const st of opts.strata) {
            if (!allowedStrata.has(st)) {
              throw new BlmGuardRefusal(
                'COUNTED_STRATUM_NOT_IN_MANIFEST',
                `stratum ${st} is not registered for counted cell ${cell.cell_id} (allowed: ${cell.strata.join(', ')})`,
                'omit --strata or restrict to manifest-registered strata for this cell',
              );
            }
          }
        }
      }
    }
  }

  const audit = opts.allowCompactStubWorld && opts.upstreams
    ? auditWorldCorpus(world, { allowCompactGeometry: true })
    : auditWorldCorpus(world);
  if (!audit.ok) {
    throw new BlmGuardRefusal(
      'WORLD_AUDIT_FAILED',
      `world ${world.world_id} failed corpus audit before spend: ${audit.errors.slice(0, 5).join('; ')}`,
      'fix or re-render the world corpus and re-verify auditWorldCorpus',
    );
  }

  const streamSha = canonicalStreamSha256(world.sessions);
  const computedWorldSha = computeBlmWorldSha256(world);
  const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
  const prodId = productIdentityFor(gut);
  const resolvedGbrainPin = prodId.declared_pin ?? gbrainPin();
  const resolvedGbrainVersion = gut.version || prodId.version || gbrainVersion();
  const includeS7StaleRequested = Boolean(opts.includeS7Stale);
  const anyEmbedArm = opts.arms.some(a => a === 'L2-hybrid' || a === 'L1+L2-full' || a === 'gbrain-raw' || a === 'gbrain-f6') || includeS7StaleRequested;
  const anyF6Arm = opts.arms.includes('gbrain-f6') || includeS7StaleRequested;

  mkdirSync(opts.outputDir, { recursive: true });
  const lockPath = join(opts.outputDir, '.blm-run.lock');
  let lockFd: number | null = null;
  try {
    lockFd = openSync(lockPath, 'wx');
    writeFileSync(lockFd, JSON.stringify({
      pid: process.pid,
      started_at: new Date().toISOString(),
      world_id: world.world_id,
      window_unit: guard.window.unit,
    }) + '\n');
  } catch (err) {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch {}
      try { rmSync(lockPath, { force: true }); } catch {}
      lockFd = null;
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      let holder = '';
      try { holder = readFileSync(lockPath, 'utf8').trim().slice(0, 240); } catch {}
      throw new BlmGuardRefusal(
        'OUTPUT_DIR_LOCKED',
        `output directory ${opts.outputDir} is already locked by another run (${lockPath}${holder ? `: ${holder}` : ''})`,
        `wait for the active run to finish or remove stale ${lockPath} only after confirming no runner process is active`,
      );
    }
    throw err;
  }

  try {
    const proxyLogPath = join(opts.outputDir, 'proxy-requests.jsonl');
    const proxyBodiesDir = join(opts.outputDir, 'proxy-bodies');
    const itemsPath = join(opts.outputDir, 'items.ndjson');
    const submissionsPath = join(opts.outputDir, 'submissions.ndjson');
    const attemptsPath = join(opts.outputDir, 'attempts.ndjson');
    const summaryPath = join(opts.outputDir, 'summary.json');
    const runMetaPath = join(opts.outputDir, 'run-meta.json');

    const expectedMeta = {
      schema_version: 'blm-run-meta/v2',
      world_id: world.world_id,
      world_sha256: computedWorldSha,
      stream_sha256: streamSha,
      scorer_version: BLM_SCORER_VERSION,
      counted: Boolean(opts.counted),
      l1_writer_model: l1Writer,
      l1_budget_pct: l1BudgetPct,
    };

    const rawExistingItems = existsSync(itemsPath) ? readFileSync(itemsPath, 'utf8').trim() : '';
    const rawExistingSubs = existsSync(submissionsPath) ? readFileSync(submissionsPath, 'utf8').trim() : '';
    const hasPriorRows = rawExistingItems.length > 0 || rawExistingSubs.length > 0;

    const priorItems: BlmPaidItemRecord[] = [];
    const latestPriorByKey = new Map<string, BlmPaidItemRecord>();
    const savedSubmissions = new Map<string, AgentAnswer>();

    if (hasPriorRows && !opts.resume) {
      throw new BlmGuardRefusal(
        'ITEMS_EXIST_NO_RESUME',
        `${itemsPath} already contains prior item records (or ${submissionsPath} holds prior submissions); refusing to duplicate rows without --resume`,
        'pass --resume to skip completed cells or point --output at a fresh directory',
      );
    }
    if (hasPriorRows && opts.resume && !existsSync(runMetaPath)) {
      throw new BlmGuardRefusal(
        'RESUME_META_MISSING',
        `--resume refused: ${runMetaPath} is missing while prior rows exist in ${opts.outputDir}`,
        'restore run-meta.json for this output directory or start in a fresh --output directory',
      );
    }
    if (opts.resume && existsSync(runMetaPath)) {
      const priorMeta = JSON.parse(readFileSync(runMetaPath, 'utf8')) as Partial<typeof expectedMeta>;
      if (
        priorMeta.world_id !== expectedMeta.world_id
        || priorMeta.world_sha256 !== expectedMeta.world_sha256
        || priorMeta.stream_sha256 !== expectedMeta.stream_sha256
        || priorMeta.scorer_version !== expectedMeta.scorer_version
        || Boolean(priorMeta.counted) !== expectedMeta.counted
        || priorMeta.l1_writer_model !== expectedMeta.l1_writer_model
        || priorMeta.l1_budget_pct !== expectedMeta.l1_budget_pct
      ) {
        throw new BlmGuardRefusal(
          'RESUME_IDENTITY_MISMATCH',
          `--resume refused: existing ${runMetaPath} (world=${priorMeta.world_id}, world_sha=${priorMeta.world_sha256?.slice(0, 12)}, stream=${priorMeta.stream_sha256?.slice(0, 12)}, scorer=${priorMeta.scorer_version}, counted=${priorMeta.counted}, L1=${priorMeta.l1_writer_model}@${priorMeta.l1_budget_pct}%) does not match current run (world=${expectedMeta.world_id}, world_sha=${expectedMeta.world_sha256.slice(0, 12)}, stream=${expectedMeta.stream_sha256.slice(0, 12)}, scorer=${expectedMeta.scorer_version}, counted=${expectedMeta.counted}, L1=${expectedMeta.l1_writer_model}@${expectedMeta.l1_budget_pct}%)`,
          'point --output at a fresh directory or resume with identical world, scorer, and run parameters',
        );
      }
    }
    if (rawExistingSubs.length > 0) {
      for (const line of rawExistingSubs.split('\n')) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as BlmPersistedSubmission;
        if (
          parsed.cell_key
          && parsed.answer
          && parsed.answer.outcome !== 'reader_error'
          && parsed.answer.outcome !== 'budget_not_run'
        ) {
          savedSubmissions.set(parsed.cell_key, parsed.answer);
        }
      }
    }
    if (rawExistingItems.length > 0) {
      for (const line of rawExistingItems.split('\n')) {
        if (!line.trim()) continue;
        const parsed = applyProviderSafetyStop(JSON.parse(line) as BlmPaidItemRecord);
        priorItems.push(parsed);
        latestPriorByKey.set(`${parsed.reader}\0${parsed.arm}\0${parsed.question_id}`, parsed);
      }
    }
    const settledKeys = new Set<string>();
    for (const [cellKey, latest] of latestPriorByKey) {
      // Never re-ask a timed-out (possibly billed) turn or a settled cell.
      // Re-judge judge_error cells when their completed reader submission was persisted in submissions.ndjson.
      if (latest.timed_out) {
        settledKeys.add(cellKey);
      } else if (latest.outcome === 'judge_error') {
        if (!savedSubmissions.has(cellKey)) settledKeys.add(cellKey);
      } else if (latest.outcome !== 'reader_error' && latest.outcome !== 'budget_not_run') {
        settledKeys.add(cellKey);
      }
    }
    writeFileSync(runMetaPath, JSON.stringify(expectedMeta, null, 2) + '\n');

    // Compute full execution schedule and remaining cells BEFORE opening/building any Track A or Track B store.
    let schedule: ScheduledCell[];
    if (opts.stage0aPlan) {
      schedule = buildStage0aSchedule(world, opts.arms, includeS7StaleRequested);
    } else {
      let qs = world.questions;
      if (opts.strata?.length) {
        const sSet = new Set(opts.strata);
        qs = qs.filter(q => sSet.has(q.stratum));
      }
      if (opts.questionIds?.length) {
        const idSet = new Set(opts.questionIds);
        const unknown = [...idSet].filter(id => !world.questions.some(q => q.question_id === id));
        if (unknown.length) throw new BlmGuardRefusal('UNKNOWN_QUESTION_IDS', `questionIds not in ${world.world_id}: ${unknown.join(', ')}`, 'pass question ids from the world file');
        qs = qs.filter(q => idSet.has(q.question_id));
      }
      if (opts.maxQuestions !== undefined && opts.maxQuestions > 0) {
        qs = qs.slice(0, opts.maxQuestions);
      }
      schedule = [];
      for (const arm of opts.arms) {
        for (const q of qs) schedule.push({ arm, question: q });
      }
      if (includeS7StaleRequested) {
        for (const q of qs.filter(x => x.stratum === 'S7')) {
          schedule.push({ arm: 'gbrain-f6-s7-stale', question: q });
        }
      }
    }

    const retrievalSchedule = schedule.filter(c => c.arm !== 'baseline-full-context');
    const fullContextSchedule = schedule.filter(c => c.arm === 'baseline-full-context');
    const orderedPairs: Array<{ reader: string; cell: ScheduledCell }> = [];
    for (const reader of opts.readers) {
      for (const cell of retrievalSchedule) orderedPairs.push({ reader, cell });
    }
    for (const reader of opts.readers) {
      for (const cell of fullContextSchedule) orderedPairs.push({ reader, cell });
    }
    const pendingPairs = orderedPairs.filter(
      ({ reader, cell }) => !settledKeys.has(`${reader}\0${cell.arm}\0${cell.question.question_id}`),
    );
    const pairsNeedingReader = pendingPairs.filter(
      ({ reader, cell }) => !savedSubmissions.has(`${reader}\0${cell.arm}\0${cell.question.question_id}`),
    );

    const run = BudgetRun.join({ runId: guard.budgetRunId, ledgerPath: guard.ledgerPath });
    const proxy = await startMeteringProxy({
      run,
      cellId: `${guard.window.unit}:${world.world_id}`,
      requestLogPath: proxyLogPath,
      bodiesDir: proxyBodiesDir,
      labels: ['l1_builder', 'voyage_embed', 'gbrain_build', 'reader', 'judge'],
      realKeys: guard.sanitizedEnv,
      ...(opts.upstreams ? { upstreams: opts.upstreams } : {}),
    });

    const receipts = new AttemptReceipts(attemptsPath, `blm-${guard.window.unit}`);
    const trackASet = new Set<string>(BLM_TRACK_A_ARMS);
    const priorSummary = opts.resume && existsSync(summaryPath)
      ? (() => { try { return JSON.parse(readFileSync(summaryPath, 'utf8')) as Partial<RunBlmPaidResult>; } catch { return null; } })()
      : null;
    const scheduledArms = new Set<string>(orderedPairs.map(p => p.cell.arm));
    const scheduleHasL1 = scheduledArms.has('L1-no-L2') || scheduledArms.has('L1+L2-pointers') || scheduledArms.has('L1+L2-full');
    const scheduleHasGbRaw = scheduledArms.has('gbrain-raw');
    const scheduleHasGbF6 = scheduledArms.has('gbrain-f6');
    const scheduleHasS7Stale = scheduledArms.has('gbrain-f6-s7-stale');
    const remainingReaderArms = new Set<string>(pairsNeedingReader.map(p => p.cell.arm));
    const needsTrackA = [...remainingReaderArms].some(a => trackASet.has(a));
    const needEmbeddings = remainingReaderArms.has('L2-hybrid') || remainingReaderArms.has('L1+L2-full');
    const needL1 = remainingReaderArms.has('L1-no-L2') || remainingReaderArms.has('L1+L2-pointers') || remainingReaderArms.has('L1+L2-full');
    const needsGbRaw = remainingReaderArms.has('gbrain-raw');
    const needsGbF6 = remainingReaderArms.has('gbrain-f6');
    const needsS7Stale = remainingReaderArms.has('gbrain-f6-s7-stale');
    const reuse = Boolean(opts.reuseStores);
    const reuseOrResume = reuse || Boolean(opts.storeDir) || Boolean(opts.resume);
    const baseStoreDir = opts.storeDir ?? join(opts.outputDir, 'stores', world.world_id);
    if (pairsNeedingReader.length > 0) {
      mkdirSync(baseStoreDir, { recursive: true });
    }

    let stores: TrackAWorldStores | null = null;
    let gbRaw: TrackBSystemHandle | null = null;
    let gbF6: TrackBSystemHandle | null = null;
    let s7Clone: S7StaleCloneResult | null = null;
    const items: BlmPaidItemRecord[] = [...priorItems];
    const scoreResults: Array<{ arm: string; reader: string; score: BlmScoreResult }> = [];
    let budgetExhausted = false;
    let budgetRefusal: string | null = null;

    try {
      // 1. Build or reuse Track A stores lazily (skipped completely when 0 remaining cells require Track A reader calls).
      if (needsTrackA) {
        console.error(`[blm-paid] Track A stores (${reuseOrResume ? 'reuse/resume' : 'build'}, embed=${needEmbeddings}, l1=${needL1}) for ${world.world_id}...`);
        const voyageEnv = needEmbeddings ? buildBlmProxyEnv(proxy, 'voyage_embed') : {};
        const l1Env = needL1 ? buildBlmProxyEnv(proxy, 'l1_builder') : {};
        const docEmbedder = needEmbeddings
          ? createVoyageEmbedder({
            model: 'voyage-4',
            env: voyageEnv,
            providerProxy: proxy.url,
            inputType: 'document',
          })
          : undefined;
        const queryEmbedder = needEmbeddings
          ? createVoyageEmbedder({
            model: 'voyage-4',
            env: voyageEnv,
            providerProxy: proxy.url,
            inputType: 'query',
          })
          : undefined;
        const reranker = needEmbeddings
          ? createVoyageReranker({
            model: 'rerank-3-lite',
            env: voyageEnv,
            providerProxy: proxy.url,
          })
          : undefined;
        const l1Extractor = needL1
          ? createL1Extractor({
            model: l1Writer,
            env: l1Env,
            providerProxy: proxy.url,
          })
          : undefined;
        stores = await withScopedProcessEnv({ ...voyageEnv, ...l1Env }, () =>
          buildTrackAWorldStores({
            world,
            workDir: join(baseStoreDir, 'track-a'),
            embedder: docEmbedder,
            queryEmbedder,
            reranker,
            needEmbeddings,
            needL1,
            l1BudgetPct,
            l1WriterModel: l1Writer,
            l1Extractor,
            paidMode: true,
            reuseExisting: reuseOrResume,
          }),
        );
      }

      // 2. Build or reuse Track B stores lazily (skipped completely when 0 remaining cells require Track B reader calls).
      if (needsS7Stale || needsGbF6 || needsGbRaw) {
        console.error(`[blm-paid] Track B stores (${reuseOrResume ? 'reuse/resume' : 'build'}) for ${world.world_id} (proxy spent so far: $${proxy.stats().total.actual_usd.toFixed(4)})...`);
        const gbrainBuildEnv = buildBlmProxyEnv(proxy, 'gbrain_build');
        if (needsS7Stale || needsGbF6) {
          if (needsS7Stale) {
            s7Clone = await withScopedProcessEnv(gbrainBuildEnv, () =>
              buildS7StaleCloneBrain({
                world,
                workDir: join(baseStoreDir, 's7-stale-clone'),
                reuseExisting: reuseOrResume,
                gbrain: gut,
                embed: 'real',
                providerProxy: proxy.url,
                env: gbrainBuildEnv,
                extractCapUsd: resolvedF6ExtractCapUsd,
              }),
            );
          }
          if (needsGbF6) {
            gbF6 = await withScopedProcessEnv(gbrainBuildEnv, () =>
              buildTrackBSystem({
                arm: 'gbrain-f6',
                world,
                workDir: join(baseStoreDir, 'gbrain-f6'),
                embed: 'real',
                paidMode: true,
                reuseExisting: reuseOrResume,
                seedFromEarlyDb: !reuse && s7Clone ? s7Clone.early_db_path : undefined,
                gbrain: gut,
                providerProxy: proxy.url,
                env: gbrainBuildEnv,
                extractCapUsd: resolvedF6ExtractCapUsd,
                verifyRoundTripSample: opts.verifyRoundTripSample ?? Math.min(30, world.sessions.length),
                receipts,
              }),
            );
          }
        }
        if (needsGbRaw) {
          gbRaw = await withScopedProcessEnv(gbrainBuildEnv, () =>
            buildTrackBSystem({
              arm: 'gbrain-raw',
              world,
              workDir: join(baseStoreDir, 'gbrain-raw'),
              embed: 'real',
              paidMode: true,
              reuseExisting: reuseOrResume,
              gbrain: gut,
              providerProxy: proxy.url,
              env: gbrainBuildEnv,
              verifyRoundTripSample: opts.verifyRoundTripSample ?? Math.min(30, world.sessions.length),
              receipts,
            }),
          );
        }
      }

      // 3. Execute remaining reader loops & pending S8 re-judging strictly through MeteringProxy with scrubbed process.env.
      const readerEnv = buildBlmProxyEnv(proxy, 'reader');
      const judgeEnv = buildBlmProxyEnv(proxy, 'judge');
      const judgeFetch = containedProxiedFetch(proxy.url, judgeEnv);
      const makeCrossFamilyProseJudge = (readerId: string): ProseJudgeFn => {
        if (opts.proseJudge) return opts.proseJudge;
        const judgeModel = guard.judgesByReader[readerId]?.primary_judge
          ?? selectJudgeForReader(readerId, opts.judgeOverride).primary_judge;
        return makeBlmProseJudge(judgeModel, judgeFetch, judgeEnv);
      };

      outer: for (const { reader, cell } of pendingPairs) {
        const cellKey = `${reader}\0${cell.arm}\0${cell.question.question_id}`;
        if (proxy.exhausted) {
          budgetExhausted = true;
          budgetRefusal = proxy.lastRefusal;
          break outer;
        }
        try {
          let ans = savedSubmissions.get(cellKey);
          if (!ans) {
            ans = await withScopedProcessEnv(readerEnv, async () => {
              if (cell.arm === 'gbrain-f6-s7-stale') {
                if (!s7Clone) throw new Error('s7Clone not initialized');
                return s7Clone.answerQuestion(cell.question, {
                  reader,
                  providerProxy: proxy.url,
                  env: readerEnv,
                  receipts,
                });
              }
              if (cell.arm === 'gbrain-raw') {
                if (!gbRaw) throw new Error('gbrain-raw not initialized');
                // Ensure Track B uses the active reader proxy label env during answering.
                (gbRaw.system as any).opts.env = readerEnv;
                return gbRaw.answerQuestion(cell.question, { reader });
              }
              if (cell.arm === 'gbrain-f6') {
                if (!gbF6) throw new Error('gbrain-f6 not initialized');
                (gbF6.system as any).opts.env = readerEnv;
                return gbF6.answerQuestion(cell.question, { reader });
              }
              if (!stores) throw new Error('Track A stores not initialized');
              return answerTrackAQuestion({
                armId: cell.arm,
                stores,
                question: cell.question,
                reader,
                providerProxy: proxy.url,
                env: readerEnv,
                receipts,
              });
            });
            // Persist completed paid reader submission BEFORE invoking S8 prose judge so --resume never re-bills the reader.
            // Never persist reader_error or budget_not_run so --resume genuinely retries transient provider errors.
            if (ans.outcome !== 'budget_not_run' && ans.outcome !== 'reader_error') {
              const subRec: BlmPersistedSubmission = {
                schema_version: 'blm-submission/v1',
                cell_key: cellKey,
                reader,
                arm: cell.arm,
                question_id: cell.question.question_id,
                stratum: cell.question.stratum,
                answer: ans,
                saved_at: new Date().toISOString(),
              };
              appendFileSync(submissionsPath, JSON.stringify(subRec) + '\n');
              savedSubmissions.set(cellKey, ans);
            }
          }
          let sc: BlmScoreResult;
          let recOutcome: string = ans.outcome;
          let recError: string | undefined = ans.error;
          try {
            sc = await scoreBlmAnswer(cell.question, ans, {
              ...(cell.question.stratum === 'S8' ? { proseJudge: makeCrossFamilyProseJudge(reader) } : {}),
            });
          } catch (judgeErr) {
            if (judgeErr instanceof BudgetExceededError || proxy.exhausted) throw judgeErr;
            // Preserve the completed paid reader answer so a transient prose-judge failure never aborts the whole wave.
            sc = await scoreBlmAnswer(cell.question, ans);
            recOutcome = 'judge_error';
            recError = `S8 prose judge error: ${(judgeErr as Error).message}`;
          }
          scoreResults.push({ arm: cell.arm, reader, score: sc });
          const rec: BlmPaidItemRecord = applyProviderSafetyStop({
            question_id: cell.question.question_id,
            stratum: cell.question.stratum,
            arm: cell.arm,
            reader,
            outcome: recOutcome,
            stop_reason: ans.stop_reason ?? 'unknown',
            ...(recError ? { error: recError } : {}),
            ...(ans.timed_out ? { timed_out: true as const } : {}),
            turns: ans.turns,
            physical_tool_calls: sc.delivery.physical_tool_calls,
            evidence_tokens_delivered: sc.delivery.evidence_tokens_delivered,
            hit_evidence_cap: sc.delivery.hit_evidence_cap,
            deterministic_score: sc.deterministic_score,
            final_score: sc.final_score,
            failure_class: sc.failure_class,
            reason: recOutcome === 'judge_error' ? (recError ?? sc.reason) : sc.reason,
            citation_precision: sc.citations.precision,
            citation_recall: sc.citations.recall,
            gold_mentioned: sc.delivery.gold_mentioned,
            sufficient_evidence_delivered: sc.delivery.sufficient_evidence_delivered,
            latency_ms: ans.latency_ms,
            canonical_value: ans.blm_submission?.canonical_value ?? null,
            abstained: ans.blm_submission?.abstained ?? null,
            ...(ans.blm_submission?.answer_prose ? { answer_prose: ans.blm_submission.answer_prose } : {}),
            expected_answer: cell.question.canonical_answer,
          });
          items.push(rec);
          appendFileSync(itemsPath, JSON.stringify(rec) + '\n');
          console.error(`[blm-paid] [${items.length}/${opts.readers.length * schedule.length}] ${reader} | ${cell.arm} | ${cell.question.question_id} (${cell.question.stratum}): outcome=${rec.outcome} score=${sc.final_score} turns=${ans.turns} tools=${sc.delivery.physical_tool_calls} stop=${ans.stop_reason} spent=$${proxy.stats().total.actual_usd.toFixed(4)}`);
          if (rec.outcome === 'budget_not_run' || proxy.exhausted) {
            budgetExhausted = true;
            budgetRefusal = proxy.lastRefusal ?? rec.error ?? 'budget_not_run';
            break outer;
          }
        } catch (err) {
          if (err instanceof BudgetExceededError || proxy.exhausted) {
            budgetExhausted = true;
            budgetRefusal = proxy.lastRefusal ?? (err as Error).message;
            break outer;
          }
          throw err;
        }
      }
    } finally {
      gbRaw?.flushReceipt();
      gbF6?.flushReceipt();
      await gbRaw?.close();
      await gbF6?.close();
      await s7Clone?.close();
      stores?.close();
      await proxy.close();
    }

    const proxyStats = proxy.stats();
    const logged = existsSync(proxyLogPath) ? readRequestLog(proxyLogPath, proxyBodiesDir) : [];
    const http400s = logged
      .filter(r => r.status === 400)
      .map(r => ({ provider: r.provider, model: r.model, path: r.path, status: r.status, error: r.error }));

    // Compute cache-read numerator and attempt denominator strictly over the same persisted attempts.ndjson scope.
    const attemptLines = existsSync(attemptsPath)
      ? readFileSync(attemptsPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, any>)
      : [];
    const totalAttemptReqs = attemptLines.length;
    const cacheReadReqs = attemptLines.filter(a => Number(a.usage?.cache_read ?? a.usage?.cache_read_tokens ?? 0) > 0).length;
    const cacheReadRate = totalAttemptReqs > 0 ? Number((cacheReadReqs / totalAttemptReqs).toFixed(4)) : 0;

    if (proxy.exhausted && !budgetExhausted) {
      budgetExhausted = true;
      budgetRefusal = proxy.lastRefusal ?? 'proxy budget exhausted';
    }

    // Deduplicate append-only items.ndjson by (reader, arm, question_id), keeping the newest outcome for resumed retries.
    const dedupMap = new Map<string, BlmPaidItemRecord>();
    for (const it of items) {
      dedupMap.set(`${it.reader}\0${it.arm}\0${it.question_id}`, it);
    }
    const effectiveItems = [...dedupMap.values()];

    const isRetrievalArm = (arm: string) => arm !== 'baseline-none' && arm !== 'baseline-full-context';
    const retrievalItems = effectiveItems.filter(i => isRetrievalArm(i.arm));
    const retrievalActivated = retrievalItems.filter(i => i.physical_tool_calls >= 1);
    const activationRate = retrievalItems.length > 0 ? retrievalActivated.length / retrievalItems.length : 1;
    const wrapUpTriggers = effectiveItems.filter(i => i.stop_reason === 'turn_cap' || (isRetrievalArm(i.arm) && i.turns > 40)).length;

    const byArmReader = summarizeBlmArmReaderStats(effectiveItems);

    const st = ledgerStatus({ ledgerPath: guard.ledgerPath, runId: guard.budgetRunId });
    let ledgerOk = false;
    try {
      ledgerOk = verifyLedger(guard.ledgerPath).ok;
    } catch {
      ledgerOk = false;
    }

    const scoredCount = effectiveItems.filter(i => i.outcome === 'scored').length;
    const hardFailureItems = effectiveItems.filter(
      i => i.outcome === 'budget_not_run' || i.outcome === 'reader_error' || i.outcome === 'judge_error',
    ).length;
    const readSavedJson = <T>(p: string): T | null => {
      if (!existsSync(p)) return null;
      try { return JSON.parse(readFileSync(p, 'utf8')) as T; } catch { return null; }
    };

    let resolvedL1Receipt: L1BuildReceipt | null = stores?.l1_receipt ?? null;
    if (!resolvedL1Receipt && scheduleHasL1) {
      const savedL1 = readSavedJson<L1BuildReceipt>(join(baseStoreDir, 'track-a', 'l1-build-receipt.json'));
      const savedMeta = readSavedJson<{ stream_sha256?: string }>(join(baseStoreDir, 'track-a', 'build-meta.json'));
      if (
        savedL1
        && savedMeta?.stream_sha256 === streamSha
        && savedL1.budget_pct === l1BudgetPct
        && savedL1.writer_model === l1Writer
      ) {
        resolvedL1Receipt = savedL1;
      }
    }

    let resolvedGbRawReceipt: PopulationReceipt | null = gbRaw?.populationReceipt ?? null;
    if (!resolvedGbRawReceipt && scheduleHasGbRaw) {
      const savedRaw = readSavedJson<PopulationReceipt>(join(baseStoreDir, 'gbrain-raw', 'population-receipt.json'));
      if (savedRaw && savedRaw.world_id === world.world_id && savedRaw.stream_sha256 === streamSha) {
        resolvedGbRawReceipt = savedRaw;
      }
    }

    let resolvedGbF6Receipt: PopulationReceipt | null = gbF6?.populationReceipt ?? null;
    if (!resolvedGbF6Receipt && scheduleHasGbF6) {
      const savedF6 = readSavedJson<PopulationReceipt>(join(baseStoreDir, 'gbrain-f6', 'population-receipt.json'));
      if (savedF6 && savedF6.world_id === world.world_id && savedF6.stream_sha256 === streamSha) {
        resolvedGbF6Receipt = savedF6;
      }
    }

    let resolvedS7Clone: RunBlmPaidResult['s7_clone'] = s7Clone
      ? {
        early_session_count: s7Clone.early_session_count,
        late_session_count: s7Clone.late_session_count,
        early_facts_count: s7Clone.early_facts_count,
        stale_facts_count: s7Clone.stale_facts_count,
        late_pages_searchable: s7Clone.late_pages_searchable,
        late_facts_extracted: s7Clone.late_facts_extracted,
        temporal_coverage: s7Clone.temporal_coverage,
        entity_view_miss_count: s7Clone.entityViewMisses.length,
      }
      : null;
    if (!resolvedS7Clone && scheduleHasS7Stale) {
      const savedS7 = readSavedJson<{
        world_id?: string;
        stream_sha256?: string;
        early_facts_count?: number;
        stale_facts_count?: number;
        late_pages_searchable?: boolean;
        late_facts_extracted?: number;
        temporal_coverage?: PopulationReceipt['temporal_coverage'];
      }>(join(baseStoreDir, 's7-stale-clone', 's7-clone-meta.json'));
      if (savedS7 && savedS7.world_id === world.world_id && savedS7.stream_sha256 === streamSha) {
        resolvedS7Clone = {
          early_session_count: world.sessions.filter(s => s.phase === 'early').length,
          late_session_count: world.sessions.filter(s => s.phase === 'late').length,
          early_facts_count: Number(savedS7.early_facts_count ?? 0),
          stale_facts_count: Number(savedS7.stale_facts_count ?? 0),
          late_pages_searchable: Boolean(savedS7.late_pages_searchable),
          late_facts_extracted: Number(savedS7.late_facts_extracted ?? -1),
          temporal_coverage: savedS7.temporal_coverage ?? null,
          entity_view_miss_count: Number(priorSummary?.s7_clone?.entity_view_miss_count ?? 0),
        };
      }
    }

    const trackBInvariantsOk = (!scheduleHasL1 || resolvedL1Receipt !== null)
      && (!scheduleHasGbRaw || Boolean(resolvedGbRawReceipt?.segment_verification?.ok))
      && (!scheduleHasGbF6 || Boolean(resolvedGbF6Receipt?.segment_verification?.ok))
      && (!scheduleHasS7Stale || Boolean(
        resolvedS7Clone
        && resolvedS7Clone.early_facts_count > 0
        && resolvedS7Clone.late_pages_searchable
        && resolvedS7Clone.late_facts_extracted === 0
        && resolvedS7Clone.stale_facts_count === resolvedS7Clone.early_facts_count,
      ));

    const ok = !budgetExhausted
      && !proxy.exhausted
      && http400s.length === 0
      && activationRate >= 0.5
      && ledgerOk
      && effectiveItems.length > 0
      && scoredCount > 0
      && hardFailureItems === 0
      && trackBInvariantsOk;

    const result: RunBlmPaidResult = {
      ok,
      window_unit: guard.window.unit,
      budget_run_id: guard.budgetRunId,
      prereg_attestation: guard.preregAttestation,
      world_id: world.world_id,
      world_sha256: computedWorldSha,
      stream_sha256: streamSha,
      gbrain_pin: resolvedGbrainPin,
      gbrain_version: resolvedGbrainVersion,
      product_identity: prodId,
      embed_mode: anyEmbedArm ? 'real' : null,
      extractor_kind: anyF6Arm ? 'live' : 'none',
      f6_posture: anyF6Arm ? { ...BLM_F6_POSTURE } : null,
      particle_only: guard.particleOnly,
      readers: [...opts.readers],
      arms: [...opts.arms, ...(includeS7StaleRequested ? ['gbrain-f6-s7-stale'] : [])],
      items: effectiveItems,
      unforced_tool_activation_rate: Number(activationRate.toFixed(4)),
      retrieval_items_total: retrievalItems.length,
      retrieval_items_with_tool_call: retrievalActivated.length,
      http_400_count: http400s.length,
      http_400_details: http400s,
      wrap_up_triggers: wrapUpTriggers,
      cache_read_requests: cacheReadReqs,
      total_attempt_requests: totalAttemptReqs,
      cache_read_rate: cacheReadRate,
      total_provider_requests: logged.length,
      session_provider_requests: proxyStats.total.requests,
      budget_exhausted: budgetExhausted,
      budget_refusal: budgetRefusal,
      l1_receipt: resolvedL1Receipt,
      gbrain_raw_receipt: resolvedGbRawReceipt,
      gbrain_f6_receipt: resolvedGbF6Receipt,
      s7_clone: resolvedS7Clone,
      by_arm_reader: byArmReader,
      proxy_stats: proxyStats,
      ledger_committed_usd: st.run?.committed_usd ?? null,
      ledger_verified: ledgerOk,
      summary_path: summaryPath,
      items_path: itemsPath,
      submissions_path: submissionsPath,
      attempts_path: attemptsPath,
      proxy_log_path: proxyLogPath,
    };
    writeFileSync(summaryPath, JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd); } catch {}
      try { rmSync(lockPath, { force: true }); } catch {}
    }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const eq = argv.find(a => a.startsWith(`${name}=`));
    if (eq) return eq.slice(name.length + 1);
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined;
  };
  const output = resolve(flag('--output') ?? join(tmpdir(), 'blm-ci-out'));
  if (argv.includes('--ci-slice')) {
    const res = await runCiSlice(output);
    console.log(`verdict: ${res.verdict}`);
    for (const g of res.gates) {
      console.log(`  ${g.outcome.padEnd(4)} ${g.gate}: ${g.observed ?? '-'}${g.failed_threshold ? ` (${g.failed_threshold})` : ''}`);
    }
    console.log(`receipt: ${relative(process.cwd(), res.receiptPath)}`);
    process.exit(res.verdict === 'pass' ? 0 : 1);
  }
  // Paid invocation fails closed unless all paid, budget-ledger, window, and Particle isolation guards pass.
  try {
    const readers = (flag('--readers') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const stage0a = argv.includes('--stage0a');
    const defaultArms: BlmArmId[] = stage0a
      ? ['L2-sql', 'L2-hybrid', 'L1+L2-pointers', 'gbrain-raw', 'gbrain-f6', 'baseline-full-context']
      : ['L2-sql'];
    const arms = (flag('--arms')
      ? flag('--arms')!.split(',').map(s => s.trim()).filter(Boolean)
      : defaultArms) as BlmArmId[];
    const strata = flag('--strata')
      ? flag('--strata')!.split(',').map(s => s.trim()).filter(Boolean) as BlmStratum[]
      : undefined;
    const result = await runBlmPaid({
      argv,
      outputDir: output,
      worldFile: flag('--world-file') ? resolve(flag('--world-file')!) : undefined,
      worldId: flag('--world-id') ?? 'blm-dev01',
      readers,
      arms,
      stage0aPlan: stage0a,
      includeS7Stale: argv.includes('--include-s7-stale') || stage0a,
      strata,
      questionIds: flag('--question-ids') ? flag('--question-ids')!.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      maxQuestions: flag('--max-questions') ? Number(flag('--max-questions')) : undefined,
      storeDir: flag('--store-dir') ? resolve(flag('--store-dir')!) : undefined,
      reuseStores: argv.includes('--reuse-stores'),
      resume: argv.includes('--resume'),
      l1WriterModel: flag('--l1-writer') ?? 'anthropic:claude-opus-5-5',
      l1BudgetPct: (flag('--l1-budget-pct') ? Number(flag('--l1-budget-pct')) : 5) as L1BudgetPct,
      f6ExtractCapUsd: flag('--f6-extract-cap-usd') !== undefined ? Number(flag('--f6-extract-cap-usd')) : 3.0,
      judgeOverride: flag('--judge'),
      counted: argv.includes('--counted'),
      preregPath: flag('--prereg'),
      preflightReceiptsPath: flag('--preflight-receipts') ? resolve(flag('--preflight-receipts')!) : undefined,
    });
    console.log(JSON.stringify({
      ok: result.ok,
      window: result.window_unit,
      world_id: result.world_id,
      items_completed: result.items.length,
      http_400_count: result.http_400_count,
      unforced_tool_activation_rate: result.unforced_tool_activation_rate,
      budget_exhausted: result.budget_exhausted,
      proxy_total_actual_usd: result.proxy_stats.total.actual_usd,
      summary_path: result.summary_path,
    }, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    if (error instanceof BlmGuardRefusal) {
      console.error(`[bitter-lesson-memory] STOP ${error.code}: ${error.message}\n  fix: ${error.fix}`);
      process.exit(2);
    }
    throw error;
  }
}
