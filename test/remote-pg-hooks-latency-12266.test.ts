/**
 * Regression tests for garrytan/gbrain#12266 and garrytan/gbrain#10681:
 *   1. Request-scoped config snapshot + parallel pressure gate in resolve-ipc-binding
 *      (with setConfig & acknowledgeFirstSession CAS write-through consistency).
 *   2. Explicit non-embedding column projection in listFactsSince / listFactsKeyset / listFactsBySession.
 *   3. Single session_context_state read + parallel independent section reads in context-pack-handler
 *      (preserving pre-v132 fail-open, progress.assembled seeding, and timedOut/degradedReason gating).
 *   4. Single resolveEntitiesToPointers pass in assembleTurnContext + batched overlaidBoundedRows.
 *
 * Uses synthetic entities only (alice-example, bob-example, acme-example, etc.).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { bindResolveIpcForServe } from '../src/mcp/resolve-ipc-binding.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import {
  ensureIpcSecretForConfig,
  requestContextPack,
  requestTurnContext,
  resolveViaIpc,
} from '../src/core/context/resolve-ipc.ts';
import { capabilityMissing } from '../src/core/engine-capability-errors.ts';
import {
  appendCheckpointManifest,
  getSessionContextState,
  getSessionContextStateWithManifest,
  upsertSessionContextState,
} from '../src/core/context/session-state.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { extractCandidatesFromWindow } from '../src/core/context/entity-salience.ts';
import {
  acknowledgeFirstSession,
  decideProposal,
  FIRST_SESSION_KEY,
  firstSessionSectionFor,
  firstSessionStatus,
  stopFirstSession,
} from '../src/core/onboard/first-session.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM page_aliases').catch(() => {});
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw('DELETE FROM session_context_state');
  await engine.executeRaw(
    `DELETE FROM config WHERE key IN ($1, 'memory.pressure.enabled', 'memory.pressure.warn_ratio', 'test.snap.key', 'brain.audience', 'brain.audience.origin', 'onboarding.install_receipt', 'at_risk.candidates')`,
    [FIRST_SESSION_KEY],
  );
});

describe('#12266/#10681: fact list SQL omits embedding column', () => {
  test('listFactsSince, listFactsKeyset, and listFactsBySession never SELECT * or embedding while preserving listFactsByEntity', async () => {
    const vec = new Float32Array(1536);
    vec[0] = 0.25;
    vec[1] = 0.75;
    const inserted = await engine.insertFact(
      {
        entity_slug: 'people/alice-example',
        fact: 'Alice leads infrastructure at Acme Example',
        kind: 'fact',
        visibility: 'world',
        notability: 'high',
        context: 'quarterly sync',
        valid_from: new Date('2026-06-01T00:00:00Z'),
        source: 'mcp:remember',
        source_session: 'sess-embed-1',
        confidence: 0.9,
        embedding: vec,
        embedding_model: 'test-model',
        attributed_to: 'user',
        claim_metric: 'latency_ms',
        claim_value: 42,
        claim_unit: 'ms',
        claim_period: '2026-Q2',
      },
      { source_id: 'default' },
    );
    expect(inserted.status).toBe('inserted');

    const capturedSql: string[] = [];
    const db = (engine as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } }).db;
    const origQuery = db.query.bind(db);
    db.query = async (sql: string, params?: unknown[]) => {
      capturedSql.push(sql);
      return origQuery(sql, params);
    };
    try {
      const sinceRows = await engine.listFactsSince('default', new Date('2020-01-01T00:00:00Z'), { fingerprint: true });
      const keysetRows = await engine.listFactsKeyset('default', null, { fingerprint: true });
      const sessionRows = await engine.listFactsBySession('default', 'sess-embed-1', { fingerprint: true });

      const factSelects = capturedSql.filter((s) => /FROM\s+facts\b/i.test(s));
      expect(factSelects).toHaveLength(3);
      for (const sql of factSelects) {
        expect(sql).not.toMatch(/SELECT\s+\*/i);
        // Must not project the standalone embedding column (embedding_model / embedded_at are fine).
        const selectHead = sql.slice(0, sql.search(/FROM\s+facts\b/i));
        expect(selectHead).not.toMatch(/(?<![a-z0-9_])embedding(?![a-z0-9_])/i);
      }

      for (const rows of [sinceRows, keysetRows, sessionRows]) {
        expect(rows).toHaveLength(1);
        const r = rows[0]!;
        expect(r.fact).toBe('Alice leads infrastructure at Acme Example');
        expect(r.entity_slug).toBe('people/alice-example');
        expect(r.notability).toBe('high');
        expect(r.context).toBe('quarterly sync');
        expect(r.source_session).toBe('sess-embed-1');
        expect(r.embedding_model).toBe('test-model');
        expect(r.embedded_at).toBeInstanceOf(Date);
        expect(r.attributed_to).toBe('user');
        expect(r.claim_metric).toBe('latency_ms');
        expect(r.claim_value).toBe(42);
        expect(r.claim_unit).toBe('ms');
        expect(r.claim_period).toBe('2026-Q2');
        expect(r.fact_fingerprint).toBeTruthy();
        expect(r.embedding).toBeNull();
      }
      expect(keysetRows[0]!.created_at_iso).toBeTruthy();
    } finally {
      db.query = origQuery;
    }

    // listFactsByEntity stays intact and still returns the stored vector.
    const byEntity = await engine.listFactsByEntity('default', 'people/alice-example');
    expect(byEntity).toHaveLength(1);
    expect(byEntity[0]!.embedding).toBeInstanceOf(Float32Array);
    expect(byEntity[0]!.embedding!.length).toBe(1536);
  });

  test('Rust store-member adapter matches SQL by stripping embedding on listFactsSince/Keyset/BySession while keeping listFactsByEntity', async () => {
    const rustFacts = await import('../src/core/rust-engine/store-members/facts.ts');
    const rawRow = {
      id: 1,
      source_id: 'default',
      entity_slug: 'people/alice-example',
      fact: 'Alice leads infrastructure',
      kind: 'fact',
      visibility: 'world',
      notability: 'high',
      context: null,
      valid_from: null,
      valid_until: null,
      expired_at: null,
      superseded_by: null,
      source: 'mcp:remember',
      source_session: 'sess-rust-1',
      confidence: 0.9,
      consolidated_at: null,
      embedding: [0.5, 0.25, 0.125],
      embedding_model: 'test-model',
      embedded_at: '2026-06-01T00:00:00.000Z',
      created_at: '2026-06-01T00:00:00.000Z',
    };
    const fakeBrain = {
      listFactsSince: async () => [{ ...rawRow }],
      listFactsKeyset: async () => [{ ...rawRow, created_at_iso: '2026-06-01T00:00:00.000000Z' }],
      listFactsBySession: async () => [{ ...rawRow }],
      listFactsByEntity: async () => [{ ...rawRow }],
    } as never;

    const since = await rustFacts.listFactsSince(fakeBrain, 'default', new Date('2020-01-01T00:00:00Z'));
    const keyset = await rustFacts.listFactsKeyset(fakeBrain, 'default', null);
    const bySession = await rustFacts.listFactsBySession(fakeBrain, 'default', 'sess-rust-1');
    const byEntity = await rustFacts.listFactsByEntity(fakeBrain, 'default', 'people/alice-example');

    expect(since[0]!.embedding).toBeNull();
    expect(keyset[0]!.embedding).toBeNull();
    expect(bySession[0]!.embedding).toBeNull();
    expect(byEntity[0]!.embedding).toBeInstanceOf(Float32Array);
    expect(Array.from(byEntity[0]!.embedding!)).toEqual([0.5, 0.25, 0.125]);
  });
});

describe('#12266: resolve-ipc-binding config snapshot, write-through, and parallel pressure gate', () => {
  test('resolve, turn_context, context_pack, and coreOnly each execute exactly 1 bulk config query and 0 per-key DB reads, with post-close live reads', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gb-snap-ipc-'));
    const db = (engine as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } }).db;
    const origQuery = db.query.bind(db);
    try {
      await engine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
         VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Alice leads infra.', '')`,
      );
      const dataDir = join(tmp, 'db');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      const cfg = { engine: 'pglite' as const, database_path: dataDir };
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));

      let perKeyConfigReads = 0;
      let bulkConfigReads = 0;
      db.query = async (sql: string, params?: unknown[]) => {
        if (/SELECT\s+value\s+FROM\s+config\s+WHERE\s+key\s*=/i.test(sql)) perKeyConfigReads++;
        if (/SELECT\s+key,\s*value\s+FROM\s+config\b/i.test(sql)) bulkConfigReads++;
        return origQuery(sql, params);
      };

      await withEnv({ GBRAIN_HOME: tmp, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const secret = ensureIpcSecretForConfig(cfg)!;
        const binding = await bindResolveIpcForServe(engine, 'default', undefined, { lean: true });
        try {
          expect(binding.socketPath).not.toBeNull();

          perKeyConfigReads = 0;
          bulkConfigReads = 0;
          const resolved = await resolveViaIpc(
            binding.socketPath!,
            {
              candidates: [{ query: 'Alice Example', normalized: 'alice example', occurrences: 1, inNewestTurn: true, userMention: true } as never],
            },
            { timeoutMs: 5000 },
          );
          expect(resolved && typeof resolved === 'object' && 'pointers' in resolved).toBe(true);
          expect(bulkConfigReads + perKeyConfigReads).toBe(1);
          expect(bulkConfigReads).toBe(1);
          expect(perKeyConfigReads).toBe(0);

          perKeyConfigReads = 0;
          bulkConfigReads = 0;
          const turnRes = await requestTurnContext(
            binding.socketPath!,
            {
              secret,
              sessionId: 'sess-snap-turn',
              window: [{ role: 'user', text: 'Tell me about Alice Example' }],
            },
            { timeoutMs: 5000 },
          );
          expect(turnRes).not.toBeNull();
          expect(bulkConfigReads + perKeyConfigReads).toBe(1);
          expect(bulkConfigReads).toBe(1);
          expect(perKeyConfigReads).toBe(0);

          perKeyConfigReads = 0;
          bulkConfigReads = 0;
          const packRes = await requestContextPack(
            binding.socketPath!,
            {
              secret,
              sessionId: 'sess-snap-pack',
              trigger: 'session-start:startup',
              sections: ['nightly_learning', 'at_risk', 'standing_rules'],
            },
            { timeoutMs: 5000 },
          );
          expect(packRes).not.toBeNull();
          expect(bulkConfigReads + perKeyConfigReads).toBe(1);
          expect(bulkConfigReads).toBe(1);
          expect(perKeyConfigReads).toBe(0);

          perKeyConfigReads = 0;
          bulkConfigReads = 0;
          const coreRes = await requestContextPack(
            binding.socketPath!,
            {
              secret,
              sessionId: 'sess-snap-core',
              coreOnly: true,
              atRisk: true,
            },
            { timeoutMs: 5000 },
          );
          expect(coreRes).not.toBeNull();
          expect(bulkConfigReads + perKeyConfigReads).toBe(1);
          expect(bulkConfigReads).toBe(1);
          expect(perKeyConfigReads).toBe(0);

          // Post-close live read: a fire-and-forget read scheduled inside a snapshot that executes after
          // the snapshot closes must read the fresh DB value, not the closed snapshot.
          await engine.setConfig('test.snap.key', 'before-close');
          let deferredRead!: Promise<string | null>;
          let release!: () => void;
          const gate = new Promise<void>((r) => { release = r; });
          await withRequestConfigSnapshot(engine, async () => {
            expect(await engine.getConfig('test.snap.key')).toBe('before-close');
            deferredRead = gate.then(() => engine.getConfig('test.snap.key'));
          });
          await engine.executeRaw('UPDATE config SET value = $1 WHERE key = $2', ['after-close', 'test.snap.key']);
          release();
          expect(await deferredRead).toBe('after-close');
        } finally {
          const closed = [binding.server, binding.persistence?.server].filter(Boolean).map((s) => once(s!, 'close'));
          binding.close();
          await Promise.all(closed);
        }
      });
    } finally {
      db.query = origQuery;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('setConfig and acknowledgeFirstSession CAS remain write-through consistent under withRequestConfigSnapshot', async () => {
    await engine.setConfig('test.snap.key', 'v1');
    await withRequestConfigSnapshot(engine, async () => {
      expect(await engine.getConfig('test.snap.key')).toBe('v1');
      await engine.setConfig('test.snap.key', 'v2');
      expect(await engine.getConfig('test.snap.key')).toBe('v2');
    });

    // Simulate a first-session install receipt and reserve + acknowledge under a single config snapshot,
    // including a concurrent external update to FIRST_SESSION_KEY that forces CAS retry.
    const tmp = mkdtempSync(join(tmpdir(), 'gb-first-snap-'));
    try {
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('brain.audience.origin', 'explicit');
      await withEnv({ GBRAIN_HOME: tmp }, async () => {
        const { recordInstallReceipt } = await import('../src/core/onboard/setup-history.ts');
        await recordInstallReceipt(engine, {
          harness: 'claude-code',
          createdBySetup: true,
        });
        await withRequestConfigSnapshot(engine, async () => {
          // Warm the snapshot with the initial empty config.
          expect(await engine.getConfig(FIRST_SESSION_KEY)).toBeNull();
          // Reserve a slot via CAS (uses executeRaw).
          const reserved = await firstSessionSectionFor(engine, {
            sourceId: 'default',
            sessionId: 'sess-cas-1',
            harness: 'claude-code',
            lane: 'owner',
          });
          expect('token' in reserved).toBe(true);
          if (!('token' in reserved)) return;
          // Snapshot MUST see the reserved record immediately within the same request.
          const afterReserve = await engine.getConfig(FIRST_SESSION_KEY);
          expect(afterReserve).toContain(reserved.token);

          // Simulate a concurrent writer modifying FIRST_SESSION_KEY in DB behind our snapshot's back.
          const parsed = JSON.parse(afterReserve!);
          parsed.reservations.push({
            token: 'other-session-token',
            session: 'sess-other',
            harness: 'codex',
            at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          });
          await engine.executeRaw('UPDATE config SET value = $1 WHERE key = $2', [
            JSON.stringify(parsed),
            FIRST_SESSION_KEY,
          ]);

          // acknowledgeFirstSession MUST read live on CAS instead of looping on stale snapshot!
          const ack = await acknowledgeFirstSession(engine, { token: reserved.token });
          expect(ack).toEqual({ ok: true, recorded: 'new', delivered_sessions: 1 });
          const status = await firstSessionStatus(engine, { lane: 'owner' });
          expect(status.delivered_sessions).toBe(1);

          // decideProposal and stopFirstSession read back live and sync the active snapshot.
          const decided = await decideProposal(engine, { signal: 's1', decision: 'declined', by: 'cli' });
          expect(decided).toMatchObject({ signal: 's1', decision: 'declined', verified: true });

          const stopped = await stopFirstSession(engine, { by: 'cli', local: false });
          expect(stopped).toMatchObject({ stopped: true, verified: true });
          expect(stopped.status.state).toBe('off');
          expect(stopped.status.reason).toBe('stopped');

          // Live no-op CAS read also syncs external updates into the active snapshot.
          const afterStop = JSON.parse((await engine.getConfig(FIRST_SESSION_KEY))!);
          afterStop.stopped = { at: '2026-06-02T00:00:00.000Z', by: 'mcp' };
          const externalJson = JSON.stringify(afterStop);
          await engine.executeRaw('UPDATE config SET value = $1 WHERE key = $2', [externalJson, FIRST_SESSION_KEY]);
          const noopAck = await acknowledgeFirstSession(engine, { token: 'unknown-token' });
          expect(noopAck).toEqual({ ok: false, reason: 'unknown_reservation' });
          expect(await engine.getConfig(FIRST_SESSION_KEY)).toBe(externalJson);
        });
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('turn_context runs readPressureGate in parallel with turnContextWithBrief', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gb-par-press-'));
    try {
      const dataDir = join(tmp, 'db');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      const cfg = { engine: 'pglite' as const, database_path: dataDir };
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));

      // Deterministic barrier: listFactsSince waits until readPressureGate enters getConfig('memory.pressure.enabled')
      // (with a bounded safety timeout so serial regression fails fast instead of hanging).
      let barrierOutcome: 'unreached' | 'parallel' | 'timeout' = 'unreached';
      let releaseFacts!: () => void;
      const pressureBarrier = new Promise<void>((r) => { releaseFacts = r; });

      const spied = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'listFactsSince') {
            return async (...args: Parameters<BrainEngine['listFactsSince']>) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              barrierOutcome = await Promise.race([
                pressureBarrier.then(() => 'parallel' as const),
                new Promise<'timeout'>((r) => {
                  timer = setTimeout(() => r('timeout'), 200);
                }),
              ]);
              if (timer) clearTimeout(timer);
              return target.listFactsSince(...args);
            };
          }
          if (prop === 'getConfig') {
            return async (key: string, opts?: { timeoutMs?: number }) => {
              if (key === 'memory.pressure.enabled') {
                releaseFacts();
              }
              return target.getConfig(key, opts);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });

      await withEnv({ GBRAIN_HOME: tmp, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
        const secret = ensureIpcSecretForConfig(cfg)!;
        const binding = await bindResolveIpcForServe(spied, 'default', undefined, { lean: true });
        try {
          const res = await requestTurnContext(
            binding.socketPath!,
            { secret, sessionId: 'sess-par-1', window: [{ role: 'user', text: 'hello world' }] },
            { timeoutMs: 5000 },
          );
          expect(res).not.toBeNull();
          expect(barrierOutcome).toBe('parallel');
        } finally {
          const closed = [binding.server, binding.persistence?.server].filter(Boolean).map((s) => once(s!, 'close'));
          binding.close();
          await Promise.all(closed);
        }
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('#12266: context-pack-handler single session_context_state read & fail-open semantics', () => {
  test('reads session_context_state exactly once for session-start pack and returns both banked entities and checkpointLinks', async () => {
    await upsertSessionContextState(engine, 'default', null, 'sess-single-read', {
      standingEntities: ['Alice Example'],
      lastWakeAt: '2026-06-01T00:00:00Z',
    });
    await appendCheckpointManifest(
      engine,
      'default',
      null,
      'sess-single-read',
      [{ slug: 'people/alice-example', title: 'Alice Example' }],
      { seg: 'seg-1', n: 1 },
    );

    let sessionStateSelects = 0;
    const spied = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async <R>(sql: string, params?: unknown[]) => {
            if (/SELECT\b[\s\S]*FROM\s+session_context_state\b/i.test(sql)) {
              sessionStateSelects++;
            }
            return target.executeRaw<R>(sql, params);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const handler = makeContextPackIpcHandler(spied, 'default');
    const res = await handler({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'sess-single-read',
      trigger: 'session-start:startup',
    });
    expect(res).not.toBeNull();
    expect(sessionStateSelects).toBe(1);
    expect(res!.checkpointLinks?.map((l) => l.slug)).toEqual(['people/alice-example']);
  });

  test('pre-v132 schema missing checkpoint_manifest fails open to empty links while preserving standing_entities', async () => {
    await upsertSessionContextState(engine, 'default', null, 'sess-prev132', {
      standingEntities: ['Alice Example'],
      lastWakeAt: '2026-06-01T00:00:00Z',
    });
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Alice runs infra.', '')`,
    );

    const preV132 = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async <R>(sql: string, params?: unknown[]) => {
            if (/checkpoint_manifest/i.test(sql)) {
              throw Object.assign(new Error('column "checkpoint_manifest" does not exist'), { code: '42703' });
            }
            return target.executeRaw<R>(sql, params);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const handler = makeContextPackIpcHandler(preV132, 'default');
    const res = await handler({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'sess-prev132',
      trigger: 'session-start:startup',
    });
    expect(res).not.toBeNull();
    // Banked standing_entities were still recovered from the fallback read!
    expect((res!.cards ?? []).some((c) => c.entity.slug === 'people/alice-example')).toBe(true);
    // assembleContextPack omits empty checkpointLinks on the wire (fail-open []).
    expect(res!.checkpointLinks ?? []).toEqual([]);

    // Direct helper distinction: pre-v132 returns checkpointLinks: null while preserving state;
    // absent row on migrated DB returns confirmed checkpointLinks: []; outage returns { state: null, checkpointLinks: null }.
    const preRead = await getSessionContextStateWithManifest(preV132, 'default', null, 'sess-prev132');
    expect(preRead.state?.standing_entities).toEqual(['Alice Example']);
    expect(preRead.checkpointLinks).toBeNull();

    const absentRead = await getSessionContextStateWithManifest(engine, 'default', null, 'sess-never-existed');
    expect(absentRead).toEqual({ state: null, checkpointLinks: [] });

    const outageEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async () => { throw new Error('connection terminated unexpectedly'); };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const outageRead = await getSessionContextStateWithManifest(outageEngine, 'default', null, 'sess-prev132');
    expect(outageRead).toEqual({ state: null, checkpointLinks: null });

    // Capability refusals propagate on SQL engines that claim raw_sql.
    const refusingEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async () => { throw capabilityMissing('raw_sql', 'executeRaw'); };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    await expect(getSessionContextState(refusingEngine, 'default', null, 'sess-prev132')).rejects.toMatchObject({
      code: 'engine_capability_missing',
    });
    await expect(getSessionContextStateWithManifest(refusingEngine, 'default', null, 'sess-prev132')).rejects.toMatchObject({
      code: 'engine_capability_missing',
    });

    // Engines whose capabilities lack raw_sql (e.g. Rust engine) degrade cleanly via lacksRawSql(engine)
    // so session-start and bankOnly context_pack hooks still deliver instead of throwing.
    const rustLikeEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'capabilities') return new Set(['read', 'write']);
        if (prop === 'executeRaw') {
          return async () => { throw capabilityMissing('raw_sql', 'executeRaw'); };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    expect(await getSessionContextState(rustLikeEngine, 'default', null, 'sess-rust-cap')).toBeNull();
    expect(await getSessionContextStateWithManifest(rustLikeEngine, 'default', null, 'sess-rust-cap')).toEqual({
      state: null,
      checkpointLinks: [],
    });
    const rustPack = await makeContextPackIpcHandler(rustLikeEngine, 'default')({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'sess-rust-cap',
      trigger: 'session-start:startup',
    });
    expect(rustPack).not.toBeNull();
    expect(rustPack!.mode).toBe('pack');

    const rustBank = await makeContextPackIpcHandler(rustLikeEngine, 'default')({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'sess-rust-cap',
      entities: ['Alice Example'],
      bankOnly: true,
    });
    expect(rustBank).not.toBeNull();
    expect(rustBank!.mode).toBe('pack');
  });

  test('parallelizes independent section reads while preserving progress.assembled seeding and timedOut/degradedReason gating', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter)
       VALUES ('core/identity', 'default', 'note', 'Core Identity', 'Core system context.', '', '{"core":true}'::jsonb)`,
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const spied = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw' || prop === 'listPages') {
          return async (...args: unknown[]) => {
            inFlight++;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 20));
            try {
              return await (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args);
            } finally {
              inFlight--;
            }
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const progress: { assembled?: unknown; timedOut?: boolean } = {};
    const handler = makeContextPackIpcHandler(spied, 'default', { firstSessionLane: 'owner' });
    const res = await handler(
      {
        kind: 'context_pack',
        protocol: 2,
        secret: 's',
        sessionId: 'sess-par-sections',
        trigger: 'session-start:startup',
        sections: ['nightly_learning', 'at_risk', 'standing_rules'],
      },
      progress as never,
    );
    expect(res).not.toBeNull();
    expect(peakInFlight).toBeGreaterThan(1);
    expect(progress.assembled).toBeDefined();
    const saved = await getSessionContextState(engine, 'default', null, 'sess-par-sections');
    expect(saved?.last_wake_at).toBeTruthy();

    // When progress.timedOut is true BEFORE pack lands, upsertSessionContextState is skipped completely.
    const timedProgress: { assembled?: unknown; timedOut?: boolean } = { timedOut: true };
    await handler(
      {
        kind: 'context_pack',
        protocol: 2,
        secret: 's',
        sessionId: 'sess-timed-out-skip',
        trigger: 'session-start:startup',
      },
      timedProgress as never,
    );
    expect(await getSessionContextState(engine, 'default', null, 'sess-timed-out-skip')).toBeNull();

    // When a pack degrades by deadline, standingEntities are banked but lastWakeAt does NOT advance.
    const deadlineHandler = makeContextPackIpcHandler(engine, 'default', { deadlineMs: -10 });
    await deadlineHandler({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'sess-deadline-degraded',
      entities: ['Alice Example'],
      trigger: 'session-start:startup',
    });
    const degradedState = await getSessionContextState(engine, 'default', null, 'sess-deadline-degraded');
    expect(degradedState?.standing_entities).toEqual(['Alice Example']);
    expect(degradedState?.last_wake_at).toBeNull();

    // When pack finishes BEFORE timeout (progress.assembled delivered) and a slow secondary section
    // triggers timeout afterward, upsertSessionContextState STILL runs for the delivered pack while
    // late secondary-section results do not mutate progress.assembled.core or .sections.
    const postPackProgress: { assembled?: unknown; timedOut?: boolean } = {};
    const slowSectionEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getConfig' || prop === 'getPage' || prop === 'listPages') {
          return async (...args: unknown[]) => {
            if (postPackProgress.assembled) postPackProgress.timedOut = true;
            return (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    await makeContextPackIpcHandler(slowSectionEngine, 'default', { firstSessionLane: 'owner' })(
      {
        kind: 'context_pack',
        protocol: 2,
        secret: 's',
        sessionId: 'sess-post-pack-timeout',
        entities: ['Alice Example'],
        trigger: 'session-start:startup',
        sections: ['nightly_learning', 'at_risk', 'standing_rules'],
      },
      postPackProgress as never,
    );
    expect(postPackProgress.timedOut).toBe(true);
    expect((postPackProgress.assembled as { core?: unknown }).core).toBeUndefined();
    expect((postPackProgress.assembled as { sections?: unknown }).sections).toBeUndefined();
    const deliveredState = await getSessionContextState(engine, 'default', null, 'sess-post-pack-timeout');
    expect(deliveredState?.standing_entities).toEqual(['Alice Example']);
    expect(deliveredState?.last_wake_at).toBeTruthy();
  });
});

describe('#10681 & #12266: single resolveEntitiesToPointers pass & batched overlaidBoundedRows', () => {
  test('assembleTurnContext runs resolveEntitiesToPointers once and batches overlaidBoundedRows in one snapshot batch call', async () => {
    const names = [
      ['people/alice-example', 'Alice Example'],
      ['people/bob-example', 'Bob Example'],
      ['people/carol-example', 'Carol Example'],
      ['people/dave-example', 'Dave Example'],
      ['people/erin-example', 'Erin Example'],
    ] as const;

    for (const [slug, title] of names) {
      const body = `${title} works on core systems.\n<!-- gbrain:facts:begin -->\n- ${title} is an engineer\n<!-- gbrain:facts:end -->`;
      await engine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
         VALUES ($1, 'default', 'person', $2, $3, '')`,
        [slug, title, body],
      );
    }

    const window = [
      {
        role: 'user' as const,
        text: 'Let us coordinate with Alice Example, Bob Example, Carol Example, Dave Example, and Erin Example today.',
      },
    ];

    // 1. Direct resolveEntitiesToPointers batching check for overlaidBoundedRows:
    let snapshotBatchCalls = 0;
    const batchSpied = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSnapshotsBatch') {
          return async (...args: Parameters<BrainEngine['readPageSnapshotsBatch']>) => {
            snapshotBatchCalls++;
            return target.readPageSnapshotsBatch(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const candidates = extractCandidatesFromWindow(window);
    const block = await resolveEntitiesToPointers(batchSpied, 'default', candidates, {
      suppression: 'slug-only',
      maxPointers: 10,
      excludePrivate: true,
    });
    expect(block).not.toBeNull();
    expect(block!.pointers.length).toBe(5);
    expect(snapshotBatchCalls).toBe(1);

    // 2. assembleTurnContext single resolveEntitiesToPointers pass check:
    let reflexNameReads = 0;
    let turnSnapshotBatchCalls = 0;
    const turnSpied = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readReflexPages') {
          return async (scope: Parameters<BrainEngine['readReflexPages']>[0], q: Parameters<BrainEngine['readReflexPages']>[1]) => {
            if (q.kind === 'names') reflexNameReads++;
            return target.readReflexPages(scope, q);
          };
        }
        if (prop === 'readPageSnapshotsBatch') {
          return async (...args: Parameters<BrainEngine['readPageSnapshotsBatch']>) => {
            turnSnapshotBatchCalls++;
            return target.readPageSnapshotsBatch(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const turn = await assembleTurnContext(turnSpied, {
      sourceId: 'default',
      window,
    });
    // Must only resolve once (NOT twice: pointers + volunteerContext)!
    expect(reflexNameReads).toBe(1);
    expect(turnSnapshotBatchCalls).toBe(1);
    // Top 3 as pointers, remaining 2 as volunteered (disjoint slugs).
    expect(turn.pointers.length).toBe(3);
    expect((turn.volunteered ?? []).length).toBe(2);
    const pointerSlugs = new Set(turn.pointers.map((p) => p.slug));
    for (const v of turn.volunteered ?? []) {
      expect(pointerSlugs.has(v.slug)).toBe(false);
    }
  });
});
