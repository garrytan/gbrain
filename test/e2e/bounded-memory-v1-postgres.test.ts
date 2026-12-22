/**
 * RIGHT-MEMORY-285825 PR #2 — Docker Postgres 16 dual-store parity suite.
 * Mirrors test/memory-moment/bounded-memory-v1.test.ts against a live PG16
 * database to guarantee identical disabled-by-default parity, typed items,
 * observable coverage failures (stale_index + keyword_timeout), world-only
 * push ceilings, and byte-identical opaque_unknown zero-leak envelopes.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setupDB, teardownDB, hasDatabase } from './helpers.ts';
import { assembleTurnContext, assembleContextPack, TURN_CONTEXT_ENVELOPE } from '../../src/core/context/turn-context.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { __resetHotMemoryCacheForTests } from '../../src/core/facts/meta-hook.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import {
  BOUNDED_MEMORY_FLAG_KEY,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  __clearMemoryMomentHooksForTests,
  __resetBoundedMemoryFlagCacheForTests,
  makeOpaqueUnknownResponse,
  registerBoundedMemoryReceiptObserver,
  type BoundedMemoryReceiptEvent,
  type BoundedMemoryResponseV1,
} from '../../src/core/memory-moment/contract.ts';
import { boundedMemoryFieldForPackOp } from '../../src/core/context/context-pack-bounded.ts';
import { asOwner } from '../helpers/owner-tier.ts';

const skip = !hasDatabase();
const describeIfDB = skip ? describe.skip : describe;
const noop = { info: () => {}, warn: () => {}, error: () => {} };

let engine: BrainEngine;

beforeAll(async () => {
  if (skip) return;
  engine = await setupDB();
  await asOwner(engine, async (tx) => {
    await tx.putPage(
      'companies/acme-pg-example',
      {
        title: 'Acme PG Example',
        type: 'company',
        compiled_truth: 'Acme PG Example synthetic page.',
        frontmatter: { title: 'Acme PG Example', type: 'company', summary: 'Synthetic PG16 parity vendor.' },
      },
      { sourceId: 'default' },
    );
    await tx.insertFact(
      {
        fact: 'Acme PG Example uses weekly release cadence.',
        entity_slug: 'companies/acme-pg-example',
        source: 'PG16-SYNTH-1',
        visibility: 'world',
        embedding: null,
      } as never,
      { source_id: 'default' },
    );
    await tx.insertFact(
      {
        fact: 'Acme PG Example private margin is confidential.',
        entity_slug: 'companies/acme-pg-example',
        source: 'PG16-PRIVATE-1',
        visibility: 'private',
        embedding: null,
      } as never,
      { source_id: 'default' },
    );
    await tx.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision');
  });
});

afterAll(async () => {
  if (skip) return;
  await teardownDB();
});

beforeEach(async () => {
  if (skip) return;
  __resetBoundedMemoryFlagCacheForTests();
  __clearMemoryMomentHooksForTests();
  __resetHotMemoryCacheForTests();
  await engine.setConfig(BOUNDED_MEMORY_FLAG_KEY, 'false');
});

afterEach(() => {
  __resetBoundedMemoryFlagCacheForTests();
  __clearMemoryMomentHooksForTests();
});

describeIfDB('RIGHT-MEMORY-285825 PR #2 — bounded-memory-v1 on Postgres 16', () => {
  test('disabled by default parity on PG16', async () => {
    const turnRes = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'Check Acme PG Example' }],
      sessionId: randomUUID(),
    });
    expect('bounded_memory' in turnRes).toBe(false);

    const ctx: OperationContext = {
      engine,
      config: {} as GBrainConfig,
      logger: noop,
      dryRun: false,
      remote: true,
      sourceId: 'default',
      auth: { allowedSources: ['default'] } as OperationContext['auth'],
    } as OperationContext;
    const packRes = await operationsByName.context_pack.handler(ctx, {
      entities: ['Acme PG Example'],
      session_id: randomUUID(),
    }) as Record<string, unknown>;
    expect('bounded_memory' in packRes).toBe(false);
  });

  test('enabled PG16 turn_context + context_pack enforce world-only push ceiling and typed items', async () => {
    await engine.setConfig(BOUNDED_MEMORY_FLAG_KEY, 'true');
    __resetBoundedMemoryFlagCacheForTests();

    const turnRes = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'Check Acme PG Example' }],
      sessionId: randomUUID(),
    });
    const bm = turnRes.bounded_memory!;
    expect(bm.schema_version).toBe(BOUNDED_MEMORY_SCHEMA_VERSION);
    expect(bm.outcome).toBe('items');
    expect(bm.provenance_envelope).toBe(TURN_CONTEXT_ENVELOPE);
    expect(bm.access.visibility_ceiling).toBe('world');
    expect(bm.coverage.empty_means_never_told).toBe(false);
    expect(bm.items.every((i) => i.scope.visibility === 'world' && !i.claim.includes('confidential'))).toBe(true);

    const ctx: OperationContext = {
      engine,
      config: {} as GBrainConfig,
      logger: noop,
      dryRun: false,
      remote: true,
      sourceId: 'default',
      auth: { allowedSources: ['default'] } as OperationContext['auth'],
    } as OperationContext;
    const packRes = await operationsByName.context_pack.handler(ctx, {
      entities: ['Acme PG Example'],
      session_id: randomUUID(),
    }) as Record<string, unknown>;
    const packBm = packRes.bounded_memory as BoundedMemoryResponseV1;
    expect(packBm.schema_version).toBe(BOUNDED_MEMORY_SCHEMA_VERSION);
    expect(packBm.surface).toBe('context_pack_pull');
    expect(packBm.outcome).toBe('items');
    expect(packBm.items.every((i) => i.scope.visibility === 'world' && !i.claim.includes('confidential'))).toBe(true);
  });

  test('PG16 coverage failures (stale_index + keyword_timeout) and byte-identical opaque_unknown', async () => {
    await engine.setConfig(BOUNDED_MEMORY_FLAG_KEY, 'true');
    __resetBoundedMemoryFlagCacheForTests();

    const origKeyword = engine.searchKeyword.bind(engine);
    engine.searchKeyword = async () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    };
    try {
      const packRes = await assembleContextPack(engine, {
        sourceId: 'default',
        entities: ['missing-pg16-term-xyz'],
        fallbackToKeyword: true,
        sessionOnly: true,
        sessionId: randomUUID(),
        boundedMemory: {
          enabled: true,
          coverageSource: async () => [
            { code: 'stale_index', stage: 'projection_pending', reason: 'bounds_exceeded', observable: true, affects_completeness: true },
          ],
        },
      });
      expect(packRes.bounded_memory?.outcome).toBe('degraded_empty');
      expect(packRes.bounded_memory?.coverage.empty_means_never_told).toBe(false);
      expect(packRes.bounded_memory?.coverage.failures.map((f) => f.code)).toEqual(['keyword_timeout', 'stale_index']);
    } finally {
      engine.searchKeyword = origKeyword;
    }

    const unauthCtx: OperationContext = {
      engine,
      config: {} as GBrainConfig,
      logger: noop,
      dryRun: false,
      remote: true,
      sourceId: 'default',
      auth: { allowedSources: ['other-source'] } as OperationContext['auth'],
    } as OperationContext;
    const unauthField = await boundedMemoryFieldForPackOp(unauthCtx, {
      res: { text: '', pointers: [], factsCount: 0 },
      sourceId: 'default',
      allowedSources: ['default'],
      entities: ['Acme PG Example'],
      includePrivate: false,
      eligibility: { suppressFlagged: true },
      budgetTokens: null,
    });
    expect(JSON.stringify(unauthField.bounded_memory)).toBe(
      JSON.stringify(makeOpaqueUnknownResponse({ surface: 'context_pack_pull' })),
    );
  });

  test('PG16 COO Item #3 negative control: revoked private stays opaque_unknown under historical as_of + irrelevant silent + 4-way receipt stage distinction', async () => {
    await engine.setConfig(BOUNDED_MEMORY_FLAG_KEY, 'true');
    __resetBoundedMemoryFlagCacheForTests();

    const receipts: BoundedMemoryReceiptEvent[] = [];
    registerBoundedMemoryReceiptObserver((ev) => receipts.push(ev));

    const historicalAsOf = '2026-11-01T00:00:00Z';
    const revokedHistorical = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'Check Acme PG Example private margin' }],
      sessionOnly: true,
      sessionId: randomUUID(),
      boundedMemory: { enabled: true, unauthorized: true, asOf: historicalAsOf },
    });
    const nonexistentHistorical = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'Check Missing Entity' }],
      sessionOnly: true,
      sessionId: randomUUID(),
      boundedMemory: { enabled: true, unauthorized: true, asOf: historicalAsOf },
    });
    expect(revokedHistorical.bounded_memory?.outcome).toBe('opaque_unknown');
    expect(JSON.stringify(revokedHistorical.bounded_memory)).toBe(
      JSON.stringify(nonexistentHistorical.bounded_memory),
    );
    expect(JSON.stringify(revokedHistorical.bounded_memory)).not.toContain('confidential');
    expect(receipts.length).toBe(0);

    const silentRes = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'What is 3 * 7?' }],
      sessionOnly: true,
      sessionId: randomUUID(),
      boundedMemory: { enabled: true, asOf: historicalAsOf },
    });
    expect(silentRes.bounded_memory?.outcome).toBe('silent');
    expect(silentRes.bounded_memory?.silence_reason).toBe('no_authorized_candidates');
    expect(silentRes.bounded_memory?.items).toEqual([]);
    expect(silentRes.bounded_memory?.text_block).toBe('');
    expect(silentRes.bounded_memory?.coverage.empty_means_never_told).toBe(false);
    expect(receipts.length).toBe(1);
    expect(receipts[0]?.stage_boundary).toEqual({
      retrieved: true,
      surfaced: false,
      acted_upon: false,
      correctly_acted_upon: false,
    });
  });
});
