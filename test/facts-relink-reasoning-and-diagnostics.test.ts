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
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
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

  test('recovers complete entries from a truncated subjects array', () => {
    const raw = '{"subjects":[{"i":0,"subject":"Acme Example"},{"i":1,"subject":null},{"i":2,"subj';
    const parsed = parseSubjects(raw, 3);
    expect(parsed).toEqual(new Map([[0, 'Acme Example'], [1, null]]));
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
});
