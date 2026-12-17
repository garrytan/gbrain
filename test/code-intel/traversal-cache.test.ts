/**
 * v0.34 W3b — code_traversal_cache module tests.
 *
 * Hermetic PGLite test suite covering:
 *  - cache hit returns memoized response (after migration v59)
 *  - cache miss triggers compute
 *  - D3: cluster_generation bump invalidates cached rows
 *  - clearTraversalCache: source-scoped clear deletes the right rows
 *  - clearTraversalCache: --all-sources gate requires explicit opt-out
 *  - getCachedOrCompute: try-cache-then-compute happy path
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import {
  getCachedTraversal,
  putCachedTraversal,
  getClusterGeneration,
  bumpClusterGeneration,
  clearTraversalCache,
  getCachedOrCompute,
  type CacheKey,
} from '../../src/core/code-intel/traversal-cache.ts';
import { codeIntelOperations } from '../../src/core/ops/code-intel.ts';
import { OperationError, type OperationContext } from '../../src/core/ops/contract.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

const baseKey = (over: Partial<CacheKey> = {}): CacheKey => ({
  symbol_qualified: 'src/foo::bar',
  depth: 5,
  source_id: 'default',
  cluster_generation: 0,
  ...over,
});

describe('W3b: getClusterGeneration / bumpClusterGeneration', () => {
  test('defaults to 0 when never set', async () => {
    const g = await getClusterGeneration(engine);
    expect(g).toBe(0);
  });

  test('bump increments by 1 and persists', async () => {
    const next = await bumpClusterGeneration(engine);
    expect(next).toBe(1);
    const read = await getClusterGeneration(engine);
    expect(read).toBe(1);
  });

  test('multiple bumps are monotonic', async () => {
    await bumpClusterGeneration(engine);
    await bumpClusterGeneration(engine);
    const final = await bumpClusterGeneration(engine);
    expect(final).toBe(3);
  });
});

describe('W3b: putCachedTraversal / getCachedTraversal', () => {
  test('cache miss returns null', async () => {
    const hit = await getCachedTraversal(engine, baseKey());
    expect(hit).toBeNull();
  });

  test('cache hit returns the response after put', async () => {
    const key = baseKey();
    const payload = { result: 'ok', depth_groups: [{ depth: 1, nodes: [] }] };
    await putCachedTraversal(engine, key, payload, new Date().toISOString(), 0);
    const hit = await getCachedTraversal(engine, key);
    expect(hit).not.toBeNull();
    expect(hit?.response).toEqual(payload);
  });

  test('D3: cluster_generation mismatch returns null (cache miss)', async () => {
    const key = baseKey({ cluster_generation: 1 });
    await putCachedTraversal(engine, key, { v: 'fresh' }, new Date().toISOString(), 0);
    // Now look up with a stale generation
    const staleKey = baseKey({ cluster_generation: 0 });
    const hit = await getCachedTraversal(engine, staleKey);
    expect(hit).toBeNull();
  });

  test('UPSERT on conflict replaces older row', async () => {
    const key = baseKey();
    await putCachedTraversal(engine, key, { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, key, { v: 2 }, new Date().toISOString(), 0);
    const hit = await getCachedTraversal<{ v: number }>(engine, key);
    expect(hit?.response).toEqual({ v: 2 });
  });
});

describe('W3b: clearTraversalCache', () => {
  test('refuses without source_id or all_sources', async () => {
    await expect(clearTraversalCache(engine, {})).rejects.toThrow(/specify source_id/);
  });

  test('source-scoped clear deletes only that source', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'src-a' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'src-b' }), { v: 2 }, new Date().toISOString(), 0);
    const deleted = await clearTraversalCache(engine, { sourceId: 'src-a' });
    expect(deleted).toBe(1);
    const a = await getCachedTraversal(engine, baseKey({ source_id: 'src-a' }));
    const b = await getCachedTraversal(engine, baseKey({ source_id: 'src-b' }));
    expect(a).toBeNull();
    expect(b).not.toBeNull();
  });

  test('all_sources clears everything', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'src-a' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'src-b' }), { v: 2 }, new Date().toISOString(), 0);
    const deleted = await clearTraversalCache(engine, { allSources: true });
    expect(deleted).toBe(2);
  });
});

describe('W3b: getCachedOrCompute', () => {
  test('miss: runs compute and caches result', async () => {
    let computeCalls = 0;
    const result = await getCachedOrCompute(
      engine,
      { symbol_qualified: 'foo', depth: 3, source_id: 'default' },
      async () => {
        computeCalls += 1;
        return { x: 42 };
      },
    );
    expect(result).toEqual({ x: 42 });
    expect(computeCalls).toBe(1);
  });

  test('hit: skips compute on second call', async () => {
    let computeCalls = 0;
    const compute = async () => {
      computeCalls += 1;
      return { x: 42 };
    };
    await getCachedOrCompute(
      engine,
      { symbol_qualified: 'foo', depth: 3, source_id: 'default' },
      compute,
    );
    await getCachedOrCompute(
      engine,
      { symbol_qualified: 'foo', depth: 3, source_id: 'default' },
      compute,
    );
    expect(computeCalls).toBe(1);
  });

  test('D3: bumping cluster_generation invalidates the cache', async () => {
    let computeCalls = 0;
    const compute = async () => {
      computeCalls += 1;
      return { x: computeCalls };
    };
    await getCachedOrCompute(
      engine,
      { symbol_qualified: 'foo', depth: 3, source_id: 'default' },
      compute,
    );
    expect(computeCalls).toBe(1);
    // Bump generation — next call should recompute.
    await bumpClusterGeneration(engine);
    const second = await getCachedOrCompute(
      engine,
      { symbol_qualified: 'foo', depth: 3, source_id: 'default' },
      compute,
    );
    expect(computeCalls).toBe(2);
    expect(second).toEqual({ x: 2 });
  });
});

describe('W3b: code_traversal_cache_clear operation (#12123)', () => {
  const clearOp = codeIntelOperations.find((op) => op.name === 'code_traversal_cache_clear')!;

  const makeCtx = (over: Partial<OperationContext> = {}): OperationContext => ({
    engine,
    config: { engine: 'pglite' },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...over,
  });

  test('rejects empty params with invalid_params when localSourceImplicit is true (dryRun and live, before storage)', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const poisonedEngine = {
      executeRaw() {
        throw new Error('storage must not be reached on invalid_params');
      },
    } as unknown as PGLiteEngine;

    for (const dryRun of [true, false]) {
      let caught: unknown;
      try {
        await clearOp.handler(
          makeCtx({ engine: poisonedEngine, dryRun, sourceId: 'default', localSourceImplicit: true }),
          {},
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('invalid_params');
    }

    // Live call against real engine also refuses without deleting any cached row.
    let liveCaught: unknown;
    try {
      await clearOp.handler(makeCtx({ dryRun: false, sourceId: 'default', localSourceImplicit: true }), {});
    } catch (err) {
      liveCaught = err;
    }
    expect(liveCaught).toBeInstanceOf(OperationError);
    expect((liveCaught as OperationError).code).toBe('invalid_params');
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).not.toBeNull();
  });

  test('dryRun previews source_id: null for all_sources: true (both implicit and explicit ctx.sourceId)', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const implicitPreview = await clearOp.handler(
      makeCtx({ dryRun: true, sourceId: 'default', localSourceImplicit: true }),
      { all_sources: true },
    );
    expect(implicitPreview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: null,
      all_sources: true,
    });

    const explicitCtxPreview = await clearOp.handler(
      makeCtx({ dryRun: true, sourceId: 'willow' }),
      { all_sources: true },
    );
    expect(explicitCtxPreview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: null,
      all_sources: true,
    });

    // Dry-run never mutates storage.
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).not.toBeNull();
  });

  test('explicit source_id param overrides implicit ctx.sourceId on dryRun and live execution', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const preview = await clearOp.handler(
      makeCtx({ dryRun: true, sourceId: 'default', localSourceImplicit: true }),
      { source_id: 'willow' },
    );
    expect(preview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: 'willow',
      all_sources: false,
    });

    const live = await clearOp.handler(
      makeCtx({ dryRun: false, sourceId: 'default', localSourceImplicit: true }),
      { source_id: 'willow' },
    );
    expect(live).toEqual({ deleted: 1, source_id: 'willow', all_sources: false });
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
  });

  test('all_sources: true clears every source on live execution even when localSourceImplicit is true', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const live = await clearOp.handler(
      makeCtx({ dryRun: false, sourceId: 'default', localSourceImplicit: true }),
      { all_sources: true },
    );
    expect(live).toEqual({ deleted: 2, source_id: null, all_sources: true });
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).toBeNull();
  });

  test('preserves explicit ctx.sourceId behavior when localSourceImplicit is not set', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const preview = await clearOp.handler(makeCtx({ dryRun: true, sourceId: 'willow' }), {});
    expect(preview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: 'willow',
      all_sources: false,
    });

    const live = await clearOp.handler(makeCtx({ dryRun: false, sourceId: 'willow' }), {});
    expect(live).toEqual({ deleted: 1, source_id: 'willow', all_sources: false });
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
  });

  test('rejects blank source_id param instead of falling back to explicit ctx.sourceId', async () => {
    for (const blank of ['', '   ']) {
      let caught: unknown;
      try {
        await clearOp.handler(makeCtx({ dryRun: true, sourceId: 'willow' }), { source_id: blank });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('invalid_params');
    }

    // Through handleToolCall, whitespace-only source_id reaches the handler and is rejected.
    let wsCaught: unknown;
    try {
      await handleToolCall(engine, 'code_traversal_cache_clear', { source_id: '   ', dry_run: true }, { sourceId: 'willow' });
    } catch (err) {
      wsCaught = err;
    }
    expect(wsCaught).toBeInstanceOf(OperationError);
    expect((wsCaught as OperationError).code).toBe('invalid_params');
  });

  test('rejects read-scope sentinels (__all__, __none__) via param, CLI source, or stdio binding', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);

    for (const sentinel of ['__all__', '__none__']) {
      for (const dryRun of [true, false]) {
        let paramCaught: unknown;
        try {
          await handleToolCall(
            engine,
            'code_traversal_cache_clear',
            { source_id: sentinel, ...(dryRun ? { dry_run: true } : {}) },
            { sourceId: 'default', localSourceImplicit: true },
          );
        } catch (err) {
          paramCaught = err;
        }
        expect(paramCaught).toBeInstanceOf(OperationError);
        expect((paramCaught as OperationError).code).toBe('invalid_params');

        let ctxCaught: unknown;
        try {
          await handleToolCall(
            engine,
            'code_traversal_cache_clear',
            dryRun ? { dry_run: true } : {},
            { sourceId: sentinel },
          );
        } catch (err) {
          ctxCaught = err;
        }
        expect(ctxCaught).toBeInstanceOf(OperationError);
        expect((ctxCaught as OperationError).code).toBe('invalid_params');
      }

      const stdioSentinel = await dispatchToolCall(
        engine,
        'code_traversal_cache_clear',
        {},
        {
          remote: true,
          transport: 'stdio',
          sourceId: sentinel,
          explicitReadBinding: { sourceId: sentinel, via: 'GBRAIN_SOURCE', sourceIds: ['default'], optedOut: [] },
        },
      );
      expect(stdioSentinel.isError).toBe(true);
      expect((JSON.parse(stdioSentinel.content[0]!.text) as { code?: string }).code).toBe('invalid_params');
    }

    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
  });

  test('all_sources: true previews source_id: null even when source_id is also passed, matching live execution', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    const preview = await handleToolCall(
      engine,
      'code_traversal_cache_clear',
      { source_id: 'willow', all_sources: true, dry_run: true },
      { sourceId: 'default', localSourceImplicit: true },
    );
    expect(preview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: null,
      all_sources: true,
    });

    const live = await handleToolCall(
      engine,
      'code_traversal_cache_clear',
      { source_id: 'willow', all_sources: true },
      { sourceId: 'default', localSourceImplicit: true },
    );
    expect(live).toEqual({ deleted: 2, source_id: null, all_sources: true });
  });

  test('real handleToolCall and production stdio MCP dispatchToolCall seams enforce explicit target and dryRun preview', async () => {
    await putCachedTraversal(engine, baseKey({ source_id: 'default' }), { v: 1 }, new Date().toISOString(), 0);
    await putCachedTraversal(engine, baseKey({ source_id: 'willow' }), { v: 2 }, new Date().toISOString(), 0);

    let cliCaught: unknown;
    try {
      await handleToolCall(engine, 'code_traversal_cache_clear', { dry_run: true }, { sourceId: 'default', localSourceImplicit: true });
    } catch (err) {
      cliCaught = err;
    }
    expect(cliCaught).toBeInstanceOf(OperationError);
    expect((cliCaught as OperationError).code).toBe('invalid_params');

    const allPreview = await handleToolCall(
      engine,
      'code_traversal_cache_clear',
      { all_sources: true, dry_run: true },
      { sourceId: 'default', localSourceImplicit: true },
    );
    expect(allPreview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: null,
      all_sources: true,
    });

    const explicitPreview = await handleToolCall(
      engine,
      'code_traversal_cache_clear',
      { source_id: 'willow', dry_run: true },
      { sourceId: 'default', localSourceImplicit: true },
    );
    expect(explicitPreview).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: 'willow',
      all_sources: false,
    });

    // Production stdio MCP (remote: true) without explicitReadBinding must refuse empty params on both dryRun and live.
    for (const params of [{}, { dry_run: true }]) {
      const unboundStdio = await dispatchToolCall(
        engine,
        'code_traversal_cache_clear',
        params,
        { remote: true, transport: 'stdio', sourceId: 'default' },
      );
      expect(unboundStdio.isError).toBe(true);
      expect((JSON.parse(unboundStdio.content[0]!.text) as { code?: string }).code).toBe('invalid_params');
    }
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).not.toBeNull();

    // Production stdio MCP with explicitReadBinding honors the bound source and aligns all_sources dryRun to null.
    const boundOpts = {
      remote: true,
      transport: 'stdio' as const,
      sourceId: 'willow',
      explicitReadBinding: { sourceId: 'willow', via: 'GBRAIN_SOURCE' as const, sourceIds: ['willow'], optedOut: [] },
    };
    const boundAllPreview = await dispatchToolCall(engine, 'code_traversal_cache_clear', { all_sources: true, dry_run: true }, boundOpts);
    expect(boundAllPreview.isError).not.toBe(true);
    expect(JSON.parse(boundAllPreview.content[0]!.text)).toEqual({
      dry_run: true,
      action: 'code_traversal_cache_clear',
      source_id: null,
      all_sources: true,
    });

    const boundLive = await dispatchToolCall(engine, 'code_traversal_cache_clear', {}, boundOpts);
    expect(boundLive.isError).not.toBe(true);
    expect(JSON.parse(boundLive.content[0]!.text)).toEqual({
      deleted: 1,
      source_id: 'willow',
      all_sources: false,
    });
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'willow' }))).toBeNull();
    expect(await getCachedTraversal(engine, baseKey({ source_id: 'default' }))).not.toBeNull();
  });
});
