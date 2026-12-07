/**
 * End-to-end hermetic tests for sb2-11 PR 1 (GST-5467):
 *   - Isolated per-question search_latency_ms (excludes import, reader, judge)
 *   - Unmixed retrieved_context_tokens vs reader_input_tokens across --retrieval-only and QA
 *   - Preserved search telemetry on downstream reader throws; pre_search_failure separated
 *   - Live vs resumed recall parity on reader-error rows (reader_max_tokens)
 *   - --resume-from into a different --output path (non-judge partial + no-op + judge backfill)
 *   - Judge backfill preserves search_latency_ms and never times judge calls as search latency
 *   - One-line stderr MemScore with explicit QA vs recall_all@k labeling
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { runEvalLongMemEval } from '../src/commands/eval-longmemeval.ts';
import type { ThinkLLMClient } from '../src/core/think/index.ts';
import type { ChatResult } from '../src/core/ai/gateway.ts';
import { createBenchmarkBrain } from '../src/eval/longmemeval/harness.ts';
import type { JudgeChatFn } from '../src/eval/shared/judge-runner.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { EmbeddingCache, type EmbedTransportFn } from '../src/eval/shared/embed-cache.ts';
import { RETRIEVED_CONTEXT_TOKEN_BASIS } from '../src/eval/longmemeval/metrics.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';

let dir: string;
let dataset: string;
let engine: PGLiteEngine;

const QUESTIONS = [
  {
    question_id: 'ms-1',
    question_type: 'single-session-user',
    question: 'Alice tea',
    answer: 'mint tea',
    question_date: '2024-05-10',
    answer_session_ids: ['sess-tea'],
    haystack_dates: ['2024-05-01', '2024-05-02'],
    haystack_sessions: [
      { session_id: 'sess-tea', turns: [{ role: 'user', content: 'Alice always drinks mint tea in the afternoon.' }] },
      { session_id: 'sess-decoy', turns: [{ role: 'user', content: 'The garden fence was painted blue.' }] },
    ],
  },
  {
    question_id: 'ms-2',
    question_type: 'multi-session',
    question: 'studio table',
    answer: 'cedar',
    question_date: '2024-05-11',
    answer_session_ids: ['sess-wood'],
    haystack_dates: ['2024-05-03'],
    haystack_sessions: [
      { session_id: 'sess-wood', turns: [{ role: 'user', content: 'The studio table is solid cedar.' }] },
    ],
  },
  {
    question_id: 'ms-3_abs',
    question_type: 'single-session-user',
    question: 'What is the secret vault code?',
    answer: 'unknown',
    question_date: '2024-05-12',
    answer_session_ids: ['sess-abs'],
    haystack_dates: ['2024-05-04'],
    haystack_sessions: [
      { session_id: 'sess-abs', turns: [{ role: 'user', content: 'We discussed lunch menus today.' }] },
    ],
  },
];

beforeAll(async () => {
  engine = await createBenchmarkBrain();
  dir = mkdtempSync(join(tmpdir(), 'lme-memscore-'));
  dataset = join(dir, 'dataset.jsonl');
  writeFileSync(dataset, QUESTIONS.map(q => JSON.stringify(q)).join('\n') + '\n', 'utf8');
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const BASE = ['--keyword-only', '--no-trajectory', '--no-embed-cache', '--by-type', '--top-k', '5'];
const READER_MODEL = 'anthropic:claude-sonnet-4-6';

function splitOutput(path: string): { rows: Array<Record<string, any>>; summary: Record<string, any> | undefined } {
  const all = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return {
    rows: all.filter(r => r.kind !== 'by_type_summary'),
    summary: all.find(r => r.kind === 'by_type_summary'),
  };
}

async function runCapturing(
  args: string[],
  runOpts: Parameters<typeof runEvalLongMemEval>[1],
): Promise<{ stderr: string; error: Error | null }> {
  let stderr = '';
  const origWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  let error: Error | null = null;
  try {
    await runEvalLongMemEval(args, { exitOnError: false, ...runOpts });
  } catch (err: any) {
    error = err instanceof Error ? err : new Error(String(err));
  } finally {
    process.stderr.write = origWrite;
  }
  return { stderr, error };
}

function makeReaderClient(opts: {
  text?: string;
  stopReason?: 'end_turn' | 'max_tokens';
  delayMs?: number;
  inputTokens?: number;
  throwMsg?: string;
} = {}): ThinkLLMClient {
  return {
    create: async (params) => {
      if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));
      if (opts.throwMsg) throw new Error(opts.throwMsg);
      const inputTokens = opts.inputTokens ?? 2500;
      return {
        model: params.model,
        content: [{ type: 'text', text: opts.text ?? 'mint tea' }],
        stop_reason: opts.stopReason ?? 'end_turn',
        usage: { input_tokens: inputTokens, output_tokens: 12 },
      } as unknown as Anthropic.Message;
    },
  };
}

function makeJudgeClient(verdicts: Record<string, 'Yes' | 'No'>, delayMs = 0): JudgeChatFn {
  return async (opts): Promise<ChatResult> => {
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    const content = opts.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    let verdict: 'Yes' | 'No' = 'No';
    for (const q of QUESTIONS) {
      if (content.includes(q.question)) {
        verdict = verdicts[q.question_id] ?? 'No';
        break;
      }
    }
    return {
      text: verdict,
      blocks: [{ type: 'text', text: verdict }],
      stopReason: 'end',
      model: opts.model ?? 'openai:gpt-4o',
      providerId: 'openai',
      responseModel: 'gpt-4o-2024-08-06',
      usage: { input_tokens: 120, output_tokens: 2, cache_read_tokens: 0, cache_creation_tokens: 0 },
    };
  };
}

describe('sb2-11 PR 1: LongMemEval MemScore telemetry & resume rigor', () => {
  test('isolated search_latency_ms excludes reader delay, and retrieved_context_tokens matches identically across --retrieval-only and reader modes', async () => {
    const retOut = join(dir, 'ret-only.jsonl');
    const qaOut = join(dir, 'qa-run.jsonl');

    const ret = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', retOut], { engine });
    expect(ret.error).toBeNull();
    expect(ret.stderr).toContain('[longmemeval] MemScore (recall_all@5):');
    expect(ret.stderr).not.toContain('MemScore (QA):');

    const readerDelayMs = 250;
    let totalReaderMs = 0;
    const baseClient = makeReaderClient({ delayMs: readerDelayMs, inputTokens: 8888 });
    const timedClient: ThinkLLMClient = {
      create: async (req) => {
        const t0 = performance.now();
        const out = await baseClient.create(req);
        totalReaderMs += performance.now() - t0;
        return out;
      },
    };
    const qaWallStart = performance.now();
    const qa = await runCapturing(
      [dataset, ...BASE, '--model', READER_MODEL, '--output', qaOut],
      { engine, client: timedClient },
    );
    const qaWallMs = performance.now() - qaWallStart;
    expect(qa.error).toBeNull();
    expect(qa.stderr).toContain('[longmemeval] MemScore (recall_all@5):');

    const retParsed = splitOutput(retOut);
    const qaParsed = splitOutput(qaOut);
    expect(retParsed.rows).toHaveLength(3);
    expect(qaParsed.rows).toHaveLength(3);

    // Mathematically flake-proof isolation check: totalWall = import + search + reader + overhead,
    // so (totalWall - sumSearch) must remain >= totalReaderMs regardless of CI CPU speed.
    const sumQaSearchMs = qaParsed.rows.reduce((acc, r) => acc + (r.search_latency_ms as number), 0);
    expect(totalReaderMs).toBeGreaterThanOrEqual(readerDelayMs * 3 - 30);
    expect(qaWallMs - sumQaSearchMs).toBeGreaterThanOrEqual(totalReaderMs - 30);

    for (let i = 0; i < 3; i++) {
      const rRow = retParsed.rows[i];
      const qRow = qaParsed.rows[i];
      expect(typeof rRow.search_latency_ms).toBe('number');
      expect(rRow.search_latency_ms).toBeGreaterThanOrEqual(0);
      expect(typeof qRow.search_latency_ms).toBe('number');
      expect(qRow.search_latency_ms).toBeGreaterThanOrEqual(0);
      expect(rRow.retrieved_context_tokens).toBe(qRow.retrieved_context_tokens);
      if (rRow.question_id !== 'ms-3_abs') expect(rRow.retrieved_context_tokens).toBeGreaterThan(0);
      expect(rRow.retrieved_context_token_basis).toBe(RETRIEVED_CONTEXT_TOKEN_BASIS);
      expect(qRow.retrieved_context_token_basis).toBe(RETRIEVED_CONTEXT_TOKEN_BASIS);
      expect(rRow.reader_input_tokens).toBeNull();
      expect(qRow.reader_input_tokens).toBe(8888);
      expect(rRow.engine_kind).toBe('pglite');
      expect(qRow.engine_kind).toBe('pglite');
    }

    // Primary retrieved_context_tokens is NEVER averaged with reader_input_tokens (8888).
    expect(qaParsed.summary?.memscore.retrieved_context_tokens.mean).toBe(retParsed.summary?.memscore.retrieved_context_tokens.mean);
    expect(qaParsed.summary?.memscore.retrieved_context_tokens.mean).toBeLessThan(500);
    expect(qaParsed.summary?.memscore.reader_input_tokens.mean).toBe(8888);
    expect(qaParsed.summary?.memscore.reader_input_tokens.n_observed).toBe(3);
    expect(retParsed.summary?.memscore.reader_input_tokens.n_observed).toBe(0);
    expect(retParsed.summary?.memscore.reader_input_tokens.n_not_applicable).toBe(3);
    expect(retParsed.summary?.memscore.complete).toBe(true);
    expect(qaParsed.summary?.memscore.complete).toBe(true);
    expect(qaParsed.summary?.memscore.engine_kind).toBe('pglite');
    expect(qaParsed.summary?._meta.metric_glossary.memscore).toBeTruthy();
    expect(qaParsed.summary?._meta.metric_glossary.search_latency_ms).toBeTruthy();
    expect(qaParsed.summary?._meta.metric_glossary.retrieved_context_tokens).toBeTruthy();
    expect(qaParsed.summary?._meta.metric_glossary.reader_input_tokens).toBeTruthy();
  }, 60_000);

  test('downstream reader throw preserves completed search_latency_ms and retrieved_context_tokens on the error row', async () => {
    const out = join(dir, 'reader-throw.jsonl');
    const res = await runCapturing(
      [dataset, ...BASE, '--limit', '2', '--model', READER_MODEL, '--output', out],
      { engine, client: makeReaderClient({ throwMsg: 'upstream 503 unavailable' }) },
    );
    expect(res.error).not.toBeNull();
    const { rows, summary } = splitOutput(out);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.error).toContain('upstream 503 unavailable');
      expect(row.pre_search_failure).toBeUndefined();
      expect(typeof row.search_latency_ms).toBe('number');
      expect(row.search_latency_ms).toBeGreaterThanOrEqual(0);
      expect(typeof row.retrieved_context_tokens).toBe('number');
      expect(row.retrieved_context_tokens).toBeGreaterThan(0);
      expect(row.retrieved_context_token_basis).toBe(RETRIEVED_CONTEXT_TOKEN_BASIS);
      expect(row.reader_input_tokens).toBeNull();
      expect(row.engine_kind).toBe('pglite');
    }
    expect(summary?.memscore.pre_search_failures).toBe(0);
    expect(summary?.memscore.search_latency_ms.n_expected).toBe(2);
    expect(summary?.memscore.search_latency_ms.n_observed).toBe(2);
    expect(summary?.memscore.search_latency_ms.n_missing).toBe(0);
    expect(summary?.memscore.retrieved_context_tokens.n_observed).toBe(2);
    expect(summary?.memscore.reader_input_tokens.n_expected).toBe(2);
    expect(summary?.memscore.reader_input_tokens.n_observed).toBe(0);
    expect(summary?.memscore.reader_input_tokens.n_missing).toBe(2);
    expect(summary?.memscore.complete).toBe(false);
  }, 60_000);

  test('live vs resumed recall denominator matches on reader_max_tokens rows', async () => {
    const out = join(dir, 'reader-cutoff.jsonl');
    const live = await runCapturing(
      [dataset, ...BASE, '--limit', '1', '--model', READER_MODEL, '--output', out],
      { engine, client: makeReaderClient({ stopReason: 'max_tokens', inputTokens: 1700 }) },
    );
    expect(live.error).not.toBeNull();
    const liveParsed = splitOutput(out);
    expect(liveParsed.rows).toHaveLength(1);
    expect(liveParsed.rows[0].error).toBe('reader_max_tokens');
    expect(liveParsed.rows[0].hypothesis).toBe('');
    expect(liveParsed.rows[0].reader_input_tokens).toBe(1700);
    expect(typeof liveParsed.rows[0].search_latency_ms).toBe('number');
    // Live foldRow must match seedBucketsFromRows: reader-error rows with empty hypothesis stay out of recall buckets.
    expect(liveParsed.summary?.aggregate.total).toBe(0);
    expect(liveParsed.summary?.memscore.search_latency_ms.n_observed).toBe(1);
    expect(liveParsed.summary?.memscore.reader_input_tokens.n_observed).toBe(1);
    expect(liveParsed.summary?.memscore.complete).toBe(false);
  }, 60_000);

  test('--resume-from into a DIFFERENT --output path preserves prior rows for both partial and no-op non-judge resumes', async () => {
    const part1 = join(dir, 'part1.jsonl');
    const part2 = join(dir, 'part2.jsonl');
    const part3 = join(dir, 'part3.jsonl');

    const r1 = await runCapturing([dataset, ...BASE, '--retrieval-only', '--limit', '1', '--output', part1], { engine });
    expect(r1.error).toBeNull();
    expect(splitOutput(part1).rows.map(r => r.question_id)).toEqual(['ms-1']);

    // Partial non-judge resume into a DIFFERENT output file.
    const r2 = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--output', part2, '--resume-from', part1],
      { engine },
    );
    expect(r2.error).toBeNull();
    const p2 = splitOutput(part2);
    expect(p2.rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);
    expect(p2.summary?.aggregate.total).toBe(2);
    expect(p2.summary?.memscore.complete).toBe(true);

    // No-op non-judge resume into a DIFFERENT output file.
    const r3 = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--output', part3, '--resume-from', part2],
      { engine },
    );
    expect(r3.error).toBeNull();
    expect(r3.stderr).toContain('nothing to do');
    const p3 = splitOutput(part3);
    expect(p3.rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);
    expect(p3.summary?.aggregate.total).toBe(2);
    expect(p3.summary?.memscore.complete).toBe(true);
    expect(p3.summary?.memscore.search_latency_ms.n_observed).toBe(3);
  }, 60_000);

  test('judge-only backfill emits MemScore (QA), preserves prior search_latency_ms, and never times judge calls as search latency on legacy rows', async () => {
    const stamped = join(dir, 'stamped.jsonl');
    const stampedJudged = join(dir, 'stamped-judged.jsonl');
    const r1 = await runCapturing(
      [dataset, ...BASE, '--model', READER_MODEL, '--output', stamped],
      { engine, client: makeReaderClient({ inputTokens: 1600 }) },
    );
    expect(r1.error).toBeNull();
    const originalLatencies = splitOutput(stamped).rows.map(r => r.search_latency_ms);

    const r2 = await runCapturing(
      [dataset, ...BASE, '--model', READER_MODEL, '--judge', '--yes', '--output', stampedJudged, '--resume-from', stamped],
      {
        engine,
        client: makeReaderClient({ throwMsg: 'reader must not run during backfill' }),
        judgeClient: makeJudgeClient({ 'ms-1': 'Yes', 'ms-2': 'Yes', 'ms-3_abs': 'No' }, 60),
      },
    );
    expect({ err: r2.error?.message ?? null, stderr: r2.error ? r2.stderr : '' }).toEqual({ err: null, stderr: '' });
    expect(r2.stderr).toContain('[longmemeval] MemScore (QA): 66.7%');
    const jParsed = splitOutput(stampedJudged);
    expect(jParsed.rows.map(r => r.search_latency_ms)).toEqual(originalLatencies);
    expect(jParsed.summary?.memscore.quality_metric).toBe('qa_accuracy');
    expect(jParsed.summary?.memscore.quality_label).toBe('QA');
    expect(jParsed.summary?.memscore.quality.value).toBeCloseTo(2 / 3, 6);
    expect(jParsed.summary?.memscore.complete).toBe(true);

    // Legacy rows lacking search_latency_ms / retrieved_context_tokens: judge backfill must NOT fabricate latency.
    const legacy = join(dir, 'legacy.jsonl');
    const legacyJudged = join(dir, 'legacy-judged.jsonl');
    const legacyRows = splitOutput(stamped).rows.map(r => {
      const copy = { ...r };
      delete copy.search_latency_ms;
      delete copy.retrieved_context_tokens;
      delete copy.retrieved_context_token_basis;
      delete copy.reader_input_tokens;
      delete copy.engine_kind;
      return copy;
    });
    writeFileSync(legacy, legacyRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const r3 = await runCapturing(
      [dataset, ...BASE, '--model', READER_MODEL, '--judge', '--yes', '--output', legacyJudged, '--resume-from', legacy],
      {
        engine,
        client: makeReaderClient({ throwMsg: 'reader must not run during legacy backfill' }),
        judgeClient: makeJudgeClient({ 'ms-1': 'Yes', 'ms-2': 'Yes', 'ms-3_abs': 'Yes' }, 50),
      },
    );
    expect(r3.error).toBeNull();
    const lParsed = splitOutput(legacyJudged);
    for (const row of lParsed.rows) {
      expect(row.search_latency_ms).toBeUndefined();
      expect(row.retrieved_context_tokens).toBeUndefined();
    }
    expect(lParsed.summary?.memscore.search_latency_ms).toMatchObject({
      n_expected: 3,
      n_observed: 0,
      n_missing: 3,
      p50: null,
      p95: null,
      mean: null,
    });
    expect(lParsed.summary?.memscore.complete).toBe(false);
    expect(lParsed.summary?.memscore.incomplete_reasons).toContain('missing_search_latency');
    expect(lParsed.summary?.memscore.incomplete_reasons).toContain('missing_retrieved_context_tokens');
  }, 60_000);

  test('pre-search failure (gold-touching slug collision) stamps pre_search_failure without imputing 0ms latency', async () => {
    const colDs = join(dir, 'collision.jsonl');
    const colOut = join(dir, 'collision-out.jsonl');
    writeFileSync(colDs, [
      JSON.stringify({
        question_id: 'col-pre',
        question_type: 'single-session-user',
        question: 'Alice tea',
        answer: 'mint tea',
        answer_session_ids: ['sess_a'],
        haystack_dates: ['2024-05-01', '2024-05-02'],
        haystack_sessions: [
          { session_id: 'sess_a', turns: [{ role: 'user', content: 'Alice tea.' }] },
          { session_id: 'sess-a', turns: [{ role: 'user', content: 'Other note.' }] },
        ],
      }),
      JSON.stringify(QUESTIONS[0]),
    ].join('\n') + '\n', 'utf8');

    const res = await runCapturing([colDs, ...BASE, '--retrieval-only', '--output', colOut], { engine });
    expect(res.error).toBeNull();
    const { rows, summary } = splitOutput(colOut);
    expect(rows).toHaveLength(2);
    const errRow = rows.find(r => r.question_id === 'col-pre')!;
    expect(errRow.pre_search_failure).toBe(true);
    expect(errRow.search_latency_ms).toBeUndefined();
    expect(errRow.retrieved_context_tokens).toBeUndefined();
    expect(summary?.memscore.pre_search_failures).toBe(1);
    expect(summary?.memscore.search_latency_ms).toMatchObject({ n_expected: 1, n_observed: 1, n_missing: 0 });
    expect(summary?.memscore.complete).toBe(false);
    expect(summary?.memscore.incomplete_reasons).toContain('pre_search_failures');
  }, 60_000);

  test('embed-cache commit failure after search keeps search_latency_ms and is not tagged pre_search_failure', async () => {
    const out = join(dir, 'embed-commit-fail.jsonl');
    const cachePath = join(dir, 'embed-commit-fail.sqlite');
    const dims = 1536;
    const fakeEmbed = (async (p: { values: string[] }) => ({
      embeddings: p.values.map(v => Array.from({ length: dims }, (_, j) => (j === v.length % dims ? 1 : 0.01))),
      values: p.values,
      usage: { tokens: p.values.length },
      warnings: [],
    })) as unknown as EmbedTransportFn;
    let calls = 0;
    const spy = spyOn(EmbeddingCache.prototype, 'withTransaction').mockImplementation(async function <T>(fn: () => T | Promise<T>): Promise<T> {
      calls++;
      const res = await fn();
      if (calls === 1) throw new Error('simulated embed-cache commit failure');
      return res;
    });
    try {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: dims, env: { OPENAI_API_KEY: 'sk-fake' } });
      __setEmbedTransportForTests(fakeEmbed);
      const res = await runCapturing(
        [dataset, '--retrieval-only', '--no-trajectory', '--by-type', '--top-k', '5', '--mode', 'balanced', '--reranker', 'off', '--autocut', 'off', '--limit', '2', '--embed-cache', cachePath, '--output', out],
        { engine, embedTransport: fakeEmbed },
      );
      expect(res.error).toBeNull();
      const { rows, summary } = splitOutput(out);
      expect(rows).toHaveLength(2);
      const errRow = rows.find(r => r.question_id === 'ms-1')!;
      expect(errRow.error).toContain('simulated embed-cache commit failure');
      expect(errRow.pre_search_failure).toBeUndefined();
      expect(typeof errRow.search_latency_ms).toBe('number');
      expect(errRow.search_latency_ms).toBeGreaterThanOrEqual(0);
      expect(typeof errRow.retrieved_context_tokens).toBe('number');
      expect(errRow.retrieved_context_tokens).toBeGreaterThan(0);
      expect(summary?.memscore.pre_search_failures).toBe(0);
      expect(summary?.memscore.search_latency_ms).toMatchObject({ n_expected: 2, n_observed: 2, n_missing: 0 });
    } finally {
      spy.mockRestore();
      __setEmbedTransportForTests(null);
      resetGateway();
    }
  }, 60_000);

  test('same file given as relative --resume-from and absolute --output resumes in place without losing prior rows', async () => {
    const outAbs = join(dir, 'same-file-spellings.jsonl');
    const r1 = await runCapturing([dataset, ...BASE, '--retrieval-only', '--limit', '1', '--output', outAbs], { engine });
    expect(r1.error).toBeNull();
    expect(splitOutput(outAbs).rows.map(r => r.question_id)).toEqual(['ms-1']);

    const resumeRel = relative(process.cwd(), outAbs);
    const r2 = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--output', outAbs, '--resume-from', resumeRel],
      { engine },
    );
    expect(r2.error).toBeNull();
    const parsed = splitOutput(outAbs);
    expect(parsed.rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);
    expect(parsed.summary?.memscore.complete).toBe(true);
    expect(parsed.summary?.memscore.search_latency_ms).toMatchObject({ n_expected: 3, n_observed: 3, n_missing: 0 });
  }, 60_000);

  test('symlink and hardlink aliases between --resume-from and --output treat the file as same-file (append+compact, never truncate)', async () => {
    const orig = join(dir, 'alias-orig.jsonl');
    const sym = join(dir, 'alias-sym.jsonl');
    const hard = join(dir, 'alias-hard.jsonl');
    const r1 = await runCapturing([dataset, ...BASE, '--retrieval-only', '--limit', '2', '--output', orig], { engine });
    expect(r1.error).toBeNull();
    symlinkSync(orig, sym);
    linkSync(orig, hard);

    // Partial resume through symlink completes ms-3_abs without truncating orig
    const r2 = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', sym, '--resume-from', orig], { engine });
    expect(r2.error).toBeNull();
    expect(splitOutput(orig).rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);

    // No-op resume through hardlink preserves all rows and keeps hardlink target intact
    const r3 = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', hard, '--resume-from', orig], { engine });
    expect(r3.error).toBeNull();
    expect(splitOutput(orig).rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);
    expect(splitOutput(hard).summary?.memscore.complete).toBe(true);
  }, 60_000);

  test('cross-dataset resume with identical question_ids but mutated haystack is refused by default, incomplete with --allow-mixed-run-config, while subset-to-full resume succeeds', async () => {
    const outA = join(dir, 'ds-a.jsonl');
    const rA = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', outA], { engine });
    expect(rA.error).toBeNull();

    // Subset file holding identical ms-1 -> resuming into full dataset succeeds with complete=true
    const subDs = join(dir, 'ds-sub.jsonl');
    const subOut = join(dir, 'ds-sub-out.jsonl');
    const fullFromSub = join(dir, 'ds-full-from-sub.jsonl');
    writeFileSync(subDs, JSON.stringify(QUESTIONS[0]) + '\n', 'utf8');
    const rSub = await runCapturing([subDs, ...BASE, '--retrieval-only', '--output', subOut], { engine });
    expect(rSub.error).toBeNull();
    const rFull = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', fullFromSub, '--resume-from', subOut], { engine });
    expect(rFull.error).toBeNull();
    expect(splitOutput(fullFromSub).summary?.memscore.complete).toBe(true);

    // Mutated haystack on same question_ids -> refused by default, incomplete with --allow-mixed-run-config
    const mutatedDs = join(dir, 'ds-mutated.jsonl');
    const mutatedQuestions = QUESTIONS.map((q, idx) =>
      idx === 0
        ? { ...q, haystack_sessions: [{ session_id: 'sess-tea', turns: [{ role: 'user', content: 'Alice switched to oolong tea completely.' }] }] }
        : q,
    );
    writeFileSync(mutatedDs, mutatedQuestions.map(q => JSON.stringify(q)).join('\n') + '\n', 'utf8');

    const refusedOut = join(dir, 'ds-mutated-refused.jsonl');
    const rRefused = await runCapturing([mutatedDs, ...BASE, '--retrieval-only', '--output', refusedOut, '--resume-from', outA], { engine });
    expect(rRefused.error).not.toBeNull();
    expect(rRefused.stderr).toContain('dataset mismatch');

    const forcedOut = join(dir, 'ds-mutated-forced.jsonl');
    const rForced = await runCapturing(
      [mutatedDs, ...BASE, '--retrieval-only', '--output', forcedOut, '--resume-from', outA, '--allow-mixed-run-config'],
      { engine },
    );
    expect(rForced.error).toBeNull();
    expect(splitOutput(forcedOut).summary?.memscore.complete).toBe(false);
    expect(splitOutput(forcedOut).summary?.memscore.incomplete_reasons).toContain('mixed_run_config');
  }, 60_000);

  test('resuming a larger file with --question-ids scores all three axes (recall, latency, tokens) strictly over the selected slice', async () => {
    const fullOut = join(dir, 'slice-full.jsonl');
    const rFull = await runCapturing([dataset, ...BASE, '--retrieval-only', '--output', fullOut], { engine });
    expect(rFull.error).toBeNull();
    const fullRows = splitOutput(fullOut).rows;
    const ms1 = fullRows.find(r => r.question_id === 'ms-1')!;

    const idsFile = join(dir, 'only-ms1.txt');
    writeFileSync(idsFile, 'ms-1\n', 'utf8');
    const sliceOut = join(dir, 'slice-only-ms1.jsonl');
    const rSlice = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--question-ids', idsFile, '--output', sliceOut, '--resume-from', fullOut],
      { engine },
    );
    expect(rSlice.error).toBeNull();
    const parsed = splitOutput(sliceOut);
    expect(parsed.rows.map(r => r.question_id)).toEqual(['ms-1']);
    expect(parsed.summary?.aggregate.total).toBe(1);
    expect(parsed.summary?.memscore.selected_questions_expected).toBe(1);
    expect(parsed.summary?.memscore.selected_questions_observed).toBe(1);
    expect(parsed.summary?.memscore.search_latency_ms).toMatchObject({ n_expected: 1, n_observed: 1, mean: ms1.search_latency_ms });
    expect(parsed.summary?.memscore.retrieved_context_tokens).toMatchObject({ n_expected: 1, n_observed: 1, mean: ms1.retrieved_context_tokens });
    expect(parsed.summary?.memscore.complete).toBe(true);

    // #3: in-place narrowing on the SAME file must be refused so disk rows and summary never diverge
    const rNarrowSame = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--question-ids', idsFile, '--output', fullOut, '--resume-from', fullOut],
      { engine },
    );
    expect(rNarrowSame.error).not.toBeNull();
    expect(rNarrowSame.stderr).toContain('refusing in-place narrowing');
    expect(splitOutput(fullOut).rows.map(r => r.question_id)).toEqual(['ms-1', 'ms-2', 'ms-3_abs']);
  }, 60_000);

  test('questionContentFingerprint catches swapped haystack_session_ids (_s format), changed question_date, and changed question_type', async () => {
    const { questionContentFingerprint } = await import('../src/eval/longmemeval/resume.ts');
    const baseS = {
      question_id: 's1',
      question_type: 'single-session-user',
      question_date: '2024-05-10',
      question: 'Alice tea',
      answer: 'mint tea',
      answer_session_ids: ['sess_a'],
      haystack_dates: ['2024-05-01', '2024-05-02'],
      haystack_session_ids: ['sess_a', 'sess_b'],
      haystack_sessions: [[{ role: 'user', content: 'mint' }], [{ role: 'user', content: 'other' }]],
    };
    const fpBase = questionContentFingerprint(baseS);
    expect(questionContentFingerprint({ ...baseS, haystack_session_ids: ['sess_b', 'sess_a'] })).not.toBe(fpBase);
    expect(questionContentFingerprint({ ...baseS, question_date: '2024-06-01' })).not.toBe(fpBase);
    expect(questionContentFingerprint({ ...baseS, question_type: 'multi-session' })).not.toBe(fpBase);
  });

  test('zero provider reader usage is recorded as null (not 0), and an unjudged all-abstention slice reports incomplete (missing_quality)', async () => {
    // Zero usage from provider fallback -> reader_input_tokens: null, incomplete
    const zeroOut = join(dir, 'zero-usage.jsonl');
    const rZero = await runCapturing(
      [dataset, ...BASE, '--limit', '1', '--model', READER_MODEL, '--output', zeroOut],
      { engine, client: makeReaderClient({ inputTokens: 0 }) },
    );
    expect(rZero.error).toBeNull();
    const zParsed = splitOutput(zeroOut);
    expect(zParsed.rows[0].reader_input_tokens).toBeNull();
    expect(zParsed.summary?.memscore.reader_input_tokens).toMatchObject({ n_expected: 1, n_observed: 0, n_missing: 1, mean: null });
    expect(zParsed.summary?.memscore.complete).toBe(false);
    expect(zParsed.summary?.memscore.incomplete_reasons).toContain('missing_reader_input_tokens');

    // All-abstention unjudged slice -> quality.value: null, complete: false (missing_quality)
    const absIds = join(dir, 'only-abs.txt');
    writeFileSync(absIds, 'ms-3_abs\n', 'utf8');
    const absOut = join(dir, 'only-abs.jsonl');
    const rAbs = await runCapturing(
      [dataset, ...BASE, '--retrieval-only', '--question-ids', absIds, '--output', absOut],
      { engine },
    );
    expect(rAbs.error).toBeNull();
    const aParsed = splitOutput(absOut);
    expect(aParsed.summary?.memscore.quality.value).toBeNull();
    expect(aParsed.summary?.memscore.complete).toBe(false);
    expect(aParsed.summary?.memscore.incomplete_reasons).toContain('missing_quality');
  }, 60_000);
});
