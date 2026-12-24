/**
 * Prompt 1 Item B2 (GST-4984): starter surface trim + opt-in tool packs.
 *
 * Verifies:
 *   - household, action-policy/action-ledger, and skill-management ops are NOT
 *     in STARTER_OPS (or CORE_OPS, or ALWAYS_INCLUDED_STARTER_OPS), keeping
 *     verbs ⊂ core ⊂ starter ⊂ full intact;
 *   - every moved op stays callable on 'full' and is discoverable/loadable via
 *     request_tools opt-in packs ('household', 'action-policy', 'skills');
 *   - stdio session pack loading respects read-only access, allow_session_widen,
 *     GBRAIN_MCP_FORCE_SURFACE, publish gates, required scopes, dry_run,
 *     --advertise verbs reveal, and STARTER_OPS parameter confinement;
 *   - hiddenToolHint offers surgical request_tools {"pack": ...} fixes for
 *     pack tools on stdio;
 *   - HTTP and thin-client bridge enforce ceilings and honest-catalog rules.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type AuthInfo } from '../src/core/operations.ts';
import { VERB_NAMES } from '../src/core/verbs.ts';
import {
  ALWAYS_INCLUDED_STARTER_OPS,
  CORE_OPS,
  STARTER_OPS,
  TOOL_PACK_NAMES,
  TOOL_PACKS,
  allowedOpNames,
  createStdioSurfaceState,
  filterOpsForSurface,
  grantedCompatOpsForAuth,
  packForOp,
  stdioToolListing,
} from '../src/mcp/surface.ts';
import { dispatchRenderContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isCallable } from '../src/core/ops/callable.ts';
import { httpInstructionTools } from '../src/mcp/initialize-context.ts';
import { sharedSkillToolAccess } from '../src/core/shared-skills/tool-access.ts';
import { grantOperationGaps, resolveAuthCapabilities } from '../src/core/harness/capabilities.ts';
import { stdioVisibleTools } from '../src/mcp/server.ts';
import { hiddenToolHint } from '../src/mcp/hidden-tool-hint.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { RemoteToolDefs } from '../src/core/mcp-client.ts';
import { withEnv } from './helpers/with-env.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const MOVED_HOUSEHOLD = ['household_due', 'at_risk'] as const;
const MOVED_ACTION_POLICY = ['policy_check', 'log_action', 'get_action'] as const;
const MOVED_SKILLS = [
  'list_skills', 'get_skill', 'list_brain_skillpack', 'get_skill_asset',
  'put_skill', 'delete_skill', 'join_brain', 'sync_brain_skills', 'leave_brain',
] as const;
const ALL_MOVED = [...MOVED_HOUSEHOLD, ...MOVED_ACTION_POLICY, ...MOVED_SKILLS] as const;

const parsed = (res: { content: Array<{ text: string }> }) => JSON.parse(res.content[0]!.text);

describe('starter surface trim and opt-in pack invariants (B2)', () => {
  test('none of the moved household, action-policy, or skill-management tools remain in STARTER_OPS, CORE_OPS, or ALWAYS_INCLUDED_STARTER_OPS', () => {
    for (const name of ALL_MOVED) {
      expect(STARTER_OPS.has(name), `STARTER_OPS still has ${name}`).toBe(false);
      expect(CORE_OPS.has(name), `CORE_OPS has ${name}`).toBe(false);
      expect(ALWAYS_INCLUDED_STARTER_OPS.has(name), `ALWAYS_INCLUDED_STARTER_OPS still has ${name}`).toBe(false);
      expect(allowedOpNames(operations, 'full').has(name), `full missing ${name}`).toBe(true);
    }
  });

  test('strict surface ladder verbs ⊂ core ⊂ starter ⊂ full and ALWAYS_INCLUDED_STARTER_OPS ⊆ starter', () => {
    const verbs = allowedOpNames(operations, 'verbs');
    const core = allowedOpNames(operations, 'core');
    const starter = allowedOpNames(operations, 'starter');
    const full = allowedOpNames(operations, 'full');
    expect([...verbs].sort()).toEqual([...VERB_NAMES].sort());
    for (const n of verbs) expect(core.has(n)).toBe(true);
    for (const n of core) expect(starter.has(n)).toBe(true);
    for (const n of starter) expect(full.has(n)).toBe(true);
    for (const n of ALWAYS_INCLUDED_STARTER_OPS) expect(starter.has(n)).toBe(true);
    expect(verbs.size).toBeLessThan(core.size);
    expect(core.size).toBeLessThan(starter.size);
    expect(starter.size).toBeLessThan(full.size);
  });

  test('TOOL_PACKS defines household, action-policy, and skills cleanly with disjoint non-starter MCP ops', () => {
    expect([...TOOL_PACK_NAMES]).toEqual(['household', 'action-policy', 'skills']);
    const byName = new Map(operations.map(o => [o.name, o]));
    const seen = new Set<string>();
    for (const packName of TOOL_PACK_NAMES) {
      const spec = TOOL_PACKS[packName];
      expect(spec.name).toBe(packName);
      expect(spec.summary.length).toBeGreaterThan(15);
      expect(spec.ops.size).toBeGreaterThan(0);
      for (const opName of spec.ops) {
        const op = byName.get(opName);
        expect(op, `unknown op in pack ${packName}: ${opName}`).toBeDefined();
        expect(op!.cliOnly, `cliOnly op in pack ${packName}: ${opName}`).toBeFalsy();
        expect(STARTER_OPS.has(opName), `pack op still in starter: ${opName}`).toBe(false);
        expect(CORE_OPS.has(opName), `pack op in core: ${opName}`).toBe(false);
        expect(seen.has(opName), `duplicate op across packs: ${opName}`).toBe(false);
        seen.add(opName);
        expect(packForOp(opName)).toBe(packName);
      }
    }
    for (const name of MOVED_HOUSEHOLD) expect(packForOp(name)).toBe('household');
    for (const name of MOVED_ACTION_POLICY) expect(packForOp(name)).toBe('action-policy');
    for (const name of MOVED_SKILLS) expect(packForOp(name)).toBe('skills');
    expect(packForOp('search')).toBeNull();
  });
});

describe('request_tools opt-in packs on stdio and HTTP (B2)', () => {
  let engine: PGLiteEngine;
  let starterHome: string | undefined;
  let releaseHomeEnv: (() => void) | undefined;
  let homeEnvDone: Promise<void> | undefined;
  const cleanupHomeEnv = async () => {
    const release = releaseHomeEnv;
    const done = homeEnvDone;
    const dir = starterHome;
    releaseHomeEnv = undefined;
    homeEnvDone = undefined;
    starterHome = undefined;
    release?.();
    await done;
    if (dir) rmSync(dir, { recursive: true, force: true });
  };

  beforeAll(async () => {
    starterHome = mkdtempSync(join(tmpdir(), 'gbrain-starter-packs-'));
    await new Promise<void>(entered => {
      homeEnvDone = withEnv({ GBRAIN_HOME: starterHome }, () => new Promise<void>(done => { releaseHomeEnv = done; entered(); }));
    });
    try {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    } catch (err) {
      await engine?.disconnect().catch(() => {});
      await cleanupHomeEnv();
      throw err;
    }
  }, 120_000);

  afterAll(async () => {
    try {
      await engine?.disconnect();
    } finally {
      await cleanupHomeEnv();
    }
  });

  function makeStdioSession(opts: { surface?: 'starter' | 'full'; readOnly?: boolean } = {}) {
    const widened: Array<{ from: string; to: string; added: string[] }> = [];
    const enabled: Array<{ pack: string; added: string[] }> = [];
    const revealed: string[] = [];
    const session = createStdioSurfaceState(operations, {
      surface: opts.surface ?? 'starter',
      source: 'flag',
      readOnly: opts.readOnly ?? false,
      onWiden: c => widened.push(c),
      onEnablePack: c => enabled.push(c),
    });
    const call = (tool: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      dispatchToolCall(engine, tool, params, {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
        allowedOps: session.allowedOps,
        surface: session.surface,
        surfaceCeiling: session.surface,
        stdioSurface: session,
        revealTools: names => revealed.push(...names),
        ...extra,
      });
    return { session, widened, enabled, revealed, call };
  }

  test('stdio starter session: pack tools fail closed with surgical pack hint, then load via request_tools { pack } without widening to full', async () => {
    await engine.setConfig('mcp.publish_skills', 'true');
    const s = makeStdioSession();

    // 1. Before opt-in: household_due fails closed and hints {"pack":"household"}
    const denied = await s.call('household_due', {});
    expect(denied.isError).toBe(true);
    const deniedBody = parsed(denied);
    expect(deniedBody.error).toBe('unknown_tool');
    expect(deniedBody.fix?.mcp).toEqual({ tool: 'request_tools', arguments: { pack: 'household' } });

    // 2. Load household pack
    const loadH = await s.call('request_tools', { pack: 'household' });
    expect(loadH.isError ?? false).toBe(false);
    const bodyH = parsed(loadH);
    expect(bodyH.pack).toBe('household');
    expect(bodyH.enabled).toBe(true);
    expect(bodyH.surface).toBe('starter');
    expect(bodyH.enabled_packs).toEqual(['household']);
    expect(bodyH.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      ['at_risk', 'household_add', 'household_due', 'household_mark'],
    );
    expect(s.enabled).toHaveLength(1);
    expect(s.session.surface).toBe('starter');
    expect(s.session.allowedOps!.has('household_due')).toBe(true);
    expect(s.session.allowedOps!.has('run_doctor')).toBe(false); // did NOT widen to full!
    expect(s.revealed).toEqual(expect.arrayContaining(['household_due', 'at_risk']));

    // 3. Household tools now dispatch cleanly with full params
    const due = await s.call('household_due', { as_of: '2026-12-03', include: 'all', window_days: 30, limit: 10 });
    expect(due.isError ?? false).toBe(false);

    // 4. STARTER_OPS parameter confinement stays enforced after loading a pack
    const badParam = await s.call('get_page', { slug: 'notes/x', include_deleted: true });
    expect(badParam.isError).toBe(true);
    expect(parsed(badParam).code).toBe('param_not_on_surface');

    // 5. Cumulatively load action-policy pack
    const loadP = await s.call('request_tools', { pack: 'action-policy' });
    expect(loadP.isError ?? false).toBe(false);
    const bodyP = parsed(loadP);
    expect(bodyP.enabled).toBe(true);
    expect(bodyP.enabled_packs).toEqual(['household', 'action-policy']);
    expect(bodyP.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'action_propose', 'agent_policy', 'get_action', 'ledger', 'ledger_entries', 'log_action', 'policy_check', 'policy_reserve', 'policy_snapshot', 'task_context',
    ]);
    // Both household and action-policy are callable now
    expect((await s.call('household_due', {})).isError ?? false).toBe(false);
    expect((await s.call('policy_check', { verb: 'send', target: 'alice-example' })).isError ?? false).toBe(false);

    // 6. Cumulatively load skills pack (publish_skills=true): only the 4 public skill ops, never scoped put_skill/delete_skill
    const loadS = await s.call('request_tools', { pack: 'skills' });
    expect(loadS.isError ?? false).toBe(false);
    const bodyS = parsed(loadS);
    expect(bodyS.enabled).toBe(true);
    expect(bodyS.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'get_skill', 'get_skill_asset', 'list_brain_skillpack', 'list_skills',
    ]);
    expect((await s.call('list_skills', {})).isError ?? false).toBe(false);
  });

  test('skills pack with publish_skills=false enables nothing and leaks no gated tool names', async () => {
    await engine.setConfig('mcp.publish_skills', 'false');
    try {
      const s = makeStdioSession();
      const cat = parsed(await s.call('request_tools', {}));
      const skillsPack = (cat.packs as Array<{ pack: string }>).find(p => p.pack === 'skills');
      expect(skillsPack).toBeUndefined();
      const catToolNames = (cat.catalog as Array<{ tools: Array<string | { name: string }> }>).flatMap(g => g.tools.map(t => (typeof t === 'string' ? t : t.name)));
      expect(catToolNames.length).toBeGreaterThan(0);
      expect(catToolNames).not.toContain('list_skills');
      expect(catToolNames).not.toContain('get_skill');
      expect(catToolNames).not.toContain('list_brain_skillpack');
      expect(catToolNames).not.toContain('get_skill_asset');

      const res = await s.call('request_tools', { pack: 'skills' });
      expect(res.isError ?? false).toBe(false);
      const body = parsed(res);
      expect(body.enabled).toBe(false);
      expect(body.tools).toEqual([]);
      expect(s.session.enabledPacks.size).toBe(0);
      expect(res.content[0]!.text).not.toContain('list_skills');
    } finally {
      await engine.setConfig('mcp.publish_skills', 'true');
    }
  });

  test('read-only stdio session blocks request_tools at dispatch and enablePack filters out write ops in defense-in-depth', async () => {
    const s = makeStdioSession({ readOnly: true });
    const blocked = await s.call('request_tools', { pack: 'household' });
    expect(blocked.isError).toBe(true);
    expect(parsed(blocked).error).toBe('unknown_tool');
    const change = s.session.enablePack('household');
    expect(change.added.sort()).toEqual(['at_risk', 'household_due']);
    expect(s.session.allowedOps!.has('household_due')).toBe(true);
    expect(s.session.allowedOps!.has('at_risk')).toBe(true);
    expect(s.session.allowedOps!.has('household_add')).toBe(false);
    expect(s.session.allowedOps!.has('household_mark')).toBe(false);
    expect((await s.call('household_add', { title: 'Test' })).isError).toBe(true);
  });

  test('thin-client stdio bridge loads household pack via request_tools { pack } without widening to full', async () => {
    const bridgeHome = mkdtempSync(join(tmpdir(), 'gbrain-b2-bridge-'));
    try {
      const cfg = { engine: 'postgres', remote_mcp: { issuer_url: 'https://host.example', mcp_url: 'https://host.example/mcp',
        oauth_client_id: 'cl-b2', oauth_client_secret: 'sec-b2' } } as unknown as GBrainConfig;
      const hostTools: RemoteToolDefs = {
        server: { name: 'gbrain', version: '9.0.0.0' },
        tools: ['get_page', 'query', 'whoami', 'request_tools', 'household_due', 'at_risk', 'run_doctor'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
      };
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await withEnv({ GBRAIN_HOME: bridgeHome, GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined }, () => startRemoteStdioBridge(cfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'starter',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: async () => hostTools,
        forward: async (_c, name) => ({ content: [{ type: 'text', text: JSON.stringify({ forwarded: name }) }] }),
      }));
      const client = new Client({ name: 'b2-bridge', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      try {
        const before = (await client.listTools()).tools.map(t => t.name);
        expect(before).not.toContain('household_due');
        expect(before).not.toContain('run_doctor');
        const denied = await client.callTool({ name: 'household_due', arguments: {} });
        expect(denied.isError).toBe(true);
        expect(JSON.parse((denied.content as Array<{ text: string }>)[0]!.text).fix?.mcp).toEqual({ tool: 'request_tools', arguments: { pack: 'household' } });
        const loaded = await client.callTool({ name: 'request_tools', arguments: { pack: 'household' } });
        expect(loaded.isError).toBeFalsy();
        const loadBody = JSON.parse((loaded.content as Array<{ text: string }>)[0]!.text);
        expect(loadBody.enabled).toBe(true);
        expect(loadBody.enabled_packs).toEqual(['household']);
        const after = (await client.listTools()).tools.map(t => t.name);
        expect(after).toContain('household_due');
        expect(after).toContain('at_risk');
        expect(after).not.toContain('run_doctor');
        const ok = await client.callTool({ name: 'household_due', arguments: {} });
        expect(ok.isError).toBeFalsy();
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      rmSync(bridgeHome, { recursive: true, force: true });
    }
  });

  test('mcp.allow_session_widen=false refuses request_tools { pack } with permission_denied', async () => {
    await engine.setConfig('mcp.allow_session_widen', 'false');
    try {
      const s = makeStdioSession();
      const res = await s.call('request_tools', { pack: 'household' });
      expect(res.isError).toBe(true);
      expect(parsed(res).code).toBe('permission_denied');
      expect(s.session.enabledPacks.size).toBe(0);
    } finally {
      await engine.unsetConfig('mcp.allow_session_widen');
    }
  });

  test('GBRAIN_MCP_FORCE_SURFACE=starter blocks request_tools { pack } from widening past the kill switch', async () => {
    await withEnv({ GBRAIN_MCP_FORCE_SURFACE: 'starter' }, async () => {
      const s = makeStdioSession();
      const res = await s.call('request_tools', { pack: 'household' });
      expect(res.isError ?? false).toBe(false);
      const body = parsed(res);
      expect(body.enabled).toBe(false);
      expect(body.tools).toEqual([]);
      expect(s.session.enabledPacks.size).toBe(0);
      expect(s.session.allowedOps!.has('household_due')).toBe(false);
    });
  });

  test('dry_run previews without mutating session packs, and invalid pack rejects with invalid_params', async () => {
    const s = makeStdioSession();
    const dry = await s.call('request_tools', { pack: 'household', dry_run: true });
    expect(dry.isError ?? false).toBe(false);
    expect(parsed(dry)).toMatchObject({ dry_run: true, pack: 'household', persisted: false });
    expect(s.session.enabledPacks.size).toBe(0);

    const bad = await s.call('request_tools', { pack: 'nonexistent-pack' });
    expect(bad.isError).toBe(true);
    expect(parsed(bad).error).toBe('invalid_params');
  });

  test('stdioToolListing with --advertise verbs reveals pack tools on enablePack', async () => {
    const s = makeStdioSession();
    let changed = 0;
    const listing = stdioToolListing(async () => 'verbs', s.session, {
      sendToolListChanged: async () => { changed++; },
    });
    const before = (await listing.listed(s.session.surfacedOps)).map(o => o.name);
    expect(before).not.toContain('household_due');
    const res = await s.call('request_tools', { pack: 'household' }, { revealTools: listing.reveal });
    expect(res.isError ?? false).toBe(false);
    expect(changed).toBeGreaterThan(0);
    const after = (await listing.listed(s.session.surfacedOps)).map(o => o.name);
    expect(after).toContain('household_due');
    expect(after).toContain('at_risk');
    expect(after).not.toContain('run_doctor');
  });

  test('hiddenToolHint offers pack fix for pack ops and surface:full for non-pack ops', () => {
    const starter = allowedOpNames(operations, 'starter');
    const householdOp = operations.find(o => o.name === 'household_due')!;
    const doctorOp = operations.find(o => o.name === 'run_doctor')!;
    const hHint = hiddenToolHint(householdOp, { transport: 'stdio', remote: true, surface: 'starter', allowedOps: starter }, true)!;
    expect(hHint.fix.mcp).toEqual({ tool: 'request_tools', arguments: { pack: 'household' } });
    const dHint = hiddenToolHint(doctorOp, { transport: 'stdio', remote: true, surface: 'starter', allowedOps: starter }, true)!;
    expect(dHint.fix.mcp).toEqual({ tool: 'request_tools', arguments: { surface: 'full' } });
  });

  test('HTTP transport: respects ceiling, scope filtering, and already_available on full surface', async () => {
    const roAuth: AuthInfo = { token: 't', clientId: 'ro-pack', scopes: ['read'] };
    // Full surface + read-only token: only read ops of household pack returned, already_available=true
    const fullRo = parsed(await dispatchToolCall(engine, 'request_tools', { pack: 'household' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'full', surfaceCeiling: 'full', auth: roAuth,
    }));
    expect(fullRo.enabled).toBe(true);
    expect(fullRo.already_available).toBe(true);
    expect(fullRo.tools.map((t: { name: string }) => t.name).sort()).toEqual(['at_risk', 'household_due']);

    // Starter ceiling: zero tools returned, zero existence leak
    const capped = await dispatchToolCall(engine, 'request_tools', { pack: 'household' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'starter', surfaceCeiling: 'starter', auth: roAuth,
    });
    const cappedBody = parsed(capped);
    expect(cappedBody.enabled).toBe(false);
    expect(cappedBody.tools).toEqual([]);
    expect(capped.content[0]!.text).not.toContain('household_due');
  });

  test('explicit skills_member_self grant on starter keeps only granted former-starter skill ops (never set_skill_policy)', async () => {
    // get_skill_policy and set_skill_policy stay full-only (never in skills pack)
    expect(TOOL_PACKS.skills.ops.has('get_skill_policy')).toBe(false);
    expect(TOOL_PACKS.skills.ops.has('set_skill_policy')).toBe(false);

    const followOps = ['list_skills', 'get_skill', 'list_brain_skillpack', 'get_skill_asset', 'join_brain', 'sync_brain_skills', 'leave_brain'];
    const followAuth: AuthInfo = {
      token: 't', clientId: 'deleg-1',
      scopes: ['read', 'write', 'agent', 'skills_member_self', 'skill_publisher', 'admin'],
      allowedOperations: [...STARTER_OPS, ...followOps, 'set_skill_policy', 'get_skill_policy'],
      surface: 'starter', surfaceSetBy: 'operator',
    };
    const plainAuth: AuthInfo = { token: 't', clientId: 'plain-1', scopes: ['read', 'write'] };
    const granted = grantedCompatOpsForAuth(followAuth, 'starter', 'full');
    expect([...granted].sort()).toEqual([...followOps].sort());
    expect(granted.has('set_skill_policy')).toBe(false);
    expect(granted.has('get_skill_policy')).toBe(false);
    expect(granted.has('put_skill')).toBe(false);
    expect(grantedCompatOpsForAuth(followAuth, 'starter', 'starter').size).toBe(0);
    expect(grantedCompatOpsForAuth({ scopes: ['read', 'skills_member_self'], allowedOperations: null }, 'starter', 'full').size).toBe(0);
    expect(grantedCompatOpsForAuth({ scopes: ['read', 'skills_member_self'], allowedOperations: [...STARTER_OPS] }, 'starter', 'full').size).toBe(0);
    await withEnv({ GBRAIN_MCP_FORCE_SURFACE: 'starter' }, () => {
      expect(grantedCompatOpsForAuth(followAuth, 'starter', 'full').size).toBe(0);
    });
    expect(grantedCompatOpsForAuth(plainAuth, 'starter', 'full').size).toBe(0);
    expect(grantedCompatOpsForAuth(followAuth, 'verbs', 'full').size).toBe(0);
    expect(grantedCompatOpsForAuth(followAuth, 'core', 'full').size).toBe(0);

    const inst = await httpInstructionTools(engine, { engine: 'pglite' } as GBrainConfig, {
      ops: filterOpsForSurface(operations, 'starter', undefined, granted),
      surface: 'starter', surfaceCeiling: 'full', auth: followAuth, allowedOps: new Set([...STARTER_OPS, ...followOps]),
    });
    expect(inst.callable('get_skill')).toBe(true);
    expect(inst.callable('put_skill')).toBe(false);
    expect(inst.callable('set_skill_policy')).toBe(false);

    const listSkillsOp = operations.find(o => o.name === 'list_skills')!;
    const setPolicyOp = operations.find(o => o.name === 'set_skill_policy')!;
    expect(isCallable(listSkillsOp, { transport: 'http', surface: 'starter', scopes: followAuth.scopes, publishGates: { 'mcp.publish_skills': true }, extraOps: granted })).toBe(true);
    expect(isCallable(setPolicyOp, { transport: 'http', surface: 'starter', scopes: followAuth.scopes, publishGates: { 'mcp.publish_skills': true }, extraOps: granted })).toBe(false);

    // Capabilities resource respects surfaceCeiling ('starter' hides skills ops; 'full' exposes them)
    const capsFull = await resolveAuthCapabilities(followAuth, engine, { engine: 'pglite' } as GBrainConfig, { surfaceCeiling: 'full' });
    const capsStarter = await resolveAuthCapabilities(followAuth, engine, { engine: 'pglite' } as GBrainConfig, { surfaceCeiling: 'starter' });
    expect(capsFull.available_operations).toContain('join_brain');
    expect(capsFull.available_operations).not.toContain('set_skill_policy');
    expect(capsStarter.available_operations).not.toContain('join_brain');

    // DCR client on starter effectiveSurface behind full ceiling: grantOperationGaps agrees with tools/list
    const gapsFull = await grantOperationGaps({
      scopes: ['read', 'write', 'skills_member_self'],
      allowedOperations: [...STARTER_OPS, ...followOps],
      clientSurface: null, serverSurface: 'starter', surfaceCeiling: 'full', disabled: new Set(),
    });
    for (const opName of followOps) {
      expect(gapsFull.serverExcluded).not.toContain(opName);
      expect(gapsFull.unreachable).not.toContain(opName);
    }
    const gapsStarter = await grantOperationGaps({
      scopes: ['read', 'write', 'skills_member_self'],
      allowedOperations: [...STARTER_OPS, ...followOps],
      clientSurface: null, serverSurface: 'starter', surfaceCeiling: 'starter', disabled: new Set(),
    });
    for (const opName of followOps) {
      expect(gapsStarter.serverExcluded).toContain(opName);
    }

    const packRes = parsed(await dispatchToolCall(engine, 'request_tools', { pack: 'skills' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'starter', surfaceCeiling: 'full', auth: followAuth,
    }));
    expect(packRes.enabled).toBe(true);
    expect(packRes.already_available).toBe(true);
  });

  test('A2: operator-pinned starter delegating-agent keeps explicitly granted former-starter household/action-policy ops without full-only escalation', async () => {
    const delegAuth: AuthInfo = {
      token: 't', clientId: 'deleg-a2', grantProfile: 'delegating-agent',
      scopes: ['read', 'write', 'agent'],
      surface: 'starter', surfaceSetBy: 'operator',
      allowedOperations: [
        ...STARTER_OPS,
        'household_due', 'at_risk', 'household_add', 'household_mark',
        'policy_check', 'log_action', 'get_action', 'policy_reserve', 'agent_policy', 'ledger', 'ledger_entries',
      ],
    };
    const granted = grantedCompatOpsForAuth(delegAuth, 'starter', 'full');
    expect([...granted].sort()).toEqual(['at_risk', 'get_action', 'household_due', 'log_action', 'policy_check']);
    // Full-only ops stay excluded even when present in allowedOperations
    expect(granted.has('household_add')).toBe(false);
    expect(granted.has('household_mark')).toBe(false);
    expect(granted.has('policy_reserve')).toBe(false);
    expect(granted.has('agent_policy')).toBe(false);
    expect(granted.has('ledger')).toBe(false);
    expect(granted.has('ledger_entries')).toBe(false);
    // Narrowed allowedOperations only retains what was explicitly granted
    const narrowed = grantedCompatOpsForAuth({ ...delegAuth, allowedOperations: ['policy_check', 'log_action'] }, 'starter', 'full');
    expect([...narrowed].sort()).toEqual(['log_action', 'policy_check']);
    // Starter ceiling & kill switch still block compat ops
    expect(grantedCompatOpsForAuth(delegAuth, 'starter', 'starter').size).toBe(0);
    await withEnv({ GBRAIN_MCP_FORCE_SURFACE: 'starter' }, () => {
      expect(grantedCompatOpsForAuth(delegAuth, 'starter', 'full').size).toBe(0);
    });
    // Non-agent operator-pinned starter client (e.g. memory-writer) stays strictly on STARTER_OPS
    const writerPinned = grantedCompatOpsForAuth({
      scopes: ['read', 'write'], surface: 'starter', surfaceSetBy: 'operator',
      allowedOperations: delegAuth.allowedOperations,
    }, 'starter', 'full');
    expect(writerPinned.size).toBe(0);
    // HTTP request_tools {pack:'household'} reports partial compat (enabled:false while household_add/mark need full)
    const hhRes = parsed(await dispatchToolCall(engine, 'request_tools', { pack: 'household' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'starter', surfaceCeiling: 'full', auth: delegAuth,
    }));
    expect(hhRes.enabled).toBe(false);
    expect(hhRes.note).toContain('household_due');
  });

  test('dispatchRenderContext.isCallable honors enabledPacks while keeping starter param confinement', async () => {
    const s = makeStdioSession();
    const beforeRender = dispatchRenderContext({ transport: 'stdio', remote: true, surface: s.session.surface, allowedOps: s.session.allowedOps, stdioSurface: s.session });
    expect(beforeRender.isCallable('household_due')).toBe(false);
    const load = await s.call('request_tools', { pack: 'household' });
    expect(load.isError ?? false).toBe(false);
    const afterRender = dispatchRenderContext({ transport: 'stdio', remote: true, surface: s.session.surface, allowedOps: s.session.allowedOps, stdioSurface: s.session });
    expect(afterRender.isCallable('household_due')).toBe(true);
    expect(afterRender.isCallable('get_page', { slug: 'a', include_deleted: true })).toBe(false);
    // sharedSkillToolAccess also derives stdioSurface.surface rather than defaulting to full
    const stdioTools = await sharedSkillToolAccess({ engine, config: { engine: 'pglite' } as GBrainConfig, sourceId: 'default', remote: true, transport: 'stdio', dryRun: false, auth: { token: '', clientId: 'local-stdio', scopes: ['read', 'write'] }, stdioSurface: s.session, logger: { info() {}, warn() {}, error() {} } });
    expect(stdioTools).toContain('household_due');
    expect(stdioTools).not.toContain('policy_check');
  });

  test('stdio full surface with allow_session_widen=false returns already_available and still reveals tools for --advertise verbs', async () => {
    await engine.setConfig('mcp.allow_session_widen', 'false');
    try {
      const s = makeStdioSession({ surface: 'full' });
      const revealed: string[] = [];
      const res = await s.call('request_tools', { pack: 'household' }, { revealTools: (names: readonly string[]) => revealed.push(...names) });
      expect(res.isError ?? false).toBe(false);
      const body = parsed(res);
      expect(body.enabled).toBe(true);
      expect(body.already_available).toBe(true);
      expect(revealed.sort()).toEqual(['at_risk', 'household_add', 'household_due', 'household_mark']);
    } finally {
      await engine.setConfig('mcp.allow_session_widen', 'true');
    }
  });

  test('HTTP request_tools { pack } honors auth.minTrust read trust floor', async () => {
    const flooredAuth: AuthInfo = { token: 't', clientId: 'floored-pack', scopes: ['read'], minTrust: 'user_confirmed' };
    // household_due and at_risk are labeled read ops -> refused under a trust floor
    const hh = parsed(await dispatchToolCall(engine, 'request_tools', { pack: 'household' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'full', surfaceCeiling: 'full', auth: flooredAuth,
    }));
    expect(hh.enabled).toBe(false);
    expect(hh.tools).toEqual([]);
    // policy_check/agent_policy/policy_snapshot are text_free -> stay available; labeled ledger/get_action/ledger_entries are excluded
    const ap = parsed(await dispatchToolCall(engine, 'request_tools', { pack: 'action-policy' }, {
      remote: true, transport: 'http', sourceId: 'default', surface: 'full', surfaceCeiling: 'full', auth: flooredAuth,
    }));
    expect(ap.enabled).toBe(true);
    const apNames = ap.tools.map((t: { name: string }) => t.name).sort();
    expect(apNames).toEqual(['agent_policy', 'policy_check', 'policy_snapshot']);
  });

  test('thin-client bridge honors dry_run, preserves _meta on combined pack+tools, and discovers packs from --advertise verbs hosts', async () => {
    const bridgeHome = mkdtempSync(join(tmpdir(), 'gbrain-b2-bridge-meta-'));
    try {
      const cfg = { engine: 'postgres', remote_mcp: { issuer_url: 'https://host.example', mcp_url: 'https://host.example/mcp',
        oauth_client_id: 'cl-b2-m', oauth_client_secret: 'sec-b2-m' } } as unknown as GBrainConfig;
      // Simulate remote HTTP host configured with --advertise verbs (only verbs + request_tools in listTools)
      const hostTools: RemoteToolDefs = {
        server: { name: 'gbrain', version: '9.0.0.0' },
        tools: ['recall', 'query', 'request_tools'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
      };
      const seenForwardMeta: Array<{ name: string; args: Record<string, unknown>; meta: unknown }> = [];
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await withEnv({ GBRAIN_HOME: bridgeHome, GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined }, () => startRemoteStdioBridge(cfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'starter',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: async () => hostTools,
        forward: async (_c, name, rawArgs, opts) => {
          const args = rawArgs ?? {};
          seenForwardMeta.push({ name, args, meta: opts?.meta });
          const metaOut = opts?.meta ? { access: { audience: (opts.meta as { on_behalf_of?: unknown }).on_behalf_of } } : undefined;
          if (name === 'request_tools' && args.pack === 'household') {
            const tools = ['household_due', 'at_risk'].map(t => ({ name: t, inputSchema: { type: 'object' as const } }));
            return { content: [{ type: 'text', text: JSON.stringify({ enabled: true, already_available: true, pack: 'household', tools }) }], _meta: metaOut };
          }
          if (name === 'request_tools' && args.pack === 'skills') {
            // Simulate a full-ceiling host whose client is pinned to starter (enabled: false even though ceiling descriptors exist)
            const tools = ['list_skills', 'get_skill'].map(t => ({ name: t, inputSchema: { type: 'object' as const } }));
            return { content: [{ type: 'text', text: JSON.stringify({ enabled: false, pack: 'skills', tools }) }], _meta: metaOut };
          }
          if (name === 'request_tools' && Array.isArray(args.tools)) {
            const tools = (args.tools as string[]).filter(t => ['query'].includes(t))
              .map(t => ({ name: t, inputSchema: { type: 'object' as const } }));
            return { content: [{ type: 'text', text: JSON.stringify({ tools }) }], _meta: metaOut };
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ok: name }) }] };
        },
      }));
      const client = new Client({ name: 'b2-bridge-meta', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      try {
        // 1. dry_run (single and combined {surface, pack} / {pack, tools}) does not mutate session or listing
        const dry = await client.callTool({ name: 'request_tools', arguments: { pack: 'household', tools: ['query'], dry_run: true } });
        expect(dry.isError).toBeFalsy();
        expect(JSON.parse((dry.content as Array<{ text: string }>)[0]!.text).dry_run).toBe(true);
        const dryWiden = await client.callTool({ name: 'request_tools', arguments: { surface: 'full', pack: 'household', dry_run: true } });
        expect(dryWiden.isError).toBeFalsy();
        expect(JSON.parse((dryWiden.content as Array<{ text: string }>)[0]!.text).dry_run).toBe(true);
        expect((await client.listTools()).tools.map(t => t.name)).not.toContain('household_due');
        expect(seenForwardMeta.length).toBe(0);

        // 2. Host returning enabled:false for skills pack must NOT enable or cache uncallable tools
        const skillsDenied = await client.callTool({ name: 'request_tools', arguments: { pack: 'skills' } });
        expect(skillsDenied.isError).toBeFalsy();
        expect(JSON.parse((skillsDenied.content as Array<{ text: string }>)[0]!.text).enabled).toBe(false);
        expect((await client.listTools()).tools.map(t => t.name)).not.toContain('list_skills');

        // 3. Combined {pack, tools} discovers pack from --advertise verbs host AND forwards _meta
        const combined = await client.callTool({ name: 'request_tools', arguments: { pack: 'household', tools: ['query'] }, _meta: { on_behalf_of: ['alice-example'] } } as never);
        expect(combined.isError).toBeFalsy();
        const body = JSON.parse((combined.content as Array<{ text: string }>)[0]!.text);
        expect(body.pack_change?.enabled).toBe(true);
        expect(body.pack_change?.tools?.map((t: { name: string }) => t.name).sort()).toEqual(['at_risk', 'household_due']);
        const relayCall = seenForwardMeta.find(c => c.name === 'request_tools' && JSON.stringify(c.args.tools) === '["query"]');
        expect(relayCall?.meta).toEqual({ on_behalf_of: ['alice-example'] });
        const listed = (await client.listTools()).tools.map(t => t.name);
        expect(listed).toContain('household_due');
        expect(listed).toContain('at_risk');
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      rmSync(bridgeHome, { recursive: true, force: true });
    }
  });

  test('bridge: host enabled:false overrides host tools/list (minTrust), augments strict pre-pack schema, and rejects bogus pack before widen', async () => {
    const bridgeHome = mkdtempSync(join(tmpdir(), 'gbrain-b2-bridge-edge-'));
    try {
      const cfg = { engine: 'postgres', remote_mcp: { issuer_url: 'https://host.example', mcp_url: 'https://host.example/mcp',
        oauth_client_id: 'cl-b2-e', oauth_client_secret: 'sec-b2-e' } } as unknown as GBrainConfig;
      // Full-surface host lists household_due/at_risk, and strict pre-pack request_tools schema has no `pack` property
      const hostTools: RemoteToolDefs = {
        server: { name: 'gbrain', version: '9.0.0.0' },
        tools: [
          { name: 'query', inputSchema: { type: 'object' as const } },
          { name: 'household_due', inputSchema: { type: 'object' as const } },
          { name: 'at_risk', inputSchema: { type: 'object' as const } },
          {
            name: 'request_tools',
            inputSchema: {
              type: 'object' as const,
              additionalProperties: false,
              properties: { tools: { type: 'array' }, surface: { type: 'string' } },
            },
          },
        ],
      };
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await withEnv({ GBRAIN_HOME: bridgeHome, GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined }, () => startRemoteStdioBridge(cfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'starter',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: async () => hostTools,
        forward: async (_c, name, rawArgs) => {
          if (name === 'request_tools' && rawArgs?.pack === 'household') {
            // Host with minTrust floor returns enabled:false even though household_due/at_risk were listed
            return { content: [{ type: 'text', text: JSON.stringify({ enabled: false, pack: 'household', tools: [] }) }] };
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ok: name }) }] };
        },
      }));
      const client = new Client({ name: 'b2-bridge-edge', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      try {
        // 1. Bridge augments request_tools schema with `pack` even on strict pre-pack host
        const initialTools = (await client.listTools()).tools;
        const reqDef = initialTools.find(t => t.name === 'request_tools')!;
        const props = (reqDef.inputSchema as { properties?: Record<string, unknown> }).properties!;
        expect(props.pack).toBeDefined();

        // 2. Host enabled:false is authoritative over host tools/list (minTrust floor)
        const hh = await client.callTool({ name: 'request_tools', arguments: { pack: 'household' } });
        expect(hh.isError).toBeFalsy();
        expect(JSON.parse((hh.content as Array<{ text: string }>)[0]!.text).enabled).toBe(false);
        expect((await client.listTools()).tools.map(t => t.name)).not.toContain('household_due');

        // 3. Combined {surface:'full', pack:'bogus'} rejects WITHOUT widening session (both live and dry_run)
        const badDry = await client.callTool({ name: 'request_tools', arguments: { surface: 'full', pack: 'bogus', dry_run: true } });
        expect(badDry.isError).toBe(true);
        const badLive = await client.callTool({ name: 'request_tools', arguments: { surface: 'full', pack: 'bogus' } });
        expect(badLive.isError).toBe(true);
        expect((await client.listTools()).tools.map(t => t.name)).not.toContain('household_due');
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      rmSync(bridgeHome, { recursive: true, force: true });
    }
  });

  test('local stdio: combined {pack, tools, dry_run:true} suppresses revealTools, and localWriter operations scope only requiredScopes ops', async () => {
    const s = makeStdioSession();
    const revealed: string[] = [];
    const dryCombined = await s.call('request_tools', { pack: 'household', tools: ['get_page'], dry_run: true }, {
      revealTools: (names: readonly string[]) => revealed.push(...names),
    });
    expect(dryCombined.isError ?? false).toBe(false);
    expect(revealed).toEqual([]);
    expect(s.session.enabledPacks.size).toBe(0);

    // Local stdio writer registered for skills_member_self with only join_brain approved (not leave_brain)
    const regHome = mkdtempSync(join(tmpdir(), 'gbrain-b2-local-writer-'));
    try {
      await withEnv({ GBRAIN_HOME: regHome }, async () => {
        await registerLocalWriter(engine, 'stdio', {
          scopes: ['read', 'skills_member_self'],
          operations: ['join_brain'],
          sourceIds: ['default'],
          slugPrefixes: null,
        });
        const sw = makeStdioSession();
        // Ordinary non-scoped pack (household) remains callable and loadable despite localWriter.operations
        const hhLoad = parsed(await sw.call('request_tools', { pack: 'household' }));
        expect(hhLoad.enabled).toBe(true);
        expect(hhLoad.tools.map((t: { name: string }) => t.name)).toContain('household_due');

        // Skills pack admits join_brain and excludes unapproved leave_brain in both request_tools and stdioVisibleTools
        const skLoad = parsed(await sw.call('request_tools', { pack: 'skills' }));
        expect(skLoad.enabled).toBe(true);
        const skNames = skLoad.tools.map((t: { name: string }) => t.name);
        expect(skNames).toContain('join_brain');
        expect(skNames).not.toContain('leave_brain');
        expect(sw.session.allowedOps!.has('join_brain')).toBe(true);
        expect(sw.session.allowedOps!.has('leave_brain')).toBe(false);
        const listedNames = (await stdioVisibleTools(engine, sw.session.surfacedOps)).map(op => op.name);
        expect(listedNames).toContain('join_brain');
        expect(listedNames).not.toContain('leave_brain');
      });
    } finally {
      rmSync(regHome, { recursive: true, force: true });
    }
  });

  test('compat fails closed on unknown ceiling, legacy HTTP capabilities respect starter ceiling, and forced-cap bridge dry_run never reveals tools', async () => {
    const pinnedAgentAuth: AuthInfo = {
      token: 't',
      clientId: 'gbrain_cl_agent_ceil_example',
      principal: { kind: 'oauth_client', id: 'gbrain_cl_agent_ceil_example' },
      scopes: ['read', 'write', 'agent'],
      surface: 'starter',
      effectiveSurface: 'starter',
      surfaceSetBy: 'operator',
      grantProfile: 'delegating-agent',
      allowedOperations: ['get_page', 'household_due', 'policy_check'],
    };
    expect(grantedCompatOpsForAuth(pinnedAgentAuth, 'starter', undefined).size).toBe(0);
    expect(grantedCompatOpsForAuth(pinnedAgentAuth, 'starter', 'starter').size).toBe(0);
    expect([...grantedCompatOpsForAuth(pinnedAgentAuth, 'starter', 'full')].sort()).toEqual(['household_due', 'policy_check']);

    const legacyHttpAuth: AuthInfo = {
      token: 't',
      clientId: 'legacy-token-example',
      principal: { kind: 'legacy_token', id: 'legacy-token-example' },
      scopes: ['read', 'write'],
    };
    const legacyCaps = await resolveAuthCapabilities(legacyHttpAuth, engine, { engine: 'pglite' } as GBrainConfig, { surfaceCeiling: 'starter' });
    expect(legacyCaps.surface).toBe('starter');
    expect(legacyCaps.available_operations).not.toContain('household_due');
    expect(legacyCaps.available_operations).not.toContain('household_add');
    expect(legacyCaps.available_operations).not.toContain('get_versions');

    await withEnv({ GBRAIN_MCP_FORCE_SURFACE: 'starter' }, async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const hostTools: RemoteToolDefs = {
        server: { name: 'gbrain', version: '9.0.0.0' },
        tools: [
          { name: 'recall', description: 'Recall', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } } },
          { name: 'resolve_slugs', description: 'Read page', inputSchema: { type: 'object' as const, properties: { slug: { type: 'string' } } } },
          { name: 'request_tools', description: 'Discover', inputSchema: { type: 'object' as const, properties: { pack: { type: 'string' }, tools: { type: 'array', items: { type: 'string' } } } } },
        ],
      };
      let forwardCount = 0;
      const bridgeCfg = {
        engine: 'postgres',
        remote_mcp: { issuer_url: 'https://host.example', mcp_url: 'https://host.example/mcp', oauth_client_id: 'gbrain_cl_example', oauth_client_secret: 'secret-example' },
      } as unknown as GBrainConfig;
      const client = new Client({ name: 'bridge-dryrun-test', version: '1.0.0' });
      try {
        await startRemoteStdioBridge(bridgeCfg, {
          surface: 'starter',
          advertise: 'verbs',
          transport: () => serverTransport,
          installFatalHandlers: false,
          lifecycle: { log: () => {}, exit: () => {}, probeWatchdog: () => false },
          list: async () => hostTools,
          forward: async (_cfg, toolName, args) => {
            forwardCount++;
            if (toolName === 'request_tools' && Array.isArray(args?.tools)) {
              return { content: [{ type: 'text', text: JSON.stringify({ tools: [{ name: 'resolve_slugs', description: 'Read page', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } }] }) }] };
            }
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
          },
        });
        await client.connect(clientTransport);
        const before = (await client.listTools()).tools.map(t => t.name);
        expect(before).not.toContain('resolve_slugs');

        const preview = await client.callTool({ name: 'request_tools', arguments: { pack: 'household', tools: ['resolve_slugs'], dry_run: true } });
        expect(preview.isError).toBeFalsy();
        const body = JSON.parse((preview.content as Array<{ text: string }>)[0]!.text);
        expect(body.dry_run).toBe(true);
        expect(body.enabled).toBe(false);
        expect(forwardCount).toBe(0);

        const afterPackDryRun = (await client.listTools()).tools.map(t => t.name);
        expect(afterPackDryRun).not.toContain('resolve_slugs');

        const toolsDryRun = await client.callTool({ name: 'request_tools', arguments: { tools: ['resolve_slugs'], dry_run: true } });
        expect(toolsDryRun.isError).toBeFalsy();
        const afterToolsDryRun = (await client.listTools()).tools.map(t => t.name);
        expect(afterToolsDryRun).not.toContain('resolve_slugs');
      } finally {
        await client.close().catch(() => {});
      }
    });
  });
});

describe('live stdio serve --surface starter in fresh keyless HOME (B2 E2E)', () => {
  const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
  let home: string;

  const childEnv = (): Record<string, string> => keylessBrainEnv(process.env, home, {
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
    GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined,
    GBRAIN_NON_INTERACTIVE: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_BANNER: '1', NO_COLOR: '1',
  });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-b2-e2e-'));
    const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, 'init', '--pglite', '--no-embedding'], {
      cwd: home, env: childEnv(), stdin: Bun.file('/dev/null'), stdout: 'pipe', stderr: 'pipe',
    });
    const code = await proc.exited;
    if (code !== 0) throw new Error('init failed: ' + await new Response(proc.stderr).text());
  }, 180_000);

  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('starts with trimmed memory-only starter list and loads household pack live via request_tools', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-env-file', CLI, 'serve', '--surface', 'starter'],
      env: childEnv(), cwd: home, stderr: 'pipe',
    });
    const client = new Client({ name: 'b2-e2e', version: '1' }, { capabilities: {} });
    let listChangedCount = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChangedCount++; });
    await client.connect(transport);
    try {
      const initial = (await client.listTools()).tools;
      const initialNames = initial.map(t => t.name).sort();
      const stdioStarterCount = filterOpsForSurface(operations, 'starter').filter(op => op.scope !== 'agent').length;
      expect(initialNames.length).toBe(stdioStarterCount);
      expect(initialNames).not.toContain('submit_agent');
      expect(initialNames).not.toContain('get_agent_job');
      for (const moved of ALL_MOVED) expect(initialNames).not.toContain(moved);

      const denied = await client.callTool({ name: 'household_due', arguments: {} });
      expect(denied.isError).toBe(true);

      const loaded = await client.callTool({ name: 'request_tools', arguments: { pack: 'household' } });
      expect(loaded.isError).toBeFalsy();
      for (let i = 0; i < 50 && listChangedCount === 0; i++) await Bun.sleep(50);
      expect(listChangedCount).toBeGreaterThanOrEqual(1);

      const after = (await client.listTools()).tools.map(t => t.name);
      expect(after.length).toBe(initialNames.length + 4);
      expect(after).toContain('household_due');
      expect(after).toContain('at_risk');

      const due = await client.callTool({ name: 'household_due', arguments: { as_of: '2026-12-03' } });
      expect(due.isError).toBeFalsy();
    } finally {
      await client.close().catch(() => {});
    }
  }, 120_000);
});
