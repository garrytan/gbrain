/**
 * Demo D5 & COO 260578258771349504 5-Step Cold-Harness Portability Test:
 *
 * 1. Brain Host A indexes synthetic archive via LocalStorage -> capture all cit:v1 IDs & results.
 * 2. Copy ONLY read-only archive objects to S3-compatible mock with multipart ETags ("<md5>-2")
 *    — zero Whatbox, zero SSH, zero copied SQLite/cache files.
 * 3. Completely cold Brain Host B (fresh PGLite + empty ~/.gbrain/libraries/) attaches & indexes
 *    from S3 multipart backend -> assert BYTE-IDENTICAL cit:v1 IDs between Host A & Host B!
 * 4. Delete Host B's local excerpt cache AND active snapshot DB -> prove pinned cit:v1 reopen
 *    still works cleanly via catalog.sqlite pin_records + single HTTP 206 Range request, then
 *    rebuild local index cleanly from read-only storage.
 * 5. Static cleanliness proof: zero ssh / whatbox / rsync runtime dependencies under
 *    src/core/libraries/ and src/libraries/.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  attachLibraryHost,
  evictLibraryCacheHost,
  indexLibraryHost,
  reopenCitationHost,
  resolveLibraryCaller,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import { openLibraryCatalog, readCatalogState, snapshotDbPath } from '../../src/libraries/catalog.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { buildSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';

function collectTsFiles(root: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, ent.name);
    if (ent.isDirectory()) out.push(...collectTsFiles(p));
    else if (ent.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('D5: 5-step cold-harness portability across LocalStorage and S3 multipart ETags', () => {
  let engineA: PGLiteEngine;
  let engineB: PGLiteEngine;

  beforeAll(async () => {
    engineA = new PGLiteEngine();
    engineB = new PGLiteEngine();
    await engineA.connect({});
    await engineA.initSchema();
    await engineB.connect({});
    await engineB.initSchema();
  });

  afterAll(async () => {
    await engineA.disconnect().catch(() => {});
    await engineB.disconnect().catch(() => {});
  });

  test('cold Brain Host B produces byte-identical cit:v1 IDs, survives cache/snapshot eviction, and has zero Whatbox/SSH dependency', async () => {
    const hostADir = mkdtempSync(join(tmpdir(), 'gbrain-host-a-'));
    const hostBDir = mkdtempSync(join(tmpdir(), 'gbrain-host-b-'));

    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'portable-1906-news' });

      // Step 1: Brain Host A indexes from LocalStorage (filesystem staging)
      const localStagingDir = join(hostADir, 'staging-archive');
      mkdirSync(localStagingDir, { recursive: true });
      writeFileSync(join(localStagingDir, 'library.manifest.json'), JSON.stringify(corpus.manifest, null, 2));
      for (const [key, buf] of Object.entries(corpus.objects)) {
        const dest = join(localStagingDir, key);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, buf);
      }

      await attachLibraryHost(engineA, {
        librarySlug: 'portable-1906-news',
        title: 'Portable 1906 Archive',
        adapterId: 'newspaper-ocr-v1',
        backend: 'local',
        bucketUri: localStagingDir,
        configuredBackupBucket: null,
        gbrainHome: hostADir,
      });
      const idxA = await indexLibraryHost(engineA, { librarySlug: 'portable-1906-news', gbrainHome: hostADir });
      expect(idxA.status).toBe('indexed');

      const caller = resolveLibraryCaller({ remote: false });
      const searchA = await searchLibrariesHost(engineA, {
        query: 'refugees relief committees Ferry Building',
        caller,
        gbrainHome: hostADir,
        explicitScope: true,
      });
      expect(searchA.items.length).toBeGreaterThanOrEqual(2);
      const citsA = searchA.items.map((i) => i.citation_id).sort();

      // Step 2: Copy ONLY read-only archive objects to S3 mock with multipart ETags ("<md5>-2")
      const s3Mock = new CountingMockS3Storage();
      s3Mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest, null, 2)), {
        etag: '"deadbeefdeadbeefdeadbeefdeadbeef-2"',
      });
      for (const [key, buf] of Object.entries(corpus.objects)) {
        s3Mock.putObject(key, buf); // generates multipart "-2" ETag by default
      }

      // Step 3: Completely cold Brain Host B (zero files copied from Host A!) attaches & indexes from S3
      const libB = await attachLibraryHost(engineB, {
        librarySlug: 'portable-1906-news',
        title: 'Portable 1906 Archive',
        adapterId: 'newspaper-ocr-v1',
        backend: 'b2',
        bucketUri: 'b2://portable-archive-bucket',
        endpoint: 'https://s3.us-west-004.backblazeb2.com',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: hostBDir,
      });
      const idxB = await indexLibraryHost(engineB, {
        librarySlug: 'portable-1906-news',
        storageOverride: s3Mock,
        gbrainHome: hostBDir,
      });
      expect(idxB.status).toBe('indexed');
      expect(idxB.snapshot_id).toBe(idxA.snapshot_id); // Identical content-addressed snapshot ID!

      const searchB = await searchLibrariesHost(engineB, {
        query: 'refugees relief committees Ferry Building',
        caller,
        gbrainHome: hostBDir,
        explicitScope: true,
      });
      const citsB = searchB.items.map((i) => i.citation_id).sort();
      // BYTE-IDENTICAL cit:v1 IDs across LocalStorage (Host A) and S3 multipart ETag (Host B)!
      expect(citsB).toEqual(citsA);

      // Step 4: Cache + snapshot DB eviction resilience on Host B
      await evictLibraryCacheHost(engineB, 'portable-1906-news', { gbrainHome: hostBDir });
      const libDirB = resolveLibraryDir(hostBDir, libB.library_id);
      const catDb = openLibraryCatalog(libDirB, { readonly: true });
      const snapId = readCatalogState(catDb).active_snapshot_id!;
      catDb.close();
      unlinkSync(snapshotDbPath(libDirB, snapId));

      // Pinned cit:v1 still reopens cleanly from S3 via ONE HTTP 206 Range request using catalog.sqlite pin_records!
      const rangesBefore = s3Mock.rangeCalls.length;
      const reopened = await reopenCitationHost(engineB, {
        citationId: citsA[0]!,
        caller,
        storageOverride: s3Mock,
        gbrainHome: hostBDir,
      });
      expect(reopened.verified).toBe(true);
      expect(reopened.from_cache).toBe(false);
      expect(s3Mock.rangeCalls.length - rangesBefore).toBe(1);

      // Rebuilding Host B's deleted snapshot DB restores full search seamlessly!
      const rebuilt = await indexLibraryHost(engineB, {
        librarySlug: 'portable-1906-news',
        storageOverride: s3Mock,
        gbrainHome: hostBDir,
        rebuild: true,
      });
      expect(rebuilt.status).toBe('indexed');
      const searchB2 = await searchLibrariesHost(engineB, {
        query: 'refugees relief committees Ferry Building',
        caller,
        gbrainHome: hostBDir,
        explicitScope: true,
      });
      expect(searchB2.items.map((i) => i.citation_id).sort()).toEqual(citsA);

      // Step 5: Zero Whatbox / SSH / rsync runtime dependency anywhere in library modules
      const repoRoot = join(import.meta.dir, '..', '..');
      const libFiles = [
        ...collectTsFiles(join(repoRoot, 'src', 'core', 'libraries')),
        ...collectTsFiles(join(repoRoot, 'src', 'libraries')),
      ];
      expect(libFiles.length).toBeGreaterThanOrEqual(15);
      for (const f of libFiles) {
        if (f.endsWith('/manifest.ts')) continue; // manifest.ts intentionally rejects whatbox/ssh/scp URIs in HOST_LEAK_PATTERNS
        const src = readFileSync(f, 'utf8');
        expect(src, f).not.toMatch(/\b(?:whatbox|ssh2|rsync|scp)\b/i);
      }
    } finally {
      rmSync(hostADir, { recursive: true, force: true });
      rmSync(hostBDir, { recursive: true, force: true });
    }
  });
});
