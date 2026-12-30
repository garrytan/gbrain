/**
 * `gbrain files clean --yes` deletes pointers for good (#13468).
 *
 * 1. Protects: it removes only pointers gbrain wrote, and only when this storage holds exactly the file they point to.
 * 2. Fails when: an ordinary file ending in `.redirect` or `.redirect.yaml` is deleted, or the last record of where a file went.
 * 3. The command doesn't read the database, so an empty engine stands in; the last test runs the real CLI on a PGLite brain.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createStorage } from '../src/core/storage.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = resolve(import.meta.dir, '..');
const PLAN = 'the plan\n';
const PLAN_HASH = createHash('sha256').update(PLAN).digest('hex');
let root: string;
let home: string;
let store: string;
let dir: string;

const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path; };
const read = (path: string) => readFileSync(path, 'utf-8');
const pointer = (over: Record<string, string | null> = {}) => Object.entries({
  target: 'local://brain-files/plan.txt', bucket: 'brain-files', storage_path: 'plan.txt', size: '9', size_human: '9 B',
  hash: `sha256:${PLAN_HASH}`, mime: 'text/plain', uploaded: '2026-04-11T00:00:00.000Z', ...over,
}).filter(([, value]) => value !== null).map(([key, value]) => `${key}: ${value}\n`).join('');
const legacyPointer = `moved_to: local\nbucket: brain-files\npath: plan.txt\nmoved_at: 2026-04-01\noriginal_hash: ${PLAN_HASH}\n`;

function useStorage(localPath: string | null, privateMode = false) {
  put(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', ...(localPath ? { storage: { backend: 'local', bucket: 'brain-files', localPath, privateMode } } : {}) }));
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
  root = mkdtempSync(join(tmpdir(), 'gbrain-clean-'));
  home = join(root, 'home');
  store = join(root, 'store');
  dir = join(root, 'notes');
  useStorage(store);
  put(join(store, 'plan.txt'), PLAN);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const NOTES: Record<string, string> = {
  'about-pointers.redirect.yaml': `${pointer()}Remember to ask Alice about this one.\n`,
  'commented.redirect.yaml': `# do not delete: scanned on paper only\n${pointer()}`,
  'empty.redirect': '',
  'edited-twice.redirect.yaml': `${pointer()}storage_path: plan.txt\n`,
  'joined.redirect.yaml': `${pointer({ target: 'supabase://archive/taxes.pdf', bucket: 'archive', storage_path: 'taxes.pdf' })}${pointer()}`,
  'joined-old.redirect': `${legacyPointer.replace('moved_to: local', 'moved_to: supabase').replace('plan.txt', 'taxes.pdf')}${pointer()}`,
  'note-after-return.redirect.yaml': pointer({ type: 'doc\rDO NOT DELETE: only copy on tape' }),
  'note-in-field.redirect.yaml': pointer({ mime: 'text/plain # do not delete: the original is in box 7' }),
  'note-in-link.redirect.yaml': pointer({ source_url: 'https://example.com/a ask Alice first' }),
  'ideas.redirect': 'ordinary text\n',
  'list.redirect': 'path: plan.txt\n',
  'todo.redirect.yaml': 'title: move the site\nstatus: open\n',
};

test('clean removes both kinds of pointer and keeps ordinary files with the same ending', async () => {
  for (const [name, content] of Object.entries(NOTES)) put(join(dir, name), content);
  put(join(dir, 'sub', 'plan.txt.redirect.yaml'), pointer());
  put(join(dir, 'old.txt.redirect'), legacyPointer);

  const preview = await files('clean', dir, '--dry-run');
  expect(preview.exit).toBe(0);
  expect(preview.out).toContain('Dry run: 2 redirect breadcrumb(s) would be cleaned');
  expect(readdirSync(dir)).toHaveLength(Object.keys(NOTES).length + 2);

  const { exit, out } = await files('clean', dir, '--yes');
  expect({ exit, left: readdirSync(dir).sort() }).toEqual({ exit: 0, left: [...Object.keys(NOTES), 'sub'].sort() });
  expect(readdirSync(join(dir, 'sub'))).toEqual([]);
  expect(out).toContain('Cleaned 2 redirect breadcrumbs');
  for (const [name, content] of Object.entries(NOTES)) {
    expect(read(join(dir, name))).toBe(content);
    expect(out).toContain(`Keeping ${name}: it isn't a gbrain pointer`);
  }
  expect(read(join(store, 'plan.txt'))).toBe(PLAN);
});

test('ordinary files need no storage to be kept', async () => {
  useStorage(null);
  const note = put(join(dir, 'ideas.redirect'), 'ordinary text\n');
  expect((await files('clean', dir, '--yes')).exit).toBe(0);
  expect(read(note)).toBe('ordinary text\n');
});

for (const [name, content, reason] of [
  ['has no hash', pointer({ hash: null }), 'no valid hash'],
  ['has an empty hash', pointer({ hash: '' }), 'no valid hash'],
  ['has a broken hash', pointer({ hash: 'not-a-hash' }), 'no valid hash'],
  ['points to another kind of storage', pointer({ target: 'supabase://brain-files/plan.txt' }), 'other storage'],
  ['points to another bucket', pointer({ target: 'local://prod/plan.txt', bucket: 'prod' }), 'other storage'],
  ['names two different buckets', pointer({ bucket: 'prod' }), 'other storage'],
  ['names two different files', pointer({ target: 'local://brain-files/other.txt' }), 'other storage'],
  ['leads out of the storage folder', pointer({ target: 'local://brain-files/../plan.txt', storage_path: '../plan.txt' }), 'unsafe storage_path'],
  ['is old and points to another kind of storage', legacyPointer.replace('moved_to: local', 'moved_to: supabase'), 'other storage'],
  ['is really a setting for a website', 'path: plan.txt\nmoved_to: archive/q4\n', 'no valid hash'],
] as const) {
  test(`clean keeps a pointer that ${name}`, async () => {
    const kept = put(join(dir, 'plan.txt.redirect.yaml'), content);
    put(join(dir, 'good.txt.redirect.yaml'), pointer());
    for (const flags of [['--dry-run'], ['--yes']]) {
      const { exit, out } = await files('clean', dir, ...flags);
      expect(exit).toBe(flags[0] === '--dry-run' ? 0 : 1);
      expect(out).toContain(`Keeping plan.txt.redirect.yaml: `);
      expect(out).toContain(reason);
      expect(read(kept)).toBe(content);
    }
    expect(existsSync(join(dir, 'good.txt.redirect.yaml'))).toBe(false);
  });
}

for (const [name, prepare, reason] of [
  ['is missing', () => rmSync(join(store, 'plan.txt')), 'plan.txt is not in storage'],
  ['is another file', () => put(join(store, 'plan.txt'), 'something else'), 'is not the file it points to'],
  ['cannot be read', () => { rmSync(join(store, 'plan.txt')); mkdirSync(join(store, 'plan.txt')); }, 'could not be read'],
  ['cannot be looked up because no storage is set', () => useStorage(null), 'no storage is configured'],
] as const) {
  test(`clean keeps a pointer whose stored file ${name}`, async () => {
    const kept = put(join(dir, 'plan.txt.redirect.yaml'), pointer());
    prepare();
    for (const flags of [['--dry-run'], ['--yes']]) {
      const { exit, out } = await files('clean', dir, ...flags);
      expect(exit).toBe(flags[0] === '--dry-run' ? 0 : 1);
      expect(out).toContain(reason);
      expect(read(kept)).toBe(pointer());
    }
  });
}

test('clean does not create a storage folder that is missing', async () => {
  useStorage(join(root, 'unplugged', 'store'));
  const kept = put(join(dir, 'plan.txt.redirect.yaml'), pointer());
  for (const [flag, code] of [['--dry-run', 0], ['--yes', 1]] as const) {
    const { exit, out } = await files('clean', dir, flag);
    expect(exit).toBe(code);
    expect(out).toContain('its folder is missing');
    expect(read(kept)).toBe(pointer());
    expect(existsSync(join(root, 'unplugged'))).toBe(false);
  }
});

test('clean still removes a pointer with every field and Windows line endings', async () => {
  put(join(dir, 'plan.txt.redirect.yaml'), pointer({ source_url: 'https://example.com/plan?v=2', type: 'transcript', size: '1610612736', size_human: '1.5 GB' }).replaceAll('\n', '\r\n'));
  put(join(dir, 'old.txt.redirect'), legacyPointer.replace('original_hash: ', 'original_hash: sha256:'));
  expect((await files('clean', dir, '--yes')).exit).toBe(0);
  expect(readdirSync(dir)).toEqual([]);
});

for (const [name, dirOf] of [
  ['the folder contains the storage folder', () => root],
  ['the folder is the storage folder', () => store],
  ['the folder is a link to the storage folder', () => { const link = join(root, 'link'); symlinkSync(store, link, 'dir'); return link; }],
  ['the folder lies in the storage folder', () => join(store, 'backup')],
] as const) {
  test(`clean deletes nothing from storage when ${name}`, async () => {
    const stored = put(join(store, 'backup', 'item.redirect.yaml'), pointer());
    const outer = put(join(dir, 'a-outer.redirect.yaml'), pointer({
      target: 'local://brain-files/backup/item.redirect.yaml', storage_path: 'backup/item.redirect.yaml', hash: `sha256:${createHash('sha256').update(pointer()).digest('hex')}`,
    }));
    const { exit, out } = await files('clean', dirOf(), '--yes');
    expect({ exit, stored: read(stored) }).toEqual({ exit: 1, stored: pointer() });
    expect(out).toContain('item.redirect.yaml: it lies in your storage folder');
    expect(existsSync(outer)).toBe(name !== 'the folder contains the storage folder');
  });
}

for (const [name, link] of [
  ['the notes folder itself', () => symlinkSync(dir, join(store, 'notes'), 'dir')],
  ['the folder it is in', () => symlinkSync(join(dir, 'sub'), join(store, 'sub'), 'dir')],
  ['the folder it is in, through a second link', () => { mkdirSync(join(root, 'more')); symlinkSync(join(root, 'more'), join(store, 'more'), 'dir'); symlinkSync(join(dir, 'sub'), join(root, 'more', 'sub'), 'dir'); }],
  ['the pointer', () => symlinkSync(join(dir, 'sub', 'inner.redirect.yaml'), join(store, 'inner'))],
] as const) {
  test(`clean keeps a pointer when a link in the storage folder leads to ${name}`, async () => {
    const stored = put(join(dir, 'sub', 'inner.redirect.yaml'), pointer());
    link();
    const { exit, out } = await files('clean', dir, '--yes');
    expect({ exit, stored: existsSync(stored) && read(stored) }).toEqual({ exit: 1, stored: pointer() });
    expect(out).toContain('inner.redirect.yaml: it lies in your storage folder, or a link in there leads to it');
  });
}

test('clean keeps every pointer when a link in the storage folder cannot be followed', async () => {
  const kept = put(join(dir, 'plan.txt.redirect.yaml'), pointer());
  symlinkSync('round', join(store, 'round'));
  const { exit, out } = await files('clean', dir, '--yes');
  expect({ exit, kept: existsSync(kept) }).toEqual({ exit: 1, kept: true });
  expect(out).toContain('could not be read');
});

test('a dangling link in the storage folder does not stop clean', async () => {
  put(join(dir, 'plan.txt.redirect.yaml'), pointer());
  symlinkSync(join(root, 'gone'), join(store, 'dangling'));
  expect({ ...(await files('clean', dir, '--yes')), out: '', left: readdirSync(dir) }).toEqual({ exit: 0, out: '', left: [] });
});

test.skipIf(process.platform === 'win32')('storage set to private in any truthy way stays private', async () => {
  for (const privateMode of [true, 'true', 1]) {
    const localPath = join(root, `private-${typeof privateMode}`);
    const storage = await createStorage({ backend: 'local', bucket: 'brain-files', localPath, privateMode: privateMode as boolean });
    await storage.upload('plan.txt', Buffer.from(PLAN));
    expect([localPath, join(localPath, 'plan.txt')].map(path => statSync(path).mode & 0o777)).toEqual([0o700, 0o600]);
  }
});

test.skipIf(process.platform === 'win32')('clean leaves the permissions of a private storage folder alone', async () => {
  useStorage(store, true);
  put(join(dir, 'plan.txt.redirect.yaml'), pointer());
  chmodSync(store, 0o750);
  for (const flag of ['--dry-run', '--yes']) {
    expect((await files('clean', dir, flag)).exit).toBe(0);
    expect(statSync(store).mode & 0o777).toBe(0o750);
  }
  expect(readdirSync(dir)).toEqual([]);
});

test('clean removes what mirror and redirect just wrote', async () => {
  put(join(dir, 'photo.txt'), 'photo');
  expect((await files('mirror', dir)).exit).toBe(0);
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(readdirSync(dir)).toContain('photo.txt.redirect.yaml');
  const { exit, out } = await files('clean', dir, '--yes');
  expect({ exit, left: readdirSync(dir).filter(name => name !== '.supabase') }).toEqual({ exit: 0, left: [] });
  expect(out).toContain('Cleaned 1 redirect breadcrumbs');
});

test('the installed command keeps an ordinary file and removes a pointer on a real brain', () => {
  rmSync(join(home, '.gbrain'), { recursive: true });
  const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 });
  expect(cli('init', '--pglite', '--no-embedding').status).toBe(0);
  const configPath = join(home, '.gbrain', 'config.json');
  put(configPath, JSON.stringify({ ...JSON.parse(read(configPath)), storage: { backend: 'local', bucket: 'brain-files', localPath: store } }));
  const note = put(join(dir, 'ideas.redirect'), 'ordinary text\n');
  const removed = put(join(dir, 'plan.txt.redirect.yaml'), pointer());
  expect(cli('files', 'clean', dir, '--yes', '--dry-run').stdout).toContain('Dry run: 1 redirect breadcrumb(s)');
  expect(existsSync(removed)).toBe(true);
  const clean = cli('files', 'clean', dir, '--yes');
  expect({ status: clean.status, note: existsSync(note), pointer: existsSync(removed) }).toEqual({ status: 0, note: true, pointer: false });
}, 300_000);
