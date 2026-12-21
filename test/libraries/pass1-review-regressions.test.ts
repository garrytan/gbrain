/**
 * Pass 1 Review Regression Suite for GBrain Reference Libraries (GBLIB-289767).
 *
 * Pins every security, isolation, contract, circuit-breaker, and config finding
 * uncovered during cross-family review so none can silently regress.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { withEnv } from '../helpers/with-env.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { buildCitationId } from '../../src/core/libraries/citation-id.ts';
import { resolveAuthorizedLibraries, resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import {
  extractLibrarySlugsFromText,
  isLibraryTaintedText,
} from '../../src/core/libraries/taint.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { validateCredentialRef } from '../../src/libraries/creds.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  grantLibraryHost,
  indexLibraryHost,
  openReadOnlyLibraryStorage,
  readLibraryRuntimeKnobs,
} from '../../src/libraries/runtime.ts';
import { maybeSearchAttachedLibraries } from '../../src/core/ops/libraries.ts';
import { operationsByName } from '../../src/core/operations.ts';

import { S3Storage } from '../../src/core/storage/s3.ts';
import { buildSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';
import type { StorageBackend } from '../../src/core/storage.ts';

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

async function freshBrain() {
  await resetPgliteState(sharedEngine);
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-p1-reg-'));
  tempDirs.push(dir);
  return {
    engine: sharedEngine,
    dir,
    cleanup: async () => {},
  };
}

describe('Pass 1 review regressions: security, isolation, circuit breakers & config', () => {
  test('F2: resolveLibraryCaller fails closed for non-stdio, bound-stdio, scoped, and on_behalf_of', async () => {
    const brain = await freshBrain();
    try {
      await attachLibraryHost(brain.engine, {
        librarySlug: 'reg-auth-lib',
        title: 'Reg Auth Lib',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-auth/prefix',
        visibilityScope: 'private',
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      await grantLibraryHost(brain.engine, 'reg-auth-lib', 'member:alice-example');

      // 1. Unauthenticated HTTP caller on unrestricted brain must NOT become unrestricted stdio
      const httpNoAuth = withCallerAccess({ restricted: false, identity: [], owner: false }, () =>
        resolveLibraryCaller({ remote: true, transport: 'http' }),
      );
      expect(httpNoAuth.isUnrestrictedLocalStdio).toBe(false);
      expect(await resolveAuthorizedLibraries(brain.engine, httpNoAuth)).toHaveLength(0);

      // 2. Unknown/omitted transport with no auth must NOT become unrestricted stdio
      const unknownTransport = withCallerAccess({ restricted: false, identity: [], owner: false }, () =>
        resolveLibraryCaller({ remote: true }),
      );
      expect(unknownTransport.isUnrestrictedLocalStdio).toBe(false);
      expect(await resolveAuthorizedLibraries(brain.engine, unknownTransport)).toHaveLength(0);

      // 3. Stdio bound to a member (identity non-empty) must NOT bypass grants
      const boundStdio = withCallerAccess({ restricted: false, identity: ['member:bob-example'], owner: false }, () =>
        resolveLibraryCaller({ remote: true, transport: 'stdio' }),
      );
      expect(boundStdio.isUnrestrictedLocalStdio).toBe(false);
      expect(await resolveAuthorizedLibraries(brain.engine, boundStdio)).toHaveLength(0);

      // 4. Single-user local stdio (unrestricted, unbound, no audience/actor) IS authorized
      const soloStdio = withCallerAccess({ restricted: false, identity: [], owner: false }, () =>
        resolveLibraryCaller({ remote: true, transport: 'stdio' }),
      );
      expect(soloStdio.isUnrestrictedLocalStdio).toBe(true);
      expect(await resolveAuthorizedLibraries(brain.engine, soloStdio)).toHaveLength(1);

      // 5. on_behalf_of: ungranted caller (bob) acting for granted audience (alice) MUST be denied
      //    even though CallerAccess.identity holds alice's identity for single-entry audience!
      const oboBobForAlice = withCallerAccess(
        {
          restricted: true,
          owner: false,
          identity: ['member:alice-example'],
          audience: ['member:alice-example'],
          audienceIdentities: [['member:alice-example']],
        },
        () =>
          resolveLibraryCaller({
            remote: true,
            transport: 'http',
            auth: {
              tokenName: 'bob-tok',
              clientId: 'bob-client',
              scopes: ['read'],
              member: { id: 'bob-example', groups: [] },
            } as any,
          }),
      );
      expect(oboBobForAlice.requiredPrincipalSets.length).toBe(2);
      expect(await resolveAuthorizedLibraries(brain.engine, oboBobForAlice)).toHaveLength(0);

      // 6. on_behalf_of with no caller auth & !owner fails closed (pushes empty caller set)
      const oboUnboundCaller = withCallerAccess(
        {
          restricted: true,
          owner: false,
          identity: ['member:alice-example'],
          audience: ['member:alice-example'],
          audienceIdentities: [['member:alice-example']],
        },
        () => resolveLibraryCaller({ remote: true, transport: 'http' }),
      );
      expect(await resolveAuthorizedLibraries(brain.engine, oboUnboundCaller)).toHaveLength(0);

      // 7. DB error other than missing-table is rethrown (not swallowed as [])
      const brokenEngine = {
        executeRaw: async () => {
          const e = new Error('permission denied for relation libraries') as Error & { code?: string };
          e.code = '42501';
          throw e;
        },
      };
      await expect(resolveAuthorizedLibraries(brokenEngine as any, soloStdio)).rejects.toThrow(/permission denied/);
    } finally {
      await brain.cleanup();
    }
  });

  test('F3: canonical cit:v1 locators (raw_bytes/frame_bytes/stream_prefix) are detected', () => {
    const rawCit = buildCitationId({
      librarySlug: 'sf-news-1906',
      objectSha256: 'a'.repeat(64),
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: '1906-04-18/p1',
      locator: { mode: 'raw_bytes', rawStart: 0, rawEnd: 42, sliceSha256_16: '0123456789abcdef' },
    });
    const frameCit = buildCitationId({
      librarySlug: 'sf-news-1906',
      objectSha256: 'b'.repeat(64),
      adapterId: 'newspaper-ocr-v1',
      docCanonicalKey: '1906-04-19/p2',
      locator: { mode: 'frame_bytes', frameStart: 0, frameEnd: 512, innerStart: 10, innerEnd: 90, sliceSha256_16: 'fedcba9876543210' },
    });
    const streamCit = buildCitationId({
      librarySlug: 'civic-wiki',
      objectSha256: 'c'.repeat(64),
      adapterId: 'wiki-revision-v1',
      docCanonicalKey: 'Category:1906',
      locator: { mode: 'stream_prefix', streamByteLimit: 2048, innerStart: 0, innerEnd: 120, sliceSha256_16: 'abcdef0123456789' },
    });

    for (const [cit, slug] of [[rawCit, 'sf-news-1906'], [frameCit, 'sf-news-1906'], [streamCit, 'civic-wiki']] as const) {
      expect(isLibraryTaintedText(`Reference ${cit} confirms the date.`)).toBe(true);
      expect(extractLibrarySlugsFromText(`Reference ${cit} confirms the date.`)).toContain(slug);
    }

  });

  test('F5 & F7: attachLibraryHost enforces prefix allowlist, case-insensitive backup bucket, local .gbrain guard, sentinels, conflict, URL redaction, and no-echo credential_ref', async () => {
    const brain = await freshBrain();
    const safeLocalDir = mkdtempSync(join(tmpdir(), 'gbrain-safe-local-'));
    const sentinelLocalDir = mkdtempSync(join(tmpdir(), 'gbrain-sentinel-local-'));
    try {
      // openReadOnlyLibraryStorage rejects null localPath (never defaults to '/')
      expect(() => openReadOnlyLibraryStorage({ backend: 'local', localPath: null })).toThrow(/non-empty localPath/);

      // validateCredentialRef never echoes the rejected input value
      const badRefInput = 'invalid-ref-should-not-echo/xyz';
      let credErr = '';
      try {
        validateCredentialRef(badRefInput);
      } catch (e) {
        credErr = (e as Error).message;
      }
      expect(credErr).toContain('Invalid credential_ref');
      expect(credErr).not.toContain(badRefInput);

      // Un-allowlisted bucket root refused
      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'root-refused',
          title: 'Root Refused',
          adapterId: 'newspaper-ocr-v1',
          backend: 's3',
          bucketUri: 's3://dedicated-archive-root',
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_prefix_not_allowlisted' });

      // Case-insensitive backup bucket match refused
      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'case-backup',
          title: 'Case Backup',
          adapterId: 'newspaper-ocr-v1',
          backend: 'b2',
          bucketUri: 'b2://MY-GBRAIN-BACKUPS/ref',
          configuredBackupBucket: 'my-gbrain-backups',
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

      // Local path inside .gbrain refused
      const insideDotGbrain = join(brain.dir, '.gbrain', 'sub');
      mkdirSync(insideDotGbrain, { recursive: true });
      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'inside-dot-gbrain',
          title: 'Inside Dot GBrain',
          adapterId: 'newspaper-ocr-v1',
          backend: 'local',
          bucketUri: insideDotGbrain,
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

      // Local path containing backup sentinel prefix refused
      mkdirSync(join(sentinelLocalDir, 'gbrain-backup'), { recursive: true });
      writeFileSync(join(sentinelLocalDir, 'gbrain-backup', 'marker.txt'), 'backup');
      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'sentinel-local',
          title: 'Sentinel Local',
          adapterId: 'newspaper-ocr-v1',
          backend: 'local',
          bucketUri: sentinelLocalDir,
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

      // Signed/credentialed bucketUri is refused fail-closed without echoing secrets
      let uriErr: unknown = null;
      try {
        await attachLibraryHost(brain.engine, {
          librarySlug: 'signed-uri-reject',
          title: 'Signed URI Reject',
          adapterId: 'newspaper-ocr-v1',
          backend: 's3',
          bucketUri: 's3://dedicated-archive/papers?X-Amz-Signature=sigval',
          credentialRef: 'ARCHIVE_RO',
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        });
      } catch (e) {
        uriErr = e;
      }
      expect((uriErr as { code?: string })?.code).toBe('invalid_params');
      expect(String(uriErr)).not.toContain('sigval');

      // Valid attach strips URL query/userinfo credentials on endpoint and refuses duplicate attach with library_attach_conflict
      const endpointWithCreds = 'https://' + 'acct' + ':' + 'pwval' + '@' + 's3.example.test/?X-Amz-Signature=sigval';
      const attached = await attachLibraryHost(brain.engine, {
        librarySlug: 'dup-check',
        title: 'Dup Check',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://dedicated-archive/papers',
        endpoint: endpointWithCreds,
        credentialRef: 'ARCHIVE_RO',
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      expect(attached.endpoint).not.toContain('pwval');
      expect(attached.endpoint).not.toContain('sigval');
      expect(String(attached.metadata_json.bucket_uri)).not.toContain('sigval');

      await expect(
        attachLibraryHost(brain.engine, {
          librarySlug: 'dup-check',
          title: 'Dup Check 2',
          adapterId: 'newspaper-ocr-v1',
          backend: 's3',
          bucketUri: 's3://dedicated-archive/papers',
          configuredBackupBucket: null,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_attach_conflict' });

      // Re-attach succeeds AFTER disconnect
      await disconnectLibraryHost(brain.engine, 'dup-check', { gbrainHome: brain.dir });
      const reattached = await attachLibraryHost(brain.engine, {
        librarySlug: 'dup-check',
        title: 'Reattached',
        adapterId: 'newspaper-ocr-v1',
        backend: 'local',
        bucketUri: safeLocalDir,
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      expect(reattached.status).toBe('attached');

      // Mid-stream downloadStream error is normalized & redacted
      const redactedNeedle = 'stream-needle-999';
      const failingBackend: StorageBackend = {
        upload: async () => {},
        uploadFile: async () => {},
        download: async () => Buffer.alloc(0),
        delete: async () => {},
        exists: async () => true,
        list: async () => [],
        getUrl: async () => '',
        downloadStream: async () => ({
          size: 100,
          stream: new ReadableStream<Uint8Array>({
            pull() {
              throw new Error(`stream failed with https://s3.example.test/obj?X-Amz-Signature=${redactedNeedle}`);
            },
          }),
        }),
      };
      const ro = new ReadOnlyLibraryStorage(failingBackend, {
        bucket: 'test-bkt',
        endpoint: 'https://s3.example.test',
        credentialRef: 'ARCHIVE_RO',
        secrets: [redactedNeedle],
      });
      const st = await ro.downloadStream('obj');
      const reader = st.stream.getReader();
      let streamErr: any;
      try {
        await reader.read();
      } catch (e) {
        streamErr = e;
      }
      expect(streamErr?.code).toBe('library_storage_unreachable');
      expect(String(streamErr?.message)).not.toContain(redactedNeedle);
    } finally {
      await brain.cleanup();
      rmSync(safeLocalDir, { recursive: true, force: true });
      rmSync(sentinelLocalDir, { recursive: true, force: true });
    }
  });

  test('F6, F8, F9: indexer breakers count manifest bytes & cap egress/pagination, config knobs work, default-ON query skips eval_candidates, and skill is mutating', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'breaker-lib' });
      const mock = new CountingMockS3Storage();
      const manifestBuf = Buffer.from(JSON.stringify(corpus.manifest, null, 2));
      mock.putObject('library.manifest.json', manifestBuf);
      for (const [k, b] of Object.entries(corpus.objects)) mock.putObject(k, b);

      await attachLibraryHost(brain.engine, {
        librarySlug: 'breaker-lib',
        title: 'Breaker Lib',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-breaker',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });

      // Egress cap equal to manifest size stops BEFORE calling downloadStream on objects
      const streamCallsBefore = mock.streamCalls.length;
      await expect(
        indexLibraryHost(brain.engine, {
          librarySlug: 'breaker-lib',
          storageOverride: mock,
          maxEgressBytes: manifestBuf.byteLength,
          gbrainHome: brain.dir,
        }),
      ).rejects.toMatchObject({ code: 'library_index_interrupted' });
      expect(mock.streamCalls.length).toBe(streamCallsBefore);

      // S3Storage.listWithMeta enforces maxPages cap
      const s3 = new S3Storage({
        backend: 's3',
        bucket: 'fake',
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      });
      let pagesSent = 0;
      (s3 as any).client = {
        send: async () => {
          pagesSent++;
          return { Contents: [{ Key: `k${pagesSent}`, Size: 1 }], IsTruncated: true, NextContinuationToken: `tok-${pagesSent}` };
        },
      };
      await expect(s3.listWithMeta('', { maxPages: 2 })).rejects.toThrow(/pagination cap exceeded/);
      expect(pagesSent).toBe(2);

      // Config knobs read from DB config & default_search=false suppresses unscoped library search
      await brain.engine.setConfig('libraries.default_search', 'false');
      await brain.engine.setConfig('libraries.reopen_max_bytes', '32768');
      await brain.engine.setConfig('libraries.cache_max_bytes', '1048576');
      await brain.engine.setConfig('libraries.search_timeout_ms', '1500');
      const knobs = await readLibraryRuntimeKnobs(brain.engine);
      expect(knobs.defaultSearch).toBe(false);
      expect(knobs.reopenMaxBytes).toBe(32768);
      expect(knobs.cacheMaxBytes).toBe(1048576);
      expect(knobs.searchTimeoutMs).toBe(1500);

      const suppressed = await maybeSearchAttachedLibraries(
        { engine: brain.engine, config: {} as any, logger: console as any, dryRun: false, remote: false, sourceId: 'default' },
        {},
        { queryText: 'refugees Ferry Building' },
      );
      expect(suppressed).toBeNull();

      // Re-enable default_search, index library, verify default-ON query does NOT leak into eval_candidates
      await brain.engine.setConfig('libraries.default_search', 'true');
      await indexLibraryHost(brain.engine, { librarySlug: 'breaker-lib', storageOverride: mock, gbrainHome: brain.dir });

      const queryOp = operationsByName.query!;
      await withEnv({ GBRAIN_HOME: brain.dir }, async () => {
        let emittedMeta: Record<string, unknown> | undefined;
        await queryOp.handler(
          {
            engine: brain.engine,
            config: { eval_capture: { enabled: true, scrub_pii: false } } as any,
            logger: console as any,
            dryRun: false,
            remote: false,
            emitResponseMeta: (_kind: string, m: Record<string, unknown>) => { emittedMeta = m; },
          } as any,
          { query: 'refugees Ferry Building' },
        );
        expect((emittedMeta as any)?.library_evidence?.items?.length).toBeGreaterThan(0);
        await new Promise<void>((r) => setImmediate(r));
        const evalRows = await brain.engine.executeRaw('SELECT COUNT(*)::int AS n FROM eval_candidates', []);
        expect(Number((evalRows[0] as any)?.n ?? 0)).toBe(0);
      });

      // F9: skills/archive-to-library/SKILL.md declares mutating: true
      const skillMd = readFileSync(join(import.meta.dir, '../../skills/archive-to-library/SKILL.md'), 'utf8');
      expect(skillMd).toMatch(/^mutating:\s*true$/m);
    } finally {
      await brain.cleanup();
    }
  });
});
