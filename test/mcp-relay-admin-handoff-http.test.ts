/**
 * HTTP integration tests for Level 1 /admin/handoff routes, cookie CSRF,
 * Content-Type: application/json enforcement, distinct-peer audit, 256 KiB
 * summary trimming & pagination, and 5-worker two-source QA acceptance bar
 * (MR-279104 M1B PR 2/2 / GST-6802).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  createRelayAuditSink,
  createSqliteAuditWriter,
  readSqliteAuditRecords,
  verifyAuditReceiptChain,
  type RelayAuditSink,
} from '../src/mcp/audit-receipts.ts';
import {
  createRelayStore,
  verifyLevel1Participation,
  type RelayStore,
} from '../src/mcp/relay-store.ts';
import { RELAY_L1_MAX_REASON_BYTES } from '../src/mcp/relay-store-schema.ts';
import { generateOpaqueId128, SCOPED_MAX_HTTP_BODY_BYTES } from '../src/mcp/scope-middleware.ts';

let engine: PGLiteEngine;
const servers: Server[] = [];
const stores: RelayStore[] = [];
const auditSinks: RelayAuditSink[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-relay-handoff-http-'));
  tmpDirs.push(dir);
  return dir;
}

async function startServer(opts: {
  withRelayStore?: boolean;
  relayAdminToken?: string;
} = {}) {
  const app = express();
  const server = await new Promise<Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
  const base = `http://127.0.0.1:${addr.port}`;
  const dir = makeTmpDir();
  const auditDbPath = join(dir, 'audit.sqlite');
  const hmacSecret = randomBytes(32);
  let relayStore: RelayStore | undefined;
  let auditSink: RelayAuditSink | undefined;
  if (opts.withRelayStore !== false) {
    auditSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(auditDbPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret,
    });
    auditSinks.push(auditSink);
    relayStore = createRelayStore({
      dbPath: join(dir, 'relay-l1.sqlite'),
      auditSink,
    });
    stores.push(relayStore);
  }
  const built = await buildServeHttpApp(app, engine, {
    port: addr.port,
    tokenTtl: 3600,
    enableDcr: false,
    publicUrl: base,
    ...(relayStore ? { relayStore } : {}),
    ...(auditSink ? { relayAudit: auditSink } : {}),
    ...(opts.relayAdminToken ? { relayAdminToken: opts.relayAdminToken } : {}),
  });
  return { server, base, bootstrapToken: built.bootstrapToken, relayStore, auditSink, auditDbPath, hmacSecret };
}

async function loginAdminCookie(base: string, bootstrapToken: string): Promise<string> {
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: bootstrapToken }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = /gbrain_admin=[^;]+/.exec(setCookie);
  if (!match) throw new Error('missing gbrain_admin cookie');
  return match[0];
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const s of ['synth-botany', 'synth-rail']) {
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
  }
  await engine.putPage('botany/fern-guide', {
    type: 'note',
    title: 'Fern Care Guide',
    compiled_truth: 'Synthetic botany fact: fern misting runs every 48 hours at 65 percent humidity.',
    timeline: '',
    frontmatter: { visibility: 'public' },
  }, { sourceId: 'synth-botany' });
  await engine.putPage('botany/private-memo', {
    type: 'note',
    title: 'Private Memo',
    compiled_truth: 'SECRET PRIVATE MEMO NEVER VISIBLE TO SCOPED WORKERS',
    timeline: '',
    frontmatter: { visibility: 'private' },
  }, { sourceId: 'synth-botany' });
  await engine.putPage('rail/schedule-north', {
    type: 'note',
    title: 'North Line Schedule',
    compiled_truth: 'Synthetic rail fact: North Express departs platform 4 at 07:15 UTC.',
    timeline: '',
    frontmatter: { visibility: 'public' },
  }, { sourceId: 'synth-rail' });
});

afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise<void>(r => s.close(() => r()));
  }
  for (const sink of auditSinks) {
    await sink.close().catch(() => {});
  }
  for (const st of stores) {
    try { st.close(); } catch {}
  }
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
  await engine.disconnect();
});

describe('/admin/handoff HTTP auth, CSRF, distinct-peer, and lifecycle invariants (PGLite)', () => {
  test('enforces cookie CSRF, Content-Type: application/json, 401 parameterized audit, and 503 when unconfigured', async () => {
    const unconfToken = `unconf_hnd_${randomBytes(16).toString('hex')}`;
    const unconf = await startServer({ withRelayStore: false, relayAdminToken: unconfToken });
    const unconfRes = await fetch(`${unconf.base}/admin/handoff`, {
      headers: { Authorization: `Bearer ${unconfToken}` },
    });
    expect(unconfRes.status).toBe(503);
    expect((await unconfRes.json() as { code: string }).code).toBe('RELAY_UNAVAILABLE');

    const adminToken = `adm_hnd_${randomBytes(24).toString('hex')}`;
    const srv = await startServer({ relayAdminToken: adminToken });
    const cookie = await loginAdminCookie(srv.base, srv.bootstrapToken);
    const ns = generateOpaqueId128();
    const fakeL1 = `gbrain_l1_${'d'.repeat(64)}`;

    // 401 audit logs parameterized route path, never raw :handoffId token
    const unauth = await fetch(`${srv.base}/admin/handoff/${fakeL1}`);
    expect(unauth.status).toBe(401);
    await srv.auditSink!.flush();
    const authRecs = readSqliteAuditRecords(srv.auditDbPath);
    expect(JSON.stringify(authRecs)).not.toContain(fakeL1);
    expect(authRecs.some(r => r.tool === 'http:GET /admin/handoff/:handoffId')).toBe(true);

    // Cookie CSRF: text/plain rejected (415) and cross-origin rejected (403) on POST /admin/handoff
    const body = JSON.stringify({
      namespace_id: ns,
      thread_id: 't-csrf',
      logical_task_id: 'lt-csrf',
      sender_agent_id: 'peer-a',
      recipient_agent_id: 'peer-b',
      reason: 'csrf test',
    });
    const csrfCrossOrigin = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'text/plain',
        Origin: 'http://127.0.0.1:9999',
        'Sec-Fetch-Site': 'same-site',
      },
      body,
    });
    expect(csrfCrossOrigin.status).toBe(403);

    const csrfTextPlain = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'text/plain',
        Origin: srv.base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body,
    });
    expect(csrfTextPlain.status).toBe(415);

    // Missing Origin and Sec-Fetch-Site with cookie auth -> 403
    const csrfNoOrigin = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body,
    });
    expect(csrfNoOrigin.status).toBe(403);

    // Valid same-origin JSON cookie POST succeeds with 201
    const okCookie = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: srv.base,
        'Sec-Fetch-Site': 'same-origin',
      },
      body,
    });
    expect(okCookie.status).toBe(201);
    expect(okCookie.headers.get('cache-control')).toContain('no-store');
    expect(okCookie.headers.get('x-frame-options')).toBe('DENY');

    // Cookie CSRF also guards POST /admin/handoff/:id/revoke and DELETE /admin/handoff/:id
    const created = await okCookie.json() as { handoff: { handoff_id: string } };
    const revokeCsrf = await fetch(`${srv.base}/admin/handoff/${created.handoff.handoff_id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'bad' }),
    });
    expect(revokeCsrf.status).toBe(403);

    const delCsrf = await fetch(`${srv.base}/admin/handoff/${created.handoff.handoff_id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, Origin: 'http://evil.example' },
    });
    expect(delCsrf.status).toBe(403);

    const delOk = await fetch(`${srv.base}/admin/handoff/${created.handoff.handoff_id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, Origin: srv.base, 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(delOk.status).toBe(200);
  });

  test('enforces distinct-peer, cross-run B6a, reason bounds, 256 KiB summary trimming, pagination, and revoke_to_grant on /mcp', async () => {
    const adminToken = `adm_hnd2_${randomBytes(24).toString('hex')}`;
    const srv = await startServer({ relayAdminToken: adminToken });
    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const ns = generateOpaqueId128();

    const gX1 = srv.relayStore!.issueGrant({ namespace_id: ns, agent_id: 'peer-a', run_id: 'run-X', allowed_source_ids: ['synth-botany'] });
    const gX2 = srv.relayStore!.issueGrant({ namespace_id: ns, agent_id: 'peer-b', run_id: 'run-X', allowed_source_ids: ['synth-botany'] });
    const gY2 = srv.relayStore!.issueGrant({ namespace_id: ns, agent_id: 'peer-b', run_id: 'run-Y', allowed_source_ids: ['synth-botany'] });

    // Self-peer rejected 403 SELF_PEER_FORBIDDEN with sanitized audit
    const selfRes = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        namespace_id: ns, thread_id: 'th-self', logical_task_id: 'lt-self',
        sender_agent_id: 'Peer-A', recipient_agent_id: ' peer-a ',
      }),
    });
    expect(selfRes.status).toBe(403);
    expect((await selfRes.json() as { code: string }).code).toBe('SELF_PEER_FORBIDDEN');

    // Cross-run handoff rejected 403 DENIED (B6a)
    const xrunRes = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        namespace_id: ns, thread_id: 'th-xrun', logical_task_id: 'lt-xrun',
        sender_agent_id: 'peer-a', recipient_agent_id: 'peer-b',
        from_grant_id: gX1.grant.grant_id, to_grant_id: gY2.grant.grant_id,
      }),
    });
    expect(xrunRes.status).toBe(403);
    expect((await xrunRes.json() as { code: string }).code).toBe('DENIED');

    // Non-string reason -> 400; >512 B reason -> 413
    const badReason = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        namespace_id: ns, thread_id: 'th-r1', logical_task_id: 'lt-r1',
        sender_agent_id: 'peer-a', recipient_agent_id: 'peer-b', reason: 12345,
      }),
    });
    expect(badReason.status).toBe(400);

    const bigReason = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        namespace_id: ns, thread_id: 'th-r2', logical_task_id: 'lt-r2',
        sender_agent_id: 'peer-a', recipient_agent_id: 'peer-b', reason: 'x'.repeat(RELAY_L1_MAX_REASON_BYTES + 1),
      }),
    });
    expect(bigReason.status).toBe(413);

    // Create 6 handoffs with 50 KiB checkpoints -> GET /admin/handoff summarizes without 413 & paginates cleanly
    const createdIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${srv.base}/admin/handoff`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          namespace_id: ns,
          thread_id: `th-bulk-${i}`,
          logical_task_id: `lt-bulk-${i}`,
          sender_agent_id: 'peer-a',
          recipient_agent_id: 'peer-b',
          checkpoint: { payload: 'p'.repeat(50_000), idx: i },
        }),
      });
      expect(r.status).toBe(201);
      createdIds.push((await r.json() as { handoff: { handoff_id: string } }).handoff.handoff_id);
    }

    const list1 = await fetch(`${srv.base}/admin/handoff?namespace_id=${ns}&limit=3`, { headers });
    expect(list1.status).toBe(200);
    const list1Body = await list1.text();
    expect(Buffer.byteLength(list1Body, 'utf8')).toBeLessThanOrEqual(SCOPED_MAX_HTTP_BODY_BYTES);
    const p1 = JSON.parse(list1Body) as { handoffs: Array<{ handoff_id: string; has_checkpoint: boolean; checkpoint?: unknown }>; has_more: boolean; next_cursor: string | null };
    expect(p1.handoffs).toHaveLength(3);
    expect(p1.handoffs.every(h => h.has_checkpoint === true && h.checkpoint === undefined)).toBe(true);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeTruthy();

    const list2 = await fetch(`${srv.base}/admin/handoff?namespace_id=${ns}&limit=3&cursor=${encodeURIComponent(p1.next_cursor!)}`, { headers });
    expect(list2.status).toBe(200);
    const p2 = await list2.json() as { handoffs: Array<{ handoff_id: string }>; has_more: boolean };
    expect(p2.handoffs).toHaveLength(3);
    expect(p2.has_more).toBe(false);

    // GET /admin/handoff/:id returns full checkpoint and current_policy_epoch
    const detail = await fetch(`${srv.base}/admin/handoff/${createdIds[0]}`, { headers });
    expect(detail.status).toBe(200);
    const detailBody = await detail.json() as { handoff: { checkpoint: { idx: number } }; current_policy_epoch: number };
    expect(detailBody.handoff.checkpoint.idx).toBe(0);
    expect(detailBody.current_policy_epoch).toBe(1);

    // Missing handoff -> 404; duplicate query key -> 400
    expect((await fetch(`${srv.base}/admin/handoff/nonexistent-id`, { headers })).status).toBe(404);
    expect((await fetch(`${srv.base}/admin/handoff?limit=1&limit=2`, { headers })).status).toBe(400);

    // Grant-bound handoff revokes from_grant_id immediately on /mcp, and revoke_to_grant: true revokes to_grant_id on /mcp
    const hGrantRes = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        namespace_id: ns, thread_id: 'th-grant-rev', logical_task_id: 'lt-grant-rev',
        sender_agent_id: 'peer-a', recipient_agent_id: 'peer-b',
        from_grant_id: gX1.grant.grant_id, to_grant_id: gX2.grant.grant_id,
      }),
    });
    expect(hGrantRes.status).toBe(201);
    const hGrant = await hGrantRes.json() as { handoff: { handoff_id: string; run_id: string }; revoked_from_grant: boolean };
    expect(hGrant.revoked_from_grant).toBe(true);
    expect(hGrant.handoff.run_id).toBe('run-X');

    const senderMcp = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gX1.token!}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(senderMcp.status).toBe(401);

    // Invalid non-boolean revoke_to_grant -> 400
    const badRev = await fetch(`${srv.base}/admin/handoff/${hGrant.handoff.handoff_id}/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ revoke_to_grant: 'yes' }),
    });
    expect(badRev.status).toBe(400);

    const revTo = await fetch(`${srv.base}/admin/handoff/${hGrant.handoff.handoff_id}/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ revoke_to_grant: true, reason: 'operator-halt' }),
    });
    expect(revTo.status).toBe(200);
    expect((await revTo.json() as { revoked_to_grant: boolean }).revoked_to_grant).toBe(true);

    const recipMcp = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gX2.token!}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(recipMcp.status).toBe(401);
  });

  test('5-worker two-source QA acceptance bar with post-handoff reply and HMAC-verified participation', async () => {
    await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
      const adminToken = `adm_qa5_${randomBytes(24).toString('hex')}`;
      const srv = await startServer({ relayAdminToken: adminToken });
      const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
      const ns = generateOpaqueId128();
      const runId = 'run-l1-qa-5workers';

      const respA = await (await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          namespace_id: ns, agent_id: 'peer-resp-a', worker_id: 'peer-resp-a',
          run_id: runId, assignment_id: 'asgn-resp-a', allowed_source_ids: ['synth-botany', 'synth-rail'],
        }),
      })).json() as { grant: { grant_id: string }; token: string };

      const respB = await (await fetch(`${srv.base}/admin/grants`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          namespace_id: ns, agent_id: 'peer-resp-b', worker_id: 'peer-resp-b',
          run_id: runId, assignment_id: 'asgn-resp-b', allowed_source_ids: ['synth-botany', 'synth-rail'],
        }),
      })).json() as { grant: { grant_id: string }; token: string };

      const workerSpecs = [
        { worker_id: 'worker-01', assignment_id: 'asgn-01', source_id: 'synth-botany', slug: 'botany/fern-guide', fact: '65 percent humidity' },
        { worker_id: 'worker-02', assignment_id: 'asgn-02', source_id: 'synth-rail', slug: 'rail/schedule-north', fact: '07:15 UTC' },
        { worker_id: 'worker-03', assignment_id: 'asgn-03', source_id: 'synth-botany', slug: 'botany/fern-guide', fact: '65 percent humidity' },
        { worker_id: 'worker-04', assignment_id: 'asgn-04', source_id: 'synth-rail', slug: 'rail/schedule-north', fact: '07:15 UTC' },
        { worker_id: 'worker-05', assignment_id: 'asgn-05', source_id: 'synth-botany', slug: 'botany/fern-guide', fact: '65 percent humidity' },
      ];

      for (let i = 0; i < workerSpecs.length; i++) {
        const spec = workerSpecs[i]!;
        const wGrant = await (await fetch(`${srv.base}/admin/grants`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            namespace_id: ns, agent_id: spec.worker_id, worker_id: spec.worker_id,
            run_id: runId, assignment_id: spec.assignment_id, allowed_source_ids: [spec.source_id],
          }),
        })).json() as { grant: { grant_id: string }; token: string };

        const mcpRes = await fetch(`${srv.base}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${wGrant.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: spec.slug, source_id: spec.source_id } } }),
        });
        expect(mcpRes.status).toBe(200);
        expect(await mcpRes.text()).toContain(spec.fact);

        const threadId = `th-${spec.worker_id}`;
        const ask = srv.relayStore!.createAsk({
          namespace_id: ns, thread_id: threadId, logical_task_id: `lt-${spec.worker_id}`, step_id: 'step-1',
          sender_agent_id: spec.worker_id, recipient_agent_id: 'peer-resp-a',
          sender_grant_id: wGrant.grant.grant_id, run_id: runId, assignment_id: spec.assignment_id,
          worker_id: spec.worker_id, question: `Confirm detail for ${spec.source_id}`,
        });

        if (i === 4) {
          // Worker 5 exercises queued-ask handoff (B8a) + post-handoff participation (B8b) over HTTP /admin/handoff!
          const hRes = await fetch(`${srv.base}/admin/handoff`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({
              namespace_id: ns, thread_id: threadId, logical_task_id: `lt-${spec.worker_id}`,
              sender_agent_id: 'peer-resp-a', recipient_agent_id: 'peer-resp-b',
              from_grant_id: respA.grant.grant_id, to_grant_id: respB.grant.grant_id,
              run_id: runId, revoke_from_grant: false,
            }),
          });
          expect(hRes.status).toBe(201);
          const hBody = await hRes.json() as { reclaimed_asks: number };
          expect(hBody.reclaimed_asks).toBe(1);

          const leasedB = srv.relayStore!.leaseAsk({
            namespace_id: ns, recipient_agent_id: 'peer-resp-b',
            recipient_grant_id: respB.grant.grant_id, thread_id: threadId,
          })!;
          expect(leasedB.ask_id).toBe(ask.ask.ask_id);
          srv.relayStore!.replyAsk({
            namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'peer-resp-b',
            responder_grant_id: respB.grant.grant_id, expected_epoch: leasedB.epoch,
            status: 'answered', text: 'Answered by peer-resp-b post-handoff',
          });
        } else {
          const leasedA = srv.relayStore!.leaseAsk({
            namespace_id: ns, recipient_agent_id: 'peer-resp-a',
            recipient_grant_id: respA.grant.grant_id, thread_id: threadId,
          })!;
          expect(leasedA.ask_id).toBe(ask.ask.ask_id);
          srv.relayStore!.replyAsk({
            namespace_id: ns, ask_id: ask.ask.ask_id, responder_agent_id: 'peer-resp-a',
            responder_grant_id: respA.grant.grant_id, expected_epoch: leasedA.epoch,
            status: 'answered', text: `Confirmed for ${spec.source_id}`,
          });
        }
      }

      await srv.auditSink!.flush();
      const persisted = readSqliteAuditRecords(srv.auditDbPath, { runId });
      expect(verifyAuditReceiptChain(persisted, { hmacSecret: srv.hmacSecret }).ok).toBe(true);

      const verdict = verifyLevel1Participation({
        run_id: runId,
        expected_workers: workerSpecs.map(s => ({
          worker_id: s.worker_id, assignment_id: s.assignment_id, expected_source_ids: [s.source_id],
        })),
        required_distinct_sources: 2,
        audit_records: persisted,
        dropped_for_run: srv.auditSink!.droppedForRun(runId),
        hmac_secret: srv.hmacSecret,
      });
      expect(verdict.ok).toBe(true);
      expect(verdict.distinct_workers_verified).toBe(5);
      expect(verdict.distinct_sources_read.sort()).toEqual(['synth-botany', 'synth-rail']);
      expect(verdict.unique_peer_relationships).toBe(5);
    });
  });

  test('POST /admin/handoff idempotency 200/409, stale expected_epoch 409, identical grant IDs 403, and GET invalid status 400', async () => {
    const adminToken = `adm_hnd3_${randomBytes(24).toString('hex')}`;
    const srv = await startServer({ relayAdminToken: adminToken });
    const ns = generateOpaqueId128();
    const gA = srv.relayStore!.issueGrant({ namespace_id: ns, agent_id: 'agent-a', allowed_source_ids: ['src-a'] });
    const gB = srv.relayStore!.issueGrant({ namespace_id: ns, agent_id: 'agent-b', allowed_source_ids: ['src-b'] });
    const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
    const basePayload = {
      namespace_id: ns,
      thread_id: 'th-http-idem',
      logical_task_id: 'lt-http-idem',
      sender_agent_id: 'agent-a',
      recipient_agent_id: 'agent-b',
      from_grant_id: gA.grant.grant_id,
      to_grant_id: gB.grant.grant_id,
      revoke_from_grant: false,
      idempotency_key: 'idem-http-1',
      reason: 'initial handoff',
    };

    const r1 = await fetch(`${srv.base}/admin/handoff`, { method: 'POST', headers, body: JSON.stringify(basePayload) });
    expect(r1.status).toBe(201);
    const b1 = await r1.json() as { handoff: { handoff_id: string; policy_epoch: number }; idempotent_replay: boolean };
    expect(b1.idempotent_replay).toBe(false);

    const r2 = await fetch(`${srv.base}/admin/handoff`, { method: 'POST', headers, body: JSON.stringify(basePayload) });
    expect(r2.status).toBe(200);
    const b2 = await r2.json() as { handoff: { handoff_id: string }; idempotent_replay: boolean };
    expect(b2.idempotent_replay).toBe(true);
    expect(b2.handoff.handoff_id).toBe(b1.handoff.handoff_id);

    const rConflict = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST', headers, body: JSON.stringify({ ...basePayload, reason: 'mutated' }),
    });
    expect(rConflict.status).toBe(409);
    expect((await rConflict.json() as { code: string }).code).toBe('IDEMPOTENCY_CONFLICT');

    const rStale = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST', headers, body: JSON.stringify({ ...basePayload, idempotency_key: 'idem-http-2', expected_epoch: b1.handoff.policy_epoch + 5 }),
    });
    expect(rStale.status).toBe(409);
    expect((await rStale.json() as { code: string }).code).toBe('STALE_EPOCH');

    const rSameGrant = await fetch(`${srv.base}/admin/handoff`, {
      method: 'POST', headers, body: JSON.stringify({ ...basePayload, idempotency_key: 'idem-http-3', from_grant_id: gA.grant.grant_id, to_grant_id: gA.grant.grant_id }),
    });
    expect(rSameGrant.status).toBe(403);
    expect((await rSameGrant.json() as { code: string }).code).toBe('SELF_PEER_FORBIDDEN');

    const rBadStatus = await fetch(`${srv.base}/admin/handoff?status=bogus`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(rBadStatus.status).toBe(400);
    expect((await rBadStatus.json() as { code: string }).code).toBe('INVALID_INPUT');
  });
});
