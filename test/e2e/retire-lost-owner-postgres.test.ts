/**
 * #12976 and a shared Postgres brain: `--retire-lost-owner` is for PGLite, so on Postgres it is refused before anything
 * changes and nobody is ever retired there. On both engines: the v361 fence refuses a retired host's claim, submission and
 * the end it puts to a write, receipt cleanup keeps a retired owner's write (an older build's too), and a graduation copy
 * leaves the list of retired hosts behind.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { deactivatePersistence } from '../../src/core/persistence/deactivation.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { copyTable, detectTriggerBypass } from '../../src/core/persistence/graduation-copy.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { compactWriteReceipts } from '../../src/core/persistence/journal.ts';
import { submitRememberMutation } from '../../src/core/persistence/memory-mutations.ts';
import { confirmOwnerStopped, planOwnerRetirement, retireLostOwners } from '../../src/core/persistence/owner-retirement.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../../src/core/persistence/service.ts';
import { lostCallerWrites } from '../../src/core/repair/failed-writes.ts';
import { inventoryEntry } from '../helpers/graduation-copy-harness.ts';
import { managedBrain, settleManagedGitEffects } from '../helpers/managed-brain.ts';
import { atTerminal, databaseState, doctorChecks, machineCli, machineFiles, machineOk } from '../helpers/moved-brain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const RETIRE = ['sources', 'writer', 'deactivate', '--retire-lost-owner'];
const page = (body: string) => `---\ntitle: Example\ntype: note\n---\n\n${body}\n`;
const retireHost = (engine: BrainEngine, host: string) => engine.executeRaw('UPDATE persistence_brain SET retired_hosts=ARRAY[$1::uuid]', [host]);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`#12976 retired owner fence (${backend})`, () => {
    test('a retired host cannot own a worktree, submit a write or end one, for a local or a remote caller', () => managedBrain(async ({ engine, ctx }) => {
      const save = (sourceId: string, slug: string, remote: boolean) => submitPageMutation({ ...ctx, sourceId, remote, writeWaitMs: 8000 } as typeof ctx, { operation: 'put_page', params: { slug, content: page(slug), request_id: randomUUID() } })
        .then(() => 'saved', error => `${error.code} ${error.message}`);
      const host = localHostId();
      expect(await save('default', 'notes/before', false)).toBe('saved');
      await disposePersistenceConsumer(engine);
      const [{ id }] = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_worktrees WHERE state='active'");
      await engine.executeRaw("UPDATE persistence_worktrees SET owner_host_id=$1::uuid WHERE id=$2::uuid", [randomUUID(), id]);
      expect(await submitPageMutation({ ...ctx, writeWaitMs: 0 } as typeof ctx, { operation: 'put_page', params: { slug: 'notes/waits', content: page('Waits'), request_id: randomUUID() } }).then(() => 'saved', error => error.code)).toBe('write_pending');
      await retireHost(engine, host);
      for (const state of ['active', 'draining']) {
        await engine.executeRaw('UPDATE persistence_worktrees SET state=$1 WHERE id=$2::uuid', [state, id]);
        await expect(engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$1::uuid WHERE id=$2::uuid', [host, id])).rejects.toThrow('owner_retired');
      }
      for (const remote of [false, true]) expect(await save('default', 'notes/fenced', remote)).toContain('owner_retired');
      expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE slug='notes/fenced'")).toEqual([]);
      // What every build writes when it ends a write: its host in `consumer_host_id` on a commit, in the failure's `attempt` otherwise.
      const end = (sql: string) => engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(`UPDATE persistence_requests SET ${sql} WHERE slug='notes/waits'`, [host]); });
      await expect(end("state='committed',consumer_host_id=$1::uuid")).rejects.toThrow('owner_retired');
      for (const state of ['failed', 'conflict', 'cancelled']) await expect(end(`state='${state}',error_code='storage_error',error_detail=jsonb_build_object('attempt',jsonb_build_object('consumer_host_id',$1::text))`)).rejects.toThrow('owner_retired');
      expect(await engine.executeRaw("SELECT state FROM persistence_requests WHERE slug='notes/waits'")).toEqual([{ state: 'queued' }]);
    }, { databaseUrl }), 120_000);

    test('receipt cleanup keeps a write a retired owner left, and counts it as lost', () => managedBrain(async ({ engine, ctx }) => {
      for (const slug of ['notes/kept', 'notes/plain']) await submitPageMutation({ ...ctx, writeWaitMs: 8000 } as typeof ctx, { operation: 'put_page', params: { slug, content: page(slug), request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("UPDATE persistence_effects SET state='committed' WHERE state<>'committed'");
        await tx.executeRaw(`UPDATE persistence_requests SET state='failed', completed_at=now()-interval '400 days', error_code=CASE slug WHEN 'notes/kept' THEN 'owner_retired' ELSE 'cancelled' END WHERE slug LIKE 'notes/%'`);
      });
      // The statement an older build compacts a receipt with; it reads the refusal as a busy receipt and moves on.
      const older = () => engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw("UPDATE persistence_requests SET intent=NULL,compacted=true,error_message=NULL WHERE slug='notes/kept'"); });
      expect(await older().then(() => null, error => error.code)).toBe('55P03');
      await compactWriteReceipts(engine, 0);
      expect(await engine.executeRaw("SELECT slug, compacted, intent IS NOT NULL AS content FROM persistence_requests WHERE slug LIKE 'notes/%' ORDER BY slug"))
        .toEqual([{ slug: 'notes/kept', compacted: false, content: true }, { slug: 'notes/plain', compacted: true, content: false }]);
      expect((await engine.listCompactableReceipts<{ slug: string }>(0)).map(row => row.slug)).not.toContain('notes/kept');
      expect((await lostCallerWrites(engine, ['default'])).lost).toMatchObject([{ source_id: 'default', operation: 'put_page', reason: 'owner_retired', count: 1 }]);
      // Once the same write has landed, the retention applies to the one it replaces.
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(`INSERT INTO persistence_requests SELECT (jsonb_populate_record(r, jsonb_build_object('id',gen_random_uuid(),'request_id',gen_random_uuid(),'state','committed','error_code',NULL,'completed_at',now(),
          'sequence',(SELECT max(sequence)+1 FROM persistence_requests)))).* FROM persistence_requests r WHERE slug='notes/kept'`);
      });
      await compactWriteReceipts(engine, 1);
      expect(await engine.executeRaw("SELECT compacted FROM persistence_requests WHERE slug='notes/kept' AND state='failed'")).toEqual([{ compacted: true }]);
    }, { databaseUrl }), 120_000);

    test('a graduated brain keeps no list of retired hosts, so any machine may join it', async () => {
      const source = await isolatedSharedSkillsEngine(), target = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await retireHost(source.engine, randomUUID());
        await copyTable({ source: source.engine, target: target.engine }, inventoryEntry('persistence_brain'), { bypass: await detectTriggerBypass(target.engine), runId: randomUUID() } as never);
        expect(await target.engine.executeRaw('SELECT retired_hosts::text[] AS hosts FROM persistence_brain')).toEqual([{ hosts: [] }]);
      } finally { await source.close(); await target.close(); }
    }, 120_000);
  });
}

describe.skipIf(!testBackends().includes('postgres'))('#12976 a shared Postgres brain', () => {
  const homes: string[] = [];
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>, engine: BrainEngine;
  beforeEach(async () => { brain = await isolatedPersistencePostgres(requirePostgresTestDatabase()); engine = brain.engine; }, 120_000);
  afterEach(async () => { await brain?.close(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
  function machine(name: string): string {
    const home = mkdtempSync(join(tmpdir(), `gb-shared-${name}-`)); homes.push(home);
    mkdirSync(join(home, '.gbrain')); mkdirSync(join(home, 'brain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: brain.databaseUrl, embedding_disabled: true }));
    return home;
  }
  const hostId = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', 'host.json'), 'utf8')).id as string;
  const state = async (home: string): Promise<string> => (await machineOk(home, ['sources', 'writer', 'status', '--json'])).admin_state;
  /** The owner (`lost`) of the default source, and a machine (`here`) whose save waits for it. */
  async function lostOwner() {
    const lost = machine('lost'), here = machine('here');
    await machineOk(lost, ['sources', 'writer', 'claim', 'default', '--path', join(lost, 'brain'), '--admin-intent', 'writer_claim', '--expected-state', await state(lost), '--json']);
    await machineOk(lost, ['sources', 'writer', 'activate', '--confirm-quiesced', '--admin-intent', 'writer_activate', '--expected-state', await state(lost), '--json']);
    await machineOk(lost, ['put', 'notes/seed', '--json'], page('Seed.'));
    expect((await machineCli(here, ['put', 'notes/waiting', '--wait', '0', '--json'], page('Waiting.'))).code).toBe(10);
    await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day'");
    return { lost, here };
  }

  test('the takeover is refused before anything changes, also when its steps are called on their own, and the message says what works meanwhile', async () => {
    const { lost, here } = await lostOwner();
    const everything = async () => ({ here: machineFiles(here), lost: machineFiles(lost), database: await databaseState(engine) });
    const admin = ['--admin-intent', 'writer_deactivate', '--expected-state', await state(here)], id = hostId(lost).slice(0, 8), before = await everything();
    for (const copied of [[], ['--copied-identity']]) for (const [args, stdin] of [[['--dry-run']], [admin], [admin, `${id}\n`]] as Array<[string[], string?]>) {
      const run = await machineCli(here, [...RETIRE, ...copied, ...args, '--json'], stdin);
      expect({ args, code: run.code }).toEqual({ args, code: 1 });
      expect(JSON.parse(run.stdout)).toMatchObject({ code: 'invalid_params', message: expect.stringContaining('shared Postgres database, so nothing changed'), suggestion: expect.stringContaining('set GBRAIN_HOME') });
    }
    expect((await machineCli(here, [...RETIRE, ...admin, '--yes'], `${id}\n`)).code).not.toBe(0);
    expect((await atTerminal(here, ['gbrain', ...RETIRE, ...admin].join(' '), id)).code).toBe(1);
    const [{ worktree }] = await engine.executeRaw<{ worktree: string }>("SELECT id::text AS worktree FROM persistence_worktrees WHERE state='active'");
    const plan = { owners: [{ host_id: hostId(lost), worktree_ids: [worktree], source_ids: ['default'], last_active: null }], worktrees: [worktree], copiedIdentity: false };
    const refused = { code: 'invalid_params', message: expect.stringContaining('works only on a PGLite brain') };
    await withEnv({ GBRAIN_HOME: here }, async () => {
      await expect(planOwnerRetirement(engine, { copiedIdentity: false })).rejects.toMatchObject(refused);
      await expect(confirmOwnerStopped(engine, { copiedIdentity: false }, ['gbrain'])).rejects.toMatchObject(refused);
      for (const dryRun of [true, false]) await expect(deactivatePersistence(engine, { dryRun, retireLostOwner: { copiedIdentity: false } })).rejects.toMatchObject(refused);
      await expect(engine.transaction(tx => retireLostOwners(tx, plan, hostId(here)))).rejects.toMatchObject(refused);
    });
    expect(await everything()).toEqual(before);
  }, 300_000);

  test('the waiting save publishes once gbrain runs with the lost machine\'s folder, as the message says', async () => {
    const { lost } = await lostOwner();
    const restored = machine('restored');
    cpSync(join(lost, '.gbrain'), join(restored, '.gbrain'), { recursive: true });
    await machineOk(restored, ['put', 'notes/restored', '--json'], page('Restored.'));
    expect(await engine.executeRaw("SELECT slug FROM persistence_requests WHERE state='committed' AND slug<>'notes/seed' ORDER BY slug")).toEqual([{ slug: 'notes/restored' }, { slug: 'notes/waiting' }]);
    expect(readFileSync(join(lost, 'brain', 'notes', 'waiting.md'), 'utf8')).toContain('Waiting.');
  }, 300_000);

  test('gbrain doctor does not offer the takeover', async () => {
    const { lost, here } = await lostOwner();
    await engine.executeRaw('DELETE FROM persistence_consumers WHERE host_id=$1::uuid', [hostId(lost)]);
    await engine.executeRaw("UPDATE persistence_worktrees SET heartbeat_at=now()-interval '2 days'");
    await engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw("UPDATE persistence_requests SET completed_at=completed_at-interval '2 days', published_at=published_at-interval '2 days' WHERE state='committed'"); });
    const checks = await doctorChecks(here);
    expect(checks.owner_host_stale).toMatchObject({ status: 'warn', message: expect.stringContaining("run gbrain with the owner's GBRAIN_HOME") });
    expect(JSON.stringify(checks)).not.toContain('--retire-lost-owner');
  }, 300_000);

  test('with nobody retired, one machine saves the fact another left waiting', async () => {
    const root = join(machine('root'), 'brain'), [owner, other] = [machine('owner'), machine('other')];
    const ctx = { engine, sourceId: 'default', remote: false, config: { engine: 'postgres', embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} }, writeWaitMs: 0 } as never;
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await withEnv({ GBRAIN_HOME: owner }, async () => { await registerLocalWriter(engine, 'cli'); await claimWorktree(engine, 'default', root); });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
    await withEnv({ GBRAIN_HOME: other }, async () => {
      await registerLocalWriter(engine, 'cli');
      let release = () => {};
      installFaultHook(point => point === 'consumer:claiming' ? new Promise<void>((_, reject) => { release = () => reject(new Error('stopped')); }) : undefined);
      await expect(submitRememberMutation(ctx, { fact: 'Shared example fact', entity: 'people/example', provenance: 'test', visibility: 'private', request_id: randomUUID() }, 0)).rejects.toMatchObject({ code: 'write_pending' });
      release(); await disposePersistenceConsumer(engine).finally(() => installFaultHook(undefined));
    });
    const left = () => engine.executeRaw("SELECT state FROM persistence_requests WHERE operation='remember'");
    expect(await left()).toEqual([{ state: 'queued' }]);
    await withEnv({ GBRAIN_HOME: owner }, async () => {
      startPersistenceConsumer(engine, { engine: 'postgres', embedding_disabled: true });
      for (let i = 0; i < 200 && (await left())[0].state !== 'committed'; i++) await Bun.sleep(50);
      await disposePersistenceConsumer(engine);
    });
    expect(await left()).toEqual([{ state: 'committed' }]);
    expect(await engine.executeRaw('SELECT retired_hosts::text[] AS hosts FROM persistence_brain')).toEqual([{ hosts: [] }]);
  }, 120_000);
});
