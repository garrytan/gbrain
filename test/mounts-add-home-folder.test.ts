/**
 * `gbrain mounts add` refuses a mount at the home folder or above it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a mount takes every command run in its folder or below it, so `--path ~` (or `--path .` typed in the
 *    home folder) would send every gbrain command run anywhere in the home folder to the mount's brain: `gbrain get`
 *    from ~/notes reads the team brain and `gbrain put` writes the personal note towards it. `mounts add` refuses
 *    such a path and names the folder, and mounts.json stays as it was. Control: a checkout folder inside the home
 *    folder is still registered.
 * 2. Fails when: `mounts add` registers the home folder (or `/`) as a mount's path, as on master.
 * 3. Existing coverage: mounts-cli tests drive parseAddArgs and the mounts.json round trip with paths outside the
 *    home folder; nothing covers which paths `add` accepts.
 * 4. Seams: none. Real CLI subprocesses with a hermetic HOME and GBRAIN_HOME (mounts.json lives under it).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const homes: string[] = [];

/** A hermetic home folder, by its real path (macOS tmpdir() is a symlink, and `.` resolves through it). */
function home(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-mount-home-')));
  homes.push(dir);
  return dir;
}

async function mountsAdd(dir: string, path: string, cwd = dir) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_MOUNTS_PATH']) delete env[name];
  const args = ['mounts', 'add', 'team', '--path', path, '--engine', 'pglite', '--db-path', join(dir, 'team-db', 'team.pglite')];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** The mount paths mounts.json holds under `dir` (none when the file was never written). */
function mountPaths(dir: string): string[] {
  const file = join(dir, '.gbrain', 'mounts.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).mounts as Array<{ path: string }>).map(m => m.path) : [];
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('mounts add --path at the home folder or above it', () => {
  test('the home folder, by its path or as `.` typed there, is refused and mounts.json stays empty', async () => {
    const dir = home();
    for (const path of [dir, '.']) {
      const r = await mountsAdd(dir, path);
      expect(r.code, r.stdout).not.toBe(0);
      expect(r.stderr).toContain(`Mount path ${dir} is your home folder`);
      expect(r.stderr).toContain('every command run in your home would read and write brain "team" instead of your own');
    }
    expect(mountPaths(dir)).toEqual([]);
  });

  test('a folder above the home folder is refused', async () => {
    const dir = home();
    const r = await mountsAdd(dir, '/');
    expect(r.code, r.stdout).not.toBe(0);
    expect(r.stderr).toContain(`Mount path / is above your home folder (${dir})`);
    expect(mountPaths(dir)).toEqual([]);
  });

  test('control: a checkout folder inside the home folder is registered', async () => {
    const dir = home();
    const checkout = join(dir, 'team-brain');
    mkdirSync(checkout);
    const r = await mountsAdd(dir, checkout);
    expect(r.code, r.stderr).toBe(0);
    expect(mountPaths(dir)).toEqual([checkout]);
  });
});
