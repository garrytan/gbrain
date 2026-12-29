/**
 * #14001: a note that only moved keeps its page. Sync looks for the page of a new file by the bytes each page was last
 * synced with. Those can be an uncommitted edit that was undone since, and then another note's file has them: that file
 * took the page, and the page of the moved note was deleted (and purged 72 hours later when a live note had its text).
 *
 * Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { SYNC_DELETE_TOMBSTONE_OP } from '../src/core/persistence/sync-delete-tombstones.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
const note = (title: string, body: string, more = '') => `---\ntype: concept\n${more}title: ${title}\n---\n\n${body}\n`;
const write = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const undo = (root: string, ...paths: string[]) => { git(root, 'checkout', '-q', '--', ...paths); };
const sync = (engine: BrainEngine, more: Partial<SyncOpts> = {}) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, ...more } as SyncOpts);
const working = { workingTree: true } as Partial<SyncOpts>;
const pages = async (engine: BrainEngine) => new Map((await engine.executeRaw<{ id: number; slug: string }>("SELECT id, slug FROM pages WHERE source_id='default' AND deleted_at IS NULL AND slug LIKE 'notes/%'")).map(row => [row.slug, Number(row.id)]));

const ONLY_COPY = 'A version no commit holds.';
const Y = note('Doc Y', Array.from({ length: 12 }, (_, i) => `Row ${i} on widget-co and fund-a.`).join('\n')), X = note('Doc X', 'A short text on fund-b.'), Z = note('Doc Z', 'Words on partner-example.');

for (const backend of testBackends()) describe(`[${backend}] a note that only moved keeps its page`, () => {
  /** Four notes; `notes/b.md` was synced once with a text only its page history has, and `edits` were synced and then undone. */
  const moved = (name: string, files: Record<string, string>, edits: Record<string, string>, body: (brain: { engine: BrainEngine; root: string; before: Map<string, number> }) => Promise<void>) =>
    test(name, () => managedBrain(async ({ engine, root }) => {
      await sync(engine);
      write(root, 'notes/b.md', note('Doc B', ONLY_COPY));
      await sync(engine, working);
      undo(root, 'notes/b.md');
      for (const [path, text] of Object.entries(edits)) write(root, path, text);
      await sync(engine, working);
      undo(root, 'notes/b.md', ...Object.keys(edits));
      const before = await pages(engine);
      await body({ engine, root, before });
      const versions = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM page_versions WHERE page_id=$1', [before.get('notes/b')]);
      expect(versions.map(row => row.compiled_truth).join('\n')).toContain(ONLY_COPY);
    }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: ({ root }) => {
      git(root, 'init', '-q', '-b', 'main');
      for (const [path, text] of Object.entries(files)) write(root, path, text);
      for (const n of [1, 2, 3, 4]) write(root, `other/n${n}.md`, note(`Other ${n}`, `Unrelated note number ${n}.`));
      commit(root, 'notes');
    } }), 240_000);
  const both = (before: Map<string, number>) => new Map([['notes/e', before.get('notes/e')!], ['notes/f', before.get('notes/b')!], ['notes/q', before.get('notes/c')!]]);
  const moveBoth = (root: string) => { git(root, 'mv', 'notes/b.md', 'notes/f.md'); git(root, 'mv', 'notes/c.md', 'notes/q.md'); };
  const files = { 'notes/b.md': Y, 'notes/c.md': X, 'notes/e.md': Z }, swapped = { 'notes/b.md': Z, 'notes/c.md': Y };

  moved('two notes moved after one had the text of the other: both keep their page, also after the automatic purge', files, swapped, async ({ engine, root, before }) => {
    moveBoth(root);
    commit(root, 'move both');
    await sync(engine);
    expect(await pages(engine)).toEqual(both(before));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '100 hours' WHERE source_id='default' AND deleted_at IS NOT NULL");
    await engine.executeRaw(`UPDATE op_checkpoints c SET completed_keys = jsonb_set(c.completed_keys, '{0,deleted_at}', to_jsonb(p.deleted_at)) FROM pages p WHERE c.op=$1 AND p.id::text = c.fingerprint`, [SYNC_DELETE_TOMBSTONE_OP]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect((await withEnv({ GBRAIN_CONSENT: undefined }, () => purgeDeletedPagesCoordinated(engine, 72, { automatic: true }))).slugs).toEqual([]);
  });

  moved('the same moves, one of them in a commit and then again on disk', files, swapped, async ({ engine, root, before }) => {
    git(root, 'mv', 'notes/b.md', 'notes/m.md');
    commit(root, 'move b');
    git(root, 'mv', 'notes/m.md', 'notes/f.md');
    git(root, 'mv', 'notes/c.md', 'notes/q.md');
    await sync(engine, working);
    expect(await pages(engine)).toEqual(both(before));
  });
});
