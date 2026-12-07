/**
 * #6627 (D30): the nightly probe's judge grades DIRECTNESS ("without hedging
 * or padding"), and the eval reader's default notes protocol makes the whole
 * notes-plus-reasoning text the hypothesis, so healthy answers failed
 * directness. #7501: the direct reader still added a sentence of history or
 * a citation the question did not ask for, so the probe asks for the terse
 * reader. The shared direct and notes prompts (pinned by their prompt sha in
 * benchmark receipts) stay unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { buildLongMemEvalProbeCall, PROBE_QA_DIMENSIONS } from '../src/core/cycle/nightly-probe-adapters.ts';
import { READER_MAX_TOKENS, READER_NOTES_SYSTEM_TEXT, READER_PROMPT_SHA, READER_SYSTEM_TEXT, resolveReaderConfig } from '../src/eval/longmemeval/reader.ts';
import { sha256Hex } from '../src/eval/longmemeval/run-config.ts';

const flagValue = (argv: string[], flag: string) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};

describe('#6627 nightly probe reader mode', () => {
  test('the probe passes --reader-mode terse, with and without brain-resolved model routes', () => {
    const base = { fixturePath: '/f.jsonl', outputPath: '/o.jsonl' };
    const routes = { reader: { model: 'anthropic:claude-x' }, extractor: { model: 'anthropic:claude-y' } } as never;
    for (const args of [base, { ...base, modelRoutes: routes }]) {
      const { argv } = buildLongMemEvalProbeCall(args);
      expect(flagValue(argv, '--reader-mode')).toBe('terse');
      expect(argv.filter(a => a === '--reader-mode')).toHaveLength(1);
      expect(argv[0]).toBe('/f.jsonl');
    }
  });

  test('terse mode is the direct prompt with only its last sentence replaced, at the direct budget', () => {
    const { argv } = buildLongMemEvalProbeCall({ fixturePath: '/f.jsonl', outputPath: '/o.jsonl' });
    const config = resolveReaderConfig({ mode: flagValue(argv, '--reader-mode') });
    const prefix = READER_SYSTEM_TEXT.replace('Answer concisely with only the information needed to answer the question.', '');
    expect(config.system.startsWith(prefix)).toBe(true);
    expect(config.system).toContain('Leave out earlier history');
    expect(config.system).toContain("I don't know");
    expect(config.system).not.toContain('First extract all the relevant information');
    expect(config.maxTokens).toBe(READER_MAX_TOKENS);
    expect(config.promptSha).toBe(sha256Hex(config.system));
    expect(config.promptVersion).not.toBe(resolveReaderConfig({ mode: 'direct' }).promptVersion);
    expect(PROBE_QA_DIMENSIONS.some(d => d.startsWith('DIRECTNESS'))).toBe(true);
  });

  test('the shared direct and notes prompts are unchanged', () => {
    expect(resolveReaderConfig({ mode: 'direct' }).system).toBe(READER_SYSTEM_TEXT);
    expect(resolveReaderConfig({ mode: 'direct' }).promptSha).toBe(READER_PROMPT_SHA);
    expect(READER_SYSTEM_TEXT).toContain('Answer concisely with only the information needed to answer the question.');
    expect(READER_SYSTEM_TEXT).not.toContain('Leave out');
    expect(resolveReaderConfig({ mode: 'notes' }).system).toBe(READER_NOTES_SYSTEM_TEXT);
  });
});
