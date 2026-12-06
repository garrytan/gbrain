import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initLedger, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import { importGbrain, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { checkSchema, installGuards, LiveRecallAbort, readOnlyUrl } from '../../eval/runner/live-recall/brain.ts';
import { openBudgetItem } from '../../eval/runner/refresh-barrier/ledger.ts';
import { redactScorecardFiles, redactTaskMarkdown, redactTaskScorecard } from '../../eval/runner/live-recall/redact-scorecard.ts';
import { buildFixtureBrain, FAILURE_STAGES, useFixtureTransports } from '../../eval/runner/live-recall/run.ts';
import { episodeKey, extractDegradedStages, judgeEpisode, KEYWORD_TIMEOUT_STAGE, openReader, parseDegradedStages, runEpisode, type AnswerRecord, type GbrainReader, type JudgeRecord, type Task } from '../../eval/runner/live-recall/task-arms.ts';
import { DEFAULT_R138_MODELS, defaultModelsFor, judgeFor, MODELS, normalizeModelId, secondJudgeFor, SUPPORTED_JUDGES, SUPPORTED_MODELS } from '../../eval/runner/live-recall/task-judge.ts';
import { buildTaskScorecard, renderTaskMarkdown, validateTaskScorecard } from '../../eval/runner/live-recall/task-scorecard.ts';
import { FIXTURE_TASKS, harnessDigest, ledgerRunner, loadRecords, main as tasksMain, parseTasks, PHASE2_PAGES, preflight, readJudgeCheck, runTaskSet, type Paid } from '../../eval/runner/live-recall/tasks.ts';

const tmp = mkdtempSync(join(tmpdir(), 'lr-r54-r138-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('live-recall R54 readers and R138 cross-family judges (GST-5195)', () => {
  test('defaults r138 runs to Opus, Gemini 4 Neon, and particle-1 while keeping explicit gpt-6.2-sol and legacy defaults intact', () => {
    expect(DEFAULT_R138_MODELS).toEqual(['claude-opus-5-5', 'gemini-4-neon', 'particle-1']);
    expect(defaultModelsFor('r138')).toEqual(DEFAULT_R138_MODELS);
    expect(defaultModelsFor('legacy')).toEqual(MODELS);
    for (const m of ['claude-opus-5-5', 'particle-1', 'gpt-6.2-sol', 'gemini-4-neon']) {
      expect(SUPPORTED_MODELS).toContain(m as any);
    }
    expect(normalizeModelId('particle:particle-1')).toBe('particle-1');
    expect(normalizeModelId('gemini:gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeModelId('openai:gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(normalizeModelId('anthropic:claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModelId('openai:claude-opus-5-5')).toBe('openai:claude-opus-5-5');
  });

  test('judgeFor preserves legacy defaults and routes r138 cross-family judges', () => {
    expect(judgeFor('claude-opus-5-5')).toBe('gpt-6-astra');
    expect(judgeFor('particle-1')).toBe('gpt-6-astra');
    expect(judgeFor('gpt-6.1-sol')).toBe('claude-opus-5-5');
    expect(secondJudgeFor('particle-1')).toBe('claude-opus-5-5');

    expect(judgeFor('claude-opus-5-5', 'r138')).toBe('gpt-6.2-astra');
    expect(judgeFor('particle-1', 'r138')).toBe('gpt-6.2-astra');
    expect(judgeFor('gemini-4-neon', 'r138')).toBe('gpt-6.2-astra');
    expect(judgeFor('gpt-6.2-sol', 'r138')).toBe('gemini-4-neon');
    expect(secondJudgeFor('particle-1', 'r138')).toBeNull();
    expect(SUPPORTED_JUDGES).toContain('gpt-6.2-astra');
    expect(SUPPORTED_JUDGES).toContain('gemini-4-neon');
  });

  test('judgeEpisode detects Gemini Chat Completions length truncation immediately', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevBase = process.env.GEMINI_OPENAI_BASE_URL;
    const prevFetch = globalThis.fetch;
    let calls = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch() {
        calls++;
        return Response.json({
          model: 'gemini-4-neon',
          choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
          usage: { prompt_tokens: 100, completion_tokens: 16000, total_tokens: 16100 },
        });
      },
    });
    try {
      process.env.GEMINI_API_KEY = 'test-key-local';
      process.env.GEMINI_OPENAI_BASE_URL = 'http://127.0.0.1:' + server.port;
      const task: Task = {
        id: 't1', type: 'identifier', source_question: null,
        forms: { paraphrase: 'What is X?', exact: 'What is X?' },
        gold_pages: ['notes/a'],
        gold_answer: { text: 'X is 42', required_facts: [{ id: 'f1', fact: 'X is 42' }] },
        gold_found_by: 'page_first',
      };
      const rec: AnswerRecord = {
        kind: 'answer', key: episodeKey('paraphrase', 't1', 'B', 'gpt-6.2-sol'),
        task: 't1', form: 'paraphrase', arm: 'B', model: 'gpt-6.2-sol', attempt: 1, status: 'answered',
        answer: 'X is 42 [notes/a]', cited: ['notes/a'],
        exposure: { tool_calls: 1, searched: true, gold_seen: true, gold_opened: true, gold_cited: true, summary_gold_cited: null, pasted_gold: null },
        stages: [], meta_missing: 0, ai_refused: [], roles: {}, snapshots: [{ slug: 'notes/a', text: 'X is 42' }],
        slugs_seen: ['notes/a'], ms: 10, at: '2026-12-05T15:00:00Z', error: null,
      };
      const res = await judgeEpisode({ limit: (_m, fn) => fn(), capCheck: () => {} }, task, rec, 'gemini-4-neon', 'judge');
      expect([res.status, res.truncated, res.judge_version, calls]).toEqual(['judge_error', true, 'gemini-4-neon', 2]);
    } finally {
      server.stop(true);
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = prevBase;
    }
  });

  test('scorecard build, validation, and redaction work cleanly across all four R54 models, r138 judges, and grep export counts', () => {
    const models = ['claude-opus-5-5', 'gpt-6.2-sol', 'gemini-4-neon', 'particle-1'] as const;
    const arms = ['A', 'B', 'grep'] as const;
    const tasks: Task[] = [{
      id: 't1', type: 'identifier', source_question: null,
      forms: { paraphrase: 'Question about alpha', exact: 'Question about alpha' },
      gold_pages: ['notes/alpha'],
      gold_answer: { text: 'Alpha is ready', required_facts: [{ id: 'f1', fact: 'Alpha is ready' }] },
      gold_found_by: 'page_first',
    }];
    const records: Array<AnswerRecord | JudgeRecord> = [];
    for (const arm of arms) for (const model of models) {
      const key = episodeKey('paraphrase', 't1', arm, model);
      records.push({
        kind: 'answer', key, task: 't1', form: 'paraphrase', arm, model, attempt: 1, status: 'answered',
        answer: 'Alpha is ready [notes/alpha]', cited: arm === 'A' ? [] : ['notes/alpha'],
        exposure: { tool_calls: arm === 'A' ? 0 : 1, searched: arm !== 'A', gold_seen: arm !== 'A', gold_opened: arm !== 'A', gold_cited: arm !== 'A', summary_gold_cited: null, pasted_gold: null },
        stages: [], meta_missing: 0, ai_refused: [],
        roles: { answer: { usage: { input: 500, output: 100, cache_read: 0, cache_write: 0, requests: 1 }, usd: 0.02, turns: 1, ms: 500, stop: 'submitted', tool_calls: arm === 'A' ? 0 : 1 } },
        snapshots: arm === 'A' ? [] : [{ slug: 'notes/alpha', text: 'Alpha is ready' }],
        slugs_seen: arm === 'A' ? [] : ['notes/alpha'], ms: 500, at: '2026-12-05T15:00:00Z', error: null,
      });
      const j = judgeFor(model, 'r138');
      records.push({
        kind: 'judge', key, judge: j, judge_version: j, effort: 'medium', max_output_tokens: 8192, truncated: false, status: 'ok',
        verdict: { facts: { f1: 'present' }, abstained: false, citations: arm === 'A' ? {} : { 'notes/alpha': 'supported' } },
        derived: { correct: true, partial: false, contradicted: false, abstained: false, grounded: arm !== 'A', citations: arm === 'A' ? 0 : 1, supported: arm === 'A' ? 0 : 1 },
        usd: 0.01, usage: { input: 200, output: 50, cache_read: 0, cache_write: 0, requests: 1 }, ms: 200, at: '2026-12-05T15:00:01Z',
      });
    }
    const card = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: [...arms], models: [...models], records,
      task_summary: { submitted: 1, kept_at_freeze: 1, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0b849b89178b', n_frozen: 1 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {}, export_sha256: 'a'.repeat(64), export_file_count: 1234, export_bytes: 9876543, export_deleted: true },
      identity: {
        started_at: '2026-12-05T15:00:00Z', finished_at: '2026-12-05T15:05:00Z', runner_commit: '97c4997ba149', runner_dirty: false, harness_digest: 'b'.repeat(64),
        gbrain_pin_version: '0.60.807.0', gbrain_pin_commit: 'deb2571b0a55', gbrain_loaded_version: '0.60.806.0', gbrain_loaded_commit: '754180980e9f', gbrain_overlay: true,
        schema_version: 348, engine: 'postgres', barrier: 'no_write_privilege', connection: 'direct_or_local', control: false,
        search_mode: 'balanced', reranker_enabled: true, reranker_model: 'voyage:rerank-2.5', embedding_model: 'voyage:voyage-4',
        source_scope_default: true, privacy_posture: 'remote', remote_private_pages: false, crag_escalation: false, crag_think: false, result_cache: false,
        tool_defs_digest: 'c'.repeat(64), models: [...models], arms: [...arms], forms: ['paraphrase'],
        judges: Object.fromEntries(models.map(m => [m, judgeFor(m, 'r138')])), second_judge_model: null, judge_profile: 'r138',
        labellers: null, label_effort: null, effort: 'medium', max_output_tokens: 8192, max_turns: 12, tool_result_chars: 16000, paste_pages: 5, paste_chars: 8000,
        budget_usd: 210, final_cap_usd: 210, cap_extensions: 0, window_note: 'readme-refresh-v060806', concurrency: 4, openai_store: false,
      },
      stop: null, ledger_usd: 0.4, audit: null,
      judge_check: { mode: 'r138-panel', passed: false, waiver: 'readme-refresh-v060806' },
    });
    expect(() => validateTaskScorecard(card)).not.toThrow();
    expect(card.comparisons.some(c => c.id === 'b_vs_a_correct_paraphrase_neon')).toBe(true);
    expect(card.comparisons.some(c => c.id === 'b_vs_grep_correct_grounded_paraphrase_neon')).toBe(true);
    const md = renderTaskMarkdown(card);
    expect(md).toContain('Second judge: not run.');
    expect(md).toContain('deferred to R138 blind 3-family model panel (readme-refresh-v060806)');
    const srcDir = join(tmp, 'src'), pubDir = join(tmp, 'pub');
    writeFileSync(join(tmp, 'scorecard.json'), JSON.stringify(card, null, 2) + '\n');
    writeFileSync(join(tmp, 'scorecard.md'), md);
    const shas = redactScorecardFiles(join(tmp, 'scorecard.json'), join(tmp, 'scorecard.md'), pubDir);
    expect(shas.publicJsonSha).toMatch(/^[0-9a-f]{64}$/);
    const pubCard = JSON.parse(readFileSync(join(pubDir, 'scorecard.json'), 'utf8'));
    const pubMd = readFileSync(join(pubDir, 'scorecard.md'), 'utf8');
    expect(pubCard.cost).toBeUndefined();
    expect(pubCard.custody.export_file_count).toBeUndefined();
    expect(pubCard.custody.export_bytes).toBeUndefined();
    expect(pubCard.custody.export_sha256).toBeUndefined();
    expect(pubCard.custody.export_deleted).toBe(true);
    expect(pubMd).toContain('; grep export deleted true.');
    expect(pubMd).not.toContain('1234 files');
    expect(pubMd).not.toContain('9876543 bytes');
    expect(redactTaskScorecard(card).run.budget_usd).toBeUndefined();
    expect(redactTaskMarkdown(md, pubCard)).toBe(pubMd);
  });

  test('readOnlyUrl preserves sslmode=require and checkSchema aborts cleanly on schema v348 vs older build', async () => {
    const ro = readOnlyUrl('postgresql://db.example.com:5432/gbrain?sslmode=require');
    expect(ro.url).toContain('sslmode=require');
    expect(ro.url).toContain('default_transaction_read_only=on');
    expect(ro.loopback).toBe(false);

    const fakeGbrain = join(tmp, 'fake-gbrain-296');
    const migDir = join(fakeGbrain, 'src', 'core');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(join(migDir, 'migrate.ts'), 'export const LATEST_VERSION = 296;\n');
    let caught: unknown = null;
    try {
      await checkSchema({ getConfig: async () => '348' }, { root: fakeGbrain, version: '0.60.613.0', overlay: null });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LiveRecallAbort);
    expect((caught as LiveRecallAbort).code).toBe('LR_SCHEMA_MISMATCH');
    expect((caught as LiveRecallAbort).detail).toBe('brain schema 348, loaded gbrain expects 296');
  });

  test('tasks CLI rejects invalid --judge-profile, legacy judge-check on r138, legacy --r138-panel-check, and validates estimate --judge-profile', async () => {
    const code = await tasksMain(['run', '--fixture', '--judge-profile', 'bogus', '--budget-usd', '1', '--budget-ledger', join(tmp, 'b.db')]);
    expect(code).toBe(2);

    const fakeTasks = '{"id":"t1"}\n';
    const jcPath = join(tmp, 'legacy-jc.json');
    writeFileSync(jcPath, JSON.stringify({
      schema: 'live-recall-judge-check/v1',
      tasks_sha256: createHash('sha256').update(fakeTasks).digest('hex'),
      complete: true,
      passed: true,
      stop: null,
      n_tasks_checked: 20,
      judges: { 'gpt-6-astra': { correct: { n_labelled: 120 }, correct_grounded: { n_labelled: 120 } } },
      run: { harness_digest: harnessDigest(), control: false, judge_profile: 'legacy', models: ['claude-opus-5-5'], arms: ['A', 'B'] },
    }));
    expect(() => readJudgeCheck(jcPath, fakeTasks, null, { models: ['claude-opus-5-5'], arms: ['A', 'B'], judgeProfile: 'legacy' })).not.toThrow();
    expect(() => readJudgeCheck(jcPath, fakeTasks, null, { models: ['claude-opus-5-5'], arms: ['A', 'B'], judgeProfile: 'r138' })).toThrow(/certified profile legacy, expected r138/);

    const jcOldPath = join(tmp, 'old-jc.json');
    writeFileSync(jcOldPath, JSON.stringify({
      schema: 'live-recall-judge-check/v1',
      tasks_sha256: createHash('sha256').update(fakeTasks).digest('hex'),
      complete: true,
      passed: true,
      stop: null,
      n_tasks_checked: 20,
      judges: { 'gpt-6-astra': { correct: { n_labelled: 120 }, correct_grounded: { n_labelled: 120 } } },
      run: { harness_digest: harnessDigest(), control: false, models: ['claude-opus-5-5'], arms: ['A', 'B'] },
    }));
    expect(() => readJudgeCheck(jcOldPath, fakeTasks, null, { models: ['claude-opus-5-5'], arms: ['A', 'B'], judgeProfile: 'r138' })).toThrow(/missing counted judge.*gpt-6\.2-astra/);

    const freezePath = join(tmp, 'freeze.json');
    const tasksPath = join(tmp, 'tasks.jsonl');
    const fixtureSrc = readFileSync(FIXTURE_TASKS, 'utf8');
    writeFileSync(tasksPath, fixtureSrc);
    writeFileSync(freezePath, JSON.stringify({ schema: 'live-recall-task-freeze/v1', tasks_sha256: createHash('sha256').update(fixtureSrc).digest('hex'), kept_lines: [1] }));
    let r138Err: unknown = null;
    try {
      await runTaskSet({
        out: join(tmp, 'legacy-r138-reject'),
        gut: { root: '.', version: '0.60.806.0', overlay: null },
        fixture: false, tasksPath, freezePath, databaseUrlEnv: 'LIVE_RECALL_DATABASE_URL',
        forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'],
        limit: 1, concurrency: 1, resume: false, windowNote: 'note-1',
        paid: null as any,
        judgeProfile: 'legacy',
        r138PanelCheck: 'note-1',
      }, () => {});
    } catch (e) { r138Err = e; }
    expect(r138Err).toBeInstanceOf(LiveRecallAbort);
    expect((r138Err as LiveRecallAbort).code).toBe('LR_JUDGE_CHECK');
    expect((r138Err as LiveRecallAbort).detail).toContain('--r138-panel-check requires --judge-profile r138');

    // r138 profile rejects legacy 2-family judge-check runs
    let r138JcErr: unknown = null;
    try {
      await runTaskSet({
        out: join(tmp, 'r138-legacy-jc-reject'),
        gut: { root: '.', version: '0.60.806.0', overlay: null },
        fixture: false, tasksPath, freezePath, databaseUrlEnv: 'LIVE_RECALL_DATABASE_URL',
        forms: ['paraphrase'], arms: ['A', 'B'], models: ['claude-opus-5-5'],
        limit: 1, concurrency: 1, resume: false, windowNote: 'note-1',
        paid: null as any,
        judgeProfile: 'r138',
        judgeCheckPath: jcPath,
      }, () => {});
    } catch (e) { r138JcErr = e; }
    expect(r138JcErr).toBeInstanceOf(LiveRecallAbort);
    expect((r138JcErr as LiveRecallAbort).code).toBe('LR_JUDGE_CHECK');
    expect((r138JcErr as LiveRecallAbort).detail).toContain('cannot use legacy 2-family judge-check');

    const legacyEst = await tasksMain(['estimate', '--fixture', '--freeze', freezePath, '--smoke', join(tmp, 'missing-smoke')]);
    expect(legacyEst).toBe(2);
    const badProfileEst = await tasksMain(['estimate', '--fixture', '--freeze', freezePath, '--smoke', join(tmp, 'missing-smoke'), '--judge-profile', 'nope']);
    expect(badProfileEst).toBe(2);
  });
});

describe('live-recall --count-keyword-timeouts (GST-5224)', () => {
  test('extractDegradedStages maps keyword timeout reasons only when opted in and keeps all other failures fail-closed', () => {
    expect(FAILURE_STAGES.has('keyword_arm_failed')).toBe(true);
    expect(FAILURE_STAGES.has(KEYWORD_TIMEOUT_STAGE)).toBe(false);

    // Opted in: timeout and skipped_after_timeout map to keyword_arm_timeout.
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'timeout' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_timeout']);
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_timeout']);
    expect(extractDegradedStages({
      degraded: [
        { stage: 'keyword_arm_failed', reason: 'timeout' },
        { stage: 'budget_truncated', reason: 'first_result_truncated' },
      ],
    }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_timeout', 'budget_truncated']);

    // Opted in: non-timeout reasons and missing reason stay keyword_arm_failed (fail-closed).
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'provider_error' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_failed']);
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_failed']);
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: '' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_failed']);
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'db_access_error' }] }, { countKeywordTimeouts: true })).toEqual(['keyword_arm_failed']);

    // Opted in: other arms/stages stay in FAILURE_STAGES even when reason is timeout.
    expect(extractDegradedStages({
      degraded: [
        { stage: 'vector_arm_failed', reason: 'timeout' },
        { stage: 'title_arm_failed', reason: 'timeout' },
        { stage: 'embed_timeout', reason: 'timeout' },
        { stage: 'embed_unavailable', reason: 'provider_error' },
        { stage: 'rerank_failed', reason: 'timeout' },
        { stage: 'rerank_passthrough' },
      ],
    }, { countKeywordTimeouts: true })).toEqual([
      'vector_arm_failed', 'title_arm_failed', 'embed_timeout', 'embed_unavailable', 'rerank_failed', 'rerank_passthrough',
    ]);

    // Legacy default (off / omitted): keyword timeouts stay keyword_arm_failed.
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'timeout' }] })).toEqual(['keyword_arm_failed']);
    expect(extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' }] }, { countKeywordTimeouts: false })).toEqual(['keyword_arm_failed']);

    // Absent optional degraded field is clean; malformed metadata fails closed (both flag on and off).
    expect(parseDegradedStages({})).toEqual({ stages: [], malformed: false });
    expect(parseDegradedStages({ degraded: undefined })).toEqual({ stages: [], malformed: false });
    expect(parseDegradedStages({ degraded: [] })).toEqual({ stages: [], malformed: false });
    for (const bad of ['corrupt', [], { degraded: null }, { degraded: 'keyword_arm_failed' }, { degraded: { stage: 'keyword_arm_failed' } }, { degraded: [null] }, { degraded: [{ stage: 123 }] }, { degraded: [{ stage: 'BAD!' }] }]) {
      expect(parseDegradedStages(bad, { countKeywordTimeouts: false }).malformed).toBe(true);
      expect(parseDegradedStages(bad, { countKeywordTimeouts: true }).malformed).toBe(true);
      expect(() => extractDegradedStages(bad, { countKeywordTimeouts: true })).toThrow(/malformed retrieval metadata/);
    }
  });

  test('openReader + runEpisode count keyword timeouts when opted in, stay fail-closed on non-timeout errors and legacy default, and keep preflight strict', async () => {
    const gut = resolveGbrainUnderTest(null);
    const restoreTransports = await useFixtureTransports(gut);
    const { KeywordSkippedAfterTimeoutError } = await importGbrain<any>(gut, 'src/core/postgres-engine/keyword-timeout-cache.ts');
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    installGuards(brain.engine, { refusals: {} });
    const fixtureTasks = parseTasks(readFileSync(FIXTURE_TASKS, 'utf8')).map(t => t.task);
    const task = fixtureTasks[0]!;
    const gold = task.gold_pages[0]!;

    const origSearchKeyword = brain.engine.searchKeyword.bind(brain.engine);
    let mode: 'ok' | 'timeout' | 'skipped' | 'provider_error' = 'ok';
    brain.engine.searchKeyword = async (...args: unknown[]) => {
      if (mode === 'timeout') throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      if (mode === 'skipped') throw new KeywordSkippedAfterTimeoutError();
      if (mode === 'provider_error') throw new Error('permission denied for function search_keyword');
      return origSearchKeyword(...args);
    };

    const prevKey = process.env.GEMINI_API_KEY;
    const prevBase = process.env.GEMINI_OPENAI_BASE_URL;
    let reqCount = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        reqCount++;
        const body = await req.json() as { messages: Array<{ role: string; content?: string }>; tools?: Array<{ function: { name: string } }> };
        const toolNames = (body.tools ?? []).map(t => t.function.name);
        const toolMsgs = body.messages.filter(m => m.role === 'tool').length;
        const call = toolNames.includes('query') && toolMsgs === 0
          ? { name: 'query', args: { query: task.forms.paraphrase } }
          : { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
        return Response.json({
          id: 'chatcmpl-' + reqCount,
          model: 'gemini-4-neon',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_' + reqCount, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        });
      },
    });

    try {
      process.env.GEMINI_API_KEY = 'test-key-local';
      process.env.GEMINI_OPENAI_BASE_URL = 'http://127.0.0.1:' + server.port;

      const readerOn = await openReader(gut, brain.engine, true, () => false, { countKeywordTimeouts: true });
      const readerOff = await openReader(gut, brain.engine, true, () => false);
      const limit = <T>(_m: string, f: () => Promise<T>) => f();

      // 1) Opt-in ON + reason: timeout -> counted as answered with keyword_arm_timeout (Arm B and Arm D).
      mode = 'timeout';
      const bTimeoutOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bTimeoutOn.status).toBe('answered');
      expect(bTimeoutOn.stages).toContain('keyword_arm_timeout');
      expect(bTimeoutOn.stages).not.toContain('keyword_arm_failed');

      const dTimeoutOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'D', 'gemini-4-neon', 1);
      expect(dTimeoutOn.status).toBe('answered');
      expect(dTimeoutOn.stages).toContain('keyword_arm_timeout');
      expect(dTimeoutOn.stages).not.toContain('keyword_arm_failed');

      // 2) Opt-in ON + reason: skipped_after_timeout -> counted as answered with keyword_arm_timeout (Arm B and Arm D).
      mode = 'skipped';
      const bSkippedOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bSkippedOn.status).toBe('answered');
      expect(bSkippedOn.stages).toContain('keyword_arm_timeout');
      expect(bSkippedOn.stages).not.toContain('keyword_arm_failed');

      const dSkippedOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'D', 'gemini-4-neon', 1);
      expect(dSkippedOn.status).toBe('answered');
      expect(dSkippedOn.stages).toContain('keyword_arm_timeout');
      expect(dSkippedOn.stages).not.toContain('keyword_arm_failed');

      // 3) Opt-in ON + reason: provider_error -> STILL degraded (Arm B and Arm D).
      mode = 'provider_error';
      const bProvOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bProvOn.status).toBe('degraded');
      expect(bProvOn.stages).toContain('keyword_arm_failed');

      const dProvOn = await runEpisode({ reader: readerOn, limit, capCheck: () => {} }, task, 'paraphrase', 'D', 'gemini-4-neon', 1);
      expect(dProvOn.status).toBe('degraded');
      expect(dProvOn.stages).toContain('keyword_arm_failed');

      // 4) Opt-in ON + missing reason or missing meta -> STILL degraded.
      const missingReasonReader: GbrainReader = {
        ...readerOn,
        call: async (name, args) => {
          const r = await readerOn.call(name, args);
          return name === 'query'
            ? { ...r, degraded: extractDegradedStages({ degraded: [{ stage: 'keyword_arm_failed' }] }, { countKeywordTimeouts: true }) }
            : r;
        },
      };
      mode = 'ok';
      const bMissingReason = await runEpisode({ reader: missingReasonReader, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bMissingReason.status).toBe('degraded');
      expect(bMissingReason.stages).toContain('keyword_arm_failed');

      const missingMetaReader: GbrainReader = {
        ...readerOn,
        call: async (name, args) => {
          const r = await readerOn.call(name, args);
          return name === 'query' ? { ...r, degraded: [], metaMissing: true } : r;
        },
      };
      const bMissingMeta = await runEpisode({ reader: missingMetaReader, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bMissingMeta.status).toBe('degraded');
      expect(bMissingMeta.meta_missing).toBeGreaterThan(0);

      // 5) Legacy default (opt-in OFF) + reason: timeout -> STILL degraded (Arm B and Arm D).
      mode = 'timeout';
      const bTimeoutOff = await runEpisode({ reader: readerOff, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
      expect(bTimeoutOff.status).toBe('degraded');
      expect(bTimeoutOff.stages).toContain('keyword_arm_failed');

      const dTimeoutOff = await runEpisode({ reader: readerOff, limit, capCheck: () => {} }, task, 'paraphrase', 'D', 'gemini-4-neon', 1);
      expect(dTimeoutOff.status).toBe('degraded');
      expect(dTimeoutOff.stages).toContain('keyword_arm_failed');

      // 6) Preflight MUST STAY STRICT even on readerOn (fails with LR_ARM_PREFLIGHT on timeout, skipped_after_timeout, and provider_error).
      for (const failMode of ['timeout', 'skipped', 'provider_error'] as const) {
        mode = failMode;
        let err: unknown = null;
        try { await preflight(readerOn); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(LiveRecallAbort);
        expect((err as LiveRecallAbort).code).toBe('LR_ARM_PREFLIGHT');
        expect((err as LiveRecallAbort).detail).toContain('keyword_arm_failed');
      }
      // Multi-call episode hitting timeout then skipped_after_timeout preserves exact occurrence count in stage_counts.
      const twoTimeoutReader: GbrainReader = {
        ...readerOn,
        call: async (name, args) => {
          const r = await readerOn.call(name, args);
          return name === 'query' ? { ...r, degraded: ['keyword_arm_timeout'] } : r;
        },
      };
      const twoCallServer = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(req) {
          reqCount++;
          const body = await req.json() as { messages: Array<{ role: string }>; tools?: Array<{ function: { name: string } }> };
          const toolMsgs = body.messages.filter(m => m.role === 'tool').length;
          const call = toolMsgs < 2
            ? { name: 'query', args: { query: task.forms.paraphrase + ' ' + toolMsgs } }
            : { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
          return Response.json({
            id: 'chatcmpl-' + reqCount,
            model: 'gemini-4-neon',
            choices: [{
              finish_reason: 'tool_calls',
              message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_' + reqCount, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
            }],
            usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          });
        },
      });
      try {
        process.env.GEMINI_OPENAI_BASE_URL = 'http://127.0.0.1:' + twoCallServer.port;
        mode = 'ok';
        const multiTimeout = await runEpisode({ reader: twoTimeoutReader, limit, capCheck: () => {} }, task, 'paraphrase', 'B', 'gemini-4-neon', 1);
        expect(multiTimeout.status).toBe('answered');
        expect(multiTimeout.stages).toEqual(['keyword_arm_timeout']);
        expect(multiTimeout.stage_counts).toEqual({ keyword_arm_timeout: 2 });
      } finally {
        twoCallServer.stop(true);
        process.env.GEMINI_OPENAI_BASE_URL = 'http://127.0.0.1:' + server.port;
      }

      // Even a custom reader that ignores call options and returns keyword_arm_timeout or metaMissing fails preflight strictly.
      const leakyTimeoutReader: GbrainReader = {
        ...readerOn,
        top: async () => ({ slugs: [], degraded: ['keyword_arm_timeout'], aiRefused: [] }),
      };
      let leakyErr: unknown = null;
      try { await preflight(leakyTimeoutReader); } catch (e) { leakyErr = e; }
      expect(leakyErr).toBeInstanceOf(LiveRecallAbort);
      expect((leakyErr as LiveRecallAbort).code).toBe('LR_ARM_PREFLIGHT');
      expect((leakyErr as LiveRecallAbort).detail).toContain('keyword_arm_timeout');

      const missingTopMetaReader: GbrainReader = {
        ...readerOn,
        top: async () => ({ slugs: [], degraded: [], metaMissing: true, aiRefused: [] }),
      };
      let missingTopErr: unknown = null;
      try { await preflight(missingTopMetaReader); } catch (e) { missingTopErr = e; }
      expect(missingTopErr).toBeInstanceOf(LiveRecallAbort);
      expect((missingTopErr as LiveRecallAbort).code).toBe('LR_ARM_PREFLIGHT');
      const dMissingMeta = await runEpisode({ reader: missingTopMetaReader, limit, capCheck: () => {} }, task, 'paraphrase', 'D', 'gemini-4-neon', 1);
      expect(dMissingMeta.status).toBe('degraded');
      expect(dMissingMeta.meta_missing).toBe(1);

      mode = 'ok';
      await expect(preflight(readerOn)).resolves.toBeUndefined();
    } finally {
      server.stop(true);
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = prevBase;
      await brain.close();
      restoreTransports();
    }
  }, 60_000);

  test('validateTaskScorecard and redact-scorecard preserve count_keyword_timeouts and keyword_arm_timeout cleanly', () => {
    const tasks: Task[] = [{
      id: 't1', type: 'identifier', source_question: null,
      forms: { paraphrase: 'Question about alpha', exact: 'Question about alpha' },
      gold_pages: ['notes/alpha'],
      gold_answer: { text: 'Alpha is ready', required_facts: [{ id: 'f1', fact: 'Alpha is ready' }] },
      gold_found_by: 'page_first',
    }];
    const key = episodeKey('paraphrase', 't1', 'B', 'claude-opus-5-5');
    const records: Array<AnswerRecord | JudgeRecord> = [
      // Superseded attempt 1 (harness_error) must NOT inflate final-attempt timeout counts.
      {
        kind: 'answer', key, task: 't1', form: 'paraphrase', arm: 'B', model: 'claude-opus-5-5', attempt: 1, status: 'harness_error',
        answer: '', cited: [],
        exposure: { tool_calls: 1, searched: true, gold_seen: false, gold_opened: false, gold_cited: false, summary_gold_cited: null, pasted_gold: null },
        stages: ['keyword_arm_timeout'], stage_counts: { keyword_arm_timeout: 5 }, meta_missing: 0, ai_refused: [],
        roles: {}, snapshots: [], slugs_seen: [], ms: 100, at: '2026-12-05T14:59:59Z', error: 'transient',
      },
      {
        kind: 'answer', key, task: 't1', form: 'paraphrase', arm: 'B', model: 'claude-opus-5-5', attempt: 2, status: 'answered',
        answer: 'Alpha is ready [notes/alpha]', cited: ['notes/alpha'],
        exposure: { tool_calls: 2, searched: true, gold_seen: true, gold_opened: true, gold_cited: true, summary_gold_cited: null, pasted_gold: null },
        stages: ['keyword_arm_timeout'], stage_counts: { keyword_arm_timeout: 2 }, meta_missing: 0, ai_refused: [],
        roles: { answer: { usage: { input: 500, output: 100, cache_read: 0, cache_write: 0, requests: 1 }, usd: 0.02, turns: 2, ms: 500, stop: 'submitted', tool_calls: 2 } },
        snapshots: [{ slug: 'notes/alpha', text: 'Alpha is ready' }],
        slugs_seen: ['notes/alpha'], ms: 500, at: '2026-12-05T15:00:00Z', error: null,
      },
      {
        kind: 'judge', key, judge: 'gpt-6.2-astra', judge_version: 'gpt-6.2-astra', effort: 'medium', max_output_tokens: 8192, truncated: false, status: 'ok',
        verdict: { facts: { f1: 'present' }, abstained: false, citations: { 'notes/alpha': 'supported' } },
        derived: { correct: true, partial: false, contradicted: false, abstained: false, grounded: true, citations: 1, supported: 1 },
        usd: 0.01, usage: { input: 200, output: 50, cache_read: 0, cache_write: 0, requests: 1 }, ms: 200, at: '2026-12-05T15:00:01Z',
      },
    ];
    const card = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['B'], models: ['claude-opus-5-5'], records,
      task_summary: { submitted: 1, kept_at_freeze: 1, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0b849b89178b', n_frozen: 1 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
      identity: {
        started_at: '2026-12-05T15:00:00Z', finished_at: '2026-12-05T15:05:00Z', runner_commit: '97c4997ba149', runner_dirty: false, harness_digest: 'b'.repeat(64),
        gbrain_pin_version: '0.60.807.0', gbrain_pin_commit: 'deb2571b0a55', gbrain_loaded_version: '0.60.806.0', gbrain_loaded_commit: '754180980e9f', gbrain_overlay: true,
        schema_version: 348, engine: 'postgres', barrier: 'no_write_privilege', connection: 'direct_or_local', control: false,
        search_mode: 'balanced', reranker_enabled: true, reranker_model: 'voyage:rerank-2.5', embedding_model: 'voyage:voyage-4',
        source_scope_default: true, privacy_posture: 'remote', remote_private_pages: false, crag_escalation: false, crag_think: false, result_cache: false,
        tool_defs_digest: 'c'.repeat(64), models: ['claude-opus-5-5'], arms: ['B'], forms: ['paraphrase'],
        judges: { 'claude-opus-5-5': 'gpt-6.2-astra' }, second_judge_model: null, judge_profile: 'r138', count_keyword_timeouts: true,
        labellers: null, label_effort: null, effort: 'medium', max_output_tokens: 8192, max_turns: 12, tool_result_chars: 16000, paste_pages: 5, paste_chars: 8000,
        budget_usd: 50, final_cap_usd: 50, cap_extensions: 0, window_note: 'readme-refresh-v060806', concurrency: 4, openai_store: false,
      },
      stop: null, ledger_usd: 0.03, audit: null,
      judge_check: { mode: 'r138-panel', passed: false, waiver: 'readme-refresh-v060806' },
    });

    expect(card.cells.paraphrase!.B!['claude-opus-5-5']!.counted).toBe(1);
    expect(card.cells.paraphrase!.B!['claude-opus-5-5']!.excluded.degraded).toBe(0);
    expect(card.cells.paraphrase!.B!['claude-opus-5-5']!.invalid).toBe(false);
    expect(card.custody.degraded_stages).toEqual({ keyword_arm_timeout: 2, keyword_arm_timeout_episodes: 1 });
    expect(() => validateTaskScorecard(card)).not.toThrow();

    const md = renderTaskMarkdown(card);
    expect(md).toContain('degraded stages {"keyword_arm_timeout":2,"keyword_arm_timeout_episodes":1}');

    const jsonPath = join(tmp, 'kw-timeout-scorecard.json');
    const mdPath = join(tmp, 'kw-timeout-scorecard.md');
    const pubDir = join(tmp, 'kw-timeout-pub');
    const pubDir2 = join(tmp, 'kw-timeout-pub-2');
    writeFileSync(jsonPath, JSON.stringify(card, null, 2) + '\n');
    writeFileSync(mdPath, md);
    redactScorecardFiles(jsonPath, mdPath, pubDir);
    const pubCard = JSON.parse(readFileSync(join(pubDir, 'scorecard.json'), 'utf8'));
    const pubMd = readFileSync(join(pubDir, 'scorecard.md'), 'utf8');
    expect(pubCard.run.count_keyword_timeouts).toBe(true);
    expect(pubCard.custody.degraded_stages).toEqual({ keyword_arm_timeout: 2, keyword_arm_timeout_episodes: 1 });
    expect(pubMd).toContain('degraded stages {"keyword_arm_timeout":2,"keyword_arm_timeout_episodes":1}');
    expect(redactTaskScorecard(card).custody.degraded_stages).toEqual({ keyword_arm_timeout: 2, keyword_arm_timeout_episodes: 1 });
    // Re-redacting the public pair is idempotent.
    redactScorecardFiles(join(pubDir, 'scorecard.json'), join(pubDir, 'scorecard.md'), pubDir2);
    expect(readFileSync(join(pubDir2, 'scorecard.md'), 'utf8')).toBe(pubMd);

    // Rescoring records that lack stage_counts omits unrecoverable call count while keeping exact episode count.
    const noStageCountsRecords: Array<AnswerRecord | JudgeRecord> = records.map(r => {
      if (r.kind !== 'answer') return r;
      const copy = { ...r };
      delete copy.stage_counts;
      return copy;
    });
    const legacyTimeoutCard = buildTaskScorecard({
      tasks, forms: ['paraphrase'], arms: ['B'], models: ['claude-opus-5-5'], records: noStageCountsRecords,
      task_summary: { submitted: 1, kept_at_freeze: 1, dropped_unreachable: 0, gold_missing_at_run: 0, sha_prefix: '0b849b89178b', n_frozen: 1 },
      custody: { readonly_verified_start: true, readonly_verified_end: true, guard_refusals: {} },
      identity: { ...card.run, count_keyword_timeouts: true },
      stop: null, ledger_usd: 0.03, audit: null,
      judge_check: { mode: 'r138-panel', passed: false, waiver: 'readme-refresh-v060806' },
    });
    expect(legacyTimeoutCard.custody.degraded_stages).toEqual({ keyword_arm_timeout_episodes: 1 });
    expect(renderTaskMarkdown(legacyTimeoutCard)).toContain('degraded stages {"keyword_arm_timeout_episodes":1}');

    // Legacy scorecards without count_keyword_timeouts or keyword_arm_timeout keep Custody line unchanged.
    const legacyCard = structuredClone(card);
    delete (legacyCard.run as Record<string, unknown>).count_keyword_timeouts;
    legacyCard.custody.degraded_stages = { budget_truncated: 1 };
    expect(renderTaskMarkdown(legacyCard)).not.toContain('degraded stages');
  });

  test('run.json identity, --resume parity, and CLI --count-keyword-timeouts propagation work end to end', async () => {
    const gut = resolveGbrainUnderTest(null);
    const restoreTransports = await useFixtureTransports(gut);
    const dirOn = join(tmp, 'resume-kw-on');
    const dirOff = join(tmp, 'resume-kw-off');
    const ledgerPath = join(tmp, 'resume-kw-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 100 });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.includes('anthropic.com')) {
        return Response.json({
          id: 'msg_1', type: 'message', role: 'assistant', model: String(body.model),
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'submit_answer', input: { answer: 'Unknown.', sources: [] } }],
          usage: { input_tokens: 50, output_tokens: 20 },
        });
      }
      const promptText = Array.isArray(body.input) ? body.input.map((m: any) => typeof m.content === 'string' ? m.content : '').join('\n') : String(body.input ?? '');
      const ids = [...promptText.matchAll(/^- ([A-Za-z0-9_-]+): <<<QUOTED/gm)].map(m => m[1]!);
      return Response.json({
        id: 'resp_1', status: 'completed', model: String(body.model),
        output: [{ type: 'function_call', call_id: 'fc_1', name: 'submit_answer', arguments: JSON.stringify({ facts: ids.map(id => ({ id, verdict: 'missing' })), abstained: true, citations: [] }) }],
        usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
      });
    }) as unknown as typeof fetch;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevOpenai = process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-local';
    process.env.OPENAI_API_KEY = 'test-key-local';
    const runSession = async (out: string, resume: boolean, countKeywordTimeouts?: boolean) => {
      const runner = ledgerRunner(out, true);
      const item = openBudgetItem({ runner, cap_usd: 5 }, { budgetUsd: 5, ledgerPath, programCapUsd: null, programCapSource: null, runId: null });
      item.guard.uninstall();
      const paid: Paid = { run: item.run, guard: installPaidRequestGuard(item.run, { fetchImpl }), runner, capUsd: 5, ledgerPath };
      try {
        return await runTaskSet({
          out, gut, fixture: true, tasksPath: FIXTURE_TASKS, freezePath: null, databaseUrlEnv: 'UNUSED',
          forms: ['paraphrase'], arms: ['A'], models: ['claude-opus-5-5'],
          limit: 1, concurrency: 1, resume, windowNote: null, paid, judgeProfile: 'r138',
          ...(countKeywordTimeouts !== undefined ? { countKeywordTimeouts } : {}),
        }, () => {});
      } finally {
        paid.guard.uninstall();
        paid.run.close({ finish: false });
      }
    };
    try {
      const rOn = await runSession(dirOn, false, true);
      expect(rOn.result).toBe('complete');
      const runJsonOn = JSON.parse(readFileSync(join(dirOn, 'run.json'), 'utf8'));
      expect(runJsonOn.identity.count_keyword_timeouts).toBe(true);

      // Resuming with mismatched countKeywordTimeouts=false fails closed with LR_FREEZE_MISMATCH.
      let err1: unknown = null;
      try { await runSession(dirOn, true, false); } catch (e) { err1 = e; }
      expect(err1).toBeInstanceOf(LiveRecallAbort);
      expect((err1 as LiveRecallAbort).code).toBe('LR_FREEZE_MISMATCH');
      expect((err1 as LiveRecallAbort).detail).toContain('count_keyword_timeouts');

      // Resuming with matching countKeywordTimeouts=true succeeds cleanly.
      const rOnResume = await runSession(dirOn, true, true);
      expect(rOnResume.result).toBe('complete');

      // Reverse: starting with flag OFF omits count_keyword_timeouts, and resuming with flag ON fails closed.
      const rOff = await runSession(dirOff, false);
      expect(rOff.result).toBe('complete');
      const runJsonOff = JSON.parse(readFileSync(join(dirOff, 'run.json'), 'utf8'));
      expect(runJsonOff.identity.count_keyword_timeouts).toBeUndefined();

      let err2: unknown = null;
      try { await runSession(dirOff, true, true); } catch (e) { err2 = e; }
      expect(err2).toBeInstanceOf(LiveRecallAbort);
      expect((err2 as LiveRecallAbort).code).toBe('LR_FREEZE_MISMATCH');
      expect((err2 as LiveRecallAbort).detail).toContain('count_keyword_timeouts');

      // CLI --count-keyword-timeouts propagation: verified with a dead fetch so zero network calls can escape.
      const prevFetch = globalThis.fetch;
      const prevStdoutWrite = process.stdout.write.bind(process.stdout);
      const stdoutLines: string[] = [];
      process.stdout.write = ((chunk: string | Uint8Array) => { stdoutLines.push(String(chunk)); return true; }) as typeof process.stdout.write;
      globalThis.fetch = (async () => { throw new Error('unexpected network call in keyless CLI test'); }) as unknown as typeof fetch;
      try {
        const cliMismatch = await tasksMain([
          'run', '--fixture', '--out', dirOff, '--resume', '--count-keyword-timeouts',
          '--forms', 'paraphrase', '--arms', 'A', '--models', 'claude-opus-5-5', '--judge-profile', 'r138',
          '--limit', '1', '--concurrency', '1', '--budget-usd', '5', '--budget-ledger', ledgerPath,
        ]);
        expect(cliMismatch).toBe(3);
        expect(stdoutLines.join('')).toContain('ABORT LR_FREEZE_MISMATCH: the resume differs from the first session in count_keyword_timeouts');

        stdoutLines.length = 0;
        const cliMismatchReverse = await tasksMain([
          'run', '--fixture', '--out', dirOn, '--resume',
          '--forms', 'paraphrase', '--arms', 'A', '--models', 'claude-opus-5-5', '--judge-profile', 'r138',
          '--limit', '1', '--concurrency', '1', '--budget-usd', '5', '--budget-ledger', ledgerPath,
        ]);
        expect(cliMismatchReverse).toBe(3);
        expect(stdoutLines.join('')).toContain('ABORT LR_FREEZE_MISMATCH: the resume differs from the first session in count_keyword_timeouts');

        const cliMatch = await tasksMain([
          'run', '--fixture', '--out', dirOn, '--resume', '--count-keyword-timeouts',
          '--forms', 'paraphrase', '--arms', 'A', '--models', 'claude-opus-5-5', '--judge-profile', 'r138',
          '--limit', '1', '--concurrency', '1', '--budget-usd', '5', '--budget-ledger', ledgerPath,
        ]);
        expect(cliMatch).toBe(0);
      } finally {
        process.stdout.write = prevStdoutWrite;
        globalThis.fetch = prevFetch;
      }
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenai;
      restoreTransports();
    }
  }, 60_000);

  test('post-timeout strict preflight probe aborts on sustained keyword outage and counts isolated timeouts', async () => {
    const gut = resolveGbrainUnderTest(null);
    const restoreTransports = await useFixtureTransports(gut);
    const fixtureTasks = parseTasks(readFileSync(FIXTURE_TASKS, 'utf8')).map(t => t.task);
    const gold = fixtureTasks[0]!.gold_pages[0]!;
    const ledgerPath = join(tmp, 'post-timeout-probe-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 100 });
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevOpenai = process.env.OPENAI_API_KEY;
    const prevParticle = process.env.PARTICLE_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-local';
    process.env.OPENAI_API_KEY = 'test-key-local';
    process.env.PARTICLE_API_KEY = 'test-key-local';

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.includes('particle')) {
        const toolMsgs = (body.messages as Array<{ role: string }>).filter(m => m.role === 'tool').length;
        if (toolMsgs > 0) return new Response('gateway timeout', { status: 504 });
        return Response.json({
          id: 'chatcmpl-p0', model: 'particle-1',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant', content: null,
              tool_calls: [{ id: 'tc_p0', type: 'function', function: { name: 'query', arguments: JSON.stringify({ query: fixtureTasks[0]!.forms.paraphrase }) } }],
            },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        });
      }
      if (url.includes('anthropic.com')) {
        const blocks = (body.messages as any[]).flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
        const results = blocks.filter((b: any) => b.type === 'tool_result').length;
        const call = results === 0
          ? { name: 'query', input: { query: fixtureTasks[0]!.forms.paraphrase } }
          : { name: 'submit_answer', input: { answer: fixtureTasks[0]!.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
        return Response.json({
          id: 'msg_' + results, type: 'message', role: 'assistant', model: String(body.model),
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_' + results, name: call.name, input: call.input }],
          usage: { input_tokens: 50, output_tokens: 20 },
        });
      }
      const promptText = Array.isArray(body.input) ? body.input.map((m: any) => typeof m.content === 'string' ? m.content : '').join('\n') : String(body.input ?? '');
      const ids = [...promptText.matchAll(/^- ([A-Za-z0-9_-]+): <<<QUOTED/gm)].map(m => m[1]!);
      return Response.json({
        id: 'resp_1', status: 'completed', model: String(body.model),
        output: [{ type: 'function_call', call_id: 'fc_1', name: 'submit_answer', arguments: JSON.stringify({ facts: ids.map(id => ({ id, verdict: 'present' })), abstained: false, citations: [{ slug: gold, verdict: 'supported' }] }) }],
        usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
      });
    }) as unknown as typeof fetch;

    const runWithKeywordMode = async (out: string, failProbeAfterTimeout: boolean, model: string = 'claude-opus-5-5') => {
      const freezePath = join(tmp, 'post-timeout-freeze.json');
      const tasksPath = join(tmp, 'post-timeout-tasks.jsonl');
      const fixtureSrc = readFileSync(FIXTURE_TASKS, 'utf8');
      writeFileSync(tasksPath, fixtureSrc);
      writeFileSync(freezePath, JSON.stringify({
        schema: 'live-recall-task-freeze/v1',
        tasks_sha256: createHash('sha256').update(fixtureSrc).digest('hex'),
        n_submitted: fixtureTasks.length, n_kept: 1, dropped_unreachable: 0,
        kept_lines: [1],
      }));
      const runner = ledgerRunner(out, false);
      const item = openBudgetItem({ runner, cap_usd: 5 }, { budgetUsd: 5, ledgerPath, programCapUsd: null, programCapSource: null, runId: null });
      item.guard.uninstall();
      const paid: Paid = { run: item.run, guard: installPaidRequestGuard(item.run, { fetchImpl }), runner, capUsd: 5, ledgerPath };
      let sawEpisodeTimeout = false;
      try {
        return await runTaskSet({
          out, gut, fixture: false, tasksPath, freezePath, databaseUrlEnv: 'UNUSED',
          forms: ['paraphrase'], arms: ['B'], models: [model],
          limit: 1, concurrency: 1, resume: false, windowNote: 'test-probe', paid,
          judgeProfile: 'r138', r138PanelCheck: 'test-probe', countKeywordTimeouts: true,
          openPostgres: async () => {
            const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
            installGuards(brain.engine, { refusals: {} });
            const origSearchKeyword = brain.engine.searchKeyword.bind(brain.engine);
            brain.engine.searchKeyword = async (q: string, ...rest: unknown[]) => {
              const isProbe = q === 'zqxjvk wfpqyz';
              if (!isProbe) {
                sawEpisodeTimeout = true;
                throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
              }
              if (failProbeAfterTimeout && sawEpisodeTimeout) {
                throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
              }
              return origSearchKeyword(q, ...rest);
            };
            const { schema_version, code_schema_version } = await checkSchema(brain.engine, gut);
            return { engine: brain.engine, barrier: 'no_write_privilege', connection: 'direct_or_local', schema_version, code_schema_version, close: brain.close };
          },
        }, () => {});
      } finally {
        paid.guard.uninstall();
        paid.run.close({ finish: false });
      }
    };

    try {
      // Sustained keyword outage (public probe also times out after the episode) aborts with LR_ARM_PREFLIGHT and leaves episode unwritten.
      const dirOutage = join(tmp, 'post-timeout-outage');
      let outageErr: unknown = null;
      try { await runWithKeywordMode(dirOutage, true); } catch (e) { outageErr = e; }
      expect(outageErr).toBeInstanceOf(LiveRecallAbort);
      expect((outageErr as LiveRecallAbort).code).toBe('LR_ARM_PREFLIGHT');
      expect((outageErr as LiveRecallAbort).detail).toContain('keyword_arm_failed');
      expect(loadRecords(join(dirOutage, 'records.local.jsonl')).records.filter(r => r.kind === 'answer')).toEqual([]);

      // Terminal Particle 504 (timed_out) + failing post-timeout probe MUST persist the terminal exclusion before aborting so --resume never re-bills it.
      const dirTimedOut = join(tmp, 'post-timeout-particle-504');
      let timedOutErr: unknown = null;
      try { await runWithKeywordMode(dirTimedOut, true, 'particle-1'); } catch (e) { timedOutErr = e; }
      expect(timedOutErr).toBeInstanceOf(LiveRecallAbort);
      expect((timedOutErr as LiveRecallAbort).code).toBe('LR_ARM_PREFLIGHT');
      const timedOutAnswers = loadRecords(join(dirTimedOut, 'records.local.jsonl')).records.filter((r): r is AnswerRecord => r.kind === 'answer');
      expect(timedOutAnswers).toHaveLength(1);
      expect(timedOutAnswers[0]!.status).toBe('timed_out');
      expect(timedOutAnswers[0]!.stages).toEqual(['keyword_arm_timeout']);

      // Isolated query timeout (public probe stays healthy) writes and counts the episode with exact timeout counts.
      const dirIsolated = join(tmp, 'post-timeout-isolated');
      const okRes = await runWithKeywordMode(dirIsolated, false);
      expect(okRes.result).toBe('complete');
      const card = JSON.parse(readFileSync(okRes.scorecard, 'utf8'));
      expect(card.cells.paraphrase.B['claude-opus-5-5'].counted).toBe(1);
      expect(card.cells.paraphrase.B['claude-opus-5-5'].excluded.degraded).toBe(0);
      expect(card.custody.degraded_stages.keyword_arm_timeout).toBe(1);
      expect(card.custody.degraded_stages.keyword_arm_timeout_episodes).toBe(1);
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenai;
      if (prevParticle === undefined) delete process.env.PARTICLE_API_KEY; else process.env.PARTICLE_API_KEY = prevParticle;
      restoreTransports();
    }
  }, 60_000);
});
