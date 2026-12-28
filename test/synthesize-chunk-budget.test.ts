/**
 * computeChunkCharBudget — official recipe/model context resolution.
 *
 * Pins two things:
 *   1. Current-generation models resolve their real context budget instead
 *      of the unknown-model fallback (the gap this map extension closes).
 *   2. Provider-prefixed ids resolve to the same entry as bare ids.
 *      resolveModel returns prefixed strings when TIER_DEFAULTS / config
 *      values carry a prefix (the current tier defaults all do); before the
 *      prefix-strip fix, every tier-resolved brain silently fell to the
 *      180K fallback — a 5x prompt-budget cut on 1M-context models.
 */

import { afterAll, describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveChatContextTokens } from '../src/core/ai/model-resolver.ts';
import { __testing as synthTesting, computeChunkCharBudget } from '../src/core/cycle/synthesize.ts';
import { discoverTranscripts, readSingleTranscript } from '../src/core/cycle/transcript-discovery.ts';
import { ensureCorpusSpoolDir, sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import { writeSpeakerSidecar } from '../src/core/context/session-speaker.ts';

// Mirror the module's constants (deliberately duplicated: a silent change to
// either should fail this suite, not be absorbed by it).
const CHARS_PER_TOKEN = 3.5;
const HEADROOM_RATIO = 0.9;
const UNKNOWN_BUDGET = Math.floor(180_000 * CHARS_PER_TOKEN);
const budgetFor = (contextTokens: number) =>
  Math.floor(contextTokens * HEADROOM_RATIO * CHARS_PER_TOKEN);

describe('computeChunkCharBudget — model resolution', () => {
  test('official model resolver exposes recipe context metadata', () => {
    expect(resolveChatContextTokens('deepseek:deepseek-v4-flash')).toBe(1_000_000);
    expect(resolveChatContextTokens('deepseek:deepseek-v4-pro')).toBe(1_000_000);
    expect(resolveChatContextTokens('anthropic:claude-opus-4-7')).toBe(1_000_000);
    expect(resolveChatContextTokens('anthropic:claude-sonnet-4-6')).toBe(200_000);
    // openai recipe declares the gpt-5.6 family window (GA 2026-07-09).
    expect(resolveChatContextTokens('openai:gpt-5')).toBe(1_050_000);
    expect(computeChunkCharBudget('openai:gpt-5', null)).toBe(budgetFor(1_050_000));
  });

  test('DeepSeek v4 models use the 1M context declared by the official recipe', () => {
    for (const model of ['deepseek:deepseek-v4-flash', 'deepseek:deepseek-v4-pro']) {
      expect(computeChunkCharBudget(model, null)).toBe(budgetFor(1_000_000));
      expect(computeChunkCharBudget(model, null)).not.toBe(UNKNOWN_BUDGET);
    }
  });

  test('current-generation 1M-context models get their real budget, not the fallback', () => {
    for (const model of ['claude-sonnet-5', 'claude-fable-5', 'claude-opus-5', 'claude-opus-4-8']) {
      expect(computeChunkCharBudget(model, null)).toBe(budgetFor(1_000_000));
    }
  });

  test('provider-prefixed ids resolve to the same entry as bare ids', () => {
    for (const bare of ['claude-sonnet-5', 'claude-opus-5', 'claude-sonnet-4-6']) {
      expect(computeChunkCharBudget(`anthropic:${bare}`, null)).toBe(
        computeChunkCharBudget(bare, null),
      );
    }
    // The load-bearing case: a prefixed 1M-context model must NOT fall to
    // the 180K unknown-model budget.
    expect(computeChunkCharBudget('anthropic:claude-sonnet-5', null)).toBe(budgetFor(1_000_000));
    expect(computeChunkCharBudget('anthropic:claude-sonnet-5', null)).not.toBe(UNKNOWN_BUDGET);
  });

  test('unknown models fall back to the conservative 180K budget', () => {
    expect(computeChunkCharBudget('some-custom-model', null)).toBe(UNKNOWN_BUDGET);
    expect(computeChunkCharBudget('unknown-provider:custom-model', null)).toBe(UNKNOWN_BUDGET);
  });

  test('existing known Anthropic model budgets do not regress', () => {
    expect(computeChunkCharBudget('anthropic:claude-sonnet-5', null)).toBe(budgetFor(1_000_000));
    expect(computeChunkCharBudget('anthropic:claude-sonnet-4-6', null)).toBe(budgetFor(200_000));
    expect(computeChunkCharBudget('anthropic:claude-haiku-4-5-20251001', null)).toBe(budgetFor(200_000));
  });

  test('config override wins over the map', () => {
    expect(computeChunkCharBudget('claude-sonnet-5', 200_000)).toBe(
      Math.floor(200_000 * CHARS_PER_TOKEN),
    );
  });
});

describe('#8080 synthesis labels an agent-launched session', () => {
  const corpus = mkdtempSync(join(tmpdir(), 'gbrain-synth-speaker-8080-'));
  afterAll(() => rmSync(corpus, { recursive: true, force: true }));
  const body = (topic: string) => `[user]\nPlease draft the release notes for ${topic}.\n\n${'[assistant]\nDrafting the notes now.\n\n'.repeat(10)}`;
  const spool = ensureCorpusSpoolDir(corpus);
  const worker = join(spool, sessionCorpusFileName('sess-worker', 'default'));
  const owner = join(spool, sessionCorpusFileName('sess-owner', 'default'));
  writeFileSync(worker, body('the worker task'));
  writeFileSync(owner, body('the owner task'));
  writeSpeakerSidecar(spool, 'sess-worker', { principal: 'build-bot', source: 'env' }, 'claude-code');

  test('discovery carries the session speaker; an owner session has none', () => {
    const found = new Map(discoverTranscripts({ corpusDir: corpus, minChars: 10 }).map(t => [t.filePath, t]));
    expect(found.get(worker)?.speaker).toBe('build-bot');
    expect(found.get(owner)?.speaker).toBeUndefined();
    expect(readSingleTranscript(worker, { minChars: 10 })?.speaker).toBe('build-bot');
  });

  test("the synthesis prompt says the user turns are the agent's brief; an owner session's prompt is unchanged", () => {
    const found = new Map(discoverTranscripts({ corpusDir: corpus, minChars: 10 }).map(t => [t.filePath, t]));
    const prompt = (path: string) => synthTesting.buildSynthesisPrompt(found.get(path)!, found.get(path)!.content, 0, 1);
    expect(prompt(worker)).toContain('- Speaker: this session was launched by the automated agent "build-bot"');
    expect(prompt(worker)).toContain('attribute them to Agent build-bot');
    expect(prompt(owner)).not.toContain('Speaker:');
  });
});

describe('undated captured transcript prompt (#10696)', () => {
  const undated = {
    filePath: '/corpus/session-001.src-default.txt',
    basename: 'session-001.src-default',
    content: '[user]\nStatus check',
    contentHash: 'abcdef1234567890',
    inferredDate: null,
  };

  test('grounded prompt labels the cycle date as processing date, not today, for undated transcripts', () => {
    const prompt = synthTesting.buildSynthesisPrompt(
      undated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, true,
    );
    expect(prompt).toContain('Observation date: unknown');
    expect(prompt).not.toMatch(/today is 2026-11-26/i);
    expect(prompt).toContain('this transcript is being processed on 2026-11-26, which is not the conversation date');
  });

  test("dated transcripts keep their observation date and non-grounded prompts keep Today's date", () => {
    const dated = { ...undated, inferredDate: '2026-11-20' };
    const groundedDated = synthTesting.buildSynthesisPrompt(
      dated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, true,
    );
    expect(groundedDated).toContain('2026-11-20');
    expect(groundedDated).not.toContain('being processed on 2026-11-26');

    const ungrounded = synthTesting.buildSynthesisPrompt(
      undated as never, '[user]\nStatus check', 0, 1, '', 'wiki', '', '', [],
      undefined, undefined, 'oneshot', '2026-11-26', false, false,
    );
    expect(ungrounded).toContain("Today's date: 2026-11-26");
  });
});
