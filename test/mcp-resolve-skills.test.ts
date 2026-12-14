import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { toolAnnotations } from '../src/mcp/tool-defs.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { setSharedSkillPolicy as approvePolicy } from '../src/core/shared-skills/policy.ts';
import type { SharedSkillFileInput, SharedSkillPolicy } from '../src/core/shared-skills/model.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { computeExcerptSha256 } from '../src/mcp/audit-receipts.ts';
import { createInMemoryScopedGrantStore, generateOpaqueId128, hashBearerToken, type ScopedCapabilityGrant } from '../src/mcp/scope-middleware.ts';
import {
  SkillTfLruCache,
  computeSkillLockSha256,
  scoreAuthorizedSkills,
  type SkillResolveDocument,
} from '../src/mcp/tools/resolve-skills.ts';

function makeSkillDoc(overrides: Partial<SkillResolveDocument> & { name: string }): SkillResolveDocument {
  const description = overrides.description ?? 'Synthetic skill description';
  const triggers = overrides.triggers ?? [];
  const body = overrides.body ?? 'Synthetic skill instructions';
  const source_id = overrides.source_id ?? 'botanical-ops';
  const qualified_id = overrides.qualified_id ?? `skill:b1:${source_id}:inc1:pack1:${overrides.name}`;
  const lock_sha256 = overrides.lock_sha256 ?? computeSkillLockSha256({ qualified_id, name: overrides.name, revision: overrides.revision, description, triggers, body });
  return {
    qualified_id,
    name: overrides.name,
    source_id,
    pack_id: overrides.pack_id ?? 'pack1',
    revision: overrides.revision ?? 'rev-1',
    lock_sha256,
    description,
    triggers,
    body,
    audience: overrides.audience ?? ['readers'],
    private: overrides.private ?? false,
    owner_only: overrides.owner_only ?? false,
  };
}

describe('resolve_skills operation registration and read-only contract', () => {
  test('is registered in operations with readOnlyHint: true and mcp.publish_skills gate', () => {
    const op = operationsByName.resolve_skills;
    expect(op).toBeDefined();
    expect(op.mutating).toBe(false);
    expect(op.idempotent).toBe(true);
    expect(op.destructive).toBe(false);
    expect(op.scope).toBe('read');
    expect(op.publishGateKey).toBe('mcp.publish_skills');
    expect(toolAnnotations(op)).toEqual({ readOnlyHint: true });
    expect(operations.filter(o => o.name === 'resolve_skills')).toHaveLength(1);
  });
});

describe('resolve_skills BM25F TF LRU cache and zero cross-tenant IDF leakage', () => {
  test('caches per-skill TF vectors in bounded LRU keyed by lock_sha256 and evicts least recently used', () => {
    const cache = new SkillTfLruCache(2);
    const s1 = makeSkillDoc({ name: 'greenhouse-irrigation', description: 'Water ferns and orchids', triggers: ['water greenhouse'], body: 'Check misting nozzles.' });
    const s2 = makeSkillDoc({ name: 'railway-timetable', description: 'Dispatch platform timetables', triggers: ['train departure'], body: 'Confirm signal aspect.' });
    const s3 = makeSkillDoc({ name: 'observatory-dome', description: 'Calibrate telescope dome', triggers: ['open dome'], body: 'Log barometric pressure.' });

    // First call: 2 misses (s1, s2).
    scoreAuthorizedSkills('water greenhouse', [s1, s2], { cache });
    expect(cache.stats()).toEqual({ hits: 0, misses: 2, size: 2, maxEntries: 2 });

    // Repeat with same lock_sha256: 2 hits, 0 new misses.
    scoreAuthorizedSkills('train departure', [s1, s2], { cache });
    expect(cache.stats()).toEqual({ hits: 2, misses: 2, size: 2, maxEntries: 2 });

    // Access s1 (makes s2 least recently used), then insert s3 -> evicts s2, keeps s1.
    cache.getOrTokenize(s1);
    cache.getOrTokenize(s3);
    expect(cache.stats().size).toBe(2);

    const hitsBefore = cache.stats().hits;
    cache.getOrTokenize(s1);
    expect(cache.stats().hits).toBe(hitsBefore + 1); // s1 still warm!

    const missesBefore = cache.stats().misses;
    cache.getOrTokenize(s2);
    expect(cache.stats().misses).toBe(missesBefore + 1); // s2 was evicted!

    // Mutating lock_sha256 misses cache and retokenizes cleanly.
    const s1Updated = makeSkillDoc({
      name: 'greenhouse-irrigation',
      description: 'Solar telemetry calibration',
      triggers: ['solar panel'],
      body: 'Measure irradiance.',
      revision: 'rev-2',
    });
    expect(s1Updated.lock_sha256).not.toBe(s1.lock_sha256);
    const updatedRes = scoreAuthorizedSkills('solar panel irradiance', [s1Updated], { cache });
    expect(updatedRes.results[0]?.name).toBe('greenhouse-irrigation');
    expect(updatedRes.results[0]?.lock_sha256).toBe(s1Updated.lock_sha256);
  });

  test('computes DF/IDF strictly over allowed_skill_ids[] — unauthorized skills produce ZERO score or IDF delta', () => {
    const cache = new SkillTfLruCache(128);
    const allowedA = makeSkillDoc({
      name: 'railway-dispatch',
      description: 'Coordinate railway timetable and signal dispatch across junctions',
      triggers: ['railway timetable dispatch'],
      body: 'Verify junction switch locks and departure clock.',
    });
    const allowedB = makeSkillDoc({
      name: 'botanical-pruning',
      description: 'Seasonal pruning schedule for conservatory shrubs',
      triggers: ['prune conservatory'],
      body: 'Sanitize shears before trimming camellias.',
    });
    const allowedC = makeSkillDoc({
      name: 'library-cataloging',
      description: 'Assign catalog call numbers and shelf labels',
      triggers: ['catalog book shelf'],
      body: 'Record ISBN and timetable reference appendix.',
    });

    // Baseline: only caller's 3 authorized skills exist in cache/corpus.
    const baseline = scoreAuthorizedSkills('railway timetable dispatch', [allowedA, allowedB, allowedC], {
      cache,
      includeExplain: true,
    });
    expect(baseline.corpus_size).toBe(3);
    expect(baseline.results.length).toBeGreaterThanOrEqual(1);
    expect(baseline.results[0]!.name).toBe('railway-dispatch');

    // Now warm the shared LRU cache with 40 unauthorized skills stuffed with the exact query terms!
    const unauthorizedSkills = Array.from({ length: 40 }, (_, i) =>
      makeSkillDoc({
        name: `secret-tenant-railway-${i}`,
        source_id: 'foreign-tenant',
        description: 'railway timetable dispatch railway timetable dispatch',
        triggers: ['railway timetable dispatch'],
        body: 'railway timetable dispatch junction '.repeat(20),
      }),
    );
    for (const u of unauthorizedSkills) cache.getOrTokenize(u);

    // Caller with same allowed_skill_ids[] MUST see bit-for-bit identical scores, IDFs, ranks, and corpus_size!
    const afterUnauthorized = scoreAuthorizedSkills('railway timetable dispatch', [allowedA, allowedB, allowedC], {
      cache,
      includeExplain: true,
    });
    expect(afterUnauthorized).toEqual(baseline);

    // Contrast: when caller IS authorized for an extra skill sharing the term "timetable", DF/IDF dynamically updates!
    const extraAllowed = makeSkillDoc({
      name: 'depot-timetable-audit',
      description: 'Audit depot timetable adherence',
      triggers: ['depot timetable'],
      body: 'Check timetable logs.',
    });
    const widened = scoreAuthorizedSkills('railway timetable dispatch', [allowedA, allowedB, allowedC, extraAllowed], {
      cache,
      includeExplain: true,
    });
    expect(widened.corpus_size).toBe(4);
    expect(widened.results[0]!.score).not.toBe(baseline.results[0]!.score);
  });
});

describe('resolve_skills end-to-end with real PGLite shared skills, mcp.publish_skills, and scoped grants', () => {
  const fullPolicy: SharedSkillPolicy = {
    version: 1,
    enabled: true,
    classes: ['prose', 'reference'],
    audiences: ['readers'],
    requirements: [],
    allow_follow: true,
  };

  const makeProse = (name: string, description: string, triggers: string[], body: string, audience: string[] = ['readers']): SharedSkillFileInput => ({
    path: `skills/${name}/SKILL.md`,
    content: `---\nname: ${name}\ndescription: ${description}\ntriggers: [${triggers.join(', ')}]\n---\n\n${body}\n`,
    file_class: 'prose',
    audience,
  });

  test('enforces mcp.publish_skills, source_id, allowed_skill_ids[], private/owner_only exclusion, and zero cross-tenant IDF leak', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-resolve-skills-'));
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const engine = isolated.engine;
      try {
        const rootA = join(dir, 'botanical');
        const rootB = join(dir, 'railway');
        const rootOwner = join(dir, 'owner-only');
        mkdirSync(rootA);
        mkdirSync(rootB);
        mkdirSync(rootOwner);

        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [rootA, 'default']);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$2,$3),($4,$5,$6)', [
          'railway', 'Railway Ops', rootB,
          'owner-only', 'Owner Only', rootOwner,
        ]);
        await engine.executeRaw("UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{owner_only}', 'true'::jsonb) WHERE id = 'owner-only'");
        await claimWorktree(engine, 'default', rootA);
        await claimWorktree(engine, 'railway', rootB);
        await claimWorktree(engine, 'owner-only', rootOwner);
        await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
        await engine.setConfig('mcp.publish_skills', 'true');

        const local: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: false,
          sourceId: 'default',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
        };

        for (const src of ['default', 'railway', 'owner-only']) {
          const [pol] = await engine.executeRaw<{ epoch: string }>(
            'SELECT p.epoch FROM shared_skill_policies p JOIN sources s ON s.id=p.source_id AND s.incarnation=p.source_incarnation WHERE s.id=$1',
            [src],
          );
          await approvePolicy(local, src, fullPolicy, pol?.epoch ?? null);
        }

        const publish = async (sourceId: string, name: string, desc: string, triggers: string[], body: string, isPrivate = false) => {
          const [s] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
          const res = await submitSharedSkillMutation({ ...local, sourceId }, 'put_skill', {
            request_id: randomUUID(),
            expected_revision: null,
            source_id: sourceId,
            source_incarnation: s.incarnation,
            pack_id: 'synth-pack',
            name,
            private: isPrivate,
            files: [makeProse(name, desc, triggers, body)],
          });
          expect(res.state).toBe('committed');
          return res;
        };

        await publish('default', 'observatory-dome', 'Open and calibrate observatory dome shutter', ['observatory dome calibration'], 'Inspect dome latches and log humidity.');
        await publish('default', 'botanical-misting', 'Greenhouse humidity and fern misting schedule', ['fern misting'], 'Check conservatory nozzles at dawn.');
        await publish('default', 'private-calibration', 'Private observatory dome calibration notes', ['observatory dome calibration'], 'Hidden private notes.', true);
        await publish('railway', 'foreign-observatory-clone', 'Observatory dome calibration railway clone', ['observatory dome calibration'], 'Foreign source observatory dome calibration '.repeat(10));
        await publish('owner-only', 'owner-observatory-ops', 'Owner observatory dome calibration checklist', ['observatory dome calibration'], 'Owner-only observatory dome calibration '.repeat(10));

        // Discover qualified_id via list_skills.
        await engine.executeRaw(
          "INSERT INTO oauth_clients(client_id,client_name,scope,source_id,allowed_operations) VALUES('reader-a','Reader A','read','default',$1::text[])",
          [['list_skills', 'get_skill', 'resolve_skills']],
        );
        const listRes = await dispatchToolCall(engine, 'list_skills', { schema_version: 2 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
          auth: { token: 'r-a', clientId: 'reader-a', principal: { kind: 'oauth_client', id: 'reader-a' }, scopes: ['read'], sourceId: 'default', allowedOperations: ['list_skills', 'get_skill', 'resolve_skills'] },
        });
        expect(listRes.isError ?? false).toBe(false);
        const catalog = JSON.parse(listRes.content[0]!.text) as { skills: Array<{ name: string; qualified_id: string; revision: string }> };
        const dome = catalog.skills.find(s => s.name === 'observatory-dome')!;
        const misting = catalog.skills.find(s => s.name === 'botanical-misting')!;
        expect(dome).toBeDefined();
        expect(misting).toBeDefined();

        // Scoped grant restricted to ONLY [dome, misting] on source 'default', audience 'others' (non-owner).
        const token = 'tok_scoped_resolve_1';
        const grant: ScopedCapabilityGrant = {
          grant_id: generateOpaqueId128(),
          token_sha256: hashBearerToken(token),
          namespace_id: generateOpaqueId128(),
          agent_id: 'worker-obs',
          allowed_tools: ['resolve_skills', 'get_skill'],
          allowed_source_ids: ['default'],
          allowed_skill_ids: [dome.qualified_id, misting.qualified_id],
          skill_audience: 'others',
          allow_owner_only: false,
          read_only: true,
          expires_at_ms: Date.now() + 60_000,
        };
        const grantStore = createInMemoryScopedGrantStore([grant]);

        const resolved = await dispatchToolCall(engine, 'resolve_skills', { query: 'observatory dome calibration', include_explain: true }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
          scopedGrant: { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore },
        });
        expect(resolved.isError ?? false).toBe(false);
        const payload = JSON.parse(resolved.content[0]!.text) as {
          corpus_size: number;
          results: Array<{ name: string; qualified_id: string; revision: string; excerpt_sha256: string; lock_sha256: string; score: number }>;
        };
        // Only the 2 allowed skills entered DF/IDF calculation — private, foreign, and owner-only excluded!
        expect(payload.corpus_size).toBe(2);
        expect(payload.results).toHaveLength(1);
        expect(payload.results[0]!.name).toBe('observatory-dome');
        expect(payload.results[0]!.qualified_id).toBe(dome.qualified_id);
        expect(payload.results[0]!.revision).toBe(dome.revision);

        // Verify excerpt_sha256 matches get_skill body!
        const fetched = await dispatchToolCall(engine, 'get_skill', { schema_version: 2, qualified_id: dome.qualified_id }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
          scopedGrant: { request: { headers: { authorization: 'Bearer ' + token }, url: '/mcp' }, grantStore },
        });
        expect(fetched.isError ?? false).toBe(false);
        const detail = JSON.parse(fetched.content[0]!.text) as { body: string };
        expect(payload.results[0]!.excerpt_sha256).toBe(computeExcerptSha256(detail.body));

        // Publish gate off -> refused (config_key=mcp.publish_skills) for unscoped remote caller!
        await engine.setConfig('mcp.publish_skills', 'false');
        const gateOff = await dispatchToolCall(engine, 'resolve_skills', { query: 'observatory dome' }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
          auth: { token: 'r-a', clientId: 'reader-a', principal: { kind: 'oauth_client', id: 'reader-a' }, scopes: ['read'], sourceId: 'default', allowedOperations: ['list_skills', 'get_skill', 'resolve_skills'] },
        });
        expect(gateOff.isError).toBe(true);
        expect(JSON.parse(gateOff.content[0]!.text).detail).toBe('config_key=mcp.publish_skills');
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
    rmSync(dir, { recursive: true, force: true });
  });

});

describe('resolve_skills on v1 host filesystem skill catalog', () => {
  let v1Engine: import('../src/core/pglite-engine.ts').PGLiteEngine;
  let v1Dir: string;
  let v1SkillsDir: string;

  beforeAll(async () => {
    v1Dir = mkdtempSync(join(tmpdir(), 'gbrain-resolve-v1-'));
    v1SkillsDir = join(v1Dir, 'skills');
    mkdirSync(join(v1SkillsDir, 'library-shelf'), { recursive: true });
    mkdirSync(join(v1SkillsDir, 'train-signals'), { recursive: true });
    mkdirSync(join(v1SkillsDir, 'secret-vault'), { recursive: true });
    writeFileSync(
      join(v1SkillsDir, 'library-shelf', 'SKILL.md'),
      '---\nname: library-shelf\ndescription: Catalog archival library books by call number\ntriggers: [library catalog shelf]\nwrites_to: /var/private/internal-host-path-token\n---\n\nPlace volumes on shelf B4.\n',
    );
    writeFileSync(
      join(v1SkillsDir, 'train-signals', 'SKILL.md'),
      '---\nname: train-signals\ndescription: Railway semaphore aspect verification\ntriggers: [railway signal aspect]\n---\n\nConfirm aspect before dispatch.\n',
    );
    writeFileSync(
      join(v1SkillsDir, 'secret-vault', 'SKILL.md'),
      '---\nname: secret-vault\nprivate: true\ndescription: Secret archival vault keys\ntriggers: [secret vault keys]\n---\n\nVault secrets.\n',
    );
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    v1Engine = new PGLiteEngine();
    await v1Engine.connect({});
    await v1Engine.initSchema();
    await v1Engine.setConfig('mcp.publish_skills', 'true');
    await v1Engine.setConfig('mcp.skills_dir', v1SkillsDir);
  });

  afterAll(async () => {
    if (v1Engine) await v1Engine.disconnect();
    if (v1Dir) rmSync(v1Dir, { recursive: true, force: true });
  });

  test('ranks host filesystem skills, excludes private:true remotely, strips YAML frontmatter, enforces source/query caps, and blocks smuggling on v1 get_skill', async () => {
    // 1. Remote resolve excludes private:true and never scores private frontmatter keys (writes_to).
    const res = await dispatchToolCall(v1Engine, 'resolve_skills', { query: 'catalog archival library shelf' }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
    });
    expect(res.isError ?? false).toBe(false);
    const parsed = JSON.parse(res.content[0]!.text) as { corpus_size: number; results: Array<{ name: string; lock_sha256: string; excerpt_sha256: string }> };
    expect(parsed.corpus_size).toBe(2);
    expect(parsed.results[0]?.name).toBe('library-shelf');
    expect(parsed.results[0]?.lock_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.results[0]?.excerpt_sha256).toBe(computeExcerptSha256('\nPlace volumes on shelf B4.\n'));

    // Private frontmatter writes_to token must NOT match BM25F body!
    const fmLeak = await dispatchToolCall(v1Engine, 'resolve_skills', { query: 'internal-host-path-token' }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
    });
    expect(fmLeak.isError ?? false).toBe(false);
    expect((JSON.parse(fmLeak.content[0]!.text) as { results: unknown[] }).results).toHaveLength(0);

    // private:true skill is excluded remotely.
    const privRes = await dispatchToolCall(v1Engine, 'resolve_skills', { query: 'secret vault keys' }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
    });
    expect(privRes.isError ?? false).toBe(false);
    expect((JSON.parse(privRes.content[0]!.text) as { results: unknown[] }).results).toHaveLength(0);

    // Oversized query (>4096 chars) fails with invalid_params.
    const bigQuery = await dispatchToolCall(v1Engine, 'resolve_skills', { query: 'a'.repeat(5000) }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
    });
    expect(bigQuery.isError).toBe(true);
    expect(JSON.parse(bigQuery.content[0]!.text).code).toBe('invalid_params');

    // Scoped grant on v1 catalog: allowed_skill_ids restricts list_skills + get_skill + denies qualified_id+name smuggling!
    const v1Token = 'tok_v1_scope_1';
    const v1Grant: ScopedCapabilityGrant = {
      grant_id: generateOpaqueId128(),
      token_sha256: hashBearerToken(v1Token),
      namespace_id: generateOpaqueId128(),
      agent_id: 'worker-v1',
      allowed_tools: ['resolve_skills', 'list_skills', 'get_skill'],
      allowed_source_ids: ['default'],
      allowed_skill_ids: ['host:library-shelf'],
      read_only: true,
      expires_at_ms: Date.now() + 60_000,
    };
    const v1Store = createInMemoryScopedGrantStore([v1Grant]);
    const v1ScopedOpts = {
      remote: true,
      transport: 'http' as const,
      sourceId: 'default',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + v1Token }, url: '/mcp' }, grantStore: v1Store },
    };
    const scopedList = await dispatchToolCall(v1Engine, 'list_skills', {}, v1ScopedOpts);
    expect(scopedList.isError ?? false).toBe(false);
    const listedNames = (JSON.parse(scopedList.content[0]!.text) as { skills: Array<{ name: string }> }).skills.map(s => s.name);
    expect(listedNames).toEqual(['library-shelf']);

    // Smuggling unauthorized name='train-signals' alongside allowed qualified_id='host:library-shelf' -> 403 DENIED!
    const smuggle = await dispatchToolCall(v1Engine, 'get_skill', { qualified_id: 'host:library-shelf', name: 'train-signals' }, v1ScopedOpts);
    expect(smuggle.isError).toBe(true);
    expect(JSON.parse(smuggle.content[0]!.text)).toMatchObject({ code: 'DENIED', http_status: 403, side_effects: 'none' });

    // Direct v1 get_skill on private:true skill even if allowed -> DENIED.
    const privGet = await dispatchToolCall(v1Engine, 'get_skill', { name: 'secret-vault' }, {
      remote: true,
      transport: 'http',
      sourceId: 'default',
    });
    expect(privGet.isError).toBe(true);

    // Step 5 expected_lock_sha256 on v1 get_skill: matching passes, mismatched returns 409 DRIFT!
    const lock = parsed.results[0]!.lock_sha256;
    const matchLock = await dispatchToolCall(v1Engine, 'get_skill', { name: 'library-shelf', expected_lock_sha256: lock }, v1ScopedOpts);
    expect(matchLock.isError ?? false).toBe(false);
    const driftLock = await dispatchToolCall(v1Engine, 'get_skill', { name: 'library-shelf', expected_lock_sha256: '0'.repeat(64) }, v1ScopedOpts);
    expect(driftLock.isError).toBe(true);
    expect(JSON.parse(driftLock.content[0]!.text)).toMatchObject({ code: 'DRIFT', http_status: 409, side_effects: 'none' });

    // Non-matching allowed_source_ids excludes host catalog cleanly.
    const otherSrcToken = 'tok_v1_other_src';
    const otherSrcGrant: ScopedCapabilityGrant = {
      grant_id: generateOpaqueId128(),
      token_sha256: hashBearerToken(otherSrcToken),
      namespace_id: generateOpaqueId128(),
      agent_id: 'worker-other',
      allowed_tools: ['resolve_skills'],
      allowed_source_ids: ['other-src'],
      read_only: true,
      expires_at_ms: Date.now() + 60_000,
    };
    const otherStore = createInMemoryScopedGrantStore([otherSrcGrant]);
    await v1Engine.executeRaw("INSERT INTO sources(id, name) VALUES('other-src', 'Other') ON CONFLICT (id) DO NOTHING");
    const emptyOther = await dispatchToolCall(v1Engine, 'resolve_skills', { query: 'library shelf' }, {
      remote: true,
      transport: 'http',
      sourceId: 'other-src',
      scopedGrant: { request: { headers: { authorization: 'Bearer ' + otherSrcToken }, url: '/mcp' }, grantStore: otherStore },
    });
    expect(emptyOther.isError ?? false).toBe(false);
    expect((JSON.parse(emptyOther.content[0]!.text) as { corpus_size: number }).corpus_size).toBe(0);
  });
});
