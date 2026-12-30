/**
 * #13467: `gbrain files redirect` removes originals, so it must not remove or overwrite a file that has no other copy.
 *
 * 1. Protects: a file whose "stored copy" is that same file, and any file that already has the pointer's name.
 * 2. Fails when: the only copy of a file is removed, or a pointer overwrites something else.
 * 3. The command does not read the database, so an empty engine stands in; the last test runs the real CLI on a PGLite brain.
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
    await withEnv({ GBRAIN_HOME: home }, () => runFiles({ executeRaw: async () => [] } as unknown as BrainEngine, args));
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

for (const [name, content] of [
  ['an ordinary note', 'my own notes on the redirect\n'],
  ['settings that look like a pointer', 'path: /old/plan\nmoved_to: /new/plan\ntype: 301\n'],
  ['a pointer to another stored file', 'target: s3://other-bucket/archive/v1.txt\nbucket: other-bucket\nstorage_path: archive/v1.txt\nsource_url: https://example.com/only-link\nhash: not-a-hash\n'],
  ['a pointer to an earlier version', pointerTo('plan.txt', 'the plan of last week\n')],
] as const) {
  test(`redirect does not overwrite ${name} that has the name of its pointer`, async () => {
    const dir = join(root, 'att');
    put(join(dir, 'plan.txt'), PLAN);
    put(join(store, 'plan.txt'), PLAN);
    put(join(dir, 'photo.txt'), 'photo');
    put(join(store, 'photo.txt'), 'photo');
    put(join(dir, '.supabase'), 'prefix: .\nbucket: brain-files\n');
    const pointer = put(join(dir, 'plan.txt.redirect.yaml'), content);
    expect((await files('redirect', dir, '--dry-run')).out).not.toContain('Would redirect: plan.txt');
    const { exit, out } = await files('redirect', dir);
    expect(exit).toBe(1);
    expect(out).toContain('Redirected 1 files');
    expect([read(join(dir, 'plan.txt')), read(pointer), existsSync(join(dir, 'photo.txt'))]).toEqual([PLAN, content, false]);
  });
}

test('redirect leaves a pointer to the same stored file as it is', async () => {
  const dir = join(root, 'att');
  put(join(dir, 'plan.txt'), PLAN);
  put(join(store, 'plan.txt'), PLAN);
  put(join(dir, '.supabase'), 'prefix: .\nbucket: brain-files\n');
  const pointer = `${pointerTo('plan.txt', PLAN)}source_url: https://example.com/only-link\n`;
  put(join(dir, 'plan.txt.redirect.yaml'), pointer);
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(readdirSync(dir).sort()).toEqual(['.supabase', 'plan.txt.redirect.yaml']);
  expect(read(join(dir, 'plan.txt.redirect.yaml'))).toBe(pointer);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(read(join(dir, 'plan.txt'))).toBe(PLAN);
});

test('redirect keeps a file whose stored copy is a link to its own pointer', async () => {
  const dir = join(root, 'att');
  const content = 'target: local://b/other.txt\nstorage_path: other.txt\n';
  put(join(dir, 'plan.txt'), content);
  put(join(dir, 'plan.txt.redirect.yaml'), content);
  put(join(dir, '.supabase'), 'prefix: .\nbucket: b\n');
  symlinkSync(join(dir, 'plan.txt.redirect.yaml'), join(store, 'plan.txt'));
  expect((await files('redirect', dir)).exit).toBe(1);
  expect([read(join(dir, 'plan.txt')), read(join(dir, 'plan.txt.redirect.yaml'))]).toEqual([content, content]);
});

test('redirect and restore still work when storage holds a second copy', async () => {
  const dir = join(root, 'att');
  put(join(dir, 'sub', 'plan.txt'), PLAN);
  put(join(store, 'sub', 'plan.txt'), PLAN);
  put(join(dir, '.supabase'), 'prefix: .\nbucket: b\n');
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(readdirSync(join(dir, 'sub'))).toEqual(['plan.txt.redirect.yaml']);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(read(join(dir, 'sub', 'plan.txt'))).toBe(PLAN);
});

test('the installed command keeps the only copy on a real brain, and previews it', () => {
  rmSync(join(home, '.gbrain'), { recursive: true });
  const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 });
  expect(cli('init', '--pglite', '--no-embedding').status).toBe(0);
  const configPath = join(home, '.gbrain', 'config.json');
  put(configPath, JSON.stringify({ ...JSON.parse(read(configPath)), storage: { backend: 'local', bucket: 'b', localPath: store } }));
  put(join(store, 'plan.txt'), PLAN);
  put(join(store, '.supabase'), 'prefix: .\nbucket: b\n');
  const preview = cli('files', 'redirect', store, '--dry-run');
  expect([preview.status, preview.stdout.includes('0 files would be redirected')]).toEqual([1, true]);
  const redirect = cli('files', 'redirect', store);
  expect([redirect.status, read(join(store, 'plan.txt'))]).toEqual([1, PLAN]);
}, 180_000);
