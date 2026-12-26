/**
 * A save that replaces a page whole (put_page, capture, a webhook or a big file) keeps what the page's header says about
 * who reads it. A line the new text leaves out stays; a value it states counts. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitConvertedDocumentFile } from '../src/commands/import-admission.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { makeIngestCaptureHandler } from '../src/core/minions/handlers/ingest-capture.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { carryStoredDbOnlyLabels } from '../src/core/page-state/db-only-fences.ts';
import { withStoredLabels } from '../src/core/persistence/label-edit.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SETTINGS: Array<[key: string, value: unknown]> = [
  ['visibility', 'private'], ['access', 'private'], ['confidentiality', 'confidential'], ['readable_by', ['alice-example']], ['pinned_question', 'Who runs the launch?'],
];
const text = (body: string, settings: Record<string, unknown> = {}) => ['---', 'type: note', 'title: Launch notes',
  ...Object.entries(settings).map(([key, value]) => `${key}: ${JSON.stringify(value)}`), '---', '', body, ''].join('\n');

function registerSuite(backend: TestBackend) {
  describe(`a save that replaces a page keeps what its header says about readers [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let auth: AuthInfo;
    let n = 0;
    const SOURCE = 'saves-example';

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-page-saves-${backend}-`));
      if (backend === 'postgres') ({ engine, close: closePg } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else engine = await connectTemplateBrain(join(home, 'database'));
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [SOURCE]);
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const client = await provider.registerClientManual('agent-example', ['client_credentials'], 'read write', [], SOURCE);
      auth = await provider.verifyAccessToken((await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token) as unknown as AuthInfo;
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    const managed = async (on: boolean) => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
    };
    /** With it on, every connection reads private pages, so it can also replace them. */
    const privateForAll = async (on: boolean) => {
      await engine.setConfig('search.remote_private_pages', on ? 'visible' : '');
      __resetPrivateVisibilityCacheForTests();
    };
    const call = async (name: string, params: Record<string, unknown>, remote: boolean) => {
      const result = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, name, params, { remote, sourceId: SOURCE, config: { engine: engine.kind } as never,
        logger: { info() {}, warn() {}, error() {} }, ...(remote ? { transport: 'http', auth } : {}) } as never));
      const said = result.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      return { isError: result.isError === true, text: said, json: result.isError ? {} : JSON.parse((result.content[0] as { text: string }).text) as Record<string, any> };
    };
    const read = async (slug: string) => (await call('get_page', { slug, include_content: true }, false)).json as { revision: string; content: string };
    /** A page from a big file is stored in parts: get_page says so to those who may read it. */
    const shows = (text: string, words: string) => text.includes(words) || text.includes('"page_body_segmented"');
    const agentReads = async (slug: string, words: string) => shows((await call('get_page', { slug }, true)).text, words);
    const header = async (slug: string) => (await engine.getPage(slug, { sourceId: SOURCE }))!.frontmatter;
    const page = async (settings: Record<string, unknown>) => {
      const slug = `notes/launch-${++n}`;
      const saved = await call('put_page', { slug, content: text('First words.', settings), request_id: randomUUID() }, false);
      expect(saved.isError ? saved.text : '').toBe('');
      return slug;
    };
    const webhook = async (slug: string, content: string) => {
      const event = { source_id: 'webhook-example', source_kind: 'webhook', source_uri: `webhook:${randomUUID()}`, received_at: new Date().toISOString(), content_type: 'text/markdown', content,
        content_hash: createHash('sha256').update(content).digest('hex'), untrusted_payload: false };
      const done = await withEnv({ GBRAIN_HOME: home }, () => makeIngestCaptureHandler(engine)({ id: ++n, name: 'ingest_capture', data: { event, slug, sourceId: SOURCE }, attempts_made: 1, idempotency_key: null,
        signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
        isActive: async () => true, readInbox: async () => [] } as never));
      expect(done.status).toBe('imported');
      return undefined;
    };
    const save = (name: 'put_page' | 'capture', remote = false) => async (slug: string, content: string) => {
      const saved = await call(name, { slug, content, expected_revision: (await read(slug)).revision, request_id: randomUUID() }, remote);
      expect(saved.isError ? saved.text : '').toBe('');
      return saved.json.labels_kept as string[] | undefined;
    };
    const bigFile = async (slug: string, content: string) => {
      const file = join(home, `${randomUUID()}.md`);
      writeFileSync(file, content);
      const done = await importStreamedMarkdownFile(engine, file, `${slug}.md`, { sourceId: SOURCE, inferFrontmatter: false, noEmbed: true, content: {} }, statSync(file), await readPageBodyPolicy(engine));
      expect(done.error ?? done.status).toBe('imported');
      return undefined;
    };
    const writers: Record<string, { write: (slug: string, content: string) => Promise<string[] | undefined>; receipt?: boolean; remote?: boolean; unmanaged?: boolean }> = {
      'put_page on the server': { write: save('put_page'), receipt: true },
      'capture on the server': { write: save('capture'), receipt: true },
      'put_page from another connection': { write: save('put_page', true), receipt: true, remote: true },
      'a webhook': { write: webhook },
      'a big file on the server': { write: bigFile, unmanaged: true },
    };

    for (const [name, writer] of Object.entries(writers)) for (const on of writer.unmanaged ? [false] : [true, false]) {
      test(`${name}, managed writes ${on ? 'on' : 'off'}`, async () => {
        await managed(on);
        await privateForAll(writer.remote === true);
        try {
          for (const [key, value] of SETTINGS) {
            // Another connection only replaces a page it may read, and without its readers it is refused.
            if (writer.remote && key === 'readable_by') continue;
            const slug = await page({ [key]: value });
            const kept = await writer.write(slug, text(`Second words ${key}.`));
            expect({ key, value: (await header(slug))[key] }).toEqual({ key, value });
            if (writer.receipt) expect(kept).toEqual([key]);
            expect(shows((await call('get_page', { slug }, false)).text, `Second words ${key}.`)).toBe(true);
            await privateForAll(false);
            expect({ key, read: await agentReads(slug, 'Second words') }).toEqual({ key, read: false });
            await privateForAll(writer.remote === true);
          }
          const all = Object.fromEntries(SETTINGS.filter(([key]) => !writer.remote || key !== 'readable_by'));
          const slug = await page(all);
          await writer.write(slug, text('Second words.'));
          expect(await header(slug)).toMatchObject(all);
          // A value the text states counts, and leaves the others.
          const opened = await page({ visibility: 'private', access: 'private' });
          expect(await writer.write(opened, text('Second words.', { visibility: 'world' }))).toEqual(writer.receipt ? ['access'] : undefined);
          // With managed writes on, a webhook is trusted less than the page, so it can't open it.
          const opens = !(name === 'a webhook' && on);
          expect(await header(opened)).toMatchObject({ visibility: opens ? 'world' : 'private', access: 'private' });
          await privateForAll(false);
          expect(await agentReads(opened, 'Second words')).toBe(opens);
          await privateForAll(writer.remote === true);
          // An open page that the text closes doesn't open again because it was open.
          const closed = await page({ visibility: 'world' });
          await writer.write(closed, text('Second words.', { access: 'private' }));
          await privateForAll(false);
          expect(await agentReads(closed, 'Second words')).toBe(false);
        } finally { await privateForAll(false); }
      }, 300_000);
    }

    test('a line that states nothing changes nothing', async () => {
      for (const on of [true, false]) {
        await managed(on);
        const cases: Array<[stored: Record<string, unknown>, text: Record<string, unknown>]> = [
          [{ pinned_question: null }, {}], [{ visibility: 'private' }, { visibility: '   ' }], [{ access: 'private' }, { access: '   ' }], [{ confidentiality: 'secret' }, { confidentiality: '   ' }],
          [{ readable_by: ['alice-example'] }, { household_audience: 'any' }], [{ access: 'private' }, { visibility: '   ' }], [{ confidentiality: 'secret' }, { visibility: '' }],
          [{ access: 'private' }, { access: 'private', visibility: ' ' }],
        ];
        for (const [stored, stated] of cases) for (const write of [save('put_page'), save('capture'), webhook]) {
          const slug = await page(stored);
          expect({ stored, read: await agentReads(slug, 'First words') }).toEqual({ stored, read: false });
          await write(slug, text('Second words.', stated));
          expect({ stored, on, has: await header(slug), read: await agentReads(slug, 'Second words') }).toMatchObject({ stored, on, has: stored, read: false });
        }
      }
    }, 300_000);

    test('a line that states nothing changes nothing in a file that is only in the database', () => {
      for (const [stored, stated] of [[{ access: 'private' }, { visibility: '   ' }], [{ access: 'private' }, { access: 'private', visibility: '' }], [{ visibility: 'private' }, { visibility: ' ' }]] as Array<Array<Record<string, unknown>>>) {
        const file = text('Second words.', stated);
        const kept = parseMarkdown(withStoredLabels(file, stored, parseMarkdown(file).frontmatter)!).frontmatter;
        const carried = { ...parseMarkdown(file).frontmatter };
        carryStoredDbOnlyLabels(carried, stored);
        for (const header of [kept, carried]) expect({ visibility: header.visibility, access: header.access }).toEqual({ visibility: stored!.visibility, access: stored!.access });
      }
      const file = text('Second words.', { access: 'private' });
      expect(withStoredLabels(file, { access: 'private' }, parseMarkdown(file).frontmatter)).toBeNull();
    });

    test('a page that asks for private in another spelling is private after a save', async () => {
      for (const on of [true, false]) {
        await managed(on);
        const slug = await page({});
        await engine.transaction(async tx => {
          await tx.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await tx.executeRaw(`UPDATE pages SET frontmatter=frontmatter || '{"Visibility":"private"}'::jsonb WHERE source_id=$1 AND slug=$2`, [SOURCE, slug]);
          await tx.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);
        });
        await save('put_page')(slug, text('Second words.'));
        expect({ on, visibility: (await header(slug)).visibility, read: await agentReads(slug, 'Second words') }).toEqual({ on, visibility: 'private', read: false });
      }
    }, 120_000);

    test('an imported document that changed keeps them', async () => {
      for (const on of [true, false]) {
        await managed(on);
        const file = join(home, `figures-${++n}.csv`);
        const load = (rows: string) => { writeFileSync(file, `name,plan\n${rows}\n`); return withEnv({ GBRAIN_HOME: home }, () => admitConvertedDocumentFile(engine, file, `figures-${n}.csv`, { sourceId: SOURCE, noEmbed: true })); };
        const { slug } = await load('alice-example,quokkaone');
        const got = await read(slug);
        const saved = await call('put_page', { slug, expected_revision: got.revision, content: got.content.replace('---\n', '---\nvisibility: private\nreadable_by: [alice-example]\n'), request_id: randomUUID() }, false);
        expect(saved.isError ? saved.text : '').toBe('');
        // A note somebody edited is kept as it is (#13416), and a changed header is an edit.
        await expect(load('alice-example,quokkatwo')).rejects.toMatchObject({ reason: 'note_edited' });
        expect(await header(slug)).toMatchObject({ visibility: 'private', readable_by: ['alice-example'] });
        expect((await read(slug)).content).toContain('quokkaone');
        expect(await agentReads(slug, 'quokkaone')).toBe(false);
      }
    }, 120_000);

    test('a new page and a page brought back after its deletion get only what their text states', async () => {
      await managed(true);
      const slug = await page({ visibility: 'private' });
      const removed = await call('delete_page', { slug, expected_revision: (await read(slug)).revision }, false);
      expect(removed.isError).toBe(false);
      const [row] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2', [SOURCE, slug]);
      const saved = await call('put_page', { slug, content: text('Second words.'), expected_revision: row!.revision, request_id: randomUUID() }, false);
      expect(saved.isError ? saved.text : '').toBe('');
      expect(saved.json).not.toHaveProperty('labels_kept');
      expect(await header(slug)).not.toHaveProperty('visibility');
    }, 120_000);

    test('an earlier version of the page brings its text back, not its missing lines', async () => {
      for (const on of [true, false]) {
        await managed(on);
        const slug = await page({});
        await save('put_page')(slug, text('Second words.', { visibility: 'private', readable_by: ['alice-example'] }));
        const versions = (await call('get_versions', { slug }, false)).json as unknown as Array<{ id: number }>;
        const reverted = await call('revert_version', { slug, version_id: versions.at(-1)!.id, expected_revision: (await read(slug)).revision, request_id: randomUUID() }, false);
        expect(reverted.isError ? reverted.text : '').toBe('');
        expect(reverted.json.labels_kept).toEqual(['visibility', 'readable_by']);
        expect((await read(slug)).content).toContain('First words.');
        expect(await header(slug)).toMatchObject({ visibility: 'private', readable_by: ['alice-example'] });
      }
    }, 120_000);

    test('edit_page takes a line out on purpose', async () => {
      await managed(true);
      const slug = await page({ visibility: 'private' });
      const { revision, content } = await read(slug);
      const line = content.split('\n').find(l => l.startsWith('visibility:'))!;
      const saved = await call('edit_page', { slug, expected_revision: revision, edits: [{ old_text: `${line}\n`, new_text: '' }], request_id: randomUUID() }, false);
      expect(saved.isError ? saved.text : '').toBe('');
      expect(await header(slug)).not.toHaveProperty('visibility');
    }, 120_000);
  });
}

for (const backend of testBackends()) registerSuite(backend);
