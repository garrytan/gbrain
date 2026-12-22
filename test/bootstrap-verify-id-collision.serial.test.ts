/**
 * `gbrain bootstrap verify` writes test pages to the workspace's own source. When another checkout already has that id
 * and verify cannot move this workspace to a free one, it must stop before it writes anything.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readManifest, writeManifest } from '../src/core/bootstrap/format.ts';
import { deriveWorkspaceSourceId, verifyWorkspace } from '../src/core/bootstrap/verify.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const KEYLESS: CapabilityReport = { embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless' };

for (const backend of ['pglite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)('[' + backend + '] bootstrap verify with an unresolved source id', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let root: string;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'gb-verify-collision-'));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
      // Verify deletes its own test pages, so a trigger keeps count of every page that was ever written.
      await engine.executeRaw('CREATE TABLE test_page_writes (source_id text, slug text)');
      await engine.executeRaw(`CREATE FUNCTION test_log_page_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO test_page_writes VALUES (NEW.source_id, NEW.slug); RETURN NEW; END $$`);
      await engine.executeRaw('CREATE TRIGGER test_log_page_write AFTER INSERT ON pages FOR EACH ROW EXECUTE FUNCTION test_log_page_write()');
    }, 180_000);

    afterAll(async () => {
      await close?.();
      rmSync(root, { recursive: true, force: true });
    });

    const checkout = (name: string): string => {
      const dir = join(root, name);
      mkdirSync(join(dir, 'brain'), { recursive: true });
      return dir;
    };

    /** A source in normal use on this machine, so that a write to it would go through. */
    const register = async (id: string, dir: string): Promise<void> => {
      await addSource(engine, { id, localPath: join(dir, 'brain'), force: true });
      await claimWorktree(engine, id, join(dir, 'brain'));
    };

    async function verify(id: string, prepare: (ws: string) => Promise<void> | void) {
      const other = checkout(id + '-other');
      const ws = checkout(id + '-ws');
      writeManifest(ws, { format_version: 1, initialized: true, agent_name: 'Second', created_by: 'test', created_at: new Date().toISOString(), source_id: id });
      const home = join(root, 'home', '.gbrain');
      mkdirSync(join(home, 'bootstrap'), { recursive: true });
      const report = await withEnv({ GBRAIN_HOME: join(root, 'home') }, async () => {
        await register(id, other);
        await prepare(ws);
        await engine.executeRaw('DELETE FROM test_page_writes');
        try { return await verifyWorkspace(engine, ws, { sourceId: id, gbrainHomeDir: home, capabilities: KEYLESS, sweepBudgetMs: 5_000 }); }
        finally { await disposePersistenceConsumer(engine); }
      });
      const writes = await engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM test_page_writes');
      return { ws, other, report, writes };
    }

    const expectStopped = (id: string, { ws, other, report, writes }: Awaited<ReturnType<typeof verify>>) => {
      expect(writes).toEqual([]);
      expect(readdirSync(join(other, 'brain')).filter((name) => !name.startsWith('.gbrain-owner'))).toEqual([]);
      expect(report.ok).toBe(false);
      const by = (name: string) => report.checks.filter((c) => c.id === name);
      expect(by('source_id')).toMatchObject([{ ok: false }]);
      expect(by('source_id')[0]!.detail).toContain('No test page was written');
      expect(by('source_id')[0]!.detail).toContain(join(ws, 'agent.json'));
      expect(by('roundtrip')).toMatchObject([{ ok: false }]);
      expect(by('hooks_smoke')[0]!.detail).toContain('skipped');
      expect(readManifest(ws)).toMatchObject({ manifest: { source_id: id } });
    };

    test('writes nothing when the new id cannot be saved', async () => {
      const id = 'unsaved-' + backend;
      // agent.json is replaced through a temporary file; a folder with that name makes the write fail for every user.
      expectStopped(id, await verify(id, (ws) => { mkdirSync(join(ws, 'agent.json.tmp-' + process.pid)); }));
    }, 120_000);

    test('writes nothing when the new id belongs to another checkout too', async () => {
      const id = 'taken-' + backend;
      expectStopped(id, await verify(id, async (ws) => {
        await register(deriveWorkspaceSourceId(ws), checkout(id + '-third'));
      }));
    }, 120_000);

    test('writes nothing when it cannot read which checkout has the id', async () => {
      const id = 'unread-' + backend;
      const original = engine.executeRaw.bind(engine);
      try {
        expectStopped(id, await verify(id, () => {
          engine.executeRaw = ((sql: string, params?: unknown[]) => (sql.startsWith('SELECT local_path FROM sources WHERE id = $1') && params?.[0] === id
            ? Promise.reject(new Error('connection reset')) : original(sql, params))) as typeof engine.executeRaw;
        }));
      } finally { engine.executeRaw = original; }
    }, 120_000);
  });
}
