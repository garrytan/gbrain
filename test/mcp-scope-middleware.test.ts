import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server as HttpServer } from 'node:http';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { createRelayAuditSink, type RelayAuditRecord } from '../src/mcp/audit-receipts.ts';
import {
  CACHE_CONTROL_NO_STORE,
  SCOPED_MAX_HTTP_BODY_BYTES,
  SCOPED_MAX_MCP_READS_PER_ATTEMPT,
  SCOPED_MAX_RESULT_BYTES,
  ScopedAttemptBudget,
  checkScopedHttpBodyBytes,
  createInMemoryScopedGrantStore,
  enforceScopedToolCall,
  evaluateScopedAuthz,
  extractHeaderBearerToken,
  filterToolsForScopedGrant,
  generateOpaqueId128,
  hashBearerToken,
  isOpaqueId128,
  type ScopedCapabilityGrant,
  type ScopedResourceState,
} from '../src/mcp/scope-middleware.ts';

function makeGrant(token: string, overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  return {
    grant_id: generateOpaqueId128(),
    token_sha256: hashBearerToken(token),
    namespace_id: generateOpaqueId128(),
    agent_id: 'worker-' + generateOpaqueId128().slice(0, 8),
    allowed_tools: ['get_page', 'search', 'resolve_skills', 'get_skill'],
    allowed_source_ids: ['botanical-ops'],
    allowed_skill_ids: ['skill:brain-1:botanical-ops:inc-1:pack-1:greenhouse-check'],
    allow_owner_only: false,
    read_only: true,
    expires_at_ms: Date.now() + 60_000,
    revoked_at_ms: null,
    ...overrides,
  };
}

describe('scoped capability middleware — 5-step zero-oracle check order', () => {
  test('128-bit CSPRNG IDs and Step 1 header-only Authorization Bearer + Cache-Control: no-store', () => {
    const id1 = generateOpaqueId128();
    const id2 = generateOpaqueId128();
    expect(isOpaqueId128(id1)).toBe(true);
    expect(isOpaqueId128(id2)).toBe(true);
    expect(id1).not.toBe(id2);
    expect(isOpaqueId128('short')).toBe(false);

    const secret = 'tok_secret_value_never_echoed_9981';
    const good = extractHeaderBearerToken({
      headers: { authorization: 'Bearer ' + secret },
      url: 'https://example.test/mcp',
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.token_sha256).toBe(hashBearerToken(secret));
      expect(good.token_sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // Query-param tokens MUST be rejected even if Authorization header is also supplied.
    for (const badUrl of [
      'https://example.test/mcp?token=' + secret,
      'https://example.test/mcp?access_token=' + secret,
      'https://example.test/mcp?bearer=' + secret,
      'https://example.test/mcp?api_key=' + secret,
    ]) {
      const rejected = extractHeaderBearerToken({
        headers: { authorization: 'Bearer ' + secret },
        url: badUrl,
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
        expect(rejected.error.code).toBe('UNAUTHORIZED');
        expect(rejected.error.http_status).toBe(401);
        expect(rejected.error.side_effects).toBe('none');
        const serialized = JSON.stringify(rejected.error);
        expect(serialized).not.toContain(secret);
        expect(serialized).not.toContain('example.test');
      }
    }

    // Missing or non-Bearer Authorization header rejected cleanly.
    for (const headers of [{}, { authorization: 'Basic abc123' }, { authorization: 'Bearer ' }, { authorization: 'Bearer a b' }]) {
      const res = extractHeaderBearerToken({ headers, url: 'https://example.test/mcp' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
        expect(res.error.code).toBe('UNAUTHORIZED');
        expect(res.error.side_effects).toBe('none');
      }
    }
  });

  test('Step 2: revoked, expired, and unknown grants fail closed with sanitized REVOKED', async () => {
    const now = 1_700_000_000_000;
    const activeToken = 'tok_active_1';
    const revokedToken = 'tok_revoked_2';
    const expiredToken = 'tok_expired_3';
    const store = createInMemoryScopedGrantStore([
      makeGrant(activeToken, { expires_at_ms: now + 30_000 }),
      makeGrant(revokedToken, { expires_at_ms: now + 30_000, revoked_at_ms: now - 1 }),
      makeGrant(expiredToken, { expires_at_ms: now - 1 }),
    ]);

    for (const tok of [revokedToken, expiredToken, 'tok_unknown_never_issued']) {
      const verdict = await evaluateScopedAuthz('get_page', { slug: 'botanical/a', source_id: 'botanical-ops' }, {
        request: { headers: { authorization: 'Bearer ' + tok }, url: '/mcp' },
        grantStore: store,
        now: () => now,
      });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
        expect(verdict.error).toEqual({
          error: 'REVOKED',
          code: 'REVOKED',
          http_status: 401,
          message: 'Capability grant is revoked or expired.',
          side_effects: 'none',
        });
        expect(JSON.stringify(verdict.error)).not.toContain(tok);
      }
    }
  });

  test('Step 3: exhaustive all-tools out-of-scope deny sweep across EVERY registered MCP tool', async () => {
    const token = 'tok_sweep_readonly';
    const allowlist = ['get_page', 'search', 'resolve_skills'];
    const grant = makeGrant(token, { allowed_tools: allowlist, read_only: true });
    const store = createInMemoryScopedGrantStore([grant]);
    const allowSet = new Set(allowlist);

    expect(operations.length).toBeGreaterThan(50);

    const writeAndForbiddenChecked = new Set<string>();
    for (const op of operations) {
      if (allowSet.has(op.name)) continue;
      const verdict = await evaluateScopedAuthz(op.name, {}, {
        request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' },
        grantStore: store,
      });
      expect(verdict.ok, `Expected tool ${op.name} to be denied under read-only grant`).toBe(false);
      if (!verdict.ok) {
        expect(verdict.error).toEqual({
          error: 'DENIED',
          code: 'DENIED',
          http_status: 403,
          message: 'Access denied.',
          side_effects: 'none',
        });
      }
      writeAndForbiddenChecked.add(op.name);
    }

    for (const mustDeny of ['remember', 'put_page', 'delete_page', 'add_link', 'edit_page', 'forget', 'put_skill', 'delete_skill', 'set_skill_policy']) {
      expect(writeAndForbiddenChecked.has(mustDeny)).toBe(true);
    }

    // Even a misconfigured read_only grant listing write tools or relay_audit MUST still deny them!
    const misconfigured = makeGrant('tok_misconf', {
      allowed_tools: ['get_page', 'remember', 'put_page', 'delete_page', 'relay_audit', 'get_relay_audit'],
      read_only: true,
    });
    const misStore = createInMemoryScopedGrantStore([misconfigured]);
    for (const blocked of ['remember', 'put_page', 'delete_page', 'relay_audit', 'get_relay_audit']) {
      const v = await evaluateScopedAuthz(blocked, {}, {
        request: { headers: { authorization: 'Bearer tok_misconf' }, url: '/mcp' },
        grantStore: misStore,
      });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.error.code).toBe('DENIED');
    }

    const listed = filterToolsForScopedGrant(operations, misconfigured).map(o => o.name);
    expect(listed).toEqual(['get_page']);
  });

  test('Step 4 & Step 5: byte-identical 403 DENIED (zero existence oracle) and REVISION_MISMATCH/DRIFT only after authz', async () => {
    const token = 'tok_oracle_probe';
    const allowedSkill = 'skill:brain-1:botanical-ops:inc-1:pack-1:greenhouse-check';
    const foreignSkill = 'skill:brain-1:railway-ops:inc-2:pack-1:signal-box';
    const ownerOnlySkill = 'skill:brain-1:botanical-ops:inc-1:pack-1:owner-ledger';
    const nonexistentSkill = 'skill:brain-1:botanical-ops:inc-1:pack-1:does-not-exist';
    const grant = makeGrant(token, {
      allowed_tools: ['get_skill', 'get_page'],
      allowed_source_ids: ['botanical-ops'],
      allowed_skill_ids: [allowedSkill],
      allow_owner_only: false,
    });
    const store = createInMemoryScopedGrantStore([grant]);

    const resourceMap = new Map<string, ScopedResourceState>([
      [allowedSkill, { exists: true, namespace_id: grant.namespace_id, source_id: 'botanical-ops', qualified_id: allowedSkill, owner_only: false, revision: 'rev-live-2', sha256: 'sha-live-2' }],
      [foreignSkill, { exists: true, namespace_id: grant.namespace_id, source_id: 'railway-ops', qualified_id: foreignSkill, owner_only: false, revision: 'rev-foreign-9', sha256: 'sha-foreign-9' }],
      [ownerOnlySkill, { exists: true, namespace_id: grant.namespace_id, source_id: 'botanical-ops', qualified_id: ownerOnlySkill, owner_only: true, revision: 'rev-owner-7', sha256: 'sha-owner-7' }],
      ['page:foreign', { exists: true, namespace_id: grant.namespace_id, source_id: 'railway-ops', owner_only: false, revision: 'rev-p1' }],
      ['page:owner', { exists: true, namespace_id: grant.namespace_id, source_id: 'botanical-ops', owner_only: true, revision: 'rev-p2' }],
      ['page:other-ns', { exists: true, namespace_id: generateOpaqueId128(), source_id: 'botanical-ops', owner_only: false, revision: 'rev-p3' }],
      ['page:ok', { exists: true, namespace_id: grant.namespace_id, source_id: 'botanical-ops', owner_only: false, revision: 'rev-ok-1', sha256: 'sha-ok-1' }],
    ]);

    const resolveResource = (_tool: string, params: Record<string, unknown>): ScopedResourceState => {
      const key = typeof params.qualified_id === 'string' ? params.qualified_id : String(params.slug ?? '');
      return resourceMap.get(key) ?? { exists: false };
    };

    const probe = async (tool: string, params: Record<string, unknown>) =>
      evaluateScopedAuthz(tool, params, {
        request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' },
        grantStore: store,
        resolveResource,
      });

    // All unauthorized / nonexistent probes — INCLUDING ones carrying wrong expected_revision & expected_sha256 —
    // MUST return byte-identical 403 DENIED (NEVER 409 REVISION_MISMATCH or 404!).
    const denyCases: Array<[string, Record<string, unknown>]> = [
      ['get_skill', { qualified_id: foreignSkill, expected_revision: 'wrong-rev', expected_sha256: 'wrong-sha' }],
      ['get_skill', { qualified_id: ownerOnlySkill, expected_revision: 'wrong-rev', expected_sha256: 'wrong-sha' }],
      ['get_skill', { qualified_id: nonexistentSkill, expected_revision: 'wrong-rev', expected_sha256: 'wrong-sha' }],
      ['get_page', { slug: 'page:foreign', source_id: 'railway-ops', expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:owner', source_id: 'botanical-ops', expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:other-ns', source_id: 'botanical-ops', expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:missing', source_id: 'botanical-ops', expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:ok', namespace_id: generateOpaqueId128(), expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:ok', source_id: '__all__', expected_revision: 'wrong-rev' }],
      ['get_page', { slug: 'page:ok', agent_id: 'other-worker-99', expected_revision: 'wrong-rev' }],
    ];

    const serializedDenials = new Set<string>();
    for (const [tool, params] of denyCases) {
      const res = await probe(tool, params);
      expect(res.ok, `Expected denial for ${tool} ${JSON.stringify(params)}`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('DENIED');
        expect(res.error.http_status).toBe(403);
        serializedDenials.add(JSON.stringify(res.error));
      }
    }
    // Every single denial envelope is byte-for-byte identical.
    expect(serializedDenials.size).toBe(1);

    // Step 5: ONLY AFTER authz passes on an authorized resource do REVISION_MISMATCH and DRIFT fire!
    const revMismatch = await probe('get_skill', { qualified_id: allowedSkill, expected_revision: 'rev-stale-1' });
    expect(revMismatch.ok).toBe(false);
    if (!revMismatch.ok) {
      expect(revMismatch.error.code).toBe('REVISION_MISMATCH');
      expect(revMismatch.error.http_status).toBe(409);
      expect(revMismatch.error.side_effects).toBe('none');
    }

    const drift = await probe('get_page', { slug: 'page:ok', source_id: 'botanical-ops', expected_revision: 'rev-ok-1', expected_sha256: 'sha-stale' });
    expect(drift.ok).toBe(false);
    if (!drift.ok) {
      expect(drift.error.code).toBe('DRIFT');
      expect(drift.error.http_status).toBe(409);
      expect(drift.error.side_effects).toBe('none');
    }

    const okRes = await probe('get_page', { slug: 'page:ok', source_id: 'botanical-ops', expected_revision: 'rev-ok-1', expected_sha256: 'sha-ok-1' });
    expect(okRes.ok).toBe(true);
  });

  test('split read budgets (<=20 reads, timeout) and UTF-8 byte caps (<=64 KiB result, <=256 KiB HTTP body)', async () => {
    const token = 'tok_budget_check';
    const grant = makeGrant(token, { allowed_tools: ['get_page'], max_reads: SCOPED_MAX_MCP_READS_PER_ATTEMPT, read_timeout_ms: 40 });
    const store = createInMemoryScopedGrantStore([grant]);
    const budget = new ScopedAttemptBudget();

    let execCount = 0;
    for (let i = 0; i < SCOPED_MAX_MCP_READS_PER_ATTEMPT; i++) {
      const res = await enforceScopedToolCall(
        'get_page',
        { slug: 'botanical/a', source_id: 'botanical-ops' },
        { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore: store, budget, attemptId: 'att-1' },
        async () => {
          execCount++;
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, i }) }] };
        },
      );
      expect(res.isError ?? false).toBe(false);
    }
    expect(execCount).toBe(20);

    // 21st read MUST fail closed with 429 BUDGET_EXCEEDED without executing inner handler.
    const overBudget = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/a', source_id: 'botanical-ops' },
      { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore: store, budget, attemptId: 'att-1' },
      async () => {
        execCount++;
        return { content: [{ type: 'text', text: '{}' }] };
      },
    );
    expect(execCount).toBe(20);
    expect(overBudget.isError).toBe(true);
    expect(JSON.parse(overBudget.content[0]!.text)).toMatchObject({ code: 'BUDGET_EXCEEDED', http_status: 429, side_effects: 'none' });

    // Timeout enforcement.
    const timedOut = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/a', source_id: 'botanical-ops' },
      { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore: store, budget, attemptId: 'att-timeout' },
      async () => {
        await Bun.sleep(120);
        return { content: [{ type: 'text', text: '{}' }] };
      },
    );
    expect(timedOut.isError).toBe(true);
    expect(JSON.parse(timedOut.content[0]!.text)).toMatchObject({ code: 'TIMEOUT', http_status: 504, side_effects: 'none' });

    // UTF-8 byte cap <= 64 KiB: 25,000 CJK chars is 25,000 JS UTF-16 code units (< 65536)
    // but 75,000 UTF-8 bytes (> 65536) — MUST fail closed via Buffer.byteLength!
    const multiByteOversize = '植'.repeat(25_000);
    expect(multiByteOversize.length).toBeLessThan(SCOPED_MAX_RESULT_BYTES);
    expect(Buffer.byteLength(multiByteOversize, 'utf8')).toBeGreaterThan(SCOPED_MAX_RESULT_BYTES);
    const overResult = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/big', source_id: 'botanical-ops' },
      { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore: store, budget, attemptId: 'att-bytes' },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ body: multiByteOversize }) }] }),
    );
    expect(overResult.isError).toBe(true);
    expect(JSON.parse(overResult.content[0]!.text)).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', http_status: 413, side_effects: 'none' });

    // UTF-8 HTTP body cap <= 256 KiB: 100,000 CJK chars is 100,000 code units (< 262144)
    // but 300,000 UTF-8 bytes (> 262144)!
    const bodyUtf8Over = '駅'.repeat(100_000);
    expect(bodyUtf8Over.length).toBeLessThan(SCOPED_MAX_HTTP_BODY_BYTES);
    const bodyCheck = checkScopedHttpBodyBytes(bodyUtf8Over);
    expect(bodyCheck.ok).toBe(false);
    if (!bodyCheck.ok) {
      expect(bodyCheck.bytes).toBe(300_000);
      expect(bodyCheck.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', http_status: 413, side_effects: 'none' });
    }
    expect(checkScopedHttpBodyBytes('a'.repeat(SCOPED_MAX_HTTP_BODY_BYTES)).ok).toBe(true);
  });
});

describe('scoped middleware integration with real PGLite dispatchToolCall and Streamable HTTP /mcp', () => {
  let engine: PGLiteEngine;
  let httpServer: HttpServer;
  let baseUrl: string;
  const auditRecords: RelayAuditRecord[] = [];
  const auditSink = createRelayAuditSink({
    maxBatchSize: 2,
    flushIntervalMs: 5000,
    writer: {
      writeBatch(batch) {
        auditRecords.push(...batch);
      },
    },
  });
  const scopedToken = 'tok_live_http_scoped_worker_01';
  let scopedGrant: ScopedCapabilityGrant;
  const grantStore = createInMemoryScopedGrantStore();

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources(id, name) VALUES('botanical-ops', 'Botanical Ops'), ('railway-ops', 'Railway Ops'), ('owner-vault', 'Owner Vault') ON CONFLICT DO NOTHING");
    await engine.executeRaw("UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{owner_only}', 'true'::jsonb) WHERE id = 'owner-vault'");

    await engine.putPage('botanical/fern-care', { title: 'Fern Care', type: 'guide', compiled_truth: 'Mist ferns every morning at 07:00.', timeline: '' }, { sourceId: 'botanical-ops' });
    await engine.putPage('railway/platform-2', { title: 'Platform 2', type: 'guide', compiled_truth: 'Express departs 08:10 sharp.', timeline: '' }, { sourceId: 'railway-ops' });
    await engine.putPage('owner/private-note', { title: 'Owner Private', type: 'guide', compiled_truth: 'Owner-only inventory note.', timeline: '' }, { sourceId: 'owner-vault' });

    scopedGrant = makeGrant(scopedToken, {
      allowed_tools: ['get_page', 'search'],
      allowed_source_ids: ['botanical-ops'],
      allow_owner_only: false,
      read_only: true,
    });
    grantStore.put(scopedGrant);

    const app = express();
    await buildServeHttpApp(app, engine, {
      port: 0,
      tokenTtl: 3600,
      enableDcr: false,
      scopedGrants: grantStore,
      relayAudit: auditSink,
    });
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (auditSink) await auditSink.close();
    if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    if (engine) await engine.disconnect();
  });

  test('dispatchToolCall enforces scoped grant confinement and leaves unscoped callers untouched', async () => {
    // Unscoped local call still reads everything (zero behavioral regression).
    const unscoped = await dispatchToolCall(engine, 'get_page', { slug: 'railway/platform-2', source_id: 'railway-ops' }, { remote: false, sourceId: 'railway-ops' });
    expect(unscoped.isError ?? false).toBe(false);
    expect(unscoped.content[0]!.text).toContain('Express departs 08:10 sharp.');

    const scopedOpts = {
      remote: true,
      transport: 'http' as const,
      scopedGrant: {
        request: { headers: { authorization: 'Bearer ' + scopedToken }, url: '/mcp' },
        grantStore,
        auditSink,
        budget: new ScopedAttemptBudget(),
      },
    };

    // Allowed source succeeds.
    const okRead = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/fern-care', source_id: 'botanical-ops' }, scopedOpts);
    expect(okRead.isError ?? false).toBe(false);
    expect(okRead.content[0]!.text).toContain('Mist ferns every morning at 07:00.');

    // Foreign source, owner-only source, and nonexistent slug return byte-identical 403 DENIED.
    const foreignRead = await dispatchToolCall(engine, 'get_page', { slug: 'railway/platform-2', source_id: 'railway-ops' }, scopedOpts);
    const ownerRead = await dispatchToolCall(engine, 'get_page', { slug: 'owner/private-note', source_id: 'owner-vault' }, scopedOpts);
    const missingRead = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/no-such-page', source_id: 'botanical-ops' }, scopedOpts);
    expect(foreignRead.isError).toBe(true);
    expect(ownerRead.isError).toBe(true);
    expect(missingRead.isError).toBe(true);
    expect(foreignRead.content[0]!.text).toBe(ownerRead.content[0]!.text);
    expect(foreignRead.content[0]!.text).toBe(missingRead.content[0]!.text);
    expect(JSON.parse(foreignRead.content[0]!.text)).toMatchObject({ code: 'DENIED', http_status: 403, side_effects: 'none' });

    // Write tool remember denied with zero DB mutation.
    const writeDeny = await dispatchToolCall(engine, 'remember', { fact: 'Should never persist', source_id: 'botanical-ops' }, scopedOpts);
    expect(writeDeny.isError).toBe(true);
    expect(JSON.parse(writeDeny.content[0]!.text)).toMatchObject({ code: 'DENIED', http_status: 403, side_effects: 'none' });

    await auditSink.flush();
    expect(auditRecords.length).toBeGreaterThanOrEqual(5);
    expect(auditRecords.every(r => r.token_sha256 === scopedGrant.token_sha256)).toBe(true);
  });

  test('Streamable HTTP POST /mcp enforces Cache-Control: no-store, rejects query tokens, caps 256 KiB body, and scopes tools/list + tools/call', async () => {
    const mcpHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + scopedToken,
    };

    // 1. Query-param token rejected with 401 UNAUTHORIZED + Cache-Control: no-store.
    const queryTokRes = await fetch(`${baseUrl}/mcp?token=${scopedToken}`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(queryTokRes.status).toBe(401);
    expect(queryTokRes.headers.get('cache-control')).toBe('no-store');
    expect(await queryTokRes.json()).toMatchObject({ code: 'UNAUTHORIZED', side_effects: 'none' });

    // 2. Oversized >256 KiB UTF-8 body rejected with 413 PAYLOAD_TOO_LARGE + Cache-Control: no-store.
    const oversizeBody = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'x'.repeat(270_000) } } });
    const bigRes = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: mcpHeaders, body: oversizeBody });
    expect(bigRes.status).toBe(413);
    expect(bigRes.headers.get('cache-control')).toBe('no-store');
    expect(await bigRes.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', side_effects: 'none' });

    // 3. tools/list returns ONLY allowlisted read-only tools.
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('no-store');
    const listBody = await listRes.text();
    const listJson = listBody.startsWith('event:')
      ? JSON.parse(listBody.split('\n').find(l => l.startsWith('data:'))!.slice(5).trim())
      : JSON.parse(listBody);
    const toolNames = (listJson.result.tools as Array<{ name: string }>).map(t => t.name).sort();
    expect(toolNames).toEqual(['get_page', 'search']);

    // 4. tools/call on remember denied with 403 DENIED envelope.
    const callDenyRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'remember', arguments: { fact: 'nope' } } }),
    });
    expect(callDenyRes.status).toBe(200);
    expect(callDenyRes.headers.get('cache-control')).toBe('no-store');
    const denyText = await callDenyRes.text();
    const denyJson = denyText.startsWith('event:')
      ? JSON.parse(denyText.split('\n').find(l => l.startsWith('data:'))!.slice(5).trim())
      : JSON.parse(denyText);
    expect(denyJson.result.isError).toBe(true);
    expect(JSON.parse(denyJson.result.content[0].text)).toMatchObject({ code: 'DENIED', http_status: 403, side_effects: 'none' });
  });
});
