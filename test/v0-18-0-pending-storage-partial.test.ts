import { afterAll, beforeAll, spyOn, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';
import * as factory from '../src/core/engine-factory.ts';
import * as config from '../src/core/config.ts';
import * as schema from '../src/commands/migrations/in-process.ts';
import { loadCompletedMigrations } from '../src/core/preferences.ts';
import { v0_18_0 } from '../src/commands/migrations/v0_18_0.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('a pending copy with no backend keeps the migration partial', async () => {
  await engine.executeRaw(`CREATE TABLE file_migration_ledger (
    file_id integer PRIMARY KEY, storage_path_old text, storage_path_new text, status text)`);
  await engine.executeRaw(`INSERT INTO file_migration_ledger VALUES (1, 'leaf', 'grove/leaf', 'pending')`);
  const home = mkdtempSync(join(tmpdir(), 'orchard-ledger-'));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const server = {
        kind: 'postgres', executeRaw: engine.executeRaw.bind(engine),
        async connect() {}, async disconnect() {},
      } as unknown as BrainEngine;
      const setup = spyOn(schema, 'runMigrateOnlyCore').mockResolvedValue({ engine: 'postgres' });
      const settings = spyOn(config, 'loadConfig').mockReturnValue({ engine: 'postgres' });
      const create = spyOn(factory, 'createEngine').mockResolvedValue(server);
      const run = () => v0_18_0.orchestrator({ yes: true, dryRun: false, noAutopilotInstall: true });
      try {
        const result = await run();
        expect(result.phases[1]?.detail).toContain('files pending');
        expect(await engine.executeRaw('SELECT status FROM file_migration_ledger')).toEqual([{ status: 'pending' }]);
        const last = () => loadCompletedMigrations().filter(row => row.version === v0_18_0.version).at(-1);
        expect([result.status, last()?.status]).toEqual(['partial', 'partial']);
        await engine.executeRaw("UPDATE file_migration_ledger SET status = 'complete'");
        expect((await run()).status).toBe('complete');
        expect(last()?.status).toBe('complete');
      } finally {
        create.mockRestore();
        settings.mockRestore();
        setup.mockRestore();
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
