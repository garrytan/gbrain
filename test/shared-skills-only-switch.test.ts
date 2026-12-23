/**
 * mcp.skills_only_access: the switch that lets a skills_read connection read anything at all.
 *
 * Protects: on a new brain and on one that already published skills, a skills-only connection sees no skill and no
 * skill tool until the owner turns the switch on, and none again once it is off; a read connection keeps what it had,
 * and its replies say nothing about a skill it cannot see. Every record is synthetic. With DATABASE_URL set, each case
 * also runs on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { filterCallableOperations } from '../src/core/harness/capabilities.ts';
import { publishGatesFromDisabled } from '../src/core/ops/callable.ts';
import type { SkillDependencyRef } from '../src/core/shared-skills/model.ts';
import { disabledOpsForPublishGates } from '../src/mcp/publish-gates.ts';
import { createSkillResources, sharedSkillResourceUri } from '../src/mcp/skill-resources.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { startServeHttp } from './helpers/serve-http.ts';
import { FIXTURE, SKILL_READS, live, pin, republish, reply, setPolicy, skill, withBrain, write, type Brain } from './fixtures/skills-read-brain.ts';

const SWITCH = 'mcp.skills_only_access';
const hiddenSkills = [skill('role-b-only-skill', 'source_beta'), skill('disabled-draft-skill'), skill('owner-only-secret-procedure', 'source_private')];
const names = [...FIXTURE.published_skills, ...FIXTURE.hidden_skills].map(s => s.name);

/** The tools a connection is listed, and its skill resources, as every transport computes them. */
async function seen(b: Brain, who: 'role_worker_a' | 'reader', engine: BrainEngine = b.engine, mcp: Record<string, boolean> = {}): Promise<{ tools: string[]; resources: number }> {
  const auth = b.clients[who].auth; const config = { engine: b.engine.kind, embedding_disabled: true, mcp };
  const publishGates = publishGatesFromDisabled(operations, await disabledOpsForPublishGates(engine, config, { transport: 'http', auth }));
  const tools = filterCallableOperations(operations, { transport: 'http', surface: 'full', surfaceCeiling: 'full', scopes: auth.scopes, publishGates }).map(op => op.name).sort();
  const resources = createSkillResources(engine, async () => ({ remote: true, transport: 'http', surface: 'full', surfaceCeiling: 'full', sourceId: auth.sourceId, auth, config }));
  return { tools, resources: (await resources.list()).length };
}

function suite(databaseUrl?: string) {
  const it = (name: string, run: (brain: Brain) => Promise<void>) => test(name, () => withBrain(run, databaseUrl), 120_000);

  it('while the switch is unset, false or unreadable, a skills-only connection sees no skill and no skill tool', async b => {
    const s = skill('canary-checksum-badge'); const [hidden] = hiddenSkills;
    const held = (await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).body;
    expect(held.skills).toHaveLength(8);
    const reader = (await b.call('reader', 'list_skills', { schema_version: 2, limit: 100 })).body;
    const readerTools = (await seen(b, 'reader')).tools;
    expect(await seen(b, 'role_worker_a')).toEqual({ tools: SKILL_READS, resources: 1 });

    const unreadable = new Proxy(b.engine, { get: (target, key) => key === 'getConfig'
      ? async (name: string) => { if (name === SWITCH) throw new Error('synthetic read failure'); return target.getConfig(name); }
      : typeof (target as any)[key] === 'function' ? (target as any)[key].bind(target) : (target as any)[key] });
    expect(await seen(b, 'role_worker_a', unreadable, { skills_only_access: true })).toEqual({ tools: [], resources: 0 });

    for (const value of [null, 'false', '', 'yes', 'TRUE']) {
      if (value === null) await b.engine.unsetConfig(SWITCH); else await b.engine.setConfig(SWITCH, value);
      expect(await b.engine.getConfig('mcp.publish_skills')).toBe('true');
      expect(await seen(b, 'role_worker_a')).toEqual({ tools: [], resources: 0 });
      const missing = { ...pin(s), qualified_id: `${live(s.qualified_id)}-unknown` };
      for (const calls of [
        [['list_skills', { schema_version: 2 }], ['list_skills', { schema_version: 2, if_view_token: held.view_token }], ['list_skills', { schema_version: 2, source_id: 'source_private' }]],
        [['get_skill', pin(s)], ['get_skill', pin(hidden!)], ['get_skill', missing]],
        [['get_skill_asset', pin(s, { path: s.files[1]!.path })], ['get_skill_asset', pin(hidden!, { path: hidden!.files[0]!.path })], ['get_skill_asset', { ...missing, path: s.files[1]!.path }]],
      ] as const) {
        const replies = await Promise.all(calls.map(([op, args]) => b.call('role_worker_a', op, args)));
        for (const r of replies) {
          expect({ code: r.code, error: r.error }).toEqual({ code: 'skill_revoked', error: 'permission_denied' });
          expect(r.text).toBe(replies[0]!.text);
          for (const name of names) expect(r.text).not.toContain(name);
        }
      }
      for (const [op, args] of [['list_skills', {}], ['get_skill', { name: s.name }]] as const) {
        const r = await b.call('role_worker_a', op, args);
        expect(r.code).toBeDefined();
        expect(r.text).not.toMatch(/source_|description/);
      }
      const auth = b.clients.role_worker_a.auth;
      const resources = createSkillResources(b.engine, async () => ({ remote: true, transport: 'http', surface: 'full', surfaceCeiling: 'full', sourceId: auth.sourceId, auth, config: { engine: b.engine.kind, embedding_disabled: true } }));
      for (const uri of ['gbrain://skills', sharedSkillResourceUri(live(s.qualified_id), s.revision)]) await expect(resources.read(uri)).rejects.toThrow('Unknown or unavailable skill resource');
      // A token issued with read, whose client has since been narrowed to skills_read, is a skills-only connection too.
      const narrowed = await b.call('role_worker_a', 'list_skills', { schema_version: 2 }, { auth: { ...auth, scopes: ['read', 'skills_read'] } });
      expect({ code: narrowed.code, skills: narrowed.body?.skills }).toEqual({ code: 'skill_revoked', skills: undefined });
      expect((await b.call('reader', 'list_skills', { schema_version: 2, limit: 100 })).body).toEqual(reader);
      expect((await seen(b, 'reader')).tools).toEqual(readerTools);
    }

    await b.engine.setConfig(SWITCH, 'true');
    expect((await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).body).toEqual(held);
    await b.engine.setConfig('mcp.publish_skills', 'false');
    expect(await seen(b, 'role_worker_a')).toEqual({ tools: [], resources: 0 });
    expect((await b.call('role_worker_a', 'list_skills', { schema_version: 2 })).code).toBe('skill_revoked');
  });

  it('a read connection learns nothing about a skill or a file it cannot see', async b => {
    const list = async () => (await b.call('reader', 'list_skills', { schema_version: 2, limit: 100 })).body;
    const parent = skill('dep-parent-checklist'); const canary = skill('canary-checksum-badge');
    const before = await list();
    const text = JSON.stringify(before);
    for (const s of hiddenSkills) for (const secret of [live(s.qualified_id), s.revision, s.content_digest, s.description]) expect(text).not.toContain(secret);
    await republish(b.engine, 'role-b-only-skill', undefined, 'source_beta');
    expect(await list()).toEqual(before);

    const link = async (ref: SkillDependencyRef) => {
      for (const table of ['shared_skill_revisions', 'shared_skill_heads']) await write(b.engine, `UPDATE ${table} SET metadata=jsonb_set(metadata,'{depends_on}',$2::text::jsonb) WHERE name=$1`, [parent.name, JSON.stringify([ref])]);
      const row = (await list()).skills.find((s: any) => s.name === parent.name);
      return [row, await b.call('reader', 'get_skill', pin(parent))];
    };
    const [hidden] = hiddenSkills;
    const ref = { qualified_id: live(hidden!.qualified_id), source_incarnation: hidden!.source_incarnation, revision: hidden!.revision, content_digest: hidden!.content_digest, required: true };
    await link(ref); // A session's first refused call also carries a one-time notice about its grant.
    const forHidden = await link(ref);
    expect(JSON.stringify(forHidden)).not.toContain(hidden!.name);
    expect(await link({ ...ref, qualified_id: `${ref.qualified_id}-unknown` })).toEqual(forHidden);
    expect(await link({ ...ref, revision: randomUUID() })).toEqual(forHidden);

    await setPolicy(b.engine, 'source_alpha', p => ({ ...p, classes: ['prose'] }));
    const narrowed = await list();
    expect(narrowed.skills.find((s: any) => s.name === canary.name)).toMatchObject({ assets_manifest: [], delivery: 'prose_only' });
    await write(b.engine, "UPDATE shared_skill_revisions SET files=jsonb_set(files,'{1,sha256}',to_jsonb($2::text)) WHERE revision=$1::uuid", [canary.revision, 'f'.repeat(64)]);
    expect(await list()).toEqual(narrowed);
  });
}

describe('skills-only switch (PGLite)', () => suite());
describe.skipIf(!process.env.DATABASE_URL)('skills-only switch (Postgres)', () => suite(process.env.DATABASE_URL));

test('a brain made by gbrain init serves a skills-only key nothing, also after post-upgrade, until the owner sets the switch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-skills-switch-'));
  try {
    const home = join(dir, 'served'); mkdirSync(home, { recursive: true });
    const env = keylessBrainEnv(process.env, home, { GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_ENGINE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' }) as Record<string, string>;
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts'), ...args], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { out: out.trim(), err, code };
    };
    const init = await cli('init', '--pglite', '--no-embedding', '--json');
    expect({ code: init.code, err: init.code ? init.err : '' }).toEqual({ code: 0, err: '' });
    const configFile = join(home, '.gbrain', 'config.json');
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    expect({ published: config.mcp?.publish_skills, skillsOnly: config.mcp?.skills_only_access }).toEqual({ published: true, skillsOnly: undefined });

    let client!: { id: string; secret: string };
    await withBrain(async b => { client = b.clients.role_worker_a; await b.engine.unsetConfig(SWITCH); await b.engine.unsetConfig('mcp.publish_skills'); }, undefined, config.database_path);

    const probe = async () => {
      const served = await startServeHttp({ cwd: home, env });
      try {
        const minted = await fetch(`${served.base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client.id, client_secret: client.secret }) });
        const { access_token } = await minted.json() as { access_token: string };
        const rpc = async (method: string, params: Record<string, unknown> = {}) => {
          const response = await fetch(`${served.base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
          const text = await response.text(); const data = text.split('\n').find(line => line.startsWith('data:'));
          return JSON.parse(data ? data.slice(5) : text).result;
        };
        const start = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
        const listed = reply(await rpc('tools/call', { name: 'list_skills', arguments: { schema_version: 2 } }));
        const uris = (await rpc('resources/list')).resources.map((r: { uri: string }) => r.uri) as string[];
        const about = JSON.parse((await rpc('resources/read', { uri: 'gbrain://capabilities' })).contents[0].text);
        for (const name of names) expect(JSON.stringify(about)).not.toContain(name);
        return { mentions: /list_skills|get_skill/.test(start.instructions ?? ''), available: about.available_operations.sort(), catalog: about.shared_skills.catalog,
          tools: (await rpc('tools/list')).tools.map((t: { name: string }) => t.name).sort(),
          resources: uris.filter(uri => uri === 'gbrain://skills').length, skills: listed.code ?? listed.body.skills.length };
      } finally { await served.stop(); }
    };
    const off = { mentions: false, available: [], catalog: false, tools: [], resources: 0, skills: 'skill_revoked' };
    expect(await probe()).toEqual(off);
    const upgraded = await cli('post-upgrade', '--no-autopilot-install');
    expect({ code: upgraded.code, err: upgraded.code ? upgraded.err : '' }).toEqual({ code: 0, err: '' });
    expect((await cli('config', 'get', SWITCH)).code).not.toBe(0);
    expect(await probe()).toEqual(off);
    expect((await cli('config', 'set', SWITCH, 'true')).code).toBe(0);
    expect(await probe()).toEqual({ mentions: true, available: SKILL_READS, catalog: true, tools: SKILL_READS, resources: 1, skills: 8 });
    expect((await cli('config', 'set', SWITCH, 'false')).code).toBe(0);
    expect(await probe()).toEqual(off);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 240_000);
