/**
 * Shared skill resource reads over `gbrain serve --http` (serve-http-mcp.ts), the legacy bearer transport
 * (http-transport.ts) and a real `gbrain serve` stdio process (server.ts) apply the request's identity declarations
 * (X-Gbrain-On-Behalf-Of, X-Gbrain-Room, X-Gbrain-Guest and the matching request `_meta` keys) exactly as a tool call does.
 *
 * 1. Protects: a shared agent cannot read a skill body through resources/read that the same request is refused through
 *    tools/call get_skill: an audience outside the credential's may_act_for, and an owner credential speaking for an
 *    audience (which hides owner-only sources), both get the refusal on the resource path too.
 * 2. Fails when: the resource read context drops the on-behalf-of, room or guest channels, or the request `_meta`.
 * 3. Existing coverage: test/e2e/serve-http-on-behalf-of.test.ts drives tools/call only; the shared-skills transport
 *    cases read resources with no identity declaration.
 * 4. No production seam: the real serve-http app, a minted token bound with may_act_for, real skill publication, and a
 *    spawned stdio server with a registered local writer, --stdio-member and config mcp.stdio_may_act_for.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { OWNER_ONLY_FLAG } from '../src/core/access/owner-only.ts';
import { sharedSkillResourceUri } from '../src/mcp/skill-resources.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { STDIO_MAY_ACT_FOR_KEY } from '../src/core/access/audience.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { withEnv } from './helpers/with-env.ts';
import { READ_OPERATIONS } from './fixtures/shared-skills-transports.ts';

const CANARY = 'canaryprincipalonlyskillbody';
let engine: PGLiteEngine;
let server: Server;
let legacy: Awaited<ReturnType<typeof startHttpTransport>>;
let dir = '';
let base = '';
const endpoints: Record<string, string> = {};
let token = '';
let uri = '';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('eval.capture', 'false');
  dir = mkdtempSync(join(tmpdir(), 'gbrain-skill-resource-identity-'));
  const root = join(dir, 'content');
  mkdirSync(root);
  await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
  await claimWorktree(engine, 'default', root);
  await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
  await engine.setConfig('mcp.publish_skills', 'true');
  for (const member of ['alice-example', 'dan-example']) await addMember(engine, member);
  const minted = await mintLegacyToken(engine, { name: 'skill-resource-bot', takesHolders: ['world'], scopes: ['read'] });
  token = minted.token;
  await bindCredential(engine, { kind: 'token', id: String(minted.id) }, { member: 'dan-example', mayActFor: ['member:alice-example'] });
  // The skill is published only to this credential's own principal, not to every reader.
  const principal = `legacy_token:${minted.id}`;
  const local: OperationContext = { engine, config: { engine: 'pglite', embedding_disabled: true }, remote: false, sourceId: 'default',
    dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  await setSharedSkillPolicy(local, 'default', { version: 1, enabled: true, classes: ['prose'], audiences: ['readers', principal], requirements: [], allow_follow: true });
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
  await submitSharedSkillMutation(local, 'put_skill', { request_id: randomUUID(), expected_revision: null, source_id: 'default',
    source_incarnation: source.incarnation, name: 'alpha', pack_id: 'example-pack',
    files: [{ path: 'skills/alpha/SKILL.md', content: `---\nname: alpha\ndescription: Synthetic principal-only skill\ntriggers: [example task]\n---\n\n${CANARY}\n`, file_class: 'prose', audience: [principal] }] });
  const app = express();
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  base = `http://127.0.0.1:${address.port}`;
  await buildServeHttpApp(app, engine, { port: address.port, tokenTtl: 3600, enableDcr: false, publicUrl: base });
  legacy = await startHttpTransport({ port: 0, engine, surface: 'full', limiters: {
    ip: new RateLimiter({ limit: 10_000, windowMs: 60_000, lruCap: 100 }), token: new RateLimiter({ limit: 10_000, windowMs: 60_000, lruCap: 100 }) } });
  endpoints['serve --http'] = `${base}/mcp`;
  endpoints['legacy bearer transport'] = `http://127.0.0.1:${legacy.port}/mcp`;
  const skill = JSON.parse((await rpc('tools/call', { name: 'get_skill', arguments: { schema_version: 2, name: 'alpha' } })).result.content[0].text);
  uri = sharedSkillResourceUri(skill.qualified_id, skill.revision);
}, 60_000);

afterAll(async () => {
  await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
  legacy?.stop(true);
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function rpc(method: string, params: Record<string, unknown>, headers: Record<string, string> = {}, url = `${base}/mcp`) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  const line = text.split('\n').find(l => l.startsWith('data:'));
  return JSON.parse(line ? line.slice('data:'.length) : text);
}

interface Declaration { headers?: Record<string, string>; meta?: Record<string, unknown> }
/** 'body' when the answer carries the skill body, else the refusal code the answer names. */
async function outcome(kind: 'tool' | 'resource', d: Declaration, url = `${base}/mcp`): Promise<string> {
  const meta = d.meta ? { _meta: d.meta } : {};
  const out = kind === 'tool'
    ? await rpc('tools/call', { name: 'get_skill', arguments: { schema_version: 2, name: 'alpha' }, ...meta }, d.headers, url)
    : await rpc('resources/read', { uri, ...meta }, d.headers, url);
  const text = JSON.stringify(out);
  if (text.includes(CANARY)) return 'body';
  const code = /on_behalf_of_[a-z_]+|not_found|permission_denied/.exec(text);
  return code ? code[0] : 'refused';
}

const DECLARATIONS: Record<string, Declaration> = {
  none: {},
  'room header': { headers: { 'X-Gbrain-Room': 'alice-example' } },
  'room _meta': { meta: { room: ['alice-example'] } },
  'guest header': { headers: { 'X-Gbrain-Guest': 'guest-example' } },
  'permitted audience header': { headers: { 'X-Gbrain-On-Behalf-Of': 'alice-example' } },
  'permitted audience _meta': { meta: { on_behalf_of: ['alice-example'] } },
  'audience outside may_act_for header': { headers: { 'X-Gbrain-On-Behalf-Of': 'eve-example' } },
  'audience outside may_act_for _meta': { meta: { on_behalf_of: ['eve-example'] } },
};

describe('serve --http shared skill resources apply the request identity declarations', () => {
  test('an audience outside may_act_for reads no principal-only skill body through resources/read, from the header or request _meta', async () => {
    expect(await outcome('resource', {})).toBe('body');
    expect(await outcome('resource', DECLARATIONS['audience outside may_act_for header'])).toBe('on_behalf_of_not_permitted');
    expect(await outcome('resource', DECLARATIONS['audience outside may_act_for _meta'])).toBe('on_behalf_of_not_permitted');
  }, 60_000);

  test('every identity declaration gets the same answer from resources/read as from tools/call get_skill', async () => {
    for (const url of Object.values(endpoints)) {
      const tool: Record<string, string> = {};
      const resource: Record<string, string> = {};
      for (const [label, d] of Object.entries(DECLARATIONS)) {
        // The legacy transport answers every refused resource read with one generic error, so compare body versus refused.
        tool[label] = await outcome('tool', d, url) === 'body' ? 'body' : 'refused';
        resource[label] = await outcome('resource', d, url) === 'body' ? 'body' : 'refused';
      }
      expect({ url, resource }).toEqual({ url, resource: tool });
      expect(tool['audience outside may_act_for header']).toBe('refused');
    }
  }, 60_000);

  test('an owner credential speaking for an audience reads no owner-only skill source through resources/read', async () => {
    await setOwner(engine, 'dan-example');
    await engine.executeRaw(`UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{${OWNER_ONLY_FLAG}}', 'true'::jsonb) WHERE id = 'default'`);
    expect(await outcome('tool', {})).toBe('body');
    expect(await outcome('resource', {})).toBe('body');
    const audience = DECLARATIONS['permitted audience header'];
    expect(await outcome('tool', audience)).not.toBe('body');
    expect(await outcome('resource', audience)).not.toBe('body');
    expect(await outcome('resource', DECLARATIONS['permitted audience _meta'])).not.toBe('body');
  }, 60_000);
});

describe('a stdio server applies the request _meta identity declarations to shared skill resource reads', () => {
  let home = '';
  let env: Record<string, string> = {};
  beforeAll(async () => {
    home = join(dir, 'stdio-home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const databasePath = join(home, '.gbrain', 'brain.pglite');
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: databasePath,
      embedding_disabled: true, mcp: { surface: 'full' } }), { mode: 0o600 });
    env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: 'default',
      GBRAIN_ENGINE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_REMOTE_CLIENT_SECRET: undefined });
    await withEnv({ HOME: home, GBRAIN_HOME: home }, async () => {
      const brain = new PGLiteEngine();
      await brain.connect({ database_path: databasePath });
      try {
        await brain.initSchema();
        await brain.setConfig('eval.capture', 'false');
        const root = join(home, 'content');
        mkdirSync(root);
        await brain.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
        await claimWorktree(brain, 'default', root);
        await activateSharedSkillPersistence(brain, { confirmQuiesced: true });
        await brain.setConfig('mcp.publish_skills', 'true');
        for (const member of ['alice-example', 'dan-example']) await addMember(brain, member);
        await brain.setConfig(STDIO_MAY_ACT_FOR_KEY, 'alice-example');
        await setOwner(brain, 'dan-example');
        await brain.executeRaw(`UPDATE sources SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{${OWNER_ONLY_FLAG}}', 'true'::jsonb) WHERE id = 'default'`);
        const writer = await registerLocalWriter(brain, 'stdio', { sourceIds: ['default'], scopes: ['read'], operations: READ_OPERATIONS, slugPrefixes: null }, true);
        const principal = `local_stdio:${writer.id}`;
        const local: OperationContext = { engine: brain, config: { engine: 'pglite', embedding_disabled: true }, remote: false, sourceId: 'default',
          dryRun: false, logger: { info() {}, warn() {}, error() {} } };
        await setSharedSkillPolicy(local, 'default', { version: 1, enabled: true, classes: ['prose'], audiences: ['readers', principal], requirements: [], allow_follow: true });
        const [source] = await brain.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
        await submitSharedSkillMutation(local, 'put_skill', { request_id: randomUUID(), expected_revision: null, source_id: 'default',
          source_incarnation: source.incarnation, name: 'alpha', pack_id: 'example-pack',
          files: [{ path: 'skills/alpha/SKILL.md', content: `---\nname: alpha\ndescription: Synthetic principal-only skill\ntriggers: [example task]\n---\n\n${CANARY}\n`, file_class: 'prose', audience: [principal] }] });
      } finally {
        await disposePersistenceConsumer(brain);
        await brain.disconnect();
      }
    });
  }, 120_000);

  test('an audience outside mcp.stdio_may_act_for is refused, and an owner speaking for an audience gets no owner-only skill', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', join(process.cwd(), 'src', 'cli.ts'), 'serve', '--surface', 'full', '--stdio-member', 'dan-example'],
      cwd: home, env, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
    const client = new Client({ name: 'skill-resource-identity-stdio', version: '1' }, { capabilities: {} });
    try {
      await client.connect(transport, { signal: AbortSignal.timeout(60_000) });
      const answer = async (kind: 'tool' | 'resource', meta?: Record<string, unknown>): Promise<string> => {
        const extra = meta ? { _meta: meta } : {};
        const out = kind === 'tool'
          ? await client.callTool({ name: 'get_skill', arguments: { schema_version: 2, name: 'alpha' }, ...extra }, undefined, { timeout: 30_000 }).catch(e => e)
          : await client.readResource({ uri: stdioUri, ...extra }, { timeout: 30_000 }).catch(e => e);
        const text = out instanceof Error ? `${out.message} ${JSON.stringify(out)}` : JSON.stringify(out);
        if (text.includes(CANARY)) return 'body';
        const code = /on_behalf_of_[a-z_]+/.exec(text);
        return code ? code[0] : 'refused';
      };
      const tool = await client.callTool({ name: 'get_skill', arguments: { schema_version: 2, name: 'alpha' } }, undefined, { timeout: 30_000 });
      const skill = JSON.parse((tool.content as Array<{ text: string }>)[0].text);
      const stdioUri = sharedSkillResourceUri(skill.qualified_id, skill.revision);
      // The owner with no audience reads its owner-only source on both paths.
      expect({ tool: await answer('tool'), resource: await answer('resource') }).toEqual({ tool: 'body', resource: 'body' });
      // An audience outside mcp.stdio_may_act_for: refused on both paths, with the code.
      expect({ tool: await answer('tool', { on_behalf_of: ['eve-example'] }), resource: await answer('resource', { on_behalf_of: ['eve-example'] }) })
        .toEqual({ tool: 'on_behalf_of_not_permitted', resource: 'on_behalf_of_not_permitted' });
      // The owner speaking for a permitted audience: owner-only sources hide the skill on both paths.
      expect(await answer('tool', { on_behalf_of: ['alice-example'] })).not.toBe('body');
      expect(await answer('resource', { on_behalf_of: ['alice-example'] })).not.toBe('body');
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr}`);
    } finally {
      await client.close().catch(() => {});
    }
  }, 180_000);
});
