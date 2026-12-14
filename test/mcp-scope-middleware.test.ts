import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server as HttpServer } from 'node:http';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { computeExcerptSha256, createRelayAuditSink, type RelayAuditRecord } from '../src/mcp/audit-receipts.ts';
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
    const grant = makeGrant(token, { allowed_tools: ['get_page'], max_reads: SCOPED_MAX_MCP_READS_PER_ATTEMPT, read_timeout_ms: 150 });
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
        await Bun.sleep(450);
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

    // 5. resources/list and resources/read denied + initialize minimal instructions + X-Qm-Audience/Actor denied + relay_audit logged!
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('cache-control')).toBe('no-store');
    const initText = await initRes.text();
    const initJson = initText.startsWith('event:')
      ? JSON.parse(initText.split('\n').find(l => l.startsWith('data:'))!.slice(5).trim())
      : JSON.parse(initText);
    expect(initJson.result.instructions).toBe('Scoped GBrain MCP capability session.');
    expect(initJson.result.capabilities.resources).toBeUndefined();

    const resList = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/list', params: {} }),
    });
    expect(resList.headers.get('cache-control')).toBe('no-store');
    const resListText = await resList.text();
    expect(resListText).toContain('DENIED');

    const qmHijack = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, 'X-Qm-Audience': 'public', 'X-Qm-Actor': 'attacker-1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { query: 'greenhouse' } } }),
    });
    expect(qmHijack.headers.get('cache-control')).toBe('no-store');
    const qmText = await qmHijack.text();
    expect(qmText).toContain('DENIED');
    expect(qmText).not.toContain('actor_not_attested');

    // 6. Chunked Transfer-Encoding body >256 KiB (no Content-Length) rejected with sanitized 413 PAYLOAD_TOO_LARGE + no-store + audit!
    const encoder = new TextEncoder();
    const chunkedStream = new ReadableStream({
      start(controller) {
        const chunk = encoder.encode('a'.repeat(65_536));
        for (let i = 0; i < 5; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const chunkedRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: chunkedStream,
    });
    expect(chunkedRes.status).toBe(413);
    expect(chunkedRes.headers.get('cache-control')).toBe('no-store');
    expect(await chunkedRes.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', http_status: 413, side_effects: 'none' });

    // 7. Live grant revocation takes effect immediately on HTTP /mcp with 401 REVOKED + audit!
    const revokeTok = 'tok_live_revoke_http';
    const revokeGrant = makeGrant(revokeTok, { allowed_tools: ['get_page'] });
    grantStore.put(revokeGrant);
    grantStore.revoke(revokeGrant.grant_id);
    const revokedRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: 'Bearer ' + revokeTok },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} }),
    });
    expect(revokedRes.status).toBe(401);
    expect(revokedRes.headers.get('cache-control')).toBe('no-store');
    expect(await revokedRes.json()).toMatchObject({ code: 'REVOKED', http_status: 401, side_effects: 'none' });

    // 8. Non-positive max_body_bytes fails closed cleanly with 413 (never 500 RangeError).
    const zeroBodyTok = 'tok_zero_body_cap';
    grantStore.put(makeGrant(zeroBodyTok, { allowed_tools: ['get_page'], max_body_bytes: 0 }));
    const zeroBodyRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: 'Bearer ' + zeroBodyTok },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    });
    expect(zeroBodyRes.status).toBe(413);
    expect(zeroBodyRes.headers.get('cache-control')).toBe('no-store');
    expect(await zeroBodyRes.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', http_status: 413, side_effects: 'none' });

    // 9. Scoped tools/list aligns with tools/call for non-starter grant-allowed tools and publish gates!
    const skillTok = 'tok_non_starter_skill_list';
    grantStore.put(makeGrant(skillTok, { allowed_tools: ['get_page', 'resolve_skills', 'get_skill_asset'] }));
    await engine.setConfig('mcp.publish_skills', 'false');
    const gateOffList = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: 'Bearer ' + skillTok },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
    });
    const gateOffText = await gateOffList.text();
    const gateOffJson = gateOffText.startsWith('event:')
      ? JSON.parse(gateOffText.split('\n').find(l => l.startsWith('data:'))!.slice(5).trim())
      : JSON.parse(gateOffText);
    expect((gateOffJson.result.tools as Array<{ name: string }>).map(t => t.name).sort()).toEqual(['get_page']);

    await engine.setConfig('mcp.publish_skills', 'true');
    const gateOnList = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: 'Bearer ' + skillTok },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
    });
    const gateOnText = await gateOnList.text();
    const gateOnJson = gateOnText.startsWith('event:')
      ? JSON.parse(gateOnText.split('\n').find(l => l.startsWith('data:'))!.slice(5).trim())
      : JSON.parse(gateOnText);
    expect((gateOnJson.result.tools as Array<{ name: string }>).map(t => t.name).sort()).toEqual(['get_page', 'get_skill_asset', 'resolve_skills']);

    await auditSink.flush();
    expect(auditRecords.some(r => r.code === 'UNAUTHORIZED')).toBe(true);
    expect(auditRecords.some(r => r.code === 'PAYLOAD_TOO_LARGE')).toBe(true);
    expect(auditRecords.some(r => r.code === 'REVOKED')).toBe(true);
  });

  test('Pass 1 security & contract invariants: slug prefixes, owner-only kinds, multi-member brain, fail-closed DRIFT, no notice/DB mutation, budget fail-closed, store rotation/cloning, finite caps, and late-rejection suppression', async () => {
    // 1. Store rotation revokes old hash & defensive cloning blocks external array mutation.
    const tok1 = 'tok_rot_1';
    const tok2 = 'tok_rot_2';
    const toolsArr = ['get_page'];
    const g1 = makeGrant(tok1, { allowed_tools: toolsArr });
    const rotStore = createInMemoryScopedGrantStore([g1]);
    toolsArr.push('remember');
    expect(rotStore.lookupByTokenSha256(g1.token_sha256)?.allowed_tools).toEqual(['get_page']);
    rotStore.put({ ...g1, token_sha256: hashBearerToken(tok2) });
    const oldEval = await evaluateScopedAuthz('get_page', {}, { tokenSha256: g1.token_sha256, grantStore: rotStore });
    expect(oldEval.ok).toBe(false);
    if (!oldEval.ok) expect(oldEval.error.code).toBe('REVOKED');
    rotStore.revoke(g1.grant_id);
    const newEval = await evaluateScopedAuthz('get_page', {}, { tokenSha256: hashBearerToken(tok2), grantStore: rotStore });
    expect(newEval.ok).toBe(false);
    if (!newEval.ok) expect(newEval.error.code).toBe('REVOKED');

    // 2. Non-finite expires_at_ms / revoked_at_ms / caps fail closed or clamp to SCOPED_MAX_*.
    const nanGrant = makeGrant('tok_nan_exp', { expires_at_ms: Number.NaN });
    const nanRes = await evaluateScopedAuthz('get_page', {}, { tokenSha256: nanGrant.token_sha256, grant: nanGrant });
    expect(nanRes.ok).toBe(false);
    if (!nanRes.ok) expect(nanRes.error.code).toBe('REVOKED');
    const nanRevGrant = makeGrant('tok_nan_rev', { revoked_at_ms: Number.NaN });
    const nanRevRes = await evaluateScopedAuthz('get_page', {}, { tokenSha256: nanRevGrant.token_sha256, grant: nanRevGrant });
    expect(nanRevRes.ok).toBe(false);
    if (!nanRevRes.ok) expect(nanRevRes.error.code).toBe('REVOKED');
    const nanBudgetGrant = makeGrant('tok_nan_cap', { allowed_tools: ['get_page'], max_reads: Number.NaN });
    const nanBudgetRes = await enforceScopedToolCall('get_page', {}, { tokenSha256: nanBudgetGrant.token_sha256, grant: nanBudgetGrant }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
    expect(nanBudgetRes.isError).toBe(true);
    expect(JSON.parse(nanBudgetRes.content[0]!.text).code).toBe('BUDGET_EXCEEDED');

    // 3. ScopedAttemptBudget sweeps expired keys and fails closed when saturated (never resets active exhausted key).
    const smallBudget = new ScopedAttemptBudget(16);
    const baseNow = 10_000;
    expect(smallBudget.consumeRead('exhausted-key', 1, { expiresAtMs: baseNow + 60_000, nowMs: baseNow })).toBe(true);
    expect(smallBudget.consumeRead('exhausted-key', 1, { expiresAtMs: baseNow + 60_000, nowMs: baseNow })).toBe(false);
    for (let i = 0; i < 15; i++) {
      expect(smallBudget.consumeRead(`filler-${i}`, 5, { expiresAtMs: baseNow + 60_000, nowMs: baseNow })).toBe(true);
    }
    expect(smallBudget.consumeRead('overflow-key', 5, { expiresAtMs: baseNow + 60_000, nowMs: baseNow })).toBe(false);
    expect(smallBudget.consumeRead('exhausted-key', 1, { expiresAtMs: baseNow + 60_000, nowMs: baseNow })).toBe(false);

    // 4. Post-timeout late rejection does NOT produce unhandledRejection; throwing grantStore produces sanitized DENIED + audit!
    let sawUnhandled = false;
    const onUnhandled = () => { sawUnhandled = true; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const fastGrant = makeGrant('tok_late_rej', { allowed_tools: ['get_page'], read_timeout_ms: 30 });
      const lateRes = await enforceScopedToolCall('get_page', {}, { tokenSha256: fastGrant.token_sha256, grant: fastGrant }, async () => {
        await Bun.sleep(90);
        throw new Error('late rejection after timeout');
      });
      expect(JSON.parse(lateRes.content[0]!.text).code).toBe('TIMEOUT');
      await Bun.sleep(100);
      expect(sawUnhandled).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    const errAudit: RelayAuditRecord[] = [];
    const errSink = createRelayAuditSink({ writer: { writeBatch(r) { errAudit.push(...r); } } });
    const boomRes = await enforceScopedToolCall('get_page', {}, {
      tokenSha256: hashBearerToken('tok_boom'),
      grantStore: { lookupByTokenSha256() { throw new Error('db socket crashed'); } },
      auditSink: errSink,
    }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
    expect(JSON.parse(boomRes.content[0]!.text)).toMatchObject({ code: 'DENIED', http_status: 403, side_effects: 'none' });
    await errSink.close();
    expect(errAudit.some(r => r.code === 'DENIED' && r.outcome === 'error')).toBe(true);

    // 5. Real PGLite: owner-only kinds (imessage), archived sources, plural source_ids, allowed_slug_prefixes, multi-member brain, fail-closed DRIFT, and zero DB notice mutation!
    await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES('imsg-src', 'iMsg', '{"kind":"imessage"}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await engine.executeRaw(`INSERT INTO sources(id, name, archived) VALUES('archived-src', 'Archived', true) ON CONFLICT (id) DO NOTHING`);
    await engine.putPage('botanical/ferns', { type: 'note', title: 'Ferns', compiled_truth: 'Mist ferns every morning.', timeline: '' }, { sourceId: 'botanical-ops' });
    await engine.putPage('botanical-secret/vault', { type: 'note', title: 'Sibling Secret', compiled_truth: 'Sibling prefix secret.', timeline: '' }, { sourceId: 'botanical-ops' });
    await engine.putPage('other/note', { type: 'note', title: 'Other', compiled_truth: 'Outside prefix.', timeline: '' }, { sourceId: 'botanical-ops' });
    await engine.putPage('imsg/thread-1', { type: 'note', title: 'iMsg', compiled_truth: 'Private imessage text.', timeline: '' }, { sourceId: 'imsg-src' });
    await engine.putPage('archived/page-1', { type: 'note', title: 'Old', compiled_truth: 'Archived text.', timeline: '' }, { sourceId: 'archived-src' });

    const imsgTok = 'tok_imsg_denied';
    const imsgGrant = makeGrant(imsgTok, { allowed_tools: ['get_page', 'search'], allowed_source_ids: ['imsg-src', 'botanical-ops'], allow_owner_only: false });
    const imsgStore = createInMemoryScopedGrantStore([imsgGrant]);
    const imsgRead = await dispatchToolCall(engine, 'get_page', { slug: 'imsg/thread-1', source_id: 'imsg-src' }, {
      remote: true, transport: 'http', sourceId: 'imsg-src',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + imsgTok }, url: '/mcp' }, grantStore: imsgStore },
    });
    expect(imsgRead.isError).toBe(true);
    expect(JSON.parse(imsgRead.content[0]!.text).code).toBe('DENIED');

    const pluralDeny = await dispatchToolCall(engine, 'search', { query: 'Private', source_ids: ['botanical-ops', 'imsg-src'] }, {
      remote: true, transport: 'http', sourceId: 'botanical-ops',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + imsgTok }, url: '/mcp' }, grantStore: imsgStore },
    });
    expect(pluralDeny.isError).toBe(true);
    expect(JSON.parse(pluralDeny.content[0]!.text).code).toBe('DENIED');

    const archTok = 'tok_arch_denied';
    const archGrant = makeGrant(archTok, { allowed_tools: ['get_page'], allowed_source_ids: ['archived-src'], allow_owner_only: true });
    const archStore = createInMemoryScopedGrantStore([archGrant]);
    const archRead = await dispatchToolCall(engine, 'get_page', { slug: 'archived/page-1', source_id: 'archived-src' }, {
      remote: true, transport: 'http', sourceId: 'archived-src',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + archTok }, url: '/mcp' }, grantStore: archStore },
    });
    expect(archRead.isError).toBe(true);
    expect(JSON.parse(archRead.content[0]!.text).code).toBe('DENIED');

    // Segment-aware allowed_slug_prefixes blocks sibling 'botanical-secret/vault' and strips out-of-prefix list_pages hits!
    const prefTok = 'tok_prefix_fence';
    const prefGrant = makeGrant(prefTok, { allowed_tools: ['get_page', 'list_pages', 'search'], allowed_slug_prefixes: ['botanical'] });
    const prefStore = createInMemoryScopedGrantStore([prefGrant]);
    const prefOpts = {
      remote: true, transport: 'http' as const, sourceId: 'botanical-ops',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + prefTok }, url: '/mcp' }, grantStore: prefStore },
    };
    const siblingDeny = await dispatchToolCall(engine, 'get_page', { slug: 'botanical-secret/vault', source_id: 'botanical-ops' }, prefOpts);
    expect(siblingDeny.isError).toBe(true);
    expect(JSON.parse(siblingDeny.content[0]!.text).code).toBe('DENIED');
    const inPrefixOk = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops' }, prefOpts);
    expect(inPrefixOk.isError ?? false).toBe(false);
    expect(inPrefixOk.content).toHaveLength(1);
    expect(inPrefixOk._meta).toBeUndefined();
    const listFenced = await dispatchToolCall(engine, 'list_pages', { source_id: 'botanical-ops' }, prefOpts);
    expect(listFenced.isError ?? false).toBe(false);
    const listedSlugs = (JSON.parse(listFenced.content[0]!.text) as Array<{ slug: string }>).map(p => p.slug);
    expect(listedSlugs.every(s => s === 'botanical' || s.startsWith('botanical/'))).toBe(true);
    expect(listedSlugs).not.toContain('botanical-secret/vault');
    expect(listedSlugs).not.toContain('other/note');

    // Step 5 fail-closed DRIFT and REVISION_MISMATCH over real dispatchToolCall get_page (content_hash + include_content LF sha256)!
    const fernBody = JSON.parse(inPrefixOk.content[0]!.text) as { content_hash: string; revision: string };
    const okHashRes = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops', expected_sha256: fernBody.content_hash, expected_revision: fernBody.revision }, prefOpts);
    expect(okHashRes.isError ?? false).toBe(false);
    const fullContentRes = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops', include_content: true }, prefOpts);
    const fullContent = (JSON.parse(fullContentRes.content[0]!.text) as { content: string }).content;
    const okContentShaRes = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops', include_content: true, expected_sha256: computeExcerptSha256(fullContent) }, prefOpts);
    expect(okContentShaRes.isError ?? false).toBe(false);
    const badShaRes = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops', expected_sha256: '0'.repeat(64) }, prefOpts);
    expect(badShaRes.isError).toBe(true);
    expect(JSON.parse(badShaRes.content[0]!.text)).toMatchObject({ code: 'DRIFT', http_status: 409, side_effects: 'none' });
    const badRevRes = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops', expected_revision: 'rev-wrong' }, prefOpts);
    expect(badRevRes.isError).toBe(true);
    expect(JSON.parse(badRevRes.content[0]!.text)).toMatchObject({ code: 'REVISION_MISMATCH', http_status: 409, side_effects: 'none' });

    // Multi-member brain (access.serves = 'several' past grace) allows authorized scoped get_page without requester_scope_required or DB notice writes!
    await engine.setConfig('access.serves', 'several');
    await engine.setConfig('access.serves_since', '2020-01-01T00:00:00Z');
    const beforeBehaviorNotice = await engine.getConfig('notices.behavior_changes.http');
    const multiMemberRead = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/ferns', source_id: 'botanical-ops' }, prefOpts);
    expect(multiMemberRead.isError ?? false).toBe(false);
    expect(multiMemberRead._meta).toBeUndefined();
    const afterBehaviorNotice = await engine.getConfig('notices.behavior_changes.http');
    expect(afterBehaviorNotice).toBe(beforeBehaviorNotice);
  });
});
