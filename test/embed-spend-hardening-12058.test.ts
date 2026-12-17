/**
 * #12058 — embed budget accounting hardening:
 *   1. Zero-token embedding responses (e.g. OpenAI-compatible / OpenRouter
 *      returning usage.tokens = 0 or prompt_tokens = 0) must settle null to
 *      invokeAI guards/observers so spend falls back to estimated/ceiling
 *      tokens instead of $0, while proven unbilled errors still settle $0.
 *   2. Crashed / SIGKILLed maintain --unattended embed steps must NOT lock out
 *      embedding for the rest of the UTC day with daily_cap_reached, while
 *      still persisting per-call reservations before each provider call so
 *      single or repeated crashes can never exceed maintenance.embed_daily_usd.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { runCycle } from '../src/core/cycle.ts';
import {
  MAINTENANCE_EMBED_LOCK_ID,
  MAINTENANCE_EMBED_SPEND_KEY,
  readEmbedSpentToday,
  runUnattendedMaintenance,
  type SafePhaseProviders,
} from '../src/core/maintenance/run.ts';
import {
  configureGateway,
  embed,
  resetGateway,
  withBudgetTracker,
  __setEmbedTransportForTests,
} from '../src/core/ai/gateway.ts';
import {
  withAIInvocationGuard,
  withAIInvocationMeter,
  type AIInvocationEvent,
  type AIInvocationUsage,
} from '../src/core/ai/invocation-guard.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const KEYLESS: SafePhaseProviders = { embedding: false, decideConflict: false, fenceRepairModel: false, contentRepairModel: false };
const KEYED: SafePhaseProviders = { ...KEYLESS, embedding: true };
const quick: typeof runCycle = async () => ({ status: 'ok', phases: [] }) as never;

describe('#12058 part 1: zero-token embedding responses fall back instead of settling $0', () => {
  afterEach(() => {
    __setEmbedTransportForTests(null);
    resetGateway();
  });

  function setupOpenAiEmbed(dims = 1536) {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: dims,
      env: { OPENAI_API_KEY: 'sk-test-12058' },
    });
    return dims;
  }

  test('invokeAI guard and observer receive null on usage.tokens=0 and prompt_tokens=0, and positive usage when reported', async () => {
    const dims = setupOpenAiEmbed();
    const cases: Array<{ name: string; usage: unknown; expectUsage: number | null }> = [
      { name: 'tokens: 0', usage: { tokens: 0 }, expectUsage: null },
      { name: 'prompt_tokens: 0, total_tokens: 0', usage: { prompt_tokens: 0, total_tokens: 0 }, expectUsage: null },
      { name: 'omitted usage', usage: undefined, expectUsage: null },
      { name: 'positive tokens: 42', usage: { tokens: 42 }, expectUsage: 42 },
    ];

    for (const c of cases) {
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(() => new Array(dims).fill(0.01)),
        ...(c.usage !== undefined ? { usage: c.usage } : {}),
      })) as never);

      const settled: Array<AIInvocationUsage | null> = [];
      const observed: AIInvocationEvent[] = [];

      await withAIInvocationMeter((ev) => observed.push(ev), () =>
        withAIInvocationGuard(async () => ({
          settle: async (u) => { settled.push(u); },
        }), () => embed(['Acme Example published a release note for the indexing service.'])),
      );

      expect(settled, c.name).toHaveLength(1);
      expect(observed, c.name).toHaveLength(1);
      if (c.expectUsage === null) {
        expect(settled[0], c.name).toBeNull();
        expect(observed[0]!.usage, c.name).toBeNull();
      } else {
        expect(settled[0]?.inputTokens, c.name).toBe(c.expectUsage);
        expect(observed[0]!.usage?.inputTokens, c.name).toBe(c.expectUsage);
      }
    }
  });

  test('unbilled embed errors (token limit rejection) still settle { inputTokens: 0, outputTokens: 0 }', async () => {
    setupOpenAiEmbed();
    __setEmbedTransportForTests((async () => {
      throw new Error("Invalid 'input': maximum request size is 300000 tokens per request.");
    }) as never);

    const settled: Array<AIInvocationUsage | null> = [];
    await expect(withAIInvocationGuard(async () => ({
      settle: async (u) => { settled.push(u); },
    }), () => embed(['Alice Example wrote a short note.']))).rejects.toThrow();

    expect(settled).toEqual([{ inputTokens: 0, outputTokens: 0 }]);
  });

  test('BudgetTracker charges estimated/ceiling cost on 0-token embed responses', async () => {
    const dims = setupOpenAiEmbed();
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => new Array(dims).fill(0.01)),
      usage: { tokens: 0 },
    })) as never);

    const tracker = new BudgetTracker({ maxCostUsd: 1, label: 'test-12058-zero-tokens' });
    await withBudgetTracker(tracker, () => embed(['Acme Example runs weekly backups on schedule.']));
    expect(tracker.totalSpent).toBeGreaterThan(0);
  });
});

for (const kind of testBackends()) {
  describe(`#12058 part 2: crashed upkeep embed recovery & cap safety (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    let dims: number;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-upkeep-12058-'));
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      const [col] = await engine.executeRaw<{ dims: number }>(
        "SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'",
      );
      dims = Number(col!.dims);
    });

    afterAll(async () => {
      __setEmbedTransportForTests(null);
      resetGateway();
      await close();
      rmSync(home, { recursive: true, force: true });
    });

    beforeEach(async () => {
      __setEmbedTransportForTests(null);
      resetGateway();
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'maintenance.%' OR key = 'autopilot.last_global_at'");
      await engine.executeRaw("DELETE FROM gbrain_cycle_locks WHERE id = $1", [MAINTENANCE_EMBED_LOCK_ID]);
      await engine.setConfig('transcripts.archive.enabled', 'false');
      await engine.setConfig('embedding_model', 'openai:text-embedding-3-small');
      await engine.setConfig('embedding_dimensions', String(dims));
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: dims, env: { OPENAI_API_KEY: 'sk-test-12058' } });
    });

    const upkeep = (e: BrainEngine, opts: Parameters<typeof runUnattendedMaintenance>[1]) =>
      withEnv({ GBRAIN_HOME: home }, () => runUnattendedMaintenance(e, opts));

    /** Freezes maintenance config writes once `killed = true` (simulating SIGKILL mid-call with no post-call settlement). */
    function withKillSwitch(target: BrainEngine) {
      let killed = false;
      const origSetConfig = target.setConfig;
      const setConfigSpy = spyOn(target, 'setConfig').mockImplementation(async function (this: BrainEngine, key: string, value: string) {
        if (killed && key.startsWith('maintenance.')) return;
        return origSetConfig.call(this, key, value);
      });
      return {
        kill() { killed = true; },
        restore() { setConfigSpy.mockRestore(); },
      };
    }

    test('embedStaleFacts charges estimated/ceiling cost on 0-token embed responses instead of $0', async () => {
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(() => new Array(dims).fill(0.01)),
        usage: { tokens: 0 },
      })) as never);

      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example leads search.' });
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, confidence, visibility, notability, source, source_markdown_slug) VALUES ('default', 'people/alice-example', 'Alice Example leads the search indexing team at Acme Example.', 'fact', 0.9, 'world', 'high', 'fixture', 'people/alice-example')",
      );
      const res = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
      expect(res.embedded).toBe(1);
      expect(res.cost_estimated).toBe(true);
      expect(res.cost_usd).toBeGreaterThan(0);
    });

    test('SIGKILL mid-embed holds only the in-flight batch reservation, NOT the full day cap, so a later run the same UTC day recovers', async () => {
      const now = new Date('2026-12-16T12:00:00.000Z');
      await engine.putPage('notes/alpha', { type: 'concept', title: 'Alpha', compiled_truth: 'Acme Example ships widgets on Tuesdays.' });

      const midStepLedger: number[] = [];
      const sim = withKillSwitch(engine);
      const ac = new AbortController();
      try {
        __setEmbedTransportForTests((async () => {
          // Record what is durably in the DB at the moment the HTTP call is in flight.
          midStepLedger.push(await readEmbedSpentToday(engine, now));
          // Simulate SIGKILL: halt all further DB writes and abort immediately (no backoff retries, no settlement).
          sim.kill();
          ac.abort(new Error('SIMULATED_SIGKILL'));
          throw new Error('SIMULATED_SIGKILL');
        }) as never);

        await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, signal: ac.signal, now: () => now });
      } finally {
        sim.restore();
      }

      // Durable state right after crash: holds > 0 (this batch's worst-case) and strictly < $1 cap.
      expect(midStepLedger.length).toBeGreaterThan(0);
      expect(midStepLedger[0]!).toBeGreaterThan(0);
      expect(midStepLedger[0]!).toBeLessThan(1);
      const afterCrash = await readEmbedSpentToday(engine, now);
      expect(afterCrash).toBeCloseTo(midStepLedger[0]!, 10);
      expect(afterCrash).toBeLessThan(1);

      // Reclaim dead process's embed lock (as tryAcquireDbLock does for a dead PID / expired TTL).
      await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id = $1', [MAINTENANCE_EMBED_LOCK_ID]);

      // Run 2 on the SAME UTC day must NOT be locked out with daily_cap_reached!
      let run2Calls = 0;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        run2Calls++;
        return { embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 10 } };
      }) as never);

      const second = await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => new Date('2026-12-16T12:05:00.000Z') });
      expect(second.record!.steps).toContainEqual(expect.objectContaining({ name: 'embed', status: 'ok' }));
      expect(second.record!.steps).not.toContainEqual(expect.objectContaining({ name: 'embed', reason: 'daily_cap_reached' }));
      expect(run2Calls).toBeGreaterThan(0);
      // Crashed batch's worst-case reservation stays accounted for in today's total.
      const afterRecovery = await readEmbedSpentToday(engine, now);
      expect(afterRecovery).toBeGreaterThan(afterCrash);
      expect(afterRecovery).toBeLessThan(1);
    });

    test('repeated crashes mid-embed accumulate reservations and enforce the daily cap without overspending', async () => {
      const now = new Date('2026-12-16T14:00:00.000Z');
      // OpenAI text-embedding-3-small is $0.02 / 1M tokens ($2e-8/token).
      // A ~500-byte page has ceiling ~500 tokens -> worst-case ~$0.00001 per batch.
      // Set daily cap = $0.000018: fits ONE batch reservation (~$0.00001), NOT a second!
      await engine.setConfig('maintenance.embed_daily_usd', '0.000018');
      await engine.putPage('notes/cap-crash', {
        type: 'concept',
        title: 'Cap Crash',
        compiled_truth: 'Acme Example verifies crash-safe daily caps. '.repeat(11),
      });

      let callsRun1 = 0;
      const sim1 = withKillSwitch(engine);
      const ac1 = new AbortController();
      try {
        __setEmbedTransportForTests((async () => {
          callsRun1++;
          sim1.kill();
          ac1.abort(new Error('SIMULATED_SIGKILL_1'));
          throw new Error('SIMULATED_SIGKILL_1');
        }) as never);

        await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, signal: ac1.signal, now: () => now });
      } finally {
        sim1.restore();
      }
      expect(callsRun1).toBe(1);
      const spentAfterCrash1 = await readEmbedSpentToday(engine, now);
      expect(spentAfterCrash1).toBeGreaterThan(0.000009);
      expect(spentAfterCrash1).toBeLessThan(0.000018);

      await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id = $1', [MAINTENANCE_EMBED_LOCK_ID]);

      // Run 2 on the same UTC day: remaining cap (< $0.000009) cannot fit the batch (~$0.00001), so it must stop with daily_cap_reached and make 0 provider calls!
      let callsRun2 = 0;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        callsRun2++;
        return { embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 10 } };
      }) as never);

      const run2 = await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => new Date('2026-12-16T14:05:00.000Z') });
      expect(run2.record!.steps).toContainEqual(expect.objectContaining({ name: 'embed', reason: 'daily_cap_reached' }));
      expect(callsRun2).toBe(0);
    });

    test('live spend cap blocks overspend even when provider reports 0 tokens', async () => {
      const now = new Date('2026-12-16T16:00:00.000Z');
      // Fits 1 batch (~$0.00001), not 2.
      await engine.setConfig('maintenance.embed_daily_usd', '0.000018');
      await engine.putPage('notes/zero-1', { type: 'concept', title: 'Zero 1', compiled_truth: 'Acme Example page one content. '.repeat(16) });
      await engine.putPage('notes/zero-2', { type: 'concept', title: 'Zero 2', compiled_truth: 'Acme Example page two content. '.repeat(16) });

      let providerCalls = 0;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        providerCalls++;
        return { embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 0 } };
      }) as never);

      const outcome = await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now });
      expect(outcome.record!.steps).toContainEqual(expect.objectContaining({ name: 'embed', reason: 'daily_cap_reached' }));
      expect(providerCalls).toBe(1);
      expect(await readEmbedSpentToday(engine, now)).toBeGreaterThan(0);
      expect(await readEmbedSpentToday(engine, now)).toBeLessThanOrEqual(0.000018);
    });

    test('fact embedding step inside upkeep also persists mid-flight reservation without burning full cap', async () => {
      const now = new Date('2026-12-16T18:00:00.000Z');
      // Page already has embedded chunks (so runEmbedCore does 0 calls), while a fact needs embedding.
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example works at Acme Example.' });
      await engine.executeRaw(
        `UPDATE content_chunks SET embedding = '${'[' + new Array(dims).fill(0.01).join(',') + ']'}'::vector`,
      );
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, confidence, visibility, notability, source, source_markdown_slug) VALUES ('default', 'people/alice-example', 'Alice Example maintains the search indexer at Acme Example.', 'fact', 0.9, 'world', 'high', 'fixture', 'people/alice-example')",
      );

      const midFactLedger: number[] = [];
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        midFactLedger.push(await readEmbedSpentToday(engine, now));
        return { embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 12 } };
      }) as never);

      const outcome = await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now });
      expect(outcome.record!.steps).toContainEqual(expect.objectContaining({ name: 'embed', status: 'ok' }));
      expect(midFactLedger.length).toBeGreaterThan(0);
      expect(midFactLedger[0]!).toBeGreaterThan(0);
      expect(midFactLedger[0]!).toBeLessThan(1);
      const settled = await readEmbedSpentToday(engine, now);
      expect(settled).toBeGreaterThan(0);
      expect(settled).toBeLessThanOrEqual(midFactLedger[0]!);
    });

    test('stall_timeout preserves unsettled in-flight reservation and late settle does not clobber subsequent spend', async () => {
      const now = new Date('2026-12-16T19:00:00.000Z');
      await engine.putPage('notes/stall-1', { type: 'concept', title: 'Stall 1', compiled_truth: 'Acme Example stall watchdog coverage note.' });

      let releaseHang: (() => void) | undefined;
      __setEmbedTransportForTests((() => new Promise((_resolve, reject) => {
        releaseHang = () => reject(new Error('late provider error'));
      })) as never);

      await withEnv({ GBRAIN_EMBED_STALL_ABORT_SECONDS: '0.5' }, () =>
        upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now }),
      );
      expect(releaseHang).toBeDefined();

      // The unsettled in-flight batch's worst-case reservation must remain booked (not erased to 0).
      const afterStall = await readEmbedSpentToday(engine, now);
      expect(afterStall).toBeGreaterThan(0);
      expect(afterStall).toBeLessThan(1);

      // Simulate a subsequent run recording higher spend later the same day.
      await engine.setConfig(MAINTENANCE_EMBED_SPEND_KEY, JSON.stringify({ day: '2026-12-16', usd: 0.5 }));
      const origSetConfig = engine.setConfig;
      let lateLedgerWrites = 0;
      const spy = spyOn(engine, 'setConfig').mockImplementation(async function (this: BrainEngine, key: string, value: string) {
        if (key === MAINTENANCE_EMBED_SPEND_KEY) lateLedgerWrites++;
        return origSetConfig.call(this, key, value);
      });
      try {
        // Now the orphaned hung call finally settles — it must NOT overwrite 0.5 with the old run's ledger!
        releaseHang!();
        await Bun.sleep(40);
      } finally {
        spy.mockRestore();
      }
      expect(lateLedgerWrites).toBe(0);
      expect(await readEmbedSpentToday(engine, now)).toBe(0.5);
    });

    test('daily cap hit during embedStaleFacts reports ok with daily_cap_reached', async () => {
      const now = new Date('2026-12-16T19:30:00.000Z');
      await engine.setConfig('maintenance.embed_daily_usd', '0.0000001');
      await engine.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob Example works at Acme Example.' });
      await engine.executeRaw(
        `UPDATE content_chunks SET embedding = '${'[' + new Array(dims).fill(0.01).join(',') + ']'}'::vector`,
      );
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, confidence, visibility, notability, source, source_markdown_slug) VALUES ('default', 'people/bob-example', 'Bob Example runs daily cap verification across large fact payloads at Acme Example.', 'fact', 0.9, 'world', 'high', 'fixture', 'people/bob-example')",
      );

      let providerCalls = 0;
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        providerCalls++;
        return { embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 12 } };
      }) as never);

      const outcome = await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now });
      const embedStep = outcome.record!.steps.find((s) => s.name === 'embed');
      expect(embedStep).toEqual(expect.objectContaining({ status: 'ok', reason: 'daily_cap_reached' }));
      expect(embedStep?.code).toBeUndefined();
      expect(providerCalls).toBe(0);
    });

    test('unpriced embedding model fails closed with zero provider calls under daily cap', async () => {
      const now = new Date('2026-12-16T19:45:00.000Z');
      configureGateway({
        embedding_model: 'openai:unpriced-custom-embed-model',
        embedding_dimensions: dims,
        env: { OPENAI_API_KEY: 'sk-test-12058' },
      });
      await engine.putPage('notes/unpriced-1', { type: 'concept', title: 'Unpriced 1', compiled_truth: 'Acme Example unpriced model fail-closed test.' });

      let providerCalls = 0;
      __setEmbedTransportForTests((async () => {
        providerCalls++;
        throw new Error('provider must not be called for unpriced model under daily cap');
      }) as never);

      await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now });
      expect(providerCalls).toBe(0);
      expect(await readEmbedSpentToday(engine, now)).toBe(0);
    });

    test('fails closed with zero provider calls when persisting pre-call reservation rejects', async () => {
      const now = new Date('2026-12-16T20:00:00.000Z');
      await engine.putPage('notes/disk-err', { type: 'concept', title: 'Disk Err', compiled_truth: 'Acme Example tests reservation persistence failure.' });

      const origSetConfig = engine.setConfig;
      const spy = spyOn(engine, 'setConfig').mockImplementation(async function (this: BrainEngine, key: string, value: string) {
        if (key === MAINTENANCE_EMBED_SPEND_KEY) throw new Error('disk full');
        return origSetConfig.call(this, key, value);
      });
      let providerCalls = 0;
      __setEmbedTransportForTests((async () => {
        providerCalls++;
        throw new Error('provider must not be called');
      }) as never);

      try {
        await upkeep(engine, { runner: 'cli', providers: KEYED, cycle: quick, now: () => now });
      } finally {
        spy.mockRestore();
      }
      expect(providerCalls).toBe(0);
    });
  });
}
