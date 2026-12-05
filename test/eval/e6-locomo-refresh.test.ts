import { describe, expect, test } from 'bun:test';
import {
  TARGET_GBRAIN_COMMIT,
  TARGET_GBRAIN_VERSION,
  assertChronologicalSteps,
  assertGbrainTarget,
  completedPanelVoteIds,
  exactMcNemar,
  isSafetyStop,
  isTerminalAnswerOutcome,
  judgeForReader,
  needsJudgment,
  panelItemHash,
  panelOptionsFor,
  parsePaidAuth,
  parsePositiveInt,
  priceFromUsage,
  runPool,
  selectPilotQuestions,
  validatePublicationGate,
} from '../../eval/runner/e6-locomo-refresh.ts';
import { panelFor } from '../../eval/runner/stats/panel.ts';
import type { MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import type { IngestStep } from '../../eval/runner/systems/sanitize.ts';

describe('e6-locomo-refresh', () => {
  test('enforces cross-family judge mapping and rejects same-family/suspended models', () => {
    expect(judgeForReader('anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
    expect(judgeForReader('openai:gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(judgeForReader('particle:particle-1')).toBe('gemini:gemini-4-neon');
    expect(judgeForReader('gemini:gemini-4-neon')).toBe('openai:gpt-6.2-astra');
    expect(() => judgeForReader('openai:gpt-4o')).toThrow();
  });

  test('seats R138 blind 3-family panels with zero Google voters on Neon rows', () => {
    const neonPanel = panelFor('gemini:gemini-4-neon', 'family', panelOptionsFor('gemini:gemini-4-neon'));
    expect(neonPanel.map(m => m.model)).toEqual([
      'openai:gpt-6.2-astra',
      'anthropic:claude-opus-5-5',
      'xai:grok-4.7',
    ]);
    const astraPanel = panelFor('openai:gpt-6.2-astra', 'family', panelOptionsFor('openai:gpt-6.2-astra'));
    expect(astraPanel.map(m => m.model)).toEqual([
      'anthropic:claude-opus-5-5',
      'xai:grok-4.7',
      'deepseek:deepseek-v4-pro',
    ]);
    expect(astraPanel.some(m => m.family === 'google')).toBe(false);
    expect(astraPanel.some(m => m.family === 'openai')).toBe(false);
  });

  test('asserts exact target gbrain commit and version', () => {
    expect(() => assertGbrainTarget(TARGET_GBRAIN_COMMIT, TARGET_GBRAIN_VERSION)).not.toThrow();
    expect(() => assertGbrainTarget('deb2571b0a55e39a657da73c90bb92e1af15aafd', '0.60.807.0')).toThrow(/commit mismatch/);
    expect(() => assertGbrainTarget(TARGET_GBRAIN_COMMIT, '0.60.807.0')).toThrow(/version mismatch/);
  });

  test('verifies chronological session-date ordering', () => {
    const mk = (id: string, event_time: string): IngestStep => ({
      session: { id, turns: [] },
      input: { source_id: id, turns: [] },
      event_time,
      synthetic_time: false,
    });
    expect(() => assertChronologicalSteps([mk('s1', '2023-05-08T13:56:00'), mk('s2', '2023-05-25T13:14:00')])).not.toThrow();
    expect(() => assertChronologicalSteps([mk('s2', '2023-05-25T13:14:00'), mk('s1', '2023-05-08T13:56:00')])).toThrow(/non-chronological/);
  });

  test('selects deterministic 10-question pilot covering all 5 categories', () => {
    const cats = ['single-hop', 'multi-hop', 'temporal', 'open-domain', 'adversarial'];
    const qs: MemoryQuestion[] = [];
    for (let i = 0; i < 100; i++) {
      qs.push({
        id: `q-${i}`,
        conversation: `conv-${i % 4}`,
        question: `Question ${i}`,
        category: cats[i % cats.length],
        gold: ['s1'],
        abstention: cats[i % cats.length] === 'adversarial',
        answer: 'ans',
      });
    }
    const pilot = selectPilotQuestions(qs, 10);
    expect(pilot.length).toBe(10);
    for (const c of cats) {
      expect(pilot.filter(q => q.category === c).length).toBe(2);
    }
  });

  test('classifies provider safety-filter stops separately from regular errors', () => {
    expect(isSafetyStop('content_filter', null)).toBe(true);
    expect(isSafetyStop('SAFETY', null)).toBe(true);
    expect(isSafetyStop('stop', 'blocked by cyber_policy')).toBe(true);
    expect(isSafetyStop('stop', null)).toBe(false);
    expect(isSafetyStop('length', 'HTTP 500 timeout')).toBe(false);
  });

  test('prices reader usage and computes exact McNemar p-value', () => {
    const usd = priceFromUsage('particle:particle-1', { input: 100_000, cache_read: 900_000, cache_write: 0, output: 10_000 });
    expect(usd).toBeCloseTo(0.025 + 0.027 + 0.01, 6);
    expect(exactMcNemar(0, 0)).toBe(1);
    expect(exactMcNemar(0, 10)).toBeCloseTo(2 / 1024, 6);
  });

  test('strips default n=1 for OpenAI chat completions via withoutDefaultN', async () => {
    const { withoutDefaultN } = await import('../../eval/runner/providers/openai-default-params.ts');
    let sentBody: Record<string, unknown> = {};
    const wrapped = withoutDefaultN((async (_u, init) => {
      sentBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    await wrapped('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-6.2-sol', n: 1, messages: [] }),
    });
    expect('n' in sentBody).toBe(false);
    expect(sentBody.model).toBe('gpt-6.2-sol');
  });

  test('re-judges an answer rerun from reader_error to scored after skipped_non_scored', () => {
    expect(needsJudgment(undefined, undefined)).toBe(false);
    expect(needsJudgment({ outcome: 'scored' }, undefined)).toBe(true);
    expect(needsJudgment({ outcome: 'scored' }, { outcome: 'scored' })).toBe(false);
    expect(needsJudgment({ outcome: 'reader_error' }, { outcome: 'skipped_non_scored' })).toBe(false);
    expect(needsJudgment({ outcome: 'scored' }, { outcome: 'skipped_non_scored' })).toBe(true);
    expect(needsJudgment({ outcome: 'scored' }, { outcome: 'judge_error' })).toBe(true);
  });

  test('retries failed panel vote error rows on resume and honors later clean votes', () => {
    const done = completedPanelVoteIds([
      { id: 'item-1', error: 'HTTP 500: upstream error' },
      { id: 'item-2' },
      { id: 'item-3', error: 'reply breaks the JSON contract' },
      { id: 'item-3' },
      { id: 'item-4' },
      { id: 'item-4', error: 'timeout' },
    ]);
    expect(done.has('item-1')).toBe(false);
    expect(done.has('item-2')).toBe(true);
    expect(done.has('item-3')).toBe(true);
    expect(done.has('item-4')).toBe(false);
  });

  test('requires explicit spend authorization and rejects unsupported keyless rehearsal flags', () => {
    expect(() => parsePaidAuth([], 'answer')).toThrow(/--paid-window/);
    expect(() => parsePaidAuth(['--paid-window', 'row6-test'], 'answer')).toThrow(/--budget-usd/);
    expect(() => parsePaidAuth(['--paid-window', 'row6-test', '--budget-usd', '100', '--program-cap-usd', '75'], 'answer')).toThrow(/cannot exceed/);
    expect(() => parsePaidAuth(['--keyless-upstream', 'http://127.0.0.1:9999'], 'answer')).toThrow(/does not support --keyless-upstream/);
    expect(() => parsePaidAuth(['--keyless-upstream', 'https://api.openai.com'], 'panel-label', { allowKeylessUpstream: true })).toThrow(/loopback/);
    expect(() => parsePaidAuth(['--keyless-upstream', 'http://127.0.0.1:9999', '--paid-window', 'w1'], 'panel-label', { allowKeylessUpstream: true })).toThrow(/cannot be combined/);
    expect(() => parsePaidAuth(['--paid-window', 'w1', '--budget-usd', '5', '--program-cap-usd', '75', '--keyless-upstream'], 'panel-label', { allowKeylessUpstream: true })).toThrow(/requires a loopback URL/);
    expect(() => parsePaidAuth(['--keyless-upstream', '--paid-window', 'w1', '--budget-usd', '5', '--program-cap-usd', '75'], 'panel-label', { allowKeylessUpstream: true })).toThrow(/requires a loopback URL/);
    const okPaid = parsePaidAuth(['--paid-window', 'row6-w1', '--budget-usd', '10', '--program-cap-usd', '75'], 'answer');
    expect(okPaid).toEqual({ keylessUpstream: null, paidWindow: 'row6-w1', budgetUsd: 10, programCapUsd: 75 });
    const okKeyless = parsePaidAuth(['--keyless-upstream', 'http://127.0.0.1:4321/'], 'panel-label', { allowKeylessUpstream: true });
    expect(okKeyless.keylessUpstream).toBe('http://127.0.0.1:4321');
  });

  test('drains all active runPool workers before rejecting and starts no queued items after failure', async () => {
    const events: string[] = [];
    let settled = false;
    await expect(
      runPool([0, 1, 2], 2, async item => {
        events.push(`start:${item}`);
        if (item === 0) {
          await new Promise(r => setTimeout(r, 5));
          throw new Error('boom-0');
        }
        await new Promise(r => setTimeout(r, 30));
        events.push(`end:${item}`);
      }),
    ).rejects.toThrow('boom-0');
    settled = true;
    await new Promise(r => setTimeout(r, 50));
    expect(settled).toBe(true);
    expect(events).toEqual(['start:0', 'start:1', 'end:1']);
  });

  test('preserves may_have_billed outcomes across resumes unless explicitly opted in', () => {
    expect(isTerminalAnswerOutcome('scored')).toBe(true);
    expect(isTerminalAnswerOutcome('reader_error')).toBe(false);
    expect(isTerminalAnswerOutcome('may_have_billed')).toBe(true);
    expect(isTerminalAnswerOutcome('may_have_billed', true)).toBe(false);
    const h1 = panelItemHash({ id: 'item-001', question: 'Q1', reference: 'A1', answer: 'A1' });
    const h2 = panelItemHash({ id: 'item-001', question: 'Q2', reference: 'A2', answer: 'A2' });
    const expected = new Map([['item-001', h2]]);
    expect(completedPanelVoteIds([{ id: 'item-001', item_sha256: h1 }], { expectedHashes: expected }).has('item-001')).toBe(false);
    expect(completedPanelVoteIds([{ id: 'item-001', item_sha256: h2 }], { expectedHashes: expected }).has('item-001')).toBe(true);
    expect(completedPanelVoteIds([{ id: 'item-001', item_sha256: h2, error: 'timeout', may_have_billed: true }], { expectedHashes: expected }).has('item-001')).toBe(true);
    expect(completedPanelVoteIds([{ id: 'item-001', item_sha256: h2, error: 'timeout', may_have_billed: true }], { expectedHashes: expected, retryMayHaveBilled: true }).has('item-001')).toBe(false);
  });

  test('validates positive integers and enforces publication gate before counted pooling', () => {
    expect(parsePositiveInt(undefined, 30, '--chunk-size')).toBe(30);
    expect(parsePositiveInt('4', 30, '--chunk-size')).toBe(4);
    expect(() => parsePositiveInt('0', 30, '--chunk-size')).toThrow(/positive integer/);
    expect(() => parsePositiveInt('-5', 30, '--chunk-size')).toThrow(/positive integer/);
    expect(() => parsePositiveInt('NaN', 4, '--concurrency')).toThrow(/positive integer/);
    expect(() => parsePositiveInt('1.5', 4, '--concurrency')).toThrow(/positive integer/);
    const failGate = validatePublicationGate({
      expectedQuestions: 200,
      armCoverage: [{ reader: 'anthropic:claude-opus-5-5', arm: 'gbrain-v060806', accounted: 199, readerErrors: 0, judgeErrors: 0 }],
      panelReports: { 'gemini:gemini-4-neon': { check: { passes: false } } },
      requiredJudges: ['gemini:gemini-4-neon', 'openai:gpt-6.2-astra'],
    });
    expect(failGate.passes).toBe(false);
    expect(failGate.reasons.length).toBe(3);
    const failReaderErr = validatePublicationGate({
      expectedQuestions: 200,
      armCoverage: [{ reader: 'anthropic:claude-opus-5-5', arm: 'gbrain-v060806', accounted: 200, readerErrors: 3, judgeErrors: 0 }],
      panelReports: {
        'gemini:gemini-4-neon': { check: { passes: true } },
        'openai:gpt-6.2-astra': { check: { passes: true } },
      },
      requiredJudges: ['gemini:gemini-4-neon', 'openai:gpt-6.2-astra'],
    });
    expect(failReaderErr.passes).toBe(false);
    expect(failReaderErr.reasons[0]).toMatch(/unresolved reader errors/);
    const okGate = validatePublicationGate({
      expectedQuestions: 200,
      armCoverage: [{ reader: 'anthropic:claude-opus-5-5', arm: 'gbrain-v060806', accounted: 200, readerErrors: 0, judgeErrors: 0 }],
      panelReports: {
        'gemini:gemini-4-neon': { check: { passes: true } },
        'openai:gpt-6.2-astra': { check: { passes: true } },
      },
      requiredJudges: ['gemini:gemini-4-neon', 'openai:gpt-6.2-astra'],
    });
    expect(okGate.passes).toBe(true);
  });
});
