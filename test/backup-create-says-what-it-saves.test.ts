/**
 * `gbrain backup create` copies the brain that the other commands use, and says when no restore would take the archive.
 * A Postgres address in the environment or in `.env` in the gbrain home is refused, because config.json then names a brain
 * that is not in use. The real command runs in child processes; the Postgres address is made up and never reached.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRepoBrain } from './helpers/backup-brain.ts';
import { createPgliteBackup, restorePgliteBackup } from '../src/core/backup/snapshot.ts';

const ADDRESS = 'postgresql://example:made-up@127.0.0.1:1/brain';
let temporary: string, clean: string;

const homeOf = (name: string): string => {
  const root = join(temporary, name);
  cpSync(clean, root, { recursive: true });
  configure(root);
  return root;
};
const configure = (root: string): void => writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite') }), { mode: 0o600 });

async function create(root: string, set: Record<string, string> = {}, cwd = temporary) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/DATABASE_URL$|_API_KEY$|^GBRAIN_(BRAIN_ID|SOURCE)$/.test(key)) env[key] = value;
  Object.assign(env, { HOME: root, GBRAIN_HOME: root, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SELF_UPGRADE_MODE: 'off', NO_COLOR: '1', ...set });
  const archive = join(temporary, `${randomUUID()}.gbrain-backup`);
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts'), 'backup', 'create', '--output', archive, '--json'], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exit: await child.exited, archive: existsSync(archive), said: JSON.parse(stdout.trim().split('\n').at(-1) || '{}') as Record<string, any>, all: stdout + stderr };
}

beforeAll(async () => {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-backup-says-')));
  clean = join(temporary, 'clean');
  mkdirSync(join(clean, '.gbrain'), { recursive: true, mode: 0o700 });
  configure(clean);
  await openRepoBrain(clean, async engine => {
    await engine.initSchema();
    await engine.putPage('notes/example', { type: 'note', title: 'Example', compiled_truth: 'A saved note.' });
  });
}, 120_000);
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

describe('a Postgres address outside config.json', () => {
  for (const [name, variable, inFile] of [['GBRAIN_DATABASE_URL', 'GBRAIN_DATABASE_URL', false], ['DATABASE_URL', 'DATABASE_URL', false], ['.env in the gbrain home', 'GBRAIN_DATABASE_URL', true]] as const) {
    test(`${name}: refused with the pg_dump steps, and nothing is written`, async () => {
      const root = homeOf(`env-${name.replace(/\W+/g, '-')}`);
      if (inFile) writeFileSync(join(root, '.gbrain', '.env'), `${variable}=${ADDRESS}\n`, { mode: 0o600 });
      const r = await create(root, inFile ? {} : { [variable]: ADDRESS });
      expect({ exit: r.exit, archive: r.archive, ok: r.said.ok, reason: r.said.reason }).toEqual({ exit: 1, archive: false, ok: false, reason: 'pglite_required' });
      expect(r.said.message).toContain(variable);
      expect(r.said.message).toContain('pg_dump');
      expect(r.said.message).toContain('To copy the local brain named in config.json instead');
      expect(r.all).not.toContain('made-up');
    }, 60_000);
  }

  test('without config.json it is refused the same way', async () => {
    const root = homeOf('no-config');
    rmSync(join(root, '.gbrain', 'config.json'));
    const r = await create(root, { GBRAIN_DATABASE_URL: ADDRESS });
    expect({ exit: r.exit, reason: r.said.reason, steps: String(r.said.message).includes('pg_dump') }).toEqual({ exit: 1, reason: 'pglite_required', steps: true });
  }, 60_000);

  test('none, or one in the .env of the project in the current folder: the local brain is copied', async () => {
    const root = homeOf('local'), project = join(temporary, 'project');
    mkdirSync(project);
    writeFileSync(join(project, '.env'), `DATABASE_URL=${ADDRESS}\n`);
    for (const cwd of [temporary, project]) {
      const r = await create(root, {}, cwd);
      expect({ exit: r.exit, archive: r.archive, ok: r.said.ok, blockers: r.said.restore_blockers }).toEqual({ exit: 0, archive: true, ok: true, blockers: [] });
    }
  }, 120_000);
});

describe('a file change that was interrupted and never finished', () => {
  /** The row an interrupted change of a source's folder leaves. */
  const interrupt = (root: string) => openRepoBrain(root, async engine => {
    await engine.executeRaw(`INSERT INTO persistence_topology_changes(principal_id,request_id,digest,operation,source_id,state,recovery)
      VALUES($1::uuid,$2::uuid,'fixture','rebind','default','recovering','{}'::jsonb)`, [randomUUID(), randomUUID()]);
  });

  test('the archive is written, and the answer says that no restore takes it and how to finish the change', async () => {
    const root = homeOf('interrupted');
    await interrupt(root);
    const r = await create(root);
    expect({ exit: r.exit, archive: r.archive, ok: r.said.ok, blockers: r.said.restore_blockers?.length }).toEqual({ exit: 0, archive: true, ok: true, blockers: 1 });
    expect(r.said.restore_blockers[0]).toContain('gbrain repair stuck-recovery');
    await expect(restorePgliteBackup({ archive: r.said.archive, into: join(temporary, 'refused') })).rejects.toMatchObject({ code: 'restore_recovery_required' });
  }, 120_000);

  test('a brain with a schema from before the recovery columns is still backed up', async () => {
    const root = homeOf('older');
    await openRepoBrain(root, async engine => { await engine.executeRaw('ALTER TABLE persistence_effects DROP COLUMN recovery_bytes CASCADE'); });
    expect((await createPgliteBackup({ root, output: join(temporary, 'older.gbrain-backup') })).restore_blockers).toEqual([]);
  }, 120_000);
});
