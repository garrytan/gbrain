/** #13341: importing a document again never takes out what was written in its note since the last import. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runImport } from '../src/commands/import.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, resetPgliteStateNarrow } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { testWaitMs } from './helpers/wait-for.ts';

const SLUG = 'prices-csv';
const REMARK = 'The supplier confirmed this price.';
const csv = (price: number): string => `item,price\nWidget,${price}\n`;

const pageOf = async (engine: BrainEngine) => (await engine.getPage(SLUG, { sourceId: 'default' }))!;
const revisionOf = async (engine: BrainEngine) => (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.revision;

/** Imports the folder again and returns the counts with what it printed about the note. */
async function importFolder(engine: BrainEngine, dir: string) {
  const said: string[] = [];
  const write = spyOn(process.stderr, 'write').mockImplementation((chunk) => (said.push(String(chunk)), true));
  const error = spyOn(console, 'error').mockImplementation((...args) => void said.push(args.join(' ')));
  try {
    const { imported, skipped, errors } = await runImport(engine, [dir, '--convert-documents', '--no-embed']);
    return { counts: { imported, skipped, errors }, said: said.join('\n').split('\n').filter((line) => line.includes(SLUG)).join('\n') };
  } finally {
    write.mockRestore();
    error.mockRestore();
  }
}

for (const kind of testBackends()) {
  describe(`a document imported again (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let dir: string;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    }, 240_000);
    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      if (close) await close(); else await engine.disconnect();
    }, 60_000);
    beforeEach(async () => {
      await disposePersistenceConsumer(engine);
      if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
      else await resetPgliteStateNarrow(engine, ['sources', 'config']);
      dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'gbrain-reimport-13341-'));
      saveDocument(12);
      expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const saveDocument = (price: number): void => fs.writeFileSync(path.join(dir, 'prices.csv'), csv(price));
    const markdownOf = async (): Promise<string> => serializePageToMarkdown(await pageOf(engine), []).trimEnd();
    const edit = async (markdown: string, author?: string): Promise<void> => {
      const { status } = await importFromContent(engine, SLUG, markdown, { noEmbed: true, sourceId: 'default', ingested_via: author });
      expect(status).toBe('imported');
    };

    test('an edited note is left alone when the document has not changed', async () => {
      await edit(`${await markdownOf()}\n\n${REMARK}\n`);
      const before = await pageOf(engine);
      const { counts, said } = await importFolder(engine, dir);
      expect(counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
      expect(said).toContain(`Kept the note "${SLUG}"`);
      expect(await pageOf(engine)).toEqual(before);
    });

    test('an edited note is kept when the document has changed, and the document is reported as not imported', async () => {
      await edit(`${await markdownOf()}\n\n${REMARK}\n`);
      const before = await pageOf(engine);
      saveDocument(14);
      const { counts, said } = await importFolder(engine, dir);
      expect(counts).toEqual({ imported: 0, skipped: 1, errors: 1 });
      expect(said).toContain(`The note "${SLUG}" in source "default" was edited after "prices.csv" was imported. The note was kept, and the document was not imported.`);
      // A command in this message would leave out the brain the person selected.
      expect(said).not.toMatch(/gbrain (import|delete|get)/);
      expect(await pageOf(engine)).toEqual(before);

      await engine.softDeletePage(SLUG, { sourceId: 'default' });
      expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
      expect((await pageOf(engine)).compiled_truth).toContain('| Widget | 14 |');
    });

    test('an edited note that lost its record of the document is kept, and nothing is said about a new version', async () => {
      await edit(`${(await markdownOf()).replace(/^original_sha256: .*\n/m, '')}\n\n${REMARK}\n`);
      const before = await pageOf(engine);
      expect(before.frontmatter.original_sha256).toBeUndefined();
      const { counts, said } = await importFolder(engine, dir);
      expect(counts).toEqual({ imported: 0, skipped: 1, errors: 1 });
      expect(said).toContain('The note was kept, and the document was not imported.');
      expect(said).not.toContain('version');
      expect(await pageOf(engine)).toEqual(before);
    });

    test('a new title counts as an edit', async () => {
      await edit((await markdownOf()).replace(/^title: .*$/m, 'title: Prices agreed in June'));
      await importFolder(engine, dir);
      expect((await pageOf(engine)).title).toBe('Prices agreed in June');
    });

    test('a note nobody edited follows the document, also after a tag', async () => {
      await engine.addTag(SLUG, 'suppliers', { sourceId: 'default' });
      for (const price of [14, 15]) {
        saveDocument(price);
        expect(await importFolder(engine, dir)).toEqual({ counts: { imported: 1, skipped: 0, errors: 0 }, said: '' });
        expect((await pageOf(engine)).compiled_truth).toContain(`| Widget | ${price} |`);
      }
      const before = await pageOf(engine);
      expect(await importFolder(engine, dir)).toEqual({ counts: { imported: 0, skipped: 1, errors: 0 }, said: '' });
      expect(await pageOf(engine)).toEqual(before);
    });

    test('a note nobody edited is corrected when the converter now reads the same document better', async () => {
      await edit((await markdownOf()).replace('| Widget | 12 |', '| Widget | misread |'), 'import-document');
      expect(await importFolder(engine, dir)).toEqual({ counts: { imported: 1, skipped: 0, errors: 0 }, said: '' });
      expect((await pageOf(engine)).compiled_truth).toContain('| Widget | 12 |');
    });
  });

  describe(`a fact remembered on a document's note (${kind})`, () => {
    test('stays in the note, also when the caller passes back where the note came from', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        ctx.writeWaitMs = testWaitMs(30_000);
        const slug = 'projects/prices-csv';
        const dir = path.join(process.env.GBRAIN_HOME!, 'documents');
        fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'projects', 'prices.csv'), csv(12));
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
        for (const [key, fact] of [['ingested_via', 'The supplier confirmed a discount.'], ['content_author', 'The supplier moved to Lyon.']] as const) {
          await operationsByName.remember!.handler(ctx, { fact, entity: slug, provenance: 'call', request_id: randomUUID(), [key]: 'import-document' });
          expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
          expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).toContain(fact);
          expect(fs.readFileSync(path.join(root, `${slug}.md`), 'utf8')).toContain(fact);
        }
      }, {
        databaseUrl: kind === 'postgres' ? process.env.DATABASE_URL : undefined,
        setup: ({ root }) => { fs.writeFileSync(path.join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); },
      }), 120_000);
  });

  describe(`a document imported again into a managed brain (${kind})`, () => {
    test('what was written in the note stays in the page and in its file; an untouched, queued or deleted note follows the document', () =>
      managedBrain(async ({ engine, ctx, root }) => {
        ctx.writeWaitMs = testWaitMs(30_000);
        const dir = path.join(process.env.GBRAIN_HOME!, 'documents');
        const inBoth = async (text: string): Promise<boolean[]> =>
          [(await pageOf(engine)).compiled_truth, fs.readFileSync(path.join(root, `${SLUG}.md`), 'utf8')].map((copy) => copy.includes(text));
        fs.mkdirSync(dir);
        for (const price of [12, 14]) {
          fs.writeFileSync(path.join(dir, 'prices.csv'), csv(price));
          expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
          expect(await inBoth(`| Widget | ${price} |`)).toEqual([true, true]);
        }
        await submitPageMutation(ctx, { operation: 'append_page', params: { slug: SLUG, request_id: randomUUID(), text: REMARK } });
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
        expect(await inBoth(REMARK)).toEqual([true, true]);
        fs.writeFileSync(path.join(dir, 'prices.csv'), csv(15));
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 1 });
        expect(await inBoth(REMARK)).toEqual([true, true]);
        expect(await inBoth('| Widget | 14 |')).toEqual([true, true]);

        await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: SLUG, request_id: randomUUID(), expected_revision: await revisionOf(engine) } });
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
        expect(await inBoth('| Widget | 15 |')).toEqual([true, true]);

        const put = async (content: string) => ({ slug: SLUG, request_id: randomUUID(), content, source_kind: 'document-import',
          source_uri: 'prices.csv', ingested_via: 'import-document', expected_revision: await revisionOf(engine) });
        const markdown = serializePageToMarkdown(await pageOf(engine), []).trimEnd();
        await submitPageMutation(ctx, { operation: 'put_page', documentImport: true, params: await put(markdown.replace('| Widget | 15 |', '| Widget | queued |')) });
        expect(await inBoth('| Widget | queued |')).toEqual([true, true]);
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
        expect(await inBoth('| Widget | 15 |')).toEqual([true, true]);

        for (const remote of [false, true]) {
          const remark = `${REMARK} Written by a ${remote ? 'remote' : 'local'} caller.`;
          await operationsByName.put_page!.handler({ ...ctx, remote }, await put(`${markdown}\n\n${remark}\n`));
          expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
          expect(await inBoth(remark)).toEqual([true, true]);
        }

        const write = async (operation: string, params: Record<string, unknown>) => {
          const { page, revision } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
          expect(page.ingested_via).toBe('import-document');
          await operationsByName[operation]!.handler(ctx, { slug: SLUG, request_id: randomUUID(), expected_revision: revision,
            ingested_via: page.ingested_via, ...params });
        };
        for (const [operation, remark, params] of [
          ['edit_page', 'Written with edit_page.', { edits: [{ old_text: 'Widget', new_text: 'Widget (Written with edit_page.)' }] }],
          ['capture', 'Written with capture.', { content: `${markdown}\n\nWritten with capture.\n` }],
          ['put_page', 'Written with content_author.', { content: `${markdown}\n\nWritten with content_author.\n`, content_author: 'import-document' }],
        ] as const) {
          await submitPageMutation(ctx, { operation: 'put_page', documentImport: true, params: await put(markdown) });
          await write(operation, params);
          expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
          expect(await inBoth(remark)).toEqual([true, true]);
        }

        await submitPageMutation(ctx, { operation: 'put_page', documentImport: true, params: await put(markdown) });
        // `documentImport` leaves the name in the request, as admission did before this rule.
        await submitPageMutation(ctx, { operation: 'edit_page', documentImport: true, params: { slug: SLUG, request_id: randomUUID(),
          ingested_via: 'import-document', expected_revision: await revisionOf(engine), edits: [{ old_text: 'Widget', new_text: 'Widget (queued before the upgrade)' }] } });
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
        expect(await inBoth('queued before the upgrade')).toEqual([true, true]);
      }, {
        databaseUrl: kind === 'postgres' ? process.env.DATABASE_URL : undefined,
        setup: ({ root }) => { fs.writeFileSync(path.join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); },
      }), 120_000);
  });
}
