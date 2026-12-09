import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  asDocumentSpoken,
  runFactsBackstop,
  runFactsPipeline,
  type FactsBackstopCtx,
} from '../src/core/facts/backstop.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
  __resetFactsQueueForTests();
});

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

function stubFacts(facts: Array<{ fact: string; kind: string; entity?: string | null; attributed_to?: 'user' | 'assistant' | 'other' | null }>) {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({
      facts: facts.map(f => ({
        fact: f.fact,
        kind: f.kind,
        entity: f.entity ?? null,
        confidence: 0.95,
        notability: 'high',
        attributed_to: f.attributed_to ?? null,
      })),
    }),
    blocks: [],
    stopReason: 'end',
    model: 'test:stub',
    providerId: 'test',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
}

const REPORT_BODY = 'Test run summary: 412 passed and 3 failed across the nightly suite for acme-example. '.repeat(3);

describe('page-write facts backstop attribution (#10848)', () => {
  test('asDocumentSpoken rewrites user to null and preserves assistant, other, and null/undefined', () => {
    const row = (fact: string, attributed_to?: 'user' | 'assistant' | 'other' | null) =>
      attributed_to === undefined ? { fact } : { fact, attributed_to };
    expect(asDocumentSpoken(row('a', 'user'))).toEqual({ fact: 'a', attributed_to: null });
    expect(asDocumentSpoken(row('b', 'assistant'))).toEqual({ fact: 'b', attributed_to: 'assistant' });
    expect(asDocumentSpoken(row('c', 'other'))).toEqual({ fact: 'c', attributed_to: 'other' });
    expect(asDocumentSpoken(row('d', null))).toEqual({ fact: 'd', attributed_to: null });
    expect(asDocumentSpoken(row('e'))).toEqual({ fact: 'e' });
  });

  test('page write without ctx.speaker rewrites model-guessed user to null while preserving assistant and other', async () => {
    stubFacts([
      { fact: 'Acme-example nightly suite had 412 passed and 3 failed', kind: 'fact', attributed_to: 'user' },
      { fact: 'Assistant recommended rerunning the flaky storage check', kind: 'fact', attributed_to: 'assistant' },
      { fact: 'Alice Example reported a timeout in staging', kind: 'fact', attributed_to: 'other' },
    ]);

    const ctx: FactsBackstopCtx = {
      engine,
      sourceId: 'default',
      sessionId: 'put_page:notes/agent-report-example',
      source: 'mcp:put_page',
      mode: 'inline',
      visibility: 'world',
    };
    const r = await runFactsBackstop(
      { slug: 'notes/agent-report-example', type: 'note', compiled_truth: REPORT_BODY, frontmatter: {} },
      ctx,
    );
    expect(r.mode).toBe('inline');
    expect(r.mode === 'inline' && r.inserted).toBe(3);

    const rows = await engine.executeRaw<{ fact: string; attributed_to: string | null }>(
      'SELECT fact, attributed_to FROM facts ORDER BY id',
    );
    expect(rows).toEqual([
      { fact: 'Acme-example nightly suite had 412 passed and 3 failed', attributed_to: null },
      { fact: 'Assistant recommended rerunning the flaky storage check', attributed_to: 'assistant' },
      { fact: 'Alice Example reported a timeout in staging', attributed_to: 'other' },
    ]);
  });

  test('page write fence path omits user attribution in both DB and markdown fence', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-backstop-fence-10848-'));
    try {
      mkdirSync(join(repo, 'companies'), { recursive: true });
      const pagePath = join(repo, 'companies', 'acme-example.md');
      writeFileSync(pagePath, '---\ntitle: Acme Example\ntype: company\n---\n\n# Acme Example\n\nOverview.\n');
      await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [repo, 'default']);
      await engine.putPage('companies/acme-example', {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: '# Acme Example\n\nOverview.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });

      stubFacts([
        { fact: 'Acme-example shipped v2 metrics dashboard', kind: 'fact', entity: 'companies/acme-example', attributed_to: 'user' },
        { fact: 'Assistant noted Acme-example latency dropped', kind: 'fact', entity: 'companies/acme-example', attributed_to: 'assistant' },
      ]);

      const r = await runFactsBackstop(
        { slug: 'notes/release-digest', type: 'note', compiled_truth: REPORT_BODY, frontmatter: {} },
        { engine, sourceId: 'default', sessionId: 'sync:notes/release-digest', source: 'sync:import', mode: 'inline', visibility: 'world' },
      );
      expect(r.mode === 'inline' && r.inserted).toBe(2);

      const rows = await engine.executeRaw<{ fact: string; attributed_to: string | null }>(
        'SELECT fact, attributed_to FROM facts ORDER BY id',
      );
      expect(rows).toEqual([
        { fact: 'Acme-example shipped v2 metrics dashboard', attributed_to: null },
        { fact: 'Assistant noted Acme-example latency dropped', attributed_to: 'assistant' },
      ]);

      const md = readFileSync(pagePath, 'utf-8');
      expect(md).toContain('Acme-example shipped v2 metrics dashboard');
      expect(md).not.toMatch(/Acme-example shipped v2 metrics dashboard.*\buser\b/);
      expect(md).toContain('assistant');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('page write WITH ctx.speaker still applies asAgentSpoken (other, not null)', async () => {
    stubFacts([
      { fact: 'Agent noted 412 tests passed', kind: 'fact', attributed_to: 'user' },
      { fact: 'Assistant replied with logs', kind: 'fact', attributed_to: 'assistant' },
    ]);

    const r = await runFactsBackstop(
      { slug: 'notes/agent-report-example', type: 'note', compiled_truth: REPORT_BODY, frontmatter: {} },
      {
        engine,
        sourceId: 'default',
        sessionId: 'agent-session-1',
        source: 'mcp:put_page',
        mode: 'inline',
        visibility: 'world',
        speaker: { principal: 'helper-bot' },
      },
    );
    expect(r.mode === 'inline' && r.inserted).toBe(2);

    const rows = await engine.executeRaw<{ fact: string; attributed_to: string | null }>(
      'SELECT fact, attributed_to FROM facts ORDER BY id',
    );
    expect(rows).toEqual([
      { fact: 'Agent noted 412 tests passed', attributed_to: 'other' },
      { fact: 'Assistant replied with logs', attributed_to: 'assistant' },
    ]);
  });

  test('conversation/turn pipeline (runFactsPipeline) preserves attributed_to: user unchanged', async () => {
    stubFacts([
      { fact: 'User prefers dark roast coffee in the morning', kind: 'preference', attributed_to: 'user' },
      { fact: 'Assistant suggested a burr grinder', kind: 'fact', attributed_to: 'assistant' },
    ]);

    const r = await runFactsPipeline(
      'User: I prefer dark roast coffee in the morning.\nAssistant: A burr grinder helps.',
      {
        engine,
        sourceId: 'default',
        sessionId: 'session-turn-1',
        source: 'mcp:extract_facts',
        sourceSlug: 'meetings/2026-12-08',
        mode: 'inline',
        visibility: 'world',
      },
    );
    expect(r.inserted).toBe(2);

    const rows = await engine.executeRaw<{ fact: string; attributed_to: string | null }>(
      'SELECT fact, attributed_to FROM facts ORDER BY id',
    );
    expect(rows).toEqual([
      { fact: 'User prefers dark roast coffee in the morning', attributed_to: 'user' },
      { fact: 'Assistant suggested a burr grinder', attributed_to: 'assistant' },
    ]);
  });

  test('managed-brain page write publishes attributed_to: null rather than user', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-managed-backstop-10848-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await engine.putPage('notes/managed-report-example', {
          type: 'note',
          title: 'Managed Report Example',
          compiled_truth: REPORT_BODY,
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        stubFacts([
          { fact: 'Managed report shows 412 passing checks on acme-example', kind: 'fact', attributed_to: 'user' },
          { fact: 'Assistant flagged one slow migration test', kind: 'fact', attributed_to: 'assistant' },
        ]);

        const r = await runFactsBackstop(
          { slug: 'notes/managed-report-example', type: 'note', compiled_truth: REPORT_BODY, frontmatter: {} },
          {
            engine,
            config: { engine: 'pglite', embedding_disabled: true },
            sourceId: 'default',
            sessionId: 'put_page:notes/managed-report-example',
            source: 'mcp:put_page',
            mode: 'inline',
            visibility: 'world',
            remote: false,
          },
        );
        expect(r.mode).toBe('inline');
        expect(r.mode === 'inline' && r.inserted).toBe(2);

        const rows = await engine.executeRaw<{ fact: string; attributed_to: string | null }>(
          'SELECT fact, attributed_to FROM facts ORDER BY id',
        );
        expect(rows).toEqual([
          { fact: 'Managed report shows 412 passing checks on acme-example', attributed_to: null },
          { fact: 'Assistant flagged one slow migration test', attributed_to: 'assistant' },
        ]);
      });
    } finally {
      await disposePersistenceConsumer(engine);
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
