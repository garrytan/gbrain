/**
 * #11839: an active source with no worktree binding and no local_path is
 * database-only for maintenance even when a directory is supplied.
 * Fails when: the supplied directory sends the unbound source through the
 * owner check and it is refused owner_unavailable.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-unbound-dir-'));
  engine = new PGLiteEngine();
  await engine.connect({ database_path: join(dir, 'pglite') });
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('maintenancePreflight with a directory for an unbound source', () => {
  test('publishes database-only instead of refusing owner_unavailable', async () => {
    const root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `unbound-${randomUUID().slice(0, 8)}`;
    await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
      await engine.setConfig('sync.write_through', 'true');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const outcome = await maintenancePreflight(engine, sourceId, root).then(
        authority => ({ authority, error: null as unknown }), error => ({ authority: null, error: error as unknown }));
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      expect((outcome.error as { code?: string } | null)?.code ?? null).toBeNull();
      expect(outcome.authority?.binding).toBeNull();
      expect(outcome.authority?.writer.databaseOnlyReason).toBe('no_repo_configured');
    });
  }, 60_000);
});
