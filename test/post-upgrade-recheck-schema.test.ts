/**
 * A PGLite brain with every upgrade step recorded and a schema from before v234: the v0.53.0 re-check reads
 * `persistence_host_bindings.git_durability`, so the schema has to be migrated before it runs, not after.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCli } from './helpers/cli-spawn.ts';

const work = mkdtempSync(join(tmpdir(), 'gbrain-recheck-schema-'));
const home = join(work, 'home');
const datastore = join(home, '.gbrain', 'brain.pglite');
let engine: PGLiteEngine;

const gbrain = (...args: string[]) => runCli(args, { home, cwd: home, timeoutMs: 120_000, env: { GBRAIN_NO_AUTOPILOT_INSTALL: '1' } });
async function schemaVersion(): Promise<string | null> {
  await engine.connect({ database_path: datastore });
  try { return await engine.getConfig('version'); } finally { await engine.disconnect(); }
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  const notes = join(home, 'notes');
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, 'one.md'), '---\ntitle: One\ntype: note\n---\n# One\n');
  for (const args of [['init', '--pglite', '--no-embedding', '--non-interactive'], ['sources', 'add', 'notes', '--path', notes], ['apply-migrations', '--yes', '--no-autopilot-install']]) {
    const run = await gbrain(...args);
    expect(run.exitCode, run.stderr).toBe(0);
  }
  await engine.connect({ database_path: datastore });
  await engine.executeRaw('ALTER TABLE persistence_host_bindings DROP COLUMN git_durability');
  await engine.setConfig('version', '233');
  await engine.disconnect();
  cpSync(datastore, join(work, 'old.pglite'), { recursive: true });
}, 300_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(work, { recursive: true, force: true });
});

test('gbrain post-upgrade migrates the schema before the re-check and finishes', async () => {
  const run = await gbrain('post-upgrade');
  expect(run.exitCode, run.stderr).toBe(0);
  expect(await schemaVersion()).toBe(String(LATEST_VERSION));
}, 180_000);

test('without --yes the run names the command that migrates the schema and changes nothing', async () => {
  rmSync(datastore, { recursive: true, force: true });
  cpSync(join(work, 'old.pglite'), datastore, { recursive: true });
  const run = await gbrain('apply-migrations', '--no-autopilot-install');
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain('Error [migrations_pending]');
  expect(run.stderr).toMatch(/Fix: gbrain apply-migrations .*--yes/);
  expect(await schemaVersion()).toBe('233');
}, 180_000);
