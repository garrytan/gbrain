/**
 * What a person writes into a page's file while one of gbrain's own steps writes, deletes or takes back that file stays
 * (src/core/replace-file.ts). The steps with a fixture of their own have this test beside their others.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitBrainFiles } from '../src/core/entities/identity-decisions.ts';
import { commitOwnedBatch } from '../src/core/owned-folder/writer.ts';
import { sweepReplacedFiles } from '../src/core/replace-file.ts';
import { TYPED_LATE, typedDuring } from './helpers/typed-late.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'late-writers-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));
let n = 0;
function checkout(files: Record<string, string>) {
  const root = join(home, `brain-${++n}`);
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
  git('add', '-A'); git('commit', '-qm', 'files');
  /** Git refuses every commit from here on; `first` runs right before. */
  const refuse = (first = '') => { const hook = join(root, '.git/hooks/pre-commit'); writeFileSync(hook, `#!/bin/sh\n${first}\nexit 1\n`); chmodSync(hook, 0o755); };
  return { root, git, refuse, path: (name: string) => join(root, name) };
}
const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, run);

describe('a merge of duplicate pages and an identity decision', () => {
  const FILES = { 'people/a.md': 'Page a.\n', 'people/b.md': 'Page b.\n' };
  test('that writes or deletes the file', () => inHome(async () => {
    const c = checkout(FILES);
    expect(await typedDuring(c.path('people/a.md'), () => commitBrainFiles(c.root, [{ path: 'people/a.md', text: 'Merged.\n' }], 'merge'))).toBe(`Merged.\n${TYPED_LATE}`);
    expect(await typedDuring(c.path('people/b.md'), () => commitBrainFiles(c.root, [{ path: 'people/b.md', text: null }], 'undo'), () => expect(existsSync(c.path('people/b.md'))).toBe(false))).toBe(`Page b.\n${TYPED_LATE}`);
    expect(c.git('show', 'HEAD:people/a.md')).toBe('Merged.');
  }));
  test('that made its text from what the file held a moment before', () => inHome(async () => {
    const c = checkout(FILES), path = c.path('people/a.md');
    await commitBrainFiles(c.root, [], 'merge', async () => {
      const read = readFileSync(path, 'utf8');
      writeFileSync(path, 'Page a, as a person rewrote it.\n');
      return [{ path: 'people/a.md', text: 'Merged.\n', read }];
    });
    await sweepReplacedFiles();
    expect(readFileSync(path, 'utf8')).toBe('Page a, as a person rewrote it.\n');
    expect(c.git('show', 'HEAD:people/a.md')).toBe('Merged.');
  }));
  test('that takes back what Git refused to commit', () => inHome(async () => {
    const c = checkout(FILES);
    c.refuse('echo "Typed in between." >> people/a.md');
    const text = await typedDuring(c.path('people/a.md'), () => expect(commitBrainFiles(c.root, [{ path: 'people/a.md', text: 'Merged.\n' }, { path: 'people/b.md', text: null }], 'merge')).rejects.toBeDefined());
    // Two files are held here, and either can go back first.
    expect([`Page a.\nTyped in between.\n${TYPED_LATE}`, `Page a.\n${TYPED_LATE}Typed in between.\n`]).toContain(text);
    expect(readFileSync(c.path('people/b.md'), 'utf8')).toBe('Page b.\n');
  }));
});

describe("gbrain's own folder in a checkout", () => {
  const batch = (root: string, writes: Record<string, string>) => ({ root, rel: '.gbrain-owned/chat', sourceId: 'chat', kind: 'slack', incarnation: 'one', pushUrls: [], writes: new Map(Object.entries(writes)), removes: [], message: 'days' });
  test('a batch that Git refuses is taken back, but for what a person wrote into the files meanwhile', () => inHome(async () => {
    const c = checkout({ 'readme.md': 'Notes.\n' }), first = commitOwnedBatch(batch(c.root, { 'day.md': 'One.\n' }), null), day = '.gbrain-owned/chat/day.md', fresh = '.gbrain-owned/chat/new.md';
    c.refuse(`echo "Typed in between." >> ${day}; echo "Typed in between." >> ${fresh}`);
    expect(() => commitOwnedBatch(batch(c.root, { 'day.md': 'One.\nTwo.\n', 'new.md': 'New.\n' }), { incarnation: 'one', files: first.written } as never)).toThrow();
    await sweepReplacedFiles();
    expect(readFileSync(c.path(day), 'utf8')).toBe('One.\nTyped in between.\n');
    expect(readFileSync(c.path(fresh), 'utf8')).toBe('New.\nTyped in between.\n');
    expect(c.git('show', `HEAD:${day}`)).toBe('One.');
  }));
});
