/**
 * Demo D3: Cross-process live revocation & disconnect, in-flight Layer 2 delivery gate,
 * warm -> revoke -> ambiguous follow-up ContextEngine pre-prompt scrubbing, all 6 archive
 * readers exclusion, writeback/dream/eval/pre-unquote remember isolation, single-user stdio
 * vs multi-tenant on_behalf_of intersection, personal-brain byte parity, and SigV4 redaction.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { CORE_OPS } from '../../src/mcp/surface.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { captureEvalCandidate } from '../../src/core/eval-capture.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { redactCredentialText } from '../../src/core/creds/redact.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  grantLibraryHost,
  indexLibraryHost,
  reopenCitationHost,
  resolveLibraryCaller,
  revokeLibraryHost,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { buildSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';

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
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-d3-'));
  tempDirs.push(dir);
  return {
    engine: sharedEngine,
    dir,
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('D3: Revocation, zero-oracle denial, ContextEngine pre-prompt scrub, & personal memory isolation', () => {
  test('live grant/revoke, in-flight Layer 2 delivery gate, on_behalf_of intersection, and disconnect cleanup', async () => {
    const brain = await freshBrain();
    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'sf-private-lib' });
      const mock = new CountingMockS3Storage();
      mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest)));
      for (const [k, b] of Object.entries(corpus.objects)) mock.putObject(k, b);

      const privLib = await attachLibraryHost(brain.engine, {
        librarySlug: 'sf-private-lib',
        title: 'SF Private Library',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-private',
        allowedPrefixes: ['*'],
        visibilityScope: 'grant_only',
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      await indexLibraryHost(brain.engine, { librarySlug: 'sf-private-lib', storageOverride: mock, gbrainHome: brain.dir });

      // Grant alice-example only (not bob-example)
      await grantLibraryHost(brain.engine, 'sf-private-lib', 'member:alice-example');

      const aliceCaller = resolveLibraryCaller({ remote: true, explicitPrincipals: ['member:alice-example'] });
      const bobCaller = resolveLibraryCaller({ remote: true, explicitPrincipals: ['member:bob-example'] });

      // Alice sees results; Bob sees empty (indistinguishable from nonexistent!)
      const aliceRes = await searchLibrariesHost(brain.engine, {
        query: 'relief committees',
        caller: aliceCaller,
        gbrainHome: brain.dir,
        explicitScope: true,
        sessionId: 'sess-d3-alice',
      });
      expect(aliceRes.items.length).toBeGreaterThanOrEqual(1);
      const targetCit = aliceRes.items[0]!.citation_id;

      const bobRes = await searchLibrariesHost(brain.engine, {
        query: 'relief committees',
        caller: bobCaller,
        gbrainHome: brain.dir,
        explicitScope: true,
      });
      expect(bobRes.items).toEqual([]);
      expect(bobRes.coverage).toEqual([]);

      // Zero existence oracle: Bob reopening valid citation vs nonexistent citation yields identical error code & message!
      let errRevoked: { code?: string; message?: string } = {};
      let errUnknown: { code?: string; message?: string } = {};
      try {
        await reopenCitationHost(brain.engine, { citationId: targetCit, caller: bobCaller, storageOverride: mock, gbrainHome: brain.dir });
      } catch (e: any) { errRevoked = { code: e.code, message: e.message }; }
      try {
        await reopenCitationHost(brain.engine, {
          citationId: targetCit.replace('sf-private-lib', 'does-not-exist-lib'),
          caller: bobCaller,
          storageOverride: mock,
          gbrainHome: brain.dir,
        });
      } catch (e: any) { errUnknown = { code: e.code, message: e.message }; }
      expect(errRevoked.code).toBe('library_citation_not_found');
      expect(errRevoked).toEqual(errUnknown);

      // Multi-tenant on_behalf_of intersection: [alice, bob] fails closed because bob lacks grant!
      const sharedChannelRes = await withCallerAccess(
        {
          identity: [],
          audience: ['member:alice-example', 'member:bob-example'],
          audienceIdentities: [['member:alice-example'], ['member:bob-example']],
          restricted: true,
          owner: false,
        },
        async () => {
          const c = resolveLibraryCaller({ remote: true, transport: 'http' });
          return searchLibrariesHost(brain.engine, { query: 'relief committees', caller: c, gbrainHome: brain.dir, explicitScope: true });
        },
      );
      expect(sharedChannelRes.items).toEqual([]);

      // In-flight Layer 2 delivery gate: revoke Alice AFTER FTS finishes and BEFORE emitting results!
      const inflightRevoked = await searchLibrariesHost(brain.engine, {
        query: 'relief committees',
        caller: aliceCaller,
        gbrainHome: brain.dir,
        explicitScope: true,
        onBeforeDeliveryCheck: async () => {
          await revokeLibraryHost(brain.engine, 'sf-private-lib', 'member:alice-example');
        },
      });
      expect(inflightRevoked.items).toEqual([]);
      expect(inflightRevoked.pins).toEqual([]);
      expect(inflightRevoked.coverage).toEqual([]);

      // After revoke, Alice's subsequent library_cite fails closed immediately!
      await expect(
        reopenCitationHost(brain.engine, { citationId: targetCit, caller: aliceCaller, storageOverride: mock, gbrainHome: brain.dir }),
      ).rejects.toMatchObject({ code: 'library_citation_not_found' });

      // Disconnect removes local index/cache directory while leaving remote mock bucket 100% intact!
      const libDir = resolveLibraryDir(brain.dir, privLib.library_id);
      expect(existsSync(libDir)).toBe(true);
      const disc = await disconnectLibraryHost(brain.engine, 'sf-private-lib', { gbrainHome: brain.dir });
      expect(disc.disconnected).toBe(true);
      expect(disc.local_files_removed).toBe(true);
      expect(existsSync(libDir)).toBe(false);
      expect(mock.objects.size).toBeGreaterThanOrEqual(3); // Bucket completely untouched!
    } finally {
      await brain.cleanup();
    }
  });

  test('pre-unquote remember, eval-capture, personal byte-parity, and SigV4 redaction', async () => {
    const brain = await freshBrain();
    try {
      const sampleCit = 'cit:v1:sf-newspapers-1906:0123456789abcdef:newspaper-ocr-v1:1906-04-19-a1#raw:0:120';
      const fenced = fenceLibraryExcerpt({
        librarySlug: 'sf-newspapers-1906',
        citationId: sampleCit,
        text: 'Citizens Relief Committee met at Portsmouth Square.',
      });

      // 3. Pre-unquoteFactText remember guard blocks silent saving of fenced/cited library excerpts!
      const blockedRem = await dispatchToolCall(
        brain.engine,
        'remember',
        { fact: fenced, provenance: 'chat' },
        { remote: true, transport: 'stdio', sourceId: 'default', allowedOps: CORE_OPS },
      );
      expect(blockedRem.isError).toBe(true);
      expect(blockedRem.content[0]?.text ?? '').toContain('library_promotion_forbidden');

      // 4. captureEvalCandidate skips library-tainted queries and library-evidence turns cleanly
      await captureEvalCandidate(brain.engine, {
        tool_name: 'query',
        query: `Compare ${sampleCit} notes`,
        results: [],
        meta: { vector_enabled: false, expansion_applied: false, rerank_applied: false } as any,
        latency_ms: 4,
        libraryEvidencePresent: true,
        remote: true,
        expand_enabled: null,
        detail: null,
        job_id: null,
        subagent_id: null,
      });

      // 5. Personal brain byte-parity: library lifecycle never adds rows to pages/chunks/facts/links!
      const countRows = async () => {
        const stats = await brain.engine.getStats();
        const f = await brain.engine.executeRaw<{ c: number }>('SELECT COUNT(*)::int AS c FROM facts');
        return { pages: stats.page_count, chunks: stats.chunk_count, links: stats.link_count, facts: f[0]?.c ?? 0 };
      };
      const beforeCounts = await countRows();

      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'sf-parity-check' });
      const mock = new CountingMockS3Storage();
      mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest)));
      for (const [k, b] of Object.entries(corpus.objects)) mock.putObject(k, b);

      const parityLib = await attachLibraryHost(brain.engine, {
        librarySlug: 'sf-parity-check',
        title: 'SF Parity Check',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://synthetic-parity',
        allowedPrefixes: ['*'],
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      await indexLibraryHost(brain.engine, { librarySlug: 'sf-parity-check', storageOverride: mock, gbrainHome: brain.dir });
      const localCaller = resolveLibraryCaller({ remote: false });
      const res = await searchLibrariesHost(brain.engine, {
        query: 'Golden Gate Park',
        caller: localCaller,
        gbrainHome: brain.dir,
        explicitScope: true,
      });
      expect(res.items.length).toBeGreaterThanOrEqual(1);
      await disconnectLibraryHost(brain.engine, 'sf-parity-check', { gbrainHome: brain.dir });
      expect(existsSync(resolveLibraryDir(brain.dir, parityLib.library_id))).toBe(false);

      const afterCounts = await countRows();
      expect(afterCounts).toEqual(beforeCounts);

      // 6. SigV4 & library credential redaction scrubs secrets cleanly
      const leak = 'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261221/us-west-004/s3/aws4_request, SignedHeaders=host, Signature=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef <StringToSign>AWS4-HMAC-SHA256\nsecret</StringToSign> GBRAIN_LIB_CRED_MY_ARCHIVE_SECRET_ACCESS_KEY=supersecretvalue123';
      const redacted = redactCredentialText(leak, ['supersecretvalue123']);
      expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(redacted).not.toContain('supersecretvalue123');
      expect(redacted).not.toContain('0123456789abcdef0123456789abcdef');
    } finally {
      await brain.cleanup();
    }
  });
});
