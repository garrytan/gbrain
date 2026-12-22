/**
 * `gbrain files clean --yes` and another program that writes to the same name in the last instant (#13468).
 *
 * 1. Protects: a file that another program puts at a pointer's name after `clean` has checked the pointer.
 * 2. Fails when: `clean` deletes that file, moves it away without saying where, or replaces a newer one while putting it back.
 * 3. Seam: mock.module('node:fs') lets the other program write right before the first call that takes the pointer away, hence serial.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const real = { ...fs };
let target = '';
let otherProgram: (() => void) | null = null;
let linkWorks = true;
const before = (path: unknown) => { if (path === target && otherProgram) { const write = otherProgram; otherProgram = null; write(); } };
const mocked = {
  ...real,
  unlinkSync: (path: string) => { before(path); real.unlinkSync(path); },
  renameSync: (from: string, to: string) => { before(from); real.renameSync(from, to); },
  linkSync: (from: string, to: string) => { if (!linkWorks) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); real.linkSync(from, to); },
};
mock.module('node:fs', () => mocked);
mock.module('fs', () => mocked);
const { runFiles } = await import('../src/commands/files.ts');
const { removeCheckedFile } = await import('../src/commands/files-redirect-checks.ts');

const PLAN = 'the plan\n';
const POINTER = `target: local://brain-files/plan.txt\nbucket: brain-files\nstorage_path: plan.txt\nsize: 9\nsize_human: 9 B\nhash: sha256:${createHash('sha256').update(PLAN).digest('hex')}\nmime: text/plain\nuploaded: 2026-04-11T00:00:00.000Z\n`;
let root: string;
let dir: string;

beforeEach(() => {
  root = real.mkdtempSync(join(tmpdir(), 'gbrain-instant-'));
  dir = join(root, 'notes');
  for (const folder of ['notes', 'store', 'home/.gbrain']) real.mkdirSync(join(root, folder), { recursive: true });
  real.writeFileSync(join(root, 'home/.gbrain/config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: join(root, 'store') } }));
  real.writeFileSync(join(root, 'store/plan.txt'), PLAN);
  target = join(dir, 'plan.txt.redirect.yaml');
  real.writeFileSync(target, POINTER);
  otherProgram = null;
  linkWorks = true;
});
afterEach(() => { real.rmSync(root, { recursive: true, force: true }); });

async function clean(): Promise<{ exit: number; out: string }> {
  const lines: string[] = [];
  const spies = [
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); }),
    spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT:${code ?? 0}`); }) as never),
  ];
  let exit = 0;
  try {
    await withEnv({ GBRAIN_HOME: join(root, 'home') }, () => runFiles({} as BrainEngine, ['clean', dir, '--yes']));
  } catch (error) {
    const code = /^EXIT:(\d+)$/.exec((error as Error).message);
    if (!code) throw error;
    exit = Number(code[1]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { exit, out: lines.join('\n') };
}
const contents = () => real.readdirSync(dir).map(name => real.readFileSync(join(dir, name), 'utf-8'));

for (const [name, write] of [
  ['replaces the pointer', () => { real.writeFileSync(join(root, 'new'), 'my only copy'); real.renameSync(join(root, 'new'), target); }],
  ['writes into the pointer', () => real.writeFileSync(target, 'my only copy')],
] as const) {
  test(`clean keeps the file of a program that ${name} in the last instant`, async () => {
    otherProgram = write;
    const { exit, out } = await clean();
    expect(otherProgram).toBeNull();
    expect({ exit, left: real.readdirSync(dir), contents: contents() }).toEqual({ exit: 1, left: ['plan.txt.redirect.yaml'], contents: ['my only copy'] });
    expect(out).toContain('Keeping plan.txt.redirect.yaml: another program changed it');
  });
}

test('on a disk without hard links the other file stays under the name that clean prints', async () => {
  linkWorks = false;
  otherProgram = () => real.writeFileSync(target, 'my only copy');
  const { exit, out } = await clean();
  const [left] = real.readdirSync(dir);
  expect({ exit, contents: contents() }).toEqual({ exit: 1, contents: ['my only copy'] });
  expect(out).toContain(`That file is now ${join(dir, left!)}`);
});

test('a file that appears while the other one is put back is not replaced', () => {
  real.writeFileSync(target, 'second');
  const keptAt = removeCheckedFile(target, () => { real.writeFileSync(target, 'third'); return false; });
  expect(real.readFileSync(target, 'utf-8')).toBe('third');
  expect(keptAt).not.toBe(target);
  expect(real.readFileSync(keptAt!, 'utf-8')).toBe('second');
});

test('a file that appears at the name after the move survives the delete', async () => {
  expect(removeCheckedFile(target, () => { real.writeFileSync(target, 'new'); return true; })).toBeNull();
  expect(contents()).toEqual(['new']);
});

test('without another program clean removes the pointer and leaves nothing behind', async () => {
  expect((await clean()).exit).toBe(0);
  expect(real.readdirSync(dir)).toEqual([]);
});
