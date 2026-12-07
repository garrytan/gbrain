import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  __setChatTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { runEval, type SlotConfig } from '../src/core/cross-modal-eval/runner.ts';
import { PROBE_QA_DIMENSIONS } from '../src/core/cycle/nightly-probe-adapters.ts';

const SLOTS: SlotConfig[] = [
  { id: 'A', model: 'google:gemini-4-neon' },
  { id: 'B', model: 'anthropic:claude-opus-5-5' },
  { id: 'C', model: 'deepseek:deepseek-v4-pro' },
];

function reply(model: string, text: string): ChatResult {
  return {
    text,
    blocks: [{ type: 'text', text }],
    stopReason: 'end',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model,
    providerId: model.split(':')[0]!,
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cm-runner-val-'));
  configureGateway({ env: {} });
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
  rmSync(dir, { recursive: true, force: true });
});

describe('cross-modal-eval/runner schema validation and single correction retry', () => {
  test('retries a slot once when it emits {"scores": 10, ...} key drift and recovers full 3-judge scores', async () => {
    const callsByModel = new Map<string, number>();
    const retryPrompts: string[] = [];
    __setChatTransportForTests(async (opts) => {
      const model = opts.model!;
      const attempt = (callsByModel.get(model) ?? 0) + 1;
      callsByModel.set(model, attempt);
      if (model === SLOTS[1]!.model && attempt === 1) {
        return reply(model, JSON.stringify({ scores: 10, DIRECTNESS: 8, overall: 9, improvements: [] }));
      }
      if (model === SLOTS[1]!.model && attempt === 2) {
        retryPrompts.push(String(opts.messages[0]?.content ?? ''));
      }
      return reply(
        model,
        JSON.stringify({
          scores: {
            CORRECTNESS: { score: 10, feedback: 'exact' },
            DIRECTNESS: { score: 8, feedback: 'direct' },
          },
          overall: 9,
          improvements: [],
        }),
      );
    });

    const result = await runEval({
      task: 'Which tea?\n\nExpected answer (gold label from the benchmark dataset): mint',
      output: 'Mint tea.',
      slug: 'retry-recover',
      dimensions: PROBE_QA_DIMENSIONS,
      slots: SLOTS,
      cycles: 1,
      receiptDir: dir,
    });

    expect(callsByModel.get(SLOTS[0]!.model)).toBe(1);
    expect(callsByModel.get(SLOTS[1]!.model)).toBe(2);
    expect(callsByModel.get(SLOTS[2]!.model)).toBe(1);
    expect(retryPrompts).toHaveLength(1);
    expect(retryPrompts[0]).toContain('CORRECTNESS');
    expect(retryPrompts[0]).toContain('DIRECTNESS');
    expect(result.finalAggregate.verdict).toBe('pass');
    expect(result.finalAggregate.successes).toBe(3);
    expect(result.finalAggregate.failures).toBe(0);
    expect(Object.keys(result.finalAggregate.dimensions).sort()).toEqual(['correctness', 'directness']);
    expect(result.finalAggregate.dimensions.correctness!.scores).toEqual([10, 10, 10]);
    expect(result.finalAggregate.dimensions.directness!.scores).toEqual([8, 8, 8]);
  });

  test('marks a slot failed with an explicit error (never a phantom "scores" dimension) when drift persists after retry', async () => {
    const callsByModel = new Map<string, number>();
    __setChatTransportForTests(async (opts) => {
      const model = opts.model!;
      callsByModel.set(model, (callsByModel.get(model) ?? 0) + 1);
      if (model === SLOTS[1]!.model) {
        return reply(
          model,
          JSON.stringify({
            scores: { scores: 10, DIRECTNESS: 8 },
            overall: 9,
            improvements: [],
          }),
        );
      }
      return reply(
        model,
        JSON.stringify({
          scores: {
            CORRECTNESS: { score: 10, feedback: 'exact' },
            DIRECTNESS: { score: 8, feedback: 'direct' },
          },
          overall: 9,
          improvements: [],
        }),
      );
    });

    const result = await runEval({
      task: 'Which tea?\n\nExpected answer (gold label from the benchmark dataset): mint',
      output: 'Mint tea.',
      slug: 'retry-fail',
      dimensions: PROBE_QA_DIMENSIONS,
      slots: SLOTS,
      cycles: 1,
      receiptDir: dir,
    });

    expect(callsByModel.get(SLOTS[1]!.model)).toBe(2);
    expect(result.finalAggregate.verdict).toBe('pass');
    expect(result.finalAggregate.successes).toBe(2);
    expect(result.finalAggregate.failures).toBe(1);
    expect(result.finalAggregate.errors).toHaveLength(1);
    expect(result.finalAggregate.errors[0]!.modelId).toBe(SLOTS[1]!.model);
    expect(result.finalAggregate.errors[0]!.error).toMatch(/scores/i);
    expect(Object.keys(result.finalAggregate.dimensions).sort()).toEqual(['correctness', 'directness']);
    expect(result.finalAggregate.dimensions.scores).toBeUndefined();
    expect(result.cycles[0]!.slots[1]!.ok).toBe(false);
  });

  test('does not coerce null score to 0 and retries once when a dimension score is null', async () => {
    const callsByModel = new Map<string, number>();
    __setChatTransportForTests(async (opts) => {
      const model = opts.model!;
      callsByModel.set(model, (callsByModel.get(model) ?? 0) + 1);
      if (model === SLOTS[1]!.model) {
        return reply(
          model,
          JSON.stringify({
            scores: {
              CORRECTNESS: { score: null, feedback: 'omitted' },
              DIRECTNESS: { score: 8, feedback: 'direct' },
            },
            improvements: [],
          }),
        );
      }
      return reply(
        model,
        JSON.stringify({
          scores: {
            CORRECTNESS: { score: 10, feedback: 'exact' },
            DIRECTNESS: { score: 8, feedback: 'direct' },
          },
          improvements: [],
        }),
      );
    });

    const result = await runEval({
      task: 'Which tea?',
      output: 'Mint tea.',
      slug: 'null-score',
      dimensions: PROBE_QA_DIMENSIONS,
      slots: SLOTS,
      cycles: 1,
      receiptDir: dir,
    });

    expect(callsByModel.get(SLOTS[1]!.model)).toBe(2);
    expect(result.finalAggregate.verdict).toBe('pass');
    expect(result.finalAggregate.dimensions.correctness!.scores).toEqual([10, 10]);
    expect(result.finalAggregate.dimensions.correctness!.min).toBe(10);
    expect(result.finalAggregate.failures).toBe(1);
  });

  test('never retries on provider errors or valid low scores', async () => {
    const callsByModel = new Map<string, number>();
    __setChatTransportForTests(async (opts) => {
      const model = opts.model!;
      callsByModel.set(model, (callsByModel.get(model) ?? 0) + 1);
      if (model === SLOTS[0]!.model) {
        throw new Error('upstream 503 service unavailable');
      }
      return reply(
        model,
        JSON.stringify({
          scores: {
            CORRECTNESS: { score: 10, feedback: 'exact' },
            DIRECTNESS: { score: 5, feedback: 'hedged' },
          },
          improvements: ['1. answer directly'],
        }),
      );
    });

    const result = await runEval({
      task: 'Which tea?',
      output: 'According to the retrieved session, mint tea.',
      slug: 'no-retry-provider-or-low',
      dimensions: PROBE_QA_DIMENSIONS,
      slots: SLOTS,
      cycles: 1,
      receiptDir: dir,
    });

    expect(callsByModel.get(SLOTS[0]!.model)).toBe(1);
    expect(callsByModel.get(SLOTS[1]!.model)).toBe(1);
    expect(callsByModel.get(SLOTS[2]!.model)).toBe(1);
    expect(result.finalAggregate.verdict).toBe('fail');
    expect(result.finalAggregate.dimensions.directness!.failReason).toBe('mean_below_7');
  });
});
