/**
 * PR 1 tests for Agent Relay v2 cryptographic auth, listener-route matrix,
 * role x resource authz, engine-free AGENT_OPERATOR_v1 errors, full-closure
 * compiled canary --v2 + admission gate, transitive 15-pattern forbidden-import
 * + bidirectional src/relay/ isolation guard, and admin CLI (`relay grant`).
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/core/spawn.ts';
import {
  authenticateRelayV2Request,
  classifyListenerRouteClass,
  createDefaultRelayV2RateLimiters,
  normalizeIpAddress,
  signRelayV2Ed25519Request,
} from '../src/relay-session/auth.ts';
import {
  FORBIDDEN_RELAY_V2_PATTERNS,
  assertRelayV2CanaryAdmission,
  auditRelayV2ImportClosure,
  collectRelayV2FullClosureDigests,
  computeRelayV2ReleaseSha,
  extractModuleImports,
  resolveRelayV2DeploymentConfig,
  runRelayV2Canary,
} from '../src/relay-session/canary-v2.ts';
import {
  RelayV2Error,
  defaultRelayV2RenderContext,
  relayDriverVersionIncompatibleError,
  relayEpochMismatchError,
  relayIdempotencyConflictError,
  relaySecretBlockedError,
  relaySessionAwaitingApprovalError,
  relaySessionReconcilingError,
  relaySteerModeError,
  relayTargetCannotEnforceApprovalsError,
  relayTargetMissingBaseCommitError,
  renderRelayV2Error,
} from '../src/relay-session/errors.ts';
import {
  authorizeRelayV2Grant,
  generateRelayV2Ed25519Keypair,
  issueRelayV2Grant,
} from '../src/relay-session/grants.ts';
import { withRelayV1InitGuard } from '../src/commands/relay-v2.ts';
import { RelayV2StoreSecurityError } from '../src/relay-session/paths.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import { RELAY_V1_TOKEN_PREFIX } from '../src/relay-session/types.ts';

const REPO_ROOT = join(import.meta.dir, '..');
let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-v2-auth-'));
  chmodSync(workDir, 0o700);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('Relay v2 mandatory Bearer + Ed25519 zero-oracle auth & listener-route matrix', () => {
  test('verifies Bearer + Ed25519, enforces >= 605s scoped nonce, and returns identical uniform 401 across all auth failures', async () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const nowMs = 1_796_760_000_000;
      const nowSec = Math.floor(nowMs / 1000);
      const audience = 'https://core.acme-example.ts.net:8720';
      const kp1 = generateRelayV2Ed25519Keypair();
      const kp2 = generateRelayV2Ed25519Keypair();

      const grant1 = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        authMode: 'both',
        ed25519_pubkey_b64url: kp1.publicKeyB64Url,
        require_route: 'loopback',
        now: new Date(nowMs),
      });
      const grant2 = issueRelayV2Grant(store, {
        principal_id: 'bob-example',
        role: 'controller',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: kp2.publicKeyB64Url,
        require_route: 'any',
        now: new Date(nowMs),
      });
      const revokedGrant = issueRelayV2Grant(store, {
        principal_id: 'charlie-example',
        role: 'observer',
        authMode: 'bearer',
        require_route: 'any',
        now: new Date(nowMs),
      });
      store.revokeGrant(revokedGrant.grant.grant_id, { now: new Date(nowMs) });

      // 1. Valid Bearer passes
      const bearerOk = await authenticateRelayV2Request({
        store,
        request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${grant1.token}` },
          body: '{"ping":true}',
        }),
        listenerRouteClass: 'loopback',
        expectedAudience: audience,
        peerIp: '127.0.0.1',
        now: () => nowMs,
      });
      expect(bearerOk.ok).toBe(true);
      if (bearerOk.ok) expect(bearerOk.authMethod).toBe('bearer');

      // 2. Valid Ed25519 empty-body GET (SSE) with future-skewed timestamp (+290s) passes without Content-Length
      const sharedNonce = 'abcdef0123456789abcdef0123456789';
      const futureTs = nowSec + 290;
      const getHeaders = signRelayV2Ed25519Request({
        privateKeyPem: kp1.privateKeyPem,
        grantId: grant1.grant.grant_id,
        audience,
        method: 'GET',
        rawPathWithQuery: '/relay/v2/sessions/sess_1/events?after_seq=5',
        timestampSec: futureTs,
        nonce: sharedNonce,
      });
      const edGetOk = await authenticateRelayV2Request({
        store,
        request: new Request('http://127.0.0.1:8720/relay/v2/sessions/sess_1/events?after_seq=5', {
          method: 'GET',
          headers: getHeaders,
        }),
        listenerRouteClass: 'loopback',
        expectedAudience: audience,
        peerIp: '127.0.0.1',
        now: () => nowMs,
      });
      expect(edGetOk.ok).toBe(true);

      // Verify >= 605s nonce retention covering future-skewed timestamps
      const nonceRec = store.getNonceRecord(grant1.grant.grant_id, sharedNonce);
      expect(nonceRec).not.toBeNull();
      const retentionSec = Math.floor(Date.parse(nonceRec!.expires_at) / 1000) - nowSec;
      expect(retentionSec).toBeGreaterThanOrEqual(605);
      expect(Math.floor(Date.parse(nonceRec!.expires_at) / 1000)).toBeGreaterThanOrEqual(futureTs + 305);

      // Same nonce on a DIFFERENT grant_id succeeds (nonce is scoped per grantId)
      const g2Headers = signRelayV2Ed25519Request({
        privateKeyPem: kp2.privateKeyPem,
        grantId: grant2.grant.grant_id,
        audience,
        method: 'GET',
        rawPathWithQuery: '/relay/v2/sessions/sess_1/events',
        timestampSec: nowSec,
        nonce: sharedNonce,
      });
      const edGrant2Ok = await authenticateRelayV2Request({
        store,
        request: new Request('http://127.0.0.1:8720/relay/v2/sessions/sess_1/events', {
          method: 'GET',
          headers: g2Headers,
        }),
        listenerRouteClass: 'proxied',
        expectedAudience: audience,
        now: () => nowMs,
      });
      expect(edGrant2Ok.ok).toBe(true);

      // 3. Uniform 401 zero-oracle check across EVERY failure class (including bad sig for loopback grant on proxied route!)
      const badCases: Array<{ name: string; req: Request; route: 'loopback' | 'proxied' }> = [
        {
          name: 'missing_auth',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', { method: 'POST', body: '{}' }),
          route: 'loopback',
        },
        {
          name: 'cross_surface_v1_rl_token',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: { authorization: `Bearer ${RELAY_V1_TOKEN_PREFIX}${'f'.repeat(64)}` },
            body: '{}',
          }),
          route: 'loopback',
        },
        {
          name: 'unknown_rs_token',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: { authorization: `Bearer gbrain_rs_${'9'.repeat(64)}` },
            body: '{}',
          }),
          route: 'loopback',
        },
        {
          name: 'revoked_grant',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: { authorization: `Bearer ${revokedGrant.token}` },
            body: '{}',
          }),
          route: 'proxied',
        },
        {
          name: 'ed25519_nonce_replay',
          req: new Request('http://127.0.0.1:8720/relay/v2/sessions/sess_1/events?after_seq=5', {
            method: 'GET',
            headers: getHeaders,
          }),
          route: 'loopback',
        },
        {
          name: 'ed25519_bad_audience',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: signRelayV2Ed25519Request({
              privateKeyPem: kp1.privateKeyPem,
              grantId: grant1.grant.grant_id,
              audience: 'https://wrong.example:8720',
              method: 'POST',
              rawPathWithQuery: '/relay/v2/mcp',
              body: '{}',
              timestampSec: nowSec,
              nonce: '1111222233334444',
            }),
            body: '{}',
          }),
          route: 'loopback',
        },
        {
          name: 'ed25519_skew_exceeded',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: signRelayV2Ed25519Request({
              privateKeyPem: kp1.privateKeyPem,
              grantId: grant1.grant.grant_id,
              audience,
              method: 'POST',
              rawPathWithQuery: '/relay/v2/mcp',
              body: '{}',
              timestampSec: nowSec - 301,
              nonce: '2222333344445555',
            }),
            body: '{}',
          }),
          route: 'loopback',
        },
        {
          name: 'ed25519_bad_sig_on_loopback_grant_behind_proxy_no_403_oracle',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: signRelayV2Ed25519Request({
              privateKeyPem: kp2.privateKeyPem, // wrong key for grant1 (which is require_route=loopback)!
              grantId: grant1.grant.grant_id,
              audience,
              method: 'POST',
              rawPathWithQuery: '/relay/v2/mcp',
              body: '{}',
              timestampSec: nowSec,
              nonce: '3333444455556666',
            }),
            body: '{}',
          }),
          route: 'proxied',
        },
        {
          name: 'ed25519_unknown_grant',
          req: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: signRelayV2Ed25519Request({
              privateKeyPem: kp2.privateKeyPem,
              grantId: 'gr_nonexistent_000',
              audience,
              method: 'POST',
              rawPathWithQuery: '/relay/v2/mcp',
              body: '{}',
              timestampSec: nowSec,
              nonce: '4444555566667777',
            }),
            body: '{}',
          }),
          route: 'proxied',
        },
      ];

      let expectedBodyJson: string | null = null;
      for (const c of badCases) {
        const res = await authenticateRelayV2Request({
          store,
          request: c.req,
          listenerRouteClass: c.route,
          expectedAudience: audience,
          peerIp: '127.0.0.1',
          now: () => nowMs,
        });
        expect(res.ok, c.name).toBe(false);
        if (!res.ok) {
          expect(res.status, c.name).toBe(401);
          const bodyJson = JSON.stringify(res.body);
          if (expectedBodyJson === null) expectedBodyJson = bodyJson;
          expect(bodyJson, `${c.name} broke uniform 401 zero-oracle`).toBe(expectedBodyJson);
        }
      }

      // Failed-auth lockout charges failedAuthLimiter and trips 429
      const { rateLimiter, failedAuthLimiter } = createDefaultRelayV2RateLimiters(() => nowMs);
      let saw429 = false;
      for (let i = 0; i < 25; i++) {
        const r = await authenticateRelayV2Request({
          store,
          request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: { authorization: `Bearer gbrain_rs_${'0'.repeat(64)}` },
            body: '{}',
          }),
          listenerRouteClass: 'loopback',
          expectedAudience: audience,
          peerIp: '127.0.0.1',
          rateLimiter,
          failedAuthLimiter,
          now: () => nowMs,
        });
        if (!r.ok && r.status === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    } finally {
      store.close();
    }
  });

  test('enforces listener-route matrix: rejects loopback/tailnet behind --behind-serve, rejects Tailscale-* on loopback, rejects Tailnet self-IP', async () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const nowMs = Date.now();
      const audience = 'https://core.acme-example.ts.net:8720';

      expect(classifyListenerRouteClass({ host: '127.0.0.1' })).toBe('loopback');
      expect(classifyListenerRouteClass({ host: '127.0.0.1', behindServe: true })).toBe('proxied');
      expect(classifyListenerRouteClass({ host: '100.64.0.10' })).toBe('tailnet');
      expect(classifyListenerRouteClass({ host: '100.64.0.10', funnel: true })).toBe('proxied');

      const anyGrant = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'controller', require_route: 'any' });
      const loopGrant = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'controller', require_route: 'loopback' });
      const tailGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        require_route: 'tailnet',
        allowed_tailnet_node_id: 'node-42',
        allowed_tailnet_tag: 'tag:sandbox',
      });

      const call = (token: string, route: 'loopback' | 'tailnet' | 'proxied', extraHeaders: Record<string, string> = {}, opts: Record<string, unknown> = {}) =>
        authenticateRelayV2Request({
          store,
          request: new Request('http://127.0.0.1:8720/relay/v2/mcp', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, ...extraHeaders },
            body: '{}',
          }),
          listenerRouteClass: route,
          expectedAudience: audience,
          now: () => nowMs,
          ...opts,
        });

      // Behind --behind-serve (proxied): ONLY require_route='any' allowed; loopback & tailnet -> 403
      expect((await call(anyGrant.token!, 'proxied')).ok).toBe(true);
      const proxiedLoop = await call(loopGrant.token!, 'proxied');
      expect(proxiedLoop.ok).toBe(false);
      if (!proxiedLoop.ok) expect(proxiedLoop.status).toBe(403);
      const proxiedTail = await call(tailGrant.token!, 'proxied');
      expect(proxiedTail.ok).toBe(false);
      if (!proxiedTail.ok) expect(proxiedTail.status).toBe(403);

      // Loopback direct: ANY Tailscale-* header rejected 403 (even with valid grant!)
      for (const h of ['Tailscale-User-Login', 'Tailscale-Funnel-Request', 'Tailscale-App-Capabilities']) {
        const res = await call(anyGrant.token!, 'loopback', { [h]: 'spoofed' }, { peerIp: '127.0.0.1' });
        expect(res.ok, h).toBe(false);
        if (!res.ok) expect(res.status, h).toBe(403);
      }

      // Direct tailnet bind: enforces LocalAPI WhoIs node + tag AND rejects self-IP forgery
      const tailOk = await call(tailGrant.token!, 'tailnet', {}, {
        peerIp: '100.64.0.99',
        localInterfaceIps: new Set(['127.0.0.1', '100.64.0.10']),
        resolveTailnetIdentity: () => ({ node_id: 'node-42', tags: ['tag:sandbox'] }),
      });
      expect(tailOk.ok).toBe(true);

      const tailSelfIp = await call(tailGrant.token!, 'tailnet', {}, {
        peerIp: '100.64.0.10',
        localInterfaceIps: new Set(['127.0.0.1', '100.64.0.10']),
        resolveTailnetIdentity: () => ({ node_id: 'node-42', tags: ['tag:sandbox'] }),
      });
      expect(tailSelfIp.ok).toBe(false);
      if (!tailSelfIp.ok) expect(tailSelfIp.status).toBe(403);

      // Loopback grant rejected on tailnet listener; tailnet grant rejected on loopback listener
      const loopOnTail = await call(loopGrant.token!, 'tailnet', {}, { peerIp: '100.64.0.99' });
      expect(loopOnTail.ok).toBe(false);
      if (!loopOnTail.ok) expect(loopOnTail.status).toBe(403);
      const tailOnLoop = await call(tailGrant.token!, 'loopback', {}, { peerIp: '127.0.0.1' });
      expect(tailOnLoop.ok).toBe(false);
      if (!tailOnLoop.ok) expect(tailOnLoop.status).toBe(403);
    } finally {
      store.close();
    }
  });

  test('enforces Role x Resource authorization matrix and renders AGENT_OPERATOR_v1 envelopes engine-free', () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const boundObs = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'observer',
        bound_session_id: 'sess_a',
        taint_flags: ['agent_in_session'],
      }).grant;
      const nonApprover = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control'],
      }).grant;
      const taintedApprover = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        scopes: ['session:read', 'session:control', 'session:approve'],
        taint_flags: ['untrusted_input'],
      }).grant;
      const worker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'worker',
        bound_target_id: 'sandbox-west',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'sandboxed',
      }).grant;

      expect(
        authorizeRelayV2Grant(boundObs, { surface: 'read', session_id: 'sess_a', owner_principal_id: 'alice-example' }).allowed,
      ).toBe(true);
      expect(authorizeRelayV2Grant(boundObs, { surface: 'read', session_id: 'sess_a' })).toEqual({
        allowed: false,
        status: 403,
        reason: 'missing_owner_principal',
      });
      expect(
        authorizeRelayV2Grant(boundObs, { surface: 'read', session_id: 'sess_b', owner_principal_id: 'alice-example' }),
      ).toEqual({
        allowed: false,
        status: 404,
        reason: 'session_not_found',
      });
      expect(authorizeRelayV2Grant(nonApprover, { surface: 'approve', owner_principal_id: 'alice-example', risk_tier: 'low' }).allowed).toBe(false);
      expect(authorizeRelayV2Grant(taintedApprover, { surface: 'approve', owner_principal_id: 'alice-example', risk_tier: 'high' }).allowed).toBe(false);
      expect(authorizeRelayV2Grant(taintedApprover, { surface: 'approve', owner_principal_id: 'alice-example', risk_tier: 'medium' }).allowed).toBe(true);
      expect(authorizeRelayV2Grant(worker, { surface: 'worker', target_id: 'sandbox-west' }).allowed).toBe(true);
      expect(authorizeRelayV2Grant(worker, { surface: 'worker', target_id: 'other-box' }).allowed).toBe(false);
      expect(authorizeRelayV2Grant(worker, { surface: 'read', session_id: 'sess_a' }).allowed).toBe(false);
    } finally {
      store.close();
    }

    const mcpCtx = defaultRelayV2RenderContext('http');
    expect(renderRelayV2Error(relayIdempotencyConflictError('k1'), mcpCtx).fix?.next).toBe('report');
    expect(renderRelayV2Error(relayIdempotencyConflictError('k1'), mcpCtx).not_admitted).toBe(true);
    expect(renderRelayV2Error(relayEpochMismatchError('s1', 1, 2), mcpCtx).fix?.next).toBe('run');
    expect(renderRelayV2Error(relaySessionAwaitingApprovalError('s1', 'a1', 'Run rm'), mcpCtx).fix?.next).toBe('ask_user');
    expect(renderRelayV2Error(relaySteerModeError('relay_steer_now_unsupported', 's1'), mcpCtx).fix?.next).toBe('ask_user');
    expect(renderRelayV2Error(relaySteerModeError('relay_turn_already_ended', 's1'), mcpCtx).fix?.next).toBe('ask_user');
    expect(renderRelayV2Error(relaySessionReconcilingError('s1'), mcpCtx).fix?.next).toBe('wait');
    expect(renderRelayV2Error(relayTargetMissingBaseCommitError('origin', 'main'), mcpCtx).fix?.next).toBe('tell_user_to_run');
    expect(renderRelayV2Error(relayTargetCannotEnforceApprovalsError(['sandbox-west']), mcpCtx).fix?.next).toBe('ask_user');
    expect(renderRelayV2Error(relaySecretBlockedError(), mcpCtx).fix?.next).toBe('report');
    expect(renderRelayV2Error(relayDriverVersionIncompatibleError('acp-stdio'), mcpCtx).fix?.next).toBe('report');
  });
});

describe('Relay v2 full-closure canary --v2, startup admission gate, isolation guards & compiled binary', () => {
  test('transitive import walker enforces all 15 forbidden patterns + bidirectional src/relay/ isolation', () => {
    // 1. Live repository is 100% clean
    const liveAudit = auditRelayV2ImportClosure(REPO_ROOT);
    expect(liveAudit.offenders).toEqual([]);
    expect(liveAudit.bidirectionalOffenders).toEqual([]);
    expect(FORBIDDEN_RELAY_V2_PATTERNS.length).toBe(15);

    // 2. Negative tests on synthetic fixture repos proving every forbidden class is caught
    const makeFixture = (files: Record<string, string>) => {
      const dir = mkdtempSync(join(workDir, 'closure-fix-'));
      for (const [rel, content] of Object.entries(files)) {
        const abs = join(dir, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
      }
      return dir;
    };

    // Every one of the 15 forbidden patterns caught transitively (2-hop!)
    const samplePaths = [
      'core/engine.ts',
      'core/engine-factory.ts',
      'core/pglite-engine.ts',
      'core/postgres-engine.ts',
      'core/rust-engine/index.ts',
      'core/operations.ts',
      'core/operation-manifest.ts',
      'mcp/dispatch.ts',
      'mcp/tool-defs.ts',
      'mcp/instructions.ts',
      'mcp/hidden-tool-hint.ts',
      'mcp/surface.ts',
      'mcp/mcp-surface-names.ts',
      'openclaw-context-engine/index.ts',
      'openclaw-core/index.ts',
    ];
    expect(samplePaths).toHaveLength(15);

    for (const target of samplePaths) {
      const fix = makeFixture({
        'src/relay-session/entry.ts': "import { helper } from './hop.ts'; export const x = helper;\n",
        'src/relay-session/hop.ts': `import { bad } from '../${target}'; export const helper = bad;\n`,
        [`src/${target}`]: 'export const bad = 1;\n',
      });
      const res = auditRelayV2ImportClosure(fix);
      expect(res.offenders.length, `expected forbidden pattern hit for ${target}`).toBeGreaterThan(0);
    }

    // Forbidden agent-output.ts, src/relay/, src/commands/, BrainEngine, external package, AND bidirectional src/relay/ -> src/relay-session/
    const crossDir = makeFixture({
      'src/relay-session/a.ts': "import { x } from '../relay/store.ts'; export const a = x;\n",
      'src/relay-session/b.ts': "import { y } from '../core/agent-output.ts'; export const b = y;\n",
      'src/relay-session/c.ts': "import { z } from '../commands/relay-v2.ts'; export const c = z;\n",
      'src/relay-session/d.ts': "import express from 'express'; export const d = express;\n",
      'src/relay-session/e.ts': `export type BadRef = ${'Brain' + 'Engine'};\n`,
      'src/relay/v1-leak.ts': "import { a } from '../relay-session/a.ts'; export const leak = a;\n",
      'src/relay/store.ts': 'export const x = 1;\n',
      'src/core/agent-output.ts': 'export const y = 1;\n',
      'src/commands/relay-v2.ts': 'export const z = 1;\n',
    });
    const crossAudit = auditRelayV2ImportClosure(crossDir);
    expect(crossAudit.offenders.some((o) => o.includes('Relay v1'))).toBe(true);
    expect(crossAudit.offenders.some((o) => o.includes('agent-output.ts'))).toBe(true);
    expect(crossAudit.offenders.some((o) => o.includes('commands'))).toBe(true);
    expect(crossAudit.offenders.some((o) => o.includes('external package'))).toBe(true);
    expect(crossAudit.offenders.some((o) => o.includes('forbidden engine identifier'))).toBe(true);
    expect(crossAudit.bidirectionalOffenders.some((o) => o.includes('v1-leak.ts'))).toBe(true);
  });

  test('transitive secret-scan-*.ts sibling edit invalidates release_sha and startup admission gate refuses stale/failed/expired receipts', async () => {
    // Copy the closure into a temp repo fixture and mutate ONE transitive secret-scan-*.ts sibling!
    const tmpRepo = join(workDir, 'repo-copy');
    for (const [rel] of collectRelayV2FullClosureDigests(REPO_ROOT)) {
      const dst = join(tmpRepo, rel);
      mkdirSync(join(dst, '..'), { recursive: true });
      cpSync(join(REPO_ROOT, rel), dst);
    }
    cpSync(join(REPO_ROOT, 'package.json'), join(tmpRepo, 'package.json'));

    const beforeSha = computeRelayV2ReleaseSha({ repoRoot: tmpRepo });
    const digests = collectRelayV2FullClosureDigests(tmpRepo);
    expect(digests.some(([p]) => p === 'src/core/secret-scan-labeled.ts')).toBe(true);

    // Run canary and verify startup admission on non-loopback listener succeeds
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const deploy = resolveRelayV2DeploymentConfig({ host: '100.64.0.10', port: 8720 });
      const now = new Date('2026-12-08T20:00:00Z');

      // Refused BEFORE any receipt exists
      expect(() =>
        assertRelayV2CanaryAdmission(store, {
          releaseSha: beforeSha,
          configHash: deploy.configHash,
          listenerRouteClass: deploy.listenerRouteClass,
          host: deploy.host,
          port: deploy.port,
          now,
        }),
      ).toThrow(RelayV2Error);

      // Recorded canary MUST refuse a custom repoRoot override (including empty string '')
      await expect(
        runRelayV2Canary({
          targetStore: store,
          host: deploy.host,
          port: deploy.port,
          repoRoot: tmpRepo,
          now,
        }),
      ).rejects.toThrow(/custom repoRoot/);
      await expect(
        runRelayV2Canary({
          targetStore: store,
          host: deploy.host,
          port: deploy.port,
          repoRoot: '',
          now,
        }),
      ).rejects.toThrow(/custom repoRoot/);

      // Unrecorded canary inspection still works against tmpRepo; record receipt to test sibling invalidation
      const receipt = await runRelayV2Canary({
        host: deploy.host,
        port: deploy.port,
        repoRoot: tmpRepo,
        now,
      });
      expect(receipt.passed).toBe(true);
      expect(receipt.release_sha).toBe(beforeSha);
      store.recordCanaryRun(receipt);

      // Startup admitted for matching (release_sha, config_hash)
      const admitted = assertRelayV2CanaryAdmission(store, {
        releaseSha: beforeSha,
        configHash: deploy.configHash,
        listenerRouteClass: deploy.listenerRouteClass,
        host: deploy.host,
        port: deploy.port,
        now: new Date(now.getTime() + 60_000),
      });
      expect(admitted.admitted).toBe(true);
      expect(admitted.reason).toBe('canary_verified');

      // Mutate ONE byte in a transitive sibling (src/core/secret-scan-labeled.ts) -> release_sha changes & admission REFUSES!
      const siblingPath = join(tmpRepo, 'src', 'core', 'secret-scan-labeled.ts');
      appendFileSync(siblingPath, '\n// policy change\n');
      const afterSha = computeRelayV2ReleaseSha({ repoRoot: tmpRepo });
      expect(afterSha).not.toBe(beforeSha);
      expect(() =>
        assertRelayV2CanaryAdmission(store, {
          releaseSha: afterSha,
          configHash: deploy.configHash,
          listenerRouteClass: deploy.listenerRouteClass,
          host: deploy.host,
          port: deploy.port,
          now: new Date(now.getTime() + 60_000),
        }),
      ).toThrow(RelayV2Error);

      // Expired receipt refused (25h later)
      expect(() =>
        assertRelayV2CanaryAdmission(store, {
          releaseSha: beforeSha,
          configHash: deploy.configHash,
          listenerRouteClass: deploy.listenerRouteClass,
          host: deploy.host,
          port: deploy.port,
          now: new Date(now.getTime() + 25 * 3600 * 1000),
        }),
      ).toThrow(RelayV2Error);

      // Newer FAILED receipt invalidates earlier PASSED receipt for identical (release_sha, config_hash)!
      store.recordCanaryRun({ ...receipt, passed: false, recorded_at: new Date(now.getTime() + 10_000).toISOString() });
      expect(() =>
        assertRelayV2CanaryAdmission(store, {
          releaseSha: beforeSha,
          configHash: deploy.configHash,
          listenerRouteClass: deploy.listenerRouteClass,
          host: deploy.host,
          port: deploy.port,
          now: new Date(now.getTime() + 60_000),
        }),
      ).toThrow(RelayV2Error);

      // Loopback without --require-canary admits, WITH --require-canary refuses
      const loopbackAdmit = assertRelayV2CanaryAdmission(store, {
        releaseSha: beforeSha,
        configHash: deploy.configHash,
        listenerRouteClass: 'loopback',
        requireCanary: false,
        now,
      });
      expect(loopbackAdmit.reason).toBe('loopback_unrestricted');
      expect(() =>
        assertRelayV2CanaryAdmission(store, {
          releaseSha: beforeSha,
          configHash: deploy.configHash,
          listenerRouteClass: 'loopback',
          requireCanary: true,
          now,
        }),
      ).toThrow(RelayV2Error);
    } finally {
      store.close();
    }
  });

  test('gbrain relay grant CLI writes mode-0600 --out-token-file without printing secret to stdout and supports list/revoke', () => {
    const dbPath = join(workDir, 'relay', 'relay-v2.sqlite');
    const tokFile = join(workDir, 'controller.token');

    const createRes = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        'src/cli.ts',
        'relay',
        'grant',
        'create',
        '--principal',
        'alice-example',
        '--role',
        'controller',
        '--scopes',
        ['session:read', 'session:control', 'session:approve'].join(','),
        '--out-token-file',
        tokFile,
        '--db-path',
        dbPath,
        '--json',
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(createRes.status, createRes.stderr).toBe(0);
    const created = JSON.parse(createRes.stdout.trim());
    expect(created.grant.principal_id).toBe('alice-example');
    expect(created.grant.role).toBe('controller');
    expect(created.token_file).toBe(tokFile);
    expect(created.token).toBeUndefined(); // Secret stays off stdout when --out-token-file is set!

    const savedToken = readFileSync(tokFile, 'utf8').trim();
    expect(savedToken).toMatch(/^gbrain_rs_[0-9a-f]{64}$/);
    expect(createRes.stdout).not.toContain(savedToken);
    if (process.platform !== 'win32') {
      expect(statSync(tokFile).mode & 0o777).toBe(0o600);
    }

    const listRes = spawnSync(
      process.execPath,
      ['--no-env-file', 'src/cli.ts', 'relay', 'grant', 'list', '--db-path', dbPath, '--json'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(listRes.status, listRes.stderr).toBe(0);
    const listed = JSON.parse(listRes.stdout.trim());
    expect(listed.grants).toHaveLength(1);
    expect(listRes.stdout).not.toContain(savedToken);

    const revokeRes = spawnSync(
      process.execPath,
      ['--no-env-file', 'src/cli.ts', 'relay', 'grant', 'revoke', '--db-path', dbPath, created.grant.grant_id, '--json'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    expect(revokeRes.status, revokeRes.stderr).toBe(0);
    expect(JSON.parse(revokeRes.stdout.trim()).revoked).toBe(true);
  });

  test('compiled standalone binary runs full-closure `gbrain relay canary --v2 --json` without loose source files', () => {
    const outBin = join(workDir, 'gbrain-compiled');
    const buildRes = spawnSync(
      process.execPath,
      ['build', '--compile', '--no-compile-autoload-bunfig', '--outfile', outBin, 'src/cli.ts'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env },
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    expect(buildRes.status, `${buildRes.stdout}\n${buildRes.stderr}`).toBe(0);
    expect(existsSync(outBin)).toBe(true);

    const isolatedCwd = join(workDir, 'empty-cwd');
    const isolatedHome = join(workDir, 'compiled-home');
    mkdirSync(isolatedCwd, { mode: 0o700 });
    mkdirSync(isolatedHome, { mode: 0o700 });

    const runRes = spawnSync(outBin, ['relay', 'canary', '--v2', '--host', '100.64.0.10', '--port', '8720', '--json'], {
      cwd: isolatedCwd,
      env: {
        PATH: process.env.PATH,
        HOME: isolatedHome,
        GBRAIN_HOME: isolatedHome,
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(runRes.status, `${runRes.stdout}\n${runRes.stderr}`).toBe(0);
    const receipt = JSON.parse(runRes.stdout.trim());
    expect(receipt.passed).toBe(true);
    expect(receipt.owner_brain_reads).toBe(0);
    expect(receipt.cross_profile_leaks).toBe(0);
    expect(receipt.sentinel_bytes_leaked).toBe(0);
    expect(receipt.trust_mode).toBe('tailnet');
    const importsCheck = receipt.checks.find((c: { name: string }) => c.name === 'zero_forbidden_imports');
    expect(importsCheck?.passed).toBe(true);
    expect(importsCheck?.detail).toContain('embedded_closure_files=');

    // Receipt persisted into disjoint relay-v2.sqlite
    const v2Db = join(isolatedHome, 'relay', 'relay-v2.sqlite');
    expect(existsSync(v2Db)).toBe(true);
    expect(existsSync(join(isolatedHome, 'relay', 'relay.sqlite'))).toBe(false);
    const store = openRelayV2Store({ dbPath: v2Db, env: { GBRAIN_HOME: isolatedHome } });
    try {
      const admitted = assertRelayV2CanaryAdmission(store, {
        releaseSha: receipt.release_sha,
        configHash: receipt.config_hash,
        listenerRouteClass: 'tailnet',
        host: '100.64.0.10',
        port: 8720,
      });
      expect(admitted.admitted).toBe(true);
      expect(admitted.reason).toBe('canary_verified');
    } finally {
      store.close();
    }
  }, 180_000);

  test('R147 regressions: zero-oracle chunked 413, shared-proxy DoS immunity, mid-request revocation race, missing peerIp & tailnet self-IP fail-closed, authz owner check, dynamic import audit & CLI hardening', async () => {
    const store = openRelayV2Store({ dbPath: ':memory:' });
    try {
      const nowMs = Date.UTC(2026, 11, 8, 20, 0, 0);
      const { failedAuthLimiter } = createDefaultRelayV2RateLimiters();
      const activeGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        require_route: 'any',
        now: new Date(nowMs),
      });

      let saw429 = false;
      for (let i = 0; i < 25; i++) {
        const badReq = new Request('http://127.0.0.1:8720/v2/sessions', {
          headers: { authorization: 'Bearer gbrain_rs_' + 'f'.repeat(64) },
        });
        const r = await authenticateRelayV2Request({
          request: badReq,
          store,
          listenerRouteClass: 'proxied',
          expectedAudience: 'http://127.0.0.1:8720',
          peerIp: '127.0.0.1',
          failedAuthLimiter,
          now: () => nowMs,
        });
        if (!r.ok && r.status === 429) saw429 = true;
      }
      expect(saw429).toBe(true);

      const goodReq = new Request('http://127.0.0.1:8720/v2/sessions', {
        headers: { authorization: 'Bearer ' + activeGrant.token! },
      });
      const goodRes = await authenticateRelayV2Request({
        request: goodReq,
        store,
        listenerRouteClass: 'proxied',
        expectedAudience: 'http://127.0.0.1:8720',
        peerIp: '127.0.0.1',
        failedAuthLimiter,
        now: () => nowMs,
      });
      expect(goodRes.ok).toBe(true);

      const makeChunkedOversize = (token: string) =>
        new Request('http://127.0.0.1:8720/v2/sessions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token },
          body: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(new Uint8Array(2048));
              ctrl.close();
            },
          }),
        });
      const validOversize = await authenticateRelayV2Request({
        request: makeChunkedOversize(activeGrant.token!),
        store,
        listenerRouteClass: 'proxied',
        expectedAudience: 'http://127.0.0.1:8720',
        peerIp: '127.0.0.1',
        maxBodyBytes: 512,
        now: () => nowMs,
      });
      const unknownOversize = await authenticateRelayV2Request({
        request: makeChunkedOversize('gbrain_rs_' + '0'.repeat(64)),
        store,
        listenerRouteClass: 'proxied',
        expectedAudience: 'http://127.0.0.1:8720',
        peerIp: '127.0.0.1',
        maxBodyBytes: 512,
        now: () => nowMs,
      });
      expect(validOversize.ok).toBe(false);
      expect(unknownOversize.ok).toBe(false);
      if (!validOversize.ok && !unknownOversize.ok) {
        expect(validOversize.status).toBe(413);
        expect(unknownOversize.status).toBe(413);
      }

      const cl10MiB = await authenticateRelayV2Request({
        request: new Request('http://127.0.0.1:8720/v2/sessions', {
          method: 'POST',
          headers: { 'content-length': '10485760', authorization: 'Bearer ' + activeGrant.token! },
        }),
        store,
        listenerRouteClass: 'proxied',
        expectedAudience: 'http://127.0.0.1:8720',
        peerIp: '127.0.0.1',
        now: () => nowMs,
      });
      expect(cl10MiB.ok).toBe(false);
      if (!cl10MiB.ok) expect(cl10MiB.status).toBe(413);

      const tailGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        require_route: 'tailnet',
        allowed_tailnet_node_id: 'node-1',
        now: new Date(nowMs),
      });
      const raceRes = await authenticateRelayV2Request({
        request: new Request('http://100.64.0.10:8720/v2/sessions', {
          headers: { authorization: 'Bearer ' + tailGrant.token! },
        }),
        store,
        listenerRouteClass: 'tailnet',
        expectedAudience: 'http://100.64.0.10:8720',
        peerIp: '100.64.0.42',
        localInterfaceIps: new Set(['100.64.0.10']),
        resolveTailnetIdentity: async () => {
          store.revokeGrant(tailGrant.grant.grant_id, { now: new Date(nowMs + 10) });
          return { node_id: 'node-1', tags: [] };
        },
        now: () => nowMs + 20,
      });
      expect(raceRes.ok).toBe(false);
      if (!raceRes.ok) expect(raceRes.status).toBe(401);

      const missingPeer = await authenticateRelayV2Request({
        request: new Request('http://127.0.0.1:8720/v2/sessions', {
          headers: { authorization: 'Bearer ' + activeGrant.token! },
        }),
        store,
        listenerRouteClass: 'loopback',
        expectedAudience: 'http://127.0.0.1:8720',
        now: () => nowMs,
      });
      expect(missingPeer.ok).toBe(false);
      if (!missingPeer.ok) expect(missingPeer.status).toBe(403);

      const spoofTailHeader = await authenticateRelayV2Request({
        request: new Request('http://100.64.0.10:8720/v2/sessions', {
          headers: {
            authorization: 'Bearer ' + activeGrant.token!,
            'tailscale-user-login': 'spoof@example.com',
          },
        }),
        store,
        listenerRouteClass: 'tailnet',
        expectedAudience: 'http://100.64.0.10:8720',
        peerIp: '100.64.0.42',
        now: () => nowMs,
      });
      expect(spoofTailHeader.ok).toBe(false);
      if (!spoofTailHeader.ok) expect(spoofTailHeader.status).toBe(403);

      const tailOnlyGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        require_route: 'tailnet',
        now: new Date(nowMs),
      });
      const selfIpDirect = await authenticateRelayV2Request({
        request: new Request('http://100.64.0.10:8720/v2/sessions', {
          headers: { authorization: 'Bearer ' + tailOnlyGrant.token! },
        }),
        store,
        listenerRouteClass: 'tailnet',
        expectedAudience: 'http://100.64.0.10:8720',
        peerIp: '::ffff:6440:000a',
        localInterfaceIps: new Set(['100.64.0.10']),
        now: () => nowMs,
      });
      expect(selfIpDirect.ok).toBe(false);
      if (!selfIpDirect.ok) expect(selfIpDirect.status).toBe(403);
      expect(normalizeIpAddress('0:0:0:0:0:0:0:1%lo0')).toBe('::1');
      expect(normalizeIpAddress('::ffff:6440:000a')).toBe('100.64.0.10');

      const boundObs = issueRelayV2Grant(store, {
        principal_id: 'bob-example',
        role: 'observer',
        bound_session_id: 'sess_shared',
        ttl_seconds: 120,
        now: new Date(nowMs),
      });
      const crossPrincipal = authorizeRelayV2Grant(
        boundObs.grant,
        { surface: 'read', session_id: 'sess_shared', owner_principal_id: 'alice-example' },
        nowMs,
      );
      expect(crossPrincipal.allowed).toBe(false);
      const expiredAuthz = authorizeRelayV2Grant(
        boundObs.grant,
        { surface: 'read', session_id: 'sess_shared', owner_principal_id: 'bob-example' },
        nowMs + 300_000,
      );
      expect(expiredAuthz.allowed).toBe(false);

      const dynCheck = extractModuleImports(
        [
          'const a = await import(`../core/postgres-engine.ts`);',
          'const b = await import(modName);',
          'const c = import.meta.require(modName);',
          'const d = createRequire(import.meta.url);',
        ].join('\n'),
      );
      expect(dynCheck.specifiers).toContain('../core/postgres-engine.ts');
      expect(dynCheck.dynamicOffenders.length).toBeGreaterThanOrEqual(3);

      const proxiedDeploy = resolveRelayV2DeploymentConfig({ host: '127.0.0.1', port: 8720, behindServe: true });
      let admissionErr: unknown;
      try {
        assertRelayV2CanaryAdmission(store, {
          releaseSha: 'deadbeef12345678',
          configHash: proxiedDeploy.configHash,
          listenerRouteClass: proxiedDeploy.listenerRouteClass,
          host: proxiedDeploy.host,
          port: proxiedDeploy.port,
          behindServe: true,
        });
      } catch (err) {
        admissionErr = err;
      }
      expect(admissionErr).toBeInstanceOf(RelayV2Error);
      expect((admissionErr as RelayV2Error).fix?.argv).toContain('--behind-serve');

      const cliDb = join(workDir, 'cli-hardening.sqlite');
      const tokFile = join(workDir, 'dual-tok.txt');
      const keyFile = join(workDir, 'dual-key.pem');
      const refusedDual = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--auth', 'both', '--out-token-file', tokFile, '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(refusedDual.status).not.toBe(0);

      const okDual = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--auth', 'both', '--out-token-file', tokFile, '--out-key-file', keyFile, '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(okDual.status, okDual.stderr).toBe(0);
      const dualJson = JSON.parse(okDual.stdout.trim());
      expect(dualJson.token).toBeUndefined();
      expect(dualJson.ed25519_private_key_pem).toBeUndefined();
      expect(dualJson.token_file).toBe(tokFile);
      expect(dualJson.key_file).toBe(keyFile);
      expect(readFileSync(keyFile, 'utf8')).toContain('BEGIN PRIVATE KEY');
      if (process.platform !== 'win32') {
        expect(statSync(keyFile).mode & 0o777).toBe(0o600);
      }

      const forgedSha = spawnSync(
        process.execPath,
        ['--no-env-file', 'src/cli.ts', 'relay', 'canary', '--v2', '--release-sha', 'forged12345678', '--db-path', cliDb, '--json'],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(forgedSha.status).not.toBe(0);

      // 9. Full-closure digest generator --check verifies generated digest manifest stays fresh
      const digestCheck = spawnSync(
        process.execPath,
        ['scripts/build-relay-session-digests.ts', '--check'],
        { cwd: REPO_ROOT, env: { ...process.env }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(digestCheck.status, digestCheck.stderr).toBe(0);

      // 10. Red-team fix: Ed25519 timestamp skew re-checked against post-read clock (blocks slow-body drift)
      const slowKp = generateRelayV2Ed25519Keypair();
      const slowGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: slowKp.publicKeyB64Url,
        now: new Date(nowMs),
      });
      const reqTsSec = Math.floor(nowMs / 1000);
      const slowHeaders = signRelayV2Ed25519Request({
        privateKeyPem: slowKp.privateKeyPem,
        grantId: slowGrant.grant.grant_id,
        audience: 'http://127.0.0.1:8720',
        method: 'POST',
        rawPathWithQuery: '/v2/sessions',
        body: '{}',
        timestampSec: reqTsSec,
        nonce: 'fedcba9876543210fedcba9876543210',
      });
      let clockCalls = 0;
      const driftingClock = () => {
        clockCalls++;
        return clockCalls === 1 ? nowMs + 290_000 : nowMs + 350_000;
      };
      const slowRes = await authenticateRelayV2Request({
        request: new Request('http://127.0.0.1:8720/v2/sessions', {
          method: 'POST',
          headers: slowHeaders,
          body: '{}',
        }),
        store,
        listenerRouteClass: 'proxied',
        expectedAudience: 'http://127.0.0.1:8720',
        peerIp: '127.0.0.1',
        now: driftingClock,
      });
      expect(slowRes.ok).toBe(false);
      if (!slowRes.ok) expect(slowRes.status).toBe(401);

      // 11. Red-team fix: v1 CLI (relay status --db-path <v2-db>) refuses v2 store without installing v1 markers
      const v1InspectV2 = spawnSync(
        process.execPath,
        ['--no-env-file', 'src/cli.ts', 'relay', 'status', '--db-path', cliDb, '--json'],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(v1InspectV2.status).not.toBe(0);
      const reopenedV2 = openRelayV2Store({ dbPath: cliDb, env: { GBRAIN_HOME: workDir } });
      try {
        expect(reopenedV2.listGrants().length).toBeGreaterThanOrEqual(1);
      } finally {
        reopenedV2.close();
      }

      // 12. Red-team fix: grant revoke refuses conflicting <grant_id> + --principal without mutating
      const conflictRevoke = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'revoke',
          dualJson.grant.grant_id, '--principal', 'alice-example', '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(conflictRevoke.status).not.toBe(0);
      const stillActive = openRelayV2Store({ dbPath: cliDb, env: { GBRAIN_HOME: workDir } });
      try {
        expect(stillActive.getGrantById(dualJson.grant.grant_id)?.revoked_at).toBeNull();
      } finally {
        stillActive.close();
      }

      // 13. Step 11 fixes: empty --out-token-file rejected, asymmetric --auth both --out-key-file rejected,
      //     explicitly empty scopes: [] rejected, and historical injected canary clock passes cleanly
      const emptyOutTok = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--out-token-file', '', '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(emptyOutTok.status).not.toBe(0);
      expect(emptyOutTok.stdout).not.toContain('gbrain_rs_');

      const keyOnlyDual = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--auth', 'both', '--out-key-file', join(workDir, 'key-only.pem'), '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(keyOnlyDual.status).not.toBe(0);
      expect(keyOnlyDual.stdout).not.toContain('gbrain_rs_');

      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'controller',
          scopes: [],
        }),
      ).toThrow(/at least one scope/);

      const historicalCanary = await runRelayV2Canary({
        host: '100.64.0.10',
        port: 8720,
        now: new Date('2025-01-01T00:00:00Z'),
      });
      expect(historicalCanary.passed).toBe(true);

      // 14. Pass 4 fixes: v2-only flags rejected on v1 subcommands, worker/admin scopes strictly validated
      const v1OutTok = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'token', 'mint',
          '--device', 'dev1', '--child', 'child1', '--db-path', join(workDir, 'v1-unused.sqlite'),
          '--out-token-file', join(workDir, 'v1-never.tok'),
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(v1OutTok.status).not.toBe(0);
      expect(v1OutTok.stderr).toContain('--out-token-file');
      expect(v1OutTok.stdout).not.toContain('gbrain_rly_');

      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'worker',
          bound_target_id: 'target-bad-scope',
          max_isolation_level: 'same_uid_advisory',
          worker_trust_tier: 'standard',
          scopes: ['worker:readonly'],
        }),
      ).toThrow(/worker:exec/);
      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'admin',
          scopes: ['admin:read'],
        }),
      ).toThrow(/admin:\*/);

      // 15. Pass 5 / PR 2 fixes: v2-only flags stay rejected on v1 commands (listen --v2), --surface both requires explicit --host,
      //     0-quota rejected, programmatic canary releaseSha+targetStore rejected, throwing resolveTailnetIdentity fails closed (403)
      const listenV2 = spawnSync(
        process.execPath,
        ['--no-env-file', 'src/cli.ts', 'relay', 'listen', '--v2'],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(listenV2.status).not.toBe(0);
      expect(listenV2.stderr).toContain('--v2');
      const serveBothNoHost = spawnSync(
        process.execPath,
        ['--no-env-file', 'src/cli.ts', 'relay', 'serve', '--surface', 'both'],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(serveBothNoHost.status).not.toBe(0);
      expect(serveBothNoHost.stderr).toContain('--host');

      const zeroQuota = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--max-concurrent-sessions', '0', '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(zeroQuota.status).not.toBe(0);

      // Unsupported --out flag rejected on grant create before minting secret
      const badOutFlag = spawnSync(
        process.execPath,
        [
          '--no-env-file', 'src/cli.ts', 'relay', 'grant', 'create',
          '--principal', 'alice-example', '--role', 'controller',
          '--out', join(workDir, 'never-written.tok'), '--db-path', cliDb, '--json',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: workDir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
      );
      expect(badOutFlag.status).not.toBe(0);
      expect(badOutFlag.stdout).not.toContain('gbrain_rs_');

      await expect(
        runRelayV2Canary({ host: '100.64.0.10', port: 8720, targetStore: store, releaseSha: 'deadbeef12345678' }),
      ).rejects.toThrow(/releaseSha/);

      const tailThrowGrant = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        role: 'controller',
        require_route: 'tailnet',
        allowed_tailnet_node_id: 'node-1',
        now: new Date(nowMs),
      });
      const throwingWhois = await authenticateRelayV2Request({
        request: new Request('http://100.64.0.10:8720/v2/sessions', {
          headers: { authorization: 'Bearer ' + tailThrowGrant.token! },
        }),
        store,
        listenerRouteClass: 'tailnet',
        expectedAudience: 'http://100.64.0.10:8720',
        peerIp: '100.64.0.42',
        localInterfaceIps: new Set(['100.64.0.10']),
        resolveTailnetIdentity: async () => {
          throw new Error('tailscaled socket down');
        },
        now: () => nowMs,
      });
      expect(throwingWhois.ok).toBe(false);
      if (!throwingWhois.ok) expect(throwingWhois.status).toBe(403);

      if (process.platform !== 'win32') {
        const looseHome = join(workDir, 'loose-home');
        const looseRelayDir = join(looseHome, 'relay');
        mkdirSync(looseRelayDir, { recursive: true, mode: 0o755 });
        chmodSync(looseRelayDir, 0o755);
        const looseRes = spawnSync(
          process.execPath,
          ['--no-env-file', 'src/cli.ts', 'relay', 'grant', 'list', '--json'],
          { cwd: REPO_ROOT, env: { ...process.env, GBRAIN_HOME: looseHome, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, encoding: 'utf8', timeout: 30_000 },
        );
        expect(looseRes.status).not.toBe(0);
        const combined = (looseRes.stdout + looseRes.stderr).trim();
        expect(combined).toContain('relay_store_security_error');
      }

      // Pass-10 regressions:
      // 1. Target/harness-restricted controller denied on control/approve/read for off-allowlist or omitted session target/harness
      // Scoped admin grants are refused at issuance so restrictions are never silently ignored
      expect(() =>
        issueRelayV2Grant(store, {
          principal_id: 'alice-example',
          role: 'admin',
          allowed_targets: ['box-a'],
          now: new Date(nowMs),
        }),
      ).toThrow(/Admin grants cannot be scoped/);

      const scopedCtrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'scoped-ctrl',
        role: 'controller',
        scopes: ['session:read', 'session:control', 'session:approve'],
        allowed_targets: ['box-a'],
        allowed_harnesses: ['claude'],
        now: new Date(nowMs),
      }).grant;
      expect(
        authorizeRelayV2Grant(scopedCtrl, { surface: 'control', owner_principal_id: 'alice-example' }, nowMs),
      ).toEqual({ allowed: false, status: 403, reason: 'missing_target_id' });
      expect(
        authorizeRelayV2Grant(
          scopedCtrl,
          { surface: 'control', owner_principal_id: 'alice-example', target_id: 'box-b', harness_id: 'claude' },
          nowMs,
        ),
      ).toEqual({ allowed: false, status: 403, reason: 'target_not_allowed' });
      expect(
        authorizeRelayV2Grant(
          scopedCtrl,
          { surface: 'approve', owner_principal_id: 'alice-example', risk_tier: 'low', target_id: 'box-a', harness_id: 'codex' },
          nowMs,
        ),
      ).toEqual({ allowed: false, status: 403, reason: 'harness_not_allowed' });
      expect(
        authorizeRelayV2Grant(
          scopedCtrl,
          { surface: 'read', session_id: 'sess_1', owner_principal_id: 'alice-example', target_id: 'box-b', harness_id: 'claude' },
          nowMs,
        ),
      ).toEqual({ allowed: false, status: 403, reason: 'target_not_allowed' });
      expect(
        authorizeRelayV2Grant(
          scopedCtrl,
          { surface: 'control', owner_principal_id: 'alice-example', target_id: 'box-a', harness_id: 'claude' },
          nowMs,
        ).allowed,
      ).toBe(true);

      // 2. Transitive reverse isolation catches v1 -> shared helper -> v2 AND dynamic import inside v1
      const revFixture = join(workDir, 'rev-isolation-fixture');
      mkdirSync(join(revFixture, 'src', 'relay'), { recursive: true });
      mkdirSync(join(revFixture, 'src', 'core'), { recursive: true });
      mkdirSync(join(revFixture, 'src', 'relay-session'), { recursive: true });
      writeFileSync(join(revFixture, 'src', 'relay-session', 'types.ts'), 'export const V2 = 1;\n');
      writeFileSync(
        join(revFixture, 'src', 'core', 'shared-bridge.ts'),
        "import { V2 } from '../relay-session/types.ts';\nexport const bridge = V2;\n",
      );
      writeFileSync(
        join(revFixture, 'src', 'relay', 'v1-entry.ts'),
        "import { bridge } from '../core/shared-bridge.js';\nexport const x = bridge;\n",
      );
      const revAudit = auditRelayV2ImportClosure(revFixture);
      expect(revAudit.bidirectionalOffenders.some((o) => o.includes('shared-bridge.ts') && o.includes('src/relay-session/types.ts'))).toBe(
        true,
      );

      const dynFixture = join(workDir, 'rev-dyn-fixture');
      mkdirSync(join(dynFixture, 'src', 'relay'), { recursive: true });
      mkdirSync(join(dynFixture, 'src', 'relay-session'), { recursive: true });
      writeFileSync(join(dynFixture, 'src', 'relay-session', 'types.ts'), 'export const V2 = 1;\n');
      writeFileSync(
        join(dynFixture, 'src', 'relay', 'v1-dyn.ts'),
        'export async function load(p: string) { return import(p); }\n',
      );
      const dynAudit = auditRelayV2ImportClosure(dynFixture);
      expect(dynAudit.bidirectionalOffenders.some((o) => o.includes('v1-dyn.ts') && o.includes('non-static import'))).toBe(true);

      // Reverse isolation inspects transitive .tsx/.mts/.js helpers too
      const extFixture = join(workDir, 'rev-ext-fixture');
      mkdirSync(join(extFixture, 'src', 'relay'), { recursive: true });
      mkdirSync(join(extFixture, 'src', 'relay-session'), { recursive: true });
      mkdirSync(join(extFixture, 'src', 'helpers'), { recursive: true });
      writeFileSync(join(extFixture, 'src', 'relay-session', 'types.ts'), 'export const V2 = 1;\n');
      writeFileSync(join(extFixture, 'src', 'helpers', 'bridge.mjs'), "export { V2 } from '../relay-session/types.ts';\n");
      writeFileSync(join(extFixture, 'src', 'helpers', 'view.tsx'), "export { V2 } from './bridge.mjs';\n");
      writeFileSync(join(extFixture, 'src', 'relay', 'v1-ext.ts'), "export { V2 } from '../helpers/view.tsx';\n");
      const extAudit = auditRelayV2ImportClosure(extFixture);
      expect(
        extAudit.bidirectionalOffenders.some((o) => o.includes('bridge.mjs') && o.includes('src/relay-session/types.ts')),
      ).toBe(true);

      // 3. Cooperative init lock + post-open guard refuses mixed v1/v2 store creation on custom path
      const customRaceDir = join(workDir, 'custom-race');
      mkdirSync(customRaceDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(customRaceDir, 0o700);
      const customRacePath = join(customRaceDir, 'custom-relay.sqlite');
      const v2First = openRelayV2Store({ dbPath: customRacePath, env: { GBRAIN_HOME: workDir } });
      v2First.close();
      let closedOnRefusal = false;
      expect(() =>
        withRelayV1InitGuard(
          customRacePath,
          () => ({ close: () => { closedOnRefusal = true; } }),
          { GBRAIN_HOME: workDir },
        ),
      ).toThrow(RelayV2StoreSecurityError);
      // Post-open guard also closes and throws if v2 tables appear inside the callback
      const postRacePath = join(customRaceDir, 'post-race.sqlite');
      expect(() =>
        withRelayV1InitGuard(
          postRacePath,
          () => {
            const injected = openRelayV2Store({ dbPath: ':memory:' });
            injected.close();
            const raw = new Database(postRacePath, { create: true, readwrite: true });
            raw.run('CREATE TABLE relay_v2_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
            raw.close();
            return { close: () => { closedOnRefusal = true; } };
          },
          { GBRAIN_HOME: workDir },
        ),
      ).toThrow(RelayV2StoreSecurityError);
      expect(closedOnRefusal).toBe(true);
    } finally {
      store.close();
    }
  });
});
