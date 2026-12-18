/**
 * `gbrain config set database_url|database_path` with a mount selected does not repoint the host brain.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: database_url and database_path in config.json are the host brain's; a mount's database is in
 *    mounts.json. With the mount `team` selected by `--brain team`, by GBRAIN_BRAIN_ID or by running in the mount's
 *    folder, `config set` refuses, names the mount route, and leaves the host's config.json as it was. Controls:
 *    `--brain host`, and no selection at all, still set the host's value.
 * 2. Fails when: `config set` rewrites the host's config.json while the caller named the mount, so the host brain
 *    reads and writes the team's datastore (or a new one) from then on, as on master.
 * 3. Existing coverage: config-set tests run without mounts; mount tests never set the connection keys.
 * 4. Seams: none. Real CLI subprocesses with a hermetic HOME and GBRAIN_HOME; `config set` and `mounts add` are
 *    engine-free, so no datastore is opened (the Postgres URL is a closed loopback port).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const homes: string[] = [];

async function gbrain(dir: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1', ...opts.env };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_MOUNTS_PATH']) delete env[name];
  if (!opts.env?.GBRAIN_BRAIN_ID) delete env.GBRAIN_BRAIN_ID;
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: opts.cwd ?? dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** A host PGLite config and a mount `team` registered at `<home>/team-brain` with its own datastore path. */
async function hostWithTeamMount() {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-mount-config-set-'));
  homes.push(dir);
  const hostBrain = join(dir, '.gbrain', 'brain.pglite');
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: hostBrain }));
  const checkout = join(dir, 'team-brain');
  mkdirSync(checkout);
  const teamBrain = join(dir, 'team-data', 'brain.pglite');
  const add = await gbrain(dir, ['mounts', 'add', 'team', '--path', checkout, '--engine', 'pglite', '--db-path', teamBrain]);
  expect(add.code, add.stderr).toBe(0);
  return { dir, hostBrain, checkout, teamBrain };
}

const hostConfig = (dir: string) => JSON.parse(readFileSync(join(dir, '.gbrain', 'config.json'), 'utf8')) as Record<string, unknown>;

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('config set of the host connection keys with a mount selected', () => {
  test('--brain team: database_path is refused and the host config.json keeps its brain', async () => {
    const { dir, hostBrain, teamBrain } = await hostWithTeamMount();
    const r = await gbrain(dir, ['--brain', 'team', 'config', 'set', 'database_path', teamBrain]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('database_path in config.json belongs to the host brain, and this command selected brain "team"');
    expect(r.stderr).toContain('gbrain mounts remove team, then gbrain mounts add team');
    expect(hostConfig(dir)).toMatchObject({ engine: 'pglite', database_path: hostBrain });
  });

  test('in the mount\'s folder, and with GBRAIN_BRAIN_ID: database_url and database_path are refused', async () => {
    const { dir, hostBrain, checkout } = await hostWithTeamMount();
    const inFolder = await gbrain(dir, ['config', 'set', 'database_url', 'postgresql://localhost:9/team_db'], { cwd: checkout });
    expect(inFolder.code).not.toBe(0);
    expect(inFolder.stderr).toContain('database_url in config.json belongs to the host brain, and this command selected brain "team"');
    const byEnv = await gbrain(dir, ['config', 'set', 'database_path', join(dir, 'elsewhere.pglite')], { env: { GBRAIN_BRAIN_ID: 'team' } });
    expect(byEnv.code).not.toBe(0);
    expect(byEnv.stderr).toContain('selected brain "team"');
    expect(hostConfig(dir)).toMatchObject({ engine: 'pglite', database_path: hostBrain });
    expect(hostConfig(dir).database_url).toBeUndefined();
  });

  test('controls: --brain host, and no selection, still set the host value', async () => {
    const { dir } = await hostWithTeamMount();
    const explicit = join(dir, 'brains', 'a.pglite');
    const host = await gbrain(dir, ['--brain', 'host', 'config', 'set', 'database_path', explicit]);
    expect(host.code, host.stderr).toBe(0);
    expect(hostConfig(dir).database_path).toBe(explicit);
    const plain = join(dir, 'brains', 'b.pglite');
    const none = await gbrain(dir, ['config', 'set', 'database_path', plain]);
    expect(none.code, none.stderr).toBe(0);
    expect(hostConfig(dir).database_path).toBe(plain);
  });
});
