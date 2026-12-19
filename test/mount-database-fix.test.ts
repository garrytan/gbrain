/**
 * A database failure on a mount carries a fix for the mount, not a command that is refused or that acts on the host.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with a Postgres mount whose server refuses connections, `gbrain --brain team search --json` and
 *    `gbrain --brain team doctor --json` name the mount (doctor: its entry in mounts.json, not config.json's
 *    database_path) and give the brain's host as the actor, never `gbrain db-repair --brain team` (db-repair refuses
 *    mounts). A schema-less PGLite mount's `put` never gets `gbrain apply-migrations --yes`, which migrates the host.
 *    Control: the same failure on the host brain keeps `gbrain db-repair`.
 * 2. Fails when: the envelope or the doctor check offers the host's db-repair / apply-migrations for a mount's database.
 * 3. Existing coverage: test/agent-output*.test.ts and the doctor connection tests render host failures only.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME; the mount's server is localhost:1 (refused at once).
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite init in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 120_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const REFUSING_URL = 'postgresql://localhost:1/team_brain';

async function cli(home: string, args: string[], stdin?: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) delete env[name];
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: home, env,
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

/** The --json error envelope (or document) on stdout. */
function json(r: { stdout: string; stderr: string }): any {
  try { return JSON.parse(r.stdout); } catch { throw new Error(`stdout is not JSON: ${r.stdout.slice(0, 300)} / stderr: ${r.stderr.slice(0, 300)}`); }
}

let home: string; // host PGLite brain + mount `team` (Postgres, refusing) + mount `lab` (PGLite, no schema)
let hostPg: string; // host Postgres brain whose server refuses connections (the control)

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-mount-fix-'));
  expect((await cli(home, ['init', '--pglite', '--no-embedding'])).code).toBe(0);
  for (const id of ['team', 'lab']) mkdirSync(join(home, id), { recursive: true });
  expect((await cli(home, ['mounts', 'add', 'team', '--path', join(home, 'team'), '--engine', 'postgres', '--db-url', REFUSING_URL])).code).toBe(0);
  expect((await cli(home, ['mounts', 'add', 'lab', '--path', join(home, 'lab'), '--engine', 'pglite', '--db-path', join(home, 'lab', 'lab.pglite')])).code).toBe(0);
  hostPg = mkdtempSync(join(tmpdir(), 'gbrain-mount-fix-host-'));
  mkdirSync(join(hostPg, '.gbrain'), { recursive: true });
  writeFileSync(join(hostPg, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: REFUSING_URL }));
}, 120_000);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(hostPg, { recursive: true, force: true });
});

describe('database failures on a mount', () => {
  test('premise: db-repair refuses a mount', async () => {
    const r = await cli(home, ['db-repair', '--brain', 'team', '--json']);
    expect(r.code).toBe(1);
    expect(json(r).message).toContain("resolves to mount 'team'");
  });

  test('a read on an unreachable Postgres mount names the mount, not db-repair', async () => {
    const r = await cli(home, ['--brain', 'team', 'search', 'retro', '--json']);
    expect(r.code).toBe(1);
    const env = json(r);
    expect(env.reason).toBe('conn_refused');
    expect(env.fix.argv).toBeUndefined(); // master: ['gbrain', 'db-repair', '--brain', 'team'], which db-repair refuses
    expect(env.fix.command).toBeUndefined();
    expect(env.fix.actor).toBe('host_admin');
    expect(env.suggestion).toContain('Brain `team` is a mount');
    expect(env.fix.verify.argv).toEqual(['gbrain', 'doctor', '--only', 'connection', '--json', '--brain', 'team']);
  });

  test("doctor on the mount names its mounts.json entry and the mount's host", async () => {
    const r = await cli(home, ['--brain', 'team', 'doctor', '--json']);
    const connection = json(r).checks.find((c: { name: string }) => c.name === 'connection');
    expect(connection.status).toBe('fail');
    expect(connection.message).toContain(`mount \`team\` in ${join(home, '.gbrain', 'mounts.json')}`);
    expect(connection.message).not.toContain('config.json');
    expect(connection.fix.argv).toBeUndefined();
    expect(connection.fix.actor).toBe('host_admin');
  });

  test('a write to a schema-less PGLite mount is not told to migrate the host', async () => {
    const r = await cli(home, ['--brain', 'lab', 'put', 'notes/retro', '--content-origin', 'user_said', '--json'],
      '---\ntitle: Retro\n---\nShared retro.\n');
    expect(r.code).toBe(1);
    const env = json(r);
    expect(env.reason).toBe('schema_missing');
    expect(env.fix.argv).toBeUndefined(); // master: ['gbrain', 'apply-migrations', '--yes'], run on the host brain
    expect(env.fix.actor).toBe('host_admin');
    expect(env.suggestion).toContain('Brain `lab` is a mount');
  });

  test('control: the same failure on the host brain keeps db-repair', async () => {
    const r = await cli(hostPg, ['search', 'retro', '--json']);
    expect(r.code).toBe(1);
    const env = json(r);
    expect(env.reason).toBe('conn_refused');
    expect(env.fix.argv).toEqual(['gbrain', 'db-repair', '--brain', 'host']);
  });
});
