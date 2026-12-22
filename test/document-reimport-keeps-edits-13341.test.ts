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
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, resetPgliteStateNarrow } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';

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

    test('an edited note is kept when the document has changed, and the new version is reported as not imported', async () => {
      await edit(`${await markdownOf()}\n\n${REMARK}\n`);
      const before = await pageOf(engine);
      saveDocument(14);
      const { counts, said } = await importFolder(engine, dir);
      expect(counts).toEqual({ imported: 0, skipped: 1, errors: 1 });
      expect(said).toContain('the new version of the document was not imported');
      expect(said).toContain('gbrain import <file> --slug <new slug> --source default --no-embed');
      expect(said).toContain(`gbrain delete ${SLUG} --source-id default --expected-revision ${await revisionOf(engine)}`);
      expect(await pageOf(engine)).toEqual(before);

      await engine.softDeletePage(SLUG, { sourceId: 'default' });
      expect((await importFolder(engine, dir)).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
      expect((await pageOf(engine)).compiled_truth).toContain('| Widget | 14 |');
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

  describe(`a document imported again into a managed brain (${kind})`, () => {
    test('what was written in the note stays in the page and in its file; an untouched or deleted note follows the document', () =>
      managedBrain(async ({ engine, ctx, root }) => {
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

        const content = `${serializePageToMarkdown(await pageOf(engine), []).trimEnd()}\n\n${REMARK}\n`;
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SLUG, request_id: randomUUID(), content,
          ingested_via: 'import-document', expected_revision: await revisionOf(engine) } });
        expect((await importFolder(engine, dir)).counts).toEqual({ imported: 0, skipped: 1, errors: 0 });
        expect(await inBoth(REMARK)).toEqual([true, true]);
      }, {
        databaseUrl: kind === 'postgres' ? process.env.DATABASE_URL : undefined,
        setup: ({ root }) => { fs.writeFileSync(path.join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); },
      }), 120_000);
  });
}
