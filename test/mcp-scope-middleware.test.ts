import { afterAll, beforeAll, beforeEach, describe, test, expect } from 'bun:test';
import { resetPgliteStateNarrow } from './helpers/reset-pglite.ts';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { encodeDeepResearchId } from '../src/core/deep-research-id.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { computeExcerptSha256, createRelayAuditSink, type RelayAuditRecord } from '../src/mcp/audit-receipts.ts';
import {
  CACHE_CONTROL_NO_STORE,
  SCOPED_ALLOWED_READ_OPS,
  SCOPED_MAX_HTTP_BODY_BYTES,
  SCOPED_MAX_MCP_READS_PER_ATTEMPT,
  SCOPED_MAX_RESULT_BYTES,
  ScopedAttemptBudget,
  checkScopedHttpBodyBytes,
  createInMemoryScopedGrantStore,
  createScopedHttpPreAuthMiddleware,
  enforceScopedToolCall,
  evaluateScopedAuthz,
  extractHeaderBearerToken,
  filterToolsForScopedGrant,
  generateOpaqueId128,
  hashBearerToken,
  isOpaqueId128,
  isToolAllowedByScopedGrant,
  matchesScopedSkillId,
  validateScopedGrantPolicy,
  type ScopedCapabilityGrant,
  type ScopedResourceState,
} from '../src/mcp/scope-middleware.ts';

function freshBearer(label: string): string {
  return `fixture-${label}-${generateOpaqueId128()}`;
}

function makeGrant(token: string, overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  return {
    grant_id: generateOpaqueId128(),
    token_sha256: hashBearerToken(token),
    namespace_id: generateOpaqueId128(),
    agent_id: 'worker-alpha',
    allowed_tools: ['get_page', 'search', 'fetch', 'entity', 'find_orphans', 'entity_timeline', 'get_backlinks', 'list_skills', 'get_skill', 'get_skill_asset', 'resolve_skills'],
    allowed_source_ids: ['default'],
    allow_owner_only: false,
    read_only: true,
    expires_at_ms: Date.now() + 300_000,
    ...overrides,
  };
}

function parseJsonBody(res: { content: { type: 'text'; text: string }[] }): Record<string, unknown> {
  return JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('scoped capability middleware — 5-step zero-oracle check order', () => {
  test('128-bit CSPRNG IDs and Step 1 header-only Authorization Bearer + Cache-Control: no-store', () => {
    const a = generateOpaqueId128();
    const b = generateOpaqueId128();
    expect(isOpaqueId128(a)).toBe(true);
    expect(isOpaqueId128(b)).toBe(true);
    expect(a).not.toBe(b);
    expect(isOpaqueId128('not-hex')).toBe(false);

    const tok = freshBearer('step1');
    const ok = extractHeaderBearerToken({ headers: { authorization: `Bearer ${tok}` }, url: '/mcp' });
    expect(ok.ok).toBe(true);
    expect(ok.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
    if (ok.ok) expect(ok.token_sha256).toBe(hashBearerToken(tok));

    for (const badUrl of [`/mcp?token=${tok}`, `/mcp?access_token=${tok}`, `/mcp?bearer=${tok}`, `/mcp?api_key=${tok}`, `/mcp?authorization=${tok}`]) {
      const bad = extractHeaderBearerToken({ headers: { authorization: `Bearer ${tok}` }, url: badUrl });
      expect(bad.ok).toBe(false);
      expect(bad.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
      if (!bad.ok) expect(bad.error.code).toBe('UNAUTHORIZED');
    }

    const missing = extractHeaderBearerToken({ headers: {}, url: '/mcp' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('UNAUTHORIZED');
  });

  test('Step 2: revoked, expired, unknown, and rotated grants fail closed with sanitized REVOKED', async () => {
    const t1 = freshBearer('rot1');
    const t2 = freshBearer('rot2');
    const grant = makeGrant(t1);
    const store = createInMemoryScopedGrantStore([grant]);

    // Defensive clone: mutating returned object does not mutate store.
    const looked = store.lookupByTokenSha256(grant.token_sha256)!;
    (looked.allowed_tools as string[]).push('put_page');
    expect(store.lookupByTokenSha256(grant.token_sha256)!.allowed_tools).not.toContain('put_page');

    // Rotation revokes prior token hash for same grant_id.
    store.put({ ...grant, token_sha256: hashBearerToken(t2) });
    const oldRes = await evaluateScopedAuthz('get_page', { slug: 'a' }, { tokenSha256: hashBearerToken(t1), grantStore: store });
    expect(oldRes.ok).toBe(false);
    if (!oldRes.ok) expect(oldRes.error.code).toBe('REVOKED');

    // New token works.
    const newRes = await evaluateScopedAuthz('get_page', { slug: 'a' }, { tokenSha256: hashBearerToken(t2), grantStore: store });
    expect(newRes.ok).toBe(true);

    // Explicit revoke + expiry fail closed with REVOKED.
    expect(store.revoke(grant.grant_id)).toBe(true);
    const revRes = await evaluateScopedAuthz('get_page', { slug: 'a' }, { tokenSha256: hashBearerToken(t2), grantStore: store });
    expect(revRes.ok).toBe(false);
    if (!revRes.ok) expect(revRes.error.code).toBe('REVOKED');

    const expTok = freshBearer('exp');
    const expStore = createInMemoryScopedGrantStore([makeGrant(expTok, { expires_at_ms: Date.now() - 1_000 })]);
    const expRes = await evaluateScopedAuthz('get_page', { slug: 'a' }, { tokenSha256: hashBearerToken(expTok), grantStore: expStore });
    expect(expRes.ok).toBe(false);
    if (!expRes.ok) expect(expRes.error.code).toBe('REVOKED');
  });

  test('Step 3: exhaustive all-tools out-of-scope deny sweep across EVERY registered MCP tool', async () => {
    const tok = freshBearer('sweep');
    // Grant requests EVERY registered op + relay_audit, but only SCOPED_ALLOWED_READ_OPS pass.
    const allNames = [...operations.map(o => o.name), 'relay_audit', 'get_relay_audit'];
    const grant = makeGrant(tok, { allowed_tools: allNames });
    const store = createInMemoryScopedGrantStore([grant]);

    const visible = filterToolsForScopedGrant(operations, grant);
    for (const op of visible) {
      expect(SCOPED_ALLOWED_READ_OPS.has(op.name)).toBe(true);
      expect(op.mutating).toBe(false);
      expect(op.localOnly).toBeFalsy();
      expect(op.cliOnly).toBeFalsy();
      expect(op.scope ?? 'read').toBe('read');
    }

    for (const op of operations) {
      const shouldAllow = SCOPED_ALLOWED_READ_OPS.has(op.name);
      expect(isToolAllowedByScopedGrant(op.name, grant, op)).toBe(shouldAllow);
      if (!shouldAllow) {
        const res = await evaluateScopedAuthz(op.name, {}, { tokenSha256: grant.token_sha256, grantStore: store });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('DENIED');
      }
    }

    // Explicitly verify dangerous / excluded ops are ALWAYS denied.
    for (const denied of ['put_page', 'remember', 'forget', 'delete_page', 'get_stats', 'get_health', 'reload_schema_pack', 'reveal_secret', 'list_brain_skillpack', 'sources_resolve_path', 'sources_list', 'relay_audit']) {
      expect(isToolAllowedByScopedGrant(denied, grant)).toBe(false);
    }
  });

  test('Step 4 & Step 5: byte-identical 403 DENIED (zero existence oracle) and REVISION_MISMATCH/DRIFT only after authz', async () => {
    const tok = freshBearer('oracle');
    const grant = makeGrant(tok, { allowed_tools: ['get_page'], allowed_source_ids: ['default'] });
    const store = createInMemoryScopedGrantStore([grant]);
    const validSha = computeExcerptSha256('hello');
    const wrongSha = computeExcerptSha256('other');

    const foreignState: ScopedResourceState = { exists: true, namespace_id: generateOpaqueId128(), source_id: 'default', revision: 'rev-1', sha256: validSha };
    const missingState: ScopedResourceState = { exists: false };
    const ownerOnlyState: ScopedResourceState = { exists: true, namespace_id: grant.namespace_id, source_id: 'default', owner_only: true, revision: 'rev-1', sha256: validSha };
    const goodState: ScopedResourceState = { exists: true, namespace_id: grant.namespace_id, source_id: 'default', revision: 'rev-1', sha256: validSha };

    // Cross-namespace, nonexistent, and owner_only ALL produce byte-identical 403 DENIED even with wrong expected_revision.
    const rForeign = await evaluateScopedAuthz('get_page', { slug: 'x', expected_revision: 'wrong' }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => foreignState });
    const rMissing = await evaluateScopedAuthz('get_page', { slug: 'x', expected_revision: 'wrong' }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => missingState });
    const rOwner = await evaluateScopedAuthz('get_page', { slug: 'x', expected_revision: 'wrong' }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => ownerOnlyState });
    expect(rForeign.ok).toBe(false);
    expect(rMissing.ok).toBe(false);
    expect(rOwner.ok).toBe(false);
    if (!rForeign.ok && !rMissing.ok && !rOwner.ok) {
      expect(JSON.stringify(rForeign.error)).toBe(JSON.stringify(rMissing.error));
      expect(JSON.stringify(rForeign.error)).toBe(JSON.stringify(rOwner.error));
      expect(rForeign.error.code).toBe('DENIED');
      expect(rForeign.error.http_status).toBe(403);
    }

    // Only after Steps 1-4 pass does Step 5 report 409 REVISION_MISMATCH / DRIFT.
    const rRev = await evaluateScopedAuthz('get_page', { slug: 'x', expected_revision: 'rev-2' }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => goodState });
    expect(rRev.ok).toBe(false);
    if (!rRev.ok) expect(rRev.error.code).toBe('REVISION_MISMATCH');

    const rDrift = await evaluateScopedAuthz('get_page', { slug: 'x', expected_sha256: wrongSha }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => goodState });
    expect(rDrift.ok).toBe(false);
    if (!rDrift.ok) expect(rDrift.error.code).toBe('DRIFT');

    const rOk = await evaluateScopedAuthz('get_page', { slug: 'x', expected_revision: 'rev-1', expected_sha256: validSha }, { tokenSha256: grant.token_sha256, grantStore: store, resolveResource: () => goodState });
    expect(rOk.ok).toBe(true);
  });

  test('split read budgets (<=20 reads, timeout) and UTF-8 byte caps (<=64 KiB result, <=256 KiB HTTP body)', async () => {
    const tok = freshBearer('budget');
    const grant = makeGrant(tok, { allowed_tools: ['get_page'], max_reads: 2, read_timeout_ms: 80 });
    const store = createInMemoryScopedGrantStore([grant]);
    const budget = new ScopedAttemptBudget();

    const r1 = await enforceScopedToolCall('get_page', { slug: 'a' }, { tokenSha256: grant.token_sha256, grantStore: store, budget, attemptId: 'att-1' }, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ slug: 'a' }) }],
    }));
    expect(r1.isError ?? false).toBe(false);

    const r2 = await enforceScopedToolCall('get_page', { slug: 'a' }, { tokenSha256: grant.token_sha256, grantStore: store, budget, attemptId: 'att-1' }, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ slug: 'a' }) }],
    }));
    expect(r2.isError ?? false).toBe(false);

    const r3 = await enforceScopedToolCall('get_page', { slug: 'a' }, { tokenSha256: grant.token_sha256, grantStore: store, budget, attemptId: 'att-1' }, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ slug: 'a' }) }],
    }));
    expect(r3.isError).toBe(true);
    expect(parseJsonBody(r3).code).toBe('BUDGET_EXCEEDED');

    // Timeout
    const rTimeout = await enforceScopedToolCall('get_page', { slug: 'a' }, { tokenSha256: grant.token_sha256, grantStore: store, budget, attemptId: 'att-timeout' }, async () => {
      // gstack-timing-ok: verifies enforceScopedToolCall read_timeout_ms bound (50ms grant timeout vs 200ms stalled inner handler)
      await new Promise(r => setTimeout(r, 200));
      return { content: [{ type: 'text', text: '{}' }] };
    });
    expect(rTimeout.isError).toBe(true);
    expect(parseJsonBody(rTimeout).code).toBe('TIMEOUT');

    // 64 KiB UTF-8 result cap (multi-byte UTF-8)
    const big = await enforceScopedToolCall('get_page', { slug: 'a' }, { tokenSha256: grant.token_sha256, grantStore: store, budget, attemptId: 'att-big' }, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ slug: 'a', body: 'é'.repeat(SCOPED_MAX_RESULT_BYTES) }) }],
    }));
    expect(big.isError).toBe(true);
    expect(parseJsonBody(big).code).toBe('PAYLOAD_TOO_LARGE');

    // 256 KiB UTF-8 HTTP body cap
    expect(checkScopedHttpBodyBytes('a'.repeat(SCOPED_MAX_HTTP_BODY_BYTES)).ok).toBe(true);
    expect(checkScopedHttpBodyBytes('a'.repeat(SCOPED_MAX_HTTP_BODY_BYTES + 1)).ok).toBe(false);
    expect(SCOPED_MAX_MCP_READS_PER_ATTEMPT).toBe(20);
  });

  test('B2: matchesScopedSkillId is strictly v2 namespace-isolated (host: never matches skill:, pack_id required)', () => {
    expect(matchesScopedSkillId(
      { qualified_id: 'host:deploy', source_id: 'default', name: 'deploy' },
      ['skill:brain-1:default:inc-1:pack-1:deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { qualified_id: 'host:deploy', source_id: 'default', name: 'deploy' },
      ['deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { qualified_id: 'host:deploy', source_id: 'default', name: 'deploy' },
      ['host:deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { qualified_id: 'skill:brain-1:default:inc-1:pack-1:deploy', source_id: 'default', pack_id: 'pack-1', name: 'deploy' },
      ['host:deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { source_id: 'default', name: 'deploy' },
      ['skill:brain-1:default:inc-1:pack-1:deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { qualified_id: 'skill:brain-1:default:inc-1:pack-1:deploy', source_id: 'default', pack_id: 'pack-1', name: 'deploy' },
      ['skill:brain-1:default:inc-1:pack-1:deploy'],
    )).toBe(true);
    expect(matchesScopedSkillId(
      { qualified_id: 'skill:brain-1:default:inc-1:pack-2:deploy', source_id: 'default', pack_id: 'pack-2', name: 'deploy' },
      ['skill:brain-1:default:inc-1:pack-1:deploy'],
    )).toBe(false);
    expect(matchesScopedSkillId(
      { qualified_id: 'skill:brain-1:default:inc-2:pack-1:deploy', source_id: 'default', pack_id: 'pack-1', name: 'deploy' },
      ['skill:brain-1:default:inc-1:pack-1:deploy'],
    )).toBe(false);
  });

  test('B5: derivePostResultSha256 checks window.text before body and refuses mode discriminators', async () => {
    const tok = freshBearer('b5');
    const grant = makeGrant(tok, { allowed_tools: ['get_page'] });
    const store = createInMemoryScopedGrantStore([grant]);

    const drifted = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/oak', expected_sha256: computeExcerptSha256('window') },
      { tokenSha256: grant.token_sha256, grantStore: store },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ slug: 'botanical/oak', body: 'window', window: { text: 'Real drifted content' } }) }] }),
    );
    expect(drifted.isError).toBe(true);
    expect(parseJsonBody(drifted).code).toBe('DRIFT');

    const matched = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/oak', expected_sha256: computeExcerptSha256('Real drifted content') },
      { tokenSha256: grant.token_sha256, grantStore: store },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ slug: 'botanical/oak', body: 'window', window: { text: 'Real drifted content' } }) }] }),
    );
    expect(matched.isError ?? false).toBe(false);

    const outlineReject = await enforceScopedToolCall(
      'get_page',
      { slug: 'botanical/oak', expected_sha256: computeExcerptSha256('outline') },
      { tokenSha256: grant.token_sha256, grantStore: store },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ slug: 'botanical/oak', body: 'outline', size: { total_bytes: 100 }, outline: [] }) }] }),
    );
    expect(outlineReject.isError).toBe(true);
    expect(parseJsonBody(outlineReject).code).toBe('DRIFT');
  });
});

describe('Minimal Rescope live PGLite blockers & fail-closed refusals (B1-B12)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await resetPgliteStateNarrow(engine, ['sources', 'pages', 'facts']);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'mcp.%'");
    await engine.executeRaw('COMMENT ON TABLE public.owner_only_marks IS NULL');
  });

  test('enforces read_only:true only (B10), rejects allowed_slug_prefixes (B4), rejects v1/resident catalogs (B1/B3), DB-first Step 4 before budget/Step 5 (B11), fetch opaque IDs + metadata.revision (B6), and non-string Step 5 rejection (B12)', async () => {
    {
      await engine.executeRaw("INSERT INTO sources(id, name) VALUES('team-a', 'Team A') ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES('owner-only-b11', 'Owner Only', '{"owner_only":true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw("INSERT INTO sources(id, name, archived) VALUES('archived-src', 'Archived', true) ON CONFLICT (id) DO NOTHING");

      await engine.putPage('botanical/oak', { title: 'Oak Tree', type: 'note', compiled_truth: 'Oak maintenance guide.\nLine two of oak.', timeline: '' }, { sourceId: 'default' });
      await engine.putPage('secret/vault', { title: 'Vault Alpha', type: 'person', compiled_truth: 'Top secret vault page in team-a.', timeline: '' }, { sourceId: 'team-a' });
      await engine.putPage('private/diary', { title: 'Private Diary', type: 'note', compiled_truth: 'Private default page.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'default' });

      // B10: read_only: false MUST fail closed on admin, write, AND read ops!
      const b10Tok = freshBearer('b10');
      const b10Grant = makeGrant(b10Tok, { allowed_tools: ['get_stats', 'put_page', 'get_page'], read_only: false, allowed_source_ids: ['default'] });
      const b10Store = createInMemoryScopedGrantStore([b10Grant]);
      expect(filterToolsForScopedGrant(operations, b10Grant)).toEqual([]);
      for (const [op, args] of [
        ['get_stats', {}],
        ['put_page', { slug: 'botanical/hack', content: '# hack', request_id: '00000000-0000-4000-8000-000000000001' }],
        ['get_page', { slug: 'botanical/oak', source_id: 'default' }],
      ] as const) {
        const res = await dispatchToolCall(engine, op, args as Record<string, unknown>, {
          remote: true, transport: 'http', sourceId: 'default',
          scopedGrant: { request: { headers: { authorization: `Bearer ${b10Tok}` }, url: '/mcp' }, grantStore: b10Store },
        });
        expect(res.isError).toBe(true);
        expect(parseJsonBody(res).code).toBe('DENIED');
      }

      // B4 + deferred refusal: non-empty AND empty allowed_slug_prefixes MUST fail closed!
      for (const prefixes of [['botanical'], []] as const) {
        const b4Tok = freshBearer('b4');
        const b4Grant = makeGrant(b4Tok, { allowed_tools: ['find_orphans', 'get_page', 'fetch'], allowed_source_ids: ['default'], allowed_slug_prefixes: prefixes });
        const b4Store = createInMemoryScopedGrantStore([b4Grant]);
        expect(filterToolsForScopedGrant(operations, b4Grant)).toEqual([]);
        const res = await dispatchToolCall(engine, 'find_orphans', { source_id: 'default' }, {
          remote: true, transport: 'http', sourceId: 'default',
          scopedGrant: { request: { headers: { authorization: `Bearer ${b4Tok}` }, url: '/mcp' }, grantStore: b4Store },
        });
        expect(res.isError).toBe(true);
        expect(parseJsonBody(res).code).toBe('DENIED');
        expect(res.content[0]!.text).not.toContain('secret/vault');
      }

      // B1/B3 deferred refusal: v1 host & brain-resident skill catalogs fail closed under scoped grants!
      const v1Tok = freshBearer('v1cat');
      const v1Grant = makeGrant(v1Tok, { allowed_tools: ['list_skills', 'get_skill', 'list_brain_skillpack', 'resolve_skills'], allowed_source_ids: ['default', 'team-a'] });
      const v1Store = createInMemoryScopedGrantStore([v1Grant]);
      const v1Opts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${v1Tok}` }, url: '/mcp' }, grantStore: v1Store },
      };
      for (const [op, args] of [
        ['list_skills', {}],
        ['list_skills', { schema_version: 1 }],
        ['get_skill', { name: 'deploy' }],
        ['get_skill', { schema_version: 1, name: 'deploy' }],
        ['get_skill', { source_id: 'team-a', name: 'priv-skill' }],
        ['list_brain_skillpack', {}],
        ['resolve_skills', { query: 'deploy', schema_version: 1 }],
      ] as const) {
        const res = await dispatchToolCall(engine, op, args as Record<string, unknown>, v1Opts);
        expect(res.isError).toBe(true);
        expect(parseJsonBody(res).code).toBe('DENIED');
      }
      // Grant containing host: entry in allowed_skill_ids is also rejected fail-closed.
      const hostTok = freshBearer('hostid');
      const hostGrant = makeGrant(hostTok, { allowed_tools: ['list_skills'], allowed_source_ids: ['default'], allowed_skill_ids: ['host:deploy'] });
      const hostStore = createInMemoryScopedGrantStore([hostGrant]);
      const hostRes = await dispatchToolCall(engine, 'list_skills', { schema_version: 2 }, {
        remote: true, transport: 'http', sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${hostTok}` }, url: '/mcp' }, grantStore: hostStore },
      });
      expect(hostRes.isError).toBe(true);
      expect(parseJsonBody(hostRes).code).toBe('DENIED');

      // B11: DB-first Step 4 resolves live owner_only / archived sources AND target page membership BEFORE Step 5 and BEFORE budget.consumeRead!
      const b11Tok = freshBearer('b11');
      const b11Grant = makeGrant(b11Tok, { allowed_tools: ['get_page'], allowed_source_ids: ['owner-only-b11'], allow_owner_only: false, max_reads: 1 });
      const b11Store = createInMemoryScopedGrantStore([b11Grant]);
      const b11Budget = new ScopedAttemptBudget();
      const b11Opts = {
        remote: true, transport: 'http' as const, sourceId: 'owner-only-b11',
        scopedGrant: { request: { headers: { authorization: `Bearer ${b11Tok}` }, url: '/mcp' }, grantStore: b11Store, budget: b11Budget, attemptId: 'att-b11' },
      };
      const b11First = parseJsonBody(await dispatchToolCall(engine, 'get_page', { slug: 'x', source_id: 'owner-only-b11', expected_revision: 'wrong' }, b11Opts));
      const b11Second = parseJsonBody(await dispatchToolCall(engine, 'get_page', { slug: 'x', source_id: 'owner-only-b11', expected_revision: 'wrong' }, b11Opts));
      expect(b11First.code).toBe('DENIED');
      expect(b11Second.code).toBe('DENIED');
      expect(b11Budget.readsUsed(`${b11Grant.token_sha256}:att-b11`)).toBe(0);

      // Archived source denial also burns 0 budget.
      const archTok = freshBearer('arch');
      const archGrant = makeGrant(archTok, { allowed_tools: ['get_page'], allowed_source_ids: ['archived-src'], max_reads: 1 });
      const archStore = createInMemoryScopedGrantStore([archGrant]);
      const archBudget = new ScopedAttemptBudget();
      const archRes = parseJsonBody(await dispatchToolCall(engine, 'get_page', { slug: 'x', source_id: 'archived-src' }, {
        remote: true, transport: 'http', sourceId: 'archived-src',
        scopedGrant: { request: { headers: { authorization: `Bearer ${archTok}` }, url: '/mcp' }, grantStore: archStore, budget: archBudget, attemptId: 'att-arch' },
      }));
      expect(archRes.code).toBe('DENIED');
      expect(archBudget.readsUsed(`${archGrant.token_sha256}:att-arch`)).toBe(0);

      // Foreign page, private page, nonexistent page, foreign fetch opaque ID, and foreign entity ALL fail DB-first Step 4 with byte-identical 403 DENIED and 0 budget burned!
      const defTok = freshBearer('def');
      const defGrant = makeGrant(defTok, { allowed_tools: ['get_page', 'fetch', 'entity', 'entity_timeline', 'get_backlinks'], allowed_source_ids: ['default'], max_reads: 1 });
      const defStore = createInMemoryScopedGrantStore([defGrant]);
      const defBudget = new ScopedAttemptBudget();
      const defOpts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-def' },
      };
      const foreignPageRes = await dispatchToolCall(engine, 'get_page', { slug: 'secret/vault', expected_revision: 'rev-x' }, defOpts);
      const missingPageRes = await dispatchToolCall(engine, 'get_page', { slug: 'no/such-page', expected_revision: 'rev-x' }, defOpts);
      const privatePageRes = await dispatchToolCall(engine, 'get_page', { slug: 'private/diary', expected_revision: 'rev-x' }, defOpts);
      const foreignFetchRes = await dispatchToolCall(engine, 'fetch', { id: encodeDeepResearchId('team-a', 'secret/vault'), expected_revision: 'rev-x' }, defOpts);
      const foreignEntityRes = await dispatchToolCall(engine, 'entity', { name: 'Vault Alpha' }, defOpts);
      const foreignTimelineRes = await dispatchToolCall(engine, 'entity_timeline', { slug: 'secret/vault' }, defOpts);
      for (const r of [foreignPageRes, missingPageRes, privatePageRes, foreignFetchRes, foreignEntityRes, foreignTimelineRes]) {
        expect(r.isError).toBe(true);
        expect(parseJsonBody(r).code).toBe('DENIED');
      }
      expect(foreignPageRes.content[0]!.text).toBe(missingPageRes.content[0]!.text);
      expect(foreignPageRes.content[0]!.text).toBe(privatePageRes.content[0]!.text);
      expect(defBudget.readsUsed(`${defGrant.token_sha256}:att-def`)).toBe(0);

      // B6: Authorized fetch with opaque deep-research ID decodes source+slug and validates metadata.revision + text sha256!
      const opaqueOak = encodeDeepResearchId('default', 'botanical/oak');
      const fetchOk = await dispatchToolCall(engine, 'fetch', { id: opaqueOak }, defOpts);
      expect(fetchOk.isError ?? false).toBe(false);
      const fetched = parseJsonBody(fetchOk) as { text: string; metadata: { revision: string; source_id: string } };
      expect(fetched.metadata.source_id).toBe('default');
      expect(typeof fetched.metadata.revision).toBe('string');
      expect(defBudget.readsUsed(`${defGrant.token_sha256}:att-def`)).toBe(1);

      // Verify metadata.revision pinning (match + mismatch) and text expected_sha256 on fresh attempt.
      const fetchPinOpts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-fetch-pin' },
      };
      const fetchWrongRev = await dispatchToolCall(engine, 'fetch', { id: opaqueOak, expected_revision: 'rev-wrong-999' }, fetchPinOpts);
      expect(fetchWrongRev.isError).toBe(true);
      expect(parseJsonBody(fetchWrongRev).code).toBe('REVISION_MISMATCH');

      const fetchRightPin = await dispatchToolCall(engine, 'fetch', {
        id: opaqueOak,
        expected_revision: fetched.metadata.revision,
        expected_sha256: computeExcerptSha256(fetched.text),
      }, fetchPinOpts);
      expect(fetchRightPin.isError ?? false).toBe(false);

      // B12: Non-string Step 5 pinning parameters are rejected fail-closed (never silently bypassed).
      const b12Opts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-b12' },
      };
      for (const badPin of [
        { slug: 'botanical/oak', source_id: 'default', expected_revision: 12345 as unknown },
        { slug: 'botanical/oak', source_id: 'default', expected_sha256: null as unknown },
        { slug: 'botanical/oak', source_id: 'default', expected_lock_sha256: {} as unknown },
        { slug: 'botanical/oak', source_id: 'default', expected_revision: '' },
        { slug: 'botanical/oak', source_id: 'default', expected_sha256: 'not-hex-64' },
      ]) {
        const res = await dispatchToolCall(engine, 'get_page', badPin, b12Opts);
        expect(res.isError).toBe(true);
        expect(['REVISION_MISMATCH', 'DRIFT']).toContain(String(parseJsonBody(res).code));
      }
      expect(defBudget.readsUsed(`${defGrant.token_sha256}:att-b12`)).toBe(0);

      // Live PGLite windowed get_page verifies expected_sha256 against window.text (not literal 'window').
      const winOpts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-win' },
      };
      const winRead = await dispatchToolCall(engine, 'get_page', { slug: 'botanical/oak', source_id: 'default', lines: { from: 1, count: 1 } }, winOpts);
      expect(winRead.isError ?? false).toBe(false);
      const winBody = parseJsonBody(winRead) as { body?: string; window?: { text?: string } };
      expect(winBody.body).toBe('window');
      expect(typeof winBody.window?.text).toBe('string');

      const winOpts2 = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-win-2' },
      };
      const winBadSha = await dispatchToolCall(engine, 'get_page', {
        slug: 'botanical/oak', source_id: 'default', lines: { from: 1, count: 1 },
        expected_sha256: computeExcerptSha256('window'),
      }, winOpts2);
      expect(winBadSha.isError).toBe(true);
      expect(parseJsonBody(winBadSha).code).toBe('DRIFT');

      const winOpts3 = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-win-3' },
      };
      const winGoodSha = await dispatchToolCall(engine, 'get_page', {
        slug: 'botanical/oak', source_id: 'default', lines: { from: 1, count: 1 },
        expected_sha256: computeExcerptSha256(winBody.window!.text!),
      }, winOpts3);
      expect(winGoodSha.isError ?? false).toBe(false);

      // Authorized entity lookup succeeds on live default source.
      const entOpts = {
        remote: true, transport: 'http' as const, sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${defTok}` }, url: '/mcp' }, grantStore: defStore, budget: defBudget, attemptId: 'att-ent' },
      };
      const entOk = await dispatchToolCall(engine, 'entity', { name: 'Oak Tree' }, entOpts);
      expect(entOk.isError ?? false).toBe(false);
    }
  });

  test('Streamable HTTP POST /mcp enforces Cache-Control: no-store, rejects query tokens, caps 256 KiB body, enforces read_only/deferred refusals, logs relay_audit, and leaves unscoped callers untouched', async () => {
    const auditEvents: RelayAuditRecord[] = [];
    const auditSink = createRelayAuditSink({
      maxBatchSize: 1,
      flushIntervalMs: 10,
      writer: { writeBatch(recs) { auditEvents.push(...recs); } },
    });
    const tok = freshBearer('http-ok');
    const badRoTok = freshBearer('http-ro-false');
    const grant = makeGrant(tok, { allowed_tools: ['get_page', 'search', 'put_page', 'get_stats'], allowed_source_ids: ['default'] });
    const badRoGrant = makeGrant(badRoTok, { allowed_tools: ['get_page'], read_only: false, allowed_source_ids: ['default'] });
    const grantStore = createInMemoryScopedGrantStore([grant, badRoGrant]);

    let server: ReturnType<express.Express['listen']> | undefined;
    try {
      await engine.putPage('botanical/pine', { title: 'Pine Guide', type: 'note', compiled_truth: 'Pine tree watering schedule.', timeline: '' }, { sourceId: 'default' });
      const app = express();
      await buildServeHttpApp(app, engine, { port: 0, tokenTtl: 3600, enableDcr: false, scopedGrants: grantStore, relayAudit: auditSink });
      server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const addr = server!.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const parseMcpPayload = (body: string) => {
        const dataLine = body.split('\n').find(l => l.startsWith('data:'));
        return JSON.parse(dataLine ? dataLine.slice(5).trim() : body);
      };

      // 1. Query token rejected with 401 + Cache-Control: no-store
      const qRes = await fetch(`${baseUrl}/mcp?token=${tok}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(qRes.status).toBe(401);
      expect(qRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);

      // 2. read_only: false grant rejected at HTTP pre-auth with 403 DENIED + no-store
      const roRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${badRoTok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      expect(roRes.status).toBe(403);
      expect(roRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      expect((await roRes.json() as { code: string }).code).toBe('DENIED');

      // 3. Oversized >256 KiB HTTP body rejected with 413 PAYLOAD_TOO_LARGE + no-store
      const overRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'x'.repeat(SCOPED_MAX_HTTP_BODY_BYTES + 100) } } }),
      });
      expect(overRes.status).toBe(413);
      expect(overRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);

      // 4. tools/list only advertises allowlisted read-only tools (put_page & get_stats stripped!)
      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      });
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const listed = parseMcpPayload(await listRes.text()) as { result: { tools: { name: string }[] } };
      const toolNames = listed.result.tools.map(t => t.name).sort();
      expect(toolNames).toEqual(['get_page', 'search']);

      // 5. Authorized tools/call get_page succeeds with no-store
      const callOk = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'botanical/pine', source_id: 'default' } } }),
      });
      expect(callOk.status).toBe(200);
      expect(callOk.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const callOkJson = parseMcpPayload(await callOk.text()) as { result: { isError?: boolean; content: { text: string }[] } };
      expect(callOkJson.result.isError ?? false).toBe(false);
      expect(callOkJson.result.content[0]!.text).toContain('Pine tree watering schedule');

      // 6. Disallowed tools/call put_page fails closed with DENIED
      const callDeny = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'put_page', arguments: { slug: 'botanical/x', content: 'x' } } }),
      });
      expect(callDeny.status).toBe(200);
      expect(callDeny.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const callDenyJson = parseMcpPayload(await callDeny.text()) as { result: { isError?: boolean; content: { text: string }[] } };
      expect(callDenyJson.result.isError).toBe(true);
      expect(JSON.parse(callDenyJson.result.content[0]!.text).code).toBe('DENIED');

      // 7. Oversized HTTP response sets Connection: close (red-team#5)
      expect(overRes.headers.get('connection')?.toLowerCase()).toBe('close');

      // 8. Empty scoped POST /mcp body returns sanitized 403 DENIED + audit record (red-team#5)
      const emptyRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: '',
      });
      expect(emptyRes.status).toBe(403);
      expect(emptyRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      expect((await emptyRes.json() as { code: string }).code).toBe('DENIED');

      // 9. Scoped HTTP rejects x-qm-actor, x-qm-audience, and resources/list fail-closed via JSON-RPC DENIED (specialist-batched#7)
      const actorHdrRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}`, 'x-qm-actor': 'member-1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
      });
      expect(actorHdrRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const actorPayload = parseMcpPayload(await actorHdrRes.text()) as { error?: { data?: { code?: string }; message?: string } };
      expect(actorPayload.error?.data?.code ?? actorPayload.error?.message).toContain('DENIED');

      const audHdrRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}`, 'x-qm-audience': 'member-1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
      });
      expect(audHdrRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const audPayload = parseMcpPayload(await audHdrRes.text()) as { error?: { data?: { code?: string }; message?: string } };
      expect(audPayload.error?.data?.code ?? audPayload.error?.message).toContain('DENIED');

      const resourcesRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'resources/list' }),
      });
      expect(resourcesRes.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
      const resourcesPayload = parseMcpPayload(await resourcesRes.text()) as { error?: { data?: { code?: string }; message?: string } };
      expect(resourcesPayload.error?.data?.code ?? resourcesPayload.error?.message).toContain('DENIED');

      // 10. Unscoped missing-auth request falls through to standard OAuth bearer challenge (401 with WWW-Authenticate)
      const unscopedRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      });
      expect(unscopedRes.status).toBe(401);
      expect(unscopedRes.headers.get('www-authenticate')).toContain('Bearer');

      // 11. strictScopedOnly middleware rejects missing/unknown bearer with sanitized 401/403 + no-store (specialist-batched#7)
      const strictApp = express();
      strictApp.post('/strict', createScopedHttpPreAuthMiddleware({ grantStore, auditSink, strictScopedOnly: true }), (_req, res) => { res.json({ ok: true }); });
      const strictSrv = strictApp.listen(0, '127.0.0.1');
      try {
        const sPort = (strictSrv.address() as AddressInfo).port;
        const noAuth = await fetch(`http://127.0.0.1:${sPort}/strict`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(noAuth.status).toBe(401);
        expect(noAuth.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
        expect((await noAuth.json() as { code: string }).code).toBe('UNAUTHORIZED');
        const badAuth = await fetch(`http://127.0.0.1:${sPort}/strict`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer unknown-strict-tok' }, body: '{}' });
        expect(badAuth.status).toBe(401);
        expect(badAuth.headers.get('cache-control')).toBe(CACHE_CONTROL_NO_STORE);
        expect((await badAuth.json() as { code: string }).code).toBe('REVOKED');
      } finally {
        await new Promise<void>(resolve => strictSrv.close(() => resolve()));
      }

      await auditSink.flush();
      expect(auditEvents.length).toBeGreaterThanOrEqual(8);
      expect(auditEvents.some(e => e.tool === 'get_page' && e.outcome === 'allow')).toBe(true);
      expect(auditEvents.some(e => e.tool === 'put_page' && e.outcome === 'deny')).toBe(true);
      expect(auditEvents.some(e => e.tool === 'http/preauth' && e.code === 'DENIED' && e.result_bytes === 0)).toBe(true);
    } finally {
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
      await auditSink.close();
    }
  });

  test('Pass 1 security regressions: remote_private_pages isolation, get_tags/get_links/traverse_graph/get_chunks Step 4, entity names<=50, recall private-fact oracle, sanitized whoami, allow_owner_only rejection, engine access_control check, ambient opts strip, and per-namespace budget isolation', async () => {
    await engine.executeRaw("INSERT INTO sources(id, name) VALUES('src-b', 'Source B') ON CONFLICT (id) DO NOTHING");
    const pubPage = await engine.putPage('public/garden', {
      title: 'Garden Notes', type: 'note',
      compiled_truth: 'Tomatoes need morning sun and weekly compost.', timeline: '',
      frontmatter: { title: 'Garden Notes', type: 'note' },
    }, { sourceId: 'default' });
    await engine.putPage('private/secret-journal', {
      title: 'Private Journal', type: 'note',
      compiled_truth: 'Confidential diary entry with keyword garden.', timeline: '',
      frontmatter: { title: 'Private Journal', type: 'note', visibility: 'private' },
    }, { sourceId: 'default' });
    await engine.putPage('foreign/other-doc', {
      title: 'Other Source Doc', type: 'note',
      compiled_truth: 'Foreign source content.', timeline: '',
      frontmatter: { title: 'Other Source Doc', type: 'note' },
    }, { sourceId: 'src-b' });
    // Insert a world-visibility fact attached to the private entity page (red-team#1)
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug)
       VALUES ('default', 'private/secret-journal', 'World fact referencing private entity', 'fact', 'world', 'manual', 'private/secret-journal')`,
    );

    const tok = freshBearer('sec-regress');
    const budget = new ScopedAttemptBudget(64, 16);
    const grant = makeGrant(tok, {
      allowed_tools: ['get_page', 'get_chunks', 'get_tags', 'get_links', 'traverse_graph', 'list_pages', 'find_pages', 'search_exact', 'resolve_slugs', 'search', 'query', 'entity', 'recall', 'whoami'],
      allowed_source_ids: ['default'],
      max_reads: 20,
    });
    const store = createInMemoryScopedGrantStore([grant], { budget });
    const budgetKey = `${grant.token_sha256}:${grant.grant_id}`;
    const call = (tool: string, args: Record<string, unknown>, extraOpts: Record<string, unknown> = {}) =>
      dispatchToolCall(engine, tool, args, {
        remote: true,
        transport: 'http',
        ...extraOpts,
        scopedGrant: { tokenSha256: grant.token_sha256, grantStore: store, budget },
      });

    // 1. Host-wide remote_private_pages=visible + GBRAIN_REMOTE_PRIVATE_PAGES=1 NEVER expose private pages to scoped grants (specialist-batched#3 + Capy high)
    await engine.setConfig('search.remote_private_pages', 'visible');
    const prevHatch = process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
    process.env.GBRAIN_REMOTE_PRIVATE_PAGES = '1';
    try {
      const listRes = JSON.parse((await call('list_pages', { source_id: 'default' })).content[0]!.text) as { pages?: { slug: string }[] };
      expect((listRes.pages ?? []).map(p => p.slug)).not.toContain('private/secret-journal');
      const findRes = JSON.parse((await call('find_pages', { query: 'secret-journal', source_id: 'default' })).content[0]!.text) as { pages?: { slug: string }[]; matches?: { slug: string }[] };
      expect(JSON.stringify(findRes)).not.toContain('private/secret-journal');
      const exactRes = JSON.parse((await call('search_exact', { query: 'Confidential diary', source_id: 'default' })).content[0]!.text);
      expect(JSON.stringify(exactRes)).not.toContain('Confidential diary');
      const slugsRes = JSON.parse((await call('resolve_slugs', { query: 'secret-journal', source_id: 'default' })).content[0]!.text);
      expect(JSON.stringify(slugsRes)).not.toContain('private/secret-journal');
      const chunksPriv = await call('get_chunks', { slug: 'private/secret-journal' });
      expect(chunksPriv.isError).toBe(true);
      expect(JSON.parse(chunksPriv.content[0]!.text).code).toBe('DENIED');
    } finally {
      if (prevHatch === undefined) delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
      else process.env.GBRAIN_REMOTE_PRIVATE_PAGES = prevHatch;
      await engine.setConfig('search.remote_private_pages', 'hidden');
    }

    // 2. get_tags, get_links, traverse_graph, get_chunks enforce Step 4 DB checks (0 budget burned on foreign/private; 409 on stale revision) (specialist-batched#2)
    const usedBefore = budget.readsUsed(budgetKey);
    for (const opName of ['get_tags', 'get_links', 'traverse_graph', 'get_chunks'] as const) {
      const foreignDeny = await call(opName, { slug: 'foreign/other-doc', expected_revision: 'stale-rev' });
      expect(foreignDeny.isError).toBe(true);
      expect(JSON.parse(foreignDeny.content[0]!.text).code).toBe('DENIED');
      const privDeny = await call(opName, { slug: 'private/secret-journal', expected_revision: 'stale-rev' });
      expect(privDeny.isError).toBe(true);
      expect(JSON.parse(privDeny.content[0]!.text).code).toBe('DENIED');
      const staleAuthorized = await call(opName, { slug: 'public/garden', expected_revision: 'definitely-stale' });
      expect(staleAuthorized.isError).toBe(true);
      expect(JSON.parse(staleAuthorized.content[0]!.text).code).toBe('REVISION_MISMATCH');
    }
    expect(budget.readsUsed(budgetKey)).toBe(usedBefore);
    const snap = await engine.readPageSnapshot('public/garden', { sourceIds: ['default'], excludePrivate: true });
    expect(snap).not.toBeNull();
    const okTags = await call('get_tags', { slug: 'public/garden', expected_revision: snap!.revision });
    expect(okTags.isError ?? false).toBe(false);
    expect(pubPage.slug).toBe('public/garden');

    // 3. entity caps params.names <= 50 before querying (0 budget burned) (specialist-batched#4)
    const usedBeforeEntity = budget.readsUsed(budgetKey);
    const tooManyNames = await call('entity', { names: Array.from({ length: 51 }, (_, i) => `n-${i}`) });
    expect(tooManyNames.isError).toBe(true);
    expect(JSON.parse(tooManyNames.content[0]!.text).code).toBe('DENIED');
    expect(budget.readsUsed(budgetKey)).toBe(usedBeforeEntity);

    // 4. recall on private entity with a world fact fails Step 4 with 403 DENIED and 0 budget burned (red-team#1)
    const usedBeforeRecall = budget.readsUsed(budgetKey);
    const privRecall = await call('recall', { entity: 'private/secret-journal', expected_revision: 'stale' });
    expect(privRecall.isError).toBe(true);
    expect(JSON.parse(privRecall.content[0]!.text).code).toBe('DENIED');
    expect(budget.readsUsed(budgetKey)).toBe(usedBeforeRecall);

    // 5. Scoped whoami returns ONLY sanitized scoped contract (no readiness/shared/grant_diagnosis/write_source) (red-team#3)
    const whoamiRes = await call('whoami', {});
    expect(whoamiRes.isError ?? false).toBe(false);
    const whoamiJson = JSON.parse(whoamiRes.content[0]!.text) as Record<string, unknown>;
    expect(whoamiJson.transport).toBe('scoped');
    expect(whoamiJson.namespace_id).toBe(grant.namespace_id);
    expect(whoamiJson.write_source).toBeNull();
    expect(whoamiJson.read_only).toBe(true);
    expect(whoamiJson.readiness).toBeUndefined();
    expect(whoamiJson.shared).toBeUndefined();
    expect(whoamiJson.grant_diagnosis).toBeUndefined();
    expect(whoamiJson.access).toBeUndefined();

    // 6. allow_owner_only: true fails closed in validateScopedGrantPolicy (specialist-batched#6)
    const ownerTok = freshBearer('owner-only-grant');
    const ownerGrant = makeGrant(ownerTok, { allow_owner_only: true });
    expect(validateScopedGrantPolicy(ownerGrant)).toBe(false);

    // 7. Ambient opts.actor / onBehalfOf / room are stripped on programmatic scoped dispatch (red-team#4)
    const strippedOk = await call('get_page', { slug: 'public/garden' }, {
      actor: { header: 'spoofed-actor' },
      onBehalfOf: 'member:owner',
      room: 'room-1',
    });
    expect(strippedOk.isError ?? false).toBe(false);

    // 8. Engine without access_control returns sanitized 403 DENIED before Step 4 / budget (red-team#4)
    const noAcEngine = Object.assign(Object.create(engine), { capabilities: new Set<string>() });
    const usedBeforeNoAc = budget.readsUsed(budgetKey);
    const noAcRes = await dispatchToolCall(noAcEngine, 'get_page', { slug: 'public/garden' }, {
      remote: true,
      transport: 'http',
      scopedGrant: { tokenSha256: grant.token_sha256, grantStore: store, budget },
    });
    expect(noAcRes.isError).toBe(true);
    expect(JSON.parse(noAcRes.content[0]!.text).code).toBe('DENIED');
    expect(budget.readsUsed(budgetKey)).toBe(usedBeforeNoAc);

    // 9. Per-namespace budget isolation + revocation eviction (red-team#6)
    const isoBudget = new ScopedAttemptBudget(32, 8);
    for (let i = 0; i < 8; i++) {
      expect(isoBudget.consumeRead(`noisy:${i}`, 1, { namespaceId: 'ns-noisy', grantId: `g-${i}` })).toBe(true);
    }
    expect(isoBudget.consumeRead('noisy:overflow', 1, { namespaceId: 'ns-noisy', grantId: 'g-overflow' })).toBe(false);
    // Unrelated namespace is NOT starved by ns-noisy!
    expect(isoBudget.consumeRead('clean:0', 1, { namespaceId: 'ns-clean', grantId: 'g-clean' })).toBe(true);
    // Revoking g-0 frees slot for ns-noisy
    expect(isoBudget.evictGrant('g-0')).toBe(1);
    expect(isoBudget.consumeRead('noisy:recovered', 1, { namespaceId: 'ns-noisy', grantId: 'g-rec' })).toBe(true);
  });
});
