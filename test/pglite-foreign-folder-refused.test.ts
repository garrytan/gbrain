/**
 * PGLite does not create its database in a folder that already holds other files, whatever named the folder.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with `database_path` pointed at a folder of notes (`gbrain config set database_path <notes>`), the next
 *    command refuses with `config_error` (reason `path_not_empty`) naming the files, and the folder keeps exactly its
 *    notes. Controls: an empty folder still becomes the brain on first use, and the brain then opens as usual.
 * 2. Fails when: PGLite runs initdb among the notes (22 new entries next to them) and the command answers from that new,
 *    empty brain, as on master.
 * 3. Existing coverage: none for this path; `gbrain init --path` has its own check in init.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME.
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite init in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
let home: string;

async function gbrain(args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-foreign-folder-'));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('database_path naming a folder of other files', () => {
  test('the next command refuses and the notes stay as they were', async () => {
    const notes = join(home, 'notes');
    mkdirSync(notes);
    for (let i = 0; i < 3; i++) writeFileSync(join(notes, `note-${i}.md`), `# Note ${i}\nSynthetic note.\n`);
    expect((await gbrain(['config', 'set', 'database_path', notes])).code).toBe(0);

    const stats = await gbrain(['stats']);
    expect(stats.code).not.toBe(0);
    expect(stats.stderr).toContain('already holds files that are not a gbrain database (note-0.md, note-1.md, note-2.md)');
    const get = await gbrain(['get', 'notes/anything', '--json']);
    const env = JSON.parse(get.stdout);
    expect(env.code).toBe('config_error');
    expect(env.reason).toBe('path_not_empty');
    expect(readdirSync(notes).sort()).toEqual(['note-0.md', 'note-1.md', 'note-2.md']);
  });

  test('control: an empty folder becomes the brain on first use and then opens as usual', async () => {
    const empty = join(home, 'empty-brain');
    mkdirSync(empty);
    expect((await gbrain(['config', 'set', 'database_path', empty])).code).toBe(0);
    const first = await gbrain(['stats']);
    expect(first.code, first.stderr).toBe(0);
    expect(existsSync(join(empty, 'PG_VERSION'))).toBe(true);
    const again = await gbrain(['stats']);
    expect(again.code, again.stderr).toBe(0);
  });
});
