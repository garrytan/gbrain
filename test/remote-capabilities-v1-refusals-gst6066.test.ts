/**
 * GST-6066 (GST-6023 PR 1B): Red-first security & contract tests for:
 *  1. Unified pre-advertisement callable-ops filter across serve-http-mcp,
 *     resolveAuthCapabilities (gbrain://capabilities), whoami, and sharedSkillToolAccess
 *     (cliOnly exclusion, attested actor narrowing, hidden-but-callable ops under
 *     narrowed advertised_surface, publish gates, search_stats/search_tune admin scope).
 *  2. Legacy bearer whoami populating available_operations + shared_skills while
 *     keeping whoami (write_source/read_sources) vs HTTP resource (source_id/federated_read) exact.
 *  3. Structured Agent Operator v1 refusals (code=requires_local_engine,
 *     fix.next=tell_user_to_run, fix.actor=host_admin) for host-only commands
 *     (sync, extraction-review, google, init incl. --migrate-only & launcher-root --force,
 *     agent register, mcp, and post-connect host-only hints).
 *  4. Thin-client jobs submit|cancel|retry routing (--dry-run zero writes, local-only
 *     flag refusal, bulk cancel/retry refusal) + submit_job remote queue/priority clamp
 *     and Decision B1 REMOTE_JOB_NAMES (no bulk extract).
 *  5. Read-only default remote ping (whoami on read-only & repo-less hosts; --sync opt-in).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { filterCallableOperations, resolveAuthCapabilities } from '../src/core/harness/capabilities.ts';
import { sharedSkillToolAccess } from '../src/core/shared-skills/tool-access.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { advertisedOps } from '../src/mcp/surface.ts';
import { publishGatesFromDisabled } from '../src/core/ops/callable.ts';
import { disabledOpsForPublishGates } from '../src/mcp/publish-gates.ts';
import { REMOTE_JOB_NAMES } from '../src/core/minions/submission-authority.ts';
import * as mcpClient from '../src/core/mcp-client.ts';
import * as cliForceExit from '../src/core/cli-force-exit.ts';
import { routeThinClientCommand } from '../src/commands/thin-client-routing.ts';
import { runRemote } from '../src/commands/remote.ts';
import { runCli, runCliBatch } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI_ONLY_NON_LOCAL_OPS = [
  'purge_fact',
  'list_page_purges',
  'unpurge_page',
  'storage_register',
  'storage_update',
  'household_replace',
];

describe('PR 1B.1 & 1B.2: unified callable-ops filter & legacy whoami', () => {
  let engine: BrainEngine;
  let cleanupEngine: () => Promise<void>;
  const cfg: GBrainConfig = { engine: 'pglite' };

  beforeAll(async () => {
    const e = new PGLiteEngine();
    await e.connect({ engine: 'pglite' });
    await e.initSchema();
    engine = e;
    cleanupEngine = () => e.disconnect();
  }, 60_000);

  afterAll(async () => {
    await cleanupEngine();
  });

  function makeCtx(auth: AuthInfo, extra: Partial<OperationContext> = {}): OperationContext {
    return {
      engine,
      config: cfg,
      remote: true,
      transport: 'http',
      sourceId: auth.sourceId ?? 'default',
      dryRun: false,
      auth,
      logger: { info() {}, warn() {}, error() {} },
      ...extra,
    };
  }

  test('search_stats and search_tune are classified as admin scope', async () => {
    expect(operationsByName['search_stats']?.scope).toBe('admin');
    expect(operationsByName['search_tune']?.scope).toBe('admin');

    const writerAuth: AuthInfo = {
      token: 'test-only',
      clientId: 'gbrain_cl_writer',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_writer' },
      scopes: ['read', 'write'],
      sourceId: 'default',
      allowedSources: ['default'],
      surface: 'full',
      effectiveSurface: 'full',
    };
    const writerCaps = await resolveAuthCapabilities(writerAuth, engine, cfg, { surfaceCeiling: 'full' });
    expect(writerCaps.available_operations).not.toContain('search_stats');
    expect(writerCaps.available_operations).not.toContain('search_tune');
    expect(writerCaps.available_operations).toContain('search_modes');

    const adminAuth: AuthInfo = { ...writerAuth, scopes: ['read', 'write', 'admin'] };
    const adminCaps = await resolveAuthCapabilities(adminAuth, engine, cfg, { surfaceCeiling: 'full' });
    expect(adminCaps.available_operations).toContain('search_stats');
    expect(adminCaps.available_operations).toContain('search_tune');
  });

  test('cliOnly ops are excluded from resolveAuthCapabilities, OAuth whoami, legacy whoami, sharedSkillToolAccess, and filterCallableOperations', async () => {
    const adminOAuth: AuthInfo = {
      token: 'test-only',
      clientId: 'gbrain_cl_admin',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_admin' },
      scopes: ['read', 'write', 'admin', 'sources_admin', 'users_admin'],
      sourceId: 'default',
      allowedSources: ['default'],
      surface: 'full',
      effectiveSurface: 'full',
    };
    const adminLegacy: AuthInfo = {
      token: 'test-only',
      clientId: 'legacy-admin',
      clientName: 'legacy-admin',
      principal: { kind: 'legacy_token', id: '00000000-0000-4000-8000-000000000009' },
      scopes: ['read', 'write', 'admin', 'sources_admin', 'users_admin'],
      sourceId: 'default',
      allowedSources: ['default'],
      surface: 'full',
      effectiveSurface: 'full',
    };

    const disabled = await disabledOpsForPublishGates(engine, cfg);
    const publishGates = publishGatesFromDisabled(operations, disabled);
    const directCallable = filterCallableOperations(operations, {
      transport: 'http',
      surface: 'full',
      surfaceCeiling: 'full',
      scopes: adminOAuth.scopes,
      publishGates,
      auth: adminOAuth,
    }).map(op => op.name).sort();

    const oauthCaps = await resolveAuthCapabilities(adminOAuth, engine, cfg, { surfaceCeiling: 'full' });
    const oauthWhoami = (await operationsByName['whoami']!.handler(makeCtx(adminOAuth, { surfaceCeiling: 'full' }), {})) as Record<string, any>;
    const legacyWhoami = (await operationsByName['whoami']!.handler(makeCtx(adminLegacy, { surfaceCeiling: 'full' }), {})) as Record<string, any>;
    const skillAccessOAuth = await sharedSkillToolAccess(makeCtx(adminOAuth, { surfaceCeiling: 'full' }));
    const skillAccessLegacy = await sharedSkillToolAccess(makeCtx(adminLegacy, { surfaceCeiling: 'full' }));

    for (const cliOnlyName of CLI_ONLY_NON_LOCAL_OPS) {
      expect(directCallable).not.toContain(cliOnlyName);
      expect(oauthCaps.available_operations).not.toContain(cliOnlyName);
      expect(oauthWhoami.available_operations).not.toContain(cliOnlyName);
      expect(legacyWhoami.available_operations).not.toContain(cliOnlyName);
      expect(skillAccessOAuth).not.toContain(cliOnlyName);
      expect(skillAccessLegacy).not.toContain(cliOnlyName);
    }

    // Exact callable parity across all four surfaces
    expect([...oauthCaps.available_operations!].sort()).toEqual(directCallable);
    expect([...oauthWhoami.available_operations].sort()).toEqual(directCallable);
    expect([...legacyWhoami.available_operations].sort()).toEqual(directCallable);
    expect(skillAccessOAuth).toEqual(directCallable);
    expect(skillAccessLegacy).toEqual(directCallable);

    // Legacy whoami exposes available_operations + shared_skills + write_source/read_sources
    expect(legacyWhoami.transport).toBe('legacy');
    expect(legacyWhoami.write_source).toBe('default');
    expect(legacyWhoami.read_sources).toEqual(['default']);
    expect(legacyWhoami.shared_skills).toMatchObject({
      protocol_version: 2,
      native_activation: 'unverified',
    });
    expect(typeof legacyWhoami.shared_skills.catalog).toBe('boolean');

    // HTTP capabilities resource keeps source_id / federated_read (not write_source / read_sources)
    expect(oauthCaps.source_id).toBe('default');
    expect(oauthCaps.federated_read).toEqual(['default']);
    expect((oauthCaps as Record<string, unknown>).write_source).toBeUndefined();
    expect((oauthCaps as Record<string, unknown>).read_sources).toBeUndefined();

    // Unconditional grant checks: requiresExplicitApproval ops (reveal_secret, join_brain, leave_brain, sync_brain_skills) require snapshot membership, and NO_SOURCES returns []
    expect(directCallable).not.toContain('reveal_secret');
    expect(oauthCaps.available_operations).not.toContain('reveal_secret');
    const legacyMemberNoSnap: AuthInfo = {
      ...adminLegacy,
      scopes: ['read', 'skills_member_self'],
    };
    const memberWhoami = (await operationsByName['whoami']!.handler(makeCtx(legacyMemberNoSnap, { surfaceCeiling: 'full' }), {})) as Record<string, any>;
    expect(memberWhoami.available_operations).not.toContain('join_brain');
    expect(memberWhoami.shared_skills.can_join).toBe(false);
    const withReveal = filterCallableOperations(operations, {
      transport: 'http',
      surface: 'full',
      surfaceCeiling: 'full',
      scopes: adminOAuth.scopes,
      publishGates,
      auth: { ...adminOAuth, allowedOperations: ['get_page', 'reveal_secret'] },
    }).map(op => op.name);
    expect(withReveal).toContain('reveal_secret');

    const { NO_SOURCES } = await import('../src/core/source-id.ts');
    const noSourcesCaps = await resolveAuthCapabilities({ ...adminOAuth, sourceId: NO_SOURCES, allowedSources: [] }, engine, cfg, { surfaceCeiling: 'full' });
    expect(noSourcesCaps.available_operations).toEqual([]);
  });

  test('attested actor narrows available_operations and sharedSkillToolAccess identically to serve-http-mcp', async () => {
    const attestedAuth: AuthInfo = {
      token: 'test-only',
      clientId: 'gbrain_cl_qm',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_qm' },
      scopes: ['read', 'write', 'admin'],
      sourceId: 'default',
      allowedSources: ['default'],
      surface: 'full',
      effectiveSurface: 'full',
      attest: { system: 'qm', ops: ['whoami', 'search', 'get_page', 'get_stats'], sources: null },
    };

    const actorAccess = {
      actor: { system: 'qm', external_id: 'U_ALICE', member: 'alice-example' },
    };

    const [capsViaOpt, whoamiRes, skillTools] = await withCallerAccess(actorAccess, async () => {
      const c = await resolveAuthCapabilities(attestedAuth, engine, cfg, { surfaceCeiling: 'full', attest: attestedAuth.attest });
      const w = (await operationsByName['whoami']!.handler(makeCtx(attestedAuth, { surfaceCeiling: 'full' }), {})) as Record<string, any>;
      const s = await sharedSkillToolAccess(makeCtx(attestedAuth, { surfaceCeiling: 'full' }));
      return [c, w, s] as const;
    });

    // get_stats is admin -> not attestableOp -> excluded even though listed in attest.ops
    const expected = ['get_page', 'search', 'whoami'];
    expect([...capsViaOpt.available_operations!].sort()).toEqual(expected);
    expect([...whoamiRes.available_operations].sort()).toEqual(expected);
    expect(skillTools).toEqual(expected);
  });

  test('hidden-but-callable ops stay in available_operations even when advertisedOps narrows tools/list', async () => {
    const writerAuth: AuthInfo = {
      token: 'test-only',
      clientId: 'gbrain_cl_adv',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_adv' },
      scopes: ['read', 'write'],
      sourceId: 'default',
      allowedSources: ['default'],
      surface: 'full',
      effectiveSurface: 'full',
    };
    const disabled = await disabledOpsForPublishGates(engine, cfg);
    const publishGates = publishGatesFromDisabled(operations, disabled);
    const callableOps = filterCallableOperations(operations, {
      transport: 'http',
      surface: 'full',
      surfaceCeiling: 'full',
      scopes: writerAuth.scopes,
      publishGates,
      auth: writerAuth,
    });
    const listedUnderVerbs = advertisedOps(callableOps, 'full', 'verbs').map(o => o.name);
    const caps = await resolveAuthCapabilities(writerAuth, engine, cfg, { surfaceCeiling: 'full' });

    // open_loops is hidden from verbs advertisement, yet remains callable on a full surface
    expect(listedUnderVerbs).not.toContain('open_loops');
    expect(callableOps.map(o => o.name)).toContain('open_loops');
    expect(caps.available_operations).toContain('open_loops');
  });
});

describe('PR 1B.3: host-only structured Agent Operator v1 refusals', () => {
  let thinHome: string;
  let launcherRoot: string;

  beforeAll(() => {
    thinHome = mkdtempSync(join(tmpdir(), 'gbrain-pr1b-thin-'));
    mkdirSync(join(thinHome, '.gbrain'), { recursive: true });
    writeFileSync(join(thinHome, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: 'http://127.0.0.1:1',
        mcp_url: 'http://127.0.0.1:1/mcp',
        oauth_client_id: 'cid-example',
        oauth_client_secret: 'fixture',
      },
    }, null, 2));

    launcherRoot = mkdtempSync(join(tmpdir(), 'gbrain-pr1b-launcher-'));
    mkdirSync(join(launcherRoot, '.gbrain'), { recursive: true });
    writeFileSync(join(launcherRoot, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: 'http://127.0.0.1:1',
        mcp_url: 'http://127.0.0.1:1/mcp',
        oauth_client_id: 'cid-launcher',
        oauth_client_secret: 'fixture',
      },
    }, null, 2));
    writeFileSync(join(launcherRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      harness: 'grok-bot',
      client_id: 'cid-launcher',
      mcp_url: 'http://127.0.0.1:1/mcp',
      root: launcherRoot,
      status: 'prepared',
      owned_files: {},
    }, null, 2));
  });

  afterAll(() => {
    rmSync(thinHome, { recursive: true, force: true });
    rmSync(launcherRoot, { recursive: true, force: true });
  });

  const env = { GBRAIN_REMOTE_CLIENT_SECRET: undefined };

  test('host-only commands emit v1 requires_local_engine with fix.next=tell_user_to_run and accurate hints', async () => {
    const cmds: string[][] = [
      ['sync', '--json'],
      ['extraction-review', '--json'],
      ['google', 'status', '--json'],
      ['google', 'connect', '--json'],
      ['init', '--json', '--non-interactive'],
      ['init', '--migrate-only', '--json'],
      ['agent', 'register', 'alice-example', '--harness', 'codex', '--url', 'https://brain.example/mcp', '--json'],
      ['mcp', 'grant', 'alice-example', '--harness', 'grok-bot', '--profile', 'memory-writer', '--source', 'default', '--url', 'https://brain.example/mcp', '--json'],
      ['import', '--json'],
      ['models', '--json'],
      ['agent', 'logs', '--json'],
    ];
    const results = await runCliBatch(cmds, { home: thinHome, env, timeoutMs: 60_000 });

    const byCmd = (idx: number, expectedActor: 'host_admin' | 'user' = 'host_admin') => {
      const r = results[idx]!;
      expect(r.exitCode, `cmd=${cmds[idx]!.join(' ')} stderr=${r.stderr}`).toBe(1);
      const doc = JSON.parse(r.stdout.trim());
      expect(doc.code, `cmd=${cmds[idx]!.join(' ')}`).toBe('requires_local_engine');
      expect(doc.fix?.actor, `cmd=${cmds[idx]!.join(' ')}`).toBe(expectedActor);
      if (expectedActor === 'host_admin') {
        expect(doc.fix?.next, `cmd=${cmds[idx]!.join(' ')}`).toBe('tell_user_to_run');
      }
      return { r, doc };
    };

    // sync: must NOT tell user to call localOnly sync_brain as a remote MCP op
    const syncRes = byCmd(0);
    expect(syncRes.doc.why ?? syncRes.doc.suggestion).toContain('jobs submit sync');
    expect(syncRes.doc.suggestion).not.toContain('Use the dedicated `sync_brain` MCP operation');

    // extraction-review: must NOT emit generic "or use the corresponding MCP tool"
    const extRev = byCmd(1);
    expect(extRev.doc.suggestion).not.toContain('corresponding MCP tool');
    expect(extRev.doc.why ?? extRev.doc.suggestion).toContain('extract-entities');

    // google status & connect: v1 refusal without touching local credential vault
    const googleStatus = byCmd(2);
    expect(googleStatus.doc.ok).toBe(false);
    const googleConnect = byCmd(3);
    expect(googleConnect.doc.ok).toBe(false);
    expect(existsSync(join(thinHome, '.gbrain', 'creds'))).toBe(false);

    // init (client-side recovery; NEVER prescribes bare gbrain init on host!) & init --migrate-only (host_admin)
    const initPlain = byCmd(4, 'user');
    expect(initPlain.doc.reason).toBe('thin_client_config_present');
    expect(initPlain.doc.suggestion).not.toContain('Pass --force to overwrite');
    expect(initPlain.doc.fix?.argv).toEqual(['gbrain', 'init', '--mcp-only', '--force']);
    const initMigrate = byCmd(5, 'host_admin');
    expect(initMigrate.doc.reason).toBe('thin_client_config_present');
    expect(initMigrate.doc.fix?.argv).toEqual(['gbrain', 'init', '--migrate-only']);

    // agent register: v1 requires_local_engine + preserves legacy ok/reason
    const agentReg = byCmd(6);
    expect(agentReg.doc.ok).toBe(false);
    expect(agentReg.doc.reason).toBe('thin_client');

    // mcp grant: v1 requires_local_engine + preserves legacy status/reason
    const mcpGrant = byCmd(7);
    expect(mcpGrant.doc.status).toBe('error');
    expect(mcpGrant.doc.reason).toBe('host_administration_required');

    // import, models, agent logs: pinpoint hints without generic "corresponding MCP tool"
    for (const idx of [8, 9, 10]) {
      const { doc } = byCmd(idx);
      expect(doc.suggestion).not.toContain('corresponding MCP tool');
    }
    expect(byCmd(10).doc.why ?? byCmd(10).doc.suggestion).toContain('submit_agent');
  }, 120_000);

  test('gbrain init --force inside a harness launcher root (incl. prepared-only receipt) is hard-refused', async () => {
    const before = readFileSync(join(launcherRoot, '.gbrain', 'config.json'), 'utf8');
    const r = await runCli(['init', '--force', '--pglite', '--no-embedding', '--non-interactive', '--json'], {
      home: launcherRoot,
      env,
      timeoutMs: 60_000,
    });
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.code).toBe('requires_local_engine');
    expect(doc.fix?.actor).toBe('user');
    expect(doc.fix?.argv).toEqual(['gbrain', 'connect', '--harness', 'grok-bot', '--root', launcherRoot, '--status']);
    expect(doc.suggestion).not.toContain('--replace');
    expect(readFileSync(join(launcherRoot, '.gbrain', 'config.json'), 'utf8')).toBe(before);

    // Prepared-only receipt (interrupted install before config.json existed) must STILL refuse init --force
    const preparedRoot = mkdtempSync(join(tmpdir(), 'gbrain-pr1b-prepared-'));
    try {
      mkdirSync(join(preparedRoot, '.gbrain'), { recursive: true });
      writeFileSync(join(preparedRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({ status: 'prepared', mcp_url: 'http://127.0.0.1:1/mcp' }));
      const rp = await runCli(['init', '--force', '--pglite', '--no-embedding', '--non-interactive', '--json'], {
        home: preparedRoot,
        env,
        timeoutMs: 60_000,
      });
      expect(rp.exitCode).toBe(1);
      const pdoc = JSON.parse(rp.stdout.trim());
      expect(pdoc.code).toBe('requires_local_engine');
      expect(pdoc.fix?.argv).toEqual(['gbrain', 'remote', 'ping']);
      expect(existsSync(join(preparedRoot, '.gbrain', 'config.json'))).toBe(false);
    } finally {
      rmSync(preparedRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('thin-client mcp grant emits JSON by default without --json and --brain jobs cancel is refused', async () => {
    const [mcpNoFlag, brainJobs, brainRemote, badDelay, googleHelp] = await runCliBatch([
      ['mcp', 'grant', 'alice-example', '--harness', 'grok-bot', '--profile', 'memory-writer', '--source', 'default', '--url', 'https://brain.example/mcp'],
      ['--brain', 'other', 'jobs', 'cancel', '42', '--json'],
      ['--brain', 'other', 'remote', 'ping', '--sync', '--json'],
      ['jobs', 'submit', 'sync', '--delay', 'abc', '--json'],
      ['google', '--help'],
    ], { home: thinHome, env, timeoutMs: 60_000 });

    expect(mcpNoFlag!.exitCode).toBe(1);
    const mcpDoc = JSON.parse(mcpNoFlag!.stdout.trim());
    expect(mcpDoc.code).toBe('requires_local_engine');
    expect(mcpDoc.status).toBe('error');
    expect(mcpDoc.reason).toBe('host_administration_required');

    expect(brainJobs!.exitCode).toBe(2);
    expect(brainJobs!.stdout + brainJobs!.stderr).toContain('--brain');

    expect(brainRemote!.exitCode).toBe(2);
    expect(JSON.parse(brainRemote!.stdout.trim()).code).toBe('invalid_params');
    expect(brainRemote!.stdout + brainRemote!.stderr).toContain('--brain');

    expect(badDelay!.exitCode).toBe(2);
    expect(JSON.parse(badDelay!.stdout.trim()).code).toBe('invalid_params');

    expect(googleHelp!.exitCode).toBe(0);
    expect(googleHelp!.stdout).toContain('gbrain google');
  }, 60_000);
});

describe('PR 1B.4: thin-client jobs submit|cancel|retry & submit_job security clamp', () => {
  const cfg: GBrainConfig = {
    engine: 'pglite',
    remote_mcp: {
      mcp_url: 'http://127.0.0.1:1/mcp',
      issuer_url: 'http://127.0.0.1:1',
      oauth_client_id: 'fixture',
      oauth_client_secret: 'fixture',
    },
  };

  let calls: Array<{ tool: string; args: Record<string, unknown> }>;
  let reply: (tool: string, args: Record<string, unknown>) => unknown;
  let callSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;
  let finalSpy: ReturnType<typeof spyOn>;
  let stdoutDocs: string[];
  let logs: string[];
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    calls = [];
    stdoutDocs = [];
    logs = [];
    prevExitCode = process.exitCode;
    cliForceExit._resetCliExitVerdictForTests();
    reply = (tool, args) => {
      if (tool === 'submit_job') {
        return args.dry_run ? { dry_run: true, action: 'submit_job', name: args.name } : { id: 42, name: args.name, status: 'waiting', queue: 'default', priority: 10 };
      }
      if (tool === 'wait_job') return { id: 42, name: 'sync', status: 'completed', terminal: true };
      if (tool === 'cancel_job') return { id: args.id, name: 'sync', status: 'cancelled' };
      if (tool === 'retry_job') return { id: args.id, name: 'sync', status: 'waiting' };
      return { ok: true };
    };
    callSpy = spyOn(mcpClient, 'callRemoteTool').mockImplementation(async (_c: unknown, tool: string, args: Record<string, unknown> = {}) => {
      calls.push({ tool, args });
      return { content: [{ type: 'text', text: JSON.stringify(reply(tool, args)) }] } as never;
    });
    logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    errSpy = spyOn(console, 'error').mockImplementation(() => {});
    finalSpy = spyOn(cliForceExit, 'writeStdoutFinal').mockImplementation(async (doc: string) => { stdoutDocs.push(doc); });
  });

  afterEach(() => {
    callSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    finalSpy.mockRestore();
    cliForceExit._resetCliExitVerdictForTests();
    process.exitCode = prevExitCode ?? 0;
  });

  test('Decision B1: REMOTE_JOB_NAMES excludes bulk extract', () => {
    expect([...REMOTE_JOB_NAMES]).toEqual(['sync', 'import', 'lint', 'lint-fix']);
    expect((REMOTE_JOB_NAMES as readonly string[]).includes('extract')).toBe(false);
  });

  test('jobs submit forwards only explicit remote schema + handles --dry-run safely', async () => {
    expect(await routeThinClientCommand(cfg, 'jobs', [
      'submit', 'sync', '--params', '{"pull":true}', '--delay', '500', '--timeout-ms', '60000', '--lock-duration-ms', '30000', '--json',
    ])).toBe(true);
    expect(calls).toEqual([{
      tool: 'submit_job',
      args: { name: 'sync', data: { pull: true }, delay: 500, timeout_ms: 60000, lock_duration_ms: 30000 },
    }]);

    // --dry-run forwards dry_run: true and NEVER invokes wait_job even with --follow
    calls.length = 0;
    expect(await routeThinClientCommand(cfg, 'jobs', ['submit', 'sync', '--dry-run', '--follow', '--json'])).toBe(true);
    expect(calls).toEqual([{ tool: 'submit_job', args: { name: 'sync', dry_run: true } }]);
  });

  test('jobs submit --follow translates to wait_job polling until terminal', async () => {
    let waitCalls = 0;
    reply = (tool, args) => {
      if (tool === 'submit_job') return { id: 55, name: args.name, status: 'waiting' };
      if (tool === 'wait_job') {
        waitCalls++;
        return waitCalls === 1
          ? { id: 55, name: 'sync', status: 'active', terminal: false }
          : { id: 55, name: 'sync', status: 'completed', terminal: true };
      }
      return {};
    };
    expect(await routeThinClientCommand(cfg, 'jobs', ['submit', 'sync', '--follow', '--json'])).toBe(true);
    expect(calls.map(c => c.tool)).toEqual(['submit_job', 'wait_job', 'wait_job']);
    expect(calls[1]!.args).toMatchObject({ id: 55 });
  });

  test('jobs submit/cancel/retry reject missing flag values and unknown flags with exit 2 and 0 RPCs', async () => {
    for (const argv of [
      ['submit', 'sync', '--delay', 'abc', '--json'],
      ['submit', 'sync', '--delay', '-1', '--json'],
      ['submit', 'sync', '--delay'],
      ['submit', 'sync', '--params', '--json'],
      ['submit', 'sync', '--max-usd', '1', '--json'],
      ['submit', 'sync', '--timeout-ms', '0', '--json'],
      ['submit', 'sync', '--lock-duration-ms', 'nope', '--json'],
      ['cancel', '42', '--bogus', '--json'],
      ['retry', '42', 'extra', '--json'],
    ]) {
      calls.length = 0;
      stdoutDocs.length = 0;
      cliForceExit._resetCliExitVerdictForTests();
      expect(await routeThinClientCommand(cfg, 'jobs', argv)).toBe(true);
      expect(calls).toEqual([]);
      expect(cliForceExit.currentExitCode()).toBe(2);
      if (argv.includes('--json')) {
        const doc = JSON.parse(stdoutDocs.join(''));
        expect(doc.code, argv.join(' ')).toBe('invalid_params');
      }
    }
  });

  test('jobs submit --follow sets exit 124 on timeout and preserves job ID if wait_job fails', async () => {
    reply = (tool, args) => {
      if (tool === 'submit_job') return { id: 77, name: args.name, status: 'waiting' };
      if (tool === 'wait_job') return { id: 77, name: 'sync', status: 'active', terminal: false };
      return {};
    };
    expect(await routeThinClientCommand(cfg, 'jobs', ['submit', 'sync', '--follow', '--json'])).toBe(true);
    expect(calls.filter(c => c.tool === 'wait_job').length).toBe(60);
    expect(cliForceExit.currentExitCode()).toBe(124);

    // Wait failure must NOT lose submitted job ID
    calls.length = 0;
    logs.length = 0;
    cliForceExit._resetCliExitVerdictForTests();
    reply = (tool, args) => {
      if (tool === 'submit_job') return { id: 88, name: args.name, status: 'waiting' };
      if (tool === 'wait_job') throw new Error('429 rate limited');
      return {};
    };
    expect(await routeThinClientCommand(cfg, 'jobs', ['submit', 'sync', '--follow', '--json'])).toBe(true);
    expect(cliForceExit.currentExitCode()).toBe(1);
    const outDoc = JSON.parse(logs.join('\n'));
    expect(outDoc).toMatchObject({ id: 88, follow_failed: true, check_command: 'gbrain jobs wait 88' });
  });

  test('jobs submit refuses local-only flags BEFORE calling MCP with v1 requires_local_engine', async () => {
    const localOnlyCases = [
      ['submit', 'sync', '--idempotency-key', 'k1', '--json'],
      ['submit', 'sync', '--max-stalled', '2', '--json'],
      ['submit', 'sync', '--max-waiting', '5', '--json'],
      ['submit', 'sync', '--backoff-type', 'fixed', '--json'],
      ['submit', 'sync', '--backoff-delay', '1000', '--json'],
      ['submit', 'sync', '--backoff-jitter', '0.1', '--json'],
      ['submit', 'sync', '--queue-only', '--json'],
      ['submit', 'sync', '--queue', 'custom', '--json'],
      ['submit', 'sync', '--priority', '0', '--json'],
    ];
    for (const argv of localOnlyCases) {
      calls.length = 0;
      stdoutDocs.length = 0;
      cliForceExit._resetCliExitVerdictForTests();
      expect(await routeThinClientCommand(cfg, 'jobs', argv)).toBe(true);
      expect(calls).toEqual([]);
      expect(cliForceExit.currentExitCode()).toBe(1);
      const doc = JSON.parse(stdoutDocs.join(''));
      expect(doc.code, argv.join(' ')).toBe('requires_local_engine');
      expect(doc.fix?.next, argv.join(' ')).toBe('tell_user_to_run');
      expect(doc.fix?.argv, argv.join(' ')).toEqual(['gbrain', 'jobs', 'submit', 'sync']);
    }
  });

  test('jobs submit surfaces host no_worker notice on stderr and JSON output', async () => {
    const errLines: string[] = [];
    errSpy.mockImplementation((...a: unknown[]) => { errLines.push(a.map(String).join(' ')); });
    callSpy.mockImplementationOnce(async () => ({
      content: [
        { type: 'text', text: JSON.stringify({ id: 91, name: 'sync', status: 'waiting' }) },
        { type: 'text', text: '[gbrain notice no_worker kind=warning]\nwhy: No worker is running for queue default.\nfix: gbrain jobs work --once' },
      ],
    }) as never);
    expect(await routeThinClientCommand(cfg, 'jobs', ['submit', 'sync', '--json'])).toBe(true);
    expect(errLines.join('\n')).toContain('no_worker');
    const outDoc = JSON.parse(logs.join('\n'));
    expect(outDoc.id).toBe(91);
    expect(outDoc.notices?.[0]?.code).toBe('no_worker');
  });

  test('jobs cancel & retry route single positive integer ID and refuse bulk/--dry-run forms before RPC', async () => {
    expect(await routeThinClientCommand(cfg, 'jobs', ['cancel', '42', '--json'])).toBe(true);
    expect(calls).toEqual([{ tool: 'cancel_job', args: { id: 42 } }]);

    calls.length = 0;
    expect(await routeThinClientCommand(cfg, 'jobs', ['retry', '42', '--json'])).toBe(true);
    expect(calls).toEqual([{ tool: 'retry_job', args: { id: 42 } }]);

    for (const bulkArgs of [
      ['cancel', '--select', 'all', '--json'],
      ['cancel', '--group', 'g1', '--json'],
      ['cancel', '42', '--dry-run', '--json'],
      ['retry', '42', '--dry-run', '--json'],
    ]) {
      calls.length = 0;
      stdoutDocs.length = 0;
      cliForceExit._resetCliExitVerdictForTests();
      expect(await routeThinClientCommand(cfg, 'jobs', bulkArgs)).toBe(true);
      expect(calls).toEqual([]);
      expect(cliForceExit.currentExitCode()).toBe(1);
      const doc = JSON.parse(stdoutDocs.join(''));
      expect(doc.code, bulkArgs.join(' ')).toBe('requires_local_engine');
      expect(doc.fix?.next, bulkArgs.join(' ')).toBe('tell_user_to_run');
    }
  });

});

describe('PR 1B.4b: real PGLite submit_job remote queue/priority clamp & zero-write dry-run', () => {
  let jobEngine: PGLiteEngine;
  let repoDir: string;

  beforeAll(async () => {
    jobEngine = new PGLiteEngine();
    await jobEngine.connect({ engine: 'pglite' });
    await jobEngine.initSchema();
    repoDir = mkdtempSync(join(tmpdir(), 'gbrain-pr1b-repo-'));
    Bun.spawnSync(['git', 'init', '-q'], { cwd: repoDir });
    await jobEngine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [repoDir, 'default']);
    await jobEngine.executeRaw(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ('gbrain_cl_admin', 'hash-fixture', 'example-admin', 'read write admin', 'default')",
    );
  }, 60_000);

  afterAll(async () => {
    await jobEngine?.disconnect();
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  test('remote queue/priority hard-clamped, --dry-run performs ZERO DB writes, bulk extract refused, local keeps custom options', async () => {
    const submitOp = operationsByName['submit_job']!;
    const remoteAuth: AuthInfo = {
      token: 'test-only',
      clientId: 'gbrain_cl_admin',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_admin' },
      scopes: ['read', 'write', 'admin'],
      sourceId: 'default',
      allowedSources: ['default'],
    };
    const baseCtx: OperationContext = {
      engine: jobEngine,
      config: { engine: 'pglite' },
      remote: true,
      transport: 'http',
      sourceId: 'default',
      dryRun: false,
      auth: remoteAuth,
      logger: { info() {}, warn() {}, error() {} },
    };

    // 1. dry_run=true writes ZERO rows
    const dryRes = (await submitOp.handler({ ...baseCtx, dryRun: true }, { name: 'sync', queue: 'rogue', priority: -99 })) as Record<string, unknown>;
    expect(dryRes).toMatchObject({ dry_run: true, action: 'submit_job', name: 'sync' });
    const [countAfterDry] = await jobEngine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs');
    expect(countAfterDry?.n).toBe(0);

    // 2. Remote submit with rogue queue + urgent negative priority is clamped
    const enqueued = (await submitOp.handler(baseCtx, { name: 'sync', queue: 'unserviced-queue', priority: -50 })) as Record<string, unknown>;
    expect(enqueued.queue).toBe('default');
    expect(typeof enqueued.priority).toBe('number');
    expect(enqueued.priority as number).toBeGreaterThan(0);

    // 3. Remote bulk extract is refused (Decision B1)
    await expect(submitOp.handler(baseCtx, { name: 'extract' })).rejects.toThrow(/unsupported remote job/i);

    // 4. Trusted local submit still honors custom queue and priority
    const localEnqueued = (await submitOp.handler(
      { ...baseCtx, remote: false, transport: undefined, auth: undefined },
      { name: 'sync', queue: 'maintenance', priority: 0 },
    )) as Record<string, unknown>;
    expect(localEnqueued.queue).toBe('maintenance');
    expect(localEnqueued.priority).toBe(0);
  });
});

describe('PR 1B.5: remote ping defaults to read-only whoami (--sync opt-in)', () => {
  let server: Server;
  let port: number;
  let thinHome: string;
  let toolHandler: (name: string, args: Record<string, unknown>) => unknown;
  let toolCalls: Array<{ name: string; args: Record<string, unknown> }>;

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ token_endpoint: `http://127.0.0.1:${port}/token`, issuer: `http://127.0.0.1:${port}` }));
        return;
      }
      if (req.url === '/token') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: 'fixture', token_type: 'bearer', expires_in: 3600, scope: 'read' }));
        return;
      }
      if (req.url === '/mcp' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        if (body.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'gbrain', version: '0.0.0' } } }));
          return;
        }
        if (body.method === 'tools/list') {
          const schema = { type: 'object', properties: {} };
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'recall', inputSchema: schema }, { name: 'search', inputSchema: schema }, { name: 'get_page', inputSchema: schema }] } }));
          return;
        }
        if (body.method === 'tools/call') {
          const name = body.params?.name as string;
          const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
          toolCalls.push({ name, args });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: toolHandler(name, args) }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
    thinHome = mkdtempSync(join(tmpdir(), 'gbrain-pr1b-ping-'));
    mkdirSync(join(thinHome, '.gbrain'), { recursive: true });
    writeFileSync(join(thinHome, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'postgres',
      remote_mcp: {
        issuer_url: `http://127.0.0.1:${port}`,
        mcp_url: `http://127.0.0.1:${port}/mcp`,
        oauth_client_id: 'cid-ping',
        oauth_client_secret: 'fixture',
      },
    }));
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(thinHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    mcpClient._clearMcpClientTokenCache();
    toolCalls = [];
  });

  async function invokeRemote(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    let exitCode: number | undefined;
    const origLog = console.log;
    const origErr = console.error;
    const origExit = process.exit;
    console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
    console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
    (process.exit as unknown) = ((code?: number) => { exitCode = code ?? 0; throw new Error('__EXIT__'); }) as never;
    try {
      await withEnv({ GBRAIN_HOME: thinHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined }, () => runRemote(args));
    } catch (e) {
      if (!(e instanceof Error) || e.message !== '__EXIT__') throw e;
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exit = origExit;
    }
    return { stdout: out.join('\n'), stderr: err.join('\n'), exitCode };
  }

  test('default remote ping calls read-only whoami and succeeds on read-only repo-less host', async () => {
    toolHandler = (name) => {
      if (name === 'whoami') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              transport: 'oauth',
              scopes: ['read'],
              profile: 'reader',
              write_source: null,
              read_sources: ['default'],
              available_operations: ['whoami', 'search', 'query', 'get_page'],
            }),
          }],
        };
      }
      throw new Error(`unexpected tool ${name}`);
    };
    const r = await invokeRemote(['ping', '--json']);
    expect(r.exitCode).toBe(0);
    expect(toolCalls.map(c => c.name)).toEqual(['whoami']);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc).toMatchObject({
      status: 'ok',
      mode: 'whoami',
      transport: 'oauth',
      scopes: ['read'],
      write_source: null,
      read_sources: ['default'],
      available_operations_count: 4,
    });
  });

  test('default remote ping falls back to authenticated tools/list on real hidden-tool envelope (code: unknown_tool / Unknown: whoami)', async () => {
    toolHandler = (name) => {
      if (name === 'whoami') {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'unknown_operation', code: 'unknown_tool', message: 'Unknown: whoami' }) }] };
      }
      throw new Error(`unexpected tool ${name}`);
    };
    const r = await invokeRemote(['ping', '--json']);
    expect(r.exitCode).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc).toMatchObject({ status: 'ok', mode: 'tools_list' });
    expect(typeof doc.available_operations_count).toBe('number');
  });

  test('remote ping --sync --help prints help without queueing a job, and --source/--brain are refused before RPC', async () => {
    toolHandler = (name) => { throw new Error(`unexpected tool ${name}`); };
    const helpRes = await invokeRemote(['ping', '--sync', '--help']);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('Usage: gbrain remote');
    expect(toolCalls).toEqual([]);

    const sourceRes = await invokeRemote(['ping', '--sync', '--source', 'other', '--json']);
    expect(sourceRes.exitCode).toBe(2);
    expect(JSON.parse(sourceRes.stdout.trim())).toMatchObject({ status: 'error', reason: 'invalid_params' });
    expect(toolCalls).toEqual([]);

    const brainRes = await invokeRemote(['ping', '--sync', '--brain', 'other', '--json']);
    expect(brainRes.exitCode).toBe(2);
    expect(JSON.parse(brainRes.stdout.trim())).toMatchObject({ status: 'error', reason: 'invalid_params' });
    expect(toolCalls).toEqual([]);
  });

  test('remote ping --sync submits sync (never autopilot-cycle) and reports clear error when denied', async () => {
    toolHandler = (name) => {
      if (name === 'submit_job') {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'insufficient_scope', message: 'submit_job requires admin scope' }) }] };
      }
      throw new Error(`unexpected tool ${name}`);
    };
    const r = await invokeRemote(['ping', '--sync']);
    expect(r.exitCode).toBe(1);
    expect(toolCalls).toEqual([{ name: 'submit_job', args: { name: 'sync', data: {} } }]);
    expect(r.stderr).toContain('--sync');
    expect(r.stderr).toContain('admin');
  });
});
