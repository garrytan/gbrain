/**
 * A PGLite brain that an engine switch left at its path was never moved, and doctor never offers to delete it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: `gbrain config set database_url` (or `gbrain init` with a Postgres URL) on a PGLite install points
 *    config.json at Postgres and copies no pages; the store stays at ~/.gbrain/brain.pglite holding them. doctor's
 *    pglite_leftovers then reports it as not moved, names the command that switched and the move, and offers no
 *    delete (fix_unavailable_reason operator_judgement). An unreadable switch record still counts. Control: a store
 *    without the record (the legacy copier's old store) keeps the consent-gated `rm -rf`.
 * 2. Fails when: doctor says "Your brain moved to Postgres" and offers the agent `rm -rf ~/.gbrain/brain.pglite` for
 *    the only copy of the pages, as on master.
 * 3. Existing coverage: pglite-leftovers-check and doctor-pglite-leftovers-fix-7145 cover the legacy copier's store
 *    and graduation's retained copy, never a store a switch left behind.
 * 4. Seams: none for the CLI cases (real subprocesses, hermetic GBRAIN_HOME; the `config set` URL is a closed loopback
 *    port that nothing dials). The init case needs Postgres (a fresh scratch database from DATABASE_URL; this arm is
 *    listed in test/postgres-unit-arms.txt). The record cases call doctor's local-audits entry on a synthetic home.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { withEnv } from './helpers/with-env.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { homeDirInWorktreeEntry } from '../src/commands/doctor/checks/local-audits.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';

// PGLite cold start + initSchema in a subprocess takes 5-20 s on a loaded machine; a Postgres init up to a minute.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 240_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const RECORD = '.gbrain-engine-switch.json';
const databaseUrl = process.env.DATABASE_URL;
const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-leftover-not-moved-'));
  homes.push(dir);
  return dir;
}

async function gbrain(dir: string, args: string[], stdin?: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_GRADUATION_RUN']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: dir, env,
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** A PGLite brain at ~/.gbrain/brain.pglite holding one page. */
async function pgliteBrainWithAPage(): Promise<string> {
  const dir = home();
  expect((await gbrain(dir, ['init', '--pglite', '--no-embedding'])).code).toBe(0);
  expect((await gbrain(dir, ['put', 'notes/retro', '--content-origin', 'user_said'], '---\ntitle: Retro\n---\nRetro notes.\n')).code).toBe(0);
  return dir;
}

async function leftoverCheck(dir: string) {
  const r = await gbrain(dir, ['doctor', '--only', 'pglite_leftovers', '--json']);
  const check = (JSON.parse(r.stdout).checks as Array<Record<string, unknown>>).find(c => c.name === 'pglite_leftovers');
  return { r, check: check as { status: string; message: string; fix?: unknown; fix_unavailable_reason?: string } };
}

/** doctor's local-audits entry on a synthetic home whose config.json is on Postgres and which holds ~/.gbrain/brain.pglite. */
async function auditStore(record: string | null): Promise<Check> {
  const dir = home();
  const store = join(dir, '.gbrain', 'brain.pglite');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'PG_VERSION'), '17\n');
  if (record !== null) writeFileSync(join(store, RECORD), record);
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://localhost:9/brain' }));
  const checks = (await withEnv({ GBRAIN_HOME: dir, GBRAIN_GRADUATION_RUN: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined },
    () => homeDirInWorktreeEntry.run({} as DoctorContext))) as Check[];
  return checks.find(c => c.name === 'pglite_leftovers')!;
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('a PGLite brain an engine switch left behind', () => {
  test('config set database_url: doctor says it was not moved and offers no delete; the store keeps its pages', async () => {
    const dir = await pgliteBrainWithAPage();
    const store = join(dir, '.gbrain', 'brain.pglite');
    expect((await gbrain(dir, ['config', 'set', 'database_url', 'postgresql://localhost:9/gbrain_left_behind'])).code).toBe(0);
    const { r, check } = await leftoverCheck(dir);
    expect(check, r.stderr).toBeDefined();
    expect(check.status).toBe('warn');
    expect(check.message).toContain(`the PGLite brain at ${store}`);
    expect(check.message).toContain('was not moved: `gbrain config set database_url` pointed config.json at Postgres');
    expect(check.message).toContain(`gbrain config set database_path ${store}`);
    expect(check.message).toContain('deleting it would lose them');
    expect(check.fix).toBeUndefined();
    expect(check.fix_unavailable_reason).toBe('operator_judgement');
    expect(existsSync(join(store, 'PG_VERSION'))).toBe(true);
  });

  test('an unreadable record still counts; control: the legacy copier\'s store keeps the consent-gated delete', async () => {
    const unreadable = await auditStore('{not json');
    expect(unreadable.status).toBe('warn');
    expect(unreadable.message).toContain('was not moved: an engine switch pointed config.json at Postgres');
    expect(unreadable.fix).toBeUndefined();
    expect(unreadable.fix_unavailable_reason).toBe('operator_judgement');
    const legacy = await auditStore(null);
    expect(legacy.fix).toMatchObject({ argv: ['rm', '-rf', expect.stringMatching(/brain\.pglite$/)], consent: ['destructive'] });
    expect(legacy.message).not.toContain('was not moved');
  });

  describe.skipIf(!databaseUrl)('gbrain init with a Postgres URL (Postgres)', () => {
    const admin = databaseUrl ? (assertSafeE2eDatabaseUrl(databaseUrl), postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} })) : null;
    const created: string[] = [];
    afterAll(async () => {
      for (const name of created) await admin!.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      await admin?.end();
    });

    test('init --url on a PGLite install: doctor says it was not moved and offers no delete', async () => {
      const name = `gbrain_test_left_behind_${randomUUID().replace(/-/g, '')}`;
      await admin!.unsafe(`CREATE DATABASE ${name}`);
      created.push(name);
      const url = new URL(databaseUrl!); url.pathname = `/${name}`;
      const dir = await pgliteBrainWithAPage();
      const init = await gbrain(dir, ['init', '--url', url.toString(), '--no-embedding']);
      expect(init.code, init.stderr).toBe(0);
      const { r, check } = await leftoverCheck(dir);
      expect(check, r.stderr).toBeDefined();
      expect(check.message).toContain('was not moved: `gbrain init` pointed config.json at Postgres');
      expect(check.fix).toBeUndefined();
      expect(existsSync(join(dir, '.gbrain', 'brain.pglite', 'PG_VERSION'))).toBe(true);
    });
  });
});
