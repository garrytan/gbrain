/**
 * A receipt ties a page to a Git revision only when that revision's file carries the page's current text, and a deletion
 * never: nothing yet shows that every copy of a deleted page is gone. Pages here are imported by sync and changed by the page writer, on a checkout
 * where gbrain does not commit for the owner.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { reembedPageWithContextualRetrieval } from '../src/core/contextual-retrieval-service.ts';
import { healOversizedPageChunks } from '../src/core/embed-oversize-heal.ts';
import { runSchemaTransition } from '../src/core/embedding-migration.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { reconcileContextualEmbeddingInputs } from '../src/core/page-state/contextual-proof.ts';
import { drainProjections, installPageEmbeddings, readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { replayRevisionEffects } from '../src/core/receipts/replay-plan.ts';
import { buildReceiptWithPages, buildRevisionReceipt } from '../src/core/receipts/sql-adapter.ts';
import type { RevisionReceiptRequest } from '../src/core/receipts/types.ts';
import { provesWholeSource } from '../src/core/receipts/verdict.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root: string, path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const commit = (root: string) => {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'notes', '--allow-empty');
};
/** What the receipt says beside its fields whenever it compared files. */
const COMPARED = 'Markdown files were compared with their pages by text, title and stored details, and images by their bytes. A pass does not mean that a Markdown file has the same bytes: its formatting may differ.';
/** Runs with `model` as the configured embedding model. */
const withModel = async (model: string, dims: number, run: () => Promise<void>) => {
  configureGateway({ embedding_model: model, embedding_dimensions: dims, env: {} });
  try {
    await run();
  } finally {
    resetGateway();
  }
};
const note = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;
const PLAIN = { 'notes/kept.md': note('Kept', 'The kept body.'), 'notes/plan.md': note('Plan', 'The first plan.') };

for (const backend of testBackends()) {
  describe(`[${backend}] a receipt compares the page with the file at the revision`, () => {
    const brain = (files: Record<string, string | Buffer>, run: (b: { engine: BrainEngine; ctx: OperationContext; root: string }) => Promise<void>, sourceDir?: string, prepare?: (b: { engine: BrainEngine }) => Promise<void>) =>
      managedBrain(
        async (b) => {
          // The helper adds the source before it turns managed writing on; one added afterwards is the ordinary case here.
          await direct(b.engine, `UPDATE sources SET created_at = clock_timestamp() WHERE id = 'default'`);
          await sync(b.engine);
          await run(b);
        },
        {
          databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined,
          sourceDir,
          setup: async ({ engine, root }) => {
            await prepare?.({ engine });
            git(root, 'init', '-q');
            for (const [path, content] of Object.entries(files)) write(root, path, content);
            commit(root);
          },
        },
      );
    const sync = async (engine: BrainEngine) => {
      const { status } = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
      expect(['first_sync', 'synced', 'up_to_date']).toContain(status);
    };
    const receipt = (engine: BrainEngine, paths?: string[], over: Partial<RevisionReceiptRequest> = {}) =>
      buildRevisionReceipt(engine, { source_id: 'default', paths, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false }, ...over });
    const summary = async (engine: BrainEngine, paths?: string[], over?: Partial<RevisionReceiptRequest>) => {
      const r = await receipt(engine, paths, over);
      return { verdict: r.verdict, git: [r.effects.git.state, r.effects.git.error_code], paths: r.paths.map((p) => [p.path, p.status, p.revision_matched, p.reason_code]) };
    };
    /** A row change no writer makes: the managed brain accepts it only with the coordinator's marker. */
    const direct = (engine: BrainEngine, sql: string, params: unknown[] = []) =>
      engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol', '2', true), set_config('gbrain.write_sources', '["default"]', true), set_config('gbrain.topology_change', 'on', true)`);
        await tx.executeRaw(sql, params);
      });
    /** Stores vectors for notes/plan as an embed run does, in whichever column the settings name. */
    const storeVectors = async (engine: BrainEngine, model: string, dims: number, value = 1) => {
      await withModel(model, dims, async () => {
        const prepared = (await readProjectionSnapshot(engine, 'notes/plan', 'default'))!;
        const embedding = new Float32Array(dims).fill(value);
        const { complete } = await installPageEmbeddings(engine, prepared, prepared.chunks.map(({ chunk_index, chunk_text, chunk_source }) => ({ chunk_index, chunk_text, chunk_source, model, embedding })), `${model}:${dims}`);
        expect(complete).toBe(true);
      });
    };
    /** Moves the vectors to a new table layout in which nothing shows that other columns existed, as a restore from a dump does. */
    const restoreLayout = async (engine: BrainEngine, dims: number) => {
      await engine.executeRaw(`ALTER TABLE content_chunks RENAME COLUMN embedding TO embedding_old`);
      await engine.executeRaw(`ALTER TABLE content_chunks ADD COLUMN embedding vector(${dims})`);
      await direct(engine, `UPDATE content_chunks SET embedding = embedding_old`);
      await engine.executeRaw(`ALTER TABLE content_chunks DROP COLUMN embedding_old`);
    };
    const settle = async (engine: BrainEngine) => {
      await settleManagedGitEffects(engine);
      await direct(engine, `DELETE FROM persistence_effects WHERE kind IN ('embedding', 'links', 'facts-backstop') AND state <> 'committed'`);
    };
    const mutate = async ({ engine, ctx }: { engine: BrainEngine; ctx: OperationContext }, slug: string, change: { content: string } | { purge: boolean }) => {
      const before = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
      const params = { slug, request_id: randomUUID(), expected_revision: before!.revision, ...('content' in change ? change : change.purge ? { purge: true } : {}) };
      const out = await submitPageMutation(ctx, { operation: 'content' in change ? 'put_page' : 'delete_page', params, waitMs: 30_000 });
      expect(out.state).toBe('committed');
      await settle(engine);
    };

    test('text edited after the commit is refused until it is committed and synced, and Git says the commit was skipped', () =>
      brain(PLAIN, async (b) => {
        const { engine, root } = b;
        expect(await summary(engine)).toEqual({ verdict: 'pass', git: ['complete', null], paths: [['notes/kept.md', 'indexed', true, null], ['notes/plan.md', 'indexed', true, null]] });
        await mutate(b, 'notes/plan', { content: note('Plan', 'The second plan.') });
        const edited = { verdict: 'incomplete' as const, git: ['failed', 'durability_not_enabled'] };
        expect(await summary(engine, ['notes/plan.md'])).toEqual({ ...edited, paths: [['notes/plan.md', 'indexed', false, 'text_not_in_revision']] });
        expect(await summary(engine)).toMatchObject(edited);
        const whole = await receipt(engine);
        expect([whole.effects.git.applied_version, whole.checkpoint_coverage.complete]).toEqual([null, false]);
        expect((await summary(engine, ['notes/kept.md'])).verdict).toBe('pass');

        const old = (await receipt(engine)).resolved_revision!;
        commit(root);
        expect((await summary(engine)).verdict).toBe('incomplete');
        await sync(engine);
        await settle(engine);
        expect(await summary(engine)).toEqual({ verdict: 'pass', git: ['complete', null], paths: [['notes/kept.md', 'indexed', true, null], ['notes/plan.md', 'indexed', true, null]] });
        expect(await summary(engine, ['notes/plan.md'], { revision: old })).toEqual({ verdict: 'incomplete', git: ['pending', 'revision_not_head'], paths: [['notes/plan.md', 'indexed', false, 'revision_not_head']] });
      }), 120_000);

    test('only the commit answers for the revision: not the file on disk, which must match too, and not a page whose body matches but whose stored details do not', () =>
      brain(PLAIN, async (b) => {
        write(b.root, 'notes/plan.md', note('Plan', 'Edited on disk only.'));
        expect(await summary(b.engine)).toEqual({ verdict: 'incomplete', git: ['complete', null], paths: [['notes/kept.md', 'indexed', true, null], ['notes/plan.md', 'indexed', true, 'text_not_in_file']] });
        write(b.root, 'notes/plan.md', PLAIN['notes/plan.md']);
        expect((await summary(b.engine)).verdict).toBe('pass');
        await mutate(b, 'notes/plan', { content: note('Plan', 'The second plan.') });
        await mutate(b, 'notes/plan', { content: PLAIN['notes/plan.md'] });
        const [page] = await b.engine.executeRaw<{ compiled_truth: string }>(`SELECT compiled_truth FROM pages WHERE slug = 'notes/plan'`);
        expect(page!.compiled_truth).toBe('The first plan.');
        expect((await summary(b.engine, ['notes/plan.md'])).paths).toEqual([['notes/plan.md', 'indexed', false, 'text_not_in_revision']]);
      }), 120_000);

    for (const purge of [false, true]) {
      test(`a page ${purge ? 'purged' : 'deleted'} before the removal is committed is refused while the revision holds its file`, () =>
        brain({ ...PLAIN, 'notes/Old Plan.md': note('Old plan', 'The withdrawn plan.') }, async (b) => {
          const { engine, root } = b;
          await mutate(b, 'notes/old-plan', { purge });
          await engine.executeRaw(`DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE deleted_at IS NOT NULL)`);
          await engine.executeRaw(`DELETE FROM raw_data WHERE page_id IN (SELECT id FROM pages WHERE deleted_at IS NOT NULL)`);
          const named = purge ? 'notes/old-plan' : 'notes/Old Plan.md';
          expect(await summary(engine, [named])).toEqual({ verdict: 'incomplete', git: ['failed', 'durability_not_enabled'], paths: [[named, 'deleted', false, 'file_still_in_revision']] });
          const whole = await summary(engine);
          expect(whole).toMatchObject({ verdict: 'incomplete', git: ['failed', 'durability_not_enabled'] });
          expect(whole.paths).toContainEqual(['notes/Old Plan.md', 'deleted', false, 'file_still_in_revision']);

          commit(root);
          await sync(engine);
          await settle(engine);
          expect(await summary(engine, [named])).toEqual({ verdict: 'incomplete', git: ['complete', null], paths: [[named, 'deleted', !purge, purge ? 'purged_not_verified' : 'deleted_not_verified']] });
          expect((await receipt(engine, [named])).paths[0]!.deletion_proof).toMatchObject({ kind: purge ? 'physical_purge' : 'tombstone', verified_absent: false });
          expect((await summary(engine)).verdict).toBe('incomplete');
        }), 120_000);
    }

    test('a purged page is recognised in the file it left, and a deleted page at a path another page took over', () =>
      brain({ ...PLAIN, 'party.md': note('Party', 'The party plan.') }, async (b) => {
        const { engine } = b;
        await direct(engine, `DELETE FROM pages WHERE slug = 'party'`);
        for (const slug of ['party', 'other']) await direct(engine, `INSERT INTO page_purges (source_id, slug, content_hash) VALUES ('default', $1, $1)`, [slug]);
        expect((await summary(engine, ['party', 'other'])).paths).toEqual([['party', 'deleted', false, 'file_still_in_revision'], ['other', 'deleted', false, 'purged_not_verified']]);
        await direct(engine, `DELETE FROM page_purges`);
        await mutate(b, 'notes/plan', { purge: false });
        await direct(engine, `DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE deleted_at IS NOT NULL)`);
        await direct(engine, `UPDATE pages SET source_path = 'notes/plan.md' WHERE slug = 'notes/kept'`);
        const listed = (await receipt(engine)).paths.map((p) => [p.status, p.reason_code]);
        expect(listed).toContainEqual(['indexed', 'text_not_in_revision']);
        expect(listed).toContainEqual(['deleted', 'file_still_in_revision']);
      }), 120_000);

    test('a source that moves to a new commit while the receipt is being built is read at the new one', () =>
      brain(PLAIN, async (b) => {
        const { engine, root } = b;
        await mutate(b, 'notes/plan', { content: note('Plan', 'The second plan.') });
        commit(root);
        const next = git(root, 'rev-parse', 'HEAD');
        const moving = new Proxy(engine, {
          get(target, key) {
            if (key === 'transaction') {
              return async (...args: Parameters<BrainEngine['transaction']>) => {
                await direct(target, `UPDATE sources SET last_commit = $1 WHERE id = 'default'`, [next]);
                return target.transaction(...args);
              };
            }
            const value = Reflect.get(target, key, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const r = await receipt(moving, ['notes/plan.md']);
        expect([r.verdict, r.resolved_revision, r.paths[0]!.revision_matched]).toEqual(['pass', next, true]);
      }), 120_000);

    test('a page dropped without a trace is found by the file it left in the revision', () =>
      brain(PLAIN, async (b) => {
        const { engine } = b;
        await mutate(b, 'notes/plan', { purge: false });
        expect((await purgeDeletedPagesCoordinated(engine, 0)).slugs).toEqual(['notes/plan']);
        await settle(engine);
        await engine.executeRaw(`DELETE FROM page_purges`);
        const whole = await receipt(engine);
        expect([whole.verdict, whole.path_set.requested_count, whole.path_set.returned_count]).toEqual(['incomplete', 2, 2]);
        expect(whole.paths.map((p) => [p.path, p.reason_code])).toEqual([['notes/kept.md', null], ['notes/plan.md', 'file_still_in_revision']]);
        expect((await receipt(engine, ['notes/plan.md'])).paths[0]!.reason_code).toBe('file_still_in_revision');
        await direct(engine, `UPDATE persistence_requests SET source_incarnation = gen_random_uuid() WHERE slug = 'notes/plan'`);
        expect((await receipt(engine)).paths.map((p) => [p.path, p.reason_code])).toEqual([['notes/kept.md', null], ['notes/plan.md', 'file_not_imported']]);
        expect((await receipt(engine, ['notes/plan.md'])).paths[0]!.reason_code).toBe('file_not_imported');
        expect((await receipt(engine, ['notes/never.md'])).paths[0]!.reason_code).toBe('path_not_found');
      }), 120_000);

    test('a page with no recorded path is matched by its slug, and a held file is named only among the holds', () =>
      brain({ ...PLAIN, 'notes/Big Plan.md': note('Big plan', 'Filed under a spaced name.') }, async ({ engine, root }) => {
        await direct(engine, `UPDATE pages SET source_path = NULL WHERE slug = 'notes/big-plan'`);
        expect((await receipt(engine)).paths.map((p) => [p.path, p.revision_matched])).toEqual([['notes/big-plan.md', true], ['notes/kept.md', true], ['notes/plan.md', true]]);
        write(root, 'notes/broken.md', '---\ntitle: Broken\nslug: notes/someone-else\n---\n\nClaims another page.\n');
        commit(root);
        await sync(engine);
        const held = await receipt(engine);
        expect(held.holds_and_skips.map((h) => h.bound_revision)).toEqual([held.resolved_revision]);
        expect([held.verdict, held.holds_and_skips.map((h) => h.path), held.paths.map((p) => p.path)]).toEqual(['incomplete', ['notes/broken.md'], ['notes/Big Plan.md', 'notes/kept.md', 'notes/plan.md']]);
      }), 120_000);

    test('a revision that cannot be read here proves nothing', () =>
      brain(PLAIN, async ({ engine, root }) => {
        await direct(engine, `UPDATE sources SET last_commit = $1 WHERE id = 'default'`, ['0123456789abcdef0123456789abcdef01234567']);
        expect(await summary(engine, ['notes/plan.md'])).toEqual({ verdict: 'incomplete', git: ['pending', 'revision_not_readable'], paths: [['notes/plan.md', 'indexed', false, 'revision_not_readable']] });
        renameSync(root, `${root}-moved`);
        try {
          expect(await summary(engine, ['notes/plan.md'])).toEqual({ verdict: 'incomplete', git: ['pending', 'no_checkout'], paths: [['notes/plan.md', 'indexed', false, 'no_checkout']] });
        } finally {
          renameSync(`${root}-moved`, root);
        }
      }), 120_000);

    test('every ordinary Markdown shape sync imports compares as committed', () =>
      brain(
        {
          'README.md': '# Repository readme\n',
          '.hidden/ignored.md': note('Hidden', 'Not imported.'),
          'plain.md': '# Plain\n\nNo frontmatter at all.\n',
          'empty-front.md': '---\n---\n\nAn empty frontmatter block.\n',
          'crlf.md': '---\r\ntitle: Crlf\r\ntype: note\r\n---\r\n\r\nWindows line endings.\r\n',
          'people/Alice Example.md': '---\ntitle: Alice Example\ntype: person\ntags: [friend, acme]\naliases: [Al]\n---\n\n# Alice Example\n\nKnows [[people/bob-example]].\n\n## Timeline\n\n- **2026-01-05** | Synthetic meeting\n- **2026-02-06** | Second meeting\n',
          'people/bob-example.md': '---\ntitle: Bob Example\n---\nBob Example has no type.\n\n---\n\n- **2026-03-01** | A bare timeline.\n',
          'notes/café.md': note('Café', 'An accented name.'),
          'notes/v1.2.0.md': note('Release', 'A dotted name.'),
          'notes/no-newline.md': '---\ntitle: No newline\ntype: note\n---\n\nThe file ends without one.',
          'notes/html.mdx': note('Mdx', 'An mdx page.'),
          'notes/facts.md': `---\ntitle: Facts\ntype: company\n---\n\n# Facts\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Acme Example makes widgets | fact | 1.0 | world | medium | 2026-01-01 |  | synthetic |  |\n<!--- gbrain:facts:end -->\n`,
          'notes/dates.md': '---\ntitle: "Quoted: title"\ntype: note\ndate: 2026-01-02\nnested:\n  deep: [1, 2.5, true, null]\n---\n\nTyped frontmatter values.\n',
        },
        async ({ engine }) => {
          const whole = await receipt(engine);
          expect(whole.paths.filter((p) => !p.revision_matched).map((p) => [p.path, p.status, p.reason_code])).toEqual([]);
          expect([whole.verdict, whole.paths.length, whole.holds_and_skips]).toEqual(['pass', 11, []]);
        },
      ), 120_000);

    test('a source in a folder of the repository compares its own files only', () =>
      brain({ 'outside.md': note('Outside', 'Another folder.'), 'docs/notes/plan.md': note('Plan', 'The first plan.'), 'docs/docs/plan.md': note('Plan', 'A folder named like the source.') }, async (b) => {
        const { engine } = b;
        const whole = await receipt(engine);
        expect([whole.verdict, whole.paths.length]).toEqual(['pass', 2]);
        const [page] = await engine.executeRaw<{ slug: string; source_path: string }>(`SELECT slug, source_path FROM pages WHERE source_path LIKE '%notes/plan.md'`);
        await mutate(b, page!.slug, { content: note('Plan', 'The second plan.') });
        expect((await receipt(engine)).paths.filter((p) => !p.revision_matched).map((p) => [p.path, p.reason_code])).toEqual([[page!.source_path, 'text_not_in_revision']]);
        await mutate(b, page!.slug, { purge: true });
        expect(await summary(engine)).toMatchObject({ verdict: 'incomplete', paths: expect.arrayContaining([[page!.source_path, 'deleted', false, 'file_still_in_revision']]) });
      }, 'docs'), 120_000);

    test('a page passes only while its file on disk carries its text too, however the difference is hidden from Git, and another file never counts against it', () =>
      brain({ ...PLAIN, 'pic.png': Buffer.from('89504e470d0a1a0a00ff', 'hex') }, async ({ engine, root }) => {
        const file = join(root, 'notes/plan.md');
        const ask = async (paths?: string[]) => {
          const r = await receipt(engine, paths);
          return [r.verdict, r.effects.git.state, r.effects.worktree.state, r.effects.worktree.applied_version, r.effects.worktree.error_code, r.paths.filter((p) => p.path.endsWith('.md')).map((p) => [p.path, p.revision_matched, p.reason_code])];
        };
        const head = git(root, 'rev-parse', 'HEAD');
        const kept = ['notes/kept.md', true, null];
        const plan = (reason: string | null) => ['notes/plan.md', true, reason];
        const synced = async () => {
          expect(await ask(['notes/plan.md'])).toEqual(['pass', 'complete', 'complete', `wt-${head}`, null, [plan(null)]]);
          expect((await ask()).slice(1)).toEqual(['complete', 'complete', `wt-${head}`, null, [kept, plan(null)]]);
        };
        await synced();
        const edit = (text = 'The later plan.') => writeFileSync(file, note('Plan', text));
        for (const [change, reason] of [
          [() => edit(), 'text_not_in_file'],
          [() => { edit(); git(root, 'add', 'notes/plan.md'); }, 'text_not_in_file'],
          [() => { git(root, 'update-index', '--assume-unchanged', 'notes/plan.md'); edit(); }, 'text_not_in_file'],
          [() => writeFileSync(file, note('Another title', 'The first plan.')), 'text_not_in_file'],
          [() => writeFileSync(file, ''), 'text_not_in_file'],
          [() => { git(root, 'update-index', '--skip-worktree', 'notes/plan.md'); rmSync(file); }, 'file_not_in_folder'],
          [() => renameSync(file, join(root, 'notes/moved.md')), 'file_not_in_folder'],
          [() => { rmSync(file); symlinkSync(join(root, 'notes/kept.md'), file); }, 'file_not_comparable'],
        ] as Array<[() => void, string]>) {
          change();
          const differs = ['incomplete', 'complete', 'pending', null, reason];
          expect(await ask(['notes/plan.md'])).toEqual([...differs, [plan(reason)]]);
          expect(await ask()).toEqual([...differs, [kept, plan(reason)]]);
          expect(await ask(['notes/kept.md'])).toEqual(['pass', 'complete', 'complete', `wt-${head}`, null, [kept]]);
          for (const flag of ['--no-assume-unchanged', '--no-skip-worktree']) git(root, 'update-index', flag, 'notes/plan.md');
          git(root, 'reset', '-q', '--hard');
          git(root, 'clean', '-qfd');
          await synced();
        }
        writeFileSync(file, PLAIN['notes/plan.md'].replaceAll('\n', '\r\n'));
        await synced();
        writeFileSync(join(root, 'notes/new.md'), note('New', 'Never committed.'));
        await synced();
        edit();
        commit(root);
        expect(await ask(['notes/plan.md'])).toEqual(['incomplete', 'complete', 'pending', null, 'text_not_in_file', [plan('text_not_in_file')]]);
      }), 120_000);

    test('an image compares by its bytes, and a file that is neither Markdown nor an image proves nothing', () =>
      brain(PLAIN, async ({ engine, root }) => {
        const { createHash } = await import('node:crypto');
        const image = Buffer.from('89504e470d0a1a0a00ff', 'hex');
        write(root, 'src/tool.ts', 'export const tool = 1;\n');
        write(root, 'pic.png', image);
        commit(root);
        const add = (slug: string, path: string, type: string, body: string, hash: string) =>
          direct(engine, `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash) VALUES ('default', $1, $2, $3, $1, $4, $5)`, [slug, path, type, body, hash]);
        await add('src-tool-ts', 'src/tool.ts', 'code', 'export const tool = 1;\n', 'any');
        await add('pic.png', 'pic.png', 'image', 'words in the picture', createHash('sha256').update(image).digest('hex'));
        await direct(engine, `UPDATE sources SET last_commit = $1 WHERE id = 'default'`, [git(root, 'rev-parse', 'HEAD')]);
        const matched = async (path: string) => {
          const r = await receipt(engine, [path]);
          return [r.paths[0]!.revision_matched, r.effects.git.error_code];
        };
        expect([await matched('src/tool.ts'), await matched('pic.png')]).toEqual([[false, 'file_not_comparable'], [true, null]]);
        await direct(engine, `UPDATE pages SET content_hash = 'other' WHERE slug = 'pic.png'`);
        expect(await matched('pic.png')).toEqual([false, 'text_not_in_revision']);
        expect(await matched('notes/plan.md')).toEqual([true, null]);
        write(root, 'notes/plan.md', PLAIN['notes/plan.md'].replace(/\n*$/, '\n\n\n'));
        commit(root);
        await direct(engine, `UPDATE sources SET last_commit = $1 WHERE id = 'default'`, [git(root, 'rev-parse', 'HEAD')]);
        expect(await matched('notes/plan.md')).toEqual([true, null]);
      }), 120_000);

    /** An engine that runs `change` once, just before or just after its next transaction. */
    const around = (engine: BrainEngine, when: 'before' | 'after', change: () => Promise<void>) => {
      let pending = true;
      return new Proxy(engine, {
        get(target, key) {
          if (key === 'transaction') {
            return async (...args: Parameters<BrainEngine['transaction']>) => {
              const first = pending;
              pending = false;
              if (first && when === 'before') await change();
              const out = await target.transaction(...args);
              if (first && when === 'after') await change();
              return out;
            };
          }
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const removeAndCommit = async (b: { engine: BrainEngine; root: string }, path: string) => {
      rmSync(join(b.root, path));
      commit(b.root);
      await sync(b.engine);
      await settle(b.engine);
    };
    const cleanUp = async (engine: BrainEngine, slug: string) => {
      expect((await purgeDeletedPagesCoordinated(engine, 0)).slugs).toEqual([slug]);
      await settle(engine);
    };
    const outcome = async (engine: BrainEngine, paths?: string[]) => {
      const r = await receipt(engine, paths);
      return [r.verdict, r.verified_complete, r.path_set.covers, r.paths.filter((p) => p.status === 'deleted').map((p) => [p.reason_code, p.deletion_proof!.kind, p.deletion_proof!.verified_absent])];
    };

    for (const [shape, body] of [['with text', PLAIN['notes/plan.md']], ['with no text', '---\ntype: note\ntitle: Plan\n---\n']] as const) {
      for (const through of ['Git', 'gbrain'] as const) {
        test(`a page ${shape} deleted through ${through} never passes, before or after it is cleaned up`, () =>
          brain({ ...PLAIN, 'notes/plan.md': body }, async (b) => {
            const { engine, root } = b;
            if (through === 'gbrain') {
              await mutate(b, 'notes/plan', { purge: false });
              commit(root);
              await sync(engine);
              await settle(engine);
            } else await removeAndCommit(b, 'notes/plan.md');
            const left = shape === 'with text' ? 'chunks_not_cleared' : 'deleted_not_verified';
            const deleted = [[left, 'tombstone', false]];
            for (const paths of [['notes/plan.md'], ['notes/plan'], ['notes/kept.md', 'notes/plan.md']]) expect(await outcome(engine, paths)).toEqual(['incomplete', false, 'named_paths', deleted]);
            for (const paths of [undefined, []]) expect(await outcome(engine, paths)).toEqual(['incomplete', false, 'whole_source', deleted]);
            expect(await outcome(engine, ['notes/kept.md'])).toEqual(['pass', true, 'named_paths', []]);

            await cleanUp(engine, 'notes/plan');
            const cleaned = [['removed_not_verified', 'tombstone', false]];
            for (const paths of [['notes/plan.md'], ['notes/plan'], ['notes/kept.md', 'notes/plan.md']]) expect(await outcome(engine, paths)).toEqual(['incomplete', false, 'named_paths', cleaned]);
            for (const paths of [undefined, []]) expect(await outcome(engine, paths)).toEqual(['incomplete', false, 'whole_source', cleaned]);
            expect(await outcome(engine, ['notes/kept.md'])).toEqual(['pass', true, 'named_paths', []]);
          }), 120_000);
      }
    }

    test('a source with no pages never passes, whether it never had any or lost them all', async () => {
      await brain({}, async ({ engine }) => {
        for (const paths of [undefined, []]) expect(await summary(engine, paths)).toEqual({ verdict: 'incomplete', git: [expect.any(String), 'no_pages_to_check'], paths: [] });
        expect((await receipt(engine)).effects.index.state).toBe('pending');
      });
      await brain({ 'notes/plan.md': PLAIN['notes/plan.md'] }, async (b) => {
        await removeAndCommit(b, 'notes/plan.md');
        expect(await outcome(b.engine)).toEqual(['incomplete', false, 'whole_source', [['chunks_not_cleared', 'tombstone', false]]]);
        await cleanUp(b.engine, 'notes/plan');
        expect(await outcome(b.engine)).toEqual(['incomplete', false, 'whole_source', [['removed_not_verified', 'tombstone', false]]]);
      });
    }, 180_000);

    test('a page made again where one was purged passes by name but not in the whole source, and is not covered by that purge once deleted', () =>
      brain(PLAIN, async (b) => {
        const { engine, root } = b;
        await mutate(b, 'notes/plan', { purge: true });
        commit(root);
        await sync(engine);
        const purged = ['purged_not_verified', 'physical_purge', false];
        expect(await outcome(engine)).toEqual(['incomplete', false, 'whole_source', [purged]]);
        write(root, 'notes/plan.md', note('Plan', 'Another plan at the same name.'));
        commit(root);
        await sync(engine);
        await settle(engine);
        expect(await outcome(engine, ['notes/plan.md'])).toEqual(['pass', true, 'named_paths', []]);
        expect(await outcome(engine)).toEqual(['incomplete', false, 'whole_source', [purged]]);
        expect((await receipt(engine)).paths.map((p) => p.path)).toEqual(['notes/kept.md', 'notes/plan.md', 'purged-notes/plan']);
        await removeAndCommit(b, 'notes/plan.md');
        await cleanUp(engine, 'notes/plan');
        expect(await outcome(engine, ['notes/plan.md'])).toEqual(['incomplete', false, 'named_paths', [['removed_not_verified', 'tombstone', false]]]);
      }), 120_000);

    test('a renamed page is not a removed one', () =>
      brain(PLAIN, async ({ engine, root }) => {
        git(root, 'mv', 'notes/plan.md', 'notes/later.md');
        commit(root);
        await sync(engine);
        await settle(engine);
        expect(await summary(engine)).toEqual({ verdict: 'pass', git: ['complete', null], paths: [['notes/kept.md', 'indexed', true, null], ['notes/later.md', 'indexed', true, null]] });
      }), 120_000);

    test('a whole source passes only if every removal since it was added must have been recorded', () =>
      brain(PLAIN, async ({ engine }) => {
        expect((await summary(engine)).verdict).toBe('pass');
        const every = await receipt(engine, ['notes/kept.md', 'notes/plan.md']);
        expect([every.verdict, every.path_set.covers, provesWholeSource(every), provesWholeSource(await receipt(engine))]).toEqual(['pass', 'named_paths', false, true]);
        const unrecorded = async () => {
          expect(await summary(engine)).toMatchObject({ verdict: 'incomplete', git: ['complete', 'removals_not_recorded'] });
          expect((await receipt(engine)).checkpoint_coverage.complete).toBe(false);
          expect(await summary(engine, ['notes/kept.md', 'notes/plan.md'])).toMatchObject({ verdict: 'pass', git: ['complete', null] });
        };
        const mode = (set: string) => engine.executeRaw(`UPDATE persistence_brain SET ${set}`);
        await mode('enabled = false, mode_epoch = 3');
        await unrecorded();
        await mode('enabled = true, mode_epoch = 4');
        await unrecorded();
        await mode('mode_epoch = 2');
        expect((await summary(engine)).verdict).toBe('pass');
        await direct(engine, `UPDATE sources SET created_at = (SELECT activated_at - interval '1 second' FROM persistence_brain) WHERE id = 'default'`);
        await unrecorded();
      }), 120_000);

    test('a setting changed while the receipt is being built is read with the pages it applies to', () =>
      brain(PLAIN, async ({ engine }) => {
        await engine.setConfig('sync.exclude', 'notes/plan.md');
        await direct(engine, `DELETE FROM pages WHERE slug = 'notes/plan'`);
        await direct(engine, `UPDATE persistence_requests SET source_incarnation = gen_random_uuid() WHERE slug = 'notes/plan'`);
        expect((await summary(engine)).verdict).toBe('pass');
        const changing = around(engine, 'before', async () => void (await engine.unsetConfig('sync.exclude')));
        expect(await summary(changing)).toMatchObject({ verdict: 'incomplete', paths: [['notes/kept.md', 'indexed', true, null], ['notes/plan.md', 'absent', false, 'file_not_imported']] });
      }), 120_000);

    test('in a source that is a folder of its repository, a path that could mean two files is refused', () =>
      brain({ 'docs/plan.md': note('Outer', 'The outer plan.'), 'docs/docs/plan.md': note('Inner', 'The inner plan.') }, async (b) => {
        const { engine } = b;
        const refused = { verdict: 'fail_closed' as const, paths: [['docs/plan.md', 'unknown', false, 'path_ambiguous_use_slug']] };
        expect(await summary(engine, ['docs/plan.md'])).toMatchObject(refused);
        expect((await summary(engine, ['docs/plan'])).verdict).toBe('pass');
        expect((await summary(engine, ['docs/docs/plan.md'])).verdict).toBe('pass');
        await direct(engine, `DELETE FROM content_chunks`);
        const replay = await replayRevisionEffects(engine, { source_id: 'default', paths: ['docs/plan.md'], dry_run: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        expect([replay.refused, replay.refusal_reason, await engine.executeRaw(`SELECT slug FROM page_projection_jobs`)]).toEqual([true, 'receipt_fail_closed', []]);
        await removeAndCommit(b, 'docs/docs/plan.md');
        await cleanUp(engine, 'docs/docs/plan');
        expect(await summary(engine, ['docs/plan.md'])).toMatchObject(refused);
      }, 'docs', async ({ engine }) => void (await engine.executeRaw(`UPDATE sources SET config = config || '{"slug_root_mode":"git-root"}'::jsonb WHERE id = 'default'`))), 120_000);

    test('replay queues nothing once another page has the path or the source is archived', () =>
      brain(PLAIN, async ({ engine }) => {
        const replay = (e: BrainEngine) => replayRevisionEffects(e, { source_id: 'default', paths: ['notes/plan.md'], effects: ['index'], dry_run: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        const jobs = () => engine.executeRaw(`SELECT slug FROM page_projection_jobs WHERE reason = 'replay_revision_effects'`);
        await direct(engine, `DELETE FROM content_chunks`);
        await direct(engine, `UPDATE pages SET source_path = NULL WHERE slug = 'notes/plan'`);
        const taken = await replay(around(engine, 'after', () => direct(engine, `UPDATE pages SET source_path = 'notes/plan.md' WHERE slug = 'notes/kept'`)));
        expect([taken.refusal_reason, taken.executed_count, await jobs()]).toEqual(['replay_target_changed_or_busy', 0, []]);
        await direct(engine, `UPDATE pages SET source_path = 'notes/kept.md' WHERE slug = 'notes/kept'`);
        const archived = await replay(around(engine, 'after', () => direct(engine, `UPDATE sources SET archived = true WHERE id = 'default'`)));
        expect([archived.refusal_reason, archived.executed_count, await jobs()]).toEqual(['replay_target_changed_or_busy', 0, []]);
        await direct(engine, `UPDATE sources SET archived = false WHERE id = 'default'`);
        const deletedOwner = await replay(around(engine, 'after', () => direct(engine, `UPDATE pages SET source_path = 'notes/plan.md', deleted_at = now() WHERE slug = 'notes/kept'`)));
        expect([deletedOwner.refusal_reason, deletedOwner.executed_count, await jobs()]).toEqual(['replay_target_changed_or_busy', 0, []]);
        await direct(engine, `UPDATE pages SET source_path = 'notes/kept.md', deleted_at = NULL WHERE slug = 'notes/kept'`);
        expect([(await replay(engine)).executed_count, await jobs()]).toEqual([1, [{ slug: 'notes/plan' }]]);
      }), 120_000);

    test('replay queues nothing once a second file makes the path mean two', () =>
      brain({ 'docs/plan.md': note('Outer', 'The outer plan.'), 'docs/kept.md': note('Kept', 'The kept body.') }, async ({ engine }) => {
        const replay = (e: BrainEngine) => replayRevisionEffects(e, { source_id: 'default', paths: ['docs/plan.md'], effects: ['index'], dry_run: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        const jobs = () => engine.executeRaw(`SELECT slug FROM page_projection_jobs`);
        await direct(engine, `DELETE FROM content_chunks`);
        const second = await replay(around(engine, 'after', () => direct(engine, `UPDATE pages SET source_path = 'docs/docs/plan.md' WHERE slug = 'docs/kept'`)));
        expect([second.refusal_reason, second.executed_count, await jobs()]).toEqual(['replay_target_changed_or_busy', 0, []]);
        await direct(engine, `UPDATE pages SET source_path = 'docs/kept.md' WHERE slug = 'docs/kept'`);
        expect([(await replay(engine)).executed_count, await jobs()]).toEqual([1, [{ slug: 'docs/plan' }]]);
      }, 'docs', async ({ engine }) => void (await engine.executeRaw(`UPDATE sources SET config = config || '{"slug_root_mode":"git-root"}'::jsonb WHERE id = 'default'`))), 120_000);

    test('a Git source with no synced commit proves nothing, and replay there takes a slug, not a file path', () =>
      brain({ 'docs/plan.md': note('Outer', 'The outer plan.'), 'docs/docs/plan.md': note('Inner', 'The inner plan.') }, async ({ engine }) => {
        await direct(engine, `UPDATE sources SET last_commit = NULL WHERE id = 'default'`);
        for (const paths of [undefined, ['docs/plan.md'], ['docs/plan']]) {
          const r = await summary(engine, paths);
          expect([r.verdict, r.git, r.paths.map(([, , matched, reason]) => [matched, reason])]).toEqual(['incomplete', ['pending', 'no_synced_commit'], r.paths.map(() => [false, 'no_synced_commit'])]);
        }
        await direct(engine, `DELETE FROM content_chunks`);
        const replay = (path: string) => replayRevisionEffects(engine, { source_id: 'default', paths: [path], effects: ['index'], dry_run: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        const jobs = () => engine.executeRaw(`SELECT slug FROM page_projection_jobs`);
        const byPath = await replay('docs/plan.md');
        expect([byPath.refused, byPath.refusal_reason, await jobs()]).toEqual([true, 'path_unchecked_use_slug', []]);
        expect([(await replay('docs/plan')).executed_count, await jobs()]).toEqual([1, [{ slug: 'docs/plan' }]]);
      }, 'docs', async ({ engine }) => void (await engine.executeRaw(`UPDATE sources SET config = config || '{"slug_root_mode":"git-root"}'::jsonb WHERE id = 'default'`))), 120_000);

    test('a source that never synced a commit counts as having no Git only when that is clear', () =>
      brain({ 'docs/plan.md': note('Outer', 'The outer plan.'), 'docs/docs/plan.md': note('Inner', 'The inner plan.') }, async ({ engine, root }) => {
        const jobs = () => engine.executeRaw(`SELECT slug FROM page_projection_jobs`);
        const replay = (path: string) => replayRevisionEffects(engine, { source_id: 'default', paths: [path], effects: ['index'], dry_run: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        const [{ config: kept }] = (await engine.executeRaw<{ config: object }>(`SELECT config FROM sources WHERE id = 'default'`)) as [{ config: object }];
        const set = (local_path: string | null, config: object = {}) => direct(engine, `UPDATE sources SET last_commit = NULL, local_path = $1, config = $2::text::jsonb WHERE id = 'default'`, [local_path, JSON.stringify(config)]);
        const unproven: Awaited<ReturnType<typeof summary>> = { verdict: 'incomplete', git: ['pending', 'no_checkout'], paths: [['docs/plan.md', 'indexed', false, 'no_checkout']] };
        const proven: typeof unproven = { verdict: 'pass', git: ['not_applicable', null], paths: [['docs/plan.md', 'indexed', true, null]] };
        const ask = () => summary(engine, ['docs/plan.md']);
        const folder = join(root, 'docs');

        await set(folder, kept);
        renameSync(root, `${root}-moved`);
        expect(await ask()).toEqual(unproven);
        await direct(engine, `UPDATE pages SET text_projection_revision = NULL`);
        const refused = await replay('docs/plan.md');
        expect([refused.refusal_reason, refused.executed_count, await jobs()]).toEqual(['path_unchecked_use_slug', 0, []]);
        mkdirSync(folder, { recursive: true });
        expect(await ask()).toMatchObject({ verdict: 'incomplete', git: ['pending', 'no_checkout'] });
        rmSync(root, { recursive: true });
        renameSync(`${root}-moved`, root);
        await direct(engine, `UPDATE pages SET text_projection_revision = knowledge_revision`);

        await set(null);
        expect(await ask()).toEqual({ ...unproven, git: ['pending', 'no_synced_commit'], paths: [['docs/plan.md', 'indexed', false, 'no_synced_commit']] });
        await direct(engine, `DELETE FROM persistence_source_bindings WHERE source_id = 'default'`);
        await set(null);
        expect(await ask()).toEqual(unproven);
        await direct(engine, `UPDATE pages SET source_path = NULL WHERE slug = 'docs/plan'`);
        expect(await ask()).toEqual(proven);
        for (const sign of [{ canonical: 'git' }, { remote_url: 'https://example.invalid/notes.git' }, { restore_detached: 'restore-1' }, { slug_root_mode: 'git-root' }]) {
          await set(null, sign);
          expect(await ask()).toEqual(unproven);
        }
        await set(null);
        await engine.setConfig('sync.repo_path', folder);
        expect((await ask()).git).toEqual(['pending', 'no_synced_commit']);
        await engine.unsetConfig('sync.repo_path');

        await direct(engine, `UPDATE pages SET source_path = 'docs/plan.md' WHERE slug = 'docs/plan'`);
        const plain = `${root}-plain`;
        write(plain, 'docs/plan.md', PLAIN['notes/plan.md']);
        await set(plain);
        expect(await ask()).toMatchObject({ verdict: 'incomplete', paths: [['docs/plan.md', 'indexed', false, 'text_not_in_file']] });
        write(plain, 'docs/plan.md', note('Outer', 'The outer plan.'));
        expect(await ask()).toEqual(proven);
        const linked = `${root}-linked`;
        symlinkSync(join(plain, 'docs'), linked);
        symlinkSync(join(root, 'nowhere/.git'), join(plain, '.git'));
        for (const folder of [plain, join(plain, 'docs'), linked]) {
          await set(folder);
          expect(await ask()).toEqual(unproven);
        }
        rmSync(join(plain, '.git'));
        for (const mode of ['git-root', 'source-root']) {
          await set(plain, { slug_root_mode: mode });
          expect(await ask()).toEqual(unproven);
        }
        await set(plain);
        for (const key of ['sync.last_commit', 'sync.slug_root_mode']) {
          await engine.setConfig(key, 'git-root');
          expect(await ask()).toEqual(unproven);
          await engine.unsetConfig(key);
        }
        expect(await ask()).toEqual(proven);
        mkdirSync(join(plain, '.git'));
        expect(await ask()).toEqual(unproven);
      }, 'docs', async ({ engine }) => void (await engine.executeRaw(`UPDATE sources SET config = config || '{"slug_root_mode":"git-root"}'::jsonb WHERE id = 'default'`))), 120_000);

    test('a page whose chunks are queued to be rebuilt is not proven until they are', () =>
      brain(PLAIN, async ({ engine }) => {
        // This brain's background writer would rebuild the queued page before the receipt reads it.
        await disposePersistenceConsumer(engine);
        const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/plan'`);
        const proven = [['notes/plan.md', 'indexed', true, null]];
        expect(await summary(engine, ['notes/plan.md'])).toMatchObject({ verdict: 'pass', paths: proven });
        await setRowTier(engine, { table: 'pages', id: Number(page!.id), sourceId: 'default', tier: 'external_untrusted', note: { reason: 'example' } });
        expect(await engine.executeRaw(`SELECT slug, reason FROM page_projection_jobs`)).toEqual([{ slug: 'notes/plan', reason: 'trust_tier_changed' }]);
        expect(await summary(engine, ['notes/plan.md'])).toMatchObject({ verdict: 'incomplete', paths: [['notes/plan.md', 'embedding_pending', true, 'index_stale']] });
        expect((await summary(engine, ['notes/kept.md'])).verdict).toBe('pass');
        await drainProjections(engine, { limit: 10 });
        expect(await summary(engine, ['notes/plan.md'])).toMatchObject({ verdict: 'pass', paths: proven });
      }), 120_000);

    test('a page whose stored chunks are not the ones gbrain would build now never passes, not even after its queued rebuild was lost', () => {
      const plan = note('Plan', `The first plan.

\`\`\`ts
export function example(): number { return 1; }
\`\`\`

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Keeps a synthetic blue bicycle | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->

<!-- timeline -->

- 2026-01-02: The plan was written.`);
      return brain({ ...PLAIN, 'notes/plan.md': plan }, async ({ engine }) => {
        // This brain's background writer would rebuild the queued page before the receipt reads it.
        await disposePersistenceConsumer(engine);
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const model = 'provider-a:model-a';
        const chunks = () => engine.executeRaw<{ id: number; source: string }>(`SELECT cc.id, cc.chunk_source AS source FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'notes/plan' ORDER BY cc.chunk_index`);
        const jobs = () => engine.executeRaw(`SELECT slug FROM page_projection_jobs`);
        const embed = async () => {
          const r = await receipt(engine, ['notes/plan.md'], { embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          const evidence = r.paths[0]!.applied_evidence!;
          return [r.verdict, r.paths[0]!.reason_code, evidence.index.matched, evidence.embed.matched, r.effects.index.state, r.effects.embed.state, r.checkpoint_coverage.complete];
        };
        const current = ['pass', null, true, true, 'complete', 'complete', true];
        const stale = ['incomplete', 'index_stale', false, false, 'pending', 'pending', false];
        const rebuild = async () => {
          await replayRevisionEffects(engine, { source_id: 'default', paths: ['notes/plan.md'], effects: ['index'], dry_run: false, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
          expect((await drainProjections(engine, { limit: 10 })).rebuilt).toBe(1);
          await storeVectors(engine, model, dims);
        };

        await storeVectors(engine, model, dims);
        expect((await chunks()).map(({ source }) => source)).toEqual(['compiled_truth', 'timeline', 'fenced_code']);
        expect(await embed()).toEqual(current);

        const [fact] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_id = 'default'`);
        await setRowTier(engine, { table: 'facts', id: Number(fact!.id), sourceId: 'default', tier: 'external_untrusted', note: { reason: 'example' } });
        expect(await jobs()).toHaveLength(1);
        expect(await embed()).toEqual(stale);
        await direct(engine, `UPDATE pages SET updated_at = updated_at WHERE slug = 'notes/plan'`);
        expect(await jobs()).toEqual([]);
        expect(await embed()).toEqual(stale);
        expect(await summary(engine, ['notes/plan.md'])).toMatchObject({ verdict: 'incomplete', paths: [['notes/plan.md', 'embedding_pending', true, 'index_stale']] });
        expect((await summary(engine, ['notes/kept.md'])).verdict).toBe('pass');
        await rebuild();
        expect(await embed()).toEqual(current);

        const stored = await chunks();
        await direct(engine, `UPDATE content_chunks SET chunk_text = chunk_text || ' More.', embedded_text_hash = md5(chunk_text || ' More.') WHERE id = $1`, [stored[0]!.id]);
        expect(await embed()).toEqual(stale);
        await direct(engine, `UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/plan'`);
        await rebuild();
        expect(await embed()).toEqual(current);
        await direct(engine, `DELETE FROM content_chunks WHERE id = $1`, [(await chunks()).at(-1)!.id]);
        await direct(engine, `UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/plan'`);
        expect(await embed()).toEqual(stale);
      });
    }, 120_000);

    test('chunks that embedding split for a smaller model still count, and a page over 1 MiB is never proven', () => {
      const long = `The long plan.\n\n\`\`\`ts\nexport const example = '${'synthetic '.repeat(400)}';\n\`\`\``;
      const big = `${'A synthetic line of a page that is stored in segments.\n\n'.repeat(22_000)}The end.`;
      return withEnv({ GBRAIN_MAX_CHUNK_TOKENS: '256' }, () =>
        brain({ ...PLAIN, 'notes/plan.md': note('Plan', long), 'notes/big.md': note('Big', big) }, async ({ engine }) => {
          await drainProjections(engine, { limit: 10 });
          expect((await summary(engine, ['notes/plan.md'])).verdict).toBe('pass');
          expect((await healOversizedPageChunks(engine, 'notes/plan', { sourceId: 'default' })).changed).toBe(true);
          expect((await summary(engine, ['notes/plan.md'])).verdict).toBe('pass');
          const r = await receipt(engine, ['notes/big.md']);
          expect(r.paths.map((p) => [p.status, p.reason_code, p.revision_matched, p.replay_eligible, p.applied_evidence!.index.state])).toEqual([['embedding_pending', 'index_text_not_checked', true, false, 'pending']]);
          expect([r.verdict, r.effects.index.state]).toEqual(['incomplete', 'pending']);
        }));
    }, 180_000);

    test('no effect reads complete for a file that was never imported, a name nothing has, or a commit that is not synced yet', () =>
      brain(PLAIN, async ({ engine, root }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const model = 'provider-a:model-a';
        await storeVectors(engine, model, dims);
        const ask = async (paths: string[], revision?: string) => {
          const r = await receipt(engine, paths, { revision, embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          const { git: published, worktree, index, embed } = r.effects;
          return [r.verdict, r.paths.at(-1)!.reason_code, r.checkpoint_coverage.complete, published.state, worktree.state, worktree.error_code, index.state, embed.state];
        };
        const replayed = async (paths: string[]) =>
          (await replayRevisionEffects(engine, { source_id: 'default', paths, dry_run: false, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } })).planned_actions;
        expect(await ask(['notes/plan.md'])).toEqual(['pass', null, true, 'complete', 'complete', null, 'complete', 'complete']);

        write(root, 'notes/other.md', note('Other', 'Never imported.'));
        commit(root);
        await engine.setConfig('sync.exclude', 'notes/other.md');
        await sync(engine);
        await engine.unsetConfig('sync.exclude');
        for (const paths of [['notes/other.md'], ['notes/plan.md', 'notes/other.md']]) {
          expect(await ask(paths)).toEqual(['incomplete', 'file_not_imported', false, 'complete', 'pending', 'file_not_imported', 'pending', 'pending']);
          expect(await replayed(paths)).toEqual([]);
        }
        expect(await ask(['notes/plan.md', 'notes/nowhere.md'])).toEqual(['incomplete', 'path_not_found', false, 'pending', 'pending', 'path_not_found', 'pending', 'pending']);
        expect(await replayed(['notes/nowhere.md'])).toEqual([]);

        for (const cursor of [undefined, 'offset:1']) {
          const slice = await receipt(engine, undefined, { limit: 1, cursor, embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          const { git: published, worktree, index, embed } = slice.effects;
          expect([slice.verdict, slice.path_set.returned_count, slice.checkpoint_coverage.complete, published.state, worktree.state, index.state, embed.state]).toEqual(['fail_closed', 1, false, 'pending', 'pending', 'pending', 'pending']);
        }

        write(root, 'notes/plan.md', note('Plan', 'The next plan.'));
        expect(await ask(['notes/plan.md'])).toEqual(['incomplete', 'text_not_in_file', false, 'complete', 'pending', 'text_not_in_file', 'complete', 'complete']);
        commit(root);
        expect(await ask(['notes/plan.md'], git(root, 'rev-parse', 'HEAD'))).toEqual(['incomplete', 'revision_not_head', false, 'pending', 'pending', 'revision_not_head', 'pending', 'pending']);
      }), 120_000);

    test('a whole source with a held file shows its files, index and embeddings as pending, whether or not the held file is still on disk', () =>
      brain({ ...PLAIN, 'notes/held.md': '---\ntitle: Held\nslug: notes/someone-else\n---\n\nClaims another page.\n' }, async ({ engine, root }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const model = 'provider-a:model-a';
        await storeVectors(engine, model, dims);
        const ask = async (paths?: string[]) => {
          const r = await receipt(engine, paths, { embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          const { git: published, worktree, index, embed } = r.effects;
          return [r.verdict, r.checkpoint_coverage.complete, r.holds_and_skips.map((h) => [h.path, h.reason_code]), published.state, worktree.state, worktree.error_code, index.state, embed.state];
        };
        const pending = ['pending', 'pending', 'frontmatter_slug_conflict', 'pending', 'pending'];
        const held = ['incomplete', false, [['notes/held.md', 'frontmatter_slug_conflict']], ...pending];
        expect(await ask()).toEqual(held);
        expect(await ask(['notes/plan.md'])).toEqual(['pass', true, [], 'complete', 'complete', null, 'complete', 'complete']);
        rmSync(join(root, 'notes/held.md'));
        expect(await ask()).toEqual(held);

        // A held rename that was undone keeps the page it came from, so the hold matches that page too.
        await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,meta,rename_from}', (SELECT jsonb_build_object('slug', slug, 'pageId', id, 'revision', knowledge_revision::text, 'sourcePath', source_path) FROM pages WHERE slug = 'notes/plan')) WHERE op = 'sync-hold'`);
        const both = ['incomplete', false, [['notes/plan.md', 'frontmatter_slug_conflict'], ['notes/held.md', 'frontmatter_slug_conflict']], ...pending];
        expect(await ask()).toEqual(both);
        expect(await ask(['notes/plan.md'])).toEqual(['incomplete', false, [['notes/plan.md', 'frontmatter_slug_conflict']], ...pending]);
        git(root, 'checkout', '-q', '--', 'notes/held.md');
        appendFileSync(join(root, 'notes/held.md'), 'Only here.\n');
        expect(await ask()).toEqual(both);
      }), 120_000);

    test('a page that a purge of a shared fact also changed waits for its file, and stays unproven when gbrain leaves that file alone', async () => {
      const person = (title: string) => `---\ntype: person\ntitle: ${title}\n---\n\n${title} body.\n\n## Facts\n\n<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Keeps a synthetic blue bicycle | fact | 1.0 | world | high | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->\n`;
      const [alice, bob] = ['people/alice-example', 'people/bob-example'] as const;
      await managedBrain(async ({ engine, ctx, root }) => {
        for (const [slug, title] of [[alice, 'Alice Example'], [bob, 'Bob Example']] as const) {
          const out = await submitPageMutation(ctx, { operation: 'put_page', params: { slug, content: person(title), request_id: randomUUID() }, waitMs: 30_000 });
          expect(out.state).toBe('committed');
        }
        await settle(engine);
        expect((await summary(engine, [bob])).verdict).toBe('pass');
        appendFileSync(join(root, `${bob}.md`), '\nA note its owner added.\n');
        const [fact] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE source_markdown_slug = $1`, [alice]);
        const purge = (params: Record<string, unknown>) => operationsByName.purge_fact!.handler(ctx, { id: Number(fact!.id), source_id: 'default', all_subjects: true, ...params }) as Promise<{ confirm_token: string; expected_revision: string }>;
        const preview = await purge({ dry_run: true });
        await purge({ confirm: preview.confirm_token, expected_revision: preview.expected_revision, request_id: randomUUID() });
        await drainProjections(engine, {});
        // This brain's background writer would commit the effect between the update and the reads.
        await disposePersistenceConsumer(engine);
        await direct(engine, `UPDATE persistence_effects SET state = 'queued' WHERE kind = 'git' AND data ? 'targets'`);
        for (const slug of [alice, bob]) expect(await summary(engine, [slug])).toMatchObject({ verdict: 'incomplete', git: ['pending', null] });
        await settle(engine);
        expect(readFileSync(join(root, `${bob}.md`), 'utf8')).toContain('blue bicycle');
        expect(await summary(engine, [bob])).toMatchObject({ verdict: 'incomplete', paths: [[bob, 'indexed', false, 'text_not_in_file']] });
        expect((await summary(engine, [alice])).verdict).toBe('pass');
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    }, 120_000);

    test('in a source without Git, a page passes only while its file on disk carries its text, and the source as a whole never passes', () =>
      brain({ 'notes/plan.md': note('Plan', 'The first plan.'), 'notes/kept.md': note('Kept', 'The kept body.') }, async ({ engine, root }) => {
        const plain = `${root}-files`;
        const file = join(plain, 'notes/plan.md');
        const restore = () => {
          write(plain, 'notes/plan.md', note('Plan', 'The first plan.'));
          write(plain, 'notes/kept.md', note('Kept', 'The kept body.'));
        };
        restore();
        await direct(engine, `UPDATE sources SET last_commit = NULL, local_path = $1, config = '{}'::jsonb, created_at = clock_timestamp() WHERE id = 'default'`, [plain]);
        await direct(engine, `DELETE FROM persistence_source_bindings WHERE source_id = 'default'`);
        const ask = async (paths?: string[]) => {
          const r = await receipt(engine, paths);
          return [r.verdict, r.effects.worktree.state, r.effects.worktree.error_code, r.effects.git.state, r.effects.git.error_code, r.paths.map((p) => [p.path, p.revision_matched, p.reason_code])];
        };
        const kept = ['notes/kept.md', true, null];
        const plan = (reason: string | null) => ['notes/plan.md', reason === null, reason];
        const whole = (reason: string | null) => ['incomplete', reason ? 'pending' : 'complete', reason, 'not_applicable', 'source_not_versioned', [kept, plan(reason)]];
        expect(await ask(['notes/plan.md'])).toEqual(['pass', 'complete', null, 'not_applicable', null, [plan(null)]]);
        expect(await ask()).toEqual(whole(null));

        write(plain, 'notes/new.md', note('New', 'Never imported.'));
        expect(await ask()).toEqual(whole(null));
        expect((await ask(['notes/new.md']))[0]).toBe('incomplete');
        for (const [change, reason] of [
          [() => writeFileSync(file, note('Plan', 'The second plan.')), 'text_not_in_file'],
          [() => writeFileSync(file, note('Another title', 'The first plan.')), 'text_not_in_file'],
          [() => rmSync(file), 'file_not_in_folder'],
          [() => { rmSync(file); symlinkSync(join(plain, 'notes/kept.md'), file); }, 'file_not_comparable'],
          [() => { rmSync(file); mkdirSync(file); }, 'file_not_comparable'],
        ] as Array<[() => void, string]>) {
          restore();
          change();
          expect(await ask(['notes/plan.md'])).toEqual(['incomplete', 'pending', reason, 'not_applicable', null, [plan(reason)]]);
          expect(await ask(['notes/kept.md'])).toEqual(['pass', 'complete', null, 'not_applicable', null, [kept]]);
          expect(await ask()).toEqual(whole(reason));
          rmSync(file, { recursive: true, force: true });
        }
        const notesOf = async (paths: string[]) => (await buildReceiptWithPages(engine, { source_id: 'default', paths, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } })).notes;
        const unplaced = async () => {
          expect(await notesOf(['notes/plan.md'])).toEqual([]);
          for (const paths of [undefined, ['notes/plan.md']]) {
            const r = await receipt(engine, paths);
            expect([r.verdict, r.effects.worktree.state, r.effects.worktree.error_code, r.effects.git.state, r.effects.git.error_code]).toEqual(['incomplete', 'pending', 'no_checkout', 'pending', 'no_checkout']);
          }
        };
        restore();
        expect(await notesOf(['notes/plan.md'])).toEqual([COMPARED]);
        if (process.getuid?.() !== 0) {
          for (const mode of [0o000, 0o100]) {
            chmodSync(plain, mode);
            await unplaced();
          }
          chmodSync(plain, 0o700);
        }
        renameSync(plain, `${plain}-moved`);
        await unplaced();
        writeFileSync(plain, 'A file where the folder was.');
        await unplaced();
        await direct(engine, `UPDATE sources SET local_path = NULL WHERE id = 'default'`);
        expect(await ask(['notes/plan.md'])).toEqual(['incomplete', 'pending', 'no_checkout', 'pending', 'no_checkout', [plan('no_checkout')]]);
        await direct(engine, `UPDATE pages SET source_path = NULL`);
        expect((await ask(['notes/plan'])).slice(0, 2)).toEqual(['pass', 'not_applicable']);
        expect((await ask()).slice(0, 5)).toEqual(['incomplete', 'not_applicable', null, 'not_applicable', 'source_not_versioned']);
      }), 120_000);

    test('two live pages recorded for one file are refused by path, and only a caller who may see them learns their slugs', () =>
      brain(PLAIN, async ({ engine }) => {
        const [index] = await engine.executeRaw<{ def: string }>(`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'pages_live_origin_key'`);
        await engine.executeRaw(`DROP INDEX pages_live_origin_key`);
        try {
          await direct(engine, `UPDATE pages p SET source_path = k.source_path, title = k.title, compiled_truth = k.compiled_truth, frontmatter = k.frontmatter, content_hash = k.content_hash
            FROM pages k WHERE p.slug = 'notes/plan' AND k.slug = 'notes/kept'`);
          await direct(engine, `DELETE FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE slug = 'notes/kept')`);
          const ask = (path: string, remote: boolean) =>
            buildReceiptWithPages(engine, { source_id: 'default', paths: [path], embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote } });
          const local = await ask('notes/kept.md', false);
          expect([local.receipt.verdict, local.receipt.paths.map((p) => [p.page_id, p.status, p.reason_code])]).toEqual(['fail_closed', [[null, 'unknown', 'path_ambiguous_use_slug']]]);
          expect(local.notes).toEqual([COMPARED, '2 pages are recorded for notes/kept.md: notes/kept, notes/plan. Name the one you mean by its slug.']);
          expect((await summary(engine, ['notes/kept'])).paths).toEqual([['notes/kept', 'embedding_pending', true, 'index_pending']]);
          const remote = await Promise.all(['notes/kept.md', 'notes/none.md'].map((path) => ask(path, true)));
          const said = remote.map(({ receipt: r, notes }, i) => JSON.stringify([r, notes]).replaceAll(['notes/kept.md', 'notes/none.md'][i]!, 'path').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'time'));
          expect(said[0]).toBe(said[1]!);
          expect(said[0]).not.toContain('notes/');
        } finally {
          await direct(engine, `UPDATE pages SET source_path = 'notes/plan.md' WHERE slug = 'notes/plan'`);
          await engine.executeRaw(index!.def);
        }
      }), 120_000);

    test('only a vector from the current model counts as an embedding, and none does in a brain with a custom embedding column', () =>
      brain(PLAIN, async ({ engine }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        await storeVectors(engine, 'provider-a:model-a', dims);
        const embed = async (signature: string | null | undefined, embedding_columns?: RevisionReceiptRequest['embedding_columns']) => {
          const r = await receipt(engine, ['notes/plan.md'], { embedding_enabled: true, embedding_signature: signature, embedding_columns });
          return [r.verdict, r.paths[0]!.status, r.paths[0]!.reason_code, r.paths[0]!.applied_evidence!.embed.matched];
        };
        const current = ['pass', 'embedding_complete', null, true];
        const other = ['incomplete', 'embedding_pending', 'embed_model_not_current', false];
        expect(await embed(`provider-a:model-a:${dims}`)).toEqual(current);
        for (const signature of [`provider-b:model-b:${dims}`, `provider-a:model-a:${dims + 1}`, null, undefined]) expect(await embed(signature)).toEqual(other);
        await direct(engine, `UPDATE content_chunks SET modality = 'image', embedding_image = embedding_image`);
        expect(await embed(`provider-a:model-a:${dims}`)).toEqual(other);
        await direct(engine, `UPDATE content_chunks SET modality = 'text'`);
        const custom = ['incomplete', 'embedding_pending', 'custom_embedding_column', false];
        const signature = `provider-a:model-a:${dims}`;
        const column = { provider: 'provider-a:model-a', dimensions: dims, type: 'vector' as const };
        expect(await embed(signature, { search_embedding_column: 'embedding', embedding_columns: {} })).toEqual(current);
        expect(await embed(signature, { search_embedding_column: 'embedding_next' })).toEqual(custom);
        expect(await embed(signature, { embedding_columns: { embedding: column } })).toEqual(custom);
        await engine.setConfig('embedding_columns', JSON.stringify({ embedding: column }));
        expect(await embed(signature)).toEqual(custom);
        await engine.setConfig('embedding_columns', JSON.stringify({ embedding_next: column }));
        expect(await embed(signature)).toEqual(current);
        await engine.setConfig('search_embedding_column', 'embedding_next');
        expect(await embed(signature)).toEqual(custom);
        await engine.setConfig('search_embedding_column', 'embedding');
        await engine.executeRaw(`ALTER TABLE content_chunks ADD COLUMN IF NOT EXISTS embedding_next vector(${dims})`);
        try {
          expect(await embed(signature)).toEqual(custom);
          const { receipt: r, notes } = await buildReceiptWithPages(engine, { source_id: 'default', paths: ['notes/plan.md'], embedding_enabled: true, embedding_signature: signature, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
          expect([r.effects.embed.state, r.effects.embed.error_code, r.paths[0]!.replay_eligible]).toEqual(['pending', 'custom_embedding_column', false]);
          expect(notes).toEqual([COMPARED, 'Embeddings cannot be proven in this brain because of its custom embedding column (embedding_next): a chunk does not record which model filled which column.']);
        } finally {
          await engine.executeRaw(`ALTER TABLE content_chunks DROP COLUMN embedding_next`);
        }
        expect(await embed(signature)).toEqual(custom);
        const dropped = await buildReceiptWithPages(engine, { source_id: 'default', paths: ['notes/plan.md'], embedding_enabled: true, embedding_signature: signature, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
        expect(dropped.notes).toEqual([COMPARED, expect.stringContaining('A dropped column still counts, and this stays so: a vector from before it was dropped can look current')]);
        await restoreLayout(engine, dims);
        expect(await embed(signature)).toEqual(current);
      }), 120_000);

    test('a vector does not count once text vectors went to a built-in image column', () =>
      brain(PLAIN, async ({ engine }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding_multimodal'`)) as [{ dims: number }];
        for (const index of await runSchemaTransition(engine, dims)) await engine.executeRaw(index.def);
        const [older, newer] = ['provider-a:model-a', 'provider-b:model-b'] as const;
        const embed = async (model: string) => {
          const { receipt: r, notes } = await buildReceiptWithPages(engine, { source_id: 'default', paths: ['notes/plan.md'], embedding_enabled: true, embedding_signature: `${model}:${dims}`, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
          return [r.verdict, r.paths[0]!.status, r.paths[0]!.reason_code, r.effects.embed.error_code, r.paths[0]!.replay_eligible, notes.filter((n) => n !== COMPARED).map((n) => n.split(':')[0])];
        };
        await storeVectors(engine, older, dims);
        expect(await embed(older)).toEqual(['pass', 'embedding_complete', null, null, false, []]);
        const inImageColumn = async (run: () => Promise<unknown>) => {
          await engine.setConfig('embedding_columns', JSON.stringify({ embedding_multimodal: { provider: newer, dimensions: dims, type: 'vector' } }));
          await engine.setConfig('search_embedding_column', 'embedding_multimodal');
          await run();
          await engine.unsetConfig('search_embedding_column');
          await engine.unsetConfig('embedding_columns');
        };
        await inImageColumn(() => storeVectors(engine, newer, dims, 2));
        expect(await embed(newer)).toEqual(['incomplete', 'embedding_pending', 'custom_embedding_column', 'custom_embedding_column', false, ['Embeddings cannot be proven for pages whose text also has a vector in embedding_image or embedding_multimodal']]);
        await direct(engine, `UPDATE pages SET embedding_signature = $1 WHERE slug = 'notes/plan'`, [`${newer}:${dims}`]);
        await inImageColumn(() => engine.invalidateStaleSignatureEmbeddings({ signature: `provider-c:model-c:${dims}` }));
        expect(await embed(newer)).toEqual(['incomplete', 'embedding_pending', 'embed_model_not_current', null, true, []]);
      }), 120_000);

    test('after a restore that hides a dropped column, only a vector recorded for the built-in column and the page as it is now counts', () =>
      brain(PLAIN, async ({ engine }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const [older, newer] = ['provider-a:model-a', 'provider-b:model-b'] as const;
        const embed = async (model: string) => {
          const { receipt: r, notes } = await buildReceiptWithPages(engine, { source_id: 'default', paths: ['notes/plan.md'], embedding_enabled: true, embedding_signature: `${model}:${dims}`, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
          const { index, embed: vectors } = r.paths[0]!.applied_evidence!;
          return [r.verdict, r.paths[0]!.reason_code, index.matched, vectors.state, r.effects.embed.state, r.effects.embed.error_code, r.paths[0]!.replay_eligible, notes.some((n) => n.startsWith('Some embeddings are not shown to be current'))];
        };
        const current = ['pass', null, true, 'applied', 'complete', null, false, false];
        const unproven = ['incomplete', 'embed_input_not_proven', true, 'pending', 'pending', 'embed_input_not_proven', false, true];
        await storeVectors(engine, older, dims);
        expect(await embed(older)).toEqual(current);
        await restoreLayout(engine, dims);
        expect(await embed(older)).toEqual(current);

        await engine.executeRaw(`ALTER TABLE content_chunks ADD COLUMN embedding_next vector(${dims})`);
        await engine.setConfig('embedding_columns', JSON.stringify({ embedding_next: { provider: newer, dimensions: dims, type: 'vector' } }));
        await engine.setConfig('search_embedding_column', 'embedding_next');
        await storeVectors(engine, newer, dims, 2);
        await engine.unsetConfig('search_embedding_column');
        await engine.unsetConfig('embedding_columns');
        await engine.executeRaw(`ALTER TABLE content_chunks DROP COLUMN embedding_next`);
        expect((await embed(newer)).slice(0, 2)).toEqual(['incomplete', 'custom_embedding_column']);
        await restoreLayout(engine, dims);
        const chunks = await engine.executeRaw<{ model: string; first: string }>(`SELECT cc.model, split_part(cc.embedding::text, ',', 1) AS first FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'notes/plan'`);
        expect([...new Set(chunks.map(({ model, first }) => `${model} ${first}`))]).toEqual([`${newer} [1`]);
        expect(await embed(newer)).toEqual(unproven);

        await storeVectors(engine, newer, dims, 2);
        expect(await embed(newer)).toEqual(current);
        await restoreLayout(engine, dims);
        expect(await embed(newer)).toEqual(current);
      }), 120_000);

    test('an embedding input that gbrain only assumed never counts, whichever contextual mode the page has or had, and neither does one from an earlier title', () =>
      brain(PLAIN, async ({ engine }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const model = 'provider-a:model-a';
        const embed = async () => {
          const r = await receipt(engine, ['notes/plan'], { embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          return [r.paths[0]!.status, r.paths[0]!.reason_code];
        };
        const setPage = (column: string, value: string | null) => direct(engine, `UPDATE pages SET ${column} = $1 WHERE slug = 'notes/plan'`, [value]);
        const inputs = async () => (await engine.executeRaw<{ input: string | null }>(`SELECT cc.embedding_input_hash AS input FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'notes/plan'`)).map(({ input }) => input);
        const current = ['embedding_complete', null];
        const unproven = ['embedding_pending', 'embed_input_not_proven'];

        await storeVectors(engine, model, dims);
        expect(await embed()).toEqual(current);
        await direct(engine, `UPDATE content_chunks SET embedding_input_hash = NULL`);
        expect(await embed()).toEqual(unproven);
        await setPage('contextual_retrieval_mode', null);
        expect(await embed()).toEqual(unproven);
        const assumed = (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!;
        await withModel(model, dims, () =>
          engine.transaction(async (tx) => {
            await tx.lockPageKeys([{ sourceId: 'default', slug: 'notes/plan' }]);
            expect(await reconcileContextualEmbeddingInputs(tx, assumed, 'none', null)).toBe(0);
          }));
        expect(await inputs()).not.toContain(null);
        for (const mode of ['none', 'title', 'per_chunk_synopsis', 'none', null, 'title']) {
          await setPage('contextual_retrieval_mode', mode);
          expect([mode, await embed()]).toEqual([mode, unproven]);
        }

        await storeVectors(engine, model, dims);
        expect(await embed()).toEqual(current);
        await setPage('contextual_retrieval_mode', 'none');
        expect(await embed()).toEqual(unproven);
        await storeVectors(engine, model, dims);
        expect(await embed()).toEqual(unproven);
        await setPage('contextual_retrieval_mode', 'title');
        expect(await embed()).toEqual(unproven);
        await storeVectors(engine, model, dims);
        expect(await embed()).toEqual(current);
        await setPage('title', 'Another plan');
        await direct(engine, `UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/plan'`);
        expect(await embed()).toEqual(unproven);
        await storeVectors(engine, model, dims);
        expect(await embed()).toEqual(['embedding_complete', 'text_not_in_revision']);
      }), 120_000);

    test('in per_chunk_synopsis mode a page passes with its title and with its synopses, and a page that is never embedded keeps its source incomplete by name', () =>
      brain({ ...PLAIN, 'notes/kept.md': '---\ntype: note\ntitle: Kept\nembed_skip: true\n---\n\nThe kept body.\n' }, async ({ engine }) => {
        const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
        const model = 'openai:text-embedding-3-large';
        const embed = async (paths?: string[]) => {
          const r = await receipt(engine, paths, { embedding_enabled: true, embedding_signature: `${model}:${dims}` });
          return [r.verdict, ...r.paths.map((p) => [p.path, p.status, p.reason_code])];
        };
        const synopses = async (synopsis: string | null) => {
          configureGateway({ embedding_model: model, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'synthetic' } });
          __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array(dims).fill(synopsis ? 2 : 1)), usage: { tokens: 1 } })) as never);
          try {
            return await reembedPageWithContextualRetrieval({
              engine, pageSlug: 'notes/plan', sourceId: 'default', globalMode: 'per_chunk_synopsis',
              generateSynopsis: async () => (synopsis ? { kind: 'success', synopsis } : { kind: 'empty' }),
            });
          } finally {
            __setEmbedTransportForTests(null);
            resetGateway();
          }
        };
        const mode = async () => (await engine.executeRaw<{ mode: string }>(`SELECT contextual_retrieval_mode AS mode FROM pages WHERE slug = 'notes/plan'`))[0]!.mode;
        const plan = ['notes/plan.md', 'embedding_complete', null];
        const kept = ['notes/kept.md', 'embedding_pending', 'embed_pending'];

        expect((await synopses(null)).kind).toBe('page_fallback');
        expect([await mode(), await embed(['notes/plan.md'])]).toEqual(['title', ['pass', plan]]);
        expect((await synopses('The plan of alice-example.')).kind).toBe('success');
        expect([await mode(), await embed(['notes/plan.md'])]).toEqual(['per_chunk_synopsis', ['pass', plan]]);
        expect(await embed(['notes/kept.md'])).toEqual(['incomplete', kept]);
        expect(await embed()).toEqual(['incomplete', kept, plan]);
        await direct(engine, `UPDATE pages SET title = 'Another plan' WHERE slug = 'notes/plan'`);
        await direct(engine, `UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/plan'`);
        expect((await embed(['notes/plan']))[1]!.slice(1)).toEqual(['embedding_pending', 'embed_input_not_proven']);
      }), 120_000);
  });
}
