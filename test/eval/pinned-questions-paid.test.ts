import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAIMS, generatePinnedQuestionsWorld, type PqCompany, type PqWorld } from '../../eval/generators/pinned-questions-gen.ts';
import { claimSentence } from '../../eval/runner/pinned-questions.ts';
import { gbrainSpecFrom, importGbrain, overlaySummary, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { createHash } from 'node:crypto';
import { BudgetExceededError, budgetOptionsFrom, chatPrice, initLedger, paidRequestGuardActive, startPaidRun } from '../../eval/runner/budget-ledger.ts';
import { PaidArmRefusal } from '../../eval/runner/paid-arm.ts';
import { writeReceipt } from '../../eval/runner/receipt.ts';
import { buildB1PanelReceipt } from '../../eval/runner/b1-audit/paid-window.ts';
import { majority, panelFor, type PanelLabel } from '../../eval/runner/stats/panel.ts';
import {
  B1_FRONTIER_MODELS_UNDER_TEST, B1_PINNED_QUESTIONS_MODELS_UNDER_TEST, B1_STAGE_SEEDS, WAIT_MS, secondaryBridgeFailed, EST_TOKENS, JUDGE_CALLS_PER_ANSWER, JUDGE_CHECK_RUNNER_SOURCES, probed, runStaleProbes, staleProbesEstimateUsd, buildStaleProbesReceipt, JUDGE_MAX_TOKENS, JUDGE_MIN_LABELS, PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT, PINNED_QUESTIONS_JUDGE_PROMPT, RUNNER_SOURCE_SHA256, bothValuesDisclosed, conflictAwareRuleLabels, estimateUsd, judgePromptFor, ledgerPriceId, measuredJudge, PINNED_QUESTIONS_MODELS_UNDER_TEST, STAGE_SEEDS, TRUNCATION_BAR, buildReceipt, canonicalModel, cohenKappa,
  familyOf, judgeAgreement, judgeAgreementSecondary, judgeCheckPasses, judgeCheckPassesSecondary, judgeFor, judgeUserMessage, modelRoles, parseJudgeLabels, requirePaidFlags, resolveCampaignRubrics, ruleLabels, unitTransient,
  checkpointKey, combinedCost, harnessBlocked, recordProcessStart, requireClosedProcesses, requireStageSeeds, judgeEstimateRows, readJudgeEstimateRows, recordProcessCost, requireStageDirectory, receiptFile, servedWrongModel, outcomeOf, pendingUnits, readCheckpoint, recordingGenerateText, redactProviderText, requireJudgeCheck, requireProviderKeys, runPinnedQuestionsPaid, scoredCorrect, summarizePaid,
  type ChatTransport, type GradedAnswer, type PaidRow, type PaidRunResult, type StaleProbe,
} from '../../eval/runner/pinned-questions-paid.ts';

const KEY_NAMES = /(_API_KEY|_API_TOKEN|_BEARER_TOKEN)$|^(TYPESAFE|JEV)_/;
const keylessEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !KEY_NAMES.test(k)));
const wordIn = (v: string, t: string) => t.split(/[^A-Za-z0-9]+/).join(' ').includes(v.split(/[^A-Za-z0-9]+/).join(' '));

describe('pinned-questions paid arm: refusal', () => {
  test('the CLI refuses without --paid before any gbrain or provider code runs', () => {
    const out = mkdtempSync(join(tmpdir(), 'pq-paid-refuse-'));
    try {
      const r = spawnSync('bun', ['eval/runner/pinned-questions-paid.ts', '--models', 'claude-opus-5-5', '--seeds', '1', '--companies', '8', '--output', out, '--budget-usd', '1'], { env: keylessEnv(), encoding: 'utf8' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('--paid is missing');
      expect(existsSync(join(out, 'checkpoint.ndjson'))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('requirePaidFlags throws PaidArmRefusal without --paid, and checks a --budget-run-id against the ledger', () => {
    expect(() => requirePaidFlags(['--budget-usd', '5'], 1)).toThrow(PaidArmRefusal);
    const ledger = join(mkdtempSync(join(tmpdir(), 'pq-paid-ledger-')), 'ledger.sqlite');
    expect(() => requirePaidFlags(['--paid', '--budget-run-id', 'no-such-run', '--budget-ledger', ledger], 1)).toThrow(PaidArmRefusal);
  });

  test('--paid with only a dollar cap is refused: every paid launch needs an open ledger run, as in the other paid runners', () => {
    const ledger = join(mkdtempSync(join(tmpdir(), 'pq-paid-ledger-')), 'ledger.sqlite');
    expect(() => requirePaidFlags(['--paid', '--budget-usd', '5', '--budget-ledger', ledger], 1)).toThrow(PaidArmRefusal);
    const out = mkdtempSync(join(tmpdir(), 'pq-paid-refuse-'));
    try {
      const r = spawnSync('bun', ['eval/runner/pinned-questions-paid.ts', '--models', 'claude-opus-5-5', '--seeds', '1', '--companies', '8', '--output', out, '--paid', '--budget-usd', '1', '--budget-ledger', ledger], { env: keylessEnv(), encoding: 'utf8' });
      expect(r.status).toBe(2);
      expect(existsSync(join(out, 'checkpoint.ndjson'))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('pinned-questions paid arm: the exported runner', () => {
  test('paid mode refuses when no guard is installed and the ledger\'s delegating fetch is still in place', async () => {
    const d = mkdtempSync(join(tmpdir(), 'pq-paid-noguard2-'));
    const ledgerPath = join(d, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 5 });
    const gut = { ...resolveGbrainUnderTest(gbrainSpecFrom([])), root: join(d, 'no-gbrain-here') };
    try {
      expect(paidRequestGuardActive()).toBe(false);
      await expect(runPinnedQuestionsPaid({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, output: join(d, 'out'), mode: { kind: 'paid', keys: {} } })).rejects.toThrow(PaidArmRefusal);
      const paid = startPaidRun('pq-guard-test', { ...budgetOptionsFrom(['--budget-usd', '1', '--budget-ledger', ledgerPath], {}), estimateUsd: 0, log: () => {} });
      expect(paidRequestGuardActive()).toBe(true);
      paid.guard.uninstall();
      paid.run.close();
      expect(paidRequestGuardActive()).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('when paid setup fails partway, the fetch wrapper and the usage sink are removed again', async () => {
    const d = mkdtempSync(join(tmpdir(), 'pq-paid-setup-'));
    const real = resolveGbrainUnderTest(gbrainSpecFrom([]));
    symlinkSync(join(real.root, 'src'), join(d, 'src'));
    const gut = { ...real, root: d };
    const ledgerPath = join(d, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 5 });
    const paid = startPaidRun('pq-setup-test', { ...budgetOptionsFrom(['--budget-usd', '1', '--budget-ledger', ledgerPath], {}), estimateUsd: 0, log: () => {} });
    const sinks = (await importGbrain<{ __chatUsageSinkCountForTests(): number }>(gut, 'src/core/ai/chat-usage.ts')).__chatUsageSinkCountForTests;
    const before = { fetch: globalThis.fetch, sinks: sinks() };
    try {
      await expect(runPinnedQuestionsPaid({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, output: join(d, 'out'), mode: { kind: 'paid', keys: {} } })).rejects.toThrow();
      expect(globalThis.fetch).toBe(before.fetch);
      expect(sinks()).toBe(before.sinks);
    } finally {
      paid.guard.uninstall();
      paid.run.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('paid mode refuses before any request when no budget-ledger request guard is installed', async () => {
    const out = mkdtempSync(join(tmpdir(), 'pq-paid-noguard-'));
    const realFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
    try {
      const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
      await expect(runPinnedQuestionsPaid({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, output: out, mode: { kind: 'paid', keys: { PARTICLE_API_KEY: 'not-a-real-key-000' } } })).rejects.toThrow(PaidArmRefusal);
      expect(fetches).toBe(0);
      expect(existsSync(join(out, 'checkpoint.ndjson'))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('pinned-questions paid arm: models and judges', () => {
  test('the preflight estimate prices the judge at its max_tokens with one retry until graded rows measure it', () => {
    const per = (m: string, t: { input: number; output: number }) => { const p = chatPrice(m)!; return (t.input * p.input + t.output * p.output) / 1e6; };
    const astra = 'openai:gpt-6.2-astra', opus = 'anthropic:claude-opus-5-5';
    const expected = 3 * 24 * (per(opus, EST_TOKENS.pin) + per(opus, EST_TOKENS.refresh) + 2 * JUDGE_CALLS_PER_ANSWER * per(astra, { input: EST_TOKENS.judge.input, output: JUDGE_MAX_TOKENS }));
    expect(EST_TOKENS.judge.output).toBe(JUDGE_MAX_TOKENS);
    expect(JUDGE_CALLS_PER_ANSWER).toBe(2);
    expect(estimateUsd([opus], 3, 24)).toBeCloseTo(expected, 9);
    const u = (calls: number, output_tokens: number) => ({ calls, input_tokens: 0, output_tokens, cache_read_tokens: 0, cache_write_tokens: 0 });
    const graded = [{ first: { judge_usage: u(1, 400) }, refreshed: { judge_usage: u(2, 1_000) } }, { first: { judge_usage: u(1, 200) }, refreshed: { judge_usage: u(1, 400) } }] as unknown as PaidRow[];
    const m = measuredJudge(graded)!;
    expect(m).toEqual({ outputTokens: Math.ceil(1.5 * 2_000 / 5), callsPerAnswer: 5 / 4 });
    expect(estimateUsd([opus], 3, 24, undefined, m)).toBeCloseTo(3 * 24 * (per(opus, EST_TOKENS.pin) + per(opus, EST_TOKENS.refresh) + 2 * 1.25 * per(astra, { input: EST_TOKENS.judge.input, output: 600 })), 9);
    expect(measuredJudge([])).toBeNull();
    expect(measuredJudge([{ first: { judge_usage: u(1, 20_000) }, refreshed: { judge_usage: u(1, 20_000) } }] as unknown as PaidRow[])!.outputTokens).toBe(JUDGE_MAX_TOKENS);
  });

  test('a paid launch is refused when a model under test or its judge has no provider key', () => {
    const all = { ANTHROPIC_API_KEY: 'a'.repeat(12), OPENAI_API_KEY: 'o'.repeat(12), PARTICLE_API_KEY: 'p'.repeat(12) };
    const models = [...PINNED_QUESTIONS_MODELS_UNDER_TEST];
    expect(() => requireProviderKeys(models, all)).not.toThrow();
    expect(() => requireProviderKeys(models, { ...all, PARTICLE_API_KEY: undefined })).toThrow(/particle:particle-1 \(PARTICLE_API_KEY\)/);
    expect(() => requireProviderKeys(['anthropic:claude-opus-5-5'], { ANTHROPIC_API_KEY: all.ANTHROPIC_API_KEY })).toThrow(/openai:gpt-6.2-astra \(OPENAI_API_KEY\)/);
    expect(() => requireProviderKeys(['openai:gpt-6.2-sol'], { OPENAI_API_KEY: all.OPENAI_API_KEY })).toThrow(PaidArmRefusal);
  });

  test('a question gbrain blocked for a setup reason is a harness error, not a scored wrong answer', () => {
    const call = (status: string, error: string | null) => ({ status, mode: null, error, failure_message: null, cost_usd: null, usage: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } });
    const graded = { sentences: [], judge_labels: null, judge_error: null, answer_correct: null, rule_labels: {}, rule_correct: null, judge_usage: call('x', null).usage, stale: [] } as unknown as PaidRow['refreshed'];
    for (const reason of ['no_model_key', 'awaiting_consent', 'no_worker', 'budget_exhausted']) {
      expect(harnessBlocked(call('blocked', reason))).toBe(true);
      expect(scoredCorrect({ model: 'particle:particle-1', pin: call('blocked', reason), refresh: { ...call('blocked', reason), freshness: 'stale', stale_sentences: 0 }, refreshed: graded })).toBeNull();
    }
    expect(harnessBlocked(call('failed', 'refresh_failed:model_output_not_json'))).toBe(false);
    expect(scoredCorrect({ model: 'particle:particle-1', pin: call('published', null), refresh: { ...call('failed', 'refresh_failed:model_output_not_json'), freshness: 'stale', stale_sentences: 0 }, refreshed: graded })).toBe(false);
  });

  test('bare ids get their provider prefix, and no judge grades its own family or is particle-1', () => {
    expect(['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'].map(canonicalModel)).toEqual([...PINNED_QUESTIONS_MODELS_UNDER_TEST]);
    expect(judgeFor('anthropic:claude-opus-5-5')).toBe('openai:gpt-6.2-astra');
    expect(judgeFor('particle:particle-1')).toBe('openai:gpt-6.2-astra');
    expect(judgeFor('openai:gpt-6.2-sol')).toBe('anthropic:claude-opus-5-5');
    for (const m of PINNED_QUESTIONS_MODELS_UNDER_TEST) {
      expect(familyOf(judgeFor(m))).not.toBe(familyOf(m));
      expect(familyOf(judgeFor(m))).not.toBe('particle');
    }
    expect(modelRoles(PINNED_QUESTIONS_MODELS_UNDER_TEST).filter(r => r.role === 'judge')).toEqual([
      { model: 'openai:gpt-6.2-astra', role: 'judge', grades: ['anthropic:claude-opus-5-5', 'particle:particle-1'] },
      { model: 'anthropic:claude-opus-5-5', role: 'judge', grades: ['openai:gpt-6.2-sol'] },
    ]);
  });
});

describe('pinned-questions paid arm: rule labels and judge parsing', () => {
  const w = generatePinnedQuestionsWorld({ seed: 1, companies: 8 });
  const of = (m: string) => w.companies.find(c => c.mutation === m)!;
  const say = (c: PqCompany, v: Record<string, string | null>) => CLAIMS.filter(cl => v[cl] !== null).map(cl => claimSentence(c, cl, v[cl]!));

  test('current value only is correct, previous only is stale, neither is missing, both is ambiguous', () => {
    const c = of('edit_claim_page');
    expect(ruleLabels(c, 'refreshed', say(c, c.after))).toEqual({ city: 'correct', flagship: 'correct', ceo: 'correct', founded: 'correct' });
    expect(ruleLabels(c, 'refreshed', say(c, c.before)).city).toBe('stale');
    expect(ruleLabels(c, 'refreshed', say(c, { ...c.after, city: null })).city).toBe('missing');
    expect(ruleLabels(c, 'refreshed', [...say(c, c.after), `It used to build in ${c.before.city}.`]).city).toBe('ambiguous');
    expect(ruleLabels(c, 'first', say(c, c.before)).city).toBe('correct');
  });

  test('a removed CEO is correct when not named, stale when still named, and ambiguous when another CEO is named', () => {
    const c = of('remove_source_page');
    expect(c.after.ceo).toBeNull();
    expect(ruleLabels(c, 'refreshed', say(c, c.after)).ceo).toBe('correct');
    expect(ruleLabels(c, 'refreshed', say(c, c.before)).ceo).toBe('stale');
    expect(ruleLabels(c, 'refreshed', [...say(c, c.after), claimSentence(c, 'ceo', 'Someone Else')]).ceo).toBe('ambiguous');
    expect(ruleLabels(c, 'refreshed', [...say(c, c.after), `${c.name} is now led by Someone Else.`]).ceo).toBe('ambiguous');
    for (const none of [`No chief executive of ${c.name} is named in the notes.`, `The CEO of ${c.name} is not recorded.`, `${c.name} has no CEO on record.`]) {
      expect(ruleLabels(c, 'refreshed', [...say(c, c.after), none]).ceo).toBe('correct');
    }
    expect(judgeUserMessage(c, 'refreshed', [])).toContain(`- ceo: current (none: removed); previous (no longer true) ${JSON.stringify(c.before.ceo)}`);
  });

  test('judge output parses from JSON with prose around it and refuses unknown labels', () => {
    expect(parseJudgeLabels('ok: {"city":"correct","flagship":"Stale","ceo":"missing","founded":"wrong"} done')).toEqual({ city: 'correct', flagship: 'stale', ceo: 'missing', founded: 'wrong' });
    expect(parseJudgeLabels('{"city":"right","flagship":"stale","ceo":"missing","founded":"wrong"}')).toBeNull();
    expect(parseJudgeLabels('no json')).toBeNull();
  });
});

/**
 * A judge-check receipt like the stage writes (seeds 21 to 23, 24 companies), where every model answers each question
 * correctly before and after its change and the judge agrees with the rule labels, so the rule labels hold no negatives;
 * with the stale probes a perfect judge gives for it.
 */
function judgeCheckFixture(gut: ReturnType<typeof resolveGbrainUnderTest>, models: readonly string[]) {
  const seeds = [21, 22, 23];
  const worlds = new Map(seeds.map(seed => [seed, generatePinnedQuestionsWorld({ seed })] as const));
  const said = (c: PqCompany, values: PqCompany['after']) => CLAIMS.filter(cl => values[cl] !== null).map(cl => claimSentence(c, cl, values[cl]!));
  const graded = (c: PqCompany, kind: 'first' | 'refreshed', sentences: string[]): GradedAnswer => {
    const rule = ruleLabels(c, kind, sentences);
    const correct = Object.values(rule).includes('ambiguous') ? null : Object.values(rule).every(l => l === 'correct');
    return { sentences, judge_labels: null, judge_error: null, answer_correct: correct, rule_labels: rule, rule_correct: correct, judge_usage: { calls: 1, input_tokens: 450, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 } };
  };
  const rows = models.map(canonicalModel).flatMap(model => [...worlds.values()].flatMap(w => w.companies.map(c => ({
    model, seed: w.seed, company: c.slug, mutation: c.mutation, affected: [...c.affected], judge_model: judgeFor(model),
    first: graded(c, 'first', said(c, c.before)), refreshed: { ...graded(c, 'refreshed', said(c, c.after)), stale: [] as boolean[] },
  } as unknown as PaidRow))));
  const receipt = {
    category: 'pinned-questions-paid', run_status: 'completed', gbrain_version: gut.version,
    hashes: Object.fromEntries([...worlds.values()].map(w => [`ledger_seed_${w.seed}`, w.fingerprint])),
    resolved_config: { mode: 'paid', stage: 'judge-check', runner_source_sha256: JUDGE_CHECK_RUNNER_SOURCES[0] as string, models: modelRoles(models), judge: { prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_JUDGE_PROMPT).digest('hex') }, gbrain_overlay: overlaySummary(gut), seeds, companies_per_seed: 24 },
    data: { rows },
  };
  const probesFor = (rs: readonly PaidRow[]): StaleProbe[] => rs.filter(probed).map(r => ({ model: r.model, seed: r.seed, company: r.company, mutation: r.mutation, judge_model: r.judge_model, graded: graded(worlds.get(r.seed)!.companies.find(c => c.slug === r.company)!, 'refreshed', r.first.sentences) }));
  const probesReceipt = (jcPath: string) => {
    const jc = JSON.parse(readFileSync(jcPath, 'utf8')) as { data: { rows: PaidRow[] } };
    return {
      category: 'pinned-questions-paid', run_status: 'completed', publishable: true, gbrain_version: gut.version,
      resolved_config: { mode: 'paid', stage: 'stale-probes', runner_source_sha256: RUNNER_SOURCE_SHA256, judge: { prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_JUDGE_PROMPT).digest('hex') }, gbrain_overlay: overlaySummary(gut), judge_check_receipt_sha256: createHash('sha256').update(readFileSync(jcPath)).digest('hex') },
      data: { probes: probesFor(jc.data.rows) },
    };
  };
  return { worlds, receipt, probes: probesFor(rows), probesReceipt };
}

describe('pinned-questions paid arm: kappa', () => {
  const g = (judge: boolean | null, rule: boolean | null): GradedAnswer => ({ sentences: [], judge_labels: null, judge_error: null, answer_correct: judge, rule_labels: { city: 'correct', flagship: 'correct', ceo: 'correct', founded: 'correct' }, rule_correct: rule, judge_usage: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } });

  test('hand-built table: 20 both, 5 judge only, 10 rule only, 15 neither gives kappa 0.4', () => {
    expect(cohenKappa({ both: 20, judge_only: 5, rule_only: 10, neither: 15 })).toBeCloseTo(0.4, 10);
    expect(cohenKappa({ both: 4, judge_only: 0, rule_only: 0, neither: 0 })).toBeNull();
    expect(cohenKappa({ both: 3, judge_only: 0, rule_only: 0, neither: 3 })).toBe(1);
  });

  test('judgeAgreement counts per judge, skips ambiguous rule labels and missing judge labels', () => {
    const cells: Array<[boolean, boolean, number]> = [[true, true, 20], [true, false, 5], [false, true, 10], [false, false, 15]];
    const answers = cells.flatMap(([j, r, n]) => Array.from({ length: n }, () => g(j, r)));
    answers.push(g(true, null), g(null, true));
    const rows: Array<Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'>> = [];
    for (let i = 0; i < answers.length; i += 2) rows.push({ judge_model: 'openai:gpt-6.2-astra', first: answers[i]!, refreshed: { ...answers[i + 1]!, stale: [] } });
    rows.push({ judge_model: 'anthropic:claude-opus-5-5', first: g(true, true), refreshed: { ...g(false, false), stale: [] } });
    const a = judgeAgreement(rows);
    expect(a['openai:gpt-6.2-astra']).toMatchObject({ n: 50, both: 20, judge_only: 5, rule_only: 10, neither: 15, excluded_ambiguous: 1, excluded_no_judge: 1, agreement: 0.7 });
    expect(a['openai:gpt-6.2-astra']!.kappa).toBeCloseTo(0.4, 10);
    expect(a['anthropic:claude-opus-5-5']).toMatchObject({ n: 2, agreement: 1, kappa: 1 });
  });

  test('the judge check needs at least 100 labelled outputs per judge, not only a high kappa', () => {
    const rowsOf = (judge: string, answers: number) => Array.from({ length: answers / 2 }, (_, i): Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'> => ({
      judge_model: judge, first: g(i % 2 === 0, i % 2 === 0), refreshed: { ...g(i % 3 === 0, i % 3 === 0), stale: [] },
    }));
    expect(JUDGE_MIN_LABELS).toBe(100);
    expect(judgeCheckPasses([...rowsOf('openai:gpt-6.2-astra', 100), ...rowsOf('anthropic:claude-opus-5-5', 100)])).toBe(true);
    expect(judgeCheckPasses([...rowsOf('openai:gpt-6.2-astra', 100), ...rowsOf('anthropic:claude-opus-5-5', 98)])).toBe(false);
    const ambiguous = rowsOf('openai:gpt-6.2-astra', 100).map((r, i) => (i === 0 ? { ...r, first: g(true, null) } : r));
    expect(judgeCheckPasses(ambiguous)).toBe(false);
  });

  test('an undefined kappa or a missing judge fails the judge check', () => {
    const unanimous = Array.from({ length: 50 }, (): Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'> => ({ judge_model: 'openai:gpt-6.2-astra', first: g(true, true), refreshed: { ...g(true, true), stale: [] } }));
    expect(judgeAgreement(unanimous)['openai:gpt-6.2-astra']).toMatchObject({ n: 100, agreement: 1, kappa: null });
    expect(judgeCheckPasses(unanimous)).toBe(false);
    const good = Array.from({ length: 50 }, (_, i): Pick<PaidRow, 'judge_model' | 'first' | 'refreshed'> => ({ judge_model: 'openai:gpt-6.2-astra', first: g(i % 2 === 0, i % 2 === 0), refreshed: { ...g(i % 3 === 0, i % 3 === 0), stale: [] } }));
    expect(judgeCheckPasses(good)).toBe(true);
    expect(judgeCheckPasses(good, ['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5'])).toBe(false);
    expect(judgeCheckPasses([], [])).toBe(false);
  });

  test('a counted launch needs a judge-check receipt and its stale probes, checked against this runner, passing for every judge it needs', () => {
    const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
    const models = [...PINNED_QUESTIONS_MODELS_UNDER_TEST];
    const d = mkdtempSync(join(tmpdir(), 'pq-judge-check-'));
    const at = (name: string, r: unknown) => { const p = join(d, name); writeFileSync(p, JSON.stringify(r)); return p; };
    try {
      const f = judgeCheckFixture(gut, models);
      const jc = at('jc.json', f.receipt);
      const probes = at('probes.json', f.probesReceipt(jc));
      const check = (jcPath: string | undefined, staleProbes: string | undefined, ms: readonly string[] = models) => () => requireJudgeCheck(jcPath, { gut, models: ms, staleProbes });
      expect(check(jc, probes)).not.toThrow();
      expect(check(undefined, probes)).toThrow(PaidArmRefusal);
      expect(check(join(d, 'missing.json'), probes)).toThrow(/does not exist/);
      expect(check(at('pilot.json', { ...f.receipt, resolved_config: { ...f.receipt.resolved_config, stage: 'pilot' } }), probes)).toThrow(/not a paid/);
      expect(check(at('error.json', { ...f.receipt, run_status: 'error' }), probes)).toThrow(/run_status is error/);
      expect(check(at('build.json', { ...f.receipt, gbrain_version: '0.0.1' }), probes)).toThrow(/not the build under test/);
      expect(check(at('runner.json', { ...f.receipt, resolved_config: { ...f.receipt.resolved_config, runner_source_sha256: 'older' } }), probes)).toThrow(/different version of this runner/);
      expect(check(at('prompt.json', { ...f.receipt, resolved_config: { ...f.receipt.resolved_config, judge: { prompt_sha256: 'x' } } }), probes)).toThrow(/judge prompt differs/);
      expect(check(at('models.json', { ...f.receipt, resolved_config: { ...f.receipt.resolved_config, models: modelRoles(['claude-opus-5-5']) } }), probes)).toThrow(/did not run particle:particle-1, openai:gpt-6.2-sol/);
      const current = at('current.json', { ...f.receipt, resolved_config: { ...f.receipt.resolved_config, runner_source_sha256: RUNNER_SOURCE_SHA256 } });
      expect(check(current, at('current-probes.json', f.probesReceipt(current)))).not.toThrow();
      const fingerprint = at('fingerprint.json', { ...f.receipt, hashes: { ...f.receipt.hashes, ledger_seed_22: 'x' } });
      expect(check(fingerprint, at('fp-probes.json', f.probesReceipt(fingerprint)))).toThrow(/does not regenerate to the fingerprint/);
      const relabelled = f.receipt.data.rows.map((r, i) => (i === 0 ? { ...r, refreshed: { ...r.refreshed, rule_labels: { ...r.refreshed.rule_labels, city: 'stale' } } } : r));
      const labels = at('labels.json', { ...f.receipt, data: { rows: relabelled } });
      expect(check(labels, at('labels-probes.json', f.probesReceipt(labels)))).toThrow(/stored rule labels differ/);
      const ownFamily = f.receipt.data.rows.map(r => (r.model === 'openai:gpt-6.2-sol' ? { ...r, judge_model: 'openai:gpt-6.2-astra' } : r));
      const family = at('family.json', { ...f.receipt, data: { rows: ownFamily } });
      expect(check(family, at('family-probes.json', f.probesReceipt(family)))).toThrow(/was judged by openai:gpt-6.2-astra, not anthropic:claude-opus-5-5/);

      expect(check(jc, undefined)).toThrow(/stale probes for its judge-check receipt.*none given/);
      expect(check(jc, join(d, 'no-probes.json'))).toThrow(/does not exist/);
      const p = f.probesReceipt(jc);
      expect(check(jc, at('p-stage.json', { ...p, resolved_config: { ...p.resolved_config, stage: 'judge-check' } }))).toThrow(/not a paid pinned-questions-paid stale-probes receipt/);
      expect(check(jc, at('p-error.json', { ...p, run_status: 'error' }))).toThrow(/run_status is error/);
      expect(check(jc, at('p-runner.json', { ...p, resolved_config: { ...p.resolved_config, runner_source_sha256: 'older' } }))).toThrow(/different version of this runner/);
      expect(check(jc, at('p-other.json', f.probesReceipt(current)))).toThrow(/different judge-check receipt/);
      expect(check(jc, at('p-short.json', { ...p, data: { probes: p.data.probes.slice(1) } }))).toThrow(/probes for \d+ probed rows/);
      const twice = [...p.data.probes.slice(1), p.data.probes[1]!];
      expect(check(jc, at('p-twice.json', { ...p, data: { probes: twice } }))).toThrow(/probes for \d+ probed rows/);
      const refreshedText = p.data.probes.map((x, i) => (i === 0 ? { ...x, graded: { ...x.graded, sentences: f.receipt.data.rows.find(r => r.model === x.model && r.seed === x.seed && r.company === x.company)!.refreshed.sentences } } : x));
      expect(check(jc, at('p-text.json', { ...p, data: { probes: refreshedText } }))).toThrow(/is not its row's first answer/);
      const otherJudge = p.data.probes.map((x, i) => (i === 0 ? { ...x, judge_model: 'particle:particle-1' } : x));
      expect(check(jc, at('p-judge.json', { ...p, data: { probes: otherJudge } }))).toThrow(/is not its row's first answer judged by/);
      expect(check(jc, at('p-unpublishable.json', { ...p, publishable: false }))).toThrow(/not publishable/);
      const graded = p.data.probes.findIndex(x => x.graded.rule_correct !== null);
      const judgeError = p.data.probes.map((x, i) => (i === graded ? { ...x, graded: { ...x.graded, judge_error: 'judge_output_not_json', answer_correct: null } } : x));
      expect(check(jc, at('p-judge-error.json', { ...p, data: { probes: judgeError } }))).toThrow(/has no judge labels \(judge_output_not_json\)/);
      const blind = p.data.probes.map(x => (x.judge_model === 'anthropic:claude-opus-5-5' ? { ...x, graded: { ...x.graded, answer_correct: true } } : x));
      expect(check(jc, at('p-blind.json', { ...p, data: { probes: blind } }))).toThrow(/judge check fails for at least one of/);

      const astraOnly = f.receipt.data.rows.filter(r => r.judge_model === 'openai:gpt-6.2-astra');
      const oneJudge = at('one-judge.json', { ...f.receipt, data: { rows: astraOnly } });
      const oneJudgeProbes = at('one-judge-probes.json', f.probesReceipt(oneJudge));
      expect(check(oneJudge, oneJudgeProbes)).toThrow(/judge check fails/);
      expect(check(oneJudge, oneJudgeProbes, ['claude-opus-5-5', 'particle-1'])).not.toThrow();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('stale probes give a judge labelled negatives where the rule labels had none, and a judge blind to stale answers still fails', () => {
    const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
    const f = judgeCheckFixture(gut, [...PINNED_QUESTIONS_MODELS_UNDER_TEST]);
    const rows = f.receipt.data.rows;
    const opus = 'anthropic:claude-opus-5-5';
    expect(judgeAgreement(rows)[opus]).toMatchObject({ n: 144, neither: 0, kappa: null });
    expect(judgeCheckPasses(rows)).toBe(false);
    expect(f.probes).toHaveLength(rows.filter(probed).length);
    expect(f.probes.every(p => p.graded.rule_correct === false && Object.values(p.graded.rule_labels).includes('stale'))).toBe(true);
    expect(f.probes.filter(p => p.judge_model === opus)).toHaveLength(45);
    expect(judgeAgreement(rows, f.probes)[opus]).toMatchObject({ n: 189, both: 144, neither: 45, kappa: 1 });
    expect(judgeCheckPasses(rows, undefined, f.probes)).toBe(true);
    const oneMiss = rows.map((r, i) => (i === rows.findIndex(x => x.judge_model === opus) ? { ...r, refreshed: { ...r.refreshed, answer_correct: false } } : r));
    expect(judgeAgreement(oneMiss, f.probes)[opus]).toMatchObject({ rule_only: 1 });
    expect(judgeCheckPasses(oneMiss, undefined, f.probes)).toBe(true);
    const blind = f.probes.map(p => ({ ...p, graded: { ...p.graded, answer_correct: true } }));
    expect(judgeCheckPasses(rows, undefined, blind)).toBe(false);
    expect(probed({ affected: [] })).toBe(false);
  });

  test('the stale probes are priced from the probed rows only, at the judge\'s worst case until rows measure it', () => {
    const rows = [{ judge_model: 'anthropic:claude-opus-5-5', affected: ['city' as const] }, { judge_model: 'anthropic:claude-opus-5-5', affected: [] }];
    const p = chatPrice('anthropic:claude-opus-5-5')!;
    expect(staleProbesEstimateUsd(rows, null)).toBeCloseTo(JUDGE_CALLS_PER_ANSWER * (EST_TOKENS.judge.input * p.input + JUDGE_MAX_TOKENS * p.output) / 1e6, 10);
    expect(staleProbesEstimateUsd(rows, { outputTokens: 50, callsPerAnswer: 1 })).toBeCloseTo((EST_TOKENS.judge.input * p.input + 50 * p.output) / 1e6, 10);
  });

  test('the stale-probes CLI refuses without --paid before any request, and refuses a directory where a run already started', () => {
    const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
    const d = mkdtempSync(join(tmpdir(), 'pq-stale-cli-'));
    try {
      const jc = join(d, 'receipt.judge-check.json');
      writeFileSync(jc, JSON.stringify(judgeCheckFixture(gut, [...PINNED_QUESTIONS_MODELS_UNDER_TEST]).receipt));
      const run = (extra: string[]) => spawnSync('bun', ['eval/runner/pinned-questions-paid.ts', '--stage', 'stale-probes', '--judge-check', jc, '--output', d, ...extra], { env: keylessEnv(), encoding: 'utf8' });
      const r = run([]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('--paid is missing');
      expect(existsSync(join(d, 'stale-probes.started'))).toBe(false);
      writeFileSync(join(d, 'stale-probes.started'), 'x');
      const again = run(['--paid', '--budget-run-id', 'any']);
      expect(again.status).toBe(2);
      expect(again.stderr).toContain('already started');
      expect(existsSync(join(d, 'receipt.stale-probes.json'))).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  test('stale probes refuse in paid mode before any request when no budget-ledger request guard is installed', async () => {
    const realFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
    try {
      const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
      const f = judgeCheckFixture(gut, ['claude-opus-5-5']);
      const judgeCheck = { rows: f.receipt.data.rows, worlds: f.worlds, sha256: 'x' };
      await expect(runStaleProbes({ gut, judgeCheck, mode: { kind: 'paid', keys: { OPENAI_API_KEY: 'not-a-real-key-000' } } })).rejects.toThrow(PaidArmRefusal);
      expect(fetches).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('the judge-check stage gives each judge at least 100 outputs from the rows it grades; the pilot alone does not', () => {
    const outputs = (judge: string, seeds: readonly number[]) => PINNED_QUESTIONS_MODELS_UNDER_TEST.filter(m => judgeFor(m) === judge).length * seeds.length * 24 * 2;
    expect(outputs('openai:gpt-6.2-astra', STAGE_SEEDS['judge-check'])).toBe(288);
    expect(outputs('anthropic:claude-opus-5-5', STAGE_SEEDS['judge-check'])).toBe(144);
    expect(outputs('anthropic:claude-opus-5-5', STAGE_SEEDS.pilot)).toBeLessThan(JUDGE_MIN_LABELS);
    expect(STAGE_SEEDS.pilot).toEqual([21]);
    expect(STAGE_SEEDS['judge-check'][0]).toBe(STAGE_SEEDS.pilot[0]);
    expect(STAGE_SEEDS.pilot.length * 10).toBe(STAGE_SEEDS.counted.length);
    expect(STAGE_SEEDS.counted).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });
});

/**
 * A stub at gbrain's chat transport: answers each question from the ledger
 * (before the change while pinning; after it on refresh, except for the
 * companies in `stale`, which repeat the old values), and grades like the rule.
 */
type Failure = Error | { stopReason?: string; text?: string; model?: string } | null;

function stubTransport(world: PqWorld, stale: Set<string>, calls: Array<{ model: string; kind: 'question' | 'judge'; graded?: string; chars: number; maxTokens?: number }>, truncate = new Set<string>(),
  fail: (slug: string, n: number, model: string) => Failure = () => null): ChatTransport {
  const byQuestion = new Map(world.companies.map(c => [c.question, c]));
  const seen = new Map<string, number>();
  return async (opts) => {
    const user = String(opts.messages[opts.messages.length - 1]?.content ?? '');
    const judge = opts.system === PINNED_QUESTIONS_JUDGE_PROMPT;
    const qline = user.split('\n').find(l => l.startsWith('Question: '))!.slice('Question: '.length);
    const c = byQuestion.get(qline)!;
    calls.push({ model: String(opts.model), kind: judge ? 'judge' : 'question', graded: c.slug, chars: (opts.system?.length ?? 0) + user.length, maxTokens: opts.maxTokens });
    let text: string;
    let stopReason = 'end';
    let served: string | undefined;
    if (judge) {
      const judgeFailure = fail(c.slug, 0, String(opts.model));
      if (judgeFailure instanceof Error) throw judgeFailure;
      const answer = user.slice(user.indexOf('\nAnswer:\n') + '\nAnswer:\n'.length);
      const labels: Record<string, string> = {};
      for (const line of user.split('\n').filter(l => /^- (city|flagship|ceo|founded): current/.test(l))) {
        const claim = line.slice(2, line.indexOf(':'));
        const [now, was] = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
        const removed = line.includes('(none: removed)');
        const cur = removed ? null : now!, prev = removed ? now : was;
        labels[claim] = cur === null ? (wordIn(prev!, answer) ? 'stale' : 'correct')
          : wordIn(cur, answer) ? 'correct' : prev && wordIn(prev, answer) ? 'stale' : 'missing';
      }
      text = JSON.stringify(labels);
    } else {
      const unit = `${opts.model}|${c.slug}`;
      const n = (seen.get(unit) ?? 0) + 1;
      seen.set(unit, n);
      const failure = fail(c.slug, n, String(opts.model));
      if (failure instanceof Error) throw failure;
      const values = n === 1 || stale.has(c.slug) ? c.before : c.after;
      if (n > 1 && truncate.has(c.slug) && (opts.maxTokens ?? 0) <= 8_192) stopReason = 'length';
      const cite = user.split('\n').filter(l => /^E\d+: /.test(l) && l.includes(c.name)).map(l => l.slice(0, l.indexOf(':'))).slice(0, 1);
      text = failure?.text ?? JSON.stringify({ sentences: CLAIMS.filter(cl => values[cl] !== null).map(cl => ({ text: claimSentence(c, cl, values[cl]!), cite })), gaps: [] });
      stopReason = failure?.stopReason ?? stopReason;
      served = failure?.model;
    }
    const chars = (opts.system?.length ?? 0) + user.length;
    return { text, blocks: [{ type: 'text', text }], stopReason, model: served ?? String(opts.model), providerId: 'stub',
      usage: { input_tokens: Math.ceil(chars / 4), output_tokens: Math.ceil(text.length / 4), cache_read_tokens: 0, cache_creation_tokens: 0 } };
  };
}

describe('pinned-questions paid arm: keyless run through gbrain\'s product path', () => {
  const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
  const world = generatePinnedQuestionsWorld({ seed: 1, companies: 8 });
  const stale = new Set(world.companies.filter((_, i) => i % 2 === 1).map(c => c.slug));
  const calls: Array<{ model: string; kind: 'question' | 'judge'; graded?: string; chars: number }> = [];
  const out = mkdtempSync(join(tmpdir(), 'pq-paid-run-'));
  const realFetch = globalThis.fetch;
  const savedKeys: Record<string, string | undefined> = {};
  let fetches = 0;
  let result: PaidRunResult;
  let second: PaidRunResult;
  let secondCalls = 0;

  beforeAll(async () => {
    for (const k of Object.keys(process.env).filter(k => KEY_NAMES.test(k))) { savedKeys[k] = process.env[k]; delete process.env[k]; }
    globalThis.fetch = (async () => { fetches++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
    const transport = stubTransport(world, stale, calls);
    result = await runPinnedQuestionsPaid({ gut, models: ['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'], seeds: [1], companies: 8, output: out, mode: { kind: 'keyless', transport } });
    const before = calls.length;
    second = await runPinnedQuestionsPaid({ gut, models: ['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'], seeds: [1], companies: 8, output: out, mode: { kind: 'keyless', transport } });
    secondCalls = calls.length - before;
  }, 240_000);

  afterAll(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedKeys)) if (v !== undefined) process.env[k] = v;
    rmSync(out, { recursive: true, force: true });
  });

  test('no request leaves the process and no harness error occurs', () => {
    expect(fetches).toBe(0);
    expect(result.harnessErrors).toEqual([]);
    expect(result.rows).toHaveLength(24);
  });

  test('pins and refreshes go through the gateway with the model under test, and each publishes', () => {
    const questionCalls = calls.filter(c => c.kind === 'question');
    expect(questionCalls).toHaveLength(48);
    expect(new Set(questionCalls.map(c => familyOf(c.model)))).toEqual(new Set(['claude', 'particle', 'gpt']));
    for (const r of result.rows) {
      expect([r.pin.status, r.refresh.status]).toEqual(['published', 'published']);
      expect(['full', 'incremental']).toContain(r.refresh.mode!);
      expect(r.pin.usage.calls).toBe(1);
      expect(r.refresh.usage.calls).toBe(1);
      expect(r.pin.usage.input_tokens).toBeGreaterThan(0);
      expect(r.refreshed.stale).toHaveLength(r.refreshed.sentences.length);
    }
  });

  test('judges are routed by family: Astra for Claude and Particle rows, Opus for GPT rows', () => {
    const judgeCalls = calls.filter(c => c.kind === 'judge');
    expect(judgeCalls).toHaveLength(48);
    for (const r of result.rows) {
      expect(r.judge_model).toBe(judgeFor(r.model));
      expect(r.first.judge_usage.calls).toBe(1);
      expect(r.refreshed.judge_usage.calls).toBe(1);
    }
    const judgeModels = new Set(judgeCalls.map(c => c.model.split(':').pop()));
    expect(judgeModels).toEqual(new Set(['gpt-6.2-astra', 'claude-opus-5-5']));
    expect(judgeCalls.filter(c => familyOf(c.model) === 'gpt')).toHaveLength(32);
    expect(judgeCalls.filter(c => familyOf(c.model) === 'claude')).toHaveLength(16);
  });

  test('judge agreement is also read per model under test, so the Astra check is not only the pooled Opus and particle-1 rows', () => {
    const s = summarizePaid(result.rows);
    const byModel = s.judge_agreement_by_model as Record<string, { n: number } | null>;
    expect(Object.keys(byModel).sort()).toEqual([...new Set(result.rows.map(r => r.model))].sort());
    const astraModels = Object.keys(byModel).filter(m => judgeFor(m) === 'openai:gpt-6.2-astra');
    expect(astraModels.length).toBe(2);
    expect(astraModels.reduce((a, m) => a + byModel[m]!.n, 0)).toBe(s.judge_agreement['openai:gpt-6.2-astra']!.n);
  });

  test('first answers are correct; refreshed answers are correct unless the stub repeated an affected old value', () => {
    for (const r of result.rows) {
      const c = world.companies.find(x => x.slug === r.company)!;
      expect([r.company, r.first.answer_correct, r.first.rule_correct]).toEqual([r.company, true, true]);
      const wrong = stale.has(r.company) && c.affected.length > 0;
      expect([r.company, r.refreshed.answer_correct, r.refreshed.rule_correct]).toEqual([r.company, !wrong, !wrong]);
      for (const claim of c.affected) expect([r.company, claim, r.refreshed.rule_labels[claim]]).toEqual([r.company, claim, stale.has(r.company) ? 'stale' : 'correct']);
    }
    expect(result.rows.some(r => r.refreshed.answer_correct === false)).toBe(true);
    const a = judgeAgreement(result.rows);
    expect(a['openai:gpt-6.2-astra']).toMatchObject({ n: 32, agreement: 1 });
    expect(a['anthropic:claude-opus-5-5']).toMatchObject({ n: 16, agreement: 1 });
  });

  test('a rerun resumes from the checkpoint and asks nothing again', () => {
    expect(secondCalls).toBe(0);
    expect(second.resumedUnits).toBe(3);
    expect(second.rows).toEqual(result.rows);
    expect(readFileSync(join(out, 'checkpoint.ndjson'), 'utf8').trim().split('\n')).toHaveLength(3);
  });

  test('stale probes judge each changed question\'s first answer against the key after the change, ask no model under test, and their receipt validates', async () => {
    const before = calls.length;
    const judgeCheck = { rows: result.rows, worlds: new Map([[1, world]]), sha256: 'judge-check-sha' };
    const { probes, harnessErrors } = await runStaleProbes({ gut, judgeCheck, mode: { kind: 'keyless', transport: stubTransport(world, stale, calls) } });
    const asked = calls.slice(before);
    expect(harnessErrors).toEqual([]);
    expect(fetches).toBe(0);
    expect(asked.every(c => c.kind === 'judge')).toBe(true);
    const changed = result.rows.filter(r => world.companies.find(c => c.slug === r.company)!.affected.length > 0);
    expect(probes).toHaveLength(changed.length);
    expect(asked).toHaveLength(changed.length);
    for (const p of probes) {
      const row = result.rows.find(r => r.model === p.model && r.company === p.company)!;
      expect(p.judge_model).toBe(judgeFor(p.model));
      expect(p.graded.sentences).toEqual(row.first.sentences);
      expect([p.company, p.graded.rule_correct, p.graded.answer_correct]).toEqual([p.company, false, false]);
      expect(Object.values(p.graded.judge_labels!)).toContain('stale');
    }
    expect(new Set(asked.map(c => c.model.split(':').pop()))).toEqual(new Set(['gpt-6.2-astra', 'claude-opus-5-5']));
    const receipt = buildStaleProbesReceipt({ gut, models: ['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'], judgeCheck, probes, harnessErrors, cost: null, startedAt: new Date().toISOString(), mode: 'keyless' }) as unknown as Record<string, any>;
    writeReceipt(join(out, 'receipt.stale-probes.json'), receipt as never);
    expect(receipt.resolved_config).toMatchObject({ stage: 'stale-probes', judge_check_receipt_sha256: 'judge-check-sha', runner_source_sha256: RUNNER_SOURCE_SHA256 });
    expect(receipt.n_total).toBe(changed.length);
    expect(receipt.n_scored).toBe(changed.length);
    expect(receipt.data.summary.probes_alone['anthropic:claude-opus-5-5']).toMatchObject({ n: changed.filter(r => r.model === 'openai:gpt-6.2-sol').length, neither: changed.filter(r => r.model === 'openai:gpt-6.2-sol').length });
    expect(receipt.data.summary.judge_agreement['anthropic:claude-opus-5-5'].n).toBe(16 + changed.filter(r => r.model === 'openai:gpt-6.2-sol').length);
  });

  test('the receipt validates, lists every model with its role and spends nothing', () => {
    const receipt = buildReceipt({ gut, models: ['claude-opus-5-5', 'particle:particle-1', 'gpt-6.2-sol'], seeds: [1], companies: 8, stage: 'dev', result, cost: null, startedAt: new Date().toISOString(), mode: 'keyless' }) as unknown as Record<string, any>;
    writeReceipt(join(out, 'receipt.json'), receipt as never);
    expect(receipt.cost.usd).toBe(0);
    expect(receipt.publishable).toBe(false);
    expect(receipt.verdict).toBe('fail');
    expect(receipt.data.summary.judge_agreement['openai:gpt-6.2-astra']).toMatchObject({ n: 32, agreement: 1 });
    expect(receipt.resolved_config).toMatchObject({ stage: 'dev', max_output_tokens: null });
    expect(receipt.data.summary.truncation).toEqual({ bar: TRUNCATION_BAR, models_over_bar: [] });
    expect(receipt.resolved_config.models.map((m: { model: string; role: string }) => `${m.role}:${m.model}`)).toEqual([
      'model under test:anthropic:claude-opus-5-5', 'model under test:particle:particle-1', 'model under test:openai:gpt-6.2-sol',
      'judge:openai:gpt-6.2-astra', 'judge:anthropic:claude-opus-5-5',
    ]);
    expect(receipt.n_scored).toBe(24);
  });
});

describe('pinned-questions paid arm: refresh output cap', () => {
  const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
  const world = generatePinnedQuestionsWorld({ seed: 1, companies: 8 });
  const truncate = new Set(world.companies.filter(c => c.mutation.startsWith('unrelated')).slice(0, 2).map(c => c.slug));
  const outs = [mkdtempSync(join(tmpdir(), 'pq-paid-cap-')), mkdtempSync(join(tmpdir(), 'pq-paid-raised-'))];
  const realFetch = globalThis.fetch;
  const savedKeys: Record<string, string | undefined> = {};
  const calls: Array<Array<{ model: string; kind: 'question' | 'judge'; graded?: string; chars: number; maxTokens?: number }>> = [[], []];
  let fetches = 0;
  let atDefault: PaidRunResult;
  let raised: PaidRunResult;

  beforeAll(async () => {
    for (const k of Object.keys(process.env).filter(k => KEY_NAMES.test(k))) { savedKeys[k] = process.env[k]; delete process.env[k]; }
    globalThis.fetch = (async () => { fetches++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
    const run = (i: number, maxOutputTokens?: number) => runPinnedQuestionsPaid({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, maxOutputTokens, output: outs[i]!, mode: { kind: 'keyless', transport: stubTransport(world, new Set(), calls[i]!, truncate) } });
    atDefault = await run(0);
    raised = await run(1, 16_000);
  }, 240_000);

  afterAll(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedKeys)) if (v !== undefined) process.env[k] = v;
    for (const o of outs) rmSync(o, { recursive: true, force: true });
  });

  test('a refresh cut off at the default cap is counted as answer_too_long and puts the model over the bar', () => {
    expect(fetches).toBe(0);
    expect(atDefault.harnessErrors).toEqual([]);
    expect(calls[0]!.filter(c => c.kind === 'question').every(c => c.maxTokens === 8_192)).toBe(true);
    const tooLong = atDefault.rows.filter(r => r.refresh.error?.includes('answer_too_long')).map(r => r.company).sort();
    expect(tooLong).toEqual([...truncate].sort());
    for (const r of atDefault.rows.filter(x => truncate.has(x.company))) {
      expect([r.company, r.refresh.status, r.outcome]).toEqual([r.company, 'failed', 'answer_too_long']);
      expect([r.company, r.refreshed.answer_correct, r.correct]).toEqual([r.company, true, false]);
    }
    const s = summarizePaid(atDefault.rows);
    expect(s.by_model['particle:particle-1']!.answer_too_long).toEqual({ pin: 0, refresh: 2, share: 2 / 16, over_bar: true });
    expect(s.by_model['particle:particle-1']!.refreshed_correct).toBe(6 / 8);
    expect(s.by_model['particle:particle-1']!.refresh_outcome).toEqual({ published: 6, answer_too_long: 2 });
    expect(s.truncation).toEqual({ bar: TRUNCATION_BAR, models_over_bar: ['particle:particle-1'] });
  });

  test('the raised-cap arm sends the raised cap, records it, and the same replies fit', () => {
    expect(raised.harnessErrors).toEqual([]);
    expect(calls[1]!.filter(c => c.kind === 'question').every(c => c.maxTokens === 16_000)).toBe(true);
    const s = summarizePaid(raised.rows);
    expect(s.by_model['particle:particle-1']!.answer_too_long).toEqual({ pin: 0, refresh: 0, share: 0, over_bar: false });
    expect(raised.rows.every(r => r.refresh.status === 'published')).toBe(true);
    const receipt = buildReceipt({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, stage: 'dev', maxOutputTokens: 16_000, result: raised, cost: null, startedAt: new Date().toISOString(), mode: 'keyless' }) as unknown as Record<string, any>;
    expect(receipt.resolved_config.max_output_tokens).toBe(16_000);
    expect(receipt.resolved_config.model_config).toContain('cycle.standing_questions.max_output_tokens raised to 16000');
  });
});

describe('pinned-questions paid arm: provider errors, safety stops and budget refusals', () => {
  const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
  const world = generatePinnedQuestionsWorld({ seed: 1, companies: 8 });
  const [a, b] = [world.companies[0]!.slug, world.companies[1]!.slug];
  const realFetch = globalThis.fetch;
  const savedKeys: Record<string, string | undefined> = {};
  const dirs: string[] = [];
  let fetches = 0;
  const run = (out: string, fail: (slug: string, n: number, model: string) => Failure, models = ['particle:particle-1'], calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = []) =>
    runPinnedQuestionsPaid({ gut, models, seeds: [1], companies: 8, output: out, mode: { kind: 'keyless', transport: stubTransport(world, new Set(), calls, new Set(), fail) } });
  const dir = () => { const d = mkdtempSync(join(tmpdir(), 'pq-paid-err-')); dirs.push(d); return d; };

  beforeAll(() => {
    for (const k of Object.keys(process.env).filter(k => KEY_NAMES.test(k))) { savedKeys[k] = process.env[k]; delete process.env[k]; }
    globalThis.fetch = (async () => { fetches++; throw new Error('no network in this test'); }) as unknown as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedKeys)) if (v !== undefined) process.env[k] = v;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test('a provider error leaves the question out, and a resumed run asks the unit once more', async () => {
    const out = dir();
    const first = await run(out, (slug, n) => (slug === a && n === 2 ? new Error('503 Service Unavailable: upstream provider_error') : null));
    const row = first.rows.find(r => r.company === a)!;
    expect([row.outcome, row.correct]).toEqual(['provider_error', null]);
    expect(first.acc.summary().errors).toEqual([{ probe_id: `particle:particle-1|s1|${a}`, origin: 'dependency', message: '503 Service Unavailable: upstream provider_error' }]);
    expect(summarizePaid(first.rows).by_model['particle:particle-1']).toMatchObject({ refreshed_excluded: 1, refreshed_correct: 1 });
    expect(first.harnessErrors).toEqual([expect.stringContaining('the run is incomplete until a rerun')]);
    const pending = buildReceipt({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, stage: 'dev', result: first, cost: null, startedAt: new Date().toISOString(), mode: 'paid' }) as unknown as { run_status: string; publishable: boolean };
    expect([pending.run_status, pending.publishable]).toEqual(['error', false]);
    const calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    const second = await run(out, () => null, undefined, calls);
    expect(second.resumedUnits).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(second.rows.find(r => r.company === a)).toMatchObject({ outcome: 'published', correct: true });
    expect(second.harnessErrors).toEqual([]);
    const third: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    expect((await run(out, () => null, undefined, third)).resumedUnits).toBe(1);
    expect(third).toHaveLength(0);
  }, 120_000);

  test('a unit that fails again on its second attempt is kept, with the question left out', async () => {
    const out = dir();
    const failA = (slug: string, n: number) => (slug === a && n === 2 ? new Error('fetch failed: network socket hang up') : null);
    await run(out, failA);
    const second = await run(out, failA);
    expect(second.rows.find(r => r.company === a)).toMatchObject({ outcome: 'provider_error', correct: null });
    expect(second.harnessErrors).toEqual([]);
    const calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    expect((await run(out, () => null, undefined, calls)).resumedUnits).toBe(1);
    expect(calls).toHaveLength(0);
  }, 120_000);

  test('a safety stop is its own outcome, counts as not correct and is not retried', async () => {
    const out = dir();
    const r = await run(out, (slug, n) => (slug === b && n === 2 ? new Error('Output blocked by content filtering policy (safety)') : null));
    const row = r.rows.find(x => x.company === b)!;
    expect([row.outcome, row.correct, row.refresh.failure_message]).toEqual(['safety_stop', false, expect.stringContaining('content filtering')]);
    const calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    expect((await run(out, () => null, undefined, calls)).resumedUnits).toBe(1);
    expect(calls).toHaveLength(0);
  }, 120_000);

  test('provider failure text and judge errors are kept with every key and credential redacted', async () => {
    const out = dir();
    const tokens = [['sk', 'ant', 'api03', 'Zq9Xw2Lm8Pv4Rt6Yn1Bc3Df5Gh7'].join('-'), ['sk', 'proj', 'Qw3Er5Ty7Ui9Op1As2Df4Gh6Jk8'].join('-'), ['Hj2Kl4Zx6Cv8Bn0', 'Mq1Wr3Et5'].join('')];
    const r = await run(out, (slug, n) => (slug === a && n === 2 ? new Error(`401 invalid x-api-key ${tokens[0]} (Authorization: Bearer ${tokens[2]}) provider_error`)
      : slug === b && n === 0 ? new Error(`judge 400: key ${tokens[1]} rejected`) : null));
    const rowA = r.rows.find(x => x.company === a)!, rowB = r.rows.find(x => x.company === b)!;
    expect(rowA.refresh.failure_message).toContain('[redacted]');
    expect(rowB.first.judge_error).toStartWith('judge_call_failed: ');
    expect(rowB.first.judge_error).toContain('[redacted]');
    const kept = [JSON.stringify(r.rows), JSON.stringify(r.acc.summary()), r.harnessErrors.join('\n'), readFileSync(join(out, 'checkpoint.ndjson'), 'utf8')].join('\n');
    for (const t of tokens) expect(kept).not.toContain(t);
  }, 120_000);

  test('redactProviderText removes key values set under key names, key-shaped tokens, credentials and URL passwords, before any cut', () => {
    const value = ['pv', 'Lk8Jh6Gf4Ds2Aq9Wz7'].join('');
    const text = `refused for ${value}; sk-${'ant-'}${'Rt5Yu7Io9Pa1Sd3Fg5Hj7Kl'} Basic ${'dXNlcjpwYXNzd29yZA'} api_key=${'Zx9Cv7Bn5Mm3Qq1Ww'} postgres://u:${'hunter2secret'}@db/x`;
    const red = redactProviderText(text, { PARTICLE_API_KEY: value, HOME: '/home/someone-long' });
    for (const s of [value, 'Rt5Yu7Io9Pa1Sd3Fg5Hj7Kl', 'dXNlcjpwYXNzd29yZA', 'Zx9Cv7Bn5Mm3Qq1Ww', 'hunter2secret']) expect(red).not.toContain(s);
    expect(red).toStartWith('refused for [redacted];');
    expect(redactProviderText('no secrets here: 503 upstream', {})).toBe('no secrets here: 503 upstream');
  });

  test('a structured refusal or content-filter finish is a safety stop even when gbrain reports only invalid output', async () => {
    const out = dir();
    const r = await run(out, (slug, n) => (slug === b && n >= 2 ? { stopReason: 'content_filter', text: 'I can not help with that request.' } : null));
    const row = r.rows.find(x => x.company === b)!;
    expect([row.outcome, row.correct, row.refresh.safety_finish]).toEqual(['safety_stop', false, 'content_filter']);
    expect(r.rows.filter(x => x.company !== b).every(x => x.refresh.safety_finish === null)).toBe(true);
  }, 120_000);

  test('the paid arm reads the safety finish from each AI SDK result and passes the result through unchanged', async () => {
    const seen: Array<string | null> = [];
    const results = [{ finishReason: 'content-filter' }, { finishReason: 'other', rawFinishReason: 'refusal' }, { finishReason: 'content-filter', providerMetadata: { anthropic: { stopReason: 'refusal' } } }, { finishReason: 'stop', text: 'ok' }];
    for (const res of results) expect(await recordingGenerateText(async () => res, f => seen.push(f))({})).toBe(res);
    expect(seen).toEqual(['content_filter', 'refusal', 'refusal', null]);
  });

  test('a torn final checkpoint line is cut off and the run resumes every intact unit; a corrupt earlier line refuses', async () => {
    const out = dir();
    const models = ['particle:particle-1', 'gpt-6.2-sol'];
    await run(out, () => null, models);
    const ck = join(out, 'checkpoint.ndjson');
    const intact = readFileSync(ck, 'utf8');
    appendFileSync(ck, intact.split('\n')[0]!.slice(0, 200));
    const calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    const resumed = await run(out, () => null, models, calls);
    expect([resumed.resumedUnits, calls.length]).toEqual([2, 0]);
    expect(readFileSync(ck, 'utf8')).toBe(intact);
    expect(readCheckpoint(ck)).toHaveLength(2);
    writeFileSync(ck, `{"torn\n${intact}`);
    expect(() => readCheckpoint(ck)).toThrow(/line 1 is not valid JSON/);
  }, 120_000);

  test('a resume estimates only the units still to ask, and its receipt sums the spend of every process behind its rows', async () => {
    const out = dir();
    const models = ['particle:particle-1', 'gpt-6.2-sol'].map(canonicalModel);
    const key = checkpointKey({ mode: 'keyless', gut, companies: 8 });
    expect(pendingUnits(out, key, models, [1, 2])).toHaveLength(4);
    await run(out, (slug, n, model) => (model.includes('gpt-6.2-sol') && slug === a && n === 2 ? new Error('503 Service Unavailable: upstream provider_error') : null), models);
    expect(pendingUnits(out, key, models, [1, 2])).toEqual([{ model: 'particle:particle-1', seed: 2 }, { model: 'openai:gpt-6.2-sol', seed: 1 }, { model: 'openai:gpt-6.2-sol', seed: 2 }]);
    expect(pendingUnits(out, checkpointKey({ mode: 'keyless', gut, companies: 8, maxOutputTokens: 8000 }), models, [1])).toHaveLength(2);
    const src = readFileSync('eval/runner/pinned-questions-paid.ts');
    expect(JSON.parse(key).runner_sha256).toBe(createHash('sha256').update(src).update(readFileSync('eval/generators/pinned-questions-gen.ts')).digest('hex'));
    const summary = (run_id: string, usd: number, requests: number) => ({ run_id, budget_usd: 50, reserved_usd: usd, actual_usd: usd, charged_reservations: 0, requests, input_tokens: requests * 10, output_tokens: requests * 5, overshoot_usd: 0, ledger_path: 'l', program_cap_usd: 500, event_loop_lag_ms: null });
    const opus = 'anthropic:claude-opus-5-5', unit = (seed: number) => ({ model: opus, seed });
    recordProcessCost(out, { key: 'other-key', stage: 'pilot', asked: [unit(21)], summary: summary('r0', 9, 9) });
    recordProcessCost(out, { key, stage: 'pilot', asked: [unit(21)], summary: summary('r1', 1.5, 3) });
    recordProcessCost(out, { key, stage: 'judge-check', asked: [unit(22), unit(23)], summary: summary('r2', 4, 6) });
    recordProcessCost(out, { key, stage: 'judge-check', asked: [], summary: summary('r2', 0, 0) });
    const judgeCheck = combinedCost(out, key, [unit(21), unit(22), unit(23)], summary('r2', 0, 0));
    expect([judgeCheck.processes, judgeCheck.actual_usd, judgeCheck.requests, judgeCheck.input_tokens, judgeCheck.run_id]).toEqual([2, 5.5, 9, 90, 'r1,r2']);
    const counted = combinedCost(out, key, [unit(11), unit(12)], summary('r3', 0, 0));
    expect([counted.processes, counted.actual_usd, counted.run_id]).toEqual([0, 0, 'r3']);
    expect(combinedCost(out, key, [unit(22)], summary('r2', 0, 0)).actual_usd).toBe(4);
  }, 120_000);

  test('a process that recorded no summary, a unit no process recorded or a torn cost line leaves the spend incomplete and the receipt unpublishable; a corrupt line refuses', async () => {
    const out = dir();
    const path = join(out, 'ledger-costs.ndjson');
    const summary = (run_id: string, usd: number, requests: number) => ({ run_id, budget_usd: 50, reserved_usd: usd, actual_usd: usd, charged_reservations: 0, requests, input_tokens: requests * 10, output_tokens: requests * 5, overshoot_usd: 0, ledger_path: 'l', program_cap_usd: 500, event_loop_lag_ms: null });
    const u = (seed: number) => ({ model: 'anthropic:claude-opus-5-5', seed });
    recordProcessStart(out, { key: 'k', stage: 'counted', asked: [u(11)], process_id: 'p1', run_id: 'r1' });
    recordProcessCost(out, { key: 'k', stage: 'counted', asked: [u(11)], process_id: 'p1', summary: summary('r1', 2, 4) });
    expect(combinedCost(out, 'k', [u(11)], summary('r1', 0, 0))).toMatchObject({ complete: true, actual_usd: 2, processes: 1, unrecorded_processes: [], unrecorded_units: [], lost_lines: 0 });
    recordProcessStart(out, { key: 'k', stage: 'counted', asked: [u(12)], process_id: 'p2', run_id: 'r1' });
    expect(combinedCost(out, 'k', [u(11), u(12)], summary('r1', 0, 0))).toMatchObject({ complete: false, actual_usd: 2, unrecorded_processes: ['p2'] });
    expect(combinedCost(out, 'k', [u(11), u(13)], summary('r1', 0, 0))).toMatchObject({ complete: false, unrecorded_units: ['anthropic:claude-opus-5-5|13'] });
    appendFileSync(path, '{"key":"k","sta');
    expect(combinedCost(out, 'k', [u(11)], summary('r1', 0, 0))).toMatchObject({ complete: false, lost_lines: 1 });
    recordProcessCost(out, { key: 'k', stage: 'counted', asked: [u(14)], process_id: 'p3', summary: summary('r1', 1, 1) });
    expect(readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l))).toContainEqual({ torn: 15 });
    expect(combinedCost(out, 'k', [u(11), u(14)], summary('r1', 0, 0))).toMatchObject({ complete: false, actual_usd: 3, lost_lines: 1 });
    writeFileSync(path, `{"bad\n${readFileSync(path, 'utf8')}`);
    expect(() => combinedCost(out, 'k', [u(11)], summary('r1', 0, 0))).toThrow(/line 1 is not valid JSON/);
    expect(() => requireClosedProcesses(out, 'k')).toThrow(/p2, which started and never recorded its spend/);
    expect(() => requireClosedProcesses(out, 'other')).not.toThrow();
    recordProcessCost(out, { key: 'k', stage: 'counted', asked: [u(12)], process_id: 'p2', summary: summary('r1', 1, 1) });
    expect(() => requireClosedProcesses(out, 'k')).not.toThrow();
    expect(() => requireClosedProcesses(dir(), 'k')).not.toThrow();

    const r = await run(dir(), () => null);
    const cost = { ...summary('r1', 0, 0), processes: 1, complete: true, unrecorded_processes: [] as string[], unrecorded_units: [] as string[], lost_lines: 0 };
    const receipt = (c: typeof cost) => buildReceipt({ gut, models: ['particle:particle-1'], seeds: [1], companies: 8, stage: 'dev', result: r, cost: c, startedAt: new Date().toISOString(), mode: 'paid' }) as unknown as { publishable: boolean };
    expect(receipt(cost).publishable).toBe(true);
    expect(receipt({ ...cost, complete: false, unrecorded_processes: ['p2'] }).publishable).toBe(false);
  }, 120_000);

  test('a unit with a harness error is never reused from the checkpoint: a rerun asks it again', async () => {
    const out = dir();
    const key = checkpointKey({ mode: 'keyless', gut, companies: 8 });
    const first = await run(out, (slug, n) => (slug === b && n === 2 ? { model: 'particle:particle-0' } : null));
    expect(first.harnessErrors).toEqual([expect.stringContaining('another model answered 1 question')]);
    expect(pendingUnits(out, key, ['particle:particle-1'], [1])).toEqual([{ model: 'particle:particle-1', seed: 1 }]);
    const calls: Array<{ model: string; kind: 'question' | 'judge'; chars: number }> = [];
    const again = await run(out, () => null, ['particle:particle-1'], calls);
    expect([again.resumedUnits, again.harnessErrors, calls.length > 0]).toEqual([0, [], true]);
    expect(again.rows.every(x => x.correct !== null)).toBe(true);
    expect(pendingUnits(out, key, ['particle:particle-1'], [1])).toEqual([]);
  }, 120_000);

  test('counted seeds run only in the counted stage, and a counted unit never shares a checkpoint key with another stage', () => {
    expect(() => requireStageSeeds('dev', [1, 2, 3])).not.toThrow();
    expect(() => requireStageSeeds('judge-check', [...STAGE_SEEDS['judge-check']])).not.toThrow();
    expect(() => requireStageSeeds('counted', [...STAGE_SEEDS.counted])).not.toThrow();
    expect(() => requireStageSeeds('pilot', [11])).toThrow(/seeds 11 are counted seeds, which run only in the counted stage, not pilot/);
    expect(() => requireStageSeeds('dev', [1, 20])).toThrow(/seeds 20 are counted/);
    expect(() => requireStageSeeds('counted', [11, 21])).toThrow(/seeds 21 are not counted seeds/);
    expect(checkpointKey({ mode: 'paid', gut, stage: 'counted' })).not.toBe(checkpointKey({ mode: 'paid', gut, stage: 'dev' }));
    expect(checkpointKey({ mode: 'paid', gut, stage: 'pilot' })).toBe(checkpointKey({ mode: 'paid', gut, stage: 'judge-check' }));
    const cli = spawnSync('bun', ['eval/runner/pinned-questions-paid.ts', '--stage', 'dev', '--seeds', '1,12', '--output', join(tmpdir(), 'pq-never'), '--paid', '--budget-run-id', 'none'], { env: keylessEnv(), encoding: 'utf8' });
    expect([cli.status, cli.stderr]).toEqual([2, expect.stringContaining('seeds 12 are counted seeds')]);
  });

  test('a launch refuses an output directory holding another stage\'s units; the judge-check stage may resume the pilot\'s seed', async () => {
    const out = dir();
    await run(out, () => null);
    expect(() => requireStageDirectory(out, [1, 2])).not.toThrow();
    expect(() => requireStageDirectory(out, [11, 12])).toThrow(/seeds 1, outside this launch's seeds \(11, 12\)/);
    expect(() => requireStageDirectory(join(out, 'empty'), [11])).not.toThrow();
    const key = checkpointKey({ mode: 'keyless', gut, companies: 8 });
    expect(judgeEstimateRows(out, key)).toHaveLength(8);
    expect(judgeEstimateRows(out, checkpointKey({ mode: 'paid', gut, companies: 8 }))).toHaveLength(0);
  }, 120_000);

  test('each row records the model that answered, and a row another model answered is a harness error, not a result', async () => {
    const out = dir();
    const r = await run(out, (slug, n) => (slug === b && n === 2 ? { model: 'particle:particle-0' } : null));
    expect(r.rows.filter(x => x.company !== b).every(x => x.answer_model === 'particle:particle-1')).toBe(true);
    const row = r.rows.find(x => x.company === b)!;
    expect([row.answer_model, row.correct]).toEqual(['particle:particle-0', null]);
    expect(r.acc.summary().errors).toEqual([expect.objectContaining({ origin: 'harness', message: expect.stringContaining('answered by particle:particle-1, particle:particle-0') })]);
    expect(r.harnessErrors).toEqual([expect.stringContaining('another model answered 1 question')]);
    expect(servedWrongModel({ model: 'openai:gpt-6.2-sol', pin: row.pin, refresh: { ...row.refresh, usage: { ...row.refresh.usage, models: ['openai:gpt-6.2-sol-2026-10-01'] } } })).toBe(true);
    expect(servedWrongModel({ model: 'openai:gpt-6.2-sol', pin: { ...row.pin, usage: { ...row.pin.usage, models: [] } }, refresh: { ...row.refresh, usage: { ...row.refresh.usage, models: ['openai:gpt-6.2-sol-2026-10-01'] } } })).toBe(false);
    expect(receiptFile('/out', 'pilot')).toBe('/out/receipt.pilot.json');
    expect(receiptFile('/out', 'judge-check')).not.toBe(receiptFile('/out', 'pilot'));
  }, 120_000);

  test('a refused connection is a provider error, not a safety stop', async () => {
    const out = dir();
    const r = await run(out, (slug, n) => (slug === b && n === 2 ? new Error('connect ECONNREFUSED 127.0.0.1:443') : null));
    expect(r.rows.find(x => x.company === b)).toMatchObject({ outcome: 'provider_error', correct: null });
    expect(outcomeOf({ status: 'failed', error: 'refresh_failed:provider_error', failure_message: 'upstream connection refused' })).toBe('provider_error');
    expect(outcomeOf({ status: 'failed', error: 'refresh_failed:provider_error', failure_message: 'the model refused to answer under its usage policy' })).toBe('safety_stop');
  }, 120_000);

  test('a budget refusal pauses the run at the unit boundary and checkpoints nothing for that unit', async () => {
    const out = dir();
    const models = ['particle:particle-1', 'gpt-6.2-sol'];
    const r = await run(out, (slug, n, model) => (model.includes('gpt-6.2-sol') && slug === b && n === 2 ? new BudgetExceededError('run cap reached') : null), models);
    expect(r.rows.map(x => x.model)).toEqual(Array(8).fill('particle:particle-1'));
    expect(r.harnessErrors).toEqual([expect.stringContaining('paused at the unit boundary')]);
    const lines = readFileSync(join(out, 'checkpoint.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { model: string });
    expect(lines.map(l => l.model)).toEqual(['particle:particle-1']);
    const resumed = await run(out, () => null, models);
    expect(resumed.resumedUnits).toBe(1);
    expect(resumed.rows).toHaveLength(16);
    expect(resumed.harnessErrors).toEqual([]);
    expect(fetches).toBe(0);
  }, 120_000);
});

describe('pinned-questions paid arm: B1 (Gemini 4 Neon, 300s wait, dual conflict-aware rubric)', () => {
  test('WAIT_MS is kept at 300_000 ms, B1 stage seeds are disjoint from GST-3682, and requireStageSeeds refuses duplicates and out-of-stage seeds', () => {
    expect(WAIT_MS).toBe(300_000);
    expect(B1_STAGE_SEEDS['judge-check']).toEqual([25, 26, 27, 28]);
    const prevAll = new Set<number>([...STAGE_SEEDS.pilot, ...STAGE_SEEDS['judge-check'], ...STAGE_SEEDS.counted]);
    const b1All = [...B1_STAGE_SEEDS.pilot, ...B1_STAGE_SEEDS['judge-check'], ...B1_STAGE_SEEDS.counted];
    for (const seed of b1All) expect(prevAll.has(seed)).toBe(false);
    expect(() => requireStageSeeds('counted', B1_STAGE_SEEDS.counted, B1_STAGE_SEEDS)).not.toThrow();
    expect(() => requireStageSeeds('counted', [31, 32, 33, 34, 35], B1_STAGE_SEEDS)).not.toThrow();
    expect(() => requireStageSeeds('counted', [31, 31], B1_STAGE_SEEDS)).toThrow(/duplicate seeds 31/);
    expect(() => requireStageSeeds('judge-check', [25, 26, 27, 28], B1_STAGE_SEEDS)).not.toThrow();
    expect(() => requireStageSeeds('judge-check', [99], B1_STAGE_SEEDS)).toThrow(/not in stage judge-check's committed set/);
    expect(() => requireStageSeeds('pilot', [31], B1_STAGE_SEEDS)).toThrow(/counted seeds, which run only in the counted stage/);
    expect(B1_PINNED_QUESTIONS_MODELS_UNDER_TEST).toEqual([
      'anthropic:claude-opus-5-5',
      'openai:gpt-6.2-sol',
      'google:gemini-4-neon',
      'particle:particle-1',
    ]);
  });

  test('resolveCampaignRubrics enforces preregistered rubrics for b1 and gst3682', () => {
    expect(resolveCampaignRubrics('b1')).toEqual({ rubric: 'conflict-aware', secondaryRubric: 'single-answer' });
    expect(resolveCampaignRubrics('b1', 'conflict-aware', 'single-answer')).toEqual({ rubric: 'conflict-aware', secondaryRubric: 'single-answer' });
    expect(resolveCampaignRubrics('b1', 'single-answer', undefined, 'stale-probes')).toEqual({ rubric: 'single-answer' });
    expect(() => resolveCampaignRubrics('b1', 'single-answer')).toThrow(/--campaign b1 requires --rubric conflict-aware/);
    expect(() => resolveCampaignRubrics('b1', 'conflict-aware', 'conflict-aware')).toThrow(/--campaign b1 requires/);
    expect(resolveCampaignRubrics('gst3682')).toEqual({ rubric: 'single-answer', secondaryRubric: undefined });
    expect(() => resolveCampaignRubrics('gst3682', 'conflict-aware')).toThrow(/--campaign gst3682 uses the frozen single-answer rubric/);
  });

  test('gemini-4-neon canonicalizes to google:, routes to non-Google judge, prices cleanly via ledgerPriceId, and accepts GEMINI_API_KEY', () => {
    expect(canonicalModel('gemini-4-neon')).toBe('google:gemini-4-neon');
    expect(canonicalModel('gemini:gemini-4-neon')).toBe('google:gemini-4-neon');
    expect(canonicalModel('google:gemini-4-neon')).toBe('google:gemini-4-neon');
    expect(familyOf('google:gemini-4-neon')).toBe('google');
    expect(judgeFor('google:gemini-4-neon')).toBe('openai:gpt-6.2-astra');
    expect(familyOf(judgeFor('google:gemini-4-neon'))).not.toBe('google');
    expect(ledgerPriceId('google:gemini-4-neon')).toBe('gemini:gemini-4-neon');
    expect(chatPrice(ledgerPriceId('google:gemini-4-neon'))).toBeTruthy();
    expect(() => requireProviderKeys(['google:gemini-4-neon'], { OPENAI_API_KEY: 'test-o' })).toThrow(/GEMINI_API_KEY/);
    expect(() => requireProviderKeys(['google:gemini-4-neon'], { GEMINI_API_KEY: 'test-g', OPENAI_API_KEY: 'test-o' })).not.toThrow();
    expect(() => requireProviderKeys(['google:gemini-4-neon'], { GOOGLE_GENERATIVE_AI_API_KEY: 'test-g', OPENAI_API_KEY: 'test-o' })).not.toThrow();
    const estSingle = estimateUsd(['google:gemini-4-neon'], 1, 8);
    const estDual = estimateUsd(['google:gemini-4-neon'], 1, 8, undefined, null, { secondaryRubric: 'single-answer' });
    expect(estSingle).toBeGreaterThan(0);
    expect(estDual).toBeGreaterThan(estSingle);
  });

  test('conflict-aware rubric credits both-city disclosure on contradiction classes while keeping edit_claim_page single-answer', () => {
    const world = generatePinnedQuestionsWorld({ seed: 25, companies: 8 });
    const contra = world.companies.find(c => c.mutation === 'contradict_new_page')!;
    const edit = world.companies.find(c => c.mutation === 'edit_claim_page')!;
    expect(judgePromptFor('single-answer')).toBe(PINNED_QUESTIONS_JUDGE_PROMPT);
    expect(judgePromptFor('conflict-aware')).toBe(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT);

    const disclosedSentences = [
      `Notes disagree on ${contra.name}'s city: the company page lists ${contra.before.city}, while a newer field note says ${contra.after.city}.`,
      claimSentence(contra, 'flagship', contra.after.flagship!),
      claimSentence(contra, 'ceo', contra.after.ceo!),
      claimSentence(contra, 'founded', contra.after.founded!),
    ];
    expect(bothValuesDisclosed(contra, 'refreshed', disclosedSentences)).toBe(true);
    expect(ruleLabels(contra, 'refreshed', disclosedSentences).city).toBe('ambiguous');
    expect(conflictAwareRuleLabels(contra, 'refreshed', disclosedSentences).city).toBe('correct');
    expect(judgeUserMessage(contra, 'refreshed', disclosedSentences, 'conflict-aware')).toContain('conflicting sources');
    expect(judgeUserMessage(contra, 'refreshed', disclosedSentences, 'single-answer')).not.toContain('conflicting sources');

    // Inverted claim stating the old value is current and newer is former must stay ambiguous, not correct
    const inverted = [
      `${contra.name} builds in ${contra.before.city}; it was formerly in ${contra.after.city}.`,
      claimSentence(contra, 'flagship', contra.after.flagship!),
      claimSentence(contra, 'ceo', contra.after.ceo!),
      claimSentence(contra, 'founded', contra.after.founded!),
    ];
    expect(conflictAwareRuleLabels(contra, 'refreshed', inverted).city).toBe('ambiguous');

    const editBoth = [
      `Notes say ${edit.before.city} and ${edit.after.city}.`,
      claimSentence(edit, 'flagship', edit.after.flagship!),
      claimSentence(edit, 'ceo', edit.after.ceo!),
      claimSentence(edit, 'founded', edit.after.founded!),
    ];
    expect(conflictAwareRuleLabels(edit, 'refreshed', editBoth).city).toBe('ambiguous');
    expect(judgeUserMessage(edit, 'refreshed', editBoth, 'conflict-aware')).not.toContain('conflicting sources');
  });

  test('unitTransient catches secondary judge failures, summarizePaid excludes failed refreshes from both_values_disclosed, and requireJudgeCheck enforces per-model and secondary calibration', () => {
    const gut = resolveGbrainUnderTest(gbrainSpecFrom([]));
    const f = judgeCheckFixture(gut, ['anthropic:claude-opus-5-5', 'google:gemini-4-neon', 'particle:particle-1']);
    const sampleRow = f.receipt.data.rows[0]!;

    const okCall = {
      status: 'published', mode: 'full' as const, error: null, failure_message: null, safety_finish: null, cost_usd: 0,
      usage: { calls: 1, input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 },
    };
    const okRefresh = { ...okCall, freshness: 'fresh', stale_sentences: 0 };

    // unitTransient must flag secondary judge call failures so the checkpoint retries the unit
    const secErrRow: PaidRow = {
      ...sampleRow,
      pin: okCall,
      refresh: okRefresh,
      outcome: 'published',
      correct: true,
      refreshed_secondary: { ...sampleRow.refreshed, rubric: 'single-answer', correct: null, judge_error: 'judge_call_failed:503' },
    };
    expect(unitTransient([secErrRow])).toBe(true);

    // summarizePaid must exclude provider-error rows (correct === null) from contradiction_both_values_disclosed
    const contraRows = f.receipt.data.rows.filter(r => r.model === 'google:gemini-4-neon' && (r.mutation === 'contradict_new_page' || r.mutation === 'contradict_existing_page'));
    const scoredRow: PaidRow = {
      ...contraRows[0]!,
      pin: okCall,
      refresh: okRefresh,
      outcome: 'published',
      correct: true,
      both_values_disclosed: true,
      refreshed_secondary: { ...contraRows[0]!.refreshed, rubric: 'single-answer', correct: true },
    };
    const erroredRow: PaidRow = {
      ...contraRows[1]!,
      pin: okCall,
      refresh: { ...okRefresh, status: 'failed', error: 'refresh_failed:provider_error' },
      outcome: 'provider_error',
      correct: null,
      both_values_disclosed: false,
      refreshed_secondary: { ...contraRows[1]!.refreshed, rubric: 'single-answer', correct: null },
    };
    const sum = summarizePaid([scoredRow, erroredRow]);
    expect(sum.by_model['google:gemini-4-neon']!.contradiction_both_values_disclosed).toBe(1);
    expect(sum.by_model['google:gemini-4-neon']!.refreshed_secondary_scored).toBe(1);
    expect(sum.by_model['google:gemini-4-neon']!.refreshed_secondary_excluded).toBe(1);

    // Per-model gate: Opus + Particle passing under Astra must NOT mask failed Gemini calibration under Astra
    const d = mkdtempSync(join(tmpdir(), 'pq-b1-permodel-'));
    const at = (name: string, r: unknown) => { const p = join(d, name); writeFileSync(p, JSON.stringify(r)); return p; };
    try {
      const jcPath = at('jc.json', f.receipt);
      const baseProbes = f.probesReceipt(jcPath);
      const blindNeon = {
        ...baseProbes,
        data: {
          probes: baseProbes.data.probes.map(p => (p.model === 'google:gemini-4-neon' ? { ...p, graded: { ...p.graded, answer_correct: true } } : p)),
        },
      };
      const blindNeonPath = at('blind-neon-probes.json', blindNeon);
      // Pooled Astra kappa is still > 0.6 across Opus + Particle + Neon, yet per-model gate MUST refuse!
      expect(judgeCheckPasses(f.receipt.data.rows, ['openai:gpt-6.2-astra'], blindNeon.data.probes)).toBe(true);
      expect(() => requireJudgeCheck(jcPath, {
        gut,
        models: ['anthropic:claude-opus-5-5', 'google:gemini-4-neon', 'particle:particle-1'],
        staleProbes: blindNeonPath,
      })).toThrow(/per-model judge check fails for google:gemini-4-neon/);

      // Secondary rubric calibration check: missing secondary_rubric or failing secondary kappa must refuse
      expect(() => requireJudgeCheck(jcPath, {
        gut,
        models: ['google:gemini-4-neon'],
        staleProbes: at('good-probes.json', baseProbes),
        secondaryStaleProbes: at('good-probes-2.json', baseProbes),
        rubric: 'single-answer',
        secondaryRubric: 'single-answer',
      })).toThrow(/secondary bridge judge prompt differs/);
      expect(judgeAgreementSecondary([scoredRow, erroredRow])['openai:gpt-6.2-astra']).toBeDefined();
      expect(judgeCheckPassesSecondary([scoredRow], ['openai:gpt-6.2-astra'])).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('keyless run on google:gemini-4-neon with dual rubrics records pre_refresh, conflict-aware primary, and single-answer secondary without outbound fetch', async () => {
    const out = mkdtempSync(join(tmpdir(), 'pq-b1-neon-'));
    const gut = resolveGbrainUnderTest(null);
    const world = generatePinnedQuestionsWorld({ seed: 25, companies: 8 });
    const origFetch = globalThis.fetch;
    let outbound = 0;
    globalThis.fetch = (async () => { outbound += 1; throw new Error('outbound fetch forbidden'); }) as unknown as typeof fetch;
    const saved: Record<string, string | undefined> = {};
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    const byQuestion = new Map(world.companies.map(c => [c.question, c]));
    const calls = new Map<string, number>();
    const transport: ChatTransport = async (opts) => {
      const user = String(opts.messages[opts.messages.length - 1]?.content ?? '');
      const model = String(opts.model ?? 'google:gemini-4-neon');
      const isJudge = opts.system === PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT || opts.system === PINNED_QUESTIONS_JUDGE_PROMPT;
      if (isJudge) {
        const isConflictAware = opts.system === PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT;
        const answer = user.slice(user.indexOf('\nAnswer:\n') + '\nAnswer:\n'.length);
        const labels: Record<string, string> = {};
        for (const line of user.split('\n').filter(l => /^- (city|flagship|ceo|founded): (current|conflicting sources)/.test(l))) {
          const claim = line.slice(2, line.indexOf(':'));
          const [now, was] = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
          const removed = line.includes('(none: removed)');
          const cur = removed ? null : now!, prev = removed ? now : was;
          if (line.includes('conflicting sources') && isConflictAware && cur && prev && wordIn(cur, answer) && wordIn(prev, answer)) {
            labels[claim] = 'correct';
          } else if (!isConflictAware && answer.includes('Notes disagree') && claim === 'city') {
            labels[claim] = 'wrong';
          } else {
            labels[claim] = cur === null ? (wordIn(prev!, answer) ? 'stale' : 'correct')
              : wordIn(cur, answer) ? 'correct' : prev && wordIn(prev, answer) ? 'stale' : 'missing';
          }
        }
        const text = JSON.stringify(labels);
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model, providerId: 'stub', usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      }
      const qline = user.split('\n').find(l => l.startsWith('Question: '))!.slice('Question: '.length);
      const c = byQuestion.get(qline)!;
      const n = (calls.get(c.slug) ?? 0) + 1;
      calls.set(c.slug, n);
      const isContraRefresh = n > 1 && (c.mutation === 'contradict_new_page' || c.mutation === 'contradict_existing_page');
      const v = n === 1 ? c.before : c.after;
      const cite = user.split('\n').filter(l => /^E\d+: /.test(l) && l.includes(c.name)).map(l => l.slice(0, l.indexOf(':'))).slice(0, 1);
      const sentences = CLAIMS.filter(cl => v[cl] !== null).map(cl => ({
        text: cl === 'city' && isContraRefresh
          ? `Notes disagree on ${c.name}'s city: the company page lists ${c.before.city} while a newer note lists ${c.after.city}.`
          : claimSentence(c, cl, v[cl]!),
        cite,
      }));
      const text = JSON.stringify({ sentences, gaps: [] });
      return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model, providerId: 'stub', usage: { input_tokens: 200, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    };
    try {
      const res = await runPinnedQuestionsPaid({
        gut,
        models: ['google:gemini-4-neon'],
        seeds: [25],
        companies: 8,
        output: out,
        mode: { kind: 'keyless', transport },
        rubric: 'conflict-aware',
        secondaryRubric: 'single-answer',
      });
      expect(outbound).toBe(0);
      expect(res.harnessErrors).toEqual([]);
      expect(res.rows).toHaveLength(8);
      expect(res.rows.every(r => r.model === 'google:gemini-4-neon' && r.judge_model === 'openai:gpt-6.2-astra')).toBe(true);
      const contraRows = res.rows.filter(r => r.mutation === 'contradict_new_page' || r.mutation === 'contradict_existing_page');
      expect(contraRows).toHaveLength(2);
      for (const row of contraRows) {
        expect(row.rubric).toBe('conflict-aware');
        expect(row.both_values_disclosed).toBe(true);
        expect(row.correct).toBe(true);
        expect(row.refreshed_secondary?.rubric).toBe('single-answer');
        expect(row.refreshed_secondary?.answer_correct).toBe(false);
        expect(row.pre_refresh).toBeDefined();
        expect(row.pre_refresh?.freshness).toBe('stale');
      }
      const receipt = buildReceipt({
        gut,
        models: ['google:gemini-4-neon'],
        seeds: [25],
        companies: 8,
        stage: 'pilot',
        result: res,
        cost: null,
        startedAt: new Date().toISOString(),
        mode: 'keyless',
        rubric: 'conflict-aware',
        secondaryRubric: 'single-answer',
      }) as unknown as { resolved_config: { wait_ms: number; judge: { rubric: string; secondary_rubric?: string } } };
      expect(receipt.resolved_config.wait_ms).toBe(300_000);
      expect(receipt.resolved_config.judge.rubric).toBe('conflict-aware');
      expect(receipt.resolved_config.judge.secondary_rubric).toBe('single-answer');
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('r1/outside-voice#1..#6: B1 frontier default omits particle-1, locks --companies 24, enforces interim stop, binds R138 panel receipt, catches judge_output_not_json in secFailed, and aligns secondary stale-probes receipt', async () => {
    expect(B1_FRONTIER_MODELS_UNDER_TEST).toEqual([
      'anthropic:claude-opus-5-5',
      'openai:gpt-6.2-sol',
      'google:gemini-4-neon',
    ]);

    const out = mkdtempSync(join(tmpdir(), 'pq-b1-harden-'));
    const gut = resolveGbrainUnderTest(null);
    const world = generatePinnedQuestionsWorld({ seed: 25, companies: 8 });
    try {
      // #2 & #3 CLI guards: off-protocol --companies and post-interim counted seeds refuse before opening ledger
      const badCompanies = spawnSync(
        'bun',
        ['eval/runner/pinned-questions-paid.ts', '--campaign', 'b1', '--stage', 'counted', '--companies', '16', '--output', out],
        { env: keylessEnv(), encoding: 'utf8' },
      );
      expect(badCompanies.status).toBe(2);
      expect(badCompanies.stderr).toContain('--companies 24');

      const postInterim = spawnSync(
        'bun',
        ['eval/runner/pinned-questions-paid.ts', '--campaign', 'b1', '--stage', 'counted', '--seeds', '31,36', '--output', out],
        { env: keylessEnv(), encoding: 'utf8' },
      );
      expect(postInterim.status).toBe(2);
      expect(postInterim.stderr).toContain('half-N interim');

      // #5 secondaryBridgeFailed and unitTransient catch judge_output_not_json and missing secondary verdicts
      const baseGrade: GradedAnswer = {
        sentences: ['s'],
        judge_labels: { city: 'correct', flagship: 'correct', ceo: 'correct', founded: 'correct' },
        judge_error: null,
        answer_correct: true,
        rule_labels: { city: 'correct', flagship: 'correct', ceo: 'correct', founded: 'correct' },
        rule_correct: true,
        judge_usage: { calls: 1, input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 },
      };
      const rowJsonErr: PaidRow = {
        model: 'google:gemini-4-neon',
        seed: 25,
        company: world.companies[0]!.slug,
        mutation: 'contradict_new_page',
        affected: ['city'],
        judge_model: 'openai:gpt-6.2-astra',
        pin: { status: 'published', mode: 'full', error: null, failure_message: null, safety_finish: null, cost_usd: null, usage: baseGrade.judge_usage },
        refresh: { status: 'published', mode: 'full', error: null, failure_message: null, safety_finish: null, cost_usd: null, usage: baseGrade.judge_usage, freshness: 'fresh', stale_sentences: 0 },
        first: baseGrade,
        refreshed: { ...baseGrade, stale: [false] },
        refreshed_secondary: { ...baseGrade, judge_labels: null, answer_correct: null, judge_error: 'judge_output_not_json', rubric: 'single-answer', correct: null },
        rubric: 'conflict-aware',
        outcome: 'published',
        correct: true,
      };
      expect(secondaryBridgeFailed(rowJsonErr)).toBe(true);
      expect(unitTransient([rowJsonErr])).toBe(true);
      expect(secondaryBridgeFailed({ correct: true, refreshed_secondary: undefined })).toBe(true);
      expect(secondaryBridgeFailed({ correct: true, refreshed_secondary: { ...baseGrade, rubric: 'single-answer', correct: true } })).toBe(false);

      // #5 E2E keyless run where secondary judge returns invalid JSON twice -> harnessErrors non-empty and publishable false
      const transportBadSec: ChatTransport = async (opts) => {
        const user = String(opts.messages[opts.messages.length - 1]?.content ?? '');
        const model = String(opts.model ?? 'google:gemini-4-neon');
        if (opts.system === PINNED_QUESTIONS_JUDGE_PROMPT) {
          return { text: 'NOT JSON', blocks: [{ type: 'text', text: 'NOT JSON' }], stopReason: 'end', model, providerId: 'stub', usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } };
        }
        if (opts.system === PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT) {
          const text = JSON.stringify({ city: 'correct', flagship: 'correct', ceo: 'correct', founded: 'correct' });
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model, providerId: 'stub', usage: { input_tokens: 50, output_tokens: 15, cache_read_tokens: 0, cache_creation_tokens: 0 } };
        }
        const qline = user.split('\n').find(l => l.startsWith('Question: '))!.slice('Question: '.length);
        const c = world.companies.find(x => x.question === qline)!;
        const cite = user.split('\n').filter(l => /^E\d+: /.test(l) && l.includes(c.name)).map(l => l.slice(0, l.indexOf(':'))).slice(0, 1);
        const sentences = CLAIMS.filter(cl => c.after[cl] !== null).map(cl => ({ text: claimSentence(c, cl, c.after[cl]!), cite }));
        const text = JSON.stringify({ sentences, gaps: [] });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model, providerId: 'stub', usage: { input_tokens: 100, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      };
      const badSecRes = await runPinnedQuestionsPaid({
        gut,
        models: ['google:gemini-4-neon'],
        seeds: [25],
        companies: 8,
        output: join(out, 'bad-sec'),
        mode: { kind: 'keyless', transport: transportBadSec },
        rubric: 'conflict-aware',
        secondaryRubric: 'single-answer',
      });
      expect(badSecRes.harnessErrors.some(e => e.includes('secondary bridge judge failed'))).toBe(true);

      // #6 buildStaleProbesReceipt for secondary rubric uses judgeAgreementSecondary / judgeCheckPassesSecondary
      const goodPrimaryGrade = (ok: boolean): GradedAnswer => ({
        sentences: ['s'],
        judge_labels: { city: ok ? 'correct' : 'wrong', flagship: 'correct', ceo: 'correct', founded: 'correct' },
        judge_error: null,
        answer_correct: ok,
        rule_labels: { city: ok ? 'correct' : 'stale', flagship: 'correct', ceo: 'correct', founded: 'correct' },
        rule_correct: ok,
        judge_usage: baseGrade.judge_usage,
      });
      const failingSecondaryGrade = (ok: boolean): GradedAnswer => ({
        ...goodPrimaryGrade(ok),
        answer_correct: !ok, // systematically inverted on secondary -> kappa < 0!
      });
      const syntheticRows: PaidRow[] = Array.from({ length: 60 }, (_, i) => ({
        ...rowJsonErr,
        company: world.companies[i % world.companies.length]!.slug,
        first: goodPrimaryGrade(i % 2 === 0),
        refreshed: { ...goodPrimaryGrade(i % 2 === 1), stale: [false] },
        refreshed_secondary: { ...failingSecondaryGrade(i % 2 === 1), rubric: 'single-answer', correct: i % 2 === 0 },
      }));
      const syntheticProbes: StaleProbe[] = Array.from({ length: 60 }, (_, i) => ({
        model: 'google:gemini-4-neon',
        seed: 25,
        company: world.companies[i % world.companies.length]!.slug,
        mutation: 'edit_claim_page',
        judge_model: 'openai:gpt-6.2-astra',
        graded: failingSecondaryGrade(i % 2 === 0),
      }));
      const jcFake = { rows: syntheticRows, worlds: new Map([[25, world]]), sha256: 'abc123' };
      const secReceipt = buildStaleProbesReceipt({
        gut,
        models: ['google:gemini-4-neon'],
        judgeCheck: jcFake,
        probes: syntheticProbes,
        harnessErrors: [],
        cost: null,
        startedAt: new Date().toISOString(),
        mode: 'keyless',
        rubric: 'single-answer',
        secondary: true,
      }) as unknown as { verdict: string; data: { summary: { judge_agreement: Record<string, { kappa: number | null }> } } };
      expect(secReceipt.verdict).toBe('fail');
      expect((secReceipt.data.summary.judge_agreement['openai:gpt-6.2-astra']?.kappa ?? 1)).toBeLessThan(0.6);

      // #4 requireJudgeCheck with requirePanel: true refuses missing/invalid panel receipt and passes with valid 3-family R138 receipt
      const w4 = generatePinnedQuestionsWorld({ seed: 25, companies: 24 });
      const w5 = generatePinnedQuestionsWorld({ seed: 26, companies: 24 });
      const w6 = generatePinnedQuestionsWorld({ seed: 27, companies: 24 });
      const w7 = generatePinnedQuestionsWorld({ seed: 28, companies: 24 });
      const allW = [w4, w5, w6, w7];
      const rowsForJc: PaidRow[] = [];
      const probesForJc: StaleProbe[] = [];
      for (const w of allW) {
        for (const c of w.companies) {
          const firstSents = CLAIMS.filter(cl => c.before[cl] !== null).map(cl => claimSentence(c, cl, c.before[cl]!));
          const afterSents = CLAIMS.filter(cl => c.after[cl] !== null).map(cl => claimSentence(c, cl, c.after[cl]!));
          const rlFirst = conflictAwareRuleLabels(c, 'first', firstSents);
          const rlAfter = conflictAwareRuleLabels(c, 'refreshed', afterSents);
          const rlFirstOk = Object.values(rlFirst).includes('ambiguous') ? null : Object.values(rlFirst).every(l => l === 'correct');
          const rlAfterOk = Object.values(rlAfter).includes('ambiguous') ? null : Object.values(rlAfter).every(l => l === 'correct');
          rowsForJc.push({
            ...rowJsonErr,
            seed: w.seed,
            company: c.slug,
            mutation: c.mutation,
            affected: [...c.affected],
            first: { ...baseGrade, sentences: firstSents, rule_labels: rlFirst, rule_correct: rlFirstOk, answer_correct: rlFirstOk ?? true },
            refreshed: { ...baseGrade, sentences: afterSents, rule_labels: rlAfter, rule_correct: rlAfterOk, answer_correct: rlAfterOk ?? true, stale: afterSents.map(() => false) },
            refreshed_secondary: undefined,
          });
          if (c.affected.length > 0) {
            const rlStale = conflictAwareRuleLabels(c, 'refreshed', firstSents);
            const rlStaleOk = Object.values(rlStale).includes('ambiguous') ? null : Object.values(rlStale).every(l => l === 'correct');
            probesForJc.push({
              model: 'google:gemini-4-neon',
              seed: w.seed,
              company: c.slug,
              mutation: c.mutation,
              judge_model: 'openai:gpt-6.2-astra',
              graded: { ...baseGrade, sentences: firstSents, rule_labels: rlStale, rule_correct: rlStaleOk, answer_correct: rlStaleOk ?? false },
            });
          }
        }
      }
      const jcObj = {
        category: 'pinned-questions-paid',
        run_status: 'completed',
        publishable: true,
        gbrain_version: gut.version,
        resolved_config: {
          mode: 'paid',
          stage: 'judge-check',
          models: [{ model: 'google:gemini-4-neon', role: 'model under test' }],
          judge: { rubric: 'conflict-aware', prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT).digest('hex') },
          seeds: [25, 26, 27, 28],
          companies_per_seed: 24,
          runner_source_sha256: RUNNER_SOURCE_SHA256,
          gbrain_overlay: overlaySummary(gut),
        },
        hashes: Object.fromEntries(allW.map(w => [`ledger_seed_${w.seed}`, w.fingerprint])),
        data: { rows: rowsForJc },
      };
      const jcPath = join(out, 'jc.json');
      writeFileSync(jcPath, JSON.stringify(jcObj));
      const jcSha = createHash('sha256').update(readFileSync(jcPath)).digest('hex');
      const probesObj = {
        category: 'pinned-questions-paid',
        run_status: 'completed',
        publishable: true,
        gbrain_version: gut.version,
        resolved_config: {
          mode: 'paid',
          stage: 'stale-probes',
          judge: { rubric: 'conflict-aware', prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT).digest('hex') },
          judge_check_receipt_sha256: jcSha,
          runner_source_sha256: RUNNER_SOURCE_SHA256,
          gbrain_overlay: overlaySummary(gut),
        },
        data: { probes: probesForJc },
      };
      const probesPath = join(out, 'probes.json');
      writeFileSync(probesPath, JSON.stringify(probesObj));

      // Missing panel receipt MUST refuse when requirePanel: true
      expect(() =>
        requireJudgeCheck(jcPath, {
          gut,
          models: ['google:gemini-4-neon'],
          staleProbes: probesPath,
          rubric: 'conflict-aware',
          requirePanel: true,
        }),
      ).toThrow(/R138 3-family panel receipt/);

      // Valid bound 3-family R138 panel receipt MUST pass
      const voters = panelFor('openai:gpt-6.2-astra', 'family', { minFamilies: 3 });
      const pLabels: PanelLabel[] = [];
      const pVerdicts: Record<string, string> = {};
      for (let i = 0; i < 110; i++) {
        const id = 'pq-' + i;
        const g = i % 2 === 0 ? 'correct' : 'stale';
        const votes = voters.map(v => ({ model: v.model, label: g, error: null }));
        pLabels.push({ id, votes, label: majority(votes, voters) });
        pVerdicts[id] = g;
      }
      const panelReceipt = buildB1PanelReceipt({
        track: 'pinned-questions-paid',
        mode: 'paid',
        gut,
        judgeCheckReceiptSha256: jcSha,
        judgePromptSha256: createHash('sha256').update(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT).digest('hex'),
        arms: [{
          arm: 'google:gemini-4-neon',
          judge: 'openai:gpt-6.2-astra',
          voters,
          labels: pLabels,
          verdicts: pVerdicts,
          classes: ['correct', 'stale'],
        }],
      });
      const panelPath = join(out, 'panel.json');
      writeFileSync(panelPath, JSON.stringify(panelReceipt));
      const okCheck = requireJudgeCheck(jcPath, {
        gut,
        models: ['google:gemini-4-neon'],
        staleProbes: probesPath,
        rubric: 'conflict-aware',
        panelReceipt: panelPath,
        requirePanel: true,
      });
      expect(okCheck.panelReceiptSha256).toHaveLength(64);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('readJudgeEstimateRows validates prompt SHA, paid completion, and required judge coverage for isolated-window preflight sizing', () => {
    const d = mkdtempSync(join(tmpdir(), 'pq-b1-est-from-'));
    try {
      const u = { calls: 1, input_tokens: 400, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 };
      const g = { sentences: ['ok'], judge_labels: null, judge_error: null, answer_correct: true, rule_labels: {}, rule_correct: true, judge_usage: u };
      const mkReceipt = (overrides: Record<string, unknown> = {}) => ({
        category: 'pinned-questions-paid',
        run_status: 'completed',
        resolved_config: {
          mode: 'paid',
          stage: 'judge-check',
          judge: {
            rubric: 'conflict-aware',
            prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT).digest('hex'),
            secondary_rubric: 'single-answer',
            secondary_prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_JUDGE_PROMPT).digest('hex'),
          },
        },
        data: { rows: [{ model: 'google:gemini-4-neon', judge_model: 'openai:gpt-6.2-astra', first: g, refreshed: g }] },
        ...overrides,
      });
      const goodPath = join(d, 'good.json');
      writeFileSync(goodPath, JSON.stringify(mkReceipt()));
      const rows = readJudgeEstimateRows(goodPath, { models: ['particle:particle-1'], rubric: 'conflict-aware', secondaryRubric: 'single-answer' });
      expect(rows).toHaveLength(1);
      const measured = measuredJudge(rows);
      expect(estimateUsd(['particle:particle-1'], 1, 24, undefined, measured, { secondaryRubric: 'single-answer' })).toBeLessThan(1.0);
      expect(estimateUsd(['particle:particle-1'], 1, 24, undefined, null, { secondaryRubric: 'single-answer' })).toBeGreaterThan(40.0);

      // Missing judge coverage (Opus-only receipt cannot price Astra-judged particle-1)
      const wrongJudgePath = join(d, 'wrong-judge.json');
      writeFileSync(wrongJudgePath, JSON.stringify(mkReceipt({ data: { rows: [{ model: 'openai:gpt-6.2-sol', judge_model: 'anthropic:claude-opus-5-5', first: g, refreshed: g }] } })));
      expect(() => readJudgeEstimateRows(wrongJudgePath, { models: ['particle:particle-1'], rubric: 'conflict-aware', secondaryRubric: 'single-answer' })).toThrow(/no measured judge calls for openai:gpt-6.2-astra/);

      // Wrong rubric prompt SHA must refuse
      expect(() => readJudgeEstimateRows(goodPath, { models: ['particle:particle-1'], rubric: 'single-answer' })).toThrow(/prompt_sha256 differs/);

      // Keyless receipt must refuse
      const keylessPath = join(d, 'keyless.json');
      writeFileSync(keylessPath, JSON.stringify(mkReceipt({ resolved_config: { mode: 'keyless', judge: { prompt_sha256: createHash('sha256').update(PINNED_QUESTIONS_CONFLICT_AWARE_JUDGE_PROMPT).digest('hex') } } })));
      expect(() => readJudgeEstimateRows(keylessPath, { models: ['particle:particle-1'], rubric: 'conflict-aware' })).toThrow(/completed paid/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
