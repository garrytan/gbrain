import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { claimSourceCleanup, claimSourceCleanupInTx } from '../../src/core/engine-sql/episode-removal.ts';
import { episodeTransaction } from '../../src/core/engine-sql/episodes.ts';
import { importFixture, purgeEpisodes } from '../../src/core/episodes/service.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { episodeStorageContract } from '../helpers/episode-storage-contract.ts';
import { episodeReaderContract } from '../helpers/episode-reader-contract.ts';
import { episodeCliContract } from '../helpers/episode-cli-contract.ts';

(hasDatabase() ? describe : describe.skip)('PostgreSQL engineering episodes', () => {
  afterAll(teardownDB);
  test('fresh PostgreSQL CLI processes replay, query and purge', async () => {
    await setupDB();
    await episodeCliContract(process.env.DATABASE_URL!);
  }, 120000);
  test('snapshot, replay, revocation and purge', async () => {
    await episodeStorageContract(await setupDB());
  }, 90000);
  test('scoped episode reads through real MCP dispatch', async () => {
    await episodeReaderContract(await setupDB());
  }, 90000);
  test('two connections serialize cleanup with enrollment in both orders', async () => {
    const engine = await setupDB();
    const other = new PostgresEngine();
    const database_url = process.env.DATABASE_URL!;
    assertSafeE2eDatabaseUrl(database_url);
    await other.connect({ engine: 'postgres', database_url, poolSize: 2 });
    try {
      const [source] = await engine.executeRaw<{incarnation: string}>(
        `INSERT INTO sources (id,name) VALUES ('race-ep','race-ep') RETURNING incarnation`);
      const scope = { source_id: 'race-ep', tenant: 't', project: 'demo', room: 'r' };
      const claim = { sourceId: scope.source_id, operation: 'remove' as const, holder: 'test', claimId: randomUUID() };
      const fixture = { fingerprint: 'test', policy: { ...scope, dictionary: [], inputs: [], readers: [] }, events: [], available: new Map<string, string>() };
      let cleanup: ReturnType<typeof claimSourceCleanup> | undefined;
      await episodeTransaction(engine, async store => {
        expect(await store.source(scope.source_id)).toBe(source.incarnation);
        cleanup = claimSourceCleanup(other, claim);
        await store.enroll(scope, source.incarnation, randomUUID(), 'test', {
          inputs: {}, next: 0, retention: 30, readers: [], enrolled: new Date().toISOString(),
          daily: { day: '2026-01-01', bytes: 0, events: 0 },
        });
      });
      expect(await cleanup).toMatchObject({ status: 'enrolled' });
      const preview = await purgeEpisodes(engine, scope, 'preview');
      await purgeEpisodes(engine, scope, preview.token!);
      let refused: Promise<string> | undefined;
      await engine.transaction(async tx => {
        expect(await claimSourceCleanupInTx(tx, claim)).toMatchObject({ status: 'claimed' });
        refused = importFixture(other, fixture).then(() => 'admitted', err => err.code);
      });
      expect(await refused).toBe('episodes_busy');
      await engine.executeRaw(`DELETE FROM sources WHERE id='race-ep'`);
    } finally { await other.disconnect(); }
  }, 90000);
});
