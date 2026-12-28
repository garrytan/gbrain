/**
 * Real Postgres 16 E2E for M1B PR 1/2: Scoped Access (/admin/grants + /mcp),
 * l1_ secret-scan/sanitize, tamper-evident audit integrity, and cookie CSRF.
 *
 * Run: DATABASE_URL=... GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
 *        bun test test/e2e/mcp-relay-level1-grants-postgres.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { setupDB, teardownDB, hasDatabase } from './helpers.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildServeHttpApp } from '../../src/commands/serve-http.ts';
import { withEnv } from '../helpers/with-env.ts';
import { scanText } from '../../src/core/secret-scan.ts';
import { relayV2Sanitize } from '../../src/relay-session/sanitize.ts';
import {
  createNdjsonAuditWriter,
  createRelayAuditSink,
  createSqliteAuditWriter,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
  type RelayAuditRecord,
} from '../../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  RelayStoreError,
  type RelayStore,
} from '../../src/mcp/relay-store.ts';
import { containsRelayL1Token } from '../../src/mcp/relay-store-schema.ts';
import { generateOpaqueId128 } from '../../src/mcp/scope-middleware.ts';

const L1_PREFIX = 'gbrain_l1_';
const skip = !hasDatabase();
const describeE2E = skip ? describe.skip : describe;

describeE2E('M1B PR 1/2 Scoped Access, l1_ Secret-Scan, Audit Integrity & CSRF on real Postgres 16', () => {
  let engine: PostgresEngine;
  let server: Server;
  let base: string;
  let bootstrapToken: string;
  let relayStore: RelayStore;
  let auditSink: ReturnType<typeof createRelayAuditSink>;
  let auditDbPath: string;
  let tmpDir: string;
  const relayAdminToken = `pg16_adm_${randomBytes(24).toString('hex')}`;
  const hmacKey = randomBytes(32);

  beforeAll(async () => {
    engine = await setupDB();
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-pr1-pg16-'));
    auditDbPath = join(tmpDir, 'audit.sqlite');
    auditSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(auditDbPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret: hmacKey,
    });
    relayStore = createRelayStore({
      dbPath: join(tmpDir, 'relay-l1.sqlite'),
      auditSink,
    });

    for (const s of ['pg-synth-botany', 'pg-synth-rail']) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
    }
    await engine.executeRaw(
      'INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING',
      ['pg-synth-owner', JSON.stringify({ owner_only: true })],
    );
    await engine.executeRaw(
      "INSERT INTO sources (id, name, archived, archived_at) VALUES ('pg-synth-archived', 'pg-synth-archived', true, NOW()) ON CONFLICT (id) DO NOTHING",
    );

    await engine.putPage('botany/moss-care', {
      type: 'note',
      title: 'Moss Care',
      compiled_truth: 'Postgres botany fact: moss thrives at 80 percent ambient moisture.',
      timeline: '',
      frontmatter: { visibility: 'public' },
    }, { sourceId: 'pg-synth-botany' });
    await engine.putPage('botany/private-pg', {
      type: 'note',
      title: 'Private PG Page',
      compiled_truth: 'PRIVATE PG SECRET MUST NEVER LEAK',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'pg-synth-botany' });
    await engine.putPage('rail/express-south', {
      type: 'note',
      title: 'South Express',
      compiled_truth: 'Postgres rail fact: South Express departs platform 2 at 09:30 UTC.',
      timeline: '',
      frontmatter: { visibility: 'public' },
    }, { sourceId: 'pg-synth-rail' });

    const app = express();
    server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
    base = `http://127.0.0.1:${addr.port}`;
    const built = await buildServeHttpApp(app, engine, {
      port: addr.port,
      tokenTtl: 3600,
      enableDcr: false,
      publicUrl: base,
      relayStore,
      relayAdminToken,
    });
    bootstrapToken = built.bootstrapToken;
  });

  afterAll(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>(r => server.close(() => r()));
    }
    await auditSink?.close().catch(() => {});
    relayStore?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    await teardownDB();
  });

  test('proves scoped grants, /mcp reads & revocation, and all 6 PR 1/2 blockers (B1a, B1b, B2, B3, B4, B5) on Postgres 16', async () => {
    await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
      const ns = generateOpaqueId128();
      const runId = 'run-pg16-pr1-001';
      const adminHeaders = { Authorization: `Bearer ${relayAdminToken}`, 'Content-Type': 'application/json' };

      // Live Postgres source eligibility: owner-only & archived denied
      expect((await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ namespace_id: ns, agent_id: 'w-owner', allowed_source_ids: ['pg-synth-owner'] }),
      })).status).toBe(403);
      expect((await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ namespace_id: ns, agent_id: 'w-arch', allowed_source_ids: ['pg-synth-archived'] }),
      })).status).toBe(403);

      // GBRAIN_ADMIN_TOKEN rejected on /mcp
      const adminOnMcp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${relayAdminToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(adminOnMcp.status).toBe(401);

      // Issue grants for two distinct Postgres sources & read over /mcp
      const specs = [
        { worker_id: 'pg-worker-01', assignment_id: 'asgn-pg-01', source_id: 'pg-synth-botany', slug: 'botany/moss-care', expected: '80 percent ambient moisture' },
        { worker_id: 'pg-worker-02', assignment_id: 'asgn-pg-02', source_id: 'pg-synth-rail', slug: 'rail/express-south', expected: '09:30 UTC' },
      ];
      const issued: Array<{ token: string; grant: { grant_id: string } }> = [];
      for (const spec of specs) {
        const gRes = await fetch(`${base}/admin/grants`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            namespace_id: ns,
            agent_id: spec.worker_id,
            worker_id: spec.worker_id,
            run_id: runId,
            assignment_id: spec.assignment_id,
            allowed_source_ids: [spec.source_id],
          }),
        });
        expect(gRes.status).toBe(201);
        const w = await gRes.json() as { token: string; grant: { grant_id: string } };
        issued.push(w);

        // B1b: real minted gbrain_l1_ token is detected by both scanText and relayV2Sanitize
        expect(scanText(w.token).map(f => f.pattern)).toEqual(['gbrain_token']);
        expect(relayV2Sanitize({ note: w.token }, { detectOnly: true }).ok).toBe(false);

        const mcpOk = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: spec.slug, source_id: spec.source_id } } }),
        });
        expect(mcpOk.status).toBe(200);
        expect(await mcpOk.text()).toContain(spec.expected);
      }

      // Private PG page denied under strictScopedPrivacy
      const privRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${issued[0]!.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'botany/private-pg', source_id: 'pg-synth-botany' } } }),
      });
      const privText = await privRes.text();
      expect(privText).not.toContain('PRIVATE PG SECRET');
      expect(privText).toContain('DENIED');

      // B1a: depth-34 nested real gbrain_l1_ token blocked fail-closed
      let deep: unknown = issued[0]!.token;
      for (let i = 0; i < 34; i++) deep = { n: deep };
      expect(containsRelayL1Token(deep)).toBe(true);
      expect(() => relayStore.assertCleanPayload(deep, {
        namespace_id: ns,
        agent_id: 'pg-worker-01',
        grant_id: issued[0]!.token,
        run_id: issued[0]!.token,
        tool: 'pg16/check',
      })).toThrow(RelayStoreError);

      // B2: SECRET_BLOCKED via HTTP POST /admin/grants with raw L1 token in grant_id/run_id never leaks into audit
      const fakeL1 = L1_PREFIX + 'e'.repeat(64);
      const secBlockRes = await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          namespace_id: ns,
          agent_id: 'pg-worker-sec',
          grant_id: fakeL1,
          run_id: fakeL1,
          allowed_source_ids: ['pg-synth-botany'],
        }),
      });
      expect(secBlockRes.status).toBe(403);

      // B3: 401 audit uses parameterized route template, never raw token in URL
      const fakeL1Path = L1_PREFIX + 'f'.repeat(64);
      const unauthGet = await fetch(`${base}/admin/grants/${fakeL1Path}`);
      expect(unauthGet.status).toBe(401);

      // B5: Cookie CSRF blocked on POST /admin/grants, while valid same-origin cookie succeeds
      const loginRes = await fetch(`${base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: bootstrapToken }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const csrfRes = await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'text/plain',
          Origin: 'http://127.0.0.1:9999',
          'Sec-Fetch-Site': 'same-site',
        },
        body: JSON.stringify({ namespace_id: ns, agent_id: 'csrf-pg', allowed_source_ids: ['pg-synth-botany'] }),
      });
      expect(csrfRes.status).toBe(403);

      const okCookieRes = await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: JSON.stringify({ namespace_id: ns, agent_id: 'cookie-pg-ok', allowed_source_ids: ['pg-synth-botany'] }),
      });
      expect(okCookieRes.status).toBe(201);

      // Immediate revocation via POST /revoke and DELETE -> 401 REVOKED on /mcp
      expect((await fetch(`${base}/admin/grants/${issued[0]!.grant.grant_id}/revoke`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'pg16-revoke-check' }),
      })).status).toBe(200);
      expect((await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${issued[0]!.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'tools/list' }),
      })).status).toBe(401);

      expect((await fetch(`${base}/admin/grants/${issued[1]!.grant.grant_id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${relayAdminToken}` },
      })).status).toBe(200);
      expect((await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${issued[1]!.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/list' }),
      })).status).toBe(401);

      // Verify HMAC hash-chained audit DB has zero secret leaks and valid chains
      await auditSink.flush();
      const runRows = readSqliteAuditRecords(auditDbPath, { runId });
      expect(verifyAuditReceiptChain(runRows, { hmacSecret: hmacKey }).ok).toBe(true);
      expect(runRows.some(r => r.gbrain_source_id === 'pg-synth-botany')).toBe(true);
      expect(runRows.some(r => r.gbrain_source_id === 'pg-synth-rail')).toBe(true);

      const allRows = readSqliteAuditRecords(auditDbPath);
      const dump = JSON.stringify(allRows);
      expect(dump).not.toContain(issued[0]!.token);
      expect(dump).not.toContain(issued[1]!.token);
      expect(dump).not.toContain(fakeL1);
      expect(dump).not.toContain(fakeL1Path);
      expect(allRows.some(r => r.tool === 'http:GET /admin/grants/:grantId' && r.status === 401)).toBe(true);

      // B4: In-flight batch stream eviction preserves hash-chain continuity on NDJSON
      const ndFile = join(tmpDir, 'pg16-b4.ndjson');
      const baseW = createNdjsonAuditWriter(ndFile);
      let release!: () => void;
      let started!: () => void;
      const startedP = new Promise<void>(r => { started = r; });
      const gateP = new Promise<void>(r => { release = r; });
      let n = 0;
      const b4Sink = createRelayAuditSink({
        writer: {
          writeBatch: async (b) => {
            if (++n === 1) { started(); await gateP; }
            await baseW.writeBatch(b);
          },
          lastChainTipForStream: (s) => baseW.lastChainTipForStream?.(s) ?? null,
        },
        maxBatchSize: 1,
        maxQueueSize: 10_000,
        flushIntervalMs: 1,
      });
      b4Sink.record({ namespace_id: ns, agent_id: 'a1', grant_id: 'g1', token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'pg-target' });
      await startedP;
      for (let i = 0; i < 4096; i++) {
        b4Sink.record({ namespace_id: ns, agent_id: 'a1', grant_id: 'g1', token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: `pg-other-${i}` });
      }
      b4Sink.record({ namespace_id: ns, agent_id: 'a1', grant_id: 'g1', token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'pg-target' });
      release();
      await b4Sink.close();
      const targetRecs = readFileSync(ndFile, 'utf8').trim().split('\n').filter(Boolean)
        .map(l => JSON.parse(l) as RelayAuditRecord)
        .filter(r => r.run_id === 'pg-target');
      expect(targetRecs.map(r => r.seq)).toEqual([1, 2]);
      expect(verifyAuditReceiptChain(targetRecs).ok).toBe(true);
    });
  });
});
