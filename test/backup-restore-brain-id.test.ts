/**
 * A new-brain restore gives the restored brain a FRESH brain id, so the restored copy and the original are never the
 * same brain to a shared-skills member or a receipt. One table, two engines:
 *
 * - PGLite: the real restore step (`quarantineSharedSkillRestore`) re-rolls `persistence_brain.brain_id`.
 * - Postgres: the restore tool does not manage a Postgres brain (it keeps pg_dump / pg_restore) and refuses by name,
 *   changing nothing; a restored Postgres database is a new database whose operator re-issues authority.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { quarantineSharedSkillRestore } from '../src/core/shared-skills/restore.ts';
import { createPgliteBackup } from '../src/core/backup/snapshot.ts';
import { writeInstallReceipt } from '../src/core/agent-install/state.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

let temporary: string;
beforeAll(() => { temporary = mkdtempSync(join(tmpdir(), 'gbrain-brain-id-')); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

describe('a new-brain restore makes a fresh brain id', () => {
  test('PGLite: the restore step re-rolls the shared brain identity', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    try {
      await engine.initSchema();
      const memory = join(temporary, 'pglite-memory');
      mkdirSync(memory);
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [memory]);
      await claimWorktree(engine, 'default', memory);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      const read = async () => (await engine.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1'))[0]!.brain_id;
      const archived = await read();
      const restored = await engine.transaction(tx => quarantineSharedSkillRestore(tx, 'restore-id'));
      expect(restored).toMatchObject({ mode: 'new_brain', previous_brain_id: archived });
      expect(restored!.brain_id).not.toBe(archived);
      expect(await read()).toBe(restored!.brain_id);
    } finally { await engine.disconnect(); }
  }, 60_000);

  test('Postgres: the restore tool refuses by name and changes nothing; the database dump route is named', async () => {
    // With DATABASE_URL (GBRAIN_TEST_ALLOW_DATABASE_URL=1, the elig-pg container) the step runs inside a real Postgres transaction.
    const engine = new PostgresEngine();
    const url = process.env.DATABASE_URL;
    if (url) { assertSafeE2eDatabaseUrl(url); await engine.connect({ engine: 'postgres', database_url: url }); }
    try {
      await expect(url ? engine.transaction(tx => quarantineSharedSkillRestore(tx, 'restore-id')) : quarantineSharedSkillRestore(engine, 'restore-id'))
        .rejects.toMatchObject({ code: 'pglite_required' });
    } finally { if (url) await engine.disconnect(); }
    const root = join(temporary, 'pg-home');
    mkdirSync(join(root, '.gbrain'), { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    writeInstallReceipt({ format_version: 1, installation_id: randomUUID(), root, harness: 'grok-bot', source_id: 'managed',
      database_path: join(root, '.gbrain', 'brain.pglite'), state: 'ready', initialized: true, adopted: false, managed_paths: [], owned_files: {},
      native: { skill_id: 'old-skill', routine_id: 'old-routine', verification: 'unverified' }, search_mode_confirmation_required: false,
      created_at: now, updated_at: now });
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://user-example@db.example.invalid/brain' }));
    const refusal = await createPgliteBackup({ output: join(temporary, 'pg.gbrain-backup'), root }).then(() => null, (error: Error) => error as Error & { reason?: string });
    expect(refusal?.reason).toBe('pglite_required');
    expect(refusal?.message).toContain('pg_dump');
  });
});
