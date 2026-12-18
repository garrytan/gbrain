/**
 * Pointing config.json at the other engine says that the old brain was not moved, and in which order it still can be.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: `gbrain config set database_url` on a PGLite config names the PGLite brain left behind and says to point
 *    config.json back at it before `gbrain migrate --to postgres`; the old advice, `gbrain migrate --to supabase` with
 *    config.json already on Postgres, answers "Already using postgres engine. Nothing to migrate." `config set
 *    database_path` on a Postgres config and `gbrain init --pglite` on one name the Postgres database (never its URL)
 *    and `gbrain migrate --to pglite --path <new path>`. Controls: a re-point within one engine and a first init print
 *    no note.
 * 2. Fails when: config set gives a migrate command that cannot run from the new config, or init switches engines
 *    without a word about the brain it leaves.
 * 3. Existing coverage: config-set tests pin the file write and the engine inference, not the note.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME; the Postgres URL points at a closed loopback port
 *    that neither config set nor `init --pglite` dials.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const PG_URL = 'postgresql://localhost:9/gbrain_switch_note';
const homes: string[] = [];

/** A hermetic home whose config.json holds `config` (none when null). */
function home(config: Record<string, unknown> | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-switch-note-'));
  homes.push(dir);
  if (config) {
    mkdirSync(join(dir, '.gbrain'), { recursive: true });
    writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify(config));
  }
  return dir;
}

async function gbrain(dir: string, args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('switching config.json to the other engine', () => {
  test('config set database_url on a PGLite config: point back first, then migrate --to postgres', async () => {
    const dir = home(null);
    const brain = join(dir, 'brains', 'work.pglite');
    mkdirSync(join(dir, '.gbrain'), { recursive: true });
    writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: brain }));
    const r = await gbrain(dir, ['config', 'set', 'database_url', PG_URL]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain(`[config] Note: The pglite brain at ${brain} was not moved, and config.json no longer points at it.`);
    expect(r.stderr).toContain(`gbrain config set database_path ${brain}`);
    expect(r.stderr).toContain('gbrain migrate --to postgres');
    expect(r.stderr).not.toContain('migrate --to supabase');
  });

  test('config set database_path on a Postgres config names the database, not its URL', async () => {
    const dir = home({ engine: 'postgres', database_url: PG_URL });
    const brain = join(dir, 'local.pglite');
    const r = await gbrain(dir, ['config', 'set', 'database_path', brain]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('[config] Note: The postgres database config.json named was not moved');
    expect(r.stderr).toContain(`gbrain migrate --to pglite --path ${brain}`);
    expect(r.stderr).not.toContain(PG_URL);
  });

  test('init --pglite on a Postgres config says the database was left behind', async () => {
    const dir = home({ engine: 'postgres', database_url: PG_URL });
    const r = await gbrain(dir, ['init', '--pglite', '--no-embedding']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain('[init] Note: The postgres database config.json named was not moved, and config.json no longer points at it.');
    expect(r.stderr).toContain(`gbrain migrate --to pglite --path ${join(dir, '.gbrain', 'brain.pglite')}`);
    expect(r.stderr).not.toContain(PG_URL);
  });

  test('controls: a first init and a re-point within one engine print no note', async () => {
    const fresh = await gbrain(home(null), ['init', '--pglite', '--no-embedding']);
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(fresh.stderr).not.toContain('was not moved');
    const dir = home({ engine: 'pglite', database_path: '/tmp/gbrain-switch-note-a.pglite' });
    const same = await gbrain(dir, ['config', 'set', 'database_path', join(dir, 'b.pglite')]);
    expect(same.code, same.stderr).toBe(0);
    expect(same.stderr).not.toContain('was not moved');
  });
});
