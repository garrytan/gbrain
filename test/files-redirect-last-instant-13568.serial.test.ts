/**
 * `gbrain files redirect` and another program that writes in the last instant (#13568).
 *
 * 1. Protects: a new version of a file that is saved after `redirect` has checked the old one, and a file that appears at the pointer's name.
 * 2. Fails when: `redirect` deletes the new version or writes its pointer over that file.
 * 3. Seam: mock.module('node:fs') lets the other program write right before the call that would take its file away, hence serial.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const real = { ...fs };
let watched = '';
let otherProgram: (() => void) | null = null;
const before = (...paths: unknown[]) => { if (paths.includes(watched) && otherProgram) { const write = otherProgram; otherProgram = null; write(); } };
let linkWorks = true;
let wholeSeconds = false;
const wholeSecond = (ns: bigint) => ns - ns % 1_000_000_000n;
let onRead: ((fd: number) => void) | null = null;
let onOpen: ((path: string, fd: number) => void) | null = null;
let onWrite: ((fd: number) => void) | null = null;
let onClose: ((fd: number) => void) | null = null;
let onCall: ((call: 'chmod' | 'fsync', fd: number) => void) | null = null;
const mocked = {
  ...real,
  openSync: (path: string, ...rest: [number, number?]) => { const fd = real.openSync(path, ...rest); onOpen?.(path, fd); return fd; },
  writeSync: (fd: number, ...rest: unknown[]) => { onWrite?.(fd); return (real.writeSync as (...a: unknown[]) => number)(fd, ...rest); },
  closeSync: (fd: number) => { real.closeSync(fd); onClose?.(fd); },
  fchmodSync: (fd: number, mode: number) => { real.fchmodSync(fd, mode); onCall?.('chmod', fd); },
  fsyncSync: (fd: number) => { onCall?.('fsync', fd); real.fsyncSync(fd); },
  readSync: (fd: number, ...rest: unknown[]) => { const size = (real.readSync as (...a: unknown[]) => number)(fd, ...rest); onRead?.(fd); return size; },
  lstatSync: (path: string, options?: fs.StatOptions) => {
    const stat = real.lstatSync(path, options) as fs.BigIntStats;
    return wholeSeconds && options?.bigint ? Object.assign(stat, { mtimeNs: wholeSecond(stat.mtimeNs), ctimeNs: wholeSecond(stat.ctimeNs) }) : stat;
  },
  unlinkSync: (path: string) => { before(path); real.unlinkSync(path); },
  renameSync: (from: string, to: string) => { before(from, to); real.renameSync(from, to); },
  linkSync: (from: string, to: string) => { before(to); if (!linkWorks) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); real.linkSync(from, to); },
};
mock.module('node:fs', () => mocked);
mock.module('fs', () => mocked);
const { runFiles } = await import('../src/commands/files.ts');

let root: string;
let dir: string;
let photo: string;

beforeEach(async () => {
  watched = '';
  root = real.mkdtempSync(join(tmpdir(), 'gbrain-redirect-instant-'));
  dir = join(root, 'notes');
  photo = join(dir, 'photo.txt');
  for (const folder of ['notes', 'store', 'home/.gbrain']) real.mkdirSync(join(root, folder), { recursive: true });
  real.writeFileSync(join(root, 'home/.gbrain/config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: join(root, 'store') } }));
  real.writeFileSync(photo, 'version 1');
  otherProgram = null;
  onRead = onOpen = onWrite = onClose = onCall = null;
  linkWorks = true;
  wholeSeconds = false;
  expect((await files('mirror', dir)).exit).toBe(0);
});
afterEach(() => { real.rmSync(root, { recursive: true, force: true }); });

async function files(...args: string[]): Promise<{ exit: number; out: string }> {
  const lines: string[] = [];
  const spies = [
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT:${code ?? 0}`); }) as never),
  ];
  let exit = 0;
  try {
    await withEnv({ GBRAIN_HOME: join(root, 'home') }, () => runFiles({ executeRaw: async () => [] } as unknown as BrainEngine, args));
  } catch (error) {
    const code = /^EXIT:(\d+)$/.exec((error as Error).message);
    if (!code) throw error;
    exit = Number(code[1]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { exit, out: lines.join('\n') };
}
const notes = () => Object.fromEntries(real.readdirSync(dir).filter(name => name !== '.supabase').map(name => [name, real.readFileSync(join(dir, name), 'utf-8')]));

for (const [name, write] of [
  ['writes into the file', () => real.writeFileSync(photo, 'version 2')],
  ['replaces the file', () => { real.writeFileSync(join(root, 'new'), 'version 2'); real.renameSync(join(root, 'new'), photo); }],
] as const) {
  test(`redirect keeps the new version when a program ${name} in the last instant`, async () => {
    watched = photo;
    otherProgram = write;
    const { exit, out } = await files('redirect', dir);
    expect(otherProgram).toBeNull();
    expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'version 2' } });
    expect(out).toContain('Skipping photo.txt: another program changed it');
  });
}

test('redirect does not write its pointer over a file that appears in the last instant', async () => {
  watched = `${photo}.redirect.yaml`;
  otherProgram = () => real.writeFileSync(watched, 'my only copy');
  const { exit } = await files('redirect', dir);
  expect(otherProgram).toBeNull();
  expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'version 1', 'photo.txt.redirect.yaml': 'my only copy' } });
});

test('restore does not overwrite a file that appears in the last instant', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  const pointer = notes()['photo.txt.redirect.yaml'];
  watched = photo;
  otherProgram = () => real.writeFileSync(photo, 'my only copy');
  const { exit } = await files('restore', dir);
  expect(otherProgram).toBeNull();
  expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'my only copy', 'photo.txt.redirect.yaml': pointer } });
});

test('restore keeps a file that another program puts at the pointer name in the last instant', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  watched = `${photo}.redirect.yaml`;
  otherProgram = () => real.writeFileSync(watched, 'my only copy');
  const { exit } = await files('restore', dir);
  expect(otherProgram).toBeNull();
  expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'version 1', 'photo.txt.redirect.yaml': 'my only copy' } });
});

test('redirect and restore work with a name that is almost as long as the disk allows', async () => {
  const name = 'ä'.repeat(118);
  real.renameSync(photo, join(dir, name));
  real.rmSync(join(dir, '.supabase'));
  expect((await files('mirror', dir)).exit).toBe(0);
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(Object.keys(notes())).toEqual([`${name}.redirect.yaml`]);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(notes()).toEqual({ [name]: 'version 1' });
});

test('redirect keeps an edit that is saved while the moved file is being hashed', async () => {
  const open = real.openSync(photo, 'r+');
  let moved: number | null = null;
  onOpen = (path, fd) => { if (path.startsWith(`${photo}.gbrain-`)) moved = fd; };
  onRead = fd => { if (fd === moved) { onRead = null; real.writeSync(open, 'V', 0); } };
  const { exit } = await files('redirect', dir);
  real.closeSync(open);
  expect(onRead).toBeNull();
  expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'Version 1' } });
});

for (const [how, afterEdit] of [
  ['follows an earlier one', () => {}],
  ['is hidden behind an old file time', (open: number) => real.futimesSync(open, 1577836800, 1577836800)],
] as const) {
  test(`redirect keeps an edit during the check that ${how} within the same tick of the clock`, async () => {
    for (let round = 0; round < 20; round++) {
      real.writeFileSync(photo, 'version 1');
      const open = real.openSync(photo, 'r+');
      let moved: number | null = null;
      onOpen = (path, fd) => { if (path.startsWith(`${photo}.gbrain-`)) moved = fd; };
      onClose = fd => { if (fd === moved) moved = null; };
      onRead = fd => { if (fd === moved) { onRead = null; real.writeSync(open, 'V', 0); afterEdit(open); } };
      watched = photo;
      otherProgram = () => { real.writeSync(open, 'version 1', 0); afterEdit(open); };
      const { exit } = await files('redirect', dir);
      real.closeSync(open);
      expect({ round, edited: onRead === null, exit, notes: notes() }).toEqual({ round, edited: true, exit: 1, notes: { 'photo.txt': 'Version 1' } });
    }
  });
}

test('redirect keeps an edit during the check on a disk that keeps only whole seconds', async () => {
  wholeSeconds = true;
  const open = real.openSync(photo, 'r+');
  let moved: number | null = null;
  onOpen = (path, fd) => { if (path.startsWith(`${photo}.gbrain-`)) moved = fd; };
  onRead = fd => { if (fd === moved) { onRead = null; real.writeSync(open, 'V', 0); } };
  const { exit } = await files('redirect', dir);
  real.closeSync(open);
  expect({ edited: onRead === null, exit, notes: notes() }).toEqual({ edited: true, exit: 1, notes: { 'photo.txt': 'Version 1' } });
});

test('redirect keeps a file that is written while it waits for the clock', async () => {
  const open = real.openSync(photo, 'r+');
  onOpen = path => { if (path.startsWith(`${photo}.gbrain-`)) { onOpen = null; real.writeSync(open, 'V', 0); } };
  const { exit } = await files('redirect', dir);
  real.closeSync(open);
  expect({ exit, notes: notes() }).toEqual({ exit: 1, notes: { 'photo.txt': 'Version 1' } });
});

test('restore on a disk without hard links keeps a file that another program swaps in while the copy fails', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  linkWorks = false;
  let final: number | null = null;
  onOpen = (path, fd) => { if (path === photo) final = fd; };
  onWrite = fd => {
    if (fd !== final) return;
    onWrite = null;
    real.writeFileSync(join(root, 'new'), 'my only copy');
    real.renameSync(join(root, 'new'), photo);
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  };
  const { exit } = await files('restore', dir);
  expect(onWrite).toBeNull();
  expect({ exit, photo: notes()['photo.txt'], pointer: 'photo.txt.redirect.yaml' in notes() }).toEqual({ exit: 1, photo: 'my only copy', pointer: true });
});

test('restore keeps files that are not plain pointers', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  const pointer = notes()['photo.txt.redirect.yaml']!;
  const storedPath = /^storage_path: (.+)$/m.exec(pointer)![1]!;
  const own = {
    'list.redirect': `my own notes, not a pointer\npath: ${storedPath}\n`,
    'joined.redirect.yaml': `${pointer.replaceAll('local://', 'supabase://')}${pointer}`,
    'noted.redirect.yaml': `${pointer}Ask Alice before you delete this.\n`,
    'elsewhere.redirect.yaml': pointer.replace(/^hash: .*\n/m, '').replace('local://', 'supabase://'),
  };
  for (const [name, content] of Object.entries(own)) real.writeFileSync(join(dir, name), content);
  const { exit, out } = await files('restore', dir);
  expect(exit).toBe(1);
  expect(notes()).toEqual({ ...own, 'photo.txt': 'version 1', joined: 'version 1', noted: 'version 1', elsewhere: 'version 1' });
  for (const name of Object.keys(own)) expect(out).toContain(name);
});

test('restore keeps a pointer that is itself a stored file', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  const stored = join(root, 'store/kept.redirect.yaml');
  const text = notes()['photo.txt.redirect.yaml']!;
  real.writeFileSync(stored, text);
  const { exit, out } = await files('restore', join(root, 'store'));
  expect({ exit, stored: real.readFileSync(stored, 'utf-8') }).toEqual({ exit: 0, stored: text });
  expect(out).toContain('kept.redirect.yaml: it lies in your storage folder');
});

test('restore still restores, and keeps the pointer, when a part of the storage folder cannot be read', async () => {
  expect((await files('redirect', dir)).exit).toBe(0);
  real.symlinkSync('round', join(root, 'store/round'));
  const { exit, out } = await files('restore', dir);
  expect({ exit, notes: Object.keys(notes()).sort() }).toEqual({ exit: 0, notes: ['photo.txt', 'photo.txt.redirect.yaml'] });
  expect(out).toContain('could not be read');
});

for (const [name, at] of [['before the copy starts', 'chmod'], ['before the copy fails', 'fsync']] as const) {
  test(`restore on a disk without hard links keeps what another program writes into the new file ${name}`, async () => {
    expect((await files('redirect', dir)).exit).toBe(0);
    linkWorks = false;
    let final: number | null = null;
    onOpen = (path, fd) => { if (path === photo && final === null) final = fd; };
    onCall = (call, fd) => {
      if (call !== at || fd !== final) return;
      onCall = null;
      real.writeFileSync(photo, 'my only copy');
      if (at === 'fsync') throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };
    const { exit } = await files('restore', dir);
    expect(onCall).toBeNull();
    expect({ exit, photo: notes()['photo.txt'], pointer: 'photo.txt.redirect.yaml' in notes() }).toEqual({ exit: 1, photo: 'my only copy', pointer: true });
  });
}

test('a file is flushed to disk before it is checked, so a later change in memory shows', async () => {
  const calls: string[] = [];
  let moved: number | null = null;
  onOpen = (path, fd) => { if (path.startsWith(`${photo}.gbrain-`)) moved = fd; };
  onCall = (call, fd) => { if (fd === moved) calls.push(call); };
  onRead = fd => { if (fd === moved) calls.push('read'); };
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(calls.slice(0, 2)).toEqual(['fsync', 'read']);
});

test('without another program redirect leaves only its pointer and restore only the file', async () => {
  watched = '';
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(Object.keys(notes())).toEqual(['photo.txt.redirect.yaml']);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(notes()).toEqual({ 'photo.txt': 'version 1' });
});
