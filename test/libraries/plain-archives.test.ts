/**
 * Archives without a manifest: files that aren't records, exact copies, and
 * runs that stop at the request limit.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LibraryCallerDescriptor } from '../../src/core/libraries/grants.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { StorageObjectHead, StorageObjectMeta } from '../../src/core/storage.ts';
import { attachLibraryHost, indexLibraryHost, reopenCitationHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';

const OWNER: LibraryCallerDescriptor = { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false };
const record = (id: string, text: string) => JSON.stringify({
  doc_id: id, article_title: `Depot ${id}`, section: 'History', revision_id: `r-${id}`, revision_timestamp: '1906-04-19T12:00:00Z', text,
});
const file = (id: string, text = `Depot ${id} sheltered refugees.`) => Buffer.from(`${record(id, text)}\n`);

let engine: PGLiteEngine;
let root: string;
let store: CountingMockS3Storage;
let slug = '';
let home = '';
let n = 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-lib-plain-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  slug = `plain-${++n}`;
  home = join(root, slug);
  mkdirSync(home);
  store = new CountingMockS3Storage();
  await attachLibraryHost(engine, {
    librarySlug: slug, title: slug, adapterId: 'wiki-revision-v1', backend: 's3', bucketUri: `s3://plain-archive-${n}`,
    endpoint: 'https://s3.example.com', allowedPrefixes: ['*'], configuredBackupBucket: null, gbrainHome: home,
  });
});

const index = (opts: { maxRequests?: number; storage?: CountingMockS3Storage } = {}) => indexLibraryHost(engine, {
  librarySlug: slug, gbrainHome: home, storageOverride: opts.storage ?? store, maxRequests: opts.maxRequests,
});
const search = (query: string) => searchLibrariesHost(engine, {
  query, caller: OWNER, requestedSlugs: [slug], explicitScope: true, limitPerLibrary: 10, gbrainHome: home,
});
const titles = async (query: string) => (await search(query)).items.map((i) => i.title).sort();
const title = (id: string) => `Depot ${id} — History`;
const reads = () => store.downloadCalls.length + store.rangeCalls.length + store.streamCalls.length;

describe('files that are not records', () => {
  test('a README, a .DS_Store and a macOS "._" file are passed over and named', async () => {
    store.putObject('.DS_Store', Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31, 0, 0]));
    store.putObject('README.md', Buffer.from('# Relief depots\n\nScanned in 2019.\n'));
    store.putObject('settings.json', Buffer.from('{\n  "scanner": "flatbed"\n}\n'));
    store.putObject('._a.jsonl', Buffer.from([0, 5, 0x16, 7, 0, 2, 0, 0]));
    store.putObject('a.jsonl', file('a'));
    const done = await index();
    expect(done).toMatchObject({ status: 'indexed', documents_indexed: 1, objects_total: 5 });
    expect(done.files_without_records).toEqual(['.DS_Store', '._a.jsonl', 'README.md', 'settings.json']);
    expect(await titles('sheltered refugees')).toEqual([title('a')]);
    expect((await search('zeppelin')).coverage.map((c) => c.state)).toEqual(['unknown_inventory']);
    expect((await index()).status).toBe('up_to_date');
  }, 60_000);

  test('a damaged record still stops the index, and the error names its file', async () => {
    store.putObject('a.jsonl', file('a'));
    store.putObject('b.jsonl', Buffer.from(record('b', 'cut short').slice(0, 40)));
    await expect(index()).rejects.toThrow('b.jsonl');
    store.objects.delete('b.jsonl');
    store.putObject('records.txt', Buffer.from(`${record('c', 'whole')}\n${record('d', 'cut short').slice(0, 40)}\n`));
    await expect(index()).rejects.toThrow('records.txt');
    store.putObject('records.txt', Buffer.from(`\n${JSON.stringify({ title: 'Depot c', text: 'whole' })}\n${record('d', 'cut short').slice(0, 40)}\n`));
    await expect(index()).rejects.toThrow('records.txt');
    store.putObject('records.txt', Buffer.from(`${record('c', 'cut short').slice(0, 40)}\n`));
    await expect(index()).rejects.toThrow('records.txt');
  }, 60_000);

  test('an archive in which no file has records is refused, not published empty', async () => {
    store.putObject('README.md', Buffer.from('# Relief depots\n'));
    store.putObject('notes.txt', Buffer.from('Nothing to index.\n'));
    await expect(index()).rejects.toMatchObject({ code: 'library_adapter_not_found' });
  }, 60_000);
});

describe('exact copies', () => {
  test('are indexed once, and the citation reopens', async () => {
    store.putObject('a.jsonl', file('a'));
    store.putObject('backup/a.jsonl', file('a'));
    store.putObject('b.jsonl', file('b'));
    const done = await index();
    expect(done).toMatchObject({ status: 'indexed', documents_indexed: 2, objects_total: 3 });
    expect(done.files_without_records).toBeUndefined();
    const { items } = await search('sheltered refugees');
    expect(items.map((i) => i.title).sort()).toEqual([title('a'), title('b')]);
    for (const item of items) {
      const reopened = await reopenCitationHost(engine, { citationId: item.citation_id, caller: OWNER, gbrainHome: home, storageOverride: store });
      expect(JSON.stringify(reopened)).toContain('sheltered refugees');
    }
  }, 60_000);

  test('take over when the first file is removed, between runs or before a run was finished', async () => {
    store.putObject('a.jsonl', file('a'));
    store.putObject('b.jsonl', file('a'));
    store.putObject('c.jsonl', Buffer.from(record('c', 'cut short').slice(0, 40)));
    await expect(index()).rejects.toThrow('c.jsonl');
    store.objects.delete('a.jsonl');
    store.putObject('c.jsonl', file('c'));
    store.putObject('d.jsonl', file('c'));
    expect((await index()).status).toBe('indexed');
    expect(await titles('sheltered refugees')).toEqual([title('a'), title('c')]);
    store.objects.delete('c.jsonl');
    expect((await index()).status).toBe('indexed');
    expect(await titles('sheltered refugees')).toEqual([title('a'), title('c')]);
  }, 60_000);
});

describe('runs and reruns', () => {
  test('an archive with more files than one run may request is finished over several runs', async () => {
    for (let i = 0; i < 30; i++) store.putObject(`f${String(i).padStart(2, '0')}.jsonl`, file(`x${i}`));
    let runs = 0;
    for (;;) {
      runs++;
      try {
        expect((await index({ maxRequests: 25 })).status).toBe('indexed');
        break;
      } catch (err) {
        expect(err).toMatchObject({ code: 'library_index_interrupted' });
        if (runs > 8) throw err;
      }
    }
    expect(runs).toBeGreaterThan(1);
    expect(new Set(store.headCalls).size).toBe(30);
    expect(await titles('sheltered refugees')).toHaveLength(10);
  }, 120_000);

  test('a file that changed between two runs of an unfinished index still stops it', async () => {
    store.putObject('a.jsonl', file('a', 'first text'));
    store.putObject('b.jsonl', Buffer.from(record('b', 'cut short').slice(0, 40)));
    await expect(index()).rejects.toThrow('b.jsonl');
    store.putObject('a.jsonl', file('a', 'cured hams'));
    store.putObject('b.jsonl', file('b'));
    await expect(index()).rejects.toMatchObject({ code: 'library_stream_prefix_mismatch' });
  }, 60_000);

  test('a local archive is resumed without a request for each file, and a replaced file with the same size and time stops it', async () => {
    const corpus = join(root, `${slug}-corpus`);
    const local = `${slug}-local`;
    mkdirSync(corpus);
    writeFileSync(join(corpus, 'a.jsonl'), file('a', 'first text'));
    utimesSync(join(corpus, 'a.jsonl'), 1_766_000_000, 1_766_000_000);
    writeFileSync(join(corpus, 'b.jsonl'), record('b', 'cut short').slice(0, 40));
    await attachLibraryHost(engine, { librarySlug: local, title: local, adapterId: 'wiki-revision-v1', backend: 'local', bucketUri: corpus, configuredBackupBucket: null, gbrainHome: home });
    const run = () => indexLibraryHost(engine, { librarySlug: local, gbrainHome: home });
    await expect(run()).rejects.toThrow('b.jsonl');

    writeFileSync(join(corpus, 'new'), file('a', 'cured hams'));
    utimesSync(join(corpus, 'new'), 1_766_000_000, 1_766_000_000);
    expect(statSync(join(corpus, 'new')).size).toBe(statSync(join(corpus, 'a.jsonl')).size);
    renameSync(join(corpus, 'a.jsonl'), join(root, `${slug}-old`));
    renameSync(join(corpus, 'new'), join(corpus, 'a.jsonl'));
    writeFileSync(join(corpus, 'b.jsonl'), file('b'));
    await expect(run()).rejects.toMatchObject({ code: 'library_stream_prefix_mismatch' });

    rmSync(join(corpus, 'a.jsonl'));
    renameSync(join(root, `${slug}-old`), join(corpus, 'a.jsonl'));
    const done = await run();
    expect(done).toMatchObject({ status: 'indexed', objects_total: 2 });
    expect(done.requests).toBeLessThan(5);
  }, 60_000);

  test('nothing is read again when only the listed time is more precise, and a changed or removed file is noticed', async () => {
    class PreciseListing extends CountingMockS3Storage {
      override async listWithMeta(prefix: string): Promise<StorageObjectMeta[]> {
        return (await super.listWithMeta(prefix)).map((o) => ({ ...o, lastModifiedMs: 1_766_000_000_123 }));
      }
      override async headMeta(key: string): Promise<StorageObjectHead | null> {
        const head = await super.headMeta(key);
        return head && { ...head, lastModifiedMs: 1_766_000_000_000 };
      }
    }
    store = new PreciseListing();
    store.putObject('a.jsonl', file('a', 'first text'));
    store.putObject('b.jsonl', file('b', 'first text'));
    expect((await index()).status).toBe('indexed');
    const before = reads();
    expect((await index()).status).toBe('up_to_date');
    expect(reads()).toBe(before);

    store.putObject('a.jsonl', file('a', 'cured hams'));
    expect((await index()).status).toBe('indexed');
    expect(await titles('cured hams')).toEqual([title('a')]);
    store.objects.delete('a.jsonl');
    expect((await index()).status).toBe('indexed');
    expect(await titles('cured hams')).toEqual([]);
    expect(await titles('first text')).toEqual([title('b')]);
  }, 60_000);
});
