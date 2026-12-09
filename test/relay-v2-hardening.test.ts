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
});
