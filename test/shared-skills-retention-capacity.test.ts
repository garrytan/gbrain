import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { persistenceSocketPathForConfig, startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { createPersistenceIpcProvider } from '../src/core/persistence/provider.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { assertSharedSkillRetentionCapacity, sharedSkillRetentionCapacity, sharedSkillRetentionStatus,
  SHARED_SKILL_RETENTION_LIMITS, type SkillRetentionCapacity } from '../src/core/shared-skills/retention.ts';
import { withTransportFixture } from './fixtures/shared-skills-transports.ts';

async function checkCapacity(databaseUrl?: string) {
  await withTransportFixture(async fixture => {
    await fixture.seed();
    await fixture.seed('hidden');
    const capacity = await sharedSkillRetentionCapacity(fixture.engine, 'default', fixture.incarnation);
    const status = await sharedSkillRetentionStatus(fixture.engine, 'default', fixture.incarnation);
    for (const key of Object.keys(capacity) as Array<keyof SkillRetentionCapacity>) expect(capacity[key]).toBe(status[key]);
    expect(capacity.retained_revisions).toBe(1);
    expect(capacity.brain_retained_revisions).toBe(2);
    expect(capacity.retained_bytes).toBeGreaterThan(0);
    expect(capacity.brain_retained_bytes).toBeGreaterThan(capacity.retained_bytes);
    const blocked = { ...capacity, retained_bytes: SHARED_SKILL_RETENTION_LIMITS.sourceBytes };
    expect(() => assertSharedSkillRetentionCapacity(blocked, 1, 1)).toThrow('storage budget');
    try { assertSharedSkillRetentionCapacity(blocked, 1, 1); }
    catch (error) { expect(error).toMatchObject({ code: 'skill_retention_capacity', detail: undefined }); }
    const indexes = await fixture.engine.executeRaw<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname='shared_skill_revision_lease_target_idx'");
    expect(indexes).toHaveLength(1);
    expect(indexes[0].indexdef).toContain('(source_id, source_incarnation, pack_id, name, revision, expires_at)');
  }, databaseUrl);
}

test('lightweight capacity matches exact scoped and global retention accounting on PGLite', () => checkCapacity(), 120_000);
test.skipIf(!process.env.DATABASE_URL)('Postgres capacity and target-lease indexing match full retention accounting',
  () => checkCapacity(process.env.DATABASE_URL), 120_000);

async function checkPrunePreview(databaseUrl?: string) {
  const home = mkdtempSync(join(tmpdir(), 'skill-prune-preview-'));
  try {
    await withEnv({ HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'db') };
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl, config.database_path);
      try {
        const root = join(home, 'content');
        mkdirSync(root);
        const [source] = await engine.executeRaw<{ incarnation: string }>("UPDATE sources SET local_path=$1 WHERE id='default' RETURNING incarnation", [root]);
        await claimWorktree(engine, 'default', root);
        await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
        const call = (name: string, params: Record<string, unknown>) => handleToolCall(engine, name, params, { sourceId: 'default' });
        const revisions: string[] = [];
        for (let i = 0; i <= SHARED_SKILL_RETENTION_LIMITS.recentPerSkill; i++) {
          const result = await call('put_skill', {
            source_id: 'default', source_incarnation: source.incarnation, pack_id: 'example-pack', name: 'alpha',
            request_id: randomUUID(), expected_revision: revisions.at(-1) ?? null,
            files: [{ path: 'skills/alpha/SKILL.md', file_class: 'prose', content: `---\nname: alpha\ndescription: Synthetic fixture\n---\n\nRevision ${i}\n` }],
          }) as { revision: string };
          revisions.push(result.revision);
        }
        await disposePersistenceConsumer(engine);
        await call('retain_skill_revision', {
          source_id: 'default', source_incarnation: source.incarnation, pack_id: 'example-pack', name: 'alpha', revision: revisions[0], hours: 1,
        });
        await engine.executeRaw("UPDATE shared_skill_revision_leases SET expires_at=now()-interval '1 minute' WHERE revision=$1::uuid", [revisions[0]]);
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
            "UPDATE shared_skill_revisions SET created_at=now()-interval '48 hours' WHERE revision=$1::uuid", [revisions[0]]), TEST_WRITE_ATTRIBUTION);
        });
        const stored = async () => (await engine.executeRaw<{ revision: string }>('SELECT revision FROM shared_skill_revisions')).map(row => row.revision).sort();
        const leases = () => engine.executeRaw('SELECT revision FROM shared_skill_revision_leases');
        expect(await call('get_skill_retention', {})).toMatchObject({ eligible_revisions: 1, pruned_revisions: 0 });
        expect(await stored()).toEqual([...revisions].sort());
        expect(await leases()).toEqual([{ revision: revisions[0] }]);
        await expect(call('prune_skill_revisions', { dry_run: true })).rejects.toMatchObject({ code: 'invalid_params' });
        if (!databaseUrl) {
          const provider = await createPersistenceIpcProvider(engine, config);
          const received: string[] = [];
          const binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, {
            ...provider, dispatch(request) { received.push(request.operation); return provider.dispatch(request); },
          });
          try {
            const options = { brain: 'host', cwd: root, source: 'default' };
            expect((await maybeDelegateLocalOperation('get_skill_retention', {}, config, options)).handled).toBe(true);
            await expect(maybeDelegateLocalOperation('prune_skill_revisions', { dry_run: true }, config, options))
              .rejects.toMatchObject({ code: 'invalid_params' });
            expect(received).toEqual(['get_skill_retention']);
          } finally { binding?.close(); }
        }
        expect(await stored()).toEqual([...revisions].sort());
        expect(await leases()).toEqual([{ revision: revisions[0] }]);
        expect(await call('prune_skill_revisions', {})).toMatchObject({ pruned_revisions: 1 });
        expect(await stored()).toEqual(revisions.slice(1).sort());
        expect(await leases()).toEqual([]);
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('local prune refuses a preview without deleting eligible history on PGLite', () => checkPrunePreview(), 120_000);
test.skipIf(!process.env.DATABASE_URL)('local prune refuses a preview without deleting eligible history on Postgres',
  () => checkPrunePreview(process.env.DATABASE_URL), 120_000);
