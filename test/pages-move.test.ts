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
import { chronicleSettings } from '../src/core/chronicle/config.ts';
import { chronicleEventCutoff, chronicleJudgeContext, chronicleJudgedInput, cutoffInputHash, runChronicleExtract } from '../src/core/chronicle/extract-events.ts';
import { retireOrphanedChronicleEvents } from '../src/core/chronicle/publish.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { movedTables, STAYS } from '../src/core/persistence/page-move-rows.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { recordOccurrence, reveal, seal } from '../src/core/secret-store/store.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { callWithToken, mintMemberToken } from './helpers/token-caller.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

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
const head = (root: string) => git(root, 'rev-parse', 'HEAD').trim();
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

  test('what the life event judge already read is not judged and paid again in the new source', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await put('default', 'notes/standup', page('Standup', 'Alice Example and Bob Example agreed on the launch.'));
    await settleManagedGitEffects(engine, 'default');
    const read = async (sourceId: string) => {
      const snapshot = (await engine.readPageSnapshot('notes/standup', { sourceId }))!, context = chronicleJudgeContext(snapshot.page);
      const { inputHash } = chronicleJudgedInput(context.input, { visibility: 'world', incarnation: snapshot.sourceIncarnation, tz: 'UTC', maxEvents: (await chronicleSettings(engine)).maxEventsPerPage });
      return { id: Number(snapshot.page.id), hashes: [inputHash, cutoffInputHash(inputHash, chronicleEventCutoff(context, 'UTC', new Date())), 'other-input'] };
    };
    const before = await read('default');
    for (const [i, hash] of before.hashes.entries()) await engine.executeRaw(`INSERT INTO chronicle_page_state(source_id, page_id, content_hash, extractor_version, slug, state, trigger, judge_input_hash)
      VALUES ('default', $1, $2, 1, 'notes/standup', 'extracted', 'auto', $3)`, [before.id, `revision-${i}`, hash]);
    const recorded = async () => (await engine.executeRaw<{ source_id: string; hash: string }>("SELECT source_id, judge_input_hash AS hash FROM chronicle_page_state WHERE page_id=$1 AND content_hash LIKE 'revision-%' ORDER BY content_hash", [before.id]));
    await move(engine, ['notes/standup'], 'default', 'private');
    const after = await read('private');
    expect(after.hashes[0]).not.toBe(before.hashes[0]);
    expect(await recorded()).toEqual(after.hashes.map(hash => ({ source_id: 'private', hash })));
    await move(engine, ['notes/standup'], 'private', 'default', '--open');
    expect(await recorded()).toEqual(before.hashes.map(hash => ({ source_id: 'default', hash })));
  }), 240_000);

  test('facts, withdrawals, links set by hand, takes and what was made from the page go along; a withdrawn fact stays withdrawn', () => twoSources(databaseUrl, async ({ engine, ctx, root, other, put }) => {
    const call = (name: string, params: Record<string, unknown>, sourceId = 'default') => op(name).handler({ ...ctx, sourceId }, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<any>;
    await put('default', 'people/bob-example', page('Bob Example', 'Bob.'));
    await put('default', 'talks/launch', page('Launch talk', 'Alice Example and Bob Example talked about the launch.', PRIVATE));
    await call('add_link', { from: 'talks/launch', to: 'people/bob-example', link_type: 'related_to' });
    await call('add_link', { from: 'people/bob-example', to: 'talks/launch', link_type: 'related_to' });
    await call('takes_add', { slug: 'talks/launch', claim: 'The launch slips a week', kind: 'bet', holder: 'brain' });
    // As the conversation reader stores them: tied to the page, but written in no file.
    let rows = 100;
    const store = (row: never, sourceId: string) => engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.insertFacts([{ ...row as object, row_num: ++rows } as never], { source_id: sourceId }), TEST_WRITE_ATTRIBUTION)).then(stored => ({ id: stored.ids[0]! }));
    const fact = (text: string, sourceId: string, slug = 'talks/launch') => store({ fact: text, entity_slug: 'people/bob-example', source: 'conversation', source_markdown_slug: slug, visibility: 'private' } as never, sourceId);
    const kept = await fact('Bob brings the printed plans.', 'default');
    const forgotten = await fact('Bob pays for the hall.', 'default');
    await call('forget_fact', { id: forgotten.id });
    const elsewhere = await store({ fact: 'The launch talk was long.', entity_slug: 'talks/launch', source: 'test', source_markdown_slug: 'people/bob-example', visibility: 'private' } as never, 'default');
    for (const [slug, type, extra] of [['atoms/launch-idea', 'atom', 'source_slug: talks/launch\nderived_from: [talks/launch]\n'], ['life/2026/12/launch', 'event', 'captured_via: life-chronicle:page\nderived_from: [talks/launch]\n']]) {
      await put('default', slug!, `---\ntype: ${type}\ntitle: ${slug}\n${extra}visibility: private\n---\n\nMade from the talk.\n`);
    }
    await settleManagedGitEffects(engine);
    const id = (await where(engine, 'talks/launch'))[0]!.id;
    const active = async (source: string) => (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [source])).map(row => Number(row.id));
    const linked = async () => engine.executeRaw('SELECT from_page_id, to_page_id, link_type, link_source FROM links WHERE from_page_id=$1 OR to_page_id=$1 ORDER BY 1,2,3', [id]);
    const [takesBefore, linksBefore] = [await engine.executeRaw('SELECT id, claim FROM takes WHERE page_id=$1', [id]), await linked()];
    expect([takesBefore.length, linksBefore.length]).toEqual([1, 2]);

    const { preview } = await move(engine, ['talks/launch'], 'default', 'private');
    expect(preview.pages.map((item: any) => [item.slug, item.made_from])).toEqual([['talks/launch', null], ['atoms/launch-idea', 'talks/launch'], ['life/2026/12/launch', 'talks/launch']]);
    expect(preview.pages[0].counts).toMatchObject({ facts: 1, facts_elsewhere: 1 });
    for (const slug of ['talks/launch', 'atoms/launch-idea', 'life/2026/12/launch']) expect((await where(engine, slug)).map(row => row.source_id)).toEqual(['private']);
    expect(await active('private')).toEqual([Number(kept.id)]);
    expect(await active('default')).toEqual([Number(elsewhere.id)]);
    expect(await engine.executeRaw('SELECT id, claim FROM takes WHERE page_id=$1', [id])).toEqual(takesBefore);
    expect(await linked()).toEqual(linksBefore);
    // The conversation is read again in its new source: what was forgotten stays forgotten, there and after moving back.
    await fact('Bob pays for the hall.', 'private').catch(() => null);
    expect(await active('private')).toEqual([Number(kept.id)]);
    await move(engine, ['talks/launch'], 'private', 'default');
    await fact('Bob pays for the hall.', 'default').catch(() => null);
    expect(await active('default')).toEqual([Number(kept.id), Number(elsewhere.id)].sort((a, b) => a - b));
    expect(await active('private')).toEqual([]);
    expect(await linked()).toEqual(linksBefore);
    expect([atHead(root, 'talks/launch.md') === null, atHead(other, 'talks/launch.md')]).toEqual([false, null]);
  }), 240_000);

  test('between two git-canonical sources a private page gets its file in the private one, and loses it on the way back', () => twoSources(databaseUrl, async ({ engine, root, other, put }) => {
    await put('default', 'notes/secret', page('Secret', 'The marigold plan.', PRIVATE));
    await settleManagedGitEffects(engine);
    expect([atHead(root, 'notes/secret.md'), (await where(engine, 'notes/secret'))[0]!.source_path]).toEqual([null, null]);
    const { preview } = await move(engine, ['notes/secret'], 'default', 'private');
    expect(preview.pages).toMatchObject([{ old_file: null, new_path: 'notes/secret.md' }]);
    expect(atHead(other, 'notes/secret.md')).toContain('The marigold plan.');
    await sync(engine);
    expect(await where(engine, 'notes/secret')).toMatchObject([{ source_id: 'private', source_path: 'notes/secret.md' }]);
    // The shared source is git-canonical and nobody's, so there the page is in the database only again, as it was.
    const back = await move(engine, ['notes/secret'], 'private', 'default');
    expect(back.preview.pages).toMatchObject([{ old_file: { path: 'notes/secret.md' }, new_path: null, private: true }]);
    await sync(engine);
    expect([atHead(root, 'notes/secret.md'), atHead(other, 'notes/secret.md'), git(root, 'log', '-p', '--format=%s').includes('marigold')]).toEqual([null, null, false]);
    expect(await engine.executeRaw("SELECT source_id, source_path, database_only_reason AS reason, compiled_truth AS body FROM pages WHERE slug='notes/secret' AND deleted_at IS NULL"))
      .toEqual([{ source_id: 'default', source_path: null, reason: 'private', body: 'The marigold plan.' }]);
    await put('private', 'notes/open', page('Open', 'Nothing secret.'));
    await settleManagedGitEffects(engine, 'private');
    await move(engine, ['notes/open'], 'private', 'default', '--open');
    expect([atHead(root, 'notes/open.md'), atHead(other, 'notes/open.md')]).toEqual([expect.stringContaining('Nothing secret.'), null]);
    await sync(engine);
    expect(await where(engine, 'notes/open')).toMatchObject([{ source_id: 'default', source_path: 'notes/open.md' }]);
  }, { default: { canonical: 'git' }, private: { canonical: 'git' } }), 240_000);

  test('nothing opens: a page leaving the private source gets its mark, and a page private only through the moved one keeps private', () => twoSources(databaseUrl, async ({ engine, root, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default']);
    const owner = await mintMemberToken(engine, 'owner', 'owner-example', ['private', 'default']);
    const reads = async (token: string, slug: string) => !(await callWithToken(engine, token, 'get_page', { slug })).isError;
    for (const slug of ['notes/unmarked', 'notes/shared']) await put('private', slug, page(slug, 'Nobody marked the thistle plan.'));
    await put('default', 'notes/origin', page('Origin', 'The saffron plan.', PRIVATE));
    await put('default', 'notes/made', page('Made', 'From the saffron plan.', 'derived_from: notes/origin\n'));
    for (const source of SOURCES) await settleManagedGitEffects(engine, source);
    expect([await reads(colleague, 'notes/made'), await reads(owner, 'notes/made')]).toEqual([false, true]);

    const { preview } = await move(engine, ['notes/unmarked'], 'private', 'default');
    expect(preview.pages).toMatchObject([{ marks_private: 'leaves_private_source', private: true }]);
    expect(readFileSync(join(root, 'notes/unmarked.md'), 'utf8')).toContain('visibility: private');
    await move(engine, ['notes/shared'], 'private', 'default', '--open');
    await move(engine, ['notes/origin'], 'default', 'private');
    await sync(engine);
    const seen = async (token: string) => Object.fromEntries(await Promise.all(['notes/unmarked', 'notes/shared', 'notes/origin', 'notes/made'].map(async slug => [slug, await reads(token, slug)] as const)));
    expect(await seen(colleague)).toEqual({ 'notes/unmarked': false, 'notes/shared': true, 'notes/origin': false, 'notes/made': false });
    expect(await seen(owner)).toEqual({ 'notes/unmarked': true, 'notes/shared': true, 'notes/origin': true, 'notes/made': true });
  }), 240_000);

  test('a page that is private only through where it is stays hidden, and a page limited to readers or kept by an owner-only source does not move', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default', 'private']);
    const reads = async (slug: string) => !(await callWithToken(engine, colleague, 'get_page', { slug })).isError;
    const origin = await put('default', 'notes/origin', page('Origin', 'Open first.'));
    await put('default', 'atoms/idea', '---\ntype: atom\ntitle: Idea\nsource_slug: notes/origin\nvisibility: world\n---\n\nAn idea from the origin.\n');
    await settleManagedGitEffects(engine);
    await op('put_page').handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext,
      { slug: 'notes/origin', content: page('Origin', 'The saffron plan.', PRIVATE), expected_revision: origin.revision, request_id: randomUUID(), wait_ms: 30_000 });
    for (const name of ['made', 'together']) await put('default', `notes/${name}`, page(name, 'From the saffron plan.', 'derived_from: notes/origin\n'));
    await settleManagedGitEffects(engine);
    const slugs = ['notes/made', 'atoms/idea', 'notes/together', 'notes/origin'];
    const seen = async () => (await Promise.all(slugs.map(reads))).filter(Boolean).length;
    expect(await seen()).toBe(0);
    const { preview } = await move(engine, ['notes/made', 'atoms/idea'], 'default', 'private', '--open');
    expect(preview.pages).toMatchObject([{ private: true, marks_private: 'origin_stays' }, { private: true, marks_private: 'origin_stays' }]);
    expect(await seen()).toBe(0);
    await move(engine, ['notes/origin', 'notes/together'], 'default', 'private');
    expect([await seen(), (await where(engine, 'notes/together')).map(row => row.source_id)]).toEqual([0, ['private']]);

    await put('default', 'notes/limited', page('Limited', 'For one reader.', 'readable_by: [owner-example]\n'));
    await put('default', 'notes/from-limited', page('From limited', 'From the limited page.', 'derived_from: notes/limited\n'));
    await settleManagedGitEffects(engine);
    const { doc } = await cli(engine, 'notes/limited', 'notes/from-limited', '--from', 'default', '--to', 'private');
    expect(doc.blocked.map((entry: any) => entry.code)).toEqual(['access_rule', 'access_rule']);
    await engine.updateSourceConfig('private', { owner_only: true });
    for (const [from, to] of [['private', 'default'], ['default', 'private']]) expect(await cli(engine, 'notes/made', '--from', from!, '--to', to!)).toMatchObject({ doc: { error: 'invalid_params' }, verdict: 2 });
  }, { private: { private_to: null } }), 240_000);

  test('a page that turns private while the move runs, only through the page it was made from, stays where it is', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default', 'private']);
    const reads = async () => !(await callWithToken(engine, colleague, 'get_page', { slug: 'notes/made' })).isError;
    await put('default', 'notes/origin', page('Origin', 'Open first.'));
    await put('default', 'notes/made', page('Made', 'From the saffron plan.', 'derived_from: notes/origin\n'));
    await settleManagedGitEffects(engine);
    expect(await reads()).toBe(true);
    const { doc } = await cli(engine, 'notes/made', '--from', 'default', '--to', 'private');
    expect(doc.pages).toMatchObject([{ private: false, marks_private: null }]);
    let turned = 0;
    installFaultHook(async point => { if (point === 'consumer:prepared' && turned++ === 0) await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw(`UPDATE pages SET frontmatter=frontmatter||'{"visibility":"private"}'::jsonb WHERE source_id='default' AND slug='notes/origin'`);
    }, TEST_WRITE_ATTRIBUTION)); });
    let applied: Awaited<ReturnType<typeof cli>>;
    try { applied = await cli(engine, 'notes/made', '--from', 'default', '--to', 'private', '--apply', '--expect', doc.hash); } finally { installFaultHook(undefined); }
    expect([applied, turned > 0]).toMatchObject([{ verdict: 1, doc: { pages: [{ slug: 'notes/made', status: 'failed' }] } }, true]);
    expect([await where(engine, 'notes/made').then(rows => rows.map(row => row.source_id)), await reads()]).toEqual([['default'], false]);
  }, { private: { private_to: null } }), 240_000);

  test('an atom is not left open when its page turns private while the two move', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default', 'private']);
    const reads = () => Promise.all(['default', 'private'].map(async source_id => !(await callWithToken(engine, colleague, 'get_page', { slug: 'atoms/launch-idea', source_id })).isError));
    await put('default', 'talks/launch', page('Launch', 'We launch in saffron.'));
    await put('default', 'atoms/launch-idea', '---\ntype: atom\ntitle: Idea\nsource_slug: talks/launch\nvisibility: world\n---\n\nSaffron sells.\n');
    await settleManagedGitEffects(engine);
    expect(await reads()).toEqual([true, false]);
    const { doc } = await cli(engine, 'talks/launch', '--from', 'default', '--to', 'private');
    expect(doc.pages.map((item: any) => item.slug)).toEqual(['talks/launch', 'atoms/launch-idea']);
    let turned = 0;
    installFaultHook(async point => { if (point === 'publication:after_commit' && turned++ === 0) await engine.transaction(tx => withCoordinatedWrite(tx, [...SOURCES], async () => {
      await tx.executeRaw(`UPDATE pages SET frontmatter=frontmatter||'{"visibility":"private"}'::jsonb, knowledge_revision=gen_random_uuid() WHERE slug='talks/launch'`);
    }, TEST_WRITE_ATTRIBUTION)); });
    try { await cli(engine, 'talks/launch', '--from', 'default', '--to', 'private', '--apply', '--expect', doc.hash); } finally { installFaultHook(undefined); }
    expect([turned > 0, await reads()]).toEqual([true, [false, false]]);
  }, { private: { private_to: null } }), 240_000);

  test('the life events GBrain wrote from a page move with it, also when they are named or the page was renamed, and are read by whoever reads the page', () => twoSources(databaseUrl, async ({ engine, root, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default', 'private']);
    const reads = async (slug: string) => !(await callWithToken(engine, colleague, 'get_page', { slug })).isError;
    const slugs: string[] = [];
    for (const [name, extra] of [['one', ''], ['two', ''], ['hidden', PRIVATE]] as const) {
      await put('default', `meetings/${name}`, `---\ntype: meeting\ntitle: Meeting ${name}\ndate: 2026-01-05\n${extra}---\n\nWhat meeting ${name} was about.\n`);
      expect(await runChronicleExtract(engine, { slug: `meetings/${name}`, judge: async () => ({ events: [{ when: '2026-01-05', who: ['alice-example'], what: `Alice Example signed plan ${name}.`, kind: 'meeting' }] }) as never })).toMatchObject({ events_written: 1 });
      const [event] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE frontmatter->'event'->>'depth'=$1", [`meetings/${name}`]);
      slugs.push(`meetings/${name}`, event!.slug);
    }
    await settleManagedGitEffects(engine);
    await sync(engine);
    git(root, 'mv', 'meetings/two.md', 'meetings/renamed.md'); git(root, 'commit', '-qm', 'rename');
    await sync(engine);
    slugs[2] = 'meetings/renamed';
    expect(await engine.executeRaw("SELECT frontmatter->'event'->>'depth' AS names FROM pages WHERE slug=$1", [slugs[3]])).toEqual([{ names: 'meetings/two' }]);
    const seen = () => Promise.all(slugs.map(reads)), open = [true, true, true, true, false, false];
    const homes = async () => (await Promise.all(slugs.map(slug => where(engine, slug)))).map(rows => rows.map(row => row.source_id));
    expect(await seen()).toEqual(open);
    await move(engine, ['meetings/one'], 'default', 'private');
    await move(engine, ['meetings/renamed', slugs[3]!, 'meetings/hidden'], 'default', 'private');
    expect([await homes(), await seen()]).toEqual([slugs.map(() => ['private']), open]);
    const { doc } = await cli(engine, 'meetings/one', '--from', 'default', '--to', 'private');
    expect(doc).toMatchObject({ pages: [], already_moved: ['meetings/one'], old_files: [] });
    await retireOrphanedChronicleEvents(engine, 'default');
    await move(engine, ['meetings/one', 'meetings/renamed', 'meetings/hidden'], 'private', 'default');
    expect([await homes(), await seen()]).toEqual([slugs.map(() => ['default']), open]);
  }, { private: { private_to: null } }), 300_000);

  test('facts about the page that stay behind don\'t open, and facts the private source remembered on its own don\'t leave with it', () => twoSources(databaseUrl, async ({ engine, put }) => {
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example'), ('alice-example')");
    await setOwner(engine, 'owner-example');
    const colleague = await mintMemberToken(engine, 'colleague', 'alice-example', ['default']);
    let rows = 100;
    const store = (fact: string, sourceId: string, entity: string, on: string | null) => engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () =>
      tx.insertFacts([{ fact, entity_slug: entity, source: 'test', source_markdown_slug: on, visibility: 'world', row_num: ++rows } as never], { source_id: sourceId }), TEST_WRITE_ATTRIBUTION));
    const recalled = async (entity: string) => JSON.stringify((await callWithToken(engine, colleague, 'recall', { entity })).body);
    await put('default', 'people/hush-example', page('Hush Example', 'Hush.', PRIVATE));
    await put('default', 'notes/weekly', page('Weekly', 'A meeting.'));
    await store('Hush is worth a marigold.', 'default', 'people/hush-example', 'notes/weekly');
    await store('Hush likes saffron.', 'default', 'hush-example', 'notes/weekly');
    await put('default', 'people/bob-example', page('Bob Example', 'Bob.'));
    await store('Bob likes tea.', 'default', 'people/bob-example', 'people/bob-example');
    await store('Bob hid a walrus.', 'private', 'people/bob-example', null as never);
    await settleManagedGitEffects(engine);
    const hidden = async () => { for (const entity of ['people/hush-example', 'hush-example']) expect(await recalled(entity)).not.toMatch(/marigold|saffron/); };
    await hidden();
    await move(engine, ['people/hush-example'], 'default', 'private');
    await hidden();
    expect(await recalled('people/bob-example')).toContain('Bob likes tea.');

    const there = await move(engine, ['people/bob-example'], 'default', 'private');
    // The page was open, so the way back opens it again; the command says so itself.
    expect(there.applied.undo).toContain('--open');
    expect(await recalled('people/bob-example')).not.toContain('Bob likes tea.');
    const { preview } = await move(engine, ['people/bob-example'], 'private', 'default', '--open');
    expect(preview.pages[0].counts).toMatchObject({ facts: 1, facts_elsewhere: 1 });
    expect(await recalled('people/bob-example')).toContain('Bob likes tea.');
    expect(await recalled('people/bob-example')).not.toContain('walrus');
    expect(await engine.executeRaw("SELECT source_id FROM facts WHERE fact LIKE '%walrus%'")).toEqual([{ source_id: 'private' }]);
  }), 240_000);

  test('nothing is embedded for the move, records of takes and dated entries come along, and a db_only folder of the target keeps the page without a file', () => twoSources(databaseUrl, async ({ engine, ctx, other, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.', PRIVATE));
    await put('default', 'kept/plan', page('Kept plan', 'The other plan.', PRIVATE));
    await op('takes_add').handler(ctx, { slug: 'notes/plan', claim: 'The plan holds', kind: 'bet', holder: 'brain', request_id: randomUUID() });
    await op('add_timeline_entry').handler(ctx, { slug: 'notes/plan', date: '2026-10-01', summary: 'Planned.', request_id: randomUUID() });
    await settleManagedGitEffects(engine);
    const [{ take, entry }] = await engine.executeRaw<{ take: string; entry: string }>(`SELECT (SELECT t.id::text FROM takes t JOIN pages p ON p.id=t.page_id WHERE p.slug='notes/plan') AS take, (SELECT e.id::text FROM timeline_entries e JOIN pages p ON p.id=e.page_id WHERE p.slug='notes/plan') AS entry`) as [{ take: string; entry: string }];
    for (const [table, id] of [['takes', take], ['timeline_entries', entry]]) await engine.executeRaw(`INSERT INTO needs_rederive(source_id, derived_table, derived_id, reason) VALUES ('default', $1, $2, 'test')`, [table, id]);
    writeFileSync(join(other, 'gbrain.yml'), 'storage:\n  db_only:\n    - kept/\n');
    git(other, 'add', 'gbrain.yml'); git(other, 'commit', '-qm', 'storage');
    const { preview, applied } = await move(engine, ['notes/plan', 'kept/plan'], 'default', 'private');
    expect(preview.pages.map((item: any) => item.new_path)).toEqual(['notes/plan.md', null]);
    expect(existsSync(join(other, 'kept/plan.md'))).toBe(false);
    expect(await engine.executeRaw("SELECT DISTINCT source_id FROM needs_rederive WHERE reason='test'")).toEqual([{ source_id: 'private' }]);
    expect(await engine.executeRaw(`SELECT e.kind FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE e.kind='embedding' AND r.request_id = ANY($1::uuid[])`, [applied.pages.map((item: any) => item.request_id)])).toEqual([]);
  }), 240_000);

  test('an old file the first run could not remove is removed by the next run', () => twoSources(databaseUrl, async ({ engine, root, put }) => {
    await put('default', 'notes/plan', page('Plan', 'The plan.', PRIVATE));
    await settleManagedGitEffects(engine);
    const preview = async () => (await cli(engine, 'notes/plan', '--from', 'default', '--to', 'private')).doc;
    const apply = async () => cli(engine, 'notes/plan', '--from', 'default', '--to', 'private', '--apply', '--expect', (await preview()).hash);
    installFaultHook(async point => { if (point === 'consumer:preparing' && (await where(engine, 'notes/plan')).some(row => row.source_id === 'private')) throw Object.assign(new Error('made-up failure'), { code: 'invalid_params' }); });
    try { expect(await apply()).toMatchObject({ verdict: 1, doc: { pages: [{ status: 'moved_old_file_kept' }] } }); } finally { installFaultHook(undefined); }
    expect(existsSync(join(root, 'notes/plan.md'))).toBe(true);
    expect(await preview()).toMatchObject({ pages: [], old_files: [{ slug: 'notes/plan', path: 'notes/plan.md' }] });
    expect(await apply()).toMatchObject({ verdict: null, doc: { status: 'moved', pages: [{ slug: 'notes/plan', status: 'moved' }], undo: null } });
    for (const source of SOURCES) await settleManagedGitEffects(engine, source);
    await sync(engine);
    expect([existsSync(join(root, 'notes/plan.md')), atHead(root, 'notes/plan.md')]).toEqual([false, null]);
    expect(await where(engine, 'notes/plan')).toMatchObject([{ source_id: 'private' }]);
  }), 240_000);

  test('a moved page still links to the shared source after its next save', () => twoSources(databaseUrl, async ({ engine, ctx, put }) => {
    await put('default', 'people/bob-example', page('Bob Example', 'Bob.'));
    await put('default', 'notes/plan', page('Plan', 'Ask [[people/bob-example]].', PRIVATE));
    await settleManagedGitEffects(engine);
    await move(engine, ['notes/plan'], 'default', 'private');
    const snapshot = (await engine.readPageSnapshot('notes/plan', { sourceId: 'private' }))!;
    await op('put_page').handler({ ...ctx, sourceId: 'private' }, { slug: 'notes/plan', source_id: 'private', content: page('Plan', 'Ask [[people/bob-example]] tomorrow.', PRIVATE), expected_revision: snapshot.revision, request_id: randomUUID(), wait_ms: 30_000 });
    expect(await engine.executeRaw(`SELECT t.slug, t.source_id FROM links l JOIN pages t ON t.id=l.to_page_id WHERE l.from_page_id=$1`, [snapshot.page.id])).toEqual([{ slug: 'people/bob-example', source_id: 'default' }]);
  }), 240_000);

  test('what does not fit is refused with its reason, and nothing changes', () => twoSources(databaseUrl, async ({ engine, ctx, root, other, put }) => {
    const slugs = ['taken', 'deleted-there', 'edited', 'file-there', 'ignored', 'purged'].map(name => `notes/${name}`).concat('ruled/page');
    for (const slug of slugs) await put('default', slug, page(slug, `Text of ${slug}.`));
    await put('private', 'notes/taken', page('Taken', 'Another text.'));
    const there = await put('private', 'notes/deleted-there', page('Deleted', 'Gone soon.'));
    await op('delete_page').handler({ ...ctx, sourceId: 'private' }, { slug: 'notes/deleted-there', source_id: 'private', expected_revision: there.revision, request_id: randomUUID(), wait_ms: 30_000 });
    for (const source of SOURCES) await settleManagedGitEffects(engine, source);
    writeFileSync(join(root, 'notes/edited.md'), readFileSync(join(root, 'notes/edited.md'), 'utf8').replace('Text of', 'Changed text of'));
    mkdirSync(join(other, 'notes'), { recursive: true });
    writeFileSync(join(other, 'notes/file-there.md'), 'Somebody\'s own file.\n');
    writeFileSync(join(other, '.gitignore'), 'notes/ignored.md\n');
    await engine.executeRaw("INSERT INTO page_purges(source_id, content_hash, slug) SELECT 'private', content_hash, slug FROM pages WHERE source_id='default' AND slug='notes/purged'");
    await engine.executeRaw("INSERT INTO access_policy_state(source_id) VALUES ('default')");
    await engine.executeRaw("INSERT INTO access_rules(source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'ruled/', ARRAY['member:alice-example'], 1)");
    const pages = () => engine.executeRaw("SELECT id, source_id, slug, knowledge_revision::text AS revision FROM pages ORDER BY id");
    const before = [await pages(), head(root), head(other)];
    const { doc, verdict } = await cli(engine, ...slugs, 'notes/missing', '--from', 'default', '--to', 'private');
    expect(Object.fromEntries(doc.blocked.map((entry: any) => [entry.slug, entry.code]))).toEqual({ 'notes/taken': 'slug_taken', 'notes/deleted-there': 'slug_taken', 'notes/edited': 'file_differs',
      'notes/file-there': 'file_exists', 'notes/ignored': 'git_ignored', 'notes/purged': 'purged_content', 'ruled/page': 'access_rule', 'notes/missing': 'page_not_found' });
    expect([doc.pages, doc.apply, verdict]).toEqual([[], null, 1]);
    expect(await cli(engine, 'notes/taken', '--from', 'default', '--to', 'default')).toMatchObject({ doc: { error: 'invalid_params' }, verdict: 2 });
    expect(await cli(engine, 'notes/taken', '--from', 'default', '--to', 'nowhere')).toMatchObject({ doc: { error: 'invalid_params' }, verdict: 2 });
    expect([await pages(), head(root), head(other)]).toEqual(before);
    // A preview that no longer fits is refused too.
    await put('default', 'notes/late', page('Late', 'First.'));
    await settleManagedGitEffects(engine);
    const preview = (await cli(engine, 'notes/late', '--from', 'default', '--to', 'private')).doc;
    const now = (await engine.readPageSnapshot('notes/late', { sourceId: 'default' }))!;
    await op('put_page').handler(ctx, { slug: 'notes/late', content: page('Late', 'Second.'), expected_revision: now.revision, request_id: randomUUID(), wait_ms: 30_000 });
    await settleManagedGitEffects(engine);
    expect(await cli(engine, 'notes/late', '--from', 'default', '--to', 'private', '--apply', '--expect', preview.hash)).toMatchObject({ doc: { error: 'preview_changed' }, verdict: 1 });
    expect(await where(engine, 'notes/late')).toMatchObject([{ source_id: 'default' }]);
  }), 240_000);

  test('a file edited while the page moves is kept, and a removal still waiting is not read as a new page', () => twoSources(databaseUrl, async ({ engine, root, other, put }) => {
    for (const slug of ['notes/raced', 'notes/waiting']) await put('default', slug, page(slug, `Text of ${slug}.`, PRIVATE));
    await settleManagedGitEffects(engine);
    const apply = async (slug: string) => cli(engine, slug, '--from', 'default', '--to', 'private', '--apply', '--expect', (await cli(engine, slug, '--from', 'default', '--to', 'private')).doc.hash);
    const raced = join(root, 'notes/raced.md');
    let edited = false;
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:preparing' || edited || !(await where(engine, 'notes/raced')).some(row => row.source_id === 'private')) return;
      edited = true;
      writeFileSync(raced, readFileSync(raced, 'utf8') + '\nA late line.\n');
    });
    try { expect(await apply('notes/raced')).toMatchObject({ verdict: 1, doc: { status: 'partial', pages: [{ status: 'moved_old_file_kept', code: 'source_changed' }] } }); }
    finally { installFaultHook(undefined); }
    expect(readFileSync(raced, 'utf8')).toContain('A late line.');
    expect(await where(engine, 'notes/raced')).toMatchObject([{ source_id: 'private' }]);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const restore = __setMaintenanceWriteWaitForTests(5_000);
    installFaultHook(async point => { if (point === 'consumer:preparing' && (await where(engine, 'notes/waiting')).some(row => row.source_id === 'private')) await gate; });
    try {
      expect(await apply('notes/waiting')).toMatchObject({ doc: { status: 'partial', pages: [{ slug: 'notes/waiting', status: 'moved_old_file_pending' }] } });
      expect([existsSync(join(root, 'notes/waiting.md')), existsSync(join(other, 'notes/waiting.md'))]).toEqual([true, true]);
      await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full: true }).catch(() => null);
      expect(await where(engine, 'notes/waiting')).toMatchObject([{ source_id: 'private' }]);
    } finally { release(); installFaultHook(undefined); restore(); }
    for (let i = 0; i < 100 && existsSync(join(root, 'notes/waiting.md')); i++) await Bun.sleep(100);
    for (const source of SOURCES) await settleManagedGitEffects(engine, source);
    expect([existsSync(join(root, 'notes/waiting.md')), atHead(root, 'notes/waiting.md')]).toEqual([false, null]);
    expect(await where(engine, 'notes/waiting')).toMatchObject([{ source_id: 'private' }]);
  }), 240_000);

  test('a hidden key stays readable after the move and after moving back, and a page whose key can\'t come along is refused', () => twoSources(databaseUrl, async ({ engine, put }) => {
    for (const slug of ['notes/keyed', 'notes/shares-one', 'notes/shares-two']) await put('default', slug, page(slug, `Text of ${slug}.`, PRIVATE));
    await settleManagedGitEffects(engine);
    const hide = async (value: string, ...slugs: string[]) => {
      const { id } = await seal(engine, { sourceId: 'default', rule: 'example', value });
      for (const slug of slugs) await recordOccurrence(engine, { entryId: id, sourceId: 'default', pageId: (await where(engine, slug))[0]!.id, slug, field: 'compiled_truth', origin: 'repair' });
      return id;
    };
    const id = await hide('made-up-original', 'notes/keyed');
    await hide('another-made-up-original', 'notes/shares-one', 'notes/shares-two');
    const read = async () => { const { source_id, value, occurrences } = await reveal(engine, id, 'test'); return [source_id, value, occurrences.map(place => `${place.source_id}:${place.slug}`)]; };
    expect(await read()).toEqual(['default', 'made-up-original', ['default:notes/keyed']]);
    await move(engine, ['notes/keyed'], 'default', 'private');
    expect(await read()).toEqual(['private', 'made-up-original', ['private:notes/keyed']]);
    await move(engine, ['notes/keyed'], 'private', 'default');
    expect(await read()).toEqual(['default', 'made-up-original', ['default:notes/keyed']]);
    const refused = async (slug: string) => (await cli(engine, slug, '--from', 'default', '--to', 'private')).doc.blocked.map((entry: any) => entry.code);
    expect(await refused('notes/shares-one')).toEqual(['shared_secret']);
    const [{ key_id: key }] = await engine.executeRaw<{ key_id: string }>('SELECT key_id FROM secret_store WHERE id=$1', [id]) as [{ key_id: string }];
    await engine.executeRaw("UPDATE secret_store SET key_id='0000000000000000' WHERE id=$1", [id]);
    expect(await refused('notes/keyed')).toEqual(['secret_store_key_missing']);
    await engine.executeRaw('UPDATE secret_store SET key_id=$2 WHERE id=$1', [id, key]);
    expect(await read()).toEqual(['default', 'made-up-original', ['default:notes/keyed']]);
  }), 240_000);

  test('most pages of a source can move at once, and a page over 1 MiB, a connector\'s source and a brain without managed writes are refused', () => twoSources(databaseUrl, async ({ engine, root, other, put }) => {
    const slugs = Array.from({ length: 12 }, (_, i) => `notes/many-${i}`);
    for (const slug of [...slugs, 'notes/stays']) await put('default', slug, page(slug, `Text of ${slug}.`, PRIVATE));
    await settleManagedGitEffects(engine);
    await move(engine, slugs, 'default', 'private');
    await sync(engine);
    const homes = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; source_id: string }>("SELECT slug, source_id FROM pages WHERE slug LIKE 'notes/%' AND deleted_at IS NULL ORDER BY slug")).map(row => [row.slug, row.source_id]));
    const moved = { ...Object.fromEntries(slugs.map(slug => [slug, 'private'])), 'notes/stays': 'default' };
    expect(await homes()).toEqual(moved);
    expect([slugs.every(slug => atHead(other, `${slug}.md`) !== null), slugs.some(slug => atHead(root, `${slug}.md`) !== null)]).toEqual([true, false]);

    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => createSegmentedPage(tx, { slug: 'notes/large', sourceId: 'default', truth: 'A long line.\n' }), TEST_WRITE_ATTRIBUTION));
    const preview = (slug: string) => cli(engine, slug, '--from', 'default', '--to', 'private');
    expect((await preview('notes/large')).doc.blocked).toMatchObject([{ code: 'page_too_large' }]);
    await engine.updateSourceConfig('private', { kind: 'google' });
    expect(await preview('notes/stays')).toMatchObject({ doc: { error: 'invalid_params' }, verdict: 2 });
    await engine.updateSourceConfig('private', { kind: null });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false');
    expect(await preview('notes/stays')).toMatchObject({ doc: { error: 'writer_not_initialized' }, verdict: 1 });
    expect(await homes()).toMatchObject(moved);
  }), 240_000);

  test('every table that names a source and a page is placed', () => twoSources(databaseUrl, async ({ engine }) => {
    const rows = await engine.executeRaw<{ table_name: string }>(`SELECT DISTINCT s.table_name FROM information_schema.columns s JOIN information_schema.columns p ON p.table_schema=s.table_schema AND p.table_name=s.table_name
      JOIN information_schema.tables t ON t.table_schema=s.table_schema AND t.table_name=s.table_name AND t.table_type='BASE TABLE'
      WHERE s.table_schema='public' AND s.column_name LIKE '%source_id' AND (p.column_name LIKE '%slug' OR p.column_name LIKE '%page_id' OR p.column_name='derived_id') ORDER BY 1`);
    const placed = new Set([...movedTables(), ...Object.keys(STAYS), 'pages']);
    expect(rows.map(row => row.table_name).filter(name => !placed.has(name))).toEqual([]);
  }), 120_000);
});
