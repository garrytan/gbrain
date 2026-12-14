import { afterAll, beforeAll, beforeEach, describe, test, expect } from 'bun:test';
import { resetPgliteStateNarrow } from './helpers/reset-pglite.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { parseSkillPrivacyFrontmatter } from '../src/core/shared-skills/manifest.ts';
import { setSharedSkillPolicy, approvedFiles, isSharedSkillAudienceAllowed } from '../src/core/shared-skills/policy.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import {
  SkillTfLruCache,
  computeSkillLockSha256,
  scoreAuthorizedSkills,
  type SkillResolveDocument,
} from '../src/mcp/tools/resolve-skills.ts';
import {
  createInMemoryScopedGrantStore,
  generateOpaqueId128,
  hashBearerToken,
  type ScopedCapabilityGrant,
} from '../src/mcp/scope-middleware.ts';

function freshBearer(label: string): string {
  return `fixture-${label}-${generateOpaqueId128()}`;
}

function makeGrant(token: string, overrides: Partial<ScopedCapabilityGrant> = {}): ScopedCapabilityGrant {
  return {
    grant_id: generateOpaqueId128(),
    token_sha256: hashBearerToken(token),
    namespace_id: generateOpaqueId128(),
    agent_id: 'skill-worker',
    allowed_tools: ['resolve_skills', 'list_skills', 'get_skill', 'get_skill_asset'],
    allowed_source_ids: ['default'],
    allow_owner_only: false,
    read_only: true,
    expires_at_ms: Date.now() + 300_000,
    ...overrides,
  };
}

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

async function publishV2Skill(
  engine: PGLiteEngine,
  opts: {
    sourceId: string;
    packId: string;
    name: string;
    description: string;
    triggers: string[];
    body: string;
    audience?: string[];
    private?: boolean;
  },
) {
  const ctx = localCtx(engine, opts.sourceId);
  const content = `---\nname: ${opts.name}\ndescription: ${opts.description}\ntriggers: [${opts.triggers.join(', ')}]\n---\n\n${opts.body}\n`;
  return submitSharedSkillMutation(ctx, 'put_skill', {
    request_id: crypto.randomUUID(),
    expected_revision: null,
    source_id: opts.sourceId,
    pack_id: opts.packId,
    name: opts.name,
    description: opts.description,
    triggers: opts.triggers,
    ...(opts.private !== undefined ? { private: opts.private } : {}),
    files: [{
      path: `skills/${opts.name}/SKILL.md`,
      content,
      file_class: 'prose',
      audience: opts.audience ?? ['readers'],
    }],
  });
}

describe('resolve_skills operation registration and read-only contract', () => {
  test('is registered in operations as read-only with mcp.publish_skills gate', () => {
    const op = operations.find(o => o.name === 'resolve_skills');
    expect(op).toBeDefined();
    expect(op!.scope).toBe('read');
    expect(op!.mutating).toBe(false);
    expect(op!.publishGateKey).toBe('mcp.publish_skills');
    expect(op!.outputRedaction).toBe('no_stored_text');
  });
});

describe('B8: canonical manifest.ts privacy frontmatter parser parity (7/7 variants + fail-closed)', () => {
  test('all 7 privacy frontmatter variants resolve private: true in both manifest.ts and parseSkillFrontmatter', () => {
    const variants = [
      '\uFEFF---\nname: a\nprivate: true\n---\nbody',
      '---   \nname: a\nprivate: true\n---\nbody',
      '---\rname: a\rprivate: true\r---\rbody',
      '---\nname: a\nprivate: yes\n---\nbody',
      '---\nname: a\nPrivate: true\n---\nbody',
      '---\nname: a\npublish: false\n---\nbody',
      '---\nname: a\nmcp_publish: false\n---\nbody',
    ];
    for (const v of variants) {
      expect(parseSkillPrivacyFrontmatter(v).private).toBe(true);
      expect(parseSkillFrontmatter(v)?.private).toBe(true);
    }

    // Malformed / unclosed / merge-key / ambiguous marker also fails closed.
    for (const bad of [
      '---\nname: a\nprivate: maybe\n---\nbody',
      '---\nname: a\nprivate: true\nno closing fence',
      '---\n<<: *anchor\nname: a\n---\nbody',
    ]) {
      expect(parseSkillPrivacyFrontmatter(bad).private).toBe(true);
    }

    // Clean public frontmatter is explicitly not private.
    const clean = '---\nname: pub\ndescription: Public skill\n---\nbody';
    expect(parseSkillPrivacyFrontmatter(clean).private).toBe(false);
    expect(parseSkillFrontmatter(clean)?.private).toBeUndefined();
  });
});

describe('resolve_skills BM25F TF LRU cache and zero cross-tenant IDF leakage', () => {
  test('caches per-skill TF vectors in bounded LRU keyed by lock_sha256 and evicts least recently used', () => {
    const cache = new SkillTfLruCache(2);
    const mk = (name: string, body: string): SkillResolveDocument => ({
      qualified_id: `skill:b:default:i:p:${name}`,
      name,
      source_id: 'default',
      pack_id: 'p',
      lock_sha256: computeSkillLockSha256({ qualified_id: `skill:b:default:i:p:${name}`, name, description: name, triggers: [name], body }),
      description: name,
      triggers: [name],
      body,
    });
    const d1 = mk('dome', 'observatory mirror alignment');
    const d2 = mk('rail', 'railway timetable dispatch');
    const d3 = mk('botany', 'botanical conservatory pruning');
    cache.getOrTokenize(d1);
    cache.getOrTokenize(d2);
    cache.getOrTokenize(d1); // refresh d1 so d2 is LRU
    cache.getOrTokenize(d3); // evicts d2
    expect(cache.stats()).toEqual({ hits: 1, misses: 3, size: 2, maxEntries: 2 });
    cache.getOrTokenize(d1);
    expect(cache.stats().hits).toBe(2);
  });

  test('computes DF/IDF strictly over authorized skills — unauthorized skills produce ZERO score or IDF delta', () => {
    const cache = new SkillTfLruCache(64);
    const makeDoc = (name: string, body: string): SkillResolveDocument => ({
      qualified_id: `skill:b:default:i:p:${name}`,
      name,
      source_id: 'default',
      pack_id: 'p',
      lock_sha256: computeSkillLockSha256({ qualified_id: `skill:b:default:i:p:${name}`, name, description: name, triggers: [name], body }),
      description: name,
      triggers: [name],
      body,
    });
    const authDocs = [
      makeDoc('observatory-dome', 'calibrate observatory telescope dome mirror azimuth'),
      makeDoc('library-catalog', 'classify rare folio manuscript shelf code'),
    ];
    const baseline = scoreAuthorizedSkills('observatory mirror azimuth', authDocs, { includeExplain: true, cache });

    // Tokenize 50 unauthorized skills containing 'observatory' into the SAME TF cache.
    for (let i = 0; i < 50; i++) {
      cache.getOrTokenize(makeDoc(`unauth-${i}`, 'observatory mirror azimuth telescope secret'));
    }
    const afterUnauth = scoreAuthorizedSkills('observatory mirror azimuth', authDocs, { includeExplain: true, cache });
    expect(afterUnauth.corpus_size).toBe(baseline.corpus_size);
    expect(afterUnauth.results).toEqual(baseline.results);
  });
});

describe('v2 shared-skills resolve_skills ONLY, B7 host-exclusion, and B9 unified audience contract (live PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  });

  beforeEach(async () => {
    await disposePersistenceConsumer(engine);
    await resetPgliteStateNarrow(engine, ['sources', 'pages', 'facts', 'shared_skill_heads', 'shared_skill_revisions', 'shared_skill_policies']);
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'mcp.%'");
    await engine.executeRaw('COMMENT ON TABLE public.owner_only_marks IS NULL');
  });

  test('B7: resolve_skills ignores v1 host filesystem skills completely (never leaks mcp.skills_dir to unscoped or scoped callers)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-v2-only-'));
    const skillsDir = join(tmpDir, 'skills');
    mkdirSync(join(skillsDir, 'deploy'), { recursive: true });
    writeFileSync(join(skillsDir, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Host deploy helper\ntriggers: [deploy host]\n---\nHost deploy steps.\n');

    try {
      await engine.setConfig('mcp.publish_skills', 'true');
      await engine.setConfig('mcp.skills_dir', skillsDir);
      await engine.executeRaw("INSERT INTO sources(id, name) VALUES('team-a', 'Team A') ON CONFLICT (id) DO NOTHING");

      // Unscoped remote caller restricted to team-a (no verified principal -> fails closed; NEVER sees host deploy!).
      const unscopedRes = await dispatchToolCall(engine, 'resolve_skills', { query: 'deploy host' }, {
        remote: true, transport: 'http', sourceId: 'team-a',
        auth: { token: 't', clientId: 'c1', scopes: ['read'], sourceId: 'team-a', allowedSources: ['team-a'], allowedOperations: ['resolve_skills'] },
      });
      expect(unscopedRes.isError).toBe(true);
      expect(unscopedRes.content[0]!.text).not.toContain('Host deploy');

      // Scoped grant on default with mcp.skills_dir set sees corpus_size=0 (only v2 shared skills, never v1 host!).
      const tok = freshBearer('b7-scoped');
      const grant = makeGrant(tok, { allowed_source_ids: ['default'] });
      const store = createInMemoryScopedGrantStore([grant]);
      const scopedRes = await dispatchToolCall(engine, 'resolve_skills', { query: 'deploy host' }, {
        remote: true, transport: 'http', sourceId: 'default',
        scopedGrant: { request: { headers: { authorization: `Bearer ${tok}` }, url: '/mcp' }, grantStore: store },
      });
      expect(scopedRes.isError ?? false).toBe(false);
      const parsed = JSON.parse(scopedRes.content[0]!.text) as { corpus_size: number; results: unknown[] };
      expect(parsed.corpus_size).toBe(0);
      expect(parsed.results).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('B9 + end-to-end v2 shared skills: unified audience contract (readers / others / principal), allowed_skill_ids[], private/owner_only exclusion, and zero cross-tenant IDF leak', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-v2-b9-'));
    const defDir = join(tmpDir, 'default');
    const teamDir = join(tmpDir, 'team-a');
    const ownerDir = join(tmpDir, 'owner-src');
    mkdirSync(defDir, { recursive: true });
    mkdirSync(teamDir, { recursive: true });
    mkdirSync(ownerDir, { recursive: true });
    try {
      await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [defDir, 'default']);
      await engine.executeRaw("INSERT INTO sources(id, name, local_path) VALUES('team-a', 'Team A', $1) ON CONFLICT (id) DO NOTHING", [teamDir]);
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path, config) VALUES('owner-src', 'Owner', $1, '{"owner_only":true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [ownerDir]);
      await claimWorktree(engine, 'default', defDir);
      await claimWorktree(engine, 'team-a', teamDir);
      await claimWorktree(engine, 'owner-src', ownerDir);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      await engine.setConfig('mcp.publish_skills', 'true');

      const tokWorker1 = freshBearer('w1');
      const nsId = generateOpaqueId128();
      const grant1 = makeGrant(tokWorker1, { namespace_id: nsId, agent_id: 'worker-1', allowed_source_ids: ['default', 'team-a', 'owner-src'] });
      const principal1 = `scoped:${nsId}:worker-1`;

      const tokWorker2 = freshBearer('w2');
      const grant2 = makeGrant(tokWorker2, { namespace_id: nsId, agent_id: 'worker-2', allowed_source_ids: ['default'] });

      const tokOthersOnly = freshBearer('others-pin');
      const grantOthers = makeGrant(tokOthersOnly, { namespace_id: nsId, agent_id: 'worker-others', allowed_source_ids: ['default'], skill_audience: 'others' });

      // Policy on default approves readers, others, AND worker-1 principal.
      await setSharedSkillPolicy(localCtx(engine, 'default'), 'default', {
        version: 1, enabled: true, classes: ['prose', 'reference'], audiences: ['readers', 'others', principal1, 'oauth_client:alice'], requirements: [], allow_follow: true,
      }, null);
      await setSharedSkillPolicy(localCtx(engine, 'team-a'), 'team-a', {
        version: 1, enabled: true, classes: ['prose'], audiences: ['readers', 'others'], requirements: [], allow_follow: true,
      }, null);
      await setSharedSkillPolicy(localCtx(engine, 'owner-src'), 'owner-src', {
        version: 1, enabled: true, classes: ['prose'], audiences: ['readers', 'others'], requirements: [], allow_follow: true,
      }, null);

      // Publish 5 v2 skills across audiences/privacy/sources.
      await publishV2Skill(engine, { sourceId: 'default', packId: 'ops', name: 'readers-signal', description: 'Railway signal calibration', triggers: ['signal calibration'], body: 'Readers-only railway signal steps.', audience: ['readers'] });
      await publishV2Skill(engine, { sourceId: 'default', packId: 'ops', name: 'others-signal', description: 'Railway signal external protocol', triggers: ['signal calibration'], body: 'Others-only railway signal steps.', audience: ['others'] });
      await publishV2Skill(engine, { sourceId: 'default', packId: 'ops', name: 'principal-signal', description: 'Worker 1 dedicated railway signal', triggers: ['signal calibration'], body: 'Principal-targeted railway signal steps.', audience: [principal1] });
      await publishV2Skill(engine, { sourceId: 'default', packId: 'ops', name: 'private-signal', description: 'Secret railway signal', triggers: ['signal calibration'], body: 'Private secret signal.', audience: ['readers'], private: true });
      await publishV2Skill(engine, { sourceId: 'owner-src', packId: 'ops', name: 'owner-signal', description: 'Owner railway signal', triggers: ['signal calibration'], body: 'Owner-only source signal.', audience: ['readers'] });
      await publishV2Skill(engine, { sourceId: 'team-a', packId: 'ops', name: 'team-a-signal', description: 'Team A railway signal', triggers: ['signal calibration'], body: 'Team A signal steps.', audience: ['readers'] });

      // Direct unit check on unified policy predicate & approvedFiles for 'others'.
      const pol = { version: 1 as const, enabled: true, classes: ['prose' as const], audiences: ['readers', 'others', principal1], requirements: [], allow_follow: true };
      expect(isSharedSkillAudienceAllowed('others', pol, principal1, 'others')).toBe(true);
      expect(isSharedSkillAudienceAllowed('readers', pol, principal1, 'others')).toBe(false);
      expect(isSharedSkillAudienceAllowed('others', pol, principal1, 'readers')).toBe(false);
      expect(isSharedSkillAudienceAllowed(principal1, pol, principal1, 'all')).toBe(true);
      expect(approvedFiles([{ path: 'skills/x/SKILL.md', file_class: 'prose', audience: ['others'], media_type: 'text/markdown', size: 1, sha256: 'a'.repeat(64), depends_on: [], content: '' }], pol, principal1, 'others')).toHaveLength(1);
      expect(approvedFiles([{ path: 'skills/x/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: 1, sha256: 'a'.repeat(64), depends_on: [], content: '' }], pol, principal1, 'others')).toHaveLength(0);

      const store = createInMemoryScopedGrantStore([grant1, grant2, grantOthers]);
      const callAs = (tok: string, tool: string, args: Record<string, unknown>) =>
        dispatchToolCall(engine, tool, args, {
          remote: true, transport: 'http', sourceId: 'default',
          scopedGrant: { request: { headers: { authorization: `Bearer ${tok}` }, url: '/mcp' }, grantStore: store },
        });

      // 1. audience:'others' returns ONLY others-signal (NEVER leaks readers-only or principal-only or private or owner-only)!
      const resOthers = JSON.parse((await callAs(tokWorker1, 'resolve_skills', { query: 'railway signal calibration', source_id: 'default', audience: 'others' })).content[0]!.text) as { corpus_size: number; results: { name: string }[] };
      expect(resOthers.corpus_size).toBe(1);
      expect(resOthers.results.map(r => r.name)).toEqual(['others-signal']);

      // 2. audience:'readers' returns ONLY readers-signal (NEVER leaks others-only or private)!
      const resReaders = JSON.parse((await callAs(tokWorker1, 'resolve_skills', { query: 'railway signal calibration', source_id: 'default', audience: 'readers' })).content[0]!.text) as { corpus_size: number; results: { name: string }[] };
      expect(resReaders.corpus_size).toBe(1);
      expect(resReaders.results.map(r => r.name)).toEqual(['readers-signal']);

      // 3. audience:'all' for worker-1 includes readers + others + principal1 (3 skills), NEVER private or owner-src!
      const resAll1 = JSON.parse((await callAs(tokWorker1, 'resolve_skills', { query: 'railway signal calibration', source_id: 'default', audience: 'all' })).content[0]!.text) as { corpus_size: number; results: { name: string }[] };
      expect(resAll1.corpus_size).toBe(3);
      expect(resAll1.results.map(r => r.name).sort()).toEqual(['others-signal', 'principal-signal', 'readers-signal']);

      // 4. audience:'all' for worker-2 sees readers + others ONLY (NEVER worker-1's principal-signal)!
      const resAll2 = JSON.parse((await callAs(tokWorker2, 'resolve_skills', { query: 'railway signal calibration', source_id: 'default', audience: 'all' })).content[0]!.text) as { corpus_size: number; results: { name: string }[] };
      expect(resAll2.corpus_size).toBe(2);
      expect(resAll2.results.map(r => r.name).sort()).toEqual(['others-signal', 'readers-signal']);

      // 5. Grant pinned to skill_audience:'others' restricts list_skills(v2), get_skill(v2), AND resolve_skills to others-signal only, and denies audience:'readers'/'all'!
      const pinnedList = JSON.parse((await callAs(tokOthersOnly, 'list_skills', { schema_version: 2, source_id: 'default' })).content[0]!.text) as { skills: { name: string; qualified_id: string; revision: string }[] };
      expect(pinnedList.skills.map(s => s.name)).toEqual(['others-signal']);
      const pinnedResolve = JSON.parse((await callAs(tokOthersOnly, 'resolve_skills', { query: 'railway signal calibration', source_id: 'default' })).content[0]!.text) as { corpus_size: number; results: { name: string; qualified_id: string; lock_sha256: string; revision: string }[] };
      expect(pinnedResolve.corpus_size).toBe(1);
      expect(pinnedResolve.results[0]!.name).toBe('others-signal');

      // Requesting audience:'readers' or 'all' on a skill_audience:'others' grant fails closed with DENIED!
      const widenReaders = await callAs(tokOthersOnly, 'resolve_skills', { query: 'railway signal', audience: 'readers' });
      expect(widenReaders.isError).toBe(true);
      expect(JSON.parse(widenReaders.content[0]!.text).code).toBe('DENIED');

      // get_skill(v2) on others-signal succeeds with exact expected_revision & expected_lock_sha256; get_skill(v2) on readers-signal fails closed with DENIED!
      const hit = pinnedResolve.results[0]!;
      const getOk = await callAs(tokOthersOnly, 'get_skill', {
        schema_version: 2,
        qualified_id: hit.qualified_id,
        expected_revision: hit.revision,
        expected_lock_sha256: hit.lock_sha256,
      });
      expect(getOk.isError ?? false).toBe(false);

      const getDenied = await callAs(tokOthersOnly, 'get_skill', {
        schema_version: 2,
        source_id: 'default',
        pack_id: 'ops',
        name: 'readers-signal',
      });
      expect(getDenied.isError).toBe(true);
      expect(JSON.parse(getDenied.content[0]!.text).code).toBe('DENIED');

      // 6. Owner-only source is excluded even though grant1 listed owner-src (allow_owner_only=false).
      const allAcrossSources = JSON.parse((await callAs(tokWorker1, 'resolve_skills', { query: 'railway signal calibration', audience: 'all' })).content[0]!.text) as { results: { source_id: string; name: string }[] };
      expect(allAcrossSources.results.some(r => r.source_id === 'owner-src')).toBe(false);
      expect(allAcrossSources.results.some(r => r.source_id === 'team-a')).toBe(true);

      // 7. Disabling mcp.publish_skills fails closed with DENIED.
      await engine.setConfig('mcp.publish_skills', 'false');
      const disabledRes = await callAs(tokWorker1, 'resolve_skills', { query: 'railway signal' });
      expect(disabledRes.isError).toBe(true);
      expect(JSON.parse(disabledRes.content[0]!.text).code).toBe('DENIED');
      await engine.setConfig('mcp.publish_skills', 'true');

      // 8. Live allowed_skill_ids[] enforcement across resolve_skills, list_skills, get_skill, and get_skill_asset (specialist-batched#7)
      const tokPinnedSkill = freshBearer('pinned-skill');
      const pinnedSkillGrant = makeGrant(tokPinnedSkill, {
        namespace_id: nsId,
        agent_id: 'worker-pinned-skill',
        allowed_source_ids: ['default'],
        allowed_skill_ids: ['ops/readers-signal'],
        max_reads: 20,
      });
      store.put(pinnedSkillGrant);
      const pinnedRaw = await callAs(tokPinnedSkill, 'resolve_skills', { query: 'railway signal calibration', schema_version: 2 });
      expect(pinnedRaw.isError ?? false).toBe(false);
      const pinnedRes = JSON.parse(pinnedRaw.content[0]!.text) as { results: { name: string }[] };
      expect(pinnedRes.results.map(r => r.name)).toEqual(['readers-signal']);
      const pinnedSkillsList = JSON.parse((await callAs(tokPinnedSkill, 'list_skills', { schema_version: 2 })).content[0]!.text) as { skills: { name: string; revision: string }[] };
      expect(pinnedSkillsList.skills.map(s => s.name)).toEqual(['readers-signal']);
      const allowedGet = await callAs(tokPinnedSkill, 'get_skill', { schema_version: 2, source_id: 'default', pack_id: 'ops', name: 'readers-signal' });
      expect(allowedGet.isError ?? false).toBe(false);
      const deniedOtherGet = await callAs(tokPinnedSkill, 'get_skill', { schema_version: 2, source_id: 'default', pack_id: 'ops', name: 'others-signal' });
      expect(deniedOtherGet.isError).toBe(true);
      expect(JSON.parse(deniedOtherGet.content[0]!.text).code).toBe('DENIED');

      // 9. get_skill_asset enforces Step 4 params.path + class approval (0 budget burned, 403 DENIED, never 409) (red-team#2)
      const readersRev = pinnedSkillsList.skills[0]!.revision;
      const assetOk = await callAs(tokPinnedSkill, 'get_skill_asset', {
        source_id: 'default', pack_id: 'ops', name: 'readers-signal', revision: readersRev, path: 'skills/readers-signal/SKILL.md',
      });
      expect(assetOk.isError ?? false).toBe(false);
      const assetDenied = await callAs(tokPinnedSkill, 'get_skill_asset', {
        source_id: 'default', pack_id: 'ops', name: 'readers-signal', revision: readersRev, path: 'skills/readers-signal/scripts/evil.sh',
        expected_revision: 'stale-rev',
      });
      expect(assetDenied.isError).toBe(true);
      expect(JSON.parse(assetDenied.content[0]!.text).code).toBe('DENIED');

      // 10. Pinned historical private revision fails Step 4 with 403 DENIED (never 409 REVISION_MISMATCH) (red-team#2)
      const privRevPub = await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
        request_id: crypto.randomUUID(), expected_revision: readersRev, source_id: 'default', pack_id: 'ops', name: 'readers-signal',
        description: 'Temporarily private revision', private: true, audience: ['readers'],
        files: [{
          path: 'skills/readers-signal/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', encoding: 'base64',
          content: Buffer.from('---\nname: readers-signal\nprivate: true\n---\n\nHidden revision body.\n', 'utf8').toString('base64'),
          depends_on: [],
        }],
      });
      expect(privRevPub.status).toBe('published');
      const privateHistoricalRev = privRevPub.revision!;
      const publicHeadAgain = await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
        request_id: crypto.randomUUID(), expected_revision: privateHistoricalRev, source_id: 'default', pack_id: 'ops', name: 'readers-signal',
        description: 'Railway signal calibration', private: false, audience: ['readers'],
        files: [{
          path: 'skills/readers-signal/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', encoding: 'base64',
          content: Buffer.from('---\nname: readers-signal\ndescription: Railway signal calibration\ntriggers: [signal calibration]\n---\n\nPublic railway signal steps.\n', 'utf8').toString('base64'),
          depends_on: [],
        }],
      });
      expect(publicHeadAgain.status).toBe('published');
      const privRevRes = await callAs(tokPinnedSkill, 'get_skill', {
        schema_version: 2, source_id: 'default', pack_id: 'ops', name: 'readers-signal', revision: privateHistoricalRev,
      });
      expect(privRevRes.isError).toBe(true);
      expect(JSON.parse(privRevRes.content[0]!.text).code).toBe('DENIED');

      // 11. refuseHiddenExposure blocks 'others' smuggling on shared conventions (specialist-batched#1)
      const guideBody = Buffer.from('# Shared Private Convention\nInternal guidance.\n', 'utf8').toString('base64');
      const alphaSkillBody = Buffer.from('---\nname: priv-holder\nprivate: true\n---\n\nSee guide.\n', 'utf8').toString('base64');
      const alphaPub = await submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
        request_id: crypto.randomUUID(), expected_revision: null, source_id: 'default', pack_id: 'ops', name: 'priv-holder',
        description: 'Private holder', private: true, audience: ['readers'],
        files: [
          { path: 'skills/priv-holder/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', encoding: 'base64', content: alphaSkillBody, depends_on: ['skills/conventions/secret-guide.md'] },
          { path: 'skills/conventions/secret-guide.md', file_class: 'reference', audience: ['others'], media_type: 'text/markdown', encoding: 'base64', content: guideBody, depends_on: [] },
        ],
      });
      expect(alphaPub.status).toBe('published');
      const betaSkillBody = Buffer.from('---\nname: smuggler\n---\n\nSmuggled guide.\n', 'utf8').toString('base64');
      await expect(submitSharedSkillMutation(localCtx(engine, 'default'), 'put_skill', {
        request_id: crypto.randomUUID(), expected_revision: null, source_id: 'default', pack_id: 'ops', name: 'smuggler',
        description: 'Smuggler', private: false, audience: ['oauth_client:alice'],
        files: [
          { path: 'skills/smuggler/SKILL.md', file_class: 'prose', audience: ['oauth_client:alice'], media_type: 'text/markdown', encoding: 'base64', content: betaSkillBody, depends_on: ['skills/conventions/secret-guide.md'] },
          { path: 'skills/conventions/secret-guide.md', file_class: 'reference', audience: ['others'], media_type: 'text/markdown', encoding: 'base64', content: guideBody, depends_on: [] },
        ],
      })).rejects.toMatchObject({ code: 'local_conflict' });

      // 12. parseSkillFrontmatter fails closed on unclosed private frontmatter (red-team#8) and resolve_skills declares schema_version + audience enum (specialist-batched#5)
      expect(parseSkillFrontmatter('---\nprivate: true\nname: unclosed\nbody text')?.private).toBe(true);
      const resolveOp = operations.find(o => o.name === 'resolve_skills')!;
      expect(resolveOp.params.schema_version).toBeDefined();
      expect(resolveOp.params.audience?.enum).toEqual(['readers', 'others', 'all']);
    } finally {
      await disposePersistenceConsumer(engine);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
