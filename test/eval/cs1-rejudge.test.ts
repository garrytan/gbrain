/**
 * Keyless tests for eval/runner/cs1-rejudge.ts and cs1-load.ts --verdicts:
 * - verifies exact Gemini generateContent payload (thinkingLevel: low, temp: 0, maxOutputTokens: 2048)
 * - skips thought parts (part.thought === true) and parses BG1 JSON verdict
 * - enforces paid-window + cap guard, cross-family check, budget cap stop, retry on 429 & malformed JSON
 * - verifies crash-safe resume (truncating incomplete trailing line, skipping done answers, refusing prompt/config mismatch)
 * - verifies cs1-load.ts --verdicts replaces key-match scoring, verifies prompt_sha256, and fails closed on missing/mismatched verdicts
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertCrossFamily, CS1_REJUDGE_CONFIG, CS1_REJUDGE_CONFIG_SHA256, CS1_REJUDGE_MODEL, CS1_REJUDGE_SCHEMA,
  estimateReservationUsd, parseCs1RejudgeArgs, rejudgeCs1Answers, verdictUsageUsd, type Cs1AnswerTarget, type Cs1VerdictRow,
} from '../../eval/runner/cs1-rejudge.ts';
import { cs1CellSystem, cs1Load, loadCs1Verdicts } from '../../eval/runner/cs1-load.ts';
import { bg1JudgePrompt, instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import type { MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';

const tmp = mkdtempSync(join(tmpdir(), 'cs1-rejudge-test-'));
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const Q1: MemoryQuestion = {
  id: 'bg1-dev-01:s1_updated:0',
  conversation: 'bg1-dev-01',
  question: 'Who leads Project Sandpiper now?',
  question_date: '2026-11-23',
  category: 's1_updated',
  gold: ['s10'],
  abstention: false,
  answer: 'Leila Tran',
  bg1: {
    stratum: 's1_updated',
    family: 'primary',
    form: 'paraphrase',
    slot: 'project-01.lead',
    gold_values: ['Leila Tran', 'Leila'],
    stale_values: ['Nadia Holm'],
    decoy_values: [],
  },
};

const Q2: MemoryQuestion = {
  id: 'bg1-dev-01:s5_withdrawn:0',
  conversation: 'bg1-dev-01',
  question: 'Where is the offsite?',
  question_date: '2026-11-23',
  category: 's5_withdrawn',
  gold: ['s20'],
  abstention: false,
  answer: 'None: Aarhus was a rumour.',
  bg1: {
    stratum: 's5_withdrawn',
    family: 'primary',
    form: 'paraphrase',
    slot: 'company-01.offsite',
    gold_values: ['none', 'nothing'],
    stale_values: ['Aarhus'],
    decoy_values: [],
  },
};

const QUESTIONS = new Map<string, MemoryQuestion>([[Q1.id, Q1], [Q2.id, Q2]]);

const TARGETS: Cs1AnswerTarget[] = [
  {
    answer_id: 'aaaa1111bbbb2222cccc3333dddd4444',
    system: 'gbrain-defaults',
    reader: 'anthropic:claude-opus-5-5',
    world: 'bg1-dev-01',
    question_id: Q1.id,
    stratum: 's1_updated',
    text: 'Nadia Holm ran it earlier, and now Leila Tran leads Project Sandpiper.',
    outcome: 'scored',
  },
  {
    answer_id: 'eeee5555ffff66667777888899990000',
    system: 'gbrain-defaults',
    reader: 'particle:particle-1',
    world: 'bg1-dev-01',
    question_id: Q2.id,
    stratum: 's5_withdrawn',
    text: 'The offsite is in Aarhus.',
    outcome: 'scored',
  },
];

describe('cs1-rejudge guards and client', () => {
  test('refuses same-family judging', () => {
    expect(() => assertCrossFamily('gemini:gemini-4-neon')).toThrow(/same-family/);
    expect(() => assertCrossFamily('google:gemini-4-carbon')).toThrow(/same-family/);
    expect(() => assertCrossFamily('anthropic:claude-opus-5-5')).not.toThrow();
    expect(() => assertCrossFamily('particle:particle-1')).not.toThrow();
  });

  test('refuses real provider calls without --paid-window', async () => {
    await expect(rejudgeCs1Answers({
      targets: TARGETS,
      questions: QUESTIONS,
      outPath: join(tmp, 'no-window.ndjson'),
      capUsd: 1,
      apiKey: 'fake-key-for-test',
    })).rejects.toThrow(/--paid-window/);
  });

  test('sends exact calibrated Gemini generateContent payload, strips thoughts, retries 429 and malformed JSON, and resumes cleanly', async () => {
    const outPath = join(tmp, 'keyless-run.ndjson');
    const seenRequests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    let calls = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json();
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => { headers[k] = v; });
        seenRequests.push({ url: new URL(req.url).pathname, headers, body });
        calls++;
        if (calls === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        }
        if (calls === 2) {
          return Response.json({
            modelVersion: 'gemini-4-neon',
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not valid json at all' }] } }],
            usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 5, thoughtsTokenCount: 50 },
          });
        }
        const promptText = String(body.contents?.[0]?.parts?.[0]?.text ?? '');
        const verdict = promptText.includes('Leila Tran leads') ? 1 : 0;
        return Response.json({
          modelVersion: 'gemini-4-neon',
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Internal reasoning mentioning {"correct": 0} as distraction.' },
                { text: JSON.stringify({ correct: verdict }) },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 10, thoughtsTokenCount: 100 },
        });
      },
    });

    try {
      const s1 = await rejudgeCs1Answers({
        targets: TARGETS,
        questions: QUESTIONS,
        outPath,
        upstream: `http://127.0.0.1:${server.port}`,
        capUsd: 5,
        concurrency: 1,
        retryBaseMs: 5,
      });
      expect(s1.newly_judged).toBe(2);
      expect(s1.failed).toBe(0);
      expect(s1.stopped_on_cap).toBe(false);
      expect(calls).toBe(4);

      const firstReq = seenRequests[0];
      expect(firstReq.url).toBe('/v1beta/models/gemini-4-neon:generateContent');
      expect(firstReq.headers['x-goog-api-key']).toBeUndefined();
      expect(firstReq.body.generationConfig).toEqual({
        temperature: 0,
        maxOutputTokens: CS1_REJUDGE_CONFIG.maxOutputTokens,
        thinkingConfig: { thinkingLevel: 'low' },
      });

      const rows = readFileSync(outPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Cs1VerdictRow);
      expect(rows).toHaveLength(2);
      expect(rows.map(r => [r.answer_id, r.verdict])).toEqual([
        [TARGETS[0].answer_id, 1],
        [TARGETS[1].answer_id, 0],
      ]);
      expect(rows[0].judge_model).toBe(CS1_REJUDGE_MODEL);
      expect(rows[0].judge_config_sha256).toBe(CS1_REJUDGE_CONFIG_SHA256);
      expect(rows[0].instrument_sha256).toBe(instrumentFor('bg1-dev').sha256);
      expect(rows[0].prompt_sha256).toBe(sha256(bg1JudgePrompt(Q1, TARGETS[0].text)));
      expect((rows[0] as unknown as Record<string, unknown>).usd).toBeUndefined();

      // Append a partial trailing line to verify crash-safe truncation and zero extra calls on resume
      appendFileSync(outPath, '{"broken_partial": true');
      const callsBeforeResume = calls;
      const s2 = await rejudgeCs1Answers({
        targets: TARGETS,
        questions: QUESTIONS,
        outPath,
        upstream: `http://127.0.0.1:${server.port}`,
        capUsd: 5,
        concurrency: 1,
      });
      expect(s2.already_done).toBe(2);
      expect(s2.newly_judged).toBe(0);
      expect(calls).toBe(callsBeforeResume);
    } finally {
      server.stop(true);
    }
  });

  test('stops before exceeding budget cap', async () => {
    const outPath = join(tmp, 'cap-stop.ndjson');
    let calls = 0;
    const summary = await rejudgeCs1Answers({
      targets: TARGETS,
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 0.001,
      concurrency: 1,
      fetchImpl: async () => {
        calls++;
        return Response.json({});
      },
    });
    expect(summary.stopped_on_cap).toBe(true);
    expect(summary.newly_judged).toBe(0);
    expect(calls).toBe(0);
  });

  test('refuses to resume into a file with mismatched prompt_sha256', async () => {
    const outPath = join(tmp, 'mismatch.ndjson');
    const badRow: Cs1VerdictRow = {
      schema: 'gbrain-evals/cs1-frontier-verdict/v1',
      answer_id: TARGETS[0].answer_id,
      system: TARGETS[0].system,
      reader: TARGETS[0].reader,
      world: TARGETS[0].world,
      question_id: TARGETS[0].question_id,
      stratum: TARGETS[0].stratum,
      prompt_sha256: '0000000000000000000000000000000000000000000000000000000000000000',
      instrument_id: 'bg1-dev',
      instrument_sha256: instrumentFor('bg1-dev').sha256,
      judge_model: CS1_REJUDGE_MODEL,
      judge_config_sha256: CS1_REJUDGE_CONFIG_SHA256,
      verdict: 1,
      raw: '{"correct": 1}',
      finish: 'STOP',
      response_model: 'gemini-4-neon',
      usage: { prompt: 100, output: 10, thoughts: 50 },
    };
    writeFileSync(outPath, JSON.stringify(badRow) + '\n');
    await expect(rejudgeCs1Answers({
      targets: TARGETS,
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
    })).rejects.toThrow(/mismatched prompt_sha256/);
  });

  test('computes gemini-4-neon list price accurately from usage tokens', () => {
    // 234 prompt * $3/M + (2 + 144) * $15/M = 0.000702 + 0.002190 = 0.002892
    expect(verdictUsageUsd({ prompt: 234, output: 2, thoughts: 144 })).toBeCloseTo(0.002892, 9);
  });

  test('rejects non-STOP finishReason even if text parses as a verdict', async () => {
    const outPath = join(tmp, 'non-stop.ndjson');
    let calls = 0;
    const summary = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
      maxAttempts: 2,
      retryBaseMs: 5,
      fetchImpl: async () => {
        calls++;
        return Response.json({
          modelVersion: 'gemini-4-neon',
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"correct": 1}' }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 10 },
        });
      },
    });
    expect(calls).toBe(2);
    expect(summary.newly_judged).toBe(0);
    expect(summary.failed).toBe(1);
    expect(summary.failures[0].error).toContain('non-STOP finish (MAX_TOKENS)');
  });

  test('resume persists and counts billed spend from non-STOP, malformed, timeout and missing-usage attempts', async () => {
    const outPath = join(tmp, 'failed-billed-resume.ndjson');
    const fetchMaxTok = async () => Response.json({
      modelVersion: 'gemini-4-neon',
      candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'truncated' }] } }],
      usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0, thoughtsTokenCount: 0 },
    });
    // First run spends $3.00 on 1M prompt tokens with MAX_TOKENS (no verdict written), under $5 cap
    const r1 = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: fetchMaxTok,
    });
    expect(r1.spent_usd).toBeCloseTo(3, 4);
    expect(r1.newly_judged).toBe(0);
    // Second run on same output remembers the $3.00 spend, so cap $3.01 stops immediately without paying again
    let calls2 = 0;
    const r2 = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 3.01,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: async () => { calls2++; return fetchMaxTok(); },
    });
    expect(r2.stopped_on_cap).toBe(true);
    expect(calls2).toBe(0);
    expect(r2.spent_usd).toBeCloseTo(3, 4);

    // Timeout retains the reservation instead of releasing it to $0
    const timeoutOut = join(tmp, 'timeout-billed.ndjson');
    const est = estimateReservationUsd(bg1JudgePrompt(Q1, TARGETS[0].text));
    const rTimeout = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath: timeoutOut,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: async () => { throw new Error('timed out'); },
    });
    expect(rTimeout.spent_usd).toBeCloseTo(est, 6);
    expect(rTimeout.failed).toBe(1);

    // Missing usageMetadata retains the reservation and fails the attempt
    const noUsageOut = join(tmp, 'no-usage.ndjson');
    const rNoUsage = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath: noUsageOut,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: async () => Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"correct": 1}' }] } }],
      }),
    });
    expect(rNoUsage.spent_usd).toBeCloseTo(est, 6);
    expect(rNoUsage.newly_judged).toBe(0);
    expect(rNoUsage.failed).toBe(1);
  });

  test('shares one cumulative spend ledger across distinct output files for the same --paid-window', async () => {
    const dir = join(tmp, 'shared-window');
    const shardA = join(dir, 'shard-a.ndjson');
    const shardB = join(dir, 'shard-b.ndjson');
    let calls = 0;
    const paidFetch = async () => {
      calls++;
      return Response.json({
        modelVersion: 'gemini-4-neon',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"correct": 1}' }] } }],
        usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 0, thoughtsTokenCount: 0 },
      });
    };
    const a = await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath: shardA,
      paidWindow: 'WIN-SHARED-1',
      apiKey: 'fake-test-key',
      capUsd: 3.5,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: paidFetch,
    });
    expect(a.newly_judged).toBe(1);
    expect(a.spent_usd).toBeCloseTo(3, 4);
    // Second shard in the same window sees the $3.00 already spent and stops under a $3.01 cap
    const b = await rejudgeCs1Answers({
      targets: [TARGETS[1]],
      questions: QUESTIONS,
      outPath: shardB,
      paidWindow: 'WIN-SHARED-1',
      apiKey: 'fake-test-key',
      capUsd: 3.01,
      maxAttempts: 1,
      retryBaseMs: 0,
      fetchImpl: paidFetch,
    });
    expect(b.stopped_on_cap).toBe(true);
    expect(b.newly_judged).toBe(0);
    expect(calls).toBe(1);
  });

  test('paid mode refuses to resume from keyless dry-run verdicts', async () => {
    const outPath = join(tmp, 'keyless-then-paid.ndjson');
    await rejudgeCs1Answers({
      targets: [TARGETS[0]],
      questions: QUESTIONS,
      outPath,
      upstream: 'http://127.0.0.1:1',
      capUsd: 5,
      fetchImpl: async () => Response.json({
        modelVersion: 'gemini-4-neon',
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"correct": 1}' }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 10 },
      }),
    });
    await expect(rejudgeCs1Answers({
      targets: TARGETS,
      questions: QUESTIONS,
      outPath,
      paidWindow: 'WIN-NO-MIX',
      apiKey: 'fake-test-key',
      capUsd: 5,
      fetchImpl: async () => { throw new Error('must not dispatch'); },
    })).rejects.toThrow(/keyless dry-run verdict/);
  });

  test('CLI argument parser fails closed on unknown flags, non-integer --concurrency/--limit, or omitted --cap-usd', () => {
    expect(() => parseCs1RejudgeArgs([
      '--units-dir', '/tmp/u', '--out', '/tmp/o.ndjson', '--paid-window', 'W1', '--budget-cap-usd', '1',
    ])).toThrow(/unknown argument: --budget-cap-usd/);
    expect(() => parseCs1RejudgeArgs([
      '--units-dir', '/tmp/u', '--out', '/tmp/o.ndjson', '--paid-window', 'W1',
    ])).toThrow(/require explicit --cap-usd/);
    expect(() => parseCs1RejudgeArgs([
      '--units-dir', '/tmp/u', '--out', '/tmp/o.ndjson', '--paid-window', 'W1', '--cap-usd', '5', '--concurrency', 'abc',
    ])).toThrow(/--concurrency must be a positive integer/);
    expect(() => parseCs1RejudgeArgs([
      '--units-dir', '/tmp/u', '--out', '/tmp/o.ndjson', '--paid-window', 'W1', '--cap-usd', '5', '--limit', '0',
    ])).toThrow(/--limit must be a positive integer/);
    const ok = parseCs1RejudgeArgs([
      '--units-dir', '/tmp/u', '--out', '/tmp/o.ndjson', '--paid-window', 'W1', '--cap-usd', '5', '--concurrency', '4', '--limit', '10',
    ]);
    expect(ok.capUsd).toBe(5);
    expect(ok.concurrency).toBe(4);
    expect(ok.limit).toBe(10);
  });
});

describe('cs1Load with frontier verdicts', () => {
  const unitDir = join(tmp, 'unit-1');
  const cellId = 'cs1.gbrain-defaults.shipped-defaults';
  const rid = 'r1234567890abcdef';
  const runDir = join(unitDir, 'runs', cellId);
  const rDir = join(runDir, 'r', rid);
  const ans1Id = TARGETS[0].answer_id;
  const ans2Id = TARGETS[1].answer_id;
  const ladder = { provider: 'test', instances: [{ name: 'small', memory_gib: 8, usd_per_hour: 0.1 }], storage_usd_per_gb_month: 0.08 };

  test('replaces unclear key-match with frontier verdicts and fails closed when missing or tampered', () => {
    const fs = require('node:fs');
    const cellArmDir = join(unitDir, 'cells', `${cellId}.whole-default`);
    fs.mkdirSync(rDir, { recursive: true });
    fs.mkdirSync(cellArmDir, { recursive: true });
    writeFileSync(join(runDir, 'realizations.ndjson'), JSON.stringify({
      realization_id: rid, conversation: 'bg1-dev-01', event: 'ingested', at: '2026-11-26T00:00:00Z',
      ns: 'ns1', ingest: { content_tokens: 1000, ingested_tokens: 1000, sessions: 10 },
    }) + '\n');
    writeFileSync(join(runDir, 'hosting.ndjson'), JSON.stringify({
      at: '2026-11-26T00:00:01Z', harness_rss_bytes: 1e8, containers: [], volumes: [],
    }) + '\n');
    const ansLines = [
      JSON.stringify({ answer_id: ans1Id, realization_id: rid, question_id: Q1.id, conversation: 'bg1-dev-01', reader: 'anthropic:claude-opus-5-5', replicate: 0, text: TARGETS[0].text, outcome: 'scored' }),
      JSON.stringify({ answer_id: ans2Id, realization_id: rid, question_id: Q2.id, conversation: 'bg1-dev-01', reader: 'particle:particle-1', replicate: 0, text: TARGETS[1].text, outcome: 'scored' }),
    ].join('\n') + '\n';
    writeFileSync(join(rDir, 'answers.ndjson'), ansLines);
    writeFileSync(join(cellArmDir, 'answers.ndjson'), ansLines);

    // Without verdicts: TARGETS[0] mentions both Nadia Holm (stale) and Leila Tran (gold), so key-match marks it unclear
    const keyMatched = cs1Load([{ dir: unitDir, usage: [] }], {
      cells: new Map([[cellId, 'gbrain-defaults']]),
      questions: QUESTIONS,
      ladder,
    });
    expect(keyMatched.input.systems[0].worlds[0].readers['claude-opus-5-5'].classes).toEqual(['unclear']);

    // With verified verdicts: TARGETS[0] becomes correct, TARGETS[1] becomes other (0 unclear)
    const vPath = join(tmp, 'verdicts.ndjson');
    const baseMeta = {
      schema: CS1_REJUDGE_SCHEMA,
      instrument_sha256: instrumentFor('bg1-dev').sha256,
      judge_model: CS1_REJUDGE_MODEL,
      judge_config_sha256: CS1_REJUDGE_CONFIG_SHA256,
      finish: 'STOP',
    };
    writeFileSync(vPath, [
      JSON.stringify({ ...baseMeta, answer_id: ans1Id, verdict: 1, prompt_sha256: sha256(bg1JudgePrompt(Q1, TARGETS[0].text)) }),
      JSON.stringify({ ...baseMeta, answer_id: ans2Id, verdict: 0, prompt_sha256: sha256(bg1JudgePrompt(Q2, TARGETS[1].text)) }),
    ].join('\n') + '\n');
    const verdicts = loadCs1Verdicts(vPath);
    const judged = cs1Load([{ dir: unitDir, usage: [] }], {
      cells: new Map([[cellId, 'gbrain-defaults']]),
      questions: QUESTIONS,
      ladder,
      verdicts,
    });
    expect(judged.missing_verdicts).toEqual([]);
    expect(judged.input.systems[0].worlds[0].readers['claude-opus-5-5'].classes).toEqual(['correct']);
    expect(judged.input.systems[0].worlds[0].readers['particle-1'].classes).toEqual(['other']);

    // Missing verdict fails closed
    const partial = new Map([[ans1Id, verdicts.get(ans1Id)!]]);
    const missing = cs1Load([{ dir: unitDir, usage: [] }], {
      cells: new Map([[cellId, 'gbrain-defaults']]),
      questions: QUESTIONS,
      ladder,
      verdicts: partial,
    });
    expect(missing.missing_verdicts).toEqual([ans2Id]);

    // Tampered prompt_sha256 fails closed
    const tampered = new Map([
      [ans1Id, { verdict: 1 as const, prompt_sha256: 'deadbeef' }],
      [ans2Id, verdicts.get(ans2Id)!],
    ]);
    const bad = cs1Load([{ dir: unitDir, usage: [] }], {
      cells: new Map([[cellId, 'gbrain-defaults']]),
      questions: QUESTIONS,
      ladder,
      verdicts: tampered,
    });
    expect(bad.missing_verdicts).toEqual([ans1Id]);

    // loadCs1Verdicts fails closed on missing prompt_sha256, keyless rows, non-STOP finish, and mixed judges
    const badNoHash = join(tmp, 'bad-no-hash.ndjson');
    writeFileSync(badNoHash, JSON.stringify({ ...baseMeta, answer_id: ans1Id, verdict: 1 }) + '\n');
    expect(() => loadCs1Verdicts(badNoHash)).toThrow(/missing required integrity hashes/);

    const badKeyless = join(tmp, 'bad-keyless.ndjson');
    writeFileSync(badKeyless, JSON.stringify({ ...baseMeta, execution_mode: 'keyless', answer_id: ans1Id, verdict: 1, prompt_sha256: 'abc' }) + '\n');
    expect(() => loadCs1Verdicts(badKeyless)).toThrow(/keyless dry run/);

    const badFinish = join(tmp, 'bad-finish.ndjson');
    writeFileSync(badFinish, JSON.stringify({ ...baseMeta, finish: 'MAX_TOKENS', answer_id: ans1Id, verdict: 1, prompt_sha256: 'abc' }) + '\n');
    expect(() => loadCs1Verdicts(badFinish)).toThrow(/non-STOP finish/);

    const badMixed = join(tmp, 'bad-mixed.ndjson');
    writeFileSync(badMixed, [
      JSON.stringify({ ...baseMeta, answer_id: ans1Id, verdict: 1, prompt_sha256: 'abc' }),
      JSON.stringify({ ...baseMeta, judge_model: 'openai:gpt-6.2-sol', answer_id: ans2Id, verdict: 0, prompt_sha256: 'def' }),
    ].join('\n') + '\n');
    expect(() => loadCs1Verdicts(badMixed)).toThrow(/mixed judge_model/);

    // cs1CellSystem isolates f6-extract addon from shipped defaults
    expect(cs1CellSystem({ id: 'cs1.gbrain-defaults.f6-extract', system: 'gbrain-defaults', configuration: 'f6-extract' })).toBe('gbrain-defaults-f6');
    expect(cs1CellSystem({ id: 'cs1.gbrain-defaults.shipped-defaults', system: 'gbrain-defaults', configuration: 'shipped-defaults' })).toBe('gbrain-defaults');
  });
});
