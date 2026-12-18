/**
 * The calibration pattern drill-down shows 25 resolved takes; takes that share a weight and a
 * since_date are taken oldest id first, like the engine's takes reads.
 * Fails when: /admin/api/calibration/pattern/:id orders by weight and since_date alone and
 * LIMIT 25 keeps whichever tied takes the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import express from 'express';
import type { Server } from 'node:http';
import { mountAdminApi } from '../src/commands/serve-http-admin-api.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

function serveAdmin(engine: BrainEngine, backend: string): { base: string; stop(): Promise<void> } {
  const app = express();
  mountAdminApi(app, {
    engine, config: { engine: backend }, sql: sqlQueryForEngine(engine),
    requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
    adminSessions: new Map(), sseClients: new Set(), oauthProvider: {},
    issuerUrl: new URL('http://127.0.0.1/'), mcpResourceUrl: new URL('http://127.0.0.1/mcp'),
  } as unknown as ServeHttpContext);
  const server: Server = app.listen(0, '127.0.0.1');
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    stop: async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); },
  };
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: calibration pattern takes over tied weight and since_date`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let admin: ReturnType<typeof serveAdmin>;
    let ids: string[] = [];
    const shown = async () => {
      const res = await fetch(`${admin.base}/admin/api/calibration/pattern/1?holder=alice-example`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { takes: Array<{ id: string }> }).takes.map(take => take.id);
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      admin = serveAdmin(engine, backend);
      await engine.executeRaw(`INSERT INTO calibration_profiles (source_id, holder, total_resolved, domain_scorecards, pattern_statements, voice_gate_passed, voice_gate_attempts, active_bias_tags, model_id)
        VALUES ('default', 'alice-example', 60, '{}'::jsonb, ARRAY['An example pattern.'], true, 1, ARRAY[]::text[], 'example-model')`);
      await engine.putPage('notes/ties', { type: 'note', title: 'Ties', compiled_truth: 'Ties.', frontmatter: {} });
      const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/ties'`);
      await engine.addTakesBatch(Array.from({ length: 60 }, (_, i) => ({ page_id: Number(row!.id), row_num: i + 1, claim: `claim ${i + 1}`, kind: 'bet', holder: 'alice-example', weight: 0.5, since_date: '2026-01' })) as never);
      await engine.executeRaw(`UPDATE takes SET resolved_at = '2026-06-01T00:00:00Z', resolved_quality = 'partial'`);
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE row_num <= 20`);
      ids = (await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM takes ORDER BY takes.id`)).map(take => take.id);
    }, 120_000);
    afterAll(async () => { await admin?.stop(); await close(); });

    test('the 25 takes shown are the 25 oldest tied takes', async () => {
      expect(await shown()).toEqual(ids.slice(0, 25));
    });

    test('rows rewritten between two calls do not change the takes shown', async () => {
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE row_num BETWEEN 1 AND 10`);
      expect(await shown()).toEqual(ids.slice(0, 25));
    });
  });
}
