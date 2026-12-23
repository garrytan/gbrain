/**
 * #13712, on a git-canonical source: a write nobody undid stays whatever else happens in Git: another checkout, an older
 * commit or branch, a merge, or somebody's new file at the page's path. Fails when one of those takes the page back.
 * PGLite; Postgres too when DATABASE_URL is set. Synthetic content only.
 */
import { describe, expect, test } from 'bun:test';
import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testBackends } from './helpers/test-backends.ts';
import { closed, closing, FILE, NEXT, note, OLD, PAGE } from './helpers/undone-writes.ts';

for (const backend of testBackends()) describe(`a write a commit undid (${backend})`, () => {
  describe('an edit that closed the page', () => {
    test('stays closed when it was edited after it was closed, and the closing commit is reverted later', () => closing(backend, 'visibility: private', async ({ git, sync, put, close, stays, heldUntilRemoved }) => {
      expect(await close()).toBe('committed');
      const commit = git('rev-parse', 'HEAD');
      expect(await put(closed('visibility: private', NEXT))).toBe('committed');
      git('revert', '--no-edit', commit);
      await sync(); await stays(NEXT);
      await sync(true); await stays(NEXT);
      await heldUntilRemoved();
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) test(`stays closed when the checkout is replaced by one that never had the edit (${label})`, () => closing(backend, label, async ({ root, git, sync, close, stays, holds, heldUntilRemoved }) => {
      cpSync(join(root, '.git'), join(root, '../git-before'), { recursive: true });
      expect(await close()).toBe('committed');
      await sync();
      rmSync(join(root, '.git'), { recursive: true }); renameSync(join(root, '../git-before'), join(root, '.git'));
      git('checkout', '-q', '--', '.');
      expect(readFileSync(join(root, FILE), 'utf8')).toBe(note(OLD));
      await sync(); await stays();
      await sync(true); await stays();
      if (label === 'visibility: private') await heldUntilRemoved(); else expect(await holds()).toEqual([]);
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) for (const [name, ...checkout] of [['an older commit', '--detach', 'HEAD~1'], ['a branch without the edit', 'before']] as const) {
      test(`stays closed while the checkout is on ${name} (${label})`, () => closing(backend, label, async ({ root, git, sync, put, close, stays, holds }) => {
        git('branch', 'before');
        expect(await close()).toBe('committed');
        await sync();
        git('checkout', '-q', ...checkout);
        expect(readFileSync(join(root, FILE), 'utf8')).toBe(note(OLD));
        await sync(); await stays();
        await sync(true); await stays();
        git('checkout', '-q', 'main');
        await sync(); await stays();
        expect(await holds()).toEqual([]);
        expect(await put(closed(label, NEXT))).toBe('committed');
        await stays(NEXT);
      }), 180_000);
    }

    for (const label of ['visibility: private', 'access: private'] as const) for (const path of [FILE, 'notes/Shed.md', `${PAGE}.mdx`]) test(`stays closed when somebody commits a new file for it (${label}, ${path})`, () => closing(backend, label, async ({ root, git, sync, close, stays, heldUntilRemoved }) => {
      expect(await close()).toBe('committed');
      await sync();
      writeFileSync(join(root, path), note('A new note.')); git('add', path); git('commit', '-qm', 'a new note');
      await sync(); await stays();
      await sync(true); await stays();
      await heldUntilRemoved(path);
    }), 180_000);

    test('stays closed when an older branch with its own version of the file is merged', () => closing(backend, 'visibility: private', async ({ root, git, sync, close, stays, heldUntilRemoved }) => {
      git('checkout', '-qb', 'older'); writeFileSync(join(root, FILE), note('Written on the older branch.')); git('commit', '-qam', 'older'); git('checkout', '-q', 'main');
      expect(await close()).toBe('committed');
      await sync();
      try { git('merge', '-q', 'older'); } catch { git('add', FILE); git('commit', '-qm', 'merge the older branch'); }
      expect(git('show', `HEAD:${FILE}`)).toContain('Written on the older branch.');
      await sync(); await stays();
      await sync(true); await stays();
      await heldUntilRemoved();
    }), 180_000);

    test('stays closed on a branch that merged it, and a new file for it, without taking either', () => closing(backend, 'visibility: private', async ({ root, git, sync, close, stays, heldUntilRemoved }) => {
      git('branch', 'older');
      expect(await close()).toBe('committed');
      await sync();
      writeFileSync(join(root, FILE), note('A new note.')); git('add', FILE); git('commit', '-qm', 'a new note');
      await sync(); await stays();
      git('checkout', '-q', 'older'); git('merge', '-q', '-s', 'ours', '--no-edit', 'main');
      await sync(); await stays();
      writeFileSync(join(root, FILE), note('A typo.')); git('commit', '-qam', 'a typo'); git('revert', '--no-edit', 'HEAD');
      await sync(); await stays();
      await sync(true); await stays();
      await heldUntilRemoved();
    }), 180_000);

    test('stays closed when it was never committed and the source becomes git-canonical', () => closing(backend, 'visibility: private', async ({ engine, git, sync, close, stays }) => {
      expect(await close()).toBe('committed');
      expect(git('status', '--porcelain')).toContain(FILE);
      git('checkout', '-q', '--', FILE);
      await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      await sync(); await stays();
      await sync(true); await stays();
    }, false), 180_000);
  });
});
