/**
 * #12483: a classic sync that imported uncommitted text takes it back once the user discards it.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    let repo: string, engine: BrainEngine, close: () => Promise<void>;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const write = (name: string, text: string) => writeFileSync(join(repo, 'notes', `${name}.md`), `# ${name}\n\n${text}\n`);
    const sync = async (extra: Record<string, unknown> = {}) =>
      (await performSync(engine, { repoPath: repo, sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra })).status;
    const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>(
      "SELECT slug, compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, r.body.split('\n').pop()]));
    const COMMITTED = { 'notes/contacts': 'Committed contacts.', 'notes/plan': 'Committed plan.' };

    beforeEach(async () => {
      repo = mkdtempSync(join(tmpdir(), 'gbrain-discard-'));
      git('init', '-q', '-b', 'main'); git('config', 'user.email', 'writer@example.invalid'); git('config', 'user.name', 'Writer');
      mkdirSync(join(repo, 'notes'));
      write('plan', 'Committed plan.'); write('contacts', 'Committed contacts.');
      git('add', '-A'); git('commit', '-qm', 'notes');
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else {
        const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
        engine = lite; close = () => lite.disconnect();
      }
      await runSources(engine, ['add', 'notes', '--no-federated']);
    }, 120_000);
    afterEach(async () => { await close(); rmSync(repo, { recursive: true, force: true }); });

    const makeDirty = () => { write('plan', 'A draft.'); unlinkSync(join(repo, 'notes/contacts.md')); write('scratch', 'Untracked.'); };
    const discardAll = () => { git('checkout', '--', '.'); git('clean', '-fdq'); };
    const discard = () => { git('checkout', '--', 'notes'); unlinkSync(join(repo, 'notes/scratch.md')); };

    test('after --working-tree, a plain sync restores the edit and the deletion and retires the untracked page', async () => {
      await sync(); makeDirty();
      expect(await sync({ workingTree: true })).toBe('synced');
      expect(await pages()).toEqual({ 'notes/plan': 'A draft.', 'notes/scratch': 'Untracked.' });
      discard();
      expect(git('status', '--porcelain')).toBe('');
      await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect(existsSync(join(repo, 'notes/scratch.md'))).toBe(false);
      expect(await sync()).toBe('up_to_date');
    }, 120_000);

    test('after --working-tree, another --working-tree sync does too', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard(); await sync({ workingTree: true });
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('after --working-tree, sync --full does too and writes no discarded file back', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard(); await sync({ full: true });
      expect(await pages()).toEqual(COMMITTED);
      expect(existsSync(join(repo, 'notes/scratch.md'))).toBe(false);
    }, 120_000);

    test('a plain sync of a committed file with an uncommitted edit on top', async () => {
      await sync();
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      await sync();
      git('checkout', '--', 'notes/plan.md');
      await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'Second committed plan.' });
    }, 120_000);

    test('an edit that is still uncommitted keeps its page as it was imported', async () => {
      await sync(); write('plan', 'A draft.'); await sync({ workingTree: true });
      expect(await sync()).toBe('up_to_date');
      expect((await pages())['notes/plan']).toBe('A draft.');
      git('commit', '-qam', 'keep the draft'); await sync();
      expect((await pages())['notes/plan']).toBe('A draft.');
      expect(await engine.getConfig('sync.working_tree_paths.notes')).toBe('{}');
    }, 120_000);

    test('a preview changes neither the pages nor the record', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard();
      const before = [await pages(), await engine.getConfig('sync.working_tree_paths.notes')];
      expect(await sync({ dryRun: true })).toBe('dry_run');
      expect([await pages(), await engine.getConfig('sync.working_tree_paths.notes')]).toEqual(before);
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a discarded rename', async () => {
      await sync(); git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      expect(Object.keys(await pages())).toEqual(['notes/contacts', 'notes/plan-b']);
      git('reset', '-q', '--hard'); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run that imported a draft and then failed still takes it back', async () => {
      await sync(); makeDirty();
      const softDelete = engine.softDeletePages;
      engine.softDeletePages = async () => { throw new Error('delete refused'); };
      try { expect(await sync({ workingTree: true })).toBe('blocked_by_failures'); } finally { engine.softDeletePages = softDelete; }
      expect((await pages())['notes/plan']).toBe('A draft.');
      discardAll(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run stopped before its bookmark still takes the draft back', async () => {
      await sync();
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      const setConfig = engine.setConfig.bind(engine);
      engine.setConfig = async (key, value) => { if (key === 'sync.last_run') throw new Error('stopped'); return setConfig(key, value); };
      const anchor = await engine.executeRaw<{ last_commit: string }>("SELECT last_commit FROM sources WHERE id='notes'");
      try { await expect(sync()).rejects.toThrow('stopped'); } finally { engine.setConfig = setConfig; }
      await engine.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='notes'", [anchor[0]!.last_commit]);
      expect((await pages())['notes/plan']).toBe('A draft on top.');
      git('checkout', '--', 'notes/plan.md'); await sync();
      expect((await pages())['notes/plan']).toBe('Second committed plan.');
    }, 120_000);

    test('another checkout of the source deletes nothing the first one imported untracked', async () => {
      await sync(); write('plan', 'A draft.'); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        await sync({ repoPath: other });
        expect(await pages()).toEqual({ ...COMMITTED, 'notes/scratch': 'Untracked.' });
      } finally { rmSync(other, { recursive: true, force: true }); }
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
      discard(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a page the database authored keeps its text when its uncommitted file is gone', async () => {
      await sync(); write('memo', 'Saved by an agent.'); await sync({ workingTree: true });
      await engine.executeRaw("UPDATE pages SET source_kind='put_page' WHERE source_id='notes' AND slug='notes/memo'");
      unlinkSync(join(repo, 'notes/memo.md')); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/memo': 'Saved by an agent.' });
      expect(await sync()).toBe('up_to_date');
    }, 120_000);

    test('a checkout that lost most of the source at once deletes nothing until told to', async () => {
      await sync(); for (let i = 0; i < 12; i++) write(`scratch-${i}`, 'Untracked.');
      await sync({ workingTree: true }); git('clean', '-fdq'); await sync();
      expect(Object.keys(await pages())).toHaveLength(14);
      await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => sync());
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a first sync over an uncommitted edit', async () => {
      write('plan', 'A draft before the first sync.');
      await sync();
      git('checkout', '--', 'notes/plan.md');
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);
  });
}
