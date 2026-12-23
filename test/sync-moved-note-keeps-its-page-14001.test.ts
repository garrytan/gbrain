/**
 * #14001: a note that only moved keeps its page. Sync looks for the page of a new file by the bytes each page was last
 * synced with. Those can be an uncommitted edit that was undone since, and then another note's file has them: that file
 * took the page, and the page of the moved note was deleted (and purged 72 hours later when a live note had its text).
 *
 * Runs on PGLite and, with DATABASE_URL, on Postgres. The pairing itself: test/sync-pass-moves-14001.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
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
async function remoteSync(engine: BrainEngine) {
  const clientId = `sync-client-${randomUUID()}`;
  await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id,allowed_operations) VALUES($1,'example-client','test-only','admin','default',ARRAY['submit_job'])`, [clientId]);
  const accepted = await prepareRemoteJob({ engine, remote: true, sourceId: 'default', auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext, 'sync', { noPull: true });
  return withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...accepted.data, noEmbed: true, noExtract: true }));
}

const ONLY_COPY = 'A version no commit holds.';
const Y = note('Doc Y', Array.from({ length: 12 }, (_, i) => `Row ${i} on widget-co and fund-a.`).join('\n')), X = note('Doc X', 'A short text on fund-b.'), Z = note('Doc Z', 'Words on partner-example.');
const project = (more = '', end = '') => note('Doc P', Array.from({ length: 22 }, (_, i) => `Line ${i} in our new project for widget-co.`).join('\n') + end, more);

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

  moved('the same moves, not committed yet', files, swapped, async ({ engine, root, before }) => {
    moveBoth(root);
    await sync(engine, working);
    expect(await pages(engine)).toEqual(both(before));
  });

  moved('the same moves, synced by a remote caller first', files, swapped, async ({ engine, root, before }) => {
    moveBoth(root);
    commit(root, 'move both');
    await remoteSync(engine);
    expect([...(await pages(engine)).values()]).toEqual(expect.arrayContaining([before.get('notes/b')!, before.get('notes/c')!]));
    await sync(engine);
    expect(await pages(engine)).toEqual(both(before));
  });

  for (const how of ['committed before the move', 'kept until the move']) moved(`a note moved with its new text, ${how}, which another note had that was changed and removed: the moved note keeps its page`, files, { 'notes/b.md': X, 'notes/c.md': Z }, async ({ engine, root, before }) => {
    write(root, 'notes/b.md', X);
    if (how === 'committed before the move') { write(root, 'notes/c.md', Z); commit(root, 'edit both'); }
    git(root, 'mv', 'notes/b.md', 'notes/f.md');
    git(root, 'rm', '-q', 'notes/c.md');
    commit(root, 'move b, remove c');
    await sync(engine);
    expect(await pages(engine)).toEqual(new Map([['notes/e', before.get('notes/e')!], ['notes/f', before.get('notes/b')!]]));
  });

  moved('a copy committed before the note itself moved takes no page', files, { 'notes/b.md': X, 'notes/c.md': Z }, async ({ engine, root, before }) => {
    write(root, 'notes/q.md', Y);
    commit(root, 'copy b');
    git(root, 'mv', 'notes/b.md', 'notes/f.md');
    commit(root, 'move b');
    write(root, 'notes/f.md', X);
    git(root, 'rm', '-q', 'notes/c.md');
    commit(root, 'edit f, remove c');
    await sync(engine);
    const after = await pages(engine);
    expect([...after.keys()].sort()).toEqual(['notes/e', 'notes/f', 'notes/q']);
    expect(after.get('notes/f')).toBe(before.get('notes/b')!);
    expect([...before.values()]).not.toContain(after.get('notes/q')!);
  });

  for (const how of ['was moved', 'was moved with an edit', 'was copied and then removed', 'was moved, and edited again on disk', 'was moved, and moved on on disk']) moved(`a copy committed after the note ${how} takes no page`, files, { 'notes/b.md': X, 'notes/c.md': Z }, async ({ engine, root, before }) => {
    const onDisk = how.endsWith('on disk'), first = how.includes('moved on') ? 'notes/m.md' : 'notes/f.md';
    git(root, 'mv', 'notes/b.md', first);
    if (how.includes('copied')) write(root, 'notes/b.md', Y);
    if (how.endsWith('with an edit')) write(root, 'notes/f.md', `${Y}One more row.\n`);
    git(root, 'rm', '-q', 'notes/c.md');
    commit(root, 'move b, remove c');
    if (how.includes('copied')) { git(root, 'rm', '-q', 'notes/b.md'); commit(root, 'remove b'); }
    write(root, 'notes/q.md', Y);
    commit(root, 'copy b');
    if (first !== 'notes/f.md') git(root, 'mv', first, 'notes/f.md');
    write(root, 'notes/f.md', onDisk ? `${X}\n` : X);
    if (first === 'notes/f.md') commit(root, 'edit f');
    write(root, 'notes/f.md', X);
    await sync(engine, onDisk ? working : {});
    const after = await pages(engine);
    expect([...after.keys()].sort()).toEqual(['notes/e', 'notes/f', 'notes/q']);
    expect(after.get('notes/f')).toBe(before.get('notes/b')!);
    expect([...before.values()]).not.toContain(after.get('notes/q')!);
  });

  for (const how of ['moved in a commit', 'moved with git mv', 'moved in a commit and moved on with git mv']) moved(`a copy made on disk after the note was ${how} takes no page`, files, { 'notes/b.md': X, 'notes/c.md': Z }, async ({ engine, root, before }) => {
    git(root, 'mv', 'notes/b.md', how.includes('moved on') ? 'notes/m.md' : 'notes/f.md');
    git(root, 'rm', '-q', 'notes/c.md');
    if (how.includes('commit')) commit(root, 'move b, remove c');
    if (how.includes('moved on')) git(root, 'mv', 'notes/m.md', 'notes/f.md');
    write(root, 'notes/q.md', Y);
    write(root, 'notes/f.md', X);
    await sync(engine, working);
    const after = await pages(engine);
    expect(after.get('notes/f')).toBe(before.get('notes/b')!);
    expect([...before.values()]).not.toContain(after.get('notes/q')!);
  });

  moved('the same moves, one of them in a commit and then again on disk', files, swapped, async ({ engine, root, before }) => {
    git(root, 'mv', 'notes/b.md', 'notes/m.md');
    commit(root, 'move b');
    git(root, 'mv', 'notes/m.md', 'notes/f.md');
    git(root, 'mv', 'notes/c.md', 'notes/q.md');
    await sync(engine, working);
    expect(await pages(engine)).toEqual(both(before));
  });

  moved('one note moved and two removed, which had its text, beside a new note with the text it had: only the removed ones lose their page', { ...files, 'notes/d.md': note('Doc D', 'Notes on acme-example.') },
    { 'notes/b.md': note('Template', 'Write here.'), 'notes/c.md': Y, 'notes/d.md': Y }, async ({ engine, root, before }) => {
      git(root, 'mv', 'notes/b.md', 'notes/f.md');
      git(root, 'rm', '-q', 'notes/c.md', 'notes/d.md');
      write(root, 'notes/q.md', note('Template', 'Write here.'));
      commit(root, 'move b, remove c and d, add q');
      await sync(engine);
      const after = await pages(engine);
      expect([...after.keys()].sort()).toEqual(['notes/e', 'notes/f', 'notes/q']);
      expect(after.get('notes/f')).toBe(before.get('notes/b')!);
      expect([...before.values()]).not.toContain(after.get('notes/q')!);
    });

  moved('one of two notes with the same text moved, the other removed: Git may name either, and the one last synced with that text keeps its page', { ...files, 'notes/a.md': Y }, { 'notes/a.md': Z }, async ({ engine, root, before }) => {
    git(root, 'mv', 'notes/b.md', 'notes/f.md');
    git(root, 'rm', '-q', 'notes/a.md');
    commit(root, 'move b, remove a');
    await sync(engine);
    expect(await pages(engine)).toEqual(new Map([['notes/c', before.get('notes/c')!], ['notes/e', before.get('notes/e')!], ['notes/f', before.get('notes/b')!]]));
  });

  moved('a note removed beside two new notes with the text it had: both are new, and copies of another note take no page', files, swapped, async ({ engine, root, before }) => {
    git(root, 'rm', '-q', 'notes/b.md');
    write(root, 'notes/e1.md', Z);
    write(root, 'notes/e2.md', Z);
    commit(root, 'remove b, copy e');
    await sync(engine);
    const after = await pages(engine);
    expect([...after.keys()].sort()).toEqual(['notes/c', 'notes/e', 'notes/e1', 'notes/e2']);
    for (const slug of ['notes/e1', 'notes/e2']) expect([...before.values()]).not.toContain(after.get(slug)!);
  });

  moved('both notes moved beside two copies of the note whose text one had', files, swapped, async ({ engine, root, before }) => {
    moveBoth(root);
    write(root, 'notes/e1.md', Z);
    write(root, 'notes/e2.md', Z);
    commit(root, 'move both, copy e');
    await sync(engine);
    const after = await pages(engine);
    expect([after.get('notes/f'), after.get('notes/q')]).toEqual([before.get('notes/b')!, before.get('notes/c')!]);
  });

  moved('a committed move that was undone and replaced on disk by another note\'s move', files, {}, async ({ engine, root, before }) => {
    git(root, 'mv', 'notes/c.md', 'notes/f.md');
    git(root, 'rm', '-qf', 'notes/b.md');
    commit(root, 'move c, remove b');
    git(root, 'restore', '--source=HEAD^', '--staged', '--worktree', '--', 'notes');
    git(root, 'mv', 'notes/b.md', 'notes/f.md');
    git(root, 'rm', '-qf', 'notes/c.md');
    await sync(engine, working);
    expect(await pages(engine)).toEqual(new Map([['notes/e', before.get('notes/e')!], ['notes/f', before.get('notes/b')!]]));
  });

  moved('three notes moved, one also edited, after two had the text of the third', { 'notes/b.md': X, 'notes/c.md': project('id: project-example\n'), 'notes/j.md': note('Doc J', 'A short story about a team.'), 'notes/e.md': Z },
    { 'notes/b.md': Z, 'notes/c.md': X, 'notes/j.md': X }, async ({ engine, root, before }) => {
      git(root, 'mv', 'notes/c.md', 'notes/f.md');
      write(root, 'notes/f.md', project('id: project-example\n', '\nOne more line.'));
      git(root, 'mv', 'notes/b.md', 'notes/q.md');
      git(root, 'mv', 'notes/j.md', 'notes/t.md');
      commit(root, 'move three notes');
      await sync(engine);
      expect(await pages(engine)).toEqual(new Map([['notes/e', before.get('notes/e')!], ['notes/f', before.get('notes/c')!], ['notes/q', before.get('notes/b')!], ['notes/t', before.get('notes/j')!]]));
    });
});
