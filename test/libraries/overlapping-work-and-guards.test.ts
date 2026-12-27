/**
 * What happens to an attached library's files and answers when a disconnect, a new attach, an index run, a grant or a
 * search overlap, and what its guards do with a damaged config file, an outside adapter that disagrees with itself, or
 * a library that was never indexed. Runs on PGLite and Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import postgres from '#postgres';
import { disconnectLibraryRows, selectLibraryGrants, upsertLibraryGrantRow } from '../../src/core/engine-sql/libraries.ts';
import { capabilityMissing } from '../../src/core/engine-capability-errors.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { formatLocatorCanonical } from '../../src/core/libraries/citation-id.ts';
import { catalogPath, lookupPinBySnapshotAndRevision, openLibraryCatalog, readCatalogState } from '../../src/libraries/catalog.ts';
import { resolveAdaptersRoot, createSubprocessAdapter, inspectInstalledAdapterDir, trustInstalledAdapter } from '../../src/libraries/adapter-ipc.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { runLibrary } from '../../src/commands/library.ts';
import { assertNotBackupBucketCollision, attachLibraryHost, disconnectLibraryHost, evictLibraryCacheHost, grantLibraryHost, indexLibraryHost, openReadOnlyLibraryStorage, resolveLibraryCaller, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const dirs: string[] = [];
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const news = () => { const d = temp('lib-news-'); writeFileSync(join(d, 'issue.jsonl'), JSON.stringify({ headline: 'Relief Fund', text: 'earthquake relief fund arrived at Ferry Building', issue_date: '1906-04-18', page: 1 }) + '\n'); return d; };

for (const backend of testBackends()) {
  describe(`overlapping library work and damaged inputs (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    let databaseUrl = '';
    const reset = async () => { for (const s of ['DELETE FROM library_session_taint', 'DELETE FROM library_grants', 'DELETE FROM libraries', "DELETE FROM config WHERE key LIKE 'libraries.%'"]) await engine.executeRaw(s); };
    const attachNews = (slug: string, corpus: string, home: string) => attachLibraryHost(engine, { librarySlug: slug, title: 'Archive', adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: corpus, gbrainHome: home });
    const before = (hook: (sql: string) => Promise<void>) => new Proxy(engine, { get(t, p) { if (p === 'executeRaw') return async (sql: string, params?: unknown[]) => { await hook(sql); return t.executeRaw(sql, params as never); }; const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; } }) as BrainEngine;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    }, 240_000);
    beforeEach(reset);
    afterAll(async () => { await close?.(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

    test('an unreadable config.json stops the folder guard and the backup-bucket guard', async () => {
      const home = temp('lib-config-'); mkdirSync(join(home, '.gbrain')); writeFileSync(join(home, '.gbrain', 'config.json'), '{ invalid json');
      const corpus = news();
      await withEnv({ GBRAIN_HOME: home }, async () => {
        expect(() => openReadOnlyLibraryStorage({ backend: 'local', localPath: corpus })).toThrow();
        expect(() => assertNotBackupBucketCollision({ bucketUri: 's3://bucket-example/archive' })).toThrow();
      });
    });

    test('a brain without raw SQL still answers when the attached marker is set', async () => {
      await engine.setConfig('embedding_disabled', 'true'); await engine.setConfig('libraries.attached', '1');
      const caps = new Set([...engine.capabilities].filter((c) => c !== 'raw_sql'));
      const e = new Proxy(engine, { get(t, p) { if (p === 'capabilities') return caps; if (p === 'executeRaw') return () => Promise.reject(capabilityMissing('raw_sql', 'executeRaw')); const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; } });
      const ctx = { engine: e, remote: false, transport: 'cli' } as unknown as OperationContext;
      for (const op of ['search', 'query', 'recall']) expect(await operationsByName[op]!.handler(ctx, { query: 'test' })).toBeDefined();
    });

    test('an index that loses to a disconnect and reattach keeps the new files', async () => {
      const home = temp('lib-publish-'), corpus = news(); const lib = await attachNews('race-pub', corpus, home); let done = false;
      const e = before(async (sql) => { if (done || !/SET active_snapshot_id = \$2/.test(sql)) return; done = true; await disconnectLibraryHost(engine, 'race-pub', { gbrainHome: home }); await attachNews('race-pub', corpus, home); });
      await expect(indexLibraryHost(e, { librarySlug: 'race-pub', gbrainHome: home })).rejects.toMatchObject({ code: 'library_index_interrupted' });
      expect(done).toBe(true); expect(existsSync(resolveLibraryDir(home, lib.library_id))).toBe(true);
    });

    test('a disconnect that loses to a reattach keeps the new files', async () => {
      const home = temp('lib-disconnect-'), corpus = news(); const lib = await attachNews('race-dis', corpus, home); await indexLibraryHost(engine, { librarySlug: 'race-dis', gbrainHome: home });
      let state = 0;
      const e = before(async (sql) => { if (state === 0 && /disconnect_epoch = disconnect_epoch \+ 1/.test(sql)) { state = 1; return; } if (state === 1 && /FROM libraries/.test(sql)) { state = 2; await attachNews('race-dis', corpus, home); } });
      const res = await disconnectLibraryHost(e, 'race-dis', { gbrainHome: home });
      if (state === 1) await attachNews('race-dis', corpus, home);
      expect(res.local_files_removed).toBe(false); expect(existsSync(resolveLibraryDir(home, lib.library_id))).toBe(true);
    });

    test('a search across a disconnect and reattach returns no text', async () => {
      const home = temp('lib-search-'), corpus = news(); await attachNews('race-search', corpus, home); await indexLibraryHost(engine, { librarySlug: 'race-search', gbrainHome: home });
      const ask = { query: 'Ferry Building', caller: resolveLibraryCaller({ remote: false }), gbrainHome: home, explicitScope: true };
      expect((await searchLibrariesHost(engine, ask)).items.length).toBe(1);
      const raced = await searchLibrariesHost(engine, { ...ask, onBeforeDeliveryCheck: async () => { await disconnectLibraryHost(engine, 'race-search', { gbrainHome: home }); await attachNews('race-search', corpus, home); } });
      expect(raced.items).toEqual([]);
    });

    test('an adapter cannot name a different place than its locator, and may report bz2_multistream', async () => {
      const home = temp('lib-adapter-'), dir = join(resolveAdaptersRoot(home), 'odd-v1'); mkdirSync(dir, { recursive: true });
      const locator = { mode: 'raw_bytes', rawStart: 0, rawEnd: 4, sliceSha256_16: 'a'.repeat(16) };
      const doc = { doc_canonical_key: 'k', title: 't', body: 'b', doc_date: null, doc_type: 'x', text_origin: 'archive', evidence_kind: 'reference', evidence_group: 'g', evidence_group_label: 'G', ocr_status: 'not_applicable', locator, locator_canonical: 'raw:900:999', frame_start: 0, frame_end: 4, inner_start: 0, inner_end: 4, slice_sha256: 'a'.repeat(64) };
      writeFileSync(join(dir, 'index.ts'), `import { readFileSync } from 'node:fs'; const r = JSON.parse(readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify({ ok: true, result: r.op === 'detect' ? { matched: true, confidence: 1, framing: 'bz2_multistream' } : [${JSON.stringify(doc)}] }) + '\\n');`);
      writeFileSync(join(dir, 'adapter.json'), JSON.stringify({ protocol_version: 'library-adapter-v1', adapter_id: 'odd-v1', version: '1.0.0', description: 'd', default_evidence_group: 'g', default_evidence_group_label: 'G', entrypoint: 'index.ts', command: [process.execPath, '{entrypoint}'] }));
      trustInstalledAdapter('odd-v1', home); const a = createSubprocessAdapter(inspectInstalledAdapterDir(dir, home));
      const docs = await a.parseObject({ librarySlug: 's', objectKey: 'o', objectSha256: 'a'.repeat(64), framing: 'raw', bytes: Buffer.from('hello') } as never);
      expect(docs[0]!.locator_canonical).toBe(formatLocatorCanonical(locator as never));
      expect((await a.detect({ keys: ['x.bz2'] } as never)).framing).toBe('bz2_multistream');
    });

    test('a pinned lookup survives a quote in the title and reports coverage', async () => {
      const home = temp('lib-pin-'), corpus = temp('lib-wiki-');
      writeFileSync(join(corpus, 'wiki.jsonl'), JSON.stringify({ article_title: 'Gate"s Park', revision_id: 'rev-1906', section_path: 'History', text: 'Temporary tent camps housed residents near the Gate.' }) + '\n');
      const lib = await attachLibraryHost(engine, { librarySlug: 'pin-lib', title: 'Pins', adapterId: 'wiki-revision-v1', backend: 'local', bucketUri: corpus, gbrainHome: home }); await indexLibraryHost(engine, { librarySlug: 'pin-lib', gbrainHome: home });
      const db = openLibraryCatalog(resolveLibraryDir(home, lib.library_id), { readonly: true }); const row = lookupPinBySnapshotAndRevision(db, { snapshotId: readCatalogState(db).active_snapshot_id! })[0]!; db.close();
      const res = await searchLibrariesHost(engine, { query: '???', caller: resolveLibraryCaller({ remote: false }), gbrainHome: home, explicitScope: true, libraryPins: [{ library_slug: 'pin-lib', snapshot_id: row.snapshot_id, object_sha256: row.object_sha256, citation_id: row.citation_id, revision_id: 'rev-1906', grant_epoch: 1 }] });
      expect(res.items.length).toBe(1);
      expect(res.coverage.some((c) => c.state === 'unknown_inventory' && c.do_not_infer_silence)).toBe(true);
      expect(res.items[0]!.excerpt).toContain('tent camps');
    });

    test('status and evict leave an attached library that was never indexed alone', async () => {
      const home = temp('lib-status-'), lib = await attachNews('never-indexed', news(), home), dir = resolveLibraryDir(home, lib.library_id);
      expect((await evictLibraryCacheHost(engine, 'never-indexed', { gbrainHome: home })).removed_entries).toBe(0);
      expect(existsSync(dir)).toBe(false);
      mkdirSync(dir, { recursive: true });
      await runLibrary(engine, ['status', 'never-indexed', '--home', home, '--json']);
      await runLibrary(engine, ['cache', 'status', 'never-indexed', '--home', home, '--json']);
      expect(existsSync(catalogPath(dir))).toBe(false);
    });

    // PGLite has one connection, so only Postgres can hold the disconnect open while the grant arrives.
    if (backend === 'postgres') test('access given while another connection is disconnecting the library is refused', async () => {
      const corpus = temp('lib-grant-archive-'), home = temp('lib-grant-home-');
      writeFileSync(join(corpus, 'issue.jsonl'), JSON.stringify({ headline: 'T', text: 'hello', issue_date: '1906-04-18', page: 1 }) + '\n');
      const lib = await attachLibraryHost(engine, { librarySlug: 'pg-race', title: 'A', adapterId: 'newspaper-ocr-v1', backend: 'local', bucketUri: corpus, gbrainHome: home });
      await grantLibraryHost(engine, 'pg-race', 'member:alice-example');
      const other = postgres(databaseUrl, { max: 1, prepare: false });
      let grant: Promise<unknown>; let settled = false;
      try {
        await other.begin(async (tx) => {
          await disconnectLibraryRows({ executeRaw: (sql: string, params?: unknown[]) => tx.unsafe(sql, params as never) } as never, lib.library_id, 'cli');
          grant = upsertLibraryGrantRow(engine, lib.library_id, 'member:bob-example', 'cli').finally(() => { settled = true; });
          await Bun.sleep(500);
          expect(settled).toBe(false);
        });
        expect(await grant!).toBeNull();
      } finally { await other.end(); }
      expect(await selectLibraryGrants(engine, lib.library_id, { includeRevoked: false })).toEqual([]);
    });
  });
}
