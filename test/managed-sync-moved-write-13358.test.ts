/**
 * #13358: on a managed brain, a file gbrain wrote and a person moved before the next sync is the same note. Its page moves
 * with it (id, attachments, raw data, facts, backlinks), whether or not a commit held the file at its old path. Where the
 * new file is not certainly that note (two copies, an edit, a name another page has), nothing is guessed: the page stays.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { ensurePolicyState, proposeRevision } from '../src/core/access/policy.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';

const note = (title: string, text: string) => `---\ntitle: ${title}\ntype: note\n---\n${text}\n`;

function lab({ engine, ctx, root }: ManagedBrain) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' }).toString().trim();
  const config = { ...ctx.config, storage: { backend: 'local', bucket: 'example', localPath: join(dirname(root), 'blobs') } };
  const call = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler({ ...ctx, config } as never, params) as Promise<any>;
  const at = (path: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); return join(root, path); };
  const count = async (sql: string, id: number) => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, [id]))[0]!.n;
  return { engine, root, git, at, call,
    commit: () => { git('add', '-A'); git('commit', '-qm', 'change'); },
    put: async (slug: string, text: string) => { await call('put_page', { slug, content: note(slug, text), request_id: randomUUID() }); await settleManagedGitEffects(engine); },
    remember: async (fact: string, entity: string) => { await call('remember', { fact, entity, visibility: 'world', provenance: 'chat', request_id: randomUUID() }); await settleManagedGitEffects(engine); },
    move: (from: string, to: string) => renameSync(join(root, from), at(to)),
    sync: (extra: Partial<SyncOpts> = {}) => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }),
    pages: async () => Object.fromEntries((await engine.executeRaw<{ slug: string; id: number }>(
      "SELECT slug, id::int AS id FROM pages WHERE source_id='default' AND deleted_at IS NULL ORDER BY slug")).map(row => [row.slug, row.id])) as Record<string, number>,
    holds: async () => ((await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? []).map(hold => `${hold.path} ${hold.code}`),
    attach: async (slug: string) => {
      const path = join(dirname(root), 'contract.txt'); writeFileSync(path, 'signed');
      await call('file_upload', { path, page_slug: slug });
      await call('put_raw_data', { slug, source: 'example', data: { stage: 'signed' } });
    },
    records: async (id: number) => ({ files: await count('files WHERE page_id=$1', id), raw: await count('raw_data WHERE page_id=$1', id), links: await count('links WHERE to_page_id=$1', id),
      facts: (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE entity_slug=(SELECT slug FROM pages WHERE id=$1)", [id]))[0]!.n }) };
}

for (const url of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])]) {
  const brain = (run: (b: ReturnType<typeof lab>) => Promise<void>) => managedBrain(async managed => {
    const b = lab(managed);
    await b.sync();
    await run(b);
  }, { databaseUrl: url, setup: ({ engine, root }) => {
    const { git, at, commit } = lab({ engine, root, ctx: { config: {} } as ManagedBrain['ctx'] });
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'writer@example.invalid');
    writeFileSync(at('people/alice-example.md'), note('Alice Example', 'A short note about Alice.'));
    commit();
  } });

  describe(`${url ? 'postgres' : 'pglite'}: a file gbrain wrote, moved before the next sync`, () => {
    test('a committed note gbrain added a fact to keeps its attachment, raw data, fact and backlink through the purge', () => brain(async b => {
      await b.put('meetings/kickoff', 'With [[people/alice-example]].');
      b.commit();
      await b.sync();
      await b.attach('people/alice-example');
      await b.remember('Alice leads the example renewal.', 'people/alice-example');
      expect(readFileSync(join(b.root, 'people/alice-example.md'), 'utf8')).toContain('Alice leads the example renewal.');
      const { 'people/alice-example': alice } = await b.pages();
      const before = await b.records(alice!);
      expect(before).toEqual({ files: 1, raw: 1, links: 1, facts: 1 });
      b.commit();
      b.move('people/alice-example.md', 'people/alicia-example.md');
      b.commit();
      await b.sync();
      await purgeDeletedPagesForCycle(b.engine, 0);
      expect((await b.pages())['people/alicia-example']).toBe(alice!);
      expect(await b.records(alice!)).toEqual(before);
      expect((await b.sync()).status).toBe('up_to_date');
    }), 180_000);

    for (const [how, sync] of [['committed', {}], ['under --working-tree, uncommitted', { workingTree: true }], ['committed, under --full', { full: true }]] as const) {
      test(`a page no commit had held keeps its id and fact, ${how}`, () => brain(async b => {
        await b.put('inbox/idea', 'An idea.');
        await b.remember('The idea costs 20 dollars.', 'inbox/idea');
        const { 'inbox/idea': id, 'people/alice-example': alice } = await b.pages();
        b.move('inbox/idea.md', 'projects/idea.md');
        if (!('workingTree' in sync)) b.commit();
        await b.sync(sync);
        expect(await b.pages()).toEqual({ 'people/alice-example': alice!, 'projects/idea': id! });
        expect((await b.records(id!)).facts).toBe(1);
        expect(await b.holds()).toEqual([]);
        expect((await b.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE fact LIKE 'The idea costs%'"))[0]!.n).toBe(1);
      }), 180_000);
    }

    test('a sync between the move and the commit holds the page; the next one moves it and releases the hold', () => brain(async b => {
      await b.put('inbox/idea', 'An idea.');
      const { 'inbox/idea': id, 'people/alice-example': alice } = await b.pages();
      b.move('inbox/idea.md', 'projects/idea.md');
      await b.sync();
      expect(await b.holds()).toEqual(['inbox/idea.md file_drift']);
      b.commit();
      await b.sync();
      expect(await b.pages()).toEqual({ 'people/alice-example': alice!, 'projects/idea': id! });
      expect(await b.holds()).toEqual([]);
    }), 180_000);

    test('a renamed folder of such pages is a move of each, not a mass deletion', () => brain(async b => {
      for (const name of ['a', 'b', 'c', 'd']) await b.put(`inbox/${name}`, `Idea ${name}.`);
      const before = await b.pages();
      b.move('inbox', 'projects');
      b.commit();
      await b.sync();
      expect(await b.pages()).toEqual(Object.fromEntries(Object.entries(before).map(([slug, id]) => [slug.replace('inbox/', 'projects/'), id])));
      expect(await b.holds()).toEqual([]);
    }), 180_000);

    test('a source that takes Git as canonical moves the page too', () => brain(async b => {
      await b.put('inbox/idea', 'An idea.');
      const { 'inbox/idea': id, 'people/alice-example': alice } = await b.pages();
      await b.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
      b.move('inbox/idea.md', 'projects/idea.md');
      b.commit();
      await b.sync();
      expect(await b.pages()).toEqual({ 'people/alice-example': alice!, 'projects/idea': id! });
    }), 180_000);

    test('two copies at new paths leave the page where it is, held', () => brain(async b => {
      await b.put('inbox/idea', 'An idea.');
      const before = await b.pages();
      copyFileSync(join(b.root, 'inbox/idea.md'), b.at('projects/idea.md'));
      b.move('inbox/idea.md', 'archive/idea.md');
      b.commit();
      await b.sync();
      expect(Object.keys(await b.pages())).toEqual(['archive/idea', 'inbox/idea', 'people/alice-example', 'projects/idea']);
      expect(await b.pages()).toMatchObject(before);
      expect(await b.holds()).toEqual(['inbox/idea.md file_drift']);
    }), 180_000);

    test('a page a commit held, moved and edited before the next sync, keeps its attachment, raw data and fact', () => brain(async b => {
      const text = 'The launch is in May. The hall is booked.\n\nThe speakers are confirmed, and the budget is agreed with acme-example.';
      await b.put('inbox/idea', text);
      await b.put('inbox/twice', text.replace('launch', 'workshop'));
      await b.attach('inbox/idea');
      await b.remember('The idea costs 20 dollars.', 'inbox/idea');
      const { 'inbox/idea': idea, 'inbox/twice': twice, 'people/alice-example': alice } = await b.pages();
      const before = await b.records(idea!);
      expect(before).toMatchObject({ files: 1, raw: 1, facts: 1 });
      b.commit();
      b.move('inbox/idea.md', 'projects/idea.md');
      appendFileSync(join(b.root, 'projects/idea.md'), '\nOwner: Alice.\n');
      b.move('inbox/twice.md', 'projects/twice.md');
      b.commit();
      b.move('projects/twice.md', 'archive/twice.md');
      appendFileSync(join(b.root, 'archive/twice.md'), '\nDone.\n');
      b.commit();
      await b.sync();
      await purgeDeletedPagesForCycle(b.engine, 0);
      expect(await b.pages()).toEqual({ 'archive/twice': twice!, 'people/alice-example': alice!, 'projects/idea': idea! });
      expect(await b.records(idea!)).toEqual(before);
      expect(await b.holds()).toEqual([]);
      expect((await b.sync()).status).toBe('up_to_date');
    }), 180_000);

    test('a synced page a fact was added to, committed, then moved and edited, keeps its raw data', () => brain(async b => {
      await b.attach('people/alice-example');
      for (const fact of ['Alice leads the example renewal.', 'Alice moved to Lisbon in 2024.', 'Alice plays the cello.', 'Alice runs the design team.']) await b.remember(fact, 'people/alice-example');
      const { 'people/alice-example': alice } = await b.pages();
      b.commit();
      b.move('people/alice-example.md', 'people/alicia-example.md');
      appendFileSync(join(b.root, 'people/alicia-example.md'), '\nMet at the fair.\n');
      b.commit();
      await b.sync();
      expect(await b.pages()).toEqual({ 'people/alicia-example': alice! });
      expect(await b.records(alice!)).toMatchObject({ files: 1, raw: 1, facts: 4 });
    }), 180_000);

    test('another note added in the commit that deletes the page is a new page', () => brain(async b => {
      await b.put('inbox/idea', 'An idea about the launch in May.');
      const { 'inbox/idea': idea } = await b.pages();
      b.commit();
      rmSync(join(b.root, 'inbox/idea.md'));
      writeFileSync(b.at('projects/hiring.md'), note('Hiring', 'Two engineers by June, one of them in Lisbon.'));
      b.commit();
      await b.sync();
      const after = await b.pages();
      expect(Object.keys(after)).toEqual(['people/alice-example', 'projects/hiring']);
      expect(after['projects/hiring']).not.toBe(idea!);
    }), 180_000);

    test('a file edited after the move, and a deleted one, leave their pages held', () => brain(async b => {
      await b.put('inbox/idea', 'An idea.');
      await b.put('inbox/other', 'Another idea.');
      const before = await b.pages();
      b.move('inbox/idea.md', 'projects/idea.md');
      appendFileSync(join(b.root, 'projects/idea.md'), 'An added line.\n');
      rmSync(join(b.root, 'inbox/other.md'));
      b.commit();
      await b.sync();
      expect(await b.pages()).toMatchObject(before);
      expect((await b.holds()).sort()).toEqual(['inbox/idea.md file_drift', 'inbox/other.md file_drift']);
    }), 180_000);

    for (const taken of ['a live page', 'another new file'] as const) test(`a move onto a page name ${taken} has leaves the page live and held`, () => brain(async b => {
      if (taken === 'a live page') { writeFileSync(b.at('projects/idea.md'), note('Project idea', 'A project.')); b.commit(); await b.sync(); }
      await b.put('inbox/idea', 'An idea.');
      const before = await b.pages();
      if (taken === 'another new file') writeFileSync(b.at('projects/idea.md'), note('Project idea', 'A project.'));
      b.move('inbox/idea.md', 'projects/idea.mdx');
      b.commit();
      await b.sync();
      await b.sync();
      expect(await b.pages()).toMatchObject(before);
      expect(await b.holds()).toEqual(['inbox/idea.md file_drift']);
      expect((await b.engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE slug='projects/idea'"))[0]!.body).toContain('A project.');
    }), 180_000);

    test('a committed note moved onto the name of a page stored without a file loses nothing: the purge leaves its page alone', () => brain(async b => {
      const { 'people/alice-example': id } = await b.pages();
      await b.remember('Alice likes tea.', 'people/alice-example');
      await b.attach('people/alice-example');
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.putPage('people/alice', { type: 'note', title: 'Alice', compiled_truth: 'Another page.' }, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const { 'people/alice': stored } = await b.pages();
      b.move('people/alice-example.md', 'people/alice.md');
      b.commit();
      for (const extra of [{}, {}, { full: true }]) await b.sync(extra);
      await purgeDeletedPagesForCycle(b.engine, 0);
      await b.sync();
      expect(await b.pages()).toEqual({ 'people/alice': stored! });
      expect(await b.records(id!)).toMatchObject({ files: 1, raw: 1, facts: 1 });
      expect(await b.holds()).toEqual(['people/alice.md file_drift']);
    }), 180_000);

    for (const extra of [{}, { full: true }] as const) test(`a page two files could be stays under sync.max_deletes=0${'full' in extra ? ', --full' : ''}`, () => brain(async b => {
      writeFileSync(b.at('people/former.md'), note('Former', 'Someone else.'));
      b.commit();
      await b.sync();
      rmSync(join(b.root, 'people/former.md'));
      b.commit();
      await b.sync();
      await b.attach('people/alice-example');
      const { 'people/alice-example': id } = await b.pages();
      const kept = await b.records(id!);
      const { revision } = await b.call('get_page', { slug: 'people/alice-example' });
      await b.call('put_page', { slug: 'people/alice-example', content: note('Alice Example', Array.from({ length: 30 }, (_, i) => `A rewritten line ${i}.`).join('\n')), expected_revision: revision, request_id: randomUUID() });
      await settleManagedGitEffects(b.engine);
      await b.engine.setConfig('sync.max_deletes', '0');
      b.move('people/alice-example.md', 'people/alice-smith.md');
      copyFileSync(join(b.root, 'people/alice-smith.md'), b.at('people/former.md'));
      b.commit();
      for (let i = 0; i < 3; i++) await b.sync(extra);
      expect(Object.values(await b.pages())).toContain(id!);
      await purgeDeletedPagesForCycle(b.engine, 0);
      expect(await b.records(id!)).toMatchObject({ files: kept.files, raw: kept.raw });
    }), 180_000);

    for (const committed of [true, false]) for (const what of ['a folder rule', 'a folder whose rule cannot be read', 'a source whose rules are not settled'] as const) {
      test(`a ${committed ? 'committed' : 'never committed'} page moved out of ${what} does not take its records along`, () => brain(async b => {
        const path = 'private-notes/terms';
        if (what === 'a source whose rules are not settled') {
          await ensurePolicyState(b.engine, 'default');
          await b.engine.executeRaw("INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ('default', '', 'pending')");
        } else if (what === 'a folder whose rule cannot be read') {
          mkdirSync(join(b.root, '.gbrain'), { recursive: true });
          writeFileSync(join(b.root, '.gbrain/access.yml'), 'rules:\n  - id: private\n    prefix: private-notes/\n    readable_by: nobody at all\n');
          b.commit();
          await b.sync();
        } else await proposeRevision(b.engine, 'default', [{ id: 'private', prefix: 'private-notes/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
        await b.put(path, 'Terms.');
        if (committed) { b.commit(); await b.sync(); await b.remember('The example terms are final.', path); }
        await b.attach(path);
        const { [path]: id } = await b.pages();
        b.move(`${path}.md`, 'shared/terms.md');
        b.commit();
        await b.sync();
        await b.sync();
        const { 'shared/terms': shared, [path]: kept } = await b.pages();
        expect(shared).toBeDefined();
        expect(shared).not.toBe(id!);
        expect(await b.records(shared!)).toMatchObject({ files: 0, raw: 0 });
        expect(await b.records(id!)).toMatchObject({ files: 1, raw: 1 });
        if (!committed) expect(kept).toBe(id!);
      }), 180_000);
    }

    for (const [how, change] of [
      ['moved out with an edit', b => { b.move('private-notes/terms.md', 'shared/terms.md'); appendFileSync(join(b.root, 'shared/terms.md'), '\nSigned.\n'); }],
      ['copied out while the note itself gets another id and name', b => {
        copyFileSync(join(b.root, 'private-notes/terms.md'), b.at('shared/terms.md'));
        b.move('private-notes/terms.md', 'private-notes/other.md');
        writeFileSync(join(b.root, 'private-notes/other.md'), readFileSync(join(b.root, 'private-notes/other.md'), 'utf8').replace('id: terms-1', 'id: other-2'));
      }],
    ] as Array<[string, (b: ReturnType<typeof lab>) => void]>) test(`a page a commit held since the last sync in a folder with a rule, ${how}: its records stay behind`, () => brain(async b => {
      await proposeRevision(b.engine, 'default', [{ id: 'private', prefix: 'private-notes/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
      await b.call('put_page', { slug: 'private-notes/terms', content: '---\nid: terms-1\ntitle: Terms\ntype: note\n---\nThe terms are agreed with acme-example.\n\nThey hold until the end of May.\n', request_id: randomUUID() });
      await settleManagedGitEffects(b.engine);
      await b.attach('private-notes/terms');
      b.commit();
      const { 'private-notes/terms': id } = await b.pages();
      change(b);
      b.commit();
      await b.sync();
      const { 'shared/terms': shared } = await b.pages();
      expect(shared).toBeDefined();
      expect(shared).not.toBe(id!);
      expect(await b.records(shared!)).toMatchObject({ files: 0, raw: 0 });
    }), 180_000);

    test('a page moved into a folder with a rule moves with its records', () => brain(async b => {
      await b.put('inbox/terms', 'Terms.');
      await b.attach('inbox/terms');
      await proposeRevision(b.engine, 'default', [{ id: 'private', prefix: 'private-notes/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
      const { 'inbox/terms': id } = await b.pages();
      b.move('inbox/terms.md', 'private-notes/terms.md');
      b.commit();
      await b.sync();
      expect(await b.pages()).toMatchObject({ 'private-notes/terms': id! });
      expect(await b.records(id!)).toMatchObject({ files: 1, raw: 1 });
      expect((await b.engine.executeRaw<{ rules: string[] }>('SELECT folder_rule_ids AS rules FROM pages WHERE id=$1', [id!]))[0]!.rules).toEqual(['default:private']);
    }), 180_000);

    test('a page deleted under the new name does not cost the moved page its records', () => brain(async b => {
      writeFileSync(b.at('projects/idea.md'), note('Project idea', 'A project.'));
      b.commit();
      await b.sync();
      rmSync(join(b.root, 'projects/idea.md'));
      b.commit();
      await b.sync();
      await b.put('inbox/idea', 'An idea.');
      const { 'inbox/idea': id } = await b.pages();
      await b.attach('inbox/idea');
      b.move('inbox/idea.md', 'projects/idea.md');
      b.commit();
      await b.sync();
      await b.sync();
      expect(Object.values(await b.pages())).toContain(id!);
      await purgeDeletedPagesForCycle(b.engine, 0);
      expect(await b.records(id!)).toMatchObject({ files: 1, raw: 1 });
    }), 180_000);
  });
}
