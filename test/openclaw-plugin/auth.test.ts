import { afterEach, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import {
  assertStrictLoopbackUrl, extractAdminCookie, loginAdminSession, mintScopedApiKey,
  probeMcpInitialize, probeMcpToolsList, revokeApiKey, verifyGbrainHealth,
} from '../../packages/openclaw-plugin/src/auth.js';
import { normalizePluginConfig, redactSecrets } from '../../packages/openclaw-plugin/src/types.js';

const base = 'http://127.0.0.1:8787';
const mcp = `${base}/mcp`;
const token = 'synthetic-bearer';
const bootstrap = 'synthetic-owner';
const cookie = 'gbrain_admin=synthetic-cookie';
const info = { name: 'gbrain', version: '1.2.3.4' };
const initialized = { jsonrpc: '2.0', id: 1, result: { serverInfo: info } };
const respond = (response: Response) => ({ fetchImpl: (async (_input: unknown) => response) as typeof fetch });
let server: ReturnType<typeof createServer> | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

test('plugin defaults and port validation', () => {
  expect(normalizePluginConfig(undefined)).toEqual({ port: 8787, binaryPath: null, brainFirstHook: true });
  expect(normalizePluginConfig({ port: 1024, binaryPath: ' /bin/test ', brainFirstHook: false }))
    .toEqual({ port: 1024, binaryPath: '/bin/test', brainFirstHook: false });
  for (const port of [80, 65536, 1024.5, '8787', null]) {
    expect(() => normalizePluginConfig({ port })).toThrow('port');
  }
});

test('credentials are restricted to loopback HTTP with no userinfo', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    expect(assertStrictLoopbackUrl(`http://${host}:8787`).hostname).toBe(host);
  }
  for (const url of ['https://localhost', 'http://user@localhost', 'http://other.example', 'http://localhost.example', 'http://127.0.0.2']) {
    expect(() => assertStrictLoopbackUrl(url)).toThrow();
  }
});

test('health needs the full GBrain shape and 503 blocks provisioning', async () => {
  const body = { version: info.version, engine: 'pglite' };
  expect(await verifyGbrainHealth(base, respond(Response.json({ ...body, status: 'ok' })))).toEqual({ ok: true, ...body });
  for (const data of [{ status: 'ok' }, { ...body, status: 'disabled' }, { status: 'ok', ...body, engine: '' }]) {
    expect(await verifyGbrainHealth(base, respond(Response.json(data)))).toMatchObject({ ok: false, status: 200 });
  }
  expect(await verifyGbrainHealth(base, respond(new Response(null, { status: 503 })))).toMatchObject({ ok: false, statusOnly: true });
});

test('MCP initialize sends a compliant POST, reads JSON and carries the session into tools/list', async () => {
  const calls: RequestInit[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    calls.push(init);
    return calls.length === 1
      ? Response.json(initialized, { headers: { 'mcp-session-id': 'session' } })
      : Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'recall' }] } });
  }) as typeof fetch;
  const result = await probeMcpInitialize(mcp, token, { fetchImpl });
  expect(result).toEqual({ status: 'ok', serverName: info.name, serverVersion: info.version, sessionId: 'session' });
  if (result.status !== 'ok') throw new Error();
  expect((await probeMcpToolsList(mcp, token, { fetchImpl, sessionId: result.sessionId })).status).toBe('ok');
  expect(calls[0]).toMatchObject({ method: 'POST', redirect: 'error' });
  const headers = new Headers(calls[0].headers);
  expect(headers.get('authorization')).toBe(`Bearer ${token}`);
  expect(headers.get('accept')).toBe('application/json, text/event-stream');
  expect(JSON.parse(String(calls[0].body))).toMatchObject({
    jsonrpc: '2.0', method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gbrain-openclaw-plugin', version: '0.1.0' } },
  });
  expect(new Headers(calls[1].headers).get('mcp-session-id')).toBe('session');
  expect(JSON.parse(String(calls[1].body)).method).toBe('tools/list');
});

test('MCP reads SSE events, rejects non-MCP JSON and detects both status-only signals', async () => {
  const response = new Response(`: ping\r\n\r\nevent: message\r\ndata: ${JSON.stringify(initialized)}\r\n\r\n`, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
  expect(await probeMcpInitialize(mcp, token, respond(response))).toMatchObject({ status: 'ok', serverName: 'gbrain' });
  expect((await probeMcpInitialize(mcp, token, respond(Response.json({ result: {} })))).status).toBe('transient');
  const blocked = { ...initialized, result: { serverInfo: info, instructions: 'STATUS-ONLY MODE: Only gbrain_status is available' } };
  expect((await probeMcpInitialize(mcp, token, respond(Response.json(blocked)))).status).toBe('status_only');
  const tools = { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'gbrain_status' }] } };
  expect((await probeMcpToolsList(mcp, token, respond(Response.json(tools)))).status).toBe('status_only');
});

for (const status of [400, 401, 403, 406, 415, 429, 503]) {
  test(`MCP classifies HTTP ${status} without echoing response text`, async () => {
    const result = await probeMcpInitialize(mcp, token, respond(new Response(token, {
      status, headers: { 'Retry-After': '30' },
    })));
    expect(result).toMatchObject({ status: [401, 403].includes(status) ? 'unauthorized' : 'transient', httpStatus: status });
    if (status === 429) expect(result).toMatchObject({ retryAfterSeconds: 30 });
    expect(JSON.stringify(result)).not.toContain(token);
  });
}

test('local dashboard login, scoped mint and revoke use distinct credentials', async () => {
  const keyName = 'openclaw-plugin-abcdef12';
  const calls: unknown[] = [];
  server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    calls.push([req.method, req.url, req.headers.cookie, JSON.parse(text)]);
    if (req.url === '/admin/login') {
      res.setHeader('Set-Cookie', ['other=unused; Path=/', `${cookie}; HttpOnly; Path=/`]);
      return res.end('{"status":"authenticated"}');
    }
    if (req.url === '/admin/api/api-keys') return res.end(JSON.stringify({ id: 'key', name: keyName, token }));
    return res.end(JSON.stringify({ id: 'key', revoked: true }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No port');
  const url = `http://127.0.0.1:${addr.port}`;
  const admin = await loginAdminSession(url, bootstrap);
  expect(admin).toBe(cookie);
  expect(extractAdminCookie(new Headers({ 'set-cookie': `not_${cookie}` }))).toBeNull();
  expect(await mintScopedApiKey(url, admin, keyName)).toEqual({ ok: true, id: 'key', name: keyName, token });
  expect(await revokeApiKey(url, admin, 'key')).toBe(true);
  expect(calls).toEqual([
    ['POST', '/admin/login', undefined, { token: bootstrap }],
    ['POST', '/admin/api/api-keys', cookie, { name: keyName, scopes: ['read', 'write'] }],
    ['POST', '/admin/api/api-keys/revoke', cookie, { id: 'key' }],
  ]);
});

test('multi-member credentials cannot fall back to a broad grant', async () => {
  for (const field of ['code', 'error']) {
    const response = Response.json({ [field]: 'credential_scope_required', message: cookie }, { status: 400 });
    const result = await mintScopedApiKey(base, cookie, 'key', respond(response));
    expect(result).toMatchObject({ ok: false, code: 'credential_scope_required', status: 400 });
    expect(JSON.stringify(result)).not.toContain('synthetic-cookie');
  }
});

test('thrown transport errors and invalid bodies never disclose any credential', async () => {
  const text = `${bootstrap} ${cookie} ${token} Bearer ${token}`;
  const opts = { fetchImpl: (async (_input: unknown): Promise<Response> => { throw new Error(text); }) as typeof fetch };
  const loginError = await loginAdminSession(base, bootstrap, opts).catch(error => String(error));
  const probe = await probeMcpInitialize(mcp, token, opts);
  const mint = await mintScopedApiKey(base, cookie, 'key', opts);
  const results = JSON.stringify([loginError, probe, mint, redactSecrets(text, [bootstrap, token])]);
  for (const secret of [bootstrap, 'synthetic-cookie', token]) expect(results).not.toContain(secret);
  expect(redactSecrets(`${bootstrap} ${bootstrap} ${cookie} Bearer value`, [bootstrap])).toBe('[REDACTED] [REDACTED] [REDACTED] [REDACTED]');
});
