/**
 * `gbrain pages move` (#295631, src/core/persistence/page-move.ts): a page goes to another source with its file, its facts,
 * links, history and vectors, nothing is lost or opened on the way, and the same command the other way round undoes it.
 * PGLite, and with DATABASE_URL also Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runPages } from '../src/commands/pages.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { movedTables, STAYS } from '../src/core/persistence/page-move-rows.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { callWithToken, mintMemberToken } from './helpers/token-caller.ts';

const op = (name: string) => operations.find(candidate => candidate.name === name)!;
const page = (title: string, body: string, extra = '') => `---\ntype: note\ntitle: ${title}\n${extra}---\n\n${body}\n`;
const PRIVATE = 'visibility: private\n';
const SOURCES = ['default', 'private'] as const;

interface Two { engine: BrainEngine; ctx: OperationContext; root: string; other: string; put(source: string, slug: string, content: string): Promise<Record<string, any>> }

/** A brain with two sources, each with its own Git repository: `default` and `private`. */
function twoSources(databaseUrl: string | undefined, run: (brain: Two) => Promise<void>, config: { default?: object; private?: object } = {}): Promise<void> {
  const repo = (root: string) => { writeFileSync(join(root, 'README.md'), 'notes\n'); durableGitRepo(root, ['README.md']); };
  return managedBrain(async ({ engine, ctx, root }) => {
    const other = join(dirname(root), 'other');
    await engine.updateSourceConfig('default', { ...config.default });
    await engine.updateSourceConfig('private', { private_to: 'owner', ...config.private });
    const put = (source: string, slug: string, content: string) => op('put_page').handler({ ...ctx, sourceId: source }, { slug, content, source_id: source, request_id: randomUUID(), wait_ms: 30_000 }) as Promise<Record<string, any>>;
    await run({ engine, ctx, root, other, put });
  }, { databaseUrl, setup: async ({ engine, root }) => {
    const other = join(dirname(root), 'other');
    mkdirSync(other);
    for (const dir of [root, other]) repo(dir);
    await engine.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES ('private', 'private', $1, '{}'::jsonb)", [other]);
    await claimWorktree(engine, 'private', other);
  } });
}

async function cli(engine: BrainEngine, ...args: string[]): Promise<{ doc: any; verdict: number | null }> {
  const out: string[] = [];
  _resetCliExitVerdictForTests();
  const spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  try { await runPages(engine, ['move', ...args, '--json']); } finally { spy.mockRestore(); }
  const verdict = currentExitCode() || null;
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { doc: JSON.parse(out.join('\n')), verdict };
}

async function move(engine: BrainEngine, slugs: string[], from: string, to: string, ...extra: string[]): Promise<any> {
  const preview = await cli(engine, ...slugs, '--from', from, '--to', to, ...extra);
  expect(preview.doc).toMatchObject({ status: 'preview', blocked: [] });
  const applied = await cli(engine, ...slugs, '--from', from, '--to', to, ...extra, '--apply', '--expect', preview.doc.hash);
  expect(applied).toMatchObject({ verdict: null, doc: { status: 'moved' } });
  for (const source of SOURCES) await settleManagedGitEffects(engine, source);
  return { preview: preview.doc, applied: applied.doc };
}

const where = async (engine: BrainEngine, slug: string) => engine.executeRaw<{ id: number; source_id: string; source_path: string | null }>(
  'SELECT id, source_id, source_path FROM pages WHERE slug=$1 AND deleted_at IS NULL ORDER BY source_id', [slug]);
const atHead = (root: string, path: string) => { try { return git(root, 'show', `HEAD:${path}`); } catch { return null; } };
const sync = async (engine: BrainEngine) => { for (const sourceId of SOURCES) await performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true, full: true }); };

for (const backend of testBackends()) describe(`[${backend}] gbrain pages move`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('a page moves with its file, id, links, versions, tags and chunks, a sync of both sources changes nothing, and moving back undoes it', () => twoSources(databaseUrl, async ({ engine, root, other, put }) => {
    await put('default', 'notes/friend', page('Friend', 'See [[notes/plan]].'));
    await put('default', 'notes/plan', page('Plan', 'The first plan.', `${PRIVATE}tags: [secret-tag]\n`));
    const first = (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!;
    await op('put_page').handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext,
      { slug: 'notes/plan', content: page('Plan', 'The second plan, for [[notes/friend]].', `${PRIVATE}tags: [secret-tag]\n`), expected_revision: first.revision, request_id: randomUUID(), wait_ms: 30_000 });
    for (const source of SOURCES) await settleManagedGitEffects(engine, source);
    await sync(engine);
    const [before] = await where(engine, 'notes/plan');
    const bytes = readFileSync(join(root, 'notes/plan.md'), 'utf8');
    const state = () => engine.executeRaw(`SELECT (SELECT count(*)::int FROM links WHERE from_page_id=$1 OR to_page_id=$1) AS links, (SELECT count(*)::int FROM tags WHERE page_id=$1) AS tags,
      (SELECT string_agg(id::text, ',' ORDER BY id) FROM content_chunks WHERE page_id=$1) AS chunks, (SELECT compiled_truth FROM pages WHERE id=$1) AS body, (SELECT updated_at::text FROM pages WHERE id=$1) AS updated`, [before!.id]);
    const had = await state();
    const versions = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_versions WHERE page_id=$1', [before!.id]))[0]!.n);
    const hadVersions = await versions();

    const { preview } = await move(engine, ['notes/plan'], 'default', 'private');
    expect(preview.pages).toMatchObject([{ slug: 'notes/plan', old_file: { path: 'notes/plan.md' }, new_path: 'notes/plan.md', private: true, marks_private: null }]);
    expect(await where(engine, 'notes/plan')).toEqual([{ id: before!.id, source_id: 'private', source_path: 'notes/plan.md' }]);
    expect(await state()).toEqual(had);
    expect(await versions()).toBeGreaterThanOrEqual(hadVersions);
    expect([existsSync(join(root, 'notes/plan.md')), atHead(root, 'notes/plan.md')]).toEqual([false, null]);
    expect([readFileSync(join(other, 'notes/plan.md'), 'utf8'), atHead(other, 'notes/plan.md')]).toEqual([bytes, bytes]);
    // Only Postgres keeps the keyword index in a table of its own.
    if (backend === 'postgres') {
      expect(await engine.executeRaw('SELECT DISTINCT f.source_id FROM chunk_fts f JOIN content_chunks c ON c.id=f.chunk_id WHERE c.page_id=$1', [before!.id])).toEqual([{ source_id: 'private' }]);
    }

    await sync(engine);
    expect(await where(engine, 'notes/plan')).toEqual([{ id: before!.id, source_id: 'private', source_path: 'notes/plan.md' }]);
    expect(await state()).toEqual(had);
    expect([git(root, 'status', '--porcelain').trim(), git(other, 'status', '--porcelain').trim()]).toEqual(['', '']);

    await move(engine, ['notes/plan'], 'private', 'default', '--open');
    await sync(engine);
    expect(await where(engine, 'notes/plan')).toEqual([before!]);
    expect(await state()).toEqual(had);
    expect([atHead(root, 'notes/plan.md'), atHead(other, 'notes/plan.md')]).toEqual([bytes, null]);
  }), 240_000);
});
