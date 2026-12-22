/**
 * #12976 on both engines: the v360 fence refuses a retired host's claim and commit and readmits it through a prepared
 * transfer, `retired_hosts` survives a graduation copy, receipt cleanup keeps a retired owner's write, and Postgres
 * (where the owner may still be running against the same database) refuses `--retire-lost-owner`.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { copyTable, detectTriggerBypass } from '../../src/core/persistence/graduation-copy.ts';
import { localHostId } from '../../src/core/persistence/identity.ts';
import { compactWriteReceipts } from '../../src/core/persistence/journal.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { lostCallerWrites } from '../../src/core/repair/failed-writes.ts';
import { inventoryEntry } from '../helpers/graduation-copy-harness.ts';
import { managedBrain, settleManagedGitEffects } from '../helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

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
        await tx.executeRaw(`UPDATE persistence_requests SET state='failed', completed_at=now()-interval '400 days', error_code=CASE slug WHEN 'notes/kept' THEN 'owner_retired' ELSE 'cancelled' END WHERE slug LIKE 'notes/%'`);
      });
      await compactWriteReceipts(engine, 0);
      expect(await engine.executeRaw("SELECT slug, compacted, intent IS NOT NULL AS content FROM persistence_requests WHERE slug LIKE 'notes/%' ORDER BY slug"))
        .toEqual([{ slug: 'notes/kept', compacted: false, content: true }, { slug: 'notes/plain', compacted: true, content: false }]);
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

    if (backend === 'postgres') test('Postgres refuses --retire-lost-owner and names writer transfer', () => managedBrain(async ({ engine }) => {
      const before = await engine.executeRaw('SELECT id::text, state, owner_host_id::text FROM persistence_worktrees');
      for (const params of [{ dry_run: true }, { confirm_owner_stopped: true }]) await expect(runPersistenceAdministration(engine, 'writer_deactivate' as never, { retire_lost_owner: true, ...params })).rejects.toThrow(/only on a PGLite brain|admin-intent/);
      expect(await engine.executeRaw('SELECT id::text, state, owner_host_id::text FROM persistence_worktrees')).toEqual(before);
    }, { databaseUrl }), 120_000);
  });
}
