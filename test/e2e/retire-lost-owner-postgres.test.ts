/**
 * #12976 on both engines: the v360 fence refuses a retired host's claim and commit and readmits it through a prepared
 * transfer, `retired_hosts` survives a graduation copy, and receipt cleanup keeps a retired owner's write. On Postgres, a
 * shared skill the lost owner had queued is kept and the new owner saves its own. Several real
 * machines on one Postgres brain are in retire-lost-owner-machines-postgres.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { deactivatePersistence } from '../../src/core/persistence/deactivation.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { copyTable, detectTriggerBypass } from '../../src/core/persistence/graduation-copy.ts';
import { localHostId } from '../../src/core/persistence/identity.ts';
import { compactWriteReceipts } from '../../src/core/persistence/journal.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { activateSharedSkillPersistence } from '../../src/core/persistence/skill-activation.ts';
import { resolveRepairScope } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { submitSharedSkillMutation } from '../../src/core/shared-skills/publication.ts';
import { lostCallerWrites } from '../../src/core/repair/failed-writes.ts';
import { inventoryEntry } from '../helpers/graduation-copy-harness.ts';
import { managedBrain, settleManagedGitEffects } from '../helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const page = (body: string) => `---\ntitle: Example\ntype: note\n---\n\n${body}\n`;
const retireHost = (engine: BrainEngine, host: string) => engine.executeRaw('UPDATE persistence_brain SET retired_hosts=ARRAY[$1::uuid]', [host]);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`#12976 retired owner fence (${backend})`, () => {
    test('a retired host cannot own a worktree or commit, for a local or a remote caller, until a prepared transfer readmits it', () => managedBrain(async ({ engine, ctx }) => {
      const save = (slug: string, remote: boolean) => submitPageMutation({ ...ctx, remote, writeWaitMs: 8000 } as typeof ctx, { operation: 'put_page', params: { slug, content: page(slug), request_id: randomUUID() } })
        .then(() => 'saved', error => `${error.code}`);
      const host = localHostId();
      expect(await save('notes/before', false)).toBe('saved');
      const [{ id }] = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM persistence_worktrees WHERE state='active'");
      await engine.executeRaw("UPDATE persistence_worktrees SET owner_host_id=$1::uuid WHERE id=$2::uuid", [randomUUID(), id]);
      await retireHost(engine, host);
      await expect(engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$1::uuid WHERE id=$2::uuid', [host, id])).rejects.toThrow('owner_retired');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false');
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('no-folder','no-folder')");
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
      for (const remote of [false, true]) {
        const saved = await submitPageMutation({ ...ctx, sourceId: 'no-folder', remote, writeWaitMs: 8000 } as typeof ctx, { operation: 'put_page', params: { slug: 'notes/fenced', content: page('Fenced'), request_id: randomUUID() } }).then(() => 'saved', error => String(error.code));
        expect(saved).toBe('owner_retired');
      }
      expect(await engine.executeRaw("SELECT 1 FROM pages WHERE source_id='no-folder'")).toEqual([]);
      await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE id=$1::uuid", [id]);
      await engine.executeRaw("UPDATE persistence_worktrees SET state='active',owner_host_id=$1::uuid WHERE id=$2::uuid", [host, id]);
      expect(await save('notes/readmitted', false)).toBe('saved');
    }, { databaseUrl }), 120_000);

    test('receipt cleanup keeps a write a retired owner left, and counts it as lost', () => managedBrain(async ({ engine, ctx }) => {
      for (const slug of ['notes/kept', 'notes/plain']) await submitPageMutation({ ...ctx, writeWaitMs: 8000 } as typeof ctx, { operation: 'put_page', params: { slug, content: page(slug), request_id: randomUUID() } });
      await settleManagedGitEffects(engine);
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw("UPDATE persistence_effects SET state='committed' WHERE state<>'committed'");
        await tx.executeRaw(`UPDATE persistence_requests SET state='failed', completed_at=now()-interval '400 days', error_code=CASE slug WHEN 'notes/kept' THEN 'owner_retired' ELSE 'cancelled' END WHERE slug LIKE 'notes/%'`);
      });
      await compactWriteReceipts(engine, 0);
      expect(await engine.executeRaw("SELECT slug, compacted, intent IS NOT NULL AS content FROM persistence_requests WHERE slug LIKE 'notes/%' ORDER BY slug"))
        .toEqual([{ slug: 'notes/kept', compacted: false, content: true }, { slug: 'notes/plain', compacted: true, content: false }]);
      expect((await engine.listCompactableReceipts<{ slug: string }>(0)).map(row => row.slug)).not.toContain('notes/kept');
      expect((await lostCallerWrites(engine, ['default'])).lost).toMatchObject([{ source_id: 'default', operation: 'put_page', reason: 'owner_retired', count: 1 }]);
    }, { databaseUrl }), 120_000);

    test('the list of retired hosts survives a graduation copy', async () => {
      const source = await isolatedSharedSkillsEngine(), target = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const host = randomUUID();
        await retireHost(source.engine, host);
        await copyTable({ source: source.engine, target: target.engine }, inventoryEntry('persistence_brain'), { bypass: await detectTriggerBypass(target.engine), runId: randomUUID() } as never);
        expect(await target.engine.executeRaw('SELECT retired_hosts::text[] AS hosts FROM persistence_brain')).toEqual([{ hosts: [host] }]);
      } finally { await source.close(); await target.close(); }
    }, 120_000);

    if (backend === 'postgres') test('a queued shared skill is kept and never published, and the new owner saves skills once it claims the source', () => managedBrain(async ({ engine, ctx, root }) => {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      const save = (name: string, waitMs: number) => submitSharedSkillMutation({ ...ctx, writeWaitMs: waitMs } as typeof ctx, 'put_skill', { request_id: randomUUID(), expected_revision: null, source_id: 'default', source_incarnation: incarnation, pack_id: 'example', name,
        files: [{ path: `skills/${name}/SKILL.md`, file_class: 'prose', content: `---\nname: ${name}\ndescription: Prepare a ${name}\ntriggers: [${name}]\n---\n\nText of ${name}.\n` }] });
      // The old machine accepted the change and stopped before it published it.
      let release = () => {};
      installFaultHook(point => point === 'consumer:claiming' ? new Promise<void>((_, reject) => { release = () => reject(new Error('stopped')); }) : undefined);
      expect(await save('weekly-brief', 0).then(() => 'sent', error => error.code)).toBe('write_pending');
      release(); await disposePersistenceConsumer(engine).finally(() => installFaultHook(undefined));
      await engine.executeRaw("UPDATE persistence_consumers SET renewed_at=now()-interval '1 day'");
      const home = mkdtempSync(join(tmpdir(), 'gb-skill-owner-'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          expect((await deactivatePersistence(engine, { retireLostOwner: { copiedIdentity: false } })).retirement).toMatchObject({ writes: { waiting: 1 } });
          await runPersistenceAdministration(engine, 'writer_claim' as never, { source_id: 'default', path: root, admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
          // As after a writer transfer, sharing skills is activated again for the new owner; until then a skill save is refused.
          await expect(save('daily-brief', 20_000)).rejects.toMatchObject({ code: 'writer_not_quiesced' });
          await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
          await save('daily-brief', 20_000);
          expect(readFileSync(join(root, 'skills', 'daily-brief', 'SKILL.md'), 'utf8')).toContain('Text of daily-brief.');
          const listed = await (await repairRunner(engine, { apply: false, logger: ctx.logger })).run('failed-writes', await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default' });
          expect(listed).toMatchObject({ affected: 0, listing: [{ class: 'review' }] });
          expect(Buffer.from((listed.listing![0].write as any).content.proposals[0].files[0].content, 'base64').toString()).toContain('Text of weekly-brief.');
          expect(existsSync(join(root, 'skills', 'weekly-brief'))).toBe(false);
          await disposePersistenceConsumer(engine);
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }, { databaseUrl }), 180_000);

    if (backend === 'postgres') test('a claim after the takeover refuses a folder that holds another source nobody has claimed', () => managedBrain(async ({ engine }) => {
      const [home, folder, free] = ['home', 'folder', 'free'].map(name => mkdtempSync(join(tmpdir(), `gb-claim-${name}-`)));
      mkdirSync(join(folder, 'other'));
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await deactivatePersistence(engine, { retireLostOwner: { copiedIdentity: false } });
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false');
          await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('other','other',$1)", [join(folder, 'other')]);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
          const claim = async (path: string) => runPersistenceAdministration(engine, 'writer_claim' as never, { source_id: 'default', path, admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
          const before = await engine.executeRaw('SELECT id, local_path FROM sources ORDER BY id');
          await expect(claim(folder)).rejects.toMatchObject({ code: 'overlapping_path' });
          expect(await engine.executeRaw('SELECT id, local_path FROM sources ORDER BY id')).toEqual(before);
          expect(readdirSync(folder)).toEqual(['other']);
          await claim(free);
          expect(await engine.executeRaw("SELECT local_path FROM sources WHERE id='default'")).toEqual([{ local_path: realpathSync(free) }]);
          await disposePersistenceConsumer(engine);
        });
      } finally { for (const dir of [home, folder, free]) rmSync(dir, { recursive: true, force: true }); }
    }, { databaseUrl }), 120_000);

    if (backend === 'postgres') test('the machine that owns every checkout has nothing to retire', () => managedBrain(async ({ engine }) => {
      const before = await engine.executeRaw('SELECT id::text, state, owner_host_id::text FROM persistence_worktrees');
      await expect(runPersistenceAdministration(engine, 'writer_deactivate' as never, { retire_lost_owner: true, dry_run: true })).rejects.toThrow('same gbrain id');
      expect(await engine.executeRaw('SELECT id::text, state, owner_host_id::text FROM persistence_worktrees')).toEqual(before);
    }, { databaseUrl }), 120_000);
  });
}
