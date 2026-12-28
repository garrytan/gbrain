import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { buildWhoamiCapabilitiesCheck, collectRemoteDoctorReport, runWhoamiCapabilitiesCheck } from '../src/core/doctor-remote.ts';
import type { GBrainConfig } from '../src/core/config.ts';

const SECRET_MARKER = 'super-secret-oauth-client-value-998877';
const TOKEN_MARKER = 'super-secret-bearer-access-token-665544';

let server: Server;
let port: number;
let tokenStatus = 200;
let mcpAuthFail = false;
let whoamiResult: { isError?: boolean; payload: unknown } = {
  payload: {
    transport: 'oauth',
    client_id: 'gbrain_cl_doctor_fixture',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    available_operations: ['whoami', 'query', 'search', 'put_page'],
  },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ token_endpoint: `http://127.0.0.1:${port}/token` }));
      return;
    }
    if (req.url === '/token') {
      res.statusCode = tokenStatus;
      res.setHeader('Content-Type', 'application/json');
      if (tokenStatus !== 200) {
        res.end(JSON.stringify({ error: 'invalid_client', detail: SECRET_MARKER }));
        return;
      }
      res.end(JSON.stringify({ access_token: TOKEN_MARKER, token_type: 'bearer', expires_in: 3600, scope: 'read write' }));
      return;
    }
    if (req.url === '/mcp') {
      if (mcpAuthFail) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized', echo: `Bearer ${TOKEN_MARKER}` }));
        return;
      }
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let parsed: { id?: number | string; method?: string; params?: { name?: string } } = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        if (parsed.id === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        if (parsed.method === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'doctor-fixture', version: '1' } },
          }));
          return;
        }
        if (parsed.method === 'tools/call') {
          const tool = parsed.params?.name ?? '';
          if (tool === 'whoami') {
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                ...(whoamiResult.isError ? { isError: true } : {}),
                content: [{ type: 'text', text: typeof whoamiResult.payload === 'string' ? whoamiResult.payload : JSON.stringify(whoamiResult.payload) }],
              },
            }));
            return;
          }
          if (tool === 'get_brain_identity') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: JSON.stringify({ version: '0.60.830.0' }) }] } }));
            return;
          }
          if (tool === 'find_orphans') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: JSON.stringify({ orphans: [], total_orphans: 0, total_linkable: 10, total_pages: 10, excluded: 0 }) }] } }));
            return;
          }
          if (tool === 'get_health') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'missing_scope', message: 'requires admin scope' }) }] } }));
            return;
          }
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad addr');
  port = addr.port;
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
});

function makeConfig(overrides: Partial<NonNullable<GBrainConfig['remote_mcp']>> = {}): GBrainConfig {
  return {
    engine: 'postgres',
    remote_mcp: {
      issuer_url: `http://127.0.0.1:${port}`,
      mcp_url: `http://127.0.0.1:${port}/mcp`,
      oauth_client_id: 'gbrain_cl_doctor_fixture',
      oauth_client_secret: SECRET_MARKER,
      ...overrides,
    },
  };
}

describe('buildWhoamiCapabilitiesCheck', () => {
  test('reports ok with available_operations count for memory-writer', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'oauth',
      scopes: ['read', 'write'],
      profile: 'memory-writer',
      write_source: 'default',
      read_sources: ['default'],
      read_shared: false,
      available_operations: ['whoami', 'query', 'search', 'put_page'],
    });
    expect(check.name).toBe('whoami_capabilities');
    expect(check.status).toBe('ok');
    expect(check.detail?.available_operations_count).toBe(4);
    expect(check.message).toContain('available_operations=4');
  });

  test('read-only grant with write_source === null is ok (never fails or warns)', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'oauth',
      scopes: ['read'],
      profile: 'memory-reader',
      write_source: null,
      read_sources: ['default'],
      read_shared: false,
      available_operations: ['whoami', 'query', 'search'],
    });
    expect(check.status).toBe('ok');
    expect(check.detail?.write_source).toBeNull();
    expect(check.message).toContain('read-only');
  });

  test('requester_scope refused fails with actionable message', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'oauth',
      scopes: ['read'],
      write_source: null,
      read_sources: ['default'],
      available_operations: ['whoami', 'query'],
      access: { requester_scope: { state: 'refused', reason: 'created_after', argv: ['gbrain', 'auth', 'rescope', '--client', 'cl_1', '--member', '<MEMBER>'] } },
    });
    expect(check.status).toBe('fail');
    expect(check.message).toContain('requester_scope_required');
    expect(check.detail?.requester_scope_state).toBe('refused');
  });

  test('empty read_sources without read_shared fails consistently with install verification', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'oauth',
      client_id: 'cl_1',
      scopes: ['read'],
      write_source: null,
      read_sources: [],
      read_shared: false,
      available_operations: ['whoami'],
    });
    expect(check.status).toBe('fail');
    expect(check.message).toContain('read_sources');
    expect(check.detail?.empty_read_sources).toBe(true);
  });

  test('mismatched OAuth client_id fails when expectedClientId is enforced', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'oauth',
      client_id: 'cl_wrong',
      scopes: ['read'],
      write_source: null,
      read_sources: ['default'],
      read_shared: false,
      available_operations: ['whoami'],
    }, { requireOAuth: true, expectedClientId: 'cl_expected' });
    expect(check.status).toBe('fail');
    expect(check.message).toContain('client_id=cl_wrong');
    expect(check.detail?.expected_client_id).toBe('cl_expected');
  });

  test('older host omitting available_operations reports ok with null count', () => {
    const check = buildWhoamiCapabilitiesCheck({
      transport: 'legacy',
      scopes: ['read'],
      write_source: 'default',
      read_sources: ['default'],
    });
    expect(check.status).toBe('ok');
    expect(check.detail?.available_operations_count).toBeNull();
  });
});

describe('runWhoamiCapabilitiesCheck & collectRemoteDoctorReport live HTTP probes', () => {
  test('full doctor report includes whoami_capabilities ok and leaks zero secrets', async () => {
    tokenStatus = 200;
    mcpAuthFail = false;
    whoamiResult = {
      payload: {
        transport: 'oauth',
        client_id: 'gbrain_cl_doctor_fixture',
        scopes: ['read', 'write'],
        profile: 'memory-writer',
        write_source: 'default',
        read_sources: ['default'],
        read_shared: false,
        available_operations: ['whoami', 'query', 'search', 'put_page'],
      },
    };
    const report = await collectRemoteDoctorReport(makeConfig());
    expect(report.status).toBe('ok');
    const check = report.checks.find(c => c.name === 'whoami_capabilities');
    expect(check?.status).toBe('ok');
    expect(check?.detail?.available_operations_count).toBe(4);
    expect(JSON.stringify(report)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(report)).not.toContain(TOKEN_MARKER);
  });

  test('401 auth failure fails whoami_capabilities with zero secret leakage', async () => {
    tokenStatus = 200;
    mcpAuthFail = true;
    const check = await runWhoamiCapabilitiesCheck(makeConfig());
    expect(check.name).toBe('whoami_capabilities');
    expect(check.status).toBe('fail');
    expect(JSON.stringify(check)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(check)).not.toContain(TOKEN_MARKER);
    mcpAuthFail = false;
  });

  test('live runWhoamiCapabilitiesCheck fails when OAuth whoami reports a mismatched client_id', async () => {
    tokenStatus = 200;
    mcpAuthFail = false;
    whoamiResult = {
      payload: {
        transport: 'oauth',
        client_id: 'other_unexpected_client',
        scopes: ['read'],
        write_source: null,
        read_sources: ['default'],
        read_shared: false,
        available_operations: ['whoami', 'query'],
      },
    };
    const check = await runWhoamiCapabilitiesCheck(makeConfig());
    expect(check.name).toBe('whoami_capabilities');
    expect(check.status).toBe('fail');
    expect(check.message).toContain('client_id=other_unexpected_client');
    expect(check.detail?.expected_client_id).toBe('gbrain_cl_doctor_fixture');
  });

  test('unreachable host fails whoami_capabilities cleanly with zero secret leakage', async () => {
    const check = await runWhoamiCapabilitiesCheck(makeConfig({
      issuer_url: 'http://127.0.0.1:1',
      mcp_url: 'http://127.0.0.1:1/mcp',
    }));
    expect(check.name).toBe('whoami_capabilities');
    expect(check.status).toBe('fail');
    expect(JSON.stringify(check)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(check)).not.toContain(TOKEN_MARKER);
  });
});
