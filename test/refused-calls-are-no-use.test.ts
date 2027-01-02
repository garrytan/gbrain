/**
 * A try with a revoked key is in the request log and is no use of a key: another key can have the same name by then.
 *
 * Protects: the owner's Agents page and dashboard count what GBrain let in. Fails when: a `refused` row counts as a request
 * of the key that took the name over, in the error rate, or in the totals that outlive the log. The same for a session's
 * start and for reading resources, which come along with a call.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runMcpLogRetention } from '../src/core/mcp-request-log-retention.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../src/core/token-mint.ts';
import { writeRequestLog } from '../src/mcp/request-log.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  describe(`tries with a revoked key (${kind})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, server: ReturnType<express.Express['listen']>, built: Awaited<ReturnType<typeof buildServeHttpApp>>;
    const home = mkdtempSync(join(tmpdir(), 'refused-'));
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const made = new PGLiteEngine(); await made.connect({}); await made.initSchema(); engine = made; close = () => made.disconnect(); }
    }, 120_000);
    afterAll(async () => { server?.close(); await (built as { close?: () => Promise<void> })?.close?.(); await close(); rmSync(home, { recursive: true, force: true }); });

    test('they count for no key, not as errors, and not in the totals after the clean-up', async () => {
      const app = express();
      server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      const { port } = server.address() as AddressInfo, base = `http://127.0.0.1:${port}`;
      built = await buildServeHttpApp(app, engine, { port, tokenTtl: 3600, enableDcr: false, publicUrl: base, surface: 'full', usageGbrainHome: home } as never);
      const login = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: built.bootstrapToken }) });
      const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
      const owner = async (path: string) => (await fetch(base + path, { headers: { cookie } })).json() as Promise<any>;
      const call = async (token: string, from: number) => (await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'x-forwarded-for': `203.0.113.${from}` } })).status;
      const mint = (name: string) => mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: [] });
      const requests = async () => Object.fromEntries((await owner('/admin/api/agents')).filter((a: any) => a.status === 'active').map((a: any) => [a.name, [a.requests_today, a.total_requests]]));

      const [claude, first] = [await mint(`claude-${kind}`), await mint(`codex-${kind}`)];
      for (let i = 0; i < 2; i++) expect(await call(claude.token, 1)).toBe(200);
      await revokeLegacyTokenById(sqlQueryForEngine(engine), first.id);
      await mint(`codex-${kind}`);
      for (const from of [1, 2, 3]) expect(await call(first.token, from)).toBe(401);
      for (const operation of ['initialize', 'resources/list', 'resources/read']) await writeRequestLog(engine, { token_name: `claude-${kind}`, agent_name: `claude-${kind}`, operation, latency_ms: 1, status: 'error' });
      for (let i = 0; i < 100 && (await owner('/admin/api/requests')).total < 8; i++) await Bun.sleep(20);

      expect((await owner(`/admin/api/requests?agent=codex-${kind}&status=auth_failed`)).total).toBe(3);
      expect(await requests()).toEqual({ [`claude-${kind}`]: [2, 2], [`codex-${kind}`]: [0, 0] });
      expect([(await owner('/admin/api/stats')).requests_today, (await owner('/admin/api/health-indicators')).error_rate]).toEqual([2, '0.0%']);
      expect((await engine.readMcpLifetimeUsage([`codex-${kind}`])).map(row => Number(row.requests))).toEqual([]);

      await engine.executeRaw("UPDATE mcp_request_log SET created_at = now() - interval '100 days'");
      expect((await runMcpLogRetention(engine))?.deleted).toBe(8);
      expect(await requests()).toEqual({ [`claude-${kind}`]: [0, 2], [`codex-${kind}`]: [0, 0] });
      expect((await owner('/admin/api/requests')).pruned_before).not.toBeNull();
    }, 120_000);
  });
}
