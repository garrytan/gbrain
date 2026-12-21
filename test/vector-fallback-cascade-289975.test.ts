import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import type { HybridSearchMeta, VectorPoolMeta } from '../src/core/types.ts';
import {
  VECTOR_BOUNDED_FALLBACK_KEY,
  VectorFallbackAdmission,
  configureVectorFallbackAdmission,
  createVectorCascadeState,
  invalidateVectorBoundedFallback,
  parseVectorBoundedFallback,
  resolveVectorBoundedFallbackMode,
  resolveVectorCascadeState,
  searchIndexWalk,
  searchVectorPool,
  vectorBoundedFallbackValueProblem,
  vectorFallbackAdmissionFor,
  type VectorCascadeEvent,
  type VectorPoolAttempt,
} from '../src/core/search/vector-pool.ts';

function makeRow(pageId: number, chunkId: number, score = 0.85, candidatePool = 250): Record<string, unknown> {
  return {
    slug: `pages/doc-${pageId}`,
    page_id: pageId,
    title: `Doc ${pageId}`,
    type: 'note',
    source_id: 'default',
    effective_date: null,
    effective_date_source: null,
    message_id: null,
    thread_id: null,
    source_subject: null,
    chunk_id: chunkId,
    chunk_index: 0,
    chunk_text: `body ${pageId}`,
    chunk_source: 'body',
    score,
    stale: false,
    candidate_pool: candidatePool,
    eligible_pool: candidatePool,
  };
}

function makeFakePgEngine(
  onAttempt: (attempt: VectorPoolAttempt) => Promise<Record<string, unknown>[]>,
  hasMoreResult = true,
  configRows: Record<string, string> = {},
): PostgresEngine {
  const engine = new PostgresEngine();
  const patch = engine as unknown as Record<string, unknown>;
  patch._pageTransaction = false;
  patch.vectorScope = async () => undefined;
  patch.vectorIterativeScanSupported = async () => true;
  patch.getConfig = async (key: string) => (Object.hasOwn(configRows, key) ? configRows[key]! : null);
  patch.getAllConfig = async () => ({ ...configRows });
  patch.runVectorAttempt = async (_statementFor: unknown, attempt: VectorPoolAttempt) => onAttempt(attempt);
  patch.withScopedReadTransaction = async (_sids: unknown, _sid: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({ unsafe: async () => [{ eligible: hasMoreResult ? 9999 : 0 }] });
  patch.engineSqlOn = () => ({ executeRaw: async () => [] });
  return engine;
}

const Q = Float32Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0));
const timeout57014 = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('FALLBACK-289975: bounded vector fallback admission, walk cooldown, and shared deadline', () => {
  test('c=4 timed-out ANN walks bound concurrent fallbacks to <=1, arm walk-pressure cooldown on burst, block post-timeout exact scans, and stamp explicit degraded coverage when underfilled', async () => {
    let activeFallbacks = 0;
    let peakFallbacks = 0;
    let poolFallbackStarts = 0;
    let exactFallbackStarts = 0;
    let walkStarts = 0;

    const engine = makeFakePgEngine(async (attempt) => {
      if (attempt.indexWalk) {
        walkStarts++;
        await delay(50);
        throw timeout57014();
      }
      activeFallbacks++;
      peakFallbacks = Math.max(peakFallbacks, activeFallbacks);
      try {
        if (attempt.exact) {
          exactFallbackStarts++;
          await delay(60);
          return [makeRow(99, 990)];
        }
        poolFallbackStarts++;
        await delay(60);
        return [makeRow(1, 10), makeRow(2, 20)];
      } finally {
        activeFallbacks--;
      }
    });

    const metas: Array<VectorPoolMeta | undefined> = [undefined, undefined, undefined, undefined];
    const results = await Promise.all(
      [0, 1, 2, 3].map(i =>
        engine.searchVector(Q, {
          limit: 10,
          onVectorPoolMeta: m => { metas[i] = m; },
        }),
      ),
    );

    expect(walkStarts).toBe(4);
    expect(peakFallbacks).toBe(1);
    expect(poolFallbackStarts).toBe(4);
    expect(results.every(r => r.length === 2)).toBe(true);
    expect(exactFallbackStarts).toBe(0);
    for (let i = 0; i < 4; i++) {
      expect(metas[i]?.underfilled).toBe(true);
      expect(metas[i]?.incomplete).toBe(true);
      expect(metas[i]?.reason).toBe('deadline');
    }
    const snap = vectorFallbackAdmissionFor(engine).snapshot();
    expect(snap).toEqual({
      activePostTimeoutPool: 0,
      queuedPostTimeoutPool: 0,
      activeExact: 0,
      queuedExact: 0,
      walkBypassActive: true,
    });

    // Next query during cooldown skips the doomed speculative walk and goes straight to pool (serialized, at most 1 escalation)
    const walkStartsBefore = walkStarts;
    await engine.searchVector(Q, { limit: 10 });
    expect(walkStarts).toBe(walkStartsBefore);
    expect(poolFallbackStarts).toBeGreaterThanOrEqual(5);
    expect(poolFallbackStarts).toBeLessThanOrEqual(6);
  });

  test('walk-pressure cooldown triggers on cancel overrun (> budget + threshold), bypasses concurrent doomed walks, and self-heals via a single probe when walks recover', async () => {
    const admission = new VectorFallbackAdmission({
      walkBypassCooldownMs: 60,
      walkOverrunThresholdMs: 30,
      walkTimeoutBurstCount: 2,
    });
    const stmt = { indexWalkSql: 'SELECT 1', scopeScanSql: undefined, innerLimit: 250, indexWalkOverfetch: 2 };
    const events: VectorCascadeEvent[] = [];

    // Single isolated timeout WITHOUT overrun does NOT arm cooldown
    const t0 = performance.now();
    expect(admission.recordWalkTimeout(1_950, 2_000, t0)).toEqual({ bypassArmed: false, overran: false });
    expect(admission.isWalkBypassActive(t0 + 5)).toBe(false);

    // Timeout WITH cancel overrun arms cooldown immediately
    expect(admission.recordWalkTimeout(2_100, 2_000, performance.now())).toEqual({ bypassArmed: true, overran: true });
    expect(admission.isWalkBypassActive()).toBe(true);

    // During cooldown, searchIndexWalk skips indexWalkSql cleanly
    const c1 = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission, onEvent: e => events.push(e) });
    let walkCalls = 0;
    const bypassed = await searchIndexWalk(stmt, 10, async () => {
      walkCalls++;
      return { rows: Array.from({ length: 10 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 250 };
    }, c1);
    expect(bypassed).toBeNull();
    expect(c1.walkBypassed).toBe(true);
    expect(walkCalls).toBe(0);
    expect(events.map(e => e.kind)).toContain('walk_bypassed_pressure');

    // Wait for cooldown expiry; fire 2 concurrent queries -> only ONE probes indexWalkSql, peer bypasses, and probe success clears cooldown
    await delay(75);
    let probeWalkCalls = 0;
    const probeResults = await Promise.all([0, 1].map(() => {
      const c = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission });
      return searchIndexWalk(stmt, 10, async () => {
        probeWalkCalls++;
        await delay(30);
        return { rows: Array.from({ length: 10 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 250 };
      }, c);
    }));
    expect(probeWalkCalls).toBe(1);
    expect(probeResults.filter(r => r !== null)).toHaveLength(1);
    expect(probeResults.filter(r => r === null)).toHaveLength(1);
    expect(admission.isWalkBypassActive()).toBe(false);
  });

  test('sustained fallback stall sheds queued waiters at maxQueueWaitMs and overflows past maxQueueDepth immediately while preserving partial rows and emitting degraded metadata', async () => {
    const admission = new VectorFallbackAdmission({
      maxPostTimeoutPool: 1,
      maxQueueDepth: 2,
      maxQueueWaitMs: 80,
      minExecutionMs: 50,
    });
    const events: Array<{ idx: number; event: VectorCascadeEvent }> = [];
    let activePool = 0;
    let peakPool = 0;
    const owner = {};

    const runOne = async (idx: number) => {
      const cascade = createVectorCascadeState(owner, {
        totalBudgetMs: 4_000,
        admission,
        onEvent: event => events.push({ idx, event }),
      });
      cascade.walkTimedOut = true;
      cascade.partialRows = [makeRow(idx + 1, (idx + 1) * 10)];
      cascade.partialCandidatePool = 1;
      let meta: VectorPoolMeta | undefined;
      const rows = await searchVectorPool(
        10, 250, true, true, 'postgres',
        async () => {
          activePool++;
          peakPool = Math.max(peakPool, activePool);
          try {
            await delay(220);
            return { rows: Array.from({ length: 10 }, (_, i) => makeRow(100 + i, 1000 + i)), candidatePool: 10 };
          } finally {
            activePool--;
          }
        },
        async () => true,
        m => { meta = m; },
        true,
        cascade,
      );
      return { rows, meta };
    };

    const settled = await Promise.all([0, 1, 2, 3, 4].map(runOne));
    expect(peakPool).toBe(1);
    expect(settled[0]!.rows).toHaveLength(10);
    expect(settled[0]!.meta).toBeUndefined();

    const sheds = events.filter(e => e.event.kind === 'pool_admission_shed');
    expect(sheds).toHaveLength(4);
    const reasons = sheds.map(s => (s.event as Extract<VectorCascadeEvent, { kind: 'pool_admission_shed' }>).shedReason).sort();
    expect(reasons).toEqual(['queue_full', 'queue_full', 'queue_timeout', 'queue_timeout']);

    for (let i = 1; i < 5; i++) {
      expect(settled[i]!.rows.map(r => r.page_id)).toEqual([i + 1]);
      expect(settled[i]!.meta).toMatchObject({ underfilled: true, incomplete: true, reason: 'deadline', exactFallback: false });
    }
    expect(admission.snapshot()).toEqual({
      activePostTimeoutPool: 0, queuedPostTimeoutPool: 0, activeExact: 0, queuedExact: 0, walkBypassActive: false,
    });
  });

  test('caller AbortSignal cancels a queued fallback waiter immediately without swallowing AbortError or leaking slots', async () => {
    const admission = new VectorFallbackAdmission({ maxPostTimeoutPool: 1, maxQueueDepth: 2, maxQueueWaitMs: 2_000, minExecutionMs: 50 });
    const releaseFirst = admission.tryAcquirePostTimeoutPool();
    expect(releaseFirst).not.toBeNull();
    const ac = new AbortController();
    const cascade = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission });
    cascade.walkTimedOut = true;

    const p = withRequestSignal(ac.signal, () =>
      searchVectorPool(
        10, 250, true, true, 'postgres',
        async () => ({ rows: [], candidatePool: 0 }),
        async () => false,
        undefined,
        true,
        cascade,
      ),
    );
    await delay(25);
    expect(admission.snapshot().queuedPostTimeoutPool).toBe(1);
    ac.abort(new DOMException('caller cancelled', 'AbortError'));
    await expect(p).rejects.toThrow('caller cancelled');
    expect(admission.snapshot().queuedPostTimeoutPool).toBe(0);
    releaseFirst?.();
    expect(admission.snapshot()).toEqual({
      activePostTimeoutPool: 0, queuedPostTimeoutPool: 0, activeExact: 0, queuedExact: 0, walkBypassActive: false,
    });
  });

  test('shared deadline bounds speculative walk/scope attempts while post-walk serialized pool receives fresh execution budget even without queueing (GBRA-1876 Path 2)', async () => {
    const scopeRem: number[] = [];
    const cascade = createVectorCascadeState({}, { totalBudgetMs: 1_000 });
    await searchIndexWalk(
      { indexWalkSql: 'SELECT 1', scopeScanSql: 'SELECT 2', innerLimit: 250, indexWalkOverfetch: 2 },
      10,
      async (attempt) => {
        if (attempt.indexWalk) {
          await delay(220);
          throw timeout57014();
        }
        scopeRem.push(attempt.remainingMs);
        throw timeout57014();
      },
      cascade,
    );
    // Speculative scopeScanSql saw elapsed walk time deducted from the shared 1,000 ms deadline.
    expect(scopeRem).toHaveLength(1);
    expect(scopeRem[0]!).toBeLessThanOrEqual(820);

    // Post-walk pool scan (even with poolQueueWaitMs === 0) gets a fresh pool execution budget (~8,000 ms) so
    // non-queued slow fallback scans do not hit 57014 on leftover walk budget (GBRA-1876 Addendum B Path 2).
    let observedPoolRemainingMs = -1;
    const engine = makeFakePgEngine(async (attempt) => {
      if (attempt.indexWalk) {
        await delay(250);
        throw timeout57014();
      }
      if (observedPoolRemainingMs < 0) observedPoolRemainingMs = attempt.remainingMs;
      return Array.from({ length: 10 }, (_, idx) => makeRow(idx + 1, (idx + 1) * 10));
    });

    const rows = await engine.searchVector(Q, { limit: 10 });
    expect(rows).toHaveLength(10);
    expect(observedPoolRemainingMs).toBeGreaterThanOrEqual(7_500);
  });

  test('partial rows gathered before a walk escalation timeout are preserved with explicit degraded coverage when fallback fails', async () => {
    let walkCalls = 0;
    const engine = makeFakePgEngine(async (attempt) => {
      if (attempt.indexWalk) {
        walkCalls++;
        if (walkCalls === 1) return [makeRow(1, 10), makeRow(2, 20), makeRow(3, 30)];
        await delay(40);
        throw timeout57014();
      }
      throw timeout57014();
    });

    let meta: VectorPoolMeta | undefined;
    const rows = await engine.searchVector(Q, {
      limit: 10,
      onVectorPoolMeta: m => { meta = m; },
    });
    expect(rows.map(r => r.page_id)).toEqual([1, 2, 3]);
    expect(meta?.underfilled).toBe(true);
    expect(meta?.incomplete).toBe(true);
    expect(meta?.reason).toBe('deadline');
  });

  test('non-timeout selective exactSql remains enabled (no blanket disable), serializes to <=1, and preserves HNSW partial rows on wait-cap shed', async () => {
    const admission = new VectorFallbackAdmission({ maxExact: 1, maxQueueDepth: 2, maxQueueWaitMs: 60, minExecutionMs: 50 });
    let activeExact = 0;
    let peakExact = 0;
    let exactStarts = 0;
    const owner = {};

    const runOne = async () => {
      const cascade = createVectorCascadeState(owner, { totalBudgetMs: 8_000, admission });
      let meta: VectorPoolMeta | undefined;
      const rows = await searchVectorPool(
        10, 250, true, true, 'postgres',
        async (attempt) => {
          if (attempt.exact) {
            activeExact++;
            peakExact = Math.max(peakExact, activeExact);
            exactStarts++;
            try {
              await delay(150);
              return { rows: Array.from({ length: 10 }, (_, i) => makeRow(100 + i, 1000 + i)), candidatePool: 10, exhausted: true };
            } finally {
              activeExact--;
            }
          }
          return { rows: [makeRow(1, 10, 0.8, 2), makeRow(2, 20, 0.7, 2)], candidatePool: 2 };
        },
        async () => true,
        m => { meta = m; },
        true,
        cascade,
      );
      return { rows, meta };
    };

    const settled = await Promise.all([0, 1, 2, 3].map(runOne));
    expect(exactStarts).toBe(1);
    expect(peakExact).toBe(1);
    expect(settled.filter(s => s.rows.length === 10)).toHaveLength(1);
    const shed = settled.filter(s => s.rows.length < 10);
    expect(shed).toHaveLength(3);
    for (const s of shed) {
      expect(s.rows.map(r => r.page_id)).toEqual([1, 2]);
      expect(s.meta).toMatchObject({ underfilled: true, incomplete: true, reason: 'deadline', exactFallback: false });
    }
    expect(admission.snapshot()).toEqual({
      activePostTimeoutPool: 0, queuedPostTimeoutPool: 0, activeExact: 0, queuedExact: 0, walkBypassActive: false,
    });
  });

  test('non-57014 pool error releases slot cleanly; txEngine inherits parent admission while distinct PostgresEngine instances stay isolated', async () => {
    const engineA = makeFakePgEngine(async (attempt) => {
      if (attempt.indexWalk) throw timeout57014();
      throw Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' });
    });
    await expect(engineA.searchVector(Q, { limit: 10 })).rejects.toThrow('connection terminated unexpectedly');
    expect(vectorFallbackAdmissionFor(engineA).snapshot()).toEqual({
      activePostTimeoutPool: 0, queuedPostTimeoutPool: 0, activeExact: 0, queuedExact: 0, walkBypassActive: false,
    });

    const txEngineA = Object.create(engineA) as PostgresEngine;
    expect(vectorFallbackAdmissionFor(txEngineA)).toBe(vectorFallbackAdmissionFor(engineA));

    const engineB = makeFakePgEngine(async (attempt) => {
      if (attempt.indexWalk) throw timeout57014();
      return Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10));
    });
    expect(vectorFallbackAdmissionFor(engineB)).not.toBe(vectorFallbackAdmissionFor(engineA));

    const releaseA = vectorFallbackAdmissionFor(engineA).tryAcquirePostTimeoutPool();
    expect(releaseA).not.toBeNull();
    try {
      const rowsB = await engineB.searchVector(Q, { limit: 5 });
      expect(rowsB).toHaveLength(5);
    } finally {
      releaseA?.();
    }
  });

  test('walk overrun past shared deadline still runs serialized pool with fresh budget (GBRA-1876 Path 3), while aborted caller skips pool immediately', async () => {
    const events: VectorCascadeEvent[] = [];
    const cascade = createVectorCascadeState({}, { totalBudgetMs: 80, onEvent: e => events.push(e) });
    const stmt = { indexWalkSql: 'SELECT 1', scopeScanSql: undefined, innerLimit: 250, indexWalkOverfetch: 2 };
    const walked = await searchIndexWalk(stmt, 10, async () => {
      await delay(110);
      throw timeout57014();
    }, cascade);
    expect(walked).toBeNull();
    expect(cascade.walkTimedOut).toBe(true);

    let seenPoolRemainingMs = 0;
    const rows = await searchVectorPool(
      10, 250, true, true, 'postgres',
      async (attempt) => {
        seenPoolRemainingMs = attempt.remainingMs;
        return { rows: Array.from({ length: 10 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 250 };
      },
      async () => false,
      undefined,
      true,
      cascade,
    );
    expect(rows).toHaveLength(10);
    expect(seenPoolRemainingMs).toBeGreaterThanOrEqual(50);
    expect(events.map(e => e.kind)).toContain('walk_timeout');
    expect(events.map(e => e.kind)).toContain('pool_ok');

    // If caller signal already aborted, serialized pool admission throws AbortError without running the scan.
    const ac = new AbortController();
    ac.abort(new DOMException('caller timed out', 'AbortError'));
    let abortedPoolRan = false;
    await expect(withRequestSignal(ac.signal, () => searchVectorPool(
      10, 250, true, true, 'postgres',
      async () => { abortedPoolRan = true; return { rows: [], candidatePool: 0 }; },
      async () => false,
      undefined,
      true,
      cascade,
    ))).rejects.toThrow('caller timed out');
    expect(abortedPoolRan).toBe(false);
  });

  describe('hybridSearch degraded disclosure integration', () => {
    let pglite: PGLiteEngine;

    beforeAll(async () => {
      pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      await pglite.setConfig('search.reranker.enabled', 'false');
      await importFromContent(
        pglite, 'notes/cascade-alpha',
        '---\ntitle: Cascade Alpha\ntype: note\n---\n\nCascade alpha fallback evidence note.',
        { noEmbed: true, sourceId: 'default' },
      );
    }, 60_000);

    afterAll(async () => {
      await pglite?.disconnect();
    });

    test('hybridSearch preserves lexical hits and partial vector rows and explicitly discloses degraded coverage + vector_pool_underfilled on both empty and partial shed', async () => {
      const original = pglite.searchVector;
      try {
        pglite.searchVector = async (_emb, opts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true, incomplete: true, reason: 'deadline',
            escalations: 0, innerLimit: 250, candidatePool: 0, exactFallback: false,
          });
          return [];
        };
        let metaEmpty: HybridSearchMeta | undefined;
        const rowsEmpty = await hybridSearch(pglite, 'cascade alpha fallback', {
          expansion: false,
          queryEmbedFn: () => Float32Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
          onMeta: m => { metaEmpty = m; },
        });
        expect(rowsEmpty.map(r => r.slug)).toContain('notes/cascade-alpha');
        expect(metaEmpty?.vector_enabled).toBe(false);
        expect(metaEmpty?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
        expect(metaEmpty?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
        expect(metaEmpty?.vector_pool_underfilled).toMatchObject({ incomplete: true, reason: 'deadline', exactFallback: false });

        const partialRow = rowsEmpty[0]!;
        pglite.searchVector = async (_emb, opts) => {
          opts?.onVectorPoolMeta?.({
            underfilled: true, incomplete: true, reason: 'deadline',
            escalations: 0, innerLimit: 250, candidatePool: 250, exactFallback: false,
          });
          return [partialRow];
        };
        let metaPartial: HybridSearchMeta | undefined;
        const rowsPartial = await hybridSearch(pglite, 'cascade alpha fallback', {
          expansion: false,
          queryEmbedFn: () => Float32Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
          onMeta: m => { metaPartial = m; },
        });
        expect(rowsPartial.map(r => r.slug)).toContain('notes/cascade-alpha');
        expect(metaPartial?.vector_enabled).toBe(true);
        expect(metaPartial?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
        expect(metaPartial?.vector_pool_underfilled).toMatchObject({ incomplete: true, reason: 'deadline', exactFallback: false });
      } finally {
        pglite.searchVector = original;
      }
    }, 60_000);
  });

  describe('DEFAULT-290115 default-ON activation (fresh + upgraded) and explicit opt-out', () => {
    test('parseVectorBoundedFallback and validator accept on/off and refuse invalid values', () => {
      expect(parseVectorBoundedFallback(undefined)).toBeUndefined();
      expect(parseVectorBoundedFallback(null)).toBeUndefined();
      expect(parseVectorBoundedFallback('')).toBeUndefined();
      expect(parseVectorBoundedFallback('on')).toBe('on');
      expect(parseVectorBoundedFallback('OFF')).toBe('off');
      expect(parseVectorBoundedFallback('  On  ')).toBe('on');
      expect(parseVectorBoundedFallback('true')).toBeUndefined();
      expect(parseVectorBoundedFallback('maybe')).toBeUndefined();
      expect(vectorBoundedFallbackValueProblem('on')).toBeNull();
      expect(vectorBoundedFallbackValueProblem('off')).toBeNull();
      expect(vectorBoundedFallbackValueProblem('maybe')).toContain("must be 'on' or 'off'");
    });

    test('fresh and upgraded no-config Postgres installs activate bounded admission and adaptive cooldown automatically', async () => {
      for (const configRows of [
        {},
        { 'search.mode': 'balanced', embedding_model: 'openai:text-embedding-3-small' },
      ] as Record<string, string>[]) {
        let activePool = 0;
        let peakPool = 0;
        const events: VectorCascadeEvent[] = [];
        const engine = makeFakePgEngine(async (attempt) => {
          if (attempt.indexWalk) throw timeout57014();
          activePool++;
          peakPool = Math.max(peakPool, activePool);
          try {
            await delay(30);
            return Array.from({ length: 10 }, (_, i) => makeRow(i + 1, (i + 1) * 10));
          } finally {
            activePool--;
          }
        }, true, configRows);
        vectorFallbackAdmissionFor(engine).onEvent = e => events.push(e);

        expect(await resolveVectorBoundedFallbackMode(engine)).toBe('on');
        expect(await resolveVectorCascadeState(engine)).toBeDefined();

        const settled = await Promise.all([0, 1, 2, 3].map(() => engine.searchVector(Q, { limit: 10 })));
        expect(settled.every(r => r.length === 10)).toBe(true);
        expect(peakPool).toBe(1);
        expect(events.some(e => e.kind === 'walk_timeout' && e.bypassArmed)).toBe(true);
        expect(vectorFallbackAdmissionFor(engine).isWalkBypassActive()).toBe(true);

        const bypassed = await engine.searchVector(Q, { limit: 10 });
        expect(bypassed).toHaveLength(10);
        expect(events.some(e => e.kind === 'walk_bypassed_pressure')).toBe(true);
      }
    });

    test('explicit search.vector_bounded_fallback=off opts out cleanly (direct and request snapshot) and re-enables immediately', async () => {
      const configRows: Record<string, string> = { [VECTOR_BOUNDED_FALLBACK_KEY]: 'off' };
      let activePool = 0;
      let peakPool = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const events: VectorCascadeEvent[] = [];

      const engine = makeFakePgEngine(async (attempt) => {
        if (attempt.indexWalk) throw timeout57014();
        activePool++;
        peakPool = Math.max(peakPool, activePool);
        if (activePool === 2) releaseBarrier();
        try {
          await Promise.race([barrier, delay(200)]);
          return Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10));
        } finally {
          activePool--;
        }
      }, true, configRows);
      vectorFallbackAdmissionFor(engine).onEvent = e => events.push(e);

      expect(await resolveVectorBoundedFallbackMode(engine)).toBe('off');
      expect(await resolveVectorCascadeState(engine)).toBeUndefined();

      // Opted-out concurrent post-timeout fallbacks run unbounded (peakPool >= 2) and emit zero cascade admission events.
      const optedOut = await Promise.all([
        engine.searchVector(Q, { limit: 5 }),
        engine.searchVector(Q, { limit: 5 }),
      ]);
      expect(optedOut.every(r => r.length === 5)).toBe(true);
      expect(peakPool).toBe(2);
      expect(events).toEqual([]);

      // Request snapshot override takes effect immediately without DB re-read.
      const snapMode = await withRequestConfigSnapshot(
        engine,
        () => resolveVectorBoundedFallbackMode(engine),
        { [VECTOR_BOUNDED_FALLBACK_KEY]: 'on' },
      );
      expect(snapMode).toBe('on');

      // Re-enabling via unset + invalidation immediately restores default-ON bounded admission.
      delete configRows[VECTOR_BOUNDED_FALLBACK_KEY];
      invalidateVectorBoundedFallback(engine);
      expect(await resolveVectorBoundedFallbackMode(engine)).toBe('on');

      peakPool = 0;
      const reEnabled = await Promise.all([
        engine.searchVector(Q, { limit: 5 }),
        engine.searchVector(Q, { limit: 5 }),
      ]);
      expect(reEnabled.every(r => r.length === 5)).toBe(true);
      expect(peakPool).toBe(1);
      expect(events.some(e => e.kind === 'walk_timeout' && e.bypassArmed)).toBe(true);
    });

    test('AUTOPLAN-290144 no-deadline-only user config invariant: only the coupled on/off switch exists in KNOWN_CONFIG_KEYS', () => {
      const vectorFallbackKeys = KNOWN_CONFIG_KEYS.filter(k =>
        k.startsWith('search.vector_bounded') || k.includes('vector_deadline') || k.includes('walk_cooldown') || k.includes('walk_bypass'),
      );
      expect(vectorFallbackKeys).toEqual([VECTOR_BOUNDED_FALLBACK_KEY]);
      // No config value can enable deadline-only; anything other than on/off is refused by validation.
      expect(vectorBoundedFallbackValueProblem('deadline_only')).not.toBeNull();
      expect(vectorBoundedFallbackValueProblem('cooldown_only')).not.toBeNull();
      expect(vectorBoundedFallbackValueProblem('admission_only')).not.toBeNull();
    });

    test('AUTOPLAN-290144 scopeScanSql still executes during active walk-pressure cooldown (selective queries never starved)', async () => {
      const admission = new VectorFallbackAdmission({ walkBypassCooldownMs: 15_000 });
      admission.recordWalkTimeout(2_800, 2_000);
      expect(admission.isWalkBypassActive()).toBe(true);

      const events: VectorCascadeEvent[] = [];
      const cascade = createVectorCascadeState({}, { admission, onEvent: e => events.push(e) });
      const stmt = {
        indexWalkSql: 'SELECT 1 /* walk */',
        scopeScanSql: 'SELECT 1 /* scope */',
        innerLimit: 250,
        indexWalkOverfetch: 2,
      };
      const attempts: VectorPoolAttempt[] = [];
      const rows = await searchIndexWalk(stmt, 5, async attempt => {
        attempts.push(attempt);
        return { rows: Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 5 };
      }, cascade);
      expect(rows).toHaveLength(5);
      expect(attempts.map(a => ({ walk: !!a.indexWalk, scope: !!a.scopeScan }))).toEqual([{ walk: false, scope: true }]);
      expect(events.map(e => e.kind)).toContain('walk_bypassed_pressure');
      expect(events.map(e => e.kind)).toContain('scope_ok');
    });

    test('AUTOPLAN-290144 ablation seam cleanly separates admission-only vs cooldown-only', async () => {
      // Admission-only: walkBypassCooldownMs=0, maxPostTimeoutPool=1 -> peakPool=1, cooldown never arms.
      let peakAdm = 0;
      let activeAdm = 0;
      const engAdm = makeFakePgEngine(async (attempt) => {
        if (attempt.indexWalk) throw timeout57014();
        activeAdm++;
        peakAdm = Math.max(peakAdm, activeAdm);
        try {
          await delay(25);
          return Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10));
        } finally {
          activeAdm--;
        }
      });
      configureVectorFallbackAdmission(engAdm, { walkBypassCooldownMs: 0 });
      await Promise.all([engAdm.searchVector(Q, { limit: 5 }), engAdm.searchVector(Q, { limit: 5 })]);
      expect(peakAdm).toBe(1);
      expect(vectorFallbackAdmissionFor(engAdm).isWalkBypassActive()).toBe(false);

      // Cooldown-only: maxPostTimeoutPool=64, default cooldown -> walkBypass arms, pool concurrency is unbounded.
      let peakCool = 0;
      let activeCool = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const engCool = makeFakePgEngine(async (attempt) => {
        if (attempt.indexWalk) throw timeout57014();
        activeCool++;
        peakCool = Math.max(peakCool, activeCool);
        if (activeCool === 2) releaseBarrier();
        try {
          await Promise.race([barrier, delay(200)]);
          return Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10));
        } finally {
          activeCool--;
        }
      });
      configureVectorFallbackAdmission(engCool, { maxPostTimeoutPool: 64, maxExact: 64 });
      await Promise.all([engCool.searchVector(Q, { limit: 5 }), engCool.searchVector(Q, { limit: 5 })]);
      expect(vectorFallbackAdmissionFor(engCool).isWalkBypassActive()).toBe(true);
      expect(peakCool).toBe(2);
    });

    test('GBRA-1876 queue-wait admission and fresh pool budget prevent c=4 slow serialized scans from shedding or starving (Paths 1-3)', async () => {
      const admission = new VectorFallbackAdmission({
        maxPostTimeoutPool: 1,
        maxQueueDepth: 8,
        maxQueueWaitMs: 1_500,
        minExecutionMs: 20,
        walkBypassCooldownMs: 15_000,
      });
      admission.recordWalkTimeout(2_800, 2_000);
      const observedRemainingMs: number[] = [];
      let peakPool = 0;
      let activePool = 0;

      const runOne = async () => {
        // totalBudgetMs = 200 ms, each scan takes 80 ms: waiter 4 waits ~240 ms (> totalBudgetMs!),
        // proving freshExecutionBudget queue wait (up to maxQueueWaitMs) does NOT shed waiter 4 at totalBudgetMs - minExecutionMs,
        // and every request gets a fresh ~200 ms pool execution budget once admitted.
        const cascade = createVectorCascadeState({}, { totalBudgetMs: 200, admission });
        cascade.walkBypassed = true;
        return searchVectorPool(
          5, 250, true, true, 'postgres',
          async (attempt) => {
            observedRemainingMs.push(attempt.remainingMs);
            activePool++;
            peakPool = Math.max(peakPool, activePool);
            try {
              await delay(80);
              return { rows: Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 250 };
            } finally {
              activePool--;
            }
          },
          async () => false,
          undefined,
          true,
          cascade,
        );
      };

      const settled = await Promise.all([0, 1, 2, 3].map(runOne));
      expect(peakPool).toBe(1);
      expect(settled.every(r => r.length === 5)).toBe(true);
      for (const rem of observedRemainingMs) {
        expect(rem).toBeGreaterThanOrEqual(160);
      }
    });

    test('Opus 5.5 Finding 1: isolated non-overrun walk 57014 preserves pool widening and selective exactSql, while real walk pressure blocks exactSql', async () => {
      // 1. Single isolated non-overrun walk timeout on a healthy engine (no overrun, no burst, cooldown inactive):
      const callsIsolated: string[] = [];
      const engHealthy = makeFakePgEngine(async (attempt) => {
        if (attempt.indexWalk) throw timeout57014();
        if (attempt.exact) {
          callsIsolated.push('exact');
          return Array.from({ length: 10 }, (_, i) => makeRow(100 + i, 1000 + i));
        }
        callsIsolated.push(`pool:${attempt.innerLimit}`);
        return [makeRow(1, 10, 0.9, attempt.innerLimit)];
      }, true);
      const isolatedRows = await engHealthy.searchVector(Q, { limit: 10 });
      expect(isolatedRows).toHaveLength(10);
      expect(callsIsolated).toContain('exact');
      expect(callsIsolated.filter(c => c.startsWith('pool:')).length).toBeGreaterThan(1);

      // 2. Once real walk pressure is armed (cancel overrun > budget + 500 ms), exactSql is blocked and widening stops.
      const callsPressure: string[] = [];
      const engPressure = makeFakePgEngine(async (attempt) => {
        if (attempt.indexWalk) throw timeout57014();
        if (attempt.exact) {
          callsPressure.push('exact');
          return Array.from({ length: 10 }, (_, i) => makeRow(100 + i, 1000 + i));
        }
        callsPressure.push(`pool:${attempt.innerLimit}`);
        return [makeRow(1, 10, 0.9, attempt.innerLimit)];
      }, true);
      vectorFallbackAdmissionFor(engPressure).recordWalkTimeout(2_800, 2_000);
      const pressureRows = await engPressure.searchVector(Q, { limit: 10 });
      expect(pressureRows).toHaveLength(1);
      expect(callsPressure).not.toContain('exact');
    });

    test('Pass 2 regressions: walkOverran floor, walkBypassed skips hasMoreSql, scope_timeout preserves exactSql, tx RYOW + invalidation epoch', async () => {
      // 1. walkOverran grants post-overrun recovery floor even when baseDeadline already expired.
      const admOverrun = new VectorFallbackAdmission();
      const overrunCascade = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission: admOverrun });
      (overrunCascade as { deadline: number }).deadline = performance.now() - 50;
      overrunCascade.walkTimedOut = true;
      overrunCascade.walkOverran = true;
      let seenOverrunBudget = 0;
      const overrunRows = await searchVectorPool(
        5, 250, true, true, 'postgres',
        async (attempt) => {
          seenOverrunBudget = attempt.remainingMs;
          return { rows: Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 250 };
        },
        async () => false,
        undefined,
        true,
        overrunCascade,
      );
      expect(overrunRows).toHaveLength(5);
      expect(seenOverrunBudget).toBeGreaterThanOrEqual(7_500);

      // 2. walkBypassed with short candidatePool skips hasMoreSql instead of running an unbounded scan while holding the slot.
      const bypassCascade = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission: new VectorFallbackAdmission() });
      bypassCascade.walkBypassed = true;
      let hasMoreCalls = 0;
      let bypassMeta: VectorPoolMeta | undefined;
      await searchVectorPool(
        10, 250, true, true, 'postgres',
        async () => ({ rows: [makeRow(1, 10, 0.9, 2)], candidatePool: 2 }),
        async () => { hasMoreCalls++; return true; },
        m => { bypassMeta = m; },
        true,
        bypassCascade,
      );
      expect(hasMoreCalls).toBe(0);
      expect(bypassMeta).toMatchObject({ underfilled: true, incomplete: true, reason: 'deadline', exactFallback: false });

      // 3. scope_timeout does NOT set walkTimedOut, so small-scope selective exactSql remains enabled.
      const scopeCascade = createVectorCascadeState({}, { totalBudgetMs: 8_000, admission: new VectorFallbackAdmission() });
      const walkedScope = await searchIndexWalk(
        { indexWalkSql: undefined, scopeScanSql: 'SELECT 1', innerLimit: 250, indexWalkOverfetch: 2 },
        5,
        async () => { throw timeout57014(); },
        scopeCascade,
      );
      expect(walkedScope).toBeNull();
      expect(scopeCascade.walkTimedOut).toBe(false);
      let exactRanAfterScopeTimeout = false;
      const scopeExactRows = await searchVectorPool(
        5, 250, true, true, 'postgres',
        async (attempt) => {
          if (attempt.exact) {
            exactRanAfterScopeTimeout = true;
            return { rows: Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), candidatePool: 5, exhausted: true };
          }
          return { rows: [makeRow(1, 10, 0.9, 1)], candidatePool: 1 };
        },
        async () => true,
        undefined,
        true,
        scopeCascade,
      );
      expect(exactRanAfterScopeTimeout).toBe(true);
      expect(scopeExactRows).toHaveLength(5);

      // 4. Invalidation epoch prevents a slow in-flight getConfig from overwriting a newer setConfig('off').
      let resolveSlow!: (v: string | null) => void;
      const slowGet = new Promise<string | null>(r => { resolveSlow = r; });
      let currentVal: string | null = 'on';
      let calls = 0;
      const racingEngine = {
        getConfig: async () => {
          calls++;
          return calls === 1 ? slowGet : currentVal;
        },
      };
      const inflight = resolveVectorBoundedFallbackMode(racingEngine);
      currentVal = 'off';
      invalidateVectorBoundedFallback(racingEngine);
      resolveSlow('on');
      expect(await inflight).toBe('on');
      expect(await resolveVectorBoundedFallbackMode(racingEngine)).toBe('off');

      // 5. ReadDeadlineError propagates instead of being swallowed into default 'on'.
      const deadlineEngine = {
        getConfig: async () => { throw Object.assign(new Error('read deadline'), { code: 'read_deadline' }); },
      };
      await expect(resolveVectorBoundedFallbackMode(deadlineEngine)).rejects.toThrow('read deadline');
    });

    test('Capy R1 regression: older in-flight walk success never erases a newly armed cooldown, and underfilled widening never clears probe early', async () => {
      const admission = new VectorFallbackAdmission({ walkBypassCooldownMs: 15_000, walkOverrunThresholdMs: 500 });
      const olderGate = admission.beginIndexWalkAttempt(1_000);
      expect(olderGate.bypass).toBe(false);
      if (olderGate.bypass) throw new Error('expected non-bypass');

      // Another walk hits an overrun timeout while olderGate is in flight -> arms cooldown at generation 1.
      const rec = admission.recordWalkTimeout(2_800, 2_000, 1_100);
      expect(rec).toEqual({ bypassArmed: true, overran: true });
      expect(admission.isWalkBypassActive(1_200)).toBe(true);

      // Older in-flight walk finishes cleanly with stale generation 0 -> must NOT clear the newly armed cooldown.
      admission.recordWalkSuccess(olderGate.generation);
      olderGate.finish();
      expect(admission.isWalkBypassActive(1_200)).toBe(true);

      // After cooldown expires, a recovery probe that underfills on attempt 1 and times out on widened attempt 2 keeps cooldown armed.
      const probeCascade = createVectorCascadeState({}, { admission, totalBudgetMs: 8_000 });
      // Advance cooldown directly by invoking beginIndexWalkAttempt at future timestamp via a short-cooldown admission.
      const shortAdm = new VectorFallbackAdmission({ walkBypassCooldownMs: 25, walkOverrunThresholdMs: 10 });
      shortAdm.recordWalkTimeout(100, 20);
      expect(shortAdm.isWalkBypassActive()).toBe(true);
      await delay(35);

      let walkAttemptNum = 0;
      const underfilledProbe = createVectorCascadeState({}, { admission: shortAdm, totalBudgetMs: 8_000 });
      const walked = await searchIndexWalk(
        { indexWalkSql: 'SELECT 1', scopeScanSql: undefined, innerLimit: 10, indexWalkOverfetch: 2 },
        10,
        async () => {
          walkAttemptNum++;
          if (walkAttemptNum === 1) {
            // Full candidatePool=10 (eligible=10 >= limit), but only 3 distinct pages -> triggers widening!
            return { rows: [makeRow(1, 1), makeRow(2, 2), makeRow(3, 3)], candidatePool: 10, eligiblePool: 10 };
          }
          throw timeout57014();
        },
        underfilledProbe,
      );
      expect(walked).toBeNull();
      expect(walkAttemptNum).toBe(2);
      // Cooldown must remain armed (backed off) because attempt 1's partial batch did NOT clear recovery state.
      expect(shortAdm.isWalkBypassActive()).toBe(true);
      expect(probeCascade.admission.isWalkBypassActive(1_200)).toBe(true);
    });

    test('Capy R1 regression: transaction clone (tx.searchVector) honors search.vector_bounded_fallback=off even with cold cache', async () => {
      const configRows: Record<string, string> = { [VECTOR_BOUNDED_FALLBACK_KEY]: 'off' };
      const parent = makeFakePgEngine(async () => Array.from({ length: 5 }, (_, i) => makeRow(i + 1, (i + 1) * 10)), true, configRows);
      invalidateVectorBoundedFallback(parent);
      const txEngine = Object.create(parent) as PostgresEngine;
      (txEngine as unknown as Record<string, unknown>)._pageTransaction = true;

      // Without request snapshot and with cold cache, txEngine reads config through tx and honors 'off'.
      expect(await resolveVectorBoundedFallbackMode(txEngine)).toBe('off');
      expect(await resolveVectorCascadeState(txEngine)).toBeUndefined();

      // Under parent's stale withRequestConfigSnapshot ('on'), txEngine still honors live in-tx RYOW ('off') via savepoint.
      let savepointUsed = false;
      (txEngine as unknown as Record<string, unknown>).transaction = async (fn: (sp: unknown) => Promise<unknown>) => {
        savepointUsed = true;
        return fn(txEngine);
      };
      const txRyowOff = await withRequestConfigSnapshot(
        parent,
        () => resolveVectorBoundedFallbackMode(txEngine),
        { [VECTOR_BOUNDED_FALLBACK_KEY]: 'on' },
      );
      expect(savepointUsed).toBe(true);
      expect(txRyowOff).toBe('off');
    });
  });
});
