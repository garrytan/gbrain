/**
 * Regression suite for search timeout fallbacks (GST-7032):
 *   1. hybridSearch empty-VectorArm fallback bypass (src/core/search/hybrid/arms.ts):
 *      when searchVectorPool catches Postgres 57014 / deadline and resolves [],
 *      do NOT push a fake empty VectorArm that bypasses searchVectorFallback and
 *      leaves vector_enabled: true misleadingly. Preserve legitimate empty ([])
 *      and partial non-empty vector results cleanly.
 *   2. search --match keyword non-CJK 57014 timeout (src/core/search/keyword-paging.ts):
 *      degrade cleanly with keyword_arm_failed: timeout (CJK stays
 *      keyword_candidates_incomplete: timeout) and never claim "No more keyword
 *      matches." when the page read timed out.
 *   3. search with search.mcp_keyword_only = true on 57014 (src/core/ops/search.ts):
 *      degrade cleanly with keyword_arm_failed: timeout / skipped_after_timeout
 *      instead of crashing with an unhandled hard error.
 *   4. operator-bearing keyless recall on 57014 (src/core/ops/recall-collapse.ts):
 *      preserve ranked saved facts and degrade cleanly on both the primary
 *      operator query and the exclusion OR-fallback retry.
 *   5. Never swallow user-initiated 57014 cancels, caller AbortError,
 *      OperationError, engine_capability_missing, or non-timeout DB errors.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { isKeywordStatementTimeout, readKeywordPage, runKeywordOnlySearch, searchCountLine } from '../../src/core/search/keyword-paging.ts';
import { cliKeywordCountLine } from '../../src/core/search/keyword-count-text.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { OperationError, type OperationContext } from '../../src/core/ops/contract.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { applyCliOpNotices, captureRetrievalNotices } from '../../src/cli/op-notices.ts';
import { KeywordSkippedAfterTimeoutError } from '../../src/core/postgres-engine/keyword-timeout-cache.ts';
import { capabilityMissing } from '../../src/core/engine-capability-errors.ts';
import type { HybridSearchMeta, SearchOpts, SearchResult } from '../../src/core/types.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { withEnv } from '../helpers/with-env.ts';

const unitVec = (): Float32Array => Float32Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
const pgStatementTimeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { name: 'PostgresError', code: '57014' });
const pgUserCancel = () => Object.assign(new Error('canceling statement due to user request'), { name: 'PostgresError', code: '57014' });
const abortErr = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
const connRefused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });

function overlayEngine(base: PGLiteEngine, overrides: Partial<Record<keyof BrainEngine, unknown>>): PGLiteEngine {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop in overrides) return overrides[prop as keyof BrainEngine];
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as PGLiteEngine;
}

describe('search timeout fallbacks (GST-7032)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine?.disconnect();
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('search.reranker.enabled', 'false');
    await engine.putPage('notes/acme-telemetry', {
      type: 'note',
      title: 'Acme Telemetry Guide',
      compiled_truth: 'Acme telemetry switches measure compiler latency across synthetic workers.',
    });
    await installFixtureChunks(engine, 'notes/acme-telemetry', [
      {
        chunk_index: 0,
        chunk_text: 'Acme telemetry switches measure compiler latency across synthetic workers.',
        chunk_source: 'compiled_truth',
      },
    ]);
    await engine.putPage('notes/acme-deprecated', {
      type: 'note',
      title: 'Acme Deprecated Switches',
      compiled_truth: 'Deprecated telemetry switches from an older prototype.',
    });
    await installFixtureChunks(engine, 'notes/acme-deprecated', [
      {
        chunk_index: 0,
        chunk_text: 'Deprecated telemetry switches from an older prototype.',
        chunk_source: 'compiled_truth',
      },
    ]);
  });

  function localCtx(eng: BrainEngine, onMeta?: (key: string, value: unknown) => void): OperationContext {
    return {
      engine: eng,
      remote: false,
      sourceId: 'default',
      config: { engine: 'pglite' },
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
      emitNotice() {},
      emitResponseMeta: onMeta,
    } as unknown as OperationContext;
  }

  describe('1. hybridSearch empty-VectorArm fallback bypass (arms.ts)', () => {
    test('57014 empty vector pool fallback runs searchVectorFallback with vector_enabled=false and skips cosine rescore', async () => {
      let cosineCalls = 0;
      const timedOutEngine = overlayEngine(engine, {
        searchVector: async (_emb: Float32Array, opts?: SearchOpts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true,
            incomplete: true,
            reason: 'deadline',
            escalations: 0,
            innerLimit: 250,
            candidatePool: 0,
            exactFallback: false,
          });
          return [];
        },
        getEmbeddingsByChunkIds: async () => {
          cosineCalls += 1;
          return new Map();
        },
      });

      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(timedOutEngine, 'acme telemetry switches', {
        expansion: false,
        queryEmbedFn: unitVec,
        onMeta: m => { meta = m; },
      });

      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map(r => r.slug)).toContain('notes/acme-telemetry');
      expect(meta?.vector_enabled).toBe(false);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      expect(cosineCalls).toBe(0);
    });

    test('GBRAIN_SEARCH_SALVAGE=off also routes empty 57014 vector pool to searchVectorFallback (vector_enabled=false)', async () => {
      const timedOutEngine = overlayEngine(engine, {
        searchVector: async (_emb: Float32Array, opts?: SearchOpts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true,
            incomplete: true,
            reason: 'deadline',
            escalations: 0,
            innerLimit: 250,
            candidatePool: 0,
            exactFallback: false,
          });
          return [];
        },
      });

      await withEnv({ GBRAIN_SEARCH_SALVAGE: 'off' }, async () => {
        let meta: HybridSearchMeta | undefined;
        const rows = await hybridSearch(timedOutEngine, 'acme telemetry switches', {
          expansion: false,
          queryEmbedFn: unitVec,
          onMeta: m => { meta = m; },
        });
        expect(rows.map(r => r.slug)).toContain('notes/acme-telemetry');
        expect(meta?.vector_enabled).toBe(false);
        expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
        expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      });
    });

    test('partial non-empty vector rows returned before 57014 stay vector_enabled=true with vector_candidates_incomplete only', async () => {
      const [pageRow] = await engine.executeRaw<{ page_id: number; chunk_id: number }>(
        "SELECT p.id AS page_id, cc.id AS chunk_id FROM pages p JOIN content_chunks cc ON cc.page_id = p.id WHERE p.slug = 'notes/acme-telemetry' LIMIT 1",
      );
      const partialRow: SearchResult = {
        page_id: Number(pageRow!.page_id),
        slug: 'notes/acme-telemetry',
        title: 'Acme Telemetry Guide',
        type: 'note',
        source_id: 'default',
        chunk_id: Number(pageRow!.chunk_id),
        chunk_index: 0,
        chunk_text: 'Acme telemetry switches measure compiler latency across synthetic workers.',
        chunk_source: 'compiled_truth',
        score: 0.91,
        stale: false,
      };
      const partialEngine = overlayEngine(engine, {
        searchVector: async (_emb: Float32Array, opts?: SearchOpts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true,
            incomplete: true,
            reason: 'deadline',
            escalations: 1,
            innerLimit: 1000,
            candidatePool: 1,
            exactFallback: false,
          });
          return [partialRow];
        },
      });

      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(partialEngine, 'acme telemetry switches', {
        expansion: false,
        queryEmbedFn: unitVec,
        onMeta: m => { meta = m; },
      });
      expect(rows.length).toBeGreaterThan(0);
      expect(meta?.vector_enabled).toBe(true);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
      expect((meta?.degraded ?? []).map(d => d.stage)).not.toContain('vector_arm_failed');
    });

    test('expanded query salvages surviving variant arm when original vector arm times out empty', async () => {
      const [pageRow] = await engine.executeRaw<{ page_id: number; chunk_id: number }>(
        "SELECT p.id AS page_id, cc.id AS chunk_id FROM pages p JOIN content_chunks cc ON cc.page_id = p.id WHERE p.slug = 'notes/acme-telemetry' LIMIT 1",
      );
      let callIdx = 0;
      const mixedEngine = overlayEngine(engine, {
        searchVector: async (_emb: Float32Array, opts?: SearchOpts) => {
          const idx = callIdx++;
          if (idx === 0) {
            opts?.onVectorPoolMeta?.({
              underfilled: true,
              incomplete: true,
              reason: 'deadline',
              escalations: 0,
              innerLimit: 250,
              candidatePool: 0,
              exactFallback: false,
            });
            return [];
          }
          return [{
            page_id: Number(pageRow!.page_id),
            slug: 'notes/acme-telemetry',
            title: 'Acme Telemetry Guide',
            type: 'note',
            source_id: 'default',
            chunk_id: Number(pageRow!.chunk_id),
            chunk_index: 0,
            chunk_text: 'Acme telemetry switches measure compiler latency across synthetic workers.',
            chunk_source: 'compiled_truth',
            score: 0.88,
            stale: false,
          }];
        },
      });

      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(mixedEngine, 'acme telemetry', {
        expansion: true,
        expandFn: async q => [q, 'compiler latency switches'],
        queryEmbedFn: unitVec,
        onMeta: m => { meta = m; },
      });
      expect(rows.map(r => r.slug)).toContain('notes/acme-telemetry');
      expect(meta?.vector_enabled).toBe(true);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
    });

    test('control: legitimately empty vector search (no timeout/underfill) stays vector_enabled=true and degraded=[]', async () => {
      const cleanEmptyEngine = overlayEngine(engine, {
        searchVector: async () => [],
      });
      let meta: HybridSearchMeta | undefined;
      await hybridSearch(cleanEmptyEngine, 'zxqjvkwm', {
        expansion: false,
        queryEmbedFn: unitVec,
        onMeta: m => { meta = m; },
      });
      expect(meta?.vector_enabled).toBe(true);
      expect(meta?.degraded).toEqual([]);
    });

    test('control: candidate_budget empty underfill keeps vector_candidates_incomplete and vector_pool_underfilled', async () => {
      const budgetEngine = overlayEngine(engine, {
        searchVector: async (_emb: Float32Array, opts?: SearchOpts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true,
            incomplete: true,
            reason: 'candidate_budget',
            escalations: 3,
            innerLimit: 1600,
            candidatePool: 0,
          });
          return [];
        },
      });
      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(budgetEngine, 'zxqjvkwm', {
        expansion: false,
        queryEmbedFn: unitVec,
        onMeta: m => { meta = m; },
      });
      expect(rows).toEqual([]);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'candidate_budget' });
      expect(meta?.vector_pool_underfilled).toMatchObject({ incomplete: true, candidatePool: 0, innerLimit: 1600 });
    });
  });

  describe('2. search --match keyword non-CJK 57014 (keyword-paging.ts)', () => {
    test('non-CJK search --match keyword degrades cleanly on 57014 across MCP and CLI without claiming no more matches', async () => {
      const timeoutEngine = overlayEngine(engine, {
        searchKeywordPages: async () => { throw pgStatementTimeout(); },
      });

      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(timeoutEngine, 'search', { query: 'telemetry', match: 'keyword', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.content[0]!.text!)).toEqual([]);
      const meta = res._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(meta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(meta.degraded?.reasons).toContain('keyword_arm_failed');
      const visible = res.content.map(c => c.text).join('\n');
      expect(visible).toContain('[gbrain degraded:');
      expect(visible).toContain('keyword_arm_failed');
      expect(visible).not.toContain('No more keyword matches.');
      expect(visible).toContain('Keyword page read timed out');

      let cliMeta: Record<string, unknown> | null = null;
      const cliRows = await operationsByName.search.handler(
        localCtx(timeoutEngine, (k, v) => { if (k === 'retrieval') cliMeta = v as Record<string, unknown>; }),
        { query: 'telemetry', match: 'keyword', limit: 5 },
      ) as unknown[];
      expect(cliRows).toEqual([]);
      expect((cliMeta as { degraded?: unknown[] } | null)?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      captureRetrievalNotices('search', cliRows, cliMeta, { query: 'telemetry', match: 'keyword' }, { engine: 'pglite' } as never);
      const cliOut = applyCliOpNotices(cliRows, true, { op: 'search', retrieval: cliMeta });
      expect(cliOut.stderr).toContain('keyword_arm_failed');
      expect(cliOut.stderr).toContain('[gbrain degraded:');
      const cliCount = cliKeywordCountLine(cliRows, cliMeta);
      expect(cliCount).not.toContain('No more keyword matches.');
      expect(cliCount).toContain('Keyword page read timed out');
      const cliCountUnavailable = cliKeywordCountLine([], {
        match: 'keyword',
        degraded: [
          { stage: 'keyword_count_unavailable', reason: 'timeout' },
          { stage: 'keyword_arm_failed', reason: 'timeout' },
        ],
      });
      expect(cliCountUnavailable).not.toContain('No more keyword matches.');
      expect(cliCountUnavailable).toContain('Keyword page read timed out');
    });

    test('CJK search --match keyword still stamps keyword_candidates_incomplete: timeout and avoids misleading no-more-matches text', async () => {
      const timeoutEngine = overlayEngine(engine, {
        searchKeywordPages: async () => { throw pgStatementTimeout(); },
      });
      const page = await readKeywordPage(timeoutEngine, { query: '좌석 업그레이드' }, {}, { match: 'keyword', offset: 0, cursor: null }, 5);
      expect(page.rows).toEqual([]);
      expect(page.bound).toEqual({ stage: 'keyword_candidates_incomplete', reason: 'timeout' });
      const line = searchCountLine(page.rows, { ...page.meta, degraded: [page.bound] });
      expect(line).not.toContain('No more keyword matches.');
      expect(line).toContain('Keyword page read timed out');
    });

    test('readKeywordPage never swallows user cancel, AbortError, OperationError, capability refusal, or DB errors', async () => {
      const cases: Array<[string, () => unknown]> = [
        ['57014 user cancel', pgUserCancel],
        ['AbortError', abortErr],
        ['OperationError', () => new OperationError('scope_denied', 'Denied.', 'Check grants.')],
        ['engine_capability_missing', () => capabilityMissing('keyword_search', 'searchKeywordPages')],
        ['ECONNREFUSED', connRefused],
      ];
      for (const [label, makeErr] of cases) {
        const failEngine = overlayEngine(engine, {
          searchKeywordPages: async () => { throw makeErr(); },
        });
        await expect(
          readKeywordPage(failEngine, { query: 'telemetry' }, {}, { match: 'keyword', offset: 0, cursor: null }, 5),
          label,
        ).rejects.toThrow();
      }
    });
  });

  describe('3. search with search.mcp_keyword_only = true on 57014 (ops/search.ts)', () => {
    test('mcp_keyword_only degrades cleanly on 57014 statement timeout and skipped_after_timeout across MCP and CLI', async () => {
      await engine.setConfig('search.mcp_keyword_only', 'true');
      let seenOpts: SearchOpts | undefined;
      const timeoutEngine = overlayEngine(engine, {
        searchKeyword: async (_q: string, opts?: SearchOpts) => {
          seenOpts = opts;
          throw pgStatementTimeout();
        },
      });

      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(timeoutEngine, 'search', { query: 'telemetry', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.content[0]!.text!)).toEqual([]);
      expect(seenOpts?.keywordTimeoutCache).toBe(true);
      const meta = res._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(meta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(meta.degraded?.reasons).toContain('keyword_arm_failed');
      const visible = res.content.map(c => c.text).join('\n');
      expect(visible).toContain('[gbrain degraded:');
      expect(visible).toContain('keyword_arm_failed');

      const skippedEngine = overlayEngine(engine, {
        searchKeyword: async () => { throw new KeywordSkippedAfterTimeoutError(45); },
      });
      const skipped = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(skippedEngine, 'search', { query: 'telemetry', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(skipped.isError).toBeUndefined();
      const skippedMeta = skipped._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(skippedMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
      expect(skippedMeta.degraded?.reasons).toContain('keyword_arm_failed');
    });

    test('mcp_keyword_only never swallows user cancel, AbortError, OperationError, capability refusal, or DB errors', async () => {
      await engine.setConfig('search.mcp_keyword_only', 'true');
      const cases: Array<[string, () => unknown]> = [
        ['57014 user cancel', pgUserCancel],
        ['AbortError', abortErr],
        ['OperationError', () => new OperationError('scope_denied', 'Denied.', 'Check grants.')],
        ['engine_capability_missing', () => capabilityMissing('keyword_search', 'searchKeyword')],
        ['ECONNREFUSED', connRefused],
      ];
      for (const [label, makeErr] of cases) {
        const failEngine = overlayEngine(engine, {
          searchKeyword: async () => { throw makeErr(); },
        });
        await expect(
          operationsByName.search.handler(localCtx(failEngine), { query: 'telemetry', limit: 5 }),
          label,
        ).rejects.toThrow();
      }
    });
  });

  describe('4. operator-bearing keyless recall on 57014 (ops/recall-collapse.ts)', () => {
    beforeEach(async () => {
      await engine.setConfig('embedding.enabled', 'false');
      await operationsByName.remember.handler(localCtx(engine), {
        entity: 'notes/acme-telemetry',
        fact: 'Acme telemetry switch emits compiler timings on synthetic runs.',
        provenance: 'synthetic-test-seed',
      });
    });

    test('primary operator query 57014 returns ranked saved facts, skips OR retry, and stamps keyword_arm_failed: timeout', async () => {
      let keywordCalls = 0;
      const timeoutEngine = overlayEngine(engine, {
        searchKeyword: async () => {
          keywordCalls += 1;
          throw pgStatementTimeout();
        },
      });

      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(timeoutEngine, 'recall', {
          query: '"acme telemetry" -deprecated',
          budget_tokens: 2000,
        }, { remote: false, transport: 'stdio', sourceId: 'default' }),
      );
      expect(res.isError).toBeUndefined();
      expect(keywordCalls).toBe(1);
      const body = JSON.parse(res.content[0]!.text!) as { facts: Array<{ fact: string }> };
      expect(body.facts.length).toBeGreaterThan(0);
      expect(body.facts[0]!.fact).toContain('Acme telemetry switch');
      const meta = res._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(meta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(meta.degraded?.reasons).toContain('keyword_arm_failed');
      expect(res.content.map(c => c.text).join('\n')).toContain('[gbrain degraded:');
    });

    test('primary operator query KeywordSkippedAfterTimeoutError returns ranked saved facts with skipped_after_timeout', async () => {
      const skippedEngine = overlayEngine(engine, {
        searchKeyword: async () => { throw new KeywordSkippedAfterTimeoutError(90); },
      });
      const metas: Array<{ key: string; value: unknown }> = [];
      const out = await operationsByName.recall.handler(
        localCtx(skippedEngine, (key, value) => metas.push({ key, value })),
        { query: '"acme telemetry" -deprecated', budget_tokens: 2000 },
      ) as { facts: Array<{ fact: string }> };
      expect(out.facts.length).toBeGreaterThan(0);
      const retrieval = metas.find(m => m.key === 'retrieval')?.value as { degraded?: unknown[] } | undefined;
      expect(retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
    });

    test('exclusion OR-fallback retry 57014 returns ranked saved facts and stamps keyword_arm_failed: timeout', async () => {
      let callNum = 0;
      const retryTimeoutEngine = overlayEngine(engine, {
        searchKeyword: async () => {
          callNum += 1;
          if (callNum === 1) return [];
          throw pgStatementTimeout();
        },
      });
      const metas: Array<{ key: string; value: unknown }> = [];
      const out = await operationsByName.recall.handler(
        localCtx(retryTimeoutEngine, (key, value) => metas.push({ key, value })),
        { query: 'acme telemetry -deprecated', budget_tokens: 2000 },
      ) as { facts: Array<{ fact: string }> };
      expect(callNum).toBe(2);
      expect(out.facts.length).toBeGreaterThan(0);
      const retrieval = metas.find(m => m.key === 'retrieval')?.value as { degraded?: unknown[] } | undefined;
      expect(retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
    });

    test('operator-bearing keyless recall never swallows user cancel, AbortError, OperationError, capability refusal, or DB errors', async () => {
      const cases: Array<[string, () => unknown]> = [
        ['57014 user cancel', pgUserCancel],
        ['AbortError', abortErr],
        ['OperationError', () => new OperationError('scope_denied', 'Denied.', 'Check grants.')],
        ['engine_capability_missing', () => capabilityMissing('keyword_search', 'searchKeyword')],
        ['ECONNREFUSED', connRefused],
      ];
      for (const [label, makeErr] of cases) {
        const failPrimary = overlayEngine(engine, {
          searchKeyword: async () => { throw makeErr(); },
        });
        await expect(
          operationsByName.recall.handler(localCtx(failPrimary), { query: '"acme telemetry" -deprecated' }),
          'primary: ' + label,
        ).rejects.toThrow();

        let n = 0;
        const failRetry = overlayEngine(engine, {
          searchKeyword: async () => {
            n += 1;
            if (n === 1) return [];
            throw makeErr();
          },
        });
        await expect(
          operationsByName.recall.handler(localCtx(failRetry), { query: 'acme telemetry -deprecated' }),
          'or-retry: ' + label,
        ).rejects.toThrow();
      }
    });

    test('CJK mcp_keyword_only and operator-bearing keyless recall stamp keyword_candidates_incomplete and respect keywordTimeoutCache=false', async () => {
      await engine.setConfig('search.mcp_keyword_only', 'true');
      const cjkTimeoutEngine = overlayEngine(engine, {
        searchKeyword: async () => { throw pgStatementTimeout(); },
      });
      const mcpRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(cjkTimeoutEngine, 'search', { query: '좌석 업그레이드', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(mcpRes.isError).toBeUndefined();
      const mcpMeta = mcpRes._meta as { retrieval?: { degraded?: unknown[] } };
      expect(mcpMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_candidates_incomplete', reason: 'timeout' });

      const metas: Array<{ key: string; value: unknown }> = [];
      const recallOut = await operationsByName.recall.handler(
        localCtx(cjkTimeoutEngine, (k, v) => metas.push({ key: k, value: v })),
        { query: '"좌석 업그레이드" -obsolete', budget_tokens: 2000 },
      ) as { facts: unknown[] };
      expect(Array.isArray(recallOut.facts)).toBe(true);
      const recallMeta = metas.find(m => m.key === 'retrieval')?.value as { degraded?: unknown[] } | undefined;
      expect(recallMeta?.degraded).toContainEqual({ stage: 'keyword_candidates_incomplete', reason: 'timeout' });

      let seenCacheOpt: boolean | undefined;
      const optEngine = overlayEngine(engine, {
        searchKeyword: async (_q: string, o?: SearchOpts) => {
          seenCacheOpt = o?.keywordTimeoutCache;
          return [];
        },
      });
      await runKeywordOnlySearch(optEngine, 'telemetry', { keywordTimeoutCache: false }, () => {});
      expect(seenCacheOpt).toBe(false);
    });

    test('isKeywordStatementTimeout rejects non-57014 SQLSTATEs, caller-cancelled 57014, localized user cancels, and non-Error AbortError', () => {
      expect(isKeywordStatementTimeout(pgStatementTimeout())).toBe(true);
      expect(isKeywordStatementTimeout(Object.assign(new Error('invalid value for parameter "statement_timeout"'), { code: '22023' }))).toBe(false);
      expect(isKeywordStatementTimeout(Object.assign(new Error('invalid input syntax for type timestamp'), { code: '22007' }))).toBe(false);
      expect(isKeywordStatementTimeout({ name: 'AbortError', message: 'aborted' })).toBe(false);
      const callerCancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      Object.defineProperty(callerCancelled, Symbol.for('gbrain.callerCancelled'), { value: true });
      expect(isKeywordStatementTimeout(callerCancelled)).toBe(false);
      expect(isKeywordStatementTimeout(Object.assign(new Error('annulation de la requete'), { code: '57014' }))).toBe(false);
    });
  });
});
