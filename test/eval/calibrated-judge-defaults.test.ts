import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALIBRATED_JUDGE_CALIBRATION_DOC,
  CALIBRATED_JUDGE_FOR_GOOGLE,
  CALIBRATED_JUDGE_PRIMARY,
  CALIBRATED_JUDGE_SETTINGS,
  INSTRUMENTS,
  crossFamilyJudgeProblem,
  defaultJudgeForReader,
  modelFamilyOf,
  retiringJudgeProblem,
} from '../../eval/runner/memory-qa/instruments.ts';
import { DEFAULT_JUDGE as LEGACY_QA_DEFAULT_JUDGE } from '../../eval/runner/memory-qa/qa.ts';
import {
  ChatClient,
  DEFAULT_JUDGE as QA_V2_DEFAULT_JUDGE,
  chatCacheKey,
  defaultJudgeFor,
  hasJudgeRoute,
  judgeAnswer,
  judgeResponse,
  normalizeChatModel,
} from '../../eval/runner/memory-qa/qa-v2.ts';
import { parseRunArgs as parseGbrainRunArgs } from '../../eval/runner/memory-qa/run.ts';
import { armRunHash, parseRunArgs as parseSystemRunArgs } from '../../eval/runner/memory-qa/run-systems.ts';
import { compatRequest } from '../../eval/runner/providers/openai-compatible.ts';
import { defaultP4JudgeFor, validateP4Judges } from '../../eval/runner/p4-stream/run.ts';
import { resolveFeedbackJudge } from '../../eval/runner/feedback-think-replay.ts';
import { checkJudgeRepeatCompatibility } from '../../eval/runner/judge-repeat.ts';
import { rawSha256, type JudgmentRecord } from '../../eval/runner/memory-qa/records.ts';
import { BudgetRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import { DEFAULT_ROUTE_CAPS, MeteringProxy, keylessKeys, keylessUpstream } from '../../eval/runner/metering-proxy.ts';
import { DEFAULT_ROUTE_CLASSES } from '../../eval/runner/shootout-cell.ts';

const ROOT = join(import.meta.dir, '../..');
const RUN = join(ROOT, 'eval/runner/memory-qa/run.ts');
const QA_PINNED_SHA256 = '88c2c28c24a7e38b165687c01d7141b0eb4bad97f83ace011c9507986788b1f7';
const ARMS_PINNED_SHA256 = 'de698694efb611a41f28e30f6fc0790a8ada96e88075c38ee9226d9245e747b1';

const temps: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'calibrated-judge-defaults-'));
  temps.push(d);
  return d;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: Record<string, string | undefined> = {
    ...process.env,
    OPENAI_API_KEY: 'keyless-test',
    ANTHROPIC_API_KEY: 'keyless-test',
    GEMINI_API_KEY: 'keyless-test',
    PARTICLE_API_KEY: 'keyless-test',
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1beta/openai',
    PARTICLE_BASE_URL: 'http://127.0.0.1:1/v1',
    BRAINBENCH_BUDGET_LEDGER: '',
    ...env,
  };
  for (const [k, v] of Object.entries(cleanEnv)) if (v === undefined) delete cleanEnv[k];
  const proc = Bun.spawn([process.execPath, RUN, ...args], { cwd: ROOT, env: cleanEnv as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('C1 calibrated cross-family frontier judge defaults', () => {
  test('instruments.ts, qa-v2.ts, p4-stream, and feedback-think-replay use calibrated cross-family defaults while preserving historical pins', () => {
    expect(CALIBRATED_JUDGE_PRIMARY).toBe('gemini:gemini-4-neon');
    expect(CALIBRATED_JUDGE_FOR_GOOGLE).toBe('anthropic:claude-opus-5-5');
    expect(CALIBRATED_JUDGE_SETTINGS[CALIBRATED_JUDGE_PRIMARY]).toEqual({ effort: 'low', temperature: 0, max_tokens: 2048 });
    expect(existsSync(join(ROOT, CALIBRATED_JUDGE_CALIBRATION_DOC))).toBe(true);

    // Every non-Google reader defaults to gemini:gemini-4-neon; Google readers default to anthropic:claude-opus-5-5.
    expect(defaultJudgeForReader('anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('openai:gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('particle:particle-1')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    expect(defaultJudgeForReader('gemini-4-neon')).toBe('anthropic:claude-opus-5-5');

    for (const bench of ['lme-s', 'custody', 'locomo', 'beam-100k', 'beam-500k', 'beam-1m', 'fixture']) {
      expect(QA_V2_DEFAULT_JUDGE[bench]).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'openai:gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'particle:particle-1')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    }
    expect(defaultJudgeFor('unknown-bench', 'anthropic:claude-opus-5-5')).toBeUndefined();

    // P4-stream per-cell cross-family defaults, credential preflight, and resume guard.
    expect(defaultP4JudgeFor('lme-s', 'claude-opus-5-5')).toBe('gemini:gemini-4-neon');
    expect(defaultP4JudgeFor('lme-s', 'gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultP4JudgeFor('lme-s', 'gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    const p4Dir = tmp();
    expect(validateP4Judges('lme-s', ['claude-opus-5-5', 'gpt-6.2-sol'], undefined, p4Dir, { GEMINI_API_KEY: 'k' }))
      .toEqual({ 'claude-opus-5-5': 'gemini:gemini-4-neon', 'gpt-6.2-sol': 'gemini:gemini-4-neon' });
    // Unsupported p4-stream readers (no transport in p4-stream/model.ts) and particle judges fail before paid work.
    expect(() => validateP4Judges('lme-s', ['gemini-4-neon'], undefined, p4Dir, { ANTHROPIC_API_KEY: 'k' })).toThrow(/unsupported p4-stream reader/);
    expect(() => validateP4Judges('lme-s', ['particle-1'], undefined, p4Dir, { GEMINI_API_KEY: 'k' })).toThrow(/unsupported p4-stream reader/);
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], 'particle:particle-1', p4Dir, { PARTICLE_API_KEY: 'k' })).toThrow(/particle-1 never judges/);
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], undefined, p4Dir, {})).toThrow(/GEMINI_API_KEY/);
    expect(() => validateP4Judges('lme-s', ['gpt-6.2-sol'], 'openai:gpt-4.1-mini', p4Dir, { OPENAI_API_KEY: 'k' })).toThrow(/same model family/);
    // Unverifiable pre-upgrade rows (no judge_models and no space-separated --judge-model in argv) refuse for ANY model subset.
    writeFileSync(join(p4Dir, 'rows.ndjson'), '{"id":"q1__A__claude-opus-5-5"}\n');
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], undefined, p4Dir, { GEMINI_API_KEY: 'k' })).toThrow(/no verifiable judge record; use a fresh --output/);
    expect(() => validateP4Judges('lme-s', ['gpt-6.2-sol'], 'anthropic:claude-opus-5-5', p4Dir, { ANTHROPIC_API_KEY: 'k' })).toThrow(/no verifiable judge record; use a fresh --output/);
    // Equals-form --judge-model=... was ignored by historical flag(), so it is NOT treated as verifiable.
    writeFileSync(join(p4Dir, 'run.json'), JSON.stringify({ argv: ['--benchmark', 'lme-s', '--judge-model=openai:gpt-4.1-mini'] }));
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], 'openai:gpt-4.1-mini', p4Dir, { OPENAI_API_KEY: 'k' })).toThrow(/no verifiable judge record; use a fresh --output/);
    // Pre-upgrade rows whose run.json argv recorded space-separated --judge-model ARE verifiable and preserved even on another model's subset run.
    writeFileSync(join(p4Dir, 'run.json'), JSON.stringify({ argv: ['--benchmark', 'lme-s', '--judge-model', 'openai:gpt-4.1-mini'] }));
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], undefined, p4Dir, { GEMINI_API_KEY: 'k' })).toThrow(/judged by openai:gpt-4.1-mini/);
    const legacySubset = validateP4Judges('lme-s', ['gpt-6.2-sol'], 'anthropic:claude-opus-5-5', p4Dir, { ANTHROPIC_API_KEY: 'k' });
    expect(legacySubset).toEqual({ 'claude-opus-5-5': 'openai:gpt-4.1-mini', 'gpt-6.2-sol': 'anthropic:claude-opus-5-5' });
    writeFileSync(join(p4Dir, 'run.json'), JSON.stringify({ argv: ['--models', 'gpt-6.2-sol', '--judge-model', 'anthropic:claude-opus-5-5'], judge_models: legacySubset }));
    expect(() => validateP4Judges('lme-s', ['claude-opus-5-5'], 'gemini:gemini-4-neon', p4Dir, { GEMINI_API_KEY: 'k' })).toThrow(/judged by openai:gpt-4.1-mini/);
    expect(validateP4Judges('lme-s', ['claude-opus-5-5'], 'openai:gpt-4.1-mini', p4Dir, { OPENAI_API_KEY: 'k' }))
      .toEqual({ 'claude-opus-5-5': 'openai:gpt-4.1-mini', 'gpt-6.2-sol': 'anthropic:claude-opus-5-5' });

    // feedback-think-replay judge resolution, effective temperature, cross-family guard, particle refusal, and credential preflight.
    const fbOpus = resolveFeedbackJudge('anthropic:claude-opus-5-5', undefined, undefined, { GEMINI_API_KEY: 'k' });
    expect(fbOpus.judgeModel).toBe('gemini:gemini-4-neon');
    expect(fbOpus.judgeTemperature).toBe(0);
    const fbNeon = resolveFeedbackJudge('gemini:gemini-4-neon', undefined, undefined, { ANTHROPIC_API_KEY: 'k' });
    expect(fbNeon.judgeModel).toBe('anthropic:claude-opus-5-5');
    expect(fbNeon.judgeTemperature).toBeNull();
    expect(() => resolveFeedbackJudge('gemini:gemini-4-neon', 'anthropic:claude-opus-5-5', 0.5, { ANTHROPIC_API_KEY: 'k' })).toThrow(/does not accept a custom --judge-temperature/);
    expect(() => resolveFeedbackJudge('anthropic:claude-opus-5-5', 'particle:particle-1', undefined, { PARTICLE_API_KEY: 'k' })).toThrow(/particle-1 never judges/);
    expect(() => resolveFeedbackJudge('anthropic:claude-opus-5-5', undefined, undefined, {})).toThrow(/GEMINI_API_KEY/);
    expect(() => resolveFeedbackJudge('gemini:gemini-4-neon', 'gemini:gemini-4-neon', undefined, { GEMINI_API_KEY: 'k' })).toThrow(/same model family/);
    expect(() => resolveFeedbackJudge('anthropic:claude-opus-5-5', 'bogus:model', undefined, { GEMINI_API_KEY: 'k' })).toThrow(/no judge route/);

    // Retrieval-only (--qa none) preserves legacy qa.judge so existing retrieval-only run hashes stay unchanged.
    const retOut = join(tmp(), 'ret');
    expect(parseGbrainRunArgs(['--benchmark', 'lme-s', '--output', retOut]).qa.judge).toBe(LEGACY_QA_DEFAULT_JUDGE['lme-s']);
    expect(parseSystemRunArgs(['--benchmark', 'lme-s', '--system', 'fake', '--output', retOut]).qa.judge).toBe(LEGACY_QA_DEFAULT_JUDGE['lme-s']);

    // Byte-pinned qa.ts, arms.ts, and all 7 frozen instrument hashes stay intact.
    const qaSha = createHash('sha256').update(readFileSync(join(ROOT, 'eval/runner/memory-qa/qa.ts'))).digest('hex');
    const armsSha = createHash('sha256').update(readFileSync(join(ROOT, 'eval/runner/memory-qa/arms.ts'))).digest('hex');
    expect(qaSha).toBe(QA_PINNED_SHA256);
    expect(armsSha).toBe(ARMS_PINNED_SHA256);
    expect(INSTRUMENTS['lme-s']!.canonical_judge).toBe('openai:gpt-4o-2024-08-06');
    expect(INSTRUMENTS['beam-500k']!.canonical_judge).toBe('openai:gpt-4.1-mini');
    expect(retiringJudgeProblem(INSTRUMENTS['lme-s']!, undefined)).toContain('has no default judge');
    expect(retiringJudgeProblem(INSTRUMENTS['beam-500k']!, 'openai:gpt-4.1-mini')).toBeNull();
  });

  test('gemini:gemini-4-neon judge sends low/2048/temp 0 without caching truncations, while low-effort readers keep 16000 floor and particle omits temperature', async () => {
    const fakeEnv = { GEMINI_API_KEY: 'keyless-test', PARTICLE_API_KEY: 'keyless-test' };
    const judgeReq = compatRequest('gemini:gemini-4-neon', [{ role: 'user', content: 'Grade this answer.' }], { effort: 'low', temperature: 0, maxOutputTokens: 2048, outputFloor: 2048 }, fakeEnv);
    expect(judgeReq.body).toMatchObject({ model: 'gemini-4-neon', reasoning_effort: 'low', max_completion_tokens: 2048, temperature: 0 });
    expect(judgeReq.sent.effort_sent).toBe('low');
    expect(judgeReq.sent.output_limit).toBe(2048);
    expect(judgeReq.sent.temperature_sent).toBe(0);

    // Reader calls (without judge outputFloor override) ALWAYS keep the 16,000-token floor even at low/minimal effort.
    for (const effort of ['minimal', 'low', 'medium', 'high'] as const) {
      const readerReq = compatRequest('gemini:gemini-4-neon', [{ role: 'user', content: 'Answer this question.' }], { effort, maxOutputTokens: 1024 }, fakeEnv);
      expect(readerReq.body).toMatchObject({ model: 'gemini-4-neon', reasoning_effort: effort, max_completion_tokens: 16_000 });
      expect('temperature' in readerReq.body).toBe(false);
    }

    const particleReq = compatRequest('particle:particle-1', [{ role: 'user', content: 'Answer this question.' }], { effort: 'low', temperature: 0, maxOutputTokens: 2048, outputFloor: 2048 }, fakeEnv);
    expect('temperature' in particleReq.body).toBe(false);

    // chatCacheKey separates sent_temperature when set (0) vs omitted (null).
    const kTemp0 = chatCacheKey('gemini:gemini-4-neon', 'prompt', { maxTokens: 2048, outputFloor: 2048, replicate: 0, effort: 'low', temperature: 0 });
    const kNoTemp = chatCacheKey('gemini:gemini-4-neon', 'prompt', { maxTokens: 2048, outputFloor: 2048, replicate: 0, effort: 'low', temperature: null });
    expect(kTemp0).not.toBe(kNoTemp);

    // armRunHash separates calibrated vs uncalibrated judge settings while keeping byte-pinned arms.ts untouched.
    const sampleArm = { id: 'a1', policy: 'fixed-evidence' as const, context: 'native', budget_tokens: 2000, reader: { id: 'opus', model: 'anthropic:claude-opus-5-5', slice: null } };
    const hCal = armRunHash('run1', sampleArm, 'gemini:gemini-4-neon', 1, CALIBRATED_JUDGE_SETTINGS['gemini:gemini-4-neon']);
    const hLegacy = armRunHash('run1', sampleArm, 'gemini:gemini-4-neon', 1, null);
    expect(hCal).not.toBe(hLegacy);

    // Loopback stub proves judgeResponse and judgeAnswer send calibrated Gemini settings AND judgeAnswer does not cache truncated replies.
    const seenBodies: Array<Record<string, unknown>> = [];
    let truncateNext = false;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        seenBodies.push(await req.json() as Record<string, unknown>);
        if (truncateNext) {
          truncateNext = false;
          return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 12, completion_tokens: 2048 } });
        }
        return Response.json({ choices: [{ message: { content: 'yes' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 2 } });
      },
    });
    const prevKey = process.env.GEMINI_API_KEY;
    const prevUrl = process.env.GEMINI_OPENAI_BASE_URL;
    const prevCache = process.env.GBRAIN_EVALS_QA_CACHE;
    const cacheDir = join(tmp(), 'qa-cache');
    process.env.GEMINI_API_KEY = 'keyless-test';
    process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${srv.port}/v1beta/openai`;
    process.env.GBRAIN_EVALS_QA_CACHE = cacheDir;
    try {
      const chat = new ChatClient(cacheDir);
      const q = { id: 'q1', conversation: 'c1', question: 'What color?', answer: 'blue', category: 'single-session-user', abstention: false, gold: [] };
      const r1 = await judgeResponse(chat, 'lme-s', 'gemini:gemini-4-neon', q, 'blue', 0);
      const r2 = await judgeAnswer(chat, INSTRUMENTS['lme-s']!, q, 'blue', { judge: 'gemini:gemini-4-neon', judgeReplicate: 1 });
      const rPinned = await judgeAnswer(chat, INSTRUMENTS['lme-s']!, q, 'blue', { judge: 'gemini:gemini-4-neon', judgeReplicate: 3, settings: { effort: 'low', max_tokens: 2048 } });
      expect(r1).toBe(1);
      expect(r2.score).toBe(1);
      expect(r2.settings).toEqual({ effort: 'low', max_tokens: 2048 });
      expect(rPinned.score).toBe(1);
      // judge-repeat resume compatibility: matching calibrated row passes, pre-PR uncalibrated Neon row refuses.
      const baseRec: JudgmentRecord = {
        answer_id: 'a'.repeat(64), instrument_id: 'lme-s', instrument_sha256: INSTRUMENTS['lme-s']!.sha256,
        judge: 'gemini:gemini-4-neon', judge_replicate: 0, temperature: 0, score: 1, parse_ok: true,
        raw_sha256: rawSha256(['yes']), outcome: 'scored', settings: { effort: 'low', max_tokens: 2048 },
      };
      expect(() => checkJudgeRepeatCompatibility([baseRec], INSTRUMENTS['lme-s']!, 'gemini:gemini-4-neon', 'judgments.ndjson')).not.toThrow();
      const preUpgradeRec: JudgmentRecord = { ...baseRec, temperature: null, settings: undefined };
      expect(() => checkJudgeRepeatCompatibility([preUpgradeRec], INSTRUMENTS['lme-s']!, 'gemini:gemini-4-neon', 'judgments.ndjson')).toThrow(/incompatible settings/);
      expect(seenBodies).toHaveLength(3);
      for (const b of seenBodies) {
        expect(b.model).toBe('gemini-4-neon');
        expect(b.reasoning_effort).toBe('low');
        expect(b.max_completion_tokens).toBe(2048);
        expect(b.temperature).toBe(0);
      }
      // A truncated reply on replicate 2 (maxAttempts: 1) must NOT be cached, so a retry hits upstream again and succeeds.
      truncateNext = true;
      const truncated = await judgeAnswer(chat, INSTRUMENTS['lme-s']!, q, 'blue', { judge: 'gemini:gemini-4-neon', judgeReplicate: 2, maxAttempts: 1 });
      expect(truncated.outcome).toBe('judge_error');
      const retried = await judgeAnswer(chat, INSTRUMENTS['lme-s']!, q, 'blue', { judge: 'gemini:gemini-4-neon', judgeReplicate: 2, maxAttempts: 1 });
      expect(retried.outcome).toBe('scored');
      expect(seenBodies).toHaveLength(5);
    } finally {
      srv.stop(true);
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = prevUrl;
      if (prevCache === undefined) delete process.env.GBRAIN_EVALS_QA_CACHE; else process.env.GBRAIN_EVALS_QA_CACHE = prevCache;
    }
  });
});

describe('PR #701 follow-up hardening #1 and #2 in memory-qa preflight', () => {
  test('normalizeChatModel and hasJudgeRoute validate provider prefixes and model roles', () => {
    expect(normalizeChatModel('gpt-6.2-sol')).toBe('openai:gpt-6.2-sol');
    expect(normalizeChatModel('gpt-6.2-astra')).toBe('openai:gpt-6.2-astra');
    expect(normalizeChatModel('openai:gpt-6.2-sol')).toBe('openai:gpt-6.2-sol');
    expect(normalizeChatModel('particle-1')).toBe('particle-1');
    expect(normalizeChatModel('gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeChatModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(hasJudgeRoute('gemini:gemini-4-neon')).toBe(true);
    expect(hasJudgeRoute('gemini:gemini-4-argon')).toBe(true);
    expect(hasJudgeRoute('anthropic:claude-opus-5-5')).toBe(true);
    expect(hasJudgeRoute('openai:gpt-6.2-astra')).toBe(true);
    expect(hasJudgeRoute('bogus:gpt-6.2-sol')).toBe(false);
    expect(hasJudgeRoute('gemini-4-neon')).toBe(false);
    expect(hasJudgeRoute('openai:')).toBe(false);
    expect(hasJudgeRoute('anthropic:')).toBe(false);
    expect(hasJudgeRoute('anthropic:made-up-model')).toBe(false);
    expect(hasJudgeRoute('openai:made-up-model')).toBe(false);
    expect(modelFamilyOf('gpt-6.2-sol')).toBe('openai');
    expect(modelFamilyOf('gemini:gemini-4-neon')).toBe('google');
    expect(modelFamilyOf('anthropic:claude-opus-5-5')).toBe('anthropic');
    expect(modelFamilyOf('particle:particle-1')).toBe('particle');
  });

  test('crossFamilyJudgeProblem refuses every same-family reader/judge pair and permits cross-family pairs', () => {
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'gemini:gemini-4-neon')).toContain('google');
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'gemini:gemini-4-argon')).toContain('google');
    expect(crossFamilyJudgeProblem('openai:gpt-6.2-sol', 'openai:gpt-6.2-astra')).toContain('openai');
    expect(crossFamilyJudgeProblem('gpt-6.2-sol', 'openai:gpt-4.1-mini')).toContain('openai');
    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'anthropic:claude-opus-5-5')).toContain('anthropic');
    expect(crossFamilyJudgeProblem('particle:particle-1', 'particle:particle-1')).toContain('particle');

    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('openai:gpt-6.2-sol', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('particle:particle-1', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'anthropic:claude-opus-5-5')).toBeNull();
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'openai:gpt-6.2-astra')).toBeNull();
    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'openai:gpt-4.1-mini')).toBeNull();
  });

  test('Hardening #1: bare OpenAI reader passes preflight while mistyped/judge-only/bare non-OpenAI IDs fail in both run.ts and run-systems.ts', async () => {
    const okOut = join(tmp(), 'bare-openai');
    const ok = await runCli(['--benchmark', 'fixture', '--qa', 'reader', '--reader', 'gpt-6.2-sol', '--output', okOut]);
    expect(ok.err).toContain('[PAID_FLAGS_MISSING]');

    for (const [label, extra, expected] of [
      ['mistyped-particle', ['--qa', 'reader', '--reader', 'particle:particle-typo'], 'no chat route'],
      ['judge-only-gemini-as-reader', ['--qa', 'reader', '--reader', 'gemini:gemini-4-argon'], 'no chat route'],
      ['bare-particle', ['--qa', 'reader', '--reader', 'particle-1'], 'no chat route'],
      ['bare-gemini', ['--qa', 'reader', '--reader', 'gemini-4-neon'], 'no chat route'],
      ['bare-anthropic', ['--qa', 'reader', '--reader', 'claude-opus-5-5'], 'no chat route'],
      ['unknown-provider-judge', ['--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'bogus:foo'], 'no judge route'],
      ['systems-judge-only-gemini-as-reader', ['--system', 'fake', '--qa', 'reader', '--reader', 'gemini:gemini-4-argon'], 'no chat route'],
      ['systems-bogus-provider-reader', ['--system', 'fake', '--qa', 'reader', '--reader', 'bogus:gpt-6.2-sol'], 'no chat route'],
      ['systems-bogus-provider-judge', ['--system', 'fake', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'bogus:foo'], 'no judge route'],
    ] as const) {
      const out = join(tmp(), label);
      const r = await runCli(['--benchmark', 'fixture', ...extra, '--output', out]);
      expect([label, r.code]).not.toEqual([label, 0]);
      expect(r.err).toContain(expected);
      expect(existsSync(join(out, 'run-config.json'))).toBe(false);
    }
  });

  test('Hardening #2: same-family reader and judge pairs across all families fail preflight in both run.ts and run-systems.ts', async () => {
    const ledger = join(tmp(), 'ledger.sqlite');
    initLedger({ programCapUsd: 10, reason: 'test', ledgerPath: ledger });
    const paidRun = BudgetRun.open({ runner: 'test', budgetUsd: 1, estimateUsd: 0.1, ledgerPath: ledger });
    const cases: Array<[string, string[], string]> = [
      ['gemini+gemini', ['--qa', 'reader', '--reader', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
      ['openai+openai', ['--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['bare-openai+openai', ['--qa', 'reader', '--reader', 'gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['openai+4.1-mini', ['--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-4.1-mini'], 'same model family (openai)'],
      ['anthropic+anthropic', ['--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'anthropic:claude-opus-5-5'], 'same model family (anthropic)'],
      ['think-default-opus+opus', ['--qa', 'think', '--judge', 'anthropic:claude-opus-5-5'], 'same model family (anthropic)'],
      ['think-gemini+gemini', ['--qa', 'think', '--think-model', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
      ['systems-openai+openai', ['--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['systems-gemini+gemini', ['--system', 'fake', '--qa', 'reader', '--reader', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
    ];
    for (const [label, extra, says] of cases) {
      const out = join(tmp(), label);
      const r = await runCli([
        '--benchmark', 'fixture',
        ...extra,
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', out,
      ]);
      expect([label, r.code]).not.toEqual([label, 0]);
      expect(r.err).toContain(says);
      expect(existsSync(join(out, 'run-config.json'))).toBe(false);
    }

    const bridgeOut = join(tmp(), 'beam-bridge');
    const bridge = await runCli(['--benchmark', 'fixture', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'openai:gpt-4.1-mini', '--output', bridgeOut]);
    expect(bridge.err).toContain('[PAID_FLAGS_MISSING]');

    // Direct runs without --provider-proxy preflight native judge credentials before ingest/paid work (including before hash-embed sets a placeholder OPENAI_API_KEY).
    const noAnthropicGbrain = await runCli(
      ['--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'gemini:gemini-4-neon', '--output', join(tmp(), 'no-anth-run')],
      { ANTHROPIC_API_KEY: '', GEMINI_API_KEY: 'keyless-test' },
    );
    expect(noAnthropicGbrain.code).not.toBe(0);
    expect(noAnthropicGbrain.err).toContain('ANTHROPIC_API_KEY is not set');

    const noAnthropicSys = await runCli(
      ['--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'gemini:gemini-4-neon', '--output', join(tmp(), 'no-anth-sys')],
      { ANTHROPIC_API_KEY: '', GEMINI_API_KEY: 'keyless-test' },
    );
    expect(noAnthropicSys.code).not.toBe(0);
    expect(noAnthropicSys.err).toContain('ANTHROPIC_API_KEY is not set');

    const noOpenaiHashSys = await runCli(
      ['--benchmark', 'fixture', '--system', 'gbrain', '--embed', 'hash', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'openai:gpt-4.1-mini', '--output', join(tmp(), 'no-oai-hash')],
      { OPENAI_API_KEY: '', ANTHROPIC_API_KEY: 'keyless-test' },
    );
    expect(noOpenaiHashSys.code).not.toBe(0);
    expect(noOpenaiHashSys.err).toContain('OPENAI_API_KEY is not set');

    // Keyed --judge particle:particle-1 fails closed in both run.ts and run-systems.ts (after key check).
    const particleRun = await runCli(
      ['--benchmark', 'fixture', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'particle:particle-1', '--output', join(tmp(), 'particle-judge-run')],
      { PARTICLE_API_KEY: 'keyless-test' },
    );
    expect(particleRun.code).not.toBe(0);
    expect(particleRun.err).toContain('particle-1 never judges');

    const particleSys = await runCli(
      ['--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'particle:particle-1', '--output', join(tmp(), 'particle-judge-sys')],
      { PARTICLE_API_KEY: 'keyless-test' },
    );
    expect(particleSys.code).not.toBe(0);
    expect(particleSys.err).toContain('particle-1 never judges');

    // --provider-proxy refuses a compat judge whose effective output floor exceeds the proxy /judge/ cap (Argon 8192 > 2048).
    const argonProxy = await runCli(
      ['--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'gemini:gemini-4-argon', '--provider-proxy', 'http://127.0.0.1:9', '--output', join(tmp(), 'argon-proxy')],
      {},
    );
    expect(argonProxy.code).not.toBe(0);
    expect(argonProxy.err).toContain('exceeds proxy /judge/ cap');
  });

  test('end-to-end: per-arm defaults, explicit --arms --judge none and --judge gpt-4.1-mini, receipt temperature_sent.judge=0, and /judge/ proxy slot', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json() as Record<string, unknown>;
        requests.push({ path: url.pathname, body });
        if (url.pathname.endsWith('/v1/messages')) {
          const text = String((body.messages as Array<{ content: string }>)[0]?.content ?? '').includes('I will give you several history chats') ? 'blue' : 'yes';
          return Response.json({
            id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
            content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 },
          });
        }
        const prompt = String((body.messages as Array<{ content: string }>)[0]?.content ?? '');
        const text = prompt.includes('I will give you several history chats') ? 'blue' : 'yes';
        return Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
      },
    });

    const base = tmp();
    const ledger = join(base, 'ledger.sqlite');
    initLedger({ programCapUsd: 10, reason: 'test', ledgerPath: ledger });
    const paidRun = BudgetRun.open({ runner: 'test', budgetUsd: 1, estimateUsd: 0.1, ledgerPath: ledger });
    const usageLog = join(base, 'usage.ndjson');
    const lease = BudgetRun.openLease({ runId: 'calibrated-test', leaseUsd: 5, ledgerPath: join(base, 'lease.sqlite'), runner: 'calibrated-test' });
    const controlToken = 'test-control-token';
    const proxy = new MeteringProxy({
      upstream: keylessUpstream(`http://127.0.0.1:${upstream.port}`),
      controlToken,
      trustLocal: true,
      policy: {
        lease,
        env: keylessKeys(),
        usageLog,
        routeCaps: { caps: { ...DEFAULT_ROUTE_CAPS }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' },
      },
    });
    proxy.start();
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const stubEnv = {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}`,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
      GEMINI_OPENAI_BASE_URL: `http://127.0.0.1:${upstream.port}/v1beta/openai`,
    };
    try {
      // 1) Multi-arm with Opus + Gemini readers and omitted judge selects per-arm cross-family judges.
      const armsPath = join(base, 'arms.json');
      writeFileSync(armsPath, JSON.stringify({
        policies: { 'fixed-evidence': { budget_tokens: 2000 } },
        contexts: ['native'],
        readers: [
          { id: 'opus', model: 'anthropic:claude-opus-5-5' },
          { id: 'neon', model: 'gemini:gemini-4-neon' },
        ],
      }));
      const multiOut = join(base, 'multi-out');
      const multi = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--arms', armsPath, '--limit', '1',
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', multiOut,
      ], { ...stubEnv, GBRAIN_EVALS_QA_CACHE: join(base, 'cache-multi') });
      expect(multi.code).toBe(0);
      const multiReceipt = JSON.parse(readFileSync(join(multiOut, 'receipt.json'), 'utf8'));
      const armByReader: Record<string, string> = {};
      for (const arm of multiReceipt.arms as Array<{ id: string; dir: string }>) {
        const sub = JSON.parse(readFileSync(join(multiOut, arm.dir, 'receipt.json'), 'utf8'));
        armByReader[sub.arm.reader.id] = sub.qa.judge;
      }
      expect(armByReader.opus).toBe('gemini:gemini-4-neon');
      expect(armByReader.neon).toBe('anthropic:claude-opus-5-5');

      // 2) Explicit CLI --judge none in --arms mode produces reader-only answers with zero judge calls.
      requests.length = 0;
      const singleArmsPath = join(base, 'arms-single.json');
      writeFileSync(singleArmsPath, JSON.stringify({
        policies: { 'fixed-evidence': { budget_tokens: 2000 } },
        contexts: ['native'],
        readers: [{ id: 'opus', model: 'anthropic:claude-opus-5-5' }],
      }));
      const readerOnlyOut = join(base, 'arms-reader-only');
      const ro = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--arms', singleArmsPath, '--judge', 'none', '--limit', '1',
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', readerOnlyOut,
      ], { ...stubEnv, GBRAIN_EVALS_QA_CACHE: join(base, 'cache-ro') });
      expect(ro.code).toBe(0);
      const roReceipt = JSON.parse(readFileSync(join(readerOnlyOut, 'receipt.json'), 'utf8'));
      const roSub = JSON.parse(readFileSync(join(readerOnlyOut, roReceipt.arms[0].dir, 'receipt.json'), 'utf8'));
      expect(roSub.qa.judge).toBe('none');
      expect(requests.filter(r => r.path.includes('v1beta/openai'))).toHaveLength(0);

      // 3) Explicit CLI --judge openai:gpt-4.1-mini in --arms mode is honored (BEAM bridge recount).
      requests.length = 0;
      const bridgeArmsOut = join(base, 'arms-bridge');
      const br = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--arms', singleArmsPath, '--judge', 'openai:gpt-4.1-mini', '--limit', '1',
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', bridgeArmsOut,
      ], { ...stubEnv, GBRAIN_EVALS_QA_CACHE: join(base, 'cache-br') });
      expect(br.code).toBe(0);
      const brReceipt = JSON.parse(readFileSync(join(bridgeArmsOut, 'receipt.json'), 'utf8'));
      const brSub = JSON.parse(readFileSync(join(bridgeArmsOut, brReceipt.arms[0].dir, 'receipt.json'), 'utf8'));
      expect(brSub.qa.judge).toBe('openai:gpt-4.1-mini');
      expect(requests.some(r => r.body.model === 'gpt-4.1-mini')).toBe(true);

      // 4) run.ts receipt records qa.temperature_sent.judge === 0 alongside reading.judge_temperature_sent === 0.
      const gbrainOut = join(base, 'gbrain-receipt-out');
      const gr = await runCli([
        '--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle',
        '--reader', 'anthropic:claude-opus-5-5', '--limit', '1',
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', gbrainOut,
      ], { ...stubEnv, GBRAIN_EVALS_QA_CACHE: join(base, 'cache-gr') });
      expect(gr.code).toBe(0);
      const grReceipt = JSON.parse(readFileSync(join(gbrainOut, 'receipt.json'), 'utf8'));
      expect(grReceipt.reading.judge_temperature_sent).toBe(0);
      expect(grReceipt.qa.temperature_sent.judge).toBe(0);

      // 5) System run with --provider-proxy routes default gemini:gemini-4-neon judge calls to /judge/ slot (cap 2048).
      requests.length = 0;
      const sysOut = join(base, 'sys-out');
      const sys = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader',
        '--reader', 'openai:gpt-6.2-sol', '--limit', '1',
        '--provider-proxy', proxyUrl,
        '--output', sysOut,
      ], { GBRAIN_EVALS_QA_CACHE: join(base, 'cache-sys'), SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
      expect(sys.code).toBe(0);
      const usage = readFileSync(usageLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const judgeRows = usage.filter(u => u.route_class === 'judge');
      expect(judgeRows.length).toBeGreaterThan(0);
      expect(judgeRows.every(u => u.provider === 'gemini' && u.model === 'gemini-4-neon' && u.output_cap === 2048)).toBe(true);
      const geminiJudgeReq = requests.find(r => r.path.endsWith('/v1beta/openai/chat/completions') && r.body.model === 'gemini-4-neon');
      expect(geminiJudgeReq?.body).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 2048, temperature: 0 });
    } finally {
      await proxy.stop();
      upstream.stop(true);
    }
  });
});
