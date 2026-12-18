/**
 * Real Postgres 16 E2E for M1B PR 2/2: Level 1 Asks/Handoff lifecycle,
 * /admin/handoff cookie CSRF & revocation, B6a-B8b cross-run isolation,
 * and HMAC-chained verifyLevel1Participation on Postgres 16.
 *
 * Run: DATABASE_URL=... GBRAIN_TEST_ALLOW_DATABASE_URL=1 \
 *        bun test test/e2e/mcp-relay-level1-handoff-postgres.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { setupDB, teardownDB, hasDatabase } from './helpers.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildServeHttpApp } from '../../src/commands/serve-http.ts';
import { withEnv } from '../helpers/with-env.ts';
import {
  createRelayAuditSink,
  createSqliteAuditWriter,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
} from '../../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  RelayStoreError,
  verifyLevel1Participation,
  type RelayStore,
} from '../../src/mcp/relay-store.ts';
import { generateOpaqueId128 } from '../../src/mcp/scope-middleware.ts';

const skip = !hasDatabase();
const describeE2E = skip ? describe.skip : describe;

describeE2E('M1B PR 2/2 Level 1 Asks/Handoff lifecycle & B6a-B8b on real Postgres 16', () => {
  let engine: PostgresEngine;
  let server: Server;
  let base: string;
  let bootstrapToken: string;
  let relayStore: RelayStore;
  let auditSink: ReturnType<typeof createRelayAuditSink>;
  let auditDbPath: string;
  let tmpDir: string;
  const relayAdminToken = `pg16_hnd_${randomBytes(24).toString('hex')}`;
  const hmacKey = randomBytes(32);

  beforeAll(async () => {
    engine = await setupDB();
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-pr2-pg16-'));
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

    for (const s of ['pg-pr2-botany', 'pg-pr2-rail']) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
    }
    await engine.executeRaw(
      'INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING',
      ['pg-pr2-owner', JSON.stringify({ owner_only: true })],
    );

    await engine.putPage('botany/moss-care', {
      type: 'note',
      title: 'Moss Care',
      compiled_truth: 'Postgres botany fact: moss thrives at 80 percent ambient moisture.',
      timeline: '',
      frontmatter: { visibility: 'public' },
    }, { sourceId: 'pg-pr2-botany' });
    await engine.putPage('botany/private-pg', {
      type: 'note',
      title: 'Private PG Page',
      compiled_truth: 'PRIVATE PG SECRET MUST NEVER LEAK',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'pg-pr2-botany' });
    await engine.putPage('rail/express-south', {
      type: 'note',
      title: 'South Express',
      compiled_truth: 'Postgres rail fact: South Express departs platform 2 at 09:30 UTC.',
      timeline: '',
      frontmatter: { visibility: 'public' },
    }, { sourceId: 'pg-pr2-rail' });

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

  test('runs 5-worker two-source QA, post-handoff participation, B6a-B8b isolation, CSRF, and revocation on Postgres 16', async () => {
    await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
      const ns = generateOpaqueId128();
      const runId = 'run-pg16-pr2-001';
      const adminHeaders = { Authorization: `Bearer ${relayAdminToken}`, 'Content-Type': 'application/json' };

      // Cookie CSRF blocked on POST /admin/handoff
      const loginRes = await fetch(`${base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: bootstrapToken }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = /gbrain_admin=[^;]+/.exec(loginRes.headers.get('set-cookie') ?? '')![0];
      const csrfRes = await fetch(`${base}/admin/handoff`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'text/plain', Origin: 'http://127.0.0.1:9999', 'Sec-Fetch-Site': 'same-site' },
        body: JSON.stringify({
          namespace_id: ns, thread_id: 'pg-csrf', logical_task_id: 'pg-lt-csrf',
          sender_agent_id: 'a', recipient_agent_id: 'b',
        }),
      });
      expect(csrfRes.status).toBe(403);

      const responderA = await (await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          namespace_id: ns, agent_id: 'pg-resp-a', worker_id: 'pg-resp-a',
          run_id: runId, assignment_id: 'asgn-pg-ra', allowed_source_ids: ['pg-pr2-botany', 'pg-pr2-rail'],
        }),
      })).json() as { token: string; grant: { grant_id: string } };

      const responderB = await (await fetch(`${base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          namespace_id: ns, agent_id: 'pg-resp-b', worker_id: 'pg-resp-b',
          run_id: runId, assignment_id: 'asgn-pg-rb', allowed_source_ids: ['pg-pr2-botany', 'pg-pr2-rail'],
        }),
      })).json() as { token: string; grant: { grant_id: string } };

      const specs = [
        { worker_id: 'pg-w1', assignment_id: 'asgn-1', source_id: 'pg-pr2-botany', slug: 'botany/moss-care', expected: '80 percent ambient moisture' },
        { worker_id: 'pg-w2', assignment_id: 'asgn-2', source_id: 'pg-pr2-rail', slug: 'rail/express-south', expected: '09:30 UTC' },
        { worker_id: 'pg-w3', assignment_id: 'asgn-3', source_id: 'pg-pr2-botany', slug: 'botany/moss-care', expected: '80 percent ambient moisture' },
        { worker_id: 'pg-w4', assignment_id: 'asgn-4', source_id: 'pg-pr2-rail', slug: 'rail/express-south', expected: '09:30 UTC' },
        { worker_id: 'pg-w5', assignment_id: 'asgn-5', source_id: 'pg-pr2-botany', slug: 'botany/moss-care', expected: '80 percent ambient moisture' },
      ];

      const issued: Array<{ spec: (typeof specs)[number]; token: string; grant: { grant_id: string } }> = [];
      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i]!;
        const wRes = await fetch(`${base}/admin/grants`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            namespace_id: ns, agent_id: spec.worker_id, worker_id: spec.worker_id,
            run_id: runId, assignment_id: spec.assignment_id, allowed_source_ids: [spec.source_id],
          }),
        });
        expect(wRes.status).toBe(201);
        const w = await wRes.json() as { token: string; grant: { grant_id: string } };
        issued.push({ spec, ...w });

        const mcpOk = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: spec.slug, source_id: spec.source_id } } }),
        });
        expect(mcpOk.status).toBe(200);
        expect(await mcpOk.text()).toContain(spec.expected);

        const threadId = `pg-th-${spec.worker_id}`;
        const ask = relayStore.createAsk({
          namespace_id: ns, thread_id: threadId, logical_task_id: `pg-lt-${spec.worker_id}`, step_id: 'step-1',
          sender_agent_id: spec.worker_id, recipient_agent_id: 'pg-resp-a',
          sender_grant_id: w.grant.grant_id, run_id: runId, assignment_id: spec.assignment_id,
          worker_id: spec.worker_id, question: `Clarify ${spec.source_id}`,
        });

        // Grant-less lease cannot hijack run-bound ask (B7)
        expect(relayStore.leaseAsk({ namespace_id: ns, recipient_agent_id: 'pg-resp-a', thread_id: threadId })).toBeNull();

        if (i === 4) {
          // Transfer queued ask via /admin/handoff (B8a) and verify post-handoff participation (B8b)
          const hRes = await fetch(`${base}/admin/handoff`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({
              namespace_id: ns, thread_id: threadId, logical_task_id: `pg-lt-${spec.worker_id}`,
              sender_agent_id: 'pg-resp-a', recipient_agent_id: 'pg-resp-b',
              from_grant_id: responderA.grant.grant_id, to_grant_id: responderB.grant.grant_id,
              run_id: runId, revoke_from_grant: true, checkpoint: { stage: 'pg16-handoff' },
            }),
          });
          expect(hRes.status).toBe(201);
          const hData = await hRes.json() as { handoff: { handoff_id: string }; revoked_from_grant: boolean; reclaimed_asks: number };
          expect(hData.revoked_from_grant).toBe(true);
          expect(hData.reclaimed_asks).toBe(1);

          // Revoked sender grant immediately 401 on /mcp
          const deadMcp = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${responderA.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'tools/list' }),
          });
          expect(deadMcp.status).toBe(401);

          const leasedB = relayStore.leaseAsk({
            namespace_id: ns, recipient_agent_id: 'pg-resp-b',
            recipient_grant_id: responderB.grant.grant_id, thread_id: threadId,
          })!;
          expect(leasedB.ask_id).toBe(ask.ask.ask_id);
          relayStore.replyAsk({
            namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'pg-resp-b',
            responder_grant_id: responderB.grant.grant_id, expected_epoch: leasedB.epoch,
            status: 'answered', text: 'Confirmed post-handoff on Postgres 16',
          });

          // Revoking handoff with revoke_to_grant: true immediately revokes responderB on /mcp
          const revRes = await fetch(`${base}/admin/handoff/${hData.handoff.handoff_id}/revoke`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ revoke_to_grant: true, reason: 'pg16-e2e-complete' }),
          });
          expect(revRes.status).toBe(200);
          const deadB = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${responderB.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/list' }),
          });
          expect(deadB.status).toBe(401);
        } else {
          const leasedA = relayStore.leaseAsk({
            namespace_id: ns, recipient_agent_id: 'pg-resp-a',
            recipient_grant_id: responderA.grant.grant_id, thread_id: threadId,
          })!;
          expect(leasedA.ask_id).toBe(ask.ask.ask_id);
          relayStore.replyAsk({
            namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'pg-resp-a',
            responder_grant_id: responderA.grant.grant_id, expected_epoch: leasedA.epoch,
            status: 'answered', text: `Confirmed on PG16 for ${spec.source_id}`,
          });
        }
      }

      // Cross-run isolation B6a + B6c check on PG16 run
      const run2Grant = relayStore.issueGrant({
        namespace_id: ns, agent_id: 'pg-w1', run_id: 'run-pg16-other', allowed_source_ids: ['pg-pr2-botany'],
      });
      const askRun2 = relayStore.createAsk({
        namespace_id: ns, thread_id: 'pg-th-pg-w1', logical_task_id: 'pg-lt-pg-w1', step_id: 'step-1',
        sender_agent_id: 'pg-w1', recipient_agent_id: 'pg-resp-a',
        sender_grant_id: run2Grant.grant.grant_id, run_id: 'run-pg16-other', question: 'Clarify pg-pr2-botany',
      });
      expect(askRun2.idempotent_replay).toBe(false);
      expect(askRun2.ask.reply_text).toBeNull();
      expect(() => relayStore.createHandoff({
        namespace_id: ns, thread_id: 'pg-xrun', logical_task_id: 'pg-lt-xrun',
        sender_agent_id: 'pg-w1', recipient_agent_id: 'pg-w2',
        from_grant_id: run2Grant.grant.grant_id, to_grant_id: issued[1]!.grant.grant_id,
      })).toThrow(RelayStoreError);

      await auditSink.flush();
      const rows = readSqliteAuditRecords(auditDbPath, { runId });
      expect(verifyAuditReceiptChain(rows, { hmacSecret: hmacKey }).ok).toBe(true);
      const verdict = verifyLevel1Participation({
        run_id: runId,
        expected_workers: specs.map(s => ({ worker_id: s.worker_id, assignment_id: s.assignment_id, expected_source_ids: [s.source_id] })),
        required_distinct_sources: 2,
        audit_records: rows,
        dropped_for_run: auditSink.droppedForRun(runId),
        hmac_secret: hmacKey,
      });
      expect(verdict.ok).toBe(true);
      expect(verdict.distinct_workers_verified).toBe(5);
      expect(verdict.distinct_sources_read.sort()).toEqual(['pg-pr2-botany', 'pg-pr2-rail']);
    });
  });
});
