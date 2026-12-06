/**
 * eval-takes-quality CLI — sub-subcommand dispatch + brain-routing
 * (codex review #10).
 *
 * The dispatch helper is pure so we test it directly. The "replay works
 * without DATABASE_URL" assertion is end-to-end in test/e2e/eval-takes-quality.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, test, expect } from 'bun:test';
import { parseSubcmd, runEvalTakesQuality, runReplayNoBrain } from '../src/commands/eval-takes-quality.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('parseSubcmd — sub-subcommand dispatch', () => {
  test('"" or --help → help', () => {
    expect(parseSubcmd([]).subcmd).toBe('help');
    expect(parseSubcmd(['--help']).subcmd).toBe('help');
    expect(parseSubcmd(['-h']).subcmd).toBe('help');
  });

  test('run / replay / trend / regress all parse', () => {
    expect(parseSubcmd(['run']).subcmd).toBe('run');
    expect(parseSubcmd(['replay', 'foo.json']).subcmd).toBe('replay');
    expect(parseSubcmd(['trend']).subcmd).toBe('trend');
    expect(parseSubcmd(['regress', '--against', 'p']).subcmd).toBe('regress');
  });

  test('unknown subcmd → help', () => {
    expect(parseSubcmd(['frobnicate']).subcmd).toBe('help');
  });

  test('passes argv tail to the subcommand', () => {
    const r = parseSubcmd(['run', '--limit', '50', '--json']);
    expect(r.argv).toEqual(['--limit', '50', '--json']);
    expect(r.json).toBe(true);
  });
});

describe('runReplayNoBrain — codex review #10 brain-routing', () => {
  let tmpDir: string;
  beforeAll(() => { tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-cli-test-')); });
  afterAll(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  test('exits 2 with usage when no path given', async () => {
    const exit = await runReplayNoBrain([]);
    expect(exit).toBe(2);
  });

  test('reads and renders a valid receipt — exit 0 on PASS', async () => {
    const path = join(tmpDir, 'pass.json');
    writeFileSync(path, JSON.stringify({
      schema_version: 1,
      ts: '2026-05-09T22:00:00Z',
      rubric_version: 'v1.0', rubric_sha8: 'r0001',
      corpus: { source: 'db', n_takes: 5, slug_prefix: null, corpus_sha8: 'c0001' },
      prompt_sha8: 'p0001', models_sha8: 'm0001',
      models: ['openai:gpt-4o'],
      cycles_run: 1, successes_per_cycle: [1],
      verdict: 'pass',
      scores: {}, overall_score: 8, cost_usd: 0.5,
    }));
    const exit = await runReplayNoBrain([path, '--json']);
    expect(exit).toBe(0);
  });

  test('exit 1 on FAIL receipt', async () => {
    const path = join(tmpDir, 'fail.json');
    writeFileSync(path, JSON.stringify({
      schema_version: 1, ts: '2026-05-09T22:00:00Z',
      rubric_version: 'v1.0', rubric_sha8: 'r0001',
      corpus: { source: 'db', n_takes: 5, slug_prefix: null, corpus_sha8: 'c0001' },
      prompt_sha8: 'p0001', models_sha8: 'm0001',
      models: ['openai:gpt-4o'],
      cycles_run: 1, successes_per_cycle: [1],
      verdict: 'fail',
      scores: {}, overall_score: 5, cost_usd: 0.5,
    }));
    const exit = await runReplayNoBrain([path, '--json']);
    expect(exit).toBe(1);
  });

  test('exit 2 on INCONCLUSIVE receipt', async () => {
    const path = join(tmpDir, 'inc.json');
    writeFileSync(path, JSON.stringify({
      schema_version: 1, ts: '2026-05-09T22:00:00Z',
      rubric_version: 'v1.0', rubric_sha8: 'r0001',
      corpus: { source: 'db', n_takes: 5, slug_prefix: null, corpus_sha8: 'c0001' },
      prompt_sha8: 'p0001', models_sha8: 'm0001',
      models: ['openai:gpt-4o'],
      cycles_run: 1, successes_per_cycle: [0],
      verdict: 'inconclusive',
      scores: {}, overall_score: 0, cost_usd: 0.5,
    }));
    const exit = await runReplayNoBrain([path]);
    expect(exit).toBe(2);
  });

  test('exits 1 on missing receipt file (no silent DB fallback)', async () => {
    const exit = await runReplayNoBrain([join(tmpDir, 'absent.json')]);
    expect(exit).toBe(1);
  });
});

describe('runEvalTakesQuality regress — inconclusive receipt handling', () => {
  let tmpDir: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-regress-cli-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.putPage('test/regress-cli-seed', {
      type: 'note', title: 't', compiled_truth: 'b', frontmatter: {},
    });
    const [{ id }] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = 'test/regress-cli-seed' LIMIT 1`,
    );
    await engine.addTakesBatch([
      { page_id: id, row_num: 1, claim: 'regress cli seed', kind: 'take', holder: 'world', weight: 0.5 },
    ]);
  });

  afterEach(() => {
    resetGateway();
  });

  afterAll(async () => {
    resetGateway();
    await engine.disconnect();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function captureExit(fn: () => Promise<void>): Promise<number> {
    const origExit = process.exit;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      code = c ?? 0;
      throw new Error(`__CAPTURED_EXIT_${code}`);
    }) as typeof process.exit;
    try {
      await fn();
    } catch (e) {
      if (!(e instanceof Error) || !e.message.startsWith('__CAPTURED_EXIT_')) throw e;
    } finally {
      process.exit = origExit;
    }
    return code ?? -1;
  }

  test('regress on zero-call quorum refusal exits 2 and does not persist to DB', async () => {
    const priorPath = join(tmpDir, 'prior-quorum.json');
    writeFileSync(priorPath, JSON.stringify({
      schema_version: 1, ts: '2026-05-09T22:00:00Z',
      rubric_version: 'v1.0', rubric_sha8: 'r0001',
      corpus: { source: 'db', n_takes: 1, slug_prefix: 'test/regress-cli-seed', corpus_sha8: 'c0001' },
      prompt_sha8: 'p0001', models_sha8: 'm0001',
      models: ['google:gemini-4-neon', 'anthropic:claude-opus-5-5', 'deepseek:deepseek-v4-pro'],
      cycles_run: 1, successes_per_cycle: [3],
      verdict: 'pass', scores: {}, overall_score: 8, cost_usd: 0.5,
    }));

    const exit = await withEnv({
      GBRAIN_HOME: tmpDir,
      GOOGLE_GENERATIVE_AI_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      ANTHROPIC_API_KEY: 'sk-ant-test',
      DEEPSEEK_API_KEY: undefined,
    }, () => captureExit(() => runEvalTakesQuality(engine, ['regress', '--against', priorPath, '--cycles', '1', '--json'])));

    expect(exit).toBe(2);
    const rows = await engine.executeRaw<{ n: number | string }>('SELECT count(*)::int AS n FROM eval_takes_quality_runs');
    expect(Number(rows[0].n)).toBe(0);
  });

  test('regress on paid inconclusive run (cycles_run > 0) exits 2 and retains DB receipt', async () => {
    const priorPath = join(tmpDir, 'prior-paid.json');
    writeFileSync(priorPath, JSON.stringify({
      schema_version: 1, ts: '2026-05-09T22:00:00Z',
      rubric_version: 'v1.0', rubric_sha8: 'r0001',
      corpus: { source: 'db', n_takes: 1, slug_prefix: 'test/regress-cli-seed', corpus_sha8: 'c0001' },
      prompt_sha8: 'p0001', models_sha8: 'm0001',
      models: ['google:gemini-4-neon', 'anthropic:claude-opus-5-5', 'deepseek:deepseek-v4-pro'],
      cycles_run: 1, successes_per_cycle: [3],
      verdict: 'pass', scores: {}, overall_score: 8, cost_usd: 0.5,
    }));

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({
          id: 'msg_bad', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'not json' }], stop_reason: 'end_turn',
          usage: { input_tokens: 200, output_tokens: 100 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl_bad', object: 'chat.completion', model: 'deepseek-v4-pro',
        choices: [{ index: 0, message: { role: 'assistant', content: 'not json' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    let exit = -1;
    try {
      exit = await withEnv({
        GBRAIN_HOME: tmpDir,
        GOOGLE_GENERATIVE_AI_API_KEY: undefined,
        GEMINI_API_KEY: undefined,
        ANTHROPIC_API_KEY: 'sk-ant-test',
        DEEPSEEK_API_KEY: 'sk-ds-test',
      }, () => captureExit(() => runEvalTakesQuality(engine, ['regress', '--against', priorPath, '--cycles', '1', '--json'])));
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(exit).toBe(2);
    const rows = await engine.executeRaw<{ verdict: string; cost_usd: number }>('SELECT verdict, cost_usd FROM eval_takes_quality_runs');
    expect(rows).toHaveLength(1);
    expect(rows[0].verdict).toBe('inconclusive');
    expect(Number(rows[0].cost_usd)).toBeGreaterThan(0);
  });
});

// We import beforeAll / afterAll from bun:test; re-declare for the inner suite.
import { beforeAll, afterAll } from 'bun:test';
