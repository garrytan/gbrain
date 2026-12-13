import { expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { episodeStorageContract } from './helpers/episode-storage-contract.ts';

test('fresh storage restricts deletion of an episode-only source', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ database_url: '' });
    await engine.initSchema();
    await episodeStorageContract(engine);
    await engine.executeRaw(`INSERT INTO episode_enrollments(source_incarnation, project, tenant, room, epoch, policy_hash)
      SELECT incarnation, 'demo', 'lab', 'dev', 'epoch', 'digest' FROM sources WHERE id='default'`);
    await expect(engine.executeRaw("DELETE FROM sources WHERE id = 'default'")).rejects.toThrow();
    expect(await engine.executeRaw("SELECT project FROM episode_enrollments")).toEqual([{ project: 'demo' }]);
  } finally {
    await engine.disconnect();
  }
}, 60_000);
