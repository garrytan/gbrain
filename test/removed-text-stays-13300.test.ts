/**
 * #13300: what a person or an agent takes out of a note leaves the brain, and the page stays writable.
 *
 * Managed brain, notes in a Git checkout the user commits (gbrain does not). Fails when: a tag removed in the file stays
 * on the page, comes back into the note, or locks the page (`source_changed`); sync calls a source up to date while the
 * page holds an agent's edit the user undid; or `edit_page` keeps a tag it was told to delete. PGLite; Postgres too when
 * DATABASE_URL is set. Writes go through the MCP dispatcher as a remote client. Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { tagsFileLost } from '../src/core/persistence/removed-tags.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const note = (tags: string[], body = 'The garden needs a new fence.') =>
  `---\ntype: note\ntitle: Garden\n${tags.length ? `tags:\n${tags.map(tag => `  - ${tag}\n`).join('')}` : ''}---\n# Garden\n\n${body}\n`;
const FACTS = 'The fence.\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Acme quoted the fence at 900 | partnership | 1.0 | private | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->';

for (const backend of testBackends()) {
  describe(`what is taken out of a note leaves the brain (${backend})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-removed-'));
    const env = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, run);
    let engine: BrainEngine, close: () => Promise<void>;

    beforeAll(() => env(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    }), 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

    async function source(files: Record<string, string>, opts: { durable?: boolean; retired?: Record<string, string>; retiredAt?: string; canonical?: boolean; dbOnly?: string; segmented?: boolean; uncommitted?: boolean; unmanaged?: boolean } = {}) {
      const id = `notes-${randomUUID().slice(0, 8)}`, root = join(home, id);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      mkdirSync(root);
      git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
      if (opts.durable) { writeFileSync(join(root, '.git/hooks/post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\nexit 0\n'); chmodSync(join(root, '.git/hooks/post-commit'), 0o755); }
      const file = (slug: string) => join(root, `${slug}.md`), read = (slug: string) => readFileSync(file(slug), 'utf8');
      const old = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', env: { ...process.env, GIT_COMMITTER_DATE: opts.retiredAt ?? '2026-01-01T00:00:00Z' } });
      if (opts.retired) {
        for (const [slug, text] of Object.entries(opts.retired)) writeFileSync(file(slug), text);
        old('add', '-A'); old('commit', '-qm', 'old notes'); old('rm', '-q', '--', '*.md'); old('commit', '-qm', 'retired');
      }
      if (opts.dbOnly) { mkdirSync(join(root, opts.dbOnly)); writeFileSync(join(root, 'gbrain.yml'), `storage:\n  db_only:\n    - ${opts.dbOnly}\n`); }
      for (const [slug, text] of Object.entries(files)) writeFileSync(file(slug), text);
      git('add', '-A'); (opts.retiredAt ? old : git)('commit', '-qm', 'notes');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, root, JSON.stringify(opts.canonical ? { canonical: 'git' } : {})]);
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ($1, $1, 'read write', $1)`, [id]);
      await registerLocalWriter(engine, 'cli');
      if (!opts.unmanaged) await claimWorktree(engine, id, root);
      await engine.setConfig('sync.include_working_tree', String(opts.uncommitted === true));
      await engine.setConfig('pages.segmented_storage', opts.segmented ? 'on' : 'off');
      if (!opts.unmanaged) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const auth = { token: 't', clientId: id, principal: { kind: 'oauth_client', id }, scopes: ['read', 'write'], sourceId: id, allowedSources: [id] };
      const call = async (tool: string, args: Record<string, unknown>, remote = true) => {
        const out = await dispatchToolCall(engine as never, tool, args, { remote, transport: remote ? 'http' : 'stdio', sourceId: id, ...(remote ? { auth } : {}), surface: 'full' } as never);
        return JSON.parse(out.content[0]!.text!) as Record<string, any>;
      };
      const revision = async (slug: string) => (await call('get_page', { slug })).revision as string;
      const written = (answer: Record<string, any>) => answer.message ?? answer.error ?? 'written';
      const sync = (full = false) => (opts.unmanaged ? performSync : performManagedSync)(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, full });
      await sync();
      return { id, root, git, file, read, call, revision, sync,
        change: async (slug: string, text: string) => { writeFileSync(file(slug), text); git('add', '-A'); git('commit', '-qm', `edit ${slug}`); expect((await sync()).status).toBe('synced'); },
        entry: async (slug: string, summary = 'Called the builder') => written(await call('add_timeline_entry', { slug, date: '2026-12-17', summary, request_id: randomUUID() })),
        append: async (slug: string, text = 'The agent says the fence is done.') => written(await call('append_page', { slug, text, request_id: randomUUID() })),
        written, tags: async (slug: string) => (await engine.getTags(slug, { sourceId: id })).sort(),
        body: async (slug: string) => (await call('get_page', { slug })).compiled_truth as string,
        held: async () => (await engine.executeRaw<{ held: string }>(`SELECT completed_keys->0->>'path' || ' ' || (completed_keys->0->>'code') AS held FROM op_checkpoints
          WHERE completed_keys->0->>'source_id'=$1 AND completed_keys->0->>'code' IS NOT NULL ORDER BY 1`, [id])).map(row => row.held) };
    }
    type Source = Awaited<ReturnType<typeof source>>;

    describe('a tag removed in the file', () => {
      const WRITES: Record<string, (s: Source, slug: string) => Promise<Record<string, any>>> = {
        put_page: async (s, slug) => s.call('put_page', { slug, expected_revision: await s.revision(slug), content: note(['house'], 'The garden needs a new gate.') }),
        edit_page: async (s, slug) => s.call('edit_page', { slug, expected_revision: await s.revision(slug), edits: [{ old_text: 'new fence', new_text: 'new gate' }] }),
        append_page: (s, slug) => s.call('append_page', { slug, text: 'Ask the builder.', request_id: randomUUID() }),
        add_timeline_entry: (s, slug) => s.call('add_timeline_entry', { slug, date: '2026-12-17', summary: 'Called the builder', request_id: randomUUID() }),
        add_tag: (s, slug) => s.call('add_tag', { slug, tag: 'garden' }),
        takes_add: (s, slug) => s.call('takes_add', { slug, claim: 'The fence holds one more winter', kind: 'take', holder: 'world', weight: 0.5 }),
      };

      test('leaves the page, and every kind of write lands without putting it back into the note', () => env(async () => {
        const names = Object.keys(WRITES), slug = (name: string) => name.replaceAll('_', '-');
        const s = await source(Object.fromEntries(names.map(name => [slug(name), note(['draft', 'house'])])));
        for (const name of names) writeFileSync(s.file(slug(name)), note(['house']));
        s.git('commit', '-qam', 'no draft any more');
        expect((await s.sync()).status).toBe('synced');
        expect(s.git('status', '--porcelain')).toBe('');
        for (const name of names) {
          expect(await s.tags(slug(name)), name).toEqual(['house']);
          expect(s.written(await WRITES[name]!(s, slug(name))), name).toBe('written');
          expect(s.read(slug(name)), name).not.toContain('draft');
          expect(s.read(slug(name)), name).not.toBe(note(['house']));
        }
      }), 180_000);

      test('a renamed tag, a removed list and removed frontmatter', () => env(async () => {
        const s = await source({ renamed: note(['draft', 'house']), list: note(['draft', 'house']), all: note(['draft']) });
        await s.change('renamed', note(['final', 'house']));
        await s.change('list', note([]));
        await s.change('all', '# Garden\n\nNo frontmatter at all.\n');
        expect(await Promise.all(['renamed', 'list', 'all'].map(s.tags))).toEqual([['final', 'house'], [], []]);
        for (const slug of ['renamed', 'list', 'all']) expect(await s.entry(slug), slug).toBe('written');
        for (const slug of ['renamed', 'list', 'all']) expect(s.read(slug), slug).not.toContain('draft');
      }), 180_000);

      test('in a note moved by the same commit', () => env(async () => {
        const body = 'The garden needs a new fence. '.repeat(20), s = await source({ before: note(['draft', 'house'], body) });
        renameSync(s.file('before'), s.file('after')); await s.change('after', note(['house'], body));
        expect(await s.tags('after')).toEqual(['house']);
        expect(await s.entry('after')).toBe('written');
        expect(s.read('after')).not.toContain('draft');
      }), 120_000);

      test('a tag an agent added and the user committed, then removed; or removed before any commit', () => env(async () => {
        const s = await source({ committed: note(['house']), never: note(['house']) });
        for (const slug of ['committed', 'never']) expect(s.written(await s.call('add_tag', { slug, tag: 'agent' }))).toBe('written');
        expect(s.read('committed')).toContain('agent');
        s.git('commit', '-qm', 'the agent tag', '--', 'committed.md'); await s.sync();
        await s.change('committed', note(['house']));
        await s.change('never', note(['house'], 'The user rewrote this.'));
        expect(await s.tags('committed')).toEqual(['house']);
        expect(await s.tags('never')).toEqual(['house']);
      }), 120_000);

      test('control: a tag the file never had stays, and the page takes writes', () => env(async () => {
        const s = await source({ enriched: note(['draft', 'house']) });
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.addTag('enriched', 'topic', { sourceId: s.id });
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await s.change('enriched', note(['house'], 'The garden has a fence.'));
        expect(await s.tags('enriched')).toEqual(['house', 'topic']);
        expect(await s.entry('enriched')).toBe('written');
        expect(s.read('enriched')).not.toContain('draft');
      }), 120_000);

      /** The state an older version left: the import of the file kept the tag the file lost. */
      async function lock(s: Source, slug: string, tag = 'draft') {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.addTag(slug, tag, { sourceId: s.id });
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys, '{0,revision}', to_jsonb(p.knowledge_revision::text)) FROM pages p
          WHERE op='sync-import-provenance' AND p.source_id=$1 AND p.slug=$2 AND completed_keys->0->>'source_id'=$1 AND (completed_keys->0->>'page_id')::bigint=p.id`, [s.id, slug]);
        // Older versions left no `file_tags`, and everything derived from the page is current.
        await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=completed_keys #- '{0,file_tags}' WHERE op='sync-import-provenance' AND completed_keys->0->>'source_id'=$1`, [s.id]);
        await engine.executeRaw(`UPDATE pages SET text_projection_revision=knowledge_revision, contextual_retrieval_mode=COALESCE(contextual_retrieval_mode,'none') WHERE source_id=$1`, [s.id]);
        expect(await s.tags(slug)).toContain(tag);
      }

      test('a page an older version locked: sync --full takes the tag out and does not touch the note', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) });
        await s.change('garden', note(['house']));
        await lock(s, 'garden');
        await s.sync(true);
        expect(await s.tags('garden')).toEqual(['house']);
        expect(s.read('garden')).toBe(note(['house']));
        expect(s.git('status', '--porcelain')).toBe('');
        expect(await s.entry('garden')).toBe('written');
        expect(s.read('garden')).not.toContain('draft');
      }), 120_000);

      test('a page an older version locked loses the tag when its note is edited again', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) });
        await s.change('garden', note(['house']));
        await lock(s, 'garden');
        await s.change('garden', note(['house'], 'The user wrote more.'));
        expect(await s.tags('garden')).toEqual(['house']);
        expect(await s.entry('garden')).toBe('written');
        expect(s.read('garden')).not.toContain('draft');
      }), 120_000);

      test('control: sync --full reads a tagged page again once, then finds it in place', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']), topic: note(['house']) });
        await lock(s, 'garden');
        await lock(s, 'topic', 'enriched');
        const imported = async () => { const run = await s.sync(true); return 'filesImported' in run ? run.filesImported : run.status; };
        const first = await imported();
        await engine.executeRaw(`UPDATE pages SET text_projection_revision=knowledge_revision WHERE source_id=$1`, [s.id]);
        expect({ first, again: await imported() }).toEqual({ first: 2, again: 0 });
        expect(await s.tags('garden')).toEqual(['draft', 'house']);
        expect(await s.tags('topic')).toEqual(['enriched', 'house']);
      }), 120_000);

      for (const [when, retiredAt] of [['', undefined], [', also when its commits are dated after the page', '2099-01-01T00:00:00Z']] as const) test(`control: a tag only an older, unrelated note at the same path had stays${when}`, () => env(async () => {
        const s = await source({ reused: note(['house']) }, { retired: { reused: note(['priority'], 'Another note.') }, ...(retiredAt ? { retiredAt } : {}) });
        await s.change('reused', note(['house'], 'Changed.'));
        await lock(s, 'reused', 'priority');
        await s.sync(true);
        expect(await s.tags('reused')).toEqual(['house', 'priority']);
      }), 120_000);

      test('control: a history that cannot be read settles nothing, so a later sync --full reads the page again', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) });
        await s.change('garden', note(['house']));
        await lock(s, 'garden');
        const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [s.id]);
        const read = async (commit: string) => tagsFileLost(engine, { sourceId: s.id, incarnation: row!.incarnation, root: s.root, path: 'garden.md', commit,
          base: (await engine.readPageSnapshot('garden', { sourceId: s.id }))!, fileTags: ['house'] });
        expect(await read('0'.repeat(39) + '1')).toEqual({ lost: [], checked: false });
        expect(await read(s.git('rev-parse', 'HEAD'))).toEqual({ lost: ['draft'], checked: true });
      }), 120_000);

      test('control: an earlier version Git does not have here settles nothing either', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) });
        await s.change('garden', note(['house']));
        await lock(s, 'garden');
        const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [s.id]);
        const oid = s.git('rev-parse', 'HEAD~1:garden.md'), object = join(s.root, '.git/objects', oid.slice(0, 2), oid.slice(2));
        const read = async () => tagsFileLost(engine, { sourceId: s.id, incarnation: row!.incarnation, root: s.root, path: 'garden.md', commit: s.git('rev-parse', 'HEAD'),
          base: (await engine.readPageSnapshot('garden', { sourceId: s.id }))!, fileTags: ['house'] });
        renameSync(object, `${object}.away`);
        expect(await read()).toEqual({ lost: [], checked: false });
        renameSync(`${object}.away`, object);
        expect(await read()).toEqual({ lost: ['draft'], checked: true });
      }), 120_000);

      for (const unmanaged of [false, true]) describe(`in a source that syncs uncommitted files${unmanaged ? ', without managed persistence' : ''}`, () => {
        const TEXT = 'The garden needs a new fence and a gate.';
        const edited = async (files: Record<string, string>) => {
          const s = await source(files, { uncommitted: true, unmanaged });
          return { ...s, put: (slug: string, text: string) => writeFileSync(s.file(slug), text), commit: () => { s.git('add', '-A'); s.git('commit', '-qm', 'my edits'); } };
        };

        /** On Postgres a page write needs a source with a canonical owner, so in an unmanaged one it is refused and changes nothing. */
        const write = async (s: Source) => {
          const [file, refused] = [s.read('garden'), unmanaged && backend === 'postgres'];
          expect(await s.entry('garden')).toBe(refused ? 'This source has no designated canonical owner.' : 'written');
          if (refused) expect(s.read('garden')).toBe(file); else expect(s.read('garden')).toContain('Called the builder');
        };

        for (const [order, first] of [['a sync, then the commit', false], ['the commit, then a sync', true]] as const) test(`a tag removed after an uncommitted edit was synced (${order})`, () => env(async () => {
          const s = await edited({ garden: note(['draft', 'house']) });
          s.put('garden', note(['draft', 'house'], TEXT)); await s.sync();
          s.put('garden', note(['house'], TEXT));
          if (first) s.commit();
          await s.sync();
          expect(await s.tags('garden')).toEqual(['house']);
          if (!first) { s.commit(); await s.sync(); }
          await write(s);
          expect(await s.tags('garden')).toEqual(['house']);
          expect(s.read('garden')).not.toContain('draft');
        }), 120_000);

        test('a tag that was never committed', () => env(async () => {
          const s = await edited({ garden: note(['house']) });
          s.put('garden', note(['draft', 'house'], TEXT)); await s.sync();
          expect(await s.tags('garden')).toEqual(['draft', 'house']);
          s.put('garden', note(['house'], TEXT)); await s.sync();
          expect(await s.tags('garden')).toEqual(['house']);
          s.commit(); await s.sync();
          await write(s);
          expect(s.read('garden')).not.toContain('draft');
        }), 120_000);

        test('control: an added tag, a new title and a new type reach the page and stay in the note', () => env(async () => {
          const s = await edited({ garden: note(['house']) });
          s.put('garden', note(['house'], TEXT)); await s.sync();
          const mine = note(['house', 'summer'], TEXT).replace('title: Garden', 'title: Back garden').replace('type: note', 'type: project');
          s.put('garden', mine); await s.sync(); s.commit(); await s.sync();
          await write(s);
          const page = (await engine.getPage('garden', { sourceId: s.id }))!;
          expect({ title: page.title, type: page.type, tags: await s.tags('garden') }).toEqual({ title: 'Back garden', type: 'project', tags: ['house', 'summer'] });
          for (const line of ['title: Back garden', 'type: project', 'summer']) expect(s.read('garden')).toContain(line);
        }), 120_000);

        test('control: a tag only the page has stays', () => env(async () => {
          const s = await edited({ garden: note(['draft', 'house']) });
          if (!unmanaged) await lock(s, 'garden', 'enriched');
          s.put('garden', note(['draft', 'house'], TEXT)); await s.sync();
          s.put('garden', note(['house'], TEXT)); await s.sync();
          expect(await s.tags('garden')).toEqual(unmanaged ? ['house'] : ['enriched', 'house']);
        }), 120_000);
      });

      test('a page an older version locked takes a write before any sync', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) });
        await s.change('garden', note(['house']));
        await lock(s, 'garden');
        expect(await s.entry('garden')).toBe('written');
      }), 120_000);

      test('control: in a checkout gbrain commits, the page and its file keep agreeing', () => env(async () => {
        const s = await source({ garden: note(['draft', 'house']) }, { durable: true });
        await s.change('garden', note(['house']));
        expect(await s.entry('garden')).toBe('written');
      }), 120_000);
    });

    test('a facts table sync normalized at import does not lock its page', () => env(async () => {
      const s = await source({ facts: note(['house'], FACTS) });
      expect(s.read('facts')).toBe(note(['house'], FACTS));
      expect(await s.entry('facts')).toBe('written');
      expect(s.read('facts')).toContain('Acme quoted the fence at 900');
    }), 120_000);

    test('control: an edit no sync imported is still refused and kept', () => env(async () => {
      const s = await source({ edited: note(['draft', 'house']), committed: note(['draft', 'house']), back: note(['draft', 'house'], FACTS) });
      for (const slug of ['edited', 'committed']) appendFileSync(s.file(slug), '\nAsk for a second quote.\n');
      s.git('commit', '-qm', 'second quote', '--', 'committed.md');
      const imported = s.read('back');
      expect(await s.entry('back')).toBe('written');
      writeFileSync(s.file('back'), imported);
      for (const slug of ['edited', 'committed', 'back']) {
        expect((await s.call('add_timeline_entry', { slug, date: '2026-12-18', summary: 'Another call', request_id: randomUUID() })).code, slug).toBe('source_changed');
      }
      for (const slug of ['edited', 'committed']) expect(s.read(slug)).toContain('Ask for a second quote.');
      expect(s.read('back')).toBe(imported);
    }), 120_000);

    const REMINDER = 'title: Garden  # Call the contractor before Friday';
    const addEntry = async (s: Source, slug: string) => (await s.call('add_timeline_entry', { slug, date: '2026-12-18', summary: 'Another call', request_id: randomUUID() })).code;

    test('control: a write does not replace text that Git does not hold, also when sync imported the file', () => env(async () => {
      const s = await source({ facts: note(['house']), tag: note(['house']) });
      const workingTree = () => performManagedSync(engine, { sourceId: s.id, noPull: true, noEmbed: true, noExtract: true, workingTree: true, full: true });
      writeFileSync(s.file('facts'), note(['house'], FACTS).replace('title: Garden', REMINDER));
      writeFileSync(s.file('tag'), note(['house', 'temporary']));
      await workingTree();
      writeFileSync(s.file('tag'), note(['house']).replace('title: Garden', REMINDER));
      await workingTree();
      for (const slug of ['facts', 'tag']) {
        const file = s.read(slug);
        expect(await addEntry(s, slug), slug).toBe('source_changed');
        expect(s.read(slug), slug).toBe(file);
      }
    }), 120_000);

    describe('a comment in the frontmatter of a note', () => {
      const append = async (s: Source, slug: string) => s.written(await s.call('append_page', { slug, text: 'Ask the builder.', request_id: randomUUID() }));
      const COMMENTS: Record<string, string> = {
        'beside a value and on its own line': note(['house']).replace('title: Garden', `# Mine, do not sort\n${REMINDER}`),
        'after blank lines at the top': `\n\n${note(['house']).replace('title: Garden', REMINDER)}`,
        'after a byte order mark and a blank line': `\uFEFF\n${note(['house']).replace('title: Garden', REMINDER)}`,
        'after a blank line, a byte order mark and an odd space': `\n\uFEFF\n\u00A0\n${note(['house']).replace('title: Garden', REMINDER)}`,
        'after an odd space and very many blank lines': `\n\u00A0\n${'\n'.repeat(1_800_000)}${note(['house']).replace('title: Garden', REMINDER)}`,
        'in a block over 1 MiB': note(['house']).replace('title: Garden', `${REMINDER}\n# ${'p'.repeat(1024 * 1024)}`),
        'in a block opened with ---yaml': note(['house']).replace('---', '---yaml').replace('title: Garden', REMINDER),
        'right after a quote': note(['house']).replace('title: Garden', `title: "Garden"${REMINDER.slice(REMINDER.indexOf('#'))}`),
        'right after a list': note([]).replace('title: Garden', `title: Garden\ntags: [house]${REMINDER.slice(REMINDER.indexOf('#'))}`),
        'inside a list, right after a comma': note([]).replace('title: Garden', `title: Garden\ntags: [house,${REMINDER.slice(REMINDER.indexOf('#'))}\n  ]`),
        'inside a list, right after its bracket': note([]).replace('title: Garden', `title: Garden\ntags: [${REMINDER.slice(REMINDER.indexOf('#'))}\n  house]`),
        'right after a type': note(['house']).replace('title: Garden', `title: Garden\nplan: !<tag:yaml.org,2002:str>${REMINDER.slice(REMINDER.indexOf('#'))}`),
        'after a value that ends in an odd space': note(['house']).replace('title: Garden', `title: Garden\nplan: lawn\u00A0${REMINDER.slice(REMINDER.indexOf('  #'))}`),
        'between old Mac line ends': note(['house']).replace('title: Garden', `title: Garden\nplan: lawn\r${REMINDER.slice(REMINDER.indexOf('#'))}\rsize: small`),
        'beside a tag written as one word': note([]).replace('title: Garden', 'title: Garden\ntags: house  # Call the contractor before Friday'),
        'beside tags in an order of their own': note([]).replace('title: Garden', 'title: Garden\ntags:\n- zebra  # Call the contractor before Friday\n- house'),
      };
      const NEVER = /has a comment in its frontmatter that was never committed/;
      const refused = async (s: Source, slug: string) => {
        const file = s.read(slug), answer = await s.call('append_page', { slug, text: 'Ask the builder.', request_id: randomUUID() });
        expect({ code: answer.code, kept: s.read(slug) === file }, slug).toEqual({ code: 'source_changed', kept: true });
        expect(answer.message, slug).toMatch(NEVER);
      };
      for (const [where, text] of Object.entries(COMMENTS)) test(`${where} refuses a write until it is committed`, () => env(async () => {
        const s = await source({ garden: text.replace(/(?:  )?# Call[^\r\n]*|# (?:Mine|ppp).*\n/g, '') });
        writeFileSync(s.file('garden'), text);
        await refused(s, 'garden');
        s.git('commit', '-qam', 'my comment'); await s.sync();
        expect(await append(s, 'garden')).toBe('written');
        expect(s.read('garden')).toContain('Ask the builder.');
      }), 120_000);

      test('is not in a committed version with frontmatter gbrain does not read', () => env(async () => {
        const s = await source({ garden: note(['house']) }, { uncommitted: true });
        writeFileSync(s.file('garden'), note(['house']).replace('---', '---toml')); s.git('commit', '-qam', 'toml');
        writeFileSync(s.file('garden'), note(['house']).replace('title: Garden', REMINDER)); await s.sync();
        await refused(s, 'garden');
      }), 120_000);

      test('that a Git filter leaves out of the commit is not held by Git', () => env(async () => {
        const s = await source({ garden: note(['house']) });
        writeFileSync(join(s.root, '.gitattributes'), 'garden.md filter=localnotes\n'); s.git('config', 'filter.localnotes.clean', "grep -v '^# LOCAL:'");
        writeFileSync(s.file('garden'), note(['house']).replace('title: Garden', '# LOCAL: Call the contractor\ntitle: Garden'));
        expect(s.git('hash-object', '--', 'garden.md')).toBe(s.git('rev-parse', 'HEAD:garden.md'));
        await refused(s, 'garden');
      }), 120_000);

      test('counts each time it stands there, and a # inside a value is none', () => env(async () => {
        const twice = note(['house']).replace('title: Garden', 'title: Garden  # todo'), text = "title: 'Garden #1'\ncodes: [c, c#]\nplan: |\n  # Fence\n\n  # Gate";
        const s = await source({ twice, value: note(['house']).replace('title: Garden', text) });
        writeFileSync(s.file('twice'), twice.replace('  - house', '  - house  # todo'));
        await refused(s, 'twice');
        writeFileSync(s.file('value'), note(['house']).replace('title: Garden', text.replaceAll("'", '"')));
        expect(await append(s, 'value')).toBe('written');
      }), 120_000);

      test('refuses a write to a page over 1 MiB too', () => env(async () => {
        const text = note(['house'], 'The garden needs a new fence.\n\n'.repeat(38_000)), s = await source({ garden: text }, { segmented: true });
        expect((await engine.readPageSnapshot('garden', { sourceId: s.id }))!.page.body_storage).toBe('segmented');
        writeFileSync(s.file('garden'), text.replace('title: Garden', REMINDER));
        await refused(s, 'garden');
        s.git('commit', '-qam', 'my comment'); await s.sync();
        expect(s.written(await s.call('add_tag', { slug: 'garden', tag: 'garden' }))).toBe('written');
        expect(await s.tags('garden')).toEqual(['garden', 'house']);
      }), 120_000);

      test('does not keep text that a write takes out of the frontmatter', () => env(async () => {
        const kept = note(['house']).replace('title: Garden', 'title: Garden  # keep me'), s = await source({ garden: kept.replace('tags:', 'plan: |\n  Line one.\n\n  # Old gate\ntags:') });
        expect(s.written(await s.call('put_page', { slug: 'garden', expected_revision: await s.revision('garden'), content: note(['house'], 'New text.') }))).toBe('written');
        expect(s.read('garden')).toContain('New text.');
        expect(s.read('garden')).not.toContain('Old gate');
      }), 120_000);

      test('does not keep a wrong slug line in the file', () => env(async () => {
        const s = await source({ garden: note(['house']) });
        writeFileSync(s.file('garden'), note(['house']).replace('title: Garden', 'title: Garden  # keep me\nslug: wrong-slug')); s.git('commit', '-qam', 'slug');
        expect(await append(s, 'garden')).toBe('written');
        expect(s.read('garden')).not.toContain('wrong-slug');
      }), 120_000);

      test("does not keep an agent's tag the user took out on the page", () => env(async () => {
        const text = note(['house']).replace('title: Garden', REMINDER), s = await source({ garden: text }, { uncommitted: true });
        expect(s.written(await s.call('add_tag', { slug: 'garden', tag: 'agent' }))).toBe('written'); await s.sync();
        expect(s.read('garden')).toContain('  - agent');
        writeFileSync(s.file('garden'), s.read('garden').replace(/ +- agent\n/, '').replace('new fence', 'new gate')); await s.sync();
        expect(await s.tags('garden')).toEqual(['house']);
        s.git('commit', '-qam', 'my edits'); await s.sync();
        expect(await s.entry('garden')).toBe('written');
        expect(s.read('garden')).not.toContain('  - agent');
      }), 120_000);
    });

    for (const declared of [true, false]) test(`control: what a storage.db_only import kept out of the file is not written into it${declared ? '' : ', also once the folder is no longer declared'}`, () => env(async () => {
      const s = await source({ taken: note(['house']), labeled: note(['house']) }, { durable: true });
      const settled = async () => { for (let i = 0; i < 100 && (await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='git' AND state IN ('queued','running')")).length; i++) await Bun.sleep(100); };
      expect(s.written(await s.call('takes_add', { slug: 'taken', claim: 'A private bet', kind: 'bet', holder: 'brain', weight: 0.9 }, false))).toBe('written');
      await s.change('labeled', note(['house']).replace('type: note', 'type: note\nvisibility: private'));
      await settled();
      mkdirSync(join(s.root, 'atoms'));
      for (const slug of ['taken', 'labeled']) renameSync(s.file(slug), s.file(`atoms/${slug}`));
      writeFileSync(join(s.root, 'gbrain.yml'), 'storage:\n  db_only:\n    - atoms/\n');
      s.git('add', '-A'); s.git('commit', '-qm', 'move'); await s.sync();
      const files = { 'atoms/taken': note(['house'], 'Changed in Git.'), 'atoms/labeled': note(['house'], 'Changed in Git too.') };
      for (const [slug, text] of Object.entries(files)) writeFileSync(s.file(slug), text);
      s.git('add', '-A'); s.git('commit', '-qm', 'edit'); await s.sync();
      expect((await engine.readPageSnapshot('atoms/taken', { sourceId: s.id }))!.page.compiled_truth).toContain('A private bet');
      expect((await engine.readPageSnapshot('atoms/labeled', { sourceId: s.id }))!.page.frontmatter).toMatchObject({ visibility: 'private' });
      if (!declared) { s.git('rm', '-q', 'gbrain.yml'); s.git('commit', '-qm', 'no database-only folder'); }
      for (const [slug, text] of Object.entries(files).filter(([slug]) => !declared || slug === 'atoms/taken')) {
        const out = await s.call('add_timeline_entry', { slug, date: '2026-12-17', summary: 'Called the builder', request_id: randomUUID() }, false);
        await settled();
        expect({ slug, file: s.read(slug), code: out.code }).toEqual({ slug, file: text, code: 'source_changed' });
      }
    }), 120_000);

    test("control: a write does not undo a restore of the note over an agent's committed edit", () => env(async () => {
      const mine = note(['house'], 'I still need this line.'), s = await source({ local: mine, committed: mine });
      for (const slug of ['local', 'committed']) {
        await s.call('edit_page', { slug, expected_revision: await s.revision(slug), edits: [{ old_text: 'I still need this line.', new_text: 'The agent wrote this.' }] });
      }
      s.git('commit', '-qam', 'agent edits'); await s.sync();
      s.git('restore', '--source=HEAD~1', '--', 'local.md', 'committed.md');
      s.git('commit', '-qm', 'my line again', '--', 'committed.md');
      for (const slug of ['local', 'committed']) {
        expect(await addEntry(s, slug), slug).toBe('source_changed');
        expect(s.read(slug), slug).toBe(mine);
      }
    }), 120_000);

    test('control: nor over a revert committed to a git-canonical source, and it does not delete that file', () => env(async () => {
      const text = note(['house']), s = await source({ written: text, deleted: text }, { durable: true, canonical: true });
      for (const slug of ['written', 'deleted']) expect(await s.append(slug)).toBe('written');
      expect((await s.sync()).status).toBe('synced');
      for (const slug of ['written', 'deleted']) writeFileSync(s.file(slug), text);
      s.git('commit', '-qam', 'undo both'); const head = s.git('rev-parse', 'HEAD');
      const answers = [await s.call('add_timeline_entry', { slug: 'written', date: '2026-12-17', summary: 'Called the builder', request_id: randomUUID() }),
        await s.call('delete_page', { slug: 'deleted', expected_revision: await s.revision('deleted') })];
      expect(answers.map(answer => answer.code)).toEqual(['source_changed', 'source_changed']);
      expect([s.read('written'), s.read('deleted'), s.git('rev-parse', 'HEAD')]).toEqual([text, text, head]);
    }), 120_000);

    test('control: a note committed after a sync imported it uncommitted takes writes', () => env(async () => {
      const s = await source({ later: note(['house']), tag: note(['draft', 'house']) });
      writeFileSync(s.file('later'), note(['house'], FACTS)); writeFileSync(s.file('tag'), note(['house']));
      await performManagedSync(engine, { sourceId: s.id, noPull: true, noEmbed: true, noExtract: true, workingTree: true, full: true });
      s.git('commit', '-qam', 'keep them');
      for (const slug of ['later', 'tag']) expect(await s.entry(slug), slug).toBe('written');
    }), 120_000);

    test('a tag removed from a note over 1 MiB leaves its page, which takes writes', () => env(async () => {
      const big = (tags: string[]) => note(tags, 'A line about the fence.\n'.repeat(60_000));
      const s = await source({ big: big(['draft', 'house']) }, { segmented: true });
      await s.change('big', big(['house']));
      expect(await s.tags('big')).toEqual(['house']);
      expect(s.written(await s.call('add_tag', { slug: 'big', tag: 'garden' }))).toBe('written');
      expect(s.read('big')).not.toContain('draft');
    }), 120_000);

    test('control: a tag added to a page over 1 MiB puts no privacy label a storage.db_only import kept back into its file', () => env(async () => {
      const big = (label: string) => `---\ntype: note\ntitle: Garden\n${label}tags:\n  - house\n---\n# Garden\n\n${'A line about the fence.\n'.repeat(60_000)}`;
      const s = await source({ 'atoms/big': big('visibility: private\n') }, { durable: true, dbOnly: 'atoms/', segmented: true });
      expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE source_id=$1', [s.id])).toEqual([{ body_storage: 'segmented' }]);
      const open = big('source: garden\n'); await s.change('atoms/big', open);
      s.git('rm', '-q', 'gbrain.yml'); s.git('commit', '-qm', 'no database-only folder');
      expect((await s.call('add_tag', { slug: 'atoms/big', tag: 'reviewed' }, false)).code).toBe('source_changed');
      expect(s.read('atoms/big') === open).toBe(true);
    }), 120_000);

    describe("an agent's edit the user undid in the file", () => {
      const settle = async (s: Source) => { for (let i = 0; i < 25 && !(await s.held()).length; i++) { await s.sync(); await Bun.sleep(200); } };

      test('sync names the page instead of answering up to date, and taking the file removes the text', () => env(async () => {
        const s = await source({ restored: note(['house']), line: note(['house']), waiting: note(['house']) });
        for (const slug of ['restored', 'line', 'waiting']) expect(await s.append(slug)).toBe('written');
        s.git('restore', 'restored.md');
        writeFileSync(s.file('line'), note(['house']));
        expect(s.git('status', '--porcelain')).toBe('M waiting.md');
        await settle(s);
        expect(await s.held()).toEqual(['line.md file_drift', 'restored.md file_drift']);
        expect(await s.body('restored')).toContain('The agent says');
        const takeFile = async (expectHash?: string) => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
          (await repairRunner(engine, { apply: expectHash !== undefined, logger: { info() {}, warn() {}, error() {} } })).run('file-drift', await resolveRepairScope(engine, s.id),
            { explicit: true, sourceFlag: s.id, prefer: 'file', slugs: ['restored'], ...(expectHash ? { expect: expectHash } : {}) }));
        expect((await takeFile((await takeFile()).preview_hash!)).outcomes).toEqual({ repaired: 1 });
        expect(await s.body('restored')).not.toContain('The agent says');
        expect(await s.body('line')).toContain('The agent says');
        expect(s.read('restored')).toBe(note(['house']));
      }), 120_000);

      test('sync also names it when it had already seen the edit before the user undid it', () => env(async () => {
        const s = await source({ restored: note(['house']) });
        expect(await s.append('restored')).toBe('written');
        for (let i = 0; i < 4; i++) { await s.sync(); await Bun.sleep(200); }
        expect({ status: (await s.sync()).status, held: await s.held() }).toEqual({ status: 'up_to_date', held: [] });
        s.git('restore', 'restored.md');
        await settle(s);
        expect(await s.held()).toEqual(['restored.md file_drift']);
      }), 120_000);

      test('sync also names it when the user undid it together with an edit of their own that sync had already seen', () => env(async () => {
        const s = await source({ restored: note(['house']) });
        expect(await s.append('restored')).toBe('written');
        for (let i = 0; i < 4; i++) { await s.sync(); await Bun.sleep(200); }
        appendFileSync(s.file('restored'), 'A line of my own.\n');
        for (let i = 0; i < 4; i++) { await s.sync(); await Bun.sleep(200); }
        expect({ status: (await s.sync()).status, held: await s.held() }).toEqual({ status: 'up_to_date', held: [] });
        s.git('restore', 'restored.md');
        await settle(s);
        expect(await s.held()).toEqual(['restored.md file_drift']);
      }), 120_000);

      test('control: an edit still in the file, committed or not, is not held', () => env(async () => {
        const s = await source({ waiting: note(['house']), committed: note(['house']) });
        for (const slug of ['waiting', 'committed']) expect(await s.append(slug)).toBe('written');
        await s.sync();
        s.git('commit', '-qm', 'the edit', '--', 'committed.md');
        for (let i = 0; i < 4; i++) { await s.sync(); await Bun.sleep(200); }
        expect(await s.held()).toEqual([]);
        expect(await s.body('committed')).toContain('The agent says');
        expect(await s.body('waiting')).toContain('The agent says');
      }), 120_000);
    });

    describe('edit_page that deletes a tag', () => {
      const edit = async (s: Source, slug: string, old_text: string, new_text: string) =>
        s.call('edit_page', { slug, expected_revision: await s.revision(slug), edits: [{ old_text, new_text }] });

      test('removes, renames and clears tags on the page and in its file', () => env(async () => {
        const s = await source({ one: note(['draft', 'house']), renamed: note(['draft', 'house']), all: note(['draft', 'house']) });
        expect(await edit(s, 'one', '  - draft\n', '')).toMatchObject({ status: 'created_or_updated', noop: false });
        await edit(s, 'renamed', '  - draft\n', '  - final\n');
        await edit(s, 'all', 'tags:\n  - draft\n  - house\n', '');
        expect(await Promise.all(['one', 'renamed', 'all'].map(s.tags))).toEqual([['house'], ['final', 'house'], []]);
        for (const slug of ['one', 'renamed', 'all']) expect(s.read(slug), slug).not.toContain('draft');
      }), 120_000);

      test('control: an edit of the text, an added tag and put_page keep every tag', () => env(async () => {
        const s = await source({ text: note(['draft', 'house']), added: note(['draft', 'house']), put: note(['draft', 'house']) });
        await edit(s, 'text', 'new fence', 'new gate');
        await edit(s, 'added', '  - house\n', '  - house\n  - spring\n');
        await s.call('put_page', { slug: 'put', expected_revision: await s.revision('put'), content: note(['house'], 'The garden needs a new gate.') });
        expect(await Promise.all(['text', 'added', 'put'].map(s.tags))).toEqual([['draft', 'house'], ['draft', 'house', 'spring'], ['draft', 'house']]);
      }), 120_000);
    });
  });
}
