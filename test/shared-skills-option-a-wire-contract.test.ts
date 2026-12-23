/**
 * The skills_read grant: a connection that reads published skills and nothing else.
 *
 * Protects: a skills-reader sees exactly the skills its audience allows, pinned to a
 * revision and digest; it reaches no memory, connector, write or admin operation and
 * gets no hot memory; a revoked grant, narrowed policy, rotated source, wrong digest or
 * unreadable dependency fails closed; existing read connections keep what they had.
 * Every record is synthetic (test/fixtures/skills-read-wire-contract.json). With
 * DATABASE_URL set, each case also runs on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operations } from '../src/core/operations.ts';
import { grantValidationContext, rescopeClientGrant, resolveGrantProfile, validateClientGrant } from '../src/core/grants/service.ts';
import type { ClientGrant } from '../src/core/grants/model.ts';
import { verifyHarnessConnection } from '../src/core/harness/verify.ts';
import { operationScopesAllowed } from '../src/core/scope.ts';
import { skillContentDigest, skillMetadata } from '../src/core/shared-skills/manifest.ts';
import { SHARED_SKILL_LIMITS, type SharedSkillDetail, type SharedSkillList, type SkillDependencyRef, type StoredSkillFile } from '../src/core/shared-skills/model.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { provisionHarnessGrant } from '../src/commands/mcp-provision.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';
import { createSkillResources, sharedSkillResourceUri } from '../src/mcp/skill-resources.ts';
import { hashToken } from '../src/core/utils.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { startServeHttp } from './helpers/serve-http.ts';
import { BRAIN_ID, FIXTURE, HOT, SKILL_READS, hideHead, live, pin, publish, reply, republish, setPolicy, skill, withBrain, write, type Brain, type FixtureSkill, type Reply } from './fixtures/skills-read-brain.ts';

/** Every field a v2 reply may carry. Clients refuse a reply with any other, so a new field is a contract change. */
const ITEM_FIELDS = ['allow_follow', 'assets_manifest', 'audience', 'brain_id', 'content_digest', 'declared_tools', 'delivery', 'depends_on', 'description', 'grants_execution_authority', 'mutating', 'name', 'pack_id', 'policy_epoch',
  'qualified_id', 'requirements', 'revision', 'source_id', 'source_incarnation', 'triggers', 'trust', 'unavailable_requirements', 'unavailable_tools', 'usable', 'usable_tools', 'when_to_use', 'writes_pages'];
const LIST_FIELDS = ['brain_id', 'not_modified', 'policy_epoch', 'schema_version', 'serving_epoch', 'skills', 'view_token'];
const FILE_FIELDS = ['content_digest', 'file_class', 'media_type', 'path', 'sha256', 'size'];
const ASSET_FIELDS = ['brain_id', 'content', 'content_digest', 'encoding', 'grants_execution_authority', 'media_type', 'name', 'pack_id', 'path', 'qualified_id', 'revision', 'schema_version', 'sha256', 'size', 'source_id', 'source_incarnation', 'trust'];
const fields = (value: object) => Object.keys(value).sort();
const denied = (r: Reply, code: string, legacy = 'permission_denied') => {
  expect({ code: r.code, error: r.error }).toEqual({ code, error: legacy });
  expect(r.meta?.brain_hot_memory).toBeUndefined();
};

function suite(databaseUrl?: string) {
  const it = (name: string, run: (brain: Brain) => Promise<void>) => test(name, () => withBrain(run, databaseUrl), 120_000);

  it('each role lists exactly its skills, digests, manifests and policy epoch', async b => {
    for (const [role, count] of [['role_worker_a', 8], ['role_worker_b', 1], ['role_empty', 0]] as const) {
      const expected = FIXTURE.roles[role];
      const r = await b.call(role, 'list_skills', { schema_version: 2, limit: 100 });
      const list = r.body as SharedSkillList;
      expect(list.skills).toHaveLength(count);
      expect({ v: list.schema_version, brain: list.brain_id, changed: list.not_modified, epoch: list.policy_epoch, serving: list.serving_epoch })
        .toEqual({ v: 2, brain: BRAIN_ID, changed: false, epoch: expected.aggregate_policy_epoch, serving: FIXTURE.brain.serving_epoch });
      const byId = new Map(list.skills.map(s => [s.qualified_id, s as unknown as Record<string, unknown>]));
      for (const want of expected.expected_allowlist) {
        const got = byId.get(live(want.qualified_id))!;
        expect(Object.fromEntries(Object.keys(want).map(key => [key, got[key]]))).toEqual(JSON.parse(live(JSON.stringify(want)).replaceAll(FIXTURE.brain.brain_id, BRAIN_ID)));
      }
      for (const s of list.skills) {
        expect([s.trust, s.grants_execution_authority]).toEqual(['untrusted_remote', false]);
        expect(s.when_to_use).toBe([...FIXTURE.published_skills].find(f => live(f.qualified_id) === s.qualified_id)!.when_to_use);
      }
      for (const hidden of expected.must_never_appear_qualified_ids) expect(r.text).not.toContain(live(hidden));
      expect(r.meta?.brain_hot_memory).toBeUndefined();
    }
  });

  it('the request whose reply once carried a field clients refuse now answers without it', async b => {
    const before = JSON.parse(readFileSync(new URL('./fixtures/skills-read-extra-field-reply.json', import.meta.url), 'utf8'));
    const page = JSON.parse(before.reply.content[0].text);
    const [old] = page.skills;
    expect(fields(old)).toEqual([...ITEM_FIELDS, before.refused_field].sort());
    const now = (await b.call('role_worker_a', before.request.name, before.request.arguments)).body.skills.find((s: any) => s.qualified_id === old.qualified_id);
    const { [before.refused_field]: _refused, audience: _audience, ...kept } = old;
    const { audience: _now, ...sent } = now;
    expect(sent).toEqual(kept);
    expect(fields(now)).toEqual(ITEM_FIELDS);
  });

  it('V1: the canary skill runs from its pinned text and asset', async b => {
    const v = FIXTURE.vectors.V1_canary_happy_path; const s = skill('canary-checksum-badge');
    const listed = (await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).body.skills.find((x: any) => x.name === s.name);
    const got = await b.call('role_worker_a', 'get_skill', { schema_version: 2, qualified_id: listed.qualified_id, revision: listed.revision, source_incarnation: listed.source_incarnation, expected_content_digest: listed.content_digest });
    const detail = got.body as SharedSkillDetail;
    expect(detail.content_digest).toBe(s.content_digest);
    expect(skillContentDigest(detail.files)).toBe(s.content_digest);
    expect(detail.body).toBe(s.files[0]!.content_utf8);
    expect(detail.body.startsWith('---\n')).toBe(true);
    expect(sha256(detail.body)).toBe(detail.body_sha256);
    const reworded = detail.files.map(f => f.path === s.files[0]!.path ? { ...f, sha256: sha256(detail.body.replace('description: ', 'description: Edited ')) } : f);
    expect(skillContentDigest(reworded)).not.toBe(s.content_digest);
    expect(detail.files.every(f => f.content_digest === `sha256:${f.sha256}`)).toBe(true);
    const asset = await b.call('role_worker_a', 'get_skill_asset', pin(s, { path: listed.assets_manifest[0].path, expected_sha256: listed.assets_manifest[0].sha256 }));
    const bytes = Buffer.from(asset.body.content, 'base64');
    expect({ digest: asset.body.content_digest, size: asset.body.size, id: asset.body.qualified_id, trust: asset.body.trust, authority: asset.body.grants_execution_authority })
      .toEqual({ digest: `sha256:${sha256(bytes)}`, size: bytes.length, id: live(s.qualified_id), trust: 'untrusted_remote', authority: false });
    const prefix = sha256(v.input).slice(0, 8);
    expect(prefix).toBe(v.input_sha256_prefix_8);
    expect(bytes.toString('utf8').trim().replace('{{input}}', v.input).replace('{{sha256_prefix_8}}', prefix)).toBe(v.expected_output);
    for (const r of [got, asset]) expect(r.meta?.brain_hot_memory).toBeUndefined();
    expect(sha256(Buffer.concat([bytes, Buffer.from(FIXTURE.vectors.V6_digest_tampering_client_check.tampered_byte_suffix)]))).not.toBe(asset.body.sha256);
  });

  it('V2: if_view_token answers not_modified only while the caller is authorized and nothing changed', async b => {
    const first = (await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).body;
    const again = await b.call('role_worker_a', 'list_skills', { schema_version: 2, if_view_token: first.view_token });
    expect(again.body).toEqual({ schema_version: 2, brain_id: BRAIN_ID, not_modified: true, view_token: first.view_token, policy_epoch: first.policy_epoch, serving_epoch: first.serving_epoch, skills: [] });
    expect((await b.call('role_worker_b', 'list_skills', { schema_version: 2, if_view_token: first.view_token })).body.not_modified).toBe(false);
    denied(await b.call('role_worker_a', 'list_skills', { schema_version: 2, if_view_token: first.view_token, cursor: 'x' }), 'invalid_params', 'invalid_params');
    await setPolicy(b.engine, 'source_alpha', p => ({ ...p, classes: ['prose'] }));
    const tightened = (await b.call('role_worker_a', 'list_skills', { schema_version: 2, if_view_token: first.view_token })).body;
    expect(tightened.not_modified).toBe(false);
    expect(tightened.skills.find((s: any) => s.name === 'canary-checksum-badge')).toMatchObject({ assets_manifest: [], delivery: 'prose_only' });
    await b.engine.executeRaw('UPDATE oauth_clients SET deleted_at=now() WHERE client_id=$1', [b.clients.role_worker_a.id]);
    denied(await b.call('role_worker_a', 'list_skills', { schema_version: 2, if_view_token: tightened.view_token }), 'skill_revoked');
  });

  it('V3: a revoked client, a narrowed client, a deleted skill and unpublished skills all read skill_revoked', async b => {
    const s = skill('canary-checksum-badge');
    await write(b.engine, 'UPDATE shared_skill_heads SET deleted=true WHERE name=$1', ['mutable-epoch-skill']);
    denied(await b.call('role_worker_a', 'get_skill', pin(skill('mutable-epoch-skill'))), 'skill_revoked');
    await b.engine.setConfig('mcp.publish_skills', 'false');
    denied(await b.call('role_worker_a', 'get_skill', pin(s)), 'skill_revoked');
    denied(await b.call('reader', 'get_skill', pin(s)), 'permission_denied');
    await b.engine.setConfig('mcp.publish_skills', 'true');
    await b.engine.executeRaw("UPDATE oauth_clients SET scope='skills_member_self' WHERE client_id=$1", [b.clients.role_worker_b.id]);
    denied(await b.call('role_worker_b', 'list_skills', { schema_version: 2 }), 'skill_revoked');
    await b.engine.executeRaw('UPDATE oauth_clients SET deleted_at=now() WHERE client_id=$1', [b.clients.role_worker_a.id]);
    for (const r of [await b.call('role_worker_a', 'get_skill', pin(s)), await b.call('role_worker_a', 'get_skill_asset', pin(s, { path: s.files[1]!.path }))]) denied(r, FIXTURE.vectors.V3_revocation_after_warm_cache.expected_error_code);
  });

  it('V4: a required dependency that is hidden, repinned or missing denies the parent and names nothing', async b => {
    const parent = skill('dep-parent-checklist'); const child = skill('dep-child-helper');
    const ok = await b.call('role_worker_a', 'get_skill', pin(parent));
    expect(ok.body.depends_on).toEqual([{ ...parent.depends_on[0]!, qualified_id: live(child.qualified_id) }]);
    await hideHead(b.engine, child.name);
    const refused = await b.call('role_worker_a', 'get_skill', pin(parent));
    denied(refused, FIXTURE.vectors.V4_transitive_dependency_revoked.expected_error_code);
    expect(refused.text).not.toContain(child.name);
    denied(await b.call('role_worker_a', 'get_skill', pin(child)), 'skill_policy_changed');
    const listed = await b.call('role_worker_a', 'list_skills', { schema_version: 2 });
    expect(listed.text).not.toContain(child.qualified_id.split(':').slice(-1)[0]! + '"');
    expect(listed.body.skills.find((s: any) => s.name === parent.name)).toMatchObject({ depends_on: [], usable: false });
  });

  it('a grandchild dependency, a wrong dependency digest and a dependency cycle all deny', async b => {
    const parent = skill('dep-parent-checklist'); const child = skill('dep-child-helper'); const leaf = skill('mutable-epoch-skill');
    const ref = (s: FixtureSkill, extra: Partial<SkillDependencyRef> = {}): SkillDependencyRef => ({ qualified_id: live(s.qualified_id), source_incarnation: s.source_incarnation, revision: s.revision, content_digest: s.content_digest, required: true, ...extra });
    const depend = (s: FixtureSkill, refs: SkillDependencyRef[]) => write(b.engine, "UPDATE shared_skill_revisions SET metadata=jsonb_set(metadata,'{depends_on}',$2::text::jsonb) WHERE revision=$1::uuid", [s.revision, JSON.stringify(refs)]);
    await depend(child, [ref(leaf)]);
    expect((await b.call('role_worker_a', 'get_skill', pin(parent))).code).toBeUndefined();
    await depend(child, [ref(leaf, { content_digest: `sha256:${'0'.repeat(64)}` })]);
    denied(await b.call('role_worker_a', 'get_skill', pin(parent)), 'skill_dependency_denied');
    await depend(child, [ref(leaf, { required: false, content_digest: `sha256:${'0'.repeat(64)}` })]);
    expect((await b.call('role_worker_a', 'get_skill', pin(child))).body.depends_on).toEqual([]);
    await depend(child, [ref(parent)]);
    denied(await b.call('role_worker_a', 'get_skill', pin(parent)), 'skill_dependency_denied');
    await depend(child, [ref(leaf)]); await hideHead(b.engine, leaf.name);
    denied(await b.call('role_worker_a', 'get_skill', pin(parent)), 'skill_dependency_denied');
  });

  it('V5: a stale revision, incarnation, cursor or policy fails closed and never reads the head', async b => {
    const v = FIXTURE.vectors.V5_revision_and_incarnation_mismatch; const s = skill('mutable-epoch-skill'); const canary = skill('canary-checksum-badge');
    denied(await b.call('role_worker_a', 'get_skill', pin(s, { revision: v.mutated_revision })), v.expected_error_on_stale_pin, 'revision_unavailable');
    denied(await b.call('role_worker_a', 'get_skill', { schema_version: 2, qualified_id: live(s.qualified_id) }), 'invalid_params', 'invalid_params');
    const page = (await b.call('role_worker_a', 'list_skills', { schema_version: 2, limit: 2 })).body;
    expect((await b.call('role_worker_a', 'list_skills', { schema_version: 2, limit: 2, cursor: page.next_cursor })).body.skills).toHaveLength(2);
    await setPolicy(b.engine, 'source_alpha', p => ({ ...p, classes: ['prose'] }));
    denied(await b.call('role_worker_a', 'list_skills', { schema_version: 2, limit: 2, cursor: page.next_cursor }), v.expected_error_on_stale_cursor, 'full_resync_required');
    denied(await b.call('role_worker_a', 'get_skill', pin(canary, { expected_content_digest: canary.content_digest })), v.expected_error_on_policy_tighten);
    denied(await b.call('role_worker_a', 'get_skill_asset', pin(canary, { path: canary.files[1]!.path })), 'skill_asset_not_found', 'skill_asset_not_found');
    await setPolicy(b.engine, 'source_alpha', p => ({ ...p, audiences: ['oauth_client:nobody'] }));
    denied(await b.call('role_worker_a', 'get_skill', pin(s)), v.expected_error_on_policy_tighten);
    await write(b.engine, 'UPDATE sources SET incarnation=$1::uuid WHERE id=$2', [v.rotated_source_incarnation, 'source_alpha']);
    denied(await b.call('role_worker_a', 'get_skill', pin(s)), v.expected_error_on_stale_pin, 'revision_unavailable');
  });

  it('V5: a superseded revision is refused for the skill and its assets; a read connection keeps retained revisions', async b => {
    for (const s of [skill('mutable-epoch-skill'), skill('canary-checksum-badge')]) {
      const old = (await b.call('role_worker_a', 'get_skill', pin(s))).body;
      const head = await republish(b.engine, s.name);
      const calls = [['get_skill', pin(s)], ['get_skill', pin(s, { revision: s.revision.toUpperCase() })], ['get_skill', pin(s, { expected_content_digest: s.content_digest })],
        ...s.files.map(f => ['get_skill_asset', pin(s, { path: f.path, expected_sha256: f.sha256 })] as const)] as const;
      for (const [op, args] of calls) {
        const refused = await b.call('role_worker_a', op, args);
        denied(refused, 'skill_revision_mismatch', 'revision_unavailable');
        for (const leak of [old.description, head.revision, ...s.files.map(f => f.sha256), ...s.files.map(f => Buffer.from(f.content_utf8).toString('base64'))]) expect(refused.text).not.toContain(leak);
        expect([refused.body.body, refused.body.content]).toEqual([undefined, undefined]);
      }
      const current = await b.call('role_worker_a', 'get_skill', pin(s, { revision: head.revision, expected_content_digest: head.content_digest }));
      expect(current.body).toMatchObject({ revision: head.revision, content_digest: head.content_digest });
      expect(current.body.body).toEndWith('Replaced by the owner.\n');
      expect((await b.call('role_worker_a', 'get_skill', pin(s, { revision: head.revision.toUpperCase() }))).body.revision).toBe(head.revision);
      expect((await b.call('reader', 'get_skill', pin(s))).body).toMatchObject({ revision: s.revision, body: old.body });
    }
  });

  it('V4: a replaced dependency, direct or transitive, denies its parent until the parent pins the new revision', async b => {
    const parent = skill('dep-parent-checklist'); const child = skill('dep-child-helper'); const leaf = skill('mutable-epoch-skill');
    const ref = (s: FixtureSkill, { revision, content_digest }: { revision: string; content_digest: string } = s, required = true): SkillDependencyRef => ({ qualified_id: live(s.qualified_id), source_incarnation: s.source_incarnation, revision, content_digest, required });
    const dependOn = (dep: SkillDependencyRef) => (metadata: any) => ({ ...metadata, depends_on: [dep] });
    const get = (s: FixtureSkill, revision: string, op = 'get_skill') => b.call('role_worker_a', op, pin(s, { revision, ...(op === 'get_skill_asset' ? { path: s.files[0]!.path } : {}) }));
    const listed = async () => (await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).body.skills.find((s: any) => s.name === parent.name);
    const refused = async (revision: string) => {
      for (const op of ['get_skill', 'get_skill_asset']) {
        const r = await get(parent, revision, op);
        denied(r, 'skill_dependency_denied');
        expect(r.body.why).toContain(live(child.qualified_id));
      }
    };
    expect(await listed()).toMatchObject({ depends_on: [{ revision: child.revision }], usable: true });

    let childHead = await republish(b.engine, child.name);
    await refused(parent.revision);
    expect(await listed()).toMatchObject({ depends_on: [], usable: false, unavailable_requirements: ['dependency', live(child.qualified_id)] });
    expect((await b.call('reader', 'get_skill', pin(parent))).body.depends_on).toEqual([ref(child)]);

    childHead = await republish(b.engine, child.name, dependOn(ref(leaf)));
    let parentHead = await republish(b.engine, parent.name, dependOn(ref(child, childHead)));
    expect((await get(parent, parentHead.revision)).body.depends_on).toEqual([ref(child, childHead)]);
    expect(await listed()).toMatchObject({ depends_on: [ref(child, childHead)], usable: true });

    await republish(b.engine, leaf.name);
    await refused(parentHead.revision);
    expect(await listed()).toMatchObject({ depends_on: [], usable: false, unavailable_requirements: ['dependency', live(child.qualified_id)] });

    parentHead = await republish(b.engine, parent.name, dependOn(ref(leaf, leaf, false)));
    expect((await get(parent, parentHead.revision)).body.depends_on).toEqual([]);
  });

  it('V4: the listing and the reads agree over the whole required chain, and name only dependencies the caller can list', async b => {
    const parent = skill('dep-parent-checklist'); const child = skill('dep-child-helper'); const leaf = skill('mutable-epoch-skill'); const hidden = skill('role-b-only-skill', 'source_beta');
    const id = (s: FixtureSkill) => live(s.qualified_id);
    const ref = (s: FixtureSkill, extra: Partial<SkillDependencyRef> = {}): SkillDependencyRef => ({ qualified_id: id(s), source_incarnation: s.source_incarnation, revision: s.revision, content_digest: s.content_digest, required: true, ...extra });
    const link = async (s: FixtureSkill, refs: SkillDependencyRef[]) => {
      for (const table of ['shared_skill_revisions', 'shared_skill_heads']) await write(b.engine, `UPDATE ${table} SET metadata=jsonb_set(metadata,'{depends_on}',$2::text::jsonb) WHERE name=$1 AND source_id=$3`, [s.name, JSON.stringify(refs), s.source_id]);
    };
    /** What blocks each skill, after checking that every listing shape and both reads give the same answer. */
    const blocked = async (who: 'role_worker_a' | 'reader' = 'role_worker_a') => {
      const rows = (await b.call(who, 'list_skills', { schema_version: 2, limit: 100 })).body.skills as SharedSkillList['skills'];
      const alpha = (await b.call(who, 'list_skills', { schema_version: 2, limit: 100, source_id: 'source_alpha' })).body.skills;
      expect(alpha).toEqual(rows.filter(s => s.source_id === 'source_alpha'));
      expect((await b.call(who, 'list_skills', { schema_version: 2, limit: 1 })).body.skills).toEqual(rows.slice(0, 1));
      const found: Record<string, { by: string[]; refused: string }> = {};
      for (const row of rows) {
        const at = { schema_version: 2, qualified_id: row.qualified_id, revision: row.revision };
        const got = await b.call(who, 'get_skill', at); const asset = await b.call(who, 'get_skill_asset', { ...at, path: `skills/${row.name}/SKILL.md` });
        const by = row.unavailable_requirements.filter(r => r === 'dependency' || r.startsWith('skill:'));
        expect([row.name, got.code, asset.code]).toEqual([row.name, ...(by.length ? ['skill_dependency_denied', 'skill_dependency_denied'] : [undefined, undefined])]);
        if (!by.length) { expect(got.body.depends_on).toEqual(row.depends_on); continue; }
        expect(row.usable).toBe(false);
        expect(asset.body).toEqual(got.body);
        found[row.name] = { by, refused: got.text };
      }
      return found;
    };
    const by = (found: Awaited<ReturnType<typeof blocked>>) => Object.fromEntries(Object.entries(found).map(([name, { by }]) => [name, by]));

    await link(child, [ref(leaf)]);
    expect(await blocked()).toEqual({});
    let leafHead = await republish(b.engine, leaf.name);
    let found = await blocked();
    expect(by(found)).toEqual({ [parent.name]: ['dependency', id(child)], [child.name]: ['dependency', id(leaf)] });
    expect(found[parent.name]!.refused).toContain(id(child));
    expect(found[child.name]!.refused).toContain(id(leaf));
    expect(await blocked('reader')).toEqual({});

    const childHead = await republish(b.engine, child.name, metadata => ({ ...metadata, depends_on: [ref(leaf, leafHead)] }));
    expect(by(await blocked())).toEqual({ [parent.name]: ['dependency', id(child)] });
    await republish(b.engine, parent.name, metadata => ({ ...metadata, depends_on: [ref(child, childHead)] }));
    expect(await blocked()).toEqual({});

    await link(parent, [ref(hidden)]);
    const closed = await blocked();
    expect(by(closed)).toEqual({ [parent.name]: ['dependency'] });
    expect(closed[parent.name]!.refused).not.toContain(hidden.name);
    for (const unknown of [ref(hidden, { qualified_id: `${id(hidden)}-unknown` }), ref(hidden, { revision: randomUUID() }), ref(hidden, { qualified_id: 'skill:not-an-id' })]) {
      await link(parent, [unknown]);
      expect(await blocked()).toEqual(closed);
    }
    await link(parent, [ref(hidden), ref(child)]);
    expect(by(await blocked())).toEqual({ [parent.name]: ['dependency', id(child)] });
    await link(child, [ref(hidden)]); await link(parent, [ref(child, childHead)]);
    found = await blocked();
    expect(by(found)).toEqual({ [parent.name]: ['dependency', id(child)], [child.name]: ['dependency'] });
    for (const { refused } of Object.values(found)) expect(refused).not.toContain(hidden.name);

    await link(child, [ref(leaf, { content_digest: `sha256:${'0'.repeat(64)}`, revision: leafHead.revision, required: false })]);
    expect(await blocked()).toEqual({});
    leafHead = await republish(b.engine, leaf.name, metadata => ({ ...metadata, depends_on: [ref(child, childHead)] }));
    await link(child, [ref(leaf, leafHead)]);
    expect(by(await blocked())).toEqual({ [parent.name]: ['dependency', id(child)], [child.name]: ['dependency', id(leaf)], [leaf.name]: ['dependency', id(child)] });
  });

  it('V4: a held view token for one source goes stale when a dependency in another source is replaced', async b => {
    const parent = skill('collide-slug', 'source_beta'); const leaf = skill('mutable-epoch-skill');
    const refs = JSON.stringify([{ qualified_id: live(leaf.qualified_id), source_incarnation: leaf.source_incarnation, revision: leaf.revision, content_digest: leaf.content_digest, required: true }]);
    for (const table of ['shared_skill_revisions', 'shared_skill_heads']) await write(b.engine, `UPDATE ${table} SET metadata=jsonb_set(metadata,'{depends_on}',$2::text::jsonb) WHERE name=$1 AND source_id='source_beta'`, [parent.name, refs]);
    const list = async (extra = {}) => (await b.call('role_worker_a', 'list_skills', { schema_version: 2, source_id: 'source_beta', ...extra })).body;
    const first = await list();
    expect(first.skills).toMatchObject([{ name: parent.name, usable: true }]);
    expect((await list({ if_view_token: first.view_token })).not_modified).toBe(true);
    await republish(b.engine, leaf.name);
    expect(await list({ if_view_token: first.view_token })).toMatchObject({ not_modified: false, skills: [{ name: parent.name, usable: false, unavailable_requirements: ['dependency', live(leaf.qualified_id)] }] });
  });

  it('V4: a required chain is followed to the same depth bound by the listing and the reads', async b => {
    const like = skill('dep-child-helper'); const names = Array.from({ length: SHARED_SKILL_LIMITS.closureDepth + 2 }, (_, n) => `chain-${String(n).padStart(2, '0')}`);
    const [{ metadata }] = await b.engine.executeRaw<{ metadata: any }>('SELECT metadata FROM shared_skill_revisions WHERE revision=$1::uuid', [like.revision]) as [{ metadata: any }];
    let below: SkillDependencyRef[] = [];
    for (const name of names) {
      const bytes = Buffer.from(`---\nname: ${name}\ndescription: Synthetic link\n---\nBody\n`); const revision = randomUUID();
      const files: StoredSkillFile[] = [{ path: `skills/${name}/SKILL.md`, file_class: 'prose', audience: metadata.audience, media_type: 'text/markdown', size: bytes.length, sha256: sha256(bytes), depends_on: [], content: bytes.toString('base64') }];
      await publish(b.engine, { ...like, name }, revision, { ...metadata, depends_on: below }, files);
      below = [{ qualified_id: live(like.qualified_id).replace(like.name, name), source_incarnation: like.source_incarnation, revision, content_digest: skillContentDigest(files), required: true }];
    }
    const rows = (await b.call('role_worker_a', 'list_skills', { schema_version: 2, limit: 100 })).body.skills.filter((s: any) => names.includes(s.name));
    expect(rows.map((s: any) => s.usable)).toEqual(names.map((_, n) => n <= SHARED_SKILL_LIMITS.closureDepth));
    for (const row of rows) expect((await b.call('role_worker_a', 'get_skill', { schema_version: 2, qualified_id: row.qualified_id, revision: row.revision })).code).toBe(row.usable ? undefined : 'skill_dependency_denied');
  });

  it('a request still running after its client was narrowed to skills_read carries no hot memory', async b => {
    const s = skill('canary-checksum-badge'); const auth = { ...b.clients.role_worker_a.auth, scopes: ['read', 'skills_read'] };
    for (const [op, args] of [['list_skills', { schema_version: 2 }], ['get_skill', pin(s)], ['get_skill_asset', pin(s, { path: s.files[1]!.path })]] as const) {
      const r = await b.call('role_worker_a', op, args, { auth });
      expect({ code: r.code, memory: r.meta?.brain_hot_memory }).toEqual({ code: undefined, memory: undefined });
    }
  });

  it('a connection that holds read beside skills_read gets no withdrawn skill back, on any path', async b => {
    const parent = skill('dep-parent-checklist'); const child = skill('dep-child-helper');
    const auth = { ...b.clients.role_worker_a.auth, scopes: ['skills_read', 'read'] };
    await b.engine.executeRaw("UPDATE oauth_clients SET scope='skills_read read' WHERE client_id=$1", [b.clients.role_worker_a.id]);
    const call = (name: string, args: Record<string, unknown>) => b.call('role_worker_a', name, args, { auth });
    expect((await call('get_skill', pin(parent))).code).toBeUndefined();
    await republish(b.engine, child.name);
    for (const [op, extra] of [['get_skill', {}], ['get_skill_asset', { path: child.files[0]!.path }]] as const) denied(await call(op, pin(child, extra)), 'skill_revision_mismatch', 'revision_unavailable');
    for (const [op, args] of [['get_skill', pin(parent)], ['get_skill_asset', pin(parent, { path: parent.files[0]!.path })], ['get_skill', { schema_version: 2, qualified_id: live(parent.qualified_id) }], ['get_skill', { name: parent.name }]] as const) denied(await call(op, args), 'skill_dependency_denied');
    expect((await call('list_skills', { schema_version: 2 })).body.skills.find((s: any) => s.name === parent.name)).toMatchObject({ usable: false, unavailable_requirements: ['dependency', live(child.qualified_id)] });
    const resources = createSkillResources(b.engine, async () => ({ remote: true, transport: 'http', surface: 'full', surfaceCeiling: 'full', sourceId: auth.sourceId, auth, config: { engine: b.engine.kind, embedding_disabled: true } }));
    for (const s of [parent, child]) await expect(resources.read(sharedSkillResourceUri(live(s.qualified_id), s.revision))).rejects.toThrow('Skill resource could not be read');
    expect((await b.call('reader', 'get_skill', pin(child))).body.revision).toBe(child.revision);
    expect((await b.call('reader', 'get_skill', pin(parent))).body.revision).toBe(parent.revision);
  });

  it('V5: a source_incarnation that contradicts the qualified id is a revision mismatch, for hidden and unknown skills alike', async b => {
    const s = skill('mutable-epoch-skill'); const other = FIXTURE.vectors.V5_revision_and_incarnation_mismatch.rotated_source_incarnation;
    const unknown = { ...pin(s), qualified_id: `${live(s.qualified_id)}-unknown` };
    const replies: Reply[] = [];
    for (const args of [pin(s), pin(skill('role-b-only-skill', 'source_beta')), unknown]) {
      for (const [op, extra] of [['get_skill', {}], ['get_skill_asset', { path: s.files[0]!.path }]] as const) replies.push(await b.call('role_worker_a', op, { ...args, ...extra, source_incarnation: other }));
    }
    const hidden = skill('role-b-only-skill', 'source_beta');
    const guessed = live(hidden.qualified_id).replace(hidden.source_incarnation, other);
    replies.push(await b.call('role_worker_a', 'get_skill', { ...pin(hidden), qualified_id: guessed, source_incarnation: hidden.source_incarnation }));
    for (const r of replies) { denied(r, 'skill_revision_mismatch', 'revision_unavailable'); expect(r.text).toBe(replies[0]!.text); }
    expect((await b.call('role_worker_a', 'get_skill', pin(s, { source_incarnation: s.source_incarnation }))).body.revision).toBe(s.revision);
    denied(await b.call('role_worker_a', 'get_skill', pin(s, { source_incarnation: other, name: 'canary-checksum-badge' })), 'invalid_params', 'invalid_params');
    denied(await b.call('reader', 'get_skill', pin(s, { source_incarnation: other })), 'invalid_params', 'invalid_params');
  });

  it('a wrong digest gets one answer, whether or not it describes a file this connection cannot see', async b => {
    const s = skill('canary-checksum-badge'); const path = s.files[1]!.path;
    await setPolicy(b.engine, 'source_alpha', p => ({ ...p, classes: ['prose'] }));
    const [stored] = await b.engine.executeRaw<{ metadata: unknown; files: StoredSkillFile[] }>('SELECT metadata,files FROM shared_skill_revisions WHERE revision=$1::uuid', [s.revision]);
    const text = Buffer.from('synthetic hidden text\n');
    const files = stored!.files.map(f => f.path === path ? { ...f, content: text.toString('base64'), size: text.length, sha256: sha256(text) } : f);
    const revision = randomUUID();
    await publish(b.engine, s, revision, stored!.metadata, files);
    for (const who of ['reader', 'role_worker_a'] as const) {
      const seen = await b.call(who, 'get_skill', pin(s, { revision }));
      expect(seen.body).toMatchObject({ assets_manifest: [], delivery: 'prose_only' });
      const guess = (hidden: string) => b.call(who, 'get_skill', pin(s, { revision, expected_content_digest: skillContentDigest(files.map(f => f.path === path ? { ...f, sha256: hidden } : f)) }));
      await guess('0'.repeat(64)); // A session's first refused call also carries a one-time notice about its grant.
      const right = await guess(sha256(text)); const wrong = await guess('f'.repeat(64));
      denied(right, 'skill_policy_changed');
      expect(right.text).toBe(wrong.text);
    }
  });

  it('a request still running after its client was narrowed to skills_read cannot read as the owner', async b => {
    const s = skill('owner-only-secret-procedure', 'source_private'); const { id, auth } = b.clients.role_worker_a;
    await b.engine.executeRaw("INSERT INTO access_members(id,display_name) VALUES('owner-example','Owner')");
    await b.engine.setConfig('access.owner_member', 'owner-example');
    await b.engine.executeRaw("UPDATE oauth_clients SET member_id='owner-example',federated_read='{source_alpha,source_beta,source_private}' WHERE client_id=$1", [id]);
    await setPolicy(b.engine, 'source_private', p => ({ ...p, enabled: true, classes: ['prose'], audiences: ['readers'] }));
    const [stored] = await b.engine.executeRaw<{ metadata: Record<string, unknown>; files: StoredSkillFile[] }>('SELECT metadata,files FROM shared_skill_revisions WHERE revision=$1::uuid', [s.revision]);
    await publish(b.engine, s, randomUUID(), { ...stored!.metadata, private: false, audience: ['readers'], file_policy: [{ file_class: 'prose', audience: ['readers'] }] }, stored!.files.map(f => ({ ...f, audience: ['readers'] })));
    const listed = async (scopes: string[]) => (await b.call('role_worker_a', 'list_skills', { schema_version: 2, limit: 100 }, { auth: { ...auth, allowedSources: ['source_alpha', 'source_beta', 'source_private'], scopes } })).body.skills.map((row: { source_id: string }) => row.source_id);
    for (const scopes of [['skills_read'], ['read', 'skills_read']]) {
      const sources = await listed(scopes);
      expect(sources).toContain('source_alpha');
      expect(sources).not.toContain('source_private');
    }
    await b.engine.executeRaw("UPDATE oauth_clients SET scope='read' WHERE client_id=$1", [id]);
    expect(await listed(['read'])).toContain('source_private');
  });

  it('V6: a digest the server does not hold is refused before any content', async b => {
    const s = skill('canary-checksum-badge'); const wrong = '0'.repeat(64);
    const refused = await b.call('role_worker_a', 'get_skill', pin(s, { expected_content_digest: `sha256:${wrong}` }));
    denied(refused, 'skill_revision_mismatch', 'revision_unavailable');
    expect(refused.body.body).toBeUndefined();
    denied(await b.call('role_worker_a', 'get_skill_asset', pin(s, { path: s.files[1]!.path, expected_sha256: wrong })), 'skill_revision_mismatch', 'revision_unavailable');
    denied(await b.call('role_worker_a', 'get_skill', pin(s, { expected_content_digest: wrong })), 'invalid_params', 'invalid_params');
  });

  it('V7: every memory, connector, write and admin call is refused, unknown names included', async b => {
    const others = operations.map(op => op.name).filter(name => !SKILL_READS.includes(name));
    for (const name of new Set([...FIXTURE.denied_tools, ...FIXTURE.denied_connectors, ...FIXTURE.vectors.V7_memory_denial_preflight.probe_tools, ...others, 'no_such_tool'])) {
      const r = await b.call('role_worker_a', name, { slug: 'people/alice-example', query: 'alice', source_id: 'source_private' });
      denied(r, 'scope_insufficient');
      expect(r.text).not.toMatch(/source_|alice/);
    }
  });

  it('a hidden skill reads the same as one that does not exist, even with its exact revision', async b => {
    const missing = await b.call('role_worker_a', 'get_skill', pin({ ...skill('mutable-epoch-skill'), qualified_id: skill('mutable-epoch-skill').qualified_id.replace('mutable-epoch-skill', 'never-existed') }));
    denied(missing, 'skill_not_found', 'skill_not_found');
    for (const s of [skill('role-b-only-skill', 'source_beta'), skill('disabled-draft-skill'), skill('owner-only-secret-procedure', 'source_private')]) {
      const r = await b.call('role_worker_a', 'get_skill', pin(s));
      denied(r, 'skill_not_found', 'skill_not_found');
      expect(r.body.message).toBe(missing.body.message);
    }
    denied(await b.call('role_empty', 'get_skill', pin(skill('owner-only-secret-procedure', 'source_private'))), 'skill_not_found', 'skill_not_found');
  });

  it('a skills_read caller gets version 2 only, on any tool surface', async b => {
    denied(await b.call('role_worker_a', 'list_skills', {}), 'invalid_params', 'invalid_params');
    denied(await b.call('role_worker_a', 'get_skill', { name: 'canary-checksum-badge' }), 'invalid_params', 'invalid_params');
    denied(await b.call('role_worker_a', 'list_skills', { schema_version: 2, query: 'badge' }), 'invalid_params', 'invalid_params');
    for (const surface of ['verbs', 'core', 'starter'] as const) {
      const auth = { ...b.clients.role_worker_a.auth, effectiveSurface: surface };
      expect((await b.call('role_worker_a', 'list_skills', { schema_version: 2 }, { auth, surface, surfaceCeiling: surface })).body.skills).toHaveLength(8);
    }
  });

  it('a read connection keeps the head default, its error codes and its hot memory', async b => {
    const s = skill('mutable-epoch-skill');
    const head = await b.call('reader', 'get_skill', { schema_version: 2, qualified_id: live(s.qualified_id) });
    expect(head.body.revision).toBe(s.revision);
    expect(head.body.private).toBe(false);
    expect(head.meta?.brain_hot_memory).toEqual(HOT.brain_hot_memory);
    denied(await b.call('reader', 'get_skill', pin(s, { revision: randomUUID() })), 'revision_unavailable', 'revision_unavailable');
    const verbs = { ...b.clients.reader.auth, effectiveSurface: 'verbs' as const };
    denied(await b.call('reader', 'list_skills', { schema_version: 2 }, { auth: verbs }), 'permission_denied');
  });

  it('the access-token HTTP server lists three tools, serves the canary and refuses the rest', async b => {
    const token = `synthetic-${randomUUID()}`;
    const [row] = await b.engine.executeRaw<{ id: string }>("INSERT INTO access_tokens(name,token_hash,scopes,permissions) VALUES('synthetic-skills-token',$1,ARRAY['skills_read'],$2::text::jsonb) RETURNING id",
      [hashToken(token), JSON.stringify({ source_id: ['source_alpha', 'source_beta'], allowed_operations: SKILL_READS })]);
    // The legacy token is its own principal, so give it role_worker_a's skills.
    await write(b.engine, `UPDATE shared_skill_policies SET policy=replace(policy::text,$1,$2)::jsonb`, [`oauth_client:${b.clients.role_worker_a.id}`, `legacy_token:${row!.id}`]);
    for (const table of ['shared_skill_heads', 'shared_skill_revisions']) await write(b.engine, `UPDATE ${table} SET metadata=replace(metadata::text,$1,$2)::jsonb`, [`oauth_client:${b.clients.role_worker_a.id}`, `legacy_token:${row!.id}`]);
    await write(b.engine, 'UPDATE shared_skill_revisions SET files=replace(files::text,$1,$2)::jsonb', [`oauth_client:${b.clients.role_worker_a.id}`, `legacy_token:${row!.id}`]);
    const limiter = () => new RateLimiter({ limit: 10_000, windowMs: 60_000, lruCap: 100 });
    const server = await startHttpTransport({ port: 0, engine: b.engine, surface: 'full', limiters: { ip: limiter(), token: limiter() } });
    try { await probeHttp(`http://127.0.0.1:${server.port}/mcp`, token); } finally { server.stop(true); }
  });

  it('the skills-reader profile is exactly one scope and three operations, and cannot be widened', async b => {
    const grant = resolveGrantProfile({ profile: 'skills-reader', sourceId: 'source_alpha', federatedRead: ['source_alpha', 'source_beta'] });
    expect({ scopes: grant.scopes, operations: grant.allowedOperations, reads: grant.federatedRead, prefixes: grant.boundSlugPrefixes, tools: grant.boundTools })
      .toEqual({ scopes: ['skills_read'], operations: SKILL_READS, reads: ['source_alpha', 'source_beta'], prefixes: null, tools: null });
    expect(() => resolveGrantProfile({ profile: 'skills-reader', sourceId: 'source_alpha', boundSlugPrefixes: ['notes/'] })).toThrow('skills-reader');
    const id = b.clients.role_worker_a.id;
    for (const patch of [{ scopes: ['skills_read', 'read'] }, { allowedOperations: [...SKILL_READS, 'search'] }, { boundSlugPrefixes: ['notes/'] }]) {
      await expect(rescopeClientGrant(b.engine, id, patch, { actor: 'test' })).rejects.toThrow('skills_reader_widened');
    }
    const input = { name: 'skills-only-example', harness: 'generic', profile: 'skills-reader' as const, sourceId: 'source_alpha', url: 'https://brain.example/mcp', dryRun: true };
    const planned = (await provisionHarnessGrant(b.engine, input, 'test')).grant as ClientGrant;
    expect({ scopes: planned.scopes, operations: planned.allowedOperations, reads: planned.federatedRead }).toEqual({ scopes: ['skills_read'], operations: SKILL_READS, reads: ['source_alpha'] });
    validateClientGrant(planned, await grantValidationContext(b.engine));
    await expect(provisionHarnessGrant(b.engine, { ...input, sharedSkills: 'follow' }, 'test')).rejects.toThrow('skills-reader');

    // A client that could write under its own prefix becomes a skills-reader; asking for a prefix on one is still refused.
    const { grant: coder } = await provisionHarnessGrant(b.engine, { ...input, name: 'fenced-example', profile: 'coding-agent', dryRun: false }, 'test');
    expect((coder as ClientGrant).boundSlugPrefixes).toEqual(['agents/fenced-example/']);
    const convert = { ...input, name: 'fenced-example', clientId: (coder as ClientGrant).clientId, expectedRevision: (coder as ClientGrant).revision, dryRun: false };
    await expect(provisionHarnessGrant(b.engine, { ...convert, patch: { boundSlugPrefixes: ['agents/fenced-example/'] } }, 'test')).rejects.toThrow('skills-reader takes no write prefixes');
    const converted = (await provisionHarnessGrant(b.engine, convert, 'test')).grant as ClientGrant;
    expect({ scopes: converted.scopes, prefixes: converted.boundSlugPrefixes, operations: converted.allowedOperations }).toEqual({ scopes: ['skills_read'], prefixes: null, operations: SKILL_READS });
  });
}

async function rpc(url: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  const body = JSON.parse(text.trim().startsWith('{') ? text : text.split('\n').filter(line => line.startsWith('data:')).at(-1)!.slice(5));
  return body.result ?? body;
}
async function probeHttp(url: string, token: string): Promise<void> {
  const tool = async (name: string, args: Record<string, unknown> = {}) => reply(await rpc(url, token, 'tools/call', { name, arguments: args, _meta: { hot_memory: true } }));
  const init = await rpc(url, token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
  expect(init.instructions).toContain('list_skills');
  expect(init.instructions).not.toMatch(/`(?:remember|search|recall|get_page|context_pack)`/);
  expect((await rpc(url, token, 'tools/list')).tools.map((t: { name: string }) => t.name).sort()).toEqual(SKILL_READS);
  const listed = await tool('list_skills', { schema_version: 2 });
  expect(listed.body.skills).toHaveLength(8);
  const s = skill('canary-checksum-badge');
  const got = await tool('get_skill', pin(s, { expected_content_digest: s.content_digest }));
  expect(got.body.content_digest).toBe(s.content_digest);
  const asset = await tool('get_skill_asset', pin(s, { path: s.files[1]!.path }));
  expect(asset.body.sha256).toBe(s.files[1]!.sha256);
  const resource = await rpc(url, token, 'resources/read', { uri: 'gbrain://skills' });
  expect(JSON.parse(resource.contents[0].text).skills).toHaveLength(8);
  for (const r of [listed, got, asset]) {
    expect(r.meta).toBeUndefined();
    expect(JSON.parse(r.text).content).toHaveLength(1);
  }
  expect(fields(listed.body)).toEqual(LIST_FIELDS);
  for (const item of listed.body.skills) expect(fields(item)).toEqual(ITEM_FIELDS);
  expect(fields(got.body)).toEqual([...ITEM_FIELDS, 'body', 'body_sha256', 'files', 'schema_version'].sort());
  for (const file of got.body.files) expect(fields(file)).toEqual([...FILE_FIELDS, 'audience', 'depends_on'].sort());
  for (const file of listed.body.skills.flatMap((item: any) => item.assets_manifest)) expect(fields(file)).toEqual(FILE_FIELDS);
  expect(fields(asset.body)).toEqual(ASSET_FIELDS);
  for (const name of [...FIXTURE.denied_tools, ...FIXTURE.denied_connectors]) {
    const r = await tool(name, { query: 'alice', slug: 'people/alice-example' });
    denied(r, 'scope_insufficient');
    expect(r.text).not.toMatch(/source_|alice/);
  }
}

describe('skills_read wire contract (PGLite)', () => suite());
describe.skipIf(!process.env.DATABASE_URL)('skills_read wire contract (Postgres)', () => suite(process.env.DATABASE_URL));

test('skills_read opens the three skill reads and no other operation', () => {
  expect(operations.filter(op => operationScopesAllowed(['skills_read'], op)).map(op => op.name).sort()).toEqual(SKILL_READS);
  expect(operations.filter(op => op.altReadScopes?.length).map(op => op.name).sort()).toEqual(SKILL_READS);
});

test('the fixture digests are the digests this code computes', () => {
  for (const s of [...FIXTURE.published_skills, ...FIXTURE.hidden_skills]) {
    expect(s.files.map(f => sha256(Buffer.from(f.content_utf8)))).toEqual(s.files.map(f => f.sha256));
    expect(skillContentDigest(s.files)).toBe(s.content_digest);
  }
});

test('frontmatter pins skill dependencies; plain names pin nothing and a malformed pin is refused', () => {
  const parent = skill('dep-parent-checklist').depends_on[0]!;
  const metadata = (dependency: string) => skillMetadata('alpha', [{ path: 'skills/alpha/SKILL.md', file_class: 'prose', audience: ['readers'], media_type: 'text/markdown', size: 0, sha256: '', depends_on: [],
    content: Buffer.from(`---\nname: alpha\ndescription: Synthetic\nwhen_to_use: Use in tests.\ndepends_on:\n${dependency}\n---\nBody\n`).toString('base64') }], {});
  const yaml = (digest: string) => `  - qualified_id: "${parent.qualified_id}"\n    source_incarnation: ${parent.source_incarnation}\n    revision: ${parent.revision}\n    content_digest: ${digest}`;
  expect(metadata(yaml(parent.content_digest))).toMatchObject({ when_to_use: 'Use in tests.', depends_on: [parent] });
  expect(metadata('  - beta').depends_on).toBeUndefined();
  expect(metadata('  - name: beta\n    optional: true').depends_on).toBeUndefined();
  expect(() => metadata(yaml('latest'))).toThrow('Invalid skill dependency');
});

test('the OAuth server gives a skills-reader three tools, its skills and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-skills-read-oauth-'));
  try {
    const home = join(dir, 'served'); const data = join(home, '.gbrain', 'brain.pglite'); mkdirSync(join(home, '.gbrain'), { recursive: true });
    let client!: { id: string; secret: string };
    await withBrain(async b => { client = b.clients.role_worker_a; }, undefined, data);
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: data, embedding_disabled: true, mcp: { surface: 'full' } }), { mode: 0o600 });
    const served = await startServeHttp({ cwd: home, env: keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_ENGINE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' }) as Record<string, string> });
    try {
      const minted = await fetch(`${served.base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.id, client_secret: client.secret }) });
      const token = await minted.json() as { access_token: string; scope?: string };
      expect(token.scope).toBe('skills_read');
      await probeHttp(`${served.base}/mcp`, token.access_token);
      const ingest = await fetch(`${served.base}/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'text/plain' }, body: 'synthetic' });
      expect(ingest.status).toBe(403);
      const checked = await verifyHarnessConnection({ version: 1, client_id: client.id, client_secret: client.secret, mcp_url: `${served.base}/mcp`, issuer_url: served.base, source_id: 'source_alpha', profile: 'skills-reader' });
      expect(checked.stages.map(s => [s.name, s.status])).toEqual([['transport', 'passed'], ['authentication', 'passed'], ['permissions', 'passed'], ['read', 'passed'], ['write', 'not_requested'], ['delegation_configuration', 'not_requested']]);
    } finally { await served.stop(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
