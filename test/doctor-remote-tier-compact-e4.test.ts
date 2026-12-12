/**
 * GST-6559 (E4 + review S): thin-client compact remote doctor compatibility.
 *
 * Verifies:
 *  - compact surface advertising request_tools probes request_tools ONCE and parses tools[].inputSchema.properties
 *  - identical healthy bands across compact and full surfaces
 *  - incomplete listed run_doctor is replaced by a complete descriptor returned from request_tools
 *  - core / old host without request_tools NEVER calls request_tools and emits doctor_tier_unavailable
 *  - empty tools: [] with catalog emits doctor_tier_unavailable (never crashes or loops)
 *  - transport timeout, rate_limited (429), malformed request_tools schema (array/null properties, missing tools)
 *    stay distinct with bounded recovery and redacted trace_id (never misclassified as doctor_tier_unavailable)
 *  - real thin-client CLI --json subprocess emits one clean JSON document on stdout (via writeJsonDocument) with no stderr split
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseRequestedToolDefs, runScopedRemoteDoctor } from '../src/core/doctor-remote-tier.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { GBrainConfig } from '../src/core/config.ts';

let server: Server;
let port: number;
let listed: Array<{ name: string; inputSchema: Record<string, unknown> }> = [];
let toolResponder: (name: string, args: unknown) => { status?: number; isError?: boolean; headers?: Record<string, string>; body?: unknown; delayMs?: number } = () => ({ body: {} });
let listMode: 'ok' | 'rate_limit_token' | 'timeout' = 'ok';
let calls: Array<{ name: string; args: unknown }> = [];

const BANDS_HEALTHY = {
  schema_version: 1,
  status: 'ok',
  capacity: { band: 'ok', days: '90+', max_pct_band: '0-50', forecast: 'available' },
  write_failures: { band: 'none', active_blockers: 'none', window_days: 30 },
  host_command: ['gbrain', 'doctor', '--tier', 'ops', '--json'],
};

const tool = (name: string, props: string[] = []) => ({
  name,
  inputSchema: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])) },
});

function cfg(): GBrainConfig {
  return {
    engine: 'postgres',
    remote_mcp: {
      issuer_url: `http://127.0.0.1:${port}`,
      mcp_url: `http://127.0.0.1:${port}/mcp`,
      oauth_client_id: `cid-${randomUUID()}`,
      oauth_client_secret: 'test-secret',
    },
  } as GBrainConfig;
}

describe('GST-6559 E4: parseRequestedToolDefs strict validation', () => {
  test('parses inputSchema.properties and rejects malformed shapes', () => {
    const ok = parseRequestedToolDefs({
      tools: [
        { name: 'run_doctor', params: ['ignored_internal'], inputSchema: { type: 'object', properties: { tier: {}, only: {} } } },
        { name: 'get_brain_health', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.tools.get('run_doctor')).toEqual(['tier', 'only']);
      expect(ok.tools.get('get_brain_health')).toEqual([]);
    }

    expect(parseRequestedToolDefs(null).ok).toBe(false);
    expect(parseRequestedToolDefs([]).ok).toBe(false);
    expect(parseRequestedToolDefs({}).ok).toBe(false);
    expect(parseRequestedToolDefs({ tools: 'not-array' }).ok).toBe(false);
    expect(parseRequestedToolDefs({ tools: [{ name: '' }] }).ok).toBe(false);
    expect(parseRequestedToolDefs({ tools: [{ name: 'run_doctor', inputSchema: 'bad' }] }).ok).toBe(false);
    expect(parseRequestedToolDefs({ tools: [{ name: 'run_doctor', inputSchema: { properties: ['tier'] } }] }).ok).toBe(false);
    expect(parseRequestedToolDefs({ tools: [{ name: 'run_doctor', inputSchema: { properties: null } }] }).ok).toBe(false);
  });
});

describe('GST-6559 E4: compact remote doctor discovery and distinct error handling', () => {
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ token_endpoint: `http://127.0.0.1:${port}/token` }));
        return;
      }
      if (req.url === '/token') {
        if (listMode === 'rate_limit_token') {
          res.statusCode = 429;
          res.setHeader('Retry-After', '12');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'too_many_requests' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: `tok-${randomUUID()}`, token_type: 'bearer', expires_in: 3600, scope: 'read' }));
        return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body || '{}') as { id?: number; method?: string; params?: { name?: string; arguments?: unknown } };
        if (msg.id === undefined) { res.statusCode = 202; res.end(); return; }
        const reply = (result: unknown) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        };
        if (msg.method === 'initialize') {
          return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
        }
        if (msg.method === 'tools/list') {
          if (listMode === 'timeout') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Request timed out' } }));
            return;
          }
          return reply({ tools: listed });
        }
        if (msg.method === 'tools/call') {
          const name = msg.params!.name!;
          const args = msg.params!.arguments;
          calls.push({ name, args });
          const resp = toolResponder(name, args);
          const send = () => {
            if (resp.status && resp.status >= 400) {
              res.statusCode = resp.status;
              for (const [k, v] of Object.entries(resp.headers ?? {})) res.setHeader(k, v);
              res.end(typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? {}));
              return;
            }
            const text = typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body ?? {});
            return reply({ ...(resp.isError ? { isError: true } : {}), content: [{ type: 'text', text }] });
          };
          if (resp.delayMs) setTimeout(send, resp.delayMs);
          else send();
          return;
        }
        reply({});
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  let stdout = '';
  let stderr = '';
  const restore: Array<() => void> = [];
  beforeEach(() => {
    listed = [];
    calls = [];
    listMode = 'ok';
    toolResponder = () => ({ body: {} });
    stdout = '';
    stderr = '';
    _resetCliExitVerdictForTests();
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    const log = console.log;
    process.stdout.write = ((s: string) => { stdout += s; return true; }) as typeof process.stdout.write;
    process.stderr.write = ((s: string) => { stderr += s; return true; }) as typeof process.stderr.write;
    console.log = (...a: unknown[]) => { stdout += a.join(' ') + '\n'; };
    restore.push(() => { process.stdout.write = so; process.stderr.write = se; console.log = log; });
  });
  afterEach(() => {
    while (restore.length) restore.pop()!();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
  });

  test('compact surface with request_tools matches full surface healthy bands identically and probes once', async () => {
    // Full surface run
    listed = [tool('get_brain_health')];
    toolResponder = (name) => (name === 'get_brain_health' ? { body: BANDS_HEALTHY } : { body: {} });
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    const fullDoc = JSON.parse(stdout);
    expect(currentExitCode()).toBe(0);

    // Compact surface run (only request_tools listed)
    stdout = '';
    stderr = '';
    calls = [];
    _resetCliExitVerdictForTests();
    listed = [tool('request_tools', ['tools'])];
    toolResponder = (name) => {
      if (name === 'request_tools') return { body: { tools: [tool('get_brain_health')] } };
      if (name === 'get_brain_health') return { body: BANDS_HEALTHY };
      return { body: {} };
    };
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    const compactDoc = JSON.parse(stdout);
    expect(currentExitCode()).toBe(0);
    expect(stderr).toBe('');
    expect(compactDoc).toEqual(fullDoc);
    expect(calls.filter((c) => c.name === 'request_tools')).toHaveLength(1);
    expect(calls[0]).toEqual({ name: 'request_tools', args: { tools: ['run_doctor', 'get_brain_health'] } });
  });

  test('request_tools descriptor replaces an incomplete listed run_doctor', async () => {
    listed = [tool('run_doctor'), tool('request_tools', ['tools'])];
    toolResponder = (name) => {
      if (name === 'request_tools') return { body: { tools: [tool('run_doctor', ['tier', 'only'])] } };
      if (name === 'run_doctor') return { body: { status: 'healthy', tier: 'ops', checks: [{ name: 'persistence_capacity', status: 'ok', message: 'ok' }] } };
      return { body: {} };
    };
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).toBe(0);
    expect(calls.map((c) => c.name)).toEqual(['request_tools', 'run_doctor']);
    expect(JSON.parse(stdout)).toMatchObject({ status: 'healthy', tier: 'ops' });
  });

  test('core/no-discovery surface NEVER probes request_tools and emits doctor_tier_unavailable', async () => {
    listed = [tool('recall', ['query']), tool('remember', ['fact'])];
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(calls).toEqual([]);
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('doctor_tier_unavailable');
    expect(doc.fix?.argv).toEqual(['gbrain', 'doctor', '--tier', 'ops', '--json']);
  });

  test('empty tools: [] with catalog emits genuine doctor_tier_unavailable once', async () => {
    listed = [tool('request_tools', ['tools'])];
    toolResponder = (name) => name === 'request_tools'
      ? { body: { tools: [], catalog: { discovery: ['request_tools'] }, total_tools: 1 } }
      : { body: {} };
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(calls).toEqual([{ name: 'request_tools', args: { tools: ['run_doctor', 'get_brain_health'] } }]);
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('doctor_tier_unavailable');
    expect(doc.fix?.argv).toEqual(['gbrain', 'doctor', '--tier', 'ops', '--json']);
  });

  test('timeout during tools/list is NOT misclassified as doctor_tier_unavailable and carries trace_id', async () => {
    listMode = 'timeout';
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('timeout');
    expect(doc.code).not.toBe('doctor_tier_unavailable');
    expect(doc.detail).toContain('trace_id=');
    expect(doc.fix?.argv).toEqual(['gbrain', 'remote', 'doctor', '--json']);
  });

  test('run_doctor returning {} is rejected as malformed_response (exit 1, never silent exit 0)', async () => {
    listed = [tool('run_doctor', ['tier', 'only'])];
    toolResponder = () => ({ body: {} });
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('internal_error');
    expect(doc.detail).toContain('reason=malformed_response');
    expect(doc.detail).toContain('trace_id=');
  });

  test('MCP tool_error with code=rate_limited AND HTTP 429 on /mcp both classify as rate_limited', async () => {
    listed = [tool('run_doctor', ['tier', 'only'])];
    toolResponder = () => ({ isError: true, body: { error: { code: 'rate_limited', message: 'slow down' } } });
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    let doc = JSON.parse(stdout);
    expect(doc.code).toBe('rate_limited');
    expect(doc.detail).toContain('trace_id=');

    stdout = '';
    stderr = '';
    _resetCliExitVerdictForTests();
    toolResponder = () => ({ status: 429, headers: { 'Retry-After': '7' }, body: 'Too Many Requests' });
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    doc = JSON.parse(stdout);
    expect(doc.code).toBe('rate_limited');
    expect(doc.detail).toContain('trace_id=');
  });

  test('429 rate limit stays rate_limited (not doctor_tier_unavailable) with trace_id', async () => {
    listMode = 'rate_limit_token';
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('rate_limited');
    expect(doc.code).not.toBe('doctor_tier_unavailable');
    expect(doc.detail).toContain('trace_id=');
  });

  test('malformed request_tools schema stays internal_error (malformed_response), never doctor_tier_unavailable', async () => {
    listed = [tool('request_tools', ['tools'])];
    toolResponder = () => ({ body: { tools: [{ name: 'run_doctor', inputSchema: { properties: ['tier'] } }] } });
    await runScopedRemoteDoctor(cfg(), { tier: 'ops', only: null, json: true, label: '--tier ops' });
    expect(currentExitCode()).not.toBe(0);
    const doc = JSON.parse(stdout);
    expect(doc.code).toBe('internal_error');
    expect(doc.code).not.toBe('doctor_tier_unavailable');
    expect(doc.detail).toContain('reason=malformed_response');
    expect(doc.detail).toContain('trace_id=');
  });

  test('real thin-client CLI --json subprocess emits one clean stdout JSON doc via writeJsonDocument with no stderr split', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-e4-cli-'));
    try {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(cfg()));
      const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'doctor', '--tier', 'deep', '--json'], {
        cwd: home,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GBRAIN_HOME: home, NO_COLOR: '1' },
      });
      const [outText, errText] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const code = await p.exited;
      expect(code).not.toBe(0);
      const parsed = JSON.parse(outText);
      expect(parsed.code).toBe('doctor_tier_unavailable');
      expect(parsed.fix?.argv).toEqual(['gbrain', 'doctor', '--tier', 'deep', '--json']);
      expect(errText).not.toContain('doctor_tier_unavailable');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
