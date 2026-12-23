/**
 * #13015: a rename that only puts a deleted page's file back revives that page with everything saved on it. A page is left
 * deleted at its old name while its file lives on at another page when an older gbrain synced a rename onto a deleted name,
 * or when a rename replaces another note (`git mv -f`). Moving the file's page back to the old name then would leave the
 * deleted page to the purge. A different note renamed onto a deleted name still brings its own page.
 *
 * PGLite always; PostgreSQL 16 with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { durableGitRepo, gitAsync } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const LONG = Array.from({ length: 40 }, (_, i) => `Line ${i} of a long synthetic observation.`).join('\n');
const note = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;
const PLAN = note('Plan', LONG), EDITED = note('Plan', `${LONG}\nAn added line.`), SHORT = note('Plan', 'A short plan.'), OTHER = note('Other', 'The text of another note.');
const OLD = 'notes/old.md', NEW = 'notes/new.md', NEWER = 'notes/newer.md';

interface Brain {
  engine: BrainEngine;
  git(...args: string[]): Promise<string>;
  write(path: string, text: string): void;
  commit(): Promise<void>;
  sync(extra?: object): Promise<{ added: number; modified: number; deleted: number; renamed: number }>;
  /** Commits the change and syncs it. */
  land(): Promise<unknown>;
  /** Every page but the peer, as `id slug`, the deleted ones in brackets. */
  pages(): Promise<string[]>;
  /** Purges at once, then the live page at the slug and what is saved on it. */
  kept(slug: string): Promise<{ id: number; raw: number; grades: number } | undefined>;
}

for (const backend of testBackends()) describe(`${backend}: an undone rename brings the deleted page back (#13015)`, () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  beforeAll(async () => { if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase()); }, 120_000);
  afterAll(async () => { await template?.dispose(); });

  const brain = (files: Record<string, string>, run: (brain: Brain) => Promise<void>, sourceDir?: string) => () => managedBrain(async ({ engine, root }) => {
    const at = (path: string) => join(root, sourceDir ?? '', path);
    const b: Brain = { engine,
      git: (...args) => gitAsync(join(root, sourceDir ?? ''), '-c', 'user.name=Example Writer', '-c', 'user.email=writer@example.invalid', ...args),
      write: (path, text) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text); },
      commit: async () => { await b.git('add', '-A'); await b.git('commit', '-qm', 'change'); },
      sync: async extra => await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, ...extra }) as never,
      land: async () => { await b.commit(); return b.sync(); },
      pages: async () => (await engine.executeRaw<{ id: number; slug: string; live: boolean }>("SELECT id::int AS id, slug, deleted_at IS NULL AS live FROM pages WHERE slug <> 'notes/peer' ORDER BY id"))
        .map(page => page.live ? `${page.id} ${page.slug}` : `[${page.id} ${page.slug}]`),
      kept: async slug => {
        await purgeDeletedPagesForCycle(engine, 0);
        return (await engine.executeRaw<{ id: number; raw: number; grades: number }>(`SELECT id::int AS id, (SELECT count(*)::int FROM raw_data r WHERE r.page_id=p.id) AS raw,
          (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id AND t.resolved_outcome) AS grades FROM pages p WHERE slug=$1 AND deleted_at IS NULL`, [slug]))[0];
      } };
    b.write('notes/peer.md', note('Peer', 'Someone else.'));
    for (const [path, text] of Object.entries(files)) b.write(path, text);
    await b.land();
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) SELECT id, 'crm', '{"seats":4}' FROM pages`);
    await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, resolved_at, resolved_outcome, resolved_quality, resolved_by)
      SELECT id, 1, 'It ships by May', 'bet', 'self', now(), true, 'correct', 'owner' FROM pages`);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await run(b);
  }, { setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); }, ...(sourceDir ? { sourceDir } : {}), ...(template ? { open: () => template!.clone() } : {}) });

  const idOf = async (b: Brain, slug: string) => (await b.engine.executeRaw<{ id: number }>('SELECT id::int AS id FROM pages WHERE slug=$1', [slug]))[0]!.id;

  /** What an older gbrain left after `git mv old new` onto the name of a deleted note: the page at `old` deleted, the deleted note's page revived with its file. */
  const damagedByOlderGbrain = async (b: Brain, text: string) => {
    await b.git('rm', '-q', NEW); await b.land();
    const before = (await b.git('rev-parse', 'HEAD')).trim();
    await b.git('rm', '-q', OLD); await b.land();
    b.write(NEW, text); await b.land();
    await b.git('reset', '-q', '--soft', before); await b.commit();
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await b.engine.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [(await b.git('rev-parse', 'HEAD')).trim()]);
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await b.sync();
  };

  for (const [what, text, back] of [['as it was', PLAN, PLAN], ['edited since', PLAN, EDITED], ['edited in the rename', EDITED, EDITED], ['short', SHORT, SHORT]] as const) {
    test(`an older gbrain's rename onto a deleted name, undone: ${what}`, brain({ [OLD]: what === 'short' ? SHORT : PLAN, [NEW]: OTHER }, async b => {
      const old = await idOf(b, 'notes/old'), other = await idOf(b, 'notes/new');
      await damagedByOlderGbrain(b, text);
      expect(await b.pages()).toEqual([`[${old} notes/old]`, `${other} notes/new`].sort((x, y) => Number(/\d+/.exec(x)) - Number(/\d+/.exec(y))));
      await b.git('mv', NEW, OLD); if (back !== text) b.write(OLD, back);
      await b.commit();
      expect(await b.sync({ dryRun: true })).toMatchObject({ renamed: 0, deleted: 1 });
      expect(await b.sync()).toMatchObject({ renamed: 0, deleted: 1 });
      await b.sync({ full: true });
      expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
    }), 240_000);

    test(`a rename that replaced another note, undone: ${what}`, brain({ [OLD]: what === 'short' ? SHORT : PLAN, [NEW]: OTHER }, async b => {
      const old = await idOf(b, 'notes/old');
      await b.git('mv', '-f', OLD, NEW); if (text === EDITED) b.write(NEW, text);
      await b.land();
      await b.git('mv', NEW, OLD); if (back !== text) b.write(OLD, back);
      await b.land();
      expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
    }), 240_000);
  }

  test('undone after the note was renamed once more', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const old = await idOf(b, 'notes/old');
    await damagedByOlderGbrain(b, PLAN);
    await b.git('mv', NEW, NEWER); await b.land();
    await b.git('mv', NEWER, OLD); await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
  }), 240_000);

  test('a note deleted, added again under another name in a later commit, and renamed back', brain({ [OLD]: PLAN }, async b => {
    const old = await idOf(b, 'notes/old');
    await b.git('rm', '-q', OLD); await b.land();
    b.write(NEW, PLAN); await b.land();
    await b.git('mv', NEW, OLD); await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
  }), 240_000);

  test('synced by a remote job (remote=true)', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const old = await idOf(b, 'notes/old'), client = `remote-${randomUUID()}`;
    await damagedByOlderGbrain(b, PLAN);
    await b.git('mv', NEW, OLD); await b.commit();
    await b.engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
      VALUES ($1, 'example-remote', 'test-only', 'admin', 'default', ARRAY['submit_job'])`, [client]);
    const ctx = { engine: b.engine, remote: true, sourceId: 'default', auth: { clientId: client, principal: { kind: 'oauth_client', id: client }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext;
    const job = await prepareRemoteJob(ctx, 'sync', { noPull: true });
    expect(await withSubmissionAuthority(job.authority, () => b.sync(job.data as object))).toMatchObject({ renamed: 0, deleted: 1 });
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
  }), 240_000);

  test('a source in a folder of its repository', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const old = await idOf(b, 'notes/old');
    await damagedByOlderGbrain(b, PLAN);
    await b.git('mv', NEW, OLD); await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
  }, 'brain'), 240_000);

  test('a note renamed away and back over another deleted note keeps its own page', brain({ [OLD]: PLAN }, async b => {
    const plan = await idOf(b, 'notes/old');
    await b.git('mv', OLD, NEW); await b.land();
    expect(await b.pages()).toEqual([`${plan} notes/new`]);
    b.write(OLD, OTHER); await b.land();
    await b.git('rm', '-q', OLD); await b.land();
    const other = await idOf(b, 'notes/old');
    await b.git('mv', NEW, OLD); await b.land();
    expect(await b.pages()).toEqual([`${plan} notes/old`, `[${other} notes/old~purged-${other}]`]);
    expect(await b.kept('notes/old')).toEqual({ id: plan, raw: 1, grades: 1 });
  }), 240_000);

  test('another note with the same text renamed onto the deleted name keeps its own page', brain({ [OLD]: PLAN, [NEW]: PLAN }, async b => {
    const other = await idOf(b, 'notes/new');
    await b.git('rm', '-q', OLD); await b.land();
    await b.git('mv', NEW, OLD); await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: other, raw: 1, grades: 1 });
  }), 240_000);

  const attachRaw = async (b: Brain, slug: string, source: string) => {
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await b.engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) SELECT id, $2, '{"kept":1}' FROM pages WHERE slug=$1 AND deleted_at IS NULL`, [slug, source]);
    await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  };
  const survivedById = async (b: Brain, id: number) => (await b.engine.executeRaw<{ n: number; raw: number; grades: number }>(
    'SELECT (SELECT count(*)::int FROM pages WHERE id=$1) AS n, (SELECT count(*)::int FROM raw_data WHERE page_id=$1) AS raw, (SELECT count(*)::int FROM takes WHERE page_id=$1 AND resolved_outcome) AS grades', [id]))[0]!;

  test('working-tree deletion at baseline does not misclassify an earlier rename as an undo (working-tree and committed)', brain({ [OLD]: PLAN }, async b => {
    const plan = await idOf(b, 'notes/old');
    await b.git('mv', OLD, NEW); await b.land();
    b.write(OLD, OTHER); await b.land();
    await b.git('rm', '-q', OLD); await b.sync({ workingTree: true });
    await b.git('mv', NEW, OLD);
    expect(await b.sync({ workingTree: true })).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await b.kept('notes/old')).toEqual({ id: plan, raw: 1, grades: 1 });
  }), 240_000);

  test('working-tree deletion at baseline followed by committed rename back keeps the renamed page', brain({ [OLD]: PLAN }, async b => {
    const plan = await idOf(b, 'notes/old');
    await b.git('mv', OLD, NEW); await b.land();
    b.write(OLD, OTHER); await b.land();
    await b.git('rm', '-q', OLD); await b.sync({ workingTree: true });
    await b.git('mv', NEW, OLD); await b.commit();
    expect(await b.sync()).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await b.kept('notes/old')).toEqual({ id: plan, raw: 1, grades: 1 });
  }), 240_000);

  test('reusing an intermediate path after the original note moved away is not treated as an undo', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const BRAND_NEW = note('Brand new', 'An unrelated note that reused notes/new.md later.');
    await b.git('mv', '-f', OLD, NEW); await b.land();
    await b.git('mv', NEW, NEWER); await b.land();
    b.write(NEW, BRAND_NEW); await b.land();
    const fresh = await idOf(b, 'notes/new');
    await attachRaw(b, 'notes/new', 'fresh');
    await b.git('mv', NEW, OLD); await b.commit();
    expect(await b.sync()).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await b.kept('notes/old')).toEqual({ id: fresh, raw: 1, grades: 0 });
  }), 240_000);

  test('a newer note created with different text and later edited to match a deleted note is not treated as a copy undo', brain({ [OLD]: PLAN }, async b => {
    await b.git('rm', '-q', OLD); await b.land();
    b.write(NEW, OTHER); await b.land();
    const fresh = await idOf(b, 'notes/new');
    await attachRaw(b, 'notes/new', 'converged');
    b.write(NEW, PLAN); await b.land();
    await b.git('mv', NEW, OLD); await b.commit();
    expect(await b.sync()).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await b.kept('notes/old')).toEqual({ id: fresh, raw: 1, grades: 0 });
  }), 240_000);

  test('a newer note created with different text in Git then edited to match before first sync is not treated as a copy undo', brain({ [OLD]: PLAN }, async b => {
    await b.git('rm', '-q', OLD); await b.land();
    b.write(NEW, OTHER); await b.commit();
    b.write(NEW, PLAN); await b.land();
    const fresh = await idOf(b, 'notes/new');
    await attachRaw(b, 'notes/new', 'unsynced-converged');
    await b.git('mv', NEW, OLD); await b.commit();
    expect(await b.sync()).toMatchObject({ renamed: 1, deleted: 0 });
    expect(await b.kept('notes/old')).toEqual({ id: fresh, raw: 1, grades: 0 });
  }), 240_000);

  test('genuine copy undo and upgrade undo both keep records saved on the superseded live page out of automatic purge', brain({ [OLD]: PLAN }, async b => {
    const old = await idOf(b, 'notes/old');
    await b.git('rm', '-q', OLD); await b.land();
    b.write(NEW, PLAN); await b.land();
    const live = await idOf(b, 'notes/new');
    await attachRaw(b, 'notes/new', 'later');
    await b.git('mv', NEW, OLD); await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
    expect(await survivedById(b, live)).toEqual({ n: 1, raw: 1, grades: 0 });
  }), 240_000);

  test('upgrade undo preserves added records on both the revived page and the superseded live page (remote=true)', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const old = await idOf(b, 'notes/old'), newer = await idOf(b, 'notes/new'), client = `remote-${randomUUID()}`;
    await damagedByOlderGbrain(b, PLAN);
    await attachRaw(b, 'notes/new', 'post-upgrade');
    await b.git('mv', NEW, OLD); await b.commit();
    await b.engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, client_secret_hash, scope, source_id, allowed_operations)
      VALUES ($1, 'example-remote', 'test-only', 'admin', 'default', ARRAY['submit_job'])`, [client]);
    const ctx = { engine: b.engine, remote: true, sourceId: 'default', auth: { clientId: client, principal: { kind: 'oauth_client', id: client }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext;
    const job = await prepareRemoteJob(ctx, 'sync', { noPull: true });
    expect(await withSubmissionAuthority(job.authority, () => b.sync(job.data as object))).toMatchObject({ renamed: 0, deleted: 1 });
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
    expect(await survivedById(b, newer)).toEqual({ n: 1, raw: 2, grades: 1 });
  }), 240_000);

  test('committed undone rename with an uncommitted edit at the destination keeps the live page until committed', brain({ [OLD]: PLAN, [NEW]: OTHER }, async b => {
    const old = await idOf(b, 'notes/old'), newer = await idOf(b, 'notes/new');
    await damagedByOlderGbrain(b, PLAN);
    await b.git('mv', NEW, OLD); await b.commit();
    b.write(OLD, EDITED);
    await b.sync();
    expect(await b.pages()).toContain(`${newer} notes/new`);
    await b.land();
    expect(await b.kept('notes/old')).toEqual({ id: old, raw: 1, grades: 1 });
    expect(await survivedById(b, newer)).toEqual({ n: 1, raw: 1, grades: 1 });
  }), 240_000);
});
