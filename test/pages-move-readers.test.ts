/**
 * `gbrain pages move` and who can read the page afterwards (core/grants/shared-exposure.ts readersGained): a page that gets
 * readers it didn't have is marked private first and the preview says who they are, unless the caller opens it on purpose;
 * and a move the other way waits for the first. PGLite, and with DATABASE_URL also Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runPages } from '../src/commands/pages.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { PAGE_MOVE_CLEANUP_INTENT, preparePageMoveCleanup } from '../src/core/persistence/page-move.ts';
import { rehomeRows } from '../src/core/persistence/page-move-rows.ts';
import { writeSlugRootMode } from '../src/core/sync-anchor.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { cli, move, op, page, PRIVATE, twoSources, where } from './helpers/pages-move.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { callWithToken, mintMemberToken } from './helpers/token-caller.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

/** `private` holds one person's pages and nobody wrote that down: no `private_to`, only not federated. */
const UNSAID = { default: { federated: true }, private: { private_to: null } };
const mark = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ mark: string | null }>(
  "SELECT frontmatter->>'visibility' AS mark FROM pages WHERE slug=$1 AND deleted_at IS NULL", [slug]))[0]!.mark;
const remembered = (engine: BrainEngine, fact: string, about: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['private'], () =>
  tx.insertFacts([{ fact, entity_slug: about, source: 'test', source_markdown_slug: null, visibility: 'world', row_num: 101 } as never], { source_id: 'private' }), TEST_WRITE_ATTRIBUTION));
const shown = async (engine: BrainEngine, ...args: string[]) => {
  const out: string[] = [], spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  try { await runPages(engine, ['move', ...args]); } finally { spy.mockRestore(); process.exitCode = 0; }
  return out.join('\n');
};

for (const backend of testBackends()) describe(`[${backend}] gbrain pages move and its readers`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('a page that leaves a source only some connections read, for one that everybody reads, is marked private and the preview says why', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'notes/salary', page('Salary', 'What the job pays.'));
    await remembered(engine, 'The salary talk is in May', 'notes/salary');
    await settleManagedGitEffects(engine, 'private');
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default']);
    const recalled = async () => JSON.stringify((await callWithToken(engine, colleague, 'recall', { entity: 'notes/salary' })).body);
    expect(await shown(engine, 'notes/salary', '--from', 'private', '--to', 'default')).toContain('Every connection without its own list of sources reads default, but not private. So a page without a private mark gets visibility: private first; --open leaves it without the mark.');
    const { preview } = await move(engine, ['notes/salary'], 'private', 'default');
    expect(preview.pages).toMatchObject([{ marks_private: 'more_readers', private: true }]);
    expect(await mark(engine, 'notes/salary')).toBe('private');
    expect(await engine.executeRaw("SELECT source_id FROM facts WHERE fact LIKE 'The salary talk%'")).toEqual([{ source_id: 'default' }]);
    expect(await recalled()).not.toContain('salary talk');
  }, UNSAID), 240_000);

  test('--open leaves the mark out and says who can read the page, and what the old source remembered about it stays', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'notes/salary', page('Salary', 'What the job pays.'));
    await remembered(engine, 'The salary talk is in May', 'notes/salary');
    await settleManagedGitEffects(engine, 'private');
    expect(await shown(engine, 'notes/salary', '--from', 'private', '--to', 'default', '--open')).toContain('but not private. With --open they can read this page afterwards.');
    await move(engine, ['notes/salary'], 'private', 'default', '--open');
    expect(await mark(engine, 'notes/salary')).toBeNull();
    expect(await engine.executeRaw("SELECT source_id FROM facts WHERE fact LIKE 'The salary talk%' AND expired_at IS NULL")).toEqual([{ source_id: 'private' }]);
  }, UNSAID), 240_000);

  test('nobody new reads it: no mark. One connection that reads only the new source: a mark, and the preview names it', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'notes/a', page('A', 'First.'));
    await put('private', 'notes/b', page('B', 'Second.'));
    await settleManagedGitEffects(engine, 'private');
    await move(engine, ['notes/a'], 'private', 'default');
    expect(await mark(engine, 'notes/a')).toBeNull();
    const gained = async (from: string, to: string) => (await cli(engine, 'notes/b', '--from', from, '--to', to)).doc.new_readers;
    expect(await gained('private', 'default')).toBeNull();
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    await mintMemberToken(engine, 'reader-example', 'alice-example', ['default']);
    expect(await gained('private', 'default')).toBe('the connection reader-example reads');
  }, { default: { federated: true }, private: { private_to: null, federated: true } }), 240_000);

  test('a source kept for one person: a page that leaves it is marked', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'notes/a', page('A', 'First.'));
    await settleManagedGitEffects(engine, 'private');
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    await engine.executeRaw("INSERT INTO access_member_sources(member_id, source_id) VALUES ('alice-example', 'private')");
    expect((await cli(engine, 'notes/a', '--from', 'private', '--to', 'default')).doc).toMatchObject({ new_readers: 'more people than alice-example can read', pages: [{ marks_private: 'more_readers' }] });
    // Nor may the target name nobody: a connection that acts for several people reads it for all of them, federated or not.
    await put('default', 'notes/b', page('B', 'Second.'));
    await settleManagedGitEffects(engine);
    await engine.executeRaw("UPDATE access_member_sources SET source_id='default'");
    await engine.updateSourceConfig('private', { federated: false });
    expect((await cli(engine, 'notes/b', '--from', 'default', '--to', 'private')).doc).toMatchObject({ new_readers: 'more people than alice-example can read', pages: [{ marks_private: 'more_readers' }] });
  }, { default: { federated: true }, private: { private_to: null, federated: true } }), 240_000);

  test('the way back waits for a move that isn\'t finished, and never takes away the file of a page that lives there again', () => twoSources(databaseUrl, async ({ engine, root, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await settleManagedGitEffects(engine);
    const [row] = await engine.executeRaw<Record<string, unknown>>("SELECT * FROM persistence_requests WHERE source_id='default' AND slug='notes/plan' ORDER BY sequence DESC LIMIT 1");
    const [before] = await where(engine, 'notes/plan');
    const cleanup = { ...row, worktree_id: 'any', authority: { ...(row!.authority as object), remote: false }, intent: { kind: PAGE_MOVE_CLEANUP_INTENT, target: { path: before!.source_path, hash: sha256(readFileSync(join(root, 'notes/plan.md'))), moved_to: 'private' } } };
    await expect(preparePageMoveCleanup(engine, cleanup as never)).rejects.toMatchObject({ code: 'source_changed' });
    expect(existsSync(join(root, 'notes/plan.md'))).toBe(true);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), restore = __setMaintenanceWriteWaitForTests(2_000);
    installFaultHook(async point => { if (point === 'consumer:preparing') await gate; });
    try {
      const { doc } = await cli(engine, 'notes/plan', '--from', 'default', '--to', 'private');
      expect((await cli(engine, 'notes/plan', '--from', 'default', '--to', 'private', '--apply', '--expect', doc.hash)).doc).toMatchObject({ pages: [{ status: 'pending' }] });
      expect((await cli(engine, 'notes/plan', '--from', 'private', '--to', 'default')).doc).toMatchObject({ pages: [], already_moved: [], old_files: [], blocked: [{ code: 'move_unfinished' }] });
    } finally { release(); installFaultHook(undefined); restore(); }
  }), 240_000);

  test('a page file of a source kept in a folder of its repository stays while a page lives on it', () => managedBrain(async ({ engine, ctx, root }) => {
    await writeSlugRootMode(engine, 'default', 'git-root');
    await op('put_page').handler({ ...ctx }, { slug: 'notes/plan', content: page('Plan', 'The plan.'), request_id: randomUUID(), wait_ms: 30_000 });
    await settleManagedGitEffects(engine);
    expect((await where(engine, 'notes/plan'))[0]!.source_path).toBe('brain/notes/plan.md');
    const [row] = await engine.executeRaw<Record<string, unknown>>("SELECT * FROM persistence_requests WHERE source_id='default' AND slug='notes/plan' ORDER BY sequence DESC LIMIT 1");
    const target = { path: 'notes/plan.md', hash: sha256(readFileSync(join(root, 'brain/notes/plan.md'))), moved_to: 'private' };
    const cleanup = { ...row, worktree_id: 'any', authority: { ...(row!.authority as object), remote: false }, intent: { kind: PAGE_MOVE_CLEANUP_INTENT, target } } as never;
    await expect(preparePageMoveCleanup(engine, cleanup)).rejects.toMatchObject({ code: 'source_changed' });
    await engine.executeRaw("UPDATE pages SET source_path='brain/notes/other.md' WHERE slug='notes/plan'");
    const prepared = await preparePageMoveCleanup(engine, cleanup);
    await engine.executeRaw("UPDATE pages SET source_path='brain/notes/plan.md' WHERE slug='notes/plan'");
    await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject({ code: 'source_changed' });
  }, { databaseUrl, sourceDir: 'brain', setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'notes\n'); durableGitRepo(root, ['README.md']); } }), 240_000);

  test('somebody\'s private source has readers too: a connection that only reads that one gains the page, its owner\'s own included', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await settleManagedGitEffects(engine);
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    const preview = async () => (await cli(engine, 'notes/plan', '--from', 'default', '--to', 'private')).doc;
    expect(await preview()).toMatchObject({ new_readers: null, pages: [{ marks_private: null }] });
    // The owner's own connection can speak for others (may_act_for), so it counts like any other.
    await setOwner(engine, 'alice-example');
    await mintMemberToken(engine, 'reader-example', 'alice-example', ['private']);
    expect(await preview()).toMatchObject({ new_readers: 'the connection reader-example reads', pages: [{ marks_private: 'more_readers' }] });
    await move(engine, ['notes/plan'], 'default', 'private');
    expect(await mark(engine, 'notes/plan')).toBe('private');
  }), 240_000);

  test('a connection made after the preview, while the page is on its way, stops the move', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'notes/a', page('A', 'First.'));
    await settleManagedGitEffects(engine, 'private');
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    // With --open too: the preview said nobody new reads it, and what is remembered about the page would have gone along.
    for (const open of [[], ['--open']]) {
      const { doc } = await cli(engine, 'notes/a', '--from', 'private', '--to', 'default', ...open);
      expect(doc).toMatchObject({ new_readers: null, pages: [{ marks_private: null }] });
      let minted = false;
      installFaultHook(async point => { if (point === 'consumer:prepared' && !minted) { minted = true; await mintMemberToken(engine, `reader-${open.length}`, 'alice-example', ['default']); } });
      try {
        expect((await cli(engine, 'notes/a', '--from', 'private', '--to', 'default', ...open, '--apply', '--expect', doc.hash)).doc).toMatchObject({ pages: [{ status: 'failed', code: 'source_changed' }] });
      } finally { installFaultHook(undefined); }
      expect(minted).toBe(true);
      expect(await where(engine, 'notes/a')).toMatchObject([{ source_id: 'private' }]);
      await engine.executeRaw("DELETE FROM access_tokens WHERE name LIKE 'reader-%'");
    }
    await mintMemberToken(engine, 'reader-example', 'alice-example', ['default']);
    await move(engine, ['notes/a'], 'private', 'default');
    expect(await mark(engine, 'notes/a')).toBe('private');
  }, { default: { federated: true }, private: { private_to: null, federated: true } }), 240_000);

  test('a fact about a private page that lands while the page is on its way is marked too', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('private', 'people/carol-example', page('Carol', 'A person.', PRIVATE));
    const [{ id }] = await engine.executeRaw<{ id: string }>("SELECT nextval(pg_get_serial_sequence('facts', 'id'))::text AS id") as [{ id: string }];
    await remembered(engine, 'Something else', 'people/dan-example');
    await settleManagedGitEffects(engine, 'private');
    let written = false;
    installFaultHook(async point => {
      if (point !== 'consumer:prepared' || written) return;
      written = true;
      await remembered(engine, 'Carol leaves in May', 'carol-example');
      // Its number was taken before the move looked, as by a write that was still open then.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['private'], () => tx.executeRaw("UPDATE facts SET id=$1 WHERE fact='Carol leaves in May'", [id]), TEST_WRITE_ATTRIBUTION));
    });
    try { await move(engine, ['people/carol-example'], 'private', 'default'); } finally { installFaultHook(undefined); }
    expect(written).toBe(true);
    expect(await engine.executeRaw("SELECT DISTINCT visibility FROM facts WHERE fact='Carol leaves in May'")).toEqual([{ visibility: 'private' }]);
  }, UNSAID), 240_000);

  test('what a move reads of the facts does not grow with the source', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.'));
    await settleManagedGitEffects(engine);
    const old = 3000;
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('session_replication_role','replica',true)");
      await tx.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, visibility, valid_from, expired_at)
        SELECT 'default', 'people/p' || n, 'Old fact ' || n, 'test', 'world', now(), now() FROM generate_series(1, ${old}) n`);
    });
    await engine.executeRaw('ANALYZE facts');
    const [source] = await engine.executeRaw<{ a: string; b: string }>("SELECT (SELECT incarnation::text FROM sources WHERE id='default') AS a, (SELECT incarnation::text FROM sources WHERE id='private') AS b");
    const [at] = await where(engine, 'notes/plan');
    const keys = { from: 'default', to: 'private', from_incarnation: source!.a, to_incarnation: source!.b, slug: 'notes/plan', page_id: Number(at!.id), opens: false };
    let read = -1;
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('session_replication_role','replica',true), set_config('enable_seqscan','off',true)");
      const count = async () => Number((await tx.executeRaw<{ n: string }>("SELECT coalesce(seq_tup_read,0) + coalesce(idx_tup_fetch,0) AS n FROM pg_stat_xact_user_tables WHERE relname='facts'"))[0]!.n);
      const start = await count();
      await rehomeRows(tx, keys);
      read = await count() - start;
      throw new Error('undo');
    }).catch(error => { if (error.message !== 'undo') throw error; });
    expect(read).toBeGreaterThanOrEqual(0);
    // Once to find the page's own; every statement after that asks for those alone.
    expect(read).toBeLessThan(2 * old);
  }), 240_000);
});
