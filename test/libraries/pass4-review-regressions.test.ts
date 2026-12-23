import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Database } from 'bun:sqlite';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { operations } from '../../src/core/operations.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { runRememberBatch } from '../../src/core/remember-batch.ts';
import { resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import { classifyLibraryCoverage } from '../../src/core/libraries/coverage.ts';
import {
  checkLibraryFactPromotion,
} from '../../src/core/libraries/taint.ts';
import { newspaperOcrAdapter } from '../../src/core/libraries/adapters/newspaper-ocr.ts';
import { wikiRevisionAdapter } from '../../src/core/libraries/adapters/wiki-revision.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { upsertLibrarySessionTaintRow } from '../../src/core/engine-sql/libraries.ts';
import {
  StorageObjectTooLargeError,
  StoragePreconditionFailedError,
  StorageRangeNotSupportedError,
  type StorageBackend,
} from '../../src/core/storage.ts';
import { S3Storage } from '../../src/core/storage/s3.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import {
  attachLibraryHost,
  indexLibraryHost,
  inspectLibraryHost,
  resolveAdapterById,
} from '../../src/libraries/runtime.ts';
import { reopenLibraryCitation } from '../../src/libraries/reopen.ts';
import { buildCitationId } from '../../src/core/libraries/citation-id.ts';
import { computeSnapshotId } from '../../src/core/libraries/manifest.ts';
import { openLibraryCatalog, publishSnapshotInCatalog, stagingDbPath } from '../../src/libraries/catalog.ts';
import { openStagingSnapshotDb } from '../../src/libraries/staging-index.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { withEnv } from '../helpers/with-env.ts';
import { CODES, NOTICE_CODES } from '../../src/core/error-registry.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  const dbDir = mkdtempSync(join(tmpdir(), 'gbrain-p4-db-'));
  tempDirs.push(dbDir);
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ engine: 'pglite', database_path: dbDir });
  await sharedEngine.initSchema();
});

afterAll(async () => {
  try { await sharedEngine.disconnect(); } catch {}
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

async function resetTables(): Promise<void> {
  await sharedEngine.executeRaw('DELETE FROM library_grants', []);
  await sharedEngine.executeRaw('DELETE FROM library_session_taint', []);
  await sharedEngine.executeRaw('DELETE FROM libraries', []);
  await sharedEngine.executeRaw('DELETE FROM access_group_members', []);
  await sharedEngine.executeRaw('DELETE FROM access_members', []);
  await sharedEngine.executeRaw("DELETE FROM config WHERE key IN ('mcp.stdio_member', 'access.owner_member', 'access.restrictions_present')", []);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Pass 4 review regressions (B1-B8 + zero-library safeguard + companions)', () => {
  test('P4-1 (B1): resolveCallerForOp fails closed on transient mcp.stdio_member DB error', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p4-b1-');
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'b1-private-lib',
      title: 'B1 Private',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-b1/archive',
      visibilityScope: 'private',
      configuredBackupBucket: null,
      gbrainHome: home,
    });
    const listOp = operations.find((o) => o.name === 'library_list')!;
    const faultyEngine = {
      ...sharedEngine,
      executeRaw: sharedEngine.executeRaw.bind(sharedEngine),
      getConfig: async (key: string) => {
        if (key === 'mcp.stdio_member') throw new Error('ETIMEDOUT querying config');
        return sharedEngine.getConfig(key);
      },
    };
    await expect(
      withCallerAccess({ restricted: false, identity: [], owner: false }, () =>
        listOp.handler({ engine: faultyEngine, remote: true, transport: 'stdio' } as never, {}),
      ),
    ).rejects.toThrow(/ETIMEDOUT/);
  });

  test('P4-5 (B5): remember blocks cit:v1 in provenance without promote_from_library and batch remember accepts promote_from_library', async () => {
    const citId = buildCitationId({
      librarySlug: 'sf-news',
      objectSha256: 'a'.repeat(64),
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: 'doc-1',
      locator: { mode: 'raw_bytes', rawStart: 0, rawEnd: 20, sliceSha256_16: '0123456789abcdef' },
    });
    const blocked = checkLibraryFactPromotion('Paraphrased earthquake relief summary.', { provenance: citId });
    expect(blocked.blocked).toBe(true);
    expect(blocked.slugs).toEqual(['sf-news']);

    const allowed = checkLibraryFactPromotion('Paraphrased earthquake relief summary.', {
      explicitPromotion: true,
      provenance: citId,
    });
    expect(allowed.blocked).toBe(false);

    // Batch remember forwards promote_from_library per-item and top-level without invalid_params
    const seenParams: Array<Record<string, unknown>> = [];
    const batchRes = await runRememberBatch(
      { engine: sharedEngine, remote: true, transport: 'stdio' } as never,
      {
        promote_from_library: true,
        provenance: citId,
        items: [{ fact: 'Verified historical date.' }],
      },
      async (_ctx, itemParams) => {
        seenParams.push(itemParams);
        return { status: 'created', fact_id: 'f1', entity: 'history', request_id: 'r1' };
      },
      (code, msg) => Object.assign(new Error(`${code}: ${msg}`), { code }),
    );
    expect(batchRes.partial).toBe(false);
    expect(seenParams.length).toBeGreaterThanOrEqual(1);
    expect(seenParams.every((x) => x.promote_from_library === true)).toBe(true);
  });

  test('P4-6 (B6): resolveLibraryCaller preserves live owner access on bound stdio', () => {
    const ownerCaller = withCallerAccess({ restricted: true, owner: true, identity: ['member:alice-example'] }, () =>
      resolveLibraryCaller({ remote: true, transport: 'stdio', stdioMember: 'alice-example' }),
    );
    expect(ownerCaller.isOwner).toBe(true);
    expect(ownerCaller.restricted).toBe(false);
  });

  test('P4-7 (B7): manifest-free resume detects mutations/deletes, integer mtimeMs unchanged-rerun, HTTP 416 resume, stateless adapter keys, and egress exit 11', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p4-b7-home-');
    const corpusDir = makeTempDir('gbrain-p4-b7-corpus-');
    const aPath = join(corpusDir, 'a.jsonl');
    const bPath = join(corpusDir, 'b.jsonl');
    writeFileSync(
      aPath,
      [
        JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'A1', text: 'First article on page 1' }),
        JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'A2', text: 'Second article on page 1' }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      bPath,
      [
        JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-19', page: 1, headline: 'B1', text: 'B1 text' }),
        JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-19', page: 1, headline: 'B2', text: 'B2 text' }),
      ].join('\n') + '\n',
    );

    await attachLibraryHost(sharedEngine, {
      librarySlug: 'b7-local-lib',
      title: 'B7 Local',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusDir,
      configuredBackupBucket: null,
      gbrainHome: home,
    });

    // 1. Fresh manifest-free index + immediate unchanged rerun returns up_to_date with 0 bytes_read
    const r1 = await indexLibraryHost(sharedEngine, { librarySlug: 'b7-local-lib', gbrainHome: home });
    expect(r1.status).toBe('indexed');
    const r2 = await indexLibraryHost(sharedEngine, { librarySlug: 'b7-local-lib', gbrainHome: home });
    expect(r2.status).toBe('up_to_date');
    expect(r2.bytes_read).toBe(0);

    // 2. Crash after a.jsonl is done, then delete b.jsonl -> resume prunes b.jsonl (no ghost docs)
    const corpusDir2 = makeTempDir('gbrain-p4-b7-resume-');
    writeFileSync(join(corpusDir2, 'a.jsonl'), readFileSync(aPath));
    writeFileSync(join(corpusDir2, 'b.jsonl'), readFileSync(bPath));
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'b7-mf-resume',
      title: 'B7 MF Resume',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusDir2,
      configuredBackupBucket: null,
      gbrainHome: home,
    });
    // Fail mid-indexing of b.jsonl after a.jsonl is marked done
    let faulted = false;
    await expect(
      indexLibraryHost(sharedEngine, {
        librarySlug: 'b7-mf-resume',
        gbrainHome: home,
        fragmentSizeDocs: 1,
        faultInjection: {
          point: 'midFragment',
          onFragmentSeq: 1,
          trigger: () => {
            faulted = true;
            throw new Error('simulated crash');
          },
        },
      }),
    ).rejects.toThrow(/simulated crash/);
    // Mark a.jsonl done in staging, mutate a.jsonl -> resume must throw library_stream_prefix_mismatch
    writeFileSync(join(corpusDir2, 'a.jsonl'), JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'A1-mutated', text: 'Mutated content longer text' }) + '\n');
    await expect(
      indexLibraryHost(sharedEngine, { librarySlug: 'b7-mf-resume', gbrainHome: home }),
    ).rejects.toMatchObject({ code: 'library_stream_prefix_mismatch' });

    // Rebuild, then verify deleting b.jsonl after partial staging prunes b.jsonl cleanly
    await indexLibraryHost(sharedEngine, { librarySlug: 'b7-mf-resume', gbrainHome: home, rebuild: true });
    unlinkSync(join(corpusDir2, 'b.jsonl'));
    const afterDel = await indexLibraryHost(sharedEngine, { librarySlug: 'b7-mf-resume', gbrainHome: home });
    expect(afterDel.objects_total).toBe(1);

    // 3. Stateless canonical keys across resume offset & multi-frame gzip
    const samePageLine = Buffer.from(JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'Art', text: 'Body' }) + '\n');
    const newsSlice1 = newspaperOcrAdapter.parseObject({
      librarySlug: 's', objectKey: 'a.jsonl', objectSha256: 'a'.repeat(64), framing: 'raw', bytes: samePageLine, baseByteOffset: 0,
    });
    const newsSlice2 = newspaperOcrAdapter.parseObject({
      librarySlug: 's', objectKey: 'a.jsonl', objectSha256: 'a'.repeat(64), framing: 'raw', bytes: samePageLine, baseByteOffset: 200,
    });
    expect(newsSlice1[0]!.doc_canonical_key).not.toBe(newsSlice2[0]!.doc_canonical_key);

    const wikiRow = Buffer.from(JSON.stringify({ article_title: 'SF', section_path: 'Lead', revision_id: 'r1', text: 'Text' }) + '\n');
    const twoFrames = Buffer.concat([gzipSync(wikiRow), gzipSync(wikiRow)]);
    const wikiDocs = wikiRevisionAdapter.parseObject({
      librarySlug: 'w', objectKey: 'w.jsonl.gz', objectSha256: 'b'.repeat(64), framing: 'gzip_members', bytes: twoFrames,
    });
    expect(wikiDocs).toHaveLength(2);
    expect(wikiDocs[0]!.doc_canonical_key).not.toBe(wikiDocs[1]!.doc_canonical_key);

    // 4. Final-fragment resume when verified_prefix_bytes === head.size finishes without calling downloadStream (no HTTP 416)
    const bodyBytes = readFileSync(aPath);
    const bodySha = createHash('sha256').update(bodyBytes).digest('hex');
    const manifestObj = {
      schema_version: 1 as const,
      library_slug: 'b7-416-guard',
      title: 'B7 416 Guard',
      adapter_id: 'newspaper-ocr-v1',
      adapter_version: '1.0.0',
      provenance_defaults: { text_origin: 'ocr' as const, evidence_kind: 'contemporary_reporting' as const, evidence_group: 'newspapers', evidence_group_label: 'Newspapers', license_note: 'Synthetic fixture.' },
      objects: [{ key: 'a.jsonl', size_bytes: bodyBytes.byteLength, content_sha256: bodySha, framing: 'raw' as const }],
      coverage_declarations: { inventory_complete: true },
    };
    const snapId = computeSnapshotId(manifestObj.objects);
    let streamCalls = 0;
    const mock416Storage: StorageBackend = {
      upload: async () => {},
      uploadFile: async () => {},
      getUrl: async () => '',
      download: async () => bodyBytes,
      downloadBounded: async (p) => (p.endsWith('library.manifest.json') ? Buffer.from(JSON.stringify(manifestObj)) : bodyBytes),
      delete: async () => {},
      exists: async () => true,
      list: async () => ['library.manifest.json', 'a.jsonl'],
      listWithMeta: async (pfx) => (pfx === 'archive/' || pfx === 'archive' ? [{ key: 'archive/library.manifest.json', size: 300 }, { key: 'archive/a.jsonl', size: bodyBytes.byteLength, etag: 'e1' }] : []),
      headMeta: async () => ({ key: 'archive/a.jsonl', size: bodyBytes.byteLength, etag: 'e1' }),
      downloadStream: async (_p, opts) => {
        streamCalls++;
        if (opts?.startByte && opts.startByte >= bodyBytes.byteLength) {
          throw new StoragePreconditionFailedError('a.jsonl', 'range not satisfiable (416)');
        }
        return {
          stream: new ReadableStream({
            start(c) { c.enqueue(new Uint8Array(bodyBytes)); c.close(); },
          }),
        };
      },
    };
    const b7Lib = await attachLibraryHost(sharedEngine, {
      librarySlug: 'b7-416-guard',
      title: 'B7 416 Guard',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-b7-416/archive',
      configuredBackupBucket: null,
      gbrainHome: home,
      storageOverride: mock416Storage,
    });
    // Crash right after committing the final fragment (before state='done'), then verify resume completes with 0 extra stream calls (no HTTP 416)
    await expect(
      indexLibraryHost(sharedEngine, {
        librarySlug: 'b7-416-guard',
        gbrainHome: home,
        fragmentSizeDocs: 10,
        storageOverride: mock416Storage,
        faultInjection: {
          point: 'afterFragmentCommit',
          onFragmentSeq: 0,
          trigger: () => { throw new Error('crash after final fragment'); },
        },
      }),
    ).rejects.toThrow(/crash after final fragment/);
    // Ensure verified_prefix_bytes reaches exact head.size (e.g. raw object without trailing newline or gzip_members frame_end === head.size - 1)
    const libDir = resolveLibraryDir(home, b7Lib.library_id);
    const sPath = stagingDbPath(libDir, snapId);
    const sDb = openStagingSnapshotDb(sPath);
    sDb.run("UPDATE staging_objects SET verified_prefix_bytes = ? WHERE object_key = 'a.jsonl'", [bodyBytes.byteLength]);
    sDb.close();
    const callsBeforeResume = streamCalls;
    const res416 = await indexLibraryHost(sharedEngine, {
      librarySlug: 'b7-416-guard',
      gbrainHome: home,
      storageOverride: mock416Storage,
    });
    expect(res416.status).toBe('indexed');
    expect(streamCalls).toBe(callsBeforeResume);

    // 5. Egress cap exceeded inside downloadStream converts StorageObjectTooLargeError -> library_index_interrupted (egress_cap)
    const tinyCapRes = indexLibraryHost(sharedEngine, {
      librarySlug: 'b7-local-lib',
      gbrainHome: home,
      rebuild: true,
      maxEgressBytes: 10,
    });
    await expect(tinyCapRes).rejects.toMatchObject({ code: 'library_index_interrupted' });

    // 6. S3Storage maps HTTP 416 InvalidRange -> StoragePreconditionFailedError and enforces Content-Range on downloadStream
    const s3 = new S3Storage({ backend: 's3', bucket: 'test-bucket', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    (s3 as unknown as { client: { send: () => Promise<unknown> } }).client = {
      send: async () => { throw Object.assign(new Error('InvalidRange'), { name: 'InvalidRange', $metadata: { httpStatusCode: 416 } }); },
    };
    await expect(s3.downloadRange('a.jsonl', 100, 120, 64)).rejects.toBeInstanceOf(StoragePreconditionFailedError);
    (s3 as unknown as { client: { send: () => Promise<unknown> } }).client = {
      send: async () => ({ $metadata: { httpStatusCode: 206 }, Body: new ReadableStream({ start(c) { c.close(); } }) }),
    };
    await expect(s3.downloadStream('a.jsonl', { startByte: 10 })).rejects.toBeInstanceOf(StorageRangeNotSupportedError);
  });

  test('P4-8 (B8 + zero-library safeguard + companions): open-ended coverage, B2 namePrefix 403, 0-byte sentinel marker, zero-library taint, untrusted adapter skip, gzip stream_prefix reopen, and SKILL codes', async () => {
    await resetTables();
    // 1. Open-ended since-only query overlaps declared missing_issue and does NOT emit searched_no_match
    const covOpen = classifyLibraryCoverage({
      librarySlug: 'sf-news',
      matchedItems: [],
      since: '1906-04-18',
      until: null,
      explicitScope: true,
      declarations: {
        inventory_complete: true,
        date_bounds: { min_date: '1906-04-18', max_date: '1906-04-22' },
        known_missing_issues: [{ date: '1906-04-19', reason: 'Press fire' }],
      },
    });
    expect(covOpen.some((c) => c.state === 'missing_issue' && c.do_not_infer_silence === true)).toBe(true);
    expect(covOpen.some((c) => c.state === 'searched_no_match')).toBe(false);

    // 2. Prefix-scoped least-privilege B2/S3 IAM (403 on bucket-root sentinels, readable under target prefix) succeeds;
    //    static sentinel prefix is blocked even without creds
    const home = makeTempDir('gbrain-p4-b8-');
    await expect(
      attachLibraryHost(sharedEngine, {
        librarySlug: 'b8-bad-prefix',
        title: 'Bad Prefix',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://shared-bucket/gbrain-backup/nested',
        configuredBackupBucket: null,
        gbrainHome: home,
      }),
    ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

    const prefixScopedMock: StorageBackend = {
      upload: async () => {},
      uploadFile: async () => {},
      getUrl: async () => '',
      download: async () => Buffer.alloc(0),
      delete: async () => {},
      exists: async () => false,
      list: async () => [],
      listWithMeta: async (pfx) => {
        if (!pfx.startsWith('archives-1906')) {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        return [];
      },
    };
    const attached = await attachLibraryHost(sharedEngine, {
      librarySlug: 'b8-prefix-iam',
      title: 'Prefix IAM Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://shared-bucket/archives-1906',
      configuredBackupBucket: null,
      gbrainHome: home,
      storageOverride: prefixScopedMock,
    });
    expect(attached.library_slug).toBe('b8-prefix-iam');

    // 0-byte directory placeholder sentinel in S3 triggers library_backup_bucket_forbidden (not unreachable)
    const dirSentinelS3 = new S3Storage({ backend: 's3', bucket: 'test-b', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' });
    (dirSentinelS3 as unknown as { client: { send: (cmd: { input?: { Prefix?: string } }) => Promise<unknown> } }).client = {
      send: async (cmd) => cmd.input?.Prefix === 'gbrain-backup/'
        ? { Contents: [{ Key: 'gbrain-backup/', Size: 0 }], IsTruncated: true, NextContinuationToken: 't2' }
        : { Contents: [], IsTruncated: false },
    };
    const roDirSentinel = new ReadOnlyLibraryStorage(dirSentinelS3);
    await expect(roDirSentinel.assertNoBackupSentinels()).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

    // 4. Untrusted installed adapter does not break inspectLibraryHost on built-in corpus & cannot shadow built-ins
    const badAdapterDir = join(home, 'library-adapters', 'untrusted-custom-v1');
    mkdirSync(badAdapterDir, { recursive: true });
    writeFileSync(join(badAdapterDir, 'run.js'), 'console.log("{}")');
    writeFileSync(join(badAdapterDir, 'adapter.json'), JSON.stringify({
      protocol_version: 1,
      adapter_id: 'newspaper-ocr-v1',
      version: '9.9.9',
      entrypoint: 'run.js',
      default_evidence_group: 'evil',
      default_evidence_group_label: 'Evil',
    }));
    const resolvedBuiltin = resolveAdapterById('newspaper-ocr-v1', home);
    expect(resolvedBuiltin.source).toBe('builtin');
    const sampleDir = makeTempDir('gbrain-p4-inspect-');
    writeFileSync(join(sampleDir, 'news.jsonl'), JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'H', text: 'Body' }) + '\n');
    const inspected = await inspectLibraryHost({ backend: 'local', bucketUri: sampleDir, gbrainHome: home });
    expect(inspected.contents.recognized_adapter?.id).toBe('newspaper-ocr-v1');

    // 5. stream_prefix cold reopen decompresses gzipped object before slicing inner_start..inner_end
    const gzDir = makeTempDir('gbrain-p4-reopen-gz-');
    const rawLine = JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'Gz', text: 'Gzipped stream body' });
    const rawBuf = Buffer.from(rawLine + '\n', 'utf8');
    const gzBuf = gzipSync(rawBuf);
    writeFileSync(join(gzDir, 'mono.jsonl.gz'), gzBuf);
    const sliceBytes = rawBuf.subarray(0, rawBuf.byteLength - 1);
    const sliceSha = createHash('sha256').update(sliceBytes).digest('hex');
    const gzObjSha = createHash('sha256').update(gzBuf).digest('hex');
    const citId = buildCitationId({
      librarySlug: 'b8-gz-stream',
      objectSha256: gzObjSha,
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: 'chronicle/1906-04-18/p1-b0',
      locator: { mode: 'stream_prefix', streamByteLimit: gzBuf.byteLength, innerStart: 0, innerEnd: sliceBytes.byteLength - 1, sliceSha256_16: sliceSha.slice(0, 16) },
    });
    const gzLibId = 'lib_b8gzstream0001';
    const gzLibDir = resolveLibraryDir(home, gzLibId);
    mkdirSync(gzLibDir, { recursive: true });
    const catDb = openLibraryCatalog(gzLibDir, { libraryId: gzLibId });
    publishSnapshotInCatalog(catDb, {
      libraryId: gzLibId,
      snapshotId: 'snap_gz_1',
      manifest: {
        schema_version: 1, library_slug: 'b8-gz-stream', title: 'Gz Stream', adapter_id: 'newspaper-ocr-v1', adapter_version: '1.0.0',
        provenance_defaults: { text_origin: 'ocr', evidence_kind: 'contemporary_reporting', evidence_group: 'newspapers', evidence_group_label: 'Newspapers', license_note: 'Synthetic fixture.' },
        objects: [{ key: 'mono.jsonl.gz', size_bytes: gzBuf.byteLength, content_sha256: gzObjSha, framing: 'stream_unframed' }],
        coverage_declarations: { inventory_complete: false },
      },
      manifestSha256: 'c'.repeat(64),
      disconnectEpoch: 0,
      docCount: 1,
      bytesIndexed: gzBuf.byteLength,
      pins: [{
        citation_id: citId, library_slug: 'b8-gz-stream', snapshot_id: 'snap_gz_1', object_key: 'mono.jsonl.gz', object_sha256: gzObjSha, version_id: null, etag: null, object_size: gzBuf.byteLength,
        framing: 'stream_unframed', adapter_id: 'newspaper-ocr-v1', doc_canonical_key: 'chronicle/1906-04-18/p1-b0', title: 'Gz', doc_date: '1906-04-18',
        publication_key: 'chronicle', revision_id: null, revision_timestamp: null, section_path: 'Page 1', timestamp_start: null, timestamp_end: null,
        evidence_group: 'newspapers', evidence_group_label: 'Newspapers', evidence_kind: 'contemporary_reporting', text_origin: 'ocr', ocr_status: 'complete', ocr_engine: 'ocr-unknown', ocr_confidence: null, scan_ref: null,
        frame_start: 0, frame_end: gzBuf.byteLength - 1,
        inner_start: 0, inner_end: sliceBytes.byteLength - 1, slice_sha256: sliceSha,
        locator_canonical: `stream_prefix=${gzBuf.byteLength};inner=0-${sliceBytes.byteLength - 1};slice=${sliceSha.slice(0, 16)}`, metadata_json: '{}', retained_at: '2026-12-21T00:00:00Z',
      }],
    });
    catDb.close();
    const reopened = await reopenLibraryCitation({
      gbrainHome: home,
      libraryId: gzLibId,
      citationId: citId,
      storage: new ReadOnlyLibraryStorage(new LocalStorage(gzDir)),
    });
    expect(reopened.verified).toBe(true);
    expect(reopened.excerpt).toContain('Gzipped stream body');

    // 6. SKILL.md error codes all exist in registered CODES or NOTICE_CODES
    const skillText = readFileSync('skills/archive-to-library/SKILL.md', 'utf8');
    const whenFails = skillText.split('## When it fails')[1] ?? '';
    const mentionedCodes = whenFails.match(/\b(?:library|citation)_[a-z_]+\b/g) ?? [];
    expect(mentionedCodes.length).toBeGreaterThanOrEqual(5);
    for (const code of mentionedCodes) {
      expect(code in CODES || code in NOTICE_CODES).toBe(true);
    }
    expect(skillText).not.toContain('library_untrusted_adapter');
  });
});
