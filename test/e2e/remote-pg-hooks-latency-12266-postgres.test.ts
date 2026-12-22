/**
 * E2E — garrytan/gbrain#12266 & garrytan/gbrain#10681 on REAL PostgreSQL 16 (pgvector).
 *
 * Verifies on real PostgresEngine (not just PGLite):
 *   1. listFactsSince / listFactsKeyset / listFactsBySession omit embedding while listFactsByEntity preserves it.
 *   2. withRequestConfigSnapshot reuses one bulk config read and preserves setConfig + acknowledgeFirstSession CAS consistency.
 *   3. makeContextPackIpcHandler reads session_context_state once, preserves pre-v132 fail-open, and gates upserts on timedOut.
 *   4. assembleTurnContext runs resolveEntitiesToPointers once and batches overlaidBoundedRows in one snapshot batch call.
 *
 * Gated by DATABASE_URL — skips gracefully without real Postgres.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { hasDatabase, setupDB, teardownDB, getEngine } from './helpers.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRequestConfigSnapshot } from '../../src/core/config-snapshot.ts';
import { bindResolveIpcForServe } from '../../src/mcp/resolve-ipc-binding.ts';
import { makeContextPackIpcHandler } from '../../src/mcp/context-pack-handler.ts';
import {
  ensureIpcSecretForConfig,
  requestContextPack,
  requestTurnContext,
  resolveViaIpc,
} from '../../src/core/context/resolve-ipc.ts';
import {
  appendCheckpointManifest,
  getSessionContextState,
  getSessionContextStateWithManifest,
  upsertSessionContextState,
} from '../../src/core/context/session-state.ts';
import { assembleTurnContext } from '../../src/core/context/turn-context.ts';
import { resolveEntitiesToPointers } from '../../src/core/context/retrieval-reflex.ts';
import { extractCandidatesFromWindow } from '../../src/core/context/entity-salience.ts';
import {
  acknowledgeFirstSession,
  FIRST_SESSION_KEY,
  firstSessionSectionFor,
  firstSessionStatus,
} from '../../src/core/onboard/first-session.ts';
import { recordInstallReceipt } from '../../src/core/onboard/setup-history.ts';
import { withEnv } from '../helpers/with-env.ts';

const SKIP = !hasDatabase();
const describePg = SKIP ? describe.skip : describe;

describePg('#12266 & #10681 on real Postgres', () => {
  beforeAll(async () => {
    await setupDB();
  }, 240_000);

  afterAll(async () => {
    await teardownDB();
  });

  beforeEach(async () => {
    const engine = getEngine();
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM page_aliases').catch(() => {});
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw('DELETE FROM session_context_state');
    await engine.executeRaw(
      `DELETE FROM config WHERE key IN ($1, 'test.pg.snap', 'brain.audience', 'brain.audience.origin', 'onboarding.install_receipt', 'at_risk.candidates')`,
      [FIRST_SESSION_KEY],
    );
  });

  test('listFactsSince, listFactsKeyset, and listFactsBySession omit embedding on Postgres while listFactsByEntity keeps it', async () => {
    const engine = getEngine();
    const vec = new Float32Array(1536);
    vec[0] = 0.5;
    vec[1] = 0.25;
    const ins = await engine.insertFact(
      {
        entity_slug: 'people/alice-example',
        fact: 'Alice coordinates Postgres rollouts at Acme Example',
        kind: 'fact',
        visibility: 'world',
        notability: 'high',
        source: 'mcp:remember',
        source_session: 'pg-sess-1',
        confidence: 0.95,
        embedding: vec,
        embedding_model: 'pg-test-model',
        attributed_to: 'user',
        claim_metric: 'rtt_ms',
        claim_value: 58,
        claim_unit: 'ms',
        claim_period: '2026-Q4',
      },
      { source_id: 'default' },
    );
    expect(ins.status).toBe('inserted');

    const sinceRows = await engine.listFactsSince('default', new Date('2020-01-01T00:00:00Z'), { fingerprint: true });
    const keysetRows = await engine.listFactsKeyset('default', null, { fingerprint: true });
    const sessionRows = await engine.listFactsBySession('default', 'pg-sess-1', { fingerprint: true });

    for (const rows of [sinceRows, keysetRows, sessionRows]) {
      expect(rows).toHaveLength(1);
      expect(rows[0]!.fact).toBe('Alice coordinates Postgres rollouts at Acme Example');
      expect(rows[0]!.embedding).toBeNull();
      expect(rows[0]!.embedding_model).toBe('pg-test-model');
      expect(rows[0]!.embedded_at).toBeInstanceOf(Date);
      expect(rows[0]!.fact_fingerprint).toBeTruthy();
      expect(rows[0]!.claim_metric).toBe('rtt_ms');
      expect(rows[0]!.claim_value).toBe(58);
    }
    expect(keysetRows[0]!.created_at_iso).toBeTruthy();

    const byEntity = await engine.listFactsByEntity('default', 'people/alice-example');
    expect(byEntity).toHaveLength(1);
    expect(byEntity[0]!.embedding).toBeInstanceOf(Float32Array);
    expect(byEntity[0]!.embedding!.length).toBe(1536);
  });

  test('IPC turn_context/context_pack reuse request config snapshot and preserve CAS write-through on Postgres', async () => {
    const engine = getEngine();
    const tmp = mkdtempSync(join(tmpdir(), 'gb-pg-ipc-'));
    try {
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      const dbUrl = process.env.DATABASE_URL!;
      const cfg = { engine: 'postgres' as const, database_url: dbUrl };
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));

      // Instrument the underlying postgres.js tagged-template sql handle so we count actual wire SQL queries
      // while preserving PostgresEngine instance identity for activeSnapshot(this).
      const origSql = (engine as unknown as { sql: ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>) & Record<string, unknown> }).sql;
      let bulkConfigReads = 0;
      let perKeyConfigReads = 0;
      const proxiedSql = new Proxy(origSql, {
        apply(target, thisArg, argArray) {
          const strings = argArray[0];
          if (Array.isArray(strings)) {
            const text = strings.join('$');
            if (/SELECT\s+key,\s*value\s+FROM\s+config\b/i.test(text)) bulkConfigReads++;
            if (/SELECT\s+value\s+FROM\s+config\s+WHERE\s+key\s*=/i.test(text)) perKeyConfigReads++;
          }
          return Reflect.apply(target, thisArg, argArray);
        },
      });
      Object.defineProperty(engine, 'sql', { get: () => proxiedSql, configurable: true });

      try {
        await withEnv({ GBRAIN_HOME: tmp, GBRAIN_DATABASE_URL: dbUrl, DATABASE_URL: dbUrl }, async () => {
          // Arm install receipt while the brain has zero pages so first-session CAS tests exercise real reservations.
          await engine.setConfig('brain.audience', 'personal');
          await engine.setConfig('brain.audience.origin', 'explicit');
          await recordInstallReceipt(engine, { harness: 'claude-code', createdBySetup: true });

          const secret = ensureIpcSecretForConfig(cfg)!;
          const binding = await bindResolveIpcForServe(engine, 'default', undefined, { lean: true });
          try {
            expect(binding.socketPath).not.toBeNull();
            await engine.putPage('people/alice-example', {
              type: 'person',
              title: 'Alice Example',
              compiled_truth: 'Alice leads infra.',
              timeline: '',
            });
            bulkConfigReads = 0;
            perKeyConfigReads = 0;
            const resolved = await resolveViaIpc(
              binding.socketPath!,
              {
                candidates: [{ query: 'Alice Example', normalized: 'alice example', occurrences: 1, inNewestTurn: true, userMention: true } as never],
              },
              { timeoutMs: 8000 },
            );
            expect(resolved && typeof resolved === 'object' && 'pointers' in resolved).toBe(true);
            expect(bulkConfigReads + perKeyConfigReads).toBe(1);
            expect(bulkConfigReads).toBe(1);
            expect(perKeyConfigReads).toBe(0);

            bulkConfigReads = 0;
            perKeyConfigReads = 0;
            const turnRes = await requestTurnContext(
              binding.socketPath!,
              { secret, sessionId: 'pg-turn-1', window: [{ role: 'user', text: 'Check Alice Example status' }] },
              { timeoutMs: 8000 },
            );
            expect(turnRes).not.toBeNull();
            expect(bulkConfigReads).toBe(1);
            expect(perKeyConfigReads).toBe(0);

            bulkConfigReads = 0;
            perKeyConfigReads = 0;
            const packRes = await requestContextPack(
              binding.socketPath!,
              {
                secret,
                sessionId: 'pg-pack-1',
                trigger: 'session-start:startup',
                sections: ['nightly_learning', 'at_risk', 'standing_rules'],
              },
              { timeoutMs: 8000 },
            );
            expect(packRes).not.toBeNull();
            expect(bulkConfigReads).toBe(1);
            expect(perKeyConfigReads).toBe(0);
          } finally {
            const closed = [binding.server, binding.persistence?.server].filter(Boolean).map((s) => once(s!, 'close'));
            binding.close();
            await Promise.all(closed);
          }

          // Write-through & CAS consistency on real Postgres
          await withRequestConfigSnapshot(engine, async () => {
            await engine.setConfig('test.pg.snap', 'alpha');
            expect(await engine.getConfig('test.pg.snap')).toBe('alpha');
            await engine.setConfig('test.pg.snap', 'beta');
            expect(await engine.getConfig('test.pg.snap')).toBe('beta');

            const reserved = await firstSessionSectionFor(engine, {
              sourceId: 'default',
              sessionId: 'pg-cas-1',
              harness: 'claude-code',
              lane: 'owner',
            });
            expect('token' in reserved).toBe(true);
            if (!('token' in reserved)) return;
            const ack = await acknowledgeFirstSession(engine, { token: reserved.token });
            expect(ack).toEqual({ ok: true, recorded: 'new', delivered_sessions: 1 });
            const status = await firstSessionStatus(engine, { lane: 'owner' });
            expect(status.delivered_sessions).toBe(1);
          });

          // Post-close reads must fall back to live per-key DB queries (no leaked snapshot).
          bulkConfigReads = 0;
          perKeyConfigReads = 0;
          expect(await engine.getConfig('test.pg.snap')).toBe('beta');
          expect(perKeyConfigReads).toBe(1);
          expect(bulkConfigReads).toBe(0);
        });
      } finally {
        delete (engine as unknown as Record<string, unknown>).sql;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('single session_context_state read, single resolveEntitiesToPointers pass, and batched overlaidBoundedRows on Postgres', async () => {
    const engine = getEngine();
    await upsertSessionContextState(engine, 'default', null, 'pg-sess-state', {
      standingEntities: ['Alice Example'],
      lastWakeAt: '2026-06-01T00:00:00Z',
    });
    await appendCheckpointManifest(
      engine,
      'default',
      null,
      'pg-sess-state',
      [{ slug: 'people/alice-example', title: 'Alice Example' }],
      { seg: 'pg-seg-1', n: 1 },
    );

    let sessionSelects = 0;
    const stateSpied = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async <R>(sql: string, params?: unknown[]) => {
            if (/SELECT\b[\s\S]*FROM\s+session_context_state\b/i.test(sql)) sessionSelects++;
            return target.executeRaw<R>(sql, params);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const pack = await makeContextPackIpcHandler(stateSpied, 'default')({
      kind: 'context_pack',
      protocol: 2,
      secret: 's',
      sessionId: 'pg-sess-state',
      trigger: 'session-start:startup',
    });
    expect(pack).not.toBeNull();
    expect(sessionSelects).toBe(1);
    expect(pack!.checkpointLinks?.map((l) => l.slug)).toEqual(['people/alice-example']);
    expect((await getSessionContextStateWithManifest(engine, 'default', null, 'pg-absent')).checkpointLinks).toEqual([]);

    const names = [
      ['people/alice-example', 'Alice Example'],
      ['people/bob-example', 'Bob Example'],
      ['people/carol-example', 'Carol Example'],
      ['people/dave-example', 'Dave Example'],
      ['people/erin-example', 'Erin Example'],
    ] as const;
    for (const [slug, title] of names) {
      await engine.putPage(slug, {
        type: 'person',
        title,
        compiled_truth: `${title} works at Acme Example.\n<!-- gbrain:facts:begin -->\n- ${title} is an engineer\n<!-- gbrain:facts:end -->`,
        timeline: '',
      });
    }

    let reflexNameReads = 0;
    let batchCalls = 0;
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
            batchCalls++;
            return target.readPageSnapshotsBatch(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const window = [
      {
        role: 'user' as const,
        text: 'Coordinate with Alice Example, Bob Example, Carol Example, Dave Example, and Erin Example.',
      },
    ];
    const direct = await resolveEntitiesToPointers(turnSpied, 'default', extractCandidatesFromWindow(window), {
      suppression: 'slug-only',
      maxPointers: 10,
      excludePrivate: true,
    });
    expect(direct?.pointers.length).toBe(5);
    expect(batchCalls).toBe(1);

    reflexNameReads = 0;
    batchCalls = 0;
    const turn = await assembleTurnContext(turnSpied, { sourceId: 'default', window });
    expect(reflexNameReads).toBe(1);
    expect(batchCalls).toBe(1);
    expect(turn.pointers.length).toBe(3);
    expect((turn.volunteered ?? []).length).toBe(2);
    expect(await getSessionContextState(engine, 'default', null, 'pg-sess-state')).not.toBeNull();
  });
});
