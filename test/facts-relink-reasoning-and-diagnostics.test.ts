/**
 * #11241: `gbrain facts relink` model tier on reasoning / OpenAI-compatible
 * endpoints — safe output headroom when `thinking: 'off'` cannot confirm
 * reasoning is disabled, single retry on length truncation, tolerant JSON
 * extraction (fenced code blocks, preambles with braces, `<think>` tags,
 * truncated arrays), and actionable privacy-safe failure diagnostics.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, THINKING_MODEL_MAX_OUTPUT_TOKENS, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { judgeBatch, parseSubjects, relinkBatchMaxTokens, type RelinkModelDiagnostic } from '../src/core/facts/relink-model.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { formatRelinkReport } from '../src/commands/facts.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const baseResult = (overrides: Partial<ChatResult> = {}): ChatResult => ({
  text: '{"subjects":[]}',
  blocks: [],
  stopReason: 'end',
  usage: { input_tokens: 40, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
  model: 'litellm:deepseek-chat',
  providerId: 'litellm',
  ...overrides,
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

describe('facts relink parseSubjects tolerance (#11241)', () => {
  test('parses fenced JSON surrounded by preamble and epilogue containing braces', () => {
    const raw = [
      'Here is the classification for {batch 1}:',
      '```json',
      '{"subjects":[{"i":0,"subject":"Acme Example"},{"i":1,"subject":null}]}',
      '```',
      'Done {all verified}.',
    ].join('\n');
    const parsed = parseSubjects(raw, 2);
    expect(parsed).toEqual(new Map([[0, 'Acme Example'], [1, null]]));
  });

  test('strips inline <think>...</think> reasoning blocks even when they contain braces', () => {
    const raw = '<think>Considering {"draft": true} for fact 0...</think>\n{"subjects":[{"i":0,"subject":"Alice Example"}]}';
    const parsed = parseSubjects(raw, 1);
    expect(parsed).toEqual(new Map([[0, 'Alice Example']]));
  });

  test('ignores JSON inside an unclosed <think> block truncated mid-reasoning', () => {
    const raw = '<think>Maybe {"subjects":[{"i":0,"subject":"Acme Example"}]}? Wait let me reconsider...';
    expect(parseSubjects(raw, 1)).toBeNull();
  });

  test('keeps JSON intact when a literal <think> appears inside a subject string rather than at response start', () => {
    const raw = '{"subjects":[{"i":0,"subject":"<think> note"}]}';
    expect(parseSubjects(raw, 1)).toEqual(new Map([[0, '<think> note']]));
  });

  test('recovers complete entries from a truncated top-level subjects array only when allowTruncated is true', () => {
    const truncated = '{"subjects":[{"i":0,"subject":"Acme Example"},{"i":1,"subject":null},{"i":2,"subj';
    expect(parseSubjects(truncated, 3)).toBeNull();
    expect(parseSubjects(truncated, 3, { allowTruncated: true })).toEqual(new Map([[0, 'Acme Example'], [1, null]]));

    // A nested subjects array inside an error/example wrapper (even starting on a new line) must never be accepted.
    const nestedError = '{"error":"invalid","example":{"subjects":[{"i":0,"subject":null}]}}';
    expect(parseSubjects(nestedError, 1)).toBeNull();
    expect(parseSubjects(nestedError, 1, { allowTruncated: true })).toBeNull();

    const multilineNestedComplete = '{"error":"invalid","example":\n{"subjects":[{"i":0,"subject":null}]}}';
    expect(parseSubjects(multilineNestedComplete, 1, { allowTruncated: true })).toBeNull();

    const multilineNestedTruncated = '{"error":"invalid","example":\n{"subjects":[{"i":0,"subject":null},{"i":1,"subj';
    expect(parseSubjects(multilineNestedTruncated, 1, { allowTruncated: true })).toBeNull();

    const arrayNestedTruncated = '["example",{"subjects":[{"i":0,"subject":null},';
    expect(parseSubjects(arrayNestedTruncated, 1, { allowTruncated: true })).toBeNull();

    const arrayNestedComplete = '["<think>",{"subjects":[{"i":0,"subject":"Draft"}]},';
    expect(parseSubjects(arrayNestedComplete, 1, { allowTruncated: true })).toBeNull();

    const arrayNestedPlain = '["example",{"subjects":[{"i":0,"subject":"Draft"}]}]';
    expect(parseSubjects(arrayNestedPlain, 1)).toBeNull();

    const proseBracketBeforeThink = 'Note [see context: <think>draft {"subjects":[{"i":0,"subject":"Draft"}]}';
    expect(parseSubjects(proseBracketBeforeThink, 1)).toBeNull();

    const proseBracketBeforeValidJson = 'Note [1]: {"subjects":[{"i":0,"subject":"Acme Example"}]}';
    expect(parseSubjects(proseBracketBeforeValidJson, 1)).toEqual(new Map([[0, 'Acme Example']]));

    const arrayWithQuotedThinkTags = '["<think>",["</think>"],{"subjects":[{"i":0,"subject":"Draft"}]}]';
    expect(parseSubjects(arrayWithQuotedThinkTags, 1)).toBeNull();
    expect(parseSubjects('["<think>",["</think>"],{"subjects":[{"i":0,"subject":"Draft"},', 1, { allowTruncated: true })).toBeNull();
    expect(parseSubjects('Note [true story: <think>draft {"subjects":[{"i":0,"subject":"Draft"}]}', 1)).toBeNull();

    const longNumberArray = `[0.${'1'.repeat(37)}e2,{"subjects":[{"i":0,"subject":"Draft"}]}]`;
    expect(parseSubjects(longNumberArray, 1)).toBeNull();

    const quotedCloseInThinkArray = '<think>["</think>",{"subjects":[{"i":0,"subject":"Draft"}]}]</think>';
    expect(parseSubjects(quotedCloseInThinkArray, 1)).toBeNull();

    // A complete draft subjects object followed by a truncated final subjects object must never accept the draft.
    const completeDraftThenTruncatedFinal = 'Example: {"subjects":[{"i":0,"subject":null}]} Final: {"subjects":[{"i":0,"subject":"Acme Example"}';
    expect(parseSubjects(completeDraftThenTruncatedFinal, 1)).toBeNull();
    expect(parseSubjects(completeDraftThenTruncatedFinal, 1, { allowTruncated: true })).toBeNull();
  });

  test('#14965: a final answer cut anywhere before its array opens rules out the draft before it', () => {
    const draft = '{"subjects":[{"i":0,"subject":"Finch Example"}]}';
    for (const allowTruncated of [true, false]) {
      expect(parseSubjects(draft, 1, { allowTruncated })).toEqual(new Map([[0, 'Finch Example']]));
      for (const cut of ['{', '{"sub', '{"subjects"', '{"subjects":', '{ "subjects" :  ', '{\n  "subjects": [']) {
        expect(parseSubjects(`${draft}\nRevision\n${cut}`, 1, { allowTruncated })).toBeNull();
      }
    }
    expect(parseSubjects('{"subjects":', 1, { allowTruncated: true })).toBeNull();
  });

  test('rejects ambiguous conflicting fenced draft + unfenced final JSON and strips unclosed <think> after prose', () => {
    const conflictingDraft = [
      'Example:',
      '```json',
      '{"subjects":[{"i":0,"subject":null}]}',
      '```',
      'Final answer: {"subjects":[{"i":0,"subject":"Acme Example"}]}',
    ].join('\n');
    expect(parseSubjects(conflictingDraft, 1)).toBeNull();

    const proseBeforeUnclosedThink = 'Sure, let me analyze this.\n<think>draft {"subjects":[{"i":0,"subject":null}]}';
    expect(parseSubjects(proseBeforeUnclosedThink, 1)).toBeNull();

    // Case-folding characters like Turkish İ (U+0130) expand code-unit length when lowercased;
    // tag stripping must operate on original text indices so the opening brace is never consumed.
    const unicodeThink = '<think>\u0130</think>{"subjects":[{"i":0,"subject":"Acme Example"}]}';
    expect(parseSubjects(unicodeThink, 1)).toEqual(new Map([[0, 'Acme Example']]));
  });
});

describe('facts relink headroom, length retry, and diagnostics (#11241)', () => {
  test('gives safe reasoning headroom to OpenAI-compatible proxies while confirmed thinking-off routes keep compact cap', () => {
    expect(relinkBatchMaxTokens('litellm:deepseek-v4', 10)).toBeGreaterThanOrEqual(4096);
    expect(relinkBatchMaxTokens('litellm:custom-reasoning', 10)).toBeGreaterThanOrEqual(4096);
    expect(relinkBatchMaxTokens('anthropic:claude-haiku-4-5', 10)).toBe(64 + 10 * 40);
    expect(relinkBatchMaxTokens('particle:particle-1', 10)).toBe(64 + 10 * 40);
  });

  test('retries once with expanded headroom when a reasoning endpoint exhausts maxTokens (stopReason length, empty text)', async () => {
    const seenCaps: number[] = [];
    const diagnostics: RelinkModelDiagnostic[] = [];
    __setChatTransportForTests(async (opts: ChatOpts) => {
      seenCaps.push(opts.maxTokens ?? 0);
      if (seenCaps.length === 1) {
        return baseResult({
          text: '',
          stopReason: 'length',
          usage: { input_tokens: 100, output_tokens: opts.maxTokens ?? 0, reasoning_tokens: opts.maxTokens ?? 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        });
      }
      return baseResult({
        text: '{"subjects":[{"i":0,"subject":null}]}',
        stopReason: 'end',
        usage: { input_tokens: 100, output_tokens: 876, reasoning_tokens: 770, cache_read_tokens: 0, cache_creation_tokens: 0 },
      });
    });

    const verdicts = await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:reasoning-model',
      [{ id: 11, fact: 'Slept seven hours.' }],
      undefined,
      { onDiagnostic: d => diagnostics.push(d) },
    );

    expect(seenCaps).toHaveLength(2);
    expect(seenCaps[0]!).toBeGreaterThanOrEqual(4096);
    expect(seenCaps[1]!).toBeGreaterThan(seenCaps[0]!);
    expect(verdicts).toEqual([{ id: 11, slug: null, reason: 'no_subject' }]);
    expect(diagnostics).toEqual([]);
  });

  test('records actionable diagnostics on persistent length truncation and redacts secrets / omits private snippets', async () => {
    const diagnostics: RelinkModelDiagnostic[] = [];
    const fakeKey = 'sk-proj-' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd';
    __setChatTransportForTests(async (opts: ChatOpts) => baseResult({
      text: `Unable to parse key ${fakeKey} in response`,
      stopReason: 'end',
      usage: { input_tokens: 50, output_tokens: 32, reasoning_tokens: 12, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: opts.model ?? 'litellm:test',
    }));

    const worldVerdicts = await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:test',
      [{ id: 1, fact: 'Public note with no entity', visibility: 'world' }],
      undefined,
      { onDiagnostic: d => diagnostics.push(d) },
    );
    expect(worldVerdicts).toEqual([{ id: 1, slug: null, reason: 'model_unparseable' }]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      kind: 'unparseable',
      stop_reason: 'end',
      output_tokens: 32,
      reasoning_tokens: 12,
      retried: false,
    });
    expect(diagnostics[0]!.snippet).toBeDefined();
    expect(diagnostics[0]!.snippet).not.toContain(fakeKey);
    expect(diagnostics[0]!.snippet).toContain('<REDACTED:');

    const privateDiagnostics: RelinkModelDiagnostic[] = [];
    __setChatTransportForTests(async () => baseResult({
      text: 'Private medical detail echoed back in prose without JSON',
      stopReason: 'end',
      usage: { input_tokens: 50, output_tokens: 18, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }));
    await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:test',
      [{ id: 2, fact: 'Private medical detail', visibility: 'private' }],
      undefined,
      { onDiagnostic: d => privateDiagnostics.push(d) },
    );
    expect(privateDiagnostics).toHaveLength(1);
    expect(privateDiagnostics[0]!.snippet).toBeUndefined();
    expect(privateDiagnostics[0]!.stop_reason).toBe('end');
    expect(privateDiagnostics[0]!.output_tokens).toBe(18);

    // Multi-line PEM private key and labeled credentials are redacted BEFORE collapsing line breaks.
    const secretDiagnostics: RelinkModelDiagnostic[] = [];
    const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const pemAndPassword = [
      pemHeader,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7example123456',
      'password: hunter2-example-secret',
    ].join('\n');
    __setChatTransportForTests(async () => baseResult({
      text: pemAndPassword,
      stopReason: 'end',
      usage: { input_tokens: 40, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }));
    await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:test',
      [{ id: 3, fact: 'Public note', visibility: 'world' }],
      undefined,
      { onDiagnostic: d => secretDiagnostics.push(d) },
    );
    expect(secretDiagnostics).toHaveLength(1);
    expect(secretDiagnostics[0]!.snippet).not.toContain('MIIEvQIBADAN');
    expect(secretDiagnostics[0]!.snippet).not.toContain('hunter2-example-secret');
  });

  test('skips duplicate length retry when gateway already expands the first call to 32k, and reports the effective cap', async () => {
    let calls = 0;
    const diagnostics: RelinkModelDiagnostic[] = [];
    __setChatTransportForTests(async () => {
      calls += 1;
      return baseResult({
        text: '',
        stopReason: 'length',
        usage: { input_tokens: 80, output_tokens: THINKING_MODEL_MAX_OUTPUT_TOKENS, reasoning_tokens: THINKING_MODEL_MAX_OUTPUT_TOKENS, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'google:gemini-2.5-pro',
        providerId: 'google',
      });
    });

    await judgeBatch(
      {} as BrainEngine,
      'default',
      'google:gemini-2.5-pro',
      [{ id: 21, fact: 'Note without entity' }],
      undefined,
      { onDiagnostic: d => diagnostics.push(d) },
    );
    expect(calls).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.retried).toBe(false);
    expect(diagnostics[0]!.max_tokens).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
  });

  test('falls back once to the compact batch cap if a small-context endpoint rejects expanded max_tokens', async () => {
    const seenCaps: number[] = [];
    __setChatTransportForTests(async (opts: ChatOpts) => {
      seenCaps.push(opts.maxTokens ?? 0);
      if (seenCaps.length === 1) throw new Error('max_tokens (4096) exceeds context length (4096)');
      return baseResult({ text: '{"subjects":[{"i":0,"subject":null}]}' });
    });

    const verdicts = await judgeBatch(
      {} as BrainEngine,
      'default',
      'llama-server:small-4k-model',
      [{ id: 31, fact: 'Slept seven hours.' }],
    );
    expect(seenCaps).toEqual([4096, 64 + 40]);
    expect(verdicts).toEqual([{ id: 31, slug: null, reason: 'no_subject' }]);
  });

  test('preserves partial verdicts from attempt 1 when the optional length retry hits BudgetExhausted', async () => {
    let calls = 0;
    let budgetSignaled = false;
    const diagnostics: RelinkModelDiagnostic[] = [];
    __setChatTransportForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return baseResult({
          text: '{"subjects":[{"i":0,"subject":null},{"i":1,"subj',
          stopReason: 'length',
          usage: { input_tokens: 50, output_tokens: 4096, cache_read_tokens: 0, cache_creation_tokens: 0 },
        });
      }
      throw new BudgetExhausted('cap reached', { reason: 'cost', spent: 1, cap: 1 });
    });

    const verdicts = await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:reasoning-model',
      [
        { id: 41, fact: 'Slept seven hours.' },
        { id: 42, fact: 'Walked the dog.' },
      ],
      undefined,
      {
        onDiagnostic: d => diagnostics.push(d),
        onBudgetExhausted: () => { budgetSignaled = true; },
      },
    );
    expect(calls).toBe(2);
    expect(budgetSignaled).toBe(true);
    expect(verdicts).toEqual([
      { id: 41, slug: null, reason: 'no_subject' },
      { id: 42, slug: null, reason: 'budget_exhausted' },
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.kind).toBe('length_truncated');
    expect(diagnostics[0]!.retried).toBe(true);
  });

  test('uses answering fallback model effective cap to avoid duplicate 32k retry and does not retry OpenAI 429 TPM errors', async () => {
    let fallbackCalls = 0;
    const diagnostics: RelinkModelDiagnostic[] = [];
    __setChatTransportForTests(async () => {
      fallbackCalls += 1;
      return baseResult({
        text: '',
        stopReason: 'length',
        usage: { input_tokens: 80, output_tokens: THINKING_MODEL_MAX_OUTPUT_TOKENS, reasoning_tokens: THINKING_MODEL_MAX_OUTPUT_TOKENS, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'openai:o3',
        providerId: 'openai',
      });
    });

    await judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:compact-primary',
      [{ id: 51, fact: 'Fallback note' }],
      undefined,
      { onDiagnostic: d => diagnostics.push(d) },
    );
    expect(fallbackCalls).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.retried).toBe(false);
    expect(diagnostics[0]!.max_tokens).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);

    let rateLimitCalls = 0;
    __setChatTransportForTests(async () => {
      rateLimitCalls += 1;
      const err = Object.assign(new Error('Token limit reached: 1000 tokens per minute'), { status: 429 });
      throw err;
    });
    await expect(judgeBatch(
      {} as BrainEngine,
      'default',
      'litellm:generic-model',
      [{ id: 52, fact: 'Rate limited note' }],
    )).rejects.toThrow(/tokens per minute/i);
    expect(rateLimitCalls).toBe(1);
  });
});

describe('facts relink end-to-end report & ingest_log safety (#11241)', () => {
  let engine: PGLiteEngine;
  const config = { engine: 'pglite' } as never;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('decide.slots.conflict.mode', 'off');
    await engine.setConfig('facts.extraction_model', 'litellm:deepseek-v4');
    configureGateway({ chat_model: 'litellm:deepseek-v4', env: { LITELLM_BASE_URL: 'http://127.0.0.1:4000/v1' } });
    await importFromContent(engine, 'companies/acme-example', '---\ntitle: Acme Example\ntype: company\n---\n\n# Acme Example\n', { noEmbed: true });
  });

  test('surfaces model_diagnostics in JSON + human report while keeping raw response snippets out of ingest_log', async () => {
    await engine.insertFact(
      { fact: 'The product launch slipped two weeks', kind: 'fact', entity_slug: null, visibility: 'world', source: 'chat 2026-10-01' } as never,
      { source_id: 'default' },
    );
    const sentinel = 'RAW_PROSE_SENTINEL_NEVER_IN_INGEST_LOG';
    __setChatTransportForTests(async () => baseResult({
      text: sentinel,
      stopReason: 'length',
      usage: { input_tokens: 60, output_tokens: 4096, reasoning_tokens: 4050, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }));

    const report = await runFactsRelink(engine, { sourceId: 'default', config, llm: true });
    expect(report.skipped.model_unparseable).toBe(1);
    expect(report.model_diagnostics).toBeDefined();
    expect(report.model_diagnostics!.length).toBeGreaterThanOrEqual(1);
    expect(report.model_diagnostics![0]).toMatchObject({
      kind: 'length_truncated',
      stop_reason: 'length',
      output_tokens: 4096,
      reasoning_tokens: 4050,
      retried: true,
    });

    const formatted = formatRelinkReport(report, ['--source', 'default']);
    expect(formatted).toContain('length_truncated');
    expect(formatted).toContain('stop_reason=length');
    expect(formatted).toContain('reasoning 4050');

    const logs = await engine.executeRaw<{ summary: string }>(`SELECT summary FROM ingest_log WHERE source_type = 'facts:relink' ORDER BY id DESC LIMIT 1`);
    expect(logs[0]!.summary).toContain('length_truncated');
    expect(logs[0]!.summary).not.toContain(sentinel);
  });

  test('rewinds next_after_id before earliest unfinished fact when partial length retry hits BudgetExhausted mid-page', async () => {
    await engine.setConfig('pricing.overrides', JSON.stringify({ 'litellm:deepseek-v4': { input: 1, output: 2 } }));
    const factIds: number[] = [];
    for (let k = 0; k < 30; k++) {
      const inserted = await engine.insertFact(
        { fact: `Unlinked routine observation number ${k} with no named entity.`, kind: 'fact', entity_slug: null, visibility: 'world', source: 'chat 2026-10-01' } as never,
        { source_id: 'default' },
      );
      factIds.push(Number(inserted.id));
    }
    let calls = 0;
    __setChatTransportForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return baseResult({
          text: '{"subjects":[{"i":0,"subject":null},{"i":1,"subj',
          stopReason: 'length',
          usage: { input_tokens: 100, output_tokens: 4096, cache_read_tokens: 0, cache_creation_tokens: 0 },
        });
      }
      throw new BudgetExhausted('cap reached', { reason: 'cost', spent: 1, cap: 1 });
    });

    const first = await runFactsRelink(engine, {
      config,
      sourceId: 'default',
      llm: true,
      limit: 100,
      maxUsd: 1,
    });
    expect(calls).toBe(2);
    expect(first.stopped).toBe('budget_exhausted');
    expect(first.status).toBe('partial');
    expect(first.has_more).toBe(true);
    expect(first.skipped.no_subject).toBe(1);
    expect(first.skipped.budget_exhausted).toBe(29);
    expect(first.next_after_id).toBe(factIds[1]! - 1);

    let resumeCalls = 0;
    __setChatTransportForTests(async (opts: ChatOpts) => {
      resumeCalls += 1;
      const count = String(opts.messages[0]!.content).split('\n').filter(Boolean).length;
      return baseResult({
        text: JSON.stringify({ subjects: Array.from({ length: count }, (_, idx) => ({ i: idx, subject: null })) }),
      });
    });
    const second = await runFactsRelink(engine, {
      config,
      sourceId: 'default',
      llm: true,
      limit: 100,
      afterId: first.next_after_id!,
      maxUsd: 1,
    });
    expect(resumeCalls).toBe(2);
    expect(second.scanned).toBe(29);
    expect(second.skipped.no_subject).toBe(29);
    expect(second.has_more).toBe(false);
  });
});
