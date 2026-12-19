/**
 * A command run against a PGLite brain that was moved away refuses, like doctor and serve, instead of building a new
 * empty brain at the configured path.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: when the configured brain folder is gone and either its owner marker (`<path>.gbrain-owner.json`) is
 *    still beside it or its parent folder is gone too, `gbrain stats` and `gbrain put` exit with `brain_missing` and
 *    create nothing there; once the brain is back, they work. Control: a configured path that never held a brain is
 *    still created on first use.
 * 2. Fails when: the command connects anyway, PGLite runs initdb in the old path, and the command answers from (or
 *    writes into) an empty brain, which every later command and doctor then take for the brain.
 * 3. Existing coverage: doctor-missing-brain*.test.ts and the serve status-mode tests cover doctor and serve only.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite init in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const homes: string[] = [];
const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-moved-brain-'));
  homes.push(dir);
  return dir;
}

async function gbrain(dir: string, args: string[], stdin?: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: dir, GBRAIN_HOME: dir, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: dir, env,
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

async function brainWithPage(dir: string, path?: string): Promise<void> {
  expect((await gbrain(dir, ['init', '--pglite', '--no-embedding', ...(path ? ['--path', path] : [])])).code).toBe(0);
  const put = await gbrain(dir, ['put', 'people/alice-example', '--content-origin', 'user_said'], PAGE);
  expect(put.code, put.stderr).toBe(0);
}

afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

describe('a configured PGLite brain that was moved away', () => {
  test('folder moved, owner marker left beside it: refused, nothing created; works again once it is back', async () => {
    const dir = home();
    await brainWithPage(dir);
    const brain = join(dir, '.gbrain', 'brain.pglite');
    mkdirSync(join(dir, 'backup'));
    renameSync(brain, join(dir, 'backup', 'brain.pglite'));
    expect(existsSync(`${brain}.gbrain-owner.json`)).toBe(true);

    for (const [args, stdin] of [[['stats'], undefined], [['put', 'notes/new-page', '--content-origin', 'user_said'], PAGE]] as const) {
      const r = await gbrain(dir, [...args], stdin);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('brain_missing');
      expect(r.stderr).toContain(`is not at ${brain}`);
      expect(existsSync(brain)).toBe(false);
    }

    renameSync(join(dir, 'backup', 'brain.pglite'), brain);
    const back = await gbrain(dir, ['get', 'people/alice-example']);
    expect(back.code, back.stderr).toBe(0);
    expect(back.stdout).toContain('Alice Example works on the synthetic project.');
  });

  test('parent folder moved: refused, and the folder is not re-created', async () => {
    const dir = home();
    const brain = join(dir, 'brains', 'work.pglite');
    await brainWithPage(dir, brain);
    mkdirSync(join(dir, 'archive'));
    renameSync(join(dir, 'brains'), join(dir, 'archive', 'brains'));
    const r = await gbrain(dir, ['put', 'notes/new-page', '--content-origin', 'user_said'], PAGE);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('brain_missing');
    expect(r.stderr).toContain('`gbrain put` did not run');
    expect(existsSync(join(dir, 'brains'))).toBe(false);
  });

  test('control: a configured path that never held a brain is created on first use', async () => {
    const dir = home();
    mkdirSync(join(dir, '.gbrain'), { recursive: true });
    const brain = join(dir, '.gbrain', 'brain.pglite');
    writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: brain }));
    const r = await gbrain(dir, ['stats']);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(brain)).toBe(true);
  });
});
