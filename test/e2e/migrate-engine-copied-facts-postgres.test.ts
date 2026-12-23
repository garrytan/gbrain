/** test/migrate-engine-copied-facts.serial.test.ts on real Postgres, in both directions of the legacy copier. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { readAsEveryone, seedRelatedRows, storedRows } from '../helpers/migrate-copied-facts.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const DB_URL = process.env.DATABASE_URL ?? '';

(hasDatabase() ? describe : describe.skip)('gbrain migrate copies facts on Postgres 16', () => {
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | undefined, local: PGLiteEngine | undefined, root: string;

  beforeAll(() => { assertSafeE2eDatabaseUrl(DB_URL); });
  afterEach(async () => {
    await local?.disconnect();
    await brain?.close();
    brain = undefined;
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    rmSync(root, { recursive: true, force: true });
  });
  afterAll(async () => { await brain?.close(); });

  const move = async (source: BrainEngine, down: boolean) => {
    const home = join(root, 'home');
    return withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      saveConfig(down ? { engine: 'postgres', database_url: brain!.databaseUrl } : { engine: 'pglite', database_path: join(root, 'unused') });
      _resetCliExitVerdictForTests();
      await runMigrateEngine(source, down ? ['--to', 'pglite', '--path', join(root, 'target', 'brain.pglite')] : ['--to', 'postgres', '--url', brain!.databaseUrl]);
      return { exit: currentExitCode(), engine: loadConfigFileOnly()?.engine };
    });
  };
  const start = async (down: boolean): Promise<BrainEngine> => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-copied-facts-pg-'));
    brain = await isolatedPersistencePostgres(DB_URL);
    local = new PGLiteEngine();
    if (!down) { await local.connect({}); await local.initSchema(); }
    return down ? brain.engine : local;
  };

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: every reader gets the same rows after the move, and nothing stored is lost', async (_direction, down) => {
    const source = await start(down);
    await seedRelatedRows(source);
    const before = await readAsEveryone(source), stored = await storedRows(source);
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    const target: BrainEngine = down ? local! : brain!.engine;
    expect(await readAsEveryone(target)).toEqual(before);
    expect(await storedRows(target)).toEqual(stored);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: a brain with folder rules is refused', async (_direction, down) => {
    const source = await start(down);
    await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING");
    await source.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'partners/', ARRAY['member:bob-example'], 1)");
    await expect(move(source, down)).rejects.toThrow('This brain has folder rules');
  }, 300_000);
});
