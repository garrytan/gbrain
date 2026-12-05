import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSchema, LiveRecallAbort, readOnlyUrl } from '../../eval/runner/live-recall/brain.ts';
import { redactScorecardFiles, redactTaskMarkdown, redactTaskScorecard } from '../../eval/runner/live-recall/redact-scorecard.ts';
import { episodeKey, judgeEpisode, type AnswerRecord, type JudgeRecord, type Task } from '../../eval/runner/live-recall/task-arms.ts';
import { judgeFor, normalizeModelId, secondJudgeFor, SUPPORTED_JUDGES, SUPPORTED_MODELS } from '../../eval/runner/live-recall/task-judge.ts';
import { buildTaskScorecard, renderTaskMarkdown, validateTaskScorecard } from '../../eval/runner/live-recall/task-scorecard.ts';
import { FIXTURE_TASKS, harnessDigest, main as tasksMain, readJudgeCheck, runTaskSet } from '../../eval/runner/live-recall/tasks.ts';

const tmp = mkdtempSync(join(tmpdir(), 'lr-r54-r138-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('live-recall R54 readers and R138 cross-family judges (GST-5195)', () => {
  test('supports all four R54 models and normalizes matching provider prefixes fail-closed', () => {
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
