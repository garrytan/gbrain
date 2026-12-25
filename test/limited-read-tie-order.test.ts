/**
 * #12225: more limited or paged reads over a tied sort key (the paged operations are in
 * paged-read-tie-order.test.ts). Rewriting a row changes the physical order, never the answer.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the admin request log's pages, the calibration drill-down, the abandoned-threads card,
 *    pending people promotions, `gbrain core suggest` and `gbrain files list`.
 * 2. Fails when: one of their ORDER BY clauses loses its unique tail.
 * 3. Existing coverage: none reads tied rows.
 * 4. Seams: the admin session check (requireAdmin) is a pass-through. PGLite always, Postgres when
 *    DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCore } from '../src/commands/core.ts';
import { runFiles } from '../src/commands/files.ts';
import { mountAdminApi } from '../src/commands/serve-http-admin-api.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TIED_AT = '2026-01-15T12:00:00Z';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: limited reads over a tied sort key`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let server: Server; let base: string;

    const column = async (sql: string) => (await engine.executeRaw<{ v: unknown }>(sql)).map(row => String(row.v));
    const admin = async (path: string) => {
      const res = await fetch(`${base}/admin/api/${path}`);
      expect(res.status).toBe(200);
      return res;
    };
    const printed = async (run: () => Promise<unknown>) => {
      const lines: string[] = [];
      const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      try { await run(); } finally { log.mockRestore(); }
      return lines.join('\n');
    };
    /** The read's answer before and after its first rows are rewritten in place. */
    const stable = async (expected: string[], read: () => Promise<string[]>, rewrite: string) => {
      expect(await read()).toEqual(expected);
      await engine.executeRaw(rewrite);
      expect(await read()).toEqual(expected);
    };

    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const app = express();
      mountAdminApi(app, {
        engine, config: { engine: backend }, sql: sqlQueryForEngine(engine), requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
        adminSessions: new Map(), sseClients: new Set(), oauthProvider: {}, issuerUrl: new URL('http://127.0.0.1/'), mcpResourceUrl: new URL('http://127.0.0.1/mcp'),
      } as unknown as ServeHttpContext);
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>(ready => { server.listening ? ready() : server.once('listening', () => ready()); });
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, created_at)
        SELECT 'acme-key', 'query', $1::text::timestamptz FROM generate_series(1, 140)`, [TIED_AT]);
      await engine.executeRaw(`INSERT INTO calibration_profiles (source_id, holder, total_resolved, domain_scorecards, pattern_statements, voice_gate_passed, voice_gate_attempts, active_bias_tags, model_id)
        VALUES ('default', 'alice-example', 60, '{}'::jsonb, ARRAY['An example pattern.'], true, 1, ARRAY[]::text[], 'example-model')`);
      for (let i = 0; i < 24; i++) {
        const nn = String((i * 7) % 24).padStart(2, '0');
        await engine.putPage(`notes/profile-${nn}`, { type: 'note', title: 'Profile', compiled_truth: 'A small synthetic page that reads like a profile page.', frontmatter: {} });
      }
      await engine.executeRaw(`INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash)
        SELECT 'default', 'notes/profile-00', 'scan.pdf', 'f/' || n, 'application/pdf', 1024 * n, 'f' || n FROM generate_series(1, 260) n`);
      await engine.executeRaw(`UPDATE pages SET updated_at = $1::text::timestamptz`, [TIED_AT]);
      await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, active, resolved_at, resolved_quality)
        SELECT p.id, n, 'claim ' || n, 'bet', 'alice-example', 0.8, '2020-01', true, CASE WHEN n <= 60 THEN now() END, CASE WHEN n <= 60 THEN 'partial' END
          FROM pages p, generate_series(1, 90) n WHERE p.slug = 'notes/profile-00'`);
      for (let i = 0; i < 70; i++) {
        await engine.executeRaw(`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, plan, updated_at)
          VALUES ($1, 'default', 'inc', $2, 'digest', 'create', 'people/alice-example', 'pending', '{}'::jsonb, $3::text::timestamptz)`,
        [`receipt-${String((i * 37) % 70).padStart(2, '0')}`, `candidate-${String(i).padStart(2, '0')}`, TIED_AT]);
      }
    }, 180_000);
    afterAll(async () => {
      if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
      await close?.();
    });

    test('the admin request log shows every request once across its pages', async () => {
      const seen: string[] = [];
      for (const page of [1, 2, 3]) {
        seen.push(...((await (await admin(`requests?page=${page}`)).json()) as { rows: Array<{ id: number }> }).rows.map(row => String(row.id)));
        await engine.executeRaw(`UPDATE mcp_request_log SET operation = operation WHERE id % 3 = 0`);
      }
      expect(seen).toEqual(await column(`SELECT id AS v FROM mcp_request_log ORDER BY id DESC`));
    });

    test('the calibration drill-down keeps the oldest tied takes', async () => {
      await stable(await column(`SELECT id AS v FROM takes WHERE resolved_at IS NOT NULL ORDER BY id LIMIT 25`),
        async () => ((await (await admin('calibration/pattern/1?holder=alice-example')).json()) as { takes: Array<{ id: string }> }).takes.map(take => take.id),
        `UPDATE takes SET claim = claim WHERE row_num <= 10`);
    });

    test('the abandoned-threads card keeps the oldest tied takes', async () => {
      await stable(await column(`SELECT id AS v FROM takes WHERE resolved_at IS NULL ORDER BY id LIMIT 5`),
        async () => [...(await (await admin('calibration/charts/abandoned-threads')).text()).matchAll(/revisit\/(\d+)/g)].map(match => match[1]!),
        `UPDATE takes SET claim = claim WHERE row_num BETWEEN 61 AND 64`);
    });

    test('pending people promotions keep the first receipt ids', async () => {
      await stable(Array.from({ length: 50 }, (_, i) => `receipt-${String(i).padStart(2, '0')}`),
        async () => (await engine.listPendingPeoplePromotions())!.map(receipt => receipt.id),
        `UPDATE people_promotion_receipts SET digest = digest WHERE id < 'receipt-15'`);
    });

    test('core suggest proposes the first tied slugs', async () => {
      await stable(Array.from({ length: 10 }, (_, i) => `notes/profile-${String(i).padStart(2, '0')}`),
        async () => [...(await printed(() => runCore(engine, ['suggest']))).matchAll(/default:(notes\/profile-\d+)/g)].map(match => match[1]!),
        `UPDATE pages SET title = title WHERE slug < 'notes/profile-05'`);
    });

    for (const args of [['list'], ['list', 'notes/profile-00']]) {
      test(`files ${args.length > 1 ? 'list <slug>' : 'list'} prints the oldest tied files`, async () => {
        await stable(Array.from({ length: 100 }, (_, i) => String(i + 1)),
          async () => [...(await printed(() => runFiles(engine, args))).matchAll(/scan\.pdf {2}\[(\d+)/g)].map(match => match[1]!),
          `UPDATE files SET mime_type = mime_type WHERE size_bytes < 1024 * 60`);
      });
    }
  });
}
