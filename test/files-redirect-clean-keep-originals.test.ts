/**
 * `gbrain files redirect` and `gbrain files clean` delete files for good.
 *
 * 1. Protects: `redirect` keeps a file when the local storage folder holds that same file instead of a second copy, and
 *    never overwrites a note with its pointer. `clean` removes only real pointers whose stored file can be read.
 * 2. Fails when: the only copy of a file, or an ordinary file named like a pointer, is deleted.
 * 3. Neither command reads the database, so an empty engine stands in; the last test runs the real CLI on a PGLite brain.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = resolve(import.meta.dir, '..');
const PLAN = 'the only copy of the plan\n';
let root: string;
let home: string;
let store: string;

const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path; };
const read = (path: string) => readFileSync(path, 'utf-8');
const pointerTo = (storagePath: string, content: string) => [
  `target: local://brain-files/${storagePath}`, 'bucket: brain-files', `storage_path: ${storagePath}`, `size: ${content.length}`, `size_human: ${content.length} B`,
  `hash: sha256:${createHash('sha256').update(content).digest('hex')}`, 'mime: text/plain', 'uploaded: 2026-04-11T00:00:00.000Z', '',
].join('\n');

function useStorage(localPath: string | null) {
  put(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', ...(localPath ? { storage: { backend: 'local', bucket: 'brain-files', localPath } } : {}) }));
}

async function files(...args: string[]): Promise<{ exit: number; out: string }> {
  const lines: string[] = [];
  const spies = [
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT:${code ?? 0}`); }) as never),
  ];
  let exit = 0;
  try {
    await withEnv({ GBRAIN_HOME: home }, () => runFiles({} as BrainEngine, args));
  } catch (error) {
    const code = /^EXIT:(\d+)$/.exec((error as Error).message);
    if (!code) throw error;
    exit = Number(code[1]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { exit, out: lines.join('\n') };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-keep-originals-'));
  home = join(root, 'home');
  store = join(root, 'store');
  mkdirSync(store);
  useStorage(store);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

for (const [name, prefix, dirOf] of [
  ['the storage folder itself', '.', () => store],
  ['the storage folder itself, marked with ./', './', () => store],
  ['the storage folder itself, marked without a prefix', '', () => store],
  ['a link to the storage folder', '.', () => { const link = join(root, 'link'); symlinkSync(store, link, 'dir'); return link; }],
  ['a storage folder that is set through a link', '.', () => { const link = join(root, 'link'); symlinkSync(store, link, 'dir'); useStorage(link); return store; }],
] as const) {
  test(`redirect keeps the only copy in ${name}`, async () => {
    const dir = dirOf();
    put(join(store, 'plan.txt'), PLAN);
    put(join(store, '.supabase'), `prefix: ${prefix}\nbucket: b\n`);
    for (const flags of [['--dry-run'], []]) {
      const { exit, out } = await files('redirect', dir, ...flags);
      expect({ exit, left: readdirSync(store).sort() }).toEqual({ exit: 1, left: ['.supabase', 'plan.txt'] });
      expect(out).toContain('plan.txt: your storage folder holds this same file');
      expect(out).toContain('0 files');
    }
    expect(read(join(store, 'plan.txt'))).toBe(PLAN);
  });
}

test('redirect keeps a file whose stored copy is a hard link to it', async () => {
  const dir = join(root, 'att');
  put(join(dir, 'plan.txt'), PLAN);
  put(join(dir, '.supabase'), 'prefix: .\nbucket: b\n');
  linkSync(join(dir, 'plan.txt'), join(store, 'plan.txt'));
  expect((await files('redirect', dir)).exit).toBe(1);
  expect(read(join(dir, 'plan.txt'))).toBe(PLAN);
});

test('redirect keeps the stored copies of an old mirror that lie inside the folder', async () => {
  put(join(store, 'store', 'plan.txt'), PLAN);
  put(join(store, '.supabase'), 'prefix: store/\nbucket: b\n');
  expect((await files('redirect', store)).exit).toBe(1);
  expect(read(join(store, 'store', 'plan.txt'))).toBe(PLAN);
});

test('redirect does not overwrite a note that has the name of its pointer', async () => {
  const dir = join(root, 'att');
  put(join(dir, 'plan.txt'), PLAN);
  put(join(dir, 'plan.txt.redirect.yaml'), 'my own notes on the redirect\n');
  put(join(dir, 'photo.txt'), 'photo');
  expect((await files('mirror', dir)).exit).toBe(0);
  const { exit, out } = await files('redirect', dir);
  expect(exit).toBe(1);
  expect(out).toContain('Redirected 1 files');
  expect(read(join(dir, 'plan.txt'))).toBe(PLAN);
  expect(read(join(dir, 'plan.txt.redirect.yaml'))).toBe('my own notes on the redirect\n');
  expect(existsSync(join(dir, 'photo.txt'))).toBe(false);
});

test('redirect, restore and clean still work when storage holds a second copy', async () => {
  const dir = join(root, 'att');
  put(join(dir, 'sub', 'plan.txt'), PLAN);
  put(join(store, 'sub', 'plan.txt'), PLAN);
  put(join(dir, '.supabase'), 'prefix: .\nbucket: b\n');
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(readdirSync(join(dir, 'sub'))).toEqual(['plan.txt.redirect.yaml']);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(read(join(dir, 'sub', 'plan.txt'))).toBe(PLAN);
  expect((await files('redirect', dir)).exit).toBe(0);
  const { exit, out } = await files('clean', dir, '--yes');
  expect({ exit, left: readdirSync(join(dir, 'sub')) }).toEqual({ exit: 0, left: [] });
  expect(out).toContain('Cleaned 1 redirect breadcrumbs');
  expect(read(join(store, 'sub', 'plan.txt'))).toBe(PLAN);
});

const NOTES: Record<string, string> = {
  'ideas.redirect': 'ordinary text\n',
  'empty.redirect': '',
  'todo.redirect.yaml': 'title: move the site\nstatus: open\n',
  'about-pointers.redirect.yaml': `${pointerTo('plan.txt', PLAN)}Remember to ask Alice about this one.\n`,
  'commented.redirect.yaml': `# do not delete: scanned on paper only\n${pointerTo('plan.txt', PLAN)}`,
  'list.redirect': 'path: plan.txt\n',
};

test('clean removes both kinds of pointer and keeps ordinary files that end in the same name', async () => {
  const dir = join(root, 'notes');
  put(join(store, 'plan.txt'), PLAN);
  for (const [name, content] of Object.entries(NOTES)) put(join(dir, name), content);
  put(join(dir, 'plan.txt.redirect.yaml'), pointerTo('plan.txt', PLAN));
  put(join(dir, 'old.txt.redirect'), `moved_to: local\nbucket: brain-files\npath: plan.txt\nmoved_at: 2026-04-01\noriginal_hash: ${createHash('sha256').update(PLAN).digest('hex')}\n`);

  const preview = await files('clean', dir, '--dry-run');
  expect(preview.exit).toBe(0);
  expect(preview.out).toContain('Dry run: 2 redirect breadcrumb(s) would be cleaned');
  expect(readdirSync(dir)).toHaveLength(8);

  const { exit, out } = await files('clean', dir, '--yes');
  expect({ exit, left: readdirSync(dir).sort() }).toEqual({ exit: 0, left: Object.keys(NOTES).sort() });
  for (const [name, content] of Object.entries(NOTES)) {
    expect(read(join(dir, name))).toBe(content);
    expect(out).toContain(`Keeping ${name}: not a gbrain pointer`);
  }
});

for (const [name, prepare, reason] of [
  ['is missing', () => {}, 'plan.txt is not in storage'],
  ['is another file', () => { put(join(store, 'plan.txt'), 'something else'); }, 'is not the file it points to'],
  ['cannot be read', () => { mkdirSync(join(store, 'plan.txt')); }, 'could not be read'],
  ['cannot be looked up because no storage is set', () => useStorage(null), 'no storage is configured'],
] as const) {
  test(`clean keeps a pointer whose stored file ${name}`, async () => {
    const dir = join(root, 'notes');
    const pointer = put(join(dir, 'plan.txt.redirect.yaml'), pointerTo('plan.txt', PLAN));
    prepare();
    expect((await files('clean', dir, '--dry-run')).out).toContain('Dry run: 0 redirect breadcrumb(s)');
    const { exit, out } = await files('clean', dir, '--yes');
    expect(exit).toBe(1);
    expect(out).toContain(reason);
    expect(read(pointer)).toBe(pointerTo('plan.txt', PLAN));
  });
}

test('the installed command keeps both files on a real brain', () => {
  rmSync(join(home, '.gbrain'), { recursive: true });
  const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 });
  expect(cli('init', '--pglite', '--no-embedding').status).toBe(0);
  const configPath = join(home, '.gbrain', 'config.json');
  put(configPath, JSON.stringify({ ...JSON.parse(read(configPath)), storage: { backend: 'local', bucket: 'b', localPath: store } }));
  put(join(store, 'plan.txt'), PLAN);
  put(join(store, '.supabase'), 'prefix: .\nbucket: b\n');
  const note = put(join(root, 'notes', 'ideas.redirect'), 'ordinary text\n');
  for (const [args, expected] of [
    [['redirect', store], 'Dry run: 0 files would be redirected.'], [['clean', dirname(note), '--yes'], 'Dry run: 0 redirect breadcrumb(s)'],
    [['mirror', dirname(note)], 'Dry run'], [['restore', dirname(note)], 'Dry run'], [['sync', dirname(note)], 'Dry run'],
  ] as const) {
    expect(cli('files', ...args, '--dry-run').stdout).toContain(expected);
  }
  const redirect = cli('files', 'redirect', store);
  expect({ status: redirect.status, plan: existsSync(join(store, 'plan.txt')) }).toEqual({ status: 1, plan: true });
  const clean = cli('files', 'clean', dirname(note), '--yes');
  expect({ status: clean.status, note: existsSync(note) }).toEqual({ status: 0, note: true });
}, 300_000);
