/**
 * A pass that its own process stopped (a consumer shutting down, a post-import pause) gives its Git effect back ready to
 * run. It used to wait 30 s, as after a lost connection, so the page's file stayed uncommitted for that long after a restart
 * and a test that settled its effects right after stopping the consumer ran out its own 30 s wait.
 * Seams: the managed brain's journal and effect runner; the fault hook stops the pass where the effect would complete.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { EFFECT_FAULT_POINTS, installFaultHook } from '../src/core/persistence/fault-points.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

afterEach(() => installFaultHook(undefined));

const slug = 'notes/alice-example';
const gitEffect = async (engine: BrainEngine) => (await engine.executeRaw<{ state: string; attempts: number; wait_ms: number }>(`SELECT e.state,e.attempts,
  GREATEST(0,EXTRACT(EPOCH FROM e.next_attempt_at-now())*1000)::int AS wait_ms
  FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE e.kind='git' AND r.slug=$1`, [slug]))[0]!;
const pass = ({ engine, ctx }: ManagedBrain, signal?: AbortSignal) => runPersistenceEffects(engine, ctx.config, { hostId: localHostId(), limit: 1, signal });

/** A saved page whose Git effect is the only one ready, with no consumer running. */
async function savedPage({ engine, ctx }: ManagedBrain) {
  installFaultHook(point => { if (point === EFFECT_FAULT_POINTS.git) throw new Error('not yet'); });
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: '---\ntype: note\ntitle: Alice Example\n---\n\nBody.\n' } });
  await disposePersistenceConsumer(engine);
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw("UPDATE persistence_effects SET next_attempt_at=CASE WHEN kind='git' THEN now() ELSE now()+interval '1 hour' END");
  });
}

for (const backend of testBackends()) {
  describe(`a stopped effect pass (${backend})`, () => {
    const brain = (run: (brain: ManagedBrain) => Promise<void>) => managedBrain(run, backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {});

    test('gives its Git effect back at once, and the next pass completes it', async () => {
      await brain(async managed => {
        await savedPage(managed);
        const stop = new AbortController();
        installFaultHook(point => { if (point === EFFECT_FAULT_POINTS.git) { stop.abort(); stop.signal.throwIfAborted(); } });
        await pass(managed, stop.signal);
        expect(await gitEffect(managed.engine)).toMatchObject({ state: 'queued', wait_ms: 0 });

        installFaultHook(undefined);
        await pass(managed);
        expect(await gitEffect(managed.engine)).toMatchObject({ state: 'committed' });
      });
    }, 120_000);

    test('a connection lost without a stop still waits before the next try', async () => {
      await brain(async managed => {
        await savedPage(managed);
        installFaultHook(point => { if (point === EFFECT_FAULT_POINTS.git) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' }); });
        await pass(managed);
        const effect = await gitEffect(managed.engine);
        expect(effect.state).toBe('queued');
        expect(effect.wait_ms).toBeGreaterThan(20_000);
      });
    }, 120_000);
  });
}
