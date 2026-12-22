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
const mocked = {
  ...real,
  unlinkSync: (path: string) => { before(path); real.unlinkSync(path); },
  renameSync: (from: string, to: string) => { before(from, to); real.renameSync(from, to); },
  linkSync: (from: string, to: string) => { before(to); real.linkSync(from, to); },
};
mock.module('node:fs', () => mocked);
mock.module('fs', () => mocked);
const { runFiles } = await import('../src/commands/files.ts');

let root: string;
let dir: string;
let photo: string;

beforeEach(async () => {
  root = real.mkdtempSync(join(tmpdir(), 'gbrain-redirect-instant-'));
  dir = join(root, 'notes');
  photo = join(dir, 'photo.txt');
  for (const folder of ['notes', 'store', 'home/.gbrain']) real.mkdirSync(join(root, folder), { recursive: true });
  real.writeFileSync(join(root, 'home/.gbrain/config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: join(root, 'store') } }));
  real.writeFileSync(photo, 'version 1');
  otherProgram = null;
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
    await withEnv({ GBRAIN_HOME: join(root, 'home') }, () => runFiles({} as BrainEngine, args));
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

test('without another program redirect leaves only its pointer and restore only the file', async () => {
  watched = '';
  expect((await files('redirect', dir)).exit).toBe(0);
  expect(Object.keys(notes())).toEqual(['photo.txt.redirect.yaml']);
  expect((await files('restore', dir)).exit).toBe(0);
  expect(notes()).toEqual({ 'photo.txt': 'version 1' });
});
