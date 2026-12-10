import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installHarnessConnection, redactCredentialSecrets } from '../src/core/harness/install.ts';
import { writeCredentials, type HarnessCredentials } from '../src/core/harness/credentials.ts';
import { sha256 } from '../src/core/agent-install/state.ts';
import { clearRecallCursorsAt, readRecallCursor, writeCursor } from '../src/core/recall-cursor-state.ts';
import { withEnv } from './helpers/with-env.ts';

const fixtureCredential = (tag: string) => ['fixture', 'cred', tag].join('-');
const ALPHA_CRED = fixtureCredential('alpha-111');
const ALPHA_ROT_CRED = fixtureCredential('alpha-rot-222');
const FLAKY_CRED = fixtureCredential('flaky-333');
const BETA_CRED = fixtureCredential('beta-444');
const LEGACY_CRED = fixtureCredential('legacy-555');
const WRONG_ID_CRED = fixtureCredential('wrongid-666');
const REFUSED_CRED = fixtureCredential('refused-777');
const EMPTY_SRC_CRED = fixtureCredential('emptysrc-888');
import { runCli } from './helpers/cli-spawn.ts';

interface MockServerState {
  validClients: Record<string, { secret: string; scope: string; whoami: Record<string, unknown>; joinBrainId?: string }>;
  orphanCount: number;
  linkableCount: number;
  whoamiCalls: Record<string, number>;
  failWhoamiAfterCall?: Record<string, number>;
  delayWhoamiMs?: Record<string, number>;
  onWhoamiRequest?: (clientId: string) => void;
  echoBareTokenOnError?: Record<string, boolean>;
}

function startMockMcpServer(state: MockServerState): Promise<{ server: Server; url: string; issuer: string }> {
  const tokenToClient = new Map<string, string>();
  const server = createServer((req, res) => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ token_endpoint: `http://127.0.0.1:${port}/token` }));
      return;
    }
    if (req.url === '/token') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const clientId = params.get('client_id') ?? '';
        const clientSecret = params.get('client_secret') ?? '';
        const record = state.validClients[clientId];
        if (!record || record.secret !== clientSecret) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'invalid_client', detail: `rejected ${clientSecret}` }));
          return;
        }
        const token = `tok-${clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        tokenToClient.set(token, clientId);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: token, token_type: 'bearer', expires_in: 3600, scope: record.scope }));
      });
      return;
    }
    if (req.url === '/mcp') {
      const authHeader = req.headers.authorization ?? '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const clientId = tokenToClient.get(token);
      if (!clientId || !state.validClients[clientId]) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let parsed: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } } = {};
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
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1' } },
          }));
          return;
        }
        if (parsed.method === 'tools/call') {
          const tool = parsed.params?.name ?? '';
          const rec = state.validClients[clientId]!;
          if (tool === 'whoami') {
            state.whoamiCalls[clientId] = (state.whoamiCalls[clientId] ?? 0) + 1;
            state.onWhoamiRequest?.(clientId);
            const sendWhoami = () => {
              const failAfter = state.failWhoamiAfterCall?.[clientId];
              if (failAfter !== undefined && state.whoamiCalls[clientId]! > failAfter) {
                res.statusCode = 500;
                const pad = 'x'.repeat(390);
                const leakPayload = state.echoBareTokenOnError?.[clientId]
                  ? `${pad}${token} ${rec.secret}`
                  : `${pad}${rec.secret}`;
                res.end(JSON.stringify({ error: 'internal_error', detail: leakPayload }));
                return;
              }
              res.end(JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { content: [{ type: 'text', text: JSON.stringify(rec.whoami) }] },
              }));
            };
            const delayMs = state.delayWhoamiMs?.[clientId] ?? 0;
            if (delayMs > 0) setTimeout(sendWhoami, delayMs);
            else sendWhoami();
            return;
          }
          if (tool === 'find_orphans') {
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    orphans: [],
                    total_orphans: state.orphanCount,
                    total_linkable: state.linkableCount,
                    total_pages: state.linkableCount,
                    excluded: 0,
                  }),
                }],
              },
            }));
            return;
          }
          if (tool === 'get_brain_identity') {
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ version: '0.60.830.0' }) }] },
            }));
            return;
          }
          if (tool === 'get_health') {
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'missing_scope', message: 'requires admin scope' }) }] },
            }));
            return;
          }
          if (tool === 'join_brain' || tool === 'sync_brain_skills') {
            const brainId = rec.joinBrainId ?? `brain-${clientId}`;
            const snap = {
              schema_version: 2,
              complete: true,
              brain_id: brainId,
              installation_id: `inst-${clientId}`,
              enrollment_epoch: 1,
              view_token: ['v1', clientId].join('-'),
              batch_token: ['b1', clientId].join('-'),
              skills: [],
              blocked_skills: [],
              removed: [],
            };
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'text', text: JSON.stringify(snap) }] },
            }));
            return;
          }
          if (tool === 'leave_brain') {
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ status: 'left' }) }] },
            }));
            return;
          }
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: `unknown tool ${tool}` }) }] },
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('bad addr'));
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}/mcp`, issuer: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const temps: string[] = [];
const makeTemp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };

let stateA: MockServerState;
let stateB: MockServerState;
let srvA: { server: Server; url: string; issuer: string };
let srvB: { server: Server; url: string; issuer: string };

beforeAll(async () => {
  stateA = {
    orphanCount: 950,
    linkableCount: 1000,
    whoamiCalls: {},
    validClients: {
      client_alpha: {
        secret: ALPHA_CRED,
        scope: 'read write',
        joinBrainId: 'brain-a',
        whoami: {
          transport: 'oauth',
          client_id: 'client_alpha',
          scopes: ['read', 'write'],
          profile: 'memory-writer',
          write_source: 'default',
          read_sources: ['default'],
          read_shared: false,
          available_operations: ['whoami', 'query', 'put_page'],
        },
      },
      client_alpha_rotated: {
        secret: ALPHA_ROT_CRED,
        scope: 'read write',
        joinBrainId: 'brain-a',
        whoami: {
          transport: 'oauth',
          client_id: 'client_alpha_rotated',
          scopes: ['read', 'write'],
          profile: 'memory-writer',
          write_source: 'default',
          read_sources: ['default'],
          read_shared: false,
          available_operations: ['whoami', 'query', 'put_page'],
        },
      },
      client_flaky_launcher: {
        secret: FLAKY_CRED,
        scope: 'read write',
        whoami: {
          transport: 'oauth',
          client_id: 'client_flaky_launcher',
          scopes: ['read', 'write'],
          write_source: 'default',
          read_sources: ['default'],
          available_operations: ['whoami', 'query'],
        },
      },
      client_legacy_transport: {
        secret: LEGACY_CRED,
        scope: 'read',
        whoami: { transport: 'legacy', scopes: ['read'], read_sources: ['default'] },
      },
      client_wrong_id: {
        secret: WRONG_ID_CRED,
        scope: 'read',
        whoami: { transport: 'oauth', client_id: 'someone_else', scopes: ['read'], read_sources: ['default'] },
      },
      client_refused_scope: {
        secret: REFUSED_CRED,
        scope: 'read',
        whoami: {
          transport: 'oauth',
          client_id: 'client_refused_scope',
          scopes: ['read'],
          read_sources: ['default'],
          access: { requester_scope: { state: 'refused', reason: 'created_after' } },
        },
      },
      client_empty_sources: {
        secret: EMPTY_SRC_CRED,
        scope: 'read',
        whoami: {
          transport: 'oauth',
          client_id: 'client_empty_sources',
          scopes: ['read'],
          write_source: null,
          read_sources: [],
          read_shared: false,
        },
      },
    },
  };
  stateB = {
    orphanCount: 0,
    linkableCount: 20,
    whoamiCalls: {},
    validClients: {
      client_beta: {
        secret: BETA_CRED,
        scope: 'read write',
        joinBrainId: 'brain-b',
        whoami: {
          transport: 'oauth',
          client_id: 'client_beta',
          scopes: ['read', 'write'],
          profile: 'memory-writer',
          write_source: 'default',
          read_sources: ['default'],
          read_shared: false,
          available_operations: ['whoami', 'query', 'put_page'],
        },
      },
    },
  };
  srvA = await startMockMcpServer(stateA);
  srvB = await startMockMcpServer(stateB);
});

afterEach(() => {
  stateA.whoamiCalls = {};
  stateA.failWhoamiAfterCall = undefined;
  stateA.delayWhoamiMs = undefined;
  stateA.onWhoamiRequest = undefined;
  stateA.echoBareTokenOnError = undefined;
  stateB.whoamiCalls = {};
  stateB.failWhoamiAfterCall = undefined;
  stateB.delayWhoamiMs = undefined;
  stateB.onWhoamiRequest = undefined;
  stateB.echoBareTokenOnError = undefined;
  stateA.validClients.client_alpha!.secret = ALPHA_CRED;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>(r => srvA.server.close(() => r())),
    new Promise<void>(r => srvB.server.close(() => r())),
  ]);
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function credsFor(srv: { url: string; issuer: string }, clientId: string, secret: string, extra: Partial<HarnessCredentials> = {}): HarnessCredentials {
  return {
    version: 1,
    mcp_url: srv.url,
    issuer_url: srv.issuer,
    client_id: clientId,
    client_secret: secret,
    profile: 'memory-writer',
    harness: 'grok-bot',
    source_id: 'default',
    ...extra,
  };
}

describe('gbrain connect --harness grok-bot --install bounded verification & idempotency', () => {
  test('fresh grok-bot install succeeds (exit 0) on a high-orphan-ratio (95%) host via bounded launcher whoami and preserves shared_skills enrollment without exit 2', async () => {
    const dir = makeTemp('gbrain-connect-fresh-');
    const root = join(dir, 'workspace-gbrain');
    const handoff = join(dir, 'handoff.json');
    const creds = credsFor(srvA, 'client_alpha', ALPHA_CRED, { shared_skills: { follow: true } });
    writeCredentials(handoff, creds);

    const res = await runCli([
      'connect', srvA.url,
      '--harness', 'grok-bot',
      '--credentials-file', handoff,
      '--root', root,
      '--install',
      '--json',
    ], { home: dir });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain(creds.client_secret!);
    const receipt = JSON.parse(res.stdout);
    expect(receipt.status).toBe('installed');
    expect(receipt.native_harness_verified).toBe(false);
    expect(receipt.verification?.status).toBe('passed');
    expect(receipt.verification?.via).toBe('launcher_whoami');
    expect(receipt.verification?.transport).toBe('oauth');
    // Nested shared_skills pending (native registration unverified on grok-bot) does NOT cause exit 2.
    expect(receipt.shared_skills?.status).toBe('pending');
    expect(receipt.shared_skills?.reason).toBe('native_registration_required');
    expect(existsSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'))).toBe(true);

    // Identical re-run with rotated secret succeeds idempotently and keeps recall-cursors intact.
    const cursorDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(join(cursorDir, 'default.json'), JSON.stringify({ schema_version: 1, last_run_iso: new Date().toISOString() }));
    stateA.validClients.client_alpha!.secret = 'secret-alpha-rotated-555';
    const rotated = credsFor(srvA, 'client_alpha', 'secret-alpha-rotated-555', { shared_skills: { follow: true } });
    writeCredentials(handoff, rotated);

    const rerun = await runCli([
      'connect', srvA.url,
      '--harness', 'grok-bot',
      '--credentials-file', handoff,
      '--root', root,
      '--install',
      '--json',
    ], { home: dir });
    expect(rerun.exitCode).toBe(0);
    expect(existsSync(join(cursorDir, 'default.json'))).toBe(true);
  });

  test('--no-verify skips live verification for offline staging', async () => {
    const dir = makeTemp('gbrain-connect-noverify-');
    const root = join(dir, 'workspace-gbrain');
    const handoff = join(dir, 'handoff.json');
    writeCredentials(handoff, {
      version: 1,
      mcp_url: 'http://127.0.0.1:1/mcp',
      issuer_url: 'http://127.0.0.1:1',
      client_id: 'offline_client',
      client_secret: 'offline-secret-never-leak',
      profile: 'memory-writer',
      harness: 'grok-bot',
    });

    const res = await runCli([
      'connect', 'http://127.0.0.1:1/mcp',
      '--harness', 'grok-bot',
      '--credentials-file', handoff,
      '--root', root,
      '--install',
      '--no-verify',
      '--json',
    ], { home: dir });
    expect(res.exitCode).toBe(0);
    const receipt = JSON.parse(res.stdout);
    expect(receipt.status).toBe('installed');
    expect(receipt.verification?.status).toBe('skipped');
    expect(receipt.native_harness_verified).toBe(false);
  });

  test('fresh install against failing host reports enrollment status=installed separately from verification.status=failed and exits 1 with zero secret leak', async () => {
    const dir = makeTemp('gbrain-connect-fresh-fail-');
    const root = join(dir, 'workspace-gbrain');
    const handoff = join(dir, 'handoff.json');
    const badSecret = fixtureCredential('fresh-bad-777');
    writeCredentials(handoff, credsFor(srvA, 'client_alpha', badSecret));

    const res = await runCli([
      'connect', srvA.url,
      '--harness', 'grok-bot',
      '--credentials-file', handoff,
      '--root', root,
      '--install',
      '--timeout-ms', '5000',
      '--json',
    ], { home: dir });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain(badSecret);
    expect(res.stderr).not.toContain(badSecret);
    const receipt = JSON.parse(res.stdout);
    expect(receipt.status).toBe('installed');
    expect(receipt.verification?.status).toBe('failed');
    expect(receipt.native_harness_verified).toBe(false);
  });
});

describe('safe --replace across grok-bot, openclaw, and muse', () => {
  test.each(['grok-bot', 'openclaw', 'muse'] as const)('%s: --replace rotates client_id and mcp_url, clears recall-cursors and prior-principal shared-skills, and prints revoke guidance', async (harness) => {
    const dir = makeTemp(`gbrain-replace-${harness}-`);
    const root = join(dir, 'root');
    const c1 = credsFor(srvA, 'client_alpha', ALPHA_CRED, { harness, shared_skills: { follow: true } });
    const c2 = credsFor(srvB, 'client_beta', BETA_CRED, { harness, shared_skills: { follow: true } });

    const initial = await installHarnessConnection(c1, { harness, root, verify: true });
    expect(initial.status).toBe('installed');
    expect(existsSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'))).toBe(true);

    // Seed a recall cursor under the managed root.
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    writeFileSync(join(cursorsDir, 'default.json'), JSON.stringify({ schema_version: 1, last_run_iso: '2026-12-01T00:00:00.000Z' }));

    // Without --replace, switching principal must fail with configuration_conflict.
    await expect(installHarnessConnection(c2, { harness, root, verify: true })).rejects.toThrow('configuration_conflict');

    // With --replace, switching to new client_id + mcp_url succeeds, clears recall-cursors, and cleanly re-enrolls shared-skills.
    const replaced = await installHarnessConnection(c2, { harness, root, replace: true, verify: true }) as Record<string, any>;
    expect(replaced.status).toBe('installed');
    expect(replaced.client_id).toBe('client_beta');
    expect(replaced.mcp_url).toBe(srvB.url);
    expect(replaced.verification?.status).toBe('passed');
    expect(replaced.replaced?.prior_client_id).toBe('client_alpha');
    expect(replaced.replaced?.prior_mcp_url).toBe(srvA.url);
    expect(replaced.replaced?.recall_cursors_cleared).toBe(1);
    expect(replaced.replaced?.shared_skills_cleaned).toBe(true);
    expect(replaced.replaced?.revoke_prior_client).toContain('client_alpha');
    expect(JSON.stringify(replaced)).not.toContain(ALPHA_CRED);
    expect(JSON.stringify(replaced)).not.toContain(BETA_CRED);

    // Old recall cursor cleared.
    expect(existsSync(join(cursorsDir, 'default.json'))).toBe(false);
    // Shared-skills receipt now belongs to brain-b (no local_conflict from prior principal!).
    const ssReceipt = JSON.parse(readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8'));
    expect(ssReceipt.brain_id).toBe('brain-b');
    expect(ssReceipt.installation_id).toBe('inst-client_beta');
  });

  test('--replace verifies candidate before overwriting and preserves working install on bad candidate credentials', async () => {
    const dir = makeTemp('gbrain-replace-preverify-');
    const root = join(dir, 'root');
    const cGood = credsFor(srvA, 'client_alpha', ALPHA_CRED);
    const cBad = credsFor(srvB, 'client_beta', 'wrong-secret-never-leak-999');

    await installHarnessConnection(cGood, { harness: 'grok-bot', root, verify: true });
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    writeFileSync(join(cursorsDir, 'default.json'), '{"schema_version":1,"last_run_iso":"2026-12-01T00:00:00.000Z"}\n');

    const configBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
    const launcherBefore = readFileSync(join(root, 'bin', 'gbrain'), 'utf8');
    const receiptBefore = readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8');

    let errMsg = '';
    try {
      await installHarnessConnection(cBad, { harness: 'grok-bot', root, replace: true, verify: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('verification_failed');
    expect(errMsg).not.toContain('wrong-secret-never-leak-999');
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(root, 'bin', 'gbrain'), 'utf8')).toBe(launcherBefore);
    expect(readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8')).toBe(receiptBefore);
    expect(existsSync(join(cursorsDir, 'default.json'))).toBe(true);
  });

  test('--replace verifies candidate in isolated staging BEFORE touching live config/token cache, redacts secrets straddling byte 400, and preserves prior install on failure', async () => {
    const dir = makeTemp('gbrain-replace-staged-');
    const root = join(dir, 'root');
    const cGood = credsFor(srvA, 'client_alpha', ALPHA_CRED, { shared_skills: { follow: true } });
    const cFlaky = credsFor(srvA, 'client_flaky_launcher', FLAKY_CRED);

    await installHarnessConnection(cGood, { harness: 'grok-bot', root, verify: true });
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    writeFileSync(join(cursorsDir, 'default.json'), '{"schema_version":1,"last_run_iso":"2026-12-01T00:00:00.000Z"}\n');

    const configBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
    const launcherBefore = readFileSync(join(root, 'bin', 'gbrain'), 'utf8');
    const instructionsBefore = readFileSync(join(root, 'GBRAIN-INSTRUCTIONS.md'), 'utf8');
    const receiptBefore = readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8');
    const ssReceiptBefore = readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8');
    const tokensDir = join(root, '.gbrain', 'remote-tokens');
    const tokenFilesBefore = existsSync(tokensDir) ? Array.from(new Bun.Glob('*.json').scanSync(tokensDir)).sort() : [];

    // Observe live config.json DURING the candidate's whoami RPC: live config MUST still hold client_alpha!
    let liveConfigDuringVerify = '';
    stateA.onWhoamiRequest = (clientId) => {
      if (clientId === 'client_flaky_launcher') {
        liveConfigDuringVerify = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
      }
    };
    stateA.failWhoamiAfterCall = { client_flaky_launcher: 0 };
    stateA.echoBareTokenOnError = { client_flaky_launcher: true };

    let errMsg = '';
    try {
      await installHarnessConnection(cFlaky, { harness: 'grok-bot', root, replace: true, verify: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('verification_failed');
    expect(errMsg).not.toContain(FLAKY_CRED);
    expect(errMsg).not.toContain(FLAKY_CRED.slice(0, 8));
    expect(errMsg).not.toContain('tok-client_flaky_launcher');

    // Live config was NEVER overwritten while candidate verification was in flight.
    expect(liveConfigDuringVerify).toBe(configBefore);

    // Exact preservation of all owned files, cursors, shared-skills, and live remote-tokens (no leaked candidate bearer).
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(root, 'bin', 'gbrain'), 'utf8')).toBe(launcherBefore);
    expect(readFileSync(join(root, 'GBRAIN-INSTRUCTIONS.md'), 'utf8')).toBe(instructionsBefore);
    expect(readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8')).toBe(receiptBefore);
    expect(existsSync(join(cursorsDir, 'default.json'))).toBe(true);
    expect(readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8')).toBe(ssReceiptBefore);
    const tokenFilesAfter = existsSync(tokensDir) ? Array.from(new Bun.Glob('*.json').scanSync(tokensDir)).sort() : [];
    expect(tokenFilesAfter).toEqual(tokenFilesBefore);
  });

  test('same-client secret rotation without --replace preserves working install when rotated secret fails verification', async () => {
    const dir = makeTemp('gbrain-rotate-preserve-');
    const root = join(dir, 'root');
    const cGood = credsFor(srvA, 'client_alpha', ALPHA_CRED);
    const cBadSecret = credsFor(srvA, 'client_alpha', 'bad-rotated-secret-never-overwrite');

    await installHarnessConnection(cGood, { harness: 'grok-bot', root, verify: true });
    const configBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
    const receiptBefore = readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8');

    await expect(installHarnessConnection(cBadSecret, { harness: 'grok-bot', root, verify: true })).rejects.toThrow('verification_failed');
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8')).toBe(receiptBefore);
  });

  test.each([
    ['unexpected_transport', 'client_legacy_transport', LEGACY_CRED, 'unexpected transport=legacy'],
    ['client_id_mismatch', 'client_wrong_id', WRONG_ID_CRED, 'client_id=someone_else'],
    ['requester_scope_required', 'client_refused_scope', REFUSED_CRED, 'requester_scope_required'],
    ['empty_read_sources', 'client_empty_sources', EMPTY_SRC_CRED, 'read_sources is empty'],
  ] as const)('--replace rejects candidate when whoami fails %s and preserves prior install', async (_label, clientId, secret, expectedFragment) => {
    const dir = makeTemp(`gbrain-replace-gate-${_label}-`);
    const root = join(dir, 'root');
    await installHarnessConnection(credsFor(srvA, 'client_alpha', ALPHA_CRED), { harness: 'grok-bot', root, verify: true });
    const configBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
    const receiptBefore = readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8');

    let errMsg = '';
    try {
      await installHarnessConnection(credsFor(srvA, clientId, secret), { harness: 'grok-bot', root, replace: true, verify: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('verification_failed');
    expect(errMsg).toContain(expectedFragment);
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8')).toBe(receiptBefore);
  });

  test('--replace enforces --timeout-ms when launcher whoami stalls and preserves prior install', async () => {
    const dir = makeTemp('gbrain-replace-timeout-');
    const root = join(dir, 'root');
    await installHarnessConnection(credsFor(srvA, 'client_alpha', ALPHA_CRED), { harness: 'grok-bot', root, verify: true });
    const configBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');
    stateA.delayWhoamiMs = { client_beta: 5000 };
    stateB.delayWhoamiMs = { client_beta: 5000 };

    await expect(installHarnessConnection(credsFor(srvB, 'client_beta', BETA_CRED), {
      harness: 'grok-bot',
      root,
      replace: true,
      verify: true,
      verifyTimeoutMs: 1000,
    })).rejects.toThrow('timed out after 1000ms');
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
  });

  test('interrupted --replace with pending_principal_cleanup finishes cursor & shared-skills cleanup on same-client retry', async () => {
    const dir = makeTemp('gbrain-replace-resume-');
    const root = join(dir, 'root');
    const c1 = credsFor(srvA, 'client_alpha', ALPHA_CRED, { shared_skills: { follow: true } });
    const c2 = credsFor(srvB, 'client_beta', BETA_CRED, { shared_skills: { follow: true } });

    await installHarnessConnection(c1, { harness: 'grok-bot', root, verify: true });
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    writeFileSync(join(cursorsDir, 'default.json'), '{"schema_version":1,"last_run_iso":"2026-12-01T00:00:00.000Z"}\n');

    // Simulate a crash right after live files switched to client_beta, before cleanup ran.
    const receiptPath = join(root, '.gbrain', 'harness-connection.json');
    await installHarnessConnection(c2, { harness: 'grok-bot', root, replace: true, verify: false });
    // Restore old cursor & inject pending_principal_cleanup as if process died before cleanup completed.
    writeFileSync(join(cursorsDir, 'stale-old.json'), '{"schema_version":1,"last_run_iso":"2026-12-01T00:00:00.000Z"}\n');
    const interruptedReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    interruptedReceipt.pending_principal_cleanup = {
      prior_client_id: 'client_alpha',
      prior_mcp_url: srvA.url,
      prior_token_cache_key: null,
      started_at: new Date().toISOString(),
    };
    writeFileSync(receiptPath, JSON.stringify(interruptedReceipt, null, 2) + '\n');

    // Re-running with the same new principal completes the pending cleanup and removes the marker.
    const resumed = await installHarnessConnection(c2, { harness: 'grok-bot', root, verify: true }) as Record<string, any>;
    expect(resumed.status).toBe('installed');
    expect(resumed.replaced?.prior_client_id).toBe('client_alpha');
    expect(resumed.replaced?.recall_cursors_cleared).toBe(1);
    expect(existsSync(join(cursorsDir, 'stale-old.json'))).toBe(false);
    const finalReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    expect(finalReceipt.pending_principal_cleanup).toBeUndefined();
  });

  test('--replace rejects symlink in recall-cursors before mutating live config', async () => {
    const dir = makeTemp('gbrain-replace-cursor-symlink-');
    const root = join(dir, 'root');
    await installHarnessConnection(credsFor(srvA, 'client_alpha', ALPHA_CRED), { harness: 'grok-bot', root, verify: false });
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    const outside = join(dir, 'outside.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(cursorsDir, 'linked.json'));
    const cfgBefore = readFileSync(join(root, '.gbrain', 'config.json'), 'utf8');

    await expect(installHarnessConnection(credsFor(srvB, 'client_beta', BETA_CRED), {
      harness: 'grok-bot', root, replace: true, verify: false,
    })).rejects.toThrow();
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(cfgBefore);
    expect(existsSync(outside)).toBe(true);
  });

  test('recall cursors are isolated per remote principal and fence mid-run writes across --replace', async () => {
    const dir = makeTemp('gbrain-cursor-fence-');
    const root = join(dir, 'root');
    await installHarnessConnection(credsFor(srvA, 'client_alpha', ALPHA_CRED), { harness: 'grok-bot', root, verify: false });

    await withEnv({ GBRAIN_HOME: root, GBRAIN_CONFIG: undefined }, async () => {
      // Seed cursor under Principal A.
      const tA = new Date(Date.now() - 60_000);
      writeCursor('default', tA, 'briefing');
      expect(readRecallCursor('default', 'briefing')?.since.toISOString()).toBe(tA.toISOString());

      // Simulate an in-flight recall started before --replace to Principal B.
      const inFlightStartBeforeReplace = new Date(Date.now() - 2_000);
      await installHarnessConnection(credsFor(srvB, 'client_beta', BETA_CRED), { harness: 'grok-bot', root, replace: true, verify: false });

      // Stale late write from Principal A (started before replaced_at) is fenced and must NOT populate Principal B's cursor!
      writeCursor('default', inFlightStartBeforeReplace, 'briefing');
      expect(readRecallCursor('default', 'briefing')).toBeNull();

      // Fresh recall started AFTER replacement writes cleanly under Principal B's connection key.
      const tB = new Date(Date.now() + 500);
      writeCursor('default', tB, 'briefing');
      expect(readRecallCursor('default', 'briefing')?.since.toISOString()).toBe(tB.toISOString());
    });
  });

  test('interrupted prepared replacement (receipt=B, config=A) recovers cleanly, and replacing back from B to A revokes B (not A)', async () => {
    const dir = makeTemp('gbrain-replace-prepared-');
    const root = join(dir, 'root');
    const c1 = credsFor(srvA, 'client_alpha', ALPHA_CRED);
    const c2 = credsFor(srvB, 'client_beta', BETA_CRED);

    await installHarnessConnection(c1, { harness: 'grok-bot', root, verify: false });
    const receiptPath = join(root, '.gbrain', 'harness-connection.json');
    const priorReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    // Simulate a journaled crash where status=prepared already wrote client_beta in receipt while config.json still holds client_alpha.
    writeFileSync(receiptPath, JSON.stringify({
      ...priorReceipt,
      status: 'prepared',
      client_id: 'client_beta',
      mcp_url: srvB.url,
      pending_principal_cleanup: {
        prior_client_id: 'client_alpha',
        prior_mcp_url: srvA.url,
        prior_token_cache_key: null,
        started_at: new Date().toISOString(),
      },
    }, null, 2) + '\n');

    const recovered = await installHarnessConnection(c2, { harness: 'grok-bot', root, replace: true, verify: true }) as Record<string, any>;
    expect(recovered.status).toBe('installed');
    expect(recovered.client_id).toBe('client_beta');
    expect(recovered.replaced?.prior_client_id).toBe('client_alpha');

    // Now simulate stale pending_principal_cleanup naming A while live is B, then replace back to A: revoke must name B, never A.
    const liveReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    liveReceipt.pending_principal_cleanup = {
      prior_client_id: 'client_alpha',
      prior_mcp_url: srvA.url,
      prior_token_cache_key: '../../escape',
      started_at: '2026-12-01T00:00:00.000Z',
    };
    writeFileSync(receiptPath, JSON.stringify(liveReceipt, null, 2) + '\n');
    const outsideSentinel = join(dir, 'escape.json');
    writeFileSync(outsideSentinel, '{"keep":true}');

    const switchedBack = await installHarnessConnection(c1, { harness: 'grok-bot', root, replace: true, verify: true }) as Record<string, any>;
    expect(switchedBack.status).toBe('installed');
    expect(switchedBack.client_id).toBe('client_alpha');
    expect(switchedBack.replaced?.prior_client_id).toBe('client_beta');
    expect(switchedBack.replaced?.revoke_prior_client).toContain('client_beta');
    expect(switchedBack.replaced?.revoke_prior_client).not.toContain('client_alpha');
    // Traversal prior_token_cache_key must never unlink files outside remote-tokens.
    expect(existsSync(outsideSentinel)).toBe(true);
  });

  test('--replace rejects conflicting live .gbrain/.env credential override, preserves edits made during verification, and defers shared-skills deactivation on failed same-client rotation', async () => {
    const dir = makeTemp('gbrain-replace-env-conflict-');
    const root = join(dir, 'root');
    const c1 = credsFor(srvA, 'client_alpha', ALPHA_CRED, { shared_skills: { follow: true } });
    const c2 = credsFor(srvB, 'client_beta', BETA_CRED);

    await installHarnessConnection(c1, { harness: 'grok-bot', root, verify: true });
    const ssBeforeFailedRotate = readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8');

    // 1. Failed same-client rotation with follow:false must NOT deactivate existing shared-skills.
    const cBadFollowOff = credsFor(srvA, 'client_alpha', 'bad-secret-keep-skills', { shared_skills: { follow: false } });
    await expect(installHarnessConnection(cBadFollowOff, { harness: 'grok-bot', root, verify: true })).rejects.toThrow('verification_failed');
    expect(readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8')).toBe(ssBeforeFailedRotate);

    // 2. Live .gbrain/.env setting GBRAIN_REMOTE_CLIENT_SECRET refuses cleanly before switching.
    writeFileSync(join(root, '.gbrain', '.env'), 'GBRAIN_REMOTE_CLIENT_SECRET=stale-override\n');
    await expect(installHarnessConnection(c2, { harness: 'grok-bot', root, replace: true, verify: false })).rejects.toThrow('overrides remote credentials');
    rmSync(join(root, '.gbrain', '.env'));

    // 3. Operator edit to GBRAIN-INSTRUCTIONS.md during staged verification is detected and preserved.
    const editedNote = '# operator edit made during verification\n';
    stateB.onWhoamiRequest = (clientId) => {
      if (clientId === 'client_beta') {
        writeFileSync(join(root, 'GBRAIN-INSTRUCTIONS.md'), editedNote);
      }
    };
    await expect(installHarnessConnection(c2, { harness: 'grok-bot', root, replace: true, verify: true })).rejects.toThrow('configuration_conflict');
    expect(readFileSync(join(root, 'GBRAIN-INSTRUCTIONS.md'), 'utf8')).toBe(editedNote);
  });

  test('pre-upgrade legacy recall cursor is preserved for unchanged thin-client installs and isolated after --replace', async () => {
    const dir = makeTemp('gbrain-cursor-upgrade-');
    const root = join(dir, 'root');
    await installHarnessConnection(credsFor(srvA, 'client_alpha', ALPHA_CRED), { harness: 'grok-bot', root, verify: false });
    const cursorsDir = join(root, '.gbrain', 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    const legacyTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    writeFileSync(join(cursorsDir, 'default.json'), JSON.stringify({ schema_version: 1, last_run_iso: legacyTime.toISOString() }) + '\n');

    await withEnv({ GBRAIN_HOME: root, GBRAIN_CONFIG: undefined }, async () => {
      // Unchanged remote install reads pre-upgrade default.json (no 24h data loss).
      expect(readRecallCursor('default', 'briefing')?.since.toISOString()).toBe(legacyTime.toISOString());
      // After --replace, legacy cursor is cleared and replaced_at disables legacy fallback.
      await installHarnessConnection(credsFor(srvB, 'client_beta', BETA_CRED), { harness: 'grok-bot', root, replace: true, verify: false });
      expect(readRecallCursor('default', 'briefing')).toBeNull();
    });
  });

  test('redactCredentialSecrets removes secret and extra minted tokens cleanly before truncation', () => {
    const secret = 'client-secret-boundary-9999';
    const minted = 'minted-bare-token-8888';
    const raw = `${'a'.repeat(390)}${secret} ${minted}`;
    const redacted = redactCredentialSecrets(raw, { client_secret: secret }, [minted]).slice(0, 400);
    expect(redacted).not.toContain(secret.slice(0, 6));
    expect(redacted).not.toContain(minted.slice(0, 6));
    expect(redacted).toContain('[REDACTED]');
  });

  test('--replace refuses edited owned files, unowned roots, local DBs, and edited shared-skills files', async () => {
    const dir = makeTemp('gbrain-replace-guards-');

    // 1. Edited GBRAIN-INSTRUCTIONS.md
    const rootEdited = join(dir, 'edited');
    const c1 = credsFor(srvA, 'client_alpha', ALPHA_CRED);
    const c2 = credsFor(srvB, 'client_beta', BETA_CRED);
    await installHarnessConnection(c1, { harness: 'grok-bot', root: rootEdited, verify: false });
    writeFileSync(join(rootEdited, 'GBRAIN-INSTRUCTIONS.md'), 'user custom edits');
    await expect(installHarnessConnection(c2, { harness: 'grok-bot', root: rootEdited, replace: true, verify: false })).rejects.toThrow('configuration_conflict');

    // 2. Local DB root must never be converted even with --replace
    const rootLocalDb = join(dir, 'local-db');
    mkdirSync(join(rootLocalDb, '.gbrain', 'brain.pglite'), { recursive: true });
    writeFileSync(join(rootLocalDb, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(rootLocalDb, '.gbrain', 'brain.pglite') }));
    await expect(installHarnessConnection(c2, { harness: 'grok-bot', root: rootLocalDb, replace: true, verify: false })).rejects.toThrow('configuration_conflict');

    // 3. Edited file inside shared-skills refuses cleanly before overwriting config
    const rootSsEdited = join(dir, 'ss-edited');
    await installHarnessConnection(c1, { harness: 'grok-bot', root: rootSsEdited, verify: false });
    const ssDir = join(rootSsEdited, '.gbrain', 'shared-skills');
    mkdirSync(ssDir, { recursive: true });
    writeFileSync(join(ssDir, 'active.json'), '{"custom":true}');
    writeFileSync(join(ssDir, 'receipt.json'), JSON.stringify({
      format_version: 1,
      adapter: 'grok-bot',
      brain_id: 'brain-a',
      installation_id: 'inst-1',
      enrollment_epoch: 1,
      status: 'joined',
      native: 'unverified',
      router_path: join(ssDir, 'router', 'SKILL.md'),
      native_registration: 'unverified',
      freshness: 'advisory_refresh',
      owned_files: { 'active.json': sha256('{"original":true}') },
      pending_files: {},
      next_action: 'reload',
    }));
    const cfgBefore = readFileSync(join(rootSsEdited, '.gbrain', 'config.json'), 'utf8');
    await expect(installHarnessConnection(c2, { harness: 'grok-bot', root: rootSsEdited, replace: true, verify: false })).rejects.toThrow('configuration_conflict');
    expect(readFileSync(join(rootSsEdited, '.gbrain', 'config.json'), 'utf8')).toBe(cfgBefore);
  });

  test('CLI rejects --replace without --install or on non-thin-cli harnesses', async () => {
    const dir = makeTemp('gbrain-replace-cli-args-');
    const handoff = join(dir, 'handoff.json');
    writeCredentials(handoff, credsFor(srvA, 'client_alpha', ALPHA_CRED));

    const noInstall = await runCli(['connect', srvA.url, '--harness', 'grok-bot', '--credentials-file', handoff, '--replace', '--json'], { home: dir });
    expect(noInstall.exitCode).toBe(1);
    expect(noInstall.stdout).toContain('--replace requires --install');

    const codexReplace = await runCli(['connect', srvA.url, '--harness', 'codex', '--credentials-file', handoff, '--install', '--replace', '--no-verify', '--json'], { home: dir });
    expect(codexReplace.exitCode).toBe(1);
    expect(codexReplace.stdout).toContain('thin-CLI');
  });

  test('clearRecallCursorsAt removes cursor json/tmp files, keeps unrelated files, and refuses symlinks', () => {
    const dir = makeTemp('gbrain-cursor-clear-');
    const stateDir = join(dir, '.gbrain');
    const cursorsDir = join(stateDir, 'recall-cursors');
    mkdirSync(cursorsDir, { recursive: true });
    writeFileSync(join(cursorsDir, 'default.json'), '{"schema_version":1}\n');
    writeFileSync(join(cursorsDir, 'default.watch.json'), '{"schema_version":1}\n');
    writeFileSync(join(cursorsDir, 'default.json.tmp.1.abc'), '{}');
    writeFileSync(join(cursorsDir, 'README.txt'), 'keep');

    expect(clearRecallCursorsAt(stateDir)).toBe(3);
    expect(existsSync(join(cursorsDir, 'default.json'))).toBe(false);
    expect(existsSync(join(cursorsDir, 'default.watch.json'))).toBe(false);
    expect(existsSync(join(cursorsDir, 'README.txt'))).toBe(true);

    const outside = join(dir, 'outside.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(cursorsDir, 'linked.json'));
    expect(() => clearRecallCursorsAt(stateDir)).toThrow();
    expect(existsSync(outside)).toBe(true);
  });
});
