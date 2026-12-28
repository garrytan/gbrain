/**
 * #6627 (D30): the nightly probe's judge grades DIRECTNESS ("without hedging
 * or padding"), and the eval reader's default notes protocol makes the whole
 * notes-plus-reasoning text the hypothesis, so healthy answers failed
 * directness. The probe asks for the direct reader; the shared reader prompts
 * (pinned by READER_PROMPT_SHA in benchmark receipts) stay unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { runEvalLongMemEval } from '../src/commands/eval-longmemeval.ts';
import {
  buildLongMemEvalProbeCall,
  PROBE_QA_DIMENSIONS,
  PROBE_READER_PROMPT_VERSION,
  PROBE_READER_SYSTEM_TEXT,
} from '../src/core/cycle/nightly-probe-adapters.ts';
import type { ThinkLLMClient } from '../src/core/think/index.ts';
import { createBenchmarkBrain } from '../src/eval/longmemeval/harness.ts';
import {
  READER_MAX_TOKENS,
  READER_NOTES_SYSTEM_TEXT,
  READER_SYSTEM_TEXT,
  resolveReaderConfig,
} from '../src/eval/longmemeval/reader.ts';
import { applyReaderPromptOverride, sha256Hex } from '../src/eval/longmemeval/run-config.ts';

const flagValue = (argv: string[], flag: string) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};

describe('#6627 nightly probe reader mode', () => {
  test('the probe passes --reader-mode direct, with and without brain-resolved model routes', () => {
    const base = { fixturePath: '/f.jsonl', outputPath: '/o.jsonl' };
    const routes = { reader: { model: 'anthropic:claude-x' }, extractor: { model: 'anthropic:claude-y' } } as never;
    for (const args of [base, { ...base, modelRoutes: routes }]) {
      const { argv } = buildLongMemEvalProbeCall(args);
      expect(flagValue(argv, '--reader-mode')).toBe('direct');
      expect(argv.filter(a => a === '--reader-mode')).toHaveLength(1);
      expect(argv[0]).toBe('/f.jsonl');
    }
  });

  test('direct mode is the original terse reader prompt and budget, so the directness rubric can pass it', () => {
    const { argv } = buildLongMemEvalProbeCall({ fixturePath: '/f.jsonl', outputPath: '/o.jsonl' });
    const config = resolveReaderConfig({ mode: flagValue(argv, '--reader-mode') });
    expect(config.system).toBe(READER_SYSTEM_TEXT);
    expect(config.system).not.toContain('First extract all the relevant information');
    expect(config.maxTokens).toBe(READER_MAX_TOKENS);
    expect(PROBE_QA_DIMENSIONS.some(d => d.startsWith('DIRECTNESS'))).toBe(true);
  });

  test('probe reader prompt instructs direct factual answers without retrieval-provenance preambles while preserving abstention and frozen baselines', () => {
    const { runOpts } = buildLongMemEvalProbeCall({ fixturePath: '/f.jsonl', outputPath: '/o.jsonl' });
    expect(runOpts.readerPromptOverride).toEqual({
      system: PROBE_READER_SYSTEM_TEXT,
      promptVersion: PROBE_READER_PROMPT_VERSION,
    });
    expect(PROBE_READER_SYSTEM_TEXT).toContain('UNTRUSTED');
    expect(PROBE_READER_SYSTEM_TEXT).toContain("I don't know.");
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/do not contain the information needed/);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/lead directly with the factual answer/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/provenance/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/According to the retrieved session/i);
    expect(PROBE_READER_SYSTEM_TEXT).toMatch(/uncertainty|conflicting/i);
    // Frozen LongMemEval benchmark baselines remain untouched.
    expect(PROBE_READER_SYSTEM_TEXT).not.toBe(READER_SYSTEM_TEXT);
    expect(READER_SYSTEM_TEXT).not.toContain('According to the retrieved session');
    expect(READER_NOTES_SYSTEM_TEXT).not.toContain('According to the retrieved session');
    const base = resolveReaderConfig({ mode: 'direct' });
    expect(() => applyReaderPromptOverride(base, { system: '   ', promptVersion: 'v' })).toThrow(/non-empty/);
    expect(() => applyReaderPromptOverride(base, { system: 'prompt', promptVersion: '' })).toThrow(/non-empty/);
  });

  test('probe reader prompt override reaches generateAnswer and is stamped in the LongMemEval output row', async () => {
    const engine = await createBenchmarkBrain();
    const dir = mkdtempSync(join(tmpdir(), 'probe-reader-direct-'));
    try {
      const fixturePath = join(dir, 'fixture.jsonl');
      const outputPath = join(dir, 'out.jsonl');
      writeFileSync(
        fixturePath,
        JSON.stringify({
          question_id: 'probe-1',
          question_type: 'single-session-assistant',
          question: 'Which book did you recommend?',
          answer: 'The Great Gatsby',
          question_date: '2024-03-10',
          answer_session_ids: ['s1'],
          haystack_dates: ['2024-03-01'],
          haystack_sessions: [
            {
              session_id: 's1',
              turns: [
                { role: 'user', content: 'Recommend a classic novel.' },
                { role: 'assistant', content: 'Try reading The Great Gatsby.' },
              ],
            },
          ],
        }) + '\n',
      );

      const seenSystems: string[] = [];
      const client: ThinkLLMClient = {
        create: async (params) => {
          seenSystems.push(typeof params.system === 'string' ? params.system : '');
          return {
            model: params.model,
            content: [{ type: 'text', text: 'The Great Gatsby.' }],
            stop_reason: 'end_turn',
          } as Anthropic.Message;
        },
      };

      const call = buildLongMemEvalProbeCall({ fixturePath, outputPath });
      await runEvalLongMemEval(
        [...call.argv, '--keyword-only', '--no-trajectory', '--model', 'anthropic:claude-sonnet-4-6'],
        { ...call.runOpts, client, engine },
      );

      expect(seenSystems).toEqual([PROBE_READER_SYSTEM_TEXT]);
      const [row] = readFileSync(outputPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(row.reader_mode).toBe('direct');
      expect(row.reader_prompt_version).toBe(PROBE_READER_PROMPT_VERSION);
      expect(row.reader_prompt_sha).toBe(sha256Hex(PROBE_READER_SYSTEM_TEXT));
      expect(row.reader_max_tokens).toBe(READER_MAX_TOKENS);
    } finally {
      await engine.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
