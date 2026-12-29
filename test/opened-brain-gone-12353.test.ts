/**
 * #12353: a PGLite brain this home opened before and that is not at its path (an unmounted drive, a moved folder) is
 * refused, never replaced by a new empty one. A path no brain was ever opened at is still created on first use.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const homes: string[] = [];
afterAll(() => { for (const dir of homes) rmSync(dir, { recursive: true, force: true }); });
const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';

function setup(config: (home: string) => { config?: Record<string, unknown>; mounts?: Record<string, unknown>[] }) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-gone-')));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'));
  const made = config(home);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(made.config ?? { engine: 'pglite', embedding_disabled: true }));
  if (made.mounts) writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: made.mounts }));
  return { home, cli: (args: string[], stdin?: string) => runCli(args, { home, cwd: home, timeoutMs: 120_000, stdin }) };
}
const put = ['put', 'people/alice-example', '--content-origin', 'user_said'];

describe('#12353 a brain that was there and is gone', () => {
  test('put, get and a plain init refuse an unmounted drive; the brain answers again once it is back', async () => {
    const { home, cli } = setup(h => ({ config: { engine: 'pglite', database_path: join(h, 'drive', 'brain.pglite'), embedding_disabled: true } }));
    const drive = join(home, 'drive'), configFile = join(home, '.gbrain', 'config.json');
    mkdirSync(drive);
    const first = await cli(put, PAGE);
    expect(first.exitCode, first.stderr).toBe(0); // a path no brain was ever opened at is created on first use
    const before = readFileSync(configFile, 'utf8');
    renameSync(drive, join(home, 'unmounted'));
    for (const emptyMountPoint of [false, true]) {
      if (emptyMountPoint) mkdirSync(drive);
      for (const [args, stdin] of [[put, PAGE], [['get', 'people/alice-example']], [['auth', 'list']], [['cache', 'stats']], [['init', '--no-embedding']], [['init', '--non-interactive', '--no-embedding']]] as const) {
        const run = await cli([...args], stdin);
        expect(run.exitCode, run.stdout + run.stderr).not.toBe(0);
        expect(run.stdout + run.stderr).toContain('brain_missing');
        expect(run.stdout + run.stderr).toContain(join(drive, 'brain.pglite'));
      }
      expect(emptyMountPoint ? readdirSync(drive) : existsSync(drive)).toEqual(emptyMountPoint ? [] : false);
    }
    expect(readFileSync(configFile, 'utf8')).toBe(before);
    rmSync(drive, { recursive: true });
    renameSync(join(home, 'unmounted'), drive);
    const back = await cli(['get', 'people/alice-example']);
    expect(back.exitCode, back.stderr).toBe(0);
    expect(back.stdout).toContain('synthetic project');
  }, 600_000);

  test('init --pglite still builds a new one when the user asks for it', async () => {
    const { home, cli } = setup(() => ({}));
    expect((await cli(['init', '--pglite', '--no-embedding', '--db-only'])).exitCode).toBe(0);
    rmSync(join(home, '.gbrain', 'brain.pglite'), { recursive: true });
    expect((await cli(['stats'])).exitCode).not.toBe(0);
    const again = await cli(['init', '--pglite', '--no-embedding', '--db-only']);
    expect(again.exitCode, again.stderr).toBe(0);
    expect((await cli(['stats'])).exitCode).toBe(0);
  }, 600_000);

  test('a mount that is gone is refused by its name, and the host brain is not', async () => {
    const { home, cli } = setup(h => ({ mounts: [{ id: 'team', path: join(h, 'team'), engine: 'pglite', database_path: join(h, 'team.pglite'), enabled: true }] }));
    mkdirSync(join(home, 'team'));
    expect((await cli(['init', '--pglite', '--no-embedding', '--db-only', '--path', join(home, 'team.pglite')])).exitCode).toBe(0);
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true }));
    expect((await cli(['--brain', 'team', 'stats'])).exitCode).toBe(0);
    renameSync(join(home, 'team.pglite'), join(home, 'moved.pglite'));
    const gone = await cli(['--brain', 'team', 'stats']);
    expect(gone.exitCode).not.toBe(0);
    expect(gone.stdout + gone.stderr).toContain('mount `team`');
    expect(existsSync(join(home, 'team.pglite'))).toBe(false);
    const auth = await cli(['--brain', 'team', 'auth', 'list']); // opens the brain without the shared connector
    expect(auth.exitCode).not.toBe(0);
    expect(auth.stdout + auth.stderr).toContain('is not there');
    expect(existsSync(join(home, 'team.pglite'))).toBe(false);
    expect((await cli(['stats'])).exitCode).toBe(0);
  }, 600_000);
});
