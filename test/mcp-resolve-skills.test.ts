import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { parseSkillPrivacyFrontmatter } from '../src/core/shared-skills/manifest.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import {
  createInMemoryScopedGrantStore,
  generateOpaqueId128,
  hashBearerToken,
  ScopedAttemptBudget,
  type ScopedCapabilityGrant,
} from '../src/mcp/scope-middleware.ts';
import { scoreAuthorizedSkills, type SkillResolveDocument } from '../src/mcp/tools/resolve-skills.ts';
import type { OperationContext } from '../src/core/operations.ts';

function localCtx(engine: PGLiteEngine, sourceId = 'team-a'): OperationContext {
  return {
    engine: engine as unknown as OperationContext['engine'],
    config: {} as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as OperationContext['logger'],
    dryRun: false,
    remote: false,
    sourceId,
  };
}

function makeScopedGrant(token: string, overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  return {
    grant_id: generateOpaqueId128(),
    namespace_id: generateOpaqueId128(),
    agent_id: 'worker-alpha',
    token_sha256: hashBearerToken(token),
    allowed_source_ids: ['team-a'],
    read_only: true,
    allow_owner_only: false,
    allowed_tools: ['resolve_skills', 'list_skills', 'get_skill', 'get_skill_asset'],
    expires_at_ms: Date.now() + 600_000,
    ...overrides,
  };
}

describe('B8: canonical parseSkillPrivacyFrontmatter & parseSkillFrontmatter fail-closed', () => {
  const variants: Array<{ label: string; body: string }> = [
    { label: 'UTF-8 BOM + private: true', body: '\uFEFF---\nname: secret\nprivate: true\n---\nBody' },
    { label: 'CRLF + publish: false', body: '---\r\nname: secret\r\npublish: false\r\n---\r\nBody' },
    { label: 'bare CR + mcp_publish: false', body: '---\rname: secret\rmcp_publish: false\r---\rBody' },
    { label: 'YAML merge key <<:', body: '---\nbase: &b\n  private: true\n<<: *b\nname: secret\n---\nBody' },
    { label: 'private: yes', body: '---\nname: secret\nprivate: yes\n---\nBody' },
    { label: 'unclosed frontmatter', body: '---\nname: secret\nprivate: true\nBody without closing fence' },
    { label: 'malformed YAML frontmatter', body: '---\nname: [unterminated\n---\nBody' },
    { label: 'hyphenated mcp-publish: false', body: '---\nname: secret\nmcp-publish: false\n---\nBody' },
    { label: 'ambiguous non-boolean private value', body: '---\nname: secret\nprivate: maybe\n---\nBody' },
  ];

  test.each(variants)('fails closed as private on $label', ({ label, body }) => {
    const parsedPrivacy = parseSkillPrivacyFrontmatter(body);
    expect(parsedPrivacy.private).toBe(true);
    const fm = parseSkillFrontmatter(body);
    if (label === 'unclosed frontmatter') {
      expect(fm).toBeNull();
    } else {
      expect(fm).not.toBeNull();
      expect(fm!.private).toBe(true);
    }
  });

  test('allows clean public frontmatter and no-frontmatter markdown', () => {
    expect(parseSkillPrivacyFrontmatter('---\nname: ok\nprivate: false\npublish: true\n---\nBody')).toEqual({
      private: false,
      explicit: true,
    });
    expect(parseSkillPrivacyFrontmatter('# Plain markdown without frontmatter\nHello')).toEqual({
      private: false,
      explicit: false,
    });
  });
});

describe('B10: zero cross-tenant IDF leakage in scoreAuthorizedSkills', () => {
  test('adding out-of-scope tenant skills with identical terms never changes caller scores or IDF', () => {
    const tenantADocs: SkillResolveDocument[] = [
      {
        qualified_id: 'b:team-a:inc:core:deploy-runbook',
        source_id: 'team-a',
        pack_id: 'core',
        name: 'deploy-runbook',
        revision: 'r1',
        lock_sha256: 'a'.repeat(64),
        description: 'Zero-downtime deployment checklist for production releases',
        triggers: ['deploy', 'release', 'rollout'],
        body: 'Verify health checks before shifting traffic during rollout.',
      },
      {
        qualified_id: 'b:team-a:inc:core:triage-notes',
        source_id: 'team-a',
        pack_id: 'core',
        name: 'triage-notes',
        revision: 'r1',
        lock_sha256: 'b'.repeat(64),
        description: 'Incident triage checklist for alerts',
        triggers: ['incident', 'triage'],
        body: 'Collect logs and escalate owner.',
      },
    ];

    const baseline = scoreAuthorizedSkills('deploy rollout checklist', tenantADocs, {
      limit: 5,
      includeExplain: true,
    });
    expect(baseline.results).toHaveLength(2);
    expect(baseline.results[0]!.name).toBe('deploy-runbook');

    const otherTenantDocs: SkillResolveDocument[] = Array.from({ length: 12 }, (_, i) => ({
      qualified_id: 'b:team-b:inc:core:extra-deploy-' + i,
      source_id: 'team-b',
      pack_id: 'core',
      name: 'extra-deploy-' + i,
      revision: 'r1',
      lock_sha256: String(i).padStart(64, 'c'),
      description: 'deploy rollout checklist canary',
      triggers: ['deploy', 'rollout'],
      body: 'deploy rollout checklist repeated',
    }));
    scoreAuthorizedSkills('deploy rollout checklist', [...tenantADocs, ...otherTenantDocs], { limit: 5, includeExplain: true });

    const after = scoreAuthorizedSkills('deploy rollout checklist', tenantADocs, {
      limit: 5,
      includeExplain: true,
    });
    expect(after).toEqual(baseline);
  });
});

describe('PGLite v2 shared skills: resolve_skills, P2-3, P2-4, P2-5, B10, B11', () => {
  let workDir: string;
  let engine: PGLiteEngine;
  const fixedNs = generateOpaqueId128();
  const fixedPrincipal = 'scoped:' + fixedNs + ':worker-alpha';

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'gbrain-resolve-skills-'));
    const dirDef = join(workDir, 'default');
    const dirA = join(workDir, 'team-a');
    const dirB = join(workDir, 'team-b');
    const dirO = join(workDir, 'owner-vault');
    for (const d of [dirDef, dirA, dirB, dirO]) mkdirSync(d, { recursive: true });

    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [dirDef, 'default']);
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('team-a', 'Team A', $1, '{}'::jsonb), ('team-b', 'Team B', $2, '{}'::jsonb), ('owner-vault', 'Owner Vault', $3, '{"owner_only": true}'::jsonb)`,
      [dirA, dirB, dirO],
    );
    await claimWorktree(engine, 'default', dirDef);
    await claimWorktree(engine, 'team-a', dirA);
    await claimWorktree(engine, 'team-b', dirB);
    await claimWorktree(engine, 'owner-vault', dirO);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    await engine.setConfig('mcp.publish_skills', 'true');

    for (const sid of ['team-a', 'team-b', 'owner-vault']) {
      await setSharedSkillPolicy(localCtx(engine, sid), sid, {
        version: 1,
        enabled: true,
        allow_follow: true,
        classes: ['prose', 'reference'],
        audiences: ['readers', 'others', fixedPrincipal],
        requirements: [],
      }, null);
    }

    await submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-a',
      pack_id: 'core',
      name: 'release-guide',
      description: 'Release checklist for canary rollout',
      triggers: ['release', 'canary'],
      files: [
        {
          path: 'skills/release-guide/SKILL.md',
          content: '---\nname: release-guide\ndescription: Release checklist\n---\nRun canary verification before promoting.',
          file_class: 'prose',
          audience: ['readers'],
          depends_on: ['skills/release-guide/checklist.md'],
        },
        {
          path: 'skills/release-guide/checklist.md',
          content: '# Checklist\n- Verify canary telemetry',
          file_class: 'reference',
          audience: ['readers'],
        },
      ],
    });

    await submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-a',
      pack_id: 'core',
      name: 'partner-brief',
      description: 'Partner onboarding checklist for canary rollout',
      triggers: ['partner', 'onboarding'],
      files: [
        {
          path: 'skills/partner-brief/SKILL.md',
          content: '---\nname: partner-brief\ndescription: Partner brief\n---\nShare external partner instructions.',
          file_class: 'prose',
          audience: ['others'],
        },
      ],
    });

    await submitSharedSkillMutation(localCtx(engine, 'team-b'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-b',
      pack_id: 'core',
      name: 'secret-canary-guide',
      description: 'Tenant B canary rollout release checklist',
      triggers: ['release', 'canary'],
      files: [
        {
          path: 'skills/secret-canary-guide/SKILL.md',
          content: '---\nname: secret-canary-guide\ndescription: Tenant B\n---\nTenant B confidential canary rollout steps.',
          file_class: 'prose',
          audience: ['readers'],
        },
      ],
    });

    await submitSharedSkillMutation(localCtx(engine, 'owner-vault'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'owner-vault',
      pack_id: 'core',
      name: 'owner-canary',
      description: 'Owner vault canary guide',
      triggers: ['canary'],
      files: [
        {
          path: 'skills/owner-canary/SKILL.md',
          content: '---\nname: owner-canary\ndescription: Owner only\n---\nOwner only canary workflow.',
          file_class: 'prose',
          audience: ['readers'],
        },
      ],
    });
  });

  afterAll(async () => {
    if (engine) {
      await disposePersistenceConsumer(engine).catch(() => {});
      await engine.disconnect().catch(() => {});
    }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test('P2-3: audience lattice blocks smuggling shared convention from readers to others (local_conflict)', async () => {
    const conv = 'skills/conventions/shared-lattice.md';
    await submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-a',
      pack_id: 'core',
      name: 'lattice-holder',
      description: 'Holds readers-only convention',
      triggers: ['lattice'],
      files: [
        {
          path: 'skills/lattice-holder/SKILL.md',
          content: '---\nname: lattice-holder\ndescription: Holder\n---\nUses shared convention.',
          file_class: 'prose',
          audience: ['readers'],
          depends_on: [conv],
        },
        {
          path: conv,
          content: '# Readers-only convention\nConfidential to readers.',
          file_class: 'reference',
          audience: ['readers'],
        },
      ],
    });

    await expect(
      submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
        request_id: crypto.randomUUID(),
        expected_revision: null,
        source_id: 'team-a',
        pack_id: 'core',
        name: 'lattice-smuggler',
        description: 'Attempts to widen convention to others',
        triggers: ['smuggle'],
        files: [
          {
            path: 'skills/lattice-smuggler/SKILL.md',
            content: '---\nname: lattice-smuggler\ndescription: Smuggler\n---\nReads shared convention.',
            file_class: 'prose',
            audience: ['others'],
            depends_on: [conv],
          },
          {
            path: conv,
            content: '# Readers-only convention\nConfidential to readers.',
            file_class: 'reference',
            audience: ['others'],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'local_conflict' });
  });

  test('P2-4: policy-revoked shared convention cannot be re-exposed through unreviewed dependent', async () => {
    const conv = 'skills/conventions/policy-revoked-conv.md';
    await submitSharedSkillMutation(localCtx(engine, 'team-b'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-b',
      pack_id: 'core',
      name: 'dep-holder',
      description: 'Dependent holder',
      triggers: ['dep'],
      files: [
        {
          path: 'skills/dep-holder/SKILL.md',
          content: '---\nname: dep-holder\ndescription: Dep\n---\nBody.',
          file_class: 'prose',
          audience: [fixedPrincipal],
          depends_on: [conv],
        },
        {
          path: conv,
          content: '# Policy revoked shared convention',
          file_class: 'reference',
          audience: ['others'],
        },
      ],
    });

    const cur = await engine.executeRaw<{ epoch: string }>("SELECT epoch FROM shared_skill_policies WHERE source_id = 'team-b' LIMIT 1");
    const narrowed = await setSharedSkillPolicy(localCtx(engine, 'team-b'), 'team-b', {
      version: 1,
      enabled: true,
      allow_follow: true,
      classes: ['prose', 'reference'],
      audiences: [fixedPrincipal],
      requirements: [],
    }, cur[0]?.epoch ?? null);

    await expect(
      submitSharedSkillMutation(localCtx(engine, 'team-b'), 'put_skill', {
        request_id: crypto.randomUUID(),
        expected_revision: null,
        source_id: 'team-b',
        pack_id: 'core',
        name: 'dep-reexpose',
        description: 'Attempts to re-expose revoked convention',
        triggers: ['reexpose'],
        files: [
          {
            path: 'skills/dep-reexpose/SKILL.md',
            content: '---\nname: dep-reexpose\ndescription: Re-expose\n---\nBody.',
            file_class: 'prose',
            audience: [fixedPrincipal],
            depends_on: [conv],
          },
          {
            path: conv,
            content: '# Policy revoked shared convention',
            file_class: 'reference',
            audience: [fixedPrincipal],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'local_conflict' });

    await setSharedSkillPolicy(localCtx(engine, 'team-b'), 'team-b', {
      version: 1,
      enabled: true,
      allow_follow: true,
      classes: ['prose', 'reference'],
      audiences: ['readers', 'others', fixedPrincipal],
      requirements: [],
    }, narrowed.policy_epoch);
  });

  test('P2-5: list_skills v2 and resolve_skills hide skill whose SKILL.md frontmatter is private even when metadata.private=false', async () => {
    await submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-a',
      pack_id: 'core',
      name: 'fm-drifted-skill',
      description: 'Drifted private frontmatter skill canary',
      triggers: ['drifted', 'canary'],
      files: [
        {
          path: 'skills/fm-drifted-skill/SKILL.md',
          content: '---\nname: fm-drifted-skill\ndescription: Drifted\n---\nPublic body.',
          file_class: 'prose',
          audience: ['readers'],
        },
      ],
    });
    const privateB64 = Buffer.from('\uFEFF---\r\nname: fm-drifted-skill\r\nprivate: true\r\n---\r\nSecret body.', 'utf8').toString('base64');
    await engine.executeRaw('ALTER TABLE shared_skill_revisions DISABLE TRIGGER USER');
    await engine.executeRaw(
      "UPDATE shared_skill_revisions SET files = jsonb_set(files, '{0,content}', to_jsonb($1::text)) WHERE name = 'fm-drifted-skill'",
      [privateB64],
    );
    await engine.executeRaw('ALTER TABLE shared_skill_revisions ENABLE TRIGGER USER');

    const tok = 'tok-p2-5-resolve';
    const grant = makeScopedGrant(tok, { namespace_id: fixedNs });
    const store = createInMemoryScopedGrantStore([grant]);
    const scopedOpts = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'team-a',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + tok }, url: '/mcp' }, grantStore: store },
    };

    const lsRes = await dispatchToolCall(engine, 'list_skills', { schema_version: 2 }, scopedOpts);
    expect(lsRes.isError ?? false).toBe(false);
    const listed = JSON.parse(lsRes.content[0]!.text) as { skills: Array<{ name: string }> };
    expect(listed.skills.some(s => s.name === 'fm-drifted-skill')).toBe(false);

    const res = await dispatchToolCall(engine, 'resolve_skills', { query: 'drifted canary', schema_version: 2 }, scopedOpts);
    expect(res.isError ?? false).toBe(false);
    const parsed = JSON.parse(res.content[0]!.text) as { results: Array<{ name: string }> };
    expect(parsed.results.some(m => m.name === 'fm-drifted-skill')).toBe(false);
  });

  test('B10 + B11: live PGLite resolve_skills isolates tenants, enforces v2-only, audience, allowed_skill_ids, owner_only, and zero IDF drift', async () => {
    const tokA = 'tok-resolve-a';
    const grantA = makeScopedGrant(tokA, { namespace_id: fixedNs, allowed_source_ids: ['team-a'], skill_audience: 'readers' });
    const store = createInMemoryScopedGrantStore([grantA], { budget: new ScopedAttemptBudget() });
    const optsA = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'team-a',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + tokA }, url: '/mcp' }, grantStore: store },
    };

    const v1Res = await dispatchToolCall(engine, 'resolve_skills', { query: 'canary', schema_version: 1 }, optsA);
    expect(v1Res.isError).toBe(true);
    expect(JSON.parse(v1Res.content[0]!.text).code).toBe('DENIED');

    const widenRes = await dispatchToolCall(engine, 'resolve_skills', { query: 'partner', audience: 'others', schema_version: 2 }, optsA);
    expect(widenRes.isError).toBe(true);
    expect(JSON.parse(widenRes.content[0]!.text).code).toBe('DENIED');

    const r1 = await dispatchToolCall(engine, 'resolve_skills', { query: 'canary release checklist', include_explain: true, schema_version: 2 }, optsA);
    expect(r1.isError ?? false).toBe(false);
    const out1 = JSON.parse(r1.content[0]!.text) as {
      corpus_size: number;
      results: Array<{ name: string; source_id: string; score: number; idf_terms?: Record<string, number> }>;
    };
    expect(out1.results.map(m => m.name)).toEqual(['release-guide']);
    expect(out1.results.every(m => m.source_id === 'team-a')).toBe(true);

    for (let i = 0; i < 4; i++) {
      await submitSharedSkillMutation(localCtx(engine, 'team-b'), 'put_skill', {
        request_id: crypto.randomUUID(),
        expected_revision: null,
        source_id: 'team-b',
        pack_id: 'core',
        name: 'b-canary-extra-' + i,
        description: 'canary release checklist extra',
        triggers: ['canary', 'release'],
        files: [
          {
            path: 'skills/b-canary-extra-' + i + '/SKILL.md',
            content: '---\nname: b-canary-extra-' + i + '\ndescription: extra\n---\ncanary release checklist',
            file_class: 'prose',
            audience: ['readers'],
          },
        ],
      });
    }

    const r2 = await dispatchToolCall(engine, 'resolve_skills', { query: 'canary release checklist', include_explain: true, schema_version: 2 }, optsA);
    expect(r2.isError ?? false).toBe(false);
    const out2 = JSON.parse(r2.content[0]!.text);
    expect(out2.corpus_size).toBe(out1.corpus_size);
    expect(out2.results[0].score).toBe(out1.results[0]!.score);
    expect(out2.results[0].idf_terms).toEqual(out1.results[0]!.idf_terms);

    const tokRestricted = 'tok-resolve-restricted';
    const grantRestricted = makeScopedGrant(tokRestricted, {
      namespace_id: fixedNs,
      allowed_source_ids: ['team-a'],
      allowed_skill_ids: ['core/partner-brief'],
    });
    const storeR = createInMemoryScopedGrantStore([grantRestricted]);
    const rRestricted = await dispatchToolCall(engine, 'resolve_skills', { query: 'canary release partner', schema_version: 2 }, {
      remote: true,
      transport: 'http',
      sourceId: 'team-a',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + tokRestricted }, url: '/mcp' }, grantStore: storeR },
    });
    expect(rRestricted.isError ?? false).toBe(false);
    const outR = JSON.parse(rRestricted.content[0]!.text) as { results: Array<{ name: string }> };
    expect(outR.results.map(m => m.name)).toEqual(['partner-brief']);

    const tokOwnerAttempt = 'tok-owner-vault-attempt';
    const grantOwnerAttempt = makeScopedGrant(tokOwnerAttempt, {
      namespace_id: fixedNs,
      allowed_source_ids: ['owner-vault'],
    });
    const storeO = createInMemoryScopedGrantStore([grantOwnerAttempt]);
    const rOwner = await dispatchToolCall(engine, 'resolve_skills', { query: 'owner canary', schema_version: 2 }, {
      remote: true,
      transport: 'http',
      sourceId: 'owner-vault',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + tokOwnerAttempt }, url: '/mcp' }, grantStore: storeO },
    });
    expect(rOwner.isError).toBe(true);
    expect(JSON.parse(rOwner.content[0]!.text).code).toBe('DENIED');

    await engine.setConfig('mcp.publish_skills', 'false');
    const rGateOff = await dispatchToolCall(engine, 'resolve_skills', { query: 'canary', schema_version: 2 }, optsA);
    expect(rGateOff.isError).toBe(true);
    expect(JSON.parse(rGateOff.content[0]!.text).code).toBe('DENIED');
    await engine.setConfig('mcp.publish_skills', 'true');
  });

  test('unscoped OAuth caller never silently sees others-only skills, and r.metadata.private hides drifted revisions', async () => {
    // Seed an OAuth client with read scope on team-a (no scoped grant)
    const oauthClientId = 'oauth-client-team-a';
    await engine.executeRaw(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, scope, source_id)
       VALUES ($1, 'Team A OAuth', ARRAY['http://localhost/cb'], 'read', 'team-a')
       ON CONFLICT (client_id) DO NOTHING`,
      [oauthClientId],
    );
    const oauthOpts = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'team-a',
      auth: {
        token: 'tok-oauth-1',
        clientId: oauthClientId,
        clientName: 'Team A OAuth',
        scopes: ['read'],
        sourceId: 'team-a',
        allowedSources: ['team-a'],
        principal: { kind: 'oauth_client' as const, id: oauthClientId },
      },
    };
    const lsOauth = await dispatchToolCall(engine, 'list_skills', { schema_version: 2 }, oauthOpts);
    expect(lsOauth.isError ?? false).toBe(false);
    const listedOauth = JSON.parse(lsOauth.content[0]!.text) as { skills: Array<{ name: string }> };
    expect(listedOauth.skills.some(s => s.name === 'release-guide')).toBe(true);
    expect(listedOauth.skills.some(s => s.name === 'partner-brief')).toBe(false);

    const rsOauth = await dispatchToolCall(engine, 'resolve_skills', { query: 'partner escalation', schema_version: 2 }, oauthOpts);
    expect(rsOauth.isError ?? false).toBe(false);
    const resolvedOauth = JSON.parse(rsOauth.content[0]!.text) as { results: Array<{ name: string }> };
    expect(resolvedOauth.results.some(s => s.name === 'partner-brief')).toBe(false);

    const rsOauthOthers = await dispatchToolCall(engine, 'resolve_skills', { query: 'partner escalation', audience: 'others', schema_version: 2 }, oauthOpts);
    expect(rsOauthOthers.isError).toBe(true);

    // Revision metadata private drift (r.metadata.private = true while h.metadata.private = false) must be hidden by resolve_skills too
    await submitSharedSkillMutation(localCtx(engine, 'team-a'), 'put_skill', {
      request_id: crypto.randomUUID(),
      expected_revision: null,
      source_id: 'team-a',
      pack_id: 'core',
      name: 'rev-private-drift',
      description: 'Revision metadata private drift canary',
      triggers: ['revprivdrift'],
      files: [{
        path: 'skills/rev-private-drift/SKILL.md',
        content: '---\nname: rev-private-drift\ndescription: drift\n---\nrevprivdrift body',
        file_class: 'prose',
        audience: ['readers'],
      }],
    });
    await engine.executeRaw('ALTER TABLE shared_skill_revisions DISABLE TRIGGER USER');
    await engine.executeRaw(
      `UPDATE shared_skill_revisions SET metadata = jsonb_set(metadata, '{private}', 'true'::jsonb) WHERE name = 'rev-private-drift'`,
    );
    await engine.executeRaw('ALTER TABLE shared_skill_revisions ENABLE TRIGGER USER');
    const tokDrift = 'tok-rev-priv-drift';
    const grantDrift = makeScopedGrant(tokDrift, { namespace_id: fixedNs, allowed_source_ids: ['team-a'], skill_audience: 'readers' });
    const storeDrift = createInMemoryScopedGrantStore([grantDrift]);
    const rsDrift = await dispatchToolCall(engine, 'resolve_skills', { query: 'revprivdrift', schema_version: 2 }, {
      remote: true,
      transport: 'http',
      sourceId: 'team-a',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + tokDrift }, url: '/mcp' }, grantStore: storeDrift },
    });
    expect(rsDrift.isError ?? false).toBe(false);
    const driftParsed = JSON.parse(rsDrift.content[0]!.text) as { results: Array<{ name: string }> };
    expect(driftParsed.results.some(m => m.name === 'rev-private-drift')).toBe(false);
  });
});
