/**
 * A pin keeps a reader on the archive version they were quoted from. Giving or taking back someone else's access used to
 * drop every reader's pins, so the next search silently answered from the newest version.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import type { LibraryPinToken } from '../../src/core/libraries/types.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { attachLibraryHost, grantLibraryHost, indexLibraryHost, revokeLibraryHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';
import { buildSyntheticWikiCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const SLUG = 'civic-wiki-1906';

for (const backend of testBackends()) {
  describe(`library pins when someone else's access changes (${backend})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'gb-pins-'));
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 240_000);
    afterAll(async () => {
      await close?.();
      rmSync(home, { recursive: true, force: true });
    });

    const index = async (includeUpdatedRevision: boolean) => {
      const corpus = buildSyntheticWikiCorpus({ librarySlug: SLUG, includeUpdatedRevision });
      const storageOverride = new CountingMockS3Storage();
      storageOverride.putObject('library.manifest.json', Buffer.from(JSON.stringify(corpus.manifest)));
      for (const [key, bytes] of Object.entries(corpus.objects)) storageOverride.putObject(key, bytes);
      await indexLibraryHost(engine, { librarySlug: SLUG, storageOverride, gbrainHome: home });
    };
    const search = (member: string, libraryPins?: LibraryPinToken[]) => searchLibrariesHost(engine, {
      query: 'refugees Golden Gate Park Presidio', gbrainHome: home, requestedSlugs: [SLUG], explicitScope: true, libraryPins,
      caller: resolveLibraryCaller({ remote: true, transport: 'http', explicitPrincipals: [`member:${member}`] } as never),
    });
    const versions = async (member: string, pins?: LibraryPinToken[]) => (await search(member, pins)).items.map((item) => [item.revision_id, item.snapshot_status]);

    test('a pinned version stays when another reader is let in or taken out, and nobody without access can use it', async () => {
      await attachLibraryHost(engine, {
        librarySlug: SLUG, title: 'Civic wiki', adapterId: 'wiki-revision-v1', backend: 's3', bucketUri: 's3://synthetic-wiki',
        allowedPrefixes: ['*'], visibilityScope: 'grant_only', configuredBackupBucket: null, gbrainHome: home,
      });
      await index(false);
      await grantLibraryHost(engine, SLUG, 'member:alice-example');
      const pin = (await search('alice-example')).items[0]!.pin;
      await index(true);
      const pinned = [['rev_2026_01', 'pinned_historical']];
      expect(await versions('alice-example', [pin])).toEqual(pinned);

      await grantLibraryHost(engine, SLUG, 'member:bob-example');
      expect(await versions('alice-example', [pin])).toEqual(pinned);
      await revokeLibraryHost(engine, SLUG, 'member:bob-example');
      expect(await versions('alice-example', [pin])).toEqual(pinned);
      expect(await versions('bob-example', [pin])).toEqual([]);

      await revokeLibraryHost(engine, SLUG, 'member:alice-example');
      expect(await versions('alice-example', [pin])).toEqual([]);
    }, 120_000);
  });
}
