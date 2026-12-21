/**
 * DEFAULT-290115 / FALLBACK-289975 real-Postgres E2E proof:
 *   1. Fresh Postgres install (zero search.vector_bounded_fallback config row)
 *      activates bounded concurrent vector fallback admission and adaptive
 *      walk-pressure cooldown automatically on PostgresEngine.searchVector.
 *   2. Upgraded Postgres install (pre-existing legacy config rows, zero new
 *      manual flags, fresh PostgresEngine connection) activates automatically.
 *   3. Explicit opt-out (`search.vector_bounded_fallback = off`) cleanly
 *      restores unbounded legacy fallback without restart (both direct and
 *      under withRequestConfigSnapshot), and unset/on re-enables immediately.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withRequestConfigSnapshot } from '../../src/core/config-snapshot.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import {
  VECTOR_BOUNDED_FALLBACK_KEY,
  resolveVectorBoundedFallbackMode,
  vectorFallbackAdmissionFor,
  type VectorCascadeEvent,
} from '../../src/core/search/vector-pool.ts';
import { column, seedVectorWalkFixture, vec } from '../helpers/vector-index-walk-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('DEFAULT-290115 bounded vector fallback default-ON and opt-out (Postgres)', () => {
  let engine: PostgresEngine;
  let dbUrl: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, url: dbUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await seedVectorWalkFixture(engine);
  }, 120_000);

  afterAll(async () => {
    await close?.();
  });

  test('fresh no-config Postgres brain activates bounded admission and adaptive walk cooldown automatically', async () => {
    expect(await engine.getConfig(VECTOR_BOUNDED_FALLBACK_KEY)).toBeNull();
    expect(await resolveVectorBoundedFallbackMode(engine)).toBe('on');

    const admission = vectorFallbackAdmissionFor(engine);
    const events: VectorCascadeEvent[] = [];
    admission.onEvent = e => events.push(e);
    try {
      const warmHits = await engine.searchVector(vec(11), {
        limit: 10,
        embeddingColumn: column,
        excludePrivate: true,
        sourceIds: ['side'],
      });
      expect(warmHits.length).toBeGreaterThan(0);
      expect(events.some(e => e.kind === 'walk_ok')).toBe(true);
      expect(events.some(e => e.kind === 'walk_bypassed_pressure')).toBe(false);

      // Simulate walk I/O cancel overrun (elapsed 2,800 ms > 2,000 ms budget + 500 ms threshold)
      // on this no-config engine and prove real Postgres searchVector routes through bounded pool.
      events.length = 0;
      const recorded = admission.recordWalkTimeout(2_800, 2_000);
      expect(recorded).toEqual({ bypassArmed: true, overran: true });
      expect(admission.isWalkBypassActive()).toBe(true);

      const pressureHits = await engine.searchVector(vec(11), {
        limit: 10,
        embeddingColumn: column,
        excludePrivate: true,
        sourceIds: ['side'],
      });
      expect(pressureHits.length).toBeGreaterThan(0);
      expect(events.map(e => e.kind)).toContain('walk_bypassed_pressure');
      expect(events.map(e => e.kind)).toContain('pool_start');
      expect(events.map(e => e.kind)).toContain('pool_ok');
      expect(admission.snapshot().activePostTimeoutPool).toBe(0);
      expect(admission.snapshot().queuedPostTimeoutPool).toBe(0);
    } finally {
      admission.onEvent = undefined;
      admission.recordWalkSuccess();
    }
  }, 60_000);

  test('upgraded Postgres brain with legacy config rows and zero manual flags activates automatically on a fresh connection', async () => {
    await engine.setConfig('search.mode', 'balanced');
    await engine.unsetConfig(VECTOR_BOUNDED_FALLBACK_KEY);

    const upgraded = new PostgresEngine();
    await upgraded.connect({ engine: 'postgres', database_url: dbUrl });
    const events: VectorCascadeEvent[] = [];
    const admission = vectorFallbackAdmissionFor(upgraded);
    admission.onEvent = e => events.push(e);
    try {
      expect(await upgraded.getConfig(VECTOR_BOUNDED_FALLBACK_KEY)).toBeNull();
      expect(await resolveVectorBoundedFallbackMode(upgraded)).toBe('on');

      admission.recordWalkTimeout(2_750, 2_000);
      const hits = await upgraded.searchVector(vec(11), {
        limit: 10,
        embeddingColumn: column,
        excludePrivate: true,
        sourceIds: ['side'],
      });
      expect(hits.length).toBeGreaterThan(0);
      expect(events.map(e => e.kind)).toContain('walk_bypassed_pressure');
      expect(events.map(e => e.kind)).toContain('pool_start');
    } finally {
      admission.onEvent = undefined;
      admission.recordWalkSuccess();
      await upgraded.disconnect();
    }
  }, 60_000);

  test('explicit search.vector_bounded_fallback=off opts out cleanly (direct + request snapshot) and unset restores default-ON', async () => {
    const admission = vectorFallbackAdmissionFor(engine);
    const events: VectorCascadeEvent[] = [];
    admission.onEvent = e => events.push(e);
    try {
      await engine.setConfig(VECTOR_BOUNDED_FALLBACK_KEY, 'off');
      expect(await resolveVectorBoundedFallbackMode(engine)).toBe('off');

      // Even if pressure state had been armed before opt-out, searchVector must bypass cascade/admission entirely.
      admission.recordWalkTimeout(2_800, 2_000);
      const optOutHits = await engine.searchVector(vec(11), {
        limit: 10,
        embeddingColumn: column,
        excludePrivate: true,
        sourceIds: ['side'],
      });
      expect(optOutHits.length).toBeGreaterThan(0);
      expect(events).toEqual([]);

      // Also verify opt-out inside withRequestConfigSnapshot (MCP / gbrain serve hot path).
      const snapHits = await withRequestConfigSnapshot(engine, () =>
        engine.searchVector(vec(11), {
          limit: 10,
          embeddingColumn: column,
          excludePrivate: true,
          sourceIds: ['side'],
        }),
      );
      expect(snapHits.length).toBeGreaterThan(0);
      expect(events).toEqual([]);

      // Unsetting restores default-ON immediately on the same connection.
      await engine.unsetConfig(VECTOR_BOUNDED_FALLBACK_KEY);
      expect(await resolveVectorBoundedFallbackMode(engine)).toBe('on');
      const restoredHits = await engine.searchVector(vec(11), {
        limit: 10,
        embeddingColumn: column,
        excludePrivate: true,
        sourceIds: ['side'],
      });
      expect(restoredHits.length).toBeGreaterThan(0);
      expect(events.map(e => e.kind)).toContain('walk_bypassed_pressure');
    } finally {
      admission.onEvent = undefined;
      admission.recordWalkSuccess();
      await engine.unsetConfig(VECTOR_BOUNDED_FALLBACK_KEY).catch(() => {});
    }
  }, 60_000);
});
