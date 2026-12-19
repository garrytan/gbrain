/**
 * A PGLite database_path that would be read as a folder under the current directory (a connection URL, or a `~` no
 * shell expanded) is refused; no `postgresql:` or `~` folder and no new brain appear.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: `gbrain config set database_path postgresql://...` (or `~/brains/work.pglite`) refuses and leaves
 *    config.json as it was; a config.json edited by hand with such a database_path makes `gbrain stats` refuse
 *    (`config_error`, reason `path_is_url` / `path_unexpanded_home`) without creating a folder under the current
 *    directory; `gbrain init --pglite --path` with either value refuses (before it repeats the value) and writes no
 *    config.json; `gbrain mounts add --db-path` with either refuses and registers nothing. Folder paths (absolute,
 *    relative, Windows-style, a folder name with a colon) are not refused. Control: a folder path is set.
 * 2. Fails when: the value is saved and read as a relative folder, so the next command creates
 *    `postgresql:/localhost:9/brain` or `~/brains/work.pglite` in the current directory with a new, empty brain, as on
 *    master.
 * 3. Existing coverage: config-set tests pin the database_url scheme check; nothing checks database_path's shape.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME; the URL points at a closed port nothing dials.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite cold start + initSchema in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const URL_PATH = 'postgresql://localhost:9/brain';
const TILDE_PATH = '~/brains/work.pglite';
const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-path-url-'));
  homes.push(dir);
  return dir;
}

async function gbrain(dir: string, args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_MOUNTS_PATH']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** A home whose config.json is `config`. */
function homeWithConfig(config: Record<string, unknown>): string {
  const dir = home();
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify(config));
  return dir;
}

const configOf = (dir: string) => JSON.parse(readFileSync(join(dir, '.gbrain', 'config.json'), 'utf8')) as Record<string, unknown>;
/** The folder the value would have created under `dir`, the command's current directory. */
const strayFolder = (dir: string, value: string) => join(dir, value === URL_PATH ? 'postgresql:' : '~');

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('a PGLite database_path read as a folder under the current directory', () => {
  test('config set database_path refuses a URL and a ~ path and keeps config.json; control: a folder path is set', async () => {
    const brain = '/tmp/gbrain-path-url-unused/brain.pglite';
    const dir = homeWithConfig({ engine: 'pglite', database_path: brain });
    const url = await gbrain(dir, ['config', 'set', 'database_path', URL_PATH]);
    expect(url.code).not.toBe(0);
    expect(url.stderr).toContain('database_path is the folder of a PGLite brain, not a URL');
    const tilde = await gbrain(dir, ['config', 'set', 'database_path', TILDE_PATH]);
    expect(tilde.code).not.toBe(0);
    expect(tilde.stderr).toContain(`database_path starts with ~, which is not expanded here. Write the full path, for example: gbrain config set database_path ${join(dir, 'brains', 'work.pglite')}`);
    expect(configOf(dir).database_path).toBe(brain);
    const folder = join(dir, 'brains', 'work.pglite');
    const ok = await gbrain(dir, ['config', 'set', 'database_path', folder]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(configOf(dir).database_path).toBe(folder);
  });

  test('a config.json with such a database_path: stats refuses and creates no folder', async () => {
    for (const [value, text] of [[URL_PATH, 'database_path holds a URL, not the folder of a PGLite brain, so gbrain did not create a brain there.'],
      [TILDE_PATH, `database_path ${TILDE_PATH} starts with ~, which gbrain does not expand`]] as const) {
      const dir = homeWithConfig({ engine: 'pglite', database_path: value });
      const r = await gbrain(dir, ['stats']);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(text);
      expect(existsSync(strayFolder(dir, value))).toBe(false);
    }
  });

  test('init --pglite --path with a URL or a ~ path refuses, creates no folder and writes no config.json', async () => {
    for (const value of [URL_PATH, TILDE_PATH]) {
      const dir = home();
      const r = await gbrain(dir, ['init', '--pglite', '--path', value, '--no-embedding']);
      expect(r.code).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('so gbrain did not create a brain there');
      if (value === URL_PATH) expect(r.stdout + r.stderr).not.toContain(URL_PATH); // refused before anything repeats it
      expect(existsSync(strayFolder(dir, value))).toBe(false);
      expect(existsSync(join(dir, '.gbrain', 'config.json'))).toBe(false);
    }
  });

  test('mounts add --db-path with a URL or a ~ path refuses and registers nothing', async () => {
    for (const value of [URL_PATH, TILDE_PATH]) {
      const dir = home();
      const checkout = join(dir, 'team-brain');
      mkdirSync(checkout);
      const r = await gbrain(dir, ['mounts', 'add', 'team', '--path', checkout, '--engine', 'pglite', '--db-path', value]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('so gbrain did not create a brain there');
      expect(existsSync(join(dir, '.gbrain', 'mounts.json'))).toBe(false);
    }
  });

  test('only URLs and a leading ~ are refused; folder paths are not', async () => {
    const { misreadDatastorePath } = await import('../src/core/pglite-datastore-path.ts');
    for (const url of [URL_PATH, 'postgres://alice-example@db.example.test/brain', 'file:///tmp/brain']) expect(misreadDatastorePath(url)).toBe('url');
    for (const tilde of [TILDE_PATH, '~', '~alice-example/brain']) expect(misreadDatastorePath(tilde)).toBe('tilde');
    for (const folder of ['/home/alice-example/.gbrain/brain.pglite', 'brains/work.pglite', 'C:\\brains\\work', 'C:/brains/work', 'notes:2026/brain', '/tmp/~/brain']) {
      expect(misreadDatastorePath(folder)).toBeNull();
    }
  });
});
