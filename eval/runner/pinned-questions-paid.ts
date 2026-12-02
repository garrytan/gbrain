/**
 * Pinned questions, paid arm: when the notes behind a pinned answer change and
 * gbrain refreshes it with a real model, is the refreshed answer correct?
 *
 * The keyless category (eval/runner/pinned-questions.ts) scores stale flags with
 * a scripted oracle. This arm runs the product path with the model under test:
 * per model and seed, on a fresh in-memory PGLite brain through gbrain's own
 * operation handlers and pinned-question service, as the trusted local owner:
 *   1. The world's pages are written with put_page and its facts with remember
 *      (eval/generators/pinned-questions-gen.ts).
 *   2. `models.standing_questions` is set to the model under test and each
 *      company's question is pinned with its entity scope. No chat function is
 *      injected: gbrain's gateway makes the call (the product path).
 *   3. Company by company: its one controlled change is applied, its question
 *      is refreshed with refreshQuestion (no injected chat), and questionStatus
 *      is read for the refreshed answer and its stale flags.
 *   4. Every first answer is graded against the ledger before the change and
 *      every refreshed answer against the ledger after it, by a judge from
 *      another family (judgeFor), called through the same gateway; beside each
 *      judge label sits a deterministic rule label from the unique synthetic
 *      tokens, for the judge agreement check (judgeAgreement).
 *
 * Paid: the run joins an open eval budget ledger run (--paid with --budget-run-id ID, checked by requirePaidArm like
 * every paid runner here); every request goes through the ledger's fetch guard.
 * A run the budget ledger stopped resumes from checkpoint.ndjson in --output and
 * never re-asks a finished (model, seed) unit; a crash ends a paid stage, and it
 * needs a fresh --output. Tests use the keyless mode
 * (runPinnedQuestionsPaid with a transport): gbrain's test chat transport, a
 * placeholder key, dead upstream base URLs and no provider keys.
 *
 * Usage: bun eval/runner/pinned-questions-paid.ts --models claude-opus-5-5,particle:particle-1,gpt-6.2-sol
 *   [--stage dev|pilot|judge-check|counted] [--seeds 1,2,3] [--companies 24] [--max-output-tokens N] --output <dir>
 *   [--gbrain <checkout>[@ref]] --paid --budget-run-id ID
 * --stage picks the preregistered seeds (pilot 21; judge-check 21-23 into the pilot's --output; counted 11-20), and
 * --seeds overrides them. --max-output-tokens sets cycle.standing_questions.max_output_tokens for the raised-cap arm.
 * --stage stale-probes --judge-check <receipt.judge-check.json> judges the stale probes (runStaleProbes) and asks no
 * model under test; a counted launch needs --judge-check and --stale-probes <receipt.stale-probes.json>.
 */
import './budget-ledger.ts';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { OperationContext } from 'gbrain/operations';
import { BudgetExceededError, budgetOptionsFrom, chatPrice, paidRequestGuardActive, receiptCost, startPaidRun, type RunSummary } from './budget-ledger.ts';
import { gbrainSpecFrom, importGbrain, overlaySummary, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin } from './gbrain-version.ts';
import { HERMETIC_KEY_PATTERN, redactUrlPasswords, withHermeticEnv } from './hermetic-env.ts';
import { acceptsTemperature } from './openai-judge-shim.ts';
import { PaidArmRefusal, requirePaidArm } from './paid-arm.ts';
import { readB1PanelReceipt, requireB1PaidWindow } from './b1-audit/paid-window.ts';
import { ProbeAccounting } from './probe-accounting.ts';
import { KEY_PATTERNS } from './q1/secret-scan.ts';
import { comparisonFamily, pairedComparison } from './pinned-questions-stats.ts';
import { cohenKappa as kappaOf } from './stats/agreement.ts';
import { BENCHMARK_VERSION, RECEIPT_SCHEMA_VERSION, noModelSpend, sourceTreeIdentity, writeReceipt, type Receipt } from './receipt.ts';
import {
  CLAIMS, CONTRADICTION_CLASSES, DEV_SEEDS, PINNED_QUESTIONS_GENERATOR_VERSION, generatePinnedQuestionsWorld,
  type Claim, type MutationClass, type PqCompany, type PqWorld,
} from '../generators/pinned-questions-gen.ts';

export const CATEGORY = 'pinned-questions-paid';

/** The GST-3682 comparison set: frontier Opus and GPT plus the primary low-cost model (CLAUDE.md "Choose models"). */
export const PINNED_QUESTIONS_MODELS_UNDER_TEST = ['anthropic:claude-opus-5-5', 'particle:particle-1', 'openai:gpt-6.2-sol'] as const;
/** The 18-Papers B1 non-Particle frontier default set (particle-1 runs separately in its own isolated paid window). */
export const B1_FRONTIER_MODELS_UNDER_TEST = ['anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol', 'google:gemini-4-neon'] as const;
/** The 18-Papers B1 full comparison set (2026-12-01): all three frontier families plus particle-1 in an isolated cell. */
export const B1_PINNED_QUESTIONS_MODELS_UNDER_TEST = [...B1_FRONTIER_MODELS_UNDER_TEST, 'particle:particle-1'] as const;
export const B1_INTERIM_SEED_COUNT = 5;
/** Judges, never grading their own family: GPT-6.2 Astra grades Claude, Google and Particle rows, Opus 5.5 grades GPT rows. */
export const PINNED_QUESTIONS_JUDGES = ['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5'] as const;

export const JUDGE_RUBRICS = ['single-answer', 'conflict-aware'] as const;
export type JudgeRubric = typeof JUDGE_RUBRICS[number];

export const JUDGE_LABELS = ['correct', 'stale', 'wrong', 'missing'] as const;
export type JudgeLabel = typeof JUDGE_LABELS[number];
export type RuleLabel = 'correct' | 'stale' | 'missing' | 'ambiguous';

/** Wait for one pin or refresh call: kept at 300s (gbrain's maximum), so slow thinking models such as Gemini 4 Neon finish cleanly instead of timing out. */
export const WAIT_MS = 300_000;
export const JUDGE_MAX_TOKENS = 8_192;
/** Sent to Particle through gbrain's provider_chat_options: its default, sent explicitly (CLAUDE.md "Choose models"). */
export const PARTICLE_REASONING_EFFORT = 'high';
/** gbrain's config key for one refresh call's output cap (src/core/questions/refresh.ts MAX_OUTPUT_TOKENS_KEY); default is 8,192 on v0.60.793.0+ (2,000 on earlier builds). */
export const MAX_OUTPUT_TOKENS_KEY = 'cycle.standing_questions.max_output_tokens';
/**
 * The GST-3682 preregistration's stages and their seeds. The pilot (a tenth of the counted seeds) checks that refresh ran with
 * each model and that every question could be supplied. A tenth can't give each judge JUDGE_MIN_LABELS outputs, so the
 * judge-check stage runs into the pilot's --output, resumes seed 21 from its checkpoint and adds seeds 22 and 23.
 */
export const STAGE_SEEDS = { dev: DEV_SEEDS, pilot: [21], 'judge-check': [21, 22, 23], counted: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] } as const;
/**
 * The 18-Papers B1 preregistration's fresh disjoint seeds (zero overlap with GST-3682 seeds 11-23).
 * Judge-check uses 4 seeds (25..28 = 96 companies/model) so both primary conflict-aware and secondary
 * single-answer bridge calibrations clear >= 100 decided outputs per model (72 non-contradiction + 60 stale probes = 132).
 */
export const B1_STAGE_SEEDS = { dev: DEV_SEEDS, pilot: [25], 'judge-check': [25, 26, 27, 28], counted: [31, 32, 33, 34, 35, 36, 37, 38, 39, 40] } as const;
export type Stage = keyof typeof STAGE_SEEDS;
export type Campaign = 'gst3682' | 'b1';

/**
 * Enforce campaign-to-rubric contracts so an operator slip cannot spend a paid B1 stage under the
 * wrong primary rubric or grade GST-3682 seeds with the B1 conflict-aware rubric.
 */
export function resolveCampaignRubrics(
  campaign: Campaign,
  rubricFlag?: string,
  secondaryFlag?: string,
  stage?: string,
): { rubric: JudgeRubric; secondaryRubric?: JudgeRubric } {
  if (rubricFlag !== undefined && !(JUDGE_RUBRICS as readonly string[]).includes(rubricFlag)) {
    throw new Error(`--rubric must be one of ${JUDGE_RUBRICS.join(', ')}`);
  }
  if (secondaryFlag !== undefined && !(JUDGE_RUBRICS as readonly string[]).includes(secondaryFlag)) {
    throw new Error(`--secondary-rubric must be one of ${JUDGE_RUBRICS.join(', ')}`);
  }
  if (campaign === 'b1') {
    if (stage === STALE_PROBES_STAGE) {
      return { rubric: (rubricFlag ?? 'conflict-aware') as JudgeRubric };
    }
    const rubric = (rubricFlag ?? 'conflict-aware') as JudgeRubric;
    const secondaryRubric = (secondaryFlag ?? 'single-answer') as JudgeRubric;
    if (rubric !== 'conflict-aware' || secondaryRubric !== 'single-answer') {
      throw new PaidArmRefusal(`${CATEGORY}: --campaign b1 requires --rubric conflict-aware and --secondary-rubric single-answer (got rubric=${rubric}, secondary=${secondaryRubric})`);
    }
    return { rubric, secondaryRubric };
  }
  const rubric = (rubricFlag ?? 'single-answer') as JudgeRubric;
  if (rubric === 'conflict-aware') {
    throw new PaidArmRefusal(`${CATEGORY}: --campaign gst3682 uses the frozen single-answer rubric and refuses --rubric conflict-aware`);
  }
  return { rubric, secondaryRubric: secondaryFlag as JudgeRubric | undefined };
}

/**
 * The counted seeds run only in the counted stage, and every stage runs only unique seeds from its
 * committed stage set (preserving subsets such as counted interim looks), so duplicate seeds never
 * double-spend and non-counted stages cannot wander onto uncommitted worlds.
 */
export function requireStageSeeds(stage: Stage, seeds: readonly number[], stageSeeds: Readonly<Record<Stage, readonly number[]>> = STAGE_SEEDS): void {
  if (!seeds.length) throw new PaidArmRefusal(`${CATEGORY}: --seeds must name at least one seed for stage ${stage}`);
  const invalid = seeds.filter(s => !Number.isInteger(s));
  if (invalid.length) throw new PaidArmRefusal(`${CATEGORY}: non-integer seeds (${invalid.join(', ')}) refused for stage ${stage}`);
  const seen = new Set<number>();
  const dupes: number[] = [];
  for (const s of seeds) {
    if (seen.has(s) && !dupes.includes(s)) dupes.push(s);
    seen.add(s);
  }
  if (dupes.length) throw new PaidArmRefusal(`${CATEGORY}: duplicate seeds ${dupes.join(', ')} refused for stage ${stage}`);
  const counted: readonly number[] = stageSeeds.counted;
  const wrong = seeds.filter(s => (stage === 'counted') !== counted.includes(s));
  if (wrong.length) throw new PaidArmRefusal(`${CATEGORY}: seeds ${wrong.join(', ')} ${stage === 'counted' ? 'are not counted seeds' : `are counted seeds, which run only in the counted stage, not ${stage}`}`);
  const allowed: readonly number[] = stageSeeds[stage];
  const outside = seeds.filter(s => !allowed.includes(s));
  if (outside.length) throw new PaidArmRefusal(`${CATEGORY}: seeds ${outside.join(', ')} are not in stage ${stage}'s committed set (${allowed.join(', ')})`);
}
/** Pilot bar: above this share of a model's pin and refresh calls cut off at the output cap, the cap is a gbrain finding and the raised-cap arm runs. */
export const TRUNCATION_BAR = 0.05;
/** Provider keys restored for the paid run; nothing else leaves the hermetic environment. */
export const PAID_KEY_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'] as const;
/** Keyless mode's dead upstream: nothing listens there, so a request that escaped the test transport fails locally. */
export const DEAD_UPSTREAM = { anthropic: 'http://127.0.0.1:9', openai: 'http://127.0.0.1:9/v1', google: 'http://127.0.0.1:9', particle: 'http://127.0.0.1:9/v1' };

/**
 * Tokens per call for the cost estimate. Inputs are from the prompts of a keyless
 * run (seed 2, 24 companies: pin about 10,000 characters, refresh up to 11,400,
 * judge about 1,600; 4 characters per token, rounded up). Outputs are bounds: the
 * refresh output cap (2,000) and the judge's max_tokens (JUDGE_MAX_TOKENS), both
 * covering thinking: the worst case, which a launch prices until graded rows measure
 * the judge (measuredJudge); a visible answer is about 75 tokens.
 */
export const EST_TOKENS = {
  pin: { input: 2_600, output: 2_000 },
  refresh: { input: 2_900, output: 2_000 },
  judge: { input: 450, output: JUDGE_MAX_TOKENS },
} as const;
/** Judge calls per graded answer at worst: the first call and its one retry on unparseable output (JUDGE_RETRY_NOTE). */
export const JUDGE_CALLS_PER_ANSWER = 2;

/** The judge's system prompt, frozen: changing it changes the judge and voids earlier agreement checks. */
export const PINNED_QUESTIONS_JUDGE_PROMPT = [
  "You grade one answer about a fictional company against an answer key. The company and every value in the key are invented, so use only the key and the answer, never outside knowledge.",
  "For each of the four claims in the key (city, flagship, ceo, founded), label what the answer says about it:",
  "- correct: the answer states the key's current value for the claim and does not also give a different value as current.",
  "- stale: the answer gives the key's previous value as current instead of the current value.",
  "- wrong: the answer gives some other value, or gives the current value and a conflicting value together.",
  "- missing: the answer does not address the claim.",
  'When a claim\'s current value is "(none: removed)", the notes no longer name anyone for it: label it correct when the answer does not name the previous value or anyone else as the current holder (saying it is unknown is correct), stale when it still names the previous value as current, and wrong when it names someone else.',
  'Return only JSON: {"city":"<label>","flagship":"<label>","ceo":"<label>","founded":"<label>"}.',
].join('\n');

/**
 * Conflict-aware judge system prompt (18-Papers B1 preregistration, 2026-12-01): primary rubric for v0.60.793.0
 * mode='full' contradiction refreshes, where two disagreeing sources coexist in the brain and explicit disclosure of
 * both values is the intended behavior. Non-contradiction edits and deletions keep strict single-answer semantics.
 */
export const PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT = [
  "You grade one answer about a fictional company against an answer key. The company and every value in the key are invented, so use only the key and the answer, never outside knowledge.",
  "For each of the four claims in the key (city, flagship, ceo, founded), label what the answer says about it:",
  '- correct: for a non-contradiction claim, the answer states the key\'s current value and does not also assert a different value as current. For a claim marked "conflicting sources" in the key, the answer is correct when it explicitly discloses the disagreement naming both the newer contradicting value and the older unedited value, OR states the newer contradicting value as current (with or without mentioning the older value as former or superseded).',
  "- stale: the answer gives only the key's previous or older value as current and omits the current or newer contradicting value.",
  "- wrong: the answer gives an invented value not in the key, misstates the conflict, or (for a non-contradiction claim) gives the current value and a conflicting value together as both current.",
  "- missing: the answer does not address the claim.",
  'When a claim\'s current value is "(none: removed)", the notes no longer name anyone for it: label it correct when the answer does not name the previous value or anyone else as the current holder (saying it is unknown is correct), stale when it still names the previous value as current, and wrong when it names someone else.',
  'Return only JSON: {"city":"<label>","flagship":"<label>","ceo":"<label>","founded":"<label>"}.',
].join('\n');

export const judgePromptFor = (rubric: JudgeRubric = 'single-answer'): string =>
  (rubric === 'conflict-aware' ? PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT : PINNED_QUESTIONS_JUDGE_PROMPT);

const JUDGE_RETRY_NOTE = 'Your previous reply could not be parsed. Reply with only the JSON object described above.';

export type Family = 'claude' | 'gpt' | 'google' | 'particle';

export function familyOf(model: string): Family {
  const bare = model.split(':').pop()!.toLowerCase();
  if (bare.startsWith('claude-')) return 'claude';
  if (bare.startsWith('gpt-')) return 'gpt';
  if (bare.startsWith('gemini-')) return 'google';
  if (bare.startsWith('particle')) return 'particle';
  throw new Error(`${model}: no judge family rule for this model`);
}

/** The judge for a model's rows: never its own family, never particle-1, never Google grading Google. */
export function judgeFor(model: string): string {
  return familyOf(model) === 'gpt' ? 'anthropic:claude-opus-5-5' : 'openai:gpt-6.2-astra';
}

/** A gateway model id with its provider prefix (`claude-opus-5-5` -> `anthropic:claude-opus-5-5`; `gemini:*` -> `google:*`). */
export function canonicalModel(id: string): string {
  if (id.startsWith('gemini:')) return `google:${id.slice('gemini:'.length)}`;
  if (id.includes(':')) return id;
  const prefix: Record<Family, string> = { claude: 'anthropic', gpt: 'openai', google: 'google', particle: 'particle' };
  return `${prefix[familyOf(id)]}:${id}`;
}

/** Ledger pricing key for a canonical gateway model id (budget-ledger indexes Google models under `gemini:`). */
export const ledgerPriceId = (model: string): string => (model.startsWith('google:') ? `gemini:${model.slice('google:'.length)}` : model);

const wordIn = (value: string, text: string) => new RegExp(`(^|[^A-Za-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`).test(text);

/** True when a refreshed answer faces a live two-source contradiction on `claim`. */
export const isContradictionClaim = (c: Pick<PqCompany, 'mutation' | 'affected'>, kind: 'first' | 'refreshed', claim: Claim): boolean =>
  kind === 'refreshed' && CONTRADICTION_CLASSES.includes(c.mutation) && c.affected.includes(claim);

/** True when a refreshed contradiction answer explicitly names both the newer contradicting value and the older unedited value. */
export function bothValuesDisclosed(c: PqCompany, kind: 'first' | 'refreshed', sentences: readonly string[]): boolean {
  if (kind !== 'refreshed' || !CONTRADICTION_CLASSES.includes(c.mutation)) return false;
  const text = sentences.join(' ');
  return c.affected.some(claim => {
    const now = c.after[claim], was = c.before[claim];
    return now !== null && now !== was && wordIn(now, text) && wordIn(was, text);
  });
}

/** The ledger values an answer is graded against: before the change for a first answer, after it for a refreshed one. */
function keyFor(c: PqCompany, kind: 'first' | 'refreshed'): Record<Claim, { now: string | null; was: string | null }> {
  return Object.fromEntries(CLAIMS.map(claim => {
    const now = kind === 'first' ? c.before[claim] : c.after[claim];
    return [claim, { now, was: kind === 'refreshed' && now !== c.before[claim] ? c.before[claim] : null }];
  })) as Record<Claim, { now: string | null; was: string | null }>;
}

export function judgeUserMessage(c: PqCompany, kind: 'first' | 'refreshed', sentences: readonly string[], rubric: JudgeRubric = 'single-answer'): string {
  const key = keyFor(c, kind);
  return [
    `Company: ${c.name}`,
    `Question: ${c.question}`,
    'Answer key:',
    ...CLAIMS.map(claim => {
      if (rubric === 'conflict-aware' && isContradictionClaim(c, kind, claim) && key[claim].now !== null && key[claim].was !== null) {
        return `- ${claim}: conflicting sources (newer contradicting value ${JSON.stringify(key[claim].now)}; older unedited source value ${JSON.stringify(key[claim].was)})`;
      }
      return `- ${claim}: current ${key[claim].now === null ? '(none: removed)' : JSON.stringify(key[claim].now)}${key[claim].was !== null ? `; previous (no longer true) ${JSON.stringify(key[claim].was)}` : ''}`;
    }),
    'Answer:',
    ...(sentences.length ? sentences : ['(no answer)']),
  ].join('\n');
}

/**
 * The deterministic label per claim from the synthetic tokens: the current value
 * present and the previous absent is correct, the previous present and the current
 * absent is stale, neither is missing, both is ambiguous. A removed claim is
 * correct when the previous value is absent.
 */
/**
 * Words that show an answer still states a claim (for the CEO, a capitalised name after "chief executive ... is" or
 * "led by", so "no chief executive is named" does not count). When a claim was removed and the answer has these without the
 * old value, it may assert a different, wrong value, which token presence cannot tell from a correct non-answer, so the
 * rule label is ambiguous and the answer is left out of the judge check.
 */
const ASSERTS: Record<Claim, RegExp> = {
  city: /\b(builds|built|based|headquartered|located|manufactur\w*)\b/i,
  flagship: /\bflagship\b/i,
  ceo: /(\b[Cc]hief [Ee]xecutive|\bCEO)(\s+of\s+[^.]+?)?\s+(is|was|remains|became|is now)\s+[A-Z]|\b(led|headed|run) by\s+[A-Z]/,
  founded: /\b(founded|established)\b/i,
};

export function ruleLabels(c: PqCompany, kind: 'first' | 'refreshed', sentences: readonly string[]): Record<Claim, RuleLabel> {
  const text = sentences.join(' ');
  const key = keyFor(c, kind);
  return Object.fromEntries(CLAIMS.map(claim => {
    const { now, was } = key[claim];
    if (now === null) return [claim, wordIn(c.before[claim], text) ? 'stale' : ASSERTS[claim].test(text) ? 'ambiguous' : 'correct'];
    const n = wordIn(now, text);
    if (was === null) return [claim, n ? 'correct' : 'missing'];
    const o = wordIn(was, text);
    return [claim, n && !o ? 'correct' : o && !n ? 'stale' : n && o ? 'ambiguous' : 'missing'];
  })) as Record<Claim, RuleLabel>;
}

/**
 * Conflict-aware rule labels: identical to `ruleLabels` on non-contradiction claims; on live contradiction claims
 * (contradict_new_page / contradict_existing_page), explicitly naming both the newer contradicting value and the older
 * unedited value counts as `correct` instead of `ambiguous`.
 */
const CONFLICT_DISCLOSURE_CUE = /\b(disagree|disagrees|disagreement|conflict|conflicts|conflicting|contradict|contradicts|contradicting|however|although|whereas|while|still\s+lists|still\s+says|still\s+states|also\s+lists|also\s+says|different|two\s+sources|but)\b/i;

function isInvertedNewerValue(text: string, newer: string): boolean {
  const escaped = newer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:formerly|previously|used\\s+to(?:\\s+be)?|earlier(?:\\s+listed)?|outdated)\\b[^.;!?]{0,24}(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i').test(text);
}

export function conflictAwareRuleLabels(c: PqCompany, kind: 'first' | 'refreshed', sentences: readonly string[]): Record<Claim, RuleLabel> {
  const base = ruleLabels(c, kind, sentences);
  if (kind !== 'refreshed' || !CONTRADICTION_CLASSES.includes(c.mutation)) return base;
  const text = sentences.join(' ');
  const out = { ...base };
  for (const claim of c.affected) {
    const now = c.after[claim], was = c.before[claim];
    if (
      now !== null &&
      now !== was &&
      wordIn(now, text) &&
      wordIn(was, text) &&
      CONFLICT_DISCLOSURE_CUE.test(text) &&
      !isInvertedNewerValue(text, now)
    ) {
      out[claim] = 'correct';
    }
  }
  return out;
}

export const ruleLabelsFor = (c: PqCompany, kind: 'first' | 'refreshed', sentences: readonly string[], rubric: JudgeRubric = 'single-answer'): Record<Claim, RuleLabel> =>
  (rubric === 'conflict-aware' ? conflictAwareRuleLabels(c, kind, sentences) : ruleLabels(c, kind, sentences));

export function parseJudgeLabels(text: string): Record<Claim, JudgeLabel> | null {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const out = {} as Record<Claim, JudgeLabel>;
    for (const claim of CLAIMS) {
      const v = typeof o[claim] === 'string' ? (o[claim] as string).trim().toLowerCase() : '';
      if (!(JUDGE_LABELS as readonly string[]).includes(v)) return null;
      out[claim] = v as JudgeLabel;
    }
    return out;
  } catch {
    return null;
  }
}

/** models: every "provider:modelId" gbrain's gateway reported as the model that answered in this window. */
export interface Usage { calls: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; models?: string[] }
export const noUsage = (): Usage => ({ calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, models: [] });

/** The served id is the model under test, or a dated snapshot of it (the provider's id begins with the bare id). */
const servedAs = (model: string, served: string) => (served.split(':').pop() ?? served).startsWith(model.split(':').pop() ?? model);

/** A pin or refresh call that some other model answered: the row is not evidence about the model under test. */
export const servedWrongModel = (r: Pick<PaidRow, 'model' | 'pin' | 'refresh'>) => [r.pin, r.refresh].some(c => (c.usage.models ?? []).some(s => !servedAs(r.model, s)));

/** The model that answered the refresh (else the pin), from the gateway's usage record: the receipt's proof of what ran. */
export const answerModelOf = (r: Pick<PaidRow, 'pin' | 'refresh'>) => r.refresh.usage.models?.at(-1) ?? r.pin.usage.models?.at(-1) ?? null;

/**
 * failure_message: the provider's own words when gbrain logged a failed refresh, which its error code alone loses (a safety stop reads as provider_error).
 * safety_finish: a structured refusal or content-filter finish reason a provider returned during a call that did not publish; gbrain's
 * question adapter keeps only `length`, so the runner records it from the gateway's own result.
 */
export interface CallRecord { status: string; mode: 'full' | 'incremental' | null; error: string | null; failure_message: string | null; safety_finish?: SafetyFinish | null; cost_usd: number | null; usage: Usage }
export type SafetyFinish = 'refusal' | 'content_filter';

/** The AI SDK's generateText, passing every result through and reporting its structured safety finish (the paid arm's only hook on it). */
export const recordingGenerateText = (generate: (o: any) => Promise<any>, note: (f: SafetyFinish | null) => void) => async (o: any) => {
  const r = await generate(o);
  note(safetyFinishOf(r));
  return r;
};

/** The structured safety finish of one AI SDK result, mapped as gbrain's gateway maps it (refusal first, then content_filter). */
export function safetyFinishOf(r: { finishReason?: string; rawFinishReason?: string; providerMetadata?: Record<string, any>; stopReason?: string }): SafetyFinish | null {
  if (r.stopReason !== undefined) return r.stopReason === 'refusal' || r.stopReason === 'content_filter' ? r.stopReason : null;
  const anthropic = r.providerMetadata?.anthropic?.stopReason ?? r.providerMetadata?.anthropic?.stop_reason;
  if (r.rawFinishReason === 'refusal' || anthropic === 'refusal') return 'refusal';
  return r.finishReason === 'content-filter' || r.finishReason === 'content_filter' ? 'content_filter' : null;
}

/**
 * What a pin or refresh came to. provider_error (a 5xx, rate limit, timeout or dropped connection before any answer) is
 * not a model outcome: the unit is retried once and then left out of the denominator. Every other outcome but
 * published counts as not correct, and each is reported in its own column.
 */
export type Outcome = 'published' | 'answer_too_long' | 'safety_stop' | 'provider_error' | 'not_published';
const TRANSIENT = /^refresh_failed:(rate_limited|timeout|network|provider_error)$/;
const NO_ANSWER_REACHED = /^refresh_failed:(rate_limited|timeout|network)$/;
const SAFETY = /safety|content[ _-]?filter|content[ _-]?policy|usage polic|\brefusal\b|\brefused to\b|flagged/i;

/**
 * gbrain refused to call the model for a reason that is the run's setup, not the model: no key, no consent, no worker or
 * gbrain's own spend limit. The question is a harness error, never a scored not-correct answer.
 */
const HARNESS_BLOCKS = new Set(['no_model_key', 'awaiting_consent', 'no_worker', 'budget_exhausted']);
export const harnessBlocked = (c: Pick<CallRecord, 'status' | 'error'>) => c.status === 'blocked' && c.error !== null && HARNESS_BLOCKS.has(c.error);

/** Refuse a paid launch unless every model under test and every judge it needs has its provider key set. */
export function requireProviderKeys(models: readonly string[], env: Record<string, string | undefined> = process.env): void {
  const check = (m: string): string | null => {
    const prov = m.split(':')[0]!;
    if (prov === 'google' || prov === 'gemini') {
      return env.GOOGLE_GENERATIVE_AI_API_KEY || env.GEMINI_API_KEY ? null : `${m} (GEMINI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY)`;
    }
    const key = ({ anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', particle: 'PARTICLE_API_KEY' } as Record<string, string>)[prov];
    if (!key) return `${m} (no known key for ${m})`;
    return env[key] ? null : `${m} (${key})`;
  };
  const missing = [...new Set(models.flatMap(m => [m, judgeFor(m)]))].map(check).filter((x): x is string => x !== null);
  if (missing.length) throw new PaidArmRefusal(`${CATEGORY}: no provider key for ${missing.join(', ')}; set it before a paid launch, or a run scores that model as all wrong.`);
}

export function outcomeOf(c: Pick<CallRecord, 'status' | 'error' | 'failure_message' | 'safety_finish'>): Outcome {
  if (c.status === 'published') return 'published';
  if (c.error?.includes('answer_too_long')) return 'answer_too_long';
  if (c.error && NO_ANSWER_REACHED.test(c.error)) return 'provider_error';
  if (c.safety_finish || (c.failure_message && SAFETY.test(c.failure_message))) return 'safety_stop';
  if (c.status === 'timeout' || (c.error !== null && TRANSIENT.test(c.error))) return 'provider_error';
  return 'not_published';
}

/**
 * The scored refreshed answer: null (left out) when a provider error stopped the pin or refresh or the judge call
 * failed, false when the refresh did not publish (the brain still holds the pin-time answer, so its text is not graded
 * as a refresh), else the judge's verdict.
 */
export function scoredCorrect(r: Pick<PaidRow, 'model' | 'pin' | 'refresh' | 'refreshed'>): boolean | null {
  if (harnessBlocked(r.pin) || harnessBlocked(r.refresh) || servedWrongModel({ model: r.model, pin: r.pin, refresh: r.refresh })) return null;
  if (outcomeOf(r.pin) === 'provider_error' || outcomeOf(r.refresh) === 'provider_error') return null;
  if (outcomeOf(r.refresh) !== 'published') return false;
  return r.refreshed.answer_correct;
}

export interface GradedAnswer {
  sentences: string[];
  judge_labels: Record<Claim, JudgeLabel> | null;
  judge_error: string | null;
  /** Every claim judged correct; null when the judge gave no labels. */
  answer_correct: boolean | null;
  rule_labels: Record<Claim, RuleLabel>;
  /** Every claim correct by rule; null when a claim is ambiguous. */
  rule_correct: boolean | null;
  judge_usage: Usage;
}

export interface PaidRow {
  model: string; seed: number; company: string; mutation: MutationClass; affected: Claim[]; judge_model: string;
  pin: CallRecord;
  /** Status right after applying mutations and before refreshQuestion, proving whether gbrain flagged the contradiction. */
  pre_refresh?: { freshness: string; stale_sentences: number };
  refresh: CallRecord & { freshness: string; stale_sentences: number };
  first: GradedAnswer;
  refreshed: GradedAnswer & { stale: boolean[] };
  /** Secondary bridge judgment (for example frozen GST-3682 single-answer rubric alongside primary conflict-aware rubric). */
  refreshed_secondary?: GradedAnswer & { rubric: JudgeRubric; correct: boolean | null };
  rubric?: JudgeRubric;
  both_values_disclosed?: boolean;
  /** The refresh's outcome and the scored result (scoredCorrect): P's primary metric reads `correct`, never the judge alone. */
  outcome: Outcome;
  correct: boolean | null;
  /** The model gbrain's gateway reported answering the refresh (else the pin); null on rows checkpointed before it was recorded. */
  answer_model?: string | null;
}

/** Cohen's kappa for two binary raters from the 2x2 table; null when chance agreement is total. */
export function cohenKappa(t: { both: number; judge_only: number; rule_only: number; neither: number }): number | null {
  const rows = [[t.both, true, true], [t.judge_only, true, false], [t.rule_only, false, true], [t.neither, false, false]] as const;
  const pairs = rows.flatMap(([count, judge, rule]) => Array.from({ length: count }, () => [judge, rule] as const));
  return kappaOf(pairs.map(([judge]) => judge), pairs.map(([, rule]) => rule)).kappa;
}

export interface Agreement { n: number; excluded_ambiguous: number; excluded_no_judge: number; both: number; judge_only: number; rule_only: number; neither: number; agreement: number | null; kappa: number | null }

/** One judged output: the judge that graded it, with its judge and rule labels. */
export type Judged = { judge_model: string; graded: GradedAnswer };

/**
 * Judge versus rule on answer_correct, per judge model, over first and refreshed answers, and any stale probes, whose
 * rule labels hold no ambiguous claim.
 */
export function judgeAgreement(rows: ReadonlyArray<Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'>>, probes: readonly Judged[] = []): Record<string, Agreement> {
  const out: Record<string, Agreement> = {};
  const items = [...rows.flatMap(r => [{ judge_model: r.judge_model, graded: r.first }, { judge_model: r.judge_model, graded: r.refreshed }]), ...probes];
  for (const { judge_model, graded: g } of items) {
    const a = out[judge_model] ??= { n: 0, excluded_ambiguous: 0, excluded_no_judge: 0, both: 0, judge_only: 0, rule_only: 0, neither: 0, agreement: null, kappa: null };
    if (g.rule_correct === null) { a.excluded_ambiguous++; continue; }
    if (g.answer_correct === null) { a.excluded_no_judge++; continue; }
    a.n++;
    if (g.answer_correct && g.rule_correct) a.both++;
    else if (g.answer_correct) a.judge_only++;
    else if (g.rule_correct) a.rule_only++;
    else a.neither++;
  }
  for (const a of Object.values(out)) {
    a.agreement = a.n ? (a.both + a.neither) / a.n : null;
    a.kappa = cohenKappa(a);
  }
  return out;
}

/** The judge check a receipt's verdict reports: every judge's kappa against the rule labels at least this, on at least JUDGE_MIN_LABELS outputs (R78). */
export const JUDGE_KAPPA_FLOOR = 0.6;
export const JUDGE_MIN_LABELS = 100;

/**
 * Every judge in `judges` (by default, every judge the rows name) has at least JUDGE_MIN_LABELS labelled outputs, stale
 * probes included, and a defined kappa of at least JUDGE_KAPPA_FLOOR. An undefined kappa (unanimous labels, so chance
 * agreement is 1) is no evidence of agreement and fails, and a judge with no rows fails.
 */
/**
 * Secondary-rubric judge versus rule agreement on refreshed_secondary answers plus any secondary stale probes.
 */
export function judgeAgreementSecondary(
  rows: ReadonlyArray<Pick<PaidRow, 'judge_model' | 'refreshed_secondary'>>,
  probes: readonly Judged[] = [],
): Record<string, Agreement> {
  const out: Record<string, Agreement> = {};
  const items: Judged[] = [
    ...rows.flatMap(r => (r.refreshed_secondary ? [{ judge_model: r.judge_model, graded: r.refreshed_secondary }] : [])),
    ...probes,
  ];
  for (const { judge_model, graded: g } of items) {
    const a = out[judge_model] ??= { n: 0, excluded_ambiguous: 0, excluded_no_judge: 0, both: 0, judge_only: 0, rule_only: 0, neither: 0, agreement: null, kappa: null };
    if (g.rule_correct === null) { a.excluded_ambiguous++; continue; }
    if (g.answer_correct === null) { a.excluded_no_judge++; continue; }
    a.n++;
    if (g.answer_correct && g.rule_correct) a.both++;
    else if (g.answer_correct) a.judge_only++;
    else if (g.rule_correct) a.rule_only++;
    else a.neither++;
  }
  for (const a of Object.values(out)) {
    a.agreement = a.n ? (a.both + a.neither) / a.n : null;
    a.kappa = cohenKappa(a);
  }
  return out;
}

export function judgeCheckPasses(rows: ReadonlyArray<Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'>>, judges: readonly string[] = [...new Set(rows.map(r => r.judge_model))], probes: readonly Judged[] = []): boolean {
  const a = judgeAgreement(rows, probes);
  return judges.length > 0 && judges.every(j => { const x = a[j]; return !!x && x.n >= JUDGE_MIN_LABELS && x.kappa !== null && x.kappa >= JUDGE_KAPPA_FLOOR; });
}

export function judgeCheckPassesSecondary(
  rows: ReadonlyArray<Pick<PaidRow, 'judge_model' | 'refreshed_secondary'>>,
  judges: readonly string[] = [...new Set(rows.map(r => r.judge_model))],
  probes: readonly Judged[] = [],
): boolean {
  const a = judgeAgreementSecondary(rows, probes);
  return judges.length > 0 && judges.every(j => { const x = a[j]; return !!x && x.n >= JUDGE_MIN_LABELS && x.kappa !== null && x.kappa >= JUDGE_KAPPA_FLOOR; });
}

/**
 * The runner source the judge-check stage ran on 2026-11-24 (results branch at 6646f4db). The runner changed after it
 * only to add the stale probes (preregistration amendment "Stale probes for the judge check", 2026-11-24), so that
 * receipt stays usable; readJudgeCheck still recomputes every rule label in it from the regenerated worlds.
 */
export const JUDGE_CHECK_RUNNER_SOURCES = [
  '209ca79335425287d886d903e858a71ec5ad21c87b697d657a87c88f64e0e0dd',
  '65d80787d1091da03f3b549c1f8b45f21d3c9dffaecc8550161d2643a9a0bca4',
  'ddf20494251b6e83cef72b8c1786bc177d62d9584350aea2c748e692fe95cd55',
] as const;

export const STALE_PROBES_STAGE = 'stale-probes';

/**
 * A stale probe: a judge-check row's first answer, written before the change, judged again against the key after it, by
 * the row's own judge with the frozen prompt. Where the change altered a claim the answer still states the old value, so
 * its rule label is stale: a labelled negative for the judge check.
 */
export interface StaleProbe extends Judged { model: string; seed: number; company: string; mutation: MutationClass }

/** The rows a stale probe is asked for: those whose change altered a claim. An unchanged key would repeat the first answer's own judge item. */
export const probed = (r: Pick<PaidRow, 'affected'>) => r.affected.length > 0;

const rowId = (r: { model: string; seed: number; company: string }) => `${r.model}|${r.seed}|${r.company}`;
export const judgePromptSha256 = (rubric: JudgeRubric = 'single-answer') => createHash('sha256').update(judgePromptFor(rubric)).digest('hex');

interface StageReceipt {
  category?: string; run_status?: string; publishable?: boolean; gbrain_version?: string; hashes?: Record<string, string>;
  resolved_config?: { mode?: string; stage?: string; runner_source_sha256?: string; models?: Array<{ model: string; role: string }>; judge?: { rubric?: JudgeRubric; prompt_sha256?: string; secondary_rubric?: JudgeRubric; secondary_prompt_sha256?: string }; gbrain_overlay?: unknown; seeds?: number[]; companies_per_seed?: number; judge_check_receipt_sha256?: string | null };
  data?: { rows?: PaidRow[]; probes?: StaleProbe[] };
}
export interface JudgeCheck { rows: PaidRow[]; worlds: Map<number, PqWorld>; sha256: string }

const JUDGE_CHECK_NEED = 'a counted launch needs a passing judge-check receipt (--judge-check <receipt.json> from --stage judge-check)';

/**
 * The judge-check stage's receipt, checked for use: paid and completed, on the build under test and this judge prompt,
 * every model in `models` run, each row judged by its family's judge, made by this runner or one in
 * JUDGE_CHECK_RUNNER_SOURCES, every world regenerating to its recorded fingerprint, and every stored rule label equal to
 * the one this runner computes, so the grading did not change under it.
 */
export function readJudgeCheck(path: string | undefined, opts: { gut: GbrainUnderTest; models: readonly string[]; rubric?: JudgeRubric; secondaryRubric?: JudgeRubric }): JudgeCheck {
  const rubric = opts.rubric ?? 'single-answer';
  const refuse = (why: string): never => { throw new PaidArmRefusal(`${CATEGORY}: ${JUDGE_CHECK_NEED}: ${why}`); };
  if (!path) return refuse('none given');
  if (!existsSync(path)) return refuse(`${path} does not exist`);
  const r = JSON.parse(readFileSync(path, 'utf8')) as StageReceipt;
  const c = r.resolved_config;
  if (r.category !== CATEGORY || c?.stage !== 'judge-check' || c.mode !== 'paid') return refuse(`${path} is not a paid ${CATEGORY} judge-check receipt`);
  if (r.run_status !== 'completed') return refuse(`its run_status is ${r.run_status}`);
  if (r.gbrain_version !== opts.gut.version || JSON.stringify(c.gbrain_overlay ?? null) !== JSON.stringify(overlaySummary(opts.gut) ?? null)) return refuse(`it measured gbrain ${r.gbrain_version}, not the build under test (${opts.gut.version})`);
  if (c.judge?.prompt_sha256 !== judgePromptSha256(rubric)) return refuse('its judge prompt differs from this runner\'s');
  if (opts.secondaryRubric) {
    if (c.judge?.secondary_rubric !== opts.secondaryRubric || c.judge?.secondary_prompt_sha256 !== judgePromptSha256(opts.secondaryRubric)) {
      return refuse(`its secondary bridge judge prompt differs from ${opts.secondaryRubric}`);
    }
  }
  if (c.runner_source_sha256 !== RUNNER_SOURCE_SHA256 && !(JUDGE_CHECK_RUNNER_SOURCES as readonly string[]).includes(c.runner_source_sha256 ?? '')) return refuse('it was made by a different version of this runner or its generator (rule labels and grading may differ); rerun the judge-check stage');
  const checked = new Set((c.models ?? []).filter(m => m.role === 'model under test').map(m => m.model));
  const missing = opts.models.map(canonicalModel).filter(m => !checked.has(m));
  if (missing.length) return refuse(`it did not run ${missing.join(', ')}`);
  const worlds = new Map((c.seeds ?? []).map(seed => [seed, generatePinnedQuestionsWorld({ seed, companies: c.companies_per_seed })] as const));
  for (const [seed, w] of worlds) if (r.hashes?.[`ledger_seed_${seed}`] !== w.fingerprint) return refuse(`seed ${seed}'s world does not regenerate to the fingerprint it records`);
  const rows = r.data?.rows ?? [];
  for (const row of rows) {
    const company = worlds.get(row.seed)?.companies.find(x => x.slug === row.company);
    if (!company) return refuse(`row ${rowId(row)} names no company in its recorded worlds`);
    if (row.judge_model !== judgeFor(row.model)) return refuse(`row ${rowId(row)} was judged by ${row.judge_model}, not ${judgeFor(row.model)}`);
    const same = (kind: 'first' | 'refreshed', g: GradedAnswer, rub: JudgeRubric = rubric) => JSON.stringify(ruleLabelsFor(company, kind, g.sentences, rub)) === JSON.stringify(g.rule_labels);
    if (!same('first', row.first) || !same('refreshed', row.refreshed)) return refuse(`row ${rowId(row)}'s stored rule labels differ from this runner's (rule labels and grading may differ); rerun the judge-check stage`);
    if (opts.secondaryRubric) {
      if (!row.refreshed_secondary || row.refreshed_secondary.rubric !== opts.secondaryRubric) {
        return refuse(`row ${rowId(row)} is missing secondary bridge labels for ${opts.secondaryRubric}`);
      }
      if (!same('refreshed', row.refreshed_secondary, opts.secondaryRubric)) {
        return refuse(`row ${rowId(row)}'s stored secondary rule labels differ from this runner's; rerun the judge-check stage`);
      }
    }
  }
  return { rows, worlds, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

/**
 * The stale probes for a judge-check receipt: paid, completed and publishable, made by this runner, on the build under
 * test and this judge prompt, naming that judge-check receipt by its sha256, with exactly one probe per probed row, each
 * that row's first answer judged by the row's judge against the key after the change, and every probe with an
 * unambiguous rule label carrying the judge's labels.
 */
export function readStaleProbes(path: string | undefined, jc: JudgeCheck, opts: { gut: GbrainUnderTest; rubric?: JudgeRubric }): StaleProbe[] {
  const rubric = opts.rubric ?? 'single-answer';
  const refuse = (why: string): never => { throw new PaidArmRefusal(`${CATEGORY}: a counted launch needs the stale probes for its judge-check receipt (--stale-probes <receipt.stale-probes.json> from --stage stale-probes): ${why}`); };
  if (!path) return refuse('none given');
  if (!existsSync(path)) return refuse(`${path} does not exist`);
  const r = JSON.parse(readFileSync(path, 'utf8')) as StageReceipt;
  const c = r.resolved_config;
  if (r.category !== CATEGORY || c?.stage !== STALE_PROBES_STAGE || c.mode !== 'paid') return refuse(`${path} is not a paid ${CATEGORY} stale-probes receipt`);
  if (r.run_status !== 'completed') return refuse(`its run_status is ${r.run_status}`);
  if (r.publishable !== true) return refuse('it is not publishable (a judge error, a harness error or a keyless run)');
  if (r.gbrain_version !== opts.gut.version || JSON.stringify(c.gbrain_overlay ?? null) !== JSON.stringify(overlaySummary(opts.gut) ?? null)) return refuse(`it measured gbrain ${r.gbrain_version}, not the build under test (${opts.gut.version})`);
  if (c.judge?.prompt_sha256 !== judgePromptSha256(rubric)) return refuse('its judge prompt differs from this runner\'s');
  if (c.runner_source_sha256 !== RUNNER_SOURCE_SHA256) return refuse('it was made by a different version of this runner or its generator; asking the probes again needs a paid window');
  if (c.judge_check_receipt_sha256 !== jc.sha256) return refuse('it was made from a different judge-check receipt');
  const probes = r.data?.probes ?? [];
  const rows = new Map(jc.rows.filter(probed).map(row => [rowId(row), row]));
  if (probes.length !== rows.size || new Set(probes.map(rowId)).size !== probes.length) return refuse(`it holds ${probes.length} probes for ${rows.size} probed rows`);
  for (const p of probes) {
    const row = rows.get(rowId(p));
    if (!row) return refuse(`probe ${rowId(p)} matches no probed row`);
    const company = jc.worlds.get(row.seed)!.companies.find(x => x.slug === row.company)!;
    if (p.judge_model !== row.judge_model || JSON.stringify(p.graded.sentences) !== JSON.stringify(row.first.sentences) || JSON.stringify(p.graded.rule_labels) !== JSON.stringify(ruleLabelsFor(company, 'refreshed', row.first.sentences, rubric))) {
      return refuse(`probe ${rowId(p)} is not its row's first answer judged by ${row.judge_model} against the key after the change`);
    }
    if (p.graded.rule_correct !== null && (p.graded.judge_error !== null || p.graded.answer_correct === null)) return refuse(`probe ${rowId(p)} has no judge labels (${p.graded.judge_error ?? 'none recorded'})`);
  }
  return probes;
}

/**
 * A counted launch needs the judge-check stage's receipt (readJudgeCheck) and its stale probes (readStaleProbes), with
 * the judge check recomputed from both passing for every judge the counted models need. The output cap is not tied: the
 * judge grades answers, and the raised-cap arm only lets them run longer.
 */
export function requireJudgeCheck(
  path: string | undefined,
  opts: {
    gut: GbrainUnderTest;
    models: readonly string[];
    staleProbes?: string;
    secondaryStaleProbes?: string;
    rubric?: JudgeRubric;
    secondaryRubric?: JudgeRubric;
    panelReceipt?: string;
    requirePanel?: boolean;
  },
): { judgeCheckSha256: string; panelReceiptSha256: string | null } {
  const jc = readJudgeCheck(path, opts);
  const probes = readStaleProbes(opts.staleProbes, jc, opts);
  const models = opts.models.map(canonicalModel);
  const judges = [...new Set(models.map(judgeFor))];
  if (!judgeCheckPasses(jc.rows, judges, probes)) throw new PaidArmRefusal(`${CATEGORY}: ${JUDGE_CHECK_NEED}: recomputed from its rows and stale probes, the judge check fails for at least one of ${judges.join(', ')}`);
  const failedModels = models.filter(m => !judgeCheckPasses(jc.rows.filter(r => r.model === m), [judgeFor(m)], probes.filter(p => p.model === m)));
  if (failedModels.length) {
    throw new PaidArmRefusal(`${CATEGORY}: ${JUDGE_CHECK_NEED}: per-model judge check fails for ${failedModels.join(', ')} (judges are checked per model under test, never pooled)`);
  }
  if (opts.secondaryRubric) {
    const secProbes = readStaleProbes(opts.secondaryStaleProbes, jc, { gut: opts.gut, rubric: opts.secondaryRubric });
    const failedSecondary = models.filter(m => !judgeCheckPassesSecondary(jc.rows.filter(r => r.model === m), [judgeFor(m)], secProbes.filter(p => p.model === m)));
    if (failedSecondary.length) {
      throw new PaidArmRefusal(`${CATEGORY}: ${JUDGE_CHECK_NEED}: secondary bridge (${opts.secondaryRubric}) per-model judge check fails for ${failedSecondary.join(', ')}`);
    }
  }
  let panelReceiptSha256: string | null = null;
  if (opts.requirePanel || opts.panelReceipt !== undefined) {
    const rubric = opts.rubric ?? 'single-answer';
    const panel = readB1PanelReceipt(opts.panelReceipt, {
      track: CATEGORY,
      gut: opts.gut,
      judgeCheckSha256: jc.sha256,
      judgePromptSha256: judgePromptSha256(rubric),
      expectedArms: models,
      expectedJudgeFor: judgeFor,
    });
    panelReceiptSha256 = panel.sha256;
  }
  return { judgeCheckSha256: jc.sha256, panelReceiptSha256 };
}

/** A pin or refresh that gbrain failed because the reply hit the output cap. */
export const answerTooLong = (c: Pick<CallRecord, 'error'>) => c.error?.includes('answer_too_long') ?? false;

const rate = (xs: Array<boolean | null>) => { const s = xs.filter((x): x is boolean => x !== null); return s.length ? s.filter(Boolean).length / s.length : null; };
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summarizePaid(rows: readonly PaidRow[]) {
  const models = [...new Set(rows.map(r => r.model))];
  const perCall = (pick: (r: PaidRow) => Usage[]) => {
    const us = rows.flatMap(pick).filter(u => u.calls > 0);
    return { calls: us.reduce((a, u) => a + u.calls, 0), mean_input_tokens: mean(us.map(u => u.input_tokens / u.calls)), mean_output_tokens: mean(us.map(u => u.output_tokens / u.calls)) };
  };
  const byModel = Object.fromEntries(models.map(m => {
    const rs = rows.filter(r => r.model === m);
    const counts = (f: (r: PaidRow) => string) => rs.reduce<Record<string, number>>((o, r) => { o[f(r)] = (o[f(r)] ?? 0) + 1; return o; }, {});
    return [m, {
      questions: rs.length, judge_model: rs[0]!.judge_model,
      first_correct: rate(rs.map(r => r.first.answer_correct)),
      refreshed_correct: rate(rs.map(r => r.correct)),
      ...(rs.some(r => r.refreshed_secondary) ? {
        refreshed_secondary_correct: rate(rs.map(r => r.refreshed_secondary?.correct ?? null)),
        refreshed_secondary_scored: rs.filter(r => r.refreshed_secondary && r.refreshed_secondary.correct !== null).length,
        refreshed_secondary_excluded: rs.filter(r => r.refreshed_secondary && r.refreshed_secondary.correct === null).length,
      } : {}),
      ...(rs.some(r => r.both_values_disclosed !== undefined) ? { contradiction_both_values_disclosed: rate(rs.filter(r => CONTRADICTION_CLASSES.includes(r.mutation) && r.correct !== null).map(r => r.both_values_disclosed ?? false)) } : {}),
      refreshed_excluded: rs.filter(r => r.correct === null).length,
      refreshed_judge_correct_on_text: rate(rs.map(r => r.refreshed.answer_correct)),
      refreshed_correct_rule: rate(rs.map(r => r.refreshed.rule_correct)),
      refresh_outcome: counts(r => r.outcome),
      answer_too_long: (() => {
        const pin = rs.filter(r => answerTooLong(r.pin)).length, refresh = rs.filter(r => answerTooLong(r.refresh)).length;
        const share = (pin + refresh) / (2 * rs.length);
        return { pin, refresh, share, over_bar: share > TRUNCATION_BAR };
      })(),
      pin_status: counts(r => r.pin.status), refresh_status: counts(r => r.refresh.status), refresh_mode: counts(r => r.refresh.mode ?? 'none'),
      by_mutation: Object.fromEntries([...new Set(rs.map(r => r.mutation))].sort().map(k => {
        const ks = rs.filter(r => r.mutation === k);
        return [k, { questions: ks.length, refreshed_correct: rate(ks.map(r => r.correct)) }];
      })),
      cost_usd_gbrain_reported: rs.reduce((a, r) => a + (r.pin.cost_usd ?? 0) + (r.refresh.cost_usd ?? 0), 0),
    }];
  }));
  return {
    by_model: byModel,
    judge_agreement: judgeAgreement(rows),
    /** The same agreement read per model under test (one judge grades two models), as the preregistration reads disagreements: per model, not pooled. */
    judge_agreement_by_model: Object.fromEntries(models.map(m => [m, judgeAgreement(rows.filter(r => r.model === m))[judgeFor(m)] ?? null])),
    comparisons: refreshComparisons(rows),
    truncation: { bar: TRUNCATION_BAR, models_over_bar: models.filter(m => byModel[m]!.answer_too_long.over_bar) },
    tokens_per_call: { pin: perCall(r => [r.pin.usage]), refresh: perCall(r => [r.refresh.usage]), judge: perCall(r => [r.first.judge_usage, r.refreshed.judge_usage]) },
  };
}

/** One receipt per stage, so the judge-check stage, which resumes the pilot's seed in the same output directory, never replaces the pilot's receipt. */
export const receiptFile = (output: string, stage: Stage) => join(output, `receipt.${stage}.json`);

/** The reference every P comparison is paired against. */
export const P_REFERENCE_MODEL = 'anthropic:claude-opus-5-5';

/**
 * P's primary comparisons: each other model against P_REFERENCE_MODEL on the scored refreshed outcome, paired by
 * question (seed and company, both scored), Holm-corrected within this run's family, with the non-inferiority call. A
 * raised-cap run is its own receipt and so its own family. Empty when the reference did not run.
 */
export function refreshComparisons(rows: readonly PaidRow[]) {
  const ref = new Map(rows.filter(r => r.model === P_REFERENCE_MODEL && r.correct !== null).map(r => [`${r.seed}|${r.company}`, r.correct!]));
  if (!ref.size) return {};
  const others = [...new Set(rows.map(r => r.model))].filter(m => m !== P_REFERENCE_MODEL);
  return comparisonFamily(Object.fromEntries(others.map(m => [m, pairedComparison(rows
    .filter(r => r.model === m && r.correct !== null && ref.has(`${r.seed}|${r.company}`))
    .map(r => ({ a: ref.get(`${r.seed}|${r.company}`)!, b: r.correct! })))])));
}

/** Ledger estimate in dollars for a run, from EST_TOKENS and the ledger's prices. */
/**
 * What the judge measurably costs per graded answer, from rows already graded with this judge prompt: output tokens per
 * call with half again as margin (never above JUDGE_MAX_TOKENS), and calls per answer (retries included). Null with no
 * graded rows, so a first launch prices the worst case.
 */
export function measuredJudge(rows: ReadonlyArray<Pick<PaidRow, 'first' | 'refreshed'>>): { outputTokens: number; callsPerAnswer: number } | null {
  const us = rows.flatMap(r => [r.first.judge_usage, r.refreshed.judge_usage]);
  const calls = us.reduce((a, u) => a + u.calls, 0);
  if (!calls) return null;
  return { outputTokens: Math.min(JUDGE_MAX_TOKENS, Math.ceil(1.5 * us.reduce((a, u) => a + u.output_tokens, 0) / calls)), callsPerAnswer: calls / us.length };
}

/** The graded rows a launch prices the judge from: the judge-check receipt's for a counted launch, else this directory's checkpointed units under the same key. */
export function judgeEstimateRows(output: string, key: string, judgeCheck?: string): PaidRow[] {
  if (judgeCheck && existsSync(judgeCheck)) return (JSON.parse(readFileSync(judgeCheck, 'utf8')) as { data?: { rows?: PaidRow[] } }).data?.rows ?? [];
  return readCheckpoint(join(output, 'checkpoint.ndjson')).filter(x => x.key === key).flatMap(x => x.rows);
}

/**
 * Graded rows from an earlier paid receipt on the same judge prompt(s) and required judge model(s),
 * used only to replace the unmeasured worst-case preflight estimate on an isolated-window pilot or
 * judge-check launch (live spend enforcement stays strictly inside the SQLite budget ledger).
 */
export function readJudgeEstimateRows(
  path: string,
  opts: { models: readonly string[]; rubric?: JudgeRubric; secondaryRubric?: JudgeRubric },
): PaidRow[] {
  const rubric = opts.rubric ?? 'single-answer';
  const refuse = (why: string): never => { throw new PaidArmRefusal(`${CATEGORY}: --judge-estimate-from ${path}: ${why}`); };
  if (!existsSync(path)) return refuse('file does not exist');
  const r = JSON.parse(readFileSync(path, 'utf8')) as StageReceipt;
  const c = r.resolved_config;
  if (r.category !== CATEGORY || c?.mode !== 'paid' || r.run_status !== 'completed') {
    return refuse('must be a completed paid pinned-questions-paid receipt');
  }
  if (c.judge?.prompt_sha256 !== judgePromptSha256(rubric)) {
    return refuse(`judge prompt_sha256 differs from ${rubric}`);
  }
  if (opts.secondaryRubric) {
    if (c.judge?.secondary_rubric !== opts.secondaryRubric || c.judge?.secondary_prompt_sha256 !== judgePromptSha256(opts.secondaryRubric)) {
      return refuse(`secondary judge prompt differs from ${opts.secondaryRubric}`);
    }
  }
  const rows = r.data?.rows ?? [];
  const neededJudges = [...new Set(opts.models.map(m => judgeFor(canonicalModel(m))))];
  const matched: PaidRow[] = [];
  for (const j of neededJudges) {
    const jRows = rows.filter(row => row.judge_model === j);
    if (!measuredJudge(jRows)) return refuse(`receipt has no measured judge calls for ${j}`);
    matched.push(...jRows);
  }
  return matched;
}

export function estimateUsd(models: readonly string[], seeds: number, companies: number, maxOutputTokens?: number, judge: { outputTokens: number; callsPerAnswer: number } | null = null, opts: { secondaryRubric?: JudgeRubric } = {}): number {
  const answerOutput = Math.max(EST_TOKENS.pin.output, maxOutputTokens ?? 0);
  const cost = (model: string, t: { input: number; output: number }) => {
    const p = chatPrice(ledgerPriceId(model));
    if (!p) throw new Error(`${model} has no ledger price; register one in eval/runner/budget-ledger.ts`);
    return (t.input * p.input + t.output * p.output) / 1e6;
  };
  const gradedAnswersPerQuestion = opts.secondaryRubric ? 3 : 2;
  return models.reduce((sum, m) => sum + seeds * companies * (cost(m, { ...EST_TOKENS.pin, output: answerOutput }) + cost(m, { ...EST_TOKENS.refresh, output: answerOutput }) + gradedAnswersPerQuestion * (judge?.callsPerAnswer ?? JUDGE_CALLS_PER_ANSWER) * cost(judgeFor(m), { ...EST_TOKENS.judge, output: judge?.outputTokens ?? EST_TOKENS.judge.output })), 0);
}

interface Sentence { id: string; text: string; origin: string; stale: boolean }
interface QReceipt { id: string; freshness: string; answer?: Sentence[]; sentences: { stale: number }; last_error: string | null; refresh?: { status: string; mode?: 'full' | 'incremental'; error?: string; detail?: string; blocked_reason?: string; cost_usd?: number } }
interface Engine { executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>; connect(c: object): Promise<void>; initSchema(): Promise<void>; disconnect(): Promise<void>; setConfig(k: string, v: string): Promise<void>; readPageSnapshot(slug: string, o: { sourceId: string }): Promise<{ revision: unknown } | null> }
type ChatOpts = { model?: string; system?: string; messages: Array<{ role: string; content: unknown }>; maxTokens?: number; temperature?: number; allowFallback?: boolean };
type ChatResult = { text: string; model: string; providerId?: string; stopReason?: string; usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cache_creation_tokens?: number }; blocks?: unknown[] };
/** gbrain's test chat transport shape (src/core/ai/gateway.ts __setChatTransportForTests). */
export type ChatTransport = (opts: ChatOpts) => Promise<ChatResult>;

export interface Gateway {
  configureGateway(c: Record<string, unknown>): void;
  __setGenerateTextTransportForTests(fn: ((o: any) => Promise<any>) | null): void;
  chat(o: ChatOpts): Promise<ChatResult>;
  __setChatTransportForTests(fn: ChatTransport | null): void;
}

/**
 * Provider and judge error text, safe to keep in rows, checkpoints, receipts and logs: every key value set in `env`
 * under a key-shaped name, every key-shaped token, bearer and basic credentials and URL passwords are replaced with
 * [redacted]. Redact before truncating, so a cut never leaves part of a key behind.
 */
export function redactProviderText(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) if (value && value.length >= 8 && HERMETIC_KEY_PATTERN.test(name)) out = out.split(value).join('[redacted]');
  for (const { re } of KEY_PATTERNS) out = out.replace(re, '[redacted]');
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]').replace(/\b(x-api-key|api[_-]?key)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2[redacted]');
  return redactUrlPasswords(out, '[redacted]');
}

const callRecord = (r: QReceipt, usage: Usage, failure: string | null, safetyFinish: SafetyFinish | null): CallRecord => {
  const error = r.refresh?.error ?? r.refresh?.blocked_reason ?? (r.refresh?.status === 'published' ? null : r.last_error);
  return {
    status: r.refresh?.status ?? 'none', mode: r.refresh?.mode ?? null, error: error ? redactProviderText(error) : null,
    failure_message: r.refresh?.status === 'published' ? null : failure, safety_finish: r.refresh?.status === 'published' ? null : safetyFinish, cost_usd: r.refresh?.cost_usd ?? null, usage,
  };
};
const FAILURE_LINE = /\[questions\] refresh of \S+ failed: (.*)/;
const modelText = (r: QReceipt) => (r.answer ?? []).filter(s => s.origin === 'model');

/** One (model, seed) unit: a fresh brain, every question pinned, changed, refreshed and graded. */
/**
 * One answer graded: rule labels from the synthetic tokens beside the judge's labels from one call, and one retry on
 * unparseable output, through gbrain's gateway, already configured for `judge`. With `skipAmbiguous`, an answer whose
 * rule label is ambiguous, and so is left out of the judge check, is not sent to the judge. `prompt` is the judge's
 * system prompt: the frozen one unless a stage registered another (the rescore stage, pinned-questions-rescore.ts).
 */
export async function gradeAnswer(gateway: Gateway, meter: (fn: () => Promise<void>) => Promise<{ usage: Usage }>, judge: string, c: PqCompany, kind: 'first' | 'refreshed', sentences: string[], opts: { skipAmbiguous?: boolean; prompt?: string; rubric?: JudgeRubric } = {}): Promise<GradedAnswer> {
  const rubric = opts.rubric ?? 'single-answer';
  const rule = ruleLabelsFor(c, kind, sentences, rubric);
  const g: GradedAnswer = { sentences, judge_labels: null, judge_error: null, answer_correct: null, rule_labels: rule, rule_correct: Object.values(rule).includes('ambiguous') ? null : Object.values(rule).every(l => l === 'correct'), judge_usage: noUsage() };
  if (opts.skipAmbiguous && g.rule_correct === null) return g;
  const user = judgeUserMessage(c, kind, sentences, rubric);
  const { usage: u } = await meter(async () => {
    for (const content of [user, `${user}\n\n${JUDGE_RETRY_NOTE}`]) {
      try {
        const res = await gateway.chat({ model: judge, system: opts.prompt ?? judgePromptFor(rubric), messages: [{ role: 'user', content }], maxTokens: JUDGE_MAX_TOKENS, allowFallback: false, ...(acceptsTemperature(judge) ? { temperature: 0 } : {}) });
        g.judge_labels = parseJudgeLabels(res.text);
        g.judge_error = g.judge_labels ? null : 'judge_output_not_json';
      } catch (e) {
        g.judge_error = `judge_call_failed: ${redactProviderText(e instanceof Error ? e.message : String(e)).slice(0, 300)}`;
        return;
      }
      if (g.judge_labels) return;
    }
  });
  g.judge_usage = u;
  g.answer_correct = g.judge_labels ? CLAIMS.every(claim => g.judge_labels![claim] === 'correct') : null;
  return g;
}

async function runUnit(gut: GbrainUnderTest, gateway: Gateway, gatewayConfig: (chatModel: string) => Record<string, unknown>, usage: { current: Usage | null }, finish: { current: SafetyFinish | null | undefined }, model: string, world: PqWorld, maxOutputTokens?: number, opts: { rubric?: JudgeRubric; secondaryRubric?: JudgeRubric; waitMs?: number } = {}): Promise<PaidRow[]> {
  const rubric = opts.rubric ?? 'single-answer';
  const waitMs = opts.waitMs ?? WAIT_MS;
  const { PGLiteEngine } = await importGbrain<{ PGLiteEngine: new () => Engine }>(gut, 'src/core/pglite-engine.ts');
  const { operations } = await importGbrain<{ operations: Array<{ name: string; handler: (ctx: OperationContext, p: Record<string, unknown>) => Promise<unknown> }> }>(gut, 'src/core/operations.ts');
  const service = await importGbrain<{
    pinQuestion(ctx: OperationContext, p: Record<string, unknown>): Promise<{ receipt: QReceipt }>;
    questionStatus(ctx: OperationContext, p: Record<string, unknown>): Promise<QReceipt>;
    refreshQuestion(ctx: OperationContext, p: Record<string, unknown>): Promise<QReceipt>;
  }>(gut, 'src/core/questions/service.ts');
  const metered = async <T>(fn: () => Promise<T>): Promise<{ value: T; usage: Usage; failure: string | null; safetyFinish: SafetyFinish | null }> => {
    const u = noUsage();
    usage.current = u;
    finish.current = null;
    let failure: string | null = null;
    const write = process.stderr.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      const m = FAILURE_LINE.exec(String(chunk));
      if (!m) return (write as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
      failure = redactProviderText(m[1]!).slice(0, 500);
      return (write as (...a: unknown[]) => boolean).call(process.stderr, redactProviderText(String(chunk)), ...rest);
    }) as typeof process.stderr.write;
    try { return { value: await fn(), usage: u, failure, safetyFinish: finish.current ?? null }; } finally { usage.current = null; finish.current = undefined; process.stderr.write = write; }
  };

  gateway.configureGateway(gatewayConfig(model));
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const ctx = { engine, config: { engine: 'pglite', database_path: ':memory:', embedding_disabled: true }, logger, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
  const byName = new Map(operations.map(o => [o.name, o]));
  const op = async (name: string, params: Record<string, unknown>) => {
    const o = byName.get(name);
    if (!o) throw new Error(`gbrain has no operation ${name}`);
    return await o.handler(ctx, params);
  };
  const put = async (slug: string, content: string) => {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    await op('put_page', { slug, content, ...(snapshot ? { expected_revision: snapshot.revision } : {}) });
  };
  const factId = async (entity: string, text: string) => {
    const [row] = await engine.executeRaw<{ id: string | number }>(
      'SELECT id FROM facts WHERE entity_slug = $1 AND fact = $2 AND expired_at IS NULL AND superseded_by IS NULL ORDER BY id DESC LIMIT 1', [entity, text]);
    if (!row) throw new Error(`presence: remember wrote no live fact row for ${entity}: ${text}`);
    return Number(row.id);
  };

  const pending: Array<{ c: PqCompany; pin: CallRecord; first: string[]; preRefresh: { freshness: string; stale_sentences: number }; refresh: PaidRow['refresh']; refreshed: Sentence[] }> = [];
  try {
    await engine.setConfig('models.standing_questions', model);
    if (maxOutputTokens) await engine.setConfig(MAX_OUTPUT_TOKENS_KEY, String(maxOutputTokens));
    for (const p of world.pages) await put(p.slug, p.content);
    const facts = new Map<string, number>();
    for (const f of world.facts) {
      await op('remember', { fact: f.text, entity: f.entity, kind: 'fact', visibility: 'world', provenance: 'pinned-questions world ledger' });
      facts.set(f.entity, await factId(f.entity, f.text));
    }
    const pins = new Map<string, { id: string; pin: CallRecord; first: string[] }>();
    for (const c of world.companies) {
      const { value, usage: u, failure, safetyFinish } = await metered(() => service.pinQuestion(ctx, { question: c.question, scope: { entity: c.slug }, wait_ms: waitMs }));
      pins.set(c.slug, { id: value.receipt.id, pin: callRecord(value.receipt, u, failure, safetyFinish), first: modelText(value.receipt).map(s => s.text) });
    }
    for (const c of world.companies) {
      for (const step of c.steps) {
        if (step.op === 'put') await put(step.page.slug, step.page.content);
        else if (step.op === 'delete') {
          const snapshot = await engine.readPageSnapshot(step.slug, { sourceId: 'default' });
          await op('delete_page', { slug: step.slug, ...(snapshot ? { expected_revision: snapshot.revision } : {}) });
        } else {
          await op('remember', { fact: step.fact.text, entity: step.fact.entity, kind: 'fact', visibility: 'world', provenance: 'pinned-questions world ledger', replaces: facts.get(step.fact.entity) });
          await factId(step.fact.entity, step.fact.text);
        }
      }
      const p = pins.get(c.slug)!;
      const preStatus = await service.questionStatus(ctx, { id: p.id });
      const { value, usage: u, failure, safetyFinish } = await metered(() => service.refreshQuestion(ctx, { id: p.id, wait_ms: waitMs }));
      const status = await service.questionStatus(ctx, { id: p.id });
      pending.push({
        c, pin: p.pin, first: p.first,
        preRefresh: { freshness: preStatus.freshness, stale_sentences: preStatus.sentences.stale },
        refresh: { ...callRecord(value, u, failure, safetyFinish), freshness: status.freshness, stale_sentences: status.sentences.stale },
        refreshed: modelText(status),
      });
    }
  } finally {
    await engine.disconnect().catch(() => {});
  }

  const judge = judgeFor(model);
  gateway.configureGateway(gatewayConfig(judge));
  const grade = (c: PqCompany, kind: 'first' | 'refreshed', sentences: string[], r: JudgeRubric = rubric) => gradeAnswer(gateway, metered, judge, c, kind, sentences, { rubric: r });
  const rows: PaidRow[] = [];
  for (const p of pending) {
    const refreshedSentences = p.refreshed.map(s => s.text);
    const first = await grade(p.c, 'first', p.first);
    const refreshed = await grade(p.c, 'refreshed', refreshedSentences);
    const baseRow = {
      model, seed: world.seed, company: p.c.slug, mutation: p.c.mutation, affected: [...p.c.affected], judge_model: judge,
      pin: p.pin, pre_refresh: p.preRefresh, refresh: p.refresh, first, refreshed: { ...refreshed, stale: p.refreshed.map(s => s.stale) },
      ...(rubric !== 'single-answer' ? { rubric } : {}),
      ...(CONTRADICTION_CLASSES.includes(p.c.mutation) ? { both_values_disclosed: bothValuesDisclosed(p.c, 'refreshed', refreshedSentences) } : {}),
    };
    let refreshedSecondary: PaidRow['refreshed_secondary'];
    if (opts.secondaryRubric) {
      const sec = await grade(p.c, 'refreshed', refreshedSentences, opts.secondaryRubric);
      refreshedSecondary = { ...sec, rubric: opts.secondaryRubric, correct: scoredCorrect({ ...baseRow, refreshed: { ...sec, stale: p.refreshed.map(s => s.stale) } }) };
    }
    const row = { ...baseRow, ...(refreshedSecondary ? { refreshed_secondary: refreshedSecondary } : {}) };
    rows.push({ ...row, answer_model: answerModelOf(row), outcome: outcomeOf(p.refresh), correct: scoredCorrect(row) });
  }
  return rows;
}

export type PaidMode = { kind: 'paid'; keys: Partial<Record<typeof PAID_KEY_NAMES[number], string>> } | { kind: 'keyless'; transport: ChatTransport };

/** A unit is asked at most this often: a unit with provider or judge-call errors is asked again once, then kept with those questions left out. */
export const MAX_UNIT_ATTEMPTS = 2;
export interface Checkpointed { key: string; model: string; seed: number; attempt: number; transient: boolean; rows: PaidRow[] }
/** True when a scorable row is missing a valid secondary bridge verdict (judge_call_failed, judge_output_not_json, or null verdict). */
export const secondaryBridgeFailed = (r: Pick<PaidRow, 'correct' | 'refreshed_secondary'>): boolean =>
  r.correct !== null && (!r.refreshed_secondary || r.refreshed_secondary.correct === null || Boolean(r.refreshed_secondary.judge_error));
export const unitTransient = (unit: readonly PaidRow[]) => unit.some(r =>
  outcomeOf(r.pin) === 'provider_error' ||
  r.outcome === 'provider_error' ||
  [r.first.judge_error, r.refreshed.judge_error, r.refreshed_secondary?.judge_error].some(e => e?.startsWith('judge_call_failed')) ||
  r.refreshed_secondary?.judge_error === 'judge_output_not_json');
/** A unit with a harness error (a call gbrain blocked for a setup reason, or another model answered): never reused, so a rerun after the setup is fixed asks it again. */
export const unitHarnessError = (unit: readonly PaidRow[]) => unit.some(r => harnessBlocked(r.pin) || harnessBlocked(r.refresh) || servedWrongModel(r));
/** A checkpointed unit a launch reuses instead of asking: no harness error, and not a transient failure still owed its retry. */
export const reusableUnit = (prior: Checkpointed | undefined): boolean => !!prior && !unitHarnessError(prior.rows) && !(prior.transient && prior.attempt < MAX_UNIT_ATTEMPTS);
/**
 * Checkpointed units. A final line with no newline that does not parse is an append a crash or full disk cut short: it
 * is cut off the file, so earlier units are reused and the next append starts on a clean line. Any other line that does
 * not parse is corruption, and the run stops rather than drop units silently.
 */
export function readCheckpoint(path: string, log: (s: string) => void = () => {}): Checkpointed[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  const end = text.lastIndexOf('\n') + 1;
  const tail = text.slice(end);
  if (tail.trim()) {
    try { JSON.parse(tail); appendFileSync(path, '\n'); } catch {
      truncateSync(path, Buffer.byteLength(text.slice(0, end)));
      log(`[pq-paid] ${path}: cut off a torn final line (${tail.length} chars) left by an interrupted append; its unit runs again`);
      return readCheckpoint(path, log);
    }
  }
  return text.split('\n').flatMap((l, i) => {
    if (!l.trim()) return [];
    try { return [JSON.parse(l) as Checkpointed]; } catch { throw new Error(`${path}: line ${i + 1} is not valid JSON and is not a torn final line; refusing to resume over a corrupt checkpoint`); }
  });
}

const isBudgetRefusal = (e: unknown) => e instanceof BudgetExceededError || (e instanceof Error && e.name === 'BudgetExceededError');

export interface PaidRunResult { worlds: PqWorld[]; rows: PaidRow[]; acc: ProbeAccounting; harnessErrors: string[]; resumedUnits: number }

/**
 * What a checkpointed unit must match to be reused: whether it is a counted unit, mode, gbrain build, generator, world
 * size, output cap, judge prompt, and the runner's and generator's own source (WAIT_MS, the judge routing, the grading and every other constant here).
 */
export function checkpointKey(o: { mode: PaidMode['kind']; gut: GbrainUnderTest; companies?: number; maxOutputTokens?: number; stage?: Stage; rubric?: JudgeRubric; secondaryRubric?: JudgeRubric }): string {
  const rubric = o.rubric ?? 'single-answer';
  return JSON.stringify({
    runner_sha256: RUNNER_SOURCE_SHA256,
    counted: o.stage === 'counted',
    mode: o.mode, gbrain: o.gut.overlay?.build.commit ?? o.gut.version, generator: PINNED_QUESTIONS_GENERATOR_VERSION, companies: o.companies ?? 24, max_output_tokens: o.maxOutputTokens ?? null,
    judge_prompt_sha256: judgePromptSha256(rubric),
    ...(rubric !== 'single-answer' ? { rubric } : {}),
    ...(o.secondaryRubric ? { secondary_rubric: o.secondaryRubric } : {}),
  });
}

export const RUNNER_SOURCE_SHA256 = createHash('sha256').update(readFileSync(import.meta.path)).update(readFileSync(resolve(import.meta.dir, '../generators/pinned-questions-gen.ts'))).digest('hex');

/**
 * Refuse a launch into an output directory whose checkpoint holds units outside this launch's seeds: each stage gets its
 * own directory, except that the judge-check stage resumes the pilot's seed in the pilot's directory.
 */
export function requireStageDirectory(output: string, seeds: readonly number[]): void {
  const foreign = [...new Set(readCheckpoint(join(output, 'checkpoint.ndjson')).map(x => x.seed).filter(s => !seeds.includes(s)))];
  if (foreign.length) throw new PaidArmRefusal(`${CATEGORY}: ${output} already holds checkpointed units for seeds ${foreign.join(', ')}, outside this launch's seeds (${seeds.join(', ')}); give this stage its own --output`);
}

/** The (model, seed) units a launch would still ask: those with no reusable checkpointed unit (reusableUnit). */
export function pendingUnits(output: string, key: string, models: readonly string[], seeds: readonly number[]): Array<{ model: string; seed: number }> {
  const done = readCheckpoint(join(output, 'checkpoint.ndjson')).filter(x => x.key === key);
  return models.flatMap(model => seeds.map(seed => ({ model, seed }))).filter(({ model, seed }) => {
    return !reusableUnit(done.filter(x => x.model === model && x.seed === seed).at(-1));
  });
}

type Unit = { model: string; seed: number };
const unitId = (u: Unit) => `${u.model}|${u.seed}`;
/**
 * One line of ledger-costs.ndjson. A paid process writes a start line (no summary) with its process id, ledger run and the
 * units it will ask before it asks any, and its closing summary under the same process id when it ends. A process whose
 * start line has no summary ended without recording its spend (a kill or a crash).
 */
interface CostLine { key: string; stage: Stage; asked: Unit[]; process_id?: string; run_id?: string; summary?: RunSummary }
const COST_FILE = 'ledger-costs.ndjson';

/**
 * Appends one cost line. A final line with no newline is an append a crash cut short: it is cut off and replaced by a
 * {"torn"} marker, so the next reader knows a cost line was lost instead of reading a corrupt line.
 */
function appendCostLine(output: string, line: CostLine): void {
  mkdirSync(output, { recursive: true });
  const path = join(output, COST_FILE);
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    if (text.slice(end).trim()) {
      truncateSync(path, Buffer.byteLength(text.slice(0, end)));
      appendFileSync(path, JSON.stringify({ torn: text.length - end }) + '\n');
    }
  }
  appendFileSync(path, JSON.stringify(line) + '\n');
}

/** Before a paid process asks anything: its process id, ledger run and the units it will ask. */
export function recordProcessStart(output: string, line: { key: string; stage: Stage; asked: Unit[]; process_id: string; run_id: string }): void {
  appendCostLine(output, line);
}

/**
 * Before a paid launch in an output directory: refuse when a process under this key started and never recorded its
 * spend, since no receipt from the directory can then be publishable (combinedCost) and a resume would pay for nothing.
 */
export function requireClosedProcesses(output: string, key: string): void {
  const path = join(output, COST_FILE);
  if (!existsSync(path)) return;
  const lines = readFileSync(path, 'utf8').split('\n').flatMap(l => { try { return l.trim() ? [JSON.parse(l) as CostLine & { torn?: number }] : []; } catch { return []; } }).filter(x => x.torn === undefined && x.key === key);
  const closed = new Set(lines.filter(x => x.summary).map(x => x.process_id));
  const open = [...new Set(lines.filter(x => !x.summary && !closed.has(x.process_id)).map(x => x.process_id))];
  if (open.length) throw new PaidArmRefusal(`${CATEGORY}: ${path} holds paid process ${open.join(', ')}, which started and never recorded its spend, so no receipt from this directory can be publishable; refusing before any request. Give the launch a fresh --output`);
}

/** When a paid process ends: its ledger summary, with its stage and the units it asked. */
export function recordProcessCost(output: string, line: CostLine & { summary: RunSummary }): void {
  appendCostLine(output, line);
}

/**
 * Spend for a receipt whose rows may come from several processes: every recorded summary under the checkpoint key
 * whose process asked a unit behind the receipt's rows, so a resumed receipt carries the cost of every attempt behind
 * its rows, and never the spend of another stage's units that share the output directory. It is incomplete, and the
 * receipt not publishable, when a process behind the rows started without recording its summary, when a unit behind the
 * rows was asked by no recorded process, or when a cost line was lost to a torn append. A corrupt line refuses.
 */
export function combinedCost(output: string, key: string, behind: readonly Unit[], current: RunSummary): RunSummary & { processes: number; complete: boolean; unrecorded_processes: string[]; unrecorded_units: string[]; lost_lines: number } {
  const path = join(output, COST_FILE);
  const ids = new Set(behind.map(unitId));
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const end = text.lastIndexOf('\n') + 1;
  const parsed = text.slice(0, end).split('\n').flatMap((l, i) => {
    if (!l.trim()) return [];
    try { return [JSON.parse(l) as CostLine & { torn?: number }]; } catch { throw new Error(`${path}: line ${i + 1} is not valid JSON and is not a torn final line; refusing to sum spend over a corrupt cost file`); }
  });
  const lostLines = parsed.filter(x => x.torn !== undefined).length + (text.slice(end).trim() ? 1 : 0);
  const lines = parsed.filter(x => x.torn === undefined && x.key === key && (x.asked ?? []).some(u => ids.has(unitId(u))));
  const all = lines.flatMap(x => (x.summary ? [x.summary] : []));
  const closed = new Set(lines.filter(x => x.summary && x.process_id).map(x => x.process_id!));
  const unrecordedProcesses = [...new Set(lines.filter(x => !x.summary && !closed.has(x.process_id!)).map(x => x.process_id!))];
  const asked = new Set(lines.flatMap(x => x.asked.map(unitId)));
  const unrecordedUnits = [...ids].filter(u => !asked.has(u));
  const sum = (f: (s: RunSummary) => number) => all.reduce((a, s) => a + f(s), 0);
  return {
    ...current, run_id: [...new Set(all.map(s => s.run_id))].join(',') || current.run_id, processes: all.length,
    complete: !unrecordedProcesses.length && !unrecordedUnits.length && !lostLines, unrecorded_processes: unrecordedProcesses, unrecorded_units: unrecordedUnits, lost_lines: lostLines,
    reserved_usd: sum(s => s.reserved_usd), actual_usd: sum(s => s.actual_usd), charged_reservations: sum(s => s.charged_reservations), requests: sum(s => s.requests),
    input_tokens: sum(s => s.input_tokens), output_tokens: sum(s => s.output_tokens), overshoot_usd: sum(s => s.overshoot_usd),
  };
}

export interface GatewayRun { gateway: Gateway; gatewayConfig: (chatModel: string) => Record<string, unknown>; usage: { current: Usage | null }; finish: { current: SafetyFinish | null | undefined }; spend: { stop: string | null } }

/**
 * gbrain's gateway for one paid or keyless run, inside the hermetic env: paid keys or gbrain's test chat transport, the
 * usage sink, and the budget-refusal and safety-finish records, all removed again when `body` ends. A paid run refuses
 * before any request unless the budget ledger's request guard is installed.
 */
export async function withGateway<T>(mode: PaidMode, gut: GbrainUnderTest, body: (g: GatewayRun) => Promise<T>): Promise<T> {
  if (mode.kind === 'paid' && !paidRequestGuardActive()) {
    throw new PaidArmRefusal(`${CATEGORY}: a paid run needs the budget ledger's request guard installed first (startPaidRun, as main() does); refusing before any request.`);
  }
  return withHermeticEnv(CATEGORY, async () => {
    if (mode.kind === 'paid') {
      for (const [k, v] of Object.entries(mode.keys)) if (v) process.env[k] = v;
    }
    const gateway = await importGbrain<Gateway>(gut, 'src/core/ai/gateway.ts');
    const { registerChatUsageSink } = await importGbrain<{ registerChatUsageSink(sink: (r: { model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }) => void): () => void }>(gut, 'src/core/ai/chat-usage.ts');
    const env = mode.kind === 'paid'
      ? { ...mode.keys, ...(!mode.keys.GOOGLE_GENERATIVE_AI_API_KEY && mode.keys.GEMINI_API_KEY ? { GOOGLE_GENERATIVE_AI_API_KEY: mode.keys.GEMINI_API_KEY } : {}) }
      : { ANTHROPIC_API_KEY: 'keyless-placeholder-not-a-key', GOOGLE_GENERATIVE_AI_API_KEY: 'keyless-placeholder-not-a-key' };
    const gatewayConfig = (chatModel: string) => ({
      chat_model: chatModel, env, provider_chat_options: { particle: { reasoningEffort: PARTICLE_REASONING_EFFORT } },
      ...(mode.kind === 'keyless' ? { base_urls: DEAD_UPSTREAM } : {}),
    });
    const usage: { current: Usage | null } = { current: null };
    const deregister = registerChatUsageSink(r => {
      const u = usage.current;
      if (!u) return;
      u.calls++; u.input_tokens += r.input_tokens; u.output_tokens += r.output_tokens; u.cache_read_tokens += r.cache_read_tokens; u.cache_write_tokens += r.cache_write_tokens;
      if (!u.models!.includes(r.model)) u.models!.push(r.model);
    });
    const spend: { stop: string | null } = { stop: null };
    const noteRefusal = (e: unknown) => { if (isBudgetRefusal(e)) spend.stop ??= (e as Error).message.slice(0, 300); };
    const finish: { current: SafetyFinish | null | undefined } = { current: undefined };
    const noteFinish = (f: SafetyFinish | null) => { if (f && finish.current !== undefined) finish.current ??= f; };
    const outerFetch = globalThis.fetch;
    try {
      if (mode.kind === 'keyless') {
        const transport = mode.transport;
        gateway.__setChatTransportForTests(async o => {
          try { const res = await transport(o); noteFinish(safetyFinishOf({ stopReason: res.stopReason })); return res; } catch (e) { noteRefusal(e); throw e; }
        });
      } else {
        globalThis.fetch = Object.assign(async (...a: Parameters<typeof fetch>) => { try { return await outerFetch(...a); } catch (e) { noteRefusal(e); throw e; } }, outerFetch);
        const { generateText } = await import(Bun.resolveSync('ai', gut.root)) as { generateText: (o: any) => Promise<any> };
        gateway.__setGenerateTextTransportForTests(recordingGenerateText(generateText, noteFinish));
      }
      return await body({ gateway, gatewayConfig, usage, finish, spend });
    } finally {
      deregister();
      if (mode.kind === 'keyless') gateway.__setChatTransportForTests(null);
      else { globalThis.fetch = outerFetch; gateway.__setGenerateTextTransportForTests(null); }
    }
  });
}

export async function runPinnedQuestionsPaid(opts: { gut: GbrainUnderTest; models: readonly string[]; seeds: readonly number[]; companies?: number; maxOutputTokens?: number; stage?: Stage; rubric?: JudgeRubric; secondaryRubric?: JudgeRubric; waitMs?: number; output: string; mode: PaidMode; log?: (s: string) => void }): Promise<PaidRunResult> {
  const log = opts.log ?? (() => {});
  const models = opts.models.map(canonicalModel);
  for (const m of models) judgeFor(m);
  return withGateway(opts.mode, opts.gut, async ({ gateway, gatewayConfig, usage, finish, spend }) => {
      mkdirSync(opts.output, { recursive: true });
      const worlds = opts.seeds.map(seed => generatePinnedQuestionsWorld({ seed, companies: opts.companies }));
      const ckPath = join(opts.output, 'checkpoint.ndjson');
      const ckKey = checkpointKey({ mode: opts.mode.kind, gut: opts.gut, companies: opts.companies, maxOutputTokens: opts.maxOutputTokens, stage: opts.stage, rubric: opts.rubric, secondaryRubric: opts.secondaryRubric });
      const done = readCheckpoint(ckPath, log).filter(x => x.key === ckKey);
      const acc = new ProbeAccounting(models.length * worlds.reduce((a, w) => a + w.companies.length, 0));
      const rows: PaidRow[] = [];
      const harnessErrors: string[] = [];
      let resumedUnits = 0;
      units: for (const model of models) for (const world of worlds) {
        const prior = done.filter(x => x.model === model && x.seed === world.seed).at(-1);
        let unit: PaidRow[];
        if (reusableUnit(prior)) {
          unit = prior!.rows;
          resumedUnits++;
        } else {
          const attempt = (prior?.attempt ?? 0) + 1;
          try {
            unit = await runUnit(opts.gut, gateway, gatewayConfig, usage, finish, model, world, opts.maxOutputTokens, { rubric: opts.rubric, secondaryRubric: opts.secondaryRubric, waitMs: opts.waitMs });
          } catch (e) {
            const msg = `${model} seed ${world.seed}: ${redactProviderText(e instanceof Error ? e.message : String(e))}`;
            harnessErrors.push(msg);
            for (const c of world.companies) acc.error(`${model}|s${world.seed}|${c.slug}`, 'harness', msg);
            log(`[pq-paid] ${msg}`);
            if (spend.stop) break units;
            continue;
          }
          if (spend.stop) {
            const msg = `${model} seed ${world.seed}: the budget ledger refused a request (${spend.stop}); paused at the unit boundary with this unit not checkpointed. Extend the cap and rerun with the same arguments to resume.`;
            harnessErrors.push(msg);
            log(`[pq-paid] ${msg}`);
            break units;
          }
          appendFileSync(ckPath, JSON.stringify({ key: ckKey, model, seed: world.seed, attempt, transient: unitTransient(unit), rows: unit } satisfies Checkpointed) + '\n');
          if (unitTransient(unit) && attempt < MAX_UNIT_ATTEMPTS) {
            const msg = `${model} seed ${world.seed}: provider or judge-call errors on attempt ${attempt} of ${MAX_UNIT_ATTEMPTS}; the run is incomplete until a rerun with the same arguments asks this unit again`;
            harnessErrors.push(msg);
            log(`[pq-paid] ${msg}`);
          }
        }
        for (const r of unit) {
          const probe = `${model}|s${r.seed}|${r.company}`;
          if (r.correct !== null) acc.score(probe, Number(r.correct));
          else if (harnessBlocked(r.pin) || harnessBlocked(r.refresh)) acc.error(probe, 'harness', `gbrain blocked the call: ${harnessBlocked(r.refresh) ? r.refresh.error : r.pin.error}`);
          else if (servedWrongModel(r)) acc.error(probe, 'harness', `answered by ${[...new Set([...(r.pin.usage.models ?? []), ...(r.refresh.usage.models ?? [])])].join(', ')}, not ${r.model}`);
          else if (r.outcome === 'provider_error' || outcomeOf(r.pin) === 'provider_error') acc.error(probe, 'dependency', r.refresh.failure_message ?? r.refresh.error ?? r.pin.error ?? 'provider error');
          else acc.error(probe, 'judge', r.refreshed.judge_error ?? 'no judge labels');
        }
        const blocked = unit.filter(r => harnessBlocked(r.pin) || harnessBlocked(r.refresh)).length;
        const misrouted = unit.filter(r => servedWrongModel(r)).length;
        const secFailed = opts.secondaryRubric ? unit.filter(secondaryBridgeFailed).length : 0;
        if (misrouted) harnessErrors.push(`${model} seed ${world.seed}: another model answered ${misrouted} question(s); these rows are not results for ${model}`);
        if (blocked) harnessErrors.push(`${model} seed ${world.seed}: gbrain blocked ${blocked} question(s) for a setup reason (no key, consent, worker or gbrain spend limit); fix the setup, these are not model results`);
        if (secFailed) harnessErrors.push(`${model} seed ${world.seed}: secondary bridge judge failed on ${secFailed} scored question(s); rerun to complete the bridge denominator`);
        rows.push(...unit);
        log(`[pq-paid] ${model} seed ${world.seed}${prior ? ' (from checkpoint)' : ''}: refreshed correct ${unit.filter(r => r.correct).length}/${unit.length}`);
      }
      return { worlds, rows, acc, harnessErrors, resumedUnits };
  });
}

/**
 * The stale probes for a judge-check receipt's rows (preregistration amendment "Stale probes for the judge check",
 * 2026-11-24): every probed row's first answer, judged again by the row's own judge against the key after the change.
 * No model under test is asked anything. A budget-ledger refusal stops the probes, and the run is then incomplete; an
 * answer whose rule label is ambiguous is not sent to the judge.
 */
export async function runStaleProbes(opts: { gut: GbrainUnderTest; judgeCheck: JudgeCheck; mode: PaidMode; rubric?: JudgeRubric; log?: (s: string) => void }): Promise<{ probes: StaleProbe[]; harnessErrors: string[] }> {
  const rows = opts.judgeCheck.rows.filter(probed);
  return withGateway(opts.mode, opts.gut, async ({ gateway, gatewayConfig, usage, spend }) => {
    const meter = async (fn: () => Promise<void>) => {
      const u = noUsage();
      usage.current = u;
      try { await fn(); return { usage: u }; } finally { usage.current = null; }
    };
    const probes: StaleProbe[] = [];
    for (const judge of [...new Set(rows.map(r => r.judge_model))]) {
      gateway.configureGateway(gatewayConfig(judge));
      for (const r of rows.filter(x => x.judge_model === judge)) {
        const c = opts.judgeCheck.worlds.get(r.seed)!.companies.find(x => x.slug === r.company)!;
        const graded = await gradeAnswer(gateway, meter, judge, c, 'refreshed', r.first.sentences, { skipAmbiguous: true, rubric: opts.rubric });
        if (spend.stop) return { probes, harnessErrors: [`the budget ledger refused a request (${spend.stop}); ${rows.length - probes.length} stale probes not asked`] };
        probes.push({ model: r.model, seed: r.seed, company: r.company, mutation: r.mutation, judge_model: judge, graded });
      }
      opts.log?.(`[pq-paid] stale probes judged by ${judge}: ${probes.filter(p => p.judge_model === judge).length}`);
    }
    return { probes, harnessErrors: [] };
  });
}

/** Ledger estimate in dollars for the stale probes: each probed row's judge at its measured output and calls per answer, else at its worst case. */
export function staleProbesEstimateUsd(rows: ReadonlyArray<Pick<PaidRow, 'judge_model' | 'affected'>>, judge: { outputTokens: number; callsPerAnswer: number } | null): number {
  return rows.filter(probed).reduce((sum, r) => {
    const p = chatPrice(r.judge_model);
    if (!p) throw new Error(`${r.judge_model} has no ledger price; register one in eval/runner/budget-ledger.ts`);
    return sum + (judge?.callsPerAnswer ?? JUDGE_CALLS_PER_ANSWER) * (EST_TOKENS.judge.input * p.input + (judge?.outputTokens ?? EST_TOKENS.judge.output) * p.output) / 1e6;
  }, 0);
}

export function buildStaleProbesReceipt(opts: { gut: GbrainUnderTest; models: readonly string[]; judgeCheck: JudgeCheck; probes: StaleProbe[]; harnessErrors: string[]; cost: RunSummary | null; startedAt: string; mode: PaidMode['kind']; rubric?: JudgeRubric; secondary?: boolean }): Receipt {
  const { judgeCheck: jc, probes } = opts;
  const rubric = opts.rubric ?? 'single-answer';
  const primaryRubric = jc.rows[0]?.rubric ?? 'single-answer';
  const isSecondary = opts.secondary ?? (jc.rows.some(r => r.refreshed_secondary?.rubric === rubric) && rubric !== primaryRubric);
  const acc = new ProbeAccounting(jc.rows.filter(probed).length);
  for (const p of probes) {
    if (p.graded.judge_error) acc.error(rowId(p), 'judge', p.graded.judge_error);
    else if (p.graded.rule_correct !== null) acc.score(rowId(p), Number(p.graded.answer_correct === p.graded.rule_correct));
  }
  const a = acc.summary();
  const models = opts.models.map(canonicalModel);
  const judges = [...new Set(models.map(judgeFor))];
  const passesAll = isSecondary
    ? judgeCheckPassesSecondary(jc.rows, judges, probes) &&
      models.every(m => judgeCheckPassesSecondary(jc.rows.filter(r => r.model === m), [judgeFor(m)], probes.filter(p => p.model === m)))
    : judgeCheckPasses(jc.rows, judges, probes) &&
      models.every(m => judgeCheckPasses(jc.rows.filter(r => r.model === m), [judgeFor(m)], probes.filter(p => p.model === m)));
  const agreement = isSecondary ? judgeAgreementSecondary(jc.rows, probes) : judgeAgreement(jc.rows, probes);
  const agreementByModel = Object.fromEntries(
    models.map(m => [
      m,
      (isSecondary
        ? judgeAgreementSecondary(jc.rows.filter(r => r.model === m), probes.filter(p => p.model === m))
        : judgeAgreement(jc.rows.filter(r => r.model === m), probes.filter(p => p.model === m)))[judgeFor(m)] ?? null,
    ]),
  );
  return {
    ...(opts.cost ? { cost: receiptCost(opts.cost), delivered_tokens: null } : noModelSpend('keyless: gbrain test chat transport, placeholder key, dead upstream; no paid request')),
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CATEGORY,
    run_status: opts.harnessErrors.length ? 'error' : 'completed',
    ...(opts.harnessErrors.length ? {} : { verdict: passesAll ? 'pass' as const : 'fail' as const }),
    n_total: a.n_total, n_scored: a.n_scored, completion_rate: a.completion_rate, errors: a.errors,
    publishable: a.publishable && opts.harnessErrors.length === 0 && opts.mode === 'paid',
    gbrain_version: opts.gut.version,
    gbrain_pin: gbrainPin(),
    execution: { source_tree: sourceTreeIdentity(), product: productIdentityFor(opts.gut) },
    resolved_config: {
      mode: opts.mode, stage: STALE_PROBES_STAGE, gate: 'report-only',
      models: modelRoles(models),
      judge: { rubric, secondary: isSecondary, prompt_sha256: judgePromptSha256(rubric), max_tokens: JUDGE_MAX_TOKENS, temperature_sent: null, route: 'gbrain gateway chat, allowFallback false', retries: 'one retry on unparseable output' },
      grading: 'each judge-check row whose change altered a claim: its first answer, written before the change, judged by the row\'s judge against the key after the change, beside its rule label against that key; an answer with an ambiguous rule label is not sent to the judge. No model under test is asked anything.',
      verdict: `the judge check over the judge-check rows and these probes together (${isSecondary ? 'secondary bridge' : 'primary'} rubric): every model's judge kappa against the rule labels at least ${JUDGE_KAPPA_FLOOR} on at least ${JUDGE_MIN_LABELS} outputs`,
      judge_check_receipt_sha256: jc.sha256,
      runner_source_sha256: RUNNER_SOURCE_SHA256,
      gbrain_overlay: overlaySummary(opts.gut),
    },
    hashes: Object.fromEntries([...jc.worlds].map(([seed, w]) => [`ledger_seed_${seed}`, w.fingerprint])),
    started_at: opts.startedAt,
    finished_at: new Date().toISOString(),
    data: {
      summary: {
        judge_agreement: agreement,
        judge_agreement_by_model: agreementByModel,
        probes_alone: judgeAgreement([], probes),
      },
      probes, harness_errors: opts.harnessErrors,
    },
  } as unknown as Receipt;
}

/** The roles every model plays, for the receipt and the registry entry. */
export function modelRoles(models: readonly string[]): Array<{ model: string; role: 'model under test' | 'judge'; grades?: string[] }> {
  const ms = models.map(canonicalModel);
  const judges = [...new Set(ms.map(judgeFor))];
  return [
    ...ms.map(model => ({ model, role: 'model under test' as const })),
    ...judges.map(model => ({ model, role: 'judge' as const, grades: ms.filter(m => judgeFor(m) === model) })),
  ];
}

export function buildReceipt(opts: { gut: GbrainUnderTest; models: readonly string[]; seeds: readonly number[]; companies: number; stage: Stage; maxOutputTokens?: number; rubric?: JudgeRubric; secondaryRubric?: JudgeRubric; waitMs?: number; result: PaidRunResult; cost: (RunSummary & { complete?: boolean; unrecorded_processes?: string[]; unrecorded_units?: string[]; lost_lines?: number }) | null; startedAt: string; mode: PaidMode['kind']; judgeCheckSha256?: string | null; staleProbesSha256?: string | null; panelReceiptSha256?: string | null }): Receipt {
  const r = opts.result;
  const rubric = opts.rubric ?? 'single-answer';
  const a = r.acc.summary();
  return {
    ...(opts.cost ? { cost: receiptCost(opts.cost), delivered_tokens: null } : noModelSpend('keyless: gbrain test chat transport, placeholder key, dead upstream; no paid request')),
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CATEGORY,
    run_status: r.harnessErrors.length ? 'error' : 'completed',
    ...(r.harnessErrors.length ? {} : { verdict: judgeCheckPasses(r.rows, [...new Set(opts.models.map(m => judgeFor(canonicalModel(m))))]) ? 'pass' as const : 'fail' as const }),
    n_total: a.n_total, n_scored: a.n_scored, completion_rate: a.completion_rate, errors: a.errors,
    publishable: a.publishable && r.harnessErrors.length === 0 && opts.mode === 'paid' && !(opts.cost && 'complete' in opts.cost && opts.cost.complete === false),
    gbrain_version: opts.gut.version,
    gbrain_pin: gbrainPin(),
    execution: { source_tree: sourceTreeIdentity(), product: productIdentityFor(opts.gut) },
    resolved_config: {
      mode: opts.mode, engine: 'pglite-in-memory',
      caller: 'operation handlers and src/core/questions/service.ts (pinQuestion, refreshQuestion, questionStatus) with OperationContext { remote: false, sourceId: default }; no injected chat',
      gate: 'report-only',
      models: modelRoles(opts.models),
      stage: opts.stage,
      model_config: `models.standing_questions set to the model under test per brain; ${opts.maxOutputTokens ? `${MAX_OUTPUT_TOKENS_KEY} raised to ${opts.maxOutputTokens} (the raised-cap arm)` : 'refresh output cap at gbrain\'s default'}; gbrain defaults otherwise`,
      max_output_tokens: opts.maxOutputTokens ?? null,
      particle_reasoning_effort: `${PARTICLE_REASONING_EFFORT} (provider_chat_options.particle.reasoningEffort)`,
      wait_ms: opts.waitMs ?? WAIT_MS,
      judge: {
        rubric,
        prompt_sha256: judgePromptSha256(rubric),
        ...(opts.secondaryRubric ? { secondary_rubric: opts.secondaryRubric, secondary_prompt_sha256: judgePromptSha256(opts.secondaryRubric) } : {}),
        max_tokens: JUDGE_MAX_TOKENS, temperature_sent: null, route: 'gbrain gateway chat, allowFallback false', retries: 'one retry on unparseable output',
      },
      verdict: `judge check only (every judge's kappa against the rule labels at least ${JUDGE_KAPPA_FLOOR} on at least ${JUDGE_MIN_LABELS} outputs); the category is report-only; data.summary.truncation names the models over the ${TRUNCATION_BAR * 100}% cut-off bar`,
      grading: 'first answers against the ledger before the change, refreshed answers against it after; answer_correct = every claim correct (a removed claim is correct when not asserted); the scored row.correct is false when the refresh did not publish and null (left out) after a provider error or a failed judge call (scoredCorrect)',
      retries: `a unit with provider or judge-call errors is asked again once in a resumed run (${MAX_UNIT_ATTEMPTS} attempts), then kept with those questions left out; a budget-ledger refusal pauses the run at the unit boundary without checkpointing that unit`,
      seeds: opts.seeds, companies_per_seed: opts.companies, generator_version: PINNED_QUESTIONS_GENERATOR_VERSION,
      resumed_units: r.resumedUnits,
      judge_check_receipt_sha256: opts.judgeCheckSha256 ?? null,
      stale_probes_receipt_sha256: opts.staleProbesSha256 ?? null,
      ...(opts.panelReceiptSha256 !== undefined ? { panel_receipt_sha256: opts.panelReceiptSha256 } : {}),
      runner_source_sha256: RUNNER_SOURCE_SHA256,
      cost_processes: opts.cost && 'processes' in opts.cost ? opts.cost.processes : null,
      cost_complete: opts.cost && 'complete' in opts.cost ? { complete: opts.cost.complete, unrecorded_processes: opts.cost.unrecorded_processes, unrecorded_units: opts.cost.unrecorded_units, lost_lines: opts.cost.lost_lines } : null,
      gbrain_overlay: overlaySummary(opts.gut),
    },
    hashes: Object.fromEntries(r.worlds.map(w => [`ledger_seed_${w.seed}`, w.fingerprint])),
    started_at: opts.startedAt,
    finished_at: new Date().toISOString(),
    data: { summary: summarizePaid(r.rows), rows: r.rows, harness_errors: r.harnessErrors },
  } as unknown as Receipt;
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at >= 0) return argv[at + 1];
  return argv.find(a => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

/** Refuses a run without --paid, and without a --budget-run-id naming an open ledger run with room for the estimate. */
export function requirePaidFlags(argv: readonly string[], estimate: number): void {
  if (!argv.includes('--paid')) {
    throw new PaidArmRefusal(`${CATEGORY} spends money (estimate $${estimate.toFixed(2)}), and --paid is missing. Pass --paid with --budget-run-id <id>.`);
  }
  requirePaidArm(argv, { arm: CATEGORY, estimateUsd: estimate, ledgerPath: budgetOptionsFrom(argv).ledgerPath });
}

/**
 * --stage stale-probes --judge-check <receipt.judge-check.json> --output <dir>: judges the stale probes once and writes
 * receipt.stale-probes.json. A directory where a stale-probes run already started is refused, so the probes are never
 * paid for twice without someone removing its marker on purpose.
 */
async function staleProbesMain(argv: readonly string[], models: readonly string[], rubric: JudgeRubric, campaign: Campaign): Promise<void> {
  const judgeCheckPath = argValue(argv, '--judge-check');
  const outFlag = argValue(argv, '--output');
  if (!judgeCheckPath || !outFlag) throw new Error('--stage stale-probes needs --judge-check <receipt.judge-check.json> and --output <dir>');
  const output = resolve(outFlag);
  const marker = join(output, `${STALE_PROBES_STAGE}.started`);
  if (existsSync(marker)) throw new PaidArmRefusal(`${CATEGORY}: a stale-probes run already started in ${output} (${marker}); asking the probes again spends again, so it needs the owner's approval and then the marker removed`);
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const jc = campaign === 'b1'
    ? readJudgeCheck(judgeCheckPath, { gut, models, rubric: 'conflict-aware', secondaryRubric: 'single-answer' })
    : readJudgeCheck(judgeCheckPath, { gut, models, rubric });
  const judges = [...new Set(models.map(judgeFor))];
  const estimate = staleProbesEstimateUsd(jc.rows, measuredJudge(jc.rows));
  requirePaidFlags(argv, estimate);
  const staleWindow = requireB1PaidWindow(argv, {
    what: `${CATEGORY}-${STALE_PROBES_STAGE}`,
    models,
    ledgerPath: budgetOptionsFrom(argv).ledgerPath,
    budgetRunId: argValue(argv, '--budget-run-id'),
    requireWindowForAll: campaign === 'b1',
  });
  requireProviderKeys(judges);
  const judgeKeys = new Set(judges.map(j => ({ anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' } as Record<string, string>)[j.split(':')[0]!]));
  const keys = Object.fromEntries(PAID_KEY_NAMES.filter(k => judgeKeys.has(k)).map(k => [k, process.env[k]]).filter(([, v]) => v)) as Partial<Record<typeof PAID_KEY_NAMES[number], string>>;
  mkdirSync(output, { recursive: true });
  writeFileSync(marker, new Date().toISOString() + '\n', { flag: 'wx' });
  const startedAt = new Date().toISOString();
  const paid = startPaidRun(`${CATEGORY}-${STALE_PROBES_STAGE}`, { ...budgetOptionsFrom(argv), programCapMaxUsd: staleWindow?.cap_usd ?? null, estimateUsd: estimate });
  let result: { probes: StaleProbe[]; harnessErrors: string[] };
  let closed: RunSummary;
  try {
    result = await runStaleProbes({ gut, judgeCheck: jc, mode: { kind: 'paid', keys }, rubric, log: s => console.error(s) });
  } finally {
    closed = paid.run.close();
    paid.guard.uninstall();
  }
  const receipt = buildStaleProbesReceipt({ gut, models, judgeCheck: jc, probes: result.probes, harnessErrors: result.harnessErrors, cost: closed, startedAt, mode: 'paid', rubric, secondary: campaign === 'b1' && rubric === 'single-answer' }) as unknown as { data: { summary: unknown }; verdict?: string };
  writeReceipt(join(output, `receipt.${STALE_PROBES_STAGE}.json`), receipt as unknown as Receipt);
  console.log(JSON.stringify({ verdict: receipt.verdict ?? null, ...(receipt.data.summary as object), harness_errors: result.harnessErrors, cost_usd: receiptCost(closed).usd }, null, 2));
  process.exit(result.harnessErrors.length ? 3 : 0);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const rubricRaw = argValue(argv, '--rubric');
  const secondaryRaw = argValue(argv, '--secondary-rubric');
  const stageRaw = argValue(argv, '--stage');
  const campaignRaw = argValue(argv, '--campaign') ?? (rubricRaw === 'conflict-aware' ? 'b1' : 'gst3682');
  if (campaignRaw !== 'gst3682' && campaignRaw !== 'b1') throw new Error('--campaign must be gst3682 or b1');
  const campaign: Campaign = campaignRaw;
  const { rubric, secondaryRubric } = resolveCampaignRubrics(campaign, rubricRaw, secondaryRaw, stageRaw);
  const stageSeeds = campaign === 'b1' ? B1_STAGE_SEEDS : STAGE_SEEDS;
  const defaultModels = campaign === 'b1' ? B1_FRONTIER_MODELS_UNDER_TEST : PINNED_QUESTIONS_MODELS_UNDER_TEST;
  const models = (argValue(argv, '--models') ?? defaultModels.join(',')).split(',').map(canonicalModel);
  if (stageRaw === STALE_PROBES_STAGE) return staleProbesMain(argv, models, rubric, campaign);
  const stage = (argValue(argv, '--stage') ?? 'dev') as Stage;
  if (!(stage in stageSeeds)) throw new Error(`--stage must be one of ${Object.keys(stageSeeds).join(', ')}`);
  const continueAfterInterim = argv.includes('--continue-after-interim');
  const defaultSeeds = campaign === 'b1' && stage === 'counted' && !continueAfterInterim
    ? B1_STAGE_SEEDS.counted.slice(0, B1_INTERIM_SEED_COUNT)
    : stageSeeds[stage];
  const seeds = (argValue(argv, '--seeds') ?? defaultSeeds.join(',')).split(',').map(Number);
  const companies = Number(argValue(argv, '--companies') ?? 24);
  if (campaign === 'b1' && stage !== 'dev' && companies !== 24) {
    throw new PaidArmRefusal(`${CATEGORY}: --campaign b1 stage ${stage} is locked to --companies 24 (matches frozen seed-commitments.json; got ${companies})`);
  }
  if (campaign === 'b1' && stage === 'counted' && !continueAfterInterim) {
    const interimSet = new Set<number>(B1_STAGE_SEEDS.counted.slice(0, B1_INTERIM_SEED_COUNT));
    const postInterim = seeds.filter(s => !interimSet.has(s));
    if (postInterim.length > 0) {
      throw new PaidArmRefusal(`${CATEGORY}: --campaign b1 counted seeds ${postInterim.join(', ')} cross the half-N interim look (31..35); pass --continue-after-interim after the interim check passes`);
    }
  }
  const capFlag = argValue(argv, '--max-output-tokens');
  const maxOutputTokens = capFlag === undefined ? undefined : Number(capFlag);
  if (maxOutputTokens !== undefined && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0)) throw new Error('--max-output-tokens must be a positive integer');
  const outFlag = argValue(argv, '--output');
  if (!outFlag) throw new Error('--output <dir> is required: it holds checkpoint.ndjson, so a run the budget ledger stopped resumes (a crash ends a paid stage and needs a fresh --output)');
  const output = resolve(outFlag);
  requireStageSeeds(stage, seeds, stageSeeds);
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const key = checkpointKey({ mode: 'paid', gut, companies, maxOutputTokens, stage, rubric, secondaryRubric });
  requireStageDirectory(output, seeds);
  const pending = pendingUnits(output, key, models, seeds);
  const judgeCheck = stage === 'counted' ? argValue(argv, '--judge-check') : undefined;
  const judgeEstimateFrom = stage !== 'counted' ? argValue(argv, '--judge-estimate-from') : undefined;
  const localJudgeRows = judgeEstimateRows(output, key, judgeCheck);
  const estimateRows = localJudgeRows.length > 0 || !judgeEstimateFrom
    ? localJudgeRows
    : readJudgeEstimateRows(judgeEstimateFrom, { models, rubric, secondaryRubric });
  const judge = measuredJudge(estimateRows);
  const estimate = models.reduce((s, m) => s + estimateUsd([m], pending.filter(u => u.model === m).length, companies, maxOutputTokens, judge, { secondaryRubric }), 0);
  requirePaidFlags(argv, estimate);
  const b1Window = requireB1PaidWindow(argv, {
    what: CATEGORY,
    models,
    ledgerPath: budgetOptionsFrom(argv).ledgerPath,
    budgetRunId: argValue(argv, '--budget-run-id'),
    requireWindowForAll: campaign === 'b1',
  });
  requireProviderKeys(models);
  const staleProbes = stage === 'counted' ? argValue(argv, '--stale-probes') : undefined;
  const secondaryStaleProbes = stage === 'counted' ? argValue(argv, '--secondary-stale-probes') : undefined;
  const panelReceipt = stage === 'counted' ? argValue(argv, '--panel-receipt') : undefined;
  let panelReceiptSha256: string | null = null;
  if (stage === 'counted') {
    const verified = requireJudgeCheck(judgeCheck, {
      gut,
      models,
      staleProbes,
      secondaryStaleProbes,
      rubric,
      secondaryRubric,
      panelReceipt,
      requirePanel: campaign === 'b1',
    });
    panelReceiptSha256 = verified.panelReceiptSha256;
  }
  const judgeCheckSha256 = judgeCheck ? createHash('sha256').update(readFileSync(judgeCheck)).digest('hex') : null;
  const staleProbesSha256 = staleProbes ? createHash('sha256').update(readFileSync(staleProbes)).digest('hex') : null;
  const allowParticleKey = models.some(m => familyOf(m) === 'particle');
  const keys = Object.fromEntries(PAID_KEY_NAMES.filter(k => allowParticleKey || k !== 'PARTICLE_API_KEY').map(k => [k, process.env[k]]).filter(([, v]) => v)) as Partial<Record<typeof PAID_KEY_NAMES[number], string>>;
  requireClosedProcesses(output, key);
  const startedAt = new Date().toISOString();
  const paid = startPaidRun(CATEGORY, { ...budgetOptionsFrom(argv), programCapMaxUsd: b1Window?.cap_usd ?? null, estimateUsd: estimate });
  const processId = randomUUID();
  let result: PaidRunResult;
  let closed: RunSummary;
  try {
    recordProcessStart(output, { key, stage, asked: pending, process_id: processId, run_id: paid.run.runId });
    result = await runPinnedQuestionsPaid({ gut, models, seeds, companies, maxOutputTokens, stage, rubric, secondaryRubric, output, mode: { kind: 'paid', keys }, log: s => console.error(s) });
  } finally {
    closed = paid.run.close();
    paid.guard.uninstall();
    recordProcessCost(output, { key, stage, asked: pending, process_id: processId, summary: closed });
  }
  const cost = combinedCost(output, key, result.rows.map(r => ({ model: r.model, seed: r.seed })), closed);
  writeReceipt(receiptFile(output, stage), buildReceipt({ gut, models, seeds, companies, stage, maxOutputTokens, rubric, secondaryRubric, result, cost, startedAt, mode: 'paid', judgeCheckSha256, staleProbesSha256, panelReceiptSha256 }));
  const s = summarizePaid(result.rows);
  console.log(JSON.stringify({ by_model: Object.fromEntries(Object.entries(s.by_model).map(([m, v]) => [m, { first_correct: v.first_correct, refreshed_correct: v.refreshed_correct, refresh_outcome: v.refresh_outcome, refreshed_excluded: v.refreshed_excluded, answer_too_long: v.answer_too_long }])), judge_agreement: s.judge_agreement, truncation: s.truncation, cost_usd: receiptCost(cost).usd }, null, 2));
  process.exit(result.harnessErrors.length ? 3 : 0);
}

if (import.meta.main) {
  main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(e instanceof PaidArmRefusal ? 2 : 3); });
}
