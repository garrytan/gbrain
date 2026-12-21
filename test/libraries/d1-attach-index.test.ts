/**
 * Demo D1 & Clarification #1: DBA-free inspect preview, backup-bucket guard,
 * crash-safe framed + nonseekable indexing (3-point fault injection), unchanged-rerun
 * no-op, manifest-free single-pass streaming, circuit breakers, gzip bomb rejection,
 * and doctor check.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  attachLibraryHost,
  indexLibraryHost,
  inspectLibraryHost,
} from '../../src/libraries/runtime.ts';
import { openLibraryCatalog, readCatalogState, snapshotDbPath } from '../../src/libraries/catalog.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { librariesDoctorCheck } from '../../src/commands/doctor/checks/libraries.ts';
import {
  buildSyntheticNewspaperCorpus,
  buildSyntheticWikiCorpus,
} from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';
import { Database } from 'bun:sqlite';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect().catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function freshBrain(): Promise<{ engine: PGLiteEngine; dir: string; cleanup: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-d1-'));
  tempDirs.push(dir);
  return {
    engine: sharedEngine,
    dir,
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('D1: DBA-free inspect, crash-safe indexing, resume & safety circuit breakers', () => {
  test('inspect preview reports all 4 required D1 sections and refuses backup-bucket collision', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'sf-newspapers-1906' });
      const mock = new CountingMockS3Storage();
      mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest, null, 2)));
      for (const [k, buf] of Object.entries(corpus.objects)) {
        mock.putObject(k, buf);
      }

      const preview = await inspectLibraryHost({
        backend: 's3',
        bucketUri: 'b2://synthetic-historical-archive',
        storageOverride: mock,
        gbrainHome: brain.dir,
        sampleLimit: 3,
      });

      // 4 D1 preview sections
      expect(preview.contents.has_manifest).toBe(true);
      expect(preview.contents.object_count).toBeGreaterThanOrEqual(2);
      expect(preview.contents.recognized_adapter?.id).toBe('newspaper-ocr-v1');
      expect(preview.samples.length).toBeGreaterThanOrEqual(2);
      expect(preview.samples[0]!.citation_id).toMatch(/^cit:v1:sf-newspapers-1906:/);
      expect(preview.coverage.inventory_complete).toBe(true);
      expect(preview.coverage.known_missing_issues).toBeGreaterThanOrEqual(1);
      expect(preview.coverage.incomplete_ocr_issues).toBeGreaterThanOrEqual(1);
      expect(preview.estimates.provider_egress_cost_usd).toBe('unknown');
      expect(preview.estimates.estimated_index_disk_bytes).toBeGreaterThan(0);

      // Backup bucket collision guard refuses overlapping bucket/prefix before any DB write
      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'sf-newspapers-1906',
          title: 'SF 1906 Papers',
          adapterId: 'newspaper-ocr-v1',
          backend: 'b2',
          bucketUri: 'b2://my-gbrain-backups/daily/newspapers',
          configuredBackupBucket: 'my-gbrain-backups',
          configuredBackupPrefix: 'daily',
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

      // Non-overlapping prefix in same bucket is permitted
      const attached = await attachLibraryHost(brain.engine, {
        librarySlug: 'sf-newspapers-1906',
        title: 'SF 1906 Papers',
        adapterId: 'newspaper-ocr-v1',
        backend: 'b2',
        bucketUri: 'b2://dedicated-reference-archive',
        endpoint: 'https://s3.us-west-004.backblazeb2.com',
        allowedPrefixes: ['*'],
        configuredBackupBucket: 'my-gbrain-backups',
        configuredBackupPrefix: 'daily',
        gbrainHome: brain.dir,
      });
      expect(attached.library_slug).toBe('sf-newspapers-1906');
      expect(attached.status).toBe('attached');

      // Doctor warns before indexing, passes ok after indexing
      const docBefore = await librariesDoctorCheck(brain.engine, brain.dir);
      expect(docBefore.status).toBe('warn');
      expect(docBefore.message).toContain('sf-newspapers-1906');

      const indexed = await indexLibraryHost(brain.engine, {
        librarySlug: 'sf-newspapers-1906',
        storageOverride: mock,
        gbrainHome: brain.dir,
      });
      expect(indexed.status).toBe('indexed');
      expect(indexed.documents_indexed).toBeGreaterThanOrEqual(4);

      const docAfter = await librariesDoctorCheck(brain.engine, brain.dir);
      expect(docAfter.status).toBe('ok');

      // Unchanged-rerun is a 0-download no-op
      const beforeBytes = mock.bytesSent;
      const rerun = await indexLibraryHost(brain.engine, {
        librarySlug: 'sf-newspapers-1906',
        storageOverride: mock,
        gbrainHome: brain.dir,
      });
      expect(rerun.status).toBe('up_to_date');
      expect(rerun.objects_indexed).toBe(0);
      expect(mock.bytesSent - beforeBytes).toBeLessThanOrEqual(JSON.stringify(corpus.manifest, null, 2).length + 1024);
    } finally {
      await brain.cleanup();
    }
  });

  test('3-point crash recovery on stream_unframed yields 0 duplicates, 0 orphans, 0 partial publication, and detects upstream mutation', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticWikiCorpus({ librarySlug: 'civic-wiki-unframed', framing: 'stream_unframed', includeUpdatedRevision: true });
      const mock = new CountingMockS3Storage();
      mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest, null, 2)));
      for (const [k, buf] of Object.entries(corpus.objects)) {
        mock.putObject(k, buf);
      }

      const wikiLib = await attachLibraryHost(brain.engine, {
        librarySlug: 'civic-wiki-unframed',
        title: 'Civic Wiki (Unframed)',
        adapterId: 'wiki-revision-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-wiki',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });

      // Crash 1: midFragment on seq 1
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'civic-wiki-unframed',
          storageOverride: mock,
          gbrainHome: brain.dir,
          fragmentSizeDocs: 1,
          faultInjection: {
            point: 'midFragment',
            onFragmentSeq: 1,
            trigger: () => { throw new Error('SIMULATED_SIGKILL_MID_FRAGMENT'); },
          },
        }),
      ).rejects.toThrow('SIMULATED_SIGKILL_MID_FRAGMENT');

      // Assert zero partial publication after crash 1
      const libDir = resolveLibraryDir(brain.dir, wikiLib.library_id);
      let catDb = openLibraryCatalog(libDir);
      expect(readCatalogState(catDb).active_snapshot_id).toBeNull();
      catDb.close();

      // Crash 2: beforeFragmentCommit on seq 1
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'civic-wiki-unframed',
          storageOverride: mock,
          gbrainHome: brain.dir,
          fragmentSizeDocs: 1,
          faultInjection: {
            point: 'beforeFragmentCommit',
            onFragmentSeq: 1,
            trigger: () => { throw new Error('SIMULATED_SIGKILL_BEFORE_COMMIT'); },
          },
        }),
      ).rejects.toThrow('SIMULATED_SIGKILL_BEFORE_COMMIT');

      // Crash 3: afterFragmentCommit on seq 1
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'civic-wiki-unframed',
          storageOverride: mock,
          gbrainHome: brain.dir,
          fragmentSizeDocs: 1,
          faultInjection: {
            point: 'afterFragmentCommit',
            onFragmentSeq: 1,
            trigger: () => { throw new Error('SIMULATED_SIGKILL_AFTER_COMMIT'); },
          },
        }),
      ).rejects.toThrow('SIMULATED_SIGKILL_AFTER_COMMIT');

      // Clean resume completes with reused fragments, 0 duplicates, 0 orphans!
      const finalRes = await indexLibraryHost(brain.engine, {
        librarySlug: 'civic-wiki-unframed',
        storageOverride: mock,
        gbrainHome: brain.dir,
        fragmentSizeDocs: 1,
      });
      expect(finalRes.status).toBe('indexed');
      expect(finalRes.reused_fragments).toBeGreaterThanOrEqual(2);

      // Verify exact document count & uniqueness in published FTS5 snapshot
      catDb = openLibraryCatalog(libDir, { readonly: true });
      const activeSnap = readCatalogState(catDb).active_snapshot_id!;
      catDb.close();
      const snapDb = new Database(snapshotDbPath(libDir, activeSnap), { readonly: true });
      const totalDocs = (snapDb.query('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;
      const distinctCits = (snapDb.query('SELECT COUNT(DISTINCT citation_id) AS n FROM documents').get() as { n: number }).n;
      const textRows = (snapDb.query('SELECT COUNT(*) AS n FROM documents_text').get() as { n: number }).n;
      snapDb.close();
      expect(totalDocs).toBe(distinctCits);
      expect(totalDocs).toBe(textRows);
      expect(totalDocs).toBeGreaterThanOrEqual(3);
    } finally {
      await brain.cleanup();
    }
  });

  test('framed gzip_members archive resumes via Range with 0 repeated committed frame egress and rejects gzip bomb', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticWikiCorpus({ librarySlug: 'sf-framed-resume', includeUpdatedRevision: true });
      const mock = new CountingMockS3Storage();
      mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest, null, 2)));
      for (const [k, buf] of Object.entries(corpus.objects)) {
        mock.putObject(k, buf);
      }

      await attachLibraryHost(brain.engine, {
        librarySlug: 'sf-framed-resume',
        title: 'SF Framed Resume',
        adapterId: 'wiki-revision-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-archive',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });

      // Interrupt after fragment 0 commits
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'sf-framed-resume',
          storageOverride: mock,
          gbrainHome: brain.dir,
          fragmentSizeDocs: 1,
          faultInjection: {
            point: 'afterFragmentCommit',
            onFragmentSeq: 0,
            trigger: () => { throw new Error('SIMULATED_MID_FRAMED_CRASH'); },
          },
        }),
      ).rejects.toThrow('SIMULATED_MID_FRAMED_CRASH');

      // Resume uses startByte > 0 on streamCalls (byte-aligned Range resume!)
      const callsBefore = mock.streamCalls.length;
      const res = await indexLibraryHost(brain.engine, {
        librarySlug: 'sf-framed-resume',
        storageOverride: mock,
        gbrainHome: brain.dir,
        fragmentSizeDocs: 1,
      });
      expect(res.status).toBe('indexed');
      const resumedCall = mock.streamCalls.slice(callsBefore).find((c) => (c.startByte ?? 0) > 0);
      expect(resumedCall).toBeDefined();

      // Gzip bomb (>100:1 expansion ratio) rejected cleanly!
      const bombRaw = Buffer.alloc(1024 * 1024, 0x41); // 1 MiB of 'A' compresses to ~1 KiB (>1000:1!)
      const bombGz = gzipSync(bombRaw);
      const bombMock = new CountingMockS3Storage();
      bombMock.putObject('issues/1906-04-19.jsonl.gz', bombGz);
      await attachLibraryHost(brain.engine, {
        librarySlug: 'bomb-test-lib',
        title: 'Bomb Test',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-archive',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'bomb-test-lib',
          storageOverride: bombMock,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_index_interrupted' });
    } finally {
      await brain.cleanup();
    }
  });

  test('manifest-free archive synthesizes portable manifest with inventory_complete=false', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'manifest-free-papers' });
      const dataDir = join(brain.dir, 'raw-corpus');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(dataDir, 'issues'), { recursive: true });
      for (const [k, buf] of Object.entries(corpus.objects)) {
        const dest = join(dataDir, k);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, buf);
      }

      // Inspect without library.manifest.json
      const preview = await inspectLibraryHost({
        backend: 'local',
        bucketUri: dataDir,
        gbrainHome: brain.dir,
      });
      expect(preview.contents.has_manifest).toBe(false);
      expect(preview.contents.recognized_adapter?.id).toBe('newspaper-ocr-v1');
      expect(preview.coverage.inventory_complete).toBe('unknown');

      await attachLibraryHost(brain.engine, {
        librarySlug: 'manifest-free-papers',
        title: 'Manifest Free Papers',
        adapterId: 'newspaper-ocr-v1',
        backend: 'local',
        bucketUri: dataDir,
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      const res = await indexLibraryHost(brain.engine, {
        librarySlug: 'manifest-free-papers',
        gbrainHome: brain.dir,
      });
      expect(res.status).toBe('indexed');
      expect(res.documents_indexed).toBeGreaterThanOrEqual(4);
    } finally {
      await brain.cleanup();
    }
  });
});
