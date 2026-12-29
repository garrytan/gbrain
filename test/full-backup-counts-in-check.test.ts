/**
 * For a PGLite brain without a Git repository doctor's fix is a full backup, verified with the backup_coverage check:
 * the check has to see that the backup was made, for this brain and only while it is recent.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBackupCoverage } from '../src/commands/doctor/checks/backup-coverage.ts';
import { computeBackupCoverage } from '../src/core/backup/coverage.ts';
import { createPgliteBackup } from '../src/core/backup/snapshot.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

for (const folder of ['a plain folder', 'no folder'] as const) test(`the backup doctor asks for ends its warning on a brain with ${folder}`, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-full-backup-')));
  const home = join(root, '.gbrain'), content = join(root, 'content');
  const database = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
  for (const path of [home, content, join(root, 'archives')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify(database));
  const open = async <T>(run: (engine: PGLiteEngine) => Promise<T>) => {
    const engine = new PGLiteEngine();
    await engine.connect(database);
    try { return await run(engine); } finally { await engine.disconnect(); }
  };
  try {
    await withEnv({ GBRAIN_HOME: root, GBRAIN_BRAIN_ID: undefined, GBRAIN_BACKUP_CHECK: undefined, GBRAIN_BACKUP_CHECK_DAYS: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const before = await open(async engine => {
        await engine.initSchema();
        await engine.executeRaw("UPDATE sources SET local_path=$1, created_at=now() - interval '30 days' WHERE id='default'", [folder === 'no folder' ? null : content]);
        await engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'A note that lives in the database.', timeline: '' });
        return checkBackupCoverage(engine, { localOnly: true });
      });
      expect(before.status).toBe('warn');

      await createPgliteBackup({ output: join(root, 'archives', 'brain.gbrain-backup') });
      expect(existsSync(join(home, 'full-backup.json'))).toBe(true);

      await open(async engine => {
        expect((await checkBackupCoverage(engine, { localOnly: true })).status).toBe('ok');
        const at = (now?: Date) => computeBackupCoverage(engine, { localGitProbes: true, now });
        const fresh = await at();
        expect(fresh.totals.pages_at_risk).toBe(0);
        expect(fresh.assets.map(asset => asset.detail).join('\n')).toContain('brain.gbrain-backup');
        expect((await at(new Date(Date.now() + 31 * DAY_MS))).overall).toBe('warn');
        // A copy of the brain on Postgres keeps its id; the archive holds nothing saved there.
        const onPostgres = new Proxy(engine, { get: (target, key) => { const value = key === 'kind' ? 'postgres' : Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; } });
        expect((await computeBackupCoverage(onPostgres, { localGitProbes: true })).assets.map(asset => asset.detail).join('\n')).not.toContain('brain.gbrain-backup');
        await engine.executeRaw('UPDATE persistence_brain SET brain_id=gen_random_uuid() WHERE singleton=1');
        expect((await at()).overall).toBe('warn');
      });
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);
