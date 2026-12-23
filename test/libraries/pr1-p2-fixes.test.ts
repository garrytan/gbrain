import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import { formatLibraryEvidenceBlock } from '../../src/core/libraries/render.ts';
import type { LibraryEvidenceBundle } from '../../src/core/libraries/types.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { StorageObjectTooLargeError } from '../../src/core/storage.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import { S3Storage } from '../../src/core/storage/s3.ts';
import {
  lookupPinBySnapshotAndRevision,
  openLibraryCatalog,
  publishSnapshotInCatalog,
  readCatalogManifest,
  readCatalogState,
} from '../../src/libraries/catalog.ts';
import { resolveLibraryDir, withLibraryFileLock } from '../../src/libraries/fs-guard.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  indexLibraryHost,
  inspectLibraryHost,
  openReadOnlyLibraryStorage,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import { withEnv } from '../helpers/with-env.ts';

const tempDirs: string[] = [];
let sharedDir: string;
let sharedEngine: PGLiteEngine;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function resetTables(): Promise<void> {
  await sharedEngine.executeRaw('DELETE FROM library_session_taint');
  await sharedEngine.executeRaw('DELETE FROM library_grants');
  await sharedEngine.executeRaw('DELETE FROM libraries');
  await sharedEngine.executeRaw("DELETE FROM config WHERE key LIKE 'libraries.%'");
}

describe('PR 1 p2 review fixes (grants fail-closed, default ~/.gbrain guard, full-body child relevance, historical pin snapshot, disconnect cleanup, long pin preservation)', () => {
  beforeAll(async () => {
    sharedDir = makeTempDir('gbrain-p2-fixes-db-');
    sharedEngine = new PGLiteEngine();
    await sharedEngine.connect({ engine: 'pglite', database_path: join(sharedDir, 'pglite') });
    await sharedEngine.initSchema();
  });

  afterAll(async () => {
    await sharedEngine.disconnect();
    for (const d of tempDirs) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  test('1. grants.ts: unwrapped restricted stdio and serves.several/servesUnknown fail closed', () => {
    expect(resolveLibraryCaller({ remote: true, transport: 'stdio' }).isUnrestrictedLocalStdio).toBe(false);
    const several = withCallerAccess(
      {
        restricted: false,
        identity: [],
        remotePolicy: {
          privacyRelaxed: false,
          restricted: false,
          ownerMember: null,
          serves: { several: true, from: 'config', since: null, enforce: false },
        },
      },
      () => resolveLibraryCaller({ remote: true, transport: 'stdio' }),
    );
    expect(several.isUnrestrictedLocalStdio).toBe(false);

    const unknown = withCallerAccess(
      {
        restricted: false,
        identity: [],
        remotePolicy: { privacyRelaxed: false, restricted: false, ownerMember: null, servesUnknown: true },
      },
      () => resolveLibraryCaller({ remote: true, transport: 'stdio' }),
    );
    expect(unknown.isUnrestrictedLocalStdio).toBe(false);
  });

  test('2. runtime.ts: buildLocalForbiddenRoots blocks default ~/.gbrain even with GBRAIN_HOME unset & inspectLibraryHost forwards gbrainHome', async () => {
    const fakeHome = makeTempDir('gbrain-p2-fakehome-');
    const dotGbrain = join(fakeHome, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'postgres' }));
    await withEnv({ HOME: fakeHome, GBRAIN_HOME: undefined }, async () => {
      expect(() => openReadOnlyLibraryStorage({ backend: 'local', localPath: dotGbrain })).toThrow(/overlaps protected/i);
      await expect(
        inspectLibraryHost({ backend: 'local', bucketUri: dotGbrain }),
      ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });
    });
    // Explicit gbrainHome passed to inspectLibraryHost is also forbidden
    const altHome = makeTempDir('gbrain-p2-althome-');
    const altDot = join(altHome, '.gbrain');
    mkdirSync(altDot, { recursive: true });
    await expect(
      inspectLibraryHost({ backend: 'local', bucketUri: altDot, gbrainHome: altHome }),
    ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });
    expect(join(homedir(), '.gbrain').length).toBeGreaterThan(0);
  });

  test('3. search-child.ts: matches past character 1024 pass ambient & explicit relevance and never emit false searched_no_match; malformed allowed_prefixes does not break search', async () => {
    await resetTables();
    const corpusDir = makeTempDir('gbrain-p2-longbody-');
    const filler = 'ordinary municipal bulletin text '.repeat(55); // > 1700 chars before the target phrase
    const rows = Array.from({ length: 5 }, (_, i) => JSON.stringify({
      headline: `Civic Bulletin ${i + 1}`,
      text: `${filler} On April 18 the refugee camp at Golden Gate Park organized relief rations for families.`,
      issue_date: '1906-04-18',
      page: i + 1,
    }));
    writeFileSync(join(corpusDir, 'long.jsonl'), rows.join('\n') + '\n');
    const home = makeTempDir('gbrain-p2-longhome-');

    await attachLibraryHost(sharedEngine, {
      librarySlug: 'long-ocr-lib',
      title: 'Long OCR Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusDir,
      gbrainHome: home,
    });
    await indexLibraryHost(sharedEngine, { librarySlug: 'long-ocr-lib', gbrainHome: home });

    // Malformed attach-only libraries.allowed_prefixes must not break searchLibrariesHost
    await sharedEngine.setConfig('libraries.allowed_prefixes', '["broken');
    const caller = resolveLibraryCaller({ remote: false });
    const ambient = await searchLibrariesHost(sharedEngine, {
      query: '"refugee camp" Golden Gate Park',
      caller,
      gbrainHome: home,
      explicitScope: false,
    });
    expect(ambient.items.length).toBeGreaterThan(0);

    const explicit = await searchLibrariesHost(sharedEngine, {
      query: '"refugee camp" Golden Gate Park',
      caller,
      gbrainHome: home,
      requestedSlugs: ['long-ocr-lib'],
      explicitScope: true,
    });
    expect(explicit.items.length).toBeGreaterThan(0);
    expect(explicit.coverage.some((c) => c.state === 'searched_no_match')).toBe(false);
    await sharedEngine.executeRaw("DELETE FROM config WHERE key = 'libraries.allowed_prefixes'");
  });

  test('4. catalog.ts & search-runner.ts: historical pin resolves snap_v1 row even after snap_v2 publishes same citation_id', async () => {
    await resetTables();
    const corpusDir = makeTempDir('gbrain-p2-histpin-corpus-');
    writeFileSync(join(corpusDir, 'wiki.jsonl'), JSON.stringify({
      article_title: 'Golden Gate Park',
      revision_id: 'rev-1906',
      section_path: 'History',
      text: 'Temporary tent camps housed displaced residents in Golden Gate Park.',
    }) + '\n');
    const home = makeTempDir('gbrain-p2-histpin-home-');

    const histLib = await attachLibraryHost(sharedEngine, {
      librarySlug: 'hist-pin-lib',
      title: 'Hist Pin Lib',
      adapterId: 'wiki-revision-v1',
      backend: 'local',
      bucketUri: corpusDir,
      gbrainHome: home,
    });
    await indexLibraryHost(sharedEngine, { librarySlug: 'hist-pin-lib', gbrainHome: home });
    const libDir = resolveLibraryDir(home, histLib.library_id);
    const cdb = openLibraryCatalog(libDir);
    let snapV1 = '';
    let citId = '';
    let objSha = '';
    try {
      snapV1 = readCatalogState(cdb).active_snapshot_id!;
      const pinV1 = lookupPinBySnapshotAndRevision(cdb, { snapshotId: snapV1 })[0]!;
      citId = pinV1.citation_id;
      objSha = pinV1.object_sha256;
      publishSnapshotInCatalog(cdb, {
        libraryId: histLib.library_id,
        snapshotId: 'snap_v2_hist',
        manifestSha256: 'c'.repeat(64),
        manifest: readCatalogManifest(cdb)!,
        docCount: 1,
        bytesIndexed: 200,
        disconnectEpoch: 0,
        pins: [{ ...pinV1, snapshot_id: 'snap_v2_hist' }],
      });
    } finally {
      cdb.close();
    }
    // Write a stub snap_v2_hist sqlite file so activeSnapPath check passes
    writeFileSync(join(libDir, 'snapshots', 'snap_v2_hist.sqlite'), '');

    const caller = resolveLibraryCaller({ remote: false });
    const pinned = await searchLibrariesHost(sharedEngine, {
      query: 'Golden Gate Park',
      caller,
      gbrainHome: home,
      requestedSlugs: ['hist-pin-lib'],
      libraryPins: [{
        library_slug: 'hist-pin-lib',
        snapshot_id: snapV1,
        object_sha256: objSha,
        citation_id: citId,
        revision_id: 'rev-1906',
        grant_epoch: 1,
      }],
      explicitScope: true,
    });
    expect(pinned.items.length).toBe(1);
    expect(pinned.items[0]!.snapshot_id).toBe(snapV1);
    expect(pinned.items[0]!.pin.snapshot_id).toBe(snapV1);
    expect(pinned.items[0]!.snapshot_status).toBe('pinned_historical');
  });

  test('5. render.ts: preserves valid >300-char citation_id and >64-char publication_key without ... truncation', () => {
    const longCit = `cit:v1:wiki-lib:abcdef012345:raw=0..500@0123456789abcdef;sec=${'Very_Long_Wikipedia_Section_Path_'.repeat(10)}`;
    const longPub = 'very-long-wikipedia-article-publication-key-exceeding-sixty-four-characters-cleanly';
    expect(longCit.length).toBeGreaterThan(350);
    expect(longPub.length).toBeGreaterThan(70);
    const bundle: LibraryEvidenceBundle = {
      groups: [{ evidence_group: 'wiki', label: 'Wiki', item_count: 1, libraries: ['wiki-lib'] }],
      items: [{
        citation_id: longCit,
        library_slug: 'wiki-lib',
        library_title: 'Wiki',
        snapshot_id: 'snap_long',
        snapshot_status: 'active',
        title: 'Long Article',
        doc_date: null,
        evidence_group: 'wiki',
        evidence_group_label: 'Wiki',
        evidence_kind: 'article',
        text_origin: 'native',
        excerpt: '```text\nbody\n```',
        quoted: 'library',
        ocr_status: 'not_applicable',
        ocr_engine: null,
        ocr_confidence: null,
        ocr_limitation_note: null,
        scan_ref: null,
        revision_id: 'rev-1',
        revision_timestamp: null,
        section_path: null,
        timestamp_start: null,
        timestamp_end: null,
        score: 0.9,
        pin: {
          library_slug: 'wiki-lib',
          snapshot_id: 'snap_long',
          object_sha256: 'd'.repeat(64),
          citation_id: longCit,
          publication_key: longPub,
          revision_id: 'rev-1',
          grant_epoch: 1,
        },
      }],
      coverage: [],
      pins: [],
    };
    const rendered = formatLibraryEvidenceBlock(bundle)!;
    const pinLine = rendered.split('\n').find((l) => l.startsWith('library_pins:'))!;
    expect(pinLine).toBeDefined();
    const parsed = JSON.parse(pinLine.slice('library_pins: '.length)) as Array<{ citation_id: string; publication_key: string }>;
    expect(parsed[0]!.citation_id).toBe(longCit);
    expect(parsed[0]!.publication_key).toBe(longPub);
  });

  test('6. fs-guard.ts stale lock release ownership + S3Storage.downloadStream ContentLength > maxBytes preflight abort', async () => {
    const lockDir = makeTempDir('gbrain-p2-lock-');
    const lockPath = join(lockDir, '.lock');
    let releaseA!: () => void;
    const aDone = new Promise<void>((r) => { releaseA = r; });
    let aEntered!: () => void;
    const aReady = new Promise<void>((r) => { aEntered = r; });
    const pA = withLibraryFileLock(lockDir, async () => {
      aEntered();
      await aDone;
    }, { staleMs: 25, heartbeatMs: 60_000 });
    await aReady;
    // gstack-timing-ok: regression advances past short staleMs (25ms) to verify displaced lock release ownership
    await new Promise((r) => setTimeout(r, 45));
    let bEntered!: () => void;
    const bReady = new Promise<void>((r) => { bEntered = r; });
    let releaseB!: () => void;
    const bDone = new Promise<void>((r) => { releaseB = r; });
    const pB = withLibraryFileLock(lockDir, async () => {
      bEntered();
      await bDone;
    }, { staleMs: 25, heartbeatMs: 60_000 });
    await bReady;
    // Releasing displaced holder A must NOT unlink holder B's active .lock!
    releaseA();
    await pA;
    expect(existsSync(lockPath)).toBe(true);
    releaseB();
    await pB;
    expect(existsSync(lockPath)).toBe(false);

    // S3Storage.downloadStream aborts body immediately when ContentLength > maxBytes
    const s3 = new S3Storage({
      backend: 's3',
      bucket: 'test-bucket',
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });
    let destroyed = false;
    (s3 as unknown as { client: { send: () => Promise<unknown> } }).client = {
      send: async () => ({
        ContentLength: 2048,
        Body: { destroy: () => { destroyed = true; } },
      }),
    };
    await expect(s3.downloadStream('oversized.jsonl', { maxBytes: 128 })).rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(destroyed).toBe(true);
  });

  test('7. indexer.ts: concurrent disconnect during pre-publish cleans up libDir in finally', async () => {
    await resetTables();
    const corpusDir = makeTempDir('gbrain-p2-disc-corpus-');
    writeFileSync(join(corpusDir, 'doc.jsonl'), JSON.stringify({ headline: 'News', text: 'concurrent disconnect test', issue_date: '1906-04-18', page: 1 }) + '\n');
    const home = makeTempDir('gbrain-p2-disc-home-');

    const discLib = await attachLibraryHost(sharedEngine, {
      librarySlug: 'disc-finally-lib',
      title: 'Disc Finally Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusDir,
      gbrainHome: home,
    });
    const libDir = resolveLibraryDir(home, discLib.library_id);
    const localBackend = new LocalStorage(corpusDir);
    const wrappedBackend = {
      ...localBackend,
      list: localBackend.list.bind(localBackend),
      listWithMeta: localBackend.listWithMeta.bind(localBackend),
      download: localBackend.download.bind(localBackend),
      downloadBounded: localBackend.downloadBounded.bind(localBackend),
      downloadRange: localBackend.downloadRange.bind(localBackend),
      downloadStream: localBackend.downloadStream.bind(localBackend),
      exists: localBackend.exists.bind(localBackend),
      upload: localBackend.upload.bind(localBackend),
      uploadFile: localBackend.uploadFile.bind(localBackend),
      delete: localBackend.delete.bind(localBackend),
      getUrl: localBackend.getUrl.bind(localBackend),
      headMeta: async (key: string) => {
        const meta = await localBackend.headMeta(key);
        await disconnectLibraryHost(sharedEngine, 'disc-finally-lib', { gbrainHome: home });
        return meta;
      },
    };
    const idxPromise = indexLibraryHost(sharedEngine, {
      librarySlug: 'disc-finally-lib',
      gbrainHome: home,
      storageOverride: wrappedBackend,
    });
    await expect(idxPromise).rejects.toMatchObject({ code: 'library_index_interrupted', reason: 'concurrent_disconnect' });
    expect(existsSync(libDir)).toBe(false);
  });
});
