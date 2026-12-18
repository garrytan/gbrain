/**
 * The admin Request Log pages by offset over a total order: requests that share a created_at
 * come newest id first, so walking the pages shows every request exactly once.
 * Fails when: /admin/api/requests orders by created_at alone and an OFFSET page skips or
 * repeats tied rows.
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

  describe(`${backend}: admin request log over tied created_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let admin: ReturnType<typeof serveAdmin>;
    let newest: number[] = [];
    const page = async (n: number) => {
      const res = await fetch(`${admin.base}/admin/api/requests?page=${n}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { rows: Array<{ id: number }> }).rows.map(row => Number(row.id));
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      admin = serveAdmin(engine, backend);
      await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, created_at)
        SELECT 'acme-key', 'query', '2026-01-15T12:00:00Z'::timestamptz FROM generate_series(1, 140)`);
      // Move a third of the rows to the end of the heap, so scan order is not id order.
      await engine.executeRaw(`UPDATE mcp_request_log SET operation = operation WHERE id % 3 = 0`);
      newest = (await engine.executeRaw<{ id: number }>(`SELECT id FROM mcp_request_log ORDER BY id DESC`)).map(row => Number(row.id));
    }, 120_000);
    afterAll(async () => { await admin?.stop(); await close(); });

    test('the three pages concatenate to every request, newest id first', async () => {
      expect([...await page(1), ...await page(2), ...await page(3)]).toEqual(newest);
    });

    test('rows rewritten between two pages neither skip nor repeat a request', async () => {
      const first = await page(1);
      await engine.executeRaw(`UPDATE mcp_request_log SET operation = operation WHERE id > $1`, [newest[20]!]);
      expect([...first, ...await page(2), ...await page(3)]).toEqual(newest);
    });
  });
}
