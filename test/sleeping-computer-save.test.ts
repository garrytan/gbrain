/**
 * #14793: every save locks one counter row. A computer that fell asleep in the middle of taking in a save kept that row
 * locked for the pool's five minutes, so no other computer could save and the lost computer could not be released.
 * Postgres now ends whatever holds that row and is idle for `COUNTER_IDLE_MS`. The locks need Postgres; the wording of the wait runs on both engines.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { admitWrite, lockCounters } from '../src/core/persistence/journal.ts';
import { COUNTER_IDLE_MS } from '../src/core/engine-sql/persistence-journal.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { topologyTransaction } from '../src/core/persistence/topology-transaction.ts';
import { declarePublication } from '../src/core/persistence/publication-deadline.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { put } from './helpers/wave-fixture.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const protocol = (engine: BrainEngine, sql: string, params: unknown[] = []) =>
  engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(sql, params); });
const idleLimit = async (tx: BrainEngine) => (await tx.executeRaw<{ ms: number }>("SELECT setting::int AS ms FROM pg_settings WHERE name='idle_in_transaction_session_timeout'"))[0]!.ms;

async function loseComputer(engine: BrainEngine): Promise<string> {
  await disposePersistenceConsumer(engine);
  const lost = randomUUID();
  await protocol(engine, 'UPDATE persistence_worktrees SET owner_host_id=$1::uuid', [lost]);
  await protocol(engine, 'UPDATE persistence_host_bindings SET host_id=$1::uuid', [lost]);
  return lost;
}
const release = async (engine: BrainEngine, lost: string) => runPersistenceAdministration(engine, 'writer_release',
  { admin_intent: 'writer_release', expected_state: await writerAdminState(engine), lost_owner: lost });

async function admission({ engine, ctx }: ManagedBrain, slug: string, requestId: string) {
  const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
  const authority = await submissionAuthority(ctx, 'put_page', 'default', source!.incarnation, slug);
  const intent = { slug, content: 'Body.' };
  return { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default', sourceIncarnation: source!.incarnation, slug, pageId: null, requestId, callerIntent: intent, intent };
}

/** A transaction stopped with the counter row locked, as on a computer that went to sleep there. */
function asleep(engine: BrainEngine, declare: (tx: BrainEngine) => Promise<unknown>) {
  let locked!: () => void, wake!: () => void;
  const holding = new Promise<void>(resolve => { locked = resolve; }), woken = new Promise<void>(resolve => { wake = resolve; });
  const ended = engine.transaction(async tx => {
    await declare(tx);
    await lockCounters(tx, ['brain']);
    locked();
    await woken;
    await tx.executeRaw('SELECT 1');
  }).then(() => 'committed', () => 'ended');
  return { holding, wake: async () => { wake(); return ended; } };
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? DATABASE_URL : undefined;
  const brain = (name: string, run: (brain: ManagedBrain) => Promise<void>) => test(name, () => managedBrain(run, { databaseUrl }), 180_000);

  describe(`a computer asleep in the middle of a save (${backend})`, () => {
    brain('whoever holds the row every save needs may be idle for 15 seconds on Postgres, unless it writes files or moves folders under the lock', async ({ engine }) => {
      const session = await engine.transaction(idleLimit);
      const held = (before: (tx: BrainEngine) => Promise<unknown>) => engine.transaction(async tx => { await before(tx); await lockCounters(tx, ['brain']); return idleLimit(tx); });
      const setTo = (value: string) => (tx: BrainEngine) => tx.executeRaw("SELECT set_config('idle_in_transaction_session_timeout',$1,true)", [value]);
      const bounded = engine.kind === 'postgres' ? COUNTER_IDLE_MS : session;
      expect(await held(async () => undefined)).toBe(bounded);
      expect(await held(declarePublication)).toBe(session);
      expect(await topologyTransaction(engine, async tx => { await lockCounters(tx, ['brain']); return idleLimit(tx); })).toBe(session);
      if (engine.kind === 'postgres') {
        expect(await held(setTo('0'))).toBe(COUNTER_IDLE_MS);
        expect(await held(setTo('2s'))).toBe(2_000);
      }
      expect(await engine.transaction(idleLimit)).toBe(session);
    });

    brain('the refused release says how long the save it was in the middle of still counts', async lab => {
      const { engine, ctx } = lab;
      await put(ctx, 'notes/one', 'Body.');
      const lost = await loseComputer(engine);
      const claim = (minutes: number) => protocol(engine, "UPDATE persistence_effects SET state='running', execution_token=gen_random_uuid(), claim_expires_at=now()+$1::int*interval '1 minute' WHERE kind='git'", [minutes]);
      await claim(6);
      await expect(release(engine, lost)).rejects.toMatchObject({ code: 'owner_unavailable', message: expect.stringContaining('in the middle of a save'), suggestion: expect.stringContaining('wait 6 minutes') });
      await claim(-1);
      await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version) VALUES($1::uuid,1,'n','serve','full','/example/host.json','/example','0.0.0')`, [lost]);
      await expect(release(engine, lost)).rejects.toMatchObject({ code: 'owner_unavailable', message: expect.stringContaining('is running gbrain now'), suggestion: expect.stringContaining('wait 1 minute ') });
      await engine.executeRaw('DELETE FROM persistence_consumers WHERE host_id=$1::uuid', [lost]);
      expect(await release(engine, lost)).toMatchObject({ released: true });
    });

    if (backend !== 'postgres') return;

    brain('the release waits until Postgres ends the save, then goes through, and the other computer saves', async lab => {
      const { engine, ctx } = lab;
      await put(ctx, 'notes/one', 'Body.');
      const lost = await loseComputer(engine);
      const sleeper = asleep(engine, declarePersistenceProtocol);
      await sleeper.holding;
      await expect(put(ctx, 'notes/two', 'Sent meanwhile.')).rejects.toMatchObject({ detail: 'database_contention' });
      expect(await release(engine, lost)).toMatchObject({ released: true });
      await put(ctx, 'notes/two', 'From the new computer.');
      expect(await sleeper.wake()).toBe('ended');
    });

    brain('a release that never gets the lock changes nothing and names the reason', async lab => {
      const { engine, ctx } = lab;
      await put(ctx, 'notes/one', 'Body.');
      const lost = await loseComputer(engine);
      const older = asleep(engine, declarePublication);
      await older.holding;
      await expect(release(engine, lost)).rejects.toMatchObject({ code: 'owner_unavailable', reason: 'database_contention', suggestion: expect.stringContaining('five minutes') });
      expect(await older.wake()).toBe('committed');
      expect(await engine.executeRaw('SELECT owner_host_id::text AS host FROM persistence_worktrees')).toEqual([{ host: lost }]);
      expect(await release(engine, lost)).toMatchObject({ released: true });
    });

    brain('a save that Postgres ended is taken in again under its request id, once', async lab => {
      const { engine } = lab;
      const id = randomUUID();
      let attempts = 0;
      const row = await admitWrite(engine, await admission(lab, 'notes/again', id), undefined, undefined, { beforeAdmit: async tx => {
        if (++attempts > 1) return;
        await tx.executeRaw("SELECT set_config('idle_in_transaction_session_timeout','200ms',true)");
        await Bun.sleep(800);
      } });
      expect({ attempts, id: row.request_id }).toEqual({ attempts: 2, id });
      expect(await engine.executeRaw('SELECT count(*)::int AS n FROM persistence_requests WHERE request_id=$1::uuid', [id])).toEqual([{ n: 1 }]);
      expect(await engine.executeRaw("SELECT outstanding_count::int AS n FROM persistence_counters WHERE key='brain'")).toEqual([{ n: 1 }]);
    });

    brain('a computer that slept past the limit learns that its save must be read, and nothing was saved', async lab => {
      const { engine } = lab;
      const id = randomUUID();
      await expect(admitWrite(engine, await admission(lab, 'notes/slept', id), undefined, undefined, { beforeAdmit: () => Bun.sleep(COUNTER_IDLE_MS + 1_500) }))
        .rejects.toMatchObject({ code: 'write_outcome_unknown' });
      expect(await engine.executeRaw('SELECT 1 FROM persistence_requests WHERE request_id=$1::uuid', [id])).toEqual([]);
    });
  });
}
