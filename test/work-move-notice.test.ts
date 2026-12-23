/** Moving a client from memory to work clears its operation list; every command that can do it says so. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { runAuth } from '../src/commands/auth.ts';
import { mountAdminGrantDiscovery, mountAdminGrantEdits } from '../src/commands/serve-http-grants.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { rescopeClientGrant, type GrantPatch } from '../src/core/grants/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gb-work-move-'));
const config = { engine: 'pglite' as const, database_path: join(root, 'db') };
const LIMITED: GrantPatch = { allowedOperations: ['search', 'get_page'], takesHolders: ['alice-example'] };
let n = 0;

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await engine.disconnect(); }
}

async function client(engine: BrainEngine, patch: GrantPatch = LIMITED, scopes = 'read write'): Promise<string> {
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine) });
  const { clientId } = await provider.registerClientManual(`client-${++n}`, ['client_credentials'], scopes, [], 'default', ['default']);
  if (Object.keys(patch).length) await rescopeClientGrant(engine, clientId, patch, { actor: 'test' });
  return clientId;
}

async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
  try { await withEnv({ GBRAIN_HOME: root, HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined }, run); }
  finally { log.mockRestore(); }
  return lines.join('\n');
}

const notices = (id: string, gone = 'is gone') => [
  `The old list of allowed operations ${gone}: it was made for memory, and this client is moving to work, where it can use every work tool its scopes allow. `
    + `To set a new list: gbrain auth rescope --client ${id} --operations <work_tool,...>. The old list comes back if the client moves back to memory.`,
  `The old list of takes holders ${gone}. It comes back if the client moves back to memory.`,
];

beforeAll(async () => {
  mkdirSync(join(root, '.gbrain'), { recursive: true });
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify(config));
  await withBrain(engine => engine.initSchema());
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('gbrain auth rescope, as text and as JSON, before and after the change', async () => {
  const id = await withBrain(engine => client(engine));
  const move = ['rescope', '--client', id, '--scopes', 'work_read work_claim'];
  const preview = await printed(() => runAuth([...move, '--dry-run']));
  for (const line of notices(id, 'would be gone')) expect(preview).toContain(line);
  expect(JSON.parse(await printed(() => runAuth([...move, '--dry-run', '--json']))).notices).toEqual(notices(id, 'would be gone'));
  const done = await printed(() => runAuth(move));
  for (const line of notices(id)) expect(done).toContain(line);

  await printed(() => runAuth(['rescope', '--client', id, '--operations', 'work_get_status']));
  const listed = JSON.parse(await printed(() => runAuth(['rescope', '--client', id, '--scopes', 'work_read', '--json'])));
  expect([listed.after.allowedOperations, listed.notices]).toEqual([['work_get_status'], undefined]);
}, 60_000);

test('both admin API routes', async () => {
  await withBrain(async engine => {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine) });
    const app = express();
    mountAdminGrantDiscovery(app, (_req, _res, next) => next(), engine, 'https://brain.example.com');
    mountAdminGrantEdits(app, (_req, _res, next) => next(), engine, provider);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const post = async (route: string, body: Record<string, unknown>) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/api/${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
      const [edited, granted] = [await client(engine), await client(engine)];
      for (const [dryRun, gone] of [[true, 'would be gone'], [false, 'is gone']] as const) {
        expect(await post('rescope-client', { clientId: edited, scopes: ['work_read'], dryRun })).toMatchObject({ notices: notices(edited, gone) });
        expect(await post('grants', { name: 'work-example', harness: 'generic', url: 'https://brain.example.com/mcp', clientId: granted, patch: { scopes: ['work_read'] }, dryRun })).toMatchObject({ notices: notices(granted, gone) });
      }
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
}, 60_000);

test('nothing is said when nothing was cleared', async () => {
  const [free, denied, stays] = await withBrain(async engine => [await client(engine, {}), await client(engine, { allowedOperations: [], takesHolders: [] }), await client(engine)]);
  for (const [id, scopes] of [[free, 'work_read'], [denied, 'work_read'], [stays, 'read']]) {
    expect(JSON.parse(await printed(() => runAuth(['rescope', '--client', id!, '--scopes', scopes!, '--json']))).notices).toBeUndefined();
  }
}, 60_000);
