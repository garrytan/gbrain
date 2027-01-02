/**
 * Who uses each key, from where: the address, its kind and the client's own name in `mcp_request_log`, and the owner's
 * reads of them. The production app from `buildServeHttpApp` over real connections, on PGLite and PostgreSQL.
 *
 * Protects: every handler that writes the log says where the call came from; a caller cannot choose the address that is
 * written down; only the owner's admin sign-in reads it; it goes when the log's own clean-up says so. Two keys with one name
 * can be told apart, and a key that was revoked or calls too often is seen when it is tried.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MCP_LOG_RETENTION_KEY, runMcpLogRetention } from '../src/core/mcp-request-log-retention.ts';
import { readClientOpUsageWithCoverage } from '../src/core/mcp-usage.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addressKind, forwardedAddress, plainAddress, requestCaller } from '../src/core/request-caller.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../src/core/token-mint.ts';
import { writeSurfaceChangeAudit } from '../src/core/surface-audit.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = '203.0.113.7';
const CHARLIE = '2001:db8::c';
type Row = { token_name: string; operation: string; status: string; client_address: string | null; client_address_kind: string | null; client_app: string | null };
interface App { base: string; cookie: string; home: string; close: () => Promise<void> }
interface Reply { status: number; json: any; text: string }

/** One request over its own connection; `from` picks the address the connection comes from. */
function send(url: string, opts: { method?: string; headers?: Record<string, string | string[]>; body?: unknown; from?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const req = request(url, {
      method: opts.method ?? (body === undefined ? 'GET' : 'POST'), agent: false, localAddress: opts.from,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }), ...opts.headers },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; }).on('end', () => {
        let json: unknown = null;
        try { json = JSON.parse(text.startsWith('event:') ? text.trim().split('\ndata: ').at(-1)! : text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, json, text });
      });
    });
    req.on('error', reject).end(body);
  });
}

for (const kind of testBackends()) {
  describe(`the address in the request log (${kind})`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    const apps: App[] = [];

    async function open(trustProxy?: string, perMinute?: string): Promise<App> {
      const app = express();
      const server: Server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      const home = mkdtempSync(join(tmpdir(), 'key-use-'));
      const built = await withEnv({ GBRAIN_HTTP_TRUST_PROXY: trustProxy, GBRAIN_HTTP_RATE_LIMIT_TOKEN: perMinute }, () => buildServeHttpApp(app, engine, { port, tokenTtl: 3600, enableDcr: false, publicUrl: base, surface: 'full', usageGbrainHome: home } as never));
      const login = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: built.bootstrapToken }) });
      const opened = {
        base, home, cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => { rmSync(home, { recursive: true, force: true }); resolve(); }); }),
      };
      apps.push(opened);
      return opened;
    }

    const owner = (app: App, path: string, body?: unknown, headers: Record<string, string> = {}) => send(`${app.base}${path}`, { body, headers: { cookie: app.cookie, ...headers } });
    async function key(app: App, name: string, scopes = 'read write admin'): Promise<{ id: string; token: string }> {
      const made = await owner(app, '/admin/api/register-client', { name, scopes, grantTypes: ['client_credentials'] });
      expect(made.status).toBe(200);
      const { clientId, clientSecret } = made.json;
      const token = await send(`${app.base}/token`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: scopes }).toString() });
      return { id: clientId, token: token.json.access_token };
    }
    const mcp = (app: App, token: string, method: string, params?: unknown, headers: Record<string, string | string[]> = {}, from?: string) =>
      send(`${app.base}/mcp`, { from, body: { jsonrpc: '2.0', id: 1, method, params }, headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', ...headers } });
    const tool = (app: App, token: string, name: string, args: unknown = {}, headers: Record<string, string | string[]> = {}, from?: string) => mcp(app, token, 'tools/call', { name, arguments: args }, headers, from);

    /** The rows once `count` of them are there: a reply doesn't wait for its row. */
    async function rows(count: number): Promise<Row[]> {
      for (let i = 0; ; i++) {
        const found = await engine.executeRaw<Row>('SELECT token_name, operation, status, client_address, client_address_kind, client_app FROM mcp_request_log ORDER BY id');
        if (found.length >= count || i === 100) { expect(found.map(row => row.operation)).toHaveLength(count); return found; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close: closeEngine } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeEngine = () => pglite.disconnect();
      }
      await engine.setConfig('mcp.publish_memory_settings', 'true');
    }, 120_000);
    afterAll(async () => { for (const app of apps) await app.close(); await closeEngine?.(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM mcp_request_log'); });

    test('every handler that writes the log says where the call came from; the command line has no address', async () => {
      const app = await open();
      const alice = await key(app, `alice-${kind}`);
      const reader = await key(app, `reader-${kind}`, 'read');
      await engine.executeRaw('DELETE FROM mcp_request_log');
      const via = { 'x-forwarded-for': ALICE, 'user-agent': 'example-agent/1.0' };
      const expectFrom = async (operations: string[]) => {
        const log = await rows(operations.length);
        expect(log.map(row => row.operation).sort()).toEqual([...operations].sort());
        for (const row of log) expect(row).toMatchObject({ client_address: ALICE, client_address_kind: 'public', client_app: 'example-agent/1.0' });
        await engine.executeRaw('DELETE FROM mcp_request_log');
      };

      await mcp(app, alice.token, 'tools/list', undefined, via);
      await tool(app, alice.token, 'whoami', {}, via);
      await tool(app, alice.token, 'get_page', { slug: 'nobody/here' }, via);
      await tool(app, alice.token, 'no_such_tool', {}, via);
      await tool(app, reader.token, 'put_page', { slug: 'notes/x', content: 'x' }, via);
      await expectFrom(['tools/list', 'whoami', 'get_page', 'no_such_tool', 'put_page']);

      const ingest = await send(`${app.base}/ingest`, { body: 'a note', headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'text/plain', ...via } });
      expect(ingest.status).toBe(202);
      await expectFrom(['webhook_ingest']);
      expect(JSON.stringify(await engine.executeRaw('SELECT data FROM minion_jobs'))).not.toContain(ALICE);

      expect((await tool(app, alice.token, 'set_memory_writeback', { mode: 'salient' }, via)).json.result.isError).toBeFalsy();
      await expectFrom(['memory_setting_change', 'set_memory_writeback']);
      expect((await tool(app, alice.token, 'request_tools', { surface: 'verbs' }, via)).json.result.isError).toBeFalsy();
      await expectFrom(['surface_change', 'request_tools']);

      expect((await owner(app, '/admin/api/rescope-client', { clientId: reader.id, surface: 'starter' }, via)).status).toBe(200);
      await expectFrom(['surface_change']);
      expect((await owner(app, '/admin/api/access/members', { action: 'add', id: `alice-${kind}` }, via)).status).toBe(200);
      await expectFrom(['access_admin']);
      const { csrf_token } = (await owner(app, '/admin/api/v1/connections')).json;
      expect((await owner(app, '/admin/api/v1/connections/router:default/secret', { secret: 'fake-key-0000', save_mode: 'save_unverified', expected_generation: null }, { ...via, origin: app.base, 'x-gbrain-csrf': csrf_token })).status).toBe(200);
      await expectFrom(['saved_key']);

      expect(await writeSurfaceChangeAudit(engine, { actor: 'cli', client_id: reader.id, old: null, new: 'full', via: 'rescope-cli' } as never)).toBe(true);
      expect((await rows(1))[0]).toMatchObject({ client_address: null, client_address_kind: null, client_app: null });
    }, 120_000);

    test('two keys from two addresses, a page at a time and summed up by address, for the owner only', async () => {
      const app = await open();
      const [alice, charlie] = [await key(app, `alice-two-${kind}`), await key(app, `charlie-two-${kind}`)];
      await engine.executeRaw('DELETE FROM mcp_request_log');
      await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, status, created_at) VALUES ($1, 'query', 'success', now() - interval '3 days'), ($1, 'query', 'error', now() - interval '2 days')`, [alice.id]);
      for (let i = 1; i <= 7; i++) await tool(app, alice.token, 'whoami', {}, { 'x-forwarded-for': ALICE, 'user-agent': `agent/${i}` });
      await tool(app, alice.token, 'no_such_tool', {}, { 'x-forwarded-for': ALICE, 'user-agent': 'agent/7' });
      await tool(app, alice.token, 'whoami', {}, { 'x-forwarded-for': '100.101.102.103' });
      await tool(app, charlie.token, 'whoami', {}, { 'x-forwarded-for': CHARLIE, 'user-agent': 'charlie-app' });
      await rows(12);

      const summary = (await owner(app, `/admin/api/requests/addresses?agent=${alice.id}`)).json;
      expect(summary).toMatchObject({ agent: alice.id, retention_days: 90, pruned_before: null, total_addresses: 3 });
      expect(summary.addresses.map((a: any) => [a.client_address, a.client_address_kind, a.calls, a.failed_calls])).toEqual([
        ['100.101.102.103', 'tailscale', 1, 0], [ALICE, 'public', 8, 1], [null, 'not_recorded', 2, 1],
      ]);
      expect(summary.addresses[1].client_apps).toEqual(['agent/7', 'agent/6', 'agent/5', 'agent/4', 'agent/3']);
      expect(summary.addresses[2].client_apps).toEqual([]);
      expect(Date.parse(summary.addresses[2].last_seen) - Date.parse(summary.addresses[2].first_seen)).toBe(86_400_000);
      expect((await owner(app, `/admin/api/requests/addresses?agent=${charlie.id}`)).json.addresses).toMatchObject([{ client_address: CHARLIE, client_address_kind: 'public', calls: 1, client_apps: ['charlie-app'] }]);
      expect((await owner(app, '/admin/api/requests/addresses?agent=nobody')).json).toMatchObject({ addresses: [], total_addresses: 0 });
      expect((await owner(app, '/admin/api/requests/addresses')).status).toBe(400);

      const calls = async (query: string) => (await owner(app, `/admin/api/requests?agent=${alice.id}${query}`)).json;
      expect((await calls('')).rows[0]).toMatchObject({ client_address: '100.101.102.103', client_address_kind: 'tailscale' });
      expect(await calls(`&address=${ALICE}`)).toMatchObject({ total: 8, rows: Array(8).fill({ client_address: ALICE }) });
      expect(await calls('&address=not_recorded')).toMatchObject({ total: 2, rows: Array(2).fill({ client_address: null, client_address_kind: 'not_recorded', client_app: null }) });
      expect(await calls(`&address=${CHARLIE}`)).toMatchObject({ total: 0, rows: [] });

      for (const headers of [{}, { authorization: `Bearer ${alice.token}` }, { cookie: 'gbrain_admin=made-up' }] as Record<string, string>[]) {
        for (const path of [`/admin/api/requests?agent=${alice.id}`, `/admin/api/requests/addresses?agent=${alice.id}`]) {
          const refused = await send(app.base + path, { headers });
          expect(refused.status).toBe(401);
          expect(refused.text).not.toContain(ALICE);
        }
      }
    }, 120_000);

    test('two keys with one name: their calls are told apart', async () => {
      const app = await open();
      const name = `bootstrap-${kind}`;
      const [first, second] = [await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: [] }), await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: [] })];
      await tool(app, first.token, 'whoami', {}, { 'x-forwarded-for': ALICE });
      await tool(app, first.token, 'whoami', {}, { 'x-forwarded-for': ALICE });
      await rows(2);
      await tool(app, second.token, 'whoami', {}, { 'x-forwarded-for': CHARLIE });
      await rows(3);
      const addresses = async (more = '') => { const { json } = await owner(app, `/admin/api/requests/addresses?agent=${name}${more}`); return [json.token_ids, json.total_addresses, json.addresses.map((a: any) => [a.client_address, a.calls])]; };
      expect(await addresses()).toEqual([[second.id, first.id], 2, [[CHARLIE, 1], [ALICE, 2]]]);
      expect(await addresses(`&token_id=${first.id}`)).toEqual([[first.id], 1, [[ALICE, 2]]]);
      expect(await addresses(`&token_id=${second.id}`)).toEqual([[second.id], 1, [[CHARLIE, 1]]]);
      expect(await addresses('&token_id=nobody')).toEqual([[], 0, []]);
      expect((await owner(app, `/admin/api/requests?agent=${name}&token_id=${second.id}`)).json).toMatchObject({ total: 1, rows: [{ token_name: name, token_id: second.id, client_address: CHARLIE }] });
      const client = await key(app, `client-${kind}`, 'read');
      await tool(app, client.token, 'whoami');
      await rows(4);
      expect((await owner(app, `/admin/api/requests/addresses?agent=${client.id}`)).json).toMatchObject({ total_addresses: 1, token_ids: [] });
      expect((await owner(app, `/admin/api/requests?agent=${client.id}`)).json.rows).toMatchObject([{ token_id: null }]);
    }, 120_000);

    test('a key that was revoked is seen when somebody tries it, once a minute; one that never was leaves nothing', async () => {
      const app = await open();
      const name = `alice-gone-${kind}`;
      const made = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: [] });
      expect(await revokeLegacyTokenById(sqlQueryForEngine(engine), made.id)).toBe(true);
      const via = { 'x-forwarded-for': ALICE, 'user-agent': 'left-behind/1.0' };
      const tries = [await tool(app, made.token, 'whoami', {}, via), await tool(app, made.token, 'whoami', {}, via), await tool(app, 'gbrain_made_up', 'whoami', {}, via),
        await send(`${app.base}/ingest`, { body: 'a note', headers: { authorization: `Bearer ${made.token}`, 'content-type': 'text/plain', 'x-forwarded-for': CHARLIE } })];
      for (const answer of tries) { expect(answer.status).toBe(401); expect(answer.text).not.toContain(name); }
      await rows(2);
      const { json } = await owner(app, `/admin/api/requests/addresses?agent=${name}`);
      expect(json).toMatchObject({ token_ids: [made.id], total_addresses: 2, addresses: [{ client_address: CHARLIE, calls: 1, failed_calls: 1 }, { client_address: ALICE, calls: 1, failed_calls: 1, client_apps: ['left-behind/1.0'] }] });
      expect((await owner(app, `/admin/api/requests?agent=${name}&status=auth_failed`)).json.rows[0]).toMatchObject({ operation: 'refused', error_message: 'This key was revoked.', token_id: made.id });
    }, 120_000);

    test('a key that calls too often is seen, and a limit for each address says nothing of a key', async () => {
      const app = await open(undefined, '2');
      const alice = await key(app, `alice-fast-${kind}`);
      await engine.executeRaw('DELETE FROM mcp_request_log');
      const via = { 'x-forwarded-for': ALICE };
      const answers: number[] = [];
      for (let i = 0; i < 5; i++) answers.push((await tool(app, alice.token, 'whoami', {}, via)).status);
      expect(answers).toEqual([200, 200, 429, 429, 429]);
      expect((await rows(3)).map(row => [row.token_name, row.operation, row.status, row.client_address])).toEqual(expect.arrayContaining([[alice.id, 'refused', 'rate_limited', ALICE], [alice.id, 'whoami', 'success', ALICE]]));
    }, 120_000);

    test('the start of a session and the resources are calls too', async () => {
      const app = await open();
      const alice = await key(app, `alice-start-${kind}`);
      await engine.executeRaw('DELETE FROM mcp_request_log');
      const via = { 'x-forwarded-for': ALICE };
      const hello = await mcp(app, alice.token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1' } }, via);
      expect(hello.json.result.serverInfo.name).toBe('gbrain');
      const { uri } = (await mcp(app, alice.token, 'resources/list', undefined, via)).json.result.resources[0];
      expect((await mcp(app, alice.token, 'resources/read', { uri }, via)).json.result.contents).toHaveLength(1);
      expect((await mcp(app, alice.token, 'resources/read', { uri: 'gbrain://nobody' }, via)).json.error).toBeDefined();
      await mcp(app, alice.token, 'ping', undefined, via);
      const log = await rows(4);
      expect(log.map(row => [row.operation, row.status]).sort()).toEqual([['initialize', 'success'], ['resources/list', 'success'], ['resources/read', 'error'], ['resources/read', 'success']]);
      for (const row of log) expect(row).toMatchObject({ token_name: alice.id, client_address: ALICE });
      expect((await readClientOpUsageWithCoverage(engine)).clients.filter(client => client.token_name === alice.id && client.total_calls > 0)).toEqual([]);
    }, 120_000);

    test('no live event, answer, setting or error text has an address', async () => {
      const app = await open();
      const alice = await key(app, `alice-quiet-${kind}`);
      const events = await fetch(`${app.base}/admin/events`, { headers: { cookie: app.cookie } });
      expect(events.status).toBe(200);
      const reader = events.body!.getReader();
      const via = { 'x-forwarded-for': ALICE };
      const answers = [
        await mcp(app, alice.token, 'tools/list', undefined, via), await tool(app, alice.token, 'whoami', {}, via), await tool(app, alice.token, 'no_such_tool', {}, via),
        await tool(app, alice.token, 'get_page', { slug: 'nobody/here' }, via), await tool(app, alice.token, 'get_memory_settings', {}, via),
      ];
      let live = '';
      while ((live.match(/^data: .*"operation"/gm) ?? []).length < answers.length) live += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      expect(live).toContain('no_such_tool');
      expect(live + answers.map(answer => answer.text).join('')).not.toContain(ALICE);
    }, 120_000);

    test('a caller cannot choose the address that is written down', async () => {
      const cases: [trust: string | undefined, forwardedFor: string | string[] | undefined, expected: string | null, kind: string | null, from?: string][] = [
        [undefined, undefined, '127.0.0.1', 'this_computer'],
        ['0', '9.9.9.9', '127.0.0.1', 'this_computer'],
        // A proxy on this computer adds the address it saw to whatever the caller sent.
        [undefined, `9.9.9.9, ${ALICE}`, ALICE, 'public'],
        [undefined, ['9.9.9.9', ALICE], ALICE, 'public'],
        [undefined, `127.0.0.1, 8.8.8.8, ${ALICE}`, ALICE, 'public'],
        [undefined, '9.9.9.9, not-an-address', null, null],
        [undefined, '', '127.0.0.1', 'this_computer'],
        ...(process.platform === 'linux' ? [
          ['127.0.0.2', `9.9.9.9, ${ALICE}`, ALICE, 'public', '127.0.0.2'],
          ['127.0.0.2', '9.9.9.9', '127.0.0.1', 'this_computer'],
          ['127.0.0.2', '127.0.0.2, 9.9.9.9', '127.0.0.3', 'this_computer', '127.0.0.3'],
        ] as [string, string, string, string, string?][] : []),
      ];
      const byTrust = new Map<string | undefined, App>();
      for (const [trust, forwardedFor, expected, expectedKind, from] of cases) {
        if (!byTrust.has(trust)) byTrust.set(trust, await open(trust));
        const app = byTrust.get(trust)!;
        const alice = await key(app, `alice-fake-${kind}-${Math.random()}`);
        await engine.executeRaw('DELETE FROM mcp_request_log');
        await tool(app, alice.token, 'whoami', {}, { ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }), 'x-real-ip': '9.9.9.9', forwarded: 'for=9.9.9.9', 'x-client-ip': '9.9.9.9' }, from);
        const [row] = await rows(1);
        expect([trust, forwardedFor, row!.client_address, row!.client_address_kind]).toEqual([trust, forwardedFor, expected, expectedKind]);
      }
    }, 120_000);

    test('the older transport says it too, for refused calls as well, and no longer believes the first address of the list', async () => {
      const server = await withEnv({ GBRAIN_HTTP_TRUST_PROXY: '1' }, () => startHttpTransport({ port: 0, engine }));
      try {
        const refused = await send(`http://127.0.0.1:${server.port}/mcp`, { body: {}, headers: { authorization: 'Bearer gbrain_made_up', 'x-forwarded-for': `9.9.9.9, ${ALICE}`, 'x-real-ip': '9.9.9.9', 'user-agent': 'guesser' } });
        expect(refused.status).toBe(401);
        expect((await rows(1))[0]).toMatchObject({ token_name: null, status: 'auth_failed', client_address: ALICE, client_address_kind: 'public', client_app: 'guesser' });
      } finally { server.stop(true); }
    });

    test('addresses go with the log: with its rows, and out of the audit rows that stay', async () => {
      await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, operation, client_address, client_address_kind, client_app, created_at)
        SELECT 'alice-client', operation, '${ALICE}', 'public', 'example-agent', now() - days * interval '1 day' FROM unnest(ARRAY['query', 'saved_key']) operation, unnest(ARRAY[40, 2]) days`);
      await engine.setConfig(MCP_LOG_RETENTION_KEY, '30');
      try {
        expect((await runMcpLogRetention(engine))?.deleted).toBe(1);
        const log = await engine.executeRaw<Row>('SELECT operation, client_address, client_address_kind, client_app FROM mcp_request_log ORDER BY created_at, operation');
        const kept = { client_address: ALICE, client_address_kind: 'public', client_app: 'example-agent' };
        expect(log).toEqual([{ operation: 'saved_key', client_address: null, client_address_kind: null, client_app: null }, { operation: 'query', ...kept }, { operation: 'saved_key', ...kept }] as Row[]);
      } finally { await engine.unsetConfig(MCP_LOG_RETENTION_KEY); await engine.executeRaw('DELETE FROM mcp_request_log_rollup'); }
    });

    test('a database from before v370 still logs and reads the addresses', async () => {
      const app = await open();
      const made = await mintLegacyToken(engine, { name: `alice-v369-${kind}`, scopes: ['read'], takesHolders: [] });
      await engine.executeRaw('ALTER TABLE mcp_request_log DROP COLUMN token_id');
      try {
        expect((await tool(app, made.token, 'whoami', {}, { 'x-forwarded-for': ALICE })).json.result.isError).toBeFalsy();
        expect((await rows(1))[0]).toMatchObject({ client_address: ALICE });
        expect((await owner(app, `/admin/api/requests?agent=${made.name}`)).json).toMatchObject({ total: 1, rows: [{ client_address: ALICE, client_address_kind: 'public', token_id: null }] });
        expect((await owner(app, `/admin/api/requests/addresses?agent=${made.name}`)).json).toMatchObject({ total_addresses: 1, addresses: [{ client_address: ALICE, calls: 1 }], token_ids: [] });
      } finally { await engine.executeRaw('ALTER TABLE mcp_request_log ADD COLUMN token_id TEXT'); }
    }, 60_000);

    test('a database from before v369 still logs and reads its calls', async () => {
      const app = await open();
      const alice = await key(app, `alice-old-${kind}`);
      await engine.executeRaw('DELETE FROM mcp_request_log');
      await engine.executeRaw('ALTER TABLE mcp_request_log DROP COLUMN client_address, DROP COLUMN client_address_kind, DROP COLUMN client_app, DROP COLUMN token_id');
      try {
        expect((await tool(app, alice.token, 'whoami', {}, { 'x-forwarded-for': ALICE })).json.result.isError).toBeFalsy();
        for (let i = 0; i < 100 && (await engine.executeRaw('SELECT 1 FROM mcp_request_log')).length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
        const unknown = { client_address: null, client_address_kind: 'not_recorded' };
        expect((await owner(app, `/admin/api/requests?agent=${alice.id}`)).json).toMatchObject({ total: 1, rows: [{ operation: 'whoami', ...unknown, client_app: null }] });
        expect((await owner(app, `/admin/api/requests/addresses?agent=${alice.id}`)).json).toMatchObject({ total_addresses: 1, addresses: [{ ...unknown, calls: 1, client_apps: [] }] });
        expect((await tool(app, alice.token, 'set_memory_writeback', { mode: 'off' }, { 'x-forwarded-for': ALICE })).json.result.isError).toBeFalsy();
        expect(await engine.getConfig('memory.agent_writeback')).toBe('off');
        expect(await engine.executeRaw("SELECT 1 FROM mcp_request_log WHERE operation = 'memory_setting_change'")).toHaveLength(1);
        await engine.setConfig(MCP_LOG_RETENTION_KEY, '30');
        expect((await runMcpLogRetention(engine))?.deleted).toBe(0);
      } finally {
        await engine.unsetConfig('memory.agent_writeback');
        await engine.unsetConfig(MCP_LOG_RETENTION_KEY);
        await engine.executeRaw('ALTER TABLE mcp_request_log ADD COLUMN client_address TEXT, ADD COLUMN client_address_kind TEXT, ADD COLUMN client_app TEXT, ADD COLUMN token_id TEXT');
      }
    }, 60_000);
  });
}

describe('addresses', () => {
  test('one spelling for each address', () => {
    for (const [raw, plain] of [
      ['203.0.113.7', '203.0.113.7'], ['203.0.113.7:5123', '203.0.113.7'], ['::ffff:203.0.113.7', '203.0.113.7'], ['[2001:DB8::C]:443', '2001:db8::c'], ['2001:0db8:0:0:0:0:0:c', '2001:db8::c'],
      ['fe80::1%eth0', 'fe80::1'], ['::1', '::1'], ['', null], [undefined, null], ['unknown', null], ['1.2.3', null], ['1.2.3.4.5', null], ['<script>', null], ['1.2.3.4, 5.6.7.8', null],
    ] as const) expect([raw, plainAddress(raw)]).toEqual([raw, plain]);
  });

  test('what kind of address it is', () => {
    for (const [address, kind] of [
      ['127.0.0.1', 'this_computer'], ['127.9.9.9', 'this_computer'], ['::1', 'this_computer'],
      ['100.64.0.1', 'tailscale'], ['100.127.255.255', 'tailscale'], ['100.63.255.255', 'public'], ['100.128.0.0', 'public'], ['fd7a:115c:a1e0::1', 'tailscale'], ['fd7a:115c:a1e1::1', 'private'],
      ['10.0.0.1', 'private'], ['172.16.0.1', 'private'], ['172.31.255.255', 'private'], ['172.32.0.1', 'public'], ['192.168.1.1', 'private'], ['192.169.1.1', 'public'], ['169.254.1.1', 'private'],
      ['fc00::1', 'private'], ['fe80::1', 'private'], ['2001:db8::c', 'public'], ['8.8.8.8', 'public'],
    ] as const) expect([address, addressKind(address)]).toEqual([address, kind]);
  });

  test('the client\'s own name is one line of at most 200 characters', () => {
    expect(requestCaller('8.8.8.8', ` a\u0000b\nc${'x'.repeat(300)}`).app).toBe(`a b c${'x'.repeat(195)}`);
    expect(requestCaller('8.8.8.8', '  ').app).toBeNull();
    expect(requestCaller(undefined, null)).toEqual({ address: null, kind: null, app: null });
  });

  test('reads the forwarded addresses as Express does', () => {
    for (const setting of ['loopback', false, 1, 2, '10.0.0.0/8, 127.0.0.1', 'uniquelocal']) {
      const app = express().set('trust proxy', setting);
      for (const connection of ['127.0.0.1', '10.0.0.5', '203.0.113.9']) {
        for (const header of [undefined, '9.9.9.9', '9.9.9.9, 203.0.113.7', '9.9.9.9, 10.0.0.9', '10.0.0.8, 10.0.0.9', '9.9.9.9 ,junk,10.0.0.9']) {
          const req = Object.assign(Object.create(app.request), { app, headers: header === undefined ? {} : { 'x-forwarded-for': header }, socket: { remoteAddress: connection }, connection: { remoteAddress: connection } });
          expect([setting, connection, header, forwardedAddress(connection, header, app.get('trust proxy fn'))]).toEqual([setting, connection, header, req.ip]);
        }
      }
    }
  });
});
