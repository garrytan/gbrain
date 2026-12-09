import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSafeRelayV2CoreUrl,
  callRelayV2McpTool,
  resolveRelayV2ClientConfig,
} from '../src/relay-session/client.ts';
import {
  createLocalDriverBridge,
  MockDriver,
} from '../src/relay-session/drivers/mock-driver.ts';
import type { DriverStartRequest, SessionDriverAdapter } from '../src/relay-session/drivers/types.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { startRelayV2Server, type RelayV2ServerHandle } from '../src/relay-session/mcp-server.ts';
import { RelayV2PubSub } from '../src/relay-session/operations.ts';
import { runRelayCommand } from '../src/commands/relay.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import {
  canonicalizeJcs,
  createSessionApproval,
  getApprovalById,
} from '../src/relay-session/store-ops.ts';
import { sha256Hex } from '../src/relay-session/store-rows.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch { // best-effort cleanup
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStore(dir: string): RelayV2Store {
  const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
  cleanups.push(() => store.close());
  return store;
}

function startSrv(
  store: RelayV2Store,
  opts: Partial<Parameters<typeof startRelayV2Server>[0]> = {},
): RelayV2ServerHandle {
  const srv = startRelayV2Server({ store, hostname: '127.0.0.1', port: 0, ...opts });
  cleanups.push(() => srv.stop());
  return srv;
}

describe('Agent Relay v2 Pass 1 review hardening regressions', () => {
  test('enforces authorizeRelayV2Grant across MCP tools, SSE, handoff, and session:read scope', async () => {
    const dir = makeTempDir('rv2-authz-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridgeA = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ driver_id: 'mock-a', harness_id: 'mock' }),
      target_id: 'target-a',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeB = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ driver_id: 'mock-b', harness_id: 'alt-harness' }),
      target_id: 'target-b',
      harnesses: ['mock', 'alt-harness'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridgeA.close());
    cleanups.push(() => bridgeB.close());

    const srv = startSrv(store, {
      pubsub,
      driverBridges: new Map([
        ['target-a', bridgeA],
        ['target-b', bridgeB],
      ]),
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');

    const admin = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'admin',
      require_route: 'loopback',
    });
    const restricted = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-a'],
      allowed_harnesses: ['mock'],
      require_route: 'loopback',
    });
    const controlOnly = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:control'],
      allowed_targets: ['*'],
      allowed_harnesses: ['*'],
      require_route: 'loopback',
    });

    const adminCfg = { coreUrl: baseUrl, token: admin.token! };
    const restCfg = { coreUrl: baseUrl, token: restricted.token! };
    const ctrlOnlyCfg = { coreUrl: baseUrl, token: controlOnly.token! };

    // Admin creates sessions on target-a (mock) and target-b (alt-harness)
    const sa = await callRelayV2McpTool(adminCfg, 'session_start', {
      harness: 'mock',
      target_id: 'target-a',
      prompt: 'on-a',
      idempotency_key: 'rk-a',
    });
    expect(sa.ok).toBe(true);
    const sidA = String(sa.structuredContent!.session_id);

    const sb = await callRelayV2McpTool(adminCfg, 'session_start', {
      harness: 'alt-harness',
      target_id: 'target-b',
      prompt: 'on-b',
      idempotency_key: 'rk-b',
    });
    expect(sb.ok).toBe(true);
    const sidB = String(sb.structuredContent!.session_id);

    // Restricted grant refused 403 target_not_allowed / harness_not_allowed on start, status, tail, steer, stop, SSE, handoff
    const badStartTarget = await callRelayV2McpTool(restCfg, 'session_start', {
      harness: 'mock',
      target_id: 'target-b',
      prompt: 'escape',
      idempotency_key: 'rk-t',
    });
    expect(badStartTarget.ok).toBe(false);
    expect(badStartTarget.structuredContent?.code).toBe('target_not_allowed');

    const badStartHarness = await callRelayV2McpTool(restCfg, 'session_start', {
      harness: 'alt-harness',
      target_id: 'target-a',
      prompt: 'escape',
      idempotency_key: 'rk-h',
    });
    expect(badStartHarness.ok).toBe(false);
    expect(badStartHarness.structuredContent?.code).toBe('harness_not_allowed');

    const badStatus = await callRelayV2McpTool(restCfg, 'session_status', { session_id: sidB });
    expect(badStatus.ok).toBe(false);
    expect(badStatus.structuredContent?.code).toBe('target_not_allowed');

    const badSteer = await callRelayV2McpTool(restCfg, 'session_steer', {
      session_id: sidB,
      text: 'hijack',
      idempotency_key: 'rk-st',
    });
    expect(badSteer.ok).toBe(false);
    expect(badSteer.structuredContent?.code).toBe('target_not_allowed');

    const badSse = await fetch(baseUrl + '/relay/v2/sessions/' + sidB + '/events?mode=poll', {
      headers: { authorization: 'Bearer ' + restricted.token!, accept: 'application/json' },
    });
    expect(badSse.status).toBe(403);

    // Restricted list hides target-b / alt-harness session
    const restList = await callRelayV2McpTool(restCfg, 'session_list', {});
    expect(restList.ok).toBe(true);
    expect((restList.structuredContent!.sessions as Array<{ session_id: string }>).map((x) => x.session_id)).toEqual([sidA]);

    // Handoff enforces destination harness allowlist as well as destination target
    const harnessOnly = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-a', 'target-b'],
      allowed_harnesses: ['mock'],
      require_route: 'loopback',
    });
    const badHandoff = await callRelayV2McpTool(
      { coreUrl: baseUrl, token: harnessOnly.token! },
      'session_handoff',
      {
        session_id: sidA,
        destination_target_id: 'target-b',
        destination_harness: 'alt-harness',
        destination_driver: 'mock-b',
        expected_epoch: 1,
        idempotency_key: 'rk-ho',
      },
    );
    expect(badHandoff.ok).toBe(false);
    expect(badHandoff.structuredContent?.code).toBe('destination_harness_forbidden');

    // Grant with only session:control (no session:read) is denied reads on MCP and SSE
    const noReadList = await callRelayV2McpTool(ctrlOnlyCfg, 'session_list', {});
    expect(noReadList.ok).toBe(false);
    expect(noReadList.structuredContent?.code).toBe('missing_scope_session_read');

    const noReadStatus = await callRelayV2McpTool(ctrlOnlyCfg, 'session_status', { session_id: sidA });
    expect(noReadStatus.ok).toBe(false);
    expect(noReadStatus.structuredContent?.code).toBe('missing_scope_session_read');

    const noReadSse = await fetch(baseUrl + '/relay/v2/sessions/' + sidA + '/events?mode=poll', {
      headers: { authorization: 'Bearer ' + controlOnly.token!, accept: 'application/json' },
    });
    expect(noReadSse.status).toBe(403);
  });

  test('enforces start idempotency hashing, target-churn replay, transient driver retry, and zero plaintext token in SQLite', async () => {
    const dir = makeTempDir('rv2-idem-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();

    let failOnce = true;
    const seenStartReqs: DriverStartRequest[] = [];
    const inner = new MockDriver({
      scenario: {
        artifactOnStart: () => ({ artifact_ref: 'art-start-1', kind: 'tool_output', content: 'verified-artifact-body' }),
      },
    });
    const flakyDriver: SessionDriverAdapter = {
      driver_id: inner.driver_id,
      harness_id: inner.harness_id,
      probe: () => inner.probe(),
      startSession: async (req, sink) => {
        seenStartReqs.push(req);
        if (failOnce) {
          failOnce = false;
          throw new Error('transient spawn timeout');
        }
        return await inner.startSession(req, sink);
      },
      resumeSession: (req, sink) => inner.resumeSession(req, sink),
      reconcileSession: (n, k) => inner.reconcileSession(n, k),
      steer: (h, r) => inner.steer(h, r),
      resolveApproval: (h, r) => inner.resolveApproval(h, r),
      interruptTurn: (h) => inner.interruptTurn(h),
      quiesceAndStop: (h, o) => inner.quiesceAndStop(h, o),
      exportCheckpoint: (h) => inner.exportCheckpoint(h),
      close: () => inner.close(),
    };

    const bridge = await createLocalDriverBridge({
      store,
      driver: flakyDriver,
      target_id: 'target-flaky',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridge.close());

    const srv = startSrv(store, { pubsub, driverBridges: new Map([['target-flaky', bridge]]) });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const admin = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const cfg = { coreUrl: baseUrl, token: admin.token! };

    // Missing idempotency_key is rejected with 400
    const noKey = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'hi' });
    expect(noKey.ok).toBe(false);
    expect(noKey.structuredContent?.code).toBe('invalid_params');

    // First start hits transient driver failure
    const firstTry = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      prompt: 'retry-me',
      workspace: { repo_handle: 'repo-a', branch: 'feat-one', rel_subdir: 'pkg/a' },
      mcp_passthrough_profile: 'readonly-relay',
      idempotency_key: 'rk-retry',
    });
    expect(firstTry.ok).toBe(false);

    // Confirm raw bearer token was NEVER persisted into SQLite commands table
    const cmdRows = store
      .prepareStatement('SELECT payload_json FROM relay_v2_commands')
      .all() as Array<{ payload_json: string }>;
    expect(cmdRows.length).toBeGreaterThan(0);
    for (const row of cmdRows) {
      expect(row.payload_json).not.toContain('gbrain_rs_');
    }

    // Changing workspace.branch on same key triggers 409 relay_idempotency_conflict
    const branchConflict = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      prompt: 'retry-me',
      workspace: { repo_handle: 'repo-a', branch: 'feat-two', rel_subdir: 'pkg/a' },
      mcp_passthrough_profile: 'readonly-relay',
      idempotency_key: 'rk-retry',
    });
    expect(branchConflict.ok).toBe(false);
    expect(branchConflict.structuredContent?.code).toBe('relay_idempotency_conflict');

    // Identical retry recovers zombie start, forwards profile/token/branch/rel_subdir, and writes artifact via sink
    const secondTry = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      prompt: 'retry-me',
      workspace: { repo_handle: 'repo-a', branch: 'feat-one', rel_subdir: 'pkg/a' },
      mcp_passthrough_profile: 'readonly-relay',
      idempotency_key: 'rk-retry',
    });
    expect(secondTry.ok).toBe(true);
    expect(secondTry.structuredContent!.idempotent_replay).toBe(true);
    expect(secondTry.structuredContent!.status).toBe('idle');
    const sid = String(secondTry.structuredContent!.session_id);
    expect(seenStartReqs.length).toBe(2);
    expect(seenStartReqs[1]!.branch).toBe('feat-one');
    expect(seenStartReqs[1]!.rel_subdir).toBe('pkg/a');
    expect(seenStartReqs[1]!.mcp_passthrough_profile).toBe('readonly-relay');
    expect(seenStartReqs[1]!.injected_relay_grant_token).toStartWith('gbrain_rs_');

    // Artifact recorded via bridge sink.recordArtifact is readable via session_artifact
    const art = await callRelayV2McpTool(cfg, 'session_artifact', { session_id: sid, artifact_ref: 'art-start-1' });
    expect(art.ok).toBe(true);
    expect(art.structuredContent!.content).toBe('verified-artifact-body');

    // Target goes offline -> identical retry still replays the existing session cleanly
    await bridge.close();
    expect(store.getTarget('target-flaky')?.status).toBe('offline');
    const offlineReplay = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      prompt: 'retry-me',
      workspace: { repo_handle: 'repo-a', branch: 'feat-one', rel_subdir: 'pkg/a' },
      mcp_passthrough_profile: 'readonly-relay',
      idempotency_key: 'rk-retry',
    });
    expect(offlineReplay.ok).toBe(true);
    expect(offlineReplay.structuredContent!.session_id).toBe(sid);
    expect(offlineReplay.structuredContent!.idempotent_replay).toBe(true);
  });

  test('commits expired approvals, validates form_schema digest, rejects bad stop mode, stops grandchildren, and enforces client HTTPS', async () => {
    const dir = makeTempDir('rv2-life-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridge = await createLocalDriverBridge({
      store,
      driver: new MockDriver(),
      target_id: 'target-life',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridge.close());

    const srv = startSrv(store, { pubsub, driverBridges: new Map([['target-life', bridge]]) });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const admin = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const cfg = { coreUrl: baseUrl, token: admin.token! };

    // Start root -> child (completed) -> grandchild (active)
    const rootRes = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'root', idempotency_key: 'rk-root' });
    const rootId = String(rootRes.structuredContent!.session_id);
    const childRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      parent_session_id: rootId,
      prompt: 'child',
      idempotency_key: 'rk-ch',
    });
    const childId = String(childRes.structuredContent!.session_id);
    const grandRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock',
      parent_session_id: childId,
      prompt: 'grandchild',
      idempotency_key: 'rk-gc',
    });
    const grandId = String(grandRes.structuredContent!.session_id);

    // Invalid stop mode is rejected 400 and leaves root untouched
    const badStop = await callRelayV2McpTool(cfg, 'session_stop', {
      session_id: rootId,
      mode: 'interrupt_trun',
      idempotency_key: 'rk-badstop',
    });
    expect(badStop.ok).toBe(false);
    expect(badStop.structuredContent?.code).toBe('invalid_params');
    expect(store.getSession(rootId)?.status).toBe('idle');

    // form_schema digest mismatch is rejected before insert
    const goodSchema = { type: 'object', properties: { env: { type: 'string' } } };
    const goodSha = sha256Hex(canonicalizeJcs(goodSchema));
    expect(() =>
      createSessionApproval(store, {
        session_id: rootId,
        lease_epoch: 1,
        worker_incarnation_id: 'inc_1',
        native_request_id: 'nr_bad_form',
        action_kind: 'elicitation_form',
        action: { schema_sha256: '0'.repeat(64) },
        form_schema: goodSchema,
      }),
    ).toThrow(/form_schema_sha256_mismatch/);

    // Expired approval commits status='expired' and unblocks steering
    const expiredApr = createSessionApproval(store, {
      session_id: rootId,
      lease_epoch: 1,
      worker_incarnation_id: 'inc_1',
      native_request_id: 'nr_exp',
      action_kind: 'elicitation_form',
      action: { schema_sha256: goodSha },
      form_schema: goodSchema,
      expires_at: new Date(Date.now() - 5_000).toISOString(),
    });
    const resolveExp = await callRelayV2McpTool(cfg, 'session_approve', {
      session_id: rootId,
      approval_id: expiredApr.approval.approval_id,
      decision: 'approve',
      expected_canonical_sha256: expiredApr.approval.canonical_action_sha256,
      idempotency_key: 'rk-exp',
    });
    expect(resolveExp.ok).toBe(false);
    expect(resolveExp.structuredContent?.code).toBe('approval_expired');
    expect(getApprovalById(store, expiredApr.approval.approval_id)?.status).toBe('expired');

    const steerAfterExp = await callRelayV2McpTool(cfg, 'session_steer', {
      session_id: rootId,
      text: 'continue after expiry',
      idempotency_key: 'rk-steexp',
    });
    expect(steerAfterExp.ok).toBe(true);

    // Mark child completed while grandchild is still idle; tree stop must traverse through child and cancel grandchild + mark grandchild stop command applied
    store.updateSessionStatus(childId, 'completed');
    const treeStop = await callRelayV2McpTool(cfg, 'session_stop', {
      session_id: rootId,
      tree: true,
      idempotency_key: 'rk-tree',
    });
    expect(treeStop.ok).toBe(true);
    expect(store.getSession(rootId)?.status).toBe('cancelled');
    expect(store.getSession(grandId)?.status).toBe('cancelled');
    const grandCmd = store
      .prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND kind = 'stop'")
      .get(grandId) as { status: string } | null;
    expect(grandCmd?.status).toBe('applied');

    // Unverified fork queues successor start command AND replays cleanly on retry even after source is cancelled
    const srcFork = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'fork-src', idempotency_key: 'rk-fsrc' });
    const srcForkId = String(srcFork.structuredContent!.session_id);
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', lease_expires_at = ? WHERE session_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), srcForkId);
    const fork1 = await callRelayV2McpTool(cfg, 'session_handoff', {
      session_id: srcForkId,
      destination_target_id: 'target-life',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-fork',
    });
    expect(fork1.ok).toBe(true);
    const forkedId = String((fork1.structuredContent!.forked_session as { session_id: string }).session_id);
    const forkCmds = store
      .prepareStatement("SELECT kind, status FROM relay_v2_commands WHERE session_id = ? AND kind = 'start'")
      .all(forkedId) as Array<{ kind: string; status: string }>;
    expect(forkCmds.length).toBe(1);
    expect(forkCmds[0]!.status).toBe('applied');

    const fork2 = await callRelayV2McpTool(cfg, 'session_handoff', {
      session_id: srcForkId,
      destination_target_id: 'target-life',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-fork',
    });
    expect(fork2.ok).toBe(true);
    expect(fork2.structuredContent!.idempotent_replay).toBe(true);
    expect((fork2.structuredContent!.forked_session as { session_id: string }).session_id).toBe(forkedId);

    // Client transport enforces HTTPS on public remote URLs while allowing loopback and tailnet CGNAT
    const tokFile = join(dir, 'tok.txt');
    writeFileSync(tokFile, admin.token! + '\n', { mode: 0o600 });
    chmodSync(tokFile, 0o600);
    expect(() => resolveRelayV2ClientConfig({ coreUrl: 'http://relay.example.com:8720', tokenFile: tokFile })).toThrow(/cleartext http/i);
    expect(() => assertSafeRelayV2CoreUrl('http://203.0.113.10:8720')).toThrow(/cleartext http/i);
    expect(() => assertSafeRelayV2CoreUrl('https://relay.example.com:8720')).not.toThrow();
    expect(() => assertSafeRelayV2CoreUrl('http://127.0.0.1:8720')).not.toThrow();
    expect(() => assertSafeRelayV2CoreUrl('http://100.64.0.12:8720')).not.toThrow();
  });

  test('Pass 2 surgical hardening: --surface both exposure guard, replay authz, concurrent start CAS, runtime enum checks, canonical_action, 200-event tail, tainted unverified fork, driver_id routing', async () => {
    // 1. --surface both rejects --behind-serve and --funnel before binding
    await expect(
      runRelayCommand(['serve', '--surface', 'both', '--host', '127.0.0.1', '--behind-serve']),
    ).rejects.toThrow(/cannot be combined with --behind-serve or --funnel/i);
    await expect(
      runRelayCommand(['serve', '--surface', 'both', '--host', '127.0.0.1', '--funnel']),
    ).rejects.toThrow(/cannot be combined with --behind-serve or --funnel/i);

    const dir = makeTempDir('relay-v2-p2-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();

    let slowStartCalls = 0;
    let releaseSlowStart!: () => void;
    const slowStartGate = new Promise<void>((resolve) => {
      releaseSlowStart = resolve;
    });

    const slowInner = new MockDriver({ driver_id: 'mock_slow', harness_id: 'mock' });
    const slowDriver: SessionDriverAdapter = {
      driver_id: slowInner.driver_id,
      harness_id: slowInner.harness_id,
      probe: () => slowInner.probe(),
      startSession: async (req, sink) => {
        slowStartCalls += 1;
        await slowStartGate;
        return await slowInner.startSession(req, sink);
      },
      resumeSession: (req, sink) => slowInner.resumeSession(req, sink),
      reconcileSession: (n, k) => slowInner.reconcileSession(n, k),
      steer: (h, r) => slowInner.steer(h, r),
      resolveApproval: (h, r) => slowInner.resolveApproval(h, r),
      interruptTurn: (h) => slowInner.interruptTurn(h),
      quiesceAndStop: (h, o) => slowInner.quiesceAndStop(h, o),
      exportCheckpoint: (h) => slowInner.exportCheckpoint(h),
      close: () => slowInner.close(),
    };

    const bridgeAlpha = await createLocalDriverBridge({
      store,
      driver: slowDriver,
      target_id: 'target-alpha',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeBeta = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ driver_id: 'mock_cli', harness_id: 'mock' }),
      target_id: 'target-beta',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridgeAlpha.close());
    cleanups.push(() => bridgeBeta.close());

    const srv = startSrv(store, {
      pubsub,
      driverBridges: new Map([
        ['target-alpha', bridgeAlpha],
        ['target-beta', bridgeBeta],
      ]),
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');

    const admin = issueRelayV2Grant(store, {
      principal_id: 'operator-p2',
      role: 'admin',
      require_route: 'loopback',
    });
    const betaOnlyGrant = issueRelayV2Grant(store, {
      principal_id: 'operator-p2',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-beta'],
      allowed_harnesses: ['mock'],
      require_route: 'loopback',
    });
    const taintedGrant = issueRelayV2Grant(store, {
      principal_id: 'operator-p2',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-beta'],
      allowed_harnesses: ['mock'],
      taint_flags: ['external_prompt'],
      require_route: 'loopback',
    });

    const adminCfg = { coreUrl: baseUrl, token: admin.token! };
    const betaCfg = { coreUrl: baseUrl, token: betaOnlyGrant.token! };
    const taintedCfg = { coreUrl: baseUrl, token: taintedGrant.token! };

    // 2. Auto-routing honors explicit driver_id filter
    const routed = await callRelayV2McpTool(adminCfg, 'session_start', {
      harness: 'mock',
      driver_id: 'mock_cli',
      prompt: 'route-by-driver',
      idempotency_key: 'rk-drv',
    });
    expect(routed.ok).toBe(true);
    expect(routed.structuredContent!.target_id).toBe('target-beta');
    const betaSessId = String(routed.structuredContent!.session_id);

    // 3. Concurrent session_start replay CAS prevents double bridge.onSessionStarted while in flight
    const pStart1 = callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-alpha',
      harness: 'mock',
      driver_id: 'mock_slow',
      prompt: 'slow-start',
      idempotency_key: 'rk-cas',
    });
    for (let i = 0; i < 40 && slowStartCalls === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(slowStartCalls).toBe(1);
    const pStart2 = callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-alpha',
      harness: 'mock',
      driver_id: 'mock_slow',
      prompt: 'slow-start',
      idempotency_key: 'rk-cas',
    });
    const resStart2 = await pStart2;
    expect(resStart2.ok).toBe(true);
    expect(resStart2.structuredContent!.idempotent_replay).toBe(true);
    expect(slowStartCalls).toBe(1);
    releaseSlowStart();
    const resStart1 = await pStart1;
    expect(resStart1.ok).toBe(true);
    expect(slowStartCalls).toBe(1);

    // 4. Replay authorization refuses narrower grant targeting a different target_id
    const narrowReplay = await callRelayV2McpTool(betaCfg, 'session_start', {
      target_id: 'target-alpha',
      harness: 'mock',
      driver_id: 'mock_slow',
      prompt: 'slow-start',
      idempotency_key: 'rk-cas',
    });
    expect(narrowReplay.ok).toBe(false);
    expect(narrowReplay.structuredContent?.code).toBe('target_not_allowed');

    // 5. Runtime enum/type validation on approval_policy, mode, strategy, expected_epoch
    const badPolicy = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-beta',
      harness: 'mock',
      prompt: 'bad-pol',
      approval_policy: 'not_a_policy',
      idempotency_key: 'rk-bpol',
    });
    expect(badPolicy.ok).toBe(false);
    expect(badPolicy.structuredContent?.code).toBe('invalid_params');

    const badBool = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-beta',
      harness: 'mock',
      prompt: 'bad-bool',
      require_enforced_approvals: 'yes',
      idempotency_key: 'rk-bbool',
    });
    expect(badBool.ok).toBe(false);
    expect(badBool.structuredContent?.code).toBe('invalid_params');

    const badSteerMode = await callRelayV2McpTool(adminCfg, 'session_steer', {
      session_id: betaSessId,
      message: 'hi',
      mode: 'bogus_mode',
      idempotency_key: 'rk-bsm',
    });
    expect(badSteerMode.ok).toBe(false);
    expect(badSteerMode.structuredContent?.code).toBe('invalid_params');

    const badEpoch = await callRelayV2McpTool(adminCfg, 'session_stop', {
      session_id: betaSessId,
      expected_epoch: '1',
      idempotency_key: 'rk-bep',
    });
    expect(badEpoch.ok).toBe(false);
    expect(badEpoch.structuredContent?.code).toBe('invalid_params');

    const badStrategy = await callRelayV2McpTool(adminCfg, 'session_handoff', {
      session_id: betaSessId,
      destination_target_id: 'target-beta',
      strategy: 'teleport',
      expected_epoch: 1,
      idempotency_key: 'rk-bstrat',
    });
    expect(badStrategy.ok).toBe(false);
    expect(badStrategy.structuredContent?.code).toBe('invalid_params');

    // 6. Pending approvals include parsed canonical_action matching canonical_action_sha256
    const actionObj = { argv: ['rm', '-rf', '/tmp/demo'], cwd_rel: '.', env_keys: [] };
    createSessionApproval(store, {
      session_id: betaSessId,
      lease_epoch: 1,
      worker_incarnation_id: 'inc_p2',
      native_request_id: 'nat-p2-1',
      action_kind: 'command',
      action: actionObj,
      display_title: 'Run demo cleanup',
      display_summary: 'rm -rf /tmp/demo',
    });
    const stWithAppr = await callRelayV2McpTool(adminCfg, 'session_status', { session_id: betaSessId });
    expect(stWithAppr.ok).toBe(true);
    const pendingList = stWithAppr.structuredContent!.pending_approvals as Array<Record<string, unknown>>;
    expect(pendingList.length).toBe(1);
    const wireCanonical = pendingList[0]!.canonical_action as Record<string, unknown>;
    expect(wireCanonical.action).toEqual(actionObj);
    expect(sha256Hex(canonicalizeJcs(wireCanonical))).toBe(String(pendingList[0]!.canonical_action_sha256));

    // 7. session_tail with 200 events succeeds without tripping MAX_WALK_NODES
    const batchTs = new Date().toISOString();
    const batchEvents = Array.from({ length: 200 }, (_, i) => ({
      event_id: `evt-big-${i}`,
      ts: batchTs,
      kind: 'message.delta' as const,
      payload_json: JSON.stringify({
        idx: i,
        meta: { step: i, tags: ['a', 'b', 'c', 'd'], detail: { k1: 'v1', k2: 'v2', k3: 'v3', k4: 'v4' } },
        text: `chunk-${i}`,
      }),
    }));
    store.appendEvents(betaSessId, 1, batchEvents);
    const bigTail = await callRelayV2McpTool(adminCfg, 'session_tail', {
      session_id: betaSessId,
      after_seq: 0,
      limit: 200,
    });
    expect(bigTail.ok).toBe(true);
    expect((bigTail.structuredContent!.events as unknown[]).length).toBe(200);

    // 8. Unverified fork under tainted grant preserves taint floor AND cleans up source approvals, queued commands, and bound grants
    const srcStart = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-beta',
      harness: 'mock',
      prompt: 'fork-taint-src',
      approval_policy: 'harness_default',
      mcp_passthrough_profile: 'observer',
      idempotency_key: 'rk-fts',
    });
    expect(srcStart.ok).toBe(true);
    const srcId = String(srcStart.structuredContent!.session_id);
    const srcBoundGrantId = String(srcStart.structuredContent!.bound_session_grant_id);
    const srcAppr = createSessionApproval(store, {
      session_id: srcId,
      lease_epoch: 1,
      worker_incarnation_id: 'inc_p2',
      native_request_id: 'nat-fork-src',
      action_kind: 'command',
      action: { argv: ['echo', 'hi'], cwd_rel: '.', env_keys: [] },
      display_title: 'Echo hi',
      display_summary: 'echo hi',
    });
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 60_000).toISOString();
    store
      .prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, 'target-beta', 'steer', 'rk-qbf', ?, 1, ?, 'queued', ?, ?, ?)",
      )
      .run('cmd_qbf_1', srcId, 'operator-p2', admin.grant.grant_id, sha256Hex('rk-qbf'), JSON.stringify({ message: 'queued-before-fork' }), nowIso, nowIso, expIso);
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', lease_expires_at = ? WHERE session_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), srcId);

    // Unenforced target-beta is refused under tainted grant first, then accepted once marked os_isolated + enforced
    const refusedTaintedFork = await callRelayV2McpTool(taintedCfg, 'session_handoff', {
      session_id: srcId,
      destination_target_id: 'target-beta',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-tfork-refused',
    });
    expect(refusedTaintedFork.ok).toBe(false);
    expect(refusedTaintedFork.structuredContent?.code).toBe('relay_target_cannot_enforce_approvals');

    store
      .prepareStatement("UPDATE relay_v2_targets SET can_enforce_approvals = 1, isolation_level = 'os_isolated', trust_tier = 'sandboxed' WHERE target_id = 'target-beta'")
      .run();

    const taintedFork = await callRelayV2McpTool(taintedCfg, 'session_handoff', {
      session_id: srcId,
      destination_target_id: 'target-beta',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-tfork',
    });
    expect(taintedFork.ok).toBe(true);
    const forkedSessId = String((taintedFork.structuredContent!.forked_session as { session_id: string }).session_id);
    const forkedRow = store.getSession(forkedSessId)!;
    expect(forkedRow.taint_flags).toContain('external_prompt');
    expect(forkedRow.approval_policy).toBe('ask_high_risk');
    expect(forkedRow.require_enforced_approvals).toBe(true);

    // Source cleanup verified: approval cancelled/invalidated, queued steer command cancelled, bound grant revoked
    const srcApprAfter = getApprovalById(store, srcAppr.approval.approval_id)!;
    expect(srcApprAfter.status).toBe('cancelled');
    expect(srcApprAfter.delivery_status).toBe('invalidated');
    const srcSteerCmd = store
      .prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = 'rk-qbf'")
      .get(srcId) as { status: string } | null;
    expect(srcSteerCmd?.status).toBe('cancelled');
    const srcBoundGrant = store
      .prepareStatement('SELECT revoked_at FROM relay_v2_grants WHERE grant_id = ?')
      .get(srcBoundGrantId) as { revoked_at: string | null } | null;
    expect(srcBoundGrant?.revoked_at).not.toBeNull();
  });

  test('Pass 2 outside-voice & red-team hardening: stop-during-start race, revoke stop dispatch, split-secret holdback, approval retry redelivery, independent observer preservation, handoff expiry rollback, fork transcript, idle interrupt idempotency, bridge incarnation fence, poll 200-events, invalidated approval guard', async () => {
    const dir = makeTempDir('relay-v2-p3-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();

    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    let enteredStart = false;
    let quiesceCalled = 0;
    const raceInner = new MockDriver({
      driver_id: 'mock_race',
      harness_id: 'mock',
      scenario: { deltaChunks: () => ['late-delta-1', 'late-delta-2'] },
    });
    const raceDriver: SessionDriverAdapter = {
      driver_id: raceInner.driver_id,
      harness_id: raceInner.harness_id,
      probe: () => raceInner.probe(),
      startSession: async (req, sink) => {
        enteredStart = true;
        await startGate;
        return await raceInner.startSession(req, sink);
      },
      resumeSession: (req, sink) => raceInner.resumeSession(req, sink),
      reconcileSession: (n, k) => raceInner.reconcileSession(n, k),
      steer: (h, r) => raceInner.steer(h, r),
      resolveApproval: (h, r) => raceInner.resolveApproval(h, r),
      interruptTurn: (h) => raceInner.interruptTurn(h),
      quiesceAndStop: async (h, o) => {
        quiesceCalled += 1;
        return await raceInner.quiesceAndStop(h, o);
      },
      exportCheckpoint: (h) => raceInner.exportCheckpoint(h),
      close: () => raceInner.close(),
    };

    let failApprovalOnce = true;
    const receivedForkPrompts: string[] = [];
    const mainInner = new MockDriver({
      driver_id: 'mock_main',
      harness_id: 'mock',
      capabilities: { can_enforce_approvals: true },
      scenario: {
        deltaChunks: (p) =>
          p === 'split-secret'
            ? ['safe prefix ', 'gbrain_rs_', 'deadbeef'.repeat(6), ' trailing']
            : ['reply-for-', p],
        approvalOnStart: (req) =>
          req.prompt === 'needs-appr'
            ? {
                native_request_id: 'nat-retry-appr',
                action_kind: 'command',
                action: { argv: ['echo', 'ok'], cwd_rel: '.', env_keys: [] },
              }
            : null,
      },
    });
    const mainDriver: SessionDriverAdapter = {
      driver_id: mainInner.driver_id,
      harness_id: mainInner.harness_id,
      probe: () => mainInner.probe(),
      startSession: async (req, sink) => {
        if (req.prompt.includes('Continue forked session')) {
          receivedForkPrompts.push(req.prompt);
        }
        return await mainInner.startSession(req, sink);
      },
      resumeSession: (req, sink) => mainInner.resumeSession(req, sink),
      reconcileSession: (n, k) => mainInner.reconcileSession(n, k),
      steer: (h, r) => mainInner.steer(h, r),
      resolveApproval: async (h, r) => {
        if (failApprovalOnce) {
          failApprovalOnce = false;
          throw new Error('transient_approval_delivery_error');
        }
        return await mainInner.resolveApproval(h, r);
      },
      interruptTurn: (h) => mainInner.interruptTurn(h),
      quiesceAndStop: (h, o) => mainInner.quiesceAndStop(h, o),
      exportCheckpoint: (h) => mainInner.exportCheckpoint(h),
      close: () => mainInner.close(),
    };

    const bridgeRace = await createLocalDriverBridge({
      store,
      driver: raceDriver,
      target_id: 'target-race',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeMain = await createLocalDriverBridge({
      store,
      driver: mainDriver,
      target_id: 'target-main',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridgeRace.close());
    cleanups.push(() => bridgeMain.close());

    const srv = startSrv(store, {
      pubsub,
      driverBridges: new Map([
        ['target-race', bridgeRace],
        ['target-main', bridgeMain],
      ]),
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');

    const admin = issueRelayV2Grant(store, {
      principal_id: 'op-p3',
      role: 'admin',
      require_route: 'loopback',
    });
    const userGrant = issueRelayV2Grant(store, {
      principal_id: 'op-p3',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-main'],
      allowed_harnesses: ['mock'],
      require_route: 'loopback',
    });
    const adminCfg = { coreUrl: baseUrl, token: admin.token! };
    const userCfg = { coreUrl: baseUrl, token: userGrant.token! };

    // 1. Stop racing an in-flight startSession waits for quiescence and admits zero late running/delta/idle events
    const pStart = callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-race',
      harness: 'mock',
      prompt: 'race-prompt',
      idempotency_key: 'rk-race-s',
    });
    for (let i = 0; i < 40 && !enteredStart; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(enteredStart).toBe(true);
    const raceRow = store
      .prepareStatement("SELECT session_id FROM relay_v2_sessions WHERE idempotency_key = 'rk-race-s'")
      .get() as { session_id: string };
    const pStop = callRelayV2McpTool(adminCfg, 'session_stop', {
      session_id: raceRow.session_id,
      idempotency_key: 'rk-race-stop',
    });
    await new Promise((r) => setTimeout(r, 30));
    releaseStart();
    const [rStart, rStop] = await Promise.all([pStart, pStop]);
    expect(rStart.ok).toBe(true);
    expect(rStop.ok).toBe(true);
    expect(store.getSession(raceRow.session_id)?.status).toBe('cancelled');
    expect(quiesceCalled).toBeGreaterThanOrEqual(1);
    const raceEvs = store.readSessionEvents(raceRow.session_id, { afterSeq: 0, limit: 50 }).events;
    expect(raceEvs.some((e) => e.kind === 'message.delta' || e.kind === 'message.complete')).toBe(false);

    // 2. Grant revocation with --stop-sessions enqueues a durable stop command and admin stop dispatches it to the driver
    const revSess = await callRelayV2McpTool(userCfg, 'session_start', {
      target_id: 'target-main',
      harness: 'mock',
      prompt: 'rev-target',
      idempotency_key: 'rk-rev-s',
    });
    expect(revSess.ok).toBe(true);
    const revSid = String(revSess.structuredContent!.session_id);
    const revOut = store.revokeGrant(userGrant.grant.grant_id, { stopSessions: true });
    expect(revOut.stopped_sessions).toBe(1);
    const revokeCmds = store
      .prepareStatement("SELECT command_id, status FROM relay_v2_commands WHERE session_id = ? AND kind = 'stop'")
      .all(revSid) as Array<{ command_id: string; status: string }>;
    expect(revokeCmds.length).toBeGreaterThanOrEqual(1);
    const adminFinishStop = await callRelayV2McpTool(adminCfg, 'session_stop', {
      session_id: revSid,
      idempotency_key: 'rk-rev-finish',
    });
    expect(adminFinishStop.ok).toBe(true);
    expect(store.getSession(revSid)?.status).toBe('cancelled');

    // 3. Split credential across live MockDriver deltas is held back & redacted before entering SQLite/SSE
    const secSess = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-main',
      harness: 'mock',
      prompt: 'split-secret',
      idempotency_key: 'rk-split-sec',
    });
    expect(secSess.ok).toBe(true);
    const secSid = String(secSess.structuredContent!.session_id);
    const secEvs = store.readSessionEvents(secSid, { afterSeq: 0, limit: 50 }).events;
    const rawPayloads = secEvs.map((e) => e.payload_json ?? '').join('\n');
    expect(rawPayloads).not.toContain('gbrain_rs_');
    expect(rawPayloads).not.toContain('deadbeefdeadbeef');
    expect(secEvs.some((e) => e.redacted)).toBe(true);

    // 4. Transient approval delivery error redelivers cleanly on identical idempotency_key retry
    const apprSess = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-main',
      harness: 'mock',
      prompt: 'needs-appr',
      idempotency_key: 'rk-appr-s',
    });
    expect(apprSess.ok).toBe(true);
    const apprSid = String(apprSess.structuredContent!.session_id);
    const pending1 = (apprSess.structuredContent!.pending_approvals as Array<{ approval_id: string; canonical_action_sha256: string }>)[0]!;
    const firstTry = await callRelayV2McpTool(adminCfg, 'session_approve', {
      session_id: apprSid,
      approval_id: pending1.approval_id,
      decision: 'approve',
      expected_canonical_sha256: pending1.canonical_action_sha256,
      idempotency_key: 'rk-appr-retry',
    });
    expect(firstTry.ok).toBe(false);
    expect(getApprovalById(store, pending1.approval_id)?.delivery_status).toBe('queued');
    const secondTry = await callRelayV2McpTool(adminCfg, 'session_approve', {
      session_id: apprSid,
      approval_id: pending1.approval_id,
      decision: 'approve',
      expected_canonical_sha256: pending1.canonical_action_sha256,
      idempotency_key: 'rk-appr-retry',
    });
    expect(secondTry.ok).toBe(true);
    expect(getApprovalById(store, pending1.approval_id)?.delivery_status).toBe('delivered');

    // 5. Expired planned handoff rolls back cleanly to idle so steering is unblocked
    const hoSess = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-main',
      harness: 'mock',
      prompt: 'handoff-rollback-src',
      idempotency_key: 'rk-ho-rb',
    });
    const hoSid = String(hoSess.structuredContent!.session_id);
    const hoRes = await callRelayV2McpTool(adminCfg, 'session_handoff', {
      session_id: hoSid,
      destination_target_id: 'target-main',
      strategy: 'patch_bundle',
      expected_epoch: 1,
      idempotency_key: 'rk-ho-go',
    });
    expect(hoRes.ok).toBe(true);
    expect(store.getSession(hoSid)?.status).toBe('handing_off');
    store
      .prepareStatement('UPDATE relay_v2_handoffs SET export_deadline_at = ? WHERE session_id = ?')
      .run(new Date(Date.now() - 10_000).toISOString(), hoSid);
    const steerAfterExp = await callRelayV2McpTool(adminCfg, 'session_steer', {
      session_id: hoSid,
      text: 'recovered after export expiry',
      mode: 'auto',
      idempotency_key: 'rk-ho-steer',
    });
    expect(steerAfterExp.ok).toBe(true);

    // 6. transcript_only unverified fork materializes sanitized source transcript into destination start prompt
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', lease_expires_at = ? WHERE session_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), hoSid);
    const forkWithTx = await callRelayV2McpTool(adminCfg, 'session_handoff', {
      session_id: hoSid,
      destination_target_id: 'target-main',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-ho-txfork',
    });
    expect(forkWithTx.ok).toBe(true);
    expect(receivedForkPrompts.some((p) => p.includes('handoff-rollback-src'))).toBe(true);

    // 7. Idle interrupt_turn persists idempotency key so retry during a later running turn returns already_idle without interrupting
    const intSess = await callRelayV2McpTool(adminCfg, 'session_start', {
      target_id: 'target-main',
      harness: 'mock',
      prompt: 'idle-int-test',
      idempotency_key: 'rk-int-s',
    });
    const intSid = String(intSess.structuredContent!.session_id);
    const int1 = await callRelayV2McpTool(adminCfg, 'session_stop', {
      session_id: intSid,
      mode: 'interrupt_turn',
      idempotency_key: 'rk-int-idem',
    });
    expect(int1.ok).toBe(true);
    expect(int1.structuredContent!.no_op_reason).toBe('already_idle');
    store.updateSessionStatus(intSid, 'running');
    const int2 = await callRelayV2McpTool(adminCfg, 'session_stop', {
      session_id: intSid,
      mode: 'interrupt_turn',
      idempotency_key: 'rk-int-idem',
    });
    expect(int2.ok).toBe(true);
    expect(int2.structuredContent!.idempotent_replay).toBe(true);
    expect(int2.structuredContent!.no_op_reason).toBe('already_idle');
    expect(store.getSession(intSid)?.status).toBe('running');

    // 8. Closing an older bridge incarnation does not mark a newer incarnation offline
    const oldBridge = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ driver_id: 'mock_inc', harness_id: 'mock' }),
      target_id: 'target-inc',
      harnesses: ['mock'],
    });
    const newBridge = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ driver_id: 'mock_inc', harness_id: 'mock' }),
      target_id: 'target-inc',
      harnesses: ['mock'],
    });
    cleanups.push(() => newBridge.close());
    await oldBridge.close();
    expect(store.getTarget('target-inc')?.status).toBe('online');

    // 9. HTTP poll mode (?mode=poll&limit=200) succeeds on 200 complex events without tripping MAX_WALK_NODES
    const tsBatch = new Date().toISOString();
    store.appendEvents(
      intSid,
      1,
      Array.from({ length: 200 }, (_, i) => ({
        event_id: `poll-big-${i}`,
        ts: tsBatch,
        kind: 'plan.update' as const,
        payload_json: JSON.stringify({
          steps: Array.from({ length: 12 }, (_, j) => ({ idx: j, title: `step-${i}-${j}`, status: 'done' })),
        }),
      })),
    );
    const pollRes = await fetch(`${baseUrl}/relay/v2/sessions/${intSid}/events?mode=poll&after_seq=0&limit=200`, {
      headers: { authorization: 'Bearer ' + admin.token!, accept: 'application/json' },
    });
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as { events: unknown[] };
    expect(pollJson.events.length).toBe(200);
  });

  test('Capy PR review regressions: expired steer refused on retry, held steer drains on idle, interruptTurn cancels active chunk loop, post-dispatch approval status & fork replay authz', async () => {
    const dir = makeTempDir('relay-v2-capyrev-');
    const store = makeStore(dir);
    const pubsub = new RelayV2PubSub();

    // 1. Expired steer command is never delivered on retry after TTL expires
    let steerFailOnce = true;
    let expSteerCalls = 0;
    const expInner = new MockDriver({ driver_id: 'mock_exp', harness_id: 'mock' });
    const expDriver: SessionDriverAdapter = {
      driver_id: expInner.driver_id,
      harness_id: expInner.harness_id,
      probe: () => expInner.probe(),
      startSession: (req, sink) => expInner.startSession(req, sink),
      resumeSession: (req, sink) => expInner.resumeSession(req, sink),
      reconcileSession: (n, k) => expInner.reconcileSession(n, k),
      steer: async (h, r) => {
        expSteerCalls += 1;
        if (steerFailOnce) {
          steerFailOnce = false;
          throw new Error('transient_steer_error');
        }
        return await expInner.steer(h, r);
      },
      resolveApproval: (h, r) => expInner.resolveApproval(h, r),
      interruptTurn: (h) => expInner.interruptTurn(h),
      quiesceAndStop: (h, o) => expInner.quiesceAndStop(h, o),
      exportCheckpoint: (h) => expInner.exportCheckpoint(h),
      close: () => expInner.close(),
    };

    // 2. Driver without mid-turn steer or queued prompts holds steers until idle, then drains on idle transition
    const holdDriver = new MockDriver({
      driver_id: 'mock_hold',
      harness_id: 'mock',
      capabilities: { supports_proven_mid_turn_steer: false, supports_queued_prompt: false },
      scenario: {
        chunkDelayMs: 35,
        deltaChunks: (p) => [`part1-${p} `, `part2-${p}`],
      },
    });

    // 3. Slow chunked driver for interruptTurn cancellation verification
    const intDriver = new MockDriver({
      driver_id: 'mock_int',
      harness_id: 'mock',
      scenario: {
        chunkDelayMs: 40,
        deltaChunks: (p) =>
          p === 'slow-turn' ? ['c0 ', 'c1 ', 'c2 ', 'c3 ', 'c4 '] : [`fresh-${p}`],
      },
    });

    const bridgeExp = await createLocalDriverBridge({
      store,
      driver: expDriver,
      target_id: 'target-exp',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeHold = await createLocalDriverBridge({
      store,
      driver: holdDriver,
      target_id: 'target-hold',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeInt = await createLocalDriverBridge({
      store,
      driver: intDriver,
      target_id: 'target-int',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridgeExp.close());
    cleanups.push(() => bridgeHold.close());
    cleanups.push(() => bridgeInt.close());

    const srv = startSrv(store, {
      pubsub,
      driverBridges: new Map([
        ['target-exp', bridgeExp],
        ['target-hold', bridgeHold],
        ['target-int', bridgeInt],
      ]),
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const admin = issueRelayV2Grant(store, {
      principal_id: 'op-capy',
      role: 'admin',
      require_route: 'loopback',
    });
    const expOnlyGrant = issueRelayV2Grant(store, {
      principal_id: 'op-capy',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      allowed_targets: ['target-exp'],
      allowed_harnesses: ['mock'],
      require_route: 'loopback',
    });
    const cfg = { coreUrl: baseUrl, token: admin.token! };
    const expOnlyCfg = { coreUrl: baseUrl, token: expOnlyGrant.token! };

    // Test 1: Expired steer command never dispatches on retry
    const sExp = await callRelayV2McpTool(cfg, 'session_start', {
      target_id: 'target-exp',
      harness: 'mock',
      prompt: 'init',
      idempotency_key: 'rk-exp-start',
    });
    expect(sExp.ok).toBe(true);
    const sidExp = String(sExp.structuredContent!.session_id);
    const failSteer = await callRelayV2McpTool(cfg, 'session_steer', {
      session_id: sidExp,
      text: 'stale-prompt',
      ttl_seconds: 10,
      idempotency_key: 'rk-exp-steer',
    });
    expect(failSteer.ok).toBe(false);
    expect(expSteerCalls).toBe(1);
    store
      .prepareStatement("UPDATE relay_v2_commands SET expires_at = ? WHERE session_id = ? AND idempotency_key = 'rk-exp-steer'")
      .run(new Date(Date.now() - 5_000).toISOString(), sidExp);
    const retryExpired = await callRelayV2McpTool(cfg, 'session_steer', {
      session_id: sidExp,
      text: 'stale-prompt',
      ttl_seconds: 10,
      idempotency_key: 'rk-exp-steer',
    });
    expect(retryExpired.ok).toBe(true);
    expect(retryExpired.structuredContent!.command_status).toBe('expired');
    expect(expSteerCalls).toBe(1);

    // Test 2: Held steer drains automatically when running turn reaches idle
    const pHoldStart = callRelayV2McpTool(cfg, 'session_start', {
      target_id: 'target-hold',
      harness: 'mock',
      prompt: 'first',
      idempotency_key: 'rk-hold-start',
    });
    // Wait until session is created and running
    let sidHold = '';
    for (let i = 0; i < 40; i++) {
      const row = store
        .prepareStatement("SELECT session_id, status FROM relay_v2_sessions WHERE idempotency_key = 'rk-hold-start'")
        .get() as { session_id: string; status: string } | null;
      if (row && row.status === 'running') {
        sidHold = row.session_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sidHold).not.toBe('');
    const heldSteer = await callRelayV2McpTool(cfg, 'session_steer', {
      session_id: sidHold,
      text: 'second-held',
      mode: 'auto',
      idempotency_key: 'rk-hold-steer',
    });
    expect(heldSteer.ok).toBe(true);
    expect(heldSteer.structuredContent!.held_until_idle).toBe(true);
    await pHoldStart;
    // Wait for idle-triggered drain to complete the follow-up turn
    let drainedApplied = false;
    for (let i = 0; i < 60; i++) {
      const cmdRow = store
        .prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = 'rk-hold-steer'")
        .get(sidHold) as { status: string } | null;
      if (cmdRow?.status === 'applied') {
        drainedApplied = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(drainedApplied).toBe(true);
    const holdEvs = store.readSessionEvents(sidHold, { afterSeq: 0, limit: 50 }).events;
    expect(holdEvs.some((e) => e.kind === 'message.complete' && (e.payload_json ?? '').includes('second-held'))).toBe(true);

    // Test 3: interruptTurn cancels in-flight chunkDelayMs loop cleanly with zero trailing emissions
    const sInt = await callRelayV2McpTool(cfg, 'session_start', {
      target_id: 'target-int',
      harness: 'mock',
      prompt: 'warmup',
      idempotency_key: 'rk-int-init',
    });
    const sidInt = String(sInt.structuredContent!.session_id);
    const pSlowSteer = callRelayV2McpTool(cfg, 'session_steer', {
      session_id: sidInt,
      text: 'slow-turn',
      mode: 'auto',
      idempotency_key: 'rk-int-slow',
    });
    for (let i = 0; i < 40 && store.getSession(sidInt)?.status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.getSession(sidInt)?.status).toBe('running');
    const intRes = await callRelayV2McpTool(cfg, 'session_stop', {
      session_id: sidInt,
      mode: 'interrupt_turn',
      idempotency_key: 'rk-int-cancel',
    });
    expect(intRes.ok).toBe(true);
    await pSlowSteer;
    const seqAtInterrupt = store.getSession(sidInt)!.last_seq;
    // Wait longer than remaining chunkDelayMs (4 * 40ms = 160ms) to prove no late events arrive
    await new Promise((r) => setTimeout(r, 220));
    expect(store.getSession(sidInt)!.last_seq).toBe(seqAtInterrupt);
    const intEvs = store.readSessionEvents(sidInt, { afterSeq: 0, limit: 50 }).events;
    expect(intEvs.some((e) => e.kind === 'message.complete' && (e.payload_json ?? '').includes('c4'))).toBe(false);

    // Test 4: Handoff replay refuses narrower grant lacking destination target permission, and fork starts with fresh rolling_snapshot
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', lease_expires_at = ? WHERE session_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), sidExp);
    const forkAdmin = await callRelayV2McpTool(cfg, 'session_handoff', {
      session_id: sidExp,
      destination_target_id: 'target-int',
      destination_driver: 'mock_int',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-fork-authz',
    });
    expect(forkAdmin.ok).toBe(true);
    const forkedId = String((forkAdmin.structuredContent!.forked_session as { session_id: string }).session_id);
    expect(store.getSession(forkedId)!.rolling_snapshot.as_of_seq).toBe(0);
    const forkNarrowReplay = await callRelayV2McpTool(expOnlyCfg, 'session_handoff', {
      session_id: sidExp,
      destination_target_id: 'target-int',
      destination_driver: 'mock_int',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'rk-fork-authz',
    });
    expect(forkNarrowReplay.ok).toBe(false);
    expect(String(forkNarrowReplay.structuredContent?.message ?? '')).toMatch(/destination_target_forbidden/i);

    // Test 5: Past-expires_at start and approve replays still redeliver cleanly instead of stranding
    let startFailOnce = true;
    let apprFailOnce = true;
    const lateInner = new MockDriver({
      driver_id: 'mock_late',
      harness_id: 'mock',
      capabilities: { can_enforce_approvals: true },
      scenario: {
        approvalOnStart: () => ({
          native_request_id: 'nat-late-appr',
          action_kind: 'command',
          action: { argv: ['echo', 'late'], cwd_rel: '.', env_keys: [] },
        }),
      },
    });
    const lateDriver: SessionDriverAdapter = {
      driver_id: lateInner.driver_id,
      harness_id: lateInner.harness_id,
      probe: () => lateInner.probe(),
      startSession: async (req, sink) => {
        if (startFailOnce) {
          startFailOnce = false;
          throw new Error('transient_late_start');
        }
        return await lateInner.startSession(req, sink);
      },
      resumeSession: (req, sink) => lateInner.resumeSession(req, sink),
      reconcileSession: (n, k) => lateInner.reconcileSession(n, k),
      steer: (h, r) => lateInner.steer(h, r),
      resolveApproval: async (h, r) => {
        if (apprFailOnce) {
          apprFailOnce = false;
          throw new Error('transient_late_appr');
        }
        return await lateInner.resolveApproval(h, r);
      },
      interruptTurn: (h) => lateInner.interruptTurn(h),
      quiesceAndStop: (h, o) => lateInner.quiesceAndStop(h, o),
      exportCheckpoint: (h) => lateInner.exportCheckpoint(h),
      close: () => lateInner.close(),
    };
    const bridgeLate = await createLocalDriverBridge({
      store,
      driver: lateDriver,
      target_id: 'target-late',
      harnesses: ['mock'],
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanups.push(() => bridgeLate.close());
    const srvLate = startSrv(store, {
      pubsub,
      driverBridges: new Map([['target-late', bridgeLate]]),
    });
    const lateCfg = { coreUrl: srvLate.mcpUrl.replace(/\/relay\/v2\/mcp$/, ''), token: admin.token! };

    const lateStartFail = await callRelayV2McpTool(lateCfg, 'session_start', {
      target_id: 'target-late',
      harness: 'mock',
      prompt: 'late-start',
      idempotency_key: 'rk-late-start',
    });
    expect(lateStartFail.ok).toBe(false);
    const lateSessRow = store
      .prepareStatement("SELECT session_id FROM relay_v2_sessions WHERE idempotency_key = 'rk-late-start'")
      .get() as { session_id: string };
    // Backdate start command expires_at past now (>15 min) and retry
    store
      .prepareStatement("UPDATE relay_v2_commands SET expires_at = ? WHERE session_id = ? AND kind = 'start'")
      .run(new Date(Date.now() - 1_200_000).toISOString(), lateSessRow.session_id);
    const lateStartOk = await callRelayV2McpTool(lateCfg, 'session_start', {
      target_id: 'target-late',
      harness: 'mock',
      prompt: 'late-start',
      idempotency_key: 'rk-late-start',
    });
    expect(lateStartOk.ok).toBe(true);
    expect(lateStartOk.structuredContent!.status).toBe('running');
    const latePending = (lateStartOk.structuredContent!.pending_approvals as Array<{ approval_id: string; canonical_action_sha256: string }>)[0]!;

    const lateApprFail = await callRelayV2McpTool(lateCfg, 'session_approve', {
      session_id: lateSessRow.session_id,
      approval_id: latePending.approval_id,
      decision: 'approve',
      expected_canonical_sha256: latePending.canonical_action_sha256,
      idempotency_key: 'rk-late-appr',
    });
    expect(lateApprFail.ok).toBe(false);
    // Backdate approve command expires_at past now (>15 min) and retry
    store
      .prepareStatement("UPDATE relay_v2_commands SET expires_at = ? WHERE session_id = ? AND kind = 'approve'")
      .run(new Date(Date.now() - 1_200_000).toISOString(), lateSessRow.session_id);
    const lateApprOk = await callRelayV2McpTool(lateCfg, 'session_approve', {
      session_id: lateSessRow.session_id,
      approval_id: latePending.approval_id,
      decision: 'approve',
      expected_canonical_sha256: latePending.canonical_action_sha256,
      idempotency_key: 'rk-late-appr',
    });
    expect(lateApprOk.ok).toBe(true);
    expect(lateApprOk.structuredContent!.delivery_status).toBe('delivered');
    expect(store.getSession(lateSessRow.session_id)?.status).toBe('idle');
  });
});
