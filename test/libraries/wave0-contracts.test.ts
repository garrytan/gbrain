import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { withEnv } from '../helpers/with-env.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import { S3Storage } from '../../src/core/storage/s3.ts';
import { prefixedStorage, StoragePreconditionFailedError, StorageRangeNotSupportedError } from '../../src/core/storage.ts';
import { redactForTransport } from '../../src/core/agent-output.ts';
import { redactCredentialText } from '../../src/core/creds/redact.ts';
import {
  disconnectLibraryRows,
  insertLibraryRow,
  revokeLibraryGrantRow,
  selectAttachedLibrariesForPrincipals,
  selectGlobalLibraryEpoch,
  selectLibraryByIdOrSlug,
  selectLibraryGrants,
  selectSessionTaintsBySessionId,
  upsertLibraryGrantRow,
  upsertLibrarySessionTaintRow,
} from '../../src/core/engine-sql/libraries.ts';
import { buildCitationId, parseCitationId } from '../../src/core/libraries/citation-id.ts';
import { computeSnapshotId, synthesizeManifestFromObjects, validateLibraryManifest } from '../../src/core/libraries/manifest.ts';
import {
  assertLibraryPrefixAllowed,
  assertNotBackupBucket,
  canonicalizeStorageEndpoint,
  normalizeLibraryStorageError,
  ReadOnlyLibraryStorage,
} from '../../src/core/libraries/storage-ro.ts';
import { containsLibraryQuoteEnvelope, extractLibrarySlugsFromText, fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { newspaperOcrAdapter } from '../../src/core/libraries/adapters/newspaper-ocr.ts';
import { wikiRevisionAdapter } from '../../src/core/libraries/adapters/wiki-revision.ts';
import { decompressSingleGzipFrame, scanGzipMemberFrames } from '../../src/core/libraries/adapters/gzip-frames.ts';
import {
  assertSafeLocalLibraryPath,
  ensurePrivateLibraryDir,
  withLibraryFileLock,
  writeRedactedLibraryErrorLog,
} from '../../src/libraries/fs-guard.ts';
import { resolveLibraryCredentials } from '../../src/libraries/creds.ts';
import { createSubprocessAdapter, inspectInstalledAdapterDir, trustInstalledAdapter } from '../../src/libraries/adapter-ipc.ts';
import {
  buildConcatenatedGzipMembers,
  writeSyntheticNewspaperCorpus,
  writeSyntheticOralHistoryAdapter,
  writeSyntheticWikiCorpus,
} from '../fixtures/libraries/synthetic-builders.ts';

let workDir: string;
beforeEach(() => { workDir = mkdtempSync(join(tmpdir(), 'gbrain-lib-w0-')); });
afterEach(() => { rmSync(workDir, { recursive: true, force: true }); });

describe('Wave 0: StorageBackend read primitives (LocalStorage + S3Storage)', () => {
  test('LocalStorage headMeta (O(1) stat), downloadRange, downloadStream, and prefixedStorage forwarding', async () => {
    const root = join(workDir, 'store');
    mkdirSync(join(root, 'archive'), { recursive: true });
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');
    writeFileSync(join(root, 'archive', 'doc.txt'), payload);
    const local = new LocalStorage(root);
    const scoped = prefixedStorage(local, 'archive');
    const head = await scoped.headMeta!('doc.txt');
    expect(head).not.toBeNull();
    expect(head!.key).toBe('doc.txt');
    expect(head!.size).toBe(payload.byteLength);
    expect(head!.mtimeNs).toBeTruthy();
    expect(head!.ino).toBeTruthy();
    const range = await scoped.downloadRange!('doc.txt', 10, 15, 64);
    expect(range.data.toString('utf8')).toBe('ABCDEF');
    expect(range.totalSize).toBe(payload.byteLength);
    const streamRes = await scoped.downloadStream!('doc.txt', { startByte: 30, maxBytes: 16 });
    const streamed = Buffer.from(await new Response(streamRes.stream).arrayBuffer());
    expect(streamed.toString('utf8')).toBe('UVWXYZ');
  });

  test('S3Storage downloadRange strictly enforces HTTP 206, exact Content-Range, and 412 precondition drift', async () => {
    const s3 = new S3Storage({
      backend: 's3',
      bucket: 'ref-archive-example',
      endpoint: 'https://s3.us-west-004.backblazeb2.com',
      region: 'us-west-004',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
    });
    const fullPayload = Buffer.from('Hello 1906 reference archive slice!', 'utf8');
    let mode: 'ok206' | 'bad200' | 'mismatchRange' | 'precond412' = 'ok206';
    let lastCmdInput: Record<string, unknown> = {};
    (s3 as unknown as { client: { send: (cmd: { input: Record<string, unknown> }) => Promise<unknown> } }).client = {
      async send(cmd) {
        lastCmdInput = cmd.input;
        if (mode === 'precond412') {
          const err = new Error('PreconditionFailed') as Error & { $metadata?: { httpStatusCode: number } };
          err.name = 'PreconditionFailed';
          err.$metadata = { httpStatusCode: 412 };
          throw err;
        }
        if (mode === 'bad200') {
          return { $metadata: { httpStatusCode: 200 }, Body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(fullPayload)); c.close(); } }) };
        }
        if (mode === 'mismatchRange') {
          return { $metadata: { httpStatusCode: 206 }, ContentRange: 'bytes 0-5/' + fullPayload.byteLength, Body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(fullPayload.subarray(0, 6))); c.close(); } }) };
        }
        const slice = fullPayload.subarray(6, 16);
        return { $metadata: { httpStatusCode: 206 }, ContentRange: 'bytes 6-15/' + fullPayload.byteLength, ETag: '"multipart-etag-3"', VersionId: 'ver-1', Body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(slice)); c.close(); } }) };
      },
    };
    const ok = await s3.downloadRange('a.jsonl', 6, 15, 64, { ifMatch: 'multipart-etag-3', versionId: 'ver-1' });
    expect(ok.data.toString('utf8')).toBe('1906 refer');
    expect(ok.etag).toBe('multipart-etag-3');
    expect(lastCmdInput.Range).toBe('bytes=6-15');
    expect(lastCmdInput.IfMatch).toBe('multipart-etag-3');
    mode = 'bad200';
    await expect(s3.downloadRange('a.jsonl', 6, 15, 64)).rejects.toBeInstanceOf(StorageRangeNotSupportedError);
    mode = 'mismatchRange';
    await expect(s3.downloadRange('a.jsonl', 6, 15, 64)).rejects.toBeInstanceOf(StorageRangeNotSupportedError);
    mode = 'precond412';
    await expect(s3.downloadRange('a.jsonl', 6, 15, 64, { ifMatch: 'stale' })).rejects.toBeInstanceOf(StoragePreconditionFailedError);
  });
});

describe('Wave 0: ReadOnlyLibraryStorage, Backup Guard & SigV4 Redaction', () => {
  test('ReadOnlyLibraryStorage exposes zero write/delete/getUrl methods and blocks backup sentinels', async () => {
    const root = join(workDir, 'archive-dir');
    mkdirSync(join(root, 'gbrain-secret-store'), { recursive: true });
    writeFileSync(join(root, 'gbrain-secret-store', 'vault.bin'), 'sealed');
    const ro = new ReadOnlyLibraryStorage(new LocalStorage(root), { bucket: 'test-local' });
    expect('upload' in ro).toBe(false);
    expect('uploadFile' in ro).toBe(false);
    expect('uploadExclusive' in ro).toBe(false);
    expect('delete' in ro).toBe(false);
    expect('getUrl' in ro).toBe(false);
    await expect(ro.assertNoBackupSentinels()).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });
  });

  test('anti-backup-bucket guard blocks bucket-name matches across endpoint aliases and checks local bidirectional containment', () => {
    expect(canonicalizeStorageEndpoint('https://s3.us-west-2.amazonaws.com:443/')).toBe('s3.amazonaws.com');
    expect(canonicalizeStorageEndpoint('https://s3.dualstack.us-east-1.amazonaws.com')).toBe('s3.amazonaws.com');
    expect(() => assertNotBackupBucket(
      { backend: 's3', bucket: 'My-Brain-Backups', endpoint: 'https://s3.us-west-2.amazonaws.com' },
      [{ bucket: 'my-brain-backups', endpoint: null, sourceLabel: 'storage_manifest backup card' }],
    )).toThrow(/Refusing to attach bucket/);
    expect(() => assertLibraryPrefixAllowed('')).toThrow(/empty prefix|refused/i);
    expect(assertLibraryPrefixAllowed('reference/sf-call/')).toBe('reference/sf-call');
    const gbrainHome = join(workDir, 'gbrain-home');
    const nested = join(gbrainHome, 'subdir');
    mkdirSync(nested, { recursive: true });
    expect(() => assertSafeLocalLibraryPath(nested, [{ path: gbrainHome, label: '$GBRAIN_HOME' }])).toThrow();
    expect(() => assertSafeLocalLibraryPath(workDir, [{ path: gbrainHome, label: '$GBRAIN_HOME' }])).toThrow();
    const safeArchive = join(workDir, 'external-archive');
    mkdirSync(safeArchive, { recursive: true });
    expect(assertSafeLocalLibraryPath(safeArchive, [{ path: gbrainHome, label: '$GBRAIN_HOME' }])).toContain('external-archive');
  });

  test('SigV4 headers, XML StringToSign, AKIA keys, and multi-underscore GBRAIN_LIB_CRED_* names are scrubbed', () => {
    const syntheticTok = ['FwoGZXIv', 'Synthetic', 'TokValue'].join('');
    const syntheticVal = ['synthetic', 'value', '999'].join('-');
    const rawMsg = [
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261221/us-west-004/s3/aws4_request, SignedHeaders=host, Signature=0123456789abcdef0123456789abcdef',
      ['X-Amz-Security-Token', syntheticTok].join('='),
      '<AWSAccessKeyId>AKIAIOSFODNN7EXAMPLE</AWSAccessKeyId><StringToSign>AWS4-HMAC-SHA256\nsecret-canonical</StringToSign>',
      ['secret', syntheticVal].join('='),
    ].join(' ');
    const scrubbed = redactCredentialText(rawMsg, [syntheticVal]);
    expect(scrubbed).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(scrubbed).not.toContain('0123456789abcdef0123456789abcdef');
    expect(scrubbed).not.toContain(syntheticTok);
    expect(scrubbed).not.toContain('secret-canonical');
    expect(scrubbed).not.toContain(syntheticVal);
    const httpRedacted = redactForTransport(
      { detail: 'Missing GBRAIN_LIB_CRED_ARCHIVE_ACCESS_KEY_ID and GBRAIN_LIB_CRED_ARCHIVE_SECRET_ACCESS_KEY' },
      'http',
    );
    expect(httpRedacted.detail).not.toContain('GBRAIN_LIB_CRED_ARCHIVE_ACCESS_KEY_ID');
    expect(httpRedacted.detail).not.toContain('GBRAIN_LIB_CRED_ARCHIVE_SECRET_ACCESS_KEY');
    const mapped = normalizeLibraryStorageError(
      Object.assign(new Error(rawMsg), { name: 'SignatureDoesNotMatch', $metadata: { httpStatusCode: 403 } }),
      { credentialRef: 'ARCHIVE', endpoint: 'https://s3.us-west-004.backblazeb2.com', bucket: 'ref-archive', secrets: ['my-super-secret-value-999'] },
    );
    expect((mapped as { code?: string }).code).toBe('library_storage_auth_failed');
    expect(mapped.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
    const creds = resolveLibraryCredentials('ARCHIVE_RO', {
      env: { GBRAIN_LIB_CRED_ARCHIVE_RO_ACCESS_KEY_ID: 'key-id-123', GBRAIN_LIB_CRED_ARCHIVE_RO_SECRET_ACCESS_KEY: 'secret-val-456' },
      processRole: 'serve',
    });
    expect(creds.accessKeyId).toBe('key-id-123');
    const libDir = ensurePrivateLibraryDir(join(workDir, 'home'), 'lib_sfcall19060000');
    const logPath = writeRedactedLibraryErrorLog(libDir, new Error(rawMsg), 'library index', ['my-super-secret-value-999']);
    const logText = readFileSync(logPath, 'utf8');
    expect(logText).not.toContain('my-super-secret-value-999');
    expect(logText).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });
});

describe('Wave 0: Citation ID, Manifest, Prompt-Injection Fencing & Built-in Adapters', () => {
  test('percent-escaped cit:v1 handles colons/special chars cleanly and is backend-ETag independent', () => {
    const objSha = createHash('sha256').update('identical-archive-bytes').digest('hex');
    const cit = buildCitationId({
      librarySlug: 'wiki-1906-ref',
      objectSha256: objSha,
      adapterId: 'wiki-revision-v1',
      docCanonicalKey: 'Category:1906_earthquakes::Relief#1;a=b%20@rev_2026_01',
      locator: { mode: 'frame_bytes', frameStart: 0, frameEnd: 412, innerStart: 0, innerEnd: 511, sliceSha256_16: '0123456789abcdef', section: 'Aftermath and refugees' },
    });
    const parsed = parseCitationId(cit);
    expect(parsed).not.toBeNull();
    expect(parsed!.librarySlug).toBe('wiki-1906-ref');
    expect(parsed!.docCanonicalKey).toBe('Category:1906_earthquakes::Relief#1;a=b%20@rev_2026_01');
    expect(parsed!.locator.frameEnd).toBe(412);
    expect(parseCitationId('cit:v1:BAD_SLUG:1234:adapter:key#raw_bytes=0-1;slice=0123456789abcdef')).toBeNull();
  });

  test('manifest validator rejects host paths, Whatbox/SSH URIs, and signed URLs; snapshot ID is deterministic', () => {
    const corpusDir = join(workDir, 'sf-call');
    const built = writeSyntheticNewspaperCorpus(corpusDir);
    const valid = validateLibraryManifest(built.manifest);
    expect(computeSnapshotId(valid.objects)).toBe(computeSnapshotId([...valid.objects].reverse()));
    expect(() => validateLibraryManifest({
      ...built.manifest,
      coverage_declarations: { ...built.manifest.coverage_declarations, coverage_note: 'Copied from /home/alice/staging' },
    })).toThrow(/posix_abs_path/);
    expect(() => validateLibraryManifest({
      ...built.manifest,
      coverage_declarations: { ...built.manifest.coverage_declarations, coverage_note: 'Fetched via ssh://box.whatbox.ca/files' },
    })).toThrow(/ssh_or_staging_uri/);
    const synth = synthesizeManifestFromObjects({
      librarySlug: 'manifest-free-lib',
      title: 'Manifest Free Archive',
      adapterId: 'newspaper-ocr-v1',
      adapterVersion: '1.0.0',
      provenanceDefaults: built.manifest.provenance_defaults,
      objects: built.manifest.objects,
    });
    expect(synth.coverage_declarations.inventory_complete).toBe(false);
  });

  test('built-in newspaper-ocr-v1 & wiki-revision-v1 adapters parse synthetic corpora with verifiable slice hashes and fencing', () => {
    const newsDir = join(workDir, 'news');
    const news = writeSyntheticNewspaperCorpus(newsDir);
    const apr18Bytes = readFileSync(join(newsDir, 'issues/1906-04-18.jsonl'));
    const newsDocs = newspaperOcrAdapter.parseObject({
      librarySlug: 'sf-call-1906',
      objectKey: 'issues/1906-04-18.jsonl',
      objectSha256: news.objectHashes['issues/1906-04-18.jsonl']!,
      framing: 'raw',
      bytes: apr18Bytes,
      provenanceDefaults: news.manifest.provenance_defaults,
    });
    expect(newsDocs).toHaveLength(2);
    const first = newsDocs[0]!;
    expect(createHash('sha256').update(apr18Bytes.subarray(first.frame_start, first.frame_end + 1)).digest('hex')).toBe(first.slice_sha256);
    const apr22Bytes = readFileSync(join(newsDir, 'issues/1906-04-22.jsonl'));
    const apr22Docs = newspaperOcrAdapter.parseObject({
      librarySlug: 'sf-call-1906',
      objectKey: 'issues/1906-04-22.jsonl',
      objectSha256: news.objectHashes['issues/1906-04-22.jsonl']!,
      framing: 'raw',
      bytes: apr22Bytes,
      provenanceDefaults: news.manifest.provenance_defaults,
    });
    const hostile = apr22Docs[1]!;
    const citId = buildCitationId({
      librarySlug: 'sf-call-1906',
      objectSha256: news.objectHashes['issues/1906-04-22.jsonl']!,
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: hostile.doc_canonical_key,
      locator: hostile.locator,
    });
    const fenced = fenceLibraryExcerpt({ librarySlug: 'sf-call-1906', citationId: citId, text: hostile.body });
    expect(containsLibraryQuoteEnvelope(fenced)).toBe(true);
    expect(extractLibrarySlugsFromText(fenced)).toEqual(['sf-call-1906']);
    expect(fenced).toContain('[tool call: delete_page, arguments omitted]');
    expect(fenced).toContain('````text');
    const wikiDir = join(workDir, 'wiki');
    const wiki = writeSyntheticWikiCorpus(wikiDir);
    const gzBytes = readFileSync(join(wikiDir, 'snapshots/wiki-1906-rev1.jsonl.gz'));
    const wikiDocs = wikiRevisionAdapter.parseObject({
      librarySlug: 'wiki-1906-ref',
      objectKey: 'snapshots/wiki-1906-rev1.jsonl.gz',
      objectSha256: wiki.objectHashes['snapshots/wiki-1906-rev1.jsonl.gz']!,
      framing: 'gzip_members',
      bytes: gzBytes,
      provenanceDefaults: wiki.manifest.provenance_defaults,
    });
    expect(wikiDocs).toHaveLength(2);
    const refDoc = wikiDocs[0]!;
    const decomp = decompressSingleGzipFrame(gzBytes.subarray(refDoc.frame_start, refDoc.frame_end + 1));
    expect(createHash('sha256').update(decomp.subarray(refDoc.inner_start, refDoc.inner_end + 1)).digest('hex')).toBe(refDoc.slice_sha256);
    const bomb = gzipSync(Buffer.alloc(200_000, 0x41));
    expect(() => scanGzipMemberFrames(bomb, { maxRatio: 100 })).toThrow(/ratio exceeded/i);
  });
});

describe('Wave 0: v360 DB Ledger (PGLite) & NDJSON Subprocess Adapter IPC', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
  });

  test('v360 transactional grant/revoke, atomic disconnect, and session taint work on PGLite', async () => {
    {
      const inserted = await insertLibraryRow(engine, {
        libraryId: 'sf-call-1906',
        librarySlug: 'sf-call-1906',
        title: 'SF Call 1906',
        backend: 'local',
        endpoint: null,
        region: null,
        bucket: null,
        prefix: '',
        localPath: '/tmp/synthetic',
        credentialRef: null,
        adapterId: 'newspaper-ocr-v1',
        manifestPath: null,
        metadataJson: { test: true },
      });
      expect(inserted.status).toBe('attached');
      expect(Number(inserted.access_epoch)).toBe(1);
      const g = await upsertLibraryGrantRow(engine, 'sf-call-1906', 'member:alice', 'owner');
      expect(g).not.toBeNull();
      expect(g!.accessEpoch).toBe(2);
      expect((await selectAttachedLibrariesForPrincipals(engine, ['member:alice'])).map((l) => l.library_slug)).toEqual(['sf-call-1906']);
      await upsertLibrarySessionTaintRow(engine, 'sess-42', 'sf-call-1906', '2026-12-21T01:00:00Z');
      expect((await selectSessionTaintsBySessionId(engine, 'sess-42'))[0]!.library_slug).toBe('sf-call-1906');
      const rev = await revokeLibraryGrantRow(engine, 'sf-call-1906', 'member:alice', 'owner');
      expect(rev.revoked).toBe(true);
      expect(await selectAttachedLibrariesForPrincipals(engine, ['member:alice'])).toHaveLength(0);
      await upsertLibraryGrantRow(engine, 'sf-call-1906', 'member:bob', 'owner');
      const epochBefore = await selectGlobalLibraryEpoch(engine);
      const disc = await engine.transaction((tx) => disconnectLibraryRows(tx, 'sf-call-1906', 'owner'));
      expect(disc!.status).toBe('disconnected');
      expect(Number(disc!.disconnect_epoch)).toBe(1);
      expect(await selectGlobalLibraryEpoch(engine)).toBeGreaterThan(epochBefore);
      expect(await selectLibraryGrants(engine, 'sf-call-1906')).toHaveLength(0);
      expect((await selectLibraryByIdOrSlug(engine, 'sf-call-1906'))!.status).toBe('disconnected');
    }
  });

  test('NDJSON subprocess adapter enforces trust pin, scrubs env (no HOME/SSH_AUTH_SOCK/secrets), and parses framed oral history', async () => {
    const gbrainHome = join(workDir, 'home');
    const adapterDir = join(gbrainHome, '.gbrain', 'library-adapters', 'oral-history-v1');
    writeSyntheticOralHistoryAdapter(adapterDir);
    const untrustedInfo = inspectInstalledAdapterDir(adapterDir, gbrainHome);
    expect(untrustedInfo.trusted).toBe(false);
    await expect(createSubprocessAdapter(untrustedInfo).detect({ keys: ['interviews/oral-1.jsonl.gz'] })).rejects.toMatchObject({ code: 'library_adapter_untrusted' });
    trustInstalledAdapter(adapterDir, gbrainHome);
    const trustedInfo = inspectInstalledAdapterDir(adapterDir, gbrainHome);
    expect(trustedInfo.trusted).toBe(true);
    await withEnv({
      GBRAIN_LIB_CRED_TEST_SECRET_ACCESS_KEY: 'super-secret-do-not-leak',
      SSH_AUTH_SOCK: '/tmp/fake-ssh-agent.sock',
    }, async () => {
      const adapter = createSubprocessAdapter(trustedInfo);
      const det = await adapter.detect({ keys: ['interviews/oral-history-1906.jsonl.gz'] });
      expect(det.matched).toBe(true);
      const seenEnvKeys = (det.notes ?? '').replace('env_keys=', '').split(',');
      expect(seenEnvKeys).not.toContain('GBRAIN_LIB_CRED_TEST_SECRET_ACCESS_KEY');
      expect(seenEnvKeys).not.toContain('SSH_AUTH_SOCK');
      expect(seenEnvKeys).not.toContain('HOME');
      expect(seenEnvKeys).not.toContain('OPENAI_API_KEY');
      expect(seenEnvKeys).not.toContain('DATABASE_URL');
      const framedBytes = buildConcatenatedGzipMembers([
        JSON.stringify({
          interview_id: 'oh-1906-01', segment_id: 'seg-01', interview_title: 'Golden Gate Park Relief Camp Recollections',
          speaker: 'Witness A (Synthetic)', recorded_date: '1956-04-18', tape_id: 'tape-01',
          timestamp_start: '00:14:22', timestamp_end: '00:15:08',
          transcript: 'We walked west with blankets and saw refugees camped under the eucalyptus trees in Golden Gate Park.',
        }) + '\n',
      ]);
      const docs = await adapter.parseObject({
        librarySlug: 'oral-history-1906', objectKey: 'interviews/oh-01.jsonl.gz',
        objectSha256: createHash('sha256').update(framedBytes).digest('hex'), framing: 'gzip_members', bytes: framedBytes,
      });
      expect(docs).toHaveLength(1);
      expect(docs[0]!.locator.timeRange).toBe('00:14:22-00:15:08');
      const frameBuf = decompressSingleGzipFrame(framedBytes.subarray(docs[0]!.frame_start, docs[0]!.frame_end + 1));
      const sliceBuf = frameBuf.subarray(docs[0]!.inner_start, docs[0]!.inner_end + 1);
      expect(createHash('sha256').update(sliceBuf).digest('hex')).toBe(docs[0]!.slice_sha256);
      expect(await adapter.extractSlice(sliceBuf, docs[0]!.locator)).toContain('[00:14:22-00:15:08]');
    });
    writeFileSync(join(adapterDir, 'adapter.ts'), '// tampered\n');
    expect(inspectInstalledAdapterDir(adapterDir, gbrainHome).trusted).toBe(false);
  });

  test('RustEngine-style missing raw_sql capability fails closed without touching rust/crates', async () => {
    const fakeRustExec = {
      async executeRaw<T = Record<string, unknown>>(): Promise<T[]> {
        const err = new Error('Engine capability missing: raw_sql') as Error & { code?: string; capability?: string };
        err.code = 'engine_capability_missing';
        err.capability = 'raw_sql';
        throw err;
      },
    };
    await expect(selectLibraryByIdOrSlug(fakeRustExec, 'sf-call-1906')).rejects.toMatchObject({
      code: 'engine_capability_missing',
    });
  });

  test('withLibraryFileLock serializes concurrent writers cleanly', async () => {
    const libDir = ensurePrivateLibraryDir(join(workDir, 'lock-home'), 'lib_locktest000000');
    const order: string[] = [];
    await Promise.all([
      // gstack-timing-ok: verifies concurrent lock serialization under an intentional 40ms critical section
      withLibraryFileLock(libDir, async () => { order.push('a-start'); await new Promise((r) => setTimeout(r, 40)); order.push('a-end'); }, { heartbeatMs: 15 }),
      withLibraryFileLock(libDir, async () => { order.push('b-start'); order.push('b-end'); }, { heartbeatMs: 15 }),
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });
});
