import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { resolveExcludePrivatePages, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { encodeDeepResearchId } from '../src/core/deep-research-id.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import {
  computeExcerptSha256,
  createRelayAuditSink,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { sendClosedScopedHttpError } from '../src/mcp/scope-http-helpers.ts';
import {
  CACHE_CONTROL_NO_STORE,
  createInMemoryScopedGrantStore,
  createScopedHttpPreAuthMiddleware,
  enforceScopedToolCall,
  extractHeaderBearerToken,
  filterToolsForScopedGrant,
  generateOpaqueId128,
  hashBearerToken,
  isOpaqueId128,
  isToolAllowedByScopedGrant,
  resolveScopedCap,
  SCOPED_ALLOWED_READ_OPS,
  type ScopedCapabilityGrant,
  type ScopedGrantContext,
  validateScopedGrantPolicy,
} from '../src/mcp/scope-middleware.ts';

function parseToolJson(res: ToolResult): Record<string, unknown> {
  return JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown>;
}

function makeGrant(overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  const token = `tok-${generateOpaqueId128()}`;
  return {
    grant_id: generateOpaqueId128(),
    token_sha256: hashBearerToken(token),
    namespace_id: generateOpaqueId128(),
    agent_id: 'worker-qa-01',
    worker_id: 'worker-qa-01',
    run_id: 'run-synth-001',
    assignment_id: 'asgn-001',
    question_id: 'q-001',
    allowed_tools: ['search', 'query', 'get_page', 'fetch'],
    allowed_source_ids: ['src-a'],
    read_only: true,
    expires_at_ms: Date.now() + 300_000,
    max_reads: 20,
    ...overrides,
  };
}

describe('Level 1 4-tool allowlist, grant policy, and store invariants', () => {
  test('SCOPED_ALLOWED_READ_OPS is strictly the 4 core read-only brain tools', () => {
    expect([...SCOPED_ALLOWED_READ_OPS].sort()).toEqual(['fetch', 'get_page', 'query', 'search']);
    expect(isOpaqueId128(generateOpaqueId128())).toBe(true);
    expect(isOpaqueId128('not-hex')).toBe(false);

    const grant = makeGrant({
      allowed_tools: [
        'search', 'query', 'get_page', 'fetch',
        'resolve_skills', 'list_skills', 'get_skill', 'get_skill_asset',
        'put_page', 'delete_page', 'remember', 'list_pages', 'find_pages', 'relay_audit',
      ],
    });
    const filtered = filterToolsForScopedGrant(OPERATION_MANIFEST, grant).map(op => op.name).sort();
    expect(filtered).toEqual(['fetch', 'get_page', 'query', 'search']);

    for (const forbidden of [
      'resolve_skills', 'list_skills', 'get_skill', 'get_skill_asset',
      'put_page', 'delete_page', 'remember', 'list_pages', 'find_pages', 'entity', 'relay_audit',
    ]) {
      expect(isToolAllowedByScopedGrant(forbidden, grant)).toBe(false);
    }
  });

  test('deferred or invalid grant policies fail closed', () => {
    expect(validateScopedGrantPolicy(makeGrant())).toBe(true);
    expect(validateScopedGrantPolicy(makeGrant({ read_only: false }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ allow_owner_only: true }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ allowed_slug_prefixes: ['ops/'] }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ allowed_slug_prefixes: [] }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ grant_id: '' }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ run_id: '   ' }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ worker_id: '' }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ source_id: '__all__', allowed_source_ids: undefined }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ source_id: undefined, allowed_source_ids: [] }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant({ source_id: undefined, allowed_source_ids: undefined }))).toBe(false);

    expect(resolveScopedCap(Number.NaN, 5000)).toBe(0);
    expect(resolveScopedCap(0, 5000)).toBe(0);
    expect(resolveScopedCap(-10, 5000)).toBe(0);
    expect(resolveScopedCap(Number.POSITIVE_INFINITY, 5000)).toBe(5000);
    expect(resolveScopedCap(undefined, 5000)).toBe(5000);
    expect(resolveScopedCap(1500, 5000)).toBe(1500);
  });

  test('query-string bearer tokens fail closed with 401 UNAUTHORIZED + Cache-Control: no-store', () => {
    for (const url of ['/mcp?token=secret', '/mcp?access_token=abc', '/mcp?api_key=xyz', '/mcp?authorization=Bearer+x']) {
      const res = extractHeaderBearerToken({
        url,
        headers: { authorization: 'Bearer valid-header-token' },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('UNAUTHORIZED');
        expect(res.error.http_status).toBe(401);
        expect(res.headers['Cache-Control']).toBe(CACHE_CONTROL_NO_STORE);
      }
    }
  });

  test('P2-2: sibling grant revocation never evicts another grant budget in the same namespace', async () => {
    const store = createInMemoryScopedGrantStore();
    const ns = generateOpaqueId128();
    const shaA = hashBearerToken(`tok-a-${generateOpaqueId128()}`);
    const shaB = hashBearerToken(`tok-b-${generateOpaqueId128()}`);
    store.put(makeGrant({ grant_id: 'g-a', token_sha256: shaA, namespace_id: ns, max_reads: 1 }));
    store.put(makeGrant({ grant_id: 'g-b', token_sha256: shaB, namespace_id: ns, max_reads: 1 }));

    const ctxA: ScopedGrantContext = { tokenSha256: shaA, grantStore: store };
    const ctxB: ScopedGrantContext = { tokenSha256: shaB, grantStore: store };
    const okExec = async (): Promise<ToolResult> => ({ content: [{ type: 'text', text: '{"results":[]}' }] });

    const r1 = await enforceScopedToolCall('search', { query: 'x' }, ctxA, okExec);
    expect(r1.isError).toBeUndefined();
    const r2 = await enforceScopedToolCall('search', { query: 'x' }, ctxA, okExec);
    expect(parseToolJson(r2).code).toBe('BUDGET_EXCEEDED');

    store.revoke('g-b');
    const rB = await enforceScopedToolCall('search', { query: 'x' }, ctxB, okExec);
    expect(parseToolJson(rB).code).toBe('REVOKED');
    const r3 = await enforceScopedToolCall('search', { query: 'x' }, ctxA, okExec);
    expect(parseToolJson(r3).code).toBe('BUDGET_EXCEEDED');
  });

  test('P2-R2-3 & Sequence C: monotonic revocation floor, rotation eviction, and stale put safety', async () => {
    let clock = 1000;
    const store = createInMemoryScopedGrantStore([], { now: () => clock });
    const sha1 = hashBearerToken('tok-rot-1');
    const grantId = generateOpaqueId128();
    const base = makeGrant({ grant_id: grantId, token_sha256: sha1, expires_at_ms: 100_000, max_reads: 2 });

    store.put(base);
    clock = 2000;
    store.revoke(grantId);
    expect(store.lookupByTokenSha256(sha1)?.revoked_at_ms).toBe(2000);
    store.put({ ...base, revoked_at_ms: null });
    expect(store.lookupByTokenSha256(sha1)?.revoked_at_ms).toBe(2000);

    const rotId = generateOpaqueId128();
    const shaOld = hashBearerToken('tok-old');
    const shaNew = hashBearerToken('tok-new');
    store.put(makeGrant({ grant_id: rotId, token_sha256: shaOld, expires_at_ms: 100_000, max_reads: 3 }));
    const okExec = async (): Promise<ToolResult> => ({ content: [{ type: 'text', text: '{"results":[]}' }] });
    await enforceScopedToolCall('search', { query: 'hi' }, { tokenSha256: shaOld, grantStore: store, now: () => clock }, okExec);
    expect(store.budget.readsUsed(`${shaOld}:${rotId}`, clock)).toBe(1);

    clock = 3000;
    store.put(makeGrant({ grant_id: rotId, token_sha256: shaNew, expires_at_ms: 100_000, max_reads: 3 }));
    expect(store.lookupByTokenSha256(shaOld)?.revoked_at_ms).toBe(3000);
    expect(store.budget.readsUsed(`${shaOld}:${rotId}`, clock)).toBe(0);
    expect(store.lookupByTokenSha256(shaNew)?.revoked_at_ms).toBeUndefined();

    // Sequence C: stale revoked put for shaOld under same grant_id must NOT revoke active shaNew
    clock = 4000;
    store.put(makeGrant({ grant_id: rotId, token_sha256: shaOld, expires_at_ms: 100_000, revoked_at_ms: 3000 }));
    expect(store.lookupByTokenSha256(shaNew)?.revoked_at_ms).toBeUndefined();
    const activeRes = await enforceScopedToolCall('search', { query: 'still-live' }, { tokenSha256: shaNew, grantStore: store, now: () => clock }, okExec);
    expect(activeRes.isError).toBeUndefined();
  });
});

describe('Real PGLite DB isolation, Step 3-5 pre-budget enforcement, and GSKI-323 audit receipts', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const s of ['src-a', 'src-b']) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
    }

    await engine.putPage('ops/canary', {
      type: 'note',
      title: 'Canary Note',
      compiled_truth: '## Overview\nLevel 1 canary fact alpha-7721.\nSecond line for window tests.',
      timeline: '',
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/private-secret', {
      type: 'note',
      title: 'Private Secret',
      compiled_truth: 'Top secret private body.',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/quarantined-note', {
      type: 'note',
      title: 'Quarantined Note',
      compiled_truth: 'Quarantined content.',
      timeline: '',
      frontmatter: { quarantine: true },
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/rederive-note', {
      type: 'note',
      title: 'Rederive Note',
      compiled_truth: 'Stale derived content.',
      timeline: '',
    }, { sourceId: 'src-a' });
    await engine.executeRaw("INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, source_id, 'input_lowered' FROM pages WHERE slug = 'ops/rederive-note'");

    await engine.putPage('ops/deleted-note', {
      type: 'note',
      title: 'Deleted Note',
      compiled_truth: 'Soon deleted.',
      timeline: '',
    }, { sourceId: 'src-a' });
    await engine.softDeletePage('ops/deleted-note', { sourceId: 'src-a' });

    await engine.putPage('ops/other-source-secret', {
      type: 'note',
      title: 'Other Source',
      compiled_truth: 'Cross-source secret beta-9912.',
      timeline: '',
    }, { sourceId: 'src-b' });

    await engine.putPage('ops/fuzzy-unique-pub', {
      type: 'note',
      title: 'Fuzzy Public',
      compiled_truth: 'Unique visible fuzzy page.',
      timeline: '',
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/fuzzy-unique-priv', {
      type: 'note',
      title: 'Fuzzy Private',
      compiled_truth: 'Hidden private sibling.',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/fuzzy-unique-quar', {
      type: 'note',
      title: 'Fuzzy Quarantined',
      compiled_truth: 'Hidden quarantined sibling.',
      timeline: '',
      frontmatter: { quarantine: true },
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/fuzzy-unique-other', {
      type: 'note',
      title: 'Fuzzy Other Src',
      compiled_truth: 'Hidden other-source sibling.',
      timeline: '',
    }, { sourceId: 'src-b' });
  }, 60_000);

  afterAll(async () => {
    await engine?.disconnect();
  });

  test('P2-8 & zero-oracle: private, quarantined, rederive, deleted, cross-source, and removed skill tools all return identical 403 DENIED at 0 budget', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 5 });
    store.put(grant);
    const budgetKey = `${sha}:${grant.grant_id}`;

    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store };
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_page', { slug: 'ops/private-secret' }],
      ['get_page', { slug: 'ops/quarantined-note' }],
      ['get_page', { slug: 'ops/rederive-note' }],
      ['get_page', { slug: 'ops/deleted-note' }],
      ['get_page', { slug: 'ops/other-source-secret' }],
      ['get_page', { slug: 'ops/does-not-exist' }],
      ['get_page', { slug: ['ops/canary'] }],
      ['get_page', { slug: ['ops/*'], grep: 'canary' }],
      ['get_page', { slug: 'ops/*' }],
      ['get_page', { slug: 'ops/private-*' }],
      ['get_page', { slug: 'ops/private-secret', expected_sha256: '0'.repeat(64) }],
      ['fetch', { id: encodeDeepResearchId('src-a', 'ops/private-secret') }],
      ['fetch', { id: encodeDeepResearchId('src-a', 'ops/quarantined-note') }],
      ['fetch', { id: encodeDeepResearchId('src-b', 'ops/other-source-secret') }],
      ['resolve_skills', { task: 'deploy' }],
      ['list_skills', {}],
      ['get_skill', { name: 'alpha' }],
      ['get_skill_asset', { name: 'alpha', path: 'a.txt' }],
      ['put_page', { slug: 'ops/hack', compiled_truth: 'nope' }],
    ];

    for (const [tool, params] of calls) {
      const res = await dispatchToolCall(engine, tool, params, { remote: true, scopedGrant });
      expect(res.isError).toBe(true);
      expect(parseToolJson(res)).toEqual({
        error: 'DENIED',
        code: 'DENIED',
        http_status: 403,
        message: 'Access denied.',
        side_effects: 'none',
      });
    }
    expect(store.budget.readsUsed(budgetKey)).toBe(0);
  });

  test('P2-R2-2: Step 3 surface confinement rejects off-surface params pre-budget and intersects opts vs scopedGrant surface', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 5 });
    store.put(grant);
    const budgetKey = `${sha}:${grant.grant_id}`;

    const coreGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store, surface: 'core' };
    for (const [tool, params] of [
      ['get_page', { slug: 'ops/canary', content_only: true }],
      ['get_page', { slug: 'ops/canary', fuzzy: true }],
      ['get_page', { slug: 'ops/canary', include_timeline_entries: true }],
      ['get_page', { slug: 'ops/canary', min_trust: 'verified' }],
      ['search', { query: 'canary', where: { type: 'note' } }],
      ['query', { query: 'canary', detail: 'full' }],
      ['fetch', { id: encodeDeepResearchId('src-a', 'ops/canary') }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await dispatchToolCall(engine, tool, params, { remote: true, surface: 'full', scopedGrant: coreGrant });
      expect(res.isError).toBe(true);
      expect(parseToolJson(res).code).toBe('DENIED');
    }
    expect(store.budget.readsUsed(budgetKey)).toBe(0);

    const allowedCore = await dispatchToolCall(
      engine,
      'get_page',
      { slug: 'ops/canary', lines: { from: 1, count: 1 } },
      { remote: true, surface: 'core', scopedGrant: coreGrant },
    );
    expect(allowedCore.isError).toBeUndefined();
    expect(store.budget.readsUsed(budgetKey)).toBe(1);
  });

  test('P2-R2-4: real DB get_page & fetch verify expected_sha256 pre-budget (0 reads on drift, succeeds on match incl. lines window)', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 10 });
    store.put(grant);
    const budgetKey = `${sha}:${grant.grant_id}`;
    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store };

    const badHash = 'f'.repeat(64);
    const gpDrift = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', expected_sha256: badHash }, { remote: true, scopedGrant });
    expect(gpDrift.isError).toBe(true);
    expect(parseToolJson(gpDrift).code).toBe('DRIFT');
    expect(store.budget.readsUsed(budgetKey)).toBe(0);

    const fetchId = encodeDeepResearchId('src-a', 'ops/canary');
    const fetchDrift = await dispatchToolCall(engine, 'fetch', { id: fetchId, expected_sha256: badHash }, { remote: true, scopedGrant });
    expect(fetchDrift.isError).toBe(true);
    expect(parseToolJson(fetchDrift).code).toBe('DRIFT');
    expect(store.budget.readsUsed(budgetKey)).toBe(0);

    const revMismatch = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', expected_revision: 'wrong-rev' }, { remote: true, scopedGrant });
    expect(revMismatch.isError).toBe(true);
    expect(parseToolJson(revMismatch).code).toBe('REVISION_MISMATCH');
    expect(store.budget.readsUsed(budgetKey)).toBe(0);

    const plain = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant });
    expect(plain.isError).toBeUndefined();
    const expectedSha = computeExcerptSha256(String(parseToolJson(plain).compiled_truth ?? ''));

    const gpOk = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', expected_sha256: expectedSha }, { remote: true, scopedGrant });
    expect(gpOk.isError).toBeUndefined();

    // Windowed get_page validates expected_sha256 against the returned window.text excerpt
    const plainWin = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', lines: { from: 1, count: 1 } }, { remote: true, scopedGrant });
    expect(plainWin.isError).toBeUndefined();
    const winText = ((parseToolJson(plainWin).window as { text?: string })?.text) ?? '';
    const winSha = computeExcerptSha256(winText);
    const gpWindowOk = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', lines: { from: 1, count: 1 }, expected_sha256: winSha }, { remote: true, scopedGrant });
    expect(gpWindowOk.isError).toBeUndefined();

    // fetch validates expected_sha256 against its projected text pre-budget
    const plainFetch = await dispatchToolCall(engine, 'fetch', { id: fetchId }, { remote: true, scopedGrant });
    expect(plainFetch.isError).toBeUndefined();
    const fetchSha = computeExcerptSha256(String(parseToolJson(plainFetch).text ?? ''));
    const fetchOk = await dispatchToolCall(engine, 'fetch', { id: fetchId, expected_sha256: fetchSha }, { remote: true, scopedGrant });
    expect(fetchOk.isError).toBeUndefined();
  });

  test('NOTE-FUZZY: fuzzy get_page resolves uniquely when private, quarantined, and out-of-scope siblings exist', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 5 }));
    const res = await dispatchToolCall(
      engine,
      'get_page',
      { slug: 'fuzzy-unique', fuzzy: true },
      { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } },
    );
    expect(res.isError).toBeUndefined();
    expect(parseToolJson(res).slug).toBe('ops/fuzzy-unique-pub');
  });

  test('GSKI-323: server-side audit receipts bind run_id/assignment_id/question_id/worker_id across all 4 allowed tools', async () => {
    const records: RelayAuditRecord[] = [];
    const sink = createRelayAuditSink({
      writer: { writeBatch(batch) { records.push(...batch); } },
      maxBatchSize: 1,
      flushIntervalMs: 10,
    });
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({
      token_sha256: sha,
      allowed_source_ids: ['src-a'],
      run_id: 'run-level1-42',
      assignment_id: 'asgn-42',
      question_id: 'q-42',
      worker_id: 'worker-42',
      max_reads: 10,
    }));
    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store, auditSink: sink };

    expect((await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant })).isError).toBeUndefined();
    expect((await dispatchToolCall(engine, 'fetch', { id: encodeDeepResearchId('src-a', 'ops/canary') }, { remote: true, scopedGrant })).isError).toBeUndefined();
    expect((await dispatchToolCall(engine, 'search', { query: 'alpha-7721' }, { remote: true, scopedGrant })).isError).toBeUndefined();
    expect((await dispatchToolCall(engine, 'query', { query: 'alpha-7721' }, { remote: true, scopedGrant })).isError).toBeUndefined();
    expect((await dispatchToolCall(engine, 'get_page', { slug: 'ops/private-secret' }, { remote: true, scopedGrant })).isError).toBe(true);

    await sink.close();
    expect(records).toHaveLength(5);

    for (let i = 0; i < 4; i++) {
      const rec = records[i]!;
      expect(rec.ok).toBe(true);
      expect(rec.status).toBe(200);
      expect(rec.run_id).toBe('run-level1-42');
      expect(rec.assignment_id).toBe('asgn-42');
      expect(rec.question_id).toBe('q-42');
      expect(rec.worker_id).toBe('worker-42');
      expect(rec.byte_length).toBeGreaterThan(0);
      expect(SCOPED_ALLOWED_READ_OPS.has(rec.tool)).toBe(true);
      expect(typeof rec.ts_ms).toBe('number');
    }
    expect(records[0]!.gbrain_slug).toBe('ops/canary');
    expect(records[0]!.gbrain_lookup_key).toBe('ops/canary');
    expect(records[1]!.gbrain_slug).toBe('ops/canary');
    expect(records[4]!.ok).toBe(false);
    expect(records[4]!.status).toBe(403);
    expect(records[4]!.gbrain_slug).toBeUndefined();
  });

  test('max_result_bytes cap rejects oversized responses with 413 PAYLOAD_TOO_LARGE and zero caps burn 0 budget', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_result_bytes: 32 }));
    const res = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
    expect(res.isError).toBe(true);
    expect(parseToolJson(res).code).toBe('PAYLOAD_TOO_LARGE');

    // Zero read_timeout_ms or max_result_bytes fails BEFORE budget.consumeRead (0 reads burned)
    const shaZero = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const gZero = makeGrant({ token_sha256: shaZero, allowed_source_ids: ['src-a'], read_timeout_ms: 0, max_reads: 5 });
    store.put(gZero);
    const resZeroTo = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant: { tokenSha256: shaZero, grantStore: store } });
    expect(parseToolJson(resZeroTo).code).toBe('TIMEOUT');
    expect(store.budget.readsUsed(`${shaZero}:${gZero.grant_id}`)).toBe(0);

    const shaZeroBytes = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const gZeroBytes = makeGrant({ token_sha256: shaZeroBytes, allowed_source_ids: ['src-a'], max_result_bytes: 0, max_reads: 5 });
    store.put(gZeroBytes);
    const resZeroBytes = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant: { tokenSha256: shaZeroBytes, grantStore: store } });
    expect(parseToolJson(resZeroBytes).code).toBe('PAYLOAD_TOO_LARGE');
    expect(store.budget.readsUsed(`${shaZeroBytes}:${gZeroBytes.grant_id}`)).toBe(0);
  });

  test('section and grep get_page modes cannot bypass expected_sha256 with literal discriminator hashes', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 10 }));
    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store };

    const secPlain = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', section: 'Overview' }, { remote: true, scopedGrant });
    expect(secPlain.isError).toBeUndefined();
    const secText = ((parseToolJson(secPlain).section as { text?: string })?.text) ?? '';
    expect(secText).toContain('alpha-7721');

    // Literal sha256("section") MUST fail closed 409 DRIFT
    const secBypass = await dispatchToolCall(
      engine,
      'get_page',
      { slug: 'ops/canary', section: 'Overview', expected_sha256: computeExcerptSha256('section') },
      { remote: true, scopedGrant },
    );
    expect(secBypass.isError).toBe(true);
    expect(parseToolJson(secBypass).code).toBe('DRIFT');

    // Valid sha256(section.text) MUST pass
    const secOk = await dispatchToolCall(
      engine,
      'get_page',
      { slug: 'ops/canary', section: 'Overview', expected_sha256: computeExcerptSha256(secText) },
      { remote: true, scopedGrant },
    );
    expect(secOk.isError).toBeUndefined();

    // Literal sha256("grep") MUST fail closed 409 DRIFT
    const grepBypass = await dispatchToolCall(
      engine,
      'get_page',
      { slug: 'ops/canary', grep: 'alpha-7721', expected_sha256: computeExcerptSha256('grep') },
      { remote: true, scopedGrant },
    );
    expect(grepBypass.isError).toBe(true);
    expect(parseToolJson(grepBypass).code).toBe('DRIFT');
  });

  test('scoped search and query exclude private, quarantined, deleted, and cross-source pages even with remote_private_pages=visible', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 20 }));
    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store };

    await engine.setConfig('search.remote_private_pages', 'visible');
    try {
      for (const tool of ['search', 'query'] as const) {
        for (const q of ['Top secret private body', 'Quarantined content', 'Soon deleted', 'beta-9912']) {
          const res = await dispatchToolCall(engine, tool, { query: q }, { remote: true, scopedGrant });
          expect(res.isError).toBeUndefined();
          const txt = res.content[0]?.text ?? '';
          expect(txt).not.toContain('private-secret');
          expect(txt).not.toContain('quarantined-note');
          expect(txt).not.toContain('deleted-note');
          expect(txt).not.toContain('other-source-secret');
        }
      }
    } finally {
      await engine.setConfig('search.remote_private_pages', 'hidden');
    }
  });

  test('scoped grant targeting only archived or owner_only sources fails closed 403 DENIED at 0 budget', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('src-arch', 'src-arch', true) ON CONFLICT (id) DO NOTHING");
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('src-owner', 'src-owner', '{\"owner_only\":true}'::jsonb) ON CONFLICT (id) DO NOTHING");
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-arch', 'src-owner'], max_reads: 5 });
    store.put(grant);
    const res = await dispatchToolCall(engine, 'search', { query: 'anything' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
    expect(res.isError).toBe(true);
    expect(parseToolJson(res).code).toBe('DENIED');
    expect(store.budget.readsUsed(`${sha}:${grant.grant_id}`)).toBe(0);
  });

  test('dispatchToolCall forces remote capability refusal when scopedGrant is set even with remote: false', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 5 });
    store.put(grant);
    const fakeNoAccessEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
      capabilities: new Set<string>(),
    });
    const res = await dispatchToolCall(fakeNoAccessEngine, 'search', { query: 'canary' }, { remote: false, scopedGrant: { tokenSha256: sha, grantStore: store } });
    expect(res.isError).toBe(true);
    expect(parseToolJson(res).code).toBe('DENIED');
    expect(store.budget.readsUsed(`${sha}:${grant.grant_id}`)).toBe(0);
  });

  test('p2/red-team#1 & strictScopedPrivacy: refreshes honor_aliases before Step 4 under GBRAIN_REMOTE_PRIVATE_PAGES=1 and warm cache without altering non-scoped callers', async () => {
    await engine.putPage('ops/alias-priv-rt1', {
      type: 'note',
      title: 'Alias Private',
      compiled_truth: 'Alias-private secret body.',
      timeline: '',
      frontmatter: { access: 'confidential' },
    }, { sourceId: 'src-a' });
    const prevRelax = await engine.getConfig('search.remote_private_pages');
    try {
      await engine.setConfig('visibility.honor_aliases', 'false');
      await resolveExcludePrivatePages(engine, true);
      await engine.setConfig('visibility.honor_aliases', 'true');

      const store = createInMemoryScopedGrantStore();
      const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
      const grant = makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 10 });
      store.put(grant);
      const budgetKey = `${sha}:${grant.grant_id}`;

      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
        const rEnv = await dispatchToolCall(engine, 'get_page', { slug: 'ops/alias-priv-rt1', expected_revision: 'wrong-rev' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
        expect(rEnv.isError).toBe(true);
        expect(parseToolJson(rEnv).code).toBe('DENIED');
      });

      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: undefined }, async () => {
        const rWarm = await dispatchToolCall(engine, 'get_page', { slug: 'ops/alias-priv-rt1', expected_revision: 'wrong-rev' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
        expect(rWarm.isError).toBe(true);
        expect(parseToolJson(rWarm).code).toBe('DENIED');
        expect(store.budget.readsUsed(budgetKey)).toBe(0);
      });

      // Non-scoped privacyRelaxed=false caller is NOT forced through strictScopedPrivacy (preserves pre-PR path & avoids extra honor_aliases query)
      await engine.setConfig('search.remote_private_pages', 'visible');
      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
        const nonScopedStrict = await withCallerAccess({ hidePrivate: true, owner: true, remotePolicy: { privacyRelaxed: false, restricted: false } }, () => resolveExcludePrivatePages(engine, true));
        const scopedStrict = await withCallerAccess({ hidePrivate: true, owner: true, strictScopedPrivacy: true, remotePolicy: { privacyRelaxed: false, restricted: false } }, () => resolveExcludePrivatePages(engine, true));
        expect(nonScopedStrict).toBe(false);
        expect(scopedStrict).toBe(true);
      });
    } finally {
      await engine.setConfig('visibility.honor_aliases', 'true');
      await engine.setConfig('search.remote_private_pages', prevRelax ?? 'hidden');
    }
  });

  test('p2/adversarial-native#1: literal #line= slug checks exact target first, denies quarantined/deleted payloads, and logs served slug in relay_audit', async () => {
    await engine.putPage('ops/anchor-lit-base', {
      type: 'note',
      title: 'Anchor Base',
      compiled_truth: 'Line one\nLine two',
      timeline: '',
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/anchor-lit-base#line=1', {
      type: 'note',
      title: 'Quarantined Literal',
      compiled_truth: 'Quarantined literal body',
      timeline: '',
      frontmatter: { quarantine: true, quarantine_reason: 'test-probe' },
    }, { sourceId: 'src-a' });
    await engine.putPage('ops/anchor-lit-ok#line=1', {
      type: 'note',
      title: 'Eligible Literal',
      compiled_truth: 'Eligible literal body',
      timeline: '',
    }, { sourceId: 'src-a' });

    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 10 }));
    const recs: RelayAuditRecord[] = [];
    const sink = createRelayAuditSink({ writer: { writeBatch(b) { recs.push(...b); } }, maxBatchSize: 1 });
    const scopedGrant: ScopedGrantContext = { tokenSha256: sha, grantStore: store, auditSink: sink };

    const denied = await dispatchToolCall(engine, 'get_page', { slug: 'ops/anchor-lit-base#line=1' }, { remote: true, scopedGrant });
    expect(denied.isError).toBe(true);
    expect(parseToolJson(denied).code).toBe('DENIED');

    const okLit = await dispatchToolCall(engine, 'get_page', { slug: 'ops/anchor-lit-ok#line=1' }, { remote: true, scopedGrant });
    expect(okLit.isError).toBeFalsy();
    await sink.flush();
    const allowRec = recs.find(r => r.outcome === 'allow');
    expect(allowRec?.gbrain_slug).toBe('ops/anchor-lit-ok#line=1');

    // Post-dispatch TOCTOU guard denies quarantined/deleted envelopes on both get_page and fetch
    const toctouFetch = await enforceScopedToolCall(
      'fetch',
      { id: encodeDeepResearchId('src-a', 'ops/canary') },
      { tokenSha256: sha, grantStore: store, engine },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ id: 'x', metadata: { quarantined: { reason: 'raced' } } }) }] }),
    );
    expect(toctouFetch.isError).toBe(true);
    expect(parseToolJson(toctouFetch).code).toBe('DENIED');
    await sink.close();
  });

  test('p2/adversarial-native#2 & p2/targeted#1: inline-to-outline auto transition triggers 409 DRIFT, grep sha256 hashes blocks, and zero-source grants fail closed without engine', async () => {
    const store = createInMemoryScopedGrantStore();
    const sha = hashBearerToken(`tok-${generateOpaqueId128()}`);
    store.put(makeGrant({ token_sha256: sha, allowed_source_ids: ['src-a'], max_reads: 10 }));
    const baseline = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
    const baselineSha = computeExcerptSha256(String(parseToolJson(baseline).compiled_truth ?? ''));

    // Simulated concurrent inline -> outline auto-degradation must return 409 DRIFT
    const drifted = await enforceScopedToolCall(
      'get_page',
      { slug: 'ops/canary', expected_sha256: baselineSha },
      { tokenSha256: sha, grantStore: store, engine },
      async () => ({
        content: [{
          type: 'text',
          text: JSON.stringify({
            slug: 'ops/canary',
            revision: 'rev-drifted-999',
            body: 'outline',
            auto_reason: 'over_inline_bytes',
            window: { text: '# Drifted' },
          }),
        }],
      }),
    );
    expect(drifted.isError).toBe(true);
    expect(parseToolJson(drifted).code).toBe('DRIFT');

    // grep mode hashes returned grep block text
    const grepBase = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', grep: 'alpha-7721' }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
    const grepBlocks = (parseToolJson(grepBase).grep as { blocks: Array<{ text: string }> }).blocks;
    const grepSha = computeExcerptSha256(grepBlocks.map(b => b.text).join('\n'));
    const grepOk = await dispatchToolCall(engine, 'get_page', { slug: 'ops/canary', grep: 'alpha-7721', expected_sha256: grepSha }, { remote: true, scopedGrant: { tokenSha256: sha, grantStore: store } });
    expect(grepOk.isError).toBeFalsy();

    // p2/targeted#1: empty/wildcard source grant fails closed even when ctx.engine is omitted
    const emptyGrant = makeGrant({ source_id: '__all__', allowed_source_ids: undefined });
    store.put(emptyGrant);
    let innerRan = false;
    const emptyRes = await enforceScopedToolCall(
      'search',
      { query: 'canary' },
      { tokenSha256: emptyGrant.token_sha256, grantStore: store },
      async () => { innerRan = true; return { content: [{ type: 'text', text: '[]' }] }; },
    );
    expect(innerRan).toBe(false);
    expect(emptyRes.isError).toBe(true);
    expect(parseToolJson(emptyRes).code).toBe('DENIED');
  });
});

describe('Real Express HTTP transport wiring (POST /mcp)', () => {
  let engine: PGLiteEngine;
  let server: Server;
  let port: number;
  const store = createInMemoryScopedGrantStore();
  const auditRecords: RelayAuditRecord[] = [];
  const auditSink = createRelayAuditSink({
    writer: { writeBatch(batch) { auditRecords.push(...batch); } },
    maxBatchSize: 1,
    flushIntervalMs: 10,
  });

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', ['src-http']);
    await engine.putPage('ops/http-canary', {
      type: 'note',
      title: 'HTTP Canary',
      compiled_truth: 'HTTP canary secret-token-90210.',
      timeline: '',
    }, { sourceId: 'src-http' });
    await engine.putPage('ops/http-private', {
      type: 'note',
      title: 'HTTP Private',
      compiled_truth: 'Should never be visible over HTTP.',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'src-http' });

    const app = express();
    await buildServeHttpApp(app, engine, {
      port: 0,
      tokenTtl: 3600,
      enableDcr: false,
      suppressBootstrapToken: true,
      scopedGrants: store,
      relayAudit: auditSink,
    });
    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await auditSink.close();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await engine?.disconnect();
  });

  function postMcp(
    token: string,
    body: Record<string, unknown>,
    path = '/mcp',
    targetPort = port,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: targetPort,
        path,
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'Content-Length': String(Buffer.byteLength(payload)),
          ...extraHeaders,
        },
      }, (res) => {
        let text = '';
        res.on('data', chunk => { text += String(chunk); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  function parseMcpEnvelope(text: string): Record<string, unknown> {
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
    const dataLine = trimmed.split('\n').find(l => l.startsWith('data:'));
    if (!dataLine) throw new Error(`Unparseable MCP response: ${trimmed.slice(0, 200)}`);
    return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  }

  test('tools/list advertises strictly <=4 read-only tools, tools/call enforces budget across HTTP requests and logs GSKI-323 receipt', async () => {
    const token = `http-tok-${generateOpaqueId128()}`;
    const grant = makeGrant({
      token_sha256: hashBearerToken(token),
      allowed_tools: ['search', 'query', 'get_page', 'fetch', 'resolve_skills', 'put_page', 'relay_audit'],
      allowed_source_ids: ['src-http'],
      run_id: 'run-http-1',
      assignment_id: 'asgn-http-1',
      question_id: 'q-http-1',
      worker_id: 'worker-http-1',
      max_reads: 2,
    });
    store.put(grant);

    const listRes = await postMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(listRes.status).toBe(200);
    expect(String(listRes.headers['cache-control'] ?? '')).toContain('no-store');
    const listEnv = parseMcpEnvelope(listRes.text);
    const names = ((listEnv.result as { tools: Array<{ name: string }> }).tools ?? []).map(t => t.name).sort();
    expect(names).toEqual(['fetch', 'get_page', 'query', 'search']);

    const call1 = await postMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/http-canary' } } });
    expect(call1.status).toBe(200);
    const r1 = parseMcpEnvelope(call1.text).result as ToolResult;
    expect(r1.isError).toBeFalsy();
    expect(parseToolJson(r1).slug).toBe('ops/http-canary');

    const denied = await postMcp(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'resolve_skills', arguments: { task: 'x' } } });
    expect(denied.status).toBe(200);
    const rDenied = parseMcpEnvelope(denied.text).result as ToolResult;
    expect(rDenied.isError).toBe(true);
    expect(parseToolJson(rDenied).code).toBe('DENIED');

    const call2 = await postMcp(token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/http-canary' } } });
    expect((parseMcpEnvelope(call2.text).result as ToolResult).isError).toBeFalsy();

    const call3 = await postMcp(token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/http-canary' } } });
    const r3 = parseMcpEnvelope(call3.text).result as ToolResult;
    expect(r3.isError).toBe(true);
    expect(parseToolJson(r3).code).toBe('BUDGET_EXCEEDED');

    await auditSink.flush();
    const okRec = auditRecords.find(r => r.run_id === 'run-http-1' && r.tool === 'get_page' && r.ok === true);
    expect(okRec).toBeDefined();
    expect(okRec?.status).toBe(200);
    expect(okRec?.worker_id).toBe('worker-http-1');
    expect(okRec?.gbrain_slug).toBe('ops/http-canary');
    expect(okRec?.byte_length).toBeGreaterThan(0);
  });

  test('P2-1: chunked Transfer-Encoding oversize POST without Content-Length returns 413 PAYLOAD_TOO_LARGE + no-store', async () => {
    const token = `http-chunk-${generateOpaqueId128()}`;
    store.put(makeGrant({
      token_sha256: hashBearerToken(token),
      allowed_source_ids: ['src-http'],
      max_body_bytes: 128,
    }));

    const chunked = await new Promise<{ status: number; cc: string; body: string }>((resolve) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      }, (res) => {
        let body = '';
        res.on('data', c => { body += String(c); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, cc: String(res.headers['cache-control'] ?? ''), body }));
      });
      req.on('error', () => {});
      req.write(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"${'x'.repeat(2048)}"}}`);
      req.end();
    });
    expect(chunked.status).toBe(413);
    expect(chunked.cc).toContain('no-store');
    expect(JSON.parse(chunked.body).code).toBe('PAYLOAD_TOO_LARGE');
  });

  test('NOTE-NAN-TIMEOUT: grant with NaN read_timeout_ms fails closed on BOTH stream pre-auth AND pre-parsed listMcpTools', async () => {
    const token = `http-nan-${generateOpaqueId128()}`;
    store.put(makeGrant({
      token_sha256: hashBearerToken(token),
      allowed_source_ids: ['src-http'],
      read_timeout_ms: Number.NaN,
    }));
    const res1 = await postMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(res1.status).toBe(504);
    expect(String(res1.headers['cache-control'] ?? '')).toContain('no-store');
    expect(JSON.parse(res1.text).code).toBe('TIMEOUT');

    // Non-vacuous test: pre-parse req.body via express.json() so pre-auth stream read is bypassed and serve-http-mcp listMcpTools NaN guard runs
    const preParsedApp = express();
    preParsedApp.use(express.json());
    await buildServeHttpApp(preParsedApp, engine, {
      port: 0,
      tokenTtl: 3600,
      enableDcr: false,
      suppressBootstrapToken: true,
      scopedGrants: store,
    });
    const srv2 = await new Promise<Server>(resolve => {
      const s = preParsedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port2 = (srv2.address() as AddressInfo).port;
      const res2 = await postMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, '/mcp', port2);
      const env = parseMcpEnvelope(res2.text);
      expect(JSON.stringify(env)).toContain('TIMEOUT');
    } finally {
      await new Promise<void>(resolve => srv2.close(() => resolve()));
    }
  });

  test('query-string token on HTTP /mcp returns 401 UNAUTHORIZED + no-store', async () => {
    const token = `http-qs-${generateOpaqueId128()}`;
    store.put(makeGrant({ token_sha256: hashBearerToken(token), allowed_source_ids: ['src-http'] }));
    const res = await postMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, '/mcp?token=leaked');
    expect(res.status).toBe(401);
    expect(String(res.headers['cache-control'] ?? '')).toContain('no-store');
    expect(JSON.parse(res.text).code).toBe('UNAUTHORIZED');
  });

  test('scoped HTTP server denies X-QM-Actor/X-QM-Audience headers, non-tool methods, and skips untimed resultRows DB reads', async () => {
    const token = `http-hdr-${generateOpaqueId128()}`;
    store.put(makeGrant({ token_sha256: hashBearerToken(token), allowed_source_ids: ['src-http'], run_id: 'run-hdr-1' }));

    const resActor = await postMcp(
      token,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/http-canary' } } },
      '/mcp',
      port,
      { 'X-QM-Actor': 'alice-example' },
    );
    expect(resActor.status).toBe(200);
    const rActor = parseMcpEnvelope(resActor.text).result as ToolResult;
    expect(rActor.isError).toBe(true);
    expect(parseToolJson(rActor).code).toBe('DENIED');

    const resAud = await postMcp(
      token,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      '/mcp',
      port,
      { 'X-QM-Audience': 'team-a' },
    );
    expect(JSON.stringify(parseMcpEnvelope(resAud.text))).toContain('DENIED');

    const resMethod = await postMcp(token, { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    expect(JSON.stringify(parseMcpEnvelope(resMethod.text))).toContain('DENIED');

    // Short-circuit resolveResultRowsMode: stalled getConfig/getAllConfig reaches runScopedWithTimeout and returns bounded TIMEOUT instead of hanging before timeout wrapping
    const shortTok = `http-short-to-${generateOpaqueId128()}`;
    store.put(makeGrant({ token_sha256: hashBearerToken(shortTok), allowed_source_ids: ['src-http'], read_timeout_ms: 120 }));
    const origGetConfig = engine.getConfig.bind(engine);
    const origGetAllConfig = engine.getAllConfig.bind(engine);
    (engine as unknown as { getConfig: () => Promise<never> }).getConfig = () => new Promise<never>(() => {});
    (engine as unknown as { getAllConfig: () => Promise<never> }).getAllConfig = () => new Promise<never>(() => {});
    try {
      const listRes = await postMcp(shortTok, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
      expect(JSON.stringify(parseMcpEnvelope(listRes.text))).toContain('TIMEOUT');
    } finally {
      (engine as unknown as { getConfig: typeof origGetConfig }).getConfig = origGetConfig;
      (engine as unknown as { getAllConfig: typeof origGetAllConfig }).getAllConfig = origGetAllConfig;
    }
  });

  test('NOTE-HTTP: pre-ended empty POST stream rejects 403 DENIED without next() and socket error guard avoids unhandled error', async () => {
    const localStore = createInMemoryScopedGrantStore();
    const token = `tok-ended-${generateOpaqueId128()}`;
    localStore.put(makeGrant({ token_sha256: hashBearerToken(token), allowed_source_ids: ['src-http'] }));
    const mw = createScopedHttpPreAuthMiddleware({ grantStore: localStore, strictScopedOnly: true });

    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/mcp',
      originalUrl: '/mcp',
      headers: { authorization: `Bearer ${token}` },
      readableEnded: true,
      body: undefined,
      socket: Object.assign(new EventEmitter(), { destroy() {} }),
    }) as unknown as Request;
    let status = 0;
    let bodyOut: Record<string, unknown> = {};
    const resObj = {
      headersSent: false,
      setHeader() {},
      writeHead() { return resObj; },
      status(s: number) { status = s; return resObj; },
      json(b: Record<string, unknown>) { bodyOut = b; resObj.headersSent = true; return resObj; },
      once(_ev: string, fn: () => void) { fn(); },
    };
    const res = resObj as unknown as Response;
    let nextCalled = false;
    await mw(req, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(status).toBe(403);
    expect(bodyOut.code).toBe('DENIED');

    const sock = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
    sock.end = () => {};
    sock.destroy = () => { sock.emit('error', new Error('ECONNRESET')); };
    const req2 = Object.assign(new EventEmitter(), { socket: sock }) as unknown as Request;
    const res2Obj = {
      headersSent: false,
      setHeader() {},
      writeHead() { return res2Obj; },
      status() { return res2Obj; },
      json() { res2Obj.headersSent = true; return res2Obj; },
      once(_ev: string, fn: () => void) { fn(); },
    };
    const res2 = res2Obj as unknown as Response;
    expect(() => sendClosedScopedHttpError(req2, res2, {
      code: 'PAYLOAD_TOO_LARGE',
      http_status: 413,
      message: 'Payload exceeds size limit.',
    })).not.toThrow();
  });
});
