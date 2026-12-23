/**
 * Reference libraries on real PostgreSQL (GBLIB-289767):
 * Proves v359 transactional ledger, live grant/revoke, zero-oracle remote=true
 * denial, cold HTTP 206 cit:v1 reopen, atomic disconnect cleanup, and personal
 * brain parity against pgvector/pg16 (parity with PGLite unit suites D1-D5).
 *
 * Gated by DATABASE_URL — skips gracefully without real Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  evictLibraryCacheHost,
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

const describePg = hasDatabase() ? describe : describe.skip;

describePg('Reference Libraries on real Postgres (GBLIB-289767)', () => {
  let gbrainHome: string;

  beforeAll(async () => {
    await setupDB();
    gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-lib-pg-e2e-'));
  }, 240_000);

  afterAll(async () => {
    rmSync(gbrainHome, { recursive: true, force: true });
    await teardownDB();
  });

  test('v359 ledger, grant/revoke, remote=true zero-oracle denial, cold HTTP 206 reopen, and atomic disconnect on Postgres', async () => {
    const engine = getEngine();
    const statsBefore = await engine.getStats();

    const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'pg-sf-1906' });
    const mock = new CountingMockS3Storage();
    mock.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest)));
    for (const [k, b] of Object.entries(corpus.objects)) mock.putObject(k, b);

    const pgLib = await attachLibraryHost(engine, {
      librarySlug: 'pg-sf-1906',
      title: 'PG SF 1906 Archive',
      adapterId: 'newspaper-ocr-v1',
      backend: 's3',
      bucketUri: 's3://synthetic-pg-archive',
        allowedPrefixes: ['*'],
      visibilityScope: 'grant_only',
      configuredBackupBucket: null,
      gbrainHome,
    });
    const idx = await indexLibraryHost(engine, {
      librarySlug: 'pg-sf-1906',
      storageOverride: mock,
      gbrainHome,
    });
    expect(idx.status).toBe('indexed');
    expect(idx.documents_indexed).toBeGreaterThanOrEqual(4);

    // Grant alice-example only; bob-example gets zero-oracle empty/not_found
    await grantLibraryHost(engine, 'pg-sf-1906', 'member:alice-example');
    const alice = resolveLibraryCaller({ remote: true, explicitPrincipals: ['member:alice-example'] });
    const bob = resolveLibraryCaller({ remote: true, explicitPrincipals: ['member:bob-example'] });

    const aliceHits = await searchLibrariesHost(engine, {
      query: 'Golden Gate Park refugees',
      caller: alice,
      gbrainHome,
      explicitScope: true,
    });
    expect(aliceHits.items.length).toBeGreaterThanOrEqual(1);
    const citId = aliceHits.items[0]!.citation_id;

    const bobHits = await searchLibrariesHost(engine, {
      query: 'Golden Gate Park refugees',
      caller: bob,
      gbrainHome,
      explicitScope: true,
    });
    expect(bobHits.items).toEqual([]);
    await expect(
      reopenCitationHost(engine, { citationId: citId, caller: bob, storageOverride: mock, gbrainHome }),
    ).rejects.toMatchObject({ code: 'library_citation_not_found' });

    // Cold HTTP 206 reopen works for Alice
    await evictLibraryCacheHost(engine, 'pg-sf-1906', { gbrainHome });
    const rangesBefore = mock.rangeCalls.length;
    const reopened = await reopenCitationHost(engine, {
      citationId: citId,
      caller: alice,
      storageOverride: mock,
      gbrainHome,
    });
    expect(reopened.verified).toBe(true);
    expect(mock.rangeCalls.length - rangesBefore).toBe(1);

    // Live revoke drops Alice's access immediately
    await revokeLibraryHost(engine, 'pg-sf-1906', 'member:alice-example');
    const aliceAfter = await searchLibrariesHost(engine, {
      query: 'Golden Gate Park refugees',
      caller: alice,
      gbrainHome,
      explicitScope: true,
    });
    expect(aliceAfter.items).toEqual([]);
    await expect(
      reopenCitationHost(engine, { citationId: citId, caller: alice, storageOverride: mock, gbrainHome }),
    ).rejects.toMatchObject({ code: 'library_citation_not_found' });

    // Atomic disconnect removes local index/cache and leaves personal brain tables untouched
    await disconnectLibraryHost(engine, 'pg-sf-1906', { gbrainHome });
    expect(existsSync(resolveLibraryDir(gbrainHome, pgLib.library_id))).toBe(false);

    const statsAfter = await engine.getStats();
    expect(statsAfter.page_count).toBe(statsBefore.page_count);
    expect(statsAfter.chunk_count).toBe(statsBefore.chunk_count);
    expect(statsAfter.link_count).toBe(statsBefore.link_count);
  });
});
