import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import {
  buildCitationReceipt,
  createRelayAuditSink,
  verifyCitationReceipt,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';
import {
  createInMemoryScopedGrantStore,
  createScopedHttpPreAuthMiddleware,
  filterToolsForScopedGrant,
  generateOpaqueId128,
  hashBearerToken,
  SCOPED_ALLOWED_READ_OPS,
  ScopedAttemptBudget,
  validateScopedGrantPolicy,
  type ScopedCapabilityGrant,
} from '../src/mcp/scope-middleware.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { withEnv } from './helpers/with-env.ts';

function localCtx(engine: PGLiteEngine, sourceId = 'default'): OperationContext {
  return {
    engine: engine as unknown as OperationContext['engine'],
    config: {} as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as OperationContext['logger'],
    dryRun: false,
    remote: false,
    sourceId,
  };
}

const CORE_8_TOOLS = [
  'fetch',
  'get_page',
  'get_skill',
  'get_skill_asset',
  'list_skills',
  'query',
  'resolve_skills',
  'search',
] as const;

const REMOVED_18_READ_OPS = [
  'entity',
  'recall',
  'get_tags',
  'get_links',
  'get_backlinks',
  'traverse_graph',
  'get_timeline',
  'get_versions',
  'get_chunks',
  'find_conflicts',
  'entity_timeline',
  'search_exact',
  'find_pages',
  'list_pages',
  'find_orphans',
  'resolve_slugs',
  'whois',
  'whoami',
] as const;

const SHARED_NS = generateOpaqueId128();

function makeGrant(token: string, overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  return {
    grant_id: generateOpaqueId128(),
    namespace_id: SHARED_NS,
    agent_id: 'worker-mup',
    token_sha256: hashBearerToken(token),
    allowed_source_ids: ['default'],
    read_only: true,
    allow_owner_only: false,
    allowed_tools: [...CORE_8_TOOLS],
    expires_at_ms: Date.now() + 600_000,
    ...overrides,
  };
}

async function mcpPost(
  port: number,
  token: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  path = '/mcp',
): Promise<{ status: number; headers: Headers; raw: string; json: any }> {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let json: any = null;
  if (raw.startsWith('event:') || raw.includes('\ndata:')) {
    const dataLine = raw.split('\n').find(l => l.startsWith('data:'));
    if (dataLine) json = JSON.parse(dataLine.slice(5).trim());
  } else {
    try { json = JSON.parse(raw); } catch { json = null; }
  }
  return { status: res.status, headers: res.headers, raw, json };
}

describe('Scoped MCP 8-tool rescope: exact allowlist, policy validation, and PGLite + HTTP enforcement', () => {
  let workDir: string;
  let engine: PGLiteEngine;
  let server: HttpServer;
  let port: number;
  let auditEvents: RelayAuditRecord[];
  let headSkillRevision: string;
  let publicPageRevision: string;
  let store: ReturnType<typeof createInMemoryScopedGrantStore>;
  let activeToken: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'gbrain-scope-mw-'));
    const dirDef = join(workDir, 'default');
    const dirOther = join(workDir, 'other');
    const dirOwner = join(workDir, 'owner');
    for (const d of [dirDef, dirOther, dirOwner]) mkdirSync(d, { recursive: true });

    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [dirDef, 'default']);
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('other-src', 'Other Source', $1, '{}'::jsonb), ('owner-only-src', 'Owner Only', $2, '{"owner_only": true}'::jsonb)`,
      [dirOther, dirOwner],
    );

    // Seed pages BEFORE activating managed shared-skill persistence
    await engine.putPage('ops/canary-runbook', {
      title: 'Canary Runbook',
      type: 'note',
      compiled_truth: 'Line 1 header\r\nCanary deployment checklist token-alpha-99\r\nLine 3 footer\r\n',
      timeline: '',
      frontmatter: { visibility: 'public' },
    }, { sourceId: 'default' });
    const pubSnap = await engine.readPageSnapshot('ops/canary-runbook', { sourceIds: ['default'] });
    publicPageRevision = pubSnap!.revision;

    await engine.putPage('ops/private-vault', {
      title: 'Private Vault',
      type: 'note',
      compiled_truth: 'Top secret private-vault-marker-777',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'default' });

    await engine.putPage('ops/quarantined-note', {
      title: 'Quarantined Note',
      type: 'note',
      compiled_truth: 'Quarantined body marker-q88',
      timeline: '',
      frontmatter: { quarantine: true },
    }, { sourceId: 'default' });

    await engine.putPage('ops/rederive-note', {
      title: 'Needs Rederive Note',
      type: 'note',
      compiled_truth: 'Needs rederive body marker-r55',
      timeline: '',
    }, { sourceId: 'default' });
    await engine.executeRaw(
      "INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, source_id, 'input_lowered' FROM pages WHERE slug = 'ops/rederive-note'",
    );

    await engine.putPage('ops/other-tenant-note', {
      title: 'Other Tenant Note',
      type: 'note',
      compiled_truth: 'Other tenant secret-other-666',
      timeline: '',
    }, { sourceId: 'other-src' });

    await engine.putPage('ops/owner-secret', {
      title: 'Owner Secret',
      type: 'note',
      compiled_truth: 'Owner-only secret-owner-555',
      timeline: '',
    }, { sourceId: 'owner-only-src' });

    await engine.putPage('ops/twin-slug', {
      title: 'Twin Public',
      type: 'note',
      compiled_truth: 'Public twin content',
      timeline: '',
    }, { sourceId: 'default' });
    await engine.putPage('ops/twin-slug', {
      title: 'Twin Private',
      type: 'note',
      compiled_truth: 'Private twin content',
      timeline: '',
      frontmatter: { visibility: 'private' },
    }, { sourceId: 'other-src' });

    await claimWorktree(engine, 'default', dirDef);
    await claimWorktree(engine, 'other-src', dirOther);
    await claimWorktree(engine, 'owner-only-src', dirOwner);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    await engine.setConfig('mcp.publish_skills', 'true');

    await setSharedSkillPolicy(localCtx(engine, 'default'), 'default', {
      version: 1,
      enabled: true,
      allow_follow: true,
      classes: ['prose', 'reference'],
      audiences: ['readers', 'others', 'scoped:' + SHARED_NS + ':worker-mup'],
      requirements: [],
    }, null);

    const firstRev = await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'default',
      pack_id: 'core',
      name: 'mup-workflow',
      description: 'MUP workflow guide for canary deployment verification',
      triggers: ['mup', 'canary', 'workflow'],
      files: [
        {
          path: 'skills/mup-workflow/SKILL.md',
          content: '---\nname: mup-workflow\ndescription: MUP v1\n---\nOld v1 steps.',
          file_class: 'prose',
          audience: ['readers'],
        },
      ],
    });
    const secondRev = await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: String(firstRev.revision),
      source_id: 'default',
      pack_id: 'core',
      name: 'mup-workflow',
      description: 'MUP workflow guide for canary deployment verification',
      triggers: ['mup', 'canary', 'workflow'],
      files: [
        {
          path: 'skills/mup-workflow/SKILL.md',
          content: '---\nname: mup-workflow\ndescription: MUP v2\n---\nCurrent v2 head steps for canary verification.',
          file_class: 'prose',
          audience: ['readers'],
          depends_on: ['skills/mup-workflow/ref.md'],
        },
        {
          path: 'skills/mup-workflow/ref.md',
          content: '# Reference\nLine 2 of approved reference asset.',
          file_class: 'reference',
          audience: ['readers'],
        },
      ],
    });
    headSkillRevision = String(secondRev.revision);

    await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'default',
      pack_id: 'core',
      name: 'hidden-fm-skill',
      description: 'Hidden frontmatter skill',
      triggers: ['hidden'],
      files: [
        {
          path: 'skills/hidden-fm-skill/SKILL.md',
          content: '---\nname: hidden-fm-skill\ndescription: Hidden\n---\nPublic placeholder.',
          file_class: 'prose',
          audience: ['readers'],
        },
      ],
    });
    const hiddenB64 = Buffer.from('---\nname: hidden-fm-skill\nprivate: true\n---\nConfidential skill body.', 'utf8').toString('base64');
    await engine.executeRaw('ALTER TABLE shared_skill_revisions DISABLE TRIGGER USER');
    await engine.executeRaw(
      "UPDATE shared_skill_revisions SET files = jsonb_set(files, '{0,content}', to_jsonb($1::text)) WHERE name = 'hidden-fm-skill'",
      [hiddenB64],
    );
    await engine.executeRaw('ALTER TABLE shared_skill_revisions ENABLE TRIGGER USER');

    auditEvents = [];
    const relayAudit = createRelayAuditSink({
      writer: {
        writeBatch: async (batch) => { auditEvents.push(...batch); },
      },
    });
    activeToken = 'tok-mup-live-http-secret-01';
    const budgetToken = 'tok-http-budget-cap-02';
    const revokedToken = 'tok-http-revoked-03';
    const badPolicyToken = 'tok-http-bad-policy-04';

    store = createInMemoryScopedGrantStore([
      makeGrant(activeToken, { max_reads: 50 }),
      makeGrant(budgetToken, { max_reads: 2 }),
      makeGrant(revokedToken, { revoked_at_ms: Date.now() - 1000 }),
      makeGrant(badPolicyToken, { read_only: false }),
    ], { budget: new ScopedAttemptBudget() });

    const app = express();
    await buildServeHttpApp(app, engine, {
      port: 0,
      tokenTtl: 3600,
      enableDcr: false,
      suppressBootstrapToken: true,
      scopedGrants: store,
      relayAudit,
    });
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (engine) {
      await disposePersistenceConsumer(engine).catch(() => {});
      await engine.disconnect().catch(() => {});
    }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test('exact reconciled scope accounting: strictly 8 retained core tools and 18 explicitly removed read ops denied fail-closed', async () => {
    expect([...SCOPED_ALLOWED_READ_OPS].sort()).toEqual([...CORE_8_TOOLS]);

    const allRemoteReadOps = new Set(
      OPERATION_MANIFEST
        .filter(op => op.scope === 'read' && !op.mutating && !op.localOnly && !op.cliOnly)
        .map(op => op.name),
    );
    expect(CORE_8_TOOLS).toHaveLength(8);
    expect(REMOVED_18_READ_OPS).toHaveLength(18);
    expect(new Set([...CORE_8_TOOLS, ...REMOVED_18_READ_OPS]).size).toBe(26);
    for (const op of [...CORE_8_TOOLS, ...REMOVED_18_READ_OPS]) {
      expect(allRemoteReadOps.has(op)).toBe(true);
    }

    const tok = 'tok-accounting-check';
    const budget = new ScopedAttemptBudget();
    const wideGrant = makeGrant(tok, {
      allowed_tools: [...CORE_8_TOOLS, ...REMOVED_18_READ_OPS, 'put_page', 'delete_page', 'remember', 'put_skill'],
    });
    const visible = filterToolsForScopedGrant(OPERATION_MANIFEST, wideGrant).map(o => o.name).sort();
    expect(visible).toEqual([...CORE_8_TOOLS]);

    const localStore = createInMemoryScopedGrantStore([wideGrant], { budget });
    const dispatchOpts = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'default',
      scopedGrant: {
        request: { headers: { authorization: 'Bearer ' + tok }, url: '/mcp' },
        grantStore: localStore,
        budget,
        attemptId: 'att-removed-18',
      },
    };
    for (const removedOp of [...REMOVED_18_READ_OPS, 'put_page', 'delete_page', 'remember', 'put_skill', 'relay_audit']) {
      const res = await dispatchToolCall(engine, removedOp, { slug: 'ops/canary-runbook', name: 'ops/canary-runbook', query: 'canary' }, dispatchOpts);
      expect(res.isError).toBe(true);
      const err = JSON.parse(res.content[0]!.text);
      expect(err.code).toBe('DENIED');
      expect(err.http_status).toBe(403);
    }
    expect(budget.readsUsed(wideGrant.token_sha256 + ':att-removed-18')).toBe(0);
  });

  test('Step 3 policy refusal: rejects read_only:false, allow_owner_only:true, and any allowed_slug_prefixes', () => {
    const tok = 'tok-policy-check';
    expect(validateScopedGrantPolicy(makeGrant(tok))).toBe(true);
    expect(validateScopedGrantPolicy(makeGrant(tok, { read_only: false }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant(tok, { allow_owner_only: true }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant(tok, { allowed_slug_prefixes: ['ops/'] }))).toBe(false);
    expect(validateScopedGrantPolicy(makeGrant(tok, { allowed_slug_prefixes: [] }))).toBe(false);
    expect(filterToolsForScopedGrant(OPERATION_MANIFEST, makeGrant(tok, { allowed_tools: ['entity', 'recall'] }))).toEqual([]);
  });

  test('head-only get_skill and get_skill_asset + P2-7 + get_page/query/search parameter refusals', async () => {
    const tok = 'tok-head-only';
    const budget = new ScopedAttemptBudget();
    const grant = makeGrant(tok);
    const localStore = createInMemoryScopedGrantStore([grant], { budget });
    const opts = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'default',
      scopedGrant: {
        request: { headers: { authorization: 'Bearer ' + tok }, url: '/mcp' },
        grantStore: localStore,
        budget,
        attemptId: 'att-head',
      },
    };

    const histSkill = await dispatchToolCall(engine, 'get_skill', {
      schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow', revision: headSkillRevision,
    }, opts);
    expect(histSkill.isError).toBe(true);
    expect(JSON.parse(histSkill.content[0]!.text).code).toBe('DENIED');
    expect(budget.readsUsed(grant.token_sha256 + ':att-head')).toBe(0);

    const p27 = await dispatchToolCall(engine, 'get_skill_asset', {
      schema_version: 2, source_id: 'default', pack_id: 'core', name: 'hidden-fm-skill',
      revision: 'stale-rev', path: 'skills/hidden-fm-skill/SKILL.md', expected_revision: 'probe',
    }, opts);
    expect(p27.isError).toBe(true);
    expect(JSON.parse(p27.content[0]!.text).code).toBe('DENIED');

    for (const badParams of [
      { slug: 'ops/canary-runbook', version: 1 },
      { slug: 'ops/canary-runbook', include_deleted: true },
      { slug: 'ops/canary-runbook', deleted: true },
    ]) {
      const r = await dispatchToolCall(engine, 'get_page', badParams, opts);
      expect(r.isError).toBe(true);
      expect(JSON.parse(r.content[0]!.text).code).toBe('DENIED');
    }

    for (const [op, badParams] of [
      ['query', { query: 'canary', explain_target: 'ops/private-vault' }],
      ['query', { query: 'canary', expand: true }],
      ['search', { query: 'canary', explain_target: 'ops/private-vault' }],
      ['search', { query: 'canary', mode: 'semantic' }],
    ] as const) {
      const r = await dispatchToolCall(engine, op, badParams as any, opts);
      expect(r.isError).toBe(true);
      expect(JSON.parse(r.content[0]!.text).code).toBe('DENIED');
    }
    expect(budget.readsUsed(grant.token_sha256 + ':att-head')).toBe(0);

    const headOk = await dispatchToolCall(engine, 'get_skill', {
      schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow',
    }, opts);
    expect(headOk.isError ?? false).toBe(false);
    const parsedSkill = JSON.parse(headOk.content[0]!.text);
    expect(parsedSkill.revision).toBe(headSkillRevision);
    expect(parsedSkill.body).toContain('Current v2 head steps');

    const assetOk = await dispatchToolCall(engine, 'get_skill_asset', {
      schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow',
      revision: headSkillRevision, path: 'skills/mup-workflow/ref.md',
    }, opts);
    expect(assetOk.isError ?? false).toBe(false);
    expect(Buffer.from(JSON.parse(assetOk.content[0]!.text).content, 'base64').toString('utf8')).toContain('Line 2 of approved reference asset');

    const assetStale = await dispatchToolCall(engine, 'get_skill_asset', {
      schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow',
      revision: 'not-the-head-revision', path: 'skills/mup-workflow/ref.md',
    }, opts);
    expect(assetStale.isError).toBe(true);
    expect(JSON.parse(assetStale.content[0]!.text).code).toBe('DENIED');
  });

  test('non-vacuous remote_private_pages=visible + GBRAIN_REMOTE_PRIVATE_PAGES=1 isolation + P2-6/P2-8 Step 4 guards', async () => {
    const prevCfg = await engine.getConfig('search.remote_private_pages');
    try {
      // Non-vacuity check part 1: before relaxation, even an unscoped remote caller cannot read ops/private-vault
      const unscopedBefore = await dispatchToolCall(engine, 'get_page', { slug: 'ops/private-vault' }, {
        remote: true,
        transport: 'http',
        sourceId: 'default',
        auth: { token: 'unscoped', clientId: 'owner-client', scopes: ['read'], allowedSources: ['default'] },
      });
      expect(unscopedBefore.isError).toBe(true);

      await engine.setConfig('search.remote_private_pages', 'visible');
      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
        // Non-vacuity check part 2: with both relaxations active, an unscoped remote caller CAN read ops/private-vault
        const unscoped = await dispatchToolCall(engine, 'get_page', { slug: 'ops/private-vault' }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
          auth: { token: 'unscoped', clientId: 'owner-client', scopes: ['read'], allowedSources: ['default'] },
        });
        expect(unscoped.isError ?? false).toBe(false);
        expect(unscoped.content[0]!.text).toContain('private-vault-marker-777');

        const tok = 'tok-private-relax-isolation';
        const budget = new ScopedAttemptBudget();
        const grant = makeGrant(tok);
        const localStore = createInMemoryScopedGrantStore([grant], { budget });
        const opts = {
          remote: true,
          transport: 'http' as const,
          sourceId: 'default',
          scopedGrant: {
            request: { headers: { authorization: 'Bearer ' + tok }, url: '/mcp' },
            grantStore: localStore,
            budget,
            attemptId: 'att-priv',
          },
        };

        for (const [op, params] of [
          ['get_page', { slug: 'ops/private-vault', expected_revision: 'probe' }],
          ['fetch', { id: 'ops/private-vault', expected_revision: 'probe' }],
          ['get_page', { slug: 'ops/quarantined-note', expected_revision: 'probe' }],
          ['fetch', { id: 'ops/quarantined-note', expected_revision: 'probe' }],
          ['get_page', { slug: 'ops/rederive-note', expected_revision: 'probe' }],
          ['get_page', { slug: 'ops/other-tenant-note', expected_revision: 'probe' }],
          ['get_page', { slug: 'ops/owner-secret', expected_revision: 'probe' }],
        ] as const) {
          const res = await dispatchToolCall(engine, op, params as any, opts);
          expect(res.isError).toBe(true);
          expect(JSON.parse(res.content[0]!.text).code).toBe('DENIED');
        }
        expect(budget.readsUsed(grant.token_sha256 + ':att-priv')).toBe(0);

        const sRes = await dispatchToolCall(engine, 'search', { query: 'private-vault-marker-777' }, opts);
        expect(sRes.isError ?? false).toBe(false);
        expect(sRes.content[0]!.text).not.toContain('private-vault-marker-777');

        const qRes = await dispatchToolCall(engine, 'query', { query: 'private-vault-marker-777' }, opts);
        expect(qRes.isError ?? false).toBe(false);
        expect(qRes.content[0]!.text).not.toContain('private-vault-marker-777');

        const casMismatch = await dispatchToolCall(engine, 'get_page', {
          slug: 'ops/canary-runbook', expected_revision: 'wrong-revision-hash',
        }, opts);
        expect(casMismatch.isError).toBe(true);
        expect(JSON.parse(casMismatch.content[0]!.text).code).toBe('REVISION_MISMATCH');
        expect(JSON.parse(casMismatch.content[0]!.text).http_status).toBe(409);
      });
    } finally {
      if (prevCfg !== null) await engine.setConfig('search.remote_private_pages', prevCfg);
      else await engine.executeRaw("DELETE FROM config WHERE key = 'search.remote_private_pages'");
    }
  });

  test('P2-2: revoked old token replay cannot evict active rotated token budget under same grant_id', async () => {
    const budget = new ScopedAttemptBudget();
    const sharedGrantId = generateOpaqueId128();
    const tok1 = 'tok-rotate-old-1';
    const tok2 = 'tok-rotate-new-2';
    const g1 = makeGrant(tok1, { grant_id: sharedGrantId, max_reads: 1, revoked_at_ms: Date.now() - 1000 });
    const g2 = makeGrant(tok2, { grant_id: sharedGrantId, max_reads: 1 });
    const localStore = createInMemoryScopedGrantStore([g1, g2], { budget });

    const callWith = (token: string) => dispatchToolCall(engine, 'get_page', { slug: 'ops/canary-runbook' }, {
      remote: true,
      transport: 'http',
      sourceId: 'default',
      scopedGrant: {
        request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' },
        grantStore: localStore,
        budget,
      },
    });

    const first = await callWith(tok2);
    expect(first.isError ?? false).toBe(false);

    const capped = await callWith(tok2);
    expect(capped.isError).toBe(true);
    expect(JSON.parse(capped.content[0]!.text).code).toBe('BUDGET_EXCEEDED');

    const replayed = await callWith(tok1);
    expect(replayed.isError).toBe(true);
    expect(JSON.parse(replayed.content[0]!.text).code).toBe('REVOKED');
    localStore.revoke(tok1);

    const stillCapped = await callWith(tok2);
    expect(stillCapped.isError).toBe(true);
    expect(JSON.parse(stillCapped.content[0]!.text).code).toBe('BUDGET_EXCEEDED');
  });

  test('P2-1: real HTTP chunked oversize body returns 413 PAYLOAD_TOO_LARGE and stalled body returns 504 TIMEOUT without ECONNRESET', async () => {
    const tok = 'tok-p2-1-http';
    const grant = makeGrant(tok, {
      max_body_bytes: 512,
      read_timeout_ms: 150,
    });
    const localStore = createInMemoryScopedGrantStore([grant]);
    const miniApp = express();
    miniApp.post('/mcp', createScopedHttpPreAuthMiddleware({ grantStore: localStore, strictScopedOnly: true }), (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const miniServer = createServer(miniApp);
    await new Promise<void>(resolve => miniServer.listen(0, '127.0.0.1', () => resolve()));
    const miniPort = (miniServer.address() as { port: number }).port;

    try {
      const oversize = await new Promise<{ status: number; code: string; cc: string }>((resolve, reject) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port: miniPort,
          path: '/mcp',
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + tok,
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          },
        }, (res) => {
          let body = '';
          res.on('data', c => { body += c.toString('utf8'); });
          res.on('end', () => {
            const parsed = JSON.parse(body);
            resolve({ status: res.statusCode ?? 0, code: parsed.code, cc: String(res.headers['cache-control'] ?? '') });
          });
        });
        req.on('error', reject);
        req.write(JSON.stringify({ pad: 'x'.repeat(2048) }));
        req.end();
      });
      expect(oversize).toEqual({ status: 413, code: 'PAYLOAD_TOO_LARGE', cc: 'no-store' });

      const stalled = await new Promise<{ status: number; code: string; cc: string }>((resolve, reject) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port: miniPort,
          path: '/mcp',
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + tok,
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          },
        }, (res) => {
          let body = '';
          res.on('data', c => { body += c.toString('utf8'); });
          res.on('end', () => {
            const parsed = JSON.parse(body);
            resolve({ status: res.statusCode ?? 0, code: parsed.code, cc: String(res.headers['cache-control'] ?? '') });
          });
        });
        req.on('error', reject);
        req.write('{"partial":');
      });
      expect(stalled).toEqual({ status: 504, code: 'TIMEOUT', cc: 'no-store' });
    } finally {
      await new Promise<void>(resolve => miniServer.close(() => resolve()));
    }
  });

  test('P2-9 + End-to-End 8-tool scoped HTTP workflow + LF citation receipts + relay_audit sink', async () => {
    const qTok = await mcpPost(port, activeToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}, '/mcp?token=leaked');
    expect(qTok.status).toBe(401);
    expect(qTok.headers.get('cache-control')).toBe('no-store');
    expect(qTok.json.code).toBe('UNAUTHORIZED');

    const revRes = await mcpPost(port, 'tok-http-revoked-03', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(revRes.status).toBe(401);
    expect(revRes.json.code).toBe('REVOKED');
    expect(revRes.headers.get('cache-control')).toBe('no-store');

    const badPol = await mcpPost(port, 'tok-http-bad-policy-04', { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(badPol.status).toBe(403);
    expect(badPol.json.code).toBe('DENIED');

    const actorEscalation = await mcpPost(
      port,
      activeToken,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/canary-runbook' } } },
      { 'x-qm-actor': 'admin-override' },
    );
    expect(actorEscalation.status).toBe(200);
    expect(actorEscalation.json.result.isError).toBe(true);
    expect(JSON.parse(actorEscalation.json.result.content[0].text).code).toBe('DENIED');

    for (let i = 0; i < 2; i++) {
      const ok = await mcpPost(port, 'tok-http-budget-cap-02', {
        jsonrpc: '2.0', id: 10 + i, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/canary-runbook' } },
      });
      expect(ok.status).toBe(200);
      expect(ok.json.result.isError ?? false).toBe(false);
    }
    const thirdCapped = await mcpPost(port, 'tok-http-budget-cap-02', {
      jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'ops/canary-runbook' } },
    });
    expect(thirdCapped.status).toBe(200);
    expect(thirdCapped.json.result.isError).toBe(true);
    expect(JSON.parse(thirdCapped.json.result.content[0].text).code).toBe('BUDGET_EXCEEDED');

    const listTools = await mcpPost(port, activeToken, { jsonrpc: '2.0', id: 20, method: 'tools/list' });
    expect(listTools.status).toBe(200);
    expect(listTools.headers.get('cache-control')).toBe('no-store');
    const listedToolNames = (listTools.json.result.tools as Array<{ name: string }>).map(t => t.name).sort();
    expect(listedToolNames).toEqual([...CORE_8_TOOLS]);

    const resolved = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 21, method: 'tools/call',
      params: { name: 'resolve_skills', arguments: { query: 'mup canary workflow', schema_version: 2 } },
    });
    expect(resolved.json.result.isError ?? false).toBe(false);
    const resolvedBody = JSON.parse(resolved.json.result.content[0].text);
    expect(resolvedBody.results[0].name).toBe('mup-workflow');

    const skillsList = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'list_skills', arguments: { schema_version: 2 } },
    });
    expect(skillsList.json.result.isError ?? false).toBe(false);
    const skillsListBody = JSON.parse(skillsList.json.result.content[0].text);
    expect(skillsListBody.skills.map((s: any) => s.name)).toEqual(['mup-workflow']);

    const skillDetail = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 23, method: 'tools/call',
      params: { name: 'get_skill', arguments: { schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow' } },
    });
    expect(skillDetail.json.result.isError ?? false).toBe(false);
    const skillBody = JSON.parse(skillDetail.json.result.content[0].text);
    expect(skillBody.revision).toBe(headSkillRevision);

    const asset = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 24, method: 'tools/call',
      params: { name: 'get_skill_asset', arguments: { schema_version: 2, source_id: 'default', pack_id: 'core', name: 'mup-workflow', revision: headSkillRevision, path: 'skills/mup-workflow/ref.md' } },
    });
    expect(asset.json.result.isError ?? false).toBe(false);
    expect(Buffer.from(JSON.parse(asset.json.result.content[0].text).content, 'base64').toString('utf8')).toContain('Line 2 of approved reference asset');

    const searchRes = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 25, method: 'tools/call',
      params: { name: 'search', arguments: { query: 'token-alpha-99' } },
    });
    expect(searchRes.json.result.isError ?? false).toBe(false);
    expect(searchRes.json.result.content[0].text).toContain('ops/canary-runbook');
    expect(searchRes.json.result._meta).toBeUndefined();

    const queryRes = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 26, method: 'tools/call',
      params: { name: 'query', arguments: { query: 'token-alpha-99' } },
    });
    expect(queryRes.json.result.isError ?? false).toBe(false);
    expect(queryRes.json.result.content[0].text).toContain('ops/canary-runbook');

    const pageRes = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 27, method: 'tools/call',
      params: { name: 'get_page', arguments: { slug: 'ops/canary-runbook', expected_revision: publicPageRevision } },
    });
    expect(pageRes.json.result.isError ?? false).toBe(false);
    const pageJson = JSON.parse(pageRes.json.result.content[0].text);
    const docText: string = pageJson.compiled_truth ?? pageJson.content ?? '';
    const receipt = buildCitationReceipt({
      kind: 'page',
      slug: 'ops/canary-runbook',
      revision: publicPageRevision,
      documentText: docText,
      chunk: { line_start: 2, line_end: 2 },
    });
    expect(receipt).not.toBeNull();
    expect(receipt!.line_start).toBe(2);
    expect(receipt!.line_end).toBe(2);
    expect(verifyCitationReceipt(docText, receipt!).valid).toBe(true);

    const fetchRes = await mcpPost(port, activeToken, {
      jsonrpc: '2.0', id: 28, method: 'tools/call',
      params: { name: 'fetch', arguments: { id: 'ops/canary-runbook', expected_revision: publicPageRevision } },
    });
    expect(fetchRes.json.result.isError ?? false).toBe(false);
    expect(fetchRes.json.result.content[0].text).toContain('token-alpha-99');

    await new Promise(r => setTimeout(r, 50));
    expect(auditEvents.length).toBeGreaterThanOrEqual(12);
    const serializedAudit = JSON.stringify(auditEvents);
    expect(serializedAudit).not.toContain(activeToken);
    expect(serializedAudit).not.toContain('tok-http-budget-cap-02');
    expect(serializedAudit).not.toContain('tok-http-revoked-03');
    expect(auditEvents.some(e => e.tool === 'resolve_skills' && e.outcome === 'allow')).toBe(true);
    expect(auditEvents.some(e => e.tool === 'get_page' && e.outcome === 'deny' && e.code === 'BUDGET_EXCEEDED')).toBe(true);
  });
});
