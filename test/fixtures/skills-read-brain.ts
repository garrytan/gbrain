/**
 * A brain seeded with the synthetic skill catalog in skills-read-wire-contract.json: its sources, policies, skills and one
 * `skills-reader` client per role, plus a `memory-reader` client that shares role_worker_a's skills.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { resolveGrantProfile } from '../../src/core/grants/service.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { skillContentDigest, skillMetadata } from '../../src/core/shared-skills/manifest.ts';
import type { SkillDependencyRef, StoredSkillFile } from '../../src/core/shared-skills/model.ts';
import { sha256 } from '../../src/core/persistence/digest.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall, type DispatchOpts } from '../../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { withEnv } from '../helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from '../helpers/write-attribution.ts';

interface FixtureFile { path: string; file_class: StoredSkillFile['file_class']; audience: string[]; media_type: string; size: number; sha256: string; depends_on: string[]; content_utf8: string }
export interface FixtureSkill {
  qualified_id: string; source_id: string; source_incarnation: string; pack_id: string; name: string; revision: string; content_digest: string; policy_epoch: string;
  description: string; when_to_use: string; triggers: string[]; requirements: string[]; declared_tools: string[]; audience: string[]; private: boolean; depends_on: SkillDependencyRef[]; files: FixtureFile[];
}
export type RoleName = 'role_worker_a' | 'role_worker_b' | 'role_empty';
interface FixtureRole { granted_sources: string[]; aggregate_policy_epoch: string; expected_allowlist: Array<Record<string, unknown> & { qualified_id: string }>; must_never_appear_qualified_ids: string[] }
export interface SkillsReadFixture {
  brain: { brain_id: string; serving_epoch: string; sources: Array<{ source_id: string; source_incarnation: string; owner_only: boolean; policy_epoch: string; policy: Record<string, unknown> & { audiences: string[] } }> };
  roles: Record<RoleName, FixtureRole>; published_skills: FixtureSkill[]; hidden_skills: FixtureSkill[]; denied_tools: string[]; denied_connectors: string[];
  vectors: Record<string, any>;
}
export const FIXTURE = JSON.parse(readFileSync(new URL('./skills-read-wire-contract.json', import.meta.url), 'utf8')) as SkillsReadFixture;
export const ROLES = Object.keys(FIXTURE.roles) as RoleName[];
export const SKILL_READS = ['get_skill', 'get_skill_asset', 'list_skills'];
/** The brain id column is a UUID; the fixture's readable id maps to this one inside qualified ids. */
export const BRAIN_ID = '40000000-0000-4000-8000-000000000001';
export const live = (qualifiedId: string, fixture = FIXTURE) => qualifiedId.replace(fixture.brain.brain_id, BRAIN_ID);
export const skill = (name: string, source = 'source_alpha') => [...FIXTURE.published_skills, ...FIXTURE.hidden_skills].find(s => s.name === name && s.source_id === source)!;
export const HOT = { brain_hot_memory: { facts: ['synthetic private fact'] } };

export interface Reply { body: any; code?: string; error?: string; meta: Record<string, unknown> | undefined; text: string }
export interface Brain {
  engine: BrainEngine; dir: string; clients: Record<RoleName | 'reader', { id: string; secret: string; auth: AuthInfo }>;
  call(who: RoleName | 'reader', name: string, args?: Record<string, unknown>, opts?: Partial<DispatchOpts>): Promise<Reply>;
}
export const pin = (s: FixtureSkill, extra: Record<string, unknown> = {}) => ({ schema_version: 2, qualified_id: live(s.qualified_id), revision: s.revision, ...extra });
export const reply = (result: { content: Array<{ text?: string }>; isError?: boolean; _meta?: Record<string, unknown> }): Reply => {
  const text = result.content[0]!.text!; const body = JSON.parse(text);
  return { body, text: JSON.stringify(result), meta: result._meta, ...(result.isError ? { code: body.code, error: body.error } : {}) };
};

export async function withBrain(run: (brain: Brain) => Promise<void>, databaseUrl?: string, databasePath?: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-skills-read-'));
  try {
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine(databaseUrl, databasePath);
      try { await run(await seed(isolated.engine, dir)); }
      finally { await disposePersistenceConsumer(isolated.engine); await isolated.close(); }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function seed(engine: BrainEngine, dir: string, fixture: SkillsReadFixture = FIXTURE): Promise<Brain> {
  await engine.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid', [BRAIN_ID]);
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw("SELECT set_config('gbrain.writer_quiesced','true',true)");
    await tx.executeRaw('UPDATE persistence_brain SET enabled=true,skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
  });
  await write(engine, 'UPDATE shared_skill_state SET serving_epoch=$1::uuid', [fixture.brain.serving_epoch]);
  await engine.setConfig('mcp.publish_skills', 'true');
  await engine.setConfig('mcp.skills_only_access', 'true');
  for (const source of fixture.brain.sources) {
    await write(engine, 'INSERT INTO sources(id,name,incarnation,config) VALUES($1,$1,$2::uuid,$3::text::jsonb)',
      [source.source_id, source.source_incarnation, JSON.stringify({ owner_only: source.owner_only })]);
  }
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = async (name: string, profile: 'skills-reader' | 'memory-reader', sources: string[]) => {
    const grant = resolveGrantProfile({ profile, sourceId: sources[0]!, federatedRead: sources });
    const made = await provider.registerClientManual(name, ['client_credentials'], grant.scopes!.join(' '), [], sources[0]!, sources, 'client_secret_post', undefined, grant);
    const { access_token } = await provider.exchangeClientCredentials(made.clientId, made.clientSecret!);
    return { id: made.clientId, secret: made.clientSecret!, auth: await provider.verifyAccessToken(access_token) as unknown as AuthInfo };
  };
  const clients = { reader: await client('synthetic-memory-reader', 'memory-reader', ['source_alpha', 'source_beta']) } as Brain['clients'];
  for (const role of ROLES) clients[role] = await client(role.replaceAll('_', '-'), 'skills-reader', fixture.roles[role].granted_sources);
  // The memory reader shares role_worker_a's skills, so both kinds of connection read one catalog.
  const audience = (names: string[]) => names.flatMap(name => name === 'readers' ? ['readers'] : [`oauth_client:${clients[name as RoleName].id}`, ...(name === 'role_worker_a' ? [`oauth_client:${clients.reader.id}`] : [])]).sort();
  for (const source of fixture.brain.sources) {
    const policy = JSON.stringify({ ...source.policy, audiences: audience(source.policy.audiences) });
    await write(engine, 'INSERT INTO shared_skill_policies(source_id,source_incarnation,epoch,policy) VALUES($1,$2::uuid,$3::uuid,$4::text::jsonb)', [source.source_id, source.source_incarnation, source.policy_epoch, policy]);
    await write(engine, "INSERT INTO shared_skill_policy_audit(source_id,source_incarnation,principal_kind,principal_id,previous_epoch,epoch,policy) VALUES($1,$2::uuid,'local_cli','synthetic','consent-required',$3::uuid,$4::text::jsonb)",
      [source.source_id, source.source_incarnation, source.policy_epoch, policy]);
  }
  for (const s of [...fixture.published_skills, ...fixture.hidden_skills]) {
    const files: StoredSkillFile[] = s.files.map(({ content_utf8, ...file }) => ({ ...file, audience: audience(file.audience), content: Buffer.from(content_utf8).toString('base64') }));
    const metadata = { ...skillMetadata(s.name, files, { description: s.description, triggers: s.triggers, private: s.private }), when_to_use: s.when_to_use, audience: audience(s.audience),
      depends_on: s.depends_on.map(ref => ({ ...ref, qualified_id: live(ref.qualified_id, fixture) })) };
    await publish(engine, s, s.revision, metadata, files);
  }
  const call: Brain['call'] = async (who, name, args = {}, opts = {}) => {
    const auth = opts.auth ?? clients[who].auth;
    return reply(await dispatchToolCall(engine, name, args, { remote: true, transport: 'http', surface: 'full', surfaceCeiling: 'full', sourceId: auth.sourceId, auth,
      config: { engine: engine.kind, embedding_disabled: true }, hotMemoryOn: true, metaHook: async () => HOT, ...opts }));
  };
  return { engine, dir, clients, call };
}
/** One coordinated write; the skill tables refuse any other. */
export async function write(engine: BrainEngine, sql: string, params: unknown[] = []): Promise<void> {
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
    await withCoordinatedWrite(tx, FIXTURE.brain.sources.map(s => s.source_id), () => tx.executeRaw(sql, params), TEST_WRITE_ATTRIBUTION);
  });
}
export async function publish(engine: BrainEngine, s: Pick<FixtureSkill, 'source_id' | 'source_incarnation' | 'pack_id' | 'name' | 'policy_epoch'>, revision: string, metadata: unknown, files: StoredSkillFile[]) {
  const key = [s.source_id, s.source_incarnation, s.pack_id, s.name, revision];
  await write(engine, 'INSERT INTO shared_skill_revisions(source_id,source_incarnation,pack_id,name,revision,metadata,files,policy_epoch,request_id) VALUES($1,$2::uuid,$3,$4,$5::uuid,$6::text::jsonb,$7::text::jsonb,$8,$9::uuid)',
    [...key, JSON.stringify(metadata), JSON.stringify(files), s.policy_epoch, randomUUID()]);
  await write(engine, `INSERT INTO shared_skill_heads(source_id,source_incarnation,pack_id,name,revision,metadata,policy_epoch) VALUES($1,$2::uuid,$3,$4,$5::uuid,$6::text::jsonb,$7)
    ON CONFLICT(source_id,source_incarnation,pack_id,name) DO UPDATE SET revision=excluded.revision,metadata=excluded.metadata`, [...key, JSON.stringify(metadata), s.policy_epoch]);
}
export async function setPolicy(engine: BrainEngine, sourceId: string, change: (policy: any) => any): Promise<void> {
  const [row] = await engine.executeRaw<{ policy: any; epoch: string; source_incarnation: string }>('SELECT policy,epoch,source_incarnation FROM shared_skill_policies WHERE source_id=$1', [sourceId]);
  const epoch = randomUUID(); const policy = JSON.stringify(change(row!.policy));
  await write(engine, 'UPDATE shared_skill_policies SET policy=$2::text::jsonb,epoch=$3::uuid WHERE source_id=$1', [sourceId, policy, epoch]);
  await write(engine, "INSERT INTO shared_skill_policy_audit(source_id,source_incarnation,principal_kind,principal_id,previous_epoch,epoch,policy) VALUES($1,$2::uuid,'local_cli','synthetic',$3,$4::uuid,$5::text::jsonb)",
    [sourceId, row!.source_incarnation, row!.epoch, epoch, policy]);
}
/** Publishes a new head of a skill that this audience cannot read, leaving the old revision retained. */
export async function hideHead(engine: BrainEngine, name: string): Promise<void> {
  const s = skill(name);
  const [row] = await engine.executeRaw<{ metadata: any; files: StoredSkillFile[] }>('SELECT metadata,files FROM shared_skill_revisions WHERE revision=$1::uuid', [s.revision]);
  await publish(engine, s, randomUUID(), { ...row!.metadata, audience: ['oauth_client:nobody'], file_policy: [{ file_class: 'prose', audience: ['oauth_client:nobody'] }] }, row!.files.map(f => ({ ...f, audience: ['oauth_client:nobody'] })));
}
/** Publishes a changed SKILL.md over a skill for the same audience, leaving the old revision retained. Returns the new head's pin fields. */
export async function republish(engine: BrainEngine, name: string, change: (metadata: any) => any = m => m, source?: string): Promise<{ revision: string; content_digest: string }> {
  const s = skill(name, source); const revision = randomUUID();
  const [row] = await engine.executeRaw<{ metadata: any; files: StoredSkillFile[] }>('SELECT r.metadata,r.files FROM shared_skill_heads h JOIN shared_skill_revisions r USING(source_id,source_incarnation,pack_id,name,revision) WHERE h.name=$1 AND h.source_id=$2', [name, s.source_id]);
  const files = row!.files.map(file => {
    if (file.path !== `skills/${name}/SKILL.md`) return file;
    const bytes = Buffer.concat([Buffer.from(file.content, 'base64'), Buffer.from('\nReplaced by the owner.\n')]);
    return { ...file, content: bytes.toString('base64'), size: bytes.length, sha256: sha256(bytes) };
  });
  await publish(engine, s, revision, change(row!.metadata), files);
  return { revision, content_digest: skillContentDigest(files) };
}
