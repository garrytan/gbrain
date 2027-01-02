/**
 * #13521: commands that rewrite a note in place emptied the file first, so a full disk left it cut short. Each of them now
 * writes the whole new text beside the note first. Seams: none; the real CLI under a real limit on the size of a
 * file it can write, which fails a write as a full disk does.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync, rewriteFileSync } from '../src/core/atomic-write.ts';
import { commitBrainFiles } from '../src/core/entities/identity-decisions.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const root = mkdtempSync(join(tmpdir(), 'gbrain-full-disk-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const LIMIT_KIB = 100;
const sized = (head: string, bytes: number) => head + 'A line about the garden.\n'.repeat(bytes / 25 + 1).slice(0, bytes - head.length - 1) + '\n';

/** The commands, each with a note it changes. `frontmatter` first saves a copy, which has to fit: only the longer new text does not. */
const COMMANDS: Record<string, { args: string[]; note: string }> = {
  'lint --fix': { args: ['lint', 'notes', '--fix'], note: sized('---\ntitle: Ann\ntype: note\n---\n\nOf course! Here is the page.\n\n', 2 * LIMIT_KIB * 1024) },
  'frontmatter generate --fix': { args: ['frontmatter', 'generate', 'notes', '--fix', '--include-catch-all'], note: sized('# Ann\n\n', LIMIT_KIB * 1024 - 10) },
};

describe('a command that rewrites a note', () => {
  for (const [name, { args, note }] of Object.entries(COMMANDS)) test(`${name} on a full disk leaves the note as it was`, () => {
    const dir = mkdtempSync(join(root, 'case-'));
    mkdirSync(join(dir, 'notes'));
    const file = join(dir, 'notes', 'ann.md');
    writeFileSync(file, note);
    const run = (limit: string) => spawnSync('bash', ['-c', `${limit} exec "$0" "$@"`, process.execPath, CLI, ...args],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } });
    const full = run(`trap '' XFSZ; ulimit -f ${LIMIT_KIB};`);
    expect(`${full.stdout}${full.stderr}`).toContain('EFBIG');
    expect(readFileSync(file, 'utf8') === note).toBe(true);
    expect(readdirSync(join(dir, 'notes'))).toEqual(['ann.md']);
    const was = statSync(file);
    run('');
    if (name === 'lint --fix') expect([statSync(file).ino, statSync(file).birthtimeMs]).toEqual([was.ino, was.birthtimeMs]); // an undated note is dated by its file
    expect(readFileSync(file, 'utf8') === note).toBe(false);
    expect(readFileSync(file, 'utf8').endsWith(note.slice(-1_000))).toBe(true);
  }, 120_000);
});

/** Files of someone's own rules to which gbrain adds a line of its own. */
const OWN_LINES: Record<string, { at: string; run: string; adds: string }> = {
  'sync': { at: '.gitignore', run: `(await import('${join(import.meta.dir, '../src/commands/sync/gitignore.ts')}')).manageGitignore('.')`, adds: '\n# Auto-managed by gbrain (db_only directories)\n/media/\n' },
  'sources harden': { at: '.git/info/exclude', run: `(await import('${join(import.meta.dir, '../src/core/brain-repo-durability.ts')}')).ensureExcluded('.', 'hooks/post-commit')`, adds: 'hooks/post-commit\n' },
};

test('a command that adds its own line to a file of rules leaves every byte that was there, on a full disk too', () => {
  for (const { at, run, adds } of Object.values(OWN_LINES)) {
    const dir = mkdtempSync(join(root, 'rules-')), file = join(dir, at);
    execFileSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/\n');
    const add = (limit = '') => spawnSync('bash', ['-c', `${limit} exec "$0" -e "$1"`, process.execPath, run], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } }).status;
    const was = Buffer.concat([Buffer.from(sized('# mine\n', 2 * LIMIT_KIB * 1024)), Buffer.from('caf\xe9/', 'latin1')]); // no newline at the end
    writeFileSync(file, was);
    add(`trap '' XFSZ; ulimit -f ${LIMIT_KIB};`);
    expect([at, readFileSync(file).equals(was)]).toEqual([at, true]);
    add(); expect(add()).toBe(0);
    expect([at, readFileSync(file).equals(Buffer.concat([was, Buffer.from(`\n${adds}`)]))]).toEqual([at, true]);
  }
}, 120_000);

describe('rewriteFileSync', () => {
  test('keeps a symlink and the rights of the file, refuses a file that is not writable, and creates one that is gone', () => {
    const dir = mkdtempSync(join(root, 'write-')), file = join(dir, 'ann.md'), link = join(dir, 'link.md');
    writeFileSync(file, 'Old.\n'); chmodSync(file, 0o640); symlinkSync(file, link);
    rewriteFileSync(link, 'New.\n');
    expect([readFileSync(file, 'utf8'), lstatSync(link).isSymbolicLink(), statSync(file).mode & 0o777]).toEqual(['New.\n', true, 0o640]);
    chmodSync(file, 0o440);
    if (process.getuid?.() !== 0) expect(() => rewriteFileSync(file, 'Newer.\n')).toThrow('EACCES');
    rewriteFileSync(join(dir, 'gone.md'), 'New.\n');
    expect(readFileSync(join(dir, 'gone.md'), 'utf8')).toBe('New.\n');
  });

  test('a file that fails half-way becomes the whole copy, which only its owner can read', () => {
    const dir = mkdtempSync(join(root, 'half-')), file = join(dir, 'ann.md');
    writeFileSync(file, 'Old text.\n'); chmodSync(file, 0o640);
    const script = join(dir, 'half.test.ts');
    writeFileSync(script, `import { mock, test } from 'bun:test';
import * as fs from 'fs';
mock.module('fs', () => ({ ...fs, ftruncateSync() { throw new Error('ENOSPC: no space left on device'); } }));
test('half', async () => { (await import(${JSON.stringify(join(import.meta.dir, '..', 'src', 'core', 'atomic-write.ts'))})).rewriteFileSync(${JSON.stringify(file)}, 'New.\\n'); });`);
    const ran = spawnSync(process.execPath, ['test', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined } });
    expect(ran.status, ran.stderr).toBe(0);
    expect([readFileSync(file, 'utf8'), statSync(file).mode & 0o777, readdirSync(dir).sort()]).toEqual(['New.\n', 0o600, ['ann.md', 'half.test.ts']]);
    expect(ran.stderr).toContain('only its owner can open it now');
  }, 60_000);

  test('changes what a write in place changed: the other name of a hard link, a file in a folder that takes no new one, a file of a managed checkout', () => {
    const dir = mkdtempSync(join(root, 'place-')), file = join(dir, 'ann.md'), other = join(dir, 'other.md');
    writeFileSync(file, 'Old.\n'); linkSync(file, other);
    rewriteFileSync(file, 'New.\n');
    expect(readFileSync(other, 'utf8')).toBe('New.\n');
    rmSync(other); chmodSync(dir, 0o555);
    rewriteFileSync(file, 'Newer.\n');
    chmodSync(dir, 0o755);
    expect(readFileSync(file, 'utf8')).toBe('Newer.\n');
    execFileSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, '.git', 'gbrain-managed.json'), '{}');
    expect(() => atomicWriteFileSync(file, 'Newest.\n')).toThrow();
    rewriteFileSync(file, 'Newest.\n');
    expect(readFileSync(file, 'utf8')).toBe('Newest.\n');
  });
});

test('a decision that cannot write its second note takes the first one back', async () => {
  if (process.getuid?.() === 0) return;
  const dir = mkdtempSync(join(root, 'decision-')), git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args]);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'ann.md'), 'Ann.\n'); mkdirSync(join(dir, 'locked')); writeFileSync(join(dir, 'locked', 'ben.md'), 'Ben.\n');
  git('add', '.'); git('commit', '-qm', 'notes');
  chmodSync(join(dir, 'locked'), 0o555);
  await expect(commitBrainFiles(dir, [{ path: 'new.md', text: 'New.\n', create: true }, { path: 'ann.md', text: 'Changed.\n' }, { path: 'locked/ben.md', text: 'Changed.\n' }], 'merge')).rejects.toThrow('EACCES');
  expect(readdirSync(dir).filter(name => name !== '.git').sort()).toEqual(['ann.md', 'locked']);
  expect([readFileSync(join(dir, 'ann.md'), 'utf8'), readFileSync(join(dir, 'locked', 'ben.md'), 'utf8')]).toEqual(['Ann.\n', 'Ben.\n']);
  await expect(commitBrainFiles(dir, [{ path: 'new.md', text: 'New.\n', create: true }, { path: 'ann.md', text: null }, { path: 'locked/ben.md', text: 'Changed.\n' }], 'undo')).rejects.toThrow('EACCES');
  expect(readdirSync(dir).filter(name => name !== '.git').sort()).toEqual(['ann.md', 'locked']);
  expect(readFileSync(join(dir, 'ann.md'), 'utf8')).toBe('Ann.\n');
  chmodSync(join(dir, 'locked'), 0o755);
});
