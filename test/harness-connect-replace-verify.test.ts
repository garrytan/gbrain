import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installHarnessConnection } from '../src/core/harness/install.ts';
import { writeCredentials, type HarnessCredentials } from '../src/core/harness/credentials.ts';
import { sha256 } from '../src/core/agent-install/state.ts';
import { clearRecallCursorsAt } from '../src/core/recall-cursor-state.ts';

const fixtureCredential = (tag: string) => ['fixture', 'cred', tag].join('-');
const ALPHA_CRED = fixtureCredential('alpha-111');
const ALPHA_ROT_CRED = fixtureCredential('alpha-rot-222');
const FLAKY_CRED = fixtureCredential('flaky-333');
const BETA_CRED = fixtureCredential('beta-444');
import { runCli } from './helpers/cli-spawn.ts';

interface MockServerState {
  validClients: Record<string, { secret: string; scope: string; whoami: Record<string, unknown>; joinBrainId?: string }>;
  orphanCount: number;
  linkableCount: number;
  whoamiCalls: Record<string, number>;
  failWhoamiAfterCall?: Record<string, number>;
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
            const failAfter = state.failWhoamiAfterCall?.[clientId];
            if (failAfter !== undefined && state.whoamiCalls[clientId]! > failAfter) {
              res.statusCode = 401;
              res.end(JSON.stringify({ error: 'unauthorized', leaked_attempt: rec.secret }));
              return;
            }
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'text', text: JSON.stringify(rec.whoami) }] },
            }));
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
          scopes: ['read', 'write'],
          write_source: 'default',
          read_sources: ['default'],
          available_operations: ['whoami', 'query'],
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
  stateB.whoamiCalls = {};
  stateB.failWhoamiAfterCall = undefined;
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
    const badSecret = 'fresh-bad-secret-never-leak-777';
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

  test('--replace atomically rolls back files and preserves cursors/shared-skills if post-install launcher verification fails', async () => {
    const dir = makeTemp('gbrain-replace-rollback-');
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

    // Candidate pre-check (call #1) passes, post-install launcher whoami (call #2) fails with 401!
    stateA.failWhoamiAfterCall = { client_flaky_launcher: 1 };

    let errMsg = '';
    try {
      await installHarnessConnection(cFlaky, { harness: 'grok-bot', root, replace: true, verify: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('verification_failed');
    expect(errMsg).not.toContain(FLAKY_CRED);

    // Exact atomic rollback of all owned files + preserved cursors & shared-skills.
    expect(readFileSync(join(root, '.gbrain', 'config.json'), 'utf8')).toBe(configBefore);
    expect(readFileSync(join(root, 'bin', 'gbrain'), 'utf8')).toBe(launcherBefore);
    expect(readFileSync(join(root, 'GBRAIN-INSTRUCTIONS.md'), 'utf8')).toBe(instructionsBefore);
    expect(readFileSync(join(root, '.gbrain', 'harness-connection.json'), 'utf8')).toBe(receiptBefore);
    expect(existsSync(join(cursorsDir, 'default.json'))).toBe(true);
    expect(readFileSync(join(root, '.gbrain', 'shared-skills', 'receipt.json'), 'utf8')).toBe(ssReceiptBefore);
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
