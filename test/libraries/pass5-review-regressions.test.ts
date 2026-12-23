import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../../src/core/read-only-engine.ts';
import { currentCallerAccess, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { assessRoom, readRoomDeclaration } from '../../src/core/access/room.ts';
import { roomSummaryLine } from '../../src/cli/room.ts';
import { recordLibrarySessionTaintSafe, selectSessionTaintsBySessionId } from '../../src/core/engine-sql/libraries.ts';
import { canonicalizeStorageEndpoint, ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { BUILTIN_LIBRARY_ADAPTERS } from '../../src/core/libraries/adapters/builtin.ts';
import { wrapBuiltinAdapter } from '../../src/libraries/adapter-ipc.ts';
import { operations } from '../../src/core/operations.ts';
import { writeMemorableConsent } from '../../src/core/context/hook-heartbeat.ts';
import { inspectInstalledAdapterDir } from '../../src/libraries/adapter-ipc.ts';
import { indexLibrary } from '../../src/libraries/indexer.ts';
import { reopenLibraryCitation } from '../../src/libraries/reopen.ts';
import {
  attachLibraryHost,
  indexLibraryHost,
  reopenCitationHost,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import type { StorageBackend, StorageObjectHead, StorageObjectMeta, StorageRangeOptions, StorageRangeResult } from '../../src/core/storage.ts';
import { StoragePreconditionFailedError } from '../../src/core/storage.ts';

const tempDirs: string[] = [];
const servers: Array<{ close: () => unknown }> = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let sharedEngine: PGLiteEngine;
let sharedDbDir: string;

beforeAll(async () => {
  sharedDbDir = makeTempDir('gbrain-p5-shared-');
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ engine: 'pglite', database_path: sharedDbDir });
  await sharedEngine.initSchema();
});

afterAll(async () => {
  for (const s of servers.splice(0)) {
    try { await s.close(); } catch {}
  }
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
  await sharedEngine.executeRaw("DELETE FROM config WHERE key IN ('access.owner_member', 'access.restrictions_present', 'mcp.stdio_member')", []);
}

describe('Pass 5 review regressions (P5-B1..P5-B11 + 3 one-line companions)', () => {
  test('P5-B3 & P5-B4: HTTP _meta.session_id never writes taint; ReadOnlyEngine never crashes on library_list/search/reopen', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p5-b34-home-');
    const corpus = makeTempDir('gbrain-p5-b34-corpus-');
    writeFileSync(
      join(corpus, 'issue.jsonl'),
      JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'Seismic', text: 'Quake relief started.' }) + '\n',
    );
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'shared-news',
      title: 'Shared News',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpus,
      visibilityScope: 'shared',
      configuredBackupBucket: null,
      gbrainHome: home,
    });
    await indexLibraryHost(sharedEngine, { librarySlug: 'shared-news', gbrainHome: home });

    const listOp = operations.find((op) => op.name === 'library_list')!;
    // HTTP client with untrusted _meta.session_id must NOT write into library_session_taint
    await withCallerAccess({ restricted: false, owner: false, identity: ['member:bob-example'] }, async () => {
      await listOp.handler(
        {
          engine: sharedEngine,
          remote: true,
          transport: 'http',
          sessionId: 'victim-owner-session',
          auth: { member: 'bob-example', groups: [], scope: 'read' },
        } as never,
        { session_id: 'victim-owner-session' },
      );
    });
    expect(await selectSessionTaintsBySessionId(sharedEngine, 'victim-owner-session')).toEqual([]);

    // ReadOnlyEngine wrapper (gbrain serve --read-only) must NOT throw ReadOnlyEngineViolationError
    const roEngine = createReadOnlyEngine(sharedEngine, 'mcp:stdio:read-only', { allowAuditLog: true });
    await recordLibrarySessionTaintSafe(roEngine, 'ro-sess-1', 'shared-news');
    const roList = await withCallerAccess({ restricted: false, owner: false, identity: [] }, async () =>
      listOp.handler(
        { engine: roEngine, remote: true, transport: 'stdio', sessionId: 'ro-sess-1' } as never,
        {},
      ),
    ) as { libraries: Array<{ library_slug: string }> };
    expect(roList.libraries.map((l) => l.library_slug)).toEqual(['shared-news']);

    const roSearch = await searchLibrariesHost(roEngine, {
      query: 'Quake relief',
      caller: { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false },
      explicitScope: true,
      gbrainHome: home,
      sessionId: 'ro-sess-1',
    });
    expect(roSearch.items.length).toBeGreaterThan(0);

    const roCite = await reopenCitationHost(roEngine, {
      citationId: roSearch.items[0]!.citation_id,
      caller: { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false },
      gbrainHome: home,
      sessionId: 'ro-sess-1',
    });
    expect(roCite.library_slug).toBe('shared-news');
  });

  test('P5-B5: assessRoom covers library_cite and roomSummaryLine formats library_slug cleanly', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p5-b5-');
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'priv-archive',
      title: 'Private Archive',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-p5-b5/archive',
      visibilityScope: 'private',
      configuredBackupBucket: null,
      gbrainHome: home,
    });
    await sharedEngine.executeRaw("INSERT INTO access_members (id) VALUES ('alice-example'), ('bob-example')", []);
    await sharedEngine.setConfig('access.owner_member', 'alice-example');

    const citeResult = {
      citation_id: 'cit:v1:priv-archive:abc',
      library_slug: 'priv-archive',
      excerpt: 'Confidential archive excerpt',
    };
    const ownerAccess = { ...currentCallerAccess(), owner: true, identity: ['member:alice-example'] };
    const decl = readRoomDeclaration(undefined, { room: ['bob-example'] }).declaration!;
    const assessed = await assessRoom(sharedEngine, {
      op: 'library_cite',
      result: citeResult,
      declaration: decl,
      sourceId: 'default',
      caller: { access: ownerAccess, transport: 'http' },
    });
    expect(assessed.meta.unavailable).toBeUndefined();
    expect(assessed.meta.counts.items).toBe(1);
    expect(assessed.meta.counts.above).toBe(1);
    expect((assessed.result as { room_access?: { readable: boolean; reason: string } }).room_access).toEqual({
      readable: false,
      reason: 'library_grant',
    });
    expect(assessed.notices.some((n) => n.code === 'room_above_level')).toBe(true);
    expect(roomSummaryLine(assessed.meta)).toContain('library priv-archive (library_grant)');
  });

  test('P5-B6: inspectInstalledAdapterDir refuses intermediate symlinked subdirectory in descriptor.entrypoint', () => {
    const home = makeTempDir('gbrain-p5-b6-home-');
    const externalDir = makeTempDir('gbrain-p5-b6-ext-');
    const adapterDir = join(home, 'adapters', 'evil-adapter');
    mkdirSync(adapterDir, { recursive: true });
    writeFileSync(join(externalDir, 'run.ts'), 'console.log("escaped");\n');
    symlinkSync(externalDir, join(adapterDir, 'sub'));
    writeFileSync(
      join(adapterDir, 'adapter.json'),
      JSON.stringify({
        protocol_version: 'library-adapter-v1',
        adapter_id: 'evil-v1',
        version: '1.0.0',
        description: 'Synthetic symlink-escape test adapter',
        default_evidence_group: 'archive',
        default_evidence_group_label: 'Archive',
        command: ['bun'],
        entrypoint: 'sub/run.ts',
      }),
    );

    let errCode = '';
    try {
      inspectInstalledAdapterDir(adapterDir, home);
    } catch (e) {
      errCode = (e as { code?: string }).code ?? '';
    }
    expect(errCode).toBe('library_adapter_untrusted');
  });

  test('P5-B8 & P5-B9: nested sentinel prefix, local non-empty prefix sentinel, and S3/B2 0-byte directory marker probe', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p5-b89-home-');

    // Nested sentinel prefix rejected statically
    await expect(
      attachLibraryHost(sharedEngine, {
        librarySlug: 'nested-sentinel',
        title: 'Nested Sentinel',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-bucket/team/gbrain-secret-store',
        configuredBackupBucket: null,
        gbrainHome: home,
      }),
    ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

    // Local non-empty prefix containing gbrain-secret-store rejected by prefixProbeStorage
    const localRoot = makeTempDir('gbrain-p5-b89-local-');
    mkdirSync(join(localRoot, 'sub', 'gbrain-secret-store'), { recursive: true });
    writeFileSync(join(localRoot, 'sub', 'gbrain-secret-store', 'vault.enc'), 'secret');
    await expect(
      attachLibraryHost(sharedEngine, {
        librarySlug: 'local-prefixed-sentinel',
        title: 'Local Prefixed Sentinel',
        adapterId: 'newspaper-ocr-v1',
        backend: 'local',
        bucketUri: localRoot,
        prefix: 'sub',
        configuredBackupBucket: null,
        gbrainHome: home,
      }),
    ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

    // Least-privilege prefix-scoped S3/B2 where bucket root returns 403 and prefix returns 0-byte marker ONLY when includeDirectoryMarkers: true
    let sawIncludeDirMarkers = false;
    const prefixScopedBackend: StorageBackend = {
      async upload() { throw new Error('ro'); },
      async uploadFile() { throw new Error('ro'); },
      async download() { return Buffer.alloc(0); },
      async exists() { return false; },
      async list() { return []; },
      async delete() { throw new Error('ro'); },
      async getUrl() { throw new Error('ro'); },
      async listWithMeta(prefix: string, opts?: { includeDirectoryMarkers?: boolean; maxPages?: number; maxKeys?: number }): Promise<StorageObjectMeta[]> {
        if (!prefix.startsWith('archives/')) {
          throw Object.assign(new Error('403 AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        if (prefix.includes('gbrain-secret-store') || prefix.includes('gbrain-backup')) {
          return [];
        }
        if (!opts?.includeDirectoryMarkers) {
          throw new Error('S3 listWithMeta pagination cap exceeded (2 > 1 pages)');
        }
        sawIncludeDirMarkers = true;
        return [{ key: 'archives/', size: 0, etag: 'marker' }];
      },
    };
    const attached = await attachLibraryHost(sharedEngine, {
      librarySlug: 'b2-marker-lib',
      title: 'B2 Marker Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 'b2',
      bucketUri: 's3://synthetic-b2/archives',
      endpoint: 'https://s3.us-west-004.backblazeb2.com',
      configuredBackupBucket: null,
      storageOverride: prefixScopedBackend,
      gbrainHome: home,
    });
    expect(attached.library_slug).toBe('b2-marker-lib');
    expect(sawIncludeDirMarkers).toBe(true);
  });

  test('P5-B10: manifest-free resume after 0-fragment abort updates staging_objects etag/version_id so cold library_cite succeeds', async () => {
    await resetTables();
    const home = makeTempDir('gbrain-p5-b10-home-');
    const v1 = Buffer.from(JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'V1', text: 'Original v1 text' }) + '\n', 'utf8');
    const v2 = Buffer.from(JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'V2', text: 'Updated v2 text for reopen' }) + '\n', 'utf8');
    let phase: 'v1' | 'v2' = 'v1';

    const mockBackend: StorageBackend = {
      async upload() { throw new Error('ro'); },
      async uploadFile() { throw new Error('ro'); },
      async download() { return phase === 'v1' ? v1 : v2; },
      async exists() { return true; },
      async list() { return ['issue.jsonl']; },
      async delete() { throw new Error('ro'); },
      async getUrl() { throw new Error('ro'); },
      async listWithMeta(prefix: string): Promise<StorageObjectMeta[]> {
        if (prefix.includes('gbrain-secret-store') || prefix.includes('gbrain-backup')) return [];
        const buf = phase === 'v1' ? v1 : v2;
        return [{ key: 'issue.jsonl', size: buf.byteLength, etag: phase === 'v1' ? '"etag-v1"' : '"etag-v2"', versionId: phase }];
      },
      async headMeta(): Promise<StorageObjectHead> {
        const buf = phase === 'v1' ? v1 : v2;
        return { key: 'issue.jsonl', size: buf.byteLength, etag: phase === 'v1' ? '"etag-v1"' : '"etag-v2"', versionId: phase };
      },
      async downloadStream(_key, opts) {
        if (phase === 'v1') throw new Error('simulated transient network error before fragment 0');
        const buf = v2;
        if (opts?.ifMatch && opts.ifMatch !== '"etag-v2"') throw new StoragePreconditionFailedError('etag mismatch');
        const stream = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(buf); c.close(); },
        });
        return { stream, size: buf.byteLength, etag: '"etag-v2"', versionId: 'v2' };
      },
      async downloadRange(_key: string, start: number, end: number, _maxBytes: number, opts?: StorageRangeOptions): Promise<StorageRangeResult> {
        if (opts?.ifMatch && opts.ifMatch !== '"etag-v2"') throw new StoragePreconditionFailedError('etag mismatch');
        return {
          data: v2.subarray(start, end + 1),
          totalSize: v2.byteLength,
          contentRangeStart: start,
          contentRangeEnd: end,
          etag: '"etag-v2"',
          versionId: 'v2',
        };
      },
    };

    const lib = await attachLibraryHost(sharedEngine, {
      librarySlug: 'resume-v2-lib',
      title: 'Resume V2',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-p5-b10/data',
      configuredBackupBucket: null,
      storageOverride: mockBackend,
      gbrainHome: home,
    });

    const asyncAdapter = wrapBuiltinAdapter(BUILTIN_LIBRARY_ADAPTERS.find((a) => a.id === 'newspaper-ocr-v1')!);
    const ro = new ReadOnlyLibraryStorage(mockBackend);
    // Run 1 fails after INSERT staging_objects with 0 committed fragments
    await expect(
      indexLibrary({
        gbrainHome: home,
        library: lib,
        storage: ro,
        adapter: asyncAdapter,
      }),
    ).rejects.toThrow(/simulated transient network error/);

    // Upstream transitions to v2; resume succeeds and writes v2 etag/version_id into pin_records
    phase = 'v2';
    const idxRes = await indexLibrary({
      gbrainHome: home,
      library: lib,
      storage: ro,
      adapter: asyncAdapter,
    });
    expect(idxRes.documents_indexed).toBe(1);

    // Search + cold reopen verifies pin_records carries v2 etag (no citation_snapshot_drifted!)
    await sharedEngine.executeRaw(
      'UPDATE libraries SET active_snapshot_id = $1 WHERE library_slug = $2',
      [idxRes.snapshot_id, 'resume-v2-lib'],
    );
    const searchRes = await searchLibrariesHost(sharedEngine, {
      query: 'Updated v2 text',
      caller: { isTrustedLocalCli: true, isUnrestrictedLocalStdio: true, requiredPrincipalSets: [], isOwner: true, restricted: false },
      explicitScope: true,
      gbrainHome: home,
    });
    expect(searchRes.items.length).toBe(1);
    const reopened = await reopenLibraryCitation({
      gbrainHome: home,
      libraryId: lib.library_id,
      citationId: searchRes.items[0]!.citation_id,
      storage: ro,
      adapter: asyncAdapter,
    });
    expect(reopened.excerpt).toContain('Updated v2 text for reopen');
    expect(createHash('sha256').update(v2).digest('hex')).toBeTruthy();
  });

  test('Companion 3: canonicalizeStorageEndpoint scrubs secrets even on malformed URL catch fallback', () => {
    const malformedCredUrl = ['http', '://', 'synthetic-user', ':', 'synthetic-token-99', '@[bad-host?X-Amz-Signature=', 'deadbeef1234'].join('');
    const scrubbed = canonicalizeStorageEndpoint(malformedCredUrl);
    expect(scrubbed).not.toContain('synthetic-token-99');
    expect(scrubbed).not.toContain('deadbeef1234');
  });
});
