/**
 * `gbrain post-upgrade` copies the files an older version stored in /tmp into the gbrain folder, and says so (#13751).
 * They used to wait there for the first command that writes a stored file, and a restart before that took them.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SRC = resolve(import.meta.dir, '..', 'src');
const LOCAL = { backend: 'local', bucket: 'files' };
let home: string, old: string, folder: string;
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const text = (...path: string[]) => readFileSync(join(...path), 'utf8');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-post-upgrade-files-'));
  old = join(home, 'tmp', 'gbrain-storage');
  folder = join(home, '.gbrain', 'storage');
  put(join(old, 'people', 'città.pdf'), 'the only original');
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** The real `post-upgrade` on a new brain, with this test's folder in place of the one in /tmp. */
function postUpgrade(storage: object, exitCode = 0): { said: string; warnings: string[] } {
  put(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite'), storage }));
  const driver = join(home, 'driver.ts'), at = (path: string) => JSON.stringify(join(SRC, path));
  writeFileSync(driver, `import { mock } from 'bun:test';
mock.module(${at('commands/apply-migrations.ts')}, () => ({ applyMigrations: async () => ({ exitCode: ${exitCode} }) }));
const real = { ...await import(${at('core/storage/default-folder.ts')}) };
mock.module(${at('core/storage/default-folder.ts')}, () => ({ ...real, bringOverAtUpgrade: storage => real.bringOverAtUpgrade(storage, ${JSON.stringify(old)}) }));
const { runPostUpgrade } = await import(${at('commands/upgrade.ts')});
await runPostUpgrade(['--no-autopilot-install', '--json']);
`);
  const result = spawnSync(process.execPath, ['--no-env-file', driver], {
    cwd: home,
    env: { HOME: home, GBRAIN_HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, GBRAIN_SKIP_REFERENCE_SWEEP: '1', GBRAIN_NO_ONBOARD_NUDGE: '1' },
    encoding: 'utf8', timeout: 120_000,
  });
  const said = result.stderr + result.stdout;
  expect(result.status, said).toBe(exitCode);
  const report = result.stdout.split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line)).at(-1);
  return { said, warnings: (report.warnings as string[]).filter(warning => warning.includes('stored file')) };
}

test('the files are in the gbrain folder after the upgrade, which says so once, and the old folder is unchanged', () => {
  put(join(old, 'b.txt'), 'old b');
  put(join(folder, 'b.txt'), 'newer b');
  const first = postUpgrade(LOCAL), second = postUpgrade(LOCAL);
  expect(first.said).toContain(`Copied 1 stored file(s) from ${old}`);
  expect(second.said).not.toContain('stored file(s)');
  expect([...first.warnings, ...second.warnings]).toEqual([]);
  expect([text(old, 'people', 'città.pdf'), text(old, 'b.txt')]).toEqual(['the only original', 'old b']);
  rmSync(old, { recursive: true });
  expect([text(folder, 'people', 'città.pdf'), text(folder, 'b.txt')]).toEqual(['the only original', 'newer b']);
}, 180_000);

test('the files are safe when the migrations fail', () => {
  postUpgrade(LOCAL, 1);
  expect(text(folder, 'people', 'città.pdf')).toBe('the only original');
}, 180_000);

test('a file that cannot be copied is named in the report and stays, and the others come over', () => {
  put(join(old, 'blocked', 'c.txt'), 'c');
  put(join(folder, 'blocked'), 'a file where the folder belongs');
  const { said, warnings } = postUpgrade(LOCAL);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('1 stored file(s) could not be copied');
  expect(warnings[0]).toContain('blocked/c.txt');
  expect(said).toContain('Copied 1 stored file(s)');
  expect([text(folder, 'people', 'città.pdf'), text(old, 'blocked', 'c.txt')]).toEqual(['the only original', 'c']);
}, 180_000);

test('an old folder that is a link is not copied, and the report names it and the setting', () => {
  const disk = join(home, 'disk', 'files');
  mkdirSync(dirname(disk), { recursive: true });
  renameSync(old, disk);
  symlinkSync(disk, old);
  const { warnings } = postUpgrade(LOCAL);
  expect(warnings).toEqual([expect.stringMatching(/is a link to .*files, and gbrain doesn't copy stored files through a link\..* set storage\.localPath to it/)]);
  expect([existsSync(folder), text(disk, 'people', 'città.pdf')]).toEqual([false, 'the only original']);
}, 180_000);

test('an empty or missing old folder is nothing to speak of', () => {
  rmSync(join(old, 'people'), { recursive: true });
  expect(postUpgrade(LOCAL).said).not.toContain('stored file(s)');
  rmSync(old, { recursive: true });
  expect(postUpgrade(LOCAL).said).not.toContain('stored file(s)');
}, 180_000);

test.each([{ ...LOCAL, localPath: '/srv/example-files' }, { backend: 's3', bucket: 'files' }, undefined])('storage somewhere else, or none, is left alone: %j', storage => {
  expect(postUpgrade(storage as object).said).not.toContain('stored file(s)');
  expect(existsSync(folder)).toBe(false);
}, 180_000);
